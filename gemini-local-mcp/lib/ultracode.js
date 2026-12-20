// Ultracode Mode for Gemini Neon & Gemini Carbon.
//
// Inspired by Claude Code's Ultracode mode, backed natively by T3 Code's
// `delegate_task` MCP tool:
//   1. Architectural Intake (Neon or Carbon, noChip:true) analyzes the request
//      with a compact workspace snapshot + `orchestrator_capabilities`.
//      - Trivial single-step prompts return `DECISION: direct` so simple
//        questions never waste parallel subagents.
//      - Substantial coding/audit/refactor/multi-file tasks return
//        `DECISION: delegate` with a parallel `SUBAGENTS` wave (uncapped count).
//   2. Parallel Fan-Out via real T3 Code `delegate_task` (`mode: "async"`):
//      - Each subagent spawns as a real visible child thread in T3 Code
//        (defaulting to Neon/Carbon on the inherited provider with
//        `ultracode: false` so children never recursively explode).
//      - Persists compact `ultracodeState` on the ACP session and returns
//        `end_turn` with ZERO polling — T3 Code wakes this thread reactively
//        as each delegated child completes.
//   3. Reactive Wave Barrier -> Cross-Check Review -> Next Wave or Synthesis:
//      - Each wakeup updates the completed child's summary (calling
//        `task_status` only when T3 truncated an oversized inline result).
//      - While siblings in the current wave are still running, updates the
//        ACP plan and yields immediately.
//      - Once the full wave settles, Neon/Carbon reviews all child outputs and
//        either launches Wave N+1 (e.g. independent review, fix, or integration
//        verification via fresh `delegate_task`) or emits the final Markdown
//        synthesis citing every delegated child thread by its verbatim `link`.

const crypto = require("node:crypto");
const models = require("./models");
const {
  trimText,
  stripHarnessBoilerplate,
  buildWorkspaceSnapshot,
  compactSessionHistory,
} = require("./context");

const VALID_ROLES = new Set(["implementation", "research", "review", "design", "test", "general"]);
const VALID_ISOLATION = new Set(["shared", "worktree"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);
const HOST_OS =
  process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : "Linux";

function resolveUltracodeModelId(modelId) {
  const canon = models.canonical(modelId);
  if (canon === "gemini-carbon") return "gemini-carbon";
  return "gemini-neon";
}

function modelShortLabel(modelId) {
  return models.canonical(modelId) === "gemini-carbon" ? "Carbon" : "Neon";
}

function normalizeSubagentModel(rawModel, fallbackModelId) {
  const s = String(rawModel || "").trim().toLowerCase();
  if (!s) return resolveUltracodeModelId(fallbackModelId);
  if (s === "carbon" || s === "gemini-carbon" || s === "gemini-4-carbon") return "gemini-carbon";
  if (s === "neon" || s === "gemini-neon" || s === "gemini-4-neon") return "gemini-neon";
  if (s === "hydrogen" || s === "gemini-hydrogen") return "gemini-hydrogen";
  return resolveUltracodeModelId(fallbackModelId);
}

// Parse T3 Code's reactive delegated-task completion wakeup prompt.
// Matches T3 Code's exact format:
//   Delegated task <taskId> (<title>) in child thread <childThreadId> [<status>]:
//   <result>
// or:
//   Delegated task <taskId> (<title>) in child thread <childThreadId> [<status>]. Use task_status with taskId <taskId> to read the result.
function parseDelegatedTaskWakeup(rawPrompt, trackedTasks = {}) {
  const trackedIds = new Set(Object.keys(trackedTasks || {}));
  if (!trackedIds.size) return { isWakeup: false, updates: [] };

  const stripped = stripHarnessBoilerplate(rawPrompt).userPrompt || String(rawPrompt || "");
  const text = stripped.replace(/\r\n/g, "\n");
  const headerRe =
    /^Delegated task\s+([^\s(:.\[]+)(?:\s+\(([^)\n]+)\))?(?:\s+in child thread\s+([^\s.\[:]+))?(?:\s+\[([a-z_]+)\]|\s+reached a terminal state)([:.])(?:\s*(.*))?$/gm;

  const matches = [];
  let m;
  while ((m = headerRe.exec(text)) !== null) {
    matches.push({
      index: m.index,
      endIndex: headerRe.lastIndex,
      taskId: m[1],
      title: m[2] || null,
      childThreadId: m[3] || null,
      status: m[4] || "completed",
      punct: m[5],
      restOnLine: (m[6] || "").trim(),
    });
  }
  if (!matches.length) return { isWakeup: false, updates: [] };

  const updates = [];
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    if (!trackedIds.has(cur.taskId)) continue;
    const nextStart = i + 1 < matches.length ? matches[i + 1].index : text.length;
    const tailBody = text.slice(cur.endIndex, nextStart).trim();
    const combinedBody = [cur.restOnLine, tailBody].filter(Boolean).join("\n").trim();
    const needsStatusFetch =
      /Use\s+task_status\s+with\s+taskId\s+/i.test(cur.restOnLine) ||
      (cur.punct === "." && !tailBody && /task_status/i.test(combinedBody));
    const status = TERMINAL_STATUSES.has(cur.status) ? cur.status : "completed";
    updates.push({
      taskId: cur.taskId,
      title: cur.title,
      childThreadId: cur.childThreadId,
      status,
      summary: needsStatusFetch ? null : combinedBody,
      needsStatusFetch,
    });
  }

  return { isWakeup: updates.length > 0, updates };
}

function extractBalancedJson(text, startIdx) {
  if (startIdx < 0 || startIdx >= text.length) return null;
  const open = text[startIdx];
  const close = open === "[" ? "]" : open === "{" ? "}" : null;
  if (!close) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(startIdx, i + 1);
    }
  }
  return null;
}

function parseSubagentSpecs(raw, defaultModelId) {
  if (!raw) return [];
  const text = String(raw).replace(/\r\n/g, "\n");
  const candidates = [];
  const labelRe = /SUBAGENTS\s*:/gi;
  let m;
  while ((m = labelRe.exec(text)) !== null) {
    const after = text.slice(m.index + m[0].length);
    const fence = after.match(/^\s*```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) candidates.push(fence[1].trim());
    const br = after.indexOf("[");
    if (br >= 0 && br < 400) {
      const bal = extractBalancedJson(after, br);
      if (bal) candidates.push(bal);
    }
  }
  if (!candidates.length) {
    const anyFence = text.match(/```json\s*(\[[\s\S]*?\])\s*```/i);
    if (anyFence) candidates.push(anyFence[1].trim());
  }

  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand);
      if (!Array.isArray(parsed)) continue;
      const specs = [];
      const usedIds = new Set();
      for (let i = 0; i < parsed.length; i++) {
        const item = parsed[i];
        if (!item || typeof item !== "object") continue;
        const prompt = String(item.prompt || item.task || item.instruction || "").trim();
        if (!prompt) continue;
        let id = String(item.id || `worker-${i + 1}`)
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 32);
        if (!id) id = `worker-${i + 1}`;
        while (usedIds.has(id)) id = `${id.slice(0, 26)}-${i + 1}`;
        usedIds.add(id);

        const roleRaw = String(item.role || "implementation").trim().toLowerCase();
        const role = VALID_ROLES.has(roleRaw) ? roleRaw : "general";
        const isoRaw = String(item.isolation || "shared").trim().toLowerCase();
        const isolation = VALID_ISOLATION.has(isoRaw) ? isoRaw : "shared";
        const title = String(item.title || item.name || id).trim().slice(0, 100);
        const providerInstanceId = item.providerInstanceId ? String(item.providerInstanceId).trim() : null;
        const rawModel = item.model || item.modelId || "";
        const model = providerInstanceId
          ? String(rawModel || "").trim() || null
          : normalizeSubagentModel(rawModel, defaultModelId);

        specs.push({ id, title, role, isolation, model, providerInstanceId, prompt });
      }
      if (specs.length) return specs;
    } catch {}
  }
  return [];
}

function parseUltracodeDirective(raw, defaultModelId) {
  const text = String(raw || "").replace(/\r\n/g, "\n").trim();
  const decMatch = text.match(/^\s*DECISION\s*:\s*(direct|delegate|done)\b/im);
  const decision = decMatch ? decMatch[1].toLowerCase() : null;

  const planMatch = text.match(/^\s*PLAN\s*:\s*([^\n]+)/im);
  const planSummary = planMatch ? planMatch[1].trim() : "";

  const subagents = parseSubagentSpecs(text, defaultModelId);

  const responseMatch = text.match(/(?:^|\n)\s*RESPONSE\s*:\s*([\s\S]*)$/i);
  const response = responseMatch ? responseMatch[1].trim() : "";

  return { decision, planSummary, subagents, response, raw: text };
}

function formatCapabilitiesSummary(caps, fallbackProviderId, orchestratorModelId) {
  if (!caps || typeof caps !== "object") {
    return `Default provider: ${fallbackProviderId} (models: gemini-neon, gemini-carbon, gemini-hydrogen).`;
  }
  const inherited = caps.inheritedProviderInstanceId || fallbackProviderId || "gemini-task-mode";
  const lines = [
    `Inherited providerInstanceId: ${inherited} (current orchestrator model: ${orchestratorModelId})`,
  ];
  const providers = Array.isArray(caps.providers) ? caps.providers : [];
  for (const p of providers) {
    if (!p || !p.canRunChildTask) continue;
    const ms = Array.isArray(p.models) ? p.models.map((m) => m.id).slice(0, 6).join(", ") : "";
    lines.push(`- ${p.providerInstanceId} (${p.displayName || p.driverKind || "provider"})${ms ? `: ${ms}` : ""}`);
  }
  return lines.join("\n");
}

function buildIntakePrompt({
  orchestratorModelId,
  cwd,
  userGoal,
  goalMode,
  workspaceSnapshot,
  historySummary,
  handoffDigest,
  capabilitiesSummary,
}) {
  const orchLabel = modelShortLabel(orchestratorModelId);
  return `You are Gravity Well ULTRACODE Architect running on Gemini 4 ${orchLabel} (${HOST_OS}).
You operate like Claude Code's Ultracode mode: deep architectural planning up front, then decomposing substantial work into parallel / multi-wave subagents executed through T3 Code's native \`delegate_task\` system.

AVAILABLE T3 CODE DELEGATION TARGETS
${capabilitiesSummary}

WORKSPACE SNAPSHOT
${workspaceSnapshot}

RECENT SESSION HISTORY
${historySummary}${handoffDigest ? `\n\nTHREAD HANDOFF CONTEXT\n${handoffDigest}` : ""}

USER REQUEST${goalMode ? " [GOAL MODE — require fresh verification evidence + Verification Ledger]" : ""}
${userGoal}

DECISION RULES
1. Use \`DECISION: direct\` ONLY when the request is trivial (a quick conversational question, a 1-file read/explanation, or a tiny single-step edit that would NOT benefit from parallel subagents).
2. For any substantial coding, multi-file refactor, feature build, codebase audit, debugging across subsystems, or parallel research + implementation task, choose \`DECISION: delegate\` and decompose the work into clean, independent parallel subagents in Wave 1 (no limit on count — use as many as the problem naturally splits into).
3. Subagent design:
   - Default \`model\` to "${orchestratorModelId === "gemini-carbon" ? "carbon" : "neon"}" (you may mix \`"carbon"\` for heavy code generation/refactors and \`"neon"\` for deep architectural research, audits, or reviews).
   - ONLY set \`providerInstanceId\` to another provider if the user explicitly asked for that provider/model.
   - Use \`isolation: "shared"\` for research, audits, reviews, or disjoint file edits; use \`isolation: "worktree"\` ONLY when parallel writers need isolated branches/checkouts or the user asked for worktrees/PRs.
   - CRITICAL: Every delegated subagent starts with ZERO parent history. Write a self-contained, crystal-clear \`prompt\` with exact file paths, scope boundaries, coding requirements, and verification commands.
   - Every subagent should work directly on its slice (do not ask subagents to delegate further).

OUTPUT FORMAT (follow strictly)
If trivial single-step:
DECISION: direct
PLAN: <one-line reason>

If delegating Wave 1:
DECISION: delegate
PLAN: <1-sentence architectural overview of Wave 1 and planned follow-up verification>
SUBAGENTS:
\`\`\`json
[
  {
    "id": "short-slug",
    "title": "Short UI title for T3 child thread",
    "role": "research | implementation | review | design | test | general",
    "model": "neon | carbon",
    "isolation": "shared | worktree",
    "prompt": "Complete self-contained brief with exact paths, scope, and verification steps."
  }
]
\`\`\``;
}

function buildReviewPrompt({
  orchestratorModelId,
  cwd,
  userGoal,
  goalMode,
  wave,
  maxWaves,
  planSummary,
  completedHistory,
  currentWaveTasks,
  capabilitiesSummary,
  steeringNote = "",
}) {
  const orchLabel = modelShortLabel(orchestratorModelId);
  const priorSection =
    completedHistory && completedHistory.length
      ? completedHistory
          .map(
            (w) =>
              `### Wave ${w.wave}\n` +
              w.tasks
                .map(
                  (t) =>
                    `- ${t.title} [${t.status}]${t.link ? ` ${t.link}` : ""}: ${trimText(t.summary || "(no summary)", 900)}`,
                )
                .join("\n"),
          )
          .join("\n\n")
      : "(none)";

  const perTaskLimit = currentWaveTasks.length > 6 ? 1800 : 3500;
  const waveSection = currentWaveTasks
    .map(
      (t) =>
        `#### ${t.title} (id=${t.id}, role=${t.role}, model=${t.model}, status=${t.status}${t.link ? `, link=${t.link}` : ""})\n` +
        trimText(t.summary || "(no summary returned)", perTaskLimit),
    )
    .join("\n\n");

  return `You are Gravity Well ULTRACODE Orchestrator (${orchLabel}) reviewing Wave ${wave}/${maxWaves} results.

USER GOAL${goalMode ? " [GOAL MODE — final response MUST end with a Verification Ledger table: | Requirement | Status | Evidence |]" : ""}
${userGoal}

ORIGINAL PLAN
${planSummary || "(none)"}
cwd: ${cwd}${steeringNote ? `\n\nUSER STEERING UPDATE\n${steeringNote}` : ""}

AVAILABLE DELEGATION TARGETS
${capabilitiesSummary}

PRIOR WAVES
${priorSection}

WAVE ${wave} COMPLETED DELEGATES
${waveSection}

REVIEW CRITERIA
1. Check whether every requirement of USER GOAL is actually implemented AND verified with fresh evidence (not just planned or partially done).
2. If any subagent failed, left gaps, introduced integration issues, or modified complex code that warrants an independent review/test wave (and wave < ${maxWaves}), emit \`DECISION: delegate\` with a focused next wave of fresh \`SUBAGENTS\` (never assume a child remembers previous waves — give complete briefs).
3. If the goal is fully achieved with solid evidence (or wave === ${maxWaves}), emit \`DECISION: done\` followed by \`RESPONSE:\` containing the complete, polished final Markdown answer for the user.
   - IMPORTANT: Whenever you mention a delegated subagent thread in \`RESPONSE:\`, include its exact verbatim \`link\` string (if one was provided above).

OUTPUT FORMAT
Either:
DECISION: delegate
PLAN: <1-sentence goal for Wave ${wave + 1}>
SUBAGENTS:
\`\`\`json
[
  {
    "id": "short-slug",
    "title": "Short UI title",
    "role": "review | implementation | test | research | design | general",
    "model": "neon | carbon",
    "isolation": "shared | worktree",
    "prompt": "Complete self-contained brief."
  }
]
\`\`\`

Or:
DECISION: done
RESPONSE:
<complete final Markdown answer>`;
}

function buildPlanEntries(state) {
  const entries = [
    {
      content: `Ultracode (${modelShortLabel(state.orchestratorModelId)}): ${trimText(state.planSummary || "Decompose & delegate", 90)}`,
      priority: "high",
      status: "completed",
    },
  ];
  const allTasks = Object.values(state.tasks || {});
  for (const t of allTasks) {
    const status =
      t.status === "completed"
        ? "completed"
        : TERMINAL_STATUSES.has(t.status)
          ? "completed"
          : "in_progress";
    const tag = t.status === "failed" ? " [failed]" : t.status === "cancelled" ? " [cancelled]" : "";
    entries.push({
      content: `Wave ${t.wave} · ${t.title} (${t.model})${tag}`,
      priority: "medium",
      status,
    });
  }
  const anyRunning = allTasks.some((t) => !TERMINAL_STATUSES.has(t.status));
  entries.push({
    content: "Review & synthesize final answer",
    priority: "high",
    status: state.active ? (anyRunning ? "pending" : "in_progress") : "completed",
  });
  return entries;
}

function buildDelegateTarget(spec, caps, inheritedProviderId, defaultModelId, goalMode) {
  const providers = Array.isArray(caps && caps.providers) ? caps.providers : [];
  let providerInstanceId = inheritedProviderId || "gemini-task-mode";
  let model = normalizeSubagentModel(spec.model, defaultModelId);

  if (spec.providerInstanceId && spec.providerInstanceId !== providerInstanceId) {
    const found = providers.find(
      (p) => p && p.providerInstanceId === spec.providerInstanceId && p.canRunChildTask,
    );
    if (found) {
      providerInstanceId = found.providerInstanceId;
      model = spec.model || (found.models && found.models[0] && found.models[0].id) || undefined;
    }
  }

  const target = { providerInstanceId };
  if (model) target.model = model;

  // When delegating back into Gravity Well (our own provider), explicitly turn
  // OFF ultracode on children so delegated workers never recursively fan out.
  if (providerInstanceId === inheritedProviderId || providerInstanceId === "gemini-task-mode") {
    target.options = [
      { id: "ultracode", value: false },
      { id: "profile", value: goalMode ? "goal-verified" : "standard" },
    ];
  }
  return target;
}

async function callOrchestratorRobin(robin, prompt, { orchestratorModelId, convId, uuid, signal, log }) {
  const modeId = models.modeIdFor(orchestratorModelId);
  const modeEnum = models.modeEnumFor(orchestratorModelId);
  const runOnce = () =>
    robin.chat(
      prompt,
      {},
      {
        conversationId: convId || null,
        uuid: uuid || null,
        signal,
        modeId,
        modeEnum,
        noChip: true,
      },
    );
  let res = await runOnce();
  if (res && res.grpcError && (!res.text || !res.text.trim()) && (!signal || !signal.aborted)) {
    log(`ultracode orchestrator retrying once after grpcError: ${res.grpcError}`);
    await new Promise((r) => setTimeout(r, 1200));
    if (!signal || !signal.aborted) {
      res = await runOnce();
    }
  }
  return res || { text: "", conversationId: convId, uuid };
}

async function launchWave({
  specs,
  wave,
  state,
  caps,
  inheritedProviderId,
  t3mcp,
  cwd,
  goalMode,
  ctl,
  emitToolStart,
  emitTool,
  emitThought,
  emitPlan,
  log,
}) {
  const launched = [];
  const errors = [];

  await Promise.all(
    specs.map(async (spec) => {
      const target = buildDelegateTarget(spec, caps, inheritedProviderId, state.orchestratorModelId, goalMode);
      const callId = `uc_w${wave}_${spec.id}_${crypto.randomBytes(3).toString("hex")}`;
      const childTaskText =
        `ULTRACODE SUBAGENT BRIEF (Wave ${wave} · ${spec.role})\n` +
        `Working directory: ${cwd}\n` +
        `Rule: Execute this slice directly yourself. Do NOT delegate further subagents.\n\n` +
        spec.prompt;

      emitToolStart({
        name: "delegate_task",
        callId,
        detail: JSON.stringify({
          title: spec.title,
          role: spec.role,
          isolation: spec.isolation,
          target,
        }),
      });

      try {
        const res = await t3mcp.delegateTask(
          {
            task: childTaskText,
            title: spec.title,
            role: spec.role,
            isolation: spec.isolation,
            target,
            mode: "async",
          },
          { signal: ctl.signal },
        );
        const taskId = String(res.taskId || `uc_missing_${crypto.randomBytes(4).toString("hex")}`);
        const status = TERMINAL_STATUSES.has(res.status) ? res.status : "running";
        const rec = {
          id: spec.id,
          taskId,
          title: spec.title,
          role: spec.role,
          isolation: spec.isolation,
          model: target.model || state.orchestratorModelId,
          providerInstanceId: target.providerInstanceId,
          childThreadId: res.childThreadId || null,
          link: res.link || null,
          status,
          summary: res.summary || null,
          wave,
          startedAt: Date.now(),
        };
        state.tasks[taskId] = rec;
        launched.push(rec);
        emitTool({
          name: "delegate_task",
          callId,
          status: "ok",
          output: `Delegated ${spec.title} -> ${target.providerInstanceId}/${rec.model}${rec.link ? ` (${rec.link})` : ""} [taskId=${taskId}]`,
        });
      } catch (e) {
        const errMsg = e.message || String(e);
        errors.push({ spec, error: errMsg });
        log(`ultracode delegate_task failed for ${spec.id}: ${errMsg}`);
        emitTool({
          name: "delegate_task",
          callId,
          status: "error",
          output: `delegate_task failed for ${spec.title}: ${errMsg}`,
        });
      }
    }),
  );

  emitPlan(buildPlanEntries(state));
  if (launched.length) {
    const names = launched.map((t) => `${t.title} (${t.model})`).join(", ");
    emitThought(`Ultracode Wave ${wave}: delegated ${launched.length} T3 subagent(s) — ${names}. Waiting reactively for completion…`);
  }
  return { launched, errors };
}

async function cancelUltracodeTasks(ultracodeState, t3mcp, log = () => {}) {
  if (!ultracodeState || !ultracodeState.tasks || !t3mcp || !t3mcp.isAvailable()) return [];
  const running = Object.values(ultracodeState.tasks).filter((t) => t && t.taskId && !TERMINAL_STATUSES.has(t.status));
  const cancelled = [];
  await Promise.all(
    running.map(async (t) => {
      try {
        await t3mcp.cancelTask(t.taskId, "cancelled by user");
        t.status = "cancelled";
        cancelled.push(t.taskId);
      } catch (e) {
        log(`ultracode cancelTask(${t.taskId}) failed: ${e.message}`);
      }
    }),
  );
  ultracodeState.active = false;
  return cancelled;
}

async function runUltracodeTurn({
  robin,
  t3mcp,
  session,
  rawText,
  taskText,
  goalMode = false,
  ctl,
  emitThought = () => {},
  emitStatus = () => {},
  emitToolStart = () => {},
  emitTool = () => {},
  emitPlan = () => {},
  log = () => {},
  maxWaves = 8,
}) {
  const orchestratorModelId = resolveUltracodeModelId(
    (session && session.ultracodeState && session.ultracodeState.active && session.ultracodeState.orchestratorModelId) ||
      (session && session.modelId),
  );
  const cwd = (session && session.cwd) || process.cwd();

  if (!t3mcp || !t3mcp.isAvailable()) {
    emitThought("Ultracode requires T3 Code's delegate_task MCP endpoint (not present in this environment) — falling back to direct execution.");
    return { fallbackToDirect: true };
  }

  let caps = null;
  try {
    caps = await t3mcp.getCapabilities({ signal: ctl.signal });
  } catch (e) {
    log(`ultracode orchestrator_capabilities failed: ${e.message}`);
    emitThought(`T3 orchestrator_capabilities unavailable (${e.message}) — falling back to direct execution.`);
    return { fallbackToDirect: true };
  }
  const inheritedProviderId = (caps && caps.inheritedProviderInstanceId) || "gemini-task-mode";
  const capabilitiesSummary = formatCapabilitiesSummary(caps, inheritedProviderId, orchestratorModelId);

  const existingState = session && session.ultracodeState && session.ultracodeState.active ? session.ultracodeState : null;

  // ---------- PATH A: Reactive T3 wakeup for an active Ultracode run ----------
  if (existingState) {
    const wakeup = parseDelegatedTaskWakeup(rawText, existingState.tasks);
    const cleanedMsg = (stripHarnessBoilerplate(taskText).userPrompt || taskText || "").trim();

    // Handle explicit user cancel/stop while delegates are in flight
    if (!wakeup.isWakeup && /^\s*(cancel|stop|abort)\b/i.test(cleanedMsg)) {
      const cancelled = await cancelUltracodeTasks(existingState, t3mcp, log);
      emitPlan(buildPlanEntries(existingState));
      return {
        finalText: cancelled.length
          ? `Stopped Ultracode run and cancelled ${cancelled.length} delegated subagent(s).`
          : "Stopped Ultracode run.",
        ultracodeState: existingState,
        waitingForChildren: false,
      };
    }

    if (wakeup.isWakeup) {
      for (const upd of wakeup.updates) {
        const rec = existingState.tasks[upd.taskId];
        if (!rec) continue;
        rec.status = upd.status;
        if (upd.childThreadId && !rec.childThreadId) rec.childThreadId = upd.childThreadId;
        if (upd.needsStatusFetch) {
          try {
            const st = await t3mcp.getTaskStatus(upd.taskId, { signal: ctl.signal });
            if (st) {
              if (st.status && TERMINAL_STATUSES.has(st.status)) rec.status = st.status;
              if (st.summary) rec.summary = String(st.summary);
              else if (st.latestTerminalSummary) rec.summary = String(st.latestTerminalSummary);
              else if (st.rawText) rec.summary = String(st.rawText);
              if (st.link && !rec.link) rec.link = st.link;
            }
          } catch (e) {
            log(`ultracode task_status(${upd.taskId}) failed: ${e.message}`);
            rec.summary = rec.summary || `(task_status fetch failed: ${e.message})`;
          }
        } else if (upd.summary !== null) {
          rec.summary = upd.summary;
        }
        rec.completedAt = Date.now();
      }

      emitPlan(buildPlanEntries(existingState));

      const currentWaveTasks = Object.values(existingState.tasks).filter((t) => t.wave === existingState.wave);
      const stillRunning = currentWaveTasks.filter((t) => !TERMINAL_STATUSES.has(t.status));
      if (stillRunning.length > 0) {
        const doneCount = currentWaveTasks.length - stillRunning.length;
        emitThought(
          `Ultracode Wave ${existingState.wave}: ${doneCount}/${currentWaveTasks.length} subagents finished; waiting on ${stillRunning.map((t) => t.title).join(", ")}.`,
        );
        return {
          finalText: "",
          waitingForChildren: true,
          ultracodeState: existingState,
        };
      }

      // All tasks in this wave have settled -> run orchestrator review
      return await runWaveReview({
        robin,
        t3mcp,
        state: existingState,
        caps,
        inheritedProviderId,
        capabilitiesSummary,
        cwd,
        ctl,
        emitThought,
        emitStatus,
        emitToolStart,
        emitTool,
        emitPlan,
        log,
      });
    }

    // Non-wakeup user message arrived while a wave is active:
    const currentWaveTasks = Object.values(existingState.tasks).filter((t) => t.wave === existingState.wave);
    const stillRunning = currentWaveTasks.filter((t) => !TERMINAL_STATUSES.has(t.status));
    if (stillRunning.length === 0) {
      // Previous wave already settled -> review with user's steering note
      return await runWaveReview({
        robin,
        t3mcp,
        state: existingState,
        caps,
        inheritedProviderId,
        capabilitiesSummary,
        cwd,
        ctl,
        emitThought,
        emitStatus,
        emitToolStart,
        emitTool,
        emitPlan,
        log,
        steeringNote: cleanedMsg,
      });
    }
    // Still running children: record user steering note for when the wave finishes
    existingState.pendingSteeringNote = [existingState.pendingSteeringNote, cleanedMsg].filter(Boolean).join("\n");
    emitThought(`Noted your guidance for Wave ${existingState.wave} review once the ${stillRunning.length} active subagent(s) finish.`);
    return {
      finalText: `Noted — I'll apply your update as soon as the ${stillRunning.length} running subagent(s) finish Wave ${existingState.wave}.`,
      waitingForChildren: true,
      ultracodeState: existingState,
    };
  }

  // ---------- PATH B: Fresh Ultracode Intake (Wave 1) ----------
  const stripped = stripHarnessBoilerplate(taskText);
  const userGoal = stripped.userPrompt || taskText;
  const workspaceSnapshot = buildWorkspaceSnapshot(cwd);
  const historySummary = compactSessionHistory(session && session.history);

  emitThought(`Ultracode (${modelShortLabel(orchestratorModelId)}): analyzing workspace and planning parallel delegation…`);
  emitPlan([
    { content: `Ultracode (${modelShortLabel(orchestratorModelId)}): Plan architecture & delegation`, priority: "high", status: "in_progress" },
    { content: "Delegate parallel subagents via T3 Code", priority: "medium", status: "pending" },
    { content: "Review & synthesize final answer", priority: "high", status: "pending" },
  ]);

  const intakePrompt = buildIntakePrompt({
    orchestratorModelId,
    cwd,
    userGoal,
    goalMode,
    workspaceSnapshot,
    historySummary,
    handoffDigest: stripped.handoffDigest,
    capabilitiesSummary,
  });

  const intakeRes = await callOrchestratorRobin(robin, intakePrompt, {
    orchestratorModelId,
    convId: session && session.ultracodeConvId,
    uuid: session && session.ultracodeUuid,
    signal: ctl.signal,
    log,
  });

  if (ctl.signal.aborted) {
    return { aborted: true };
  }

  const parsed = parseUltracodeDirective(intakeRes.text, orchestratorModelId);

  if (parsed.decision === "direct" && parsed.subagents.length === 0) {
    emitThought(`Ultracode (${modelShortLabel(orchestratorModelId)}): trivial task — handling directly without spawning subagents.`);
    return {
      fallbackToDirect: true,
      ultracodeConvId: intakeRes.conversationId || (session && session.ultracodeConvId) || null,
      ultracodeUuid: intakeRes.uuid || (session && session.ultracodeUuid) || null,
    };
  }

  const waveSpecs =
    parsed.subagents.length > 0
      ? parsed.subagents
      : [
          {
            id: "primary-worker",
            title: trimText(userGoal.replace(/\s+/g, " "), 72) || "Execute task",
            role: "implementation",
            isolation: "shared",
            model: orchestratorModelId,
            providerInstanceId: null,
            prompt: userGoal,
          },
        ];

  const state = {
    active: true,
    orchestratorModelId,
    userGoal: trimText(userGoal, 4000),
    goalMode: Boolean(goalMode),
    wave: 1,
    maxWaves: Number.isInteger(maxWaves) && maxWaves > 0 ? maxWaves : 8,
    planSummary: trimText(parsed.planSummary || `Wave 1 (${waveSpecs.length} subagents)`, 300),
    orchestratorConvId: intakeRes.conversationId || (session && session.ultracodeConvId) || null,
    orchestratorUuid: intakeRes.uuid || (session && session.ultracodeUuid) || null,
    tasks: {},
    completedHistory: [],
    pendingSteeringNote: "",
    startedAt: Date.now(),
  };

  const { launched, errors } = await launchWave({
    specs: waveSpecs,
    wave: 1,
    state,
    caps,
    inheritedProviderId,
    t3mcp,
    cwd,
    goalMode,
    ctl,
    emitToolStart,
    emitTool,
    emitThought,
    emitPlan,
    log,
  });

  if (!launched.length) {
    const errSummary = errors.map((e) => `${e.spec.title}: ${e.error}`).join("; ");
    emitThought(`Ultracode delegation failed (${errSummary}) — falling back to direct execution.`);
    return { fallbackToDirect: true };
  }

  const linkList = launched
    .map((t) => `- **${t.title}** (${t.role}, \`${t.model}\`${t.isolation === "worktree" ? ", worktree" : ""})${t.link ? ` — ${t.link}` : ""}`)
    .join("\n");
  const statusLine = `Ultracode (${modelShortLabel(orchestratorModelId)}) Wave 1 launched ${launched.length} subagent(s):\n${linkList}`;
  emitStatus(statusLine);

  // Edge case: if all tasks were already terminal synchronously (unlikely in async mode, possible in mocks)
  const stillRunning = launched.filter((t) => !TERMINAL_STATUSES.has(t.status));
  if (stillRunning.length === 0) {
    return await runWaveReview({
      robin,
      t3mcp,
      state,
      caps,
      inheritedProviderId,
      capabilitiesSummary,
      cwd,
      ctl,
      emitThought,
      emitStatus,
      emitToolStart,
      emitTool,
      emitPlan,
      log,
    });
  }

  return {
    finalText: "",
    waitingForChildren: true,
    ultracodeState: state,
    ultracodeConvId: state.orchestratorConvId,
    ultracodeUuid: state.orchestratorUuid,
  };
}

async function runWaveReview({
  robin,
  t3mcp,
  state,
  caps,
  inheritedProviderId,
  capabilitiesSummary,
  cwd,
  ctl,
  emitThought,
  emitStatus,
  emitToolStart,
  emitTool,
  emitPlan,
  log,
  steeringNote = "",
}) {
  const currentWaveTasks = Object.values(state.tasks).filter((t) => t.wave === state.wave);
  const combinedSteering = [state.pendingSteeringNote, steeringNote].filter(Boolean).join("\n").trim();
  state.pendingSteeringNote = "";

  emitThought(`Ultracode (${modelShortLabel(state.orchestratorModelId)}): reviewing ${currentWaveTasks.length} completed subagent(s) from Wave ${state.wave}…`);
  emitPlan(buildPlanEntries(state));

  const reviewPrompt = buildReviewPrompt({
    orchestratorModelId: state.orchestratorModelId,
    cwd,
    userGoal: state.userGoal,
    goalMode: state.goalMode,
    wave: state.wave,
    maxWaves: state.maxWaves,
    planSummary: state.planSummary,
    completedHistory: state.completedHistory,
    currentWaveTasks,
    capabilitiesSummary,
    steeringNote: combinedSteering,
  });

  const reviewRes = await callOrchestratorRobin(robin, reviewPrompt, {
    orchestratorModelId: state.orchestratorModelId,
    convId: state.orchestratorConvId,
    uuid: state.orchestratorUuid,
    signal: ctl.signal,
    log,
  });

  if (ctl.signal.aborted) {
    return { aborted: true, ultracodeState: state };
  }

  state.orchestratorConvId = reviewRes.conversationId || state.orchestratorConvId;
  state.orchestratorUuid = reviewRes.uuid || state.orchestratorUuid;

  const parsed = parseUltracodeDirective(reviewRes.text, state.orchestratorModelId);

  // Launch Wave N+1 if requested and under maxWaves
  if (parsed.decision === "delegate" && parsed.subagents.length > 0 && state.wave < state.maxWaves) {
    state.completedHistory.push({
      wave: state.wave,
      tasks: currentWaveTasks.map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        link: t.link,
        summary: trimText(t.summary || "", 1200),
      })),
    });
    state.wave += 1;
    if (parsed.planSummary) state.planSummary = trimText(parsed.planSummary, 300);

    const { launched } = await launchWave({
      specs: parsed.subagents,
      wave: state.wave,
      state,
      caps,
      inheritedProviderId,
      t3mcp,
      cwd,
      goalMode: state.goalMode,
      ctl,
      emitToolStart,
      emitTool,
      emitThought,
      emitPlan,
      log,
    });

    if (launched.length > 0) {
      const linkList = launched
        .map((t) => `- **${t.title}** (${t.role}, \`${t.model}\`)${t.link ? ` — ${t.link}` : ""}`)
        .join("\n");
      emitStatus(`Ultracode Wave ${state.wave} launched ${launched.length} follow-up subagent(s):\n${linkList}`);
      return {
        finalText: "",
        waitingForChildren: true,
        ultracodeState: state,
        ultracodeConvId: state.orchestratorConvId,
        ultracodeUuid: state.orchestratorUuid,
      };
    }
  }

  // Done -> synthesize final response
  state.active = false;
  emitPlan(buildPlanEntries(state));

  let finalText = parsed.response || "";
  if (!finalText) {
    // Strip directive headers if the model replied directly without RESPONSE:
    finalText = parsed.raw
      .replace(/^\s*DECISION\s*:\s*done\b[^\n]*\n?/im, "")
      .replace(/^\s*PLAN\s*:[^\n]*\n?/im, "")
      .trim();
  }
  if (!finalText) {
    finalText = currentWaveTasks
      .map((t) => `### ${t.title}${t.link ? ` (${t.link})` : ""}\n${t.summary || `Status: ${t.status}`}`)
      .join("\n\n");
  }

  // Ensure every delegated child thread link is cited verbatim if missing
  const allLinks = Object.values(state.tasks)
    .filter((t) => t && t.link)
    .map((t) => ({ title: t.title, link: t.link }));
  const missingLinks = allLinks.filter((x) => !finalText.includes(x.link));
  if (missingLinks.length > 0) {
    finalText +=
      "\n\n### Delegated Subagents\n" +
      missingLinks.map((x) => `- ${x.title}: ${x.link}`).join("\n");
  }

  return {
    finalText,
    waitingForChildren: false,
    ultracodeState: state,
    ultracodeConvId: state.orchestratorConvId,
    ultracodeUuid: state.orchestratorUuid,
  };
}

module.exports = {
  runUltracodeTurn,
  cancelUltracodeTasks,
  parseDelegatedTaskWakeup,
  parseUltracodeDirective,
  parseSubagentSpecs,
  resolveUltracodeModelId,
};

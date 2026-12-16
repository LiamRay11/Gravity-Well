// Neon Hypervisor <-> Neon Subagents autonomous controller.
//
// Full closed-loop lifecycle:
// 1. Hypervisor (4 Neon, noChip) understands the user's request using a
//    compact workspace snapshot + session history and ALWAYS delegates ALL work
//    to one or more Neon subagents (single or parallel, with local MCP tools).
// 2. Controller launches each Neon subagent in its own isolated Robin
//    conversation and bridge task (reusing a subagent's conversation & task
//    when the Hypervisor re-prompts the same subagent id).
// 3. While subagents run, the controller updates the live ACP plan checklist,
//    streams clean workspace tool cards (with namespaced callIds so parallel
//    subagents never collide), and emits optional quiet-by-default milestone
//    summaries.
// 4. When all subagents in a cycle finish, the Neon Hypervisor reviews every
//    subagent's tool trace, bridge status, and output, and decides:
//      - done:     goal achieved with evidence (enforced by Completion Gate)
//      - reprompt: spawn follow-up Neon subagent(s) (continuing existing ids
//                  or creating new ones) and iterate
//      - blocked:  genuinely stuck -> report clearly and stop
// 5. Repeats persistently until verified done, blocked, cancelled, or the
//    safety cap / stall detector triggers.

const crypto = require("node:crypto");
const models = require("./models");
const bridge = require("./bridge");
const { buildWorkspaceSnapshot, compactSessionHistory, stripHarnessBoilerplate, trimText } = require("./context");
const { parseToolEvent, clip } = require("./toolfmt");

const SECTION_KEYS = [
  "UNDERSTANDING",
  "USER_UPDATE",
  "DECISION",
  "SUBAGENTS",
  "NEON_PROMPT",
  "WORKER_PROMPT",
  "WORKER_MODEL",
  "FINAL_RESPONSE",
];
const SECTION_RE =
  /^\s*(?:[*_`#>\-]+\s*)*(UNDERSTANDING|USER_UPDATE|DECISION|SUBAGENTS|NEON_PROMPT|WORKER_PROMPT|WORKER_MODEL|FINAL_RESPONSE)(?:\s*[*_`]+)?\s*:\s*(.*)$/i;
const SKIP_RE = /^(?:skip|none|n\/a|silent|quiet|nothing(?:\s+new)?|\-+)\.?$/i;
const META_TOOLS = new Set([
  "list_mcp",
  "pwd",
  "t3_claim_task",
  "t3_report_progress",
  "t3_check_messages",
  "t3_wait_for_task",
]);

function isSkipText(s) {
  const t = String(s || "").trim();
  return !t || SKIP_RE.test(t);
}

function cleanProgressText(s, maxLen = 110) {
  const t = String(s || "").trim();
  if (isSkipText(t)) return "";
  const cleaned = t
    .replace(/^[\s\-*#>`]+/, "")
    .replace(/^(?:\*\*)?(?:Hypervisor(?:\s*\([^)]*\))?|Hydrogen(?:\s*\(live\))?|Neon(?:\s*\([^)]*\))?|Carbon(?:\s*\([^)]*\))?|Update|Status|Progress|Summary)(?:\*\*)?\s*:\s*/i, "")
    .replace(/\btask_[a-z0-9_]+\b/gi, "the task")
    .trim();
  if (isSkipText(cleaned)) return "";
  return clip(cleaned, maxLen);
}

function countSubstantiveTools(toolLog) {
  if (!Array.isArray(toolLog)) return 0;
  return toolLog.filter((t) => t && t.name && !META_TOOLS.has(String(t.name).toLowerCase())).length;
}

// Hypervisor strictly launches Neon subagents only.
function resolveSubagentModel(_raw) {
  return "gemini-neon";
}

function shortModelName(_modelId) {
  return "Neon";
}

function sanitizeAgentId(raw, fallback) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || fallback;
}

function parseSubagentSpecs(raw, { maxSubagents = Infinity } = {}) {
  const text = String(raw || "").trim();
  if (!text || isSkipText(text)) return [];

  // Strip optional markdown code fences around JSON
  let body = text;
  const fenceMatch = text.match(/```(?:json|js|javascript)?\s*([\s\S]*?)```/i);
  if (fenceMatch) body = fenceMatch[1].trim();

  // Extract outermost JSON array or object if surrounded by stray prose
  let parsed = null;
  const tryJson = (candidate) => {
    try {
      return JSON.parse(candidate);
    } catch {
      // Tolerate trailing commas before ] or }
      try {
        return JSON.parse(candidate.replace(/,\s*([}\]])/g, "$1"));
      } catch {
        return null;
      }
    }
  };

  parsed = tryJson(body);
  if (!parsed) {
    const arrStart = body.indexOf("[");
    const arrEnd = body.lastIndexOf("]");
    if (arrStart >= 0 && arrEnd > arrStart) {
      parsed = tryJson(body.slice(arrStart, arrEnd + 1));
    }
  }
  if (!parsed) {
    const objStart = body.indexOf("{");
    const objEnd = body.lastIndexOf("}");
    if (objStart >= 0 && objEnd > objStart) {
      parsed = tryJson(body.slice(objStart, objEnd + 1));
    }
  }

  let items = [];
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed && typeof parsed === "object") {
    items = Array.isArray(parsed.subagents) ? parsed.subagents : [parsed];
  } else {
    // Line-based fallback: "- [carbon] coder: Fix parser — <prompt>"
    for (const line of body.split(/\r?\n/)) {
      const m = line.match(/^\s*[-*•]?\s*\[([^\]]+)\]\s*([a-zA-Z0-9_-]+)?\s*[:\-—]\s*(.+)$/);
      if (m) {
        items.push({
          model: m[1].trim(),
          id: m[2] ? m[2].trim() : "",
          prompt: m[3].trim(),
        });
      }
    }
  }

  const limit = Number.isFinite(maxSubagents) && maxSubagents > 0 ? maxSubagents : Infinity;
  const out = [];
  const usedIds = new Set();
  for (let i = 0; i < items.length && out.length < limit; i++) {
    const item = items[i];
    if (!item || typeof item !== "object") continue;
    const prompt = String(item.prompt || item.task || item.instructions || item.assignment || "").trim();
    if (!prompt) continue;
    const modelId = resolveSubagentModel(item.model || item.modelId || item.worker || "neon");
    const baseId = sanitizeAgentId(item.id || item.name, `${shortModelName(modelId).toLowerCase()}-${out.length + 1}`);
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseId}-${suffix++}`;
    }
    usedIds.add(id);
    const role = clip(String(item.role || item.title || item.label || "").replace(/\s+/g, " "), 52);
    // Default tools=true; allow explicit tools:false (especially for fast Hydrogen synthesis/analysis)
    const tools = item.tools === false || item.noTools === true || item.noChip === true ? false : true;
    out.push({ id, modelId, role, tools, prompt });
  }
  return out;
}

function parseHydrogenSections(raw) {
  const out = {
    understanding: "",
    userUpdate: "",
    decision: "",
    subagentsRaw: "",
    subagents: [],
    neonPrompt: "",
    workerModel: "",
    finalResponse: "",
    raw: String(raw || "").trim(),
  };
  if (!out.raw) return out;
  const buckets = {};
  let current = null;
  for (const line of out.raw.split(/\r?\n/)) {
    const m = line.match(SECTION_RE);
    if (m) {
      current = m[1].toUpperCase();
      buckets[current] = m[2] ? [m[2].trim()] : [];
    } else if (current) {
      buckets[current].push(line);
    }
  }
  const get = (k) => (buckets[k] ? buckets[k].join("\n").trim() : "");
  out.understanding = get("UNDERSTANDING");
  out.userUpdate = get("USER_UPDATE");
  out.decision = get("DECISION").split(/\s+/)[0].toLowerCase().replace(/[^a-z_-]/g, "");
  out.subagentsRaw = get("SUBAGENTS");
  out.subagents = parseSubagentSpecs(out.subagentsRaw);
  out.neonPrompt = get("NEON_PROMPT") || get("WORKER_PROMPT");
  out.workerModel = get("WORKER_MODEL");
  out.finalResponse = get("FINAL_RESPONSE");
  return out;
}

function extractToolLabel(ev) {
  return parseToolEvent(ev).toolName;
}

function summarizeToolTrace(toolLog, maxItems = 14) {
  if (!toolLog || !toolLog.length) return "(no tool calls)";
  const shown = toolLog.slice(-maxItems);
  const prefix = toolLog.length > maxItems ? `(${toolLog.length} total; last ${maxItems}):\n` : "";
  return (
    prefix +
    shown
      .map((t, i) => {
        const idx = toolLog.length - shown.length + i + 1;
        const st = t.status || "started";
        const who = t.agentId ? `[${t.agentId}] ` : "";
        const label = t.title || t.name;
        const detail = !t.title && t.detail ? ` (${trimText(t.detail, 140).replace(/\s+/g, " ")})` : "";
        const out = t.output ? ` -> ${trimText(t.output, 160).replace(/\s+/g, " ")}` : "";
        return `${idx}. ${who}[${st}] ${label}${detail}${out}`;
      })
      .join("\n")
  );
}

function buildWorkerEnvelope({
  taskId,
  bridgeHash,
  cwd,
  workerPrompt,
  neonPrompt,
  modelId = "gemini-neon",
  agentId = "neon",
  role = "",
  tools = true,
  parallel = false,
  goalMode = false,
  cycle = 1,
}) {
  const assignment = workerPrompt || neonPrompt || "";
  const modelName = shortModelName(modelId);
  const goalBlock = goalMode
    ? `GOAL MODE
Treat the TASK below as a Goal Contract. Loop inspect -> edit -> build -> verify -> fix until every requirement has fresh evidence. Never finish with unverified changes or placeholders. End \`final_response\` with a Verification Ledger table:

| Requirement | Status | Evidence |

`
    : "";

  if (!tools) {
    return `${goalBlock}You are a ${modelName} subagent (id: ${agentId}${role ? `, role: ${role}` : ""}) working for the Neon Hypervisor on cycle ${cycle}.
cwd: ${cwd}

ASSIGNMENT FROM HYPERVISOR:
${assignment}

Answer concisely and directly with concrete facts, reasoning, or structured findings for the Hypervisor.`;
  }

  const parallelNote = parallel
    ? "\n- PARALLEL EXECUTION: Other Neon subagents may be running concurrently in this workspace. Always pass explicit file paths / `cwd` arguments (do not rely on shared `cd` state) and stay strictly within your assigned scope."
    : "";

  if (taskId) {
    return `T3 SESSION ${bridgeHash} (Hypervisor Cycle ${cycle} — ${modelName} subagent: ${agentId})

${goalBlock}WORKER CONTRACT — ${modelName} subagent (${agentId}${role ? `: ${role}` : ""}) directed by the Neon Hypervisor

The Neon Hypervisor (orchestrator) has analyzed the user's request and prepared your exact assignment below.
Execute it directly yourself using **local-dev-mcp** (\`pwd\`, \`cd\`, \`ls\`, \`read_file\`, \`write_file\`, \`edit_file\`, \`manage_path\`, \`find_files\`, \`grep_files\`, \`run_command\`, \`background_job\`, \`git_ops\`, ...) and **gemini-task-bridge** (\`t3_*\`) tools.

TASK
task_id: ${taskId}
cwd: ${cwd}

ASSIGNMENT FROM HYPERVISOR:
${assignment}

STEPS
1. Call \`t3_claim_task(task_id="${taskId}", worker_id="gemini-${agentId}")\` first.
2. Immediately chain all required \`local-dev-mcp\` tool calls back-to-back (inspect -> edit -> build -> verify -> fix). Do NOT stop after 1-2 inspection calls or prose-only updates.
3. Only if a genuinely major milestone is reached on a long task, you may optionally call \`t3_report_progress(task_id="${taskId}", message_chunk="<1 calm summary sentence>")\` alongside your tool calls — silence is preferred for routine steps, and NEVER stop the turn right after \`t3_report_progress\`.
4. Call \`t3_complete_task(task_id="${taskId}", final_response=<complete Markdown result with concrete evidence>, summary=<one line>, artifacts=<changed files>)\` when this assignment is finished and verified, or \`t3_fail_task(task_id="${taskId}", error=<reason>)\` if genuinely blocked.
5. Do not spawn your own internal subagents (the Hypervisor coordinates multi-agent work) and do not ask the user questions; report facts, file paths, command outputs, and any blockers back to the Hypervisor.${parallelNote}`;
  }

  return `T3 SESSION ${bridgeHash} (Hypervisor Cycle ${cycle} — ${modelName} subagent: ${agentId})

${goalBlock}You are a ${modelName} subagent (${agentId}${role ? `: ${role}` : ""}), executing an assignment from the Neon Hypervisor using **local-dev-mcp** client tools.
cwd: ${cwd}

ASSIGNMENT FROM HYPERVISOR:
${assignment}

Execute all required local-dev-mcp tool calls back-to-back yourself (do not spawn internal subagents), verify with fresh evidence, and return the complete Markdown result with exact file paths and command outputs.${parallelNote}`;
}

function buildWorkerFollowUp({
  taskId,
  status,
  workerPrompt,
  neonPrompt,
  modelId = "gemini-neon",
  agentId = "neon",
  tools = true,
  parallel = false,
  stallWarning = "",
  cycle = 2,
  reopened = false,
}) {
  const assignment = workerPrompt || neonPrompt || "";
  if (!tools) {
    return `Hypervisor follow-up (Cycle ${cycle}, ${shortModelName(modelId)} subagent ${agentId}):${stallWarning || ""}

NEXT ASSIGNMENT FROM HYPERVISOR:
${assignment}`;
  }

  const taskLine = taskId
    ? reopened
      ? `Hypervisor reviewed your previous result and reopened task ${taskId} for Cycle ${cycle} because more work or verification is needed.`
      : status === "queued"
        ? `Task ${taskId} is NOT claimed yet. First call t3_claim_task(task_id="${taskId}", worker_id="gemini-${agentId}"), then execute the instructions below.`
        : `Task ${taskId} is still open (Cycle ${cycle}). Continue executing without stopping early.`
    : `Hypervisor follow-up (Cycle ${cycle}):`;

  const finishLine = taskId
    ? `When done and verified with fresh evidence, call t3_complete_task(task_id="${taskId}", final_response=<complete Markdown answer with evidence>, summary=<one line>). If genuinely blocked, call t3_fail_task(task_id="${taskId}", error=<reason>).`
    : `Execute all remaining tool calls, verify with fresh evidence, and return the complete result.`;

  const parallelNote = parallel
    ? "\n- Other Neon subagents may be running concurrently: pass explicit file paths / `cwd` arguments and stay within your assigned scope."
    : "";

  return `${taskLine}${stallWarning || ""}

NEXT ASSIGNMENT FROM HYPERVISOR:
${assignment}

RULES:
- Execute the needed local-dev-mcp tools directly yourself (do NOT spawn internal subagents or stop after 1-2 tool calls).
- Only at a truly major milestone on a long task, you may optionally call t3_report_progress(task_id="${taskId || ""}", message_chunk="<1 calm progress summary>") while keeping tool calls moving; silence is preferred for routine steps.${parallelNote}
- ${finishLine}`;
}

// Backwards-compatible aliases
function buildNeonEnvelope(opts) {
  return buildWorkerEnvelope({ ...opts, modelId: "gemini-neon", agentId: "neon", workerPrompt: opts.neonPrompt });
}
function buildNeonFollowUp(opts) {
  return buildWorkerFollowUp({ ...opts, modelId: "gemini-neon", agentId: "neon", workerPrompt: opts.neonPrompt });
}

function resolveBatchFromParsed(parsed, fallbackGoal, defaultRole, maxSubagents = Infinity) {
  if (parsed && Array.isArray(parsed.subagents) && parsed.subagents.length > 0) {
    return Number.isFinite(maxSubagents) && maxSubagents > 0
      ? parsed.subagents.slice(0, maxSubagents)
      : parsed.subagents.slice();
  }
  const singlePrompt = (parsed && parsed.neonPrompt) || fallbackGoal;
  const modelId = resolveSubagentModel((parsed && parsed.workerModel) || "gemini-neon");
  const defaultId = modelId === "gemini-neon" ? "neon" : shortModelName(modelId).toLowerCase();
  return [
    {
      id: defaultId,
      modelId,
      role: defaultRole || "",
      tools: true,
      prompt: singlePrompt,
    },
  ];
}

async function runHypervisorTurn({
  robin,
  sid,
  session,
  taskText,
  goalMode,
  ctl,
  thoughtId,
  emitThought,
  emitStatus = () => {},
  emitToolStart,
  emitTool,
  emitPlan,
  log = () => {},
  maxCycles = 32,
  maxStallRounds = 4,
  maxSubagentInnerRetries = 4,
  maxSubagentsPerCycle = Infinity,
  progressThrottleMs = 10000,
  liveUpdateIntervalMs = 45000,
  liveHydrogenUpdates = true,
}) {
  const supervisorMode = models.modeIdFor("gemini-neon");
  const supervisorEnum = models.modeEnumFor("gemini-neon");
  const cwd = session.cwd || process.cwd();
  const stripped = stripHarnessBoilerplate(taskText);
  const cleanUserGoal = stripped.userPrompt || taskText;
  const handoffDigest = stripped.handoffDigest;

  // Persistent separate conversations:
  // - The Neon Hypervisor keeps its own noChip conversation so it remembers
  //   prior cycles and turns cleanly without triggering tool routing itself.
  // - Each named Neon subagent id keeps its own isolated { modelId, conversationId, uuid }
  //   (with default id "neon" mirrored onto session.conversationId / session.uuid).
  let supervisorConvId = session.supervisorConversationId || null;
  let supervisorUuid = session.supervisorUuid || null;
  let neonConvId = session.conversationId || null;
  let neonUuid = session.uuid || null;

  const subagentState = new Map();
  if (session.subagents && typeof session.subagents === "object") {
    for (const [id, rec] of Object.entries(session.subagents)) {
      if (!rec || typeof rec !== "object") continue;
      subagentState.set(id, {
        id,
        modelId: resolveSubagentModel(rec.modelId),
        conversationId: rec.conversationId || null,
        uuid: rec.uuid || null,
        taskId: null,
        reopened: false,
        updatedAt: rec.updatedAt || Date.now(),
      });
    }
  }
  if (!subagentState.has("neon") && (neonConvId || neonUuid)) {
    subagentState.set("neon", {
      id: "neon",
      modelId: "gemini-neon",
      conversationId: neonConvId,
      uuid: neonUuid,
      taskId: null,
      reopened: false,
      updatedAt: Date.now(),
    });
  }

  const activeTaskIds = new Set();
  const exportSubagentState = () => {
    const out = {};
    const entries = [...subagentState.values()]
      .filter((r) => r.conversationId)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    for (const r of entries) {
      out[r.id] = {
        modelId: r.modelId,
        conversationId: r.conversationId,
        uuid: r.uuid || null,
        updatedAt: r.updatedAt || Date.now(),
      };
    }
    return out;
  };

  const saySupervisor = (text) => {
    if (ctl.signal.aborted) return;
    const clean = String(text || "").trim();
    if (!clean) return;
    emitThought(`Hypervisor: ${clean}`);
  };

  let lastVisibleUpdate = "";
  const postUpdate = (text) => {
    if (ctl.signal.aborted) return;
    const clean = cleanProgressText(text, 120);
    if (!clean || clean === lastVisibleUpdate) return;
    lastVisibleUpdate = clean;
    emitStatus(clean);
  };

  // Live ACP plan state combining clean high-level phases + per-subagent steps.
  const planPhases = [];
  let workerPlanSteps = [];
  const syncPlan = () => {
    if (!emitPlan || ctl.signal.aborted) return;
    const entries = planPhases.map(({ content, priority, status }) => ({ content, priority, status }));
    for (const step of workerPlanSteps) {
      if (step && step.content) {
        entries.push({
          content: step.content,
          priority: step.priority || "medium",
          status: step.status || "in_progress",
        });
      }
    }
    if (entries.length) emitPlan(entries);
  };
  const setPhase = (id, content, status, priority = "medium") => {
    const existing = planPhases.find((p) => p._id === id);
    if (existing) {
      existing.content = content;
      existing.status = status;
      existing.priority = priority;
    } else {
      planPhases.push({ _id: id, content, status, priority });
    }
    syncPlan();
  };

  let watchingWorkers = false;

  const askSupervisor = async (prompt) => {
    const collected = [];
    const res = await robin.chat(
      prompt,
      {
        text: (c) => collected.push(String(c)),
      },
      {
        conversationId: supervisorConvId,
        uuid: supervisorUuid,
        signal: ctl.signal,
        modeId: supervisorMode,
        modeEnum: supervisorEnum,
        noChip: true,
      },
    );
    if (res && res.conversationId) supervisorConvId = res.conversationId;
    if (res && res.uuid) supervisorUuid = res.uuid;
    if (res && res.usedModel) {
      log(`hypervisor (neon) backend verified: ${res.usedModel}`);
      if (!/neon/i.test(res.usedModel)) {
        log(`WARNING: hypervisor call executed on unexpected model: ${res.usedModel}`);
      }
    }
    const fullText = ((res && res.text) || collected.join("\n\n") || "").trim();
    return { text: fullText, parsed: parseHydrogenSections(fullText), res };
  };

  // Non-blocking stateless 4 Neon live progress summarizer.
  const askSupervisorLivePulse = async (prompt, signal) => {
    const collected = [];
    const res = await robin.chat(
      prompt,
      { text: (c) => collected.push(String(c)) },
      {
        conversationId: null,
        uuid: null,
        signal,
        modeId: supervisorMode,
        modeEnum: supervisorEnum,
        noChip: true,
      },
    );
    return ((res && res.text) || collected.join(" ") || "").trim();
  };

  const workspaceSnapshot = buildWorkspaceSnapshot(cwd, { maxChars: 2400 });
  const historyDigest = compactSessionHistory(session.history, { maxTurns: 5 });

  // ---------------- PHASE 1: INTAKE & NEON SUBAGENT PLANNING ----------------
  setPhase("intake", "Understand request", "in_progress", "high");
  saySupervisor("Analyzing request and workspace context before launching Neon subagent(s)…");
  let initialUnderstanding = "";
  let planGoalLabel = clip(cleanUserGoal.replace(/\s+/g, " "), 54) || "Execute task";
  let currentBatch = [
    {
      id: "neon",
      modelId: "gemini-neon",
      role: planGoalLabel,
      tools: true,
      prompt: cleanUserGoal,
    },
  ];

  const hasFiniteSubagentCap = Number.isFinite(maxSubagentsPerCycle) && maxSubagentsPerCycle > 0;
  const subagentCountPhrase = hasFiniteSubagentCap ? `up to ${maxSubagentsPerCycle}` : "as many";
  const subagentArraySpec = hasFiniteSubagentCap
    ? `1..${maxSubagentsPerCycle}`
    : "1 or more (no limit on count)";

  const availableModelsGuide =
    `AVAILABLE SUBAGENTS (Neon-only — you control every subagent directly instead of relying on opaque Task Mode auto-subagents):\n` +
    `- Only "neon" subagents are allowed (every subagent runs on 4 Neon with local-dev-mcp tools).\n` +
    `- Launch 1 focused Neon subagent for sequential/simple tasks, OR ${subagentCountPhrase} parallel Neon subagents when work cleanly splits into independent scopes (never assign two parallel subagents to edit the same files).`;

  const hostOs =
    process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : "Linux";

  try {
    const intakePrompt =
      `You are the Neon Hypervisor (4 Neon), the autonomous orchestrator managing custom local Neon subagents on ${hostOs}.\n` +
      `You NEVER do the work or answer the user directly yourself — you ALWAYS delegate ALL work to one or more Neon subagents, craft exact assignments, review every subagent's results, and persist in cycles until the user's goal is completely fulfilled and verified.\n\n` +
      `${availableModelsGuide}\n\n` +
      `WORKSPACE CONTEXT:\n${workspaceSnapshot}\n\n` +
      (handoffDigest ? `PRIOR THREAD HANDOFF:\n${handoffDigest}\n\n` : "") +
      `RECENT SESSION HISTORY:\n${historyDigest}\n\n` +
      `USER REQUEST (${goalMode ? "GOAL MODE — require fresh verification evidence" : "standard"}):\n${trimText(cleanUserGoal, 3000)}\n\n` +
      `Respond using these exact plain-text section headers (no markdown bold around headers, no tools):\n` +
      `UNDERSTANDING: <1 concise sentence on what the user wants>\n` +
      `USER_UPDATE: <OPTIONAL — write SKIP unless a brief 1-line orientation genuinely helps (<=90 chars, plain text, no "Hypervisor"/"Neon")>\n` +
      `DECISION: delegate\n` +
      `SUBAGENTS: <REQUIRED: JSON array of ${subagentArraySpec} Neon subagents to run this cycle: [{"id":"short-slug","model":"neon","role":"short 2-6 word label","tools":true,"prompt":"complete concrete assignment with target files, steps, and verification criteria"}]. Always delegate all work to Neon subagents with tools:true.>`;

    const intake = await askSupervisor(intakePrompt);
    if (ctl.signal.aborted) {
      return {
        aborted: true,
        supervisorConvId,
        supervisorUuid,
        hydroConvId: supervisorConvId,
        hydroUuid: supervisorUuid,
        neonConvId,
        neonUuid,
        subagents: exportSubagentState(),
        finalText: "",
        cycleLedger: [],
      };
    }
    initialUnderstanding = intake.parsed.understanding;
    if (initialUnderstanding) {
      planGoalLabel =
        clip(initialUnderstanding.replace(/^(?:the\s+)?user\s+(?:wants\s+(?:to\s+)?|is\s+asking\s+to\s+)/i, ""), 54) ||
        planGoalLabel;
    }
    setPhase("intake", "Understand request", "completed", "high");
    if (intake.parsed.userUpdate && !isSkipText(intake.parsed.userUpdate)) {
      saySupervisor(intake.parsed.userUpdate);
      postUpdate(intake.parsed.userUpdate);
    } else if (initialUnderstanding) {
      saySupervisor(initialUnderstanding);
    }
    // Always delegate ALL work to Neon subagents — never allow direct bypass.
    if (intake.parsed.decision === "direct") {
      log("hypervisor attempted direct answer on intake; forcing delegation to Neon subagent");
      saySupervisor("Delegating work to Neon subagent rather than answering directly.");
    }
    if (intake.parsed.subagents.length > 0 || intake.parsed.neonPrompt) {
      currentBatch = resolveBatchFromParsed(intake.parsed, cleanUserGoal, planGoalLabel, maxSubagentsPerCycle);
    } else if (intake.text && intake.parsed.decision !== "direct") {
      currentBatch = [
        {
          id: "neon",
          modelId: "gemini-neon",
          role: planGoalLabel,
          tools: true,
          prompt: `${cleanUserGoal}\n\nHYPERVISOR GUIDANCE:\n${trimText(intake.text, 1600)}`,
        },
      ];
    }
  } catch (e) {
    log(`hypervisor intake failed: ${e.message}`);
    setPhase("intake", "Understand request", "completed", "high");
    saySupervisor(`Intake unavailable (${e.message}) — sending task straight to Neon subagent.`);
  }

  const bridgeSid = "gtb_" + crypto.createHash("sha256").update(sid).digest("hex").slice(0, 12);
  const bridgeHash = crypto.createHash("sha256").update(bridgeSid).digest("hex").slice(0, 10);

  // ---------------- PHASE 2: SPAWN SUBAGENT(S) -> WATCH -> REVIEW -> ITERATE ----------------
  const cycleLedger = [];
  let finalText = "";
  let totalTurnSubstantiveTools = 0;
  let consecutiveZeroToolRounds = 0;
  let consecutiveIdenticalRounds = 0;
  let lastRoundFingerprint = "";

  for (let cycle = 1; cycle <= maxCycles && !ctl.signal.aborted; cycle++) {
    const cycleTools = [];
    const cycleSigs = [];
    const cycleThoughts = [];
    const inFlightTools = new Map();
    let lastReportedToolIdx = 0;
    let lastReportedThoughtIdx = 0;
    let lastLiveUpdateAt = Date.now();
    let livePulseInFlight = false;
    let livePulseCtl = null;
    let finishingAgents = 0;
    const isParallel = currentBatch.length > 1;
    workerPlanSteps = [];

    const batchSummary = currentBatch
      .map((s) => `${s.id} (${shortModelName(s.modelId)}${s.tools ? "" : ", no-tools"})`)
      .join(", ");
    saySupervisor(
      cycle === 1
        ? `Launching Neon subagent${isParallel ? "s" : ""}: ${batchSummary}`
        : `Cycle ${cycle} Neon subagent${isParallel ? "s" : ""}: ${batchSummary}`,
    );

    // Register clean plan item per subagent in this cycle
    for (const spec of currentBatch) {
      const labelBase = spec.role || (cycle === 1 ? planGoalLabel : `Follow-up (${spec.id})`);
      const phaseLabel = `${labelBase} (${shortModelName(spec.modelId)})`;
      setPhase(`exec_${cycle}_${spec.id}`, phaseLabel, "in_progress", "high");
    }

    // Quiet-by-default live progress observer across all subagents in the cycle.
    const runLiveTick = async () => {
      if (!watchingWorkers || finishingAgents >= currentBatch.length || ctl.signal.aborted || livePulseInFlight || !liveHydrogenUpdates) {
        return;
      }
      const newTools = cycleTools.slice(lastReportedToolIdx);
      const newThoughts = cycleThoughts.slice(lastReportedThoughtIdx);
      const activeList = [...inFlightTools.values()].sort((a, b) => a.startedAt - b.startedAt);
      const newSubstantive = newTools.filter((t) => t && !META_TOOLS.has(String(t.name || "").toLowerCase()));
      const completedMajor = newSubstantive.some(
        (t) => t.status !== "in_progress" && ["edit_file", "write_file", "run_command"].includes(String(t.name || "").toLowerCase()),
      );
      const isFastTest = liveUpdateIntervalMs < 1000;
      const minToolsForPulse = isFastTest ? 1 : 4;
      const hasMeaningfulWork =
        newSubstantive.length >= minToolsForPulse || (completedMajor && newSubstantive.length >= (isFastTest ? 1 : 2));

      if (!hasMeaningfulWork) return;

      lastLiveUpdateAt = Date.now();
      lastReportedToolIdx = cycleTools.length;
      lastReportedThoughtIdx = cycleThoughts.length;

      livePulseInFlight = true;
      livePulseCtl = new AbortController();
      const onParentAbort = () => {
        try { livePulseCtl && livePulseCtl.abort(); } catch {}
      };
      ctl.signal.addEventListener("abort", onParentAbort, { once: true });
      const pulseTimeout = setTimeout(() => {
        try { livePulseCtl && livePulseCtl.abort(); } catch {}
      }, Math.min(8000, Math.max(3000, liveUpdateIntervalMs)));
      try {
        const pulsePrompt =
          `You write optional, ultra-clean progress summaries for a quiet coding UI.\n` +
          `GOAL: ${trimText(cleanUserGoal, 240)}\n` +
          `ACTIVE SUBAGENTS: ${batchSummary}\n` +
          (lastVisibleUpdate ? `PREVIOUS SUMMARY SHOWN: ${lastVisibleUpdate}\n` : "") +
          `RECENT ACTIVITY:\n${summarizeToolTrace(newSubstantive.length ? newSubstantive : newTools.slice(-6), 6)}\n` +
          (activeList.length ? `IN PROGRESS: ${activeList.map((a) => a.title).join(", ")}\n` : "") +
          (newThoughts.length ? `LATEST NOTE: ${trimText(newThoughts[newThoughts.length - 1], 160)}\n` : "") +
          `Rules:\n` +
          `- Default to SKIP. Saying nothing is completely fine and preferred whenever tool cards already tell the story.\n` +
          `- Only reply when a distinct, meaningful milestone was reached (e.g., finished auditing and started implementing, resolved a failure, or verified results).\n` +
          `- If replying, write ONE calm, plain-text sentence (<=95 chars) summarizing progress so far.\n` +
          `- Never list filenames, commands, prefixes, task IDs, cycle numbers, "Hydrogen", "Neon", or "Carbon".\n` +
          `- Otherwise reply with exactly: SKIP`;
        const raw = await askSupervisorLivePulse(pulsePrompt, livePulseCtl.signal);
        if (!watchingWorkers || finishingAgents >= currentBatch.length || ctl.signal.aborted) return;
        const clean = cleanProgressText(raw, 110);
        if (clean && clean.length >= 10) {
          postUpdate(clean);
        }
      } catch {
        // Stay quiet on transient pulse errors.
      } finally {
        clearTimeout(pulseTimeout);
        ctl.signal.removeEventListener("abort", onParentAbort);
        livePulseInFlight = false;
        livePulseCtl = null;
      }
    };

    watchingWorkers = true;
    const liveTimer =
      liveUpdateIntervalMs > 0
        ? setInterval(() => {
            if (Date.now() - lastLiveUpdateAt >= liveUpdateIntervalMs) {
              runLiveTick().catch(() => {});
            }
          }, Math.max(100, Math.min(2000, Math.floor(liveUpdateIntervalMs / 2))))
        : null;

    const runOneSubagent = async (spec, idx) => {
      const modelId = resolveSubagentModel(spec.modelId);
      const modeId = models.modeIdFor(modelId);
      const modeEnum = models.modeEnumFor(modelId);
      const modelName = shortModelName(modelId);
      const agentKey = `c${cycle}_${spec.id}_${idx}`;
      const labelBase = spec.role || (cycle === 1 ? planGoalLabel : `Follow-up (${spec.id})`);
      const phaseLabel = `${labelBase} (${modelName})`;

      // Reuse conversation & task when continuing the same subagent id on the same model
      let state = subagentState.get(spec.id);
      let isContinuation = false;
      if (state && state.modelId === modelId) {
        isContinuation = Boolean(state.conversationId);
      } else {
        state = {
          id: spec.id,
          modelId,
          conversationId: null,
          uuid: null,
          taskId: null,
          reopened: false,
          updatedAt: Date.now(),
        };
        subagentState.set(spec.id, state);
      }

      // Bridge task lifecycle for tool-enabled subagents
      let taskId = state.taskId;
      let btBefore = null;
      let reopened = false;
      if (spec.tools) {
        if (taskId) {
          try { btBefore = bridge.getTask(taskId); } catch {}
        }
        if (taskId && btBefore && (btBefore.status === "completed" || btBefore.status === "failed")) {
          const didReopen = bridge.reopenTask(
            taskId,
            `Hypervisor Cycle ${cycle} follow-up for ${spec.id}`,
          );
          if (didReopen) {
            reopened = true;
            try { btBefore = bridge.getTask(taskId); } catch {}
          } else {
            taskId = null;
            btBefore = null;
          }
        }
        if (!taskId) {
          try {
            taskId = bridge.enqueueTask({
              sessionId: `${bridgeSid}_${spec.id}`,
              cwd,
              prompt: spec.prompt,
              modelId,
              profile: goalMode ? "goal-verified" : "standard",
            });
            state.taskId = taskId;
            if (taskId) activeTaskIds.add(taskId);
            try { btBefore = bridge.getTask(taskId); } catch {}
          } catch (e) {
            log(`subagent ${spec.id} bridge enqueue failed: ${e.message}`);
          }
        } else {
          activeTaskIds.add(taskId);
        }
      }

      const stallWarning =
        isContinuation && (consecutiveZeroToolRounds > 0 || consecutiveIdenticalRounds > 0)
          ? `\nSTALL WARNING: zero-tool streak=${consecutiveZeroToolRounds}, repeated-round streak=${consecutiveIdenticalRounds}. Take a NEW concrete tool action now.`
          : "";

      const promptToWorker = isContinuation
        ? buildWorkerFollowUp({
            taskId,
            status: btBefore ? btBefore.status : "running",
            workerPrompt: spec.prompt,
            modelId,
            agentId: spec.id,
            tools: spec.tools,
            parallel: isParallel,
            stallWarning,
            cycle,
            reopened,
          })
        : buildWorkerEnvelope({
            taskId,
            bridgeHash,
            cwd,
            workerPrompt: spec.prompt,
            modelId,
            agentId: spec.id,
            role: spec.role,
            tools: spec.tools,
            parallel: isParallel,
            goalMode,
            cycle,
          });

      const agentTools = [];
      const agentSigs = [];
      const agentTexts = [];
      let agentMarkedFinishing = false;
      let res = null;
      let totalInnerToolCalls = 0;
      let lastUsedModel = null;
      let nextPrompt = promptToWorker;

      // Persistent inner subagent loop: recover automatically from transient
      // gRPC disconnects, unclaimed ("queued") tasks, or prose-only / meta-only
      // premature stops before handing control back to Hydrogen's review cycle.
      try {
        for (let innerAttempt = 0; innerAttempt <= maxSubagentInnerRetries && !ctl.signal.aborted; innerAttempt++) {
          const toolsBeforeAttempt = agentTools.length;
          const attemptKey = innerAttempt === 0 ? agentKey : `${agentKey}_r${innerAttempt}`;
          let attemptRes = null;
          try {
            attemptRes = await robin.chat(
              nextPrompt,
              {
                text: (c) => agentTexts.push(String(c)),
                thought: (t) => {
                  const clean = String(t || "").trim();
                  if (!clean) return;
                  cycleThoughts.push(clean);
                  emitThought(`${modelName}${isParallel ? ` (${spec.id})` : ""}: ${clean}`);
                },
                plan: (entries) => {
                  if (!isParallel && Array.isArray(entries) && entries.length) {
                    workerPlanSteps = entries;
                    syncPlan();
                  }
                },
                toolStart: (ev) => {
                  const fmt = parseToolEvent(ev);
                  const lowerTool = fmt.toolName.toLowerCase();
                  if ((lowerTool === "t3_complete_task" || lowerTool === "t3_fail_task") && !agentMarkedFinishing) {
                    agentMarkedFinishing = true;
                    finishingAgents++;
                    if (finishingAgents >= currentBatch.length && livePulseCtl) {
                      try { livePulseCtl.abort(); } catch {}
                    }
                  }
                  const detailStr = typeof ev.detail === "string" ? ev.detail : JSON.stringify(ev.detail || "");
                  const namespacedCallId = ev.callId ? `${attemptKey}:${ev.callId}` : undefined;
                  const key = namespacedCallId || `${attemptKey}:${fmt.toolName}_${agentTools.length}`;
                  const sig = `${spec.id}:${fmt.toolName}:${detailStr.slice(0, 180)}`;
                  agentSigs.push(sig);
                  cycleSigs.push(sig);
                  const entry = {
                    callId: key,
                    agentId: spec.id,
                    modelName,
                    name: fmt.toolName,
                    title: fmt.title,
                    detail: detailStr.slice(0, 240),
                    status: "in_progress",
                    output: "",
                  };
                  agentTools.push(entry);
                  cycleTools.push(entry);
                  inFlightTools.set(key, { key, title: fmt.title, toolName: fmt.toolName, startedAt: Date.now() });
                  emitToolStart(namespacedCallId ? { ...ev, callId: namespacedCallId } : ev);
                  if (lowerTool === "t3_report_progress" && fmt.toolArgs) {
                    if (fmt.toolArgs.thought) {
                      emitThought(`${modelName}: ${String(fmt.toolArgs.thought).trim()}`);
                    }
                    if (fmt.toolArgs.message_chunk && finishingAgents < currentBatch.length) {
                      const msgChunk = String(fmt.toolArgs.message_chunk).trim();
                      if (msgChunk && !isSkipText(msgChunk)) {
                        lastLiveUpdateAt = Date.now();
                        lastReportedToolIdx = cycleTools.length;
                        postUpdate(msgChunk);
                      }
                    }
                  }
                },
                tool: (ev) => {
                  const fmt = parseToolEvent(ev);
                  const namespacedCallId = ev.callId ? `${attemptKey}:${ev.callId}` : undefined;
                  let entry = namespacedCallId ? agentTools.find((x) => x.callId === namespacedCallId) : null;
                  if (!entry) {
                    entry = [...agentTools]
                      .reverse()
                      .find((x) => (x.name === fmt.toolName || x.name === ev.name) && x.status === "in_progress");
                  }
                  if (entry) {
                    entry.status = ev.status || "ok";
                    const outStr =
                      typeof ev.output === "string" && ev.output
                        ? ev.output
                        : typeof ev.detail === "string"
                          ? ev.detail
                          : JSON.stringify(ev.detail || "");
                    entry.output = outStr.slice(0, 240);
                    inFlightTools.delete(entry.callId);
                  } else if (namespacedCallId) {
                    inFlightTools.delete(namespacedCallId);
                  }
                  emitTool(namespacedCallId ? { ...ev, callId: namespacedCallId } : ev);
                },
              },
              {
                conversationId: state.conversationId,
                uuid: state.uuid,
                signal: ctl.signal,
                modeId,
                modeEnum,
                noChip: !spec.tools,
              },
            );
          } catch (e) {
            log(`subagent ${spec.id} (${modelName}) error: ${e.message}`);
            attemptRes = {
              text: "",
              conversationId: state.conversationId,
              uuid: state.uuid,
              toolCalls: 0,
              grpcError: e.message || String(e),
              usedModel: null,
            };
          }

          res = attemptRes;
          if (attemptRes && attemptRes.conversationId) state.conversationId = attemptRes.conversationId;
          if (attemptRes && attemptRes.uuid) state.uuid = attemptRes.uuid;
          if (attemptRes && attemptRes.usedModel) lastUsedModel = attemptRes.usedModel;
          if (attemptRes && typeof attemptRes.toolCalls === "number") totalInnerToolCalls += attemptRes.toolCalls;

          if (ctl.signal.aborted) break;

          // Check whether this subagent needs an immediate in-place retry/nudge
          let btNow = null;
          if (taskId) {
            try { btNow = bridge.getTask(taskId); } catch {}
          }
          const statusNow = btNow ? btNow.status : spec.tools ? "none" : "direct";
          if (["completed", "failed", "cancelled"].includes(statusNow)) break;

          const attemptTools = agentTools.slice(toolsBeforeAttempt);
          const attemptSubstantive = countSubstantiveTools(attemptTools);
          const attemptEffectiveWork =
            attemptTools.length > 0
              ? attemptSubstantive
              : attemptRes && typeof attemptRes.toolCalls === "number"
                ? attemptRes.toolCalls
                : 0;

          const hasGrpc = Boolean(attemptRes && attemptRes.grpcError);
          const needsClaimRetry = Boolean(spec.tools && taskId && statusNow === "queued");
          const needsZeroWorkNudge = Boolean(spec.tools && taskId && statusNow === "running" && attemptEffectiveWork === 0);
          const needsNoToolsRetry = Boolean(!spec.tools && hasGrpc);

          if ((hasGrpc || needsClaimRetry || needsZeroWorkNudge || needsNoToolsRetry) && innerAttempt < maxSubagentInnerRetries) {
            const reason = hasGrpc
              ? `transport error (${attemptRes.grpcError})`
              : needsClaimRetry
                ? "task still queued/unclaimed"
                : "stopped with zero substantive tool calls";
            log(`subagent ${spec.id} (${modelName}) inner retry ${innerAttempt + 1}/${maxSubagentInnerRetries}: ${reason}`);
            if (hasGrpc) {
              await new Promise((r) => setTimeout(r, 1200));
              if (ctl.signal.aborted) break;
            }
            nextPrompt = buildWorkerFollowUp({
              taskId,
              status: statusNow,
              workerPrompt: spec.prompt,
              modelId,
              agentId: spec.id,
              tools: spec.tools,
              parallel: isParallel,
              stallWarning: hasGrpc
                ? `\nPrevious turn hit a transient connection error — resume immediately where you left off.`
                : `\nSTALL WARNING: You stopped without executing substantive local-dev-mcp work (${reason}). Do NOT emit prose-only status — immediately chain the needed tool calls and finish with t3_complete_task.`,
              cycle,
              reopened: false,
            });
            continue;
          }
          break;
        }
      } finally {
        if (!agentMarkedFinishing) {
          agentMarkedFinishing = true;
          finishingAgents++;
        }
        setPhase(`exec_${cycle}_${spec.id}`, phaseLabel, "completed", "high");
      }

      state.updatedAt = Date.now();
      if (spec.id === "neon" && modelId === "gemini-neon") {
        if (state.conversationId) neonConvId = state.conversationId;
        if (state.uuid) neonUuid = state.uuid;
      }

      let bt = null;
      let bridgeEvents = [];
      if (taskId) {
        try { bt = bridge.getTask(taskId); } catch {}
        try { bridgeEvents = bridge.getTaskEvents(taskId, 12); } catch {}
      }
      const toolCount = totalInnerToolCalls > 0 ? totalInnerToolCalls : agentTools.length;
      const substantiveTools = countSubstantiveTools(agentTools);
      const effectiveWorkTools = agentTools.length > 0 ? substantiveTools : toolCount;
      const chatOutput = ((res && res.text) || agentTexts.join("\n\n") || "").trim();
      const bridgeFinal = bt && bt.final_response ? String(bt.final_response).trim() : "";
      const bridgeStatus = bt ? bt.status : spec.tools ? "none" : "direct";

      return {
        spec,
        state,
        modelId,
        modelName,
        taskId,
        bt,
        bridgeEvents,
        bridgeStatus,
        bridgeFinal,
        chatOutput,
        tools: agentTools,
        sigs: agentSigs,
        toolCount,
        effectiveWorkTools,
        grpcError: (res && res.grpcError) || null,
        usedModel: lastUsedModel || (res && res.usedModel) || null,
      };
    };

    let results = [];
    try {
      results = await Promise.all(currentBatch.map((spec, idx) => runOneSubagent(spec, idx)));
    } finally {
      watchingWorkers = false;
      if (liveTimer) clearInterval(liveTimer);
      if (livePulseCtl) {
        try { livePulseCtl.abort(); } catch {}
      }
      workerPlanSteps = [];
      syncPlan();
    }

    if (ctl.signal.aborted) break;

    const anyGrpcError = results.some((r) => Boolean(r.grpcError));
    if (anyGrpcError) {
      const errs = results.filter((r) => r.grpcError).map((r) => `${r.spec.id}: ${r.grpcError}`).join("; ");
      log(`hypervisor cycle ${cycle} grpc error: ${errs}`);
      saySupervisor(`Subagent transport error (${errs}); retrying…`);
      await new Promise((r) => setTimeout(r, 1200));
      if (ctl.signal.aborted) break;
    }

    if (results.some((r) => r.bt && r.bt.status === "cancelled")) {
      saySupervisor("Task was cancelled.");
      finalText = results.map((r) => r.bridgeFinal || r.chatOutput).filter(Boolean).join("\n\n");
      break;
    }

    const totalToolCalls = results.reduce((sum, r) => sum + r.toolCount, 0);
    const totalEffectiveWork = results.reduce((sum, r) => sum + r.effectiveWorkTools, 0);
    totalTurnSubstantiveTools += totalEffectiveWork;
    const anyNoToolsOutput = results.some((r) => !r.spec.tools && r.chatOutput.length >= 20);
    const incompleteToolAgents = results.filter(
      (r) => r.spec.tools && r.taskId && ["queued", "running"].includes(r.bridgeStatus),
    );
    const allCompleted = results.every((r) => r.bridgeStatus === "completed" || r.bridgeStatus === "direct");

    const roundFingerprint = results
      .map((r) => `${r.spec.id}@${r.modelId}:${r.sigs.join("|")}::${(r.bridgeFinal || r.chatOutput).slice(0, 160)}`)
      .join("||");

    if (!anyGrpcError) {
      consecutiveZeroToolRounds =
        totalEffectiveWork === 0 && !anyNoToolsOutput && !allCompleted ? consecutiveZeroToolRounds + 1 : 0;
      consecutiveIdenticalRounds =
        roundFingerprint && roundFingerprint === lastRoundFingerprint ? consecutiveIdenticalRounds + 1 : 0;
      lastRoundFingerprint = roundFingerprint;
    }

    if (consecutiveZeroToolRounds >= maxStallRounds || consecutiveIdenticalRounds >= maxStallRounds) {
      const stallReason = `Subagent(s) stalled after ${cycle} cycle(s) (zero-tool streak=${consecutiveZeroToolRounds}, repeated-round streak=${consecutiveIdenticalRounds}).`;
      log(stallReason);
      saySupervisor(stallReason);
      for (const r of results) {
        if (r.taskId && !["completed", "failed", "cancelled"].includes(r.bridgeStatus)) {
          try { bridge.failTask(r.taskId, stallReason); } catch {}
        }
      }
      finalText =
        results.map((r) => r.bridgeFinal || r.chatOutput).filter(Boolean).join("\n\n") || stallReason;
      cycleLedger.push({ cycle, goal: trimText(batchSummary, 240), outcome: stallReason });
      break;
    }

    // ---------------- PHASE 3: NEON HYPERVISOR REVIEWS SUBAGENT RESULTS ----------------
    setPhase(`review_${cycle}`, cycle === 1 ? "Verify results" : `Verify pass ${cycle}`, "in_progress", "high");
    saySupervisor(`Reviewing Cycle ${cycle} results from ${results.length} Neon subagent(s) (${totalToolCalls} tool calls)…`);

    const subagentReports = results
      .map((r) => {
        const header = `### Subagent "${r.spec.id}" (requested: ${r.modelName}${r.usedModel ? `, verified backend: ${r.usedModel}` : ""}, tools=${r.spec.tools})`;
        const lines = [
          header,
          `- Assignment: ${trimText(r.spec.prompt, 700)}`,
          `- Bridge task status: ${r.bridgeStatus}${r.bt && r.bt.error ? ` (error: ${r.bt.error})` : ""}`,
          `- Tool calls: ${r.toolCount} (${r.effectiveWorkTools} substantive)`,
        ];
        if (r.grpcError) lines.push(`- Transport error: ${r.grpcError}`);
        if (r.tools.length) lines.push(`- Tool trace:\n${summarizeToolTrace(r.tools, 10)}`);
        if (r.bridgeEvents.length) lines.push(`- Bridge events:\n${r.bridgeEvents.slice(-8).join("\n")}`);
        const bridgeBudget = results.length > 6 ? 900 : results.length > 1 ? 1800 : 2800;
        const chatBudget = results.length > 6 ? 600 : results.length > 1 ? 1200 : 1800;
        lines.push(
          `- Bridge final_response:\n${trimText(r.bridgeFinal, bridgeBudget) || "(none)"}`,
        );
        lines.push(`- Chat output:\n${trimText(r.chatOutput, chatBudget) || "(none)"}`);
        return lines.join("\n");
      })
      .join("\n\n");

    const knownSubagentsLine = [...subagentState.values()]
      .map((s) => `${s.id} (Neon${s.conversationId ? ", active session" : ""})`)
      .join(", ");

    const reviewPrompt =
      `You are the Neon Hypervisor (4 Neon) reviewing Neon subagent results after Cycle ${cycle}/${maxCycles}.\n` +
      `Decide whether the user's ORIGINAL GOAL is genuinely satisfied with fresh evidence, or whether to launch follow-up Neon subagent(s).\n\n` +
      `${availableModelsGuide}\n` +
      `EXISTING SUBAGENT IDS (reuse id to continue its conversation, or pick a new id for a fresh Neon subagent): ${knownSubagentsLine || "(none)"}\n\n` +
      `ORIGINAL USER GOAL:\n${trimText(cleanUserGoal, 1600)}\n\n` +
      `CYCLE ${cycle} SUBAGENT REPORTS (zero-work streak=${consecutiveZeroToolRounds}, repeated streak=${consecutiveIdenticalRounds}):\n\n` +
      `${subagentReports}\n\n` +
      `Reply using these exact plain-text section headers (no markdown bold around headers, no tools):\n` +
      `USER_UPDATE: <OPTIONAL — write SKIP unless reprompting and a brief 1-line progress summary helps (<=95 chars, plain text, no "Hypervisor"/"Neon")>\n` +
      `DECISION: done | reprompt | blocked\n` +
      `SUBAGENTS: <required if DECISION is reprompt: JSON array of ${subagentArraySpec} Neon subagents for the next cycle: [{"id":"slug","model":"neon","role":"short label","tools":true,"prompt":"exact next instructions"}]>\n` +
      `FINAL_RESPONSE: <if DECISION is done: synthesize the complete Markdown answer from all subagents (or leave blank when a single subagent's bridge final_response is already complete and verified)>\n` +
      `STRICT RULES:\n` +
      `- Choose "done" ONLY if the user's goal is actually fulfilled with real evidence (if a subagent stopped early or skipped verification, choose "reprompt").\n` +
      `- Even if a subagent called t3_complete_task, choose "reprompt" if requirements were missed, bugs remain, or tests were not run.\n` +
      `- Choose "blocked" only if genuinely impossible without user action.`;

    let decision = "";
    let parsedReview = null;
    try {
      let review;
      try {
        review = await askSupervisor(reviewPrompt);
      } catch (firstErr) {
        if (ctl.signal.aborted) throw firstErr;
        log(`hypervisor review transient failure on cycle ${cycle} (${firstErr.message}); retrying once`);
        await new Promise((r) => setTimeout(r, 800));
        review = await askSupervisor(reviewPrompt);
      }
      parsedReview = review.parsed;
      decision = parsedReview.decision;
      if (parsedReview.userUpdate && !isSkipText(parsedReview.userUpdate)) {
        saySupervisor(parsedReview.userUpdate);
      }
    } catch (e) {
      log(`hypervisor review failed on cycle ${cycle}: ${e.message}`);
      saySupervisor(`Review unavailable (${e.message}) — falling back to bridge status.`);
      decision = allCompleted ? "done" : results.some((r) => r.bridgeStatus === "failed") ? "blocked" : "reprompt";
    }

    if (!["done", "reprompt", "blocked"].includes(decision)) {
      if (decision === "continue" || decision === "retry" || decision === "correct") decision = "reprompt";
      else if (decision === "complete" || decision === "completed" || decision === "accept") decision = "done";
      else decision = allCompleted ? "done" : "reprompt";
    }

    // Strict Completion Gate: keep the loop persisting if the Hypervisor tries to
    // declare "done" while tool-enabled subagents haven't finished their tasks,
    // hit transport errors, or produced zero substantive work.
    let completionGateReason = "";
    if (decision === "done") {
      if (incompleteToolAgents.length > 0) {
        completionGateReason = `subagent(s) still unfinished (${incompleteToolAgents.map((r) => `${r.spec.id}:${r.bridgeStatus}`).join(", ")})`;
      } else if (anyGrpcError && !allCompleted) {
        completionGateReason = "a subagent ended on a transport error without completing";
      } else if (
        results.some((r) => r.spec.tools) &&
        totalTurnSubstantiveTools === 0 &&
        !results.some((r) => r.bridgeStatus === "completed")
      ) {
        completionGateReason = "zero substantive subagent tool work completed so far";
      }
      if (completionGateReason) {
        log(`hypervisor completion gate overrode done -> reprompt on cycle ${cycle}: ${completionGateReason}`);
        saySupervisor(`Not done yet (${completionGateReason}) — continuing Neon subagent loop.`);
        decision = "reprompt";
      }
    }
    setPhase(`review_${cycle}`, cycle === 1 ? "Verify results" : `Verify pass ${cycle}`, "completed", "high");

    cycleLedger.push({
      cycle,
      goal: trimText(batchSummary, 200),
      outcome: `${decision} (${totalToolCalls} tools)${parsedReview && parsedReview.userUpdate && !isSkipText(parsedReview.userUpdate) ? ": " + trimText(parsedReview.userUpdate, 180) : ""}`,
    });

    if (decision === "done") {
      const combinedWorkerFinal = results
        .map((r) => {
          const body = r.bridgeFinal || r.chatOutput;
          if (!body) return "";
          return results.length > 1 ? `## ${r.spec.role || r.spec.id} (${r.modelName})\n\n${body}` : body;
        })
        .filter(Boolean)
        .join("\n\n");

      finalText = (parsedReview && parsedReview.finalResponse) || combinedWorkerFinal;
      if (results.length === 1 && results[0].bt && results[0].bt.summary && finalText && !finalText.includes(results[0].bt.summary)) {
        finalText += `\n\n---\n**Summary:** ${results[0].bt.summary}`;
      }
      for (const r of results) {
        if (r.taskId && r.bridgeStatus !== "completed" && finalText) {
          try {
            bridge.completeTask(
              r.taskId,
              r.bridgeFinal || r.chatOutput || finalText,
              (parsedReview && !isSkipText(parsedReview.userUpdate) && parsedReview.userUpdate) || "Completed via Neon Hypervisor",
            );
          } catch {}
        }
      }
      if (!finalText && parsedReview && parsedReview.userUpdate && !isSkipText(parsedReview.userUpdate)) {
        postUpdate(parsedReview.userUpdate);
      }
      saySupervisor("Goal verified — delivering final response.");
      break;
    }

    if (decision === "blocked") {
      const reason =
        (parsedReview && (parsedReview.finalResponse || (!isSkipText(parsedReview.userUpdate) && parsedReview.userUpdate))) ||
        results.map((r) => r.bt && r.bt.error).filter(Boolean).join("; ") ||
        "Blocked per Neon Hypervisor.";
      for (const r of results) {
        if (r.taskId && !["failed", "cancelled"].includes(r.bridgeStatus)) {
          try { bridge.failTask(r.taskId, trimText(reason, 500)); } catch {}
        }
      }
      finalText =
        (parsedReview && parsedReview.finalResponse) ||
        results.map((r) => r.bridgeFinal || r.chatOutput).filter(Boolean).join("\n\n") ||
        reason;
      saySupervisor(`Stopped (blocked): ${trimText(reason, 180)}`);
      break;
    }

    // decision === "reprompt" — stay silent unless Hypervisor provided a real summary
    if (parsedReview && parsedReview.userUpdate && !isSkipText(parsedReview.userUpdate)) {
      postUpdate(parsedReview.userUpdate);
    }

    if (cycle >= maxCycles) {
      saySupervisor(`Reached max cycle limit (${maxCycles}) — returning best available result.`);
      finalText =
        results.map((r) => r.bridgeFinal || r.chatOutput).filter(Boolean).join("\n\n") ||
        (parsedReview && parsedReview.userUpdate) ||
        "Reached hypervisor cycle limit.";
      for (const r of results) {
        if (r.taskId && !["completed", "failed", "cancelled"].includes(r.bridgeStatus)) {
          try { bridge.failTask(r.taskId, `Reached max hypervisor cycles (${maxCycles})`); } catch {}
        }
      }
      break;
    }

    const fallbackFollowUp = completionGateReason
      ? `Your previous pass stopped early (${completionGateReason}). Do NOT stop early — immediately execute the remaining local-dev-mcp tool calls, verify with fresh evidence, and call t3_complete_task:\n${trimText(cleanUserGoal, 1200)}`
      : `Continue working on the user's goal until every requirement is complete and verified with fresh evidence:\n${trimText(cleanUserGoal, 1200)}`;
    if (!completionGateReason && parsedReview && (parsedReview.subagents.length > 0 || parsedReview.neonPrompt)) {
      currentBatch = resolveBatchFromParsed(parsedReview, fallbackFollowUp, "", maxSubagentsPerCycle);
    } else if (incompleteToolAgents.length > 0) {
      // Keep ALL unfinished tool-enabled subagents persisting on their existing conversations & tasks
      currentBatch = incompleteToolAgents.map((r) => ({
        id: r.spec.id,
        modelId: r.modelId,
        role: r.spec.role || "",
        tools: r.spec.tools,
        prompt: fallbackFollowUp,
      }));
    } else {
      // Continue previous subagents if review gave no explicit next batch
      const targets = results.length ? results : [{ spec: { id: "neon", role: "", tools: true }, modelId: "gemini-neon" }];
      const nextTargets = hasFiniteSubagentCap ? targets.slice(0, maxSubagentsPerCycle) : targets;
      currentBatch = nextTargets.map((r) => ({
        id: (r.spec && r.spec.id) || "neon",
        modelId: r.modelId || "gemini-neon",
        role: (r.spec && r.spec.role) || "",
        tools: r.spec ? r.spec.tools : true,
        prompt: fallbackFollowUp,
      }));
    }
  }

  return {
    aborted: ctl.signal.aborted,
    taskId: [...activeTaskIds][0] || null,
    taskIds: [...activeTaskIds],
    supervisorConvId,
    supervisorUuid,
    hydroConvId: supervisorConvId,
    hydroUuid: supervisorUuid,
    neonConvId,
    neonUuid,
    subagents: exportSubagentState(),
    finalText,
    cycleLedger,
  };
}

module.exports = {
  runHypervisorTurn,
  parseHydrogenSections,
  parseSubagentSpecs,
  resolveSubagentModel,
  shortModelName,
  summarizeToolTrace,
  buildWorkerEnvelope,
  buildWorkerFollowUp,
  buildNeonEnvelope,
  buildNeonFollowUp,
};

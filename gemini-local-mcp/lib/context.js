// Compact, structured context helpers for models and sessions.
// 1. Builds a fast, bounded local workspace snapshot (cwd, git branch/status,
//    top-level entries, CONTEXT.md / AGENTS.md / README.md / package.json hints)
//    so Hydrogen immediately understands what's going on without burning a turn.
// 2. Builds a compact rolling ledger of session turns & hypervisor cycle digests
//    so neither acp-sessions.json nor prompts bloat over long sessions.

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-portable",
  "build",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".cache",
  "target",
]);

function trimText(text, maxChars) {
  const s = String(text || "").trim();
  if (!maxChars || s.length <= maxChars) return s;
  const head = Math.floor(maxChars * 0.65);
  const tail = Math.max(0, maxChars - head - 28);
  return `${s.slice(0, head)}\n[... ${s.length - head - tail} chars omitted ...]\n${tail ? s.slice(-tail) : ""}`.trim();
}

// Strip T3 Code harness boilerplate (<t3_code_instructions>, <runtime_info>,
// massive multi-KB thread handoff dumps) so Hydrogen and Neon see the user's
// actual request + concise recent context instead of 14KB of wrapper noise.
function stripHarnessBoilerplate(raw) {
  let s = String(raw || "").trim();
  if (!s) return { userPrompt: "", handoffDigest: "", rawLength: 0 };
  const rawLength = s.length;

  // 1) Remove <t3_code_instructions>...</t3_code_instructions> and <runtime_info>...</runtime_info>
  s = s.replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, "").trim();
  s = s.replace(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, "").trim();

  // 2) Unwrap <user_request>...</user_request> if present
  const ur = s.match(/<user_request>([\s\S]*?)<\/user_request>/i);
  if (ur) s = ur[1].trim();

  // 3) If a T3 provider context handoff precedes "User message:", separate them
  let handoffDigest = "";
  const umIdx = s.lastIndexOf("\nUser message:\n");
  if (umIdx >= 0 && /Context handoff\s*\(/i.test(s.slice(0, umIdx))) {
    const handoffRaw = s.slice(0, umIdx).trim();
    const userMsg = s.slice(umIdx + "\nUser message:\n".length).trim();
    // Keep only compact historical user/assistant message snippets (drop giant tool payloads)
    const msgLines = [];
    const blocks = handoffRaw.split(/\n(?=\[Historical )/);
    for (const blk of blocks) {
      if (!blk.startsWith("[Historical ")) continue;
      if (!/user_message|assistant_message/i.test(blk.slice(0, 140))) continue;
      const nl = blk.indexOf("\n");
      if (nl < 0) continue;
      const role = /user_message/i.test(blk.slice(0, nl)) ? "User" : "Assistant";
      const body = trimText(blk.slice(nl + 1).replace(/\s+/g, " "), 240);
      if (body) msgLines.push(`- ${role}: ${body}`);
    }
    handoffDigest = trimText(msgLines.slice(-6).join("\n"), 1200);
    s = userMsg;
  }

  return { userPrompt: s.trim() || String(raw || "").trim(), handoffDigest, rawLength };
}

function readSmallFile(filePath, maxChars = 1200) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const fd = fs.openSync(filePath, "r");
    try {
      const readLen = Math.min(stat.size, maxChars * 2);
      const buf = Buffer.alloc(readLen);
      const n = fs.readSync(fd, buf, 0, readLen, 0);
      return trimText(buf.subarray(0, n).toString("utf8"), maxChars);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function safeGit(cwd, args) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 1500,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function buildWorkspaceSnapshot(cwd, { maxChars = 2400 } = {}) {
  if (!cwd || !fs.existsSync(cwd)) return `cwd: ${cwd || "(unknown)"} (not accessible)`;
  const lines = [`cwd: ${cwd}`];

  // Git branch + compact dirty summary (fast, 1.5s cap)
  const branch = safeGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch) {
    const status = safeGit(cwd, ["status", "--short"]);
    const statusLines = status ? status.split(/\r?\n/).filter(Boolean) : [];
    const dirty =
      statusLines.length === 0
        ? "clean"
        : `${statusLines.length} changed (${statusLines.slice(0, 8).join("; ")}${statusLines.length > 8 ? "; ..." : ""})`;
    lines.push(`git: branch=${branch} | ${dirty}`);
  }

  // Top-level entries (dirs first, capped)
  try {
    const entries = fs
      .readdirSync(cwd, { withFileTypes: true })
      .filter((e) => !IGNORED_DIRS.has(e.name))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const shown = entries.slice(0, 32).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    if (entries.length > 32) shown.push(`(+${entries.length - 32} more)`);
    lines.push(`files: ${shown.join(", ") || "(empty)"}`);
  } catch {}

  // Compact manifest hint (package.json / pyproject.toml)
  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const scripts = pkg.scripts ? Object.keys(pkg.scripts).slice(0, 10).join(", ") : "";
      lines.push(`package.json: name=${pkg.name || "?"} version=${pkg.version || "?"}${scripts ? ` scripts=[${scripts}]` : ""}`);
    } catch {}
  }

  // Prefer CONTEXT.md -> AGENTS.md -> README.md (check cwd and parent once for monorepo/subproject)
  const docCandidates = [
    path.join(cwd, "CONTEXT.md"),
    path.join(cwd, "AGENTS.md"),
    path.join(cwd, "HANDOFF.md"),
    path.join(path.dirname(cwd), "CONTEXT.md"),
    path.join(cwd, "README.md"),
  ];
  for (const cand of docCandidates) {
    const text = readSmallFile(cand, 1100);
    if (text) {
      const rel = path.relative(cwd, cand) || path.basename(cand);
      lines.push(`doc (${rel}):\n${text}`);
      break;
    }
  }

  return trimText(lines.join("\n"), maxChars);
}

function compactSessionHistory(history, { maxTurns = 6, maxUserChars = 240, maxAssistantChars = 320 } = {}) {
  if (!Array.isArray(history) || !history.length) return "(none)";
  const recent = history.slice(-maxTurns);
  return recent
    .map((t, idx) => {
      const u = trimText(String((t && t.user) || "").replace(/\s+/g, " "), maxUserChars);
      const a = trimText(String((t && t.assistant) || "").replace(/\s+/g, " "), maxAssistantChars);
      return `Turn ${idx + 1}: U: ${u || "(empty)"} | A: ${a || "(empty)"}`;
    })
    .join("\n");
}

function compactHistoryEntry(user, assistant) {
  return {
    user: trimText(user, 2000),
    assistant: trimText(assistant, 4000),
    at: Date.now(),
  };
}

function compactSessionData(session) {
  if (!session || typeof session !== "object") return session;
  if (Array.isArray(session.history)) {
    session.history = session.history.slice(-24).map((h) => ({
      user: trimText(h && h.user, 2000),
      assistant: trimText(h && h.assistant, 4000),
      ...(h && h.at ? { at: h.at } : {}),
    }));
  }
  if (Array.isArray(session.contextLedger)) {
    session.contextLedger = session.contextLedger.slice(-16).map((item) => ({
      cycle: item.cycle,
      goal: trimText(item.goal, 240),
      outcome: trimText(item.outcome, 400),
      at: item.at || Date.now(),
    }));
  }
  if (session.subagents && typeof session.subagents === "object") {
    const kept = {};
    const entries = Object.entries(session.subagents)
      .filter(([, rec]) => rec && typeof rec === "object" && rec.conversationId)
      .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
    for (const [id, rec] of entries) {
      kept[id] = {
        modelId: String(rec.modelId || "gemini-neon"),
        conversationId: String(rec.conversationId),
        ...(rec.uuid ? { uuid: String(rec.uuid) } : {}),
        updatedAt: rec.updatedAt || Date.now(),
      };
    }
    session.subagents = kept;
  }
  if (session.ultracodeState && typeof session.ultracodeState === "object") {
    const u = session.ultracodeState;
    const tasks = {};
    if (u.tasks && typeof u.tasks === "object") {
      for (const [tid, rec] of Object.entries(u.tasks)) {
        if (!rec || typeof rec !== "object") continue;
        tasks[tid] = {
          id: String(rec.id || tid),
          taskId: String(rec.taskId || tid),
          title: trimText(rec.title || tid, 120),
          role: String(rec.role || "general"),
          isolation: String(rec.isolation || "shared"),
          model: String(rec.model || "gemini-neon"),
          providerInstanceId: String(rec.providerInstanceId || "gemini-task-mode"),
          childThreadId: rec.childThreadId ? String(rec.childThreadId) : null,
          link: rec.link ? String(rec.link) : null,
          status: String(rec.status || "running"),
          summary: rec.summary ? trimText(rec.summary, 3500) : null,
          wave: Number(rec.wave || 1),
          ...(rec.startedAt ? { startedAt: rec.startedAt } : {}),
          ...(rec.completedAt ? { completedAt: rec.completedAt } : {}),
        };
      }
    }
    const completedHistory = Array.isArray(u.completedHistory)
      ? u.completedHistory.slice(-8).map((w) => ({
          wave: Number(w && w.wave) || 1,
          tasks: Array.isArray(w && w.tasks)
            ? w.tasks.map((t) => ({
                id: String((t && t.id) || ""),
                title: trimText(t && t.title, 120),
                status: String((t && t.status) || "completed"),
                link: t && t.link ? String(t.link) : null,
                summary: trimText(t && t.summary, 1200),
              }))
            : [],
        }))
      : [];
    session.ultracodeState = {
      active: Boolean(u.active),
      orchestratorModelId: String(u.orchestratorModelId || "gemini-neon"),
      userGoal: trimText(u.userGoal, 4000),
      goalMode: Boolean(u.goalMode),
      wave: Number(u.wave || 1),
      maxWaves: Number(u.maxWaves || 8),
      planSummary: trimText(u.planSummary, 300),
      orchestratorConvId: u.orchestratorConvId ? String(u.orchestratorConvId) : null,
      orchestratorUuid: u.orchestratorUuid ? String(u.orchestratorUuid) : null,
      tasks,
      completedHistory,
      pendingSteeringNote: trimText(u.pendingSteeringNote, 1000),
      ...(u.startedAt ? { startedAt: u.startedAt } : {}),
    };
  }
  return session;
}

module.exports = {
  trimText,
  stripHarnessBoilerplate,
  buildWorkspaceSnapshot,
  compactSessionHistory,
  compactHistoryEntry,
  compactSessionData,
};

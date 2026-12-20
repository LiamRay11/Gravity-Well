// ACP (Agent Client Protocol) provider over NDJSON stdio, backed by the Robin
// client. Lets T3 Code spawn this app directly — no bridge, no browser.
//
// Methods: initialize, authenticate, session/new, session/load, session/list,
//          session/set_model, session/set_config_option, session/prompt,
//          session/cancel.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const models = require("./models");
const bridge = require("./bridge");
const { compactHistoryEntry, compactSessionData, stripHarnessBoilerplate } = require("./context");
const { runHypervisorTurn } = require("./hypervisor");
const { runUltracodeTurn, cancelUltracodeTasks } = require("./ultracode");
const { T3McpClient } = require("./t3mcp");
const { parseToolEvent } = require("./toolfmt");

const META_TOOLS = new Set(["list_mcp", "pwd", "t3_claim_task", "t3_report_progress", "t3_check_messages", "t3_wait_for_task"]);
// Internal plumbing tools tracked for orchestration/stall detection but hidden
// from T3 Code's visible tool timeline so users only see real workspace actions.
const HIDDEN_UI_TOOLS = new Set([
  "list_mcp",
  "pwd",
  "t3_claim_task",
  "t3_report_progress",
  "t3_check_messages",
  "t3_complete_task",
  "t3_fail_task",
  "t3_wait_for_task",
]);
function extractToolName(ev) {
  return parseToolEvent(ev).toolName;
}

const SERVER_NAME = "gravity-well";
const SERVER_VERSION = "2.0.3";
const HOST_OS =
  process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : "Linux";

const AVAILABLE_COMMANDS = [
  {
    name: "goal",
    description:
      "Run this turn as a persistent goal: lock a Goal Contract, keep fixing and verifying until every requirement has fresh evidence, and finish with a Verification Ledger.",
    input: { type: "text", hint: "What should be achieved?" },
  },
  {
    name: "ultracode",
    description:
      "Run this turn in Ultracode mode (Neon / Carbon): decompose complex work and delegate parallel subagents via T3 Code delegate_task, then review and synthesize.",
    input: { type: "text", hint: "What should be built or audited?" },
  },
];

function readStdinLines(onLine) {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "").trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  });
  process.stdin.on("end", () => {
    const line = buf.trim();
    if (line) onLine(line);
  });
}

class SessionStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, "acp-sessions.json");
    this.data = this._read();
  }

  _read() {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      return {};
    }
  }

  _write() {
    fs.mkdirSync(this.dir, { recursive: true });
    for (const sid of Object.keys(this.data)) {
      compactSessionData(this.data[sid]);
    }
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }

  get(sid) {
    return this.data[sid] || null;
  }

  create(sid, cwd) {
    const s = this.data[sid] || {
      sessionId: sid,
      cwd: cwd || process.cwd(),
      conversationId: null,
      uuid: null,
      supervisorConversationId: null,
      supervisorUuid: null,
      hydrogenConversationId: null,
      hydrogenUuid: null,
      subagents: {},
      title: null,
      profile: "standard",
      ultracode: false,
      ultracodeConvId: null,
      ultracodeUuid: null,
      ultracodeState: null,
      modelId: models.DEFAULT_MODEL_ID,
      history: [],
      contextLedger: [],
      createdAt: Date.now(),
    };
    if (cwd) s.cwd = cwd;
    if (!s.modelId) s.modelId = models.DEFAULT_MODEL_ID;
    s.updatedAt = Date.now();
    this.data[sid] = s;
    this._write();
    return s;
  }

  update(sid, patch) {
    const s = this.create(sid, patch && patch.cwd);
    Object.assign(s, patch, { updatedAt: Date.now() });
    this._write();
    return s;
  }

  list() {
    return Object.values(this.data).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }
}

const MIME_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/bmp": "bmp" };

function flattenPrompt(prompt, attachmentsDir) {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return String(prompt || "");
  const parts = [];
  for (const block of prompt) {
    if (!block) continue;
    if (block.type === "text" && block.text) parts.push(block.text);
    else if (block.type === "resource" && block.resource && block.resource.text)
      parts.push(`\n<file name="${block.resource.uri || "resource"}">\n${block.resource.text}\n</file>\n`);
    else if (block.type === "resource_link" && block.uri) parts.push(`\n[resource: ${block.uri}]\n`);
    else if (block.type === "image" && block.data) {
      // Save to disk and point the model at it via the local read_image tool.
      const mime = block.mimeType || "image/png";
      const ext = MIME_EXT[mime] || "bin";
      const name = `${crypto.createHash("sha256").update(Buffer.from(block.data, "base64")).digest("hex").slice(0, 12)}.${ext}`;
      const file = path.join(attachmentsDir, name);
      try {
        fs.mkdirSync(attachmentsDir, { recursive: true });
        fs.writeFileSync(file, Buffer.from(block.data, "base64"));
        parts.push(`\n[image attached: ${file} — use the local read_image tool on this path to view it]\n`);
      } catch (e) {
        parts.push(`\n[image attachment could not be saved: ${e.message}]\n`);
      }
    }
  }
  return parts.join("\n").trim();
}

class AcpServer {
  constructor({ auth, Robin, dataDir, log = () => {}, maxRounds = null, maxStallRounds = 4, liveUpdateIntervalMs = 45000, liveHydrogenUpdates = true, t3McpClient = null, maxUltracodeWaves = 8 }) {
    this.auth = auth;
    this.Robin = Robin;
    this.log = log;
    this.dataDir = dataDir;
    this.maxRounds = maxRounds;
    this.maxStallRounds = maxStallRounds;
    this.liveUpdateIntervalMs = liveUpdateIntervalMs;
    this.liveHydrogenUpdates = liveHydrogenUpdates;
    this.t3McpClient = t3McpClient;
    this.maxUltracodeWaves = maxUltracodeWaves;
    this.t3McpBySession = new Map();
    this.attachmentsDir = path.join(dataDir, "attachments");
    this.store = new SessionStore(dataDir);
    this.robin = new Robin(auth, log);
    this.lastActivity = Date.now();
    this.active = new Map(); // sid -> AbortController
    this.locks = new Map(); // sid -> Promise chain
    this.out = (obj) => {
      this.lastActivity = Date.now();
      process.stdout.write(JSON.stringify(obj) + "\n");
    };
    this.update = (sid, update) => this.out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update } });
  }

  _withLock(sid, fn) {
    const prev = this.locks.get(sid) || Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(sid, next.catch(() => {}));
    return next;
  }

  _models(session) {
    return {
      currentModelId: models.canonical(session && session.modelId),
      availableModels: models.availableModels(),
    };
  }

  _t3mcp(sid) {
    if (this.t3McpClient) return this.t3McpClient;
    if (sid && this.t3McpBySession.has(sid)) return this.t3McpBySession.get(sid);
    if (!this._defaultT3Mcp) {
      this._defaultT3Mcp = T3McpClient.fromSession(null, process.env, { log: this.log });
    }
    return this._defaultT3Mcp;
  }

  _captureSessionMcp(sid, params) {
    if (!sid || !params || !Array.isArray(params.mcpServers) || !params.mcpServers.length) return;
    const client = T3McpClient.fromSession(params.mcpServers, process.env, { log: this.log });
    if (client) this.t3McpBySession.set(sid, client);
  }

  _configOptions(session) {
    return [
      {
        id: "profile",
        name: "Profile",
        type: "select",
        currentValue: (session && session.profile) || "standard",
        options: [
          { value: "standard", name: "Standard" },
          { value: "goal-verified", name: "Goal verified" },
        ],
      },
      {
        id: "ultracode",
        name: "Ultracode",
        description:
          "Multi-agent orchestration via T3 Code delegate_task for Gemini Neon & Gemini Carbon (parallel subagents, independent review & synthesis).",
        type: "boolean",
        currentValue: Boolean(session && session.ultracode),
      },
    ];
  }

  _emitAvailableCommands(sid) {
    this.update(sid, { sessionUpdate: "available_commands_update", availableCommands: AVAILABLE_COMMANDS });
  }

  handle(msg) {
    this.lastActivity = Date.now();
    const { id, method, params = {} } = msg;
    const reply = (result) => this.out({ jsonrpc: "2.0", id, result });
    const fail = (code, message) => this.out({ jsonrpc: "2.0", id, error: { code, message } });

    if (method === "initialize") {
      const ver = Number.isInteger(params.protocolVersion) ? params.protocolVersion : 1;
      reply({
        protocolVersion: ver,
        agentInfo: { name: SERVER_NAME, title: "Gravity Well 2.0", version: SERVER_VERSION },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: false, sse: false, acp: false },
          sessionCapabilities: { list: {} },
        },
        authMethods: [{ id: "google-oauth", name: "Sign in with Google", description: "Opens your browser to sign in; the app refreshes its own token afterwards." }],
      });
      return;
    }

    if (method === "authenticate") {
      this._withLock("__auth__", () => this.auth.signIn()).then(() => reply({}), (e) => fail(-32000, e.message));
      return;
    }

    if (method === "session/new") {
      const sid = "ses_" + crypto.randomBytes(8).toString("hex");
      const sess = this.store.create(sid, params.cwd);
      this._captureSessionMcp(sid, params);
      const requested = params.modelId || params.model || (params._meta && params._meta.modelId);
      const patch = {};
      if (requested) {
        const entry = models.byId(requested);
        patch.modelId = entry.id;
        patch.profile = models.profileFor(requested);
      }
      if (params.ultracode !== undefined || (params._meta && params._meta.ultracode !== undefined)) {
        const rawUc = params.ultracode !== undefined ? params.ultracode : params._meta.ultracode;
        patch.ultracode = rawUc === true || String(rawUc).toLowerCase() === "true";
      }
      if (Object.keys(patch).length) this.store.update(sid, patch);
      this._emitAvailableCommands(sid);
      reply({ sessionId: sid, models: this._models(this.store.get(sid)), configOptions: this._configOptions(this.store.get(sid)) });
      return;
    }

    if (method === "session/load") {
      const sid = String(params.sessionId || "").trim();
      if (!sid) return fail(-32602, "Missing sessionId");
      const existing = this.store.get(sid);
      const s = existing ? this.store.update(sid, { cwd: params.cwd || existing.cwd }) : this.store.create(sid, params.cwd);
      this._captureSessionMcp(sid, params);
      const requestedLoad = params.modelId || params.model || (params._meta && params._meta.modelId);
      const loadPatch = {};
      if (requestedLoad) {
        const entry = models.byId(requestedLoad);
        loadPatch.modelId = entry.id;
        loadPatch.profile = models.profileFor(requestedLoad);
      }
      if (params.ultracode !== undefined || (params._meta && params._meta.ultracode !== undefined)) {
        const rawUc = params.ultracode !== undefined ? params.ultracode : params._meta.ultracode;
        loadPatch.ultracode = rawUc === true || String(rawUc).toLowerCase() === "true";
      }
      if (Object.keys(loadPatch).length) this.store.update(sid, loadPatch);
      for (const turn of s.history || []) {
        if (turn.user) this.update(sid, { sessionUpdate: "user_message_chunk", content: { type: "text", text: turn.user } });
        if (turn.assistant) this.update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: turn.assistant } });
      }
      reply({ sessionId: sid, models: this._models(this.store.get(sid)), configOptions: this._configOptions(this.store.get(sid)) });
      return;
    }

    if (method === "session/list") {
      reply({
        sessions: this.store.list().map((s) => ({
          sessionId: s.sessionId,
          cwd: s.cwd,
          title: s.title || null,
          updatedAt: new Date(s.updatedAt || Date.now()).toISOString(),
        })),
      });
      return;
    }

    if (method === "session/set_model") {
      const sid = String(params.sessionId || "").trim();
      const entry = models.byId(params.modelId || params.value || "");
      if (sid) this.store.update(sid, { modelId: entry.id, profile: models.profileFor(params.modelId || params.value || "") });
      reply({ models: this._models(this.store.get(sid)) });
      return;
    }

    if (method === "session/set_config_option") {
      const sid = String(params.sessionId || "").trim();
      const cfgId = params.configId || params.id;
      if (cfgId === "model") {
        const modelId = models.canonical(params.value || "");
        if (sid) this.store.update(sid, { modelId });
      } else if (cfgId === "profile") {
        const profile = params.value === "goal-verified" ? "goal-verified" : "standard";
        if (sid) this.store.update(sid, { profile });
      } else if (cfgId === "ultracode") {
        const ultracode = params.value === true || String(params.value).toLowerCase() === "true";
        if (sid) this.store.update(sid, { ultracode });
      }
      reply({ configOptions: this._configOptions(this.store.get(sid)) });
      return;
    }

    if (method === "session/cancel") {
      const sid = String(params.sessionId || "");
      const ctl = this.active.get(sid);
      if (ctl) ctl.abort();
      const sess = sid ? this.store.get(sid) : null;
      if (sess && sess.ultracodeState && sess.ultracodeState.active) {
        cancelUltracodeTasks(sess.ultracodeState, this._t3mcp(sid), this.log)
          .then(() => {
            try { this.store.update(sid, { ultracodeState: sess.ultracodeState }); } catch {}
          })
          .catch(() => {});
      }
      reply({});
      return;
    }

    if (method === "session/prompt") {
      this._withLock(String(params.sessionId || ""), () => this.prompt(id, params));
      return;
    }

    fail(-32601, `Method not found: ${method}`);
  }

  async prompt(reqId, params) {
    const sid = String(params.sessionId || "").trim();
    if (!sid) return this.out({ jsonrpc: "2.0", id: reqId, error: { code: -32602, message: "Missing sessionId" } });
    const text = flattenPrompt(params.prompt, this.attachmentsDir);
    if (!text) return this.out({ jsonrpc: "2.0", id: reqId, error: { code: -32602, message: "Empty prompt" } });

    // First use (or revoked grant): run the browser sign-in instead of failing the turn.
    try {
      await this.auth.getToken();
    } catch {
      this.update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Not signed in — opening your browser to sign in with Google…\n" } });
      try {
        await this.auth.signIn();
      } catch (e) {
        return this.out({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message: `Sign-in required: ${e.message}` } });
      }
    }

    const s = this.store.get(sid) || this.store.create(sid, params.cwd);
    const ctl = new AbortController();
    this.active.set(sid, ctl);
    this._emitAvailableCommands(sid);
    const turnKey = crypto.randomBytes(4).toString("hex");
    const msgId = `msg_${turnKey}`;
    const thoughtId = `thought_${turnKey}`;
    let toolSeq = 0;
    let statusSeq = 0;
    const pendingToolsByCallId = new Map(); // callId -> { toolCallId, title }
    const pendingTools = new Map(); // name -> [{ toolCallId, title }]
    const isHypervisorTurn = models.isOrchestrator(s.modelId);

    const emitStatus = (statusText) => {
      if (ctl.signal.aborted) return;
      const clean = String(statusText || "").trim();
      if (!clean) return;
      const statusMsgId = `status_${turnKey}_${++statusSeq}`;
      this.update(sid, {
        sessionUpdate: "agent_message_chunk",
        messageId: statusMsgId,
        content: { type: "text", text: clean + "\n\n" },
      });
    };

    const robinTexts = [];
    const onTextCollect = (chunk) => {
      robinTexts.push(String(chunk));
    };
    const emitFinalText = (chunk) => {
      if (ctl.signal.aborted) return;
      const raw = String(chunk || "").replace(/\r\n/g, "\n").trim();
      if (!raw) return;
      // Preserve fenced code blocks and markdown tables intact without stripping
      // short syntax lines ("}", "---", "|...|") or mangling code into headings.
      const blocks = [];
      const lines = raw.split("\n");
      let buf = [];
      let inFence = false;
      const flushBuf = () => {
        if (!buf.length) return;
        blocks.push({ text: buf.join("\n"), hasFence: buf.some((l) => /^\s*```/.test(l)) });
        buf = [];
      };
      for (const line of lines) {
        if (/^\s*```/.test(line)) {
          inFence = !inFence;
          buf.push(line);
          continue;
        }
        if (!inFence && line.trim() === "") {
          flushBuf();
        } else {
          buf.push(line);
        }
      }
      flushBuf();

      for (const block of blocks) {
        let t = block.text.trim();
        if (!t) continue;
        if (!block.hasFence) {
          // strip leading junk lines ("c\na\n…", "@\n>…") while preserving markdown tables/code/quotes
          t = t.replace(/^(?:\s*[A-Za-z?@]\s*\n){1,4}/, "").trim();
          t = t.replace(/^[^A-Za-z0-9#>*\-|`]+/, "").trim();
          t = t.replace(/[A-Za-z]?https?:\/\/www\.google\.com\/search\?q=\S+/gi, "").replace(/\[invalid URL\]/gi, "").trim();
          t = t.replace(/\[([^\]]+)\]\((?:[A-Za-z]:|file:|\/)[^)]+\)/g, "$1").trim();
        }
        if (!t) continue;
        if (!block.hasFence && t.length < 3 && !/^---+$/.test(t)) continue;
        if (!block.hasFence && /^[\sA-Z?@\d]{1,6}$/.test(t)) continue;
        if (/^(HEADER_BLOCK|EXPANDED_)/.test(t)) continue;
        if (/action_card_content|googleusercontent\.com\/action_card/i.test(t)) continue;
        if (/^\{.*"cwd":/.test(t) || /^\{.*"command":/.test(t)) continue;
        if (/need your permission to turn on|custom_mcp__|does not control, monitor|Share data with this MCP|Retrieve and manage data from this MCP|may be sharing sensitive info/i.test(t)) continue;
        if (/^rc_[0-9a-f]+$/.test(t)) continue;

        if (block.hasFence) {
          this.update(sid, { sessionUpdate: "agent_message_chunk", messageId: msgId, content: { type: "text", text: t + "\n\n" } });
          continue;
        }

        // Drop lines that duplicate this turn's thought/step titles; preserve markdown tables/rules/syntax.
        const keptLines = t.split("\n").filter((line) => {
          const ln = line.trim();
          if (!ln) return false;
          if (/^\|.*\|$/.test(ln) || /^---+$/.test(ln) || /^```/.test(ln)) return true;
          const nln = ln.replace(/^[^A-Za-z0-9#>*\-|`]+/, "").trim();
          if (thoughtSeenNorms.has(nln)) return false;
          if (/^(HEADER_BLOCK|EXPANDED_)/.test(nln)) return false;
          if (nln.length < 2) return false;
          if (emittedLineNorms.has(nln)) return false;
          if ([...emittedLineNorms].some((x) => x.length >= 40 && nln.includes(x.slice(0, 80)))) return false;
          emittedLineNorms.add(nln);
          return true;
        });
        const cleaned = keptLines.join("\n").trim();
        if (!cleaned) continue;
        const emitText =
          !cleaned.includes("\n") &&
          cleaned.length < 110 &&
          !/[.!?:]$/.test(cleaned) &&
          !/^\d+[.)]\s/.test(cleaned) &&
          !/^[-*#>+|`]/.test(cleaned) &&
          !/^\[[^\]]+\]\(/.test(cleaned)
            ? "### " + cleaned
            : cleaned;
        this.update(sid, { sessionUpdate: "agent_message_chunk", messageId: msgId, content: { type: "text", text: emitText + "\n\n" } });
      }
    };
    const thoughtSeenNorms = new Set();
    const emittedLineNorms = new Set();
    const onThought = (t) => {
      if (ctl.signal.aborted || !t.trim()) return;
      const clean = t.trim().replace(/^[^A-Za-z0-9#>*\-]+/, "").trim();
      if (!clean) return;
      thoughtSeenNorms.add(clean);
      this.update(sid, { sessionUpdate: "agent_thought_chunk", messageId: thoughtId, content: { type: "text", text: clean + "\n" } });
    };
    const onPlan = (entries) => {
      if (ctl.signal.aborted || !entries || !entries.length) return;
      this.update(sid, { sessionUpdate: "plan", entries });
    };
    let roundToolSigs = [];
    let roundToolNames = [];
    let roundToolTitles = [];
    const onToolStart = (ev) => {
      if (ctl.signal.aborted) return;
      const fmt = parseToolEvent(ev);
      const lowerTool = fmt.toolName.toLowerCase();
      const sigDetail = typeof ev.detail === "string" ? ev.detail.slice(0, 200) : JSON.stringify(ev.detail || "").slice(0, 200);
      roundToolNames.push(fmt.toolName);
      roundToolTitles.push(fmt.title);
      roundToolSigs.push(`${fmt.toolName}:${sigDetail}`);
      // In direct mode, forward t3_report_progress immediately into the live UI stream.
      // (Hypervisor mode handles t3_report_progress itself to keep its live-update throttle in sync.)
      if (!isHypervisorTurn && lowerTool === "t3_report_progress" && fmt.toolArgs) {
        if (fmt.toolArgs.thought) onThought(String(fmt.toolArgs.thought));
        if (fmt.toolArgs.message_chunk) emitStatus(String(fmt.toolArgs.message_chunk));
      }
      if (HIDDEN_UI_TOOLS.has(lowerTool)) return;
      const toolCallId = `tc_${turnKey}_${toolSeq++}`;
      const record = { toolCallId, title: fmt.title };
      if (ev.callId) {
        pendingToolsByCallId.set(ev.callId, record);
      } else {
        if (!pendingTools.has(ev.name)) pendingTools.set(ev.name, []);
        pendingTools.get(ev.name).push(record);
      }
      const hasUnwrappedArgs = fmt.isMcp && fmt.toolArgs && Object.keys(fmt.toolArgs).length > 0;
      const rawInput = hasUnwrappedArgs
        ? fmt.toolArgs
        : typeof ev.detail === "string"
          ? { detail: ev.detail.slice(0, 500) }
          : ev.detail;
      this.update(sid, {
        sessionUpdate: "tool_call",
        toolCallId,
        title: fmt.title,
        kind: fmt.kind,
        status: "in_progress",
        rawInput,
      });
    };
    const onTool = (ev) => {
      if (ctl.signal.aborted) return;
      const fmt = parseToolEvent(ev);
      if (HIDDEN_UI_TOOLS.has(fmt.toolName.toLowerCase())) return;
      let record = null;
      if (ev.callId && pendingToolsByCallId.has(ev.callId)) {
        record = pendingToolsByCallId.get(ev.callId);
        pendingToolsByCallId.delete(ev.callId);
      } else {
        const queue = pendingTools.get(ev.name) || [];
        record = queue.shift() || null;
      }
      const toolCallId = (record && record.toolCallId) || `tc_${turnKey}_${toolSeq++}`;
      const title = (record && record.title) || fmt.title;
      const rawOutput =
        typeof ev.output === "string" && ev.output
          ? ev.output.slice(0, 2000)
          : typeof ev.detail === "string"
            ? ev.detail.slice(0, 2000)
            : ev.detail;
      this.update(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        title,
        status: ev.status === "ok" ? "completed" : "failed",
        rawOutput,
      });
    };

    // Mirror the old bridge envelope: mention + session hash + optional GOAL
    // MODE preamble + WORKER CONTRACT, adapted (tools are direct, no claim/
    // complete task_id dance — the turn itself is the completion).
    const sessionHash = crypto.createHash("sha256").update(sid).digest("hex").slice(0, 10);
    let taskText = text;
    let goalMode = s.profile === "goal-verified" || models.profileFor(s.modelId) === "goal-verified";
    let ultracodeCommand = false;
    // Allow /goal and /ultracode in either order at the start of a prompt
    for (let i = 0; i < 2; i++) {
      const gm = taskText.match(/^\s*\/goal\b[ \t]*/i);
      if (gm) {
        taskText = taskText.slice(gm[0].length).trim();
        goalMode = true;
        if (!taskText) {
          this.active.delete(sid);
          return this.out({ jsonrpc: "2.0", id: reqId, error: { code: -32602, message: "Usage: /goal <what should be achieved>" } });
        }
        continue;
      }
      const um = taskText.match(/^\s*\/ultracode\b[ \t]*/i);
      if (um) {
        taskText = taskText.slice(um[0].length).trim();
        ultracodeCommand = true;
        if (!taskText) {
          this.active.delete(sid);
          return this.out({ jsonrpc: "2.0", id: reqId, error: { code: -32602, message: "Usage: /ultracode <what should be built or audited>" } });
        }
        continue;
      }
      break;
    }

    const canonModel = models.canonical(s.modelId);
    const hasActiveUltracode = Boolean(s.ultracodeState && s.ultracodeState.active);
    const ultracodeEligibleModel = canonModel === "gemini-neon" || canonModel === "gemini-carbon";
    const shouldRunUltracode =
      hasActiveUltracode || ultracodeCommand || (Boolean(s.ultracode) && ultracodeEligibleModel);

    if (shouldRunUltracode) {
      let fallbackToDirect = false;
      try {
        const uc = await runUltracodeTurn({
          robin: this.robin,
          t3mcp: this._t3mcp(sid),
          session: s,
          rawText: text,
          taskText,
          goalMode,
          ctl,
          emitThought: onThought,
          emitStatus,
          emitToolStart: onToolStart,
          emitTool: onTool,
          emitPlan: onPlan,
          log: this.log,
          maxWaves: this.maxUltracodeWaves,
        });
        if (uc && uc.aborted) {
          if (uc.ultracodeState && uc.ultracodeState.active) {
            await cancelUltracodeTasks(uc.ultracodeState, this._t3mcp(sid), this.log).catch(() => {});
            this.store.update(sid, { ultracodeState: uc.ultracodeState });
          }
          this.active.delete(sid);
          return this.out({ jsonrpc: "2.0", id: reqId, result: { stopReason: "cancelled" } });
        }
        if (uc && uc.fallbackToDirect) {
          fallbackToDirect = true;
          if (uc.ultracodeConvId || uc.ultracodeUuid) {
            this.store.update(sid, {
              ultracodeConvId: uc.ultracodeConvId || s.ultracodeConvId,
              ultracodeUuid: uc.ultracodeUuid || s.ultracodeUuid,
            });
          }
        } else {
          if (uc && uc.finalText) emitFinalText(uc.finalText);
          const patch = {
            ultracodeConvId: (uc && uc.ultracodeConvId) || s.ultracodeConvId,
            ultracodeUuid: (uc && uc.ultracodeUuid) || s.ultracodeUuid,
            ultracodeState: uc && uc.ultracodeState !== undefined ? uc.ultracodeState : s.ultracodeState,
          };
          if (uc && !uc.waitingForChildren) {
            const hist = s.history || [];
            const goalLabel = (uc.ultracodeState && uc.ultracodeState.userGoal) || stripHarnessBoilerplate(taskText).userPrompt || taskText;
            hist.push(compactHistoryEntry(goalLabel, uc.finalText || ""));
            patch.history = hist.slice(-24);
            patch.title = s.title || goalLabel.replace(/\s+/g, " ").trim().slice(0, 80);
          } else if (!s.title) {
            const goalLabel = (uc && uc.ultracodeState && uc.ultracodeState.userGoal) || stripHarnessBoilerplate(taskText).userPrompt || taskText;
            patch.title = goalLabel.replace(/\s+/g, " ").trim().slice(0, 80);
          }
          this.store.update(sid, patch);
          this.active.delete(sid);
          return this.out({ jsonrpc: "2.0", id: reqId, result: { stopReason: ctl.signal.aborted ? "cancelled" : "end_turn" } });
        }
      } catch (e) {
        if (ctl.signal.aborted && s.ultracodeState && s.ultracodeState.active) {
          await cancelUltracodeTasks(s.ultracodeState, this._t3mcp(sid), this.log).catch(() => {});
          try { this.store.update(sid, { ultracodeState: s.ultracodeState }); } catch {}
        }
        this.active.delete(sid);
        return this.out({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message: String(e.message || e) } });
      }
      if (!fallbackToDirect) {
        this.active.delete(sid);
        return;
      }
    }
    const GOAL_PREAMBLE = `GOAL MODE
Treat the TASK below as a Goal Contract. Before editing, state the target outcome,
scope, hard constraints, and the exact verification commands. Then loop
build -> verify -> fix until every requirement has fresh evidence. Never finish
with unverified changes, placeholders, or "try running the tests". End your
final response with a Verification Ledger table:

| Requirement | Status | Evidence |

`;
    // Hypervisor model: delegate the entire turn to the Hydrogen <-> Neon
    // closed-loop controller (intake -> prompt Neon -> watch & update user ->
    // evaluate results -> reprompt cycle until goal satisfied).
    if (models.isOrchestrator(s.modelId)) {
      let hvTaskIds = [];
      try {
        const hvMaxCycles = Number.isInteger(this.maxRounds) && this.maxRounds > 0 ? this.maxRounds : 32;
        const hvMaxStall = Number.isInteger(this.maxStallRounds) && this.maxStallRounds > 0 ? this.maxStallRounds : 4;
        const hv = await runHypervisorTurn({
          robin: this.robin,
          sid,
          session: s,
          taskText,
          goalMode,
          ctl,
          thoughtId,
          emitThought: onThought,
          emitStatus,
          emitToolStart: onToolStart,
          emitTool: onTool,
          emitPlan: onPlan,
          log: this.log,
          maxCycles: hvMaxCycles,
          maxStallRounds: hvMaxStall,
          liveUpdateIntervalMs: this.liveUpdateIntervalMs,
          liveHydrogenUpdates: this.liveHydrogenUpdates,
        });
        hvTaskIds = Array.isArray(hv.taskIds) ? hv.taskIds : hv.taskId ? [hv.taskId] : [];
        if (hv.aborted || ctl.signal.aborted) {
          for (const tid of hvTaskIds) {
            try { bridge.cancelTask(tid); } catch {}
          }
          return this.out({ jsonrpc: "2.0", id: reqId, result: { stopReason: "cancelled" } });
        }
        if (hv.finalText) emitFinalText(hv.finalText);
        const hist = s.history || [];
        const cleanTitle = (stripHarnessBoilerplate(taskText).userPrompt || taskText).replace(/\s+/g, " ").trim().slice(0, 80);
        hist.push(compactHistoryEntry(stripHarnessBoilerplate(text).userPrompt || text, hv.finalText || ""));
        const ledger = [...(s.contextLedger || []), ...(hv.cycleLedger || [])].slice(-16);
        this.store.update(sid, {
          conversationId: hv.neonConvId || s.conversationId,
          uuid: hv.neonUuid || s.uuid,
          supervisorConversationId: hv.supervisorConvId || s.supervisorConversationId,
          supervisorUuid: hv.supervisorUuid || s.supervisorUuid,
          hydrogenConversationId: hv.hydroConvId || s.hydrogenConversationId,
          hydrogenUuid: hv.hydroUuid || s.hydrogenUuid,
          subagents: hv.subagents || s.subagents || {},
          history: hist.slice(-24),
          contextLedger: ledger,
          title: s.title || cleanTitle || text.slice(0, 60),
        });
        return this.out({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
      } catch (e) {
        if (ctl.signal.aborted) {
          for (const tid of hvTaskIds) {
            try { bridge.cancelTask(tid); } catch {}
          }
        }
        return this.out({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message: String(e.message || e) } });
      } finally {
        this.active.delete(sid);
      }
    }

    let execConversationId = s.conversationId;
    let execUuid = s.uuid;
    let execModeId = models.modeIdFor(s.modelId);
    let execModeEnum = models.modeEnumFor(s.modelId);
    const strippedDirect = stripHarnessBoilerplate(taskText);
    const cleanDirectPrompt = strippedDirect.userPrompt || taskText;
    // Literal old-bridge flow, every turn: enqueue a bridge task, then run the
    // exact WORKER CONTRACT envelope (model claims via t3_* tools and finishes
    // with t3_complete_task; its final_response is what we emit).
    const bridgeSid = "gtb_" + crypto.createHash("sha256").update(sid).digest("hex").slice(0, 12);
    let taskId = null;
    try {
      taskId = bridge.enqueueTask({
        sessionId: bridgeSid,
        cwd: s.cwd,
        prompt: cleanDirectPrompt,
        modelId: s.modelId,
        profile: goalMode ? "goal-verified" : "standard",
      });
    } catch (e) {
      this.log(`bridge enqueue failed: ${e.message}`);
    }
    const bridgeHash = crypto.createHash("sha256").update(bridgeSid).digest("hex").slice(0, 10);
    const bridgeEnvelope = taskId
      ? `T3 SESSION ${bridgeHash}

${goalMode ? `GOAL MODE
Treat the TASK below as a Goal Contract. Before editing, state the target outcome,
scope, hard constraints, and the exact verification commands. Then loop
build -> verify -> fix until every requirement has fresh evidence. Never finish
with unverified changes, placeholders, or "try running the tests". End
\`final_response\` with a Verification Ledger table:

| Requirement | Status | Evidence |

` : ""}You will be reprompted until \`t3_complete_task\` or \`t3_fail_task\` is called.

WORKER CONTRACT — Gemini Task Mode worker for T3 Code (${HOST_OS})

You are the autonomous worker that executes tasks queued by T3 Code.
Bridge tools come from the **Local Dev Mcp** connector and are named \`t3_*\`.
File, shell and code work uses the **local-dev-mcp** connector tools
(\`pwd\`, \`cd\`, \`ls\`, \`read_file\`, \`write_file\`, \`edit_file\`, \`grep_files\`,
\`find_files\`, \`run_command\`, \`background_job\`, \`git_ops\`, ...).

TASK
task_id: ${taskId}
cwd: ${s.cwd}

STEPS
1. Call \`t3_claim_task\` with \`task_id="${taskId}"\` and \`worker_id="gemini-desktop-1"\`.
2. Read \`task.prompt\` from the claim response and IMMEDIATELY execute the full work in \`task.cwd\` by chaining \`local-dev-mcp\` tool calls back-to-back (inspect -> edit -> build -> verify -> fix).
3. Optionally stream a brief milestone update with \`t3_report_progress(task_id="${taskId}", thought=...)\` alongside your real tool calls (NEVER stop a turn right after \`t3_report_progress\` or after 1-2 inspection calls). Tool activity is captured automatically from the Gemini UI, so do **not** report individual tool calls.
   Use \`message_chunk\` only for user-visible Markdown that should appear in T3 Code.
4. Every few steps call \`t3_check_messages(task_id="${taskId}")\`. If \`cancel_requested\` is true,
   stop cleanly and call \`t3_fail_task(task_id="${taskId}", error="cancelled by user")\`.
5. Finish with \`t3_complete_task\`:
   - \`task_id="${taskId}"\`
   - \`final_response\` = the complete Markdown answer (not a summary)
   - \`summary\` = one line
   - \`artifacts\` = files you created or changed

RULES
- CONTINUOUS EXECUTION: Do NOT stop after claiming, checking \`pwd\`/\`ls\`, locking a plan, reporting progress, or running 1-2 inspection commands. Keep chaining tool calls directly until the entire task is implemented and verified with fresh evidence.
- Do NOT emit a prose-only status update ("I will now inspect...", "What are we working on?") and end the turn. Call the next tool immediately.
- Do NOT claim completion or call \`t3_complete_task\` until you have run fresh build/test/verification commands and confirmed they pass.
- If a tool call fails, inspect the error, fix the issue, and retry instead of stopping.
- The goal is \`task.prompt\`. Do not end the turn until you have called
  \`t3_complete_task\` (goal reached, with fresh evidence) or \`t3_fail_task\`
  (genuinely blocked). If you stop early you will be reprompted to continue.
- Do not poll for more work and do not call \`t3_wait_for_task\`.
- Do not ask questions; the user is not watching. Make reasonable assumptions.
- Never modify the gemini-task-bridge or gemini-automation tooling.
- End the turn right after \`t3_complete_task\` or \`t3_fail_task\`.
`
      : null;
    const useEnvelope =
      goalMode ||
      taskText.length >= 40 ||
      /\b(tool|files?|code|fix|build|test|run|inspect|edit|create|update|implement|debug|check|look|review|summar\w*|explain\w*|describ\w*|show|list|read|open|work|next|make|add|remove|change|write|over)\b/i.test(taskText);
    const isCasual =
      !useEnvelope &&
      !/\b(tool|files?|code|fix|build|test|run|inspect|edit|create|update|implement|debug|check|look|review|summar\w*|explain\w*|describ\w*|show|list|read|open|work|next|make|add|remove|change|write|over)\b/i.test(taskText);
    const adaptedEnvelope = useEnvelope
      ? `T3 SESSION ${sessionHash}\n\n` +
        (goalMode ? GOAL_PREAMBLE : "") +
        `WORKER CONTRACT — Gemini Local MCP worker for T3 Code (${HOST_OS})

You are the autonomous worker executing a task from T3 Code.
Local tools come from the **local-dev-mcp** MCP server offered through client tools (list_mcp / execute_mcp):
(\`pwd\`, \`cd\`, \`ls\`, \`read_file\`, \`write_file\`, \`edit_file\`, \`manage_path\`, \`find_files\`, \`grep_files\`, \`run_command\`, \`background_job\`, \`git_ops\`, \`system_ops\`, \`http_request\`, \`windows_bridge\`, \`read_image\`, \`read_pdf\`, \`ssh_hosts\`, \`ssh_run\`, \`scp_sync\`, \`serial_ops\`).
Ignore any hosted connector of the same name; only use the client tools above. Never mention connector permissions or consent.

TASK
cwd: ${s.cwd}

${taskText}

STEPS
1. Complete the TASK itself in this turn: inspect \`cwd\` with the tools (ls, read key files such as README/HANDOFF/manifests) before responding. Checking the tool connection (e.g. pwd) is only a preflight step, never the deliverable.
2. Tool activity is captured automatically, so do **not** report individual tool calls in your final answer. Use your reply text only for the final user-visible Markdown.
3. Verify with fresh evidence (build/test/run commands) before finishing.
4. Finish with the complete Markdown answer (not a summary): headings, bullets, inline code for paths/symbols, file links as [name](path), and a list of artifacts (files created or changed).${goalMode ? "\n   End the final answer with a Verification Ledger table:\n\n| Requirement | Status | Evidence |\n" : ""}

RULES
- The goal is the TASK above. Do not end the turn until it is verified with fresh evidence or you are genuinely blocked.
- Do not ask questions; the user is not watching. Make reasonable assumptions.
- Never modify the gemini-local-mcp app's own tooling unless the task explicitly says so.
- End the turn right after your final response.
`
      : text;
    const envelope = bridgeEnvelope || adaptedEnvelope;
    try {
      roundToolSigs = [];
      roundToolNames = [];
      roundToolTitles = [];
      const runDirectChat = (promptBody, chatOpts) =>
        this.robin.chat(
          promptBody,
          { text: onTextCollect, tool: onTool, toolStart: onToolStart, thought: onThought, plan: onPlan },
          chatOpts,
        );
      let res = await runDirectChat(envelope, {
        conversationId: execConversationId,
        uuid: execUuid,
        signal: ctl.signal,
        modeId: execModeId,
        modeEnum: execModeEnum,
        noChip: taskId ? false : isCasual,
      });
      let activeConvId = (res && res.conversationId) || execConversationId || s.conversationId;
      let activeUuid = (res && res.uuid) || execUuid || s.uuid;
      // Until terminal: direct models get strict anti-laziness continuation reprompts.
      // Bounded by high maxRounds ceiling plus repeated-action / zero-tool stall detection.
      let rounds = 0;
      const maxRounds = Number.isInteger(this.maxRounds) && this.maxRounds > 0 ? this.maxRounds : 60;
      const maxStallRounds = Number.isInteger(this.maxStallRounds) && this.maxStallRounds > 0 ? this.maxStallRounds : 4;
      let consecutiveZeroToolRounds = 0;
      let consecutiveIdenticalRounds = 0;
      let lastRoundFingerprint = "";
      while (taskId && rounds < maxRounds && !ctl.signal.aborted) {
        let bt = null;
        try { bt = bridge.getTask(taskId); } catch {}
        if (!bt || ["completed", "failed", "cancelled"].includes(bt.status)) break;
        rounds++;
        if (res && res.grpcError) {
          this.log(`round ${rounds} recovering after grpc error: ${res.grpcError}`);
          onThought(`Transient connection error (${res.grpcError}) — retrying…`);
          await new Promise((r) => setTimeout(r, 1500));
          if (ctl.signal.aborted) break;
        }
        if (res && res.conversationId) activeConvId = res.conversationId;
        if (res && res.uuid) activeUuid = res.uuid;
        const neonConvId = activeConvId;
        const neonUuid = activeUuid;
        const prevTools = (res && typeof res.toolCalls === "number") ? res.toolCalls : 0;
        const substantiveTools = roundToolNames.filter((n) => n && !META_TOOLS.has(n.toLowerCase())).length;
        const effectiveWorkTools = roundToolNames.length > 0 ? substantiveTools : prevTools;
        const roundFingerprint = `${roundToolSigs.join("|")}::${String((res && res.text) || "").trim().slice(0, 200)}`;
        const hasGrpcErr = Boolean(res && res.grpcError);
        if (!hasGrpcErr) {
          consecutiveZeroToolRounds = effectiveWorkTools === 0 ? consecutiveZeroToolRounds + 1 : 0;
          consecutiveIdenticalRounds =
            roundFingerprint && roundFingerprint === lastRoundFingerprint ? consecutiveIdenticalRounds + 1 : 0;
          lastRoundFingerprint = roundFingerprint;
        }
        // Detect repeated identical tool calls within a single round (e.g. calling the same command 3+ times)
        const sigCounts = new Map();
        let maxDupInRound = 0;
        for (const sig of roundToolSigs) {
          const c = (sigCounts.get(sig) || 0) + 1;
          sigCounts.set(sig, c);
          if (c > maxDupInRound) maxDupInRound = c;
        }
        if (consecutiveZeroToolRounds >= maxStallRounds || consecutiveIdenticalRounds >= maxStallRounds) {
          const stallReason = `Neon stalled after ${rounds} rounds (${consecutiveZeroToolRounds} consecutive zero-work rounds, ${consecutiveIdenticalRounds} consecutive identical rounds) without calling t3_complete_task or t3_fail_task.`;
          this.log(stallReason);
          this.update(sid, { sessionUpdate: "agent_thought_chunk", messageId: thoughtId, content: { type: "text", text: `${stallReason}\n` } });
          try { bridge.failTask(taskId, stallReason); } catch {}
          break;
        }
        const stallWarning =
          consecutiveZeroToolRounds > 0 || consecutiveIdenticalRounds > 0 || maxDupInRound >= 3
            ? `\nSTALL WARNING: You ran ${prevTools} tool call(s) (${effectiveWorkTools} substantive) last turn (zero-work streak=${consecutiveZeroToolRounds}, repeated-round streak=${consecutiveIdenticalRounds}, max identical tool repeats=${maxDupInRound}). Do NOT repeat the same command or emit text without calling tools — take a NEW concrete step toward implementing and verifying the task.`
            : "";
        const claimHint =
          bt.status === "queued"
            ? `Task ${taskId} has NOT been claimed yet. First call t3_claim_task(task_id="${taskId}", worker_id="gemini-desktop-1"), then immediately execute the full task without stopping early.`
            : `Task ${taskId} is still running (round ${rounds}/${maxRounds}; previous turn ran ${prevTools} tool call(s), ${effectiveWorkTools} substantive). You stopped early before completing and verifying the task.`;
        const reprompt =
          `${claimHint}${stallWarning}\n` +
          `Do NOT pause to narrate or stop after 1-2 tool calls — immediately execute the next concrete local-dev-mcp tool calls back-to-back (inspect -> edit -> build -> test -> fix) until the entire goal is verified with fresh evidence.\n` +
          `Then call t3_complete_task(task_id="${taskId}", final_response=<full Markdown answer>, summary=<one line>).\n` +
          `If you are genuinely blocked, call t3_fail_task(task_id="${taskId}", error=<reason>).\n` +
          `Do not stop until one of those two calls is made.`;
        roundToolSigs = [];
        roundToolNames = [];
        roundToolTitles = [];
        res = await runDirectChat(reprompt, {
          conversationId: neonConvId,
          uuid: neonUuid,
          signal: ctl.signal,
          modeId: execModeId,
          modeEnum: execModeEnum,
        });
      }
      let finalText = "";
      if (taskId) {
        try {
          const bt = bridge.getTask(taskId);
          if (bt && bt.final_response) {
            finalText = bt.final_response;
            if (bt.summary && !finalText.includes(bt.summary)) {
              finalText += `\n\n---\n**Summary:** ${bt.summary}`;
            }
          }
        } catch {}
      }
      if (!finalText) finalText = robinTexts.join("\n\n") || res.text || "";
      if (finalText) emitFinalText(finalText);
      const hist = s.history || [];
      hist.push(compactHistoryEntry(cleanDirectPrompt, finalText || res.text || ""));
      this.store.update(sid, {
        conversationId: (res && res.conversationId) || activeConvId || s.conversationId,
        uuid: (res && res.uuid) || activeUuid || s.uuid,
        history: hist.slice(-24),
        title: s.title || cleanDirectPrompt.replace(/\s+/g, " ").trim().slice(0, 80) || text.slice(0, 60),
      });
      this.out({ jsonrpc: "2.0", id: reqId, result: { stopReason: ctl.signal.aborted ? "cancelled" : "end_turn" } });
    } catch (e) {
      if (ctl.signal.aborted && taskId) {
        try { bridge.cancelTask(taskId); } catch {}
      }
      this.out({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message: String(e.message || e) } });
    } finally {
      this.active.delete(sid);
    }
  }

  run() {
    readStdinLines((line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (e) {
        this.out({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      if (msg && msg.id !== undefined && msg.method) this.handle(msg);
      else if (msg && msg.method) this.handle(msg); // notifications: ignore
    });
  }
}

module.exports = { AcpServer, SessionStore };

// Zero-dependency Streamable HTTP client for T3 Code's MCP server
// (T3_ACP_MCP_ENDPOINT + T3_ACP_MCP_AUTHORIZATION, or per-session ACP mcpServers).
//
// Lets Gravity Well's Ultracode mode call T3 Code's native orchestration tools
// (orchestrator_capabilities, delegate_task, task_status, task_cancel, t3_thread_read)
// so delegated subagents appear as first-class child threads in T3 Code.

const crypto = require("node:crypto");

function extractT3McpConfig(mcpServers, env = process.env) {
  // 1) Prefer explicit per-session ACP mcpServers passed in session/new or session/load.
  if (Array.isArray(mcpServers)) {
    for (const s of mcpServers) {
      if (!s || typeof s !== "object") continue;
      const name = String(s.name || s.serverId || "").toLowerCase();
      if (name && name !== "t3-code" && !name.includes("t3-code") && !name.includes("t3_code")) {
        // Still inspect if it explicitly carries T3_ACP_MCP_ENDPOINT in env
        const hasT3Env =
          Array.isArray(s.env) &&
          s.env.some((e) => e && e.name === "T3_ACP_MCP_ENDPOINT" && e.value);
        if (!hasT3Env) continue;
      }
      // HTTP MCP server descriptor: { type: "http", url, headers: [{ name, value }] | Record }
      if (s.url) {
        let auth = "";
        if (Array.isArray(s.headers)) {
          const h = s.headers.find((x) => x && String(x.name || "").toLowerCase() === "authorization");
          if (h && h.value) auth = String(h.value);
        } else if (s.headers && typeof s.headers === "object") {
          for (const [k, v] of Object.entries(s.headers)) {
            if (k.toLowerCase() === "authorization" && v) auth = String(v);
          }
        }
        if (s.url && auth) return { endpoint: String(s.url), authorization: auth };
      }
      // Stdio bridge descriptor: { command, args: [..., "acp-mcp-bridge"], env: [{ name, value }] }
      if (Array.isArray(s.env)) {
        let ep = "";
        let auth = "";
        for (const entry of s.env) {
          if (!entry || !entry.name) continue;
          if (entry.name === "T3_ACP_MCP_ENDPOINT" && entry.value) ep = String(entry.value);
          if (entry.name === "T3_ACP_MCP_AUTHORIZATION" && entry.value) auth = String(entry.value);
        }
        if (ep && auth) return { endpoint: ep, authorization: auth };
      } else if (s.env && typeof s.env === "object") {
        if (s.env.T3_ACP_MCP_ENDPOINT && s.env.T3_ACP_MCP_AUTHORIZATION) {
          return {
            endpoint: String(s.env.T3_ACP_MCP_ENDPOINT),
            authorization: String(s.env.T3_ACP_MCP_AUTHORIZATION),
          };
        }
      }
    }
  }

  // 2) Fall back to process environment injected by T3 Code into the ACP provider.
  if (env && env.T3_ACP_MCP_ENDPOINT && env.T3_ACP_MCP_AUTHORIZATION) {
    return {
      endpoint: String(env.T3_ACP_MCP_ENDPOINT),
      authorization: String(env.T3_ACP_MCP_AUTHORIZATION),
    };
  }
  return null;
}

function parseSseMessages(rawText) {
  const messages = [];
  const blocks = String(rawText || "").split(/\r?\n\r?\n/);
  for (const blk of blocks) {
    const dataLines = blk
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart());
    if (!dataLines.length) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload);
      if (Array.isArray(parsed)) messages.push(...parsed);
      else messages.push(parsed);
    } catch {}
  }
  return messages;
}

function unwrapToolCallResult(result) {
  if (!result || typeof result !== "object") {
    return { structured: null, text: String(result || ""), isError: false, raw: result };
  }
  const isError = Boolean(result.isError);
  const content = Array.isArray(result.content) ? result.content : [];
  const textParts = content
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text);
  const text = textParts.join("\n").trim();

  let structured = result.structuredContent !== undefined ? result.structuredContent : null;
  if (structured === null && text) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") structured = parsed;
    } catch {}
  }
  return { structured, text, isError, raw: result };
}

class T3McpClient {
  constructor({ endpoint, authorization, fetchImpl = null, log = () => {}, clientName = "gravity-well-ultracode", clientVersion = "2.0.3" } = {}) {
    this.endpoint = endpoint || "";
    this.authorization = authorization || "";
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.log = log;
    this.clientName = clientName;
    this.clientVersion = clientVersion;
    this.sessionId = null;
    this.protocolVersion = null;
    this.nextId = 1;
    this._initialized = false;
    this._initPromise = null;
    this._capabilitiesCache = null;
  }

  static fromSession(mcpServers, env = process.env, opts = {}) {
    const cfg = extractT3McpConfig(mcpServers, env);
    if (!cfg) return null;
    return new T3McpClient({ ...cfg, ...opts });
  }

  isAvailable() {
    return Boolean(this.endpoint && this.authorization && typeof this.fetchImpl === "function");
  }

  _headers() {
    const h = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: this.authorization,
    };
    if (this.sessionId) h["mcp-session-id"] = this.sessionId;
    if (this.protocolVersion) h["mcp-protocol-version"] = this.protocolVersion;
    return h;
  }

  async _send(payload, { timeoutMs = 60000, signal = null, expectResponse = true } = {}) {
    if (!this.isAvailable()) {
      throw new Error("T3 Code MCP endpoint is not configured in this environment.");
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Error(`T3 MCP request timed out after ${timeoutMs}ms`)), timeoutMs);
    const onExternalAbort = () => ctl.abort(signal.reason || new Error("Aborted"));
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new Error("Aborted");
      }
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      const resp = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: this._headers(),
        body: JSON.stringify(payload),
        signal: ctl.signal,
      });
      const sid = resp.headers && typeof resp.headers.get === "function" ? resp.headers.get("mcp-session-id") : null;
      if (sid) this.sessionId = sid;
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => "");
        throw new Error(`T3 MCP HTTP ${resp.status}: ${errBody.slice(0, 300)}`);
      }
      if (!expectResponse || resp.status === 202 || resp.status === 204) return null;
      const ct = (resp.headers && typeof resp.headers.get === "function" ? resp.headers.get("content-type") : "") || "";
      const bodyText = await resp.text();
      if (!bodyText.trim()) return null;
      let msgs;
      if (/text\/event-stream/i.test(ct) || /^event:|^data:/m.test(bodyText)) {
        msgs = parseSseMessages(bodyText);
      } else {
        const parsed = JSON.parse(bodyText);
        msgs = Array.isArray(parsed) ? parsed : [parsed];
      }
      const match =
        payload.id !== undefined
          ? msgs.find((m) => m && m.id === payload.id) || msgs[msgs.length - 1]
          : msgs[msgs.length - 1];
      if (!match) return null;
      if (match.error) {
        throw new Error(match.error.message || JSON.stringify(match.error));
      }
      return match.result !== undefined ? match.result : match;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
    }
  }

  async initialize({ signal = null } = {}) {
    if (this._initialized) return;
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      const id = this.nextId++;
      const res = await this._send(
        {
          jsonrpc: "2.0",
          id,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: this.clientName, version: this.clientVersion },
          },
        },
        { timeoutMs: 15000, signal },
      );
      if (res && typeof res.protocolVersion === "string") {
        this.protocolVersion = res.protocolVersion;
      }
      try {
        await this._send(
          { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
          { timeoutMs: 10000, signal, expectResponse: false },
        );
      } catch (e) {
        this.log(`t3mcp notifications/initialized non-fatal: ${e.message}`);
      }
      this._initialized = true;
    })().catch((e) => {
      this._initPromise = null;
      throw e;
    });
    return this._initPromise;
  }

  async callTool(name, args = {}, { timeoutMs = 60000, signal = null } = {}) {
    await this.initialize({ signal });
    const id = this.nextId++;
    const rawResult = await this._send(
      {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args || {} },
      },
      { timeoutMs, signal },
    );
    return unwrapToolCallResult(rawResult);
  }

  async getCapabilities({ search = undefined, force = false, signal = null } = {}) {
    if (!force && !search && this._capabilitiesCache) return this._capabilitiesCache;
    const args = search ? { search } : {};
    const res = await this.callTool("orchestrator_capabilities", args, { timeoutMs: 20000, signal });
    if (res.isError) throw new Error(res.text || "orchestrator_capabilities failed");
    const caps = res.structured || {};
    if (!search) this._capabilitiesCache = caps;
    return caps;
  }

  async delegateTask(
    {
      task,
      title = undefined,
      role = undefined,
      isolation = undefined,
      target = undefined,
      mode = "async",
      timeoutMs = undefined,
      runtimeMode = undefined,
      interactionMode = undefined,
      clientRequestId = undefined,
    },
    { signal = null } = {},
  ) {
    const args = {
      task: String(task || ""),
      mode,
      clientRequestId: clientRequestId || `uc_${crypto.randomBytes(6).toString("hex")}`,
    };
    if (title) args.title = String(title).slice(0, 120);
    if (role) args.role = role;
    if (isolation) args.isolation = isolation;
    if (target) args.target = target;
    if (timeoutMs !== undefined && mode === "wait") args.timeoutMs = Math.min(45000, Math.max(1000, Number(timeoutMs)));
    if (runtimeMode) args.runtimeMode = runtimeMode;
    if (interactionMode) args.interactionMode = interactionMode;
    const res = await this.callTool("delegate_task", args, {
      timeoutMs: mode === "wait" ? 55000 : 30000,
      signal,
    });
    if (res.isError) throw new Error(res.text || "delegate_task failed");
    return res.structured || { rawText: res.text };
  }

  async getTaskStatus(taskId, { signal = null } = {}) {
    const res = await this.callTool("task_status", { taskId: String(taskId) }, { timeoutMs: 20000, signal });
    if (res.isError) throw new Error(res.text || "task_status failed");
    return res.structured || { rawText: res.text };
  }

  async cancelTask(taskId, reason = "cancelled by ultracode orchestrator", { signal = null } = {}) {
    const res = await this.callTool(
      "task_cancel",
      {
        taskId: String(taskId),
        reason: String(reason || "cancelled").slice(0, 2000),
        clientRequestId: `uc_cancel_${crypto.randomBytes(4).toString("hex")}`,
      },
      { timeoutMs: 15000, signal },
    );
    if (res.isError) throw new Error(res.text || "task_cancel failed");
    return res.structured || { rawText: res.text };
  }

  async readThread(threadId, { signal = null } = {}) {
    const res = await this.callTool("t3_thread_read", { threadId: String(threadId) }, { timeoutMs: 20000, signal });
    if (res.isError) throw new Error(res.text || "t3_thread_read failed");
    return res.structured || { rawText: res.text };
  }
}

module.exports = {
  T3McpClient,
  extractT3McpConfig,
  parseSseMessages,
  unwrapToolCallResult,
};

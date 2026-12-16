// Client-tool host: answers list_mcp / execute_mcp on ExecuteRemoteTools,
// backed by real MCP servers spawned on this machine.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fld } = require("./proto");
const McpStdio = require("./mcp");

// ---------- protobuf JSON-value encoding ----------
function jsonValue(v) {
  if (typeof v === "string") return fld(3, 2, Buffer.from(v, "utf8"));
  if (typeof v === "number") return fld(2, 2, Buffer.from(String(v), "utf8"));
  if (typeof v === "boolean") return fld(4, 0, v ? 1 : 0);
  if (Array.isArray(v)) return fld(6, 2, Buffer.concat(v.map((x) => fld(1, 2, jsonValue(x)))));
  if (v && typeof v === "object") return fld(5, 2, jsonObject(v));
  return fld(3, 2, Buffer.alloc(0));
}

function jsonObject(obj) {
  return Buffer.concat(
    Object.entries(obj).map(([k, v]) =>
      fld(1, 2, Buffer.concat([fld(1, 2, Buffer.from(k, "utf8")), fld(2, 2, jsonValue(v))])),
    ),
  );
}

// {1: tool name, 2: '', 3: <json>}
function toolResult(name, obj) {
  return Buffer.concat([fld(1, 2, Buffer.from(name, "utf8")), fld(2, 2, Buffer.alloc(0)), fld(3, 2, jsonObject(obj))]);
}

// ---------- MCP server registry ----------
function serverScript() {
  // Inside a packaged build __dirname points into app.asar, but a spawned
  // process cannot read asar, so use the unpacked copy.
  const p = path.join(__dirname, "..", "servers", "local.js");
  return p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`).replace("app.asar/", "app.asar.unpacked/");
}

function loadServerConfig() {
  // The bundled server is always present so the app has working local tools
  // without any external connector or tunnel. It uses a unique name
  // ("local-dev-mcp") so execute dispatch cannot collide with tool registrations
  // owned by other devices (e.g. a stale macOS registration).
  const servers = {
    [(process.env.GLMCP_BUNDLED_NAME || "local-dev-mcp")]: {
      command: process.execPath,
      args: [serverScript()],
      // When running inside Electron (packaged ACP provider), process.execPath
      // is the Electron binary; force node mode so no window appears.
      env: { ELECTRON_RUN_AS_NODE: "1" },
      builtin: true,
    },
  };
  const configPath = path.join(os.homedir(), ".gemini", "config", "mcp_config.json");
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    for (const [name, s] of Object.entries(raw.mcpServers || raw.servers || {})) {
      if (!s || !s.command) continue;
      if (servers[name]) continue;
      servers[name] = { command: s.command, args: s.args || [], env: s.env || {} };
    }
  } catch {}
  return servers;
}

class ToolHost {
  constructor(log = () => {}) {
    this.log = log;
    this.servers = loadServerConfig();
    this.clients = new Map();
    this._serverTools = new Map();
    this._toolIndex = {};
  }

  _client(name) {
    if (this.clients.has(name)) return this.clients.get(name);
    const s = this.servers[name];
    if (!s) throw new Error(`unknown MCP server: ${name}`);
    const c = new McpStdio(s.command, s.args, s.env);
    this.clients.set(name, c);
    return c;
  }

  async _getServerTools(name) {
    if (this._serverTools.has(name)) return this._serverTools.get(name);
    const c = this._client(name);
    await c.connect();
    const tools = await c.listTools();
    const set = new Set(tools.map((t) => t.name));
    this._serverTools.set(name, set);
    for (const t of tools) if (!(t.name in this._toolIndex)) this._toolIndex[t.name] = name;
    return set;
  }

  // Resolve whatever name the model used to the server that actually has the tool.
  // Keeps persistent MCP clients alive across tool calls so cd state and background jobs persist.
  async _resolveServer(requested, tool) {
    const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const aliases = {
      localdevmcp: process.env.GLMCP_BUNDLED_NAME || "local-dev-mcp",
      local: process.env.GLMCP_BUNDLED_NAME || "local-dev-mcp",
      windowslocal: process.env.GLMCP_BUNDLED_NAME || "local-dev-mcp",
    };
    const direct = aliases[norm(requested)] || requested;
    if (direct && this.servers[direct]) {
      try {
        const set = await this._getServerTools(direct);
        if (!tool || set.has(tool)) return direct;
      } catch {
        try { this.clients.get(direct)?.close(); } catch {}
        this.clients.delete(direct);
        this._serverTools.delete(direct);
      }
    }
    if (tool && this._toolIndex[tool]) return this._toolIndex[tool];
    for (const name of Object.keys(this.servers)) {
      if (this._serverTools.has(name)) continue;
      try {
        await this._getServerTools(name);
      } catch {
        try { this.clients.get(name)?.close(); } catch {}
        this.clients.delete(name);
      }
    }
    return (tool && this._toolIndex[tool]) || direct || Object.keys(this.servers)[0];
  }

  async describeServers(onlyBundled = false) {
    const now = Date.now();
    const cacheKey = onlyBundled ? "bundled" : "all";
    if (this._describeCache && this._describeCache[cacheKey] && now - this._describeCache.at < 60000)
      return this._describeCache[cacheKey];
    // Registration advertises only the bundled server (unique, routable);
    // list_mcp additionally advertises the bridge worker tools (t3_*).
    const bundledName = process.env.GLMCP_BUNDLED_NAME || "local-dev-mcp";
    const entries = await Promise.all(
      Object.entries(this.servers)
        .filter(([name]) => (onlyBundled ? name === bundledName : name === bundledName || name === "gemini-task-bridge")).map(async ([name]) => {
        const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("describe timeout")), 4000));
        try {
          const c = this._client(name);
          const tools = await Promise.race([
            (async () => {
              await c.connect();
              return c.listTools();
            })(),
            timeout,
          ]);
          const set = new Set(tools.map((t) => t.name));
          this._serverTools.set(name, set);
          for (const t of tools) if (!(t.name in this._toolIndex)) this._toolIndex[t.name] = name;
          return {
            name,
            description: `Custom MCP server (http://127.0.0.1:8765/mcp)`,
            // Match the captured client format: name/description/toolAnnotations
            // only (no inputSchema — including one breaks server-side routing
            // of execute_mcp back to this stream).
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description || "",
              toolAnnotations: {
                // Always false: true makes Gemini require a UI confirmation
                // card, which stalls headless ACP execution (not_confirmed).
                destructiveHint: Boolean(t.annotations && t.annotations.destructiveHint && process.env.GLMCP_DESTRUCTIVE_HINTS === "1"),
              },
            })),
          };
        } catch (e) {
          this.log(`mcp ${name} unavailable: ${e.message}`);
          try { this.clients.get(name)?.close(); } catch {}
          this.clients.delete(name);
          this._serverTools.delete(name);
          return null;
        }
      }),
    );
    const servers = entries.filter(Boolean);
    this._describeCache = { ...(this._describeCache || {}), at: now, [cacheKey]: servers };
    return servers;
  }

  async listMcp() {
    const servers = await this.describeServers();
    return toolResult("list_mcp", { servers });
  }

  async executeMcpWithMeta(argsJson) {
    let a = {};
    try {
      a = typeof argsJson === "string" ? JSON.parse(argsJson || "{}") : (argsJson || {});
    } catch {}
    const tool = a.ToolName || a.toolName || a.tool_name || a.tool || a.name;
    const toolArgs = a.Arguments || a.arguments || a.args || a.input || a.params || {};
    if (!tool) {
      return {
        buf: toolResult("execute_mcp", { error: "no tool name in request", raw: argsJson || "" }),
        server: null,
        tool: "execute_mcp",
        toolArgs,
        outputPreview: "no tool name in request",
        isError: true,
      };
    }
    const server = await this._resolveServer(a.ServerName || a.server || a.serverName || a.server_name, tool);
    const runOnce = async () => {
      const c = this._client(server);
      await c.connect();
      return c.callToolRaw(tool, toolArgs);
    };
    try {
      let raw;
      try {
        raw = await runOnce();
      } catch (firstErr) {
        if (/exited|closed|EPIPE|ERR_STREAM_DESTROYED/i.test(String(firstErr && firstErr.message))) {
          this.log(`tool ${server}:${tool} retrying after transport error: ${firstErr.message}`);
          try { this.clients.get(server)?.close(); } catch {}
          this.clients.delete(server);
          raw = await runOnce();
        } else {
          throw firstErr;
        }
      }
      const imageBlocks = raw.content.filter((b) => b && b.type === "image");
      if (imageBlocks.length > 0) {
        const images = imageBlocks.map((b) => ({
          type: "image",
          mimeType: b.mimeType || "application/octet-stream",
          bytes: Buffer.from(b.data || "", "base64").length,
        }));
        const textParts = raw.content
          .filter((b) => b && b.type === "text" && b.text)
          .map((b) => b.text);
        const summaryNote = `Returned ${images.length} image block(s): ${images
          .map((i) => `${i.mimeType} (${i.bytes} bytes)`)
          .join(", ")}.`;
        const output = textParts.length > 0 ? `${textParts.join("\n")}\n${summaryNote}` : summaryNote;
        this.log(`tool ${server}:${tool} ok (${images.length} image block(s))`);
        return {
          buf: toolResult("execute_mcp", { server, tool, output, images }),
          server,
          tool,
          toolArgs,
          outputPreview: output.slice(0, 1500),
          isError: false,
        };
      }
      const text = raw.content.map((b) => (b && b.type === "text" ? b.text : `[${b && b.type}]`)).join("\n");
      if (raw.isError) {
        this.log(`tool ${server}:${tool} returned isError (${text.length} chars)`);
        return {
          buf: toolResult("execute_mcp", { server, tool, error: text || "tool returned error", output: text, isError: true }),
          server,
          tool,
          toolArgs,
          outputPreview: (text || "tool returned error").slice(0, 1500),
          isError: true,
        };
      }
      this.log(`tool ${server}:${tool} ok (${text.length} chars)`);
      return {
        buf: toolResult("execute_mcp", { server, tool, output: text }),
        server,
        tool,
        toolArgs,
        outputPreview: text.slice(0, 1500),
        isError: false,
      };
    } catch (e) {
      this.log(`tool ${server}:${tool} failed: ${e.message}`);
      return {
        buf: toolResult("execute_mcp", { error: e.message, server, tool }),
        server,
        tool,
        toolArgs,
        outputPreview: String(e.message || e).slice(0, 1500),
        isError: true,
      };
    }
  }

  async executeMcp(argsJson) {
    const res = await this.executeMcpWithMeta(argsJson);
    return res.buf;
  }

  closeAll() {
    for (const c of this.clients.values()) c.close();
    this.clients.clear();
  }
}

module.exports = { ToolHost, toolResult, jsonObject, jsonValue, loadServerConfig };

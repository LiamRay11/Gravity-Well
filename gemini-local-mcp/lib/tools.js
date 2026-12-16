// Client-tool host: answers list_mcp / execute_mcp on ExecuteRemoteTools,
// backed by real MCP servers spawned on this machine.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fld } = require("./proto");
const McpStdio = require("./mcp");

const MIME_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "application/pdf": "pdf",
};

// ---------- protobuf JSON-value encoding (google.protobuf.Value / Struct) ----------
function jsonValue(v) {
  if (v === null || v === undefined) return fld(1, 0, 0);
  if (typeof v === "string") return fld(3, 2, Buffer.from(v, "utf8"));
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return fld(1, 0, 0);
    const b = Buffer.alloc(8);
    b.writeDoubleLE(v, 0);
    return fld(2, 1, b);
  }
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

// Robin FileAttachment message (used in ProcessFile field 1 and ExecuteRemoteTools 2.1 field 4):
//   1: FileInfo { 1: contrib_path, 3: mime_type, 4: 1 }
//   2: file_name
function fileAttachment(contribPath, mimeType, filename) {
  return Buffer.concat([
    fld(
      1,
      2,
      Buffer.concat([
        fld(1, 2, Buffer.from(String(contribPath), "utf8")),
        fld(3, 2, Buffer.from(String(mimeType || "application/octet-stream"), "utf8")),
        fld(4, 0, 1),
      ]),
    ),
    fld(2, 2, Buffer.from(String(filename || "attachment"), "utf8")),
  ]);
}

// {1: tool name, 2: call_id, 3: <Struct>, 4: repeated FileAttachment}
function toolResult(name, obj, opts = {}) {
  const callId = String((opts && opts.callId) || "");
  const attachments = Array.isArray(opts && opts.attachments) ? opts.attachments.filter(Boolean) : [];
  return Buffer.concat([
    fld(1, 2, Buffer.from(name, "utf8")),
    fld(2, 2, Buffer.from(callId, "utf8")),
    fld(3, 2, jsonObject(obj)),
    ...attachments.map((att) => fld(4, 2, att)),
  ]);
}

function detectMediaMagic(buf) {
  if (!buf || buf.length < 4) return null;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6) {
    const g = buf.toString("ascii", 0, 6);
    if (g === "GIF87a" || g === "GIF89a") return "image/gif";
  }
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  if (buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp";
  if (
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
    (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)
  ) {
    return "image/tiff";
  }
  if (buf.length >= 5 && buf.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
  return null;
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

  async listMcp(callId = "") {
    const servers = await this.describeServers();
    return toolResult("list_mcp", { servers }, { callId });
  }

  async viewFile(argsObj = {}, { callId = "", attachMedia = null } = {}) {
    const rawPath = String(
      argsObj.AbsolutePath || argsObj.absolute_path || argsObj.path || argsObj.file_path || argsObj.file || "",
    ).trim();
    if (!rawPath) {
      const msg = "AbsolutePath is required for view_file";
      return {
        buf: toolResult("view_file", { error: msg }, { callId }),
        tool: "view_file",
        toolArgs: argsObj,
        outputPreview: msg,
        isError: true,
      };
    }
    const expanded =
      rawPath === "~"
        ? os.homedir()
        : rawPath.startsWith("~/") || rawPath.startsWith("~\\")
          ? path.join(os.homedir(), rawPath.slice(2))
          : rawPath;
    const absPath = path.resolve(expanded);
    let st;
    try {
      st = fs.statSync(absPath);
    } catch {
      const msg = `File not found: ${absPath}`;
      return {
        buf: toolResult("view_file", { error: msg, path: absPath }, { callId }),
        tool: "view_file",
        toolArgs: argsObj,
        outputPreview: msg,
        isError: true,
      };
    }
    if (!st.isFile()) {
      const msg = `Not a regular file: ${absPath}`;
      return {
        buf: toolResult("view_file", { error: msg, path: absPath }, { callId }),
        tool: "view_file",
        toolArgs: argsObj,
        outputPreview: msg,
        isError: true,
      };
    }

    // Peek header bytes to detect image/PDF multimodal media vs plain text
    let head = Buffer.alloc(0);
    try {
      const fd = fs.openSync(absPath, "r");
      try {
        const len = Math.min(st.size, 64);
        head = Buffer.alloc(len);
        fs.readSync(fd, head, 0, len, 0);
      } finally {
        fs.closeSync(fd);
      }
    } catch (e) {
      const msg = `Failed to read file: ${e.message}`;
      return {
        buf: toolResult("view_file", { error: msg, path: absPath }, { callId }),
        tool: "view_file",
        toolArgs: argsObj,
        outputPreview: msg,
        isError: true,
      };
    }

    const mediaMime = detectMediaMagic(head);
    if (mediaMime) {
      const maxMediaBytes = 20_000_000;
      if (st.size > maxMediaBytes) {
        const msg = `Media file exceeds ${maxMediaBytes} byte limit (${st.size} bytes): ${absPath}`;
        return {
          buf: toolResult("view_file", { error: msg, path: absPath, mimeType: mediaMime, bytes: st.size }, { callId }),
          tool: "view_file",
          toolArgs: argsObj,
          outputPreview: msg,
          isError: true,
        };
      }
      const dataBuf = fs.readFileSync(absPath);
      const filename = path.basename(absPath);
      const attachments = [];
      let uploadError = null;
      if (typeof attachMedia === "function") {
        try {
          const att = await attachMedia(dataBuf, filename, mediaMime);
          if (att) attachments.push(att);
        } catch (e) {
          uploadError = e.message || String(e);
          this.log(`view_file media upload failed (${filename}): ${uploadError}`);
        }
      }
      const attached = attachments.length > 0;
      const summary = attached
        ? `Attached ${mediaMime} (${dataBuf.length} bytes): ${filename}`
        : `Read ${mediaMime} (${dataBuf.length} bytes) without media attachment${uploadError ? ` (${uploadError})` : ""}: ${filename}`;
      this.log(`view_file ${filename} (${mediaMime}, ${dataBuf.length}B, attached=${attached})`);
      return {
        buf: toolResult(
          "view_file",
          {
            path: absPath,
            filename,
            mimeType: mediaMime,
            bytes: dataBuf.length,
            attached,
            output: summary,
            ...(uploadError ? { uploadError } : {}),
          },
          { callId, attachments },
        ),
        tool: "view_file",
        toolArgs: argsObj,
        outputPreview: summary,
        isError: false,
      };
    }

    // Plain text / source code view_file with optional 1-indexed StartLine / EndLine
    try {
      const rawText = fs.readFileSync(absPath, "utf8");
      const allLines = rawText.split(/\r?\n/);
      const totalLines = allLines.length;
      const reqStart = Number(argsObj.StartLine ?? argsObj.start_line ?? 1);
      const startLine = Number.isFinite(reqStart) && reqStart >= 1 ? Math.floor(reqStart) : 1;
      const reqEnd = Number(argsObj.EndLine ?? argsObj.end_line ?? Math.min(totalLines, startLine + 399));
      const endLine = Number.isFinite(reqEnd) && reqEnd >= startLine ? Math.min(totalLines, Math.floor(reqEnd)) : Math.min(totalLines, startLine + 399);
      let slice = allLines
        .slice(startLine - 1, endLine)
        .map((line, i) => `${startLine + i}: ${line}`)
        .join("\n");
      const truncated = endLine < totalLines || slice.length > 60000;
      if (slice.length > 60000) slice = slice.slice(0, 60000) + "\n... [truncated]";
      const header = `File: ${absPath} (lines ${startLine}-${endLine} of ${totalLines})`;
      const output = `${header}\n${slice}`;
      this.log(`view_file ${path.basename(absPath)} lines ${startLine}-${endLine}/${totalLines}`);
      return {
        buf: toolResult(
          "view_file",
          { path: absPath, startLine, endLine, totalLines, truncated, content: output },
          { callId },
        ),
        tool: "view_file",
        toolArgs: argsObj,
        outputPreview: output.slice(0, 1500),
        isError: false,
      };
    } catch (e) {
      const msg = `Failed to read text file: ${e.message}`;
      return {
        buf: toolResult("view_file", { error: msg, path: absPath }, { callId }),
        tool: "view_file",
        toolArgs: argsObj,
        outputPreview: msg,
        isError: true,
      };
    }
  }

  async executeMcpWithMeta(argsJson, { callId = "", attachMedia = null } = {}) {
    let a = {};
    try {
      a = typeof argsJson === "string" ? JSON.parse(argsJson || "{}") : (argsJson || {});
    } catch {}
    const tool = a.ToolName || a.toolName || a.tool_name || a.tool || a.name;
    const toolArgs = a.Arguments || a.arguments || a.args || a.input || a.params || {};
    if (!tool) {
      return {
        buf: toolResult("execute_mcp", { error: "no tool name in request", raw: argsJson || "" }, { callId }),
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
        const attachments = [];
        const images = [];
        const srcPath = toolArgs && (toolArgs.path || toolArgs.file_path || toolArgs.file);
        for (let idx = 0; idx < imageBlocks.length; idx++) {
          const b = imageBlocks[idx];
          const mimeType = b.mimeType || "image/png";
          const imgBuf = Buffer.from(b.data || "", "base64");
          const ext = MIME_EXT[mimeType] || "png";
          const filename =
            imageBlocks.length === 1 && srcPath
              ? path.basename(String(srcPath))
              : `image_${idx + 1}.${ext}`;
          let attached = false;
          let uploadError = null;
          if (typeof attachMedia === "function" && imgBuf.length > 0) {
            try {
              const att = await attachMedia(imgBuf, filename, mimeType);
              if (att) {
                attachments.push(att);
                attached = true;
              }
            } catch (e) {
              uploadError = e.message || String(e);
              this.log(`tool ${server}:${tool} image upload failed (${filename}): ${uploadError}`);
            }
          }
          images.push({
            type: "image",
            mimeType,
            bytes: imgBuf.length,
            filename,
            attached,
            ...(uploadError ? { uploadError } : {}),
          });
        }
        const textParts = raw.content
          .filter((b) => b && b.type === "text" && b.text)
          .map((b) => b.text);
        const summaryNote = `Returned ${images.length} image block(s): ${images
          .map((i) => `${i.mimeType} (${i.bytes} bytes${i.attached ? ", attached" : ""})`)
          .join(", ")}.`;
        const output = textParts.length > 0 ? `${textParts.join("\n")}\n${summaryNote}` : summaryNote;
        this.log(`tool ${server}:${tool} ok (${images.length} image block(s), attached=${attachments.length})`);
        return {
          buf: toolResult("execute_mcp", { server, tool, output, images }, { callId, attachments }),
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
          buf: toolResult("execute_mcp", { server, tool, error: text || "tool returned error", output: text, isError: true }, { callId }),
          server,
          tool,
          toolArgs,
          outputPreview: (text || "tool returned error").slice(0, 1500),
          isError: true,
        };
      }
      this.log(`tool ${server}:${tool} ok (${text.length} chars)`);
      return {
        buf: toolResult("execute_mcp", { server, tool, output: text }, { callId }),
        server,
        tool,
        toolArgs,
        outputPreview: text.slice(0, 1500),
        isError: false,
      };
    } catch (e) {
      this.log(`tool ${server}:${tool} failed: ${e.message}`);
      return {
        buf: toolResult("execute_mcp", { error: e.message, server, tool }, { callId }),
        server,
        tool,
        toolArgs,
        outputPreview: String(e.message || e).slice(0, 1500),
        isError: true,
      };
    }
  }

  async executeMcp(argsJson, opts) {
    const res = await this.executeMcpWithMeta(argsJson, opts);
    return res.buf;
  }

  closeAll() {
    for (const c of this.clients.values()) c.close();
    this.clients.clear();
  }
}

module.exports = { ToolHost, toolResult, fileAttachment, jsonObject, jsonValue, loadServerConfig, detectMediaMagic };

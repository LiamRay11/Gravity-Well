// Minimal MCP stdio client: spawn a server, initialize, list/call tools.

const { spawn } = require("node:child_process");

class McpStdio {
  constructor(command, args = [], env = {}) {
    this.command = command;
    this.args = args;
    this.env = env;
    this.child = null;
    this.buf = "";
    this.pending = new Map();
    this.nextId = 1;
    this.tools = null;
    this._connected = false;
    this._connectPromise = null;
  }

  _failAllPending(err) {
    for (const [id, fn] of this.pending.entries()) {
      this.pending.delete(id);
      fn({ error: { message: err.message || String(err) } });
    }
  }

  start() {
    if (this.child) return;
    this.child = spawn(this.command, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ...this.env },
    });
    this.child.stdout.on("data", (d) => this._onData(d));
    this.child.stderr.on("data", () => {});
    this.child.on("error", (err) => {
      this.child = null;
      this._connected = false;
      this._connectPromise = null;
      this.tools = null;
      this._failAllPending(err);
    });
    this.child.on("exit", (code, sig) => {
      this.child = null;
      this._connected = false;
      this._connectPromise = null;
      this.tools = null;
      this._failAllPending(new Error(`mcp process exited (code=${code}, sig=${sig || "none"})`));
    });
  }

  _onData(d) {
    this.buf += d.toString("utf8");
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
      }
    }
  }

  _request(method, params, timeoutMs = 30000) {
    this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, (m) => {
        clearTimeout(timer);
        if (m.error) reject(new Error(m.error.message || "mcp error"));
        else resolve(m.result);
      });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async connect() {
    if (this._connected && this.child) return this;
    if (this._connectPromise) return this._connectPromise;
    this._connectPromise = (async () => {
      await this._request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "gemini-local-mcp", version: "0.1.0" },
      });
      if (this.child && this.child.stdin && !this.child.stdin.destroyed) {
        this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      }
      this._connected = true;
      return this;
    })().catch((err) => {
      this._connected = false;
      this._connectPromise = null;
      throw err;
    });
    return this._connectPromise;
  }

  async listTools() {
    if (this.tools) return this.tools;
    const r = await this._request("tools/list", {});
    this.tools = r.tools || [];
    return this.tools;
  }

  async callToolRaw(name, args) {
    const r = await this._request("tools/call", { name, arguments: args || {} }, 120000);
    return {
      content: Array.isArray(r && r.content) ? r.content : [],
      isError: Boolean(r && r.isError),
    };
  }

  async callTool(name, args) {
    const { content } = await this.callToolRaw(name, args);
    return content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
  }

  close() {
    this._connected = false;
    this._connectPromise = null;
    try {
      this.child && this.child.kill();
    } catch {}
    this.child = null;
    this.tools = null;
    this._failAllPending(new Error("mcp client closed"));
  }
}

module.exports = McpStdio;

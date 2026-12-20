#!/usr/bin/env node
// Bundled MCP server: P0 + P1 + P2 local file, search, shell, background job, git,
// system_ops, http_request, windows_bridge, read_image, read_pdf, ssh_hosts, ssh_run,
// scp_sync, and serial_ops tools (21 tools total).
// Plain Node (zero npm dependencies), JSON-RPC 2.0 over newline-delimited stdio.

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const zlib = require("node:zlib");
const { spawn, execFileSync } = require("node:child_process");

const IS_WIN = process.platform === "win32";
const SERVER_INFO = { name: "local", version: "2.1.0" };

const DEFAULT_IGNORE_DIRS = new Set([
  ".git",
  "target",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".cache",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  "DerivedData",
  "Pods",
  ".gradle",
  ".idea",
  "$RECYCLE.BIN",
  "System Volume Information",
]);

const GIT_ALLOWED_ACTIONS = [
  "status",
  "diff",
  "log",
  "show",
  "add",
  "commit",
  "branch",
  "checkout",
  "switch",
  "rev-parse",
  "stash",
  "pull",
  "fetch",
  "push",
  "clone",
  "remote",
  "worktree",
];

const POWERSHELL_HINT_RE =
  /(?:^\s*&\s+["']|\$env:[A-Za-z_]|\b(?:Get|Set|New|Remove|Add|Clear|Copy|Move|Rename|Test|Select|Where|ForEach|Format|Out|Write|Start|Stop|Restart|Invoke|Measure|Sort|Group|ConvertTo|ConvertFrom|Export|Import|Expand|Compress|Resolve|Join|Split|Enable|Disable|Register|Unregister|Wait|Watch|Show|Hide|Read|Update|Install|Uninstall)-[A-Za-z]+\b|\[[A-Za-z0-9_.]+\]::|\$[A-Za-z_]\w*\s*=)/i;

const MSYS_PATH_RE = /^\/([a-zA-Z])(?:\/(.*))?$/;

// ---------- Config & Sandbox ----------

function expandHome(p) {
  const s = String(p || "");
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

function normalizeInputPath(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  s = expandHome(s);
  if (IS_WIN) {
    const m = MSYS_PATH_RE.exec(s);
    if (m) {
      const drive = m[1].toUpperCase();
      const rest = (m[2] || "").replace(/\//g, "\\");
      s = `${drive}:\\${rest}`;
    } else {
      s = s.replace(/\//g, "\\");
    }
  }
  return s;
}

function normKey(p) {
  const resolved = path.resolve(p);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

function safeRealpath(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function loadAllowedRoots() {
  const rawRoots = [];

  if (process.env.GLMCP_ROOT) {
    for (const part of process.env.GLMCP_ROOT.split(path.delimiter)) {
      const trimmed = part.trim();
      if (trimmed) rawRoots.push(trimmed);
    }
  }

  const configCandidates = [];
  if (process.env.GLMCP_CONFIG) configCandidates.push(process.env.GLMCP_CONFIG);
  configCandidates.push(path.join(os.homedir(), ".gemini", "config", "local_mcp_config.json"));

  if (rawRoots.length === 0) {
    for (const cfgPath of configCandidates) {
      try {
        if (!fs.existsSync(cfgPath)) continue;
        const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
        if (Array.isArray(parsed.allowed_roots)) {
          for (const r of parsed.allowed_roots) {
            if (typeof r === "string" && r.trim()) rawRoots.push(r.trim());
          }
        } else if (typeof parsed.root === "string" && parsed.root.trim()) {
          rawRoots.push(parsed.root.trim());
        }
        if (rawRoots.length > 0) break;
      } catch {
        // Ignore malformed optional config
      }
    }
  }

  if (rawRoots.length === 0) {
    if (IS_WIN) {
      // Allow all mounted local drives (C:\, E:\, etc.) by default unless explicitly
      // restricted via GLMCP_ROOT or ~/.gemini/config/local_mcp_config.json.
      for (let code = 65; code <= 90; code++) {
        const drive = `${String.fromCharCode(code)}:\\`;
        try {
          if (fs.existsSync(drive)) rawRoots.push(drive);
        } catch {}
      }
      if (rawRoots.length === 0) rawRoots.push(os.homedir());
    } else {
      rawRoots.push("/");
    }
  }

  const seen = new Set();
  const roots = [];
  for (const r of rawRoots) {
    const resolved = path.resolve(normalizeInputPath(r));
    const key = normKey(resolved);
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(resolved);
    }
  }
  return roots;
}

const ALLOWED_ROOTS = loadAllowedRoots();
const ALLOWED_ROOT_REALPATHS = ALLOWED_ROOTS.map((r) => safeRealpath(r));

function isWithinRoot(candidate, root) {
  const c = normKey(candidate);
  const r = normKey(root);
  if (c === r) return true;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return c.startsWith(prefix);
}

function isAllowedPath(absPath) {
  if (ALLOWED_ROOTS.some((r) => isWithinRoot(absPath, r))) {
    // Also verify nearest existing ancestor's realpath to prevent symlink escape
    let probe = absPath;
    while (true) {
      if (fs.existsSync(probe)) {
        const real = safeRealpath(probe);
        return (
          ALLOWED_ROOTS.some((r) => isWithinRoot(real, r)) ||
          ALLOWED_ROOT_REALPATHS.some((r) => isWithinRoot(real, r))
        );
      }
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    return true;
  }
  return false;
}

function isDriveOrFsRoot(absPath) {
  const parsed = path.parse(absPath);
  return normKey(absPath) === normKey(parsed.root);
}

function toFsPath(absPath) {
  if (absPath.length > 32000) {
    throw new Error(`Path exceeds maximum safe length (${absPath.length} chars)`);
  }
  if (IS_WIN && absPath.length >= 248 && !absPath.startsWith("\\\\?\\")) {
    if (absPath.startsWith("\\\\")) {
      return "\\\\?\\UNC\\" + absPath.slice(2);
    }
    return "\\\\?\\" + absPath;
  }
  return absPath;
}

const state = {
  cwd: isAllowedPath(process.cwd()) ? path.resolve(process.cwd()) : ALLOWED_ROOTS[0],
  jobs: new Map(),
};

function resolvePath(rawPath) {
  if (rawPath === undefined || rawPath === null || String(rawPath).trim() === "") {
    return state.cwd;
  }
  const normalized = normalizeInputPath(rawPath);
  const abs = path.isAbsolute(normalized)
    ? path.resolve(normalized)
    : path.resolve(state.cwd, normalized);
  if (abs.length > 32000) {
    throw new Error(`Path exceeds maximum safe length (${abs.length} chars)`);
  }
  if (!isAllowedPath(abs)) {
    throw new Error(
      `Access denied: path "${abs}" is outside allowed roots (${ALLOWED_ROOTS.join(", ")})`,
    );
  }
  return abs;
}

// ---------- Helpers ----------

function ok(text) {
  return { content: [{ type: "text", text: String(text) }] };
}

function err(text) {
  return { isError: true, content: [{ type: "text", text: String(text) }] };
}

function humanSize(bytes) {
  let n = Number(bytes) || 0;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  while (n >= 1024 && idx < units.length - 1) {
    n /= 1024;
    idx++;
  }
  return idx === 0 ? `${n} B` : `${n.toFixed(1)} ${units[idx]}`;
}

function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function splitLines(text) {
  if (!text) return [];
  const normalized = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n")
      ? text.slice(0, -1)
      : text;
  if (normalized === "" && text.length > 0) return [""];
  return normalized.split(/\r?\n/);
}

function detectEol(text) {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      if (i > 0 && text[i - 1] === "\r") crlf++;
      else lf++;
    }
  }
  if (crlf === 0 && lf === 0) return null;
  return crlf > lf ? "\r\n" : "\n";
}

function adaptEol(content, targetEol) {
  if (!targetEol) return content;
  const unified = content.replace(/\r\n/g, "\n");
  return targetEol === "\r\n" ? unified.replace(/\n/g, "\r\n") : unified;
}

function atomicWriteUtf8(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(toFsPath(dir), { recursive: true });
  const tmpPath = path.join(
    dir,
    `.tmp_mcp_${process.pid}_${crypto.randomBytes(6).toString("hex")}`,
  );
  try {
    fs.writeFileSync(toFsPath(tmpPath), content, { encoding: "utf8" });
    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        fs.renameSync(toFsPath(tmpPath), toFsPath(targetPath));
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        if (IS_WIN && (e.code === "EPERM" || e.code === "EACCES" || e.code === "EBUSY")) {
          // Brief synchronous backoff for Windows AV/indexer locks
          const end = Date.now() + 25 * (attempt + 1);
          while (Date.now() < end) {}
          continue;
        }
        break;
      }
    }
    if (lastErr) throw lastErr;
  } catch (e) {
    try {
      if (fs.existsSync(toFsPath(tmpPath))) fs.unlinkSync(toFsPath(tmpPath));
    } catch {}
    throw e;
  }
}

function findBinary(name) {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = IS_WIN
    ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];
  const hasExt = IS_WIN && /\.[a-z0-9]+$/i.test(name);
  for (const d of dirs) {
    if (hasExt || !IS_WIN) {
      const full = path.join(d, name);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {}
    } else {
      for (const ext of exts) {
        const full = path.join(d, name + ext);
        try {
          if (fs.statSync(full).isFile()) return full;
        } catch {}
      }
    }
  }
  return null;
}

const RG_BIN = findBinary("rg");
const GIT_BIN = findBinary("git") || "git";
const PWSH_BIN = IS_WIN ? findBinary("pwsh") || findBinary("powershell") || "powershell.exe" : findBinary("pwsh");
const WSL_BIN = IS_WIN ? findBinary("wsl") : null;
const SSH_BIN = findBinary("ssh") || (IS_WIN ? "ssh.exe" : "ssh");
const SCP_BIN = findBinary("scp") || (IS_WIN ? "scp.exe" : "scp");
const RSYNC_BIN = findBinary("rsync");

function globToRegExp(globPattern, caseInsensitive = IS_WIN) {
  let pat = String(globPattern || "*").replace(/\\/g, "/");
  let re = "^";
  let i = 0;
  while (i < pat.length) {
    const ch = pat[i];
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        if (pat[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
          continue;
        }
        re += ".*";
        i += 2;
        continue;
      }
      re += "[^/]*";
      i++;
    } else if (ch === "?") {
      re += "[^/]";
      i++;
    } else if (ch === "[") {
      let j = i + 1;
      if (j < pat.length && (pat[j] === "!" || pat[j] === "^")) j++;
      if (j < pat.length && pat[j] === "]") j++;
      while (j < pat.length && pat[j] !== "]") j++;
      if (j >= pat.length) {
        re += "\\[";
        i++;
      } else {
        let cls = pat.slice(i + 1, j);
        if (cls.startsWith("!")) cls = "^" + cls.slice(1);
        re += "[" + cls + "]";
        i = j + 1;
      }
    } else if ("\\.^$+(){}|".includes(ch)) {
      re += "\\" + ch;
      i++;
    } else {
      re += ch;
      i++;
    }
  }
  re += "$";
  return new RegExp(re, caseInsensitive ? "i" : "");
}

function truncateHeadTail(text, maxChars) {
  if (!text || text.length <= maxChars) return text;
  const headLen = Math.floor(maxChars * 0.6);
  const tailLen = Math.max(0, maxChars - headLen - 80);
  const omitted = text.length - headLen - tailLen;
  return `${text.slice(0, headLen)}\n... [${omitted} chars truncated] ...\n${text.slice(text.length - tailLen)}`;
}

function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (IS_WIN) {
      execFileSync("taskkill.exe", ["/F", "/T", "/PID", String(pid)], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 5000,
      });
    } else {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        process.kill(pid, "SIGTERM");
      }
    }
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

function resolveShellInvocation(command, shellChoice) {
  const choice = String(shellChoice || "auto").toLowerCase();
  if (IS_WIN) {
    let effective = choice;
    if (effective === "auto") {
      effective = POWERSHELL_HINT_RE.test(command) ? "powershell" : "cmd";
    }
    if (effective === "powershell" || effective === "pwsh") {
      const wrapped =
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
        "$OutputEncoding = [System.Text.Encoding]::UTF8; " +
        command;
      const encoded = Buffer.from(wrapped, "utf16le").toString("base64");
      return {
        bin: PWSH_BIN,
        args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        label: PWSH_BIN.toLowerCase().includes("pwsh") ? "pwsh" : "powershell",
      };
    }
    if (effective === "wsl") {
      return {
        bin: WSL_BIN || "wsl.exe",
        args: ["bash", "-lc", command],
        label: "wsl",
      };
    }
    // Default: cmd (use /s /c "<command>" with windowsVerbatimArguments so quotes are not escaped as \")
    return {
      bin: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${command}"`],
      label: "cmd",
      windowsVerbatimArguments: true,
    };
  }
  if (choice === "powershell" && PWSH_BIN) {
    const encoded = Buffer.from(command, "utf16le").toString("base64");
    return { bin: PWSH_BIN, args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], label: "pwsh" };
  }
  return { bin: "/bin/sh", args: ["-c", command], label: "sh" };
}

function runSubprocess(
  bin,
  args,
  { cwd, env, timeoutSec = 60, maxOutputChars = 24000, shellLabel = "", windowsVerbatimArguments = false, stdinText = null } = {},
) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd,
      env: { ...process.env, PYTHONUTF8: "1", ...(env || {}) },
      stdio: [stdinText !== null ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments,
      detached: !IS_WIN,
    });

    if (stdinText !== null && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(String(stdinText), "utf8");
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, Math.max(1, timeoutSec) * 1000);

    child.stdout.on("data", (d) => stdoutChunks.push(d));
    child.stderr.on("data", (d) => stderrChunks.push(d));

    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        stdout: "",
        stderr: e.message,
        timedOut: false,
        shellLabel,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = truncateHeadTail(Buffer.concat(stdoutChunks).toString("utf8"), maxOutputChars);
      const stderr = truncateHeadTail(Buffer.concat(stderrChunks).toString("utf8"), maxOutputChars);
      resolve({
        exitCode: code === null ? -1 : code,
        stdout,
        stderr,
        timedOut,
        shellLabel,
      });
    });
  });
}

function formatSubprocessResult(res, cwd) {
  const parts = [`exit_code: ${res.exitCode}`, `cwd: ${cwd}`];
  if (res.shellLabel) parts.push(`shell: ${res.shellLabel}`);
  if (res.timedOut) parts.push("timed_out: true");
  if (res.stdout) parts.push(`--- stdout ---\n${res.stdout.replace(/\r?\n$/, "")}`);
  if (res.stderr) parts.push(`--- stderr ---\n${res.stderr.replace(/\r?\n$/, "")}`);
  if (!res.stdout && !res.stderr) parts.push("(no output)");
  return parts.join("\n");
}

function runPowerShell(script, { timeoutSec = 20, maxOutputChars = 200000, stdinText = null } = {}) {
  const wrapped =
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
    "$OutputEncoding = [System.Text.Encoding]::UTF8; " +
    (stdinText !== null ? "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; " : "") +
    script;
  const encoded = Buffer.from(wrapped, "utf16le").toString("base64");
  const bin = PWSH_BIN || "powershell.exe";
  return runSubprocess(bin, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    cwd: state.cwd,
    timeoutSec,
    maxOutputChars,
    shellLabel: "powershell",
    stdinText,
  });
}

function rmtreeReadonlySafe(targetPath) {
  const fsTarget = toFsPath(targetPath);
  const st = fs.lstatSync(fsTarget);
  if (st.isDirectory() && !st.isSymbolicLink()) {
    for (const entry of fs.readdirSync(fsTarget)) {
      rmtreeReadonlySafe(path.join(targetPath, entry));
    }
    try {
      fs.rmdirSync(fsTarget);
    } catch {
      try {
        fs.chmodSync(fsTarget, 0o777);
      } catch {}
      fs.rmdirSync(fsTarget);
    }
  } else {
    try {
      fs.unlinkSync(fsTarget);
    } catch {
      try {
        fs.chmodSync(fsTarget, 0o666);
      } catch {}
      fs.unlinkSync(fsTarget);
    }
  }
}

function buildCompactDiff(oldText, newText, fileName) {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  // Find first and last differing lines for a concise unified diff preview
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start++;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--;
    newEnd--;
  }
  const ctx = 2;
  const loOld = Math.max(0, start - ctx);
  const hiOld = Math.min(oldLines.length, oldEnd + 1 + ctx);
  const loNew = Math.max(0, start - ctx);
  const hiNew = Math.min(newLines.length, newEnd + 1 + ctx);

  const out = [
    `--- a/${fileName}`,
    `+++ b/${fileName}`,
    `@@ -${loOld + 1},${hiOld - loOld} +${loNew + 1},${hiNew - loNew} @@`,
  ];
  for (let i = loOld; i < start; i++) out.push(` ${oldLines[i]}`);
  for (let i = start; i <= oldEnd; i++) out.push(`-${oldLines[i]}`);
  for (let i = start; i <= newEnd; i++) out.push(`+${newLines[i]}`);
  for (let i = oldEnd + 1; i < hiOld; i++) out.push(` ${oldLines[i]}`);

  if (out.length > 120) {
    return out.slice(0, 120).join("\n") + `\n... [${out.length - 120} more diff lines]`;
  }
  return out.join("\n");
}

// ---------- Background Jobs ----------

const JOB_RING_MAX_LINES = 2000;

class BackgroundJob {
  constructor(jobId, command, shellLabel, cwd, proc) {
    this.jobId = jobId;
    this.command = command;
    this.shellLabel = shellLabel;
    this.cwd = cwd;
    this.proc = proc;
    this.pid = proc.pid;
    this.startedAt = Date.now();
    this.endedAt = null;
    this.exitCode = null;
    this.running = true;
    this.lines = [];
    this.partial = "";

    const ingest = (chunk) => {
      const text = this.partial + chunk.toString("utf8");
      const parts = text.split(/\r?\n/);
      this.partial = parts.pop() || "";
      for (const ln of parts) {
        this.lines.push(ln);
        if (this.lines.length > JOB_RING_MAX_LINES) {
          this.lines.shift();
        }
      }
    };

    if (proc.stdout) proc.stdout.on("data", ingest);
    if (proc.stderr) proc.stderr.on("data", ingest);

    proc.on("close", (code) => {
      if (this.partial) {
        this.lines.push(this.partial);
        if (this.lines.length > JOB_RING_MAX_LINES) this.lines.shift();
        this.partial = "";
      }
      this.running = false;
      this.exitCode = code === null ? -1 : code;
      this.endedAt = Date.now();
    });

    proc.on("error", (e) => {
      this.lines.push(`[spawn error] ${e.message}`);
      this.running = false;
      this.exitCode = -1;
      this.endedAt = Date.now();
    });
  }

  elapsedSec() {
    const end = this.endedAt || Date.now();
    return ((end - this.startedAt) / 1000).toFixed(1);
  }

  tail(n = 80) {
    const count = Math.max(1, Number(n) || 80);
    const all = this.partial ? [...this.lines, this.partial] : this.lines;
    return all.slice(-count).join("\n");
  }

  stop() {
    if (this.running && this.pid) {
      killProcessTree(this.pid);
    }
  }
}

function cleanupAllJobs() {
  for (const job of state.jobs.values()) {
    if (job.running) job.stop();
  }
}

process.on("exit", cleanupAllJobs);

// ---------- Tool Definitions (P0 + P1 + P2 Surface: 21 tools) ----------

const TOOLS = [
  {
    name: "pwd",
    description: "Return current working directory, allowed roots, available shells, active background jobs, and system info.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "cd",
    description: "Change the server's current working directory for subsequent commands and relative paths.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Target directory path (absolute or relative)." },
      },
      required: ["path"],
    },
  },
  {
    name: "ls",
    description: "List files and directories at a path, with optional recursive tree via max_depth.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (default: cwd)." },
        show_hidden: { type: "boolean", default: false },
        max_depth: { type: "integer", minimum: 1, maximum: 4, default: 1 },
      },
    },
  },
  {
    name: "read_file",
    description: "Read a text file with 1-indexed line numbers, optional line range, or tail_lines.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
        tail_lines: { type: "integer", minimum: 1, description: "Read the last N lines of the file." },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Atomically create, overwrite, or append to a text file inside allowed roots, preserving LF/CRLF style.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        overwrite: { type: "boolean", default: true },
        append: { type: "boolean", default: false },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description: "Replace exact text in a file (single edit or atomic multi-hunk edits array), refusing ambiguous matches unless replace_all is true.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_text: { type: "string" },
        new_text: { type: "string" },
        replace_all: { type: "boolean", default: false },
        edits: {
          type: "array",
          description: "Atomic batch of {old_text, new_text, replace_all?} edits.",
          items: {
            type: "object",
            properties: {
              old_text: { type: "string" },
              new_text: { type: "string" },
              replace_all: { type: "boolean", default: false },
            },
            required: ["old_text", "new_text"],
          },
        },
      },
      required: ["path"],
    },
  },
  {
    name: "manage_path",
    description: "Filesystem operations inside allowed roots: stat, mkdir, move, copy, or delete a file or directory.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["stat", "mkdir", "move", "copy", "delete"] },
        path: { type: "string" },
        destination: { type: "string", description: "Required for move and copy." },
        recursive: { type: "boolean", default: false, description: "Required to delete non-empty directories; also supported for mkdir." },
      },
      required: ["action", "path"],
    },
  },
  {
    name: "find_files",
    description: "Find files or directories matching a filename or path glob (e.g. '*.rs', 'src/**/*.ts'), sorted by name or mtime.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        entry_type: { type: "string", enum: ["file", "dir", "all"], default: "file" },
        max_depth: { type: "integer", minimum: 1 },
        sort_by: { type: "string", enum: ["name", "mtime"], default: "name" },
        max_results: { type: "integer", default: 50 },
      },
      required: ["pattern"],
    },
  },
  {
    name: "grep_files",
    description: "Search file contents using ripgrep when available or a built-in Node regex engine.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        path: { type: "string" },
        file_glob: { type: "string", description: "Filter files by glob, e.g. '*.js' or '*.rs'." },
        is_regex: { type: "boolean", default: false },
        case_sensitive: { type: "boolean", default: false },
        context_lines: { type: "integer", minimum: 0, maximum: 5, default: 0 },
        files_only: { type: "boolean", default: false },
        max_results: { type: "integer", default: 50 },
      },
      required: ["query"],
    },
  },
  {
    name: "run_command",
    description: "Run a shell command in cwd (cmd or powershell on Windows) with timeout, env overrides, and UTF-8 stdout/stderr.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        cwd: { type: "string" },
        shell: { type: "string", enum: ["auto", "cmd", "powershell", "wsl", "sh"], default: "auto" },
        timeout_sec: { type: "integer", default: 60 },
        env: { type: "object", description: "Extra environment variables." },
        max_output_chars: { type: "integer", default: 24000 },
      },
      required: ["command"],
    },
  },
  {
    name: "background_job",
    description: "Start, list, inspect output, or stop background shell jobs with ring-buffered output and process-tree kill.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "list", "output", "status", "stop"] },
        command: { type: "string", description: "Shell command (required for start)." },
        cwd: { type: "string" },
        shell: { type: "string", enum: ["auto", "cmd", "powershell", "wsl", "sh"], default: "auto" },
        job_id: { type: "string", description: "Job ID (required for output/status and stop)." },
        tail_lines: { type: "integer", default: 80 },
        env: { type: "object" },
      },
      required: ["action"],
    },
  },
  {
    name: "git_ops",
    description: "Run structured Git commands (status, diff, log, show, add, commit, branch, checkout, switch, rev-parse, stash, etc.).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: GIT_ALLOWED_ACTIONS },
        args: { type: "array", items: { type: "string" } },
        path: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "system_ops",
    description: "Inspect system health (CPU, RAM, disk, GPU/battery, uptime), listening network ports, running processes, and terminate a stuck process by PID.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["info", "ports", "processes", "kill"] },
        filter: { type: "string", description: "Optional substring filter for process name/path/address." },
        port: { type: "integer", description: "Optional exact TCP/UDP port filter for action='ports'." },
        pid: { type: "integer", description: "Target PID (required for action='kill')." },
        sort_by: { type: "string", enum: ["memory", "cpu", "name", "pid"], default: "memory" },
        limit: { type: "integer", minimum: 1, maximum: 150, default: 25 },
      },
      required: ["action"],
    },
  },
  {
    name: "http_request",
    description: "Make HTTP/HTTPS requests from this machine (ideal for testing localhost dev servers, LAN services, or REST endpoints without shell quoting issues).",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full http:// or https:// URL." },
        method: {
          type: "string",
          enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
          default: "GET",
        },
        headers: { type: "object", description: "Optional HTTP headers." },
        params: { type: "object", description: "Optional URL query parameters." },
        json_body: { description: "Optional JSON payload (auto-sets Content-Type: application/json)." },
        body: { type: "string", description: "Optional raw UTF-8 text request body (ignored if json_body is set)." },
        timeout_sec: { type: "integer", minimum: 1, maximum: 300, default: 30 },
        verify_ssl: { type: "boolean", default: true, description: "Set false for local self-signed HTTPS certificates." },
        max_body_chars: { type: "integer", minimum: 1000, maximum: 100000, default: 24000 },
      },
      required: ["url"],
    },
  },
  {
    name: "windows_bridge",
    description: "Interact with the Windows desktop: read/write the UTF-8 clipboard, open a local file/folder/URL in Explorer/VS Code/default app, or show a Windows notification.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["clipboard_get", "clipboard_set", "notify", "open"] },
        text: { type: "string", description: "Text for clipboard_set or notification body for notify." },
        title: { type: "string", default: "gemini-local-mcp", description: "Title for notify." },
        target: { type: "string", description: "Local path (within allowed_roots) or http(s) URL for action='open'." },
        app: {
          type: "string",
          enum: ["default", "vscode", "explorer"],
          default: "default",
          description: "Application to open local paths with.",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "read_image",
    description: "Read a local image file (PNG, JPG, WebP, GIF, BMP, TIFF) inside allowed_roots and return an MCP image content block when within max_bytes (max_dimension is a hint in plain-Node mode).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the local image file." },
        max_dimension: {
          type: "integer",
          minimum: 128,
          maximum: 4096,
          default: 1600,
          description: "Hint for target max width/height in pixels (not resized in plain-Node mode; size is enforced via max_bytes).",
        },
        max_bytes: {
          type: "integer",
          minimum: 1,
          maximum: 8000000,
          default: 2500000,
          description: "Maximum raw image size in bytes to inline as an MCP image content block.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "read_pdf",
    description: "Inspect local PDF files (datasheets, papers, manuals) inside allowed_roots: extract text by page range, view metadata, or search across all pages with a query.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the local PDF file." },
        start_page: { type: "integer", minimum: 1, default: 1, description: "1-indexed first page to read." },
        end_page: { type: "integer", minimum: 1, description: "1-indexed last page (inclusive; defaults to start_page + 9)." },
        query: { type: "string", description: "Optional text/regex query to search across all pages and return matching snippets." },
        is_regex: { type: "boolean", default: false },
        metadata_only: { type: "boolean", default: false, description: "Return only page count, per-page character counts, and PDF Info metadata." },
        max_chars: { type: "integer", minimum: 1000, maximum: 100000, default: 36000 },
      },
      required: ["path"],
    },
  },
  {
    name: "ssh_hosts",
    description: "List configured SSH host profiles from ~/.ssh/config and app config (ssh_hosts), and optionally test connectivity to a specific host.",
    inputSchema: {
      type: "object",
      properties: {
        test_host: { type: "string", description: "Optional host alias or user@host to ping over SSH." },
      },
    },
  },
  {
    name: "ssh_run",
    description: "Execute a command on a remote SSH host using OpenSSH (resolves aliases from ~/.ssh/config and app config). Set powershell=true to wrap with powershell -NoProfile -Command.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "SSH host alias or user@host." },
        command: { type: "string" },
        powershell: { type: "boolean", description: "Wrap remote command with powershell -NoProfile -Command." },
        user: { type: "string", description: "Optional SSH username override." },
        port: { type: "integer", description: "Optional SSH port override." },
        identity_file: { type: "string", description: "Optional private key path override." },
        timeout_sec: { type: "integer", default: 120 },
      },
      required: ["host", "command"],
    },
  },
  {
    name: "scp_sync",
    description: "Copy a file or directory to or from a remote SSH host (direction='push'|'pull', recursive scp -r, optional rsync with automatic scp fallback).",
    inputSchema: {
      type: "object",
      properties: {
        local_path: { type: "string" },
        host: { type: "string" },
        remote_path: { type: "string" },
        direction: { type: "string", enum: ["push", "pull"], default: "push" },
        use_rsync: { type: "boolean", default: false, description: "Use rsync -az when available, otherwise fall back to scp with a note." },
        user: { type: "string" },
        port: { type: "integer" },
        identity_file: { type: "string" },
        timeout_sec: { type: "integer", default: 180 },
      },
      required: ["local_path", "host", "remote_path"],
    },
  },
  {
    name: "serial_ops",
    description: "List Windows COM serial ports (with WMI descriptions when available), capture serial output, or write data and read the response.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "read", "write"] },
        port: { type: "string", description: "Serial port name (e.g. 'COM3'). Required for read/write." },
        baudrate: { type: "integer", default: 115200 },
        duration_sec: { type: "number", minimum: 0.1, maximum: 30.0, default: 2.0, description: "Capture duration in seconds for action='read'." },
        data: { type: "string", description: "Text to transmit for action='write'." },
        append_newline: { type: "boolean", default: true, description: "Append CRLF (\\r\\n) to transmitted data on write." },
        read_after_sec: { type: "number", minimum: 0.0, maximum: 15.0, default: 1.0, description: "Seconds to read response after write (0 to skip)." },
        hex_output: { type: "boolean", default: false, description: "Include hex dump of received bytes." },
      },
      required: ["action"],
    },
  },
];

// ---------- Tool Handlers ----------

function toolPwd() {
  let activeJobs = 0;
  for (const j of state.jobs.values()) {
    if (j.running) activeJobs++;
  }
  const shells = IS_WIN
    ? [PWSH_BIN.toLowerCase().includes("pwsh") ? "pwsh" : "powershell", "cmd", ...(WSL_BIN ? ["wsl"] : [])]
    : ["sh", ...(PWSH_BIN ? ["pwsh"] : [])];

  const lines = [
    `cwd: ${state.cwd}`,
    `user: ${os.userInfo().username}`,
    `host: ${os.hostname()}`,
    `platform: ${os.platform()} ${os.arch()} (${os.release()}, Node ${process.version})`,
    `server_version: ${SERVER_INFO.version}`,
    `active_background_jobs: ${activeJobs}`,
    `shells: ${shells.join(", ")}`,
    `grep_backend: ${RG_BIN ? "ripgrep (rg)" : "node"}`,
    `allowed_roots:\n${ALLOWED_ROOTS.map((r) => `  - ${r}`).join("\n")}`,
  ];
  return ok(lines.join("\n"));
}

function toolCd(a) {
  if (!a.path) return err("path is required");
  const target = resolvePath(a.path);
  let st;
  try {
    st = fs.statSync(toFsPath(target));
  } catch {
    return err(`Directory not found: ${target}`);
  }
  if (!st.isDirectory()) return err(`Not a directory: ${target}`);
  state.cwd = target;
  return ok(`Changed working directory to ${state.cwd}`);
}

function toolLs(a) {
  const target = resolvePath(a.path);
  const showHidden = Boolean(a.show_hidden);
  const maxDepth = Math.max(1, Math.min(4, Number.isFinite(Number(a.max_depth)) ? Number(a.max_depth) : 1));

  let st;
  try {
    st = fs.statSync(toFsPath(target));
  } catch {
    return err(`Directory not found: ${target}`);
  }
  if (!st.isDirectory()) return err(`Not a directory: ${target}`);

  const rows = [];
  const maxEntries = 250;
  let truncated = false;

  function walk(dir, depth) {
    let dirents;
    try {
      dirents = fs.readdirSync(toFsPath(dir), { withFileTypes: true });
    } catch (e) {
      rows.push(`${"  ".repeat(depth - 1)}[unreadable: ${e.message}]`);
      return;
    }
    dirents.sort((x, y) => {
      const xd = x.isDirectory() ? 0 : 1;
      const yd = y.isDirectory() ? 0 : 1;
      if (xd !== yd) return xd - yd;
      return x.name.toLowerCase().localeCompare(y.name.toLowerCase());
    });

    for (const d of dirents) {
      if (!showHidden && d.name.startsWith(".")) continue;
      if (rows.length >= maxEntries) {
        truncated = true;
        return;
      }
      const full = path.join(dir, d.name);
      const indent = "  ".repeat(depth - 1);
      const isLink = d.isSymbolicLink();
      const isDir = !isLink && d.isDirectory();
      const kind = isLink ? "LINK" : isDir ? "DIR " : "FILE";
      let extra = "";
      try {
        if (isLink) {
          extra = ` -> ${fs.readlinkSync(toFsPath(full))}`;
        } else if (!isDir) {
          extra = ` (${humanSize(fs.statSync(toFsPath(full)).size)})`;
        }
      } catch {}
      rows.push(`${indent}${kind}  ${d.name}${extra}`);
      if (isDir && depth < maxDepth && !DEFAULT_IGNORE_DIRS.has(d.name)) {
        walk(full, depth + 1);
      }
    }
  }

  walk(target, 1);
  const header = `Directory: ${target} (${rows.length} entries${truncated ? ", truncated" : ""})`;
  return ok(header + (rows.length ? "\n" + rows.join("\n") : "\n(empty)"));
}

function toolReadFile(a) {
  if (!a.path) return err("path is required");
  const target = resolvePath(a.path);
  let st;
  try {
    st = fs.statSync(toFsPath(target));
  } catch {
    return err(`File not found: ${target}`);
  }
  if (st.isDirectory()) return err(`Path is a directory, use ls instead: ${target}`);

  const rawBuf = fs.readFileSync(toFsPath(target));
  if (isBinaryBuffer(rawBuf)) {
    return ok(`Binary file: ${target} (${humanSize(st.size)}).`);
  }

  let text = rawBuf.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const lines = splitLines(text);
  const total = lines.length;
  if (total === 0) return ok(`File: ${target} (empty, 0 lines)`);

  let start;
  let end;
  if (a.tail_lines !== undefined && a.tail_lines !== null) {
    const n = Math.max(1, parseInt(a.tail_lines, 10) || 1);
    start = Math.max(1, total - n + 1);
    end = total;
  } else {
    start = Math.max(1, parseInt(a.start_line, 10) || 1);
    const defaultEnd = Math.min(total, start + 399);
    end = Math.min(total, parseInt(a.end_line, 10) || defaultEnd);
  }

  if (start > total) {
    return ok(`File: ${target} has only ${total} lines (requested start_line=${start}).`);
  }

  const maxBytes = 48000;
  const outLines = [];
  let byteCount = 0;
  let actualEnd = start - 1;
  let byteTruncated = false;

  for (let i = start; i <= end; i++) {
    const formatted = `${i}: ${lines[i - 1]}`;
    const len = Buffer.byteLength(formatted, "utf8") + 1;
    if (outLines.length > 0 && byteCount + len > maxBytes) {
      byteTruncated = true;
      break;
    }
    outLines.push(formatted);
    byteCount += len;
    actualEnd = i;
  }

  const header = `File: ${target} (lines ${start}-${actualEnd} of ${total}, ${humanSize(st.size)})`;
  let footer = "";
  if (actualEnd < total) {
    const remaining = total - actualEnd;
    const reason = byteTruncated ? " (byte cap reached)" : "";
    footer = `\n... [${remaining} more lines${reason}; call read_file(path="${target}", start_line=${actualEnd + 1}) to continue]`;
  }
  return ok(`${header}\n${outLines.join("\n")}${footer}`);
}

function toolWriteFile(a) {
  if (!a.path) return err("path is required");
  if (a.content === undefined || a.content === null) return err("content is required");
  const target = resolvePath(a.path);
  const append = Boolean(a.append);
  const overwrite = a.overwrite === undefined ? true : Boolean(a.overwrite);

  const fsTarget = toFsPath(target);
  const exists = fs.existsSync(fsTarget);
  if (exists && fs.statSync(fsTarget).isDirectory()) {
    return err(`Cannot write to directory: ${target}`);
  }
  if (exists && !overwrite && !append) {
    return err(`File already exists (overwrite=false): ${target}`);
  }

  let existingEol = null;
  if (exists) {
    try {
      existingEol = detectEol(fs.readFileSync(fsTarget, "utf8"));
    } catch {}
  }

  const content = adaptEol(String(a.content), existingEol);
  const byteLen = Buffer.byteLength(content, "utf8");

  if (append) {
    fs.mkdirSync(toFsPath(path.dirname(target)), { recursive: true });
    fs.appendFileSync(fsTarget, content, { encoding: "utf8" });
    return ok(`Appended ${byteLen} bytes to ${target}`);
  }

  atomicWriteUtf8(target, content);
  return ok(`Wrote ${byteLen} bytes to ${target}`);
}

function toolEditFile(a) {
  if (!a.path) return err("path is required");
  const target = resolvePath(a.path);
  const fsTarget = toFsPath(target);
  if (!fs.existsSync(fsTarget)) return err(`File not found: ${target}`);
  if (fs.statSync(fsTarget).isDirectory()) return err(`Cannot edit directory: ${target}`);

  const original = fs.readFileSync(fsTarget, "utf8");
  const fileEol = detectEol(original);
  const fileUsesCrlf = fileEol === "\r\n";

  let edits = Array.isArray(a.edits) && a.edits.length > 0 ? a.edits : null;
  if (!edits) {
    if (typeof a.old_text !== "string" || typeof a.new_text !== "string") {
      return err("Provide either (old_text, new_text) or a non-empty edits array.");
    }
    edits = [{ old_text: a.old_text, new_text: a.new_text, replace_all: Boolean(a.replace_all) }];
  }

  let updated = original;
  let totalReplacements = 0;

  for (let i = 0; i < edits.length; i++) {
    const idx = i + 1;
    const item = edits[i] || {};
    let oldText = item.old_text;
    let newText = item.new_text;
    const replaceAll = Boolean(item.replace_all);

    if (typeof oldText !== "string" || oldText.length === 0) {
      return err(`Edit #${idx}: old_text must be a non-empty string`);
    }
    if (typeof newText !== "string") {
      return err(`Edit #${idx}: new_text must be a string`);
    }

    const countOccurrences = (haystack, needle) => {
      let c = 0;
      let pos = 0;
      while ((pos = haystack.indexOf(needle, pos)) !== -1) {
        c++;
        pos += needle.length;
      }
      return c;
    };

    let count = countOccurrences(updated, oldText);
    if (count === 0 && fileUsesCrlf && !oldText.includes("\r\n") && oldText.includes("\n")) {
      const adaptedOld = oldText.replace(/\n/g, "\r\n");
      const adaptedCount = countOccurrences(updated, adaptedOld);
      if (adaptedCount > 0) {
        oldText = adaptedOld;
        if (!newText.includes("\r\n") && newText.includes("\n")) {
          newText = newText.replace(/\n/g, "\r\n");
        }
        count = adaptedCount;
      }
    }

    if (count === 0) {
      return err(`Edit #${idx}: old_text not found in ${target}`);
    }
    if (count > 1 && !replaceAll) {
      const linesAt = [];
      let searchFrom = 0;
      while (true) {
        const pos = updated.indexOf(oldText, searchFrom);
        if (pos === -1) break;
        let lineNo = 1;
        for (let k = 0; k < pos; k++) if (updated[k] === "\n") lineNo++;
        linesAt.push(lineNo);
        searchFrom = pos + oldText.length;
      }
      return err(
        `Edit #${idx}: old_text matched ${count} times (at lines [${linesAt.join(", ")}]). Include more surrounding context or set replace_all=true.`,
      );
    }

    if (replaceAll) {
      updated = updated.split(oldText).join(newText);
      totalReplacements += count;
    } else {
      const pos = updated.indexOf(oldText);
      updated = updated.slice(0, pos) + newText + updated.slice(pos + oldText.length);
      totalReplacements += 1;
    }
  }

  if (updated === original) {
    return ok(`No changes made to ${target} (0 replacements; result identical to original).`);
  }

  atomicWriteUtf8(target, updated);
  const diff = buildCompactDiff(original, updated, path.basename(target));
  return ok(`Updated ${target} (${totalReplacements} replacement(s))\n${diff}`);
}

function toolManagePath(a) {
  const action = a.action;
  if (!action) return err("action is required");
  if (!a.path) return err("path is required");
  const target = resolvePath(a.path);
  const fsTarget = toFsPath(target);

  if (action === "stat") {
    let st;
    try {
      st = fs.lstatSync(fsTarget);
    } catch {
      return ok(`Does not exist: ${target}`);
    }
    const kind = st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "directory" : "file";
    const mtime = new Date(st.mtimeMs).toISOString().replace("T", " ").slice(0, 19);
    const info = [
      `path: ${target}`,
      `type: ${kind}`,
      `size: ${humanSize(st.size)} (${st.size} bytes)`,
      `modified: ${mtime}`,
      `mode: 0o${(st.mode & 0o777).toString(8)}`,
    ];
    if (st.isSymbolicLink()) {
      try {
        info.push(`symlink_target: ${fs.readlinkSync(fsTarget)}`);
      } catch {}
    } else if (st.isFile() && st.size <= 5_000_000) {
      try {
        const buf = fs.readFileSync(fsTarget);
        if (!isBinaryBuffer(buf)) {
          info.push(`lines: ${splitLines(buf.toString("utf8")).length}`);
        }
      } catch {}
    }
    return ok(info.join("\n"));
  }

  if (action === "mkdir") {
    const recursive = a.recursive === undefined ? true : Boolean(a.recursive);
    fs.mkdirSync(fsTarget, { recursive });
    return ok(`Created directory: ${target}`);
  }

  if (action === "move" || action === "copy") {
    if (!a.destination) return err(`destination is required for action='${action}'`);
    const dest = resolvePath(a.destination);
    const fsDest = toFsPath(dest);
    if (!fs.existsSync(fsTarget)) return err(`Source not found: ${target}`);
    fs.mkdirSync(toFsPath(path.dirname(dest)), { recursive: true });

    if (action === "move") {
      try {
        fs.renameSync(fsTarget, fsDest);
      } catch (e) {
        if (e.code === "EXDEV") {
          fs.cpSync(fsTarget, fsDest, { recursive: true });
          rmtreeReadonlySafe(target);
        } else {
          throw e;
        }
      }
      return ok(`Moved ${target} -> ${dest}`);
    }

    const st = fs.statSync(fsTarget);
    if (st.isDirectory()) {
      fs.cpSync(fsTarget, fsDest, { recursive: true });
    } else {
      fs.copyFileSync(fsTarget, fsDest);
    }
    return ok(`Copied ${target} -> ${dest}`);
  }

  if (action === "delete") {
    const targetKey = normKey(target);
    if (isDriveOrFsRoot(target) || ALLOWED_ROOTS.some((r) => normKey(r) === targetKey)) {
      return err(`Refusing to delete allowed root or filesystem root: ${target}`);
    }
    let st;
    try {
      st = fs.lstatSync(fsTarget);
    } catch {
      return err(`Path not found: ${target}`);
    }
    if (st.isSymbolicLink() || st.isFile()) {
      rmtreeReadonlySafe(target);
      return ok(`Deleted file: ${target}`);
    }
    if (st.isDirectory()) {
      if (Boolean(a.recursive)) {
        rmtreeReadonlySafe(target);
        return ok(`Deleted directory recursively: ${target}`);
      }
      try {
        fs.rmdirSync(fsTarget);
        return ok(`Deleted empty directory: ${target}`);
      } catch (e) {
        return err(`Cannot delete non-empty directory without recursive=true: ${target} (${e.message})`);
      }
    }
    return err(`Unsupported path type: ${target}`);
  }

  return err(`Unsupported manage_path action: ${action}`);
}

function toolFindFiles(a) {
  if (!a.pattern) return err("pattern is required");
  const base = resolvePath(a.path);
  const fsBase = toFsPath(base);
  if (!fs.existsSync(fsBase) || !fs.statSync(fsBase).isDirectory()) {
    return err(`Not a directory: ${base}`);
  }

  const pattern = String(a.pattern).replace(/\\/g, "/");
  const entryType = a.entry_type || "file";
  const maxDepth = a.max_depth !== undefined && a.max_depth !== null ? Math.max(1, parseInt(a.max_depth, 10)) : null;
  const sortBy = a.sort_by || "name";
  const limit = Math.max(1, parseInt(a.max_results, 10) || 50);

  const hasSep = pattern.includes("/");
  const regex = globToRegExp(pattern, IS_WIN);
  const bareRegex = pattern.startsWith("**/") ? globToRegExp(pattern.slice(3), IS_WIN) : null;
  const collectCap = sortBy === "mtime" ? limit * 4 : limit;
  const matches = [];

  function isMatch(relPosix, name) {
    if (hasSep) {
      if (regex.test(relPosix)) return true;
      if (bareRegex && bareRegex.test(relPosix)) return true;
      return false;
    }
    return regex.test(name);
  }

  function walk(dir, depth) {
    if (matches.length >= collectCap) return;
    let dirents;
    try {
      dirents = fs.readdirSync(toFsPath(dir), { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((x, y) => x.name.toLowerCase().localeCompare(y.name.toLowerCase()));

    const subdirs = [];
    for (const d of dirents) {
      if (matches.length >= collectCap) break;
      const isDir = d.isDirectory();
      if (isDir && DEFAULT_IGNORE_DIRS.has(d.name)) continue;

      const full = path.join(dir, d.name);
      const rel = path.relative(base, full).replace(/\\/g, "/");

      if (isDir) {
        if (entryType === "dir" || entryType === "all") {
          if (isMatch(rel, d.name)) {
            let mtime = 0;
            if (sortBy === "mtime") {
              try {
                mtime = fs.statSync(toFsPath(full)).mtimeMs;
              } catch {}
            }
            matches.push({ mtime, display: full + path.sep });
          }
        }
        if (maxDepth === null || depth < maxDepth) {
          subdirs.push(full);
        }
      } else if (entryType === "file" || entryType === "all") {
        if (isMatch(rel, d.name)) {
          let mtime = 0;
          if (sortBy === "mtime") {
            try {
              mtime = fs.statSync(toFsPath(full)).mtimeMs;
            } catch {}
          }
          matches.push({ mtime, display: full });
        }
      }
    }

    for (const sub of subdirs) {
      if (matches.length >= collectCap) break;
      walk(sub, depth + 1);
    }
  }

  walk(base, 1);

  if (sortBy === "mtime") {
    matches.sort((x, y) => y.mtime - x.mtime);
  } else {
    matches.sort((x, y) =>
      IS_WIN
        ? x.display.toLowerCase().localeCompare(y.display.toLowerCase())
        : x.display.localeCompare(y.display),
    );
  }

  const shown = matches.slice(0, limit).map((m) => m.display);
  return ok(`Found ${shown.length} matches (base: ${base}):\n${shown.join("\n")}`);
}

async function toolGrepFiles(a) {
  if (!a.query) return err("query is required");
  const base = resolvePath(a.path);
  const fsBase = toFsPath(base);
  if (!fs.existsSync(fsBase)) return err(`Path not found: ${base}`);

  const query = String(a.query);
  const fileGlob = a.file_glob ? String(a.file_glob).replace(/\\/g, "/") : null;
  const isRegex = Boolean(a.is_regex);
  const caseSensitive = Boolean(a.case_sensitive);
  const contextLines = Math.max(0, Math.min(5, parseInt(a.context_lines, 10) || 0));
  const filesOnly = Boolean(a.files_only);
  const limit = Math.max(1, parseInt(a.max_results, 10) || 50);

  // Fast path: ripgrep when available (and not forced to Node fallback via env)
  if (RG_BIN && !process.env.GLMCP_NO_RG) {
    const rgArgs = ["--no-heading", "--color=never"];
    if (!caseSensitive) rgArgs.push("-i");
    if (!isRegex) rgArgs.push("-F");
    if (filesOnly) {
      rgArgs.push("-l");
    } else {
      rgArgs.push("-H", "-n");
      if (contextLines > 0) rgArgs.push("-C", String(contextLines));
    }
    if (fileGlob) rgArgs.push("-g", fileGlob);
    rgArgs.push("--", query, base);

    const res = await runSubprocess(RG_BIN, rgArgs, { cwd: state.cwd, timeoutSec: 30, maxOutputChars: 200000 });
    if (res.exitCode === 0 || res.exitCode === 1) {
      const rawLines = res.stdout ? splitLines(res.stdout).filter((l) => l.length > 0) : [];
      const cap = limit * (1 + contextLines * 2);
      const shown = rawLines.slice(0, cap);
      return ok(`Found ${shown.length} line(s) via rg:\n${shown.join("\n")}`);
    }
    if (res.exitCode === 2 && res.stderr) {
      return err(`rg error: ${res.stderr.trim()}`);
    }
  }

  // Pure Node regex fallback
  let regex;
  try {
    const src = isRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    regex = new RegExp(src, caseSensitive ? "" : "i");
  } catch (e) {
    return err(`Invalid regex: ${e.message}`);
  }

  const globRe = fileGlob ? globToRegExp(fileGlob, IS_WIN) : null;
  const hits = [];
  const matchedFiles = [];

  function searchFile(filePath) {
    if (globRe) {
      const rel = path.relative(base, filePath).replace(/\\/g, "/");
      const name = path.basename(filePath);
      if (!globRe.test(name) && !globRe.test(rel)) return;
    }
    let buf;
    try {
      const st = fs.statSync(toFsPath(filePath));
      if (st.size > 2_000_000) return;
      buf = fs.readFileSync(toFsPath(filePath));
    } catch {
      return;
    }
    if (isBinaryBuffer(buf)) return;
    let text = buf.toString("utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const lines = splitLines(text);

    for (let idx = 0; idx < lines.length; idx++) {
      if (regex.test(lines[idx])) {
        if (filesOnly) {
          matchedFiles.push(filePath);
          return;
        }
        if (contextLines > 0) {
          const lo = Math.max(0, idx - contextLines);
          const hi = Math.min(lines.length, idx + contextLines + 1);
          const block = [];
          for (let j = lo; j < hi; j++) {
            const sep = j === idx ? ":" : "-";
            block.push(`${filePath}:${j + 1}${sep} ${lines[j].replace(/\r$/, "").slice(0, 200)}`);
          }
          hits.push(block.join("\n"));
        } else {
          hits.push(`${filePath}:${idx + 1}: ${lines[idx].trim().slice(0, 200)}`);
        }
        if (hits.length >= limit) return;
      }
    }
  }

  if (fs.statSync(fsBase).isFile()) {
    searchFile(base);
  } else {
    function walk(dir) {
      if ((filesOnly && matchedFiles.length >= limit) || (!filesOnly && hits.length >= limit)) return;
      let dirents;
      try {
        dirents = fs.readdirSync(toFsPath(dir), { withFileTypes: true });
      } catch {
        return;
      }
      dirents.sort((x, y) => x.name.toLowerCase().localeCompare(y.name.toLowerCase()));
      for (const d of dirents) {
        if ((filesOnly && matchedFiles.length >= limit) || (!filesOnly && hits.length >= limit)) break;
        const full = path.join(dir, d.name);
        if (d.isDirectory()) {
          if (!DEFAULT_IGNORE_DIRS.has(d.name)) walk(full);
        } else if (d.isFile()) {
          searchFile(full);
        }
      }
    }
    walk(base);
  }

  if (filesOnly) {
    return ok(`Found ${matchedFiles.length} matching file(s):\n${matchedFiles.join("\n")}`);
  }
  const sep = contextLines > 0 ? "\n--\n" : "\n";
  return ok(`Found ${hits.length} match(es):\n${hits.join(sep)}`);
}

async function toolRunCommand(a) {
  if (!a.command) return err("command is required");
  const cwd = resolvePath(a.cwd);
  const timeoutSec = Math.max(1, parseInt(a.timeout_sec, 10) || 60);
  const maxOutputChars = Math.max(500, parseInt(a.max_output_chars, 10) || 24000);
  const extraEnv = a.env && typeof a.env === "object" ? a.env : undefined;
  const inv = resolveShellInvocation(String(a.command), a.shell);

  const res = await runSubprocess(inv.bin, inv.args, {
    cwd,
    env: extraEnv,
    timeoutSec,
    maxOutputChars,
    shellLabel: inv.label,
    windowsVerbatimArguments: Boolean(inv.windowsVerbatimArguments),
  });
  return ok(formatSubprocessResult(res, cwd));
}

function toolBackgroundJob(a) {
  const action = a.action;
  if (!action) return err("action is required");

  if (action === "list") {
    if (state.jobs.size === 0) return ok("No background jobs.");
    const rows = [];
    for (const job of state.jobs.values()) {
      const st = job.running ? "RUNNING" : `EXITED(${job.exitCode})`;
      rows.push(
        `- ${job.jobId} [${st}, shell=${job.shellLabel}, pid=${job.pid}, ${job.elapsedSec()}s] cwd=${job.cwd} cmd=${job.command.slice(0, 80)}`,
      );
    }
    return ok("Background jobs:\n" + rows.join("\n"));
  }

  if (action === "start") {
    if (!a.command) return err("command is required for action='start'");
    const cwd = resolvePath(a.cwd);
    const extraEnv = a.env && typeof a.env === "object" ? a.env : undefined;
    const inv = resolveShellInvocation(String(a.command), a.shell);

    const proc = spawn(inv.bin, inv.args, {
      cwd,
      env: { ...process.env, PYTHONUTF8: "1", ...(extraEnv || {}) },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: Boolean(inv.windowsVerbatimArguments),
      detached: !IS_WIN,
    });
    const jobId = `job-${crypto.randomBytes(4).toString("hex")}`;
    const job = new BackgroundJob(jobId, String(a.command), inv.label, cwd, proc);
    state.jobs.set(jobId, job);
    return ok(`Started background job ${jobId} (shell=${inv.label}, pid=${proc.pid}, cwd=${cwd})\ncommand: ${a.command}`);
  }

  const jobId = a.job_id;
  if (!jobId) return err(`job_id is required for action='${action}'`);
  const job = state.jobs.get(jobId);
  if (!job) return err(`Unknown job_id: ${jobId}`);

  if (action === "output" || action === "status") {
    const tailText = job.tail(a.tail_lines || 80);
    const st = job.running ? "running" : `exited (exit_code=${job.exitCode})`;
    const header = [
      `job_id: ${job.jobId}`,
      `state: ${st}`,
      `shell: ${job.shellLabel}`,
      `pid: ${job.pid}`,
      `elapsed_sec: ${job.elapsedSec()}`,
      `cwd: ${job.cwd}`,
      `command: ${job.command}`,
      `buffered_lines: ${job.lines.length}`,
    ].join("\n");
    return ok(tailText ? `${header}\n--- output tail ---\n${tailText}` : `${header}\n(no output yet)`);
  }

  if (action === "stop") {
    job.stop();
    return ok(`Stopped ${jobId} (pid=${job.pid}, elapsed=${job.elapsedSec()}s)`);
  }

  return err(`Unknown background_job action: ${action}`);
}

async function toolGitOps(a) {
  const action = a.action;
  if (!GIT_ALLOWED_ACTIONS.includes(action)) {
    return err(`Unsupported git action: ${action}`);
  }
  const extra = Array.isArray(a.args) ? a.args.map((x) => String(x)) : [];
  const cwd = resolvePath(a.path);

  const res = await runSubprocess(GIT_BIN, [action, ...extra], {
    cwd,
    timeoutSec: 120,
    maxOutputChars: 24000,
    shellLabel: "git",
  });
  return ok(formatSubprocessResult(res, cwd));
}

// ---------- P1 Tool Handlers ----------

function formatUptime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h || d) parts.push(`${h}h`);
  if (m || h || d) parts.push(`${m}m`);
  parts.push(`${rem}s`);
  return parts.join(" ");
}

async function toolSystemOps(a) {
  const rawAction = String(a.action || "").trim().toLowerCase();
  // Support connector aliases ('stats' -> 'info', 'kill_pid' -> 'kill') alongside canonical enum
  const action = rawAction === "stats" ? "info" : rawAction === "kill_pid" ? "kill" : rawAction;

  if (action === "info") {
    const cpus = os.cpus() || [];
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);
    const memPct = totalMem > 0 ? ((usedMem / totalMem) * 100).toFixed(1) : "0.0";
    const uptimeSec = os.uptime();

    const lines = [
      `host: ${os.hostname()}`,
      `platform: ${os.platform()} ${os.arch()} (${os.release()})`,
      `uptime: ${formatUptime(uptimeSec)} (${Math.floor(uptimeSec)}s)`,
      `cpu_count: ${cpus.length}`,
      `cpu_model: ${cpus[0] ? cpus[0].model.trim() : "unknown"}`,
    ];

    if (IS_WIN) {
      const psScript = `
$cpuLoad = (Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Measure-Object -Property LoadPercentage -Average).Average
$disks = @(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" -ErrorAction SilentlyContinue | ForEach-Object {
  @{ device = $_.DeviceID; label = $_.VolumeName; free = [int64]$_.FreeSpace; size = [int64]$_.Size }
})
$gpus = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | ForEach-Object {
  @{ name = $_.Name; driver = $_.DriverVersion; ram = [int64]$_.AdapterRAM }
})
$bats = @(Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | ForEach-Object {
  @{ pct = $_.EstimatedChargeRemaining; status = $_.BatteryStatus }
})
@{ cpuLoad = $cpuLoad; disks = $disks; gpus = $gpus; batteries = $bats } | ConvertTo-Json -Compress -Depth 4
`;
      const res = await runPowerShell(psScript, { timeoutSec: 15 });
      let cim = null;
      if (res.exitCode === 0 && res.stdout.trim()) {
        try {
          cim = JSON.parse(res.stdout.trim());
        } catch {}
      }
      if (cim && cim.cpuLoad !== null && cim.cpuLoad !== undefined) {
        lines.push(`cpu_load_pct: ${Number(cim.cpuLoad).toFixed(1)}%`);
      } else {
        lines.push("cpu_load_pct: unavailable");
      }
      lines.push(`memory: ${humanSize(usedMem)} / ${humanSize(totalMem)} (${memPct}% used, ${humanSize(freeMem)} free)`);
      if (cim && Array.isArray(cim.disks) && cim.disks.length > 0) {
        lines.push("disks:");
        for (const d of cim.disks) {
          const used = Math.max(0, (d.size || 0) - (d.free || 0));
          const pct = d.size > 0 ? ((used / d.size) * 100).toFixed(1) : "0.0";
          const lbl = d.label ? ` (${d.label})` : "";
          lines.push(`  - ${d.device}${lbl}: ${humanSize(d.free)} free / ${humanSize(d.size)} total (${pct}% used)`);
        }
      } else {
        lines.push("disks: unavailable");
      }
      if (cim && Array.isArray(cim.gpus) && cim.gpus.length > 0) {
        lines.push("gpu:");
        for (const g of cim.gpus) {
          lines.push(`  - ${g.name || "unknown"}${g.driver ? ` (driver ${g.driver})` : ""}`);
        }
      }
      if (cim && Array.isArray(cim.batteries) && cim.batteries.length > 0) {
        lines.push("battery:");
        for (const b of cim.batteries) {
          lines.push(`  - ${b.pct !== null && b.pct !== undefined ? `${b.pct}%` : "unknown"} (status=${b.status})`);
        }
      } else {
        lines.push("battery: none (AC / desktop)");
      }
    } else {
      const [l1, l5, l15] = os.loadavg();
      lines.push(`cpu_load_avg: ${l1.toFixed(2)}, ${l5.toFixed(2)}, ${l15.toFixed(2)}`);
      lines.push(`memory: ${humanSize(usedMem)} / ${humanSize(totalMem)} (${memPct}% used, ${humanSize(freeMem)} free)`);
    }
    return ok(lines.join("\n"));
  }

  if (action === "ports") {
    const portFilter = a.port !== undefined && a.port !== null ? parseInt(a.port, 10) : null;
    if (portFilter !== null && (!Number.isFinite(portFilter) || portFilter < 0 || portFilter > 65535)) {
      return err(`Invalid port: ${a.port}`);
    }
    const subFilter = a.filter ? String(a.filter).toLowerCase() : "";

    let rows = [];
    if (IS_WIN) {
      const psScript = `
$procs = @{}
Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $procs[$_.Id] = $_.ProcessName }
$items = New-Object System.Collections.Generic.List[object]
Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
  $p = $_.OwningProcess
  $items.Add([PSCustomObject]@{
    proto = "TCP"
    addr  = $_.LocalAddress
    port  = [int]$_.LocalPort
    pid   = [int]$p
    proc  = if ($procs.ContainsKey($p)) { $procs[$p] } else { "" }
  })
}
Get-NetUDPEndpoint -ErrorAction SilentlyContinue | ForEach-Object {
  $p = $_.OwningProcess
  $items.Add([PSCustomObject]@{
    proto = "UDP"
    addr  = $_.LocalAddress
    port  = [int]$_.LocalPort
    pid   = [int]$p
    proc  = if ($procs.ContainsKey($p)) { $procs[$p] } else { "" }
  })
}
if ($items.Count -eq 0) { "[]" } else { $items | ConvertTo-Json -Compress }
`;
      const res = await runPowerShell(psScript, { timeoutSec: 15 });
      if (res.exitCode !== 0) {
        return err(`Failed to enumerate listening ports: ${res.stderr || res.stdout || "unknown error"}`);
      }
      const raw = res.stdout.trim();
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          rows = Array.isArray(parsed) ? parsed : [parsed];
        } catch (e) {
          return err(`Failed to parse port list: ${e.message}`);
        }
      }
    } else if (process.platform === "darwin") {
      try {
        const res = await runSubprocess("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-iUDP"], { timeoutSec: 10 });
        const lines = (res.stdout || "").split(/\r?\n/).slice(1);
        for (const line of lines) {
          const m = line.match(/^(\S+)\s+(\d+)\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(TCP|UDP)\s+([^\s]+)(?:\s+\(LISTEN\))?/i);
          if (!m) continue;
          const [, proc, pidStr, proto, endpoint] = m;
          const idx = endpoint.lastIndexOf(":");
          if (idx < 0) continue;
          const addr = endpoint.slice(0, idx).replace(/^\[|\]$/g, "");
          const port = Number(endpoint.slice(idx + 1));
          if (!Number.isFinite(port)) continue;
          rows.push({ proto: proto.toUpperCase(), addr, port, pid: Number(pidStr) || 0, proc });
        }
      } catch {
        const res = await runSubprocess("netstat", ["-an", "-p", "tcp"], { timeoutSec: 10 });
        return ok(res.stdout || res.stderr || "No listening ports.");
      }
    } else {
      const res = await runSubprocess("ss", ["-tulnp"], { timeoutSec: 10 });
      return ok(res.stdout || res.stderr || "No listening ports.");
    }

    if (portFilter !== null) {
      rows = rows.filter((r) => Number(r.port) === portFilter);
    }
    if (subFilter) {
      rows = rows.filter(
        (r) =>
          String(r.proc || "").toLowerCase().includes(subFilter) ||
          String(r.addr || "").toLowerCase().includes(subFilter) ||
          String(r.proto || "").toLowerCase().includes(subFilter) ||
          String(r.pid || "").includes(subFilter),
      );
    }

    // Deduplicate identical proto+addr+port+pid rows
    const seen = new Set();
    rows = rows.filter((r) => {
      const key = `${r.proto}|${r.addr}|${r.port}|${r.pid}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    rows.sort((x, y) => x.port - y.port || String(x.proto).localeCompare(String(y.proto)) || x.pid - y.pid);

    if (rows.length === 0) {
      const hint = portFilter !== null ? ` for port ${portFilter}` : subFilter ? ` matching "${a.filter}"` : "";
      return ok(`No listening TCP/UDP ports found${hint}.`);
    }

    const limit = Math.max(1, Math.min(300, parseInt(a.limit, 10) || 150));
    const shown = rows.slice(0, limit);
    const header = "PROTO  LOCAL_ADDRESS                 PID     PROCESS";
    const body = shown.map((r) => {
      const endpoint = `${r.addr}:${r.port}`;
      return `${String(r.proto).padEnd(6)} ${endpoint.padEnd(29)} ${String(r.pid).padEnd(7)} ${r.proc || "(unknown)"}`;
    });
    const footer = rows.length > shown.length ? `\n... (${rows.length - shown.length} more entries omitted)` : "";
    return ok(`Listening ports (${shown.length}/${rows.length}):\n${header}\n${body.join("\n")}${footer}`);
  }

  if (action === "processes") {
    const sortBy = ["memory", "cpu", "name", "pid"].includes(String(a.sort_by || "memory").toLowerCase())
      ? String(a.sort_by || "memory").toLowerCase()
      : "memory";
    const limit = Math.max(1, Math.min(150, parseInt(a.limit, 10) || 25));
    const subFilter = a.filter ? String(a.filter).toLowerCase() : "";

    let procs = [];
    if (IS_WIN) {
      const logicalCpus = Math.max(1, (os.cpus() || []).length);
      const psScript = `
$perf = @{}
Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -ErrorAction SilentlyContinue | ForEach-Object {
  $id = [int]$_.IDProcess
  if ($id -gt 0) { $perf[$id] = [double]$_.PercentProcessorTime }
}
$items = @(Get-Process -ErrorAction SilentlyContinue | ForEach-Object {
  $id = [int]$_.Id
  $pct = if ($perf.ContainsKey($id)) { [math]::Round($perf[$id] / ${logicalCpus}, 1) } else { 0.0 }
  [PSCustomObject]@{
    pid  = $id
    name = $_.ProcessName
    cpu  = $pct
    ws   = [int64]$_.WorkingSet64
  }
})
if ($items.Count -eq 0) { "[]" } else { $items | ConvertTo-Json -Compress }
`;
      const res = await runPowerShell(psScript, { timeoutSec: 15 });
      if (res.exitCode !== 0) {
        return err(`Failed to enumerate processes: ${res.stderr || res.stdout || "unknown error"}`);
      }
      const raw = res.stdout.trim();
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          procs = Array.isArray(parsed) ? parsed : [parsed];
        } catch (e) {
          return err(`Failed to parse process list: ${e.message}`);
        }
      }
    } else {
      const res = await runSubprocess("ps", ["-eo", "pid=,pcpu=,rss=,comm="], { timeoutSec: 10 });
      if (res.exitCode !== 0 && !res.stdout) {
        return err(`Failed to enumerate processes: ${res.stderr || "unknown error"}`);
      }
      for (const line of (res.stdout || "").split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+([0-9.]+)\s+(\d+)\s+(.+)$/);
        if (!m) continue;
        procs.push({
          pid: Number(m[1]),
          cpu: Number(m[2]) || 0,
          ws: (Number(m[3]) || 0) * 1024,
          name: path.basename(m[4].trim()),
        });
      }
    }

    if (subFilter) {
      procs = procs.filter(
        (p) => String(p.name || "").toLowerCase().includes(subFilter) || String(p.pid).includes(subFilter),
      );
    }

    if (sortBy === "cpu") {
      procs.sort((x, y) => (y.cpu || 0) - (x.cpu || 0) || (y.ws || 0) - (x.ws || 0));
    } else if (sortBy === "name") {
      procs.sort((x, y) => String(x.name || "").toLowerCase().localeCompare(String(y.name || "").toLowerCase()));
    } else if (sortBy === "pid") {
      procs.sort((x, y) => x.pid - y.pid);
    } else {
      procs.sort((x, y) => (y.ws || 0) - (x.ws || 0) || (y.cpu || 0) - (x.cpu || 0));
    }

    const shown = procs.slice(0, limit);
    const header = "PID     NAME                           CPU%    WS";
    const lines = shown.map(
      (p) =>
        `${String(p.pid).padEnd(7)} ${String(p.name || "").slice(0, 30).padEnd(30)} ${Number(p.cpu || 0)
          .toFixed(1)
          .padStart(5)}%  ${humanSize(p.ws || 0)}`,
    );
    return ok(`Processes (showing ${shown.length}/${procs.length}, sort_by=${sortBy}):\n${header}\n${lines.join("\n")}`);
  }

  if (action === "kill") {
    const pid = parseInt(a.pid, 10);
    if (!Number.isFinite(pid) || pid < 0) {
      return err("A valid integer pid is required for action='kill'.");
    }
    if (pid === process.pid) {
      return err(`Refusing to terminate the MCP server's own process (pid=${pid}).`);
    }
    const forceRequested =
      a.force === true ||
      (Array.isArray(a.args) && a.args.some((x) => /^(?:-f|--force|force)$/i.test(String(x)))) ||
      (typeof a.args === "string" && /\bforce\b/i.test(a.args));
    if (pid <= 4 && !forceRequested) {
      return err(
        `Refusing to terminate protected system PID ${pid} (PID <= 4). Pass args explicitly requesting force to override.`,
      );
    }

    // Best-effort lookup of target process name before termination
    let procName = "(unknown)";
    if (IS_WIN) {
      const probe = await runPowerShell(
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.ProcessName }`,
        { timeoutSec: 5 },
      );
      if (probe.exitCode === 0 && probe.stdout.trim()) {
        procName = probe.stdout.trim();
      }
      // Kill ONLY this PID (no /T tree flag)
      const res = await runSubprocess("taskkill.exe", ["/F", "/PID", String(pid)], { timeoutSec: 10 });
      if (res.exitCode !== 0) {
        return err(`Failed to kill PID ${pid} (${procName}): ${(res.stderr || res.stdout || "unknown error").trim()}`);
      }
      return ok(`Terminated PID ${pid} (${procName}).\n${(res.stdout || "").trim()}`);
    } else {
      try {
        process.kill(pid, "SIGTERM");
        return ok(`Terminated PID ${pid} (SIGTERM).`);
      } catch (e) {
        return err(`Failed to kill PID ${pid}: ${e.message}`);
      }
    }
  }

  return err(`Unsupported system_ops action: ${a.action} (expected info, ports, processes, or kill)`);
}

function toolHttpRequest(a) {
  if (!a.url) return Promise.resolve(err("url is required"));
  let targetUrl;
  try {
    targetUrl = new URL(String(a.url));
  } catch (e) {
    return Promise.resolve(err(`Invalid URL "${a.url}": ${e.message}`));
  }
  if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
    return Promise.resolve(err(`Unsupported URL protocol "${targetUrl.protocol}" (only http: and https: are allowed)`));
  }

  if (a.params && typeof a.params === "object") {
    for (const [k, v] of Object.entries(a.params)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        for (const item of v) targetUrl.searchParams.append(k, String(item));
      } else {
        targetUrl.searchParams.set(k, String(v));
      }
    }
  }

  const allowedMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
  const initialMethod = String(a.method || "GET").toUpperCase();
  if (!allowedMethods.has(initialMethod)) {
    return Promise.resolve(err(`Unsupported HTTP method: ${initialMethod}`));
  }

  const headers = {};
  if (a.headers && typeof a.headers === "object") {
    for (const [k, v] of Object.entries(a.headers)) {
      if (v !== undefined && v !== null) headers[String(k)] = String(v);
    }
  }

  let bodyBuf = null;
  if (a.json_body !== undefined) {
    try {
      bodyBuf = Buffer.from(JSON.stringify(a.json_body), "utf8");
    } catch (e) {
      return Promise.resolve(err(`Failed to serialize json_body: ${e.message}`));
    }
    const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
    if (!hasContentType) headers["Content-Type"] = "application/json";
  } else if (a.body !== undefined && a.body !== null) {
    bodyBuf = Buffer.from(String(a.body), "utf8");
  }

  if (bodyBuf !== null) {
    const hasLen = Object.keys(headers).some((k) => k.toLowerCase() === "content-length");
    if (!hasLen) headers["Content-Length"] = String(bodyBuf.length);
  }

  const timeoutSec = Math.max(1, Math.min(300, Number(a.timeout_sec) || 30));
  const verifySsl = a.verify_ssl !== undefined ? Boolean(a.verify_ssl) : true;
  const maxBodyChars = Math.max(1000, Math.min(100000, parseInt(a.max_body_chars, 10) || 24000));
  const maxRedirects = 10;
  const startMs = Date.now();
  const deadline = startMs + timeoutSec * 1000;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    function doRequest(currentUrl, method, reqHeaders, payload, redirectsLeft) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return finish(err(`HTTP request timed out after ${timeoutSec}s`));
      }

      const mod = currentUrl.protocol === "https:" ? https : http;
      const options = {
        protocol: currentUrl.protocol,
        hostname: currentUrl.hostname,
        port: currentUrl.port || (currentUrl.protocol === "https:" ? 443 : 80),
        path: currentUrl.pathname + currentUrl.search,
        method,
        headers: reqHeaders,
        timeout: remainingMs,
      };
      if (currentUrl.protocol === "https:") {
        options.rejectUnauthorized = verifySsl;
      }

      const req = mod.request(options, (res) => {
        const status = res.statusCode || 0;
        const loc = res.headers.location;
        if (loc && [301, 302, 303, 307, 308].includes(status) && redirectsLeft > 0) {
          res.resume();
          let nextUrl;
          try {
            nextUrl = new URL(loc, currentUrl);
          } catch (e) {
            return finish(err(`Invalid redirect location "${loc}": ${e.message}`));
          }
          const nextMethod = status === 303 || ((status === 301 || status === 302) && method === "POST") ? "GET" : method;
          const nextPayload = nextMethod === "GET" || nextMethod === "HEAD" ? null : payload;
          const nextHeaders = { ...reqHeaders };
          if (nextPayload === null) {
            for (const k of Object.keys(nextHeaders)) {
              if (k.toLowerCase() === "content-length" || k.toLowerCase() === "content-type") {
                delete nextHeaders[k];
              }
            }
          }
          return doRequest(nextUrl, nextMethod, nextHeaders, nextPayload, redirectsLeft - 1);
        }

        const chunks = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => {
          const elapsedMs = Date.now() - startMs;
          const rawBuf = Buffer.concat(chunks);
          let bodyText = rawBuf.toString("utf8");
          const contentType = String(res.headers["content-type"] || "");
          let truncated = false;
          const origLen = bodyText.length;
          if (bodyText.length > maxBodyChars) {
            bodyText =
              bodyText.slice(0, maxBodyChars) +
              `\n... [truncated: showing ${maxBodyChars} of ${origLen} chars] ...`;
            truncated = true;
          }

          const hdrLines = Object.entries(res.headers).map(([k, v]) => `  ${k}: ${Array.isArray(v) ? v.join(", ") : v}`);
          const out = [
            `status: ${status} ${res.statusMessage || ""}`.trim(),
            `url: ${currentUrl.toString()}`,
            `content_type: ${contentType || "(none)"}`,
            `elapsed_ms: ${elapsedMs}`,
            `bytes: ${rawBuf.length}${truncated ? " (truncated)" : ""}`,
            `headers:\n${hdrLines.join("\n")}`,
            bodyText ? `--- body ---\n${bodyText}` : "--- body ---\n(empty)",
          ];
          finish(ok(out.join("\n")));
        });
        res.on("error", (e) => finish(err(`HTTP response error: ${e.message}`)));
      });

      const hardTimer = setTimeout(() => {
        req.destroy(new Error(`HTTP request timed out after ${timeoutSec}s`));
      }, remainingMs);

      req.on("close", () => clearTimeout(hardTimer));
      req.on("timeout", () => {
        req.destroy(new Error(`HTTP request timed out after ${timeoutSec}s`));
      });
      req.on("error", (e) => {
        clearTimeout(hardTimer);
        finish(err(`HTTP request failed: ${e.message}`));
      });

      if (payload !== null && method !== "GET" && method !== "HEAD") {
        req.write(payload);
      }
      req.end();
    }

    doRequest(targetUrl, initialMethod, headers, bodyBuf, maxRedirects);
  });
}

async function toolWindowsBridge(a) {
  const action = String(a.action || "").trim().toLowerCase();
  if (!action) return err("action is required");

  if (action === "clipboard_get") {
    if (!IS_WIN) return err("windows_bridge clipboard_get is only supported on Windows");
    const res = await runPowerShell(
      "$t = Get-Clipboard -Raw -ErrorAction SilentlyContinue; if ($null -ne $t) { [Console]::Out.Write($t) }",
      { timeoutSec: 10 },
    );
    if (res.exitCode !== 0) {
      return err(`Failed to read clipboard: ${(res.stderr || res.stdout || "unknown error").trim()}`);
    }
    return ok(res.stdout);
  }

  if (action === "clipboard_set") {
    if (a.text === undefined || a.text === null) {
      return err("text is required for action='clipboard_set'");
    }
    if (!IS_WIN) return err("windows_bridge clipboard_set is only supported on Windows");
    const text = String(a.text);
    const res = await runPowerShell("$t = [Console]::In.ReadToEnd(); Set-Clipboard -Value $t", {
      timeoutSec: 10,
      stdinText: text,
    });
    if (res.exitCode === 0) {
      return ok(`Clipboard updated (${text.length} chars via Set-Clipboard).`);
    }
    // Fallback to clip.exe
    const clipRes = await runSubprocess("clip.exe", [], { timeoutSec: 10, stdinText: text });
    if (clipRes.exitCode === 0) {
      return ok(`Clipboard updated (${text.length} chars via clip.exe fallback).`);
    }
    return err(
      `Failed to set clipboard: Set-Clipboard (${(res.stderr || "").trim()}); clip.exe (${(clipRes.stderr || "").trim()})`,
    );
  }

  if (action === "notify") {
    const title = String(a.title || "gemini-local-mcp");
    const text = String(a.text || "");
    if (!text) return err("text is required for action='notify'");
    if (!IS_WIN) return err("windows_bridge notify is only supported on Windows");

    // Try New-BurntToastNotification if installed, else msg.exe fallback; degrade gracefully if neither works
    const payload = JSON.stringify({ title, text });
    const psScript = `
$data = [Console]::In.ReadToEnd() | ConvertFrom-Json
if (Get-Command New-BurntToastNotification -ErrorAction SilentlyContinue) {
  New-BurntToastNotification -Text $data.title, $data.text
  Write-Output "SENT:BurntToast"
  exit 0
}
$msgExe = Get-Command msg.exe -ErrorAction SilentlyContinue
if ($msgExe) {
  $body = "$($data.title): $($data.text)"
  & $msgExe.Source $env:USERNAME $body 2>&1 | Out-Null
  if ($LASTEXITCODE -eq 0) {
    Write-Output "SENT:msg.exe"
    exit 0
  }
  Write-Output "DEGRADED:msg.exe exited with code $LASTEXITCODE"
  exit 0
}
Write-Output "DEGRADED:Neither BurntToast module nor msg.exe is available on this system"
exit 0
`;
    const res = await runPowerShell(psScript, { timeoutSec: 10, stdinText: payload });
    const out = (res.stdout || "").trim();
    if (res.exitCode === 0 && out.startsWith("SENT:")) {
      return ok(`Notification sent (${out.slice(5)}): [${title}] ${text}`);
    }
    const reason = out.startsWith("DEGRADED:") ? out.slice(9) : (res.stderr || out || "toast API unavailable").trim();
    return ok(`Notification degraded (not displayed): ${reason}. Title="${title}", Text="${text}"`);
  }

  if (action === "open") {
    if (!a.target) return err("target is required for action='open'");
    if (!IS_WIN) return err("windows_bridge open is only supported on Windows");
    const rawTarget = String(a.target).trim();
    const app = String(a.app || "default").toLowerCase();
    if (!["default", "vscode", "explorer"].includes(app)) {
      return err(`Unsupported app "${app}" (expected default, vscode, or explorer)`);
    }

    const isUrl = /^https?:\/\//i.test(rawTarget);
    let resolvedTarget = rawTarget;
    if (isUrl) {
      try {
        new URL(rawTarget);
      } catch (e) {
        return err(`Invalid URL "${rawTarget}": ${e.message}`);
      }
    } else {
      resolvedTarget = resolvePath(rawTarget);
      if (!fs.existsSync(toFsPath(resolvedTarget))) {
        return err(`Target path does not exist: ${resolvedTarget}`);
      }
    }

    const payload = JSON.stringify({ target: resolvedTarget, app, isUrl, isFile: !isUrl && fs.statSync(toFsPath(resolvedTarget)).isFile() });
    const psScript = `
$data = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ($data.app -eq "explorer" -and -not $data.isUrl) {
  if ($data.isFile) {
    Start-Process explorer.exe -ArgumentList ('/select,"' + $data.target + '"')
  } else {
    Start-Process explorer.exe -ArgumentList ('"' + $data.target + '"')
  }
} elseif ($data.app -eq "vscode") {
  $code = Get-Command code.cmd -ErrorAction SilentlyContinue
  if (-not $code) { $code = Get-Command code -ErrorAction SilentlyContinue }
  if (-not $code) { throw "VS Code (code) not found on PATH" }
  Start-Process -FilePath $code.Source -ArgumentList @($data.target)
} else {
  Start-Process -FilePath $data.target
}
`;
    const res = await runPowerShell(psScript, { timeoutSec: 10, stdinText: payload });
    if (res.exitCode !== 0) {
      return err(`Failed to open "${resolvedTarget}": ${(res.stderr || res.stdout || "unknown error").trim()}`);
    }
    return ok(`Opened "${resolvedTarget}" via ${app}.`);
  }

  return err(`Unsupported windows_bridge action: ${action} (expected clipboard_get, clipboard_set, notify, or open)`);
}

function detectImageMagic(buf) {
  if (!buf || buf.length < 4) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    let width = null;
    let height = null;
    if (buf.length >= 24 && buf.toString("ascii", 12, 16) === "IHDR") {
      width = buf.readUInt32BE(16);
      height = buf.readUInt32BE(20);
    }
    return { mimeType: "image/png", width, height };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let width = null;
    let height = null;
    let offset = 2;
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1];
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (offset + 7 < buf.length) {
          height = buf.readUInt16BE(offset + 3);
          width = buf.readUInt16BE(offset + 5);
        }
        break;
      }
      offset += segLen;
    }
    return { mimeType: "image/jpeg", width, height };
  }
  // GIF: GIF87a or GIF89a
  if (buf.length >= 10) {
    const hdr = buf.toString("ascii", 0, 6);
    if (hdr === "GIF87a" || hdr === "GIF89a") {
      return { mimeType: "image/gif", width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
  }
  // WebP: RIFF....WEBP
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    return { mimeType: "image/webp", width: null, height: null };
  }
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    const width = buf.length >= 26 ? Math.abs(buf.readInt32LE(18)) : null;
    const height = buf.length >= 26 ? Math.abs(buf.readInt32LE(22)) : null;
    return { mimeType: "image/bmp", width, height };
  }
  // TIFF: II*\0 or MM\0*
  if (
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
    (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)
  ) {
    return { mimeType: "image/tiff", width: null, height: null };
  }
  return null;
}

function toolReadImage(a) {
  if (!a.path) return err("path is required");
  const abs = resolvePath(a.path);
  const fsTarget = toFsPath(abs);

  let st;
  try {
    st = fs.statSync(fsTarget);
  } catch {
    return err(`File not found: ${abs}`);
  }
  if (!st.isFile()) return err(`Not a file: ${abs}`);

  const maxBytes = Math.max(1, Math.min(20_000_000, parseInt(a.max_bytes, 10) || 10_000_000));
  const maxDim = Math.max(128, Math.min(4096, parseInt(a.max_dimension, 10) || 1600));

  // Read up to 64KB header first to validate magic bytes & dimensions even for oversized files
  let headerBuf;
  try {
    const fd = fs.openSync(fsTarget, "r");
    try {
      const readLen = Math.min(st.size, 65536);
      headerBuf = Buffer.alloc(readLen);
      fs.readSync(fd, headerBuf, 0, readLen, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    return err(`Failed to read image header: ${e.message}`);
  }

  const info = detectImageMagic(headerBuf);
  if (!info) {
    return err(`Not a supported image file (magic bytes do not match PNG, JPEG, WebP, GIF, BMP, or TIFF): ${abs}`);
  }

  const dims = info.width && info.height ? `${info.width}x${info.height}` : "unknown";
  if (st.size > maxBytes) {
    return ok(
      `Image not inlined: ${abs}\n` +
        `mimeType: ${info.mimeType}\n` +
        `dimensions: ${dims}\n` +
        `size: ${st.size} bytes (${humanSize(st.size)})\n` +
        `reason: file size (${st.size} bytes) exceeds max_bytes (${maxBytes}); plain-Node server does not downscale images (max_dimension=${maxDim} is a hint only).`,
    );
  }

  const fullBuf = st.size <= headerBuf.length ? headerBuf : fs.readFileSync(fsTarget);
  return {
    content: [
      {
        type: "image",
        data: fullBuf.toString("base64"),
        mimeType: info.mimeType,
      },
    ],
  };
}

// ---------- P2 Tools: read_pdf, ssh_hosts, ssh_run, scp_sync, serial_ops ----------

const WINANSI_MAP = {
  0x80: "\u20ac", 0x82: "\u201a", 0x83: "\u0192", 0x84: "\u201e", 0x85: "\u2026",
  0x86: "\u2020", 0x87: "\u2021", 0x88: "\u02c6", 0x89: "\u2030", 0x8a: "\u0160",
  0x8b: "\u2039", 0x8c: "\u0152", 0x8e: "\u017d", 0x91: "\u2018", 0x92: "\u2019",
  0x93: "\u201c", 0x94: "\u201d", 0x95: "\u2022", 0x96: "\u2013", 0x97: "\u2014",
  0x98: "\u02dc", 0x99: "\u2122", 0x9a: "\u0161", 0x9b: "\u203a", 0x9c: "\u0153",
  0x9e: "\u017e", 0x9f: "\u0178",
};

function decodePdfBytes(bytes) {
  if (!bytes || bytes.length === 0) return "";
  // UTF-16BE BOM (FE FF)
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return out;
  }
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (WINANSI_MAP[b]) out += WINANSI_MAP[b];
    else out += String.fromCharCode(b);
  }
  return out;
}

function parsePdfLiteralString(str, startIdx) {
  // startIdx points at '('
  const bytes = [];
  let depth = 0;
  let i = startIdx;
  while (i < str.length) {
    const ch = str[i];
    if (ch === "\\") {
      i++;
      if (i >= str.length) break;
      const esc = str[i];
      if (esc === "n") { bytes.push(0x0a); i++; }
      else if (esc === "r") { bytes.push(0x0d); i++; }
      else if (esc === "t") { bytes.push(0x09); i++; }
      else if (esc === "b") { bytes.push(0x08); i++; }
      else if (esc === "f") { bytes.push(0x0c); i++; }
      else if (esc === "(" || esc === ")" || esc === "\\") { bytes.push(esc.charCodeAt(0)); i++; }
      else if (esc === "\r") { i++; if (str[i] === "\n") i++; }
      else if (esc === "\n") { i++; }
      else if (esc >= "0" && esc <= "7") {
        let oct = esc;
        i++;
        for (let k = 0; k < 2 && i < str.length && str[i] >= "0" && str[i] <= "7"; k++, i++) {
          oct += str[i];
        }
        bytes.push(parseInt(oct, 8) & 0xff);
      } else {
        bytes.push(esc.charCodeAt(0) & 0xff);
        i++;
      }
      continue;
    }
    if (ch === "(") {
      if (depth > 0) bytes.push(0x28);
      depth++;
      i++;
      continue;
    }
    if (ch === ")") {
      depth--;
      i++;
      if (depth === 0) break;
      bytes.push(0x29);
      continue;
    }
    bytes.push(ch.charCodeAt(0) & 0xff);
    i++;
  }
  return { text: decodePdfBytes(bytes), nextIdx: i };
}

function parsePdfHexString(str, startIdx) {
  // startIdx points at '<'
  let i = startIdx + 1;
  let hex = "";
  while (i < str.length && str[i] !== ">") {
    const ch = str[i];
    if (!/\s/.test(ch)) hex += ch;
    i++;
  }
  if (i < str.length && str[i] === ">") i++;
  if (hex.length % 2 === 1) hex += "0";
  const bytes = [];
  for (let j = 0; j + 1 < hex.length; j += 2) {
    const val = parseInt(hex.slice(j, j + 2), 16);
    if (!Number.isNaN(val)) bytes.push(val);
  }
  return { text: decodePdfBytes(bytes), nextIdx: i };
}

function decodeAscii85(buf) {
  const src = buf.toString("latin1");
  const out = [];
  let tuple = 0;
  let count = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (/\s/.test(ch)) continue;
    if (ch === "~" && src[i + 1] === ">") break;
    if (ch === "z" && count === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 33 || code > 117) continue;
    tuple = tuple * 85 + (code - 33);
    count++;
    if (count === 5) {
      out.push((tuple >>> 24) & 0xff, (tuple >>> 16) & 0xff, (tuple >>> 8) & 0xff, tuple & 0xff);
      tuple = 0;
      count = 0;
    }
  }
  if (count > 1) {
    for (let k = count; k < 5; k++) tuple = tuple * 85 + 84;
    const bytes = [(tuple >>> 24) & 0xff, (tuple >>> 16) & 0xff, (tuple >>> 8) & 0xff, tuple & 0xff];
    for (let k = 0; k < count - 1; k++) out.push(bytes[k]);
  }
  return Buffer.from(out);
}

function parsePdfFilters(dictStr) {
  if (!dictStr) return [];
  const arrMatch = /\/Filter\s*\[([\s\S]*?)\]/.exec(dictStr);
  if (arrMatch) {
    const filters = [];
    const nameRe = /\/([A-Za-z0-9_.-]+)/g;
    let m;
    while ((m = nameRe.exec(arrMatch[1])) !== null) filters.push(m[1]);
    return filters;
  }
  const singleMatch = /\/Filter\s*\/([A-Za-z0-9_.-]+)/.exec(dictStr);
  return singleMatch ? [singleMatch[1]] : [];
}

function decodePdfStream(dictStr, streamBuf) {
  const filters = parsePdfFilters(dictStr);
  let cur = streamBuf;
  for (const rawName of filters) {
    const f =
      rawName === "Fl"
        ? "FlateDecode"
        : rawName === "AHx"
          ? "ASCIIHexDecode"
          : rawName === "A85"
            ? "ASCII85Decode"
            : rawName;
    if (f === "FlateDecode") {
      try {
        cur = zlib.inflateSync(cur);
      } catch {
        try {
          cur = zlib.inflateRawSync(cur);
        } catch (e) {
          throw new Error(`Failed to decompress FlateDecode stream: ${e.message}`);
        }
      }
    } else if (f === "ASCIIHexDecode") {
      const s = cur.toString("latin1").split(">")[0].replace(/\s+/g, "");
      const padded = s.length % 2 === 1 ? s + "0" : s;
      cur = Buffer.from(padded, "hex");
    } else if (f === "ASCII85Decode") {
      cur = decodeAscii85(cur);
    } else {
      const e = new Error(`Unsupported PDF stream filter: /${rawName}`);
      e.unsupportedFilter = rawName;
      throw e;
    }
  }
  return cur;
}

function extractBalancedDict(str, startIdx) {
  // startIdx points at '<<'
  let depth = 0;
  let i = startIdx;
  while (i < str.length) {
    if (str[i] === "(") {
      const res = parsePdfLiteralString(str, i);
      i = res.nextIdx;
      continue;
    }
    if (str[i] === "<" && str[i + 1] === "<") {
      depth++;
      i += 2;
      continue;
    }
    if (str[i] === ">" && str[i + 1] === ">") {
      depth--;
      i += 2;
      if (depth === 0) return { dict: str.slice(startIdx, i), nextIdx: i };
      continue;
    }
    i++;
  }
  return { dict: str.slice(startIdx), nextIdx: str.length };
}

function parsePdfObjects(buf) {
  const raw = buf.toString("latin1");
  const objects = new Map();
  const objRe = /(?:^|[\r\n\s])(\d+)\s+(\d+)\s+obj(?:\s|<<|\[|\(|\/|$)/g;
  let m;
  while ((m = objRe.exec(raw)) !== null) {
    const objNum = parseInt(m[1], 10);
    const genNum = parseInt(m[2], 10);
    const bodyStart = m.index + m[0].indexOf("obj") + 3;

    // Look for 'stream' vs 'endobj'
    const endobjIdx = raw.indexOf("endobj", bodyStart);
    if (endobjIdx < 0) break;

    // Find a stream keyword before endobj (must follow whitespace or '>>' and precede \r\n or \n)
    let streamKwIdx = -1;
    let searchFrom = bodyStart;
    while (searchFrom < endobjIdx) {
      const idx = raw.indexOf("stream", searchFrom);
      if (idx < 0 || idx >= endobjIdx) break;
      const before = idx > 0 ? raw[idx - 1] : " ";
      const after1 = raw[idx + 6];
      const after2 = raw[idx + 7];
      const validBefore = /[\s>\]\)]/.test(before);
      const validAfter = after1 === "\n" || (after1 === "\r" && after2 === "\n") || after1 === "\r";
      if (validBefore && validAfter) {
        streamKwIdx = idx;
        break;
      }
      searchFrom = idx + 6;
    }

    if (streamKwIdx >= 0) {
      const dictPart = raw.slice(bodyStart, streamKwIdx).trim();
      let dataStart = streamKwIdx + 6;
      if (raw[dataStart] === "\r" && raw[dataStart + 1] === "\n") dataStart += 2;
      else if (raw[dataStart] === "\n" || raw[dataStart] === "\r") dataStart += 1;

      // Try direct /Length first for binary safety
      let dataEnd = -1;
      const lenMatch = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dictPart);
      if (lenMatch) {
        const declaredLen = parseInt(lenMatch[1], 10);
        const probeEnd = dataStart + declaredLen;
        if (probeEnd <= buf.length) {
          const afterSlice = raw.slice(probeEnd, Math.min(raw.length, probeEnd + 20));
          if (/^\s*endstream\b/.test(afterSlice)) {
            dataEnd = probeEnd;
          }
        }
      }
      let endstreamIdx;
      if (dataEnd >= 0) {
        endstreamIdx = raw.indexOf("endstream", dataEnd);
      } else {
        endstreamIdx = raw.indexOf("endstream", dataStart);
        if (endstreamIdx < 0) continue;
        dataEnd = endstreamIdx;
        if (dataEnd > dataStart && raw[dataEnd - 1] === "\n") dataEnd--;
        if (dataEnd > dataStart && raw[dataEnd - 1] === "\r") dataEnd--;
      }
      const afterEndstream = endstreamIdx >= 0 ? endstreamIdx + 9 : dataEnd;
      const realEndobj = raw.indexOf("endobj", afterEndstream);
      const streamBuf = buf.subarray(dataStart, Math.max(dataStart, dataEnd));
      objects.set(objNum, {
        num: objNum,
        gen: genNum,
        dictStr: dictPart,
        streamBuf,
        rawBody: dictPart,
      });
      if (realEndobj >= 0) {
        objRe.lastIndex = realEndobj + 6;
      } else {
        objRe.lastIndex = afterEndstream;
      }
    } else {
      const body = raw.slice(bodyStart, endobjIdx).trim();
      objects.set(objNum, {
        num: objNum,
        gen: genNum,
        dictStr: body,
        streamBuf: null,
        rawBody: body,
      });
      objRe.lastIndex = endobjIdx + 6;
    }
  }
  return { raw, objects };
}

function parsePdfInfoDict(dictStr) {
  const fields = ["Title", "Author", "Subject", "Creator", "Producer", "CreationDate", "ModDate"];
  const info = {};
  if (!dictStr) return info;
  for (const field of fields) {
    const re = new RegExp(`\\/${field}\\s*([(<])`);
    const m = re.exec(dictStr);
    if (!m) continue;
    const valStart = m.index + m[0].length - 1;
    const parsed = m[1] === "(" ? parsePdfLiteralString(dictStr, valStart) : parsePdfHexString(dictStr, valStart);
    const val = parsed.text.replace(/\0/g, "").trim();
    if (val) info[field] = val;
  }
  return info;
}

function extractTextFromContentStream(streamText) {
  // Tokenize PDF content stream and interpret text showing & positioning operators
  const out = [];
  const stack = [];
  let inText = false;
  let lastTmY = null;
  let i = 0;
  const len = streamText.length;

  function appendText(t) {
    if (!t) return;
    out.push(t);
  }

  function appendNewline() {
    if (out.length === 0) return;
    const last = out[out.length - 1];
    if (last && !last.endsWith("\n")) out.push("\n");
  }

  function appendSpaceIfNeeded() {
    if (out.length === 0) return;
    const last = out[out.length - 1];
    if (last && !/[\s\n]$/.test(last)) out.push(" ");
  }

  function readToken() {
    while (i < len) {
      const ch = streamText[i];
      if (/\s/.test(ch)) { i++; continue; }
      if (ch === "%") {
        while (i < len && streamText[i] !== "\n" && streamText[i] !== "\r") i++;
        continue;
      }
      break;
    }
    if (i >= len) return null;
    const ch = streamText[i];
    if (ch === "(") {
      const res = parsePdfLiteralString(streamText, i);
      i = res.nextIdx;
      return { type: "str", value: res.text };
    }
    if (ch === "<") {
      if (streamText[i + 1] === "<") {
        i += 2;
        return { type: "dict_start" };
      }
      const res = parsePdfHexString(streamText, i);
      i = res.nextIdx;
      return { type: "str", value: res.text };
    }
    if (ch === ">" && streamText[i + 1] === ">") {
      i += 2;
      return { type: "dict_end" };
    }
    if (ch === "[") {
      i++;
      const items = [];
      while (i < len) {
        const tok = readToken();
        if (!tok || tok.type === "arr_end") break;
        items.push(tok);
      }
      return { type: "arr", value: items };
    }
    if (ch === "]") {
      i++;
      return { type: "arr_end" };
    }
    if (ch === "/") {
      let start = i;
      i++;
      while (i < len && !/[\s()<>[\]{}/%]/.test(streamText[i])) i++;
      return { type: "name", value: streamText.slice(start + 1, i) };
    }
    let start = i;
    while (i < len && !/[\s()<>[\]{}/%]/.test(streamText[i])) i++;
    const word = streamText.slice(start, i);
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
      return { type: "num", value: parseFloat(word) };
    }
    return { type: "op", value: word };
  }

  while (i < len) {
    const tok = readToken();
    if (!tok) break;
    if (tok.type !== "op") {
      stack.push(tok);
      continue;
    }
    const op = tok.value;
    if (op === "BT") {
      inText = true;
      lastTmY = null;
      stack.length = 0;
    } else if (op === "ET") {
      if (inText) appendNewline();
      inText = false;
      lastTmY = null;
      stack.length = 0;
    } else if (op === "Tj") {
      const arg = stack.pop();
      if (arg && arg.type === "str") appendText(arg.value);
      stack.length = 0;
    } else if (op === "TJ") {
      const arr = stack.pop();
      if (arr && arr.type === "arr") {
        for (const item of arr.value) {
          if (item.type === "str") {
            appendText(item.value);
          } else if (item.type === "num" && item.value < -120) {
            appendSpaceIfNeeded();
          }
        }
      }
      stack.length = 0;
    } else if (op === "'") {
      const arg = stack.pop();
      appendNewline();
      if (arg && arg.type === "str") appendText(arg.value);
      stack.length = 0;
    } else if (op === '"') {
      const arg = stack.pop();
      appendNewline();
      if (arg && arg.type === "str") appendText(arg.value);
      stack.length = 0;
    } else if (op === "T*") {
      appendNewline();
      stack.length = 0;
    } else if (op === "Td" || op === "TD") {
      const ty = stack.length >= 1 && stack[stack.length - 1].type === "num" ? stack[stack.length - 1].value : 0;
      const tx = stack.length >= 2 && stack[stack.length - 2].type === "num" ? stack[stack.length - 2].value : 0;
      if (Math.abs(ty) > 0.01) {
        appendNewline();
      } else if (tx > 2) {
        appendSpaceIfNeeded();
      }
      stack.length = 0;
    } else if (op === "Tm") {
      if (stack.length >= 6 && stack[stack.length - 1].type === "num") {
        const y = stack[stack.length - 1].value;
        if (lastTmY !== null && Math.abs(y - lastTmY) > 1) {
          appendNewline();
        }
        lastTmY = y;
      }
      stack.length = 0;
    } else if (op === "TL") {
      stack.length = 0;
    } else {
      stack.length = 0;
    }
  }

  return out
    .join("")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractPdfDocument(buf) {
  const magicIdx = buf.indexOf("%PDF-");
  if (magicIdx < 0 || magicIdx > 1024) {
    throw new Error("Not a valid PDF file (missing %PDF- magic header)");
  }

  const { raw, objects } = parsePdfObjects(buf);

  // Inspect trailer dictionaries & XRef stream dicts for /Encrypt, /Root, /Info
  let rootObjNum = null;
  let infoObjNum = null;
  let encrypted = false;

  const trailerRe = /\btrailer\s*<</g;
  let tm;
  while ((tm = trailerRe.exec(raw)) !== null) {
    const { dict } = extractBalancedDict(raw, tm.index + tm[0].length - 2);
    if (/\/Encrypt\b/.test(dict)) encrypted = true;
    const rootM = /\/Root\s+(\d+)\s+\d+\s+R/.exec(dict);
    if (rootM) rootObjNum = parseInt(rootM[1], 10);
    const infoM = /\/Info\s+(\d+)\s+\d+\s+R/.exec(dict);
    if (infoM) infoObjNum = parseInt(infoM[1], 10);
  }

  for (const obj of objects.values()) {
    if (/\/Type\s*\/XRef\b/.test(obj.dictStr)) {
      if (/\/Encrypt\b/.test(obj.dictStr)) encrypted = true;
      const rootM = /\/Root\s+(\d+)\s+\d+\s+R/.exec(obj.dictStr);
      if (rootM && rootObjNum === null) rootObjNum = parseInt(rootM[1], 10);
      const infoM = /\/Info\s+(\d+)\s+\d+\s+R/.exec(obj.dictStr);
      if (infoM && infoObjNum === null) infoObjNum = parseInt(infoM[1], 10);
    }
  }

  if (encrypted) {
    throw new Error("Unsupported PDF: document is encrypted (/Encrypt dictionary present); encrypted PDFs cannot be extracted by the dependency-free reader.");
  }

  // Extract metadata from /Info object or fallback scan
  let metadata = {};
  if (infoObjNum !== null && objects.has(infoObjNum)) {
    metadata = parsePdfInfoDict(objects.get(infoObjNum).dictStr);
  } else {
    for (const obj of objects.values()) {
      if (!obj.streamBuf && /\/(?:Title|Author|Producer|CreationDate)\s*[(<]/.test(obj.dictStr)) {
        const candidate = parsePdfInfoDict(obj.dictStr);
        if (Object.keys(candidate).length > 0) {
          metadata = candidate;
          break;
        }
      }
    }
  }

  // Collect ordered page object numbers via /Root -> /Pages -> /Kids
  const pageObjNums = [];
  const visitedNodes = new Set();

  function collectKids(nodeNum) {
    if (visitedNodes.has(nodeNum)) return;
    visitedNodes.add(nodeNum);
    const obj = objects.get(nodeNum);
    if (!obj) return;
    const isPagesNode = /\/Type\s*\/Pages\b/.test(obj.dictStr);
    const isPageNode = /\/Type\s*\/Page(?![a-zA-Z0-9_])/.test(obj.dictStr);
    if (isPageNode && !isPagesNode) {
      pageObjNums.push(nodeNum);
      return;
    }
    const kidsM = /\/Kids\s*\[([\s\S]*?)\]/.exec(obj.dictStr);
    if (kidsM) {
      const refRe = /(\d+)\s+\d+\s+R/g;
      let rm;
      while ((rm = refRe.exec(kidsM[1])) !== null) {
        collectKids(parseInt(rm[1], 10));
      }
    }
  }

  if (rootObjNum !== null && objects.has(rootObjNum)) {
    const catalog = objects.get(rootObjNum);
    const pagesM = /\/Pages\s+(\d+)\s+\d+\s+R/.exec(catalog.dictStr);
    if (pagesM) collectKids(parseInt(pagesM[1], 10));
  }

  // Fallback: any indirect object with /Type /Page (not /Pages)
  if (pageObjNums.length === 0) {
    const found = [];
    for (const obj of objects.values()) {
      if (/\/Type\s*\/Page(?![a-zA-Z0-9_])/.test(obj.dictStr) && !/\/Type\s*\/Pages\b/.test(obj.dictStr)) {
        found.push(obj.num);
      }
    }
    found.sort((a, b) => a - b);
    pageObjNums.push(...found);
  }

  const pages = [];
  for (let idx = 0; idx < pageObjNums.length; idx++) {
    const pageNum = idx + 1;
    const pageObj = objects.get(pageObjNums[idx]);
    const contentRefs = [];

    const arrM = /\/Contents\s*\[([\s\S]*?)\]/.exec(pageObj.dictStr);
    if (arrM) {
      const refRe = /(\d+)\s+\d+\s+R/g;
      let rm;
      while ((rm = refRe.exec(arrM[1])) !== null) {
        contentRefs.push(parseInt(rm[1], 10));
      }
    } else {
      const singleM = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(pageObj.dictStr);
      if (singleM) contentRefs.push(parseInt(singleM[1], 10));
    }

    const parts = [];
    for (const refNum of contentRefs) {
      const cObj = objects.get(refNum);
      if (!cObj || !cObj.streamBuf) continue;
      let decoded;
      try {
        decoded = decodePdfStream(cObj.dictStr, cObj.streamBuf);
      } catch (e) {
        if (e.unsupportedFilter) {
          throw new Error(`Unsupported PDF filter on page ${pageNum}: /${e.unsupportedFilter}`);
        }
        throw new Error(`Failed to decode content stream on page ${pageNum}: ${e.message}`);
      }
      const txt = extractTextFromContentStream(decoded.toString("latin1"));
      if (txt) parts.push(txt);
    }

    const pageText = parts.join("\n").trim();
    pages.push({ page: pageNum, text: pageText, chars: pageText.length });
  }

  return {
    pageCount: pages.length,
    pages,
    metadata,
  };
}

function toolReadPdf(a) {
  if (!a.path) return err("path is required");
  const abs = resolvePath(a.path);
  const fsTarget = toFsPath(abs);

  let st;
  try {
    st = fs.statSync(fsTarget);
  } catch {
    return err(`File not found: ${abs}`);
  }
  if (!st.isFile()) return err(`Not a file: ${abs}`);

  let buf;
  try {
    buf = fs.readFileSync(fsTarget);
  } catch (e) {
    return err(`Failed to read PDF: ${e.message}`);
  }

  let doc;
  try {
    doc = extractPdfDocument(buf);
  } catch (e) {
    return err(e.message || String(e));
  }

  const charSummary = doc.pages.map((p) => `p${p.page}=${p.chars}`).join(", ") || "none";
  const headerLines = [
    `file: ${abs}`,
    `pages: ${doc.pageCount}`,
    `page_char_counts: ${charSummary}`,
  ];

  if (a.metadata_only) {
    const metaKeys = Object.keys(doc.metadata);
    if (metaKeys.length > 0) {
      headerLines.push("metadata:");
      for (const k of metaKeys) {
        headerLines.push(`  ${k}: ${doc.metadata[k]}`);
      }
    } else {
      headerLines.push("metadata: (none)");
    }
    return ok(headerLines.join("\n"));
  }

  if (a.query !== undefined && a.query !== null && String(a.query).length > 0) {
    const q = String(a.query);
    let re;
    try {
      re = a.is_regex
        ? new RegExp(q, "gi")
        : new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    } catch (e) {
      return err(`Invalid regex query "${q}": ${e.message}`);
    }

    const matches = [];
    for (const p of doc.pages) {
      re.lastIndex = 0;
      let m;
      let pageHits = 0;
      while ((m = re.exec(p.text)) !== null) {
        pageHits++;
        const start = Math.max(0, m.index - 80);
        const end = Math.min(p.text.length, m.index + m[0].length + 80);
        const snippet = p.text.slice(start, end).replace(/\s+/g, " ").trim();
        matches.push(`Page ${p.page}: ...${snippet}...`);
        if (m[0].length === 0) re.lastIndex++;
        if (pageHits >= 20 || matches.length >= 100) break;
      }
      if (matches.length >= 100) break;
    }

    headerLines.push(`query: ${q}`);
    headerLines.push(`matches: ${matches.length}`);
    if (matches.length === 0) {
      headerLines.push("(no matches found)");
    } else {
      headerLines.push("", ...matches);
    }
    const maxChars = Math.max(1000, Math.min(100000, parseInt(a.max_chars, 10) || 36000));
    return ok(truncateHeadTail(headerLines.join("\n"), maxChars));
  }

  const maxChars = Math.max(1000, Math.min(100000, parseInt(a.max_chars, 10) || 36000));
  if (doc.pageCount === 0) {
    headerLines.push("(no pages found)");
    return ok(headerLines.join("\n"));
  }

  const startPage = Math.max(1, Math.min(doc.pageCount, parseInt(a.start_page, 10) || 1));
  const defaultEnd = Math.min(doc.pageCount, startPage + 9);
  const endPage = Math.max(startPage, Math.min(doc.pageCount, parseInt(a.end_page, 10) || defaultEnd));

  headerLines.push(`range: ${startPage}-${endPage}`);
  const sections = [];
  for (let p = startPage; p <= endPage; p++) {
    const pageObj = doc.pages[p - 1];
    sections.push(`--- Page ${p} (${pageObj.chars} chars) ---\n${pageObj.text || "(no extractable text)"}`);
  }

  return ok(truncateHeadTail(`${headerLines.join("\n")}\n\n${sections.join("\n\n")}`, maxChars));
}

// ---------- SSH / SCP Helpers ----------

function getSshHome() {
  if (process.env.GLMCP_HOME && process.env.GLMCP_HOME.trim()) {
    return normalizeInputPath(process.env.GLMCP_HOME.trim());
  }
  if (process.env.HOME && process.env.HOME.trim()) {
    return normalizeInputPath(process.env.HOME.trim());
  }
  return os.homedir();
}

function expandSshHome(p) {
  const s = String(p || "").trim();
  if (!s) return "";
  const home = getSshHome();
  if (s === "~") return home;
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path.join(home, s.slice(2));
  }
  return s;
}

function parseSshConfig(text) {
  const hosts = {};
  let currentAliases = [];
  const lines = String(text || "").split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = /^([A-Za-z][A-Za-z0-9_-]*)(?:\s*=\s*|\s+)(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }

    if (key === "host") {
      const patterns = val.split(/\s+/).filter(Boolean);
      currentAliases = [];
      for (const pat of patterns) {
        if (pat.includes("*") || pat.includes("?") || pat.startsWith("!")) continue;
        currentAliases.push(pat);
        if (!hosts[pat]) {
          hosts[pat] = { alias: pat, source: "~/.ssh/config" };
        }
      }
      continue;
    }

    if (currentAliases.length === 0) continue;
    for (const alias of currentAliases) {
      const entry = hosts[alias];
      if (key === "hostname" && !entry.hostname) entry.hostname = val;
      else if (key === "user" && !entry.user) entry.user = val;
      else if (key === "port" && !entry.port) {
        const p = parseInt(val, 10);
        if (!Number.isNaN(p)) entry.port = p;
      } else if (key === "identityfile" && !entry.identity_file) entry.identity_file = val;
    }
  }
  return hosts;
}

function loadSshProfiles() {
  const home = getSshHome();
  const profiles = {};

  // 1. Parse ~/.ssh/config
  const sshCfgPath = path.join(home, ".ssh", "config");
  try {
    if (fs.existsSync(sshCfgPath)) {
      const parsed = parseSshConfig(fs.readFileSync(sshCfgPath, "utf8"));
      Object.assign(profiles, parsed);
    }
  } catch {
    // Ignore unreadable ~/.ssh/config
  }

  // 2. Parse app config (GLMCP_CONFIG or ~/.gemini/config/local_mcp_config.json)
  const cfgCandidates = [];
  if (process.env.GLMCP_CONFIG) cfgCandidates.push(process.env.GLMCP_CONFIG);
  cfgCandidates.push(path.join(home, ".gemini", "config", "local_mcp_config.json"));

  for (const cfgPath of cfgCandidates) {
    try {
      if (!fs.existsSync(cfgPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const sshHosts = parsed && parsed.ssh_hosts;
      if (sshHosts && typeof sshHosts === "object" && !Array.isArray(sshHosts)) {
        for (const [alias, cfg] of Object.entries(sshHosts)) {
          if (!cfg || typeof cfg !== "object") continue;
          const prev = profiles[alias] || { alias };
          profiles[alias] = {
            ...prev,
            alias,
            hostname: cfg.hostname || cfg.host || prev.hostname || alias,
            user: cfg.user || prev.user,
            port: cfg.port !== undefined ? parseInt(cfg.port, 10) : prev.port,
            identity_file: cfg.identity_file || cfg.identityFile || prev.identity_file,
            shell: cfg.shell || prev.shell,
            description: cfg.description || prev.description,
            source: cfgPath,
          };
        }
        break;
      }
    } catch {
      // Ignore malformed optional config
    }
  }

  return profiles;
}

function resolveSshTarget(hostArg, overrides = {}, profiles = null) {
  const map = profiles || loadSshProfiles();
  const rawHost = String(hostArg || "").trim();
  const profile = map[rawHost] || null;
  const hostname = (profile && profile.hostname) || rawHost;
  const user = overrides.user || (profile && profile.user) || null;
  const port = overrides.port !== undefined && overrides.port !== null
    ? parseInt(overrides.port, 10)
    : (profile && profile.port) || null;
  const identityFile = overrides.identity_file || (profile && profile.identity_file) || null;
  const shell = profile && profile.shell ? String(profile.shell).toLowerCase() : null;
  const target = user && !hostname.includes("@") ? `${user}@${hostname}` : hostname;
  return { rawHost, profile, hostname, user, port, identityFile, shell, target };
}

async function toolSshHosts(a) {
  const profiles = loadSshProfiles();

  if (a.test_host) {
    const resolved = resolveSshTarget(a.test_host, {}, profiles);
    const args = [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=6",
      "-o",
      "StrictHostKeyChecking=accept-new",
    ];
    if (resolved.port) args.push("-p", String(resolved.port));
    if (resolved.identityFile) args.push("-i", expandSshHome(resolved.identityFile));
    args.push(resolved.target, "echo", "ok");

    const t0 = Date.now();
    const res = await runSubprocess(SSH_BIN, args, {
      cwd: state.cwd,
      timeoutSec: 12,
      maxOutputChars: 8000,
      shellLabel: "ssh",
    });
    const latencyMs = Date.now() - t0;
    const reachable = res.exitCode === 0 && !res.timedOut && /\bok\b/.test(res.stdout || "");
    const lines = [
      `host: ${resolved.rawHost}`,
      `target: ${resolved.target}`,
      `reachable: ${reachable}`,
      `latency_ms: ${latencyMs}`,
      `exit_code: ${res.exitCode}`,
    ];
    if (res.timedOut) lines.push("timed_out: true");
    if (res.stdout && res.stdout.trim()) lines.push(`stdout: ${res.stdout.trim()}`);
    if (res.stderr && res.stderr.trim()) lines.push(`stderr: ${res.stderr.trim()}`);
    return reachable ? ok(lines.join("\n")) : err(lines.join("\n"));
  }

  const entries = Object.values(profiles);
  if (entries.length === 0) {
    return ok("No SSH hosts configured in ~/.ssh/config or app config.");
  }

  const lines = [`Configured SSH hosts (${entries.length}):`];
  for (const h of entries) {
    const parts = [h.alias];
    if (h.hostname) parts.push(`HostName=${h.hostname}`);
    if (h.user) parts.push(`User=${h.user}`);
    if (h.port) parts.push(`Port=${h.port}`);
    if (h.identity_file) parts.push(`IdentityFile=${h.identity_file}`);
    if (h.shell) parts.push(`Shell=${h.shell}`);
    if (h.source) parts.push(`[${h.source}]`);
    lines.push(`- ${parts.join(" | ")}`);
  }
  return ok(lines.join("\n"));
}

function buildSshRunArgs(a, profiles = null) {
  if (!a || !a.host) throw new Error("host is required");
  if (!a.command) throw new Error("command is required");

  const resolved = resolveSshTarget(
    a.host,
    { user: a.user, port: a.port, identity_file: a.identity_file },
    profiles,
  );
  const timeoutSec = Math.max(1, Math.min(600, parseInt(a.timeout_sec, 10) || 120));
  const connectTimeout = Math.min(10, timeoutSec);

  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    `ConnectTimeout=${connectTimeout}`,
  ];
  if (resolved.port) args.push("-p", String(resolved.port));
  if (resolved.identityFile) args.push("-i", expandSshHome(resolved.identityFile));

  const usePowershell =
    a.powershell !== undefined ? Boolean(a.powershell) : resolved.shell === "powershell";

  const rawCmd = String(a.command);
  const remoteCmd = usePowershell
    ? `powershell -NoProfile -Command "${rawCmd.replace(/"/g, '\\"')}"`
    : rawCmd;

  args.push(resolved.target, remoteCmd);
  return { bin: SSH_BIN, args, timeoutSec, resolved, usePowershell };
}

async function toolSshRun(a) {
  let spec;
  try {
    spec = buildSshRunArgs(a);
  } catch (e) {
    return err(e.message || String(e));
  }

  const res = await runSubprocess(spec.bin, spec.args, {
    cwd: state.cwd,
    timeoutSec: spec.timeoutSec,
    maxOutputChars: 24000,
    shellLabel: "ssh",
  });

  const parts = [
    `host: ${spec.resolved.rawHost} (${spec.resolved.target})`,
    `exit_code: ${res.exitCode}`,
  ];
  if (res.timedOut) parts.push(`timed_out: true (after ${spec.timeoutSec}s)`);
  if (res.stdout) parts.push(`--- stdout ---\n${res.stdout.replace(/\r?\n$/, "")}`);
  if (res.stderr) parts.push(`--- stderr ---\n${res.stderr.replace(/\r?\n$/, "")}`);
  if (!res.stdout && !res.stderr) parts.push("(no output)");

  const out = parts.join("\n");
  return res.exitCode === 0 && !res.timedOut ? ok(out) : err(out);
}

function buildScpSyncArgs(a, profiles = null, { absLocal, rsyncBin = RSYNC_BIN } = {}) {
  if (!a || !a.local_path) throw new Error("local_path is required");
  if (!a.host) throw new Error("host is required");
  if (!a.remote_path) throw new Error("remote_path is required");

  const direction = String(a.direction || "push").toLowerCase();
  if (direction !== "push" && direction !== "pull") {
    throw new Error(`Invalid direction "${direction}" (expected "push" or "pull")`);
  }

  const localPath = absLocal || resolvePath(a.local_path);
  const resolved = resolveSshTarget(
    a.host,
    { user: a.user, port: a.port, identity_file: a.identity_file },
    profiles,
  );
  const timeoutSec = Math.max(1, Math.min(900, parseInt(a.timeout_sec, 10) || 180));
  const connectTimeout = Math.min(10, timeoutSec);
  const remoteSpec = `${resolved.target}:${String(a.remote_path)}`;
  const useRsync = Boolean(a.use_rsync);

  if (useRsync && rsyncBin) {
    const sshParts = [
      "ssh",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      `ConnectTimeout=${connectTimeout}`,
    ];
    if (resolved.port) sshParts.push("-p", String(resolved.port));
    if (resolved.identityFile) sshParts.push("-i", expandSshHome(resolved.identityFile));

    const args = [
      "-az",
      "--exclude=.git",
      "--exclude=target",
      "--exclude=node_modules",
      "-e",
      sshParts.join(" "),
    ];
    if (direction === "push") args.push(localPath, remoteSpec);
    else args.push(remoteSpec, localPath);
    return { bin: rsyncBin, tool: "rsync", args, direction, timeoutSec, resolved, fallbackNote: null };
  }

  const args = [
    "-r",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    `ConnectTimeout=${connectTimeout}`,
  ];
  if (resolved.port) args.push("-P", String(resolved.port));
  if (resolved.identityFile) args.push("-i", expandSshHome(resolved.identityFile));

  if (direction === "push") args.push(localPath, remoteSpec);
  else args.push(remoteSpec, localPath);

  const fallbackNote = useRsync && !rsyncBin ? "Note: rsync not found on PATH; fell back to scp -r." : null;
  return { bin: SCP_BIN, tool: "scp", args, direction, timeoutSec, resolved, fallbackNote };
}

async function toolScpSync(a) {
  if (!a.local_path) return err("local_path is required");
  let absLocal;
  try {
    absLocal = resolvePath(a.local_path);
  } catch (e) {
    return err(e.message || String(e));
  }

  let spec;
  try {
    spec = buildScpSyncArgs(a, null, { absLocal });
  } catch (e) {
    return err(e.message || String(e));
  }

  if (spec.direction === "push" && !fs.existsSync(toFsPath(absLocal))) {
    return err(`Local path does not exist: ${absLocal}`);
  }

  const res = await runSubprocess(spec.bin, spec.args, {
    cwd: state.cwd,
    timeoutSec: spec.timeoutSec,
    maxOutputChars: 24000,
    shellLabel: spec.tool,
  });

  const parts = [
    `tool: ${spec.tool}`,
    `direction: ${spec.direction}`,
    `local: ${absLocal}`,
    `remote: ${spec.resolved.target}:${a.remote_path}`,
    `exit_code: ${res.exitCode}`,
  ];
  if (spec.fallbackNote) parts.push(spec.fallbackNote);
  if (res.timedOut) parts.push(`timed_out: true (after ${spec.timeoutSec}s)`);
  if (res.stdout) parts.push(`--- stdout ---\n${res.stdout.replace(/\r?\n$/, "")}`);
  if (res.stderr) parts.push(`--- stderr ---\n${res.stderr.replace(/\r?\n$/, "")}`);
  if (!res.stdout && !res.stderr && res.exitCode === 0) parts.push("Transfer completed.");

  const out = parts.join("\n");
  return res.exitCode === 0 && !res.timedOut ? ok(out) : err(out);
}

// ---------- Serial Ops (Windows PowerShell) ----------

function formatHexDump(buf) {
  if (!buf || buf.length === 0) return "(empty)";
  const lines = [];
  for (let offset = 0; offset < buf.length; offset += 16) {
    const slice = buf.subarray(offset, Math.min(buf.length, offset + 16));
    const hex = Array.from(slice, (b) => b.toString(16).padStart(2, "0")).join(" ");
    const ascii = Array.from(slice, (b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : ".")).join("");
    lines.push(`${offset.toString(16).padStart(6, "0")}  ${hex.padEnd(47, " ")}  |${ascii}|`);
  }
  return lines.join("\n");
}

async function toolSerialOps(a) {
  const action = String(a.action || "").toLowerCase();
  if (!IS_WIN) {
    return err("serial_ops is only supported on Windows in this plain-Node server.");
  }

  if (action === "list") {
    const psScript = `
$names = @([System.IO.Ports.SerialPort]::GetPortNames() | Sort-Object -Unique)
$wmiMap = @{}
try {
  Get-CimInstance Win32_SerialPort -ErrorAction Stop | ForEach-Object {
    $wmiMap[$_.DeviceID] = @{ Name = $_.Name; Description = $_.Description; PNPDeviceID = $_.PNPDeviceID }
  }
} catch {
  try {
    Get-WmiObject Win32_SerialPort -ErrorAction SilentlyContinue | ForEach-Object {
      $wmiMap[$_.DeviceID] = @{ Name = $_.Name; Description = $_.Description; PNPDeviceID = $_.PNPDeviceID }
    }
  } catch {}
}
$result = @()
foreach ($n in $names) {
  $info = $wmiMap[$n]
  $result += [PSCustomObject]@{
    port = $n
    name = if ($info -and $info.Name) { [string]$info.Name } else { "" }
    description = if ($info -and $info.Description) { [string]$info.Description } else { "" }
    pnp_id = if ($info -and $info.PNPDeviceID) { [string]$info.PNPDeviceID } else { "" }
  }
}
ConvertTo-Json -InputObject @($result) -Depth 4 -Compress
`;
    const res = await runPowerShell(psScript, { timeoutSec: 15 });
    if (res.timedOut) return err("Timed out enumerating serial ports.");
    if (res.exitCode !== 0) {
      return err(`Failed to list serial ports: ${(res.stderr || res.stdout || "unknown error").trim()}`);
    }
    let ports = [];
    try {
      const raw = (res.stdout || "").trim();
      const parsed = raw ? JSON.parse(raw) : [];
      ports = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
    } catch {
      return ok((res.stdout || "").trim() || "No serial ports found.");
    }
    if (ports.length === 0) {
      return ok("No serial ports found.");
    }
    const lines = [`Serial ports (${ports.length}):`];
    for (const p of ports) {
      const meta = [p.name, p.description, p.pnp_id].filter(Boolean).join(" | ");
      lines.push(meta ? `- ${p.port}: ${meta}` : `- ${p.port}`);
    }
    return ok(lines.join("\n"));
  }

  if (action === "read") {
    if (!a.port) return err("port is required for action='read'");
    const port = String(a.port).trim();
    const baudrate = Math.max(110, parseInt(a.baudrate, 10) || 115200);
    const durationSec = Math.max(0.1, Math.min(30.0, Number(a.duration_sec) || 2.0));
    const payload = JSON.stringify({ port, baudrate, durationMs: Math.round(durationSec * 1000) });

    const psScript = `
$cfg = [Console]::In.ReadToEnd() | ConvertFrom-Json
$sp = [System.IO.Ports.SerialPort]::new($cfg.port, [int]$cfg.baudrate, [System.IO.Ports.Parity]::None, 8, [System.IO.Ports.StopBits]::One)
$sp.ReadTimeout = 200
$sp.WriteTimeout = 2000
$buf = [System.Collections.Generic.List[byte]]::new()
try {
  $sp.Open()
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $tmp = New-Object byte[] 4096
  while ($sw.ElapsedMilliseconds -lt [int]$cfg.durationMs) {
    try {
      $n = $sp.Read($tmp, 0, $tmp.Length)
      for ($i = 0; $i -lt $n; $i++) { $buf.Add($tmp[$i]) }
    } catch [System.TimeoutException] {
      # continue until duration elapses
    }
  }
} finally {
  if ($sp.IsOpen) { $sp.Close() }
  $sp.Dispose()
}
[Convert]::ToBase64String($buf.ToArray())
`;
    const timeoutSec = Math.ceil(durationSec) + 10;
    const res = await runPowerShell(psScript, { timeoutSec, stdinText: payload });
    if (res.timedOut) {
      return err(`Timed out reading from serial port ${port} after ${timeoutSec}s.`);
    }
    if (res.exitCode !== 0) {
      return err(`Serial read failed on ${port}: ${(res.stderr || res.stdout || "unknown error").trim()}`);
    }
    const b64 = (res.stdout || "").trim();
    const rxBuf = b64 ? Buffer.from(b64, "base64") : Buffer.alloc(0);
    const parts = [`port: ${port}`, `baudrate: ${baudrate}`, `duration_sec: ${durationSec}`, `bytes_read: ${rxBuf.length}`];
    parts.push(`--- text ---\n${rxBuf.length ? rxBuf.toString("utf8") : "(no data received)"}`);
    if (a.hex_output) {
      parts.push(`--- hex ---\n${formatHexDump(rxBuf)}`);
    }
    return ok(parts.join("\n"));
  }

  if (action === "write") {
    if (!a.port) return err("port is required for action='write'");
    if (a.data === undefined || a.data === null) return err("data is required for action='write'");
    const port = String(a.port).trim();
    const baudrate = Math.max(110, parseInt(a.baudrate, 10) || 115200);
    const appendNewline = a.append_newline !== undefined ? Boolean(a.append_newline) : true;
    const readAfterSec = Math.max(0.0, Math.min(15.0, a.read_after_sec !== undefined ? Number(a.read_after_sec) : 1.0));
    const txText = String(a.data) + (appendNewline ? "\r\n" : "");
    const txBuf = Buffer.from(txText, "utf8");

    const payload = JSON.stringify({
      port,
      baudrate,
      dataB64: txBuf.toString("base64"),
      readAfterMs: Math.round(readAfterSec * 1000),
    });

    const psScript = `
$cfg = [Console]::In.ReadToEnd() | ConvertFrom-Json
$sp = [System.IO.Ports.SerialPort]::new($cfg.port, [int]$cfg.baudrate, [System.IO.Ports.Parity]::None, 8, [System.IO.Ports.StopBits]::One)
$sp.ReadTimeout = 200
$sp.WriteTimeout = 3000
$buf = [System.Collections.Generic.List[byte]]::new()
try {
  $sp.Open()
  $tx = [Convert]::FromBase64String($cfg.dataB64)
  $sp.Write($tx, 0, $tx.Length)
  $sp.BaseStream.Flush()
  if ([int]$cfg.readAfterMs -gt 0) {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $tmp = New-Object byte[] 4096
    while ($sw.ElapsedMilliseconds -lt [int]$cfg.readAfterMs) {
      try {
        $n = $sp.Read($tmp, 0, $tmp.Length)
        for ($i = 0; $i -lt $n; $i++) { $buf.Add($tmp[$i]) }
      } catch [System.TimeoutException] {
        # continue until read_after_sec elapses
      }
    }
  }
} finally {
  if ($sp.IsOpen) { $sp.Close() }
  $sp.Dispose()
}
[Convert]::ToBase64String($buf.ToArray())
`;
    const timeoutSec = Math.ceil(readAfterSec) + 10;
    const res = await runPowerShell(psScript, { timeoutSec, stdinText: payload });
    if (res.timedOut) {
      return err(`Timed out writing/reading serial port ${port} after ${timeoutSec}s.`);
    }
    if (res.exitCode !== 0) {
      return err(`Serial write failed on ${port}: ${(res.stderr || res.stdout || "unknown error").trim()}`);
    }
    const b64 = (res.stdout || "").trim();
    const rxBuf = b64 ? Buffer.from(b64, "base64") : Buffer.alloc(0);
    const parts = [
      `port: ${port}`,
      `baudrate: ${baudrate}`,
      `bytes_written: ${txBuf.length}`,
      `bytes_read: ${rxBuf.length}`,
    ];
    if (readAfterSec > 0) {
      parts.push(`--- response ---\n${rxBuf.length ? rxBuf.toString("utf8") : "(no response received)"}`);
      if (a.hex_output) {
        parts.push(`--- hex ---\n${formatHexDump(rxBuf)}`);
      }
    }
    return ok(parts.join("\n"));
  }

  return err(`Unsupported serial_ops action: ${action} (expected list, read, or write)`);
}

// ---------- T3 bridge tools (t3_*) ----------
// Same DB contract as gemini-task-bridge: the ACP prompt enqueues a task, the
// model claims it here, works, and completes it here. final_response becomes
// the authoritative answer emitted to T3.
function bridgeDbPath() {
  return (
    process.env.GLMCP_BRIDGE_DB ||
    path.join(os.homedir(), ".t3", "tools", "gemini-task-bridge", "state.db")
  );
}
function openBridgeDb() {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(bridgeDbPath());
  db.exec("PRAGMA busy_timeout = 4000");
  return db;
}
function bridgeEvent(db, taskId, sessionId, type, payload) {
  db.prepare(
    "insert into task_events(task_id, session_id, event_type, payload_json, created_at) values(?,?,?,?,?)",
  ).run(taskId, sessionId, type, JSON.stringify(payload), Date.now() / 1000);
}
function toolT3Claim(a) {
  const taskId = a.task_id;
  if (!taskId) return err("t3_claim_task requires task_id");
  const db = openBridgeDb();
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("select * from tasks where task_id = ? and status = 'queued' and cancel_requested = 0").get(taskId);
    if (!row) {
      db.exec("COMMIT");
      return ok(JSON.stringify({ status: "idle", message: `Task ${taskId} not found, already claimed, or cancelled` }));
    }
    const now = Date.now() / 1000;
    const worker = a.worker_id || "gemini-desktop-1";
    db.prepare("update tasks set status='running', worker_id=?, claimed_at=?, updated_at=? where task_id=?")
      .run(worker, now, now, taskId);
    bridgeEvent(db, taskId, row.session_id, "status", {
      status: "running",
      worker_id: worker,
      message: `Claimed by Gemini Task Mode worker '${worker}'`,
    });
    const hist = db
      .prepare(
        "select task_id, prompt, final_response, summary, status, created_at from tasks where session_id = ? and task_id != ? and status = 'completed' order by created_at asc limit 8",
      )
      .all(row.session_id, taskId);
    db.exec("COMMIT");
    return ok(
      JSON.stringify({
        status: "claimed",
        worker_id: worker,
        task: {
          task_id: row.task_id,
          session_id: row.session_id,
          cwd: row.cwd,
          model_id: row.model_id,
          profile: row.profile,
          prompt: row.prompt,
          session_history: hist,
        },
      }),
    );
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    return err(e.message);
  } finally {
    db.close();
  }
}
function toolT3Report(a) {
  const taskId = a.task_id;
  if (!taskId) return err("t3_report_progress requires task_id");
  const db = openBridgeDb();
  try {
    const row = db.prepare("select session_id, cancel_requested from tasks where task_id = ?").get(taskId);
    if (!row) return err(`task ${taskId} not found`);
    const now = Date.now() / 1000;
    if (a.thought) bridgeEvent(db, taskId, row.session_id, "thought", { text: String(a.thought) });
    if (a.message_chunk) bridgeEvent(db, taskId, row.session_id, "chunk", { text: String(a.message_chunk) });
    if (Array.isArray(a.plan_entries) && a.plan_entries.length)
      bridgeEvent(db, taskId, row.session_id, "plan", { entries: a.plan_entries });
    db.prepare("update tasks set updated_at = ? where task_id = ?").run(now, taskId);
    return ok(JSON.stringify({ ok: true, cancel_requested: Boolean(row.cancel_requested) }));
  } catch (e) {
    return err(e.message);
  } finally {
    db.close();
  }
}
function toolT3Check(a) {
  const taskId = a.task_id;
  if (!taskId) return err("t3_check_messages requires task_id");
  const db = openBridgeDb();
  try {
    const row = db.prepare("select cancel_requested from tasks where task_id = ?").get(taskId);
    if (!row) return err(`task ${taskId} not found`);
    let messages = [];
    try {
      messages = db.prepare("select body from task_messages where task_id = ? and delivered = 0 order by created_at asc").all(taskId);
      db.prepare("update task_messages set delivered = 1 where task_id = ? and delivered = 0").run(taskId);
    } catch {}
    return ok(JSON.stringify({ cancel_requested: Boolean(row.cancel_requested), messages: messages.map((m) => m.body) }));
  } catch (e) {
    return err(e.message);
  } finally {
    db.close();
  }
}
function toolT3Complete(a) {
  const taskId = a.task_id;
  if (!taskId) return err("t3_complete_task requires task_id");
  const db = openBridgeDb();
  try {
    const row = db.prepare("select session_id from tasks where task_id = ?").get(taskId);
    if (!row) return err(`task ${taskId} not found`);
    const now = Date.now() / 1000;
    db.prepare(
      "update tasks set status='completed', final_response=?, summary=?, artifacts_json=?, updated_at=?, completed_at=? where task_id=?",
    ).run(a.final_response || "", a.summary || "", JSON.stringify(a.artifacts || []), now, now, taskId);
    bridgeEvent(db, taskId, row.session_id, "completed", { summary: a.summary || "" });
    return ok(JSON.stringify({ status: "completed", task_id: taskId }));
  } catch (e) {
    return err(e.message);
  } finally {
    db.close();
  }
}
function toolT3Fail(a) {
  const taskId = a.task_id;
  if (!taskId) return err("t3_fail_task requires task_id");
  const db = openBridgeDb();
  try {
    const row = db.prepare("select session_id from tasks where task_id = ?").get(taskId);
    if (!row) return err(`task ${taskId} not found`);
    const now = Date.now() / 1000;
    db.prepare("update tasks set status='failed', error=?, updated_at=?, completed_at=? where task_id=?")
      .run(a.error || "Task failed", now, now, taskId);
    bridgeEvent(db, taskId, row.session_id, "failed", { error: a.error || "Task failed" });
    return ok(JSON.stringify({ status: "failed", task_id: taskId }));
  } catch (e) {
    return err(e.message);
  } finally {
    db.close();
  }
}

TOOLS.push(
  {
    name: "t3_claim_task",
    description: "Claim a specific queued T3 Code task by task_id and return its prompt, cwd and session history.",
    inputSchema: {
      type: "object",
      properties: { task_id: { type: "string" }, worker_id: { type: "string" } },
      required: ["task_id"],
    },
  },
  {
    name: "t3_report_progress",
    description: "Stream a thought, plan entries, or partial answer chunk to the waiting T3 Code thread. Returns cancel_requested.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        thought: { type: "string" },
        message_chunk: { type: "string" },
        plan_entries: { type: "array", items: { type: "object" } },
      },
      required: ["task_id"],
    },
  },
  {
    name: "t3_check_messages",
    description: "Check cancellation and steering messages for an active task.",
    inputSchema: { type: "object", properties: { task_id: { type: "string" } }, required: ["task_id"] },
  },
  {
    name: "t3_complete_task",
    description: "Mark a T3 Code task completed with the final Markdown answer (final_response), one-line summary and artifacts.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        final_response: { type: "string" },
        summary: { type: "string" },
        artifacts: { type: "array", items: { type: "object" } },
      },
      required: ["task_id", "final_response"],
    },
  },
  {
    name: "t3_fail_task",
    description: "Mark a T3 Code task failed with an error explanation.",
    inputSchema: {
      type: "object",
      properties: { task_id: { type: "string" }, error: { type: "string" } },
      required: ["task_id", "error"],
    },
  },
);

async function handle(name, a = {}) {
  try {
    switch (name) {
      case "pwd":
        return toolPwd();
      case "cd":
        return toolCd(a);
      case "ls":
        return toolLs(a);
      case "read_file":
        return toolReadFile(a);
      case "write_file":
        return toolWriteFile(a);
      case "edit_file":
        return toolEditFile(a);
      case "manage_path":
        return toolManagePath(a);
      case "find_files":
        return toolFindFiles(a);
      case "grep_files":
        return await toolGrepFiles(a);
      case "run_command":
        return await toolRunCommand(a);
      case "background_job":
        return toolBackgroundJob(a);
      case "git_ops":
        return await toolGitOps(a);
      case "system_ops":
        return await toolSystemOps(a);
      case "http_request":
        return await toolHttpRequest(a);
      case "windows_bridge":
        return await toolWindowsBridge(a);
      case "read_image":
        return toolReadImage(a);
      case "read_pdf":
        return toolReadPdf(a);
      case "ssh_hosts":
        return await toolSshHosts(a);
      case "ssh_run":
        return await toolSshRun(a);
      case "scp_sync":
        return await toolScpSync(a);
      case "serial_ops":
        return await toolSerialOps(a);
      case "t3_claim_task":
        return toolT3Claim(a);
      case "t3_report_progress":
        return toolT3Report(a);
      case "t3_check_messages":
        return toolT3Check(a);
      case "t3_complete_task":
        return toolT3Complete(a);
      case "t3_fail_task":
        return toolT3Fail(a);
      default:
        return err(`Unknown tool: ${name}`);
    }
  } catch (e) {
    return err(e && e.message ? e.message : String(e));
  }
}

// ---------- JSON-RPC over stdio ----------

if (require.main === module) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("close", cleanupAllJobs);

  rl.on("line", (line) => {
    const s = line.trim();
    if (!s) return;
    let msg;
    try {
      msg = JSON.parse(s);
    } catch {
      return;
    }
    const { id, method, params } = msg;
    if (method === "notifications/initialized" || method === "notifications/cancelled") return;

    (async () => {
      try {
        let result = {};
        if (method === "initialize") {
          result = {
            protocolVersion: (params && params.protocolVersion) || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          };
        } else if (method === "ping") {
          result = {};
        } else if (method === "tools/list") {
          // Descriptions for the original connector's tool names are matched
          // byte-for-byte: the server binds execute dispatch to positively
          // identified tool entries.
          const DESC = {
            pwd: "Return current working directory, allowed root folders, default shell, configured SSH host aliases, active background jobs, and system info.",
            cd: "Change the server's current working directory for subsequent commands and relative paths.",
            ls: "List files and directories at the given path (supports optional recursive tree via max_depth).",
            read_file: "Read a text file with 1-indexed line numbers, optional line range, or tail_lines for reading the end of logs.",
            write_file: "Atomically create, overwrite, or append to a text file inside an allowed root.",
            edit_file: "Safely replace exact text in an existing file (single edit or atomic multi-hunk `edits` array). Refuses ambiguous matches unless `replace_all` is true, and returns a unified diff.",
            manage_path: "Filesystem operations scoped to allowed_roots: stat, mkdir, move, copy, or delete a file/directory.",
            find_files: "Find files or directories matching a filename or path glob (e.g. '*.rs', 'src/**/*.ts'), optionally sorted by most recently modified.",
            grep_files: "Fast content search across files (uses ripgrep if available, else Python fallback). Supports file_glob, regex, case sensitivity, context lines, and files_only mode.",
            run_command: "Run a shell command in the current (or specified) working directory with enriched PATH, partial output on timeout, and head+tail truncation. On Windows defaults to PowerShell (-EncodedCommand) or supports shell='cmd'.",
            background_job: "Start, inspect, list, or stop long-running background shell jobs (builds, test suites, dev servers) without blocking.",
            git_ops: "Run structured Git operations (status, diff, log, show, branch, checkout, switch, pull, fetch, push, add, commit, stash, clone, remote, rev-parse, worktree).",
            ssh_hosts: "List configured SSH host profiles from config.json and ~/.ssh/config, and optionally test connectivity to a specific host.",
            ssh_run: "Execute a command on a remote SSH host (resolves aliases/IPs from config.json ssh_hosts and ~/.ssh/config). Set powershell=true for zero-escaping Windows PowerShell via -EncodedCommand.",
            scp_sync: "Copy a file or directory to or from a remote SSH host (supports direction='push'|'pull', config.json ssh_hosts profiles, and optional rsync mode).",
          };
          result = { tools: TOOLS.map((t) => (DESC[t.name] ? { ...t, description: DESC[t.name] } : t)) };
        } else if (method === "tools/call") {
          result = await handle(params && params.name, (params && params.arguments) || {});
        } else if (id !== undefined) {
          process.stdout.write(
            JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } }) + "\n",
          );
          return;
        }
        if (id !== undefined) {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
        }
      } catch (e) {
        if (id !== undefined) {
          process.stdout.write(
            JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: e.message || String(e) } }) + "\n",
          );
        }
      }
    })();
  });
}

module.exports = {
  TOOLS,
  extractPdfDocument,
  parseSshConfig,
  loadSshProfiles,
  buildSshRunArgs,
  buildScpSyncArgs,
};

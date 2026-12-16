#!/usr/bin/env node
// Self-test harness for servers/local.js (P0 + P1 + P2 21-tool surface) and lib/mcp.js + lib/tools.js.
// Spawns servers/local.js over stdio, exercises every P0 + P1 + P2 tool in a temp sandbox,
// prints PASS/FAIL/SKIP per check, and exits non-zero on any failure.

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawn } = require("node:child_process");
const McpStdio = require("../lib/mcp");
const { ToolHost } = require("../lib/tools");
const localServer = require("./local");

const SERVER_PATH = path.join(__dirname, "local.js");
const EXPECTED_TOOLS = [
  "pwd",
  "cd",
  "ls",
  "read_file",
  "write_file",
  "edit_file",
  "manage_path",
  "find_files",
  "grep_files",
  "run_command",
  "background_job",
  "git_ops",
  "system_ops",
  "http_request",
  "windows_bridge",
  "read_image",
  "read_pdf",
  "ssh_hosts",
  "ssh_run",
  "scp_sync",
  "serial_ops",
  "t3_claim_task",
  "t3_report_progress",
  "t3_check_messages",
  "t3_complete_task",
  "t3_fail_task",
];

class TestMcpClient {
  constructor(env = {}) {
    this.child = spawn(process.execPath, [SERVER_PATH], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    this.buf = "";
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";

    this.child.stdout.on("data", (d) => {
      this.buf += d.toString("utf8");
      let idx;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, reject, timer } = this.pending.get(msg.id);
          clearTimeout(timer);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      }
    });

    this.child.stderr.on("data", (d) => {
      this.stderr += d.toString("utf8");
    });
  }

  request(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async callTool(name, args = {}) {
    const res = await this.request("tools/call", { name, arguments: args });
    const text = (res.content || []).map((c) => c.text || "").join("\n");
    return { isError: Boolean(res.isError), text, raw: res };
  }

  close() {
    try {
      this.child.stdin.end();
      this.child.kill();
    } catch {}
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-selftest-"));
  const client = new TestMcpClient({ GLMCP_ROOT: tmpRoot });
  const results = [];

  async function check(name, fn) {
    try {
      await fn();
      results.push({ name, status: "PASS" });
      console.log(`PASS  ${name}`);
    } catch (e) {
      results.push({ name, status: "FAIL", error: e.message || String(e) });
      console.log(`FAIL  ${name}: ${e.message || e}`);
    }
  }

  function skip(name, reason) {
    results.push({ name, status: "SKIP", reason });
    console.log(`SKIP  ${name}: ${reason}`);
  }

  try {
    // 1. Initialize & tools/list
    await check("initialize + tools/list (26 tools with schemas)", async () => {
      const init = await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "selftest", version: "1.0.0" },
      });
      assert.ok(init.capabilities && init.capabilities.tools, "capabilities.tools missing");
      client.notify("notifications/initialized");

      const list = await client.request("tools/list", {});
      assert.ok(Array.isArray(list.tools), "tools must be array");
      const names = list.tools.map((t) => t.name);
      assert.equal(names.length, EXPECTED_TOOLS.length, `expected ${EXPECTED_TOOLS.length} tools, got ${names.length}: ${names.join(", ")}`);
      for (const expected of EXPECTED_TOOLS) {
        const tool = list.tools.find((t) => t.name === expected);
        assert.ok(tool, `missing tool: ${expected}`);
        assert.ok(tool.description && tool.description.length > 0, `missing description on ${expected}`);
        assert.equal(tool.inputSchema.type, "object", `invalid inputSchema.type on ${expected}`);
      }
      // Check action enums
      const byName = Object.fromEntries(list.tools.map((t) => [t.name, t]));
      for (const act of ["stat", "mkdir", "move", "copy", "delete"]) {
        assert.ok(byName.manage_path.inputSchema.properties.action.enum.includes(act), `manage_path missing enum ${act}`);
      }
      for (const act of ["start", "list", "output", "stop"]) {
        assert.ok(byName.background_job.inputSchema.properties.action.enum.includes(act), `background_job missing enum ${act}`);
      }
      for (const act of ["status", "diff", "log", "show", "add", "commit", "branch", "checkout", "switch", "rev-parse", "stash"]) {
        assert.ok(byName.git_ops.inputSchema.properties.action.enum.includes(act), `git_ops missing enum ${act}`);
      }
      for (const act of ["info", "ports", "processes", "kill"]) {
        assert.ok(byName.system_ops.inputSchema.properties.action.enum.includes(act), `system_ops missing enum ${act}`);
      }
      for (const act of ["clipboard_get", "clipboard_set", "notify", "open"]) {
        assert.ok(byName.windows_bridge.inputSchema.properties.action.enum.includes(act), `windows_bridge missing enum ${act}`);
      }
      for (const dir of ["push", "pull"]) {
        assert.ok(byName.scp_sync.inputSchema.properties.direction.enum.includes(dir), `scp_sync missing enum ${dir}`);
      }
      for (const act of ["list", "read", "write"]) {
        assert.ok(byName.serial_ops.inputSchema.properties.action.enum.includes(act), `serial_ops missing enum ${act}`);
      }
    });

    // 2. pwd & sandbox escape guard
    await check("pwd reports cwd, allowed_roots, shells, active jobs", async () => {
      const r = await client.callTool("pwd");
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("cwd:"), "missing cwd");
      assert.ok(r.text.includes("allowed_roots:"), "missing allowed_roots");
      assert.ok(r.text.includes("shells:"), "missing shells");
      assert.ok(r.text.includes("active_background_jobs:"), "missing active_background_jobs");
      assert.ok(r.text.toLowerCase().includes(tmpRoot.toLowerCase()), "tmpRoot not listed");
    });

    await check("sandbox rejects path outside allowed roots", async () => {
      const outside = path.dirname(tmpRoot);
      const r = await client.callTool("ls", { path: outside });
      assert.equal(r.isError, true, "expected sandbox error");
      assert.ok(/outside allowed roots/i.test(r.text), `unexpected error text: ${r.text}`);
    });

    // 3. cd & ls
    await check("cd + ls (recursive tree & hidden files)", async () => {
      const workDir = path.join(tmpRoot, "work");
      let r = await client.callTool("manage_path", { action: "mkdir", path: workDir });
      assert.equal(r.isError, false, r.text);

      r = await client.callTool("cd", { path: workDir });
      assert.equal(r.isError, false, r.text);

      r = await client.callTool("pwd");
      assert.ok(r.text.toLowerCase().includes(workDir.toLowerCase()), "cwd did not update");

      await client.callTool("write_file", { path: ".hidden.txt", content: "secret\n" });
      await client.callTool("write_file", { path: "sub/nested.txt", content: "nested\n" });

      r = await client.callTool("ls", { max_depth: 2, show_hidden: false });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("nested.txt"), "nested.txt missing in max_depth=2");
      assert.ok(!r.text.includes(".hidden.txt"), ".hidden.txt should be hidden");

      r = await client.callTool("ls", { show_hidden: true });
      assert.ok(r.text.includes(".hidden.txt"), ".hidden.txt should appear with show_hidden=true");
    });

    // 4. write_file (create, overwrite=false refusal, append, CRLF preservation)
    await check("write_file (create, overwrite=false, append, CRLF preservation)", async () => {
      let r = await client.callTool("write_file", {
        path: "notes.txt",
        content: "line1\r\nline2\r\nline3\r\n",
      });
      assert.equal(r.isError, false, r.text);

      r = await client.callTool("write_file", {
        path: "notes.txt",
        content: "nope",
        overwrite: false,
      });
      assert.equal(r.isError, true, "overwrite=false should fail on existing file");

      r = await client.callTool("write_file", {
        path: "notes.txt",
        content: "line4\nline5\n",
        append: true,
      });
      assert.equal(r.isError, false, r.text);

      const raw = fs.readFileSync(path.join(tmpRoot, "work", "notes.txt"), "utf8");
      assert.equal(raw, "line1\r\nline2\r\nline3\r\nline4\r\nline5\r\n", "CRLF style should be preserved on append");
    });

    // 5. read_file (range + tail_lines)
    await check("read_file (line range + tail_lines)", async () => {
      let r = await client.callTool("read_file", { path: "notes.txt", start_line: 2, end_line: 4 });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("2: line2") && r.text.includes("4: line4"), r.text);
      assert.ok(!r.text.includes("1: line1") && !r.text.includes("5: line5"), r.text);

      r = await client.callTool("read_file", { path: "notes.txt", tail_lines: 2 });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("4: line4") && r.text.includes("5: line5"), r.text);
      assert.ok(!r.text.includes("3: line3"), r.text);
    });

    // 6. edit_file (single + multi-hunk + ambiguous refusal + CRLF preservation)
    await check("edit_file (single, multi-hunk, ambiguous refusal, CRLF)", async () => {
      await client.callTool("write_file", {
        path: "code.js",
        content: "const a = 1;\r\nconst b = 2;\r\nconst dup = 'x';\r\nconst dup = 'x';\r\n",
      });

      // Single edit
      let r = await client.callTool("edit_file", {
        path: "code.js",
        old_text: "const a = 1;",
        new_text: "const a = 10;",
      });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("1 replacement(s)"), r.text);

      // Ambiguous refusal (must fail and not modify file)
      r = await client.callTool("edit_file", {
        path: "code.js",
        old_text: "const dup = 'x';",
        new_text: "const dup = 'y';",
      });
      assert.equal(r.isError, true, "ambiguous edit should fail");
      assert.ok(/matched 2 times/i.test(r.text), r.text);

      // Atomic multi-hunk edit (using LF in input against CRLF file)
      r = await client.callTool("edit_file", {
        path: "code.js",
        edits: [
          { old_text: "const a = 10;\nconst b = 2;", new_text: "const a = 100;\nconst b = 200;" },
          { old_text: "const dup = 'x';", new_text: "const dup = 'z';", replace_all: true },
        ],
      });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("3 replacement(s)"), r.text);

      const raw = fs.readFileSync(path.join(tmpRoot, "work", "code.js"), "utf8");
      assert.equal(raw, "const a = 100;\r\nconst b = 200;\r\nconst dup = 'z';\r\nconst dup = 'z';\r\n");
    });

    // 7. manage_path (mkdir, copy, move, stat, delete)
    await check("manage_path (mkdir, copy, move, stat, delete)", async () => {
      let r = await client.callTool("manage_path", { action: "mkdir", path: "mp/dirA" });
      assert.equal(r.isError, false, r.text);

      await client.callTool("write_file", { path: "mp/dirA/hello.txt", content: "hi\n" });

      r = await client.callTool("manage_path", { action: "copy", path: "mp/dirA/hello.txt", destination: "mp/dirB/copied.txt" });
      assert.equal(r.isError, false, r.text);

      r = await client.callTool("manage_path", { action: "move", path: "mp/dirB/copied.txt", destination: "mp/dirB/moved.txt" });
      assert.equal(r.isError, false, r.text);

      r = await client.callTool("manage_path", { action: "stat", path: "mp/dirB/moved.txt" });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("type: file"), r.text);

      // Non-empty directory delete without recursive should fail
      r = await client.callTool("manage_path", { action: "delete", path: "mp/dirB", recursive: false });
      assert.equal(r.isError, true, "non-empty dir delete without recursive should fail");

      // Recursive delete should succeed
      r = await client.callTool("manage_path", { action: "delete", path: "mp", recursive: true });
      assert.equal(r.isError, false, r.text);

      r = await client.callTool("manage_path", { action: "stat", path: "mp" });
      assert.ok(r.text.includes("Does not exist"), r.text);
    });

    // 8. find_files
    await check("find_files (glob, path glob, sort_by mtime, entry_type)", async () => {
      await client.callTool("write_file", { path: "src/app/index.ts", content: "export const x = 1;\n" });
      await sleep(30);
      await client.callTool("write_file", { path: "src/utils/helper.ts", content: "export const y = 2;\n" });

      let r = await client.callTool("find_files", { pattern: "src/**/*.ts", sort_by: "mtime" });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("index.ts") && r.text.includes("helper.ts"), r.text);
      assert.ok(r.text.indexOf("helper.ts") < r.text.indexOf("index.ts"), "mtime sort should put newer helper.ts first");

      r = await client.callTool("find_files", { pattern: "utils", entry_type: "dir" });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("utils"), r.text);
    });

    // 9. grep_files (regex + context + file_glob + files_only)
    await check("grep_files (regex + context_lines + file_glob + files_only)", async () => {
      await client.callTool("write_file", {
        path: "src/search.txt",
        content: "alpha\nbeta_123\ngamma\ndelta_456\nepsilon\n",
      });

      let r = await client.callTool("grep_files", {
        query: "beta_\\d+",
        is_regex: true,
        context_lines: 1,
        file_glob: "*.txt",
      });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("alpha") && r.text.includes("beta_123") && r.text.includes("gamma"), r.text);

      r = await client.callTool("grep_files", {
        query: "delta_456",
        files_only: true,
      });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("search.txt"), r.text);
    });

    // 10. grep_files Node fallback (GLMCP_NO_RG=1)
    await check("grep_files Node fallback (without rg)", async () => {
      const noRgClient = new TestMcpClient({ GLMCP_ROOT: tmpRoot, GLMCP_NO_RG: "1" });
      try {
        await noRgClient.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
        noRgClient.notify("notifications/initialized");
        const r = await noRgClient.callTool("grep_files", {
          path: path.join(tmpRoot, "work", "src"),
          query: "beta_\\d+",
          is_regex: true,
          context_lines: 1,
          file_glob: "*.txt",
        });
        assert.equal(r.isError, false, r.text);
        assert.ok(r.text.includes("alpha") && r.text.includes("beta_123") && r.text.includes("gamma"), r.text);
      } finally {
        noRgClient.close();
      }
    });

    // 11. run_command (exit code + stdout + stderr + env + powershell on Windows)
    await check("run_command (exit code, stdout, stderr, env)", async () => {
      let r = await client.callTool("run_command", {
        command: `${JSON.stringify(process.execPath)} -e "console.log('out:' + process.env.TEST_VAR); console.error('err:boom'); process.exit(3);"`,
        shell: process.platform === "win32" ? "cmd" : "sh",
        env: { TEST_VAR: "ok42" },
      });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("exit_code: 3"), r.text);
      assert.ok(r.text.includes("out:ok42"), r.text);
      assert.ok(r.text.includes("err:boom"), r.text);

      if (process.platform === "win32") {
        r = await client.callTool("run_command", {
          command: 'Write-Output ("ps:" + $env:TEST_PS)',
          shell: "powershell",
          env: { TEST_PS: "utf8-ok" },
        });
        assert.equal(r.isError, false, r.text);
        assert.ok(r.text.includes("exit_code: 0"), r.text);
        assert.ok(r.text.includes("ps:utf8-ok"), r.text);
      }
    });

    // 12. background_job (start, list, output, stop)
    await check("background_job (start, list, output, stop)", async () => {
      const script = `${JSON.stringify(process.execPath)} -e "let i=0; setInterval(()=>{ console.log('tick-' + (++i)); }, 100);"`;
      let r = await client.callTool("background_job", { action: "start", command: script });
      assert.equal(r.isError, false, r.text);
      const m = /job-[0-9a-f]+/.exec(r.text);
      assert.ok(m, `could not parse job_id from: ${r.text}`);
      const jobId = m[0];

      await sleep(350);

      r = await client.callTool("background_job", { action: "list" });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes(jobId), r.text);

      r = await client.callTool("background_job", { action: "output", job_id: jobId, tail_lines: 5 });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("tick-"), `expected tick output, got:\n${r.text}`);

      r = await client.callTool("background_job", { action: "stop", job_id: jobId });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("Stopped"), r.text);
    });

    // 13. git_ops (init temp repo, status, add, commit, log, rev-parse)
    await check("git_ops (init temp repo, status, add, commit, log)", async () => {
      const repoDir = path.join(tmpRoot, "repo");
      await client.callTool("manage_path", { action: "mkdir", path: repoDir });

      // Init repo and configure identity via run_command
      let r = await client.callTool("run_command", {
        cwd: repoDir,
        command: 'git init && git config user.name "Selftest" && git config user.email "selftest@example.com"',
      });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("exit_code: 0"), r.text);

      await client.callTool("write_file", { path: path.join(repoDir, "README.md"), content: "# Test Repo\n" });

      r = await client.callTool("git_ops", { action: "status", args: ["--short"], path: repoDir });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("README.md"), r.text);

      r = await client.callTool("git_ops", { action: "add", args: ["README.md"], path: repoDir });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("exit_code: 0"), r.text);

      r = await client.callTool("git_ops", { action: "commit", args: ["-m", "Initial commit"], path: repoDir });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("exit_code: 0"), r.text);

      r = await client.callTool("git_ops", { action: "log", args: ["--oneline", "-n", "1"], path: repoDir });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("Initial commit"), r.text);

      // Unsupported destructive action rejected
      r = await client.callTool("git_ops", { action: "reset", args: ["--hard"], path: repoDir });
      assert.equal(r.isError, true, "reset should be rejected by git_ops");
    });

    // 14. system_ops (info, ports, processes with limit, kill PID <= 4 guard)
    await check("system_ops (info, ports, processes with limit, kill guard)", async () => {
      let r = await client.callTool("system_ops", { action: "info" });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("cpu_count:"), r.text);
      assert.ok(r.text.includes("memory:"), r.text);
      assert.ok(r.text.includes("uptime:"), r.text);
      if (process.platform === "win32") {
        assert.ok(r.text.includes("disks:"), r.text);
      }

      r = await client.callTool("system_ops", { action: "ports" });
      assert.equal(r.isError, false, r.text);
      assert.ok(/Listening ports|No listening/i.test(r.text), r.text);

      r = await client.callTool("system_ops", { action: "processes", sort_by: "memory", limit: 5 });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("PID") && r.text.includes("NAME") && r.text.includes("CPU%") && r.text.includes("WS"), r.text);
      assert.ok(r.text.includes("showing 5/"), r.text);

      // Kill guard on PID <= 4
      r = await client.callTool("system_ops", { action: "kill", pid: 4 });
      assert.equal(r.isError, true, "expected PID <= 4 refusal");
      assert.ok(/PID <= 4|protected/i.test(r.text), r.text);
    });

    // 15. http_request (local HTTP server: status, JSON body, header echo, query params, timeout)
    await check("http_request (status, JSON body, header echo, timeout)", async () => {
      const server = http.createServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/echo") {
          const chunks = [];
          req.on("data", (d) => chunks.push(d));
          req.on("end", () => {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            let parsed = null;
            try {
              parsed = rawBody ? JSON.parse(rawBody) : null;
            } catch {}
            res.writeHead(200, {
              "Content-Type": "application/json",
              "X-Echo-Header": String(req.headers["x-custom-test"] || ""),
            });
            res.end(
              JSON.stringify({
                method: req.method,
                q: u.searchParams.get("q"),
                echoHeader: req.headers["x-custom-test"] || null,
                receivedJson: parsed,
              }),
            );
          });
          return;
        }
        if (u.pathname === "/slow") {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { "Content-Type": "text/plain" });
              res.end("too late");
            }
          }, 3000);
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });

      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      try {
        // Also verify system_ops ports finds our local server port
        const portCheck = await client.callTool("system_ops", { action: "ports", port });
        assert.equal(portCheck.isError, false, portCheck.text);
        assert.ok(portCheck.text.includes(String(port)), `expected port ${port} in:\n${portCheck.text}`);

        const r = await client.callTool("http_request", {
          url: `http://127.0.0.1:${port}/echo`,
          method: "POST",
          headers: { "X-Custom-Test": "hello-p1" },
          params: { q: "selftest" },
          json_body: { ok: true, count: 42 },
          timeout_sec: 10,
        });
        assert.equal(r.isError, false, r.text);
        assert.ok(r.text.includes("status: 200"), r.text);
        assert.ok(r.text.includes("application/json"), r.text);
        assert.ok(r.text.includes("elapsed_ms:"), r.text);
        assert.ok(r.text.includes("x-echo-header: hello-p1"), r.text);
        assert.ok(r.text.includes('"q":"selftest"') || r.text.includes('"q": "selftest"'), r.text);
        assert.ok(r.text.includes('"count":42') || r.text.includes('"count": 42'), r.text);

        // Timeout handling
        const t = await client.callTool("http_request", {
          url: `http://127.0.0.1:${port}/slow`,
          timeout_sec: 1,
        });
        assert.equal(t.isError, true, "expected timeout error");
        assert.ok(/timed out/i.test(t.text), t.text);
      } finally {
        server.closeAllConnections && server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    });

    // 16. windows_bridge (clipboard roundtrip, open nonexistent refused, notify)
    await check("windows_bridge (clipboard roundtrip, open refusal, notify)", async () => {
      if (process.platform !== "win32") {
        return;
      }
      // Preserve existing clipboard content
      const orig = await client.callTool("windows_bridge", { action: "clipboard_get" });
      const origText = orig.isError ? null : orig.text;
      const probe = `glmcp-p1-clipboard-${Date.now()}`;
      try {
        let r = await client.callTool("windows_bridge", { action: "clipboard_set", text: probe });
        assert.equal(r.isError, false, r.text);

        r = await client.callTool("windows_bridge", { action: "clipboard_get" });
        assert.equal(r.isError, false, r.text);
        assert.equal(r.text, probe, `clipboard mismatch: got ${JSON.stringify(r.text)}`);
      } finally {
        if (origText !== null) {
          await client.callTool("windows_bridge", { action: "clipboard_set", text: origText });
        }
      }

      // Open nonexistent path must be refused
      let r = await client.callTool("windows_bridge", {
        action: "open",
        target: path.join(tmpRoot, "does-not-exist-file.txt"),
      });
      assert.equal(r.isError, true, "expected open refusal for nonexistent path");
      assert.ok(/does not exist/i.test(r.text), r.text);

      // Notify must either succeed or return a clear degraded message
      r = await client.callTool("windows_bridge", {
        action: "notify",
        title: "gemini-local-mcp selftest",
        text: "P1 notify check",
      });
      assert.equal(r.isError, false, r.text);
      assert.ok(/Notification (sent|degraded)/i.test(r.text), r.text);
    });

    // 17. read_image (valid PNG -> image block, oversized -> text fallback, non-image -> error)
    await check("read_image (PNG image block, max_bytes fallback, non-image error)", async () => {
      // Valid 1x1 transparent PNG
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        "base64",
      );
      const pngPath = path.join(tmpRoot, "work", "tiny.png");
      fs.writeFileSync(pngPath, tinyPng);

      let r = await client.callTool("read_image", { path: pngPath });
      assert.equal(r.isError, false, r.text);
      assert.ok(Array.isArray(r.raw.content) && r.raw.content.length > 0, "empty content");
      const imgBlock = r.raw.content.find((b) => b.type === "image");
      assert.ok(imgBlock, `expected image content block, got: ${JSON.stringify(r.raw.content)}`);
      assert.equal(imgBlock.mimeType, "image/png");
      assert.equal(imgBlock.data, tinyPng.toString("base64"));

      // Oversized fallback via max_bytes
      r = await client.callTool("read_image", { path: pngPath, max_bytes: 10 });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("Image not inlined"), r.text);
      assert.ok(r.text.includes("1x1"), r.text);

      // Non-image file must return error
      const txtPath = path.join(tmpRoot, "work", "not-an-image.png");
      fs.writeFileSync(txtPath, "this is plain text, not a png\n", "utf8");
      r = await client.callTool("read_image", { path: txtPath });
      assert.equal(r.isError, true, "expected error on non-image file");
      assert.ok(/Not a supported image/i.test(r.text), r.text);
    });

    // 18. lib/mcp.js callToolRaw + lib/tools.js executeMcp image passthrough
    await check("lib/mcp.js + lib/tools.js image passthrough preserves contracts", async () => {
      const pngPath = path.join(tmpRoot, "work", "tiny.png");
      const mcp = new McpStdio(process.execPath, [SERVER_PATH], { GLMCP_ROOT: tmpRoot });
      try {
        await mcp.connect();
        const raw = await mcp.callToolRaw("read_image", { path: pngPath });
        assert.equal(raw.isError, false);
        assert.equal(raw.content[0].type, "image");
        assert.equal(raw.content[0].mimeType, "image/png");

        const asText = await mcp.callTool("read_image", { path: pngPath });
        assert.equal(asText, "[image]");
      } finally {
        mcp.close();
      }

      const host = new ToolHost(() => {});
      host.servers["local-dev-mcp"].env = { GLMCP_ROOT: tmpRoot };
      try {
        const imgResBuf = await host.executeMcp(
          JSON.stringify({ server: "local-dev-mcp", tool: "read_image", arguments: { path: pngPath } }),
        );
        const imgResStr = imgResBuf.toString("utf8");
        assert.ok(imgResStr.includes("image/png"), "missing mimeType in executeMcp result");
        assert.ok(imgResStr.includes("Returned 1 image block(s)"), "missing text note in executeMcp result");
        assert.ok(imgResStr.includes("images"), "missing images field in executeMcp result");

        const txtResBuf = await host.executeMcp(JSON.stringify({ server: "local", tool: "pwd", arguments: {} }));
        const txtResStr = txtResBuf.toString("utf8");
        assert.ok(txtResStr.includes("allowed_roots:"), "existing text contract broken");
      } finally {
        host.closeAll();
      }
    });

    // 19. read_pdf (minimal uncompressed PDF, FlateDecode PDF, metadata_only, query, unsupported filter, non-PDF error)
    await check("read_pdf (extraction, FlateDecode, page count, metadata_only, query, errors)", async () => {
      function buildMinimalPdf({ contentStream, compress = false, extraFilter = null, info = null }) {
        const objects = [];
        objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
        objects.push("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");
        objects.push("3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n");
        const rawStream = Buffer.from(contentStream, "latin1");
        const dataBuf = compress ? zlib.deflateSync(rawStream) : rawStream;
        const filterPart = extraFilter
          ? ` /Filter /${extraFilter}`
          : compress
            ? " /Filter /FlateDecode"
            : "";
        objects.push(
          Buffer.concat([
            Buffer.from(`4 0 obj\n<< /Length ${dataBuf.length}${filterPart} >>\nstream\n`, "latin1"),
            dataBuf,
            Buffer.from("\nendstream\nendobj\n", "latin1"),
          ]),
        );
        let infoRef = "";
        if (info) {
          const pairs = Object.entries(info)
            .map(([k, v]) => `/${k} (${v})`)
            .join(" ");
          objects.push(`5 0 obj\n<< ${pairs} >>\nendobj\n`);
          infoRef = " /Info 5 0 R";
        }
        const chunks = [Buffer.from("%PDF-1.4\n", "latin1")];
        const offsets = [0];
        let offset = chunks[0].length;
        for (const obj of objects) {
          offsets.push(offset);
          const b = Buffer.isBuffer(obj) ? obj : Buffer.from(obj, "latin1");
          chunks.push(b);
          offset += b.length;
        }
        const xrefOffset = offset;
        let xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
        for (let i = 1; i < offsets.length; i++) {
          xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
        }
        const trailer = `trailer\n<< /Size ${offsets.length} /Root 1 0 R${infoRef} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
        chunks.push(Buffer.from(xref + trailer, "latin1"));
        return Buffer.concat(chunks);
      }

      // Uncompressed PDF with Info metadata
      const pdfPath = path.join(tmpRoot, "work", "hello.pdf");
      const pdfBuf = buildMinimalPdf({
        contentStream: "BT /F1 12 Tf 72 720 Td (Hello PDF) Tj 0 -16 Td (Second line) Tj ET",
        info: {
          Title: "Selftest PDF",
          Author: "Gemini Worker",
          Producer: "PlainNodeTest",
          CreationDate: "D:20261209120000Z",
        },
      });
      fs.writeFileSync(pdfPath, pdfBuf);

      let r = await client.callTool("read_pdf", { path: pdfPath });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("pages: 1"), r.text);
      assert.ok(/page_char_counts:\s*p1=\d+/.test(r.text), r.text);
      assert.ok(r.text.includes("Hello PDF"), r.text);
      assert.ok(r.text.includes("Second line"), r.text);

      // metadata_only
      r = await client.callTool("read_pdf", { path: pdfPath, metadata_only: true });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("pages: 1"), r.text);
      assert.ok(r.text.includes("Title: Selftest PDF"), r.text);
      assert.ok(r.text.includes("Author: Gemini Worker"), r.text);
      assert.ok(r.text.includes("Producer: PlainNodeTest"), r.text);

      // query hit
      r = await client.callTool("read_pdf", { path: pdfPath, query: "Hello" });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("matches: 1"), r.text);
      assert.ok(r.text.includes("Page 1:"), r.text);
      assert.ok(r.text.includes("Hello PDF"), r.text);

      // FlateDecode + hex string + TJ array
      const flatePath = path.join(tmpRoot, "work", "flate.pdf");
      fs.writeFileSync(
        flatePath,
        buildMinimalPdf({
          contentStream: "BT [<466C617465> -200 (Decoded)] TJ ET",
          compress: true,
        }),
      );
      r = await client.callTool("read_pdf", { path: flatePath });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("Flate Decoded"), r.text);

      // Unsupported filter must return clear error naming the filter
      const jbigPath = path.join(tmpRoot, "work", "jbig2.pdf");
      fs.writeFileSync(
        jbigPath,
        buildMinimalPdf({
          contentStream: "dummy",
          extraFilter: "JBIG2Decode",
        }),
      );
      r = await client.callTool("read_pdf", { path: jbigPath });
      assert.equal(r.isError, true, "expected error for unsupported filter");
      assert.ok(r.text.includes("JBIG2Decode"), r.text);

      // Non-PDF file must return error
      const notPdfPath = path.join(tmpRoot, "work", "fake.pdf");
      fs.writeFileSync(notPdfPath, "not actually a pdf file\n", "utf8");
      r = await client.callTool("read_pdf", { path: notPdfPath });
      assert.equal(r.isError, true, "expected error for non-PDF");
      assert.ok(/%PDF-/.test(r.text), r.text);
    });

    // 20. ssh_hosts (temp HOME ~/.ssh/config + app config parsing, nonexistent test_host clean failure)
    await check("ssh_hosts (temp ~/.ssh/config + app config parsing, nonexistent test_host)", async () => {
      const fakeHome = path.join(tmpRoot, "fake-home");
      fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
      fs.mkdirSync(path.join(fakeHome, ".gemini", "config"), { recursive: true });

      fs.writeFileSync(
        path.join(fakeHome, ".ssh", "config"),
        [
          "# comment",
          "Host testbox",
          "  HostName 192.0.2.10",
          "  User alice",
          "  Port 2222",
          "  IdentityFile ~/.ssh/id_test",
          "",
          "Host *",
          "  ServerAliveInterval 60",
        ].join("\n"),
        "utf8",
      );

      fs.writeFileSync(
        path.join(fakeHome, ".gemini", "config", "local_mcp_config.json"),
        JSON.stringify({
          ssh_hosts: {
            appbox: { hostname: "198.51.100.20", user: "bob", port: 2200, shell: "powershell" },
          },
        }),
        "utf8",
      );

      const sshClient = new TestMcpClient({ GLMCP_ROOT: tmpRoot, GLMCP_HOME: fakeHome });
      try {
        await sshClient.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
        let r = await sshClient.callTool("ssh_hosts", {});
        assert.equal(r.isError, false, r.text);
        assert.ok(r.text.includes("testbox"), r.text);
        assert.ok(r.text.includes("192.0.2.10"), r.text);
        assert.ok(r.text.includes("alice"), r.text);
        assert.ok(r.text.includes("2222"), r.text);
        assert.ok(r.text.includes("appbox"), r.text);
        assert.ok(r.text.includes("198.51.100.20"), r.text);

        // test_host on nonexistent alias must fail cleanly and be bounded in time
        const t0 = Date.now();
        r = await sshClient.callTool("ssh_hosts", { test_host: "nonexistent-selftest-host.invalid" });
        const elapsedMs = Date.now() - t0;
        assert.equal(r.isError, true, `expected failure for nonexistent host, got: ${r.text}`);
        assert.ok(r.text.includes("reachable: false"), r.text);
        assert.ok(/latency_ms:\s*\d+/.test(r.text), r.text);
        assert.ok(elapsedMs < 15000, `ssh_hosts test_host took too long: ${elapsedMs}ms`);
      } finally {
        sshClient.close();
      }
    });

    // 21. ssh_run (argument construction + nonexistent host clean failure within timeout)
    await check("ssh_run (arg construction + powershell wrap + nonexistent host failure)", async () => {
      const profiles = localServer.parseSshConfig(
        "Host mybox\n  HostName 192.0.2.55\n  User dev\n  Port 2222\n  IdentityFile ~/.ssh/id_ed25519\n",
      );
      const plain = localServer.buildSshRunArgs(
        { host: "mybox", command: "uname -a", timeout_sec: 15 },
        profiles,
      );
      assert.ok(plain.args.includes("BatchMode=yes"), JSON.stringify(plain.args));
      assert.ok(plain.args.includes("StrictHostKeyChecking=accept-new"), JSON.stringify(plain.args));
      assert.ok(plain.args.includes("-p") && plain.args.includes("2222"), JSON.stringify(plain.args));
      assert.ok(plain.args.includes("-i"), JSON.stringify(plain.args));
      assert.equal(plain.args[plain.args.length - 2], "dev@192.0.2.55");
      assert.equal(plain.args[plain.args.length - 1], "uname -a");

      const ps = localServer.buildSshRunArgs(
        { host: "mybox", command: 'Write-Output "hi"', powershell: true, user: "override" },
        profiles,
      );
      assert.equal(ps.args[ps.args.length - 2], "override@192.0.2.55");
      assert.ok(
        ps.args[ps.args.length - 1].startsWith("powershell -NoProfile -Command "),
        ps.args[ps.args.length - 1],
      );
      assert.ok(ps.args[ps.args.length - 1].includes('\\"hi\\"'), ps.args[ps.args.length - 1]);

      const t0 = Date.now();
      const r = await client.callTool("ssh_run", {
        host: "nonexistent-selftest-host.invalid",
        command: "echo hi",
        timeout_sec: 5,
      });
      const elapsedMs = Date.now() - t0;
      assert.equal(r.isError, true, `expected failure for nonexistent host, got: ${r.text}`);
      assert.ok(/exit_code:/.test(r.text), r.text);
      assert.ok(elapsedMs < 12000, `ssh_run took too long: ${elapsedMs}ms`);
    });

    // 22. scp_sync (push/pull arg construction + rsync fallback note + sandbox rejection)
    await check("scp_sync (push/pull arg construction, rsync fallback, sandbox rejection)", async () => {
      const profiles = localServer.parseSshConfig(
        "Host mybox\n  HostName 192.0.2.55\n  User dev\n  Port 2222\n",
      );
      const localFile = path.join(tmpRoot, "work", "sample.txt");

      const pushSpec = localServer.buildScpSyncArgs(
        { local_path: localFile, host: "mybox", remote_path: "/tmp/sample.txt", direction: "push" },
        profiles,
        { absLocal: localFile, rsyncBin: null },
      );
      assert.equal(pushSpec.tool, "scp");
      assert.ok(pushSpec.args.includes("-r"), JSON.stringify(pushSpec.args));
      assert.ok(pushSpec.args.includes("-P") && pushSpec.args.includes("2222"), JSON.stringify(pushSpec.args));
      assert.equal(pushSpec.args[pushSpec.args.length - 2], localFile);
      assert.equal(pushSpec.args[pushSpec.args.length - 1], "dev@192.0.2.55:/tmp/sample.txt");

      const pullSpec = localServer.buildScpSyncArgs(
        { local_path: localFile, host: "mybox", remote_path: "/tmp/sample.txt", direction: "pull", use_rsync: true },
        profiles,
        { absLocal: localFile, rsyncBin: null },
      );
      assert.equal(pullSpec.tool, "scp");
      assert.ok(pullSpec.fallbackNote && /rsync/i.test(pullSpec.fallbackNote), "expected rsync fallback note");
      assert.equal(pullSpec.args[pullSpec.args.length - 2], "dev@192.0.2.55:/tmp/sample.txt");
      assert.equal(pullSpec.args[pullSpec.args.length - 1], localFile);

      // Sandbox rejection for local_path outside allowed roots
      const outsidePath = path.join(path.dirname(tmpRoot), "escape.txt");
      const r = await client.callTool("scp_sync", {
        local_path: outsidePath,
        host: "mybox",
        remote_path: "/tmp/escape.txt",
        direction: "push",
      });
      assert.equal(r.isError, true, "expected sandbox rejection on scp_sync");
      assert.ok(/outside allowed roots/i.test(r.text), r.text);
    });

    // 23. serial_ops (list returns string without throwing; skip read/write when no port exists)
    let detectedComPort = null;
    await check("serial_ops list (returns port list or no ports without throwing)", async () => {
      if (process.platform !== "win32") return;
      const r = await client.callTool("serial_ops", { action: "list" });
      assert.equal(r.isError, false, r.text);
      assert.equal(typeof r.text, "string");
      assert.ok(r.text.length > 0, "expected non-empty string");
      const m = /\b(COM\d+)\b/i.exec(r.text);
      if (m) detectedComPort = m[1];
    });

    if (!detectedComPort) {
      skip("serial_ops read/write", "no COM serial port present on host");
    } else {
      skip("serial_ops read/write", `COM port ${detectedComPort} present; skipping live hardware I/O in selftest`);
    }
  } finally {
    client.close();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }

  const passed = results.filter((r) => r.status === "PASS").length;
  const skipped = results.filter((r) => r.status === "SKIP").length;
  const failed = results.filter((r) => r.status === "FAIL").length;
  console.log(`\nSummary: ${passed} passed, ${skipped} skipped, ${failed} failed (${results.length} total)`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error("Selftest fatal error:", e);
  process.exit(1);
});

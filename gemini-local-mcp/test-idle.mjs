// Verify the idle watchdog terminates the packaged provider (and its children).
import { spawn, execSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";

const launcher = path.resolve("dist/win-unpacked/acp.cmd");
try { execSync('taskkill /IM "Gemini Local MCP.exe" /F >nul 2>&1'); } catch {}
console.log("before:", execSync('tasklist /FI "IMAGENAME eq Gemini Local MCP.exe" /NH').toString().trim().replace(/\r/g, ""));

const child = spawn("cmd.exe", ["/c", launcher], {
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
  env: { ...process.env, GLMCP_ACP_IDLE_MS: "4000" },
});
let buf = "", id = 1;
const pending = new Map();
child.stdout.on("data", (d) => {
  buf += d.toString("utf8");
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
child.stderr.on("data", (d) => process.stderr.write("[child] " + d.toString()));
const call = (method, params) => new Promise((res) => { const i = id++; pending.set(i, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); });

const init = await call("initialize", { protocolVersion: 1 });
console.log("initialize ok:", init.result?.agentInfo?.name);

await sleep(12000);
console.log("after 12s idle:", execSync('tasklist /FI "IMAGENAME eq Gemini Local MCP.exe" /NH').toString().trim().replace(/\r/g, ""));
process.exit(0);

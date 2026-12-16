// Full headless test: packaged ACP launcher, GUI not running, including a tool call.
import { spawn, execSync } from "node:child_process";
import path from "node:path";

const launcher = path.resolve("dist/win-unpacked/acp.cmd");
try { execSync('taskkill /IM "Gemini Local MCP.exe" /F >nul 2>&1'); } catch {}
const before = execSync('tasklist /FI "IMAGENAME eq Gemini Local MCP.exe" /NH').toString();

const child = spawn("cmd.exe", ["/c", launcher], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
let buf = "", id = 1;
const pending = new Map();
const updates = [];
child.stdout.on("data", (d) => {
  buf += d.toString("utf8");
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.method === "session/update") updates.push(m.params.update);
    else if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
child.stderr.on("data", (d) => process.stderr.write("[child] " + d.toString()));
const call = (method, params) => new Promise((res) => { const i = id++; pending.set(i, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); });

const init = await call("initialize", { protocolVersion: 1 });
console.log("initialize:", init.result?.agentInfo?.name);

const s = await call("session/new", { cwd: process.cwd() });
const sid = s.result?.sessionId;
console.log("session:", sid);

const p = await call("session/prompt", {
  sessionId: sid,
  prompt: [{ type: "text", text: "Use the local win_info tool and tell me in one full sentence which host and platform you are running on right now." }],
});
console.log("prompt:", JSON.stringify(p.result || p.error));

const text = updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
const tools = updates.filter((u) => u.sessionUpdate === "tool_call").map((u) => u.title);
console.log("tool updates:", JSON.stringify(tools));
console.log("answer:", JSON.stringify(text.slice(0, 260)));

const after = execSync('tasklist /FI "IMAGENAME eq Gemini Local MCP.exe" /NH').toString();
console.log("GUI processes before/after:", JSON.stringify(before.trim()), "/", JSON.stringify(after.trim()));

child.stdin.end();
setTimeout(() => { try { execSync('taskkill /IM "Gemini Local MCP.exe" /F >nul 2>&1'); } catch {} ; process.exit(0); }, 4000);

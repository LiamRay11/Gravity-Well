// Lifecycle check: stdin close must terminate the provider and its MCP children.
import { spawn, execSync } from "node:child_process";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const launcher = path.resolve("dist/win-unpacked/acp.cmd");
const list = () => execSync('tasklist /FI "IMAGENAME eq Gemini Local MCP.exe" /NH').toString().trim();

console.log("before:", list());
const child = spawn("cmd.exe", ["/c", launcher], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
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
const call = (method, params) => new Promise((res) => { const i = id++; pending.set(i, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); });

await call("initialize", { protocolVersion: 1 });
const s = await call("session/new", { cwd: process.cwd() });
await call("session/prompt", { sessionId: s.result.sessionId, prompt: [{ type: "text", text: "Say ok in a full sentence." }] });
console.log("during:", list());

console.log("closing stdin…");
child.stdin.end();
await sleep(4000);
console.log("after 4s:", list());

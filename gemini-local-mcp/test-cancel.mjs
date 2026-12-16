// Verify session/cancel aborts an in-flight turn.
import { spawn } from "node:child_process";

const child = spawn(process.execPath, ["acp-main.js"], { stdio: ["pipe", "pipe", "pipe"] });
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

const s = await call("session/new", { cwd: process.cwd() });
const sid = s.result.sessionId;

const p = call("session/prompt", {
  sessionId: sid,
  prompt: [{ type: "text", text: "Count from 1 to 200, one number per line, with a short comment after each number." }],
});
setTimeout(() => { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: id++, method: "session/cancel", params: { sessionId: sid } }) + "\n"); }, 4000);
const r = await p;
console.log("prompt result after cancel:", JSON.stringify(r.result || r.error));
child.kill();
setTimeout(() => process.exit(0), 200);

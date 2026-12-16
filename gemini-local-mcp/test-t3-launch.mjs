// T3-style launch: direct executable + script arg, no shell, no env tricks.
import { spawn } from "node:child_process";
import path from "node:path";

const nodeExe = path.resolve("dist/win-unpacked/node.exe");
const script = path.resolve("dist/win-unpacked/resources/app.asar.unpacked/acp-main.js");

const child = spawn(nodeExe, [script], {
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
  env: { PATH: process.env.PATH, APPDATA: process.env.APPDATA, USERPROFILE: process.env.USERPROFILE },
});
let buf = "", id = 1;
const pending = new Map();
const updates = [];
child.stdout.on("data", (d) => {
  buf += d.toString("utf8");
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === "session/update") updates.push(m.params.update);
    else if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
child.stderr.on("data", (d) => process.stderr.write("[child] " + d.toString().slice(0, 200)));
const call = (method, params) => new Promise((res) => { const i = id++; pending.set(i, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); });

const init = await call("initialize", { protocolVersion: 1 });
console.log("initialize:", init.result?.agentInfo?.name);
const s = await call("session/new", { cwd: process.cwd() });
const p = await call("session/prompt", {
  sessionId: s.result.sessionId,
  prompt: [{ type: "text", text: "Use the local win_info tool and tell me in one full sentence which host you are running on." }],
});
console.log("prompt:", JSON.stringify(p.result || p.error));
const text = updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
console.log("answer:", JSON.stringify(text.slice(0, 240)));
console.log("mentions DESKTOP-61KVE87:", text.includes("DESKTOP-61KVE87"));
child.stdin.end();
setTimeout(() => process.exit(0), 600);

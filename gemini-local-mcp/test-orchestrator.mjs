import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const DATA = path.join(process.env.APPDATA || os.homedir(), "gemini-local-mcp");
fs.copyFileSync(
  "C:/Users/LiamRay10/.t3/tools/gemini-automation/probe/oauth_tokens.json",
  path.join(DATA, "tokens.json"),
);
const child = spawn(process.execPath, ["acp-main.js"], {
  stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env },
});
let buf = "", id = 1;
const pend = new Map();
const updates = [];
const watchdog = setTimeout(() => {
  console.log("WATCHDOG tools:", JSON.stringify(updates.filter((u) => u.sessionUpdate === "tool_call").map((u) => u.title)));
  console.log("thoughts:", JSON.stringify(updates.filter((u) => u.sessionUpdate === "agent_thought_chunk").map((u) => u.content.text).join("").slice(0, 300)));
  child.kill();
  process.exit(0);
}, 240000);
child.stderr.on("data", (d) => process.stderr.write("[child] " + d.toString().slice(0, 400)));
child.stdout.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const l = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!l) continue;
    const m = JSON.parse(l);
    if (m.method === "session/update") updates.push(m.params.update);
    else if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  }
});
const call = (m, p) =>
  new Promise((r) => {
    const i = id++;
    pend.set(i, r);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method: m, params: p }) + "\n");
  });
await call("initialize", { protocolVersion: 1 });
const s = await call("session/new", { cwd: "C:/Users/LiamRay10/AegisHV", modelId: "gemini-hydrogen" });
console.log("models:", s.result.models.availableModels.map((m) => m.modelId).join(", "), "| current:", s.result.models.currentModelId);
const p = await call("session/prompt", {
  sessionId: s.result.sessionId,
  prompt: [{ type: "text", text: "Use local-dev-mcp pwd, report cwd in one sentence." }],
});
clearTimeout(watchdog);
const text = updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
const thoughts = updates.filter((u) => u.sessionUpdate === "agent_thought_chunk").map((u) => u.content.text).join("");
console.log("prompt:", JSON.stringify(p.result || p.error), "| tools:", JSON.stringify(updates.filter((u) => u.sessionUpdate === "tool_call").map((u) => u.title)));
console.log("orch thought:", JSON.stringify(thoughts.slice(0, 300)));
console.log("junk:", /google\.com\/search|HEADER_BLOCK|EXPANDED_|permission to turn on/.test(text), "| chars:", text.length);
console.log("answer:", JSON.stringify(text.slice(0, 400)));
child.stdin.end();
setTimeout(() => process.exit(0), 400);

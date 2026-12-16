// Verify the full model catalog + selection over ACP.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const DATA = path.join(process.env.APPDATA || os.homedir(), "gemini-local-mcp");
fs.mkdirSync(DATA, { recursive: true });
fs.copyFileSync("C:/Users/LiamRay10/.t3/tools/gemini-automation/probe/oauth_tokens.json", path.join(DATA, "tokens.json"));

const child = spawn(process.execPath, ["acp-main.js"], { stdio: ["pipe", "pipe", "pipe"] });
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
const call = (method, params) => new Promise((res) => { const i = id++; pending.set(i, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); });

await call("initialize", { protocolVersion: 1 });
const s = await call("session/new", { cwd: process.cwd() });
const sid = s.result.sessionId;
console.log("models:", JSON.stringify(s.result.models.availableModels.map((m) => m.modelId)));
console.log("current:", s.result.models.currentModelId);

for (const mid of ["gemini-carbon", "gemini-hydrogen", "gemini-auto"]) {
  const set = await call("session/set_model", { sessionId: sid, modelId: mid });
  console.log(`set_model ${mid} -> current=${set.result?.models?.currentModelId}`);
  const p = await call("session/prompt", {
    sessionId: sid,
    prompt: [{ type: "text", text: `Reply in one full sentence confirming you are running, and name the model ${mid}.` }],
  });
  console.log(`  prompt(${mid}):`, JSON.stringify(p.result || p.error));
}
const text = updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join(" ");
console.log("streamed mentions carbon/hydrogen/auto:", /carbon/i.test(text), /hydrogen/i.test(text), /auto/i.test(text));
console.log("answer tail:", JSON.stringify(text.slice(-300)));
child.stdin.end();
setTimeout(() => process.exit(0), 500);

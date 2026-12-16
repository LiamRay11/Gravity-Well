// End-to-end test of the ACP provider (spawns acp-main.js, speaks NDJSON).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const DATA = path.join(process.env.APPDATA || os.homedir(), "gemini-local-mcp");
fs.mkdirSync(DATA, { recursive: true });
fs.copyFileSync(
  "C:/Users/LiamRay10/.t3/tools/gemini-automation/probe/oauth_tokens.json",
  path.join(DATA, "tokens.json"),
);

const child = spawn(process.execPath, ["acp-main.js"], { stdio: ["pipe", "pipe", "pipe"] });
let buf = "";
const pending = new Map();
const updates = [];
let nextId = 1;

child.stdout.on("data", (d) => {
  buf += d.toString("utf8");
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.method === "session/update") updates.push(m.params.update);
    else if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
child.stderr.on("data", (d) => process.stderr.write("[child] " + d.toString()));

function call(method, params) {
  const id = nextId++;
  return new Promise((res) => {
    pending.set(id, res);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

const log = (...a) => console.log(...a);

const init = await call("initialize", { protocolVersion: 1 });
log("initialize:", init.result?.agentInfo?.name, "| loadSession:", init.result?.agentCapabilities?.loadSession);

const snew = await call("session/new", { cwd: process.cwd() });
const sid = snew.result?.sessionId;
log("session/new:", sid, "| models:", JSON.stringify(snew.result?.models?.currentModelId));

const p1 = await call("session/prompt", {
  sessionId: sid,
  prompt: [{ type: "text", text: "Remember this codeword exactly: ORANGE7. Reply with just OK." }],
});
log("prompt1:", JSON.stringify(p1.result));

const p2 = await call("session/prompt", {
  sessionId: sid,
  prompt: [{ type: "text", text: "What codeword did I ask you to remember? Reply in one full sentence of at least twelve words, quoting the codeword exactly." }],
});
log("prompt2:", JSON.stringify(p2.result));

const text = updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
log("streamed assistant text:", JSON.stringify(text.slice(0, 220)));
log("recalled ORANGE7:", /ORANGE7/i.test(text));

const slist = await call("session/list", {});
log("session/list:", JSON.stringify(slist.result?.sessions?.map((s) => ({ id: s.sessionId, title: s.title }))));

child.kill();
setTimeout(() => process.exit(0), 300);

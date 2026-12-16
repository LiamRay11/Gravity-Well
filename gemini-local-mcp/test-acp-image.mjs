// ACP image-block test: png saved to attachments and referenced in the prompt.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const DATA = path.join(process.env.APPDATA || os.homedir(), "gemini-local-mcp");
fs.mkdirSync(DATA, { recursive: true });
fs.copyFileSync("C:/Users/LiamRay10/.t3/tools/gemini-automation/probe/oauth_tokens.json", path.join(DATA, "tokens.json"));

// 1x1 transparent PNG
const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";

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

const init = await call("initialize", { protocolVersion: 1 });
console.log("image capability:", init.result?.agentCapabilities?.promptCapabilities?.image);
console.log("authMethods:", JSON.stringify(init.result?.authMethods?.length));

const s = await call("session/new", { cwd: process.cwd() });
const sid = s.result.sessionId;
const p = await call("session/prompt", {
  sessionId: sid,
  prompt: [
    { type: "image", data: pngB64, mimeType: "image/png" },
    { type: "text", text: "An image was attached. Use the local read_image tool on the attached file path and tell me its dimensions in one sentence." },
  ],
});
console.log("prompt:", JSON.stringify(p.result || p.error));
const attach = fs.readdirSync(path.join(DATA, "attachments"));
console.log("attachments saved:", attach.length ? attach : "(none)");
const text = updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
console.log("answer:", JSON.stringify(text.slice(0, 240)));
child.stdin.end();
setTimeout(() => { try { child.kill(); } catch {} process.exit(0); }, 500);

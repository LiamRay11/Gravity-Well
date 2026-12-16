// Headless smoke test: auth -> ProcessQuery -> local MCP tool -> answer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Auth = require("./lib/auth.js");
const Robin = require("./lib/robin.js");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-"));
fs.copyFileSync(
  path.join(os.homedir(), ".t3", "tools", "gemini-automation", "probe", "oauth_tokens.json"),
  path.join(dir, "tokens.json"),
);

const auth = new Auth(dir, () => {});
console.log("auth:", auth.status());
const robin = new Robin(auth, (m) => console.log("[log]", m));

const prompt = process.argv[2] || "Use your local tool win_info and tell me the host name.";
console.log("prompt:", prompt, `(${prompt.length} chars)`);

let text = "";
const done = await robin.chat(prompt, {
  text: (t) => {
    text += t + "\n";
    console.log("[text]", JSON.stringify(t.slice(0, 200)));
  },
  tool: (e) => console.log("[tool]", e.name, e.status, JSON.stringify(e.detail).slice(0, 160)),
  conversation: (c) => console.log("[conv]", c),
  error: (e) => console.log("[error]", e),
});
console.log("\n=== final ===\n" + String(done).slice(0, 2000));
setTimeout(() => process.exit(0), 500);

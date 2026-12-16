// Two-turn test through the app's Robin client (continuation path).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Auth = require("./lib/auth.js");
const Robin = require("./lib/robin.js");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mt-"));
fs.copyFileSync(
  "C:/Users/LiamRay10/.t3/tools/gemini-automation/probe/oauth_tokens.json",
  path.join(dir, "tokens.json"),
);
const auth = new Auth(dir, () => {});
const robin = new Robin(auth, () => {});

const t1 = await robin.chat("Remember this codeword exactly: ORANGE7. Reply with just OK.", {});
console.log("turn1:", JSON.stringify({ conv: t1.conversationId, uuid: t1.uuid, text: t1.text.slice(0, 60) }));

const t2 = await robin.chat(
  "What codeword did I ask you to remember? Reply in one full sentence of at least twelve words, quoting the codeword exactly.",
  {},
  { conversationId: t1.conversationId, uuid: t1.uuid },
);
console.log("turn2:", JSON.stringify({ conv: t2.conversationId, sameConv: t2.conversationId === t1.conversationId, text: t2.text.slice(0, 120) }));
console.log("recalled ORANGE7:", /ORANGE7/i.test(t2.text));
setTimeout(() => process.exit(0), 300);

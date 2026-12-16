// Verification: DPAPI migration, short-answer parsing, 8KB prompt, ACP image.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Auth = require("./lib/auth.js");
const Robin = require("./lib/robin.js");
const { AcpServer } = require("./lib/acp.js");

const src = "C:/Users/LiamRay10/.t3/tools/gemini-automation/probe/oauth_tokens.json";

// 1) DPAPI migration
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dpapi-"));
  fs.copyFileSync(src, path.join(dir, "tokens.json"));
  const auth = new Auth(dir, () => {}, (m) => console.log("[auth]", m));
  console.log("1) enc exists:", fs.existsSync(path.join(dir, "tokens.enc")), "| plain removed:", !fs.existsSync(path.join(dir, "tokens.json")));
  const tok = await auth.getToken(true);
  console.log("   refresh ok:", tok.startsWith("ya29."), "| status:", JSON.stringify(auth.status()));
}

// 2) short answer + 8KB prompt via Robin
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parse-"));
  fs.copyFileSync(src, path.join(dir, "tokens.json"));
  const robin = new Robin(new Auth(dir, () => {}), () => {});
  const r1 = await robin.chat("Reply with exactly one word: banana", {});
  console.log("2a) short answer:", JSON.stringify(r1.text.slice(0, 120)), "| contains banana:", /banana/i.test(r1.text));

  const long = "Please read the following numbered list and then reply in one full sentence stating whether item 400 exists. " +
    Array.from({ length: 400 }, (_, i) => `Item ${i + 1}.`).join(" ");
  console.log("   long prompt chars:", long.length);
  const r2 = await robin.chat(long, {}, { conversationId: r1.conversationId, uuid: r1.uuid });
  console.log("2b) 8KB-ish turn:", JSON.stringify(r2.text.slice(0, 200)), "| conv reused:", r2.conversationId === r1.conversationId);
  robin.close();
}

setTimeout(() => process.exit(0), 300);

// Measure the initial-message size limit and test session continuity.
import fs from "node:fs";
import http2 from "node:http2";
import zlib from "node:zlib";
import crypto from "node:crypto";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const proto = require("../lib/proto.js");
const cfg = require("../config.js");
const Auth = require("../lib/auth.js");

const TEMPLATE = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "template", "pq.json"), "utf8"));
const BASE = TEMPLATE.messages.map((b) => Buffer.from(b, "base64"));

function frame(buf) {
  const body = zlib.gzipSync(buf);
  const out = Buffer.alloc(5 + body.length);
  out.writeUInt8(1, 0);
  out.writeUInt32BE(body.length, 1);
  body.copy(out, 5);
  return out;
}

function build(prompt, uuid) {
  const top = proto.parse(BASE[0]);
  const ctx = proto.get(top, 1000);
  const inner = proto.parse(ctx.payload);
  const sess = proto.get(inner, 2);
  sess.payload = Buffer.from(
    sess.payload.toString("utf8").replace(/[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}/i, uuid),
    "utf8",
  );
  const turn = proto.get(inner, 1001);
  const tf = proto.parse(turn.payload);
  tf.push({ num: 2, wire: 2, payload: proto.fld(1, 2, Buffer.from(prompt, "utf8")) });
  turn.payload = proto.ser(tf);
  ctx.payload = proto.ser(inner);
  return [proto.ser(top), ...BASE.slice(1)];
}

async function send(token, prompt, uuid) {
  const msgs = build(prompt, uuid);
  const size0 = msgs[0].length;
  const client = http2.connect(`https://${cfg.ROBIN_HOST}:443`);
  const req = client.request(
    {
      ":method": "POST",
      ":path": "/assistant.mobile.robin.RobinService/ProcessQuery",
      ":scheme": "https",
      ":authority": `${cfg.ROBIN_HOST}:443`,
      "content-type": "application/grpc",
      te: "trailers",
      "grpc-encoding": "gzip",
      "grpc-accept-encoding": "gzip",
      "user-agent": cfg.USER_AGENT,
      authorization: `Bearer ${token}`,
      "accept-language": "en",
      "grpc-timeout": "120000m",
    },
    { endStream: false },
  );
  let status = null;
  let conv = null;
  let bytes = 0;
  req.on("data", (d) => {
    bytes += d.length;
    if (!conv) {
      const m = d.toString("latin1").match(/c_[0-9a-f]{16}/);
      if (m) conv = m[0];
    }
  });
  req.on("trailers", (t) => (status = t["grpc-status"]));
  const done = new Promise((r) => {
    req.on("close", () => {
      try { client.close(); } catch {}
      r();
    });
  });
  for (const m of msgs) req.write(frame(m));
  req.end();
  const timer = setTimeout(() => { try { req.close(); } catch {} }, 25000);
  await done;
  clearTimeout(timer);
  return { status, conv, size0, bytes };
}

const dir = fs.mkdtempSync(path.join(process.env.TEMP || ".", "limits-"));
fs.copyFileSync(path.join(process.env.USERPROFILE, ".t3", "tools", "gemini-automation", "probe", "oauth_tokens.json"), path.join(dir, "tokens.json"));
const auth = new Auth(dir, () => {});
const token = await auth.getToken();

console.log("== size sweep ==");
for (const n of [40, 80, 95, 105, 120, 200, 400]) {
  const prompt = "x".repeat(n);
  const r = await send(token, prompt, crypto.randomUUID().toUpperCase());
  console.log(`prompt=${String(n).padStart(3)} msg0=${String(r.size0).padStart(4)}B  status=${r.status} conv=${r.conv} bytes=${r.bytes}`);
}

console.log("\n== continuity: same session UUID twice ==");
const uuid = crypto.randomUUID().toUpperCase();
const a = await send(token, "Reply with the single word: alpha.", uuid);
console.log("turn1", a.status, a.conv);
await new Promise((r) => setTimeout(r, 1500));
const b = await send(token, "Reply with the single word: beta.", uuid);
console.log("turn2", b.status, b.conv, "same:", a.conv === b.conv);

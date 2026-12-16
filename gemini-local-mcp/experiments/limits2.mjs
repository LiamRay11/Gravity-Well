// Nail down the prompt limit and test multi-part splitting.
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

const frame = (buf) => {
  const body = zlib.gzipSync(buf);
  const out = Buffer.alloc(5 + body.length);
  out.writeUInt8(1, 0);
  out.writeUInt32BE(body.length, 1);
  body.copy(out, 5);
  return out;
};

function build(parts, uuid) {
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
  for (const p of parts) tf.push({ num: 2, wire: 2, payload: proto.fld(1, 2, Buffer.from(p, "utf8")) });
  turn.payload = proto.ser(tf);
  ctx.payload = proto.ser(inner);
  return [proto.ser(top), ...BASE.slice(1)];
}

async function send(token, parts, uuid) {
  const msgs = build(parts, uuid);
  const client = http2.connect(`https://${cfg.ROBIN_HOST}:443`);
  const req = client.request({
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
    "grpc-timeout": "90000m",
  }, { endStream: false });

  let status = null, conv = null, buf = Buffer.alloc(0), text = "";
  req.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 5) {
      const n = buf.readUInt32BE(1);
      if (buf.length < 5 + n) break;
      let body = buf.subarray(5, 5 + n);
      buf = buf.subarray(5 + n);
      try { body = zlib.gunzipSync(body); } catch {}
      const s = body.toString("latin1");
      if (!conv) { const m = s.match(/c_[0-9a-f]{16}/); if (m) conv = m[0]; }
      for (const str of proto.strings(body, { min: 40 })) if (/^[A-Za-z]/.test(str)) text += str + "\n";
    }
  });
  req.on("trailers", (t) => (status = t["grpc-status"]));
  const done = new Promise((r) => req.on("close", () => { try { client.close(); } catch {} r(); }));
  for (const m of msgs) req.write(frame(m));
  req.end();
  const timer = setTimeout(() => { try { req.close(); } catch {} }, 30000);
  await done;
  clearTimeout(timer);
  return { status, conv, msg0: msgs[0].length, text: text.slice(0, 160) };
}

const dir = fs.mkdtempSync(path.join(process.env.TEMP || ".", "limits-"));
fs.copyFileSync(path.join(process.env.USERPROFILE, ".t3", "tools", "gemini-automation", "probe", "oauth_tokens.json"), path.join(dir, "tokens.json"));
const token = await new Auth(dir, () => {}).getToken();
const uuid = () => crypto.randomUUID().toUpperCase();

console.log("== single part lengths ==");
for (const n of [120, 127, 128, 129, 160]) {
  const r = await send(token, ["y".repeat(n)], uuid());
  console.log(`len=${n} msg0=${r.msg0} status=${r.status}`);
}

console.log("\n== multi-part ==");
for (const [total, size] of [[400, 100], [800, 100], [1600, 100]]) {
  const parts = [];
  for (let i = 0; i < total; i += size) parts.push("z".repeat(Math.min(size, total - i)));
  const r = await send(token, parts, uuid());
  console.log(`total=${total} parts=${parts.length} msg0=${r.msg0} status=${r.status} text=${JSON.stringify(r.text.slice(0, 60))}`);
}

console.log("\n== continuity ==");
const u = uuid();
const a = await send(token, ["Reply with exactly: alpha"], u);
const b = await send(token, ["Reply with exactly: beta"], u);
console.log("turn1", a.status, a.conv);
console.log("turn2", b.status, b.conv, "same:", a.conv && a.conv === b.conv);

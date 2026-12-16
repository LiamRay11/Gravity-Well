// Find how a follow-up turn addresses an existing conversation.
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

const TPL = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "template", "pq.json"), "utf8"));
const BASE = TPL.messages.map((b) => Buffer.from(b, "base64"));

const frame = (buf) => {
  const body = zlib.gzipSync(buf);
  const out = Buffer.alloc(5 + body.length);
  out.writeUInt8(1, 0);
  out.writeUInt32BE(body.length, 1);
  body.copy(out, 5);
  return out;
};

function chunk(t, max = 110) {
  const out = [];
  let r = String(t).trim();
  while (r.length > max) {
    let c = r.lastIndexOf(" ", max);
    if (c < max / 2) c = max;
    out.push(r.slice(0, c).trim());
    r = r.slice(c).trim();
  }
  if (r) out.push(r);
  return out;
}

// extras: array of {num, payload}
function build(prompt, uuid, extras = []) {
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
  for (const p of chunk(prompt)) tf.push({ num: 2, wire: 2, payload: proto.fld(1, 2, Buffer.from(p, "utf8")) });
  turn.payload = proto.ser(tf);
  for (const e of extras) inner.push({ num: e.num, wire: 2, payload: e.payload });
  ctx.payload = proto.ser(inner);
  return [proto.ser(top), ...BASE.slice(1)];
}

async function send(token, prompt, uuid, extras = []) {
  const msgs = build(prompt, uuid, extras);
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
  let buf = Buffer.alloc(0), status = null, text = "";
  const ids = new Set();
  req.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 5) {
      const n = buf.readUInt32BE(1);
      if (buf.length < 5 + n) break;
      let body = buf.subarray(5, 5 + n);
      buf = buf.subarray(5 + n);
      try { body = zlib.gunzipSync(body); } catch {}
      for (const m of body.toString("latin1").matchAll(/c_[0-9a-f]{16}/g)) ids.add(m[0]);
      for (const s of proto.strings(body, { min: 20 })) if (/^[A-Za-z]/.test(s)) text += s + "\n";
    }
  });
  req.on("trailers", (t) => (status = t["grpc-status"]));
  const done = new Promise((r) => req.on("close", () => { try { client.close(); } catch {} r(); }));
  for (const m of msgs) req.write(frame(m));
  req.end();
  const timer = setTimeout(() => { try { req.close(); } catch {} }, 30000);
  await done;
  clearTimeout(timer);
  return { status, ids: [...ids], text };
}

const dir = fs.mkdtempSync(path.join(process.env.TEMP || ".", "cont-"));
fs.copyFileSync(path.join(process.env.USERPROFILE, ".t3", "tools", "gemini-automation", "probe", "oauth_tokens.json"), path.join(dir, "tokens.json"));
const token = await new Auth(dir, () => {}).getToken();
const uuid = () => crypto.randomUUID().toUpperCase();
const convRef = (id) => proto.fld(1, 2, proto.fld(1, 2, Buffer.from(id, "utf8")));

console.log("== turn 1 (seed memory) ==");
const t1 = await send(token, "Remember this codeword exactly: ORANGE7. Reply with just OK.", uuid());
console.log("status", t1.status, "ids", t1.ids);
const conv = t1.ids[0];
console.log("conversation:", conv);

const variants = [
  ["1004={1:{1:conv}}", [{ num: 1004, payload: convRef(conv) }]],
  ["1013={1:{1:conv}}", [{ num: 1013, payload: convRef(conv) }]],
  ["1000.3='\\n$conv'", []],
];

for (const [label, extras] of variants) {
  const u = uuid();
  const r = await send(token, "What codeword did I ask you to remember? Reply with the codeword only.", u, extras);
  const recalled = /ORANGE7/i.test(r.text);
  console.log(`\n${label}: status=${r.status} convReused=${r.ids.includes(conv)} recalled=${recalled} ids=${r.ids.slice(0, 2)}`);
  console.log("  text:", JSON.stringify(r.text.replace(/\s+/g, " ").slice(0, 160)));
}

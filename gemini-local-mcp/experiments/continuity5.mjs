// Verify conversation continuation using 1001.1.46 + 48.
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

// conversationId: null -> new chat (keep mention part + append parts)
// conversationId: 'c_...' -> continuation (replace part text, add 46/48)
function build(prompt, uuid, conversationId) {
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
  const msg = proto.get(tf, 1);
  const parts = proto.parse(msg.payload);

  if (conversationId) {
    // replace the mention part with the prompt text, and mark continuation
    const first = proto.get(parts, 1);
    const leaf = proto.parse(first.payload);
    proto.get(leaf, 1).payload = Buffer.from(chunk(prompt).join(" "), "utf8");
    first.payload = proto.ser(leaf);
    tf.push({ num: 46, wire: 2, payload: proto.fld(1, 2, Buffer.from(conversationId, "utf8")) });
    tf.push({ num: 48, wire: 0, value: 1 });
  } else {
    for (const p of chunk(prompt)) parts.push({ num: 2, wire: 2, payload: proto.fld(1, 2, Buffer.from(p, "utf8")) });
    msg.payload = proto.ser(parts);
  }

  turn.payload = proto.ser(tf);
  ctx.payload = proto.ser(inner);
  const out = [proto.ser(top), ...BASE.slice(1)];
  if (conversationId) out[2] = proto.fld(1007, 2, proto.fld(1, 2, Buffer.from(prompt, "utf8")));
  return out;
}

async function send(token, prompt, uuid, conv) {
  const msgs = build(prompt, uuid, conv);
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

const dir = fs.mkdtempSync(path.join(process.env.TEMP || ".", "cont2-"));
fs.copyFileSync(path.join(process.env.USERPROFILE, ".t3", "tools", "gemini-automation", "probe", "oauth_tokens.json"), path.join(dir, "tokens.json"));
const token = await new Auth(dir, () => {}).getToken();
const uuid = () => crypto.randomUUID().toUpperCase();

console.log("== turn 1: new chat ==");
const t1 = await send(token, "Remember this codeword exactly: ORANGE7. Reply with just OK.", uuid(), null);
console.log("status", t1.status, "ids", t1.ids);
const conv = t1.ids[0];


for (let i = 0; i < t1.ids.length; i++) {
  const id = t1.ids[i];
  console.log("\n== turn 2 (msg2 patched) ids[" + i + "] = " + id + " ==");
  const r = await send(token, "What codeword did I ask you to remember? Reply with the codeword only.", uuid(), id);
  console.log("status", r.status, "convReused:", r.ids.includes(id), "ids:", r.ids.slice(0, 3));
  console.log("recalled:", /ORANGE7/i.test(r.text));
  console.log("text:", JSON.stringify(r.text.replace(/\s+/g, " ").slice(0, 180)));
}

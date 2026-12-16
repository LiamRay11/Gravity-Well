// Continuity via the captured follow-up structure, patched for our chat id.
import fs from "node:fs";
import os from "node:os";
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
const CAP = JSON.parse(fs.readFileSync("C:/Users/LiamRay10/.t3/tools/gemini-automation/probe/captured_pq.json", "utf8"));
const CAPMSGS = CAP.messages.map((b) => Buffer.from(b, "base64"));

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

function newChat(prompt) {
  const top = proto.parse(BASE[0]);
  const ctx = proto.get(top, 1000);
  const inner = proto.parse(ctx.payload);
  const sess = proto.get(inner, 2);
  sess.payload = Buffer.from(
    sess.payload.toString("utf8").replace(/[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}/i, crypto.randomUUID().toUpperCase()),
    "utf8",
  );
  const turn = proto.get(inner, 1001);
  const tf = proto.parse(turn.payload);
  const msg = proto.get(tf, 1);
  const parts = proto.parse(msg.payload);
  for (const p of chunk(prompt)) parts.push({ num: 2, wire: 2, payload: proto.fld(1, 2, Buffer.from(p, "utf8")) });
  msg.payload = proto.ser(parts);
  turn.payload = proto.ser(tf);
  ctx.payload = proto.ser(inner);
  return [proto.ser(top), ...BASE.slice(1)];
}

function continueChat(convId, prompt) {
  const msgs = CAPMSGS.map((m) => Buffer.from(m));
  const top = proto.parse(msgs[0]);
  const ctx = proto.get(top, 1000);
  const inner = proto.parse(ctx.payload);

  const turn = proto.get(inner, 1001);
  const tf = proto.parse(turn.payload);
  const msg = proto.get(tf, 1);
  const parts = proto.parse(msg.payload);
  const part = proto.get(parts, 1);
  const leaf = proto.parse(part.payload);
  proto.get(leaf, 1).payload = Buffer.from(prompt, "utf8");
  part.payload = proto.ser(leaf);
  msg.payload = proto.ser(parts);

  // 46/48 belong to the message, not the turn
  parts.push({ num: 46, wire: 2, payload: proto.fld(1, 2, Buffer.from(convId, "utf8")) });
  parts.push({ num: 48, wire: 0, value: 1 });
  msg.payload = proto.ser(parts);

  turn.payload = proto.ser(tf);
  ctx.payload = proto.ser(inner);
  msgs[0] = proto.ser(top);
  msgs[2] = proto.fld(1007, 2, proto.fld(1, 2, Buffer.from(prompt, "utf8")));
  return msgs;
}

async function send(token, msgs) {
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
  const timer = setTimeout(() => { try { req.close(); } catch {} }, 40000);
  await done;
  clearTimeout(timer);
  return { status, ids: [...ids], text };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cont6-"));
fs.copyFileSync("C:/Users/LiamRay10/.t3/tools/gemini-automation/probe/oauth_tokens.json", path.join(dir, "tokens.json"));
const token = await new Auth(dir, () => {}).getToken();

const t1 = await send(token, newChat("Remember this codeword exactly: ORANGE7. Reply with just OK."));
console.log("turn1 status", t1.status, "ids", t1.ids);
const conv = t1.ids[0];

for (const [label, id] of [["ids[0]", t1.ids[0]], ["ids[1]", t1.ids[1]]]) {
  if (!id) continue;
  const t2 = await send(token, continueChat(id, "What codeword did I ask you to remember? Reply with the codeword only."));
  console.log(`turn2(${label}=${id}) status=${t2.status} reused=${t2.ids.includes(id)} recalled=${/ORANGE7/i.test(t2.text)} ids=${t2.ids.slice(0, 3)}`);
  console.log("  text:", JSON.stringify(t2.text.replace(/\s+/g, " ").slice(0, 150)));
}

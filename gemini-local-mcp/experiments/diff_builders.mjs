// Structural diff: synthetic continuation vs captured continuation (same text/id).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const proto = require("../lib/proto.js");

const TPL = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "template", "pq.json"), "utf8"));
const BASE = TPL.messages.map((b) => Buffer.from(b, "base64"));
const CAP = JSON.parse(fs.readFileSync("C:/Users/LiamRay10/.t3/tools/gemini-automation/probe/captured_pq.json", "utf8"));
const CAPMSGS = CAP.messages.map((b) => Buffer.from(b, "base64"));

const CONV = "c_0123456789abcdef";
const TEXT = "hello there";

function turnOf(msg0) {
  const top = proto.parse(msg0);
  const ctx = proto.get(top, 1000);
  const inner = proto.parse(ctx.payload);
  return proto.parse(proto.get(inner, 1001).payload);
}

function synthetic() {
  const top = proto.parse(BASE[0]);
  const ctx = proto.get(top, 1000);
  const inner = proto.parse(ctx.payload);
  const turn = proto.get(inner, 1001);
  const tf = proto.parse(turn.payload);
  const msg = proto.get(tf, 1);
  const parts = proto.parse(msg.payload);
  const leaf = proto.parse(proto.get(parts, 1).payload);
  proto.get(leaf, 1).payload = Buffer.from(TEXT, "utf8");
  proto.get(parts, 1).payload = proto.ser(leaf);
  for (let k = parts.length - 1; k >= 0; k--) if (parts[k].num === 41) parts.splice(k, 1);
  const i47 = parts.findIndex((f) => f.num === 47);
  parts.splice(i47, 0, { num: 46, wire: 2, payload: proto.fld(1, 2, Buffer.from(CONV, "utf8")) });
  parts.splice(i47 + 2, 0, { num: 48, wire: 0, value: 1 });
  msg.payload = proto.ser(parts);
  turn.payload = proto.ser(tf);
  ctx.payload = proto.ser(inner);
  return proto.ser(top);
}

function captured() {
  const msg0 = Buffer.from(CAPMSGS[0]);
  const top = proto.parse(msg0);
  const ctx = proto.get(top, 1000);
  const inner = proto.parse(ctx.payload);
  const turn = proto.get(inner, 1001);
  const tf = proto.parse(turn.payload);
  const msg = proto.get(tf, 1);
  const parts = proto.parse(msg.payload);
  const leaf = proto.parse(proto.get(parts, 1).payload);
  proto.get(leaf, 1).payload = Buffer.from(TEXT, "utf8");
  proto.get(parts, 1).payload = proto.ser(leaf);
  const ref = proto.get(parts, 46);
  const ri = proto.parse(ref.payload);
  proto.get(ri, 1).payload = Buffer.from(CONV, "utf8");
  ref.payload = proto.ser(ri);
  msg.payload = proto.ser(parts);
  turn.payload = proto.ser(tf);
  ctx.payload = proto.ser(inner);
  return proto.ser(top);
}

function show(label, msg0) {
  const tf = turnOf(msg0);
  const msg = proto.get(tf, 1);
  const parts = proto.parse(msg.payload);
  console.log(`\n== ${label}: turn ${proto.get(tf, 1001) ? "" : ""}${tf.length} fields, msg ${parts.length} fields`);
  for (const f of tf) {
    const v = f.wire === 0 ? `varint ${f.value}` : `bytes(${f.payload.length})`;
    console.log(`   turn.${f.num}: ${v}`);
  }
  for (const f of parts) {
    const v = f.wire === 0 ? `varint ${f.value}` : `bytes(${f.payload.length}) ${JSON.stringify(f.payload.toString("latin1").replace(/[^\x20-\x7e]/g, ".").slice(0, 40))}`;
    console.log(`   msg.${f.num}: ${v}`);
  }
}

show("SYNTHETIC", synthetic());
show("CAPTURED", captured());

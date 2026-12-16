const fs = require("fs");
const s = require("./lib/secure-store");
const e = s.encrypt("hello-secret");
console.log("enc len", e && e.length);
console.log("dec", s.decrypt(e));

const d = require("./lib/device");
console.log("device", d.device());

const tpl = JSON.parse(fs.readFileSync("template/pq.json", "utf8"));
const m0 = Buffer.from(tpl.messages[0], "base64");
const out = d.sanitize(m0);
const txt = out.toString("latin1");
console.log("macbook gone:", !txt.includes("M5 MacBook"));
console.log("device id present:", txt.includes(d.device().id));
console.log("tz present:", txt.includes(d.device().timezone));
console.log("sizes", m0.length, "->", out.length);

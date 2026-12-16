// Per-machine device identity for Robin envelopes.
// The captured templates contain the capture machine's device UUID, host name
// and timezone; replace them with this machine's own values (persisted).

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const proto = require("./proto");
const cfg = require("../config");

let cached = null;

function device() {
  if (cached) return cached;
  const file = path.join(cfg.DATA_DIR, "device.json");
  let id = null;
  try {
    id = JSON.parse(fs.readFileSync(file, "utf8")).id;
  } catch {}
  if (!id || !/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(id)) {
    id = crypto.randomUUID().toUpperCase();
    try {
      fs.mkdirSync(cfg.DATA_DIR, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ id }, null, 2));
    } catch {}
  }
  const fallbackHost =
    process.platform === "linux" ? "Linux PC" : process.platform === "darwin" ? "Mac" : "Windows PC";
  cached = {
    id,
    name: os.hostname() || fallbackHost,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  };
  return cached;
}

// Captured-template values to replace.
const CAPTURED = [
  "A72D0CA4-45D4-5877-B307-4DE752828BE0",
  "Liam's M5 MacBook Pro",
  "America/Los_Angeles",
];

function parseExact(buf) {
  const fields = proto.parse(buf);
  const total = fields.reduce((n, f) => n + f.raw.length, 0);
  return total === buf.length ? fields : null;
}

function replaceInString(s) {
  const d = device();
  return s
    .split(CAPTURED[0]).join(d.id)
    .split(CAPTURED[1]).join(d.name)
    .split(CAPTURED[2]).join(d.timezone);
}

function sanitize(buf, depth = 0) {
  if (depth > 14 || !buf || !buf.length) return buf;
  const fields = parseExact(buf);
  if (!fields) return buf;
  let changed = false;
  const out = fields.map((f) => {
    if (f.wire !== 2) return f;
    const payload = f.payload;
    // printable string payload: replace text directly
    const text = payload.toString("utf8");
    if (/^[\x20-\x7E]*$/.test(text) && CAPTURED.some((c) => text.includes(c))) {
      changed = true;
      return { ...f, payload: Buffer.from(replaceInString(text), "utf8") };
    }
    const sub = sanitize(payload, depth + 1);
    if (!sub.equals(payload)) {
      changed = true;
      return { ...f, payload: sub };
    }
    return f;
  });
  return changed ? proto.ser(out) : buf;
}

module.exports = { device, sanitize };

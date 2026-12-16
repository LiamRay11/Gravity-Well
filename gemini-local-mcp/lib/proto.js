// Minimal protobuf helpers: read, write, walk, mutate.

function varint(n) {
  const out = [];
  n = Number(n);
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n & 0x7f);
  return Buffer.from(out);
}

function fld(num, wire, payload) {
  const head = varint(num * 8 + wire);
  if (wire === 0) return Buffer.concat([head, varint(payload)]);
  if (wire === 2) return Buffer.concat([head, varint(payload.length), payload]);
  if (wire === 5) return Buffer.concat([head, payload]);
  if (wire === 1) return Buffer.concat([head, payload]);
  throw new Error("unsupported wire " + wire);
}

function readVarint(buf, i) {
  let v = 0;
  let s = 0;
  let b;
  do {
    b = buf[i++];
    v += (b & 0x7f) * Math.pow(2, s);
    s += 7;
  } while (b & 0x80);
  return [v, i];
}

// -> [{num, wire, value | payload, raw}]
function parse(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const start = i;
    let tag;
    [tag, i] = readVarint(buf, i);
    const num = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) {
      let v;
      [v, i] = readVarint(buf, i);
      out.push({ num, wire, value: v, raw: buf.subarray(start, i) });
    } else if (wire === 2) {
      let n;
      [n, i] = readVarint(buf, i);
      out.push({ num, wire, payload: buf.subarray(i, i + n), raw: buf.subarray(start, i + n) });
      i += n;
    } else if (wire === 5) {
      out.push({ num, wire, payload: buf.subarray(i, i + 4), raw: buf.subarray(start, i + 4) });
      i += 4;
    } else if (wire === 1) {
      out.push({ num, wire, payload: buf.subarray(i, i + 8), raw: buf.subarray(start, i + 8) });
      i += 8;
    } else {
      break;
    }
  }
  return out;
}

function ser(fields) {
  return Buffer.concat(fields.map((f) => (f.wire === 0 ? fld(f.num, 0, f.value) : fld(f.num, f.wire, f.payload))));
}

function get(fields, num, wire = 2) {
  return fields.find((f) => f.num === num && f.wire === wire);
}

function getLast(fields, num, wire = 2) {
  for (let i = fields.length - 1; i >= 0; i--) if (fields[i].num === num && fields[i].wire === wire) return fields[i];
  return null;
}

// Check whether a wire-2 payload is likely a nested protobuf submessage rather
// than a raw UTF-8 string (prevents printable tag/length bytes like 0x3e/0x71
// from being emitted verbatim as text).
function looksLikeSubmessage(buf) {
  if (!buf || buf.length < 2) return false;
  try {
    const parsed = parse(buf);
    if (!parsed.length) return false;
    let consumed = 0;
    for (const f of parsed) {
      if (f.num <= 0 || f.num > 5000 || ![0, 1, 2, 5].includes(f.wire)) return false;
      consumed += f.raw.length;
    }
    if (consumed !== buf.length) return false;
    // Strong protobuf signal: contains a low-numbered field tag (1..30) with
    // exact nested length-delimited payload or non-printable control byte.
    const hasCtrl = buf.some((b) => b < 0x20 && b !== 9 && b !== 10 && b !== 13);
    if (hasCtrl) return true;
    // Even if every tag/length happens to be printable ASCII (e.g. 0x0a 0x48 = \nH),
    // nested Robin rich-text containers start with field 1..15 wire-2 whose payload
    // ends cleanly at the container boundary.
    return parsed.length >= 1 && parsed.every((f) => f.num <= 64) && parsed.some((f) => f.wire === 2 && f.payload.length >= 1 && f.payload.length < buf.length - 1);
  } catch {
    return false;
  }
}

// Collect readable strings from a message tree (for assistant text extraction).
function strings(buf, opts = {}) {
  const min = opts.min || 20;
  const out = [];
  const seen = new Set();
  const skip = opts.skip || [];
  function walk(b, depth) {
    if (depth > 14) return;
    for (const f of parse(b)) {
      if (f.wire !== 2) continue;
      const p = f.payload;
      if (!p.length) continue;
      // Recurse into nested protobuf containers first so printable tag/length
      // prefixes (e.g. 0x0a 0x4b, 0x71) don't bleed into leaf strings.
      if (looksLikeSubmessage(p)) {
        const before = out.length;
        walk(p, depth + 1);
        if (out.length > before) continue;
      }
      let printable = p.length >= min;
      if (printable) {
        for (let i = 0; i < p.length; i++) {
          const c = p[i];
          if (c < 0x20 && c !== 9 && c !== 10 && c !== 13) { printable = false; break; }
        }
      }
      if (printable) {
        const s = p.toString("utf8");
        if (!seen.has(s) && !skip.some((re) => re.test(s))) {
          seen.add(s);
          out.push(s);
        }
        continue;
      }
      walk(p, depth + 1);
    }
  }
  walk(buf, 0);
  return out;
}

// Decode a protobuf JSON-value entries object ({1:{1:key,2:valueWrapper}})
// into a plain JS object. Value wrappers: 2=number,3=string,4=bool,5=object,6=array.
function decodeValue(wrapperBuf) {
  for (const f of parse(wrapperBuf)) {
    if (f.num === 1 && f.wire === 0) return null;
    if (f.num === 3 && f.wire === 2) return f.payload.toString("utf8");
    if (f.num === 4 && f.wire === 0) return Boolean(f.value);
    if (f.num === 2 && f.wire === 1 && f.payload.length === 8) return f.payload.readDoubleLE(0);
    if (f.num === 2 && f.wire === 5 && f.payload.length === 4) return f.payload.readFloatLE(0);
    if (f.num === 2 && f.wire === 2) {
      const txt = f.payload.toString("utf8");
      const n = Number(txt);
      return Number.isNaN(n) ? txt : n;
    }
    if (f.num === 2 && f.wire === 0) return f.value;
    if (f.num === 5 && f.wire === 2) return decodeEntries(f.payload);
    if (f.num === 6 && f.wire === 2) {
      return parse(f.payload).filter((x) => x.num === 1 && x.wire === 2).map((x) => decodeValue(x.payload));
    }
  }
  return undefined;
}

function decodeEntries(buf) {
  const out = {};
  for (const f of parse(buf)) {
    if (f.num !== 1 || f.wire !== 2) continue;
    const entry = parse(f.payload);
    const keyF = entry.find((x) => x.num === 1 && x.wire === 2);
    const valF = entry.find((x) => x.num === 2);
    if (!keyF || !valF) continue;
    out[keyF.payload.toString("utf8")] = valF.wire === 0 ? valF.value : decodeValue(valF.payload);
  }
  return out;
}

module.exports = { varint, fld, parse, ser, get, getLast, strings, decodeEntries, decodeValue };

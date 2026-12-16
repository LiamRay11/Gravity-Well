// Robin client: ProcessQuery turn + presence + client-tool host.

const fs = require("node:fs");
const http2 = require("node:http2");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const cfg = require("../config");
const proto = require("./proto");
const models = require("./models");
const { ToolHost, toolResult, fileAttachment } = require("./tools");
const { sanitize } = require("./device");

const PQ_PATH = "/assistant.mobile.robin.RobinService/ProcessQuery";
const PRESENCE_PATH = "/assistant.mobile.robin.RobinService/ReportClientPresence";
const PROCESS_FILE_PATH = "/assistant.mobile.robin.RobinService/ProcessFile";
const TOOLS_PATH = "/assistant.mobile.robin.notify.GeminiNotifyService/ExecuteRemoteTools";
const UPLOAD_URL = "https://content-push.googleapis.com/upload";
const UPLOAD_PUSH_ID = "feeds/mcudyrk2a4khkz";

const TEMPLATE = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "template", "pq.json"), "utf8"));
const BASE_MSGS = TEMPLATE.messages.map((b) => Buffer.from(b, "base64"));

// Captured follow-up turn: the server only continues a chat when the message
// carries 1001.1.46 = {conversation id} and .48 = 1, with the text in .1.1 and
// msg#2's 1007 field. Used as the continuation envelope.
const CONT_TEMPLATE = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "template", "pq-continue.json"), "utf8"));
const CONT_MSGS = CONT_TEMPLATE.messages.map((b) => Buffer.from(b, "base64"));

const NOISE = [
  /action_card_content/i,
  /googleusercontent\.com\/action_card/i,
  /need your permission to turn on/i,
  /custom_mcp__/i,
  /does not control, monitor/i,
  /Share data with this MCP/i,
  /Retrieve and manage data from this MCP/i,
  /may be sharing sensitive info/i,
  /^America\//,
  /^[0-9a-f]{8}-[0-9a-f]{4}-/i,
  /^c_[0-9a-f]{16}$/,
  /^r_[0-9a-f]{16}$/,
  /^rc_[0-9a-f]{16}$/,
  /^call_\d+$/,
  /^1\.153\.4\.1690/,
  /^797f3d0293f288ad/,
  /^com\.google\.GeminiMacOS/,
  /^@local-dev-mcp/,
  /^Liam/,
  /^Legacy$/,
  /^prod$/,
  /^en$/,
  /^Used Legacy model$/,
  /^\d+\.\d+\.\d+/,
  /^[A-Za-z0-9+/=_-]{40,}$/,
];

function frame(buf, gzip) {
  const body = gzip ? zlib.gzipSync(buf) : buf;
  const out = Buffer.alloc(5 + body.length);
  out.writeUInt8(gzip ? 1 : 0, 0);
  out.writeUInt32BE(body.length, 1);
  body.copy(out, 5);
  return out;
}

// Robin rejects a single content part longer than 127 characters, so long
// prompts are split into word-boundary chunks (each part becomes one span).
const UUID_RE = /[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}/i;

function chunkText(text, max = 110) {
  const out = [];
  let rest = String(text).trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf(" ", max);
    if (cut < Math.floor(max * 0.5)) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out.length ? out : [""];
}

function applyModeAndTaskFlags(inner, parts, modeId, modeEnum, noChip) {
  // 1) Patch numeric model enum in 1000.1.20 AND 1000.1001.1.47 (1=Hydrogen, 3=Neon, 8=Carbon).
  // Without this, Robin ignores the 16-hex string in 1000.1.16 and falls back to Neon (3)!
  const resolvedEnum =
    Number.isInteger(modeEnum) && modeEnum > 0
      ? modeEnum
      : modeId
        ? models.modeEnumForModeId(modeId)
        : null;
  if (resolvedEnum) {
    const f1 = proto.get(inner, 1);
    if (f1) {
      const f1Fields = proto.parse(f1.payload);
      const f20 = proto.get(f1Fields, 20, 0);
      if (f20) f20.value = resolvedEnum;
      else f1Fields.push({ num: 20, wire: 0, value: resolvedEnum });
      if (modeId) {
        const f16 = proto.get(f1Fields, 16, 2);
        if (f16) f16.payload = Buffer.from(modeId, "utf8");
      }
      f1.payload = proto.ser(f1Fields);
    }
    const f47 = proto.get(parts, 47, 0);
    if (f47) f47.value = resolvedEnum;
    else parts.push({ num: 47, wire: 0, value: resolvedEnum });
  }
  // 2) For noChip (non-tool supervisor / plain chat) calls, strip field 26 (=41 Task Mode)
  // so Robin answers directly in ~2-3s instead of burning ~35s in Task Mode planning.
  if (noChip) {
    return parts.filter((f) => f.num !== 26);
  }
  return parts;
}

function buildMessages(prompt, uuid, conversationId, modeId, noChip = false, modeEnum = null) {
  const chunks = chunkText(prompt);

  if (conversationId) {
    // Continuation: captured follow-up envelope, patched with our text + chat id + model enum.
    const msgs = CONT_MSGS.map((b) => Buffer.from(b));
    const top = proto.parse(msgs[0]);
    const ctx = proto.get(top, 1000);
    const inner = proto.parse(ctx.payload);

    const sess = proto.get(inner, 2);
    sess.payload = Buffer.from(sess.payload.toString("utf8").replace(UUID_RE, uuid), "utf8");

    const turn = proto.get(inner, 1001);
    const tf = proto.parse(turn.payload);
    const msg = proto.get(tf, 1);
    let parts = proto.parse(msg.payload);

    const part = proto.get(parts, 1);
    const leaf = proto.parse(part.payload);
    proto.get(leaf, 1).payload = Buffer.from(chunks[0], "utf8");
    part.payload = proto.ser(leaf);
    for (const extra of chunks.slice(1)) {
      parts.push({ num: 2, wire: 2, payload: proto.fld(1, 2, Buffer.from(extra, "utf8")) });
    }

    const ref = proto.get(parts, 46);
    const refInner = proto.parse(ref.payload);
    proto.get(refInner, 1).payload = Buffer.from(conversationId, "utf8");
    ref.payload = proto.ser(refInner);

    parts = applyModeAndTaskFlags(inner, parts, modeId, modeEnum, noChip);
    msg.payload = proto.ser(parts);
    turn.payload = proto.ser(tf);
    ctx.payload = proto.ser(inner);
    msgs[0] = proto.ser(top);
    msgs[2] = proto.fld(1007, 2, proto.fld(1, 2, Buffer.from(prompt, "utf8")));
    return msgs.map((m) => sanitize(Buffer.from(m)));
  }

  // New chat: keep the template's mention chip part intact (that is what routes
  // tool calls to this client's ExecuteRemoteTools stream), then append the
  // prompt as following parts, exactly like the captured turn.
  const top = proto.parse(BASE_MSGS[0]);
  const ctx = proto.get(top, 1000);
  const inner = proto.parse(ctx.payload);

  const sess = proto.get(inner, 2);
  sess.payload = Buffer.from(sess.payload.toString("utf8").replace(UUID_RE, uuid), "utf8");

  const turn = proto.get(inner, 1001);
  const turnFields = proto.parse(turn.payload);
  const msg = proto.get(turnFields, 1);
  let parts = proto.parse(msg.payload);
  if (noChip) {
    // Casual / Hydrogen supervisor prompt: no mention chip, plain text turn.
    const part = proto.get(parts, 1);
    const leaf = proto.parse(part.payload);
    proto.get(leaf, 1).payload = Buffer.from(chunks[0], "utf8");
    part.payload = proto.ser(leaf);
    for (const extra of chunks.slice(1)) {
      parts.push({ num: 2, wire: 2, payload: proto.fld(1, 2, Buffer.from(extra, "utf8")) });
    }
  } else {
    for (const chunk of chunks) {
      parts.push({ num: 2, wire: 2, payload: proto.fld(1, 2, Buffer.from(chunk, "utf8")) });
    }
  }
  parts = applyModeAndTaskFlags(inner, parts, modeId, modeEnum, noChip);
  msg.payload = proto.ser(parts);
  turn.payload = proto.ser(turnFields);
  ctx.payload = proto.ser(inner);

  const msgs = [proto.ser(top), ...BASE_MSGS.slice(1)];
  // msg#2 (1007) carries both the mention routing prefix ("@local-dev-mcp ")
  // and the user prompt text fed to the model on Round 0. Keeping BASE_MSGS[2]
  // verbatim dropped the entire Round-0 prompt so Neon only saw "@local-dev-mcp ".
  const msg2Text =
    noChip || /^\s*@local-dev-mcp\b/i.test(prompt) ? prompt : `@local-dev-mcp ${prompt}`;
  msgs[2] = proto.fld(1007, 2, proto.fld(1, 2, Buffer.from(msg2Text, "utf8")));
  return msgs.map((m) => sanitize(Buffer.from(m)));
}

// Targeted extraction from the streamed turn:
//   1014.1.1.1            conversation id
//   1003.1.4              message text chunk
//   1003.1.6.13.4         thought/step text
//   1003.1.1.5…           rich-content text (final answer blocks)
// Falls back to the heuristic string scan when targeted fields yield nothing.
function fieldOf(buf, num) {
  return proto.get(proto.parse(buf), num);
}

function asText(f) {
  if (!f || f.wire !== 2) return "";
  return f.payload.toString("utf8");
}

function convIdOf(body) {
  try {
    const a = fieldOf(body, 1014);
    if (!a) return null;
    const b = fieldOf(a.payload, 1);
    if (!b) return null;
    const c = fieldOf(b.payload, 1);
    if (!c) return null;
    const id = asText(c);
    return /^c_[0-9a-f]{16}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

function stripJunkPrefix(s) {
  let out = String(s).replace(/^[^A-Za-z0-9#>*\-]+/, "").trim();
  for (let i = 0; i < 6; i++) {
    if (/^[A-Z]\s+[A-Z]\s+[A-Z]/.test(out)) { out = out.replace(/^[A-Z]\s+/, ""); continue; }
    if (/^[A-Z][A-Z][a-z]/.test(out)) { out = out.slice(1); continue; }
    // leading junk lines like "C\nA\n?Checking…" / "B\n@\n>Drafting…"
    const m = out.match(/^[^\S\n]{0,3}[A-Za-z0-9?@>][^\S\n]*\n/);
    if (m && /^[A-Z?@]$/.test(out.slice(0, m[0].trim().length).trim())) { out = out.slice(m[0].length).trim(); continue; }
    const m2 = out.match(/^.{1,3}\n(?=[A-Z][a-z])/);
    if (m2 && !/[a-z]{2,}/.test(m2[0])) { out = out.slice(m2[0].length).trim(); continue; }
    break;
  }
  return out.trim();
}

function targetedText(body) {
  const texts = [];
  const thoughts = [];
  const plans = [];
  let canonicalBest = "";
  let richBest = "";
  const richParas = [];
  let usedModel = "";
  try {
    const top = proto.parse(body);
    for (const f1003 of top.filter((f) => f.num === 1003 && f.wire === 2)) {
      const turnWrap = fieldOf(f1003.payload, 1);
      if (!turnWrap) continue;
      const turn = proto.parse(turnWrap.payload);

      // Actual executed model name reported by Robin (turn.52 = "4 Hydrogen" / "4 Neon" / "4 Carbon",
      // turn.30 = "Used 4 Hydrogen model").
      const m52 = asText(proto.get(turn, 52)).trim();
      const m30 = asText(proto.get(turn, 30)).trim();
      if (m52 && !/^Legacy$/i.test(m52)) usedModel = m52;
      else if (m30 && !/Used Legacy model/i.test(m30)) usedModel = m30;

      // Primary clean answer text: turn.1.2.1 (exact markdown) or turn.1.7 (plain text)
      // or turn.1.4 (legacy candidate text). Zero protobuf wire-byte corruption.
      const t1 = proto.get(turn, 1);
      if (t1) {
        const cand = proto.parse(t1.payload);
        const c2 = proto.get(cand, 2);
        const c2_1 = c2 ? asText(fieldOf(c2.payload, 1)).trim() : "";
        const c7 = asText(proto.get(cand, 7)).trim();
        const c4 = asText(proto.get(cand, 4)).trim();
        for (const clean of [c2_1, c7, c4]) {
          if (clean && clean.length > canonicalBest.length && !/^(HEADER_BLOCK|EXPANDED_|rc_)/.test(clean)) {
            canonicalBest = clean;
          }
        }
        // Fallback rich content (turn.1.5), only used if canonical fields are empty.
        const rc = proto.get(cand, 5);
        if (rc) {
          for (const s of proto.strings(rc.payload, { min: 12 })) {
            const clean = stripJunkPrefix(s)
              .replace(/[A-Za-z]?https?:\/\/www\.google\.com\/search\?q=\S+/gi, "")
              .replace(/\[invalid URL\]/gi, "")
              .trim();
            if (clean.length > richBest.length && !/HEADER_BLOCK|EXPANDED_|placeholder|gstatic|permission to turn on|custom_mcp__|does not control|action_card_content|^\{.*"cwd":/i.test(clean)) richBest = clean;
            if (clean.length >= 12 && !/HEADER_BLOCK|EXPANDED_|placeholder|gstatic|permission to turn on|custom_mcp__|does not control|action_card_content|^\{.*"cwd":/i.test(clean)) richParas.push(clean);
          }
        }
      }

      const t6 = proto.get(turn, 6);
      if (t6) {
        for (const s13 of proto.parse(t6.payload).filter((f) => f.num === 13 && f.wire === 2)) {
          const step = proto.parse(s13.payload);
          const t = asText(proto.get(step, 4));
          if (t.trim()) thoughts.push(t);
          const title = asText(proto.get(step, 9)).trim() || asText(fieldOf((proto.get(step, 3) || {}).payload || Buffer.alloc(0), 3)).trim();
          if (title) plans.push(title);
        }
      }
    }
  } catch {}
  return { texts, thoughts, plans, canonicalBest, richBest, richParas, usedModel };
}

function extractText(msg, seen, prompt = "") {
  const { texts, thoughts, plans, canonicalBest, richBest, richParas, usedModel } = targetedText(msg);
  const out = [];
  for (const raw of texts) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    if (prompt && clean.length >= 30 && prompt.includes(clean.slice(0, 60))) continue;
    if (prompt && clean.length >= 30 && clean.includes(prompt.slice(0, 60))) continue;
    seen.add(clean);
    out.push(clean);
  }
  // Fallback candidates are collected, not streamed: the longest one wins at
  // turn end. Streaming cumulative snapshots is what flooded the chat.
  let fallbackBest = "";
  const ASCII = /^[\x20-\x7E\n\t]*$/;
  for (const s of proto.strings(msg, { min: 40, skip: NOISE })) {
    let clean = s.trim();
    clean = clean.replace(/^[^A-Za-z0-9#>*\-]/, "").trim();
    if (prompt && clean.length >= 30 && prompt.includes(clean.slice(0, 60))) continue;
    if (prompt && clean.length >= 30 && clean.includes(prompt.slice(0, 60))) continue;
    if (clean.length < 40) continue;
    if (!ASCII.test(clean)) continue;
    if ((clean.match(/ /g) || []).length < 5) continue;
    if (/placeholder|gstatic|fonts\.|@local-dev-mcp|HEADER_BLOCK|EXPANDED_/i.test(clean)) continue;
    if (/^\d/.test(clean)) continue;
    if (!/^[A-Za-z]/.test(clean)) continue;
    if (clean.length > fallbackBest.length) fallbackBest = clean;
  }
  return { texts: out, thoughts, plans, canonicalBest, fallbackBest, richBest, richParas, usedModel };
}

class Robin {
  constructor(auth, log = () => {}) {
    this.auth = auth;
    this.log = log;
    this.tools = new ToolHost(log);
    this._mediaCache = new Map();
  }

  async _uploadMedia(token, buf, filename, mimeType) {
    const form = new FormData();
    form.append("file", new Blob([buf], { type: mimeType || "application/octet-stream" }), filename || "attachment");
    const res = await fetch(UPLOAD_URL, {
      method: "POST",
      headers: {
        "Push-ID": UPLOAD_PUSH_ID,
        authorization: `Bearer ${token}`,
      },
      body: form,
    });
    const text = (await res.text()).trim();
    if (!res.ok || !text.includes("/contrib_service/")) {
      throw new Error(`media upload HTTP ${res.status}: ${text.slice(0, 120)}`);
    }
    return text;
  }

  async _processFile(token, fileAtt) {
    try {
      const top = proto.parse(BASE_MSGS[0]);
      const ctxInner = proto.parse(proto.get(top, 1000).payload);
      const ctx1 = sanitize(proto.get(ctxInner, 1).payload);
      const body = Buffer.concat([proto.fld(1, 2, fileAtt), proto.fld(2, 2, ctx1)]);
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const client = http2.connect(`https://${cfg.ROBIN_HOST}:443`);
        const req = client.request(
          {
            ":method": "POST",
            ":path": PROCESS_FILE_PATH,
            ":scheme": "https",
            ":authority": `${cfg.ROBIN_HOST}:443`,
            "content-type": "application/grpc",
            te: "trailers",
            "grpc-encoding": "gzip",
            "grpc-accept-encoding": "gzip",
            "user-agent": cfg.USER_AGENT,
            authorization: `Bearer ${token}`,
            "grpc-timeout": "30000m",
          },
          { endStream: false },
        );
        req.on("trailers", () => done());
        req.on("error", () => {});
        req.on("close", () => {
          try { client.close(); } catch {}
          done();
        });
        req.end(frame(body, true));
        setTimeout(() => {
          try { req.close(); } catch {}
          try { client.close(); } catch {}
          done();
        }, 10000);
      });
    } catch (e) {
      this.log(`ProcessFile warning: ${e.message}`);
    }
  }

  async _attachMedia(token, buf, filename, mimeType) {
    const hash = crypto.createHash("sha256").update(buf).digest("hex");
    const cacheKey = `${hash}:${filename}:${mimeType}`;
    const cached = this._mediaCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) {
      return cached.att;
    }
    const contribPath = await this._uploadMedia(token, buf, filename, mimeType);
    const att = fileAttachment(contribPath, mimeType, filename);
    await this._processFile(token, att);
    this._mediaCache.set(cacheKey, { att, at: Date.now() });
    if (this._mediaCache.size > 64) {
      const oldestKey = this._mediaCache.keys().next().value;
      if (oldestKey) this._mediaCache.delete(oldestKey);
    }
    this.log(`[media] uploaded ${filename} (${mimeType}, ${buf.length}B) -> ${contribPath}`);
    return att;
  }

  async _token() {
    return this.auth.getToken();
  }

  async _registerDevice(token) {
    if (this._registeredAt && Date.now() - this._registeredAt < 10 * 60 * 1000) return;
    try {
      const { device } = require("./device");
      const d = device();
      let servers = [];
      try {
        servers = await this.tools.describeServers(true);
      } catch {}
      const typeEnum = (s) => {
        switch ((s && s.type) || "string") {
          case "boolean": return 4;
          case "array": return 5;
          case "integer": return 2;
          case "number": return 3;
          case "object": return 6;
          default: return 1;
        }
      };
      const argEntry = (name, prop) => {
        const parts = [proto.fld(1, 0, typeEnum(prop))];
        if (prop.format) parts.push(proto.fld(2, 2, Buffer.from(String(prop.format))));
        if (prop.type === "array") {
          const items = prop.items || {};
          const inner = [proto.fld(1, 0, typeEnum(items))];
          if (items.format) inner.push(proto.fld(2, 2, Buffer.from(String(items.format))));
          parts.push(proto.fld(6, 2, Buffer.concat(inner)));
        }
        return proto.fld(7, 2, Buffer.concat([proto.fld(1, 2, Buffer.from(name)), proto.fld(2, 2, Buffer.concat(parts))]));
      };
      const toolEntries = [];
      for (const srv of servers) {
        for (const tool of srv.tools || []) {
          const schema = tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : {};
          const schemaParts = [proto.fld(1, 0, 6)];
          const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
          for (const [argName, prop] of Object.entries(props)) schemaParts.push(argEntry(argName, prop || {}));
          for (const req of schema.required || []) schemaParts.push(proto.fld(8, 2, proto.fld(1, 2, Buffer.from(String(req)))));
          toolEntries.push(
            proto.fld(2, 2, Buffer.concat([
              proto.fld(1, 2, Buffer.from(`custom_local_mcp__${srv.name}:${tool.name}`)),
              proto.fld(2, 2, Buffer.from(tool.description || "")),
              proto.fld(3, 2, Buffer.concat(schemaParts)),
            ])),
          );
        }
      }
      // Context from the captured template, sanitized to this machine's identity.
      const top = proto.parse(BASE_MSGS[0]);
      const ctxInner = proto.parse(proto.get(top, 1000).payload);
      const ctx1 = sanitize(proto.get(ctxInner, 1).payload);
      const os = require("node:os");
      const deviceMsg = Buffer.concat([
        proto.fld(1, 2, Buffer.from(d.name)),
        ...toolEntries,
        proto.fld(3, 2, proto.fld(1, 2, Buffer.from(os.homedir()))),
        proto.fld(6, 2, Buffer.from(d.id)),
        proto.fld(7, 2, Buffer.from("fb02d303c303fa038c04ec03c503", "hex")),
        proto.fld(8, 0, 1),
        proto.fld(9, 2, proto.fld(1, 0, 0)),
      ]);
      const body = Buffer.concat([
        proto.fld(1, 2, ctx1),
        proto.fld(4, 2, proto.fld(1, 2, Buffer.from("1.153.4.1690"))),
        proto.fld(5, 2, deviceMsg),
      ]);
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          this.log(`RegisterDevice status=${status} tools=${toolEntries.length}`);
          resolve();
        };
        const client = http2.connect(`https://${cfg.ROBIN_HOST}:443`);
        const req = client.request(
          {
            ":method": "POST",
            ":path": "/assistant.mobile.robin.notify.GeminiNotifyService/RegisterDevice",
            ":scheme": "https",
            ":authority": `${cfg.ROBIN_HOST}:443`,
            "content-type": "application/grpc",
            te: "trailers",
            "grpc-encoding": "gzip",
            "grpc-accept-encoding": "gzip",
            "user-agent": cfg.USER_AGENT,
            authorization: `Bearer ${token}`,
            "grpc-timeout": "30000m",
          },
          { endStream: false },
        );
        let status = null;
        req.on("trailers", (t) => (status = t && t["grpc-status"]));
        req.on("error", () => {});
        req.on("close", () => {
          try { client.close(); } catch {}
          done();
        });
        req.end(frame(body, true));
        setTimeout(() => {
          try { req.close(); } catch {}
          try { client.close(); } catch {}
          done();
        }, 8000);
      });
      this._registeredAt = Date.now();
    } catch (e) {
      this.log(`RegisterDevice failed: ${e.message}`);
    }
  }

  async _presence(token, conv) {
    const body = Buffer.concat([proto.fld(1, 2, Buffer.from(conv)), proto.fld(2, 0, 1)]);
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const client = http2.connect(`https://${cfg.ROBIN_HOST}:443`);
      const req = client.request(
        {
          ":method": "POST",
          ":path": PRESENCE_PATH,
          ":scheme": "https",
          ":authority": `${cfg.ROBIN_HOST}:443`,
          "content-type": "application/grpc",
          te: "trailers",
          "grpc-encoding": "gzip",
          "grpc-accept-encoding": "gzip",
          "user-agent": cfg.USER_AGENT,
          authorization: `Bearer ${token}`,
          "grpc-timeout": "30000m",
        },
        { endStream: false },
      );
      req.on("trailers", () => done());
      req.on("error", () => {});
      req.on("close", () => {
        try { client.close(); } catch {}
        done();
      });
      req.end(frame(body, true));
      setTimeout(() => {
        try { req.close(); } catch {}
        try { client.close(); } catch {}
        done();
      }, 2500);
    });
  }

  _openTools(token, conv, onTool, onToolStart, isTurnDone = () => false) {
    let closedByCaller = false;
    let reconnects = 0;
    let client = null;
    let req = null;
    let reconnectTimer = null;
    let busy = 0;
    let callSeq = 0;
    const queue = [];
    const outQueue = [];

    const flushOut = () => {
      while (outQueue.length && req && !req.closed && !req.destroyed) {
        try {
          req.write(outQueue[0]);
          outQueue.shift();
        } catch (e) {
          this.log(`[tools-tx] write failed: ${e.message}`);
          break;
        }
      }
    };

    const safeWrite = (payload) => {
      const framed = frame(proto.fld(2, 2, proto.fld(1, 2, payload)), false);
      outQueue.push(framed);
      flushOut();
      return outQueue.length === 0;
    };

    const attachMedia = (buf, filename, mimeType) => this._attachMedia(token, buf, filename, mimeType);

    const runTool = async ({ callId, reqId = "", name, args, argsObj }) => {
      try {
        this.log(`[tools-pump] start ${name}`);
        if (onToolStart) onToolStart({ callId, name, detail: args, argsObj });
        if (name === "list_mcp") {
          const msg = await this.tools.listMcp(reqId);
          safeWrite(msg);
          onTool({ callId, name, status: "ok", detail: "servers listed", output: "servers listed" });
        } else if (name === "execute_mcp") {
          if (typeof this.tools.executeMcpWithMeta === "function") {
            const res = await this.tools.executeMcpWithMeta(args, { callId: reqId, attachMedia });
            safeWrite(res.buf);
            this.log(`[tools-pump] done ${name} ${res.buf.length}B`);
            onTool({
              callId,
              name,
              tool: res.tool,
              toolArgs: res.toolArgs,
              status: res.isError ? "error" : "ok",
              detail: args,
              output: res.outputPreview,
            });
          } else {
            const msg = await this.tools.executeMcp(args, { callId: reqId, attachMedia });
            safeWrite(msg);
            this.log(`[tools-pump] done ${name} ${msg.length}B`);
            onTool({ callId, name, status: "ok", detail: args });
          }
        } else if (name === "view_file" && typeof this.tools.viewFile === "function") {
          const res = await this.tools.viewFile(argsObj || {}, { callId: reqId, attachMedia });
          safeWrite(res.buf);
          this.log(`[tools-pump] done ${name} ${res.buf.length}B`);
          onTool({
            callId,
            name,
            tool: "view_file",
            toolArgs: res.toolArgs,
            status: res.isError ? "error" : "ok",
            detail: args,
            output: res.outputPreview,
          });
        } else {
          const msg = toolResult(name, { error: `unsupported client tool: ${name}` }, { callId: reqId });
          safeWrite(msg);
          this.log(`[tools-pump] unsupported ${name}`);
          onTool({ callId, name, status: "error", detail: `unsupported client tool: ${name}`, output: `unsupported client tool: ${name}` });
        }
      } catch (e) {
        this.log(`[tools-pump] error ${name}: ${e.message}`);
        safeWrite(toolResult(name || "execute_mcp", { error: e.message }, { callId: reqId }));
        onTool({ callId, name, status: "error", detail: e.message, output: e.message });
      }
    };

    const pump = () => {
      // Dispatch queued calls concurrently (capped at 4 in flight) so a slow
      // run_command does not head-of-line block parallel reads or bridge calls.
      while (queue.length && busy < 4) {
        const item = queue.shift();
        busy++;
        runTool(item).finally(() => {
          busy--;
          if (queue.length) pump();
        });
      }
    };

    const connectStream = () => {
      if (closedByCaller || isTurnDone()) return;
      client = http2.connect(`https://${cfg.ROBIN_HOST}:443`);
      client.on("error", (e) => this.log(`[tools-h2] client error: ${e.message}`));
      req = client.request(
        {
          ":method": "POST",
          ":path": TOOLS_PATH,
          ":scheme": "https",
          ":authority": `${cfg.ROBIN_HOST}:443`,
          "content-type": "application/grpc",
          te: "trailers",
          "grpc-accept-encoding": "gzip",
          "user-agent": cfg.USER_AGENT,
          authorization: `Bearer ${token}`,
          // No grpc-timeout: tool stream lives for the whole turn.
        },
        { endStream: false },
      );
      let buf = Buffer.alloc(0);

      req.on("data", (d) => {
        buf = Buffer.concat([buf, d]);
        while (buf.length >= 5) {
          const n = buf.readUInt32BE(1);
          if (buf.length < 5 + n) break;
          let body = buf.subarray(5, 5 + n);
          buf = buf.subarray(5 + n);
          try { body = zlib.gunzipSync(body); } catch {}
          const top = proto.parse(body);
          const call = proto.get(top, 2);
          if (!call) continue;
          const a = proto.get(proto.parse(call.payload), 1);
          if (!a) continue;
          const inner = proto.parse(a.payload);
          const nm = proto.get(inner, 1);
          const idField = proto.get(inner, 2);
          const argsField = proto.get(inner, 3);
          if (nm) {
            reconnects = 0;
            const reqName = nm.payload.toString("utf8");
            const reqId = idField ? idField.payload.toString("utf8") : "";
            let argsObj = {};
            try { if (argsField) argsObj = proto.decodeEntries(argsField.payload); } catch {}
            this.log(`[tools-rx] ${reqName} args=${JSON.stringify(argsObj).slice(0, 220)}`);
            queue.push({ callId: `c_${++callSeq}`, reqId, name: reqName, args: JSON.stringify(argsObj), argsObj });
          }
        }
        pump();
      });
      req.on("error", (e) => {
        this.log(`[tools-h2] stream error: ${e.message}`);
      });
      req.on("close", () => {
        try { client && client.close(); } catch {}
        if (!closedByCaller && !isTurnDone() && reconnects < 5) {
          reconnects++;
          this.log(`[tools-h2] stream closed mid-turn; reconnecting (${reconnects}/5)`);
          reconnectTimer = setTimeout(connectStream, 400 * reconnects);
        }
      });

      req.write(frame(Buffer.concat([proto.fld(1, 2, proto.fld(1, 2, Buffer.from(conv)))]), false));
      flushOut();
    };

    connectStream();
    return {
      close: () => {
        closedByCaller = true;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        try { req && req.close(); } catch {}
        try { client && client.close(); } catch {}
      },
    };
  }

  async chat(prompt, onEvent = {}, opts = {}) {
    const token = await this._token();
    if (!opts.noChip) await this._registerDevice(token);
    const uuid = opts.uuid || crypto.randomUUID().toUpperCase();
    const msgs = buildMessages(prompt, uuid, opts.conversationId, opts.modeId, opts.noChip, opts.modeEnum);
    const seen = new Set([prompt.trim()]);
    let conv = opts.conversationId || null;
    let tools = null;
    let done = false;
    let toolCalls = 0;
    let grpcError = null;
    let usedModel = "";
    let buf = Buffer.alloc(0);
    const texts = [];
    let canonicalBest = "";
    let longestField4 = "";
    let fallbackBest = "";
    let richBest = "";
    const richOrdered = [];

    const ensureTools = (cid) => {
      if (opts.noChip || !cid || tools || done) return;
      tools = this._openTools(
        token,
        cid,
        (ev) => {
          onEvent.tool && onEvent.tool(ev);
        },
        (ev) => {
          toolCalls++;
          onEvent.toolStart && onEvent.toolStart(ev);
        },
        () => done,
      );
    };

    // For continuation turns where conversationId is already known, report
    // presence and open ExecuteRemoteTools BEFORE sending ProcessQuery so the
    // server never races ahead of our tool stream.
    if (conv && !opts.noChip) {
      await this._presence(token, conv).catch(() => {});
      ensureTools(conv);
    }

    const stripJunk = (s) => stripJunkPrefix(s);

    const emit = (raw) => {
      // Field-4 text arrives as cumulative snapshots. Keep only the longest;
      // the message is emitted once at turn end (like the old bridge adapter),
      // never streamed snapshot-by-snapshot.
      const n = stripJunk(raw);
      if (!n) return;
      if (n.length > longestField4.length) longestField4 = n;
    };
    const thoughtSeen = new Set();
    const planSeen = new Set();
    const planEntries = [];
    const emitThought = (raw) => {
      if (!onEvent.thought) return;
      const clean = stripJunk(raw);
      if (!clean || thoughtSeen.has(clean)) return;
      if (/^(HEADER_BLOCK|EXPANDED_)/.test(clean)) return;
      thoughtSeen.add(clean);
      onEvent.thought(clean);
    };

    const client = http2.connect(`https://${cfg.ROBIN_HOST}:443`);
    const req = client.request(
      {
        ":method": "POST",
        ":path": PQ_PATH,
        ":scheme": "https",
        ":authority": `${cfg.ROBIN_HOST}:443`,
        "content-type": "application/grpc",
        te: "trailers",
        "grpc-encoding": "gzip",
        "grpc-accept-encoding": "gzip",
        "user-agent": cfg.USER_AGENT,
        "x-ios-bundle-identifier": cfg.BUNDLE_ID,
        authorization: `Bearer ${token}`,
        "accept-language": "en",
        // No grpc-timeout header: no server-side turn deadline.
      },
      { endStream: false },
    );

    req.on("response", (h) => {
      if (h[":status"] && h[":status"] !== 200) {
        grpcError = `HTTP ${h[":status"]}`;
        onEvent.error && onEvent.error(grpcError);
      }
    });

    req.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 5) {
        const n = buf.readUInt32BE(1);
        if (buf.length < 5 + n) break;
        let body = buf.subarray(5, 5 + n);
        buf = buf.subarray(5 + n);
        try { body = zlib.gunzipSync(body); } catch {}

        if (!conv) {
          conv = convIdOf(body) || (body.toString("latin1").match(/c_[0-9a-f]{16}/) || [])[0] || null;
          if (conv) {
            onEvent.conversation && onEvent.conversation(conv);
            if (!opts.noChip) {
              // Start ExecuteRemoteTools immediately in parallel with ReportClientPresence
              // so we never miss a Round-0 tool dispatch while waiting on presence RTT.
              ensureTools(conv);
              this._presence(token, conv).catch(() => {});
            }
          }
        }
        const { texts: parts, thoughts, plans, canonicalBest: cb, fallbackBest: fb, richBest: rb, richParas: rp, usedModel: um } = extractText(body, seen, prompt);
        if (um) usedModel = um;
        if (cb && cb.length > canonicalBest.length) canonicalBest = cb;
        if (fb && fb.length > fallbackBest.length) fallbackBest = fb;
        if (rb && rb.length > richBest.length) richBest = rb;
        for (const para of rp || []) {
          let clean = para
            .replace(/[A-Za-z]?https?:\/\/www\.google\.com\/search\?q=\S+/gi, "")
            .replace(/\[([^\]]+)\]\((?:[A-Za-z]:|file:|\/)[^)]+\)/g, "$1")
            .trim();
          if (!clean) continue;
          const joinedRich = richOrdered.join("\n");
          if (joinedRich.includes(clean) || joinedRich.includes(clean.slice(0, 80))) continue;
          const dupIdx = richOrdered.findIndex((q) => q.includes(clean.slice(0, 80)) || clean.includes(q.slice(0, 80)));
          if (dupIdx >= 0) {
            if (clean.length > richOrdered[dupIdx].length) richOrdered[dupIdx] = clean;
            continue;
          }
          richOrdered.push(clean);
        }
        for (const t of thoughts) emitThought(t);
        if (onEvent.plan && plans && plans.length) {
          for (const title of plans) {
            const clean = title.replace(/^[^A-Za-z0-9#>*\-]+/, "").trim();
            if (!clean || planSeen.has(clean)) continue;
            planSeen.add(clean);
            planEntries.push(clean);
          }
          onEvent.plan(
            planEntries.map((content, i) => ({
              content,
              priority: "medium",
              status: i === planEntries.length - 1 ? "in_progress" : "completed",
            })),
          );
        }
        for (const t of parts) emit(t);
      }
    });

    if (opts.signal) {
      const onAbort = () => { try { req.close(); } catch {} };
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort);
    }

    req.on("trailers", (t) => {
      const st = t && t["grpc-status"];
      if (st && st !== "0") {
        grpcError = `grpc ${st}: ${(t["grpc-message"] || "").slice(0, 120)}`;
        onEvent.error && onEvent.error(grpcError);
      }
    });

    req.on("error", (e) => {
      grpcError = e.message;
      onEvent.error && onEvent.error(e.message);
    });

    const finished = new Promise((resolve) => {
      req.on("close", () => {
        done = true;
        tools && tools.close();
        try { client.close(); } catch {}
        const richJoined = richOrdered
          .reduce((acc, para) => {
            const prev = acc[acc.length - 1];
            if (prev && !/[.!?:—:-]$/.test(prev.trim()) && /^[a-z0-9]/.test(para.trim())) {
              acc[acc.length - 1] = prev.trim() + " " + para.trim();
            } else {
              acc.push(para);
            }
            return acc;
          }, [])
          .join("\n\n");
        // Prefer the canonical raw markdown field (turn.1.2.1 / turn.1.7) verbatim
        // with zero regex mangling or protobuf tag corruption. Only fall back to
        // richOrdered / longestField4 / fallbackBest if canonicalBest is absent.
        let finalText = canonicalBest;
        if (!finalText) {
          const finalTextRaw = [richJoined, longestField4, fallbackBest]
            .filter(Boolean)
            .sort((a, b) => b.length - a.length)[0] || "";
          finalText = finalTextRaw;
        }
        if (finalText) {
          texts.push(finalText);
          onEvent.text && onEvent.text(finalText);
        }
        resolve({
          text: texts.join("\n\n"),
          conversationId: conv || opts.conversationId || null,
          uuid,
          toolCalls,
          grpcError,
          usedModel: usedModel || null,
        });
      });
      // No client-side turn timeout: turns run until the stream ends or the
      // caller aborts via opts.signal.
    });

    for (const m of msgs) req.write(frame(m, true));
    req.end();
    return finished;
  }

  close() {
    this.tools.closeAll();
  }
}

Robin.buildMessages = buildMessages;
module.exports = Robin;

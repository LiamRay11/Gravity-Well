// Per-user OAuth: PKCE loopback sign-in, token store, silent refresh.

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const cfg = require("../config");

const b64url = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

class Auth {
  constructor(dataDir, openExternal, log = () => {}) {
    this.dir = dataDir;
    this.openExternal = openExternal || (() => {});
    this.log = log;
    this.file = path.join(dataDir, "tokens.json");
    this.cache = this._read();
  }

  clientSecret() {
    // settings.json override > env > bundled default (rotation without rebuild)
    try {
      const s = JSON.parse(fs.readFileSync(path.join(this.dir, "settings.json"), "utf8"));
      if (s.clientSecret) return s.clientSecret;
    } catch {}
    return process.env.GLMCP_CLIENT_SECRET || cfg.CLIENT_SECRET;
  }

  setClientSecret(secret) {
    fs.mkdirSync(this.dir, { recursive: true });
    let s = {};
    try { s = JSON.parse(fs.readFileSync(path.join(this.dir, "settings.json"), "utf8")); } catch {}
    if (secret) s.clientSecret = secret; else delete s.clientSecret;
    fs.writeFileSync(path.join(this.dir, "settings.json"), JSON.stringify(s, null, 2));
  }

  _read() {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      return null;
    }
  }

  _write(t) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(t, null, 2));
    this.cache = t;
  }

  status() {
    const t = this.cache;
    if (!t) return { signedIn: false };
    return {
      signedIn: Boolean(t.refresh_token || t.access_token),
      email: t.email || null,
      expiresInSec: t.expiresAt ? Math.round((t.expiresAt - Date.now()) / 1000) : null,
      scopeCount: t.scope ? String(t.scope).split(" ").length : 0,
    };
  }

  async _exchange(params) {
    const body = new URLSearchParams({
      client_id: cfg.CLIENT_ID,
      client_secret: this.clientSecret(),
      ...params,
    });
    const res = await fetch(cfg.TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.error) {
      throw new Error(`token endpoint ${res.status}: ${j.error || ""} ${j.error_description || ""}`.trim());
    }
    return j;
  }

  async signIn() {
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
    const state = b64url(crypto.randomBytes(12));
    const redirect = `http://127.0.0.1:${cfg.LOOPBACK_PORT}/`;

    const url = new URL(cfg.AUTH_URL);
    url.searchParams.set("client_id", cfg.CLIENT_ID);
    url.searchParams.set("redirect_uri", redirect);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", cfg.SCOPES.join(" "));
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("state", state);

    const code = await new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const u = new URL(req.url, redirect);
        const err = u.searchParams.get("error");
        const c = u.searchParams.get("code");
        res.writeHead(200, { "content-type": "text/html" });
        res.end(err ? "<h2>Sign-in failed</h2>" : "<h2>Signed in</h2><p>You can close this tab.</p>");
        server.close();
        if (err) reject(new Error(`${err} ${u.searchParams.get("error_description") || ""}`.trim()));
        else resolve(c);
      });
      server.listen(cfg.LOOPBACK_PORT, "127.0.0.1", () => this.openExternal(url.toString()));
      const timer = setTimeout(() => {
        try { server.close(); } catch {}
        reject(new Error("sign-in timed out"));
      }, 300000);
      server.on("close", () => clearTimeout(timer));
    });

    const tok = await this._exchange({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
    });
    this._write({
      ...tok,
      refresh_token: tok.refresh_token || (this.cache && this.cache.refresh_token),
      expiresAt: Date.now() + (tok.expires_in || 3600) * 1000,
    });
    return this.status();
  }

  async getToken(force = false) {
    const t = this.cache;
    if (!t) throw new Error("not signed in");
    if (!force && t.access_token && t.expiresAt && Date.now() < t.expiresAt - 120000) return t.access_token;
    if (!t.refresh_token) throw new Error("no refresh token; sign in again");
    const fresh = await this._exchange({ grant_type: "refresh_token", refresh_token: t.refresh_token });
    this._write({
      ...t,
      ...fresh,
      refresh_token: t.refresh_token,
      expiresAt: Date.now() + (fresh.expires_in || 3600) * 1000,
    });
    return fresh.access_token;
  }

  signOut() {
    try { fs.unlinkSync(this.file); } catch {}
    this.cache = null;
    return this.status();
  }
}

module.exports = Auth;

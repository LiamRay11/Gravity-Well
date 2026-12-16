#!/usr/bin/env node
// ACP provider entry point: T3 Code spawns this and talks JSON-RPC over stdio.
// Shares sign-in with the GUI app (config.DATA_DIR).

const path = require("node:path");
const cfg = require("./config");
const Auth = require("./lib/auth");
const Robin = require("./lib/robin");
const { AcpServer } = require("./lib/acp");

const log = (m) => process.stderr.write(`[acp] ${m}\n`);

const { exec, spawn } = require("node:child_process");

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      exec(`start "" "${url}"`, { shell: "cmd.exe" }, () => {});
      return;
    }
    if (process.platform === "darwin") {
      const child = spawn("open", [url], { detached: true, stdio: "ignore" });
      child.on("error", () => {});
      child.unref();
      return;
    }
    const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    child.on("error", () => {
      try {
        const fb = spawn("gio", ["open", url], { detached: true, stdio: "ignore" });
        fb.on("error", () => {});
        fb.unref();
      } catch {}
    });
    child.unref();
  } catch {}
}

const auth = new Auth(cfg.DATA_DIR, (url) => {
  log("sign-in required; opening browser");
  log(url);
  // Works without Electron/GUI.
  openBrowser(url);
});
const server = new AcpServer({ auth, Robin, dataDir: cfg.DATA_DIR, log });

process.on("uncaughtException", (e) => log(`uncaught: ${e.message}`));
process.on("unhandledRejection", (e) => log(`unhandled: ${e && e.message}`));

const shutdown = () => {
  try { server.robin && server.robin.close(); } catch {}
  setTimeout(() => process.exit(0), 100);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("exit", () => { try { server.robin && server.robin.close(); } catch {} });

// T3 terminates the provider by closing stdin. Electron-as-node does not always
// deliver an 'end' event, so poll the stream state as well. Never exit while a
// turn is active.
process.stdin.on("end", () => { if (!server.active.size) shutdown(); });
process.stdin.on("close", () => { if (!server.active.size) shutdown(); });
setInterval(() => {
  if (server.active.size) return;
  const s = process.stdin;
  if (s.readableEnded || s.destroyed) shutdown();
}, 2000).unref();

// Optional idle watchdog (off by default): only exits when explicitly configured
// via GLMCP_ACP_IDLE_MS>0 AND no turn is active. Outgoing activity (thoughts,
// tool cards, message chunks) counts as activity, so long turns never trip it.
const IDLE_EXIT_MS = Number(process.env.GLMCP_ACP_IDLE_MS || 0);
if (IDLE_EXIT_MS > 0) {
  setInterval(() => {
    if (server.active.size) return;
    if (Date.now() - server.lastActivity > IDLE_EXIT_MS) {
      log("idle timeout; exiting");
      shutdown();
    }
  }, 30000).unref();
}

server.run();

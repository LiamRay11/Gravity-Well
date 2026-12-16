const { app, BrowserWindow, ipcMain, shell } = require("electron");
const path = require("node:path");
const Auth = require("./lib/auth");
const Robin = require("./lib/robin");

let win = null;
let auth = null;
let robin = null;

function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(" ")}`;
  console.log(line);
  if (win && !win.isDestroyed()) win.webContents.send("log", line);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1000,
    height: 720,
    backgroundColor: "#111317",
    title: "Gravity Well 2.0",
    icon: path.join(__dirname, "build", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, "ui", "index.html"));
  win.on("closed", () => (win = null));
}

app.whenReady().then(() => {
  auth = new Auth(require("./config").DATA_DIR, (url) => shell.openExternal(url), log);
  robin = new Robin(auth, log);

  ipcMain.handle("auth:status", () => ({ ...auth.status(), secretOverride: Boolean(auth.clientSecret() && auth.clientSecret() !== require("./config").CLIENT_SECRET) }));
  ipcMain.handle("auth:signin", async () => {
    log("opening browser for Google sign-in…");
    const s = await auth.signIn();
    log("signed in", s.email || "");
    return s;
  });
  ipcMain.handle("auth:setsecret", (_e, secret) => {
    auth.setClientSecret(secret && secret.trim() ? secret.trim() : null);
    log(secret ? "client secret override saved" : "client secret override cleared");
    return auth.status();
  });
  ipcMain.handle("auth:signout", () => {
    const s = auth.signOut();
    log("signed out");
    return s;
  });

  ipcMain.handle("chat:send", async (_e, prompt) => {
    log("turn:", prompt.slice(0, 80));
    try {
      return await robin.chat(prompt, {
        text: (t) => win && win.webContents.send("chat:text", t),
        tool: (ev) => {
          log(`tool ${ev.name} ${ev.status}`);
          win && win.webContents.send("chat:tool", ev);
        },
        conversation: (c) => win && win.webContents.send("chat:conversation", c),
        error: (m) => {
          log("error:", m);
          win && win.webContents.send("chat:error", m);
        },
      });
    } catch (e) {
      log("turn failed:", e.message);
      win && win.webContents.send("chat:error", e.message);
      return "";
    }
  });

  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  robin && robin.close();
  if (process.platform !== "darwin") app.quit();
});

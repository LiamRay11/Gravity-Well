const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  authStatus: () => ipcRenderer.invoke("auth:status"),
  signIn: () => ipcRenderer.invoke("auth:signin"),
  signOut: () => ipcRenderer.invoke("auth:signout"),
  setSecret: (s) => ipcRenderer.invoke("auth:setsecret", s),
  send: (prompt) => ipcRenderer.invoke("chat:send", prompt),
  onText: (cb) => ipcRenderer.on("chat:text", (_e, t) => cb(t)),
  onTool: (cb) => ipcRenderer.on("chat:tool", (_e, t) => cb(t)),
  onConversation: (cb) => ipcRenderer.on("chat:conversation", (_e, c) => cb(c)),
  onError: (cb) => ipcRenderer.on("chat:error", (_e, m) => cb(m)),
  onLog: (cb) => ipcRenderer.on("log", (_e, m) => cb(m)),
});

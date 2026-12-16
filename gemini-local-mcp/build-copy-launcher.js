// electron-builder --dir drops extraFiles on rebuild; restore them here.
// Also ships a real node.exe so T3 can launch the ACP provider directly
// (T3 launches ACP commands without a shell, so .cmd wrappers are rejected).
const fs = require("node:fs");
const path = require("node:path");
const { execSync } = require("node:child_process");
const dist = path.join(__dirname, "dist", "win-unpacked");
fs.mkdirSync(dist, { recursive: true });
fs.copyFileSync(path.join(__dirname, "packaged-acp.cmd"), path.join(dist, "acp.cmd"));
let nodeExe = null;
for (const cand of [
  path.join(process.env.ProgramFiles || "C:/Program Files", "nodejs", "node.exe"),
  "C:/Program Files/nodejs/node.exe",
]) {
  if (fs.existsSync(cand)) { nodeExe = cand; break; }
}
if (!nodeExe) {
  try { nodeExe = execSync("where.exe node", { encoding: "utf8" }).split(/\r?\n/)[0].trim(); } catch {}
}
if (nodeExe && fs.existsSync(nodeExe)) {
  fs.copyFileSync(nodeExe, path.join(dist, "node.exe"));
  console.log("copied node.exe <-", nodeExe);
} else {
  console.log("WARN: node.exe not found; ACP registration must use a system node");
}
console.log("copied acp.cmd");

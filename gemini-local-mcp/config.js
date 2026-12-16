// Static configuration for the Gemini (Robin) client.
//
// The client id/secret are the app identity Google ships inside its own desktop
// client. The secret is stored there single-byte-XOR obfuscated (key 0x5a) at
// 0x0f735ba8 in Gemini 1.153.4.1690, i.e. it is fixed per client, not per user
// or per login. Override it below (or at runtime in settings) if Google rotates
// it; the extraction is reproducible.
const path = require("node:path");
const os = require("node:os");

function resolveDataDir() {
  if (process.env.GLMCP_DATA_DIR) return process.env.GLMCP_DATA_DIR;
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || os.homedir(), "gemini-local-mcp");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "gemini-local-mcp");
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "gemini-local-mcp");
}

module.exports = {
  // Shared by the GUI and the ACP provider so one sign-in covers both.
  DATA_DIR: resolveDataDir(),
  CLIENT_ID: "839509190550-l232s7lupkp6f57818eshd7u4sl4920h.apps.googleusercontent.com",
  CLIENT_SECRET: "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",

  SCOPES: [
    "openid",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
    "https://www.googleapis.com/auth/assistant",
    "https://www.googleapis.com/auth/gemini",
    "https://www.googleapis.com/auth/aicode",
    "https://www.googleapis.com/auth/cclog",
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/experimentsandconfigs",
    "https://www.googleapis.com/auth/mobile_user_preferences",
    "https://www.googleapis.com/auth/drive",
    "https://www.googleapis.com/auth/calendar",
  ],

  ROBIN_HOST: "robinfrontend-pa.googleapis.com",
  TOKEN_URL: "https://oauth2.googleapis.com/token",
  AUTH_URL: "https://accounts.google.com/o/oauth2/v2/auth",
  LOOPBACK_PORT: 53682,
  USER_AGENT: "JanusMacOS grpc-swift grpc-objc",
  BUNDLE_ID: "com.google.GeminiMacOS",
};

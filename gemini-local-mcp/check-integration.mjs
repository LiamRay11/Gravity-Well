// Verify the new bundled server through the app's own MCP client and tool host.
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const McpStdio = require("./lib/mcp.js");
const { ToolHost } = require("./lib/tools.js");

const script = path.resolve("servers/local.js");
const c = new McpStdio(process.execPath, [script], {});
await c.connect();
const tools = await c.listTools();
console.log("tools:", tools.length, "->", tools.map((t) => t.name).join(", "));
console.log("pwd ->", (await c.callTool("pwd", {})).split("\n")[0]);
console.log("read_file ->", (await c.callTool("read_file", { path: "package.json", start: 1, end: 2 })).slice(0, 120));
c.close();

const host = new ToolHost((m) => console.log("[host]", m));
const servers = await host.describeServers();
console.log("servers:", JSON.stringify(servers.map((s) => ({ name: s.name, tools: s.tools.length }))));
const msg = await host.executeMcp(JSON.stringify({ server: "local", tool: "win_info", arguments: {} }));
console.log("executeMcp encoded bytes:", msg.length);
host.closeAll();

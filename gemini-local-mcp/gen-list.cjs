const fs = require("fs");
const { ToolHost } = require("./lib/tools.js");
(async () => {
  const h = new ToolHost(() => {});
  const msg = await h.listMcp();
  fs.writeFileSync("probe-ours.bin", msg);
  console.log("ours bytes:", msg.length);
  const servers = await h.describeServers();
  for (const s of servers) console.log("server:", s.name, "tools:", s.tools.length, "first:", s.tools[0] && s.tools[0].name);
  h.closeAll();
  process.exit(0);
})();

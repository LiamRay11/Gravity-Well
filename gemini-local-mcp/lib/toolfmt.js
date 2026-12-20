// Shared tool-event formatting helpers for ACP & Hypervisor so tool cards and
// rolling live status updates show crisp human-readable actions instead of
// raw "execute_mcp" wrappers.

const path = require("node:path");

function shortPath(p) {
  const s = String(p || "").trim();
  if (!s) return "";
  const norm = s.replace(/\\/g, "/");
  const parts = norm.split("/").filter(Boolean);
  if (parts.length <= 2) return norm;
  return parts.slice(-2).join("/");
}

function clip(s, max = 72) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  return t.slice(0, Math.max(8, max - 1)) + "…";
}

function parseToolEvent(ev) {
  if (!ev) return { toolName: "tool", toolArgs: {}, title: "tool", kind: "other", isMcp: false };
  const rawName = String(ev.name || "tool");
  let toolName = ev.tool ? String(ev.tool) : rawName;
  let toolArgs = ev.toolArgs && typeof ev.toolArgs === "object" ? ev.toolArgs : null;
  let isMcp = rawName === "execute_mcp";

  if (isMcp && (!ev.tool || !toolArgs)) {
    let obj = ev.argsObj && typeof ev.argsObj === "object" ? ev.argsObj : null;
    if (!obj && ev.detail) {
      try {
        obj = typeof ev.detail === "string" ? JSON.parse(ev.detail) : ev.detail;
      } catch {}
    }
    if (obj && typeof obj === "object") {
      const tn = obj.ToolName || obj.toolName || obj.tool_name || obj.tool || obj.name;
      if (tn) toolName = String(tn);
      const ta = obj.Arguments || obj.arguments || obj.args || obj.input || obj.params;
      if (ta && typeof ta === "object") toolArgs = ta;
    }
  }
  if (!toolArgs && !isMcp) {
    let obj = ev.argsObj && typeof ev.argsObj === "object" ? ev.argsObj : null;
    if (!obj && ev.detail) {
      try {
        obj = typeof ev.detail === "string" ? JSON.parse(ev.detail) : ev.detail;
      } catch {}
    }
    if (obj && typeof obj === "object") toolArgs = obj;
  }
  toolArgs = toolArgs || {};

  const lower = toolName.toLowerCase();
  let kind = "other";
  if (["read_file", "view_file", "ls", "pwd", "read_image", "read_pdf"].includes(lower)) kind = "read";
  else if (["edit_file", "write_file"].includes(lower)) kind = "edit";
  else if (["grep_files", "find_files"].includes(lower)) kind = "search";
  else if (["run_command", "background_job", "git_ops", "ssh_run", "windows_bridge", "system_ops", "scp_sync", "serial_ops"].includes(lower)) kind = "execute";
  else if (lower === "http_request") kind = "fetch";
  else if (lower === "manage_path") {
    const act = String(toolArgs.action || "").toLowerCase();
    kind = act === "delete" || act === "remove" || act === "rm" ? "delete" : act === "move" || act === "rename" ? "move" : "edit";
  }

  let title = toolName;
  if (lower === "list_mcp") {
    title = "Discover local MCP tools";
  } else if (lower === "read_file" || lower === "view_file") {
    const target = shortPath(
      toolArgs.AbsolutePath || toolArgs.absolute_path || toolArgs.path || toolArgs.file_path || toolArgs.file,
    );
    const sLine = toolArgs.StartLine ?? toolArgs.start_line;
    const eLine = toolArgs.EndLine ?? toolArgs.end_line;
    const range = sLine || eLine ? `:${sLine || 1}-${eLine || ""}` : "";
    const verb = lower === "view_file" ? "View" : "Read";
    title = target ? `${verb} ${target}${range}` : `${verb} file`;
  } else if (lower === "read_image") {
    const target = shortPath(toolArgs.path || toolArgs.file_path || toolArgs.file);
    title = target ? `View ${target}` : "View image";
  } else if (lower === "edit_file") {
    const target = shortPath(toolArgs.path || toolArgs.file_path || toolArgs.file);
    title = target ? `Edit ${target}` : "Edit file";
  } else if (lower === "write_file") {
    const target = shortPath(toolArgs.path || toolArgs.file_path || toolArgs.file);
    title = target ? `Write ${target}` : "Write file";
  } else if (lower === "ls") {
    const target = shortPath(toolArgs.path || toolArgs.dir);
    title = target ? `List ${target}` : "List directory";
  } else if (lower === "pwd") {
    title = "Check working directory";
  } else if (lower === "cd") {
    const target = shortPath(toolArgs.path || toolArgs.dir);
    title = target ? `Change dir → ${target}` : "Change directory";
  } else if (lower === "grep_files") {
    const q = clip(toolArgs.pattern || toolArgs.query || toolArgs.regex || "", 40);
    const where = shortPath(toolArgs.path || toolArgs.dir);
    title = q ? `Grep "${q}"${where ? ` in ${where}` : ""}` : "Search files";
  } else if (lower === "find_files") {
    const q = clip(toolArgs.pattern || toolArgs.glob || toolArgs.name || "", 40);
    title = q ? `Find ${q}` : "Find files";
  } else if (lower === "run_command") {
    const cmd = clip(toolArgs.command || toolArgs.cmd || "", 68);
    title = cmd ? `Run: ${cmd}` : "Run command";
  } else if (lower === "background_job") {
    const act = toolArgs.action || "manage";
    const cmd = clip(toolArgs.command || toolArgs.job_id || "", 50);
    title = cmd ? `Job (${act}): ${cmd}` : `Background job (${act})`;
  } else if (lower === "git_ops") {
    const sub = toolArgs.action || toolArgs.command || toolArgs.op || "status";
    title = `Git ${clip(sub, 48)}`;
  } else if (lower === "manage_path") {
    const act = toolArgs.action || "manage";
    const target = shortPath(toolArgs.path || toolArgs.src || toolArgs.target);
    title = target ? `${act} ${target}` : `manage_path (${act})`;
  } else if (lower === "delegate_task") {
    const titleArg = clip(toolArgs.title || toolArgs.role || "subagent", 52);
    const mdl = toolArgs.target && toolArgs.target.model ? ` (${toolArgs.target.model})` : "";
    title = `Delegate: ${titleArg}${mdl}`;
  } else if (lower === "t3_claim_task") {
    title = "Claim task";
  } else if (lower === "t3_report_progress") {
    const msg = clip(toolArgs.message_chunk || toolArgs.thought || "", 56);
    title = msg ? `Progress: ${msg}` : "Report progress";
  } else if (lower === "t3_check_messages") {
    title = "Check task messages";
  } else if (lower === "t3_complete_task") {
    title = "Complete task";
  } else if (lower === "t3_fail_task") {
    title = "Report task failure";
  } else if (toolArgs.path || toolArgs.file) {
    title = `${toolName} ${shortPath(toolArgs.path || toolArgs.file)}`;
  } else if (toolArgs.url) {
    title = `${toolName} ${clip(toolArgs.url, 56)}`;
  }

  return { toolName, toolArgs, title, kind, isMcp };
}

module.exports = { parseToolEvent, shortPath, clip };

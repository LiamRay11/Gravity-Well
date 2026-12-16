#!/usr/bin/env python3
"""
mcp_worker.py — Worker-side MCP stdio server for Google Gemini Desktop Task Mode.

Registered in `C:\\Users\\LiamRay10\\.gemini\\config\\mcp_config.json` right beside
`local-dev-mcp`. Gives Gemini Desktop Task Mode tools to poll/claim queued tasks
from T3 Code, stream live thoughts/plans/tool-status/chunks back to T3 Code,
receive mid-task steering or cancellation signals, and submit final results.
"""

from __future__ import annotations

import json
import time
from typing import Any

from bridge_store import BridgeStore
from jsonrpc_stdio import StdioJsonRpc

SUPPORTED_MCP_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
DEFAULT_MCP_VERSION = "2025-06-18"

SERVER_INSTRUCTIONS = """
gemini-task-bridge (Worker Side) connects Google Gemini Desktop Task Mode directly to T3 Code.

Recommended Worker Loop:
1. Call `wait_for_task(worker_id="gemini-desktop-1", timeout_seconds=45)` to claim the next queued task from T3 Code.
   - If status is "idle", call `wait_for_task` again if you are running a continuous worker session.
   - If status is "claimed", inspect `task.cwd`, `task.prompt`, `task.model_id`, `task.profile`, and `task.session_history`.
2. Execute the task using your local MCP tools (`local-dev-mcp`, `windows-computer-use`, etc.) in `task.cwd`.
3. Stream progress to the T3 Code thread using `report_progress(task_id=..., thought=..., plan_entries=..., tool_title=..., message_chunk=...)`.
   - Always check `cancel_requested` and `messages` returned by `report_progress` or `check_messages`.
   - If `cancel_requested` is true, stop work cleanly.
4. When done, call `complete_task(task_id=..., final_response=..., summary=..., artifacts=...)`.
   - If blocked or unrecoverable, call `fail_task(task_id=..., error=...)`.
5. Loop back to `wait_for_task` if continuing to serve T3 Code!
""".strip()

TOOLS: list[dict[str, Any]] = [
    {
        "name": "worker_heartbeat",
        "description": "Register or refresh this Gemini Desktop Task Mode worker's online status and view queue depth.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "worker_id": {"type": "string", "description": "Stable worker identifier (default: 'gemini-desktop-1')."},
                "name": {"type": "string", "description": "Human-readable worker name."},
                "capabilities": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional list of tools/capabilities available to this worker (e.g. ['local-dev-mcp', 'windows-computer-use']).",
                },
            },
        },
    },
    {
        "name": "wait_for_task",
        "description": "Long-poll for the next queued T3 Code task and atomically claim it. Returns immediately when a task arrives, or {status: 'idle'} after timeout_seconds.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "worker_id": {"type": "string", "description": "Stable worker identifier (default: 'gemini-desktop-1')."},
                "timeout_seconds": {
                    "type": "number",
                    "description": "Max seconds to wait before returning idle (default: 45, max: 120).",
                },
                "capabilities": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Capabilities advertised by this worker.",
                },
            },
        },
    },
    {
        "name": "list_pending_tasks",
        "description": "Inspect queued or running tasks from T3 Code without claiming them.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "status": {
                    "type": "string",
                    "enum": ["queued", "running", "completed", "failed", "cancelled", "all"],
                    "description": "Filter by task status (default: 'queued').",
                },
                "limit": {"type": "integer", "description": "Max tasks to return (default: 20)."},
            },
        },
    },
    {
        "name": "claim_task",
        "description": "Claim a specific queued task by task_id.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "description": "Task ID to claim."},
                "worker_id": {"type": "string", "description": "Worker ID claiming the task (default: 'gemini-desktop-1')."},
            },
            "required": ["task_id"],
        },
    },
    {
        "name": "report_progress",
        "description": "Stream live thoughts, plan updates, tool activity, or partial output chunks directly into the waiting T3 Code thread. Also returns cancel_requested and any mid-task messages from T3 Code.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "description": "Active task ID."},
                "worker_id": {"type": "string", "description": "Worker ID (optional)."},
                "thought": {"type": "string", "description": "Progress note / reasoning update shown in T3 Code's thought stream."},
                "message_chunk": {"type": "string", "description": "Partial answer markdown streamed directly into T3 Code's assistant response."},
                "plan_entries": {
                    "type": "array",
                    "description": "Full current plan list rendered in T3 Code's plan UI.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "content": {"type": "string"},
                            "status": {"type": "string", "enum": ["pending", "in_progress", "completed"]},
                            "priority": {"type": "string", "enum": ["high", "medium", "low"]},
                        },
                        "required": ["content", "status"],
                    },
                },
                "tool_call_id": {"type": "string", "description": "Stable ID for a tool activity item in T3 Code."},
                "tool_title": {"type": "string", "description": "Human-readable title of a local tool step being run."},
                "tool_kind": {
                    "type": "string",
                    "enum": ["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "other"],
                },
                "tool_status": {
                    "type": "string",
                    "enum": ["pending", "in_progress", "completed", "failed"],
                },
                "tool_output": {"description": "Optional brief summary/output for a completed tool_call_update."},
            },
            "required": ["task_id"],
        },
    },
    {
        "name": "check_messages",
        "description": "Check whether T3 Code requested cancellation or sent any mid-task follow-up/steering messages for this task.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "description": "Active task ID."},
                "worker_id": {"type": "string", "description": "Worker ID (optional)."},
            },
            "required": ["task_id"],
        },
    },
    {
        "name": "complete_task",
        "description": "Mark a task completed and deliver the final Markdown response back to the T3 Code thread (and any waiting MCP client).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "description": "Task ID to complete."},
                "final_response": {"type": "string", "description": "Final Markdown response to show in T3 Code."},
                "summary": {"type": "string", "description": "Optional short one-line summary."},
                "artifacts": {
                    "type": "array",
                    "description": "Optional list of created/modified files or artifacts.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string"},
                            "description": {"type": "string"},
                        },
                    },
                },
                "worker_id": {"type": "string", "description": "Worker ID (optional)."},
            },
            "required": ["task_id", "final_response"],
        },
    },
    {
        "name": "fail_task",
        "description": "Mark a task failed with an error explanation (and optional partial response).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "description": "Task ID to fail."},
                "error": {"type": "string", "description": "Reason the task failed or was blocked."},
                "partial_response": {"type": "string", "description": "Optional partial progress/results collected before failure."},
                "worker_id": {"type": "string", "description": "Worker ID (optional)."},
            },
            "required": ["task_id", "error"],
        },
    },
]


def _ok_result(data: dict[str, Any]) -> dict[str, Any]:
    return {
        "content": [{"type": "text", "text": json.dumps(data, indent=2, ensure_ascii=False)}],
        "isError": False,
    }


def _err_result(message: str) -> dict[str, Any]:
    return {
        "content": [{"type": "text", "text": json.dumps({"error": message}, indent=2, ensure_ascii=False)}],
        "isError": True,
    }


class GeminiWorkerMcpServer:
    def __init__(self, store: BridgeStore, rpc: StdioJsonRpc) -> None:
        self.store = store
        self.rpc = rpc

    def _call_tool(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        if name == "worker_heartbeat":
            wid = str(args.get("worker_id") or "gemini-desktop-1")
            worker = self.store.register_worker(
                wid,
                name=args.get("name"),
                capabilities=args.get("capabilities"),
                status="idle",
            )
            summary = self.store.get_summary()
            return _ok_result(
                {
                    "worker": worker,
                    "queued_count": summary["task_counts"].get("queued", 0),
                    "running_count": summary["task_counts"].get("running", 0),
                    "db_path": summary["db_path"],
                }
            )

        if name == "wait_for_task":
            wid = str(args.get("worker_id") or "gemini-desktop-1")
            timeout = min(max(float(args.get("timeout_seconds", 45)), 0.0), 120.0)
            caps = args.get("capabilities")
            deadline = time.monotonic() + timeout
            last_hb = 0.0
            while True:
                task = self.store.claim_next_task(wid, capabilities=caps)
                if task is not None:
                    return _ok_result({"status": "claimed", "worker_id": wid, "task": task})
                now = time.monotonic()
                if now >= deadline:
                    self.store.register_worker(wid, capabilities=caps, status="idle")
                    return _ok_result(
                        {
                            "status": "idle",
                            "worker_id": wid,
                            "queued_count": len(self.store.list_tasks(status="queued", limit=50)),
                            "hint": "No queued T3 Code tasks arrived within timeout_seconds. Call wait_for_task again to keep listening.",
                        }
                    )
                if now - last_hb >= 5.0:
                    self.store.register_worker(wid, capabilities=caps, status="polling")
                    last_hb = now
                time.sleep(min(0.25, max(0.05, deadline - now)))

        if name == "list_pending_tasks":
            status = str(args.get("status") or "queued")
            limit = int(args.get("limit", 20))
            tasks = self.store.list_tasks(status=None if status == "all" else status, limit=limit)
            return _ok_result({"tasks": tasks, "count": len(tasks)})

        if name == "claim_task":
            tid = str(args.get("task_id") or "").strip()
            wid = str(args.get("worker_id") or "gemini-desktop-1")
            if not tid:
                return _err_result("task_id is required")
            task = self.store.claim_next_task(wid, task_id=tid)
            if task is None:
                return _err_result(f"Task '{tid}' could not be claimed (not found, already running, or cancelled)")
            return _ok_result({"status": "claimed", "worker_id": wid, "task": task})

        if name == "report_progress":
            tid = str(args.get("task_id") or "").strip()
            wid = args.get("worker_id")
            if not tid:
                return _err_result("task_id is required")
            emitted: list[str] = []
            last_meta: dict[str, Any] | None = None

            if args.get("thought"):
                last_meta = self.store.append_event(tid, "thought", {"text": str(args["thought"])}, worker_id=wid)
                emitted.append("thought")
            if args.get("message_chunk"):
                last_meta = self.store.append_event(tid, "chunk", {"text": str(args["message_chunk"])}, worker_id=wid)
                emitted.append("chunk")
            if isinstance(args.get("plan_entries"), list):
                last_meta = self.store.append_event(tid, "plan", {"entries": args["plan_entries"]}, worker_id=wid)
                emitted.append("plan")
            if args.get("tool_title") or args.get("tool_call_id"):
                tc_status = str(args.get("tool_status") or "in_progress")
                ev_type = "tool_call" if tc_status in ("pending", "in_progress") and args.get("tool_title") else "tool_call_update"
                payload = {
                    "tool_call_id": str(args.get("tool_call_id") or f"tool_{int(time.time() * 1000)}"),
                    "title": args.get("tool_title"),
                    "kind": args.get("tool_kind") or "other",
                    "status": tc_status,
                    "raw_output": args.get("tool_output"),
                }
                last_meta = self.store.append_event(tid, ev_type, payload, worker_id=wid)
                emitted.append(ev_type)

            if last_meta is None:
                last_meta = self.store.pop_task_messages(tid, worker_id=wid)

            return _ok_result({"emitted": emitted, **last_meta})

        if name == "check_messages":
            tid = str(args.get("task_id") or "").strip()
            wid = args.get("worker_id")
            if not tid:
                return _err_result("task_id is required")
            return _ok_result(self.store.pop_task_messages(tid, worker_id=wid))

        if name == "complete_task":
            tid = str(args.get("task_id") or "").strip()
            final_response = str(args.get("final_response") or "")
            if not tid:
                return _err_result("task_id is required")
            updated = self.store.complete_task(
                tid,
                final_response=final_response,
                summary=args.get("summary"),
                artifacts=args.get("artifacts"),
                worker_id=args.get("worker_id"),
            )
            return _ok_result({"status": "completed", "task": updated})

        if name == "fail_task":
            tid = str(args.get("task_id") or "").strip()
            error = str(args.get("error") or "Unknown error")
            if not tid:
                return _err_result("task_id is required")
            updated = self.store.fail_task(
                tid,
                error=error,
                partial_response=args.get("partial_response"),
                worker_id=args.get("worker_id"),
            )
            return _ok_result({"status": "failed", "task": updated})

        return _err_result(f"Unknown tool: {name}")

    def serve_forever(self) -> None:
        self.rpc.log(f"Worker MCP server started (db={self.store.db_path})")
        for msg in self.rpc.read_messages():
            method = msg.get("method")
            req_id = msg.get("id")
            params = msg.get("params") or {}
            if not isinstance(params, dict):
                params = {}

            if req_id is None:
                continue

            try:
                if method == "initialize":
                    req_ver = str(params.get("protocolVersion") or DEFAULT_MCP_VERSION)
                    ver = req_ver if req_ver in SUPPORTED_MCP_VERSIONS else DEFAULT_MCP_VERSION
                    self.rpc.send_result(
                        req_id,
                        {
                            "protocolVersion": ver,
                            "capabilities": {"tools": {}},
                            "serverInfo": {"name": "gemini-task-bridge-worker", "version": "1.0.0"},
                            "instructions": SERVER_INSTRUCTIONS,
                        },
                    )
                elif method == "ping":
                    self.rpc.send_result(req_id, {})
                elif method == "tools/list":
                    self.rpc.send_result(req_id, {"tools": TOOLS})
                elif method == "resources/list":
                    self.rpc.send_result(req_id, {"resources": []})
                elif method == "prompts/list":
                    self.rpc.send_result(req_id, {"prompts": []})
                elif method == "tools/call":
                    tname = str(params.get("name") or "")
                    targs = params.get("arguments") or {}
                    if not isinstance(targs, dict):
                        targs = {}
                    try:
                        res = self._call_tool(tname, targs)
                    except Exception as exc:
                        res = _err_result(str(exc))
                    self.rpc.send_result(req_id, res)
                else:
                    self.rpc.send_error(req_id, -32601, f"Method not found: {method}")
            except Exception as exc:
                self.rpc.send_error(req_id, -32603, str(exc))


def run_worker_mcp(db_path: str | None = None, config_path: str | None = None) -> None:
    store = BridgeStore(db_path=db_path, config_path=config_path)
    rpc = StdioJsonRpc()
    GeminiWorkerMcpServer(store, rpc).serve_forever()

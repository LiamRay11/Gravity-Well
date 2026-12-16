#!/usr/bin/env python3
"""
mcp_client.py — Client-side MCP stdio server for T3 Code agents (Claude, Codex, Antigravity).

Allows any agent running inside T3 Code to delegate tasks to Google Gemini Desktop
Task Mode, check online workers, monitor live progress/events, send mid-task
steering messages, wait for completion, or cancel tasks.
"""

from __future__ import annotations

import json
import os
import time
from typing import Any

from bridge_store import TERMINAL_STATUSES, BridgeStore
from jsonrpc_stdio import StdioJsonRpc

SUPPORTED_MCP_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
DEFAULT_MCP_VERSION = "2025-06-18"

SERVER_INSTRUCTIONS = """
gemini-task-bridge (Client Side) lets T3 Code agents delegate work to Google Gemini Desktop Task Mode.

Workflow:
- Call `gemini_worker_status` first to verify a Gemini Desktop Task Mode worker is online.
- Call `gemini_submit_task(prompt=..., cwd=..., wait=True|False)` to dispatch a task.
  - Use `wait=False` for long-running tasks, then poll with `gemini_get_task` or block with `gemini_wait_task`.
  - Pass `session_id` across related calls to preserve multi-turn conversation history.
- Use `gemini_send_message` to provide mid-task guidance or answers, and `gemini_cancel_task` to stop a task.
""".strip()

TOOLS: list[dict[str, Any]] = [
    {
        "name": "gemini_worker_status",
        "description": "Check online Gemini Desktop Task Mode workers, heartbeat freshness, queue counts, and recent tasks.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "online_within_seconds": {
                    "type": "number",
                    "description": "Heartbeat recency threshold in seconds (default: 90).",
                },
            },
        },
    },
    {
        "name": "gemini_submit_task",
        "description": "Submit a coding, research, or local automation task to Google Gemini Desktop Task Mode.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "prompt": {"type": "string", "description": "Full instructions for Gemini Task Mode."},
                "cwd": {"type": "string", "description": "Working directory for the task (defaults to current working directory)."},
                "session_id": {"type": "string", "description": "Optional session ID to continue a multi-turn Gemini Task Mode conversation."},
                "model_id": {
                    "type": "string",
                    "enum": ["gemini-task-mode", "gemini-task-mode-goal", "gemini-task-mode-fast"],
                    "description": "Execution mode hint for the Gemini worker (default: 'gemini-task-mode').",
                },
                "profile": {
                    "type": "string",
                    "enum": ["standard", "goal-verified", "plan-first"],
                    "description": "Verification profile (default: 'standard').",
                },
                "priority": {"type": "integer", "description": "Higher numbers are claimed first (default: 0)."},
                "context_files": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional list of relevant file paths for Gemini to inspect.",
                },
                "wait": {
                    "type": "boolean",
                    "description": "If true, block up to timeout_seconds for completion before returning (default: false).",
                },
                "timeout_seconds": {
                    "type": "number",
                    "description": "Max seconds to wait when wait=true (default: 120, max: 600).",
                },
            },
            "required": ["prompt"],
        },
    },
    {
        "name": "gemini_get_task",
        "description": "Read a Gemini task's current status, streamed progress events, final response, and artifacts.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "description": "Task ID returned by gemini_submit_task."},
                "after_event_id": {"type": "integer", "description": "Return only events with event_id > after_event_id (default: 0)."},
            },
            "required": ["task_id"],
        },
    },
    {
        "name": "gemini_wait_task",
        "description": "Wait until a Gemini task completes, fails, is cancelled, or reaches timeout_seconds.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "description": "Task ID to wait on."},
                "timeout_seconds": {"type": "number", "description": "Max seconds to wait (default: 120, max: 600)."},
                "after_event_id": {"type": "integer", "description": "Only return new events after this ID (default: 0)."},
            },
            "required": ["task_id"],
        },
    },
    {
        "name": "gemini_send_message",
        "description": "Send a mid-task follow-up, steering instruction, or clarification to a running Gemini Task Mode task.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "description": "Running task ID."},
                "message": {"type": "string", "description": "Message to deliver to the Gemini worker."},
                "sender": {"type": "string", "description": "Optional sender label (default: 't3-agent')."},
            },
            "required": ["task_id", "message"],
        },
    },
    {
        "name": "gemini_cancel_task",
        "description": "Cancel a queued or running Gemini Task Mode task.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "description": "Task ID to cancel."},
                "reason": {"type": "string", "description": "Optional cancellation reason."},
            },
            "required": ["task_id"],
        },
    },
    {
        "name": "gemini_list_tasks",
        "description": "List recent Gemini Task Mode tasks, optionally filtered by status or session_id.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "status": {
                    "type": "string",
                    "enum": ["queued", "running", "completed", "failed", "cancelled", "all"],
                },
                "session_id": {"type": "string"},
                "limit": {"type": "integer", "description": "Max rows (default: 20)."},
            },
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


class GeminiClientMcpServer:
    def __init__(self, store: BridgeStore, rpc: StdioJsonRpc) -> None:
        self.store = store
        self.rpc = rpc

    def _wait_for_task_completion(self, task_id: str, timeout_seconds: float, after_event_id: int = 0) -> dict[str, Any]:
        deadline = time.monotonic() + min(max(timeout_seconds, 0.0), 600.0)
        while True:
            task = self.store.get_task(task_id)
            if task is None:
                raise ValueError(f"Task not found: {task_id}")
            if task["status"] in TERMINAL_STATUSES:
                events = self.store.get_events(task_id, after_event_id=after_event_id)
                return {"done": True, "timed_out": False, "task": task, "events": events}
            now = time.monotonic()
            if now >= deadline:
                events = self.store.get_events(task_id, after_event_id=after_event_id)
                return {
                    "done": False,
                    "timed_out": True,
                    "online_workers": [w for w in self.store.list_workers() if w["online"]],
                    "task": task,
                    "events": events,
                }
            time.sleep(min(0.25, max(0.05, deadline - now)))

    def _call_tool(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        if name == "gemini_worker_status":
            thresh = float(args.get("online_within_seconds", 90.0))
            return _ok_result(self.store.get_summary(online_within_seconds=thresh))

        if name == "gemini_submit_task":
            prompt = str(args.get("prompt") or "").strip()
            if not prompt:
                return _err_result("prompt is required")
            cwd = str(args.get("cwd") or os.getcwd())
            ctx: dict[str, Any] = {}
            if isinstance(args.get("context_files"), list) and args["context_files"]:
                ctx["context_files"] = [str(p) for p in args["context_files"]]

            task = self.store.enqueue_task(
                prompt=prompt,
                cwd=cwd,
                session_id=args.get("session_id"),
                model_id=str(args.get("model_id") or "gemini-task-mode"),
                profile=str(args.get("profile") or "standard"),
                source="t3-mcp",
                priority=int(args.get("priority", 0)),
                context=ctx,
            )
            if args.get("wait"):
                timeout = float(args.get("timeout_seconds", 120.0))
                return _ok_result(self._wait_for_task_completion(task["task_id"], timeout_seconds=timeout))
            return _ok_result(
                {
                    "task": task,
                    "online_workers": [w for w in self.store.list_workers() if w["online"]],
                }
            )

        if name == "gemini_get_task":
            tid = str(args.get("task_id") or "").strip()
            if not tid:
                return _err_result("task_id is required")
            task = self.store.get_task(tid)
            if task is None:
                return _err_result(f"Task not found: {tid}")
            events = self.store.get_events(tid, after_event_id=int(args.get("after_event_id", 0)))
            return _ok_result({"task": task, "events": events})

        if name == "gemini_wait_task":
            tid = str(args.get("task_id") or "").strip()
            if not tid:
                return _err_result("task_id is required")
            timeout = float(args.get("timeout_seconds", 120.0))
            after_id = int(args.get("after_event_id", 0))
            return _ok_result(self._wait_for_task_completion(tid, timeout_seconds=timeout, after_event_id=after_id))

        if name == "gemini_send_message":
            tid = str(args.get("task_id") or "").strip()
            body = str(args.get("message") or "").strip()
            sender = str(args.get("sender") or "t3-agent")
            if not tid or not body:
                return _err_result("task_id and message are required")
            return _ok_result(self.store.post_task_message(tid, body=body, sender=sender))

        if name == "gemini_cancel_task":
            tid = str(args.get("task_id") or "").strip()
            reason = str(args.get("reason") or "Cancelled by T3 agent")
            if not tid:
                return _err_result("task_id is required")
            updated = self.store.cancel_task(tid, reason=reason)
            if updated is None:
                return _err_result(f"Task not found: {tid}")
            return _ok_result({"task": updated})

        if name == "gemini_list_tasks":
            status = args.get("status")
            if status == "all":
                status = None
            tasks = self.store.list_tasks(
                status=status,
                session_id=args.get("session_id"),
                limit=int(args.get("limit", 20)),
            )
            return _ok_result({"tasks": tasks, "count": len(tasks)})

        return _err_result(f"Unknown tool: {name}")

    def serve_forever(self) -> None:
        self.rpc.log(f"Client MCP server started (db={self.store.db_path})")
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
                            "serverInfo": {"name": "gemini-task-bridge-client", "version": "1.0.0"},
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


def run_client_mcp(db_path: str | None = None, config_path: str | None = None) -> None:
    store = BridgeStore(db_path=db_path, config_path=config_path)
    rpc = StdioJsonRpc()
    GeminiClientMcpServer(store, rpc).serve_forever()

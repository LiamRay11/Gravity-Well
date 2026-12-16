#!/usr/bin/env python3
"""
acp_server.py — Agent Client Protocol (ACP v1) stdio provider for T3 Code.

Registers inside T3 Code as a Local ACP provider (`driver: "acpRegistry"`,
`config.source: "local"`). When a user starts or messages a T3 Code thread on
this provider:
  1. Enqueues the turn into the shared SQLite bridge store.
  2. Streams real-time progress (thoughts, plans, tool activity, message chunks)
     from the Gemini Desktop Task Mode MCP worker directly into T3 Code via
     ACP `session/update` notifications.
  3. Supports session/load replay, session/list, model/profile selection, and
     live session/cancel interruption.
"""

from __future__ import annotations

import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from bridge_store import TERMINAL_STATUSES, BridgeStore, load_config
from jsonrpc_stdio import StdioJsonRpc

SERVER_NAME = "gemini-task-bridge"
SERVER_VERSION = "1.0.0"

AVAILABLE_MODELS: list[dict[str, Any]] = [
    {
        "modelId": "gemini-task-mode",
        "name": "Gemini Task Mode",
        "description": "Autonomous Gemini Desktop Task Mode worker with local-dev-mcp tools",
    },
    {
        "modelId": "gemini-task-mode-goal",
        "name": "Gemini Task Mode (Goal Loop)",
        "description": "Instructs Gemini Task Mode to execute a strict evidence-verified /goal loop",
    },
    {
        "modelId": "gemini-task-mode-fast",
        "name": "Gemini Task Mode (Fast)",
        "description": "Concise single-pass execution via Gemini Desktop Task Mode",
    },
]

MODEL_IDS = {m["modelId"] for m in AVAILABLE_MODELS}

PROFILE_OPTIONS = [
    {
        "value": "standard",
        "name": "Standard",
        "description": "Balanced Task Mode execution using local-dev-mcp",
    },
    {
        "value": "goal-verified",
        "name": "Goal Verified",
        "description": "Require explicit verification commands/evidence before completing",
    },
    {
        "value": "plan-first",
        "name": "Plan First",
        "description": "Ask Gemini Task Mode to stream a plan before editing files",
    },
]

PROFILE_IDS = {p["value"] for p in PROFILE_OPTIONS}


def _extract_prompt_text(prompt_blocks: Any) -> tuple[str, list[dict[str, Any]]]:
    """Flatten ACP prompt ContentBlocks into clean text + extracted resource context."""
    if isinstance(prompt_blocks, str):
        return prompt_blocks, []
    if not isinstance(prompt_blocks, list):
        return str(prompt_blocks or ""), []

    text_parts: list[str] = []
    resources: list[dict[str, Any]] = []
    for block in prompt_blocks:
        if not isinstance(block, dict):
            text_parts.append(str(block))
            continue
        btype = block.get("type")
        if btype == "text":
            txt = block.get("text")
            if isinstance(txt, str) and txt:
                text_parts.append(txt)
        elif btype == "resource":
            res = block.get("resource") or {}
            uri = res.get("uri") or ""
            rtext = res.get("text") or ""
            resources.append({"uri": uri, "mimeType": res.get("mimeType"), "text": rtext[:20000]})
            if rtext:
                text_parts.append(f"\n[Embedded resource: {uri}]\n{rtext}\n")
        elif btype == "resource_link":
            uri = block.get("uri") or ""
            name = block.get("name") or uri
            resources.append({"uri": uri, "name": name})
            text_parts.append(f"\n[Referenced resource: {name} ({uri})]\n")
        elif btype == "image":
            resources.append({"type": "image", "mimeType": block.get("mimeType")})
            text_parts.append("\n[Image attachment omitted by text bridge]\n")
    return "\n".join(text_parts).strip(), resources


def _build_config_options(model_id: str, profile: str) -> list[dict[str, Any]]:
    return [
        {
            "id": "model",
            "name": "Model",
            "description": "Gemini Task Mode execution mode",
            "category": "model",
            "type": "select",
            "currentValue": model_id,
            "options": [
                {
                    "value": m["modelId"],
                    "name": m["name"],
                    "description": m["description"],
                }
                for m in AVAILABLE_MODELS
            ],
        },
        {
            "id": "execution_profile",
            "name": "Execution Profile",
            "description": "How strictly Gemini Task Mode verifies work before reporting completion",
            "category": "mode",
            "type": "select",
            "currentValue": profile,
            "options": PROFILE_OPTIONS,
        },
    ]


def _build_models_state(model_id: str) -> dict[str, Any]:
    return {
        "currentModelId": model_id,
        "availableModels": AVAILABLE_MODELS,
    }


class GeminiTaskAcpServer:
    """ACP v1 JSON-RPC server bridging T3 Code threads to the Gemini Desktop MCP queue."""

    def __init__(
        self,
        store: BridgeStore,
        rpc: StdioJsonRpc,
        *,
        task_timeout_seconds: float = 1800.0,
        poll_interval_seconds: float = 0.15,
        offline_notice_after_seconds: float = 4.0,
    ) -> None:
        self.store = store
        self.rpc = rpc
        self.task_timeout_seconds = task_timeout_seconds
        self.poll_interval_seconds = poll_interval_seconds
        self.offline_notice_after_seconds = offline_notice_after_seconds
        self._cancel_events: dict[str, threading.Event] = {}
        self._active_tasks: dict[str, str] = {}
        self._state_lock = threading.Lock()
        self._active_threads: list[threading.Thread] = []

    def _emit_update(self, session_id: str, update: dict[str, Any]) -> None:
        self.rpc.send_notification(
            "session/update",
            {
                "sessionId": session_id,
                "update": update,
            },
        )

    def _emit_thought(self, session_id: str, text: str, message_id: str | None = None) -> None:
        if not text:
            return
        update: dict[str, Any] = {
            "sessionUpdate": "agent_thought_chunk",
            "content": {"type": "text", "text": text},
        }
        if message_id:
            update["messageId"] = message_id
        self._emit_update(session_id, update)

    def _emit_message(self, session_id: str, text: str, message_id: str | None = None) -> None:
        if not text:
            return
        update: dict[str, Any] = {
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": text},
        }
        if message_id:
            update["messageId"] = message_id
        self._emit_update(session_id, update)

    def _handle_initialize(self, params: dict[str, Any]) -> dict[str, Any]:
        req_ver = params.get("protocolVersion", 1)
        return {
            "protocolVersion": req_ver if isinstance(req_ver, int) else 1,
            "agentInfo": {
                "name": SERVER_NAME,
                "title": "Gemini Task Mode Bridge",
                "version": SERVER_VERSION,
            },
            "agentCapabilities": {
                "loadSession": True,
                "promptCapabilities": {
                    "image": False,
                    "audio": False,
                    "embeddedContext": True,
                },
                "mcpCapabilities": {
                    "http": False,
                    "sse": False,
                    "acp": False,
                },
                "sessionCapabilities": {
                    "list": {},
                },
            },
            "authMethods": [],
        }

    def _handle_session_new(self, params: dict[str, Any]) -> dict[str, Any]:
        cwd = str(params.get("cwd") or os.getcwd())
        sess = self.store.create_session(cwd=cwd, model_id="gemini-task-mode", profile="standard")
        sid = sess["session_id"]
        return {
            "sessionId": sid,
            "models": _build_models_state(sess["model_id"]),
            "configOptions": _build_config_options(sess["model_id"], sess["profile"]),
        }

    def _handle_session_load(self, params: dict[str, Any]) -> dict[str, Any]:
        sid = str(params.get("sessionId") or "").strip()
        cwd = str(params.get("cwd") or os.getcwd())
        if not sid:
            raise ValueError("Missing sessionId")
        sess = self.store.get_session(sid)
        if sess is None:
            sess = self.store.create_session(cwd=cwd, session_id=sid)
        else:
            sess = self.store.update_session(sid, cwd=cwd) or sess

        # Replay completed history as ACP notifications per ACP session/load spec
        history = self.store.get_session_history(sid, limit=30)
        for item in history:
            if item.get("prompt"):
                self._emit_update(
                    sid,
                    {
                        "sessionUpdate": "user_message_chunk",
                        "messageId": f"usr_{item['task_id']}",
                        "content": {"type": "text", "text": item["prompt"]},
                    },
                )
            resp = item.get("final_response") or item.get("error")
            if resp:
                self._emit_update(
                    sid,
                    {
                        "sessionUpdate": "agent_message_chunk",
                        "messageId": f"msg_{item['task_id']}",
                        "content": {"type": "text", "text": resp},
                    },
                )

        return {
            "models": _build_models_state(sess["model_id"]),
            "configOptions": _build_config_options(sess["model_id"], sess["profile"]),
        }

    def _handle_session_list(self, params: dict[str, Any]) -> dict[str, Any]:
        cwd = params.get("cwd")
        sessions = self.store.list_sessions(cwd=cwd if isinstance(cwd, str) else None, limit=50)
        return {
            "sessions": [
                {
                    "sessionId": s["session_id"],
                    "cwd": s["cwd"],
                    "title": s.get("title") or "Gemini Task Mode",
                    "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(float(s["updated_at"]))),
                }
                for s in sessions
            ]
        }

    def _handle_session_set_model(self, params: dict[str, Any]) -> dict[str, Any]:
        sid = str(params.get("sessionId") or "")
        model_id = str(params.get("modelId") or "")
        if model_id not in MODEL_IDS:
            raise ValueError(f"Unsupported modelId: {model_id}")
        sess = self.store.update_session(sid, model_id=model_id)
        if sess is None:
            raise ValueError(f"Unknown sessionId: {sid}")
        return {}

    def _handle_session_set_config_option(self, params: dict[str, Any]) -> dict[str, Any]:
        sid = str(params.get("sessionId") or "")
        config_id = str(params.get("configId") or "")
        value = str(params.get("value") or "")
        sess = self.store.get_session(sid)
        if sess is None:
            raise ValueError(f"Unknown sessionId: {sid}")
        if config_id == "model":
            if value not in MODEL_IDS:
                raise ValueError(f"Unsupported model: {value}")
            sess = self.store.update_session(sid, model_id=value) or sess
        elif config_id == "execution_profile":
            if value not in PROFILE_IDS:
                raise ValueError(f"Unsupported execution_profile: {value}")
            sess = self.store.update_session(sid, profile=value) or sess
        else:
            raise ValueError(f"Unknown configId: {config_id}")
        return {
            "configOptions": _build_config_options(sess["model_id"], sess["profile"]),
        }

    def _handle_session_cancel(self, params: dict[str, Any]) -> None:
        sid = str(params.get("sessionId") or "")
        if not sid:
            return
        with self._state_lock:
            ev = self._cancel_events.get(sid)
            if ev is not None:
                ev.set()
            tid = self._active_tasks.get(sid)
        if tid:
            self.store.cancel_task(tid, reason="Cancelled by T3 Code")
        else:
            self.store.cancel_active_tasks_for_session(sid, reason="Cancelled by T3 Code")

    def _run_prompt_turn(self, req_id: Any, params: dict[str, Any]) -> None:
        sid = str(params.get("sessionId") or "").strip()
        if not sid:
            self.rpc.send_error(req_id, -32602, "Missing sessionId")
            return

        sess = self.store.get_session(sid)
        if sess is None:
            sess = self.store.create_session(cwd=os.getcwd(), session_id=sid)

        prompt_text, resources = _extract_prompt_text(params.get("prompt"))
        if not prompt_text:
            self.rpc.send_error(req_id, -32602, "Empty prompt")
            return

        task = self.store.enqueue_task(
            prompt=prompt_text,
            cwd=sess["cwd"],
            session_id=sid,
            model_id=sess["model_id"],
            profile=sess["profile"],
            source="t3-acp",
            context={"resources": resources} if resources else {},
        )
        task_id = task["task_id"]
        msg_id = f"msg_{task_id}"
        thought_id = f"thought_{task_id}"

        cancel_ev = threading.Event()
        with self._state_lock:
            self._cancel_events[sid] = cancel_ev
            self._active_tasks[sid] = task_id

        streamed_message_chunks = False
        last_event_id = 0
        start_time = time.monotonic()
        notified_offline = False

        try:
            online_workers = [w for w in self.store.list_workers() if w["online"]]
            if online_workers:
                names = ", ".join(w["worker_id"] for w in online_workers)
                self._emit_thought(
                    sid,
                    f"[Gemini Bridge] Queued `{task_id}` for online Gemini Task Mode worker ({names})...\n",
                    thought_id,
                )
            else:
                self._emit_thought(
                    sid,
                    f"[Gemini Bridge] Queued `{task_id}`. Waiting for Gemini Desktop Task Mode worker to claim it...\n",
                    thought_id,
                )

            while True:
                if cancel_ev.is_set():
                    self.store.cancel_task(task_id, reason="Cancelled by T3 Code")
                    self.rpc.send_result(req_id, {"stopReason": "cancelled"})
                    return

                events = self.store.get_events(task_id, after_event_id=last_event_id)
                for ev in events:
                    last_event_id = int(ev["event_id"])
                    etype = ev["event_type"]
                    payload = ev.get("payload") or {}

                    if etype == "status":
                        st = payload.get("status")
                        msg = payload.get("message")
                        if st == "running" and msg:
                            self._emit_thought(sid, f"[Gemini Bridge] {msg}\n", thought_id)
                    elif etype == "thought":
                        txt = payload.get("text") or ""
                        if txt:
                            if not txt.endswith("\n"):
                                txt += "\n"
                            self._emit_thought(sid, txt, thought_id)
                    elif etype == "chunk":
                        txt = payload.get("text") or ""
                        if txt:
                            streamed_message_chunks = True
                            self._emit_message(sid, txt, msg_id)
                    elif etype == "plan":
                        entries = payload.get("entries") or []
                        valid_entries = []
                        for item in entries:
                            if not isinstance(item, dict):
                                continue
                            content = str(item.get("content") or "").strip()
                            if not content:
                                continue
                            prio = item.get("priority")
                            if prio not in ("high", "medium", "low"):
                                prio = "medium"
                            st = item.get("status")
                            if st not in ("pending", "in_progress", "completed"):
                                st = "pending"
                            valid_entries.append({"content": content, "priority": prio, "status": st})
                        if valid_entries:
                            self._emit_update(sid, {"sessionUpdate": "plan", "entries": valid_entries})
                    elif etype == "tool_call":
                        tc_id = str(payload.get("tool_call_id") or f"tc_{last_event_id}")
                        title = str(payload.get("title") or "Gemini Task Action")
                        kind = payload.get("kind") or "other"
                        status = payload.get("status") or "in_progress"
                        update_obj: dict[str, Any] = {
                            "sessionUpdate": "tool_call",
                            "toolCallId": tc_id,
                            "title": title,
                            "kind": kind,
                            "status": status,
                        }
                        if payload.get("raw_input") is not None:
                            update_obj["rawInput"] = payload["raw_input"]
                        self._emit_update(sid, update_obj)
                    elif etype == "tool_call_update":
                        tc_id = str(payload.get("tool_call_id") or f"tc_{last_event_id}")
                        update_obj = {
                            "sessionUpdate": "tool_call_update",
                            "toolCallId": tc_id,
                        }
                        if payload.get("title"):
                            update_obj["title"] = str(payload["title"])
                        if payload.get("status"):
                            update_obj["status"] = str(payload["status"])
                        if payload.get("raw_output") is not None:
                            update_obj["rawOutput"] = payload["raw_output"]
                        self._emit_update(sid, update_obj)

                current = self.store.get_task(task_id)
                if current is None:
                    self.rpc.send_error(req_id, -32603, f"Task disappeared: {task_id}")
                    return

                status = current["status"]
                if status == "completed":
                    final_text = current.get("final_response") or ""
                    if final_text and not streamed_message_chunks:
                        self._emit_message(sid, final_text, msg_id)
                    elif final_text and streamed_message_chunks:
                        # Emit a separator only if worker sent a distinct final summary block
                        summary = current.get("summary")
                        if summary and summary not in final_text:
                            self._emit_message(sid, f"\n\n---\n**Summary:** {summary}", msg_id)
                    elif not final_text and not streamed_message_chunks:
                        self._emit_message(sid, current.get("summary") or "Task completed.", msg_id)
                    self.rpc.send_result(req_id, {"stopReason": "end_turn"})
                    return

                if status == "cancelled":
                    self.rpc.send_result(req_id, {"stopReason": "cancelled"})
                    return

                if status == "failed":
                    err_text = current.get("error") or "Gemini Task Mode worker reported a failure."
                    partial = current.get("final_response")
                    out_msg = f"**Gemini Task Mode Error:** {err_text}"
                    if partial:
                        out_msg = f"{partial}\n\n---\n{out_msg}"
                    self._emit_message(sid, out_msg, msg_id)
                    self.rpc.send_result(req_id, {"stopReason": "end_turn"})
                    return

                elapsed = time.monotonic() - start_time
                if (
                    status == "queued"
                    and not notified_offline
                    and elapsed >= self.offline_notice_after_seconds
                    and not self.store.has_online_worker()
                ):
                    notified_offline = True
                    self._emit_thought(
                        sid,
                        (
                            "[Gemini Bridge] No Gemini Desktop worker heartbeat detected yet.\n"
                            "Open Google Gemini Desktop in **Task** mode and run:\n"
                            "  `Use the gemini-task-bridge MCP to wait_for_task and execute queued T3 Code tasks using local-dev-mcp.`\n"
                            f"(Task `{task_id}` remains queued and will start automatically as soon as the worker polls.)\n"
                        ),
                        thought_id,
                    )

                if elapsed >= self.task_timeout_seconds:
                    self.store.fail_task(
                        task_id,
                        error=f"Timed out after {int(self.task_timeout_seconds)}s waiting for Gemini Task Mode worker.",
                    )
                    self._emit_message(
                        sid,
                        f"**Timed out** after {int(self.task_timeout_seconds)}s waiting for Gemini Task Mode worker to complete `{task_id}`.",
                        msg_id,
                    )
                    self.rpc.send_result(req_id, {"stopReason": "end_turn"})
                    return

                time.sleep(self.poll_interval_seconds)
        except Exception as exc:
            self.rpc.log(f"Error running prompt turn for {task_id}: {exc}")
            self.rpc.send_error(req_id, -32603, str(exc))
        finally:
            with self._state_lock:
                if self._active_tasks.get(sid) == task_id:
                    self._active_tasks.pop(sid, None)
                if self._cancel_events.get(sid) is cancel_ev:
                    self._cancel_events.pop(sid, None)

    def serve_forever(self) -> None:
        self.rpc.log(f"ACP server started (db={self.store.db_path})")
        for msg in self.rpc.read_messages():
            method = msg.get("method")
            req_id = msg.get("id")
            params = msg.get("params") or {}
            if not isinstance(params, dict):
                params = {}

            # Notifications (no id)
            if req_id is None:
                if method == "session/cancel":
                    self._handle_session_cancel(params)
                continue

            try:
                if method == "initialize":
                    self.rpc.send_result(req_id, self._handle_initialize(params))
                elif method == "authenticate":
                    self.rpc.send_result(req_id, {})
                elif method == "session/new":
                    self.rpc.send_result(req_id, self._handle_session_new(params))
                elif method == "session/load":
                    self.rpc.send_result(req_id, self._handle_session_load(params))
                elif method == "session/list":
                    self.rpc.send_result(req_id, self._handle_session_list(params))
                elif method == "session/set_model":
                    self.rpc.send_result(req_id, self._handle_session_set_model(params))
                elif method == "session/set_config_option":
                    self.rpc.send_result(req_id, self._handle_session_set_config_option(params))
                elif method == "session/prompt":
                    # Run prompt wait loop in a background thread so `session/cancel`
                    # notifications on stdin are processed immediately!
                    t = threading.Thread(target=self._run_prompt_turn, args=(req_id, params), daemon=True)
                    t.start()
                    self._active_threads.append(t)
                else:
                    self.rpc.send_error(req_id, -32601, f"Method not found: {method}")
            except Exception as exc:
                self.rpc.log(f"Handler error for {method}: {exc}")
                self.rpc.send_error(req_id, -32602, str(exc))

        # Wait briefly for any active turn threads on EOF
        for t in self._active_threads:
            t.join(timeout=1.0)


def run_acp_server(db_path: str | None = None, config_path: str | None = None) -> None:
    cfg = load_config(config_path)
    store = BridgeStore(db_path=db_path, config_path=config_path)
    rpc = StdioJsonRpc()
    server = GeminiTaskAcpServer(
        store,
        rpc,
        task_timeout_seconds=float(cfg.get("task_timeout_seconds", 1800)),
        poll_interval_seconds=float(cfg.get("poll_interval_seconds", 0.15)),
        offline_notice_after_seconds=float(cfg.get("offline_notice_after_seconds", 4.0)),
    )
    server.serve_forever()

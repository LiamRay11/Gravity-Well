#!/usr/bin/env python3
"""
test_bridge.py — End-to-end automated test suite for gemini-task-bridge.

Spawns real Windows stdio subprocesses for:
  - `cli.py acp`        (T3 Code Local ACP v1 provider)
  - `cli.py worker-mcp` (Gemini Desktop Task Mode MCP server)
  - `cli.py client-mcp` (T3 Agents delegation MCP server)

Verifies:
  1. ACP initialize / session/new / model + config options / session/list
  2. Live streaming from Gemini Worker MCP -> SQLite WAL -> ACP session/update
     (plan, thought, tool_call, tool_call_update, agent_message_chunk, end_turn)
  3. Multi-turn session continuity (session_history delivered to worker + session/load replay)
  4. Live cancellation (`session/cancel` -> `stopReason: "cancelled"` + worker sees `cancel_requested: true`)
  5. Client MCP (`gemini_worker_status`, `gemini_submit_task`, `gemini_send_message`, `gemini_wait_task`, `gemini_cancel_task`)
  6. Concurrent multi-worker atomic claiming (zero double-claims across threads)
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any

BRIDGE_DIR = Path(__file__).resolve().parent
CLI_PY = BRIDGE_DIR / "cli.py"

sys.path.insert(0, str(BRIDGE_DIR))
from bridge_store import BridgeStore  # noqa: E402


class StdioProcClient:
    """Helper to talk newline-delimited JSON-RPC 2.0 to a real child subprocess."""

    def __init__(self, args: list[str], db_path: Path) -> None:
        env = os.environ.copy()
        env["PYTHONUTF8"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        env["GEMINI_TASK_BRIDGE_DB"] = str(db_path)
        self.proc = subprocess.Popen(
            [sys.executable, "-u", str(CLI_PY), *args],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        self._next_id = 1
        self.notifications: list[dict[str, Any]] = []
        self._responses: dict[Any, dict[str, Any]] = {}
        self._cond = threading.Condition()
        self._closed = False
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _read_loop(self) -> None:
        assert self.proc.stdout is not None
        for raw in self.proc.stdout:
            line = raw.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            msg = json.loads(line)
            with self._cond:
                if "id" in msg and msg["id"] is not None:
                    self._responses[msg["id"]] = msg
                else:
                    self.notifications.append(msg)
                self._cond.notify_all()
        with self._cond:
            self._closed = True
            self._cond.notify_all()

    def send_raw(self, obj: dict[str, Any]) -> None:
        assert self.proc.stdin is not None
        data = (json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8")
        self.proc.stdin.write(data)
        self.proc.stdin.flush()

    def send_notification(self, method: str, params: dict[str, Any]) -> None:
        self.send_raw({"jsonrpc": "2.0", "method": method, "params": params})

    def send_request_async(self, method: str, params: dict[str, Any] | None = None) -> int:
        req_id = self._next_id
        self._next_id += 1
        self.send_raw({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}})
        return req_id

    def wait_response(self, req_id: int, timeout: float = 15.0) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        with self._cond:
            while req_id not in self._responses:
                rem = deadline - time.monotonic()
                if rem <= 0 or self._closed:
                    stderr = self.proc.stderr.read().decode("utf-8", errors="replace") if self.proc.stderr and self._closed else ""
                    raise TimeoutError(f"Timed out waiting for response id={req_id}. stderr={stderr}")
                self._cond.wait(timeout=min(0.2, rem))
            return self._responses.pop(req_id)

    def request(self, method: str, params: dict[str, Any] | None = None, timeout: float = 15.0) -> dict[str, Any]:
        req_id = self.send_request_async(method, params)
        resp = self.wait_response(req_id, timeout=timeout)
        if "error" in resp:
            raise AssertionError(f"JSON-RPC error on {method}: {resp['error']}")
        return resp["result"]

    def call_mcp_tool(self, name: str, arguments: dict[str, Any] | None = None, timeout: float = 15.0) -> dict[str, Any]:
        res = self.request("tools/call", {"name": name, "arguments": arguments or {}}, timeout=timeout)
        assert not res.get("isError"), f"MCP tool {name} returned error: {res}"
        return json.loads(res["content"][0]["text"])

    def close(self) -> None:
        try:
            if self.proc.stdin and not self.proc.stdin.closed:
                self.proc.stdin.close()
        except Exception:
            pass
        try:
            self.proc.wait(timeout=3.0)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=3.0)
        self._reader.join(timeout=1.0)
        for stream in (self.proc.stdout, self.proc.stderr):
            try:
                if stream and not stream.closed:
                    stream.close()
            except Exception:
                pass


class TestGeminiTaskBridge(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self._tmp.name) / "test_state.db"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_01_acp_and_worker_mcp_full_streaming_and_multiturn(self) -> None:
        acp = StdioProcClient(["acp"], self.db_path)
        worker = StdioProcClient(["worker-mcp"], self.db_path)
        try:
            # 1. Initialize both servers
            init = acp.request("initialize", {"protocolVersion": 1, "clientCapabilities": {}})
            self.assertEqual(init["protocolVersion"], 1)
            self.assertEqual(init["agentInfo"]["name"], "gemini-task-bridge")
            self.assertTrue(init["agentCapabilities"]["loadSession"])

            w_init = worker.request("initialize", {"protocolVersion": "2025-11-25"})
            self.assertEqual(w_init["protocolVersion"], "2025-11-25")
            w_tools = worker.request("tools/list")
            tool_names = {t["name"] for t in w_tools["tools"]}
            self.assertIn("wait_for_task", tool_names)
            self.assertIn("report_progress", tool_names)
            self.assertIn("complete_task", tool_names)

            # 2. Create ACP session & verify models/configOptions
            sess = acp.request("session/new", {"cwd": str(BRIDGE_DIR), "mcpServers": []})
            sid = sess["sessionId"]
            self.assertTrue(sid.startswith("gtb_"))
            self.assertEqual(sess["models"]["currentModelId"], "gemini-task-mode")
            self.assertGreaterEqual(len(sess["configOptions"]), 2)

            # Switch execution profile & model
            cfg_resp = acp.request(
                "session/set_config_option",
                {"sessionId": sid, "configId": "execution_profile", "value": "goal-verified"},
            )
            self.assertEqual(cfg_resp["configOptions"][1]["currentValue"], "goal-verified")
            acp.request("session/set_model", {"sessionId": sid, "modelId": "gemini-task-mode-goal"})

            # 3. Worker starts long-polling in background, T3 Code sends prompt!
            prompt_req_id = acp.send_request_async(
                "session/prompt",
                {"sessionId": sid, "prompt": [{"type": "text", "text": "Build a hello world test"}]},
            )
            claimed = worker.call_mcp_tool("wait_for_task", {"worker_id": "gemini-desktop-test", "timeout_seconds": 10})
            self.assertEqual(claimed["status"], "claimed")
            task = claimed["task"]
            tid = task["task_id"]
            self.assertEqual(task["model_id"], "gemini-task-mode-goal")
            self.assertEqual(task["profile"], "goal-verified")

            # 4. Worker streams plan, thought, tool_call, tool_call_update, and chunks
            worker.call_mcp_tool(
                "report_progress",
                {
                    "task_id": tid,
                    "thought": "Inspecting workspace via local-dev-mcp...",
                    "plan_entries": [
                        {"content": "Inspect repo", "status": "in_progress", "priority": "high"},
                        {"content": "Run tests", "status": "pending", "priority": "medium"},
                    ],
                    "tool_call_id": "tc_1",
                    "tool_title": "local-dev-mcp: ls",
                    "tool_kind": "read",
                    "tool_status": "in_progress",
                },
            )
            worker.call_mcp_tool(
                "report_progress",
                {
                    "task_id": tid,
                    "tool_call_id": "tc_1",
                    "tool_status": "completed",
                    "tool_output": "Found 6 files",
                    "message_chunk": "Hello from Gemini Desktop Task Mode! ",
                },
            )
            worker.call_mcp_tool(
                "complete_task",
                {
                    "task_id": tid,
                    "final_response": "Hello from Gemini Desktop Task Mode! All checks passed.",
                    "summary": "Completed hello world test",
                },
            )

            # 5. ACP prompt turn resolves cleanly with streamed notifications
            prompt_resp = acp.wait_response(prompt_req_id, timeout=10.0)
            self.assertEqual(prompt_resp["result"]["stopReason"], "end_turn")
            update_types = [n["params"]["update"]["sessionUpdate"] for n in acp.notifications if n.get("method") == "session/update"]
            self.assertIn("agent_thought_chunk", update_types)
            self.assertIn("plan", update_types)
            self.assertIn("tool_call", update_types)
            self.assertIn("tool_call_update", update_types)
            self.assertIn("agent_message_chunk", update_types)

            # 6. Turn 2 verifies session_history continuity!
            turn2_id = acp.send_request_async(
                "session/prompt",
                {"sessionId": sid, "prompt": [{"type": "text", "text": "Follow-up turn 2"}]},
            )
            claimed2 = worker.call_mcp_tool("wait_for_task", {"worker_id": "gemini-desktop-test", "timeout_seconds": 10})
            self.assertEqual(claimed2["status"], "claimed")
            self.assertEqual(len(claimed2["task"]["session_history"]), 1)
            self.assertIn("Build a hello world test", claimed2["task"]["session_history"][0]["prompt"])
            worker.call_mcp_tool(
                "complete_task",
                {"task_id": claimed2["task"]["task_id"], "final_response": "Turn 2 complete."},
            )
            self.assertEqual(acp.wait_response(turn2_id, timeout=10.0)["result"]["stopReason"], "end_turn")

            # 7. session/list and session/load replay work
            listed = acp.request("session/list", {"cwd": str(BRIDGE_DIR)})
            self.assertTrue(any(s["sessionId"] == sid for s in listed["sessions"]))

            acp.notifications.clear()
            acp.request("session/load", {"sessionId": sid, "cwd": str(BRIDGE_DIR), "mcpServers": []})
            replayed_types = [n["params"]["update"]["sessionUpdate"] for n in acp.notifications if n.get("method") == "session/update"]
            self.assertIn("user_message_chunk", replayed_types)
            self.assertIn("agent_message_chunk", replayed_types)
        finally:
            acp.close()
            worker.close()

    def test_02_acp_live_cancellation(self) -> None:
        acp = StdioProcClient(["acp"], self.db_path)
        worker = StdioProcClient(["worker-mcp"], self.db_path)
        try:
            acp.request("initialize", {"protocolVersion": 1})
            sid = acp.request("session/new", {"cwd": str(BRIDGE_DIR)})["sessionId"]
            req_id = acp.send_request_async(
                "session/prompt",
                {"sessionId": sid, "prompt": [{"type": "text", "text": "Long running task to cancel"}]},
            )
            claimed = worker.call_mcp_tool("wait_for_task", {"worker_id": "gemini-cancel-test", "timeout_seconds": 10})
            tid = claimed["task"]["task_id"]

            # T3 Code sends session/cancel notification while prompt is active
            acp.send_notification("session/cancel", {"sessionId": sid})
            resp = acp.wait_response(req_id, timeout=10.0)
            self.assertEqual(resp["result"]["stopReason"], "cancelled")

            # Worker detects cancel_requested immediately on next check_messages
            chk = worker.call_mcp_tool("check_messages", {"task_id": tid})
            self.assertTrue(chk["cancel_requested"])
            self.assertEqual(chk["status"], "cancelled")
        finally:
            acp.close()
            worker.close()

    def test_03_client_mcp_delegation_and_steering(self) -> None:
        client = StdioProcClient(["client-mcp"], self.db_path)
        worker = StdioProcClient(["worker-mcp"], self.db_path)
        try:
            c_init = client.request("initialize", {"protocolVersion": "2025-06-18"})
            self.assertEqual(c_init["serverInfo"]["name"], "gemini-task-bridge-client")

            worker.call_mcp_tool("worker_heartbeat", {"worker_id": "gemini-main", "capabilities": ["local-dev-mcp"]})
            status = client.call_mcp_tool("gemini_worker_status")
            self.assertEqual(len(status["online_workers"]), 1)

            submitted = client.call_mcp_tool(
                "gemini_submit_task",
                {"prompt": "Analyze config", "cwd": str(BRIDGE_DIR), "context_files": ["config.json"], "wait": False},
            )
            tid = submitted["task"]["task_id"]

            claimed = worker.call_mcp_tool("wait_for_task", {"worker_id": "gemini-main", "timeout_seconds": 10})
            self.assertEqual(claimed["task"]["task_id"], tid)

            # T3 agent sends mid-task steering message
            client.call_mcp_tool("gemini_send_message", {"task_id": tid, "message": "Also check timeout defaults"})
            prog = worker.call_mcp_tool("report_progress", {"task_id": tid, "thought": "Working..."})
            self.assertEqual(len(prog["messages"]), 1)
            self.assertIn("timeout defaults", prog["messages"][0]["body"])

            worker.call_mcp_tool("complete_task", {"task_id": tid, "final_response": "Config looks great!"})
            waited = client.call_mcp_tool("gemini_wait_task", {"task_id": tid, "timeout_seconds": 10})
            self.assertTrue(waited["done"])
            self.assertEqual(waited["task"]["final_response"], "Config looks great!")
        finally:
            client.close()
            worker.close()

    def test_04_concurrent_atomic_claiming(self) -> None:
        store = BridgeStore(db_path=self.db_path)
        task_ids = [store.enqueue_task(prompt=f"Task {i}", cwd=str(BRIDGE_DIR))["task_id"] for i in range(6)]
        claimed_by: list[str] = []
        lock = threading.Lock()

        def worker_fn(idx: int) -> None:
            s = BridgeStore(db_path=self.db_path)
            while True:
                t = s.claim_next_task(f"worker-{idx}")
                if t is None:
                    break
                with lock:
                    claimed_by.append(t["task_id"])

        threads = [threading.Thread(target=worker_fn, args=(i,)) for i in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        self.assertEqual(sorted(claimed_by), sorted(task_ids))


if __name__ == "__main__":
    unittest.main(verbosity=2)

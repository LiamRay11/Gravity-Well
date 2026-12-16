#!/usr/bin/env python3
"""
jsonrpc_stdio.py — Reliable Windows/POSIX NDJSON JSON-RPC 2.0 stdio transport.

Uses raw UTF-8 binary stdin/stdout with strict LF (`\n`) line framing so Windows
never corrupts JSON-RPC frames with CRLF (`\r\n`) or cp1252 encoding errors.
"""

from __future__ import annotations

import json
import sys
import threading
from typing import Any, Iterator


class StdioJsonRpc:
    """Thread-safe newline-delimited JSON-RPC 2.0 reader/writer over stdio."""

    def __init__(self, stdin_stream: Any = None, stdout_stream: Any = None, stderr_stream: Any = None) -> None:
        self._in = stdin_stream if stdin_stream is not None else sys.stdin.buffer
        self._out = stdout_stream if stdout_stream is not None else sys.stdout.buffer
        self._err = stderr_stream if stderr_stream is not None else sys.stderr
        self._write_lock = threading.Lock()

    def log(self, message: str) -> None:
        try:
            self._err.write(f"[gemini-task-bridge] {message}\n")
            self._err.flush()
        except Exception:
            pass

    def read_messages(self) -> Iterator[dict[str, Any]]:
        while True:
            raw = self._in.readline()
            if not raw:
                break
            if isinstance(raw, bytes):
                line = raw.decode("utf-8", errors="replace").strip()
            else:
                line = str(raw).strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError as exc:
                self.log(f"Invalid JSON on stdin: {exc}")
                self.send_error(None, -32700, f"Parse error: {exc}")
                continue
            if isinstance(msg, dict):
                yield msg

    def send(self, payload: dict[str, Any]) -> None:
        encoded = (json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        with self._write_lock:
            self._out.write(encoded)
            self._out.flush()

    def send_result(self, req_id: Any, result: Any) -> None:
        self.send({"jsonrpc": "2.0", "id": req_id, "result": result})

    def send_error(self, req_id: Any, code: int, message: str, data: Any = None) -> None:
        err: dict[str, Any] = {"code": int(code), "message": str(message)}
        if data is not None:
            err["data"] = data
        self.send({"jsonrpc": "2.0", "id": req_id, "error": err})

    def send_notification(self, method: str, params: dict[str, Any]) -> None:
        self.send({"jsonrpc": "2.0", "method": method, "params": params})

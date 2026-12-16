#!/usr/bin/env python3
"""
bridge_store.py — Shared SQLite WAL IPC store for gemini-task-bridge.

Provides zero-daemon, crash-safe, concurrent task queuing, session history,
real-time event streaming, worker heartbeats, mid-task steering messages,
and cancellation between:
  - T3 Code Local ACP provider (acp_server.py)
  - T3 Agents MCP client server (mcp_client.py)
  - Gemini Desktop Task Mode MCP worker server (mcp_worker.py)
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_CONFIG_PATH = SCRIPT_DIR / "config.json"

TERMINAL_STATUSES = frozenset({"completed", "failed", "cancelled"})


def _now() -> float:
    return time.time()


def _detect_real_home(configured_home: str | None = None) -> Path:
    """Resolve real user home even when Gemini Task Mode overrides USERPROFILE/HOME."""
    if configured_home:
        p = Path(os.path.expandvars(configured_home)).resolve()
        if p.exists():
            return p
    home = Path.home().resolve()
    parts_lower = [part.lower() for part in home.parts]
    if ".gemini" in parts_lower:
        idx = parts_lower.index(".gemini")
        if idx > 0:
            candidate = Path(*home.parts[:idx]).resolve()
            if candidate.exists():
                return candidate
    if os.name == "nt":
        drive = os.environ.get("HOMEDRIVE")
        path = os.environ.get("HOMEPATH")
        if drive and path:
            candidate = Path(drive + path).resolve()
            if candidate.exists() and ".gemini" not in [p.lower() for p in candidate.parts]:
                return candidate
    return home


def load_config(config_path: Path | str | None = None) -> dict[str, Any]:
    path = Path(config_path) if config_path else DEFAULT_CONFIG_PATH
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return {}
    return {}


def resolve_db_path(explicit_db_path: str | Path | None = None, config_path: Path | str | None = None) -> Path:
    """Resolve a stable shared SQLite DB path safe across T3 Code and Gemini Task Mode sandboxes."""
    if explicit_db_path:
        return Path(os.path.expandvars(str(explicit_db_path))).resolve()
    env_db = os.environ.get("GEMINI_TASK_BRIDGE_DB")
    if env_db:
        return Path(os.path.expandvars(env_db)).resolve()
    cfg = load_config(config_path)
    cfg_db = cfg.get("db_path")
    if cfg_db:
        return Path(os.path.expandvars(str(cfg_db))).resolve()
    return (SCRIPT_DIR / "state.db").resolve()


SCHEMA_SQL = """
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 10000;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    cwd TEXT NOT NULL,
    model_id TEXT NOT NULL DEFAULT 'gemini-task-mode',
    profile TEXT NOT NULL DEFAULT 'standard',
    title TEXT,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS workers (
    worker_id TEXT PRIMARY KEY,
    name TEXT,
    capabilities_json TEXT,
    status TEXT NOT NULL DEFAULT 'idle',
    current_task_id TEXT,
    last_heartbeat REAL NOT NULL,
    started_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
    task_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    cwd TEXT NOT NULL,
    model_id TEXT NOT NULL DEFAULT 'gemini-task-mode',
    profile TEXT NOT NULL DEFAULT 'standard',
    source TEXT NOT NULL DEFAULT 'acp',
    priority INTEGER NOT NULL DEFAULT 0,
    prompt TEXT NOT NULL,
    context_json TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    worker_id TEXT,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    final_response TEXT,
    summary TEXT,
    artifacts_json TEXT,
    error TEXT,
    created_at REAL NOT NULL,
    claimed_at REAL,
    updated_at REAL NOT NULL,
    completed_at REAL,
    FOREIGN KEY(session_id) REFERENCES sessions(session_id)
);

CREATE INDEX IF NOT EXISTS idx_tasks_status_priority ON tasks(status, priority DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id, created_at ASC);

CREATE TABLE IF NOT EXISTS task_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at REAL NOT NULL,
    FOREIGN KEY(task_id) REFERENCES tasks(task_id)
);

CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, event_id ASC);

CREATE TABLE IF NOT EXISTS task_messages (
    message_id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    body TEXT NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    FOREIGN KEY(task_id) REFERENCES tasks(task_id)
);

CREATE INDEX IF NOT EXISTS idx_task_messages_task ON task_messages(task_id, delivered, message_id ASC);
"""


def _row_to_dict(row: sqlite3.Row | None) -> dict[str, Any] | None:
    if row is None:
        return None
    d = dict(row)
    for key in ("context_json", "artifacts_json", "capabilities_json", "payload_json"):
        if key in d and d[key] is not None:
            try:
                d[key[:-5]] = json.loads(d[key])
            except Exception:
                d[key[:-5]] = None
    return d


class BridgeStore:
    """Thread- and multi-process-safe SQLite WAL state store."""

    def __init__(self, db_path: str | Path | None = None, config_path: str | Path | None = None) -> None:
        self.db_path = resolve_db_path(db_path, config_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=15.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout = 10000")
        conn.execute("PRAGMA foreign_keys = ON")
        return conn

    def _init_schema(self) -> None:
        last_err: Exception | None = None
        for attempt in range(20):
            conn = self._connect()
            try:
                conn.execute("PRAGMA busy_timeout = 10000")
                conn.execute("PRAGMA journal_mode = WAL")
                conn.executescript(SCHEMA_SQL)
                return
            except sqlite3.OperationalError as exc:
                last_err = exc
                if "locked" in str(exc).lower() or "busy" in str(exc).lower():
                    time.sleep(0.05 * (attempt + 1))
                    continue
                raise
            finally:
                conn.close()
        if last_err is not None:
            raise last_err

    # ------------------------------------------------------------------
    # Sessions
    # ------------------------------------------------------------------

    def create_session(
        self,
        cwd: str,
        model_id: str = "gemini-task-mode",
        profile: str = "standard",
        session_id: str | None = None,
        title: str | None = None,
    ) -> dict[str, Any]:
        sid = session_id or f"gtb_{uuid.uuid4().hex[:12]}"
        now = _now()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                INSERT INTO sessions(session_id, cwd, model_id, profile, title, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    cwd = excluded.cwd,
                    model_id = excluded.model_id,
                    profile = excluded.profile,
                    updated_at = excluded.updated_at
                """,
                (sid, cwd, model_id, profile, title, now, now),
            )
            row = conn.execute("SELECT * FROM sessions WHERE session_id = ?", (sid,)).fetchone()
            conn.execute("COMMIT")
            return _row_to_dict(row) or {}
        except Exception:
            conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def get_session(self, session_id: str) -> dict[str, Any] | None:
        conn = self._connect()
        try:
            row = conn.execute("SELECT * FROM sessions WHERE session_id = ?", (session_id,)).fetchone()
            return _row_to_dict(row)
        finally:
            conn.close()

    def update_session(
        self,
        session_id: str,
        *,
        cwd: str | None = None,
        model_id: str | None = None,
        profile: str | None = None,
        title: str | None = None,
    ) -> dict[str, Any] | None:
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT * FROM sessions WHERE session_id = ?", (session_id,)).fetchone()
            if row is None:
                conn.execute("ROLLBACK")
                return None
            new_cwd = cwd if cwd is not None else row["cwd"]
            new_model = model_id if model_id is not None else row["model_id"]
            new_profile = profile if profile is not None else row["profile"]
            new_title = title if title is not None else row["title"]
            now = _now()
            conn.execute(
                """
                UPDATE sessions
                SET cwd = ?, model_id = ?, profile = ?, title = ?, updated_at = ?
                WHERE session_id = ?
                """,
                (new_cwd, new_model, new_profile, new_title, now, session_id),
            )
            updated = conn.execute("SELECT * FROM sessions WHERE session_id = ?", (session_id,)).fetchone()
            conn.execute("COMMIT")
            return _row_to_dict(updated)
        except Exception:
            conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def list_sessions(self, cwd: str | None = None, limit: int = 50) -> list[dict[str, Any]]:
        conn = self._connect()
        try:
            if cwd:
                rows = conn.execute(
                    "SELECT * FROM sessions WHERE lower(cwd) = lower(?) ORDER BY updated_at DESC LIMIT ?",
                    (cwd, limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?",
                    (limit,),
                ).fetchall()
            return [_row_to_dict(r) for r in rows if r is not None]
        finally:
            conn.close()

    def get_session_history(self, session_id: str, limit: int = 12) -> list[dict[str, Any]]:
        """Return prior turns in this session (ordered oldest -> newest)."""
        conn = self._connect()
        try:
            rows = conn.execute(
                """
                SELECT task_id, prompt, status, final_response, summary, error, created_at, completed_at
                FROM tasks
                WHERE session_id = ?
                ORDER BY created_at DESC
                LIMIT ?
                """,
                (session_id, limit),
            ).fetchall()
            out = [dict(r) for r in reversed(rows)]
            return out
        finally:
            conn.close()

    # ------------------------------------------------------------------
    # Workers
    # ------------------------------------------------------------------

    def register_worker(
        self,
        worker_id: str,
        *,
        name: str | None = None,
        capabilities: list[str] | None = None,
        status: str = "idle",
        current_task_id: str | None = None,
    ) -> dict[str, Any]:
        now = _now()
        caps_json = json.dumps(capabilities or ["local-dev-mcp", "task-mode"])
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                INSERT INTO workers(worker_id, name, capabilities_json, status, current_task_id, last_heartbeat, started_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(worker_id) DO UPDATE SET
                    name = COALESCE(excluded.name, workers.name),
                    capabilities_json = COALESCE(excluded.capabilities_json, workers.capabilities_json),
                    status = excluded.status,
                    current_task_id = excluded.current_task_id,
                    last_heartbeat = excluded.last_heartbeat
                """,
                (worker_id, name or worker_id, caps_json, status, current_task_id, now, now),
            )
            row = conn.execute("SELECT * FROM workers WHERE worker_id = ?", (worker_id,)).fetchone()
            conn.execute("COMMIT")
            return _row_to_dict(row) or {}
        except Exception:
            conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def list_workers(self, online_within_seconds: float = 90.0) -> list[dict[str, Any]]:
        now = _now()
        conn = self._connect()
        try:
            rows = conn.execute("SELECT * FROM workers ORDER BY last_heartbeat DESC").fetchall()
            result = []
            for r in rows:
                d = _row_to_dict(r)
                if d is not None:
                    age = max(0.0, now - float(d["last_heartbeat"]))
                    d["seconds_since_heartbeat"] = round(age, 1)
                    d["online"] = age <= online_within_seconds
                    result.append(d)
            return result
        finally:
            conn.close()

    def has_online_worker(self, online_within_seconds: float = 90.0) -> bool:
        return any(w["online"] for w in self.list_workers(online_within_seconds=online_within_seconds))

    # ------------------------------------------------------------------
    # Tasks
    # ------------------------------------------------------------------

    def enqueue_task(
        self,
        *,
        prompt: str,
        cwd: str,
        session_id: str | None = None,
        model_id: str = "gemini-task-mode",
        profile: str = "standard",
        source: str = "acp",
        priority: int = 0,
        context: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        sid = session_id or f"gtb_{uuid.uuid4().hex[:12]}"
        tid = f"task_{uuid.uuid4().hex[:12]}"
        now = _now()
        title_snippet = " ".join(prompt.strip().split())[:80] or "Gemini Task"

        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            existing = conn.execute("SELECT session_id, title FROM sessions WHERE session_id = ?", (sid,)).fetchone()
            if existing is None:
                conn.execute(
                    """
                    INSERT INTO sessions(session_id, cwd, model_id, profile, title, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (sid, cwd, model_id, profile, title_snippet, now, now),
                )
            else:
                conn.execute(
                    """
                    UPDATE sessions
                    SET cwd = ?, model_id = ?, profile = ?, title = COALESCE(title, ?), updated_at = ?
                    WHERE session_id = ?
                    """,
                    (cwd, model_id, profile, title_snippet, now, sid),
                )

            conn.execute(
                """
                INSERT INTO tasks(
                    task_id, session_id, cwd, model_id, profile, source, priority,
                    prompt, context_json, status, created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)
                """,
                (
                    tid,
                    sid,
                    cwd,
                    model_id,
                    profile,
                    source,
                    int(priority),
                    prompt,
                    json.dumps(context or {}),
                    now,
                    now,
                ),
            )
            conn.execute(
                """
                INSERT INTO task_events(task_id, session_id, event_type, payload_json, created_at)
                VALUES (?, ?, 'status', ?, ?)
                """,
                (tid, sid, json.dumps({"status": "queued", "message": "Queued for Gemini Task Mode worker"}), now),
            )
            row = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (tid,)).fetchone()
            conn.execute("COMMIT")
            return _row_to_dict(row) or {}
        except Exception:
            conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def get_task(self, task_id: str) -> dict[str, Any] | None:
        conn = self._connect()
        try:
            row = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            return _row_to_dict(row)
        finally:
            conn.close()

    def list_tasks(
        self,
        *,
        status: str | None = None,
        session_id: str | None = None,
        limit: int = 30,
    ) -> list[dict[str, Any]]:
        conn = self._connect()
        try:
            clauses: list[str] = []
            params: list[Any] = []
            if status:
                clauses.append("status = ?")
                params.append(status)
            if session_id:
                clauses.append("session_id = ?")
                params.append(session_id)
            where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            params.append(int(limit))
            rows = conn.execute(
                f"SELECT * FROM tasks {where} ORDER BY created_at DESC LIMIT ?",
                params,
            ).fetchall()
            return [_row_to_dict(r) for r in rows if r is not None]
        finally:
            conn.close()

    def claim_next_task(
        self,
        worker_id: str,
        *,
        task_id: str | None = None,
        name: str | None = None,
        capabilities: list[str] | None = None,
    ) -> dict[str, Any] | None:
        """Atomically claim the highest-priority queued task (or a specific task_id)."""
        now = _now()
        caps_json = json.dumps(capabilities or ["local-dev-mcp", "task-mode"])
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                INSERT INTO workers(worker_id, name, capabilities_json, status, current_task_id, last_heartbeat, started_at)
                VALUES (?, ?, ?, 'polling', NULL, ?, ?)
                ON CONFLICT(worker_id) DO UPDATE SET
                    name = COALESCE(excluded.name, workers.name),
                    capabilities_json = COALESCE(excluded.capabilities_json, workers.capabilities_json),
                    status = 'polling',
                    last_heartbeat = excluded.last_heartbeat
                """,
                (worker_id, name or worker_id, caps_json, now, now),
            )
            if task_id:
                row = conn.execute(
                    "SELECT * FROM tasks WHERE task_id = ? AND status = 'queued' AND cancel_requested = 0",
                    (task_id,),
                ).fetchone()
            else:
                row = conn.execute(
                    """
                    SELECT * FROM tasks
                    WHERE status = 'queued' AND cancel_requested = 0
                    ORDER BY priority DESC, created_at ASC
                    LIMIT 1
                    """
                ).fetchone()

            if row is None:
                conn.execute("COMMIT")
                return None

            claimed_id = row["task_id"]
            sid = row["session_id"]
            conn.execute(
                """
                UPDATE tasks
                SET status = 'running', worker_id = ?, claimed_at = ?, updated_at = ?
                WHERE task_id = ?
                """,
                (worker_id, now, now, claimed_id),
            )
            conn.execute(
                """
                UPDATE workers
                SET status = 'working', current_task_id = ?, last_heartbeat = ?
                WHERE worker_id = ?
                """,
                (claimed_id, now, worker_id),
            )
            conn.execute(
                """
                INSERT INTO task_events(task_id, session_id, event_type, payload_json, created_at)
                VALUES (?, ?, 'status', ?, ?)
                """,
                (
                    claimed_id,
                    sid,
                    json.dumps({"status": "running", "worker_id": worker_id, "message": f"Claimed by Gemini Task Mode worker '{worker_id}'"}),
                    now,
                ),
            )
            updated = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (claimed_id,)).fetchone()
            # Also gather prior turns in this session for continuity
            history_rows = conn.execute(
                """
                SELECT task_id, prompt, final_response, summary, status, created_at
                FROM tasks
                WHERE session_id = ? AND task_id != ? AND status = 'completed'
                ORDER BY created_at DESC
                LIMIT 8
                """,
                (sid, claimed_id),
            ).fetchall()
            conn.execute("COMMIT")
            result = _row_to_dict(updated)
            if result is not None:
                result["session_history"] = [dict(h) for h in reversed(history_rows)]
            return result
        except Exception:
            conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def append_event(
        self,
        task_id: str,
        event_type: str,
        payload: dict[str, Any],
        *,
        worker_id: str | None = None,
    ) -> dict[str, Any]:
        now = _now()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT session_id, status, cancel_requested, worker_id FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            if row is None:
                conn.execute("ROLLBACK")
                raise ValueError(f"Task not found: {task_id}")
            sid = row["session_id"]
            cur = conn.execute(
                """
                INSERT INTO task_events(task_id, session_id, event_type, payload_json, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (task_id, sid, event_type, json.dumps(payload), now),
            )
            conn.execute("UPDATE tasks SET updated_at = ? WHERE task_id = ?", (now, task_id))
            wid = worker_id or row["worker_id"]
            if wid:
                conn.execute("UPDATE workers SET last_heartbeat = ? WHERE worker_id = ?", (now, wid))
            # Pull undelivered steering messages for the worker
            msgs = conn.execute(
                "SELECT message_id, sender, body, created_at FROM task_messages WHERE task_id = ? AND delivered = 0 ORDER BY message_id ASC",
                (task_id,),
            ).fetchall()
            if msgs:
                msg_ids = [m["message_id"] for m in msgs]
                placeholders = ",".join("?" for _ in msg_ids)
                conn.execute(f"UPDATE task_messages SET delivered = 1 WHERE message_id IN ({placeholders})", msg_ids)
            conn.execute("COMMIT")
            return {
                "event_id": cur.lastrowid,
                "task_id": task_id,
                "status": row["status"],
                "cancel_requested": bool(row["cancel_requested"]),
                "messages": [dict(m) for m in msgs],
            }
        except Exception:
            conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def get_events(self, task_id: str, after_event_id: int = 0, limit: int = 200) -> list[dict[str, Any]]:
        conn = self._connect()
        try:
            rows = conn.execute(
                """
                SELECT event_id, task_id, session_id, event_type, payload_json, created_at
                FROM task_events
                WHERE task_id = ? AND event_id > ?
                ORDER BY event_id ASC
                LIMIT ?
                """,
                (task_id, int(after_event_id), int(limit)),
            ).fetchall()
            out = []
            for r in rows:
                d = _row_to_dict(r)
                if d is not None:
                    out.append(d)
            return out
        finally:
            conn.close()

    def post_task_message(self, task_id: str, body: str, sender: str = "t3-code") -> dict[str, Any]:
        now = _now()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT session_id, status FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            if row is None:
                conn.execute("ROLLBACK")
                raise ValueError(f"Task not found: {task_id}")
            cur = conn.execute(
                """
                INSERT INTO task_messages(task_id, sender, body, delivered, created_at)
                VALUES (?, ?, ?, 0, ?)
                """,
                (task_id, sender, body, now),
            )
            conn.execute(
                """
                INSERT INTO task_events(task_id, session_id, event_type, payload_json, created_at)
                VALUES (?, ?, 'user_followup', ?, ?)
                """,
                (task_id, row["session_id"], json.dumps({"sender": sender, "body": body}), now),
            )
            conn.execute("COMMIT")
            return {"message_id": cur.lastrowid, "task_id": task_id, "status": row["status"]}
        except Exception:
            conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def pop_task_messages(self, task_id: str, *, worker_id: str | None = None) -> dict[str, Any]:
        now = _now()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT status, cancel_requested, worker_id FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            if row is None:
                conn.execute("ROLLBACK")
                raise ValueError(f"Task not found: {task_id}")
            msgs = conn.execute(
                "SELECT message_id, sender, body, created_at FROM task_messages WHERE task_id = ? AND delivered = 0 ORDER BY message_id ASC",
                (task_id,),
            ).fetchall()
            if msgs:
                msg_ids = [m["message_id"] for m in msgs]
                placeholders = ",".join("?" for _ in msg_ids)
                conn.execute(f"UPDATE task_messages SET delivered = 1 WHERE message_id IN ({placeholders})", msg_ids)
            wid = worker_id or row["worker_id"]
            if wid:
                conn.execute("UPDATE workers SET last_heartbeat = ? WHERE worker_id = ?", (now, wid))
            conn.execute("COMMIT")
            return {
                "task_id": task_id,
                "status": row["status"],
                "cancel_requested": bool(row["cancel_requested"]),
                "messages": [dict(m) for m in msgs],
            }
        except Exception:
            conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def complete_task(
        self,
        task_id: str,
        *,
        final_response: str,
        summary: str | None = None,
        artifacts: list[dict[str, Any]] | None = None,
        worker_id: str | None = None,
    ) -> dict[str, Any]:
        now = _now()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT session_id, status, worker_id FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            if row is None:
                conn.execute("ROLLBACK")
                raise ValueError(f"Task not found: {task_id}")
            sid = row["session_id"]
            wid = worker_id or row["worker_id"]
            conn.execute(
                """
                UPDATE tasks
                SET status = 'completed',
                    final_response = ?,
                    summary = ?,
                    artifacts_json = ?,
                    updated_at = ?,
                    completed_at = ?
                WHERE task_id = ?
                """,
                (final_response, summary, json.dumps(artifacts or []), now, now, task_id),
            )
            conn.execute("UPDATE sessions SET updated_at = ? WHERE session_id = ?", (now, sid))
            if wid:
                conn.execute(
                    "UPDATE workers SET status = 'idle', current_task_id = NULL, last_heartbeat = ? WHERE worker_id = ?",
                    (now, wid),
                )
            conn.execute(
                """
                INSERT INTO task_events(task_id, session_id, event_type, payload_json, created_at)
                VALUES (?, ?, 'completed', ?, ?)
                """,
                (
                    task_id,
                    sid,
                    json.dumps({"summary": summary, "artifacts": artifacts or [], "has_final_response": bool(final_response)}),
                    now,
                ),
            )
            updated = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            conn.execute("COMMIT")
            return _row_to_dict(updated) or {}
        except Exception:
            conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def fail_task(
        self,
        task_id: str,
        *,
        error: str,
        partial_response: str | None = None,
        worker_id: str | None = None,
    ) -> dict[str, Any]:
        now = _now()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT session_id, worker_id FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            if row is None:
                conn.execute("ROLLBACK")
                raise ValueError(f"Task not found: {task_id}")
            sid = row["session_id"]
            wid = worker_id or row["worker_id"]
            conn.execute(
                """
                UPDATE tasks
                SET status = 'failed',
                    error = ?,
                    final_response = COALESCE(?, final_response),
                    updated_at = ?,
                    completed_at = ?
                WHERE task_id = ?
                """,
                (error, partial_response, now, now, task_id),
            )
            if wid:
                conn.execute(
                    "UPDATE workers SET status = 'idle', current_task_id = NULL, last_heartbeat = ? WHERE worker_id = ?",
                    (now, wid),
                )
            conn.execute(
                """
                INSERT INTO task_events(task_id, session_id, event_type, payload_json, created_at)
                VALUES (?, ?, 'failed', ?, ?)
                """,
                (task_id, sid, json.dumps({"error": error}), now),
            )
            updated = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            conn.execute("COMMIT")
            return _row_to_dict(updated) or {}
        except Exception:
            conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def cancel_task(self, task_id: str, reason: str = "Cancelled by caller") -> dict[str, Any] | None:
        now = _now()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT session_id, status, worker_id FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            if row is None:
                conn.execute("ROLLBACK")
                return None
            sid = row["session_id"]
            wid = row["worker_id"]
            if row["status"] in TERMINAL_STATUSES:
                updated = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
                conn.execute("COMMIT")
                return _row_to_dict(updated)
            conn.execute(
                """
                UPDATE tasks
                SET cancel_requested = 1,
                    status = 'cancelled',
                    error = ?,
                    updated_at = ?,
                    completed_at = ?
                WHERE task_id = ?
                """,
                (reason, now, now, task_id),
            )
            if wid:
                conn.execute(
                    "UPDATE workers SET status = 'idle', current_task_id = NULL, last_heartbeat = ? WHERE worker_id = ? AND current_task_id = ?",
                    (now, wid, task_id),
                )
            conn.execute(
                """
                INSERT INTO task_events(task_id, session_id, event_type, payload_json, created_at)
                VALUES (?, ?, 'cancelled', ?, ?)
                """,
                (task_id, sid, json.dumps({"reason": reason}), now),
            )
            updated = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            conn.execute("COMMIT")
            return _row_to_dict(updated)
        except Exception:
            conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def cancel_active_tasks_for_session(self, session_id: str, reason: str = "Cancelled by T3 Code") -> list[str]:
        conn = self._connect()
        try:
            rows = conn.execute(
                "SELECT task_id FROM tasks WHERE session_id = ? AND status IN ('queued', 'running')",
                (session_id,),
            ).fetchall()
            ids = [r["task_id"] for r in rows]
        finally:
            conn.close()
        for tid in ids:
            self.cancel_task(tid, reason=reason)
        return ids

    def get_summary(self, online_within_seconds: float = 90.0) -> dict[str, Any]:
        workers = self.list_workers(online_within_seconds=online_within_seconds)
        conn = self._connect()
        try:
            counts = {
                r["status"]: r["cnt"]
                for r in conn.execute("SELECT status, COUNT(*) AS cnt FROM tasks GROUP BY status").fetchall()
            }
            recent = [
                _row_to_dict(r)
                for r in conn.execute(
                    "SELECT task_id, session_id, status, model_id, source, cwd, worker_id, created_at, updated_at, completed_at, substr(prompt, 1, 120) AS prompt_preview FROM tasks ORDER BY created_at DESC LIMIT 10"
                ).fetchall()
            ]
        finally:
            conn.close()
        return {
            "db_path": str(self.db_path),
            "online_workers": [w for w in workers if w["online"]],
            "all_workers": workers,
            "task_counts": counts,
            "recent_tasks": recent,
        }

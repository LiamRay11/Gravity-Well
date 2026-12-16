#!/usr/bin/env python3
"""
cli.py — Unified entry point for gemini-task-bridge.

Subcommands:
  acp           Run the T3 Code Local ACP v1 provider over stdio
  worker-mcp    Run the Gemini Desktop Task Mode worker MCP server over stdio
  client-mcp    Run the T3 Agents client MCP server over stdio
  status        Print online workers, queue depth, and recent tasks (JSON or table)
  submit        Submit a test task from the CLI (and optionally wait for completion)
  watch         Live-tail queue status and active task events in the terminal
  smoke-worker  Run a simulated local worker for quick end-to-end T3 Code verification
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

from acp_server import run_acp_server
from bridge_store import TERMINAL_STATUSES, BridgeStore
from mcp_client import run_client_mcp
from mcp_worker import run_worker_mcp


def _cmd_status(args: argparse.Namespace) -> int:
    store = BridgeStore(db_path=args.db, config_path=args.config)
    summary = store.get_summary()
    if args.json:
        print(json.dumps(summary, indent=2, ensure_ascii=False))
        return 0

    print(f"DB Path:        {summary['db_path']}")
    print(f"Online Workers: {len(summary['online_workers'])} / {len(summary['all_workers'])}")
    for w in summary["all_workers"]:
        state = "ONLINE" if w["online"] else "offline"
        cur = f" task={w['current_task_id']}" if w.get("current_task_id") else ""
        print(f"  - {w['worker_id']} [{state}, {w['status']}{cur}] (last heartbeat {w['seconds_since_heartbeat']}s ago)")
    print(f"Task Counts:    {summary['task_counts']}")
    if summary["recent_tasks"]:
        print("Recent Tasks:")
        for t in summary["recent_tasks"]:
            print(f"  - {t['task_id']} [{t['status']}] ({t['source']}/{t['model_id']}) {t.get('prompt_preview', '')}")
    return 0


def _cmd_submit(args: argparse.Namespace) -> int:
    store = BridgeStore(db_path=args.db, config_path=args.config)
    task = store.enqueue_task(
        prompt=args.prompt,
        cwd=args.cwd or os.getcwd(),
        session_id=args.session,
        model_id=args.model,
        profile=args.profile,
        source="cli",
    )
    print(f"Enqueued {task['task_id']} (session={task['session_id']})")
    if not args.wait:
        return 0

    last_ev = 0
    deadline = time.monotonic() + float(args.timeout)
    while True:
        for ev in store.get_events(task["task_id"], after_event_id=last_ev):
            last_ev = ev["event_id"]
            print(f"[{ev['event_type']}] {json.dumps(ev.get('payload'), ensure_ascii=False)}")
        cur = store.get_task(task["task_id"])
        if cur and cur["status"] in TERMINAL_STATUSES:
            print(f"\n=== FINAL STATUS: {cur['status']} ===")
            if cur.get("final_response"):
                print(cur["final_response"])
            if cur.get("error"):
                print(f"ERROR: {cur['error']}", file=sys.stderr)
            return 0 if cur["status"] == "completed" else 1
        if time.monotonic() >= deadline:
            print("Timed out waiting for completion.", file=sys.stderr)
            return 2
        time.sleep(0.25)


def _cmd_smoke_worker(args: argparse.Namespace) -> int:
    """Simulated worker for testing T3 Code ACP + MCP wiring without touching Gemini Desktop."""
    store = BridgeStore(db_path=args.db, config_path=args.config)
    wid = args.worker_id
    print(f"Starting simulated smoke worker '{wid}' on {store.db_path} (Ctrl+C to stop)...")
    processed = 0
    try:
        while True:
            task = store.claim_next_task(wid, name="Simulated Smoke Worker", capabilities=["smoke-test"])
            if task is None:
                store.register_worker(wid, name="Simulated Smoke Worker", status="polling")
                time.sleep(0.3)
                continue
            tid = task["task_id"]
            print(f"Claimed {tid}: {task['prompt'][:80]}")
            store.append_event(
                tid,
                "plan",
                {
                    "entries": [
                        {"content": "Receive task from T3 Code bridge", "status": "completed", "priority": "high"},
                        {"content": "Run simulated verification", "status": "in_progress", "priority": "medium"},
                    ]
                },
                worker_id=wid,
            )
            store.append_event(tid, "thought", {"text": f"Smoke worker received prompt in {task['cwd']}"}, worker_id=wid)
            time.sleep(0.4)
            store.append_event(
                tid,
                "plan",
                {
                    "entries": [
                        {"content": "Receive task from T3 Code bridge", "status": "completed", "priority": "high"},
                        {"content": "Run simulated verification", "status": "completed", "priority": "medium"},
                    ]
                },
                worker_id=wid,
            )
            resp = (
                f"**Smoke Worker Echo (`{wid}`)**\n\n"
                f"- **Task ID:** `{tid}`\n"
                f"- **Session ID:** `{task['session_id']}`\n"
                f"- **Working Directory:** `{task['cwd']}`\n"
                f"- **Model / Profile:** `{task['model_id']}` / `{task['profile']}`\n\n"
                f"**Prompt received:**\n> {task['prompt']}"
            )
            store.complete_task(tid, final_response=resp, summary="Smoke worker completed echo", worker_id=wid)
            processed += 1
            if args.once or (args.max_tasks and processed >= args.max_tasks):
                return 0
    except KeyboardInterrupt:
        return 0


def _cmd_watch(args: argparse.Namespace) -> int:
    store = BridgeStore(db_path=args.db, config_path=args.config)
    seen: dict[str, int] = {}
    print(f"Watching {store.db_path} (Ctrl+C to stop)...")
    try:
        while True:
            tasks = store.list_tasks(limit=10)
            for t in reversed(tasks):
                tid = t["task_id"]
                after = seen.get(tid, 0)
                evs = store.get_events(tid, after_event_id=after)
                for ev in evs:
                    seen[tid] = ev["event_id"]
                    ts = time.strftime("%H:%M:%S", time.localtime(ev["created_at"]))
                    print(f"[{ts}] {tid} ({ev['event_type']}): {json.dumps(ev.get('payload'), ensure_ascii=False)}")
            time.sleep(0.4)
    except KeyboardInterrupt:
        return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="gemini-task-bridge", description="Hook Google Gemini Desktop Task Mode into T3 Code")
    parser.add_argument("--db", help="Explicit SQLite state DB path (overrides config.json / GEMINI_TASK_BRIDGE_DB)")
    parser.add_argument("--config", help="Explicit config.json path")

    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("acp", help="Run T3 Code Local ACP v1 provider over stdio")
    sub.add_parser("worker-mcp", help="Run Gemini Desktop Task Mode worker MCP server over stdio")
    sub.add_parser("client-mcp", help="Run T3 Agents client MCP server over stdio")

    p_status = sub.add_parser("status", help="Show workers and task queue status")
    p_status.add_argument("--json", action="store_true", help="Output JSON")

    p_submit = sub.add_parser("submit", help="Enqueue a task from CLI")
    p_submit.add_argument("prompt", help="Prompt to send to Gemini Task Mode")
    p_submit.add_argument("--cwd", help="Working directory")
    p_submit.add_argument("--session", help="Session ID")
    p_submit.add_argument("--model", default="gemini-task-mode")
    p_submit.add_argument("--profile", default="standard")
    p_submit.add_argument("--wait", action="store_true", help="Wait for completion")
    p_submit.add_argument("--timeout", type=float, default=120.0)

    p_smoke = sub.add_parser("smoke-worker", help="Run simulated worker to test T3 Code integration")
    p_smoke.add_argument("--worker-id", default="smoke-worker-1")
    p_smoke.add_argument("--once", action="store_true", help="Exit after completing 1 task")
    p_smoke.add_argument("--max-tasks", type=int, default=0)

    sub.add_parser("watch", help="Live-tail bridge events")

    args = parser.parse_args(argv)
    if args.command == "acp":
        run_acp_server(db_path=args.db, config_path=args.config)
        return 0
    if args.command == "worker-mcp":
        run_worker_mcp(db_path=args.db, config_path=args.config)
        return 0
    if args.command == "client-mcp":
        run_client_mcp(db_path=args.db, config_path=args.config)
        return 0
    if args.command == "status":
        return _cmd_status(args)
    if args.command == "submit":
        return _cmd_submit(args)
    if args.command == "smoke-worker":
        return _cmd_smoke_worker(args)
    if args.command == "watch":
        return _cmd_watch(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())

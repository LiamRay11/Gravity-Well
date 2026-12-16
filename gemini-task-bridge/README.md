# gemini-task-bridge

Hooks **Google Gemini Desktop Task Mode** directly into **T3 Code** using a zero-dependency Python 3 + SQLite WAL bridge — with **zero UI automation, zero CDP/security bypasses**, and full access to your local `local-dev-mcp` and `windows-computer-use` tools inside Gemini Desktop.

## Architecture

```
T3 Code UI (Native Thread) ──► Local ACP Provider (`cli.py acp`) ──────────┐
                                                                           ▼
T3 Code Agents (Claude/Codex) ──► Client MCP (`cli.py client-mcp`) ──► state.db (SQLite WAL)
                                                                           ▲
Google Gemini Desktop (Task Mode) ──► Worker MCP (`cli.py worker-mcp`) ────┘
                                      └── executes locally via `local-dev-mcp`
```

### What Gets Hooked Up

1. **T3 Code Local ACP Provider (`Gemini Task Mode`)**
   - Registered in `C:\Users\LiamRay10\.t3\userdata\settings.json` under `providerInstances["gemini-task-mode"]` (`driver: "acpRegistry"`, `config.source: "local"`).
   - Pick **Gemini Task Mode** directly in T3 Code's provider/model picker (`Gemini Task Mode`, `Gemini Task Mode (Goal Loop)`, `Gemini Task Mode (Fast)` + execution profile `standard` / `goal-verified` / `plan-first`).
   - Streams real-time thoughts, plans, tool activity, and response chunks from Gemini Desktop directly into the T3 Code thread, preserves multi-turn session history, supports `session/load`, and handles T3 Code's Stop button (`session/cancel`).

2. **Gemini Desktop Worker Tools (Built Directly into `local-dev-mcp` Custom Connector + Standalone `worker-mcp`)**
   - Because Google Gemini Desktop / Task Mode loads MCP tools via **Connectors → `+ Custom`** (Streamable HTTP + OAuth 2.1), all 8 native T3 bridge tools are exposed **directly on your existing `local-dev-mcp` Custom Connector** (zero extra tunnel or OAuth setup needed!):
     - `t3_wait_for_task` (long-poll up to 50s, default 25s for HTTPS tunnel safety)
     - `t3_worker_heartbeat`, `t3_list_tasks`, `t3_claim_task`
     - `t3_report_progress`, `t3_check_messages`, `t3_complete_task`, `t3_fail_task`
   - Also registered as standalone stdio `gemini-task-bridge` in `C:\Users\LiamRay10\.gemini\config\mcp_config.json` for Antigravity / Gemini CLI.

3. **T3 Agents Client MCP (`gemini-task-bridge`)**
   - Registered for Claude Code (`~/.claude.json`) and Codex (`~/.codex/config.toml`) so other agents inside T3 Code can also delegate tasks to Gemini Task Mode.
   - Exposes `gemini_worker_status`, `gemini_submit_task`, `gemini_get_task`, `gemini_wait_task`, `gemini_send_message`, `gemini_cancel_task`, and `gemini_list_tasks`.

4. **Gemini Task Mode Worker Skill (`gemini-t3-worker-skill.zip`)**
   - Ready-to-upload Gemini Task Mode skill teaching Gemini the exact `wait_for_task` → execute with `local-dev-mcp` → `report_progress` → `complete_task` loop.

---

## Install

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Deploys to `C:\Users\LiamRay10\.t3\tools\gemini-task-bridge`, creates timestamped backups before modifying configs, builds `gemini-t3-worker-skill.zip`, and registers T3 Code + Gemini Desktop + Claude/Codex MCPs.

---

## Daily Workflow

1. **Restart Gemini Desktop** once (if it was already running) so it loads the new `gemini-task-bridge` MCP server from `C:\Users\LiamRay10\.gemini\config\mcp_config.json`.
2. **Restart/reload T3 Code** once so it picks up the **Gemini Task Mode** provider from `C:\Users\LiamRay10\.t3\userdata\settings.json`.
3. **Start a Gemini Desktop Task Mode worker** (either upload `gemini-t3-worker-skill.zip` as a skill or paste this prompt in Gemini Desktop **Task** mode):
   > Use the `gemini-task-bridge` MCP server to listen for T3 Code tasks in a loop: call `wait_for_task(worker_id="gemini-desktop-1", timeout_seconds=45)`. When a task is claimed, `cd` to `task.cwd` with `local-dev-mcp`, execute it thoroughly, stream progress via `report_progress`, check `cancel_requested`/`messages`, call `complete_task` with the full Markdown answer, and loop back to `wait_for_task`.
4. **Use it from T3 Code:**
   - Open a new T3 Code thread and select **Gemini Task Mode** as the provider/model!
   - Or ask Claude / Codex inside any T3 Code thread to delegate a task using `gemini_submit_task` / `gemini_wait_task`.

---

## Diagnostics & Smoke Testing

```powershell
# Check online Gemini workers, queue depth, and recent tasks:
C:\Python314\python.exe C:\Users\LiamRay10\.t3\tools\gemini-task-bridge\cli.py status

# Live-tail all bridge events:
C:\Python314\python.exe C:\Users\LiamRay10\.t3\tools\gemini-task-bridge\cli.py watch

# Test T3 Code end-to-end immediately with a simulated local worker (no Gemini Desktop needed):
C:\Python314\python.exe C:\Users\LiamRay10\.t3\tools\gemini-task-bridge\cli.py smoke-worker --once

# Run the automated end-to-end test suite:
C:\Python314\python.exe C:\Users\LiamRay10\.t3\tools\gemini-task-bridge\test_bridge.py
```

## Uninstall

```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\LiamRay10\.t3\tools\gemini-task-bridge\uninstall.ps1
```
(Add `-Purge` to also delete `C:\Users\LiamRay10\.t3\tools\gemini-task-bridge` and `state.db`.)

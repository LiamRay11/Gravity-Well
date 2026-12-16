---
name: t3-code-worker
description: Connect Google Gemini Desktop Task Mode to T3 Code via the native t3_* tools built into local-dev-mcp (or the standalone gemini-task-bridge MCP). Use when the user asks Gemini Task Mode to act as a worker for T3 Code, pick up queued T3 Code tasks, or execute coding/automation turns dispatched from T3 Code threads or agents.
---

# T3 Code Worker (Gemini Task Mode)

You are connected to **T3 Code** through the native `t3_*` bridge tools exposed directly on your **Local Dev Mcp** connector (`t3_wait_for_task`, `t3_report_progress`, `t3_check_messages`, `t3_complete_task`, `t3_fail_task`, `t3_list_tasks`, `t3_claim_task`, `t3_worker_heartbeat`) alongside your full `local-dev-mcp` coding tools.

## Worker Loop Protocol

1. **Wait for a task**
   - Call `t3_wait_for_task(worker_id="gemini-desktop-1", timeout_seconds=25, capabilities=["local-dev-mcp", "task-mode"])`.
   - Keep `timeout_seconds <= 30` so HTTPS connector polls stay snappy and never hit proxy timeouts.
   - If it returns `status: "idle"`, call `t3_wait_for_task` again to stay online and listening (unless the user asked to handle only a single task or stop).

2. **Inspect the claimed task**
   - Read `task.task_id`, `task.cwd`, `task.prompt`, `task.model_id`, `task.profile`, `task.context`, and `task.session_history`.
   - If `task.cwd` is set, switch into it with `cd(path=task.cwd)`.
   - Respect the execution mode:
     - `gemini-task-mode-goal` or `profile == "goal-verified"`: execute a strict evidence-verified goal loop (run real build/test/verification commands and cite exact outputs before calling `t3_complete_task`).
     - `profile == "plan-first"`: emit a concise `plan_entries` list via `t3_report_progress` before editing files.
     - `gemini-task-mode-fast`: keep tool calls tight and respond concisely.

3. **Stream live progress to T3 Code**
   - Call `t3_report_progress(task_id=...)` at key milestones with:
     - `thought`: brief status or reasoning updates
     - `plan_entries`: full checklist (`pending` / `in_progress` / `completed`)
     - `tool_call_id` / `tool_title` / `tool_kind` / `tool_status`: major local actions (builds, tests, edits)
     - `message_chunk`: optional incremental markdown chunks
   - Always check the returned `cancel_requested` and `messages` fields:
     - If `cancel_requested` is `true`, stop working immediately and move on without overwriting the cancelled status.
     - If `messages` is non-empty, incorporate the mid-task guidance from T3 Code immediately.

4. **Complete or fail cleanly**
   - When the task is verified and done, call:
     `t3_complete_task(task_id=..., final_response=<full markdown answer>, summary=<1-line summary>, artifacts=[{"path": ..., "description": ...}])`
   - Include file paths and exact verification results in `final_response`.
   - If genuinely blocked or an unrecoverable error occurs, call:
     `t3_fail_task(task_id=..., error=<clear reason>, partial_response=<what was already completed>)`

5. **Continue serving**
   - After `t3_complete_task` or `t3_fail_task`, return to Step 1 (`t3_wait_for_task`) to pick up the next T3 Code turn or follow-up message.

# CONTEXT — Gemini Local MCP & T3 Code Integration

> Compact architecture & invariants index for models/agents. Read this first before grepping the repo.

## 1. Purpose & Workspace Layout
Root: `C:\Users\LiamRay10\.t3\scratch\2026-12-08-build-a-way-to-hook-88c9bc40`
- `gemini-local-mcp/` — Primary codebase: Electron GUI + Node ACP provider talking directly to Google Gemini's Robin gRPC backend (`robinfrontend-pa.googleapis.com`) with local MCP tool hosting.
- `gemini-task-bridge/` — Legacy Python bridge + SQLite queue (`~/.t3/tools/gemini-task-bridge/state.db`) providing `t3_*` worker tools (`t3_claim_task`, `t3_report_progress`, `t3_check_messages`, `t3_complete_task`, `t3_fail_task`). Still used by `lib/bridge.js` for structured task tracking and authoritative `final_response`.

## 2. Core Modules (`gemini-local-mcp/`)
| File | Responsibility |
|---|---|
| `acp-main.js` | ACP stdio entry point spawned directly by T3 Code (no shell / no `.cmd`). Cross-platform OAuth browser launch (`cmd.exe` / `open` / `xdg-open`). |
| `config.js` | OAuth client ID/secret, scopes, Robin host, cross-platform `DATA_DIR` (`GLMCP_DATA_DIR`, `%APPDATA%\gemini-local-mcp` on Windows, `$XDG_CONFIG_HOME/gemini-local-mcp` / `~/.config/gemini-local-mcp` on Linux, `~/Library/Application Support/gemini-local-mcp` on macOS). |
| `lib/models.js` | Model catalog: `gemini-neon` (default, `797f3d0293f288ad`), `gemini-carbon` (`95a4c0abcba24364`), `gemini-hydrogen` (`56fdd199312815e2`), `hypervisor` (`orchestrator: true`, Neon→Neon subagents). |
| `lib/acp.js` | `AcpServer` (JSON-RPC NDJSON), `SessionStore`, turn dispatch, direct Neon/Carbon/Hydrogen loop, `ultracode` boolean toggle + `/ultracode` dispatch, and Hypervisor delegation. |
| `lib/t3mcp.js` | Zero-dep Streamable HTTP MCP client for T3 Code's `T3_ACP_MCP_ENDPOINT` / per-session ACP `mcpServers` (`orchestrator_capabilities`, `delegate_task`, `task_status`, `task_cancel`, `t3_thread_read`). |
| `lib/ultracode.js` | Claude-Ultracode-style multi-agent orchestration for `gemini-neon` and `gemini-carbon` backed natively by T3 Code `delegate_task` (`mode: "async"` parallel waves, reactive completion wakeup barrier, `ultracode: false` recursion guard on children, multi-wave review & synthesis with verbatim child thread links). |
| `lib/hypervisor.js` | Full Neon Hypervisor↔Neon Subagents autonomous orchestration cycle (intake on `4 Neon` `noChip:true` → strictly delegate to 1+ `neon` subagents in parallel or sequence with no count limit, isolated Robin conversations & bridge tasks → inner subagent retry loop + quiet milestone summaries & namespaced `callId`s → cross-subagent review + Completion Gate → final synthesis). |
| `lib/toolfmt.js` | Shared tool-event formatter unwrapping `execute_mcp` into human-readable ACP titles (`Read lib/proto.js:80-111`, `Run: node test-neon-fixes.mjs`), ACP `ToolKind`s, and clean unwrapped arguments. |
| `lib/robin.js` | HTTP/2 gRPC client for `ProcessQuery`, `ReportClientPresence`, `RegisterDevice`, `ProcessFile`, media upload (`content-push.googleapis.com/upload`), and bidi `ExecuteRemoteTools` tool host (`list_mcp`, `execute_mcp`, native `view_file`). Handles chunking (<=110 chars/part), `@local-dev-mcp` mention routing, continuation frames (`template/pq-continue.json`), and text/thought/plan extraction. |
| `lib/tools.js` | `ToolHost` serving `list_mcp`, `execute_mcp`, and native `view_file` (images/PDFs via multimodal `FileAttachment`, plus text files with `StartLine`/`EndLine`) to Robin via persistent stdio MCP children (`lib/mcp.js`). Always exposes bundled `local-dev-mcp` (`servers/local.js`) + `gemini-task-bridge` from `~/.gemini/config/mcp_config.json`. |
| `lib/bridge.js` | SQLite (`node:sqlite`) wrapper over `~/.t3/tools/gemini-task-bridge/state.db` (`enqueueTask`, `getTask`, `getTaskEvents`, `failTask`, `cancelTask`, `reopenTask`). |
| `lib/proto.js` | Raw protobuf encoder/decoder (`parse`, `ser`, `get`, `fld`, `decodeEntries` incl. wire-1 double, wire-5 float, wire-0 null). |
| `lib/auth.js` | OAuth PKCE loopback sign-in, token storage (`tokens.json`), automatic refresh. |
| `lib/device.js` | Persisted device UUID + host/timezone sanitizer for Robin templates. |
| `servers/local.js` | Zero-dep Node MCP server (21 tools: `pwd`, `cd`, `ls`, `read_file`, `write_file`, `edit_file`, `manage_path`, `find_files`, `grep_files`, `run_command`, `background_job`, `git_ops`, `system_ops`, `http_request`, `windows_bridge`, `read_image`, `read_pdf`, `ssh_hosts`, `ssh_run`, `scp_sync`, `serial_ops`). |
| `main.js` / `preload.js` / `ui/` | Optional Electron GUI sharing `DATA_DIR` auth. |

## 3. Critical Protocol Invariants (DO NOT BREAK)
1. **Robin model routing (`lib/models.js` + `lib/robin.js:applyModeAndTaskFlags`)**:
   - Swapping only the 16-hex `modeId` string in `1000.1.16` is **NOT enough** — Robin silently executes `4 Neon` unless numeric `modeEnum` is ALSO patched in BOTH `1000.1.20` and `1000.1001.1.47`:
     - `gemini-hydrogen`: `modeId = "56fdd199312815e2"`, `modeEnum = 1` (`Used 4 Hydrogen model`)
     - `gemini-neon`: `modeId = "797f3d0293f288ad"`, `modeEnum = 3` (`Used 4 Neon model`)
     - `gemini-carbon`: `modeId = "95a4c0abcba24364"`, `modeEnum = 8` (`Used 4 Carbon model`)
   - When `noChip=true` (Hydrogen supervisor / non-tool calls), strip `1000.1001.1.26` (`41` = Task Mode) so Hydrogen responds directly in ~2–4s instead of ~35s.
2. **Robin response extraction (`lib/robin.js:targetedText` + `lib/proto.js`)**:
   - Read clean raw answer text from `turn.1.2.1` (exact markdown) / `turn.1.7` (plain text) / `turn.1.4` FIRST before ever falling back to `turn.1.5` rich-content blocks.
   - `proto.strings()` recurses into nested protobuf containers (`looksLikeSubmessage`) before treating printable wire-2 payloads as leaf strings so ASCII-range tag/length bytes never corrupt output.
3. **Robin prompt chunking**: Each content part in `ProcessQuery` must be `<= 127` chars (`chunkText` uses 110).
4. **Round-0 mention routing & tool stream (`lib/robin.js`)**:
   - New chats with tools (`noChip=false`) keep `BASE_MSGS[0]`'s `@local-dev-mcp` mention chip AND put `@local-dev-mcp ${prompt}` in `msgs[2]` (field `1007.1`).
   - Open `ExecuteRemoteTools` (`ensureTools(conv)`) in parallel with `ReportClientPresence` as soon as `conv` arrives, and dispatch queued tool calls concurrently (up to 4 in flight) so slow shell commands do not block parallel reads.
5. **Conversation isolation & boilerplate stripping in Hypervisor**:
   - The Neon Hypervisor keeps its own persistent `supervisorConversationId` / `supervisorUuid` (`noChip: true`, `modeEnum: 3`) separate from each Neon subagent's `conversationId` / `uuid` (`noChip: false`, `modeEnum: 3`, stored in `session.subagents` and mirrored onto `session.conversationId` for default `"neon"`).
   - `stripHarnessBoilerplate()` in `lib/context.js` strips `<t3_code_instructions>`, `<runtime_info>`, and raw multi-KB thread handoffs before sending prompts to the Hypervisor or subagents.
6. **Tool routing & multimodal vision (`lib/tools.js` + `lib/robin.js`)**:
   - `list_mcp` must NOT include `inputSchema` (breaks Robin server-side routing of `execute_mcp`).
   - `destructiveHint` stays `false` unless `GLMCP_DESTRUCTIVE_HINTS=1` (otherwise Robin stalls on a UI confirmation card).
   - Keep `McpStdio` children persistent across calls so `cd` state and `background_job`s survive.
   - `jsonValue()` MUST encode numbers as protobuf wire-1 8-byte IEEE-754 doubles (`google.protobuf.Value.number_value`, field 2) and `null` as wire-0 field 1 — wire-2 strings cause Robin to drop numbers to `null`.
   - Echo incoming `call_id` (field 2 of `ExecuteRemoteTools` `2.1`) back in `toolResult()`.
   - **Multimodal image/PDF delivery**: Upload media bytes via `POST https://content-push.googleapis.com/upload` (`Push-ID: feeds/mcudyrk2a4khkz` + Bearer token) → `/contrib_service/ttl_1d/<id>`, call `RobinService/ProcessFile`, and attach `FileAttachment` (`{ 1: { 1: contribPath, 3: mimeType, 4: 1 }, 2: filename }`) as repeated **field 4** of `ClientToolResult` (`2.1`). Works for both `execute_mcp` (`read_image` / MCP image blocks) and native `client:view_file`.
   - Default `allowed_roots` in `servers/local.js` includes all mounted drives on Windows (`C:\`, `E:\`, etc.) and `/` on POSIX unless restricted via `GLMCP_ROOT` or `~/.gemini/config/local_mcp_config.json`.
7. **T3 Code ACP launch & session compaction**:
   - T3 spawns `dist\win-unpacked\node.exe` with `[dist\win-unpacked\resources\app.asar.unpacked\acp-main.js]` (no `.cmd`).
   - `acp-sessions.json` is compacted on write via `compactSessionData()` (`24` turns max, bounded sizes + `contextLedger`).

## 4. Hypervisor (Neon → Neon Subagents) Architecture
When `modelId === "hypervisor"`, **Neon (`4 Neon`, `noChip: true`, `modeEnum: 3`) is the active orchestrator** and strictly spawns and manages custom **Neon-only** subagents (instead of relying on Task Mode's opaque auto-subagents):
1. **Intake & Strict Subagent Delegation**: The Neon Hypervisor receives the user's request, `cwd`, and compact workspace/session context (local workspace snapshot: directory listing, git status/branch, `CONTEXT.md`/`README.md` headers). The Hypervisor **never bypasses delegation** (`DECISION: direct` is blocked); ALL work is delegated to Neon subagents.
2. **Spawn Neon-Only Subagent(s) with Inner Loop Persistence**: The Hypervisor outputs a `SUBAGENTS:` JSON array of 1 or more subagents with **no limit on count** (`[{ id, model: "neon", role, tools, prompt }]`, with backwards-compatible fallback to `NEON_PROMPT`; any non-Neon model is strictly clamped to `gemini-neon`):
   - Each Neon subagent runs in its own isolated Robin conversation (`modeId: "797f3d0293f288ad"`, `modeEnum: 3`, `noChip: !tools`) and its own bridge task (`t3_*`) when `tools: true`.
   - Each subagent has an inner persistence loop (`maxSubagentInnerRetries = 4`) that automatically recovers in-place on the same `conversationId` from transient `grpcError`s, unclaimed (`queued`) tasks, or prose/meta-only stops before handing back to the Hypervisor.
   - Reusing an existing subagent `id` continues that subagent's Robin conversation (and reopens its bridge task if needed); `session.subagents` persists all compact subagent conversation refs in `acp-sessions.json`.
   - Worker prompts explicitly instruct subagents to execute directly via `local-dev-mcp` rather than spawning their own internal Task Mode subagents.
3. **Watch & Summarize Progress Quietly**: While Neon subagents execute (single or parallel via `Promise.all`), the UI stays visually clean and quiet by default:
   - Rich descriptive ACP tool cards (`Read lib/proto.js`, `Edit lib/robin.js`, `Run: ...`) with per-subagent namespaced `callId`s so parallel subagents never collide, proper `kind`, unwrapped `rawInput`, and real `rawOutput` previews — while internal plumbing tools (`list_mcp`, `pwd`, `t3_*`) are tracked internally and hidden from T3 Code's visible timeline.
   - Clean, human-readable ACP `plan` checklist (`Understand request` → `<role> (Neon)` per subagent → `Verify results`).
   - Optional high-level milestone summaries (`agent_message_chunk` with sequential `status_*` `messageId`s so the final `msg_*` answer stays clean) — defaults to silence (`SKIP`), never emits deterministic filler counts or command-timer chatter, and forwards explicit `t3_report_progress` updates when shared. Direct mode (`gemini-neon`/`carbon`/`hydrogen`) likewise hides plumbing tools, stays quiet by default, and forwards live `plan` + explicit `t3_report_progress`.
4. **Receive Results, Completion Gate & Persistent Outer Cycle**:
   - After all Neon subagents in Cycle N finish, the Neon Hypervisor reviews every subagent's verified backend model, tool trace, bridge status, and output against the **user's actual goal** (retrying the review call once on transient errors).
   - A **Strict Completion Gate** overrides premature `DECISION: done` → `reprompt` whenever any tool-enabled subagent is still `queued`/`running`, ended on a transport error without completing, or produced zero substantive tool work — automatically continuing all unfinished subagents.
   - Bounded by `maxCycles` (default `32`) + stall detection so it persists through complex multi-cycle runs without looping infinitely.

## 4b. Ultracode Mode (Neon & Carbon via T3 `delegate_task`)
When the `ultracode` boolean config option is toggled ON (or `/ultracode <prompt>` is used) on `gemini-neon` or `gemini-carbon`:
1. **Architectural Intake**: Selected orchestrator (`4 Neon` `modeEnum: 3` or `4 Carbon` `modeEnum: 8`, `noChip: true`) inspects workspace snapshot + `orchestrator_capabilities`. Trivial single-step questions return `DECISION: direct` (falling through cleanly without spawning subagents); substantial tasks return `DECISION: delegate` with an uncapped `SUBAGENTS` JSON wave (`id`, `title`, `role`, `model`, `isolation`, `prompt`).
2. **Native T3 `delegate_task` Fan-Out (`mode: "async"`)**: `lib/ultracode.js` delegates every subagent via `lib/t3mcp.js` so each subagent runs as a real visible T3 Code child thread. Children targeting Gravity Well always receive `options: [{ id: "ultracode", value: false }, ...]` to prevent recursion. Compact `ultracodeState` is persisted on the session and the turn ends cleanly with zero polling.
3. **Reactive Wakeup Barrier & Multi-Wave Synthesis**: As T3 Code delivers `Delegated task <taskId> ...` completion wakeups, `lib/ultracode.js` updates task statuses (calling `task_status` only when T3 truncated an oversized inline result), waits reactively until the whole wave settles, then runs orchestrator review → launches Wave N+1 (independent review / fix / verification via fresh `delegate_task`) or emits the final Markdown synthesis citing every delegated child thread by its verbatim `link`. `session/cancel` cancels active delegated tasks via `task_cancel`.

## 5. Build, Sync & Test Commands (`cd gemini-local-mcp`)
- Unit tests (fast, offline): `node test-neon-fixes.mjs`
- Local MCP self-test: `node servers/selftest.js`
- Sync unpacked dir in place (no full rebuild):
  ```powershell
  $u = "dist\win-unpacked\resources\app.asar.unpacked"
  Copy-Item lib\*.js "$u\lib\" -Force
  Copy-Item acp-main.js,config.js "$u\" -Force
  Copy-Item servers\local.js "$u\servers\local.js" -Force
  ```
- Portable Windows `.exe` build: bump `"version"` in `package.json` and `SERVER_VERSION` in `lib/acp.js` on every shipped update (never reuse `0.1.0`), temporarily set `build.directories.output = "dist-portable"`, run `node node_modules\electron-builder\cli.js --win portable` with `CSC_IDENTITY_AUTO_DISCOVERY=false` and `ELECTRON_RUN_AS_NODE` unset, copy `dist-portable\Gemini Local MCP <version>.exe` to `dist\`, revert `build.directories`.
- Linux x64/ARM64 builds (`AppImage` + `tar.gz` with executable `acp.sh`):
  - On native Linux: `CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist:linux`.
  - From Windows with WSL2: stage `linux-unpacked` via `node node_modules\electron-builder\cli.js --linux dir '-c.directories.output=dist-linux'`, then inside WSL2 Ubuntu normalize POSIX permissions (`chmod 755` on `gravity-well`, `acp.sh`, `chrome-sandbox`, `chrome_crashpad_handler`, `acp-main.js`, `servers/local.js`), tar `gravity-well-<version>-linux-<arch>.tar.gz`, and build `gravity-well-<version>[-arm64].AppImage` using `node_modules/app-builder-bin/linux/x64/app-builder appimage` (with `node_modules/7zip-bin/linux/x64/7za` on `PATH`), copying both outputs into `dist/`.
- macOS Apple Silicon (`arm64`) builds (`Gravity.Well.<version>-mac-arm64.dmg` + `gravity-well-<version>-mac-arm64.zip` with ad-hoc signature & `Gravity Well.app/Contents/acp.sh`):
  - On native Apple Silicon macOS: `CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist:mac`.
  - Automated CI: `.github/workflows/build-macos-arm64.yml` builds, ad-hoc signs, verifies (`lipo`, `codesign`, `acp.sh` smoke test), and attaches macOS `arm64` assets directly to GitHub Releases on `macos-15`.

# Bundled MCP server — tool surface

Compared against the existing Windows connector
(`~/.t3/tools/local-dev-mcp/server.py`, 29 tools), which is what the web/connector
path already uses on this account.

## How the connector does it

- **Action-multiplexed tools.** One tool per *area*, with an `action` enum:
  `manage_path` (stat/mkdir/move/copy/delete), `background_job`
  (start/list/output/stop), `git_ops` (status/diff/log/add/commit/…),
  `system_ops` (cpu/ram/disk/ports/processes/kill), `windows_bridge`
  (clipboard/notify/open), `serial_ops`, `ssh_*`. 29 tools cover ~80 operations.
- **Stateful cwd.** `cd` changes the server's directory; `pwd` reports it plus
  allowed roots, shells and active jobs. `run_command` inherits it.
- **Sandbox.** `write_file` / `edit_file` / `manage_path` / `read_*` are confined
  to `allowed_roots`.
- **Fidelity.** Atomic writes, LF/CRLF preservation, ripgrep when available with
  a Python fallback, ambiguity refusal in `edit_file`, UTF-8 output.
- **Beyond files:** images (`read_image` returns MCP image blocks), PDFs,
  SSH/scp, serial ports, HTTP, T3 bridge tasks.

## Comparison with my earlier proposal

| Area | Connector | My draft | Verdict |
|---|---|---|---|
| Read | `read_file` (line range, tail) | same + `maxBytes` | keep connector |
| List | `ls` with `max_depth`, `show_hidden` | `ls` + separate `tree` | connector's `ls` covers tree |
| Search | `grep_files` (ripgrep, context, `files_only`) | `grep` + `glob` | connector; add `find_files` |
| Glob | `find_files` (+ sort by mtime) | separate `glob` | connector |
| Write | `write_file` (overwrite/append, atomic, EOL) | similar, no EOL care | connector |
| Edit | `edit_file` incl. multi-hunk `edits[]` | `edit_file` + `multi_edit` | connector (folded) |
| Path ops | `manage_path` action enum | separate mkdir/move/copy/delete | connector |
| Shell | `run_command` (cwd, shell, env, timeout) | similar | parity |
| Background | `background_job` action enum | 4 separate `job_*` tools | connector |
| Git | `git_ops` action enum | `git` args passthrough | connector (safer) |
| System | `system_ops` (ports, procs, kill) | `port_check`, `which` | connector |
| Clipboard/notify | `windows_bridge` | `notify`, `open_url` | connector |
| Media | `read_image`, `read_pdf` | none | **connector wins** |
| Remote | `ssh_hosts`, `ssh_run`, `scp_sync` | none | **connector wins** |
| Serial | `serial_ops` | none | connector (niche) |
| HTTP | `http_request` | P2 | connector |
| T3 tasks | `t3_*` (7 tools) | none | not ours — belongs to the bridge |

Two things my draft did add that are worth keeping: **`tool_help`** (self-describing
examples) and **explicit `confirm`/`dryRun` on delete** (the connector gates by
sandbox only).

## Revised plan: mirror the connector's contract

Same tool names and `action` enums, so prompts and the model's habits transfer
between the connector path and the app. Implemented in Node, in the app.

**P0 — parity for coding work (12 tools)**
`pwd`, `cd`, `ls`, `read_file`, `write_file`, `edit_file`, `manage_path`,
`find_files`, `grep_files`, `run_command`, `background_job`, `git_ops`

**P1 — parity for the rest of the desktop (4 tools)**
`system_ops`, `http_request`, `windows_bridge`, `read_image`

**P2 — situational**
`read_pdf`, `ssh_hosts`, `ssh_run`, `scp_sync`, `serial_ops`, `tool_help`

**Not bundled:** `t3_*` — those belong to the T3 task bridge, not the client app.
If the app later becomes the T3 worker, they come along with that role.

## Notes for the Node port

- `grep_files`: prefer `rg` when it's on PATH, otherwise a JS implementation
  (never `findstr` — no regex parity, no context, breaks on encodings).
- `edit_file`: keep the multi-hunk `edits[]` form and refuse ambiguous matches;
  that's what makes edits reviewable.
- `manage_path`: reject `delete` outside `allowed_roots`, and require
  `recursive: true` for non-empty directories.
- `read_image`: return an MCP `image` content block, not base64 in text.
- Keep `pwd`'s summary shape (cwd, roots, shells, jobs) — the model relies on it
  to orient.


## Implementation status

- **P0 implemented in `servers/local.js`** (plain Node, zero dependencies):
  `pwd`, `cd`, `ls`, `read_file`, `write_file`, `edit_file`, `manage_path`,
  `find_files`, `grep_files`, `run_command`, `background_job`, `git_ops`.
- **P1 implemented in `servers/local.js`** (plain Node, zero dependencies, 16 tools total):
  `system_ops` (`info`/`ports`/`processes`/`kill`), `http_request` (native Node
  `http`/`https` with JSON, query params, redirects, headers, and timeouts),
  `windows_bridge` (`clipboard_get`/`clipboard_set`/`notify`/`open`), and
  `read_image` (magic-byte validation, MCP `image` block output capped by `max_bytes`,
  with `lib/mcp.js` `callToolRaw` and `lib/tools.js` image-block passthrough).
- Verified via `node servers/selftest.js` (covers all 16 tools, sandbox confinement,
  CRLF preservation, `rg` + Node regex fallback, process-tree job stop, git ops,
  system/port/process inspection, local HTTP roundtrip/timeout, Windows clipboard/open/notify,
  PNG image block return, and `lib/mcp.js` + `lib/tools.js` passthrough).
- **P2 implemented in `servers/local.js`** (plain Node + `node:zlib`, zero npm dependencies,
  21 tools total, completing connector parity): `read_pdf` (dependency-free uncompressed and
  FlateDecode text/metadata/query extractor with `%PDF-` validation and explicit unsupported-filter
  and encryption errors), `ssh_hosts` (`~/.ssh/config` + app config parsing and bounded `BatchMode`
  reachability check), `ssh_run` (OpenSSH remote execution with optional `powershell -NoProfile -Command`
  wrapping and output truncation), `scp_sync` (sandboxed push/pull via recursive `scp -r` or `rsync`
  with automatic `scp` fallback), and `serial_ops` (PowerShell-driven COM port listing, read, and
  write with optional hex dump). Extended `servers/selftest.js` verifies all 21 tools with
  PASS/FAIL/SKIP reporting.

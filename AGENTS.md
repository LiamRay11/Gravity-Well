# Agent Instructions

Read [CONTEXT.md](./CONTEXT.md) first for the compact architecture map, module responsibilities, protocol invariants, and build/test commands before exploring individual files.

## Rules
- Keep `CONTEXT.md` updated whenever you add/rename modules, change protocol invariants, or alter the build/test flow.
- Keep `lib/acp.js` session persistence compact (never dump raw multi-megabyte tool logs into `acp-sessions.json`).
- After editing `gemini-local-mcp/lib/*.js`, `acp-main.js`, `config.js`, or `servers/local.js`, run `node test-neon-fixes.mjs` and sync `dist/win-unpacked/resources/app.asar.unpacked/` (and rebuild portable `.exe` when shipping).
- On every future shipped update/build, bump the version in `gemini-local-mcp/package.json` (and `SERVER_VERSION` in `gemini-local-mcp/lib/acp.js`) instead of reusing `0.1.0`.

# Agent Instructions (`gemini-local-mcp`)

Read [../CONTEXT.md](../CONTEXT.md) first for the complete compact architecture, protocol invariants, and commands.

## Quick Verification
- `node test-neon-fixes.mjs` — offline unit tests (proto, ToolHost persistence, Hypervisor cycle, direct Neon loop, stall detection, context compaction, rolling updates, ACP config options)
- `node servers/selftest.js` — 21-tool local MCP server test suite

## Versioning
- On every future shipped update/build, bump `"version"` in `package.json` and `SERVER_VERSION` in `lib/acp.js` (e.g., `0.1.1`, `0.1.2`, …) instead of reusing `0.1.0`.

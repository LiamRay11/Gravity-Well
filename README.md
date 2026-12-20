# Gravity Well

> Direct Gemini (Robin gRPC) desktop client, local MCP tool host, and T3 Code ACP provider with an autonomous Neon Hypervisor orchestrating unlimited parallel Neon subagents.

## Repository Layout

- [`gemini-local-mcp/`](./gemini-local-mcp) — Primary application: Electron GUI + Node ACP provider talking directly to Google Gemini's Robin gRPC backend with bundled local MCP tools (`servers/local.js`, 21+ tools).
- [`gemini-task-bridge/`](./gemini-task-bridge) — Python task bridge + SQLite queue (`t3_*` worker tools) used for structured task tracking and authoritative completion responses.
- [`CONTEXT.md`](./CONTEXT.md) — Architecture map, protocol invariants, Hypervisor design, and build/test commands.

## Features

- **Ultracode Mode (`ultracode` toggle & `/ultracode`)**: Available for **`gemini-neon`** and **`gemini-carbon`** — Claude-Ultracode-style architectural planning and multi-wave parallel subagent orchestration using T3 Code's native `delegate_task` (real child threads in T3 Code, reactive wakeups with zero polling, `worktree` or `shared` isolation, independent review waves, and verbatim child thread links).
- **Neon Hypervisor (`hypervisor`)**: Runs on `4 Neon` (`noChip: true`), delegates all work to custom **Neon-only** subagents (no limit on parallel/sequential subagent count), isolates Robin conversations & `callId`s, enforces inner/outer persistence with a Completion Gate, and keeps T3 Code's UI clean and quiet by default.
- **Direct Models**: `gemini-neon` (default), `gemini-carbon`, and `gemini-hydrogen`.
- **Cross-Platform**: Windows (`x64` & `arm64`), Linux (`x64` & `arm64`), and macOS Apple Silicon (`arm64` native — runs natively on M1/M2/M3/M4 Macs; note Electron/macOS ships `arm64` Mach-O rather than Apple-internal `arm64e`) with unified zero-dependency `acp.sh` launcher.

## Prebuilt Releases

Download the latest binaries from [GitHub Releases](https://github.com/LiamRay11/Gravity-Well/releases):

- **Windows x64**: `Gravity.Well.<version>.exe` (portable)
- **Windows ARM64**: `Gravity.Well.<version>-arm64.exe` (portable)
- **Linux x64 / ARM64 (GUI)**: `gravity-well-<version>.AppImage` / `gravity-well-<version>-arm64.AppImage`
  ```bash
  chmod +x gravity-well-*.AppImage
  ./gravity-well-*.AppImage
  ```
- **Linux x64 / ARM64 (GUI + T3 Code ACP)**: `gravity-well-<version>-linux-x64.tar.gz` / `gravity-well-<version>-linux-arm64.tar.gz`
  ```bash
  tar -xzf gravity-well-*-linux-*.tar.gz
  # Point T3 Code's custom ACP provider command to:
  /path/to/gravity-well-<version>*/acp.sh
  ```
- **macOS Apple Silicon (`arm64`)**: `Gravity.Well.<version>-mac-arm64.dmg` / `gravity-well-<version>-mac-arm64.zip`
  ```bash
  # Drag "Gravity Well.app" into /Applications (first launch may need: xattr -cr "/Applications/Gravity Well.app")
  # Point T3 Code's custom ACP provider command to:
  /Applications/Gravity Well.app/Contents/acp.sh
  ```

## Development & Testing

```bash
cd gemini-local-mcp
npm install
node test-neon-fixes.mjs
node servers/selftest.js
```

See [`CONTEXT.md`](./CONTEXT.md) for packaging instructions on Windows and Linux.

## License

Licensed under the **GNU General Public License v3.0 (GPL-3.0)**. See [`LICENSE`](./LICENSE) for the full text.

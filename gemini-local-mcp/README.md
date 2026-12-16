# Gemini Local MCP

A Windows desktop client that talks to Gemini through the same backend the native
Gemini app uses (Robin), on your own account's quota, and executes **your local
MCP servers** as client tools.

Basic UI on purpose: sign in, type, send, watch tool activity.

## Run

```
npm install
node node_modules/electron/install.js     # if the electron postinstall was skipped
npm start
```

Packaged folder: `dist/win-unpacked/Gemini Local MCP.exe`
(portable single-file `npm run dist` additionally needs the symlink privilege —
enable Windows Developer Mode or run elevated.)

Note: if `ELECTRON_RUN_AS_NODE` is set in your environment, Electron starts as
plain Node and the app crashes with `app is undefined`. Clear it before launching.

## How auth works

- The app identity is the Gemini desktop client (`839509190550-l232…`) plus its
  secret. Google ships that secret **inside its own client**, single-byte XOR
  obfuscated (key `0x5a`, offset `0x0f735ba8` in Gemini 1.153.4.1690). It is
  fixed per client — the same on every install — not created at sign-in.
- On first run you click **Sign in with Google**. That is a normal OAuth PKCE
  loopback flow with `access_type=offline`; Google returns a refresh token
  **for your account**. That token is the per-login part.
- Tokens live in `%APPDATA%/Gemini Local MCP/tokens.json`; access tokens are
  refreshed automatically ~2 minutes before expiry.
- If Google rotates the secret: replace `CLIENT_SECRET` in `config.js`
  (re-extract by XOR-decoding that offset in a current Gemini build).

Scopes requested: `assistant`, `gemini`, `aicode`, `cclog`, `cloud-platform`,
`experimentsandconfigs`, `mobile_user_preferences`, `drive`, `calendar`,
`userinfo.*`.

## How tools work

- `lib/tools.js` hosts `list_mcp` / `execute_mcp` on Robin's
  `ExecuteRemoteTools` bidi stream and executes them with
  `lib/mcp.js` (a stdio MCP client).
- Servers are read from `%USERPROFILE%\.gemini\config\mcp_config.json`
  (`mcpServers`). If absent, the bundled `servers/local.js` is used
  (`win_info`, `run_command`).
- `ReportClientPresence` is sent for each conversation so the backend asks this
  client for tools.

## Layout

```
main.js            Electron main process, IPC
preload.js         context bridge
config.js          client id/secret, scopes, endpoints
lib/auth.js        PKCE sign-in, token store, refresh
lib/robin.js       ProcessQuery turn + presence + tool host wiring
lib/tools.js       list_mcp/execute_mcp + protobuf JSON encoding
lib/mcp.js         MCP stdio client
lib/proto.js       protobuf read/write/walk
servers/local.js   built-in MCP server
template/pq.json   captured ProcessQuery envelope (base64)
test-headless.mjs  no-UI smoke test (auth -> turn -> tool -> answer)
```

## Using it from T3 Code (ACP)

The app is also an ACP provider, so T3 Code can spawn it directly — no bridge,
no headless browser, no tunnel.

T3 launches ACP commands **without a shell**, so a `.cmd` wrapper is rejected
("Local ACP commands launch without a shell… configure the underlying
executable"). Register a real executable plus the script as its argument:

```
commandPath:  <dist>\win-unpacked\node.exe
commandArgs:  [<dist>\win-unpacked\resources\app.asar.unpacked\acp-main.js]
```

`npm run pack` copies a `node.exe` into `win-unpacked` and unpacks
`acp-main.js` + `lib/` + `template/` so plain Node can run them (Node cannot
read `app.asar`). From a source checkout the equivalent is any `node.exe` with
`acp-main.js` as the argument. `acp.cmd` still exists for manual shells only.
`initialize`, `authenticate`, `session/new`, `session/load`, `session/list`,
`session/set_model`, `session/set_config_option`, `session/prompt`,
`session/cancel`, and streams `session/update` (`agent_message_chunk`,
`tool_call`).

Sessions are persisted in `%APPDATA%\gemini-local-mcp\acp-sessions.json`, keyed by
the ACP session id, holding `{conversationId, uuid, history, title}`. That is the
"pull up the same chat" behaviour: a T3 session resumes the same Gemini
conversation on every prompt. The GUI app shares the same data dir, so one
sign-in covers both.

Models exposed to T3 (session/new + session/set_model, persisted per session):
Gemini Neon (deeper analysis, default), Gemini Carbon (code & complex work),
Gemini Hydrogen (everyday help), Gemini Auto. Selection swaps the mode-id field
in the request envelope (`lib/models.js`).

Verified: `initialize` → `session/new` → two prompts on the same session → the
model recalled a codeword from the first prompt, `stopReason: end_turn`, and
`session/list` returned the session with its title.

## Known limitations (v0.1)

- **Multi-turn continuity** is implemented (see above): sessions resume the same
  Gemini chat via `conversationId` + a per-chat `uuid`.
- **Device context is generated per machine** (`lib/device.js`): a persisted
  device UUID, this host's name and local timezone replace the capture values.
- **Tokens are stored as plaintext** `tokens.json` in the data dir (per your
  preference); treat that file as a credential.
- **Client secret override:** leave the GUI secret field empty to use the bundled
  secret; set it (or `GLMCP_CLIENT_SECRET`, or `settings.json` → `clientSecret`)
  if Google rotates it. No rebuild needed.
- **Answer text** is extracted from targeted response fields (`1003.1.4`,
  rich-content strings) with a heuristic fallback; thought/step text is streamed
  separately as `agent_thought_chunk`. Readable, not a byte-faithful transcript.
- **Packaging:** `npm run pack` produces `dist/win-unpacked` (with `node.exe` + unpacked ACP entry for
  T3). `npx electron-builder --win portable` produces a single-file
  `dist/Gemini Local MCP 0.1.0.exe` (unsigned; SmartScreen will warn).
- The client secret is Google's first-party credential. Fine for personal use;
  distributing a build publicly is a ToS risk and may break if rotated.

## Prompt length

Robin rejects a single content part longer than **127 characters**. Prompts are
therefore split into word-boundary chunks of <=110 chars, one part each — a
1600-character prompt is sent as 16 parts and works. This is handled in
`lib/robin.js` (`chunkText`).

## Multi-turn (implemented)

A follow-up turn continues an existing Gemini conversation when the message
carries, inside `1001.1` (the message, not the turn):

```
1.46 = { 1: "<conversation id>" }   # c_… from the first turn's response (first id)
1.48 = 1                            # continuation flag
```

plus the text in `1.1.1` and the same text again in msg#2's `1007.1`. The
captured follow-up envelope is shipped as `template/pq-continue.json` and
patched per turn.

`Robin.chat(prompt, onEvent, { conversationId, uuid })` returns
`{ text, conversationId, uuid }` — pass the first turn's `conversationId` and
`uuid` back on later turns. Verified: the second turn reuses the chat and the
model recalls context from the first.



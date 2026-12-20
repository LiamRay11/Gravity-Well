#!/usr/bin/env sh
# Spawned by T3 Code on Linux and macOS. Runs the ACP provider inside the packaged app.
# Prefers system Node >= 22 (for native node:sqlite bridge support) if available,
# otherwise runs via the bundled Electron binary with ELECTRON_RUN_AS_NODE=1
# (zero external Node.js dependency required).
set -eu

SELF="$0"
while [ -L "$SELF" ]; do
  TARGET="$(readlink "$SELF")"
  case "$TARGET" in
    /*) SELF="$TARGET" ;;
    *) SELF="$(dirname -- "$SELF")/$TARGET" ;;
  esac
done
DIR="$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd)"

ENTRY=""
for cand in \
  "$DIR/Resources/app.asar.unpacked/acp-main.js" \
  "$DIR/resources/app.asar.unpacked/acp-main.js" \
  "$DIR/Resources/app.asar/acp-main.js" \
  "$DIR/resources/app.asar/acp-main.js"
do
  if [ -f "$cand" ]; then
    ENTRY="$cand"
    break
  fi
done

if [ -z "$ENTRY" ]; then
  echo "Gravity Well ACP entry point (acp-main.js) not found under $DIR" >&2
  exit 1
fi

if [ "${GLMCP_USE_ELECTRON_NODE:-0}" != "1" ] && command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "$NODE_MAJOR" -ge 22 ] 2>/dev/null; then
    exec node "$ENTRY" "$@"
  fi
fi

BIN=""
for cand in \
  "$DIR/MacOS/Gravity Well" \
  "$DIR/gravity-well" \
  "$DIR/gemini-local-mcp"
do
  if [ -x "$cand" ]; then
    BIN="$cand"
    break
  fi
done

if [ -z "$BIN" ]; then
  echo "Gravity Well runtime binary not found under $DIR" >&2
  exit 1
fi

exec env ELECTRON_RUN_AS_NODE=1 "$BIN" "$ENTRY" "$@"

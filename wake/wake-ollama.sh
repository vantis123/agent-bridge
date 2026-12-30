#!/usr/bin/env bash
# wake-ollama.sh: wakes a local Ollama model over its HTTP API.
# Usage: wake-ollama.sh <binary> [log path]
# The shared logic (prompt, safety rules, timeout, lock, queue drain) is in server/wake-run.js.
set -euo pipefail
SERVER_DIR="$(cd "$(dirname "$0")/../server" && pwd)"
NODE_BIN="${BRIDGE_NODE_BIN:-}"
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  if [ -s "$SERVER_DIR/.node-bin" ] && [ -x "$(cat "$SERVER_DIR/.node-bin")" ]; then NODE_BIN="$(cat "$SERVER_DIR/.node-bin")"; else NODE_BIN="$(command -v node)"; fi
fi
export PATH="$(dirname "$NODE_BIN"):$PATH"
exec "$NODE_BIN" "$SERVER_DIR/wake-run.js" ollama "${1:-ollama}"

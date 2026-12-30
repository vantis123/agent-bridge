#!/usr/bin/env bash
# Agent Bridge setup. Safe to run again at any time.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER="$ROOT/server"
VERSION="$(cat "$ROOT/VERSION")"

for a in "$@"; do
  case "$a" in -h|--help)
    cat <<'EOF'
Usage: bash setup.sh [options]

  --safe                    Woken agents get limited permissions (or BRIDGE_SAFE_MODE=1)
  --full                    Switch existing agents back to full permissions
  --yes, -y                 Don't ask questions; use flags, env vars and defaults
  --cwd DIR                 Folder woken agents work in (default: your home folder)
  --grok-url URL            Grok webhook URL (or GROK_WEBHOOK_URL)
                            Grok secret: GROK_WEBHOOK_SECRET (env only, so it stays out of shell history)
  --webhook NAME=URL        Add any other webhook agent (or BRIDGE_WEBHOOK_NAME / BRIDGE_WEBHOOK_URL)
                            Secret: BRIDGE_WEBHOOK_SECRET
  --ollama-model NAME       Ollama model to use (or OLLAMA_MODEL)
  --no-dashboard            Don't start the dashboard
  --no-skills               Don't install skills
EOF
    exit 0 ;;
  esac
done

echo ""
echo "  Agent Bridge v$VERSION setup"
echo ""
echo "[1/6] Checking requirements"

OS="$(uname -s)"
case "$OS" in
  Darwin|Linux) ;;
  *) echo "  ✗ This setup supports macOS and Linux. On Windows, run it inside WSL."; exit 1 ;;
esac

node_help() {
  echo "    Install Node.js 22.13 or newer (24 LTS recommended):"
  if [ "$OS" = Darwin ]; then echo "      brew install node@24    or download it from https://nodejs.org"
  else echo "      curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash"
       echo "      then open a new terminal and run: nvm install 24"; fi
  echo "    After that, run: cd \"$ROOT\" && bash setup.sh"
}

if ! command -v node >/dev/null 2>&1; then
  echo "  ✗ Node.js is not installed."; node_help; exit 1
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)'; then
  echo "  ✗ Node.js $(node -v) is too old."; node_help; exit 1
fi
NODE_BIN="$(node -p 'process.execPath')"
if ! command -v npm >/dev/null 2>&1; then
  echo "  ✗ npm is missing. It normally comes with Node.js."; node_help; exit 1
fi
echo "  ✓ Node.js $(node -v)"

echo ""
echo "[2/6] Installing dependencies"
mkdir -p "$SERVER/logs"
db_ok() { (cd "$SERVER" && "$NODE_BIN" -e "new (require('better-sqlite3'))(':memory:').close(); require.resolve('zod')" >/dev/null 2>&1) && [ -d "$SERVER/node_modules/@modelcontextprotocol/sdk" ]; }
if ! db_ok; then
  echo "  Downloading packages, this can take a minute..."
  # Prebuilt SQLite binaries ship inside the package, so no compiler is normally needed.
  (cd "$SERVER" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error) >"$SERVER/logs/install.log" 2>&1 || true
  if ! db_ok && [ -d "$SERVER/node_modules/better-sqlite3" ]; then
    (cd "$SERVER" && npm rebuild better-sqlite3 --foreground-scripts) >>"$SERVER/logs/install.log" 2>&1 || true
  fi
  if ! db_ok; then
    tail -n 15 "$SERVER/logs/install.log" | sed 's/^/    /'
    echo "  ✗ Installing dependencies failed. Full log: $SERVER/logs/install.log"
    echo "    - Check your internet connection."
    if [ "$OS" = Darwin ]; then echo "    - If the log mentions gyp or a compiler, run: xcode-select --install"
    else echo "    - If the log mentions gyp or a compiler, install build tools:"
         echo "        sudo apt-get install -y build-essential python3   (Debian/Ubuntu)"
         echo "        sudo dnf install -y gcc-c++ make python3          (Fedora)"; fi
    echo "    Then run: bash setup.sh"
    exit 1
  fi
fi
echo "$NODE_BIN" > "$SERVER/.node-bin"
chmod +x "$ROOT/bridge" "$ROOT/setup.sh" "$ROOT"/wake/*.sh 2>/dev/null || true
echo "  ✓ Dependencies installed"

exec "$NODE_BIN" "$SERVER/setup.js" "$@"

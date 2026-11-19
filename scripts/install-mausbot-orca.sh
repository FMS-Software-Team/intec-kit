#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ ! -f "$ROOT/packages/mausbot-orca/package.json" ]; then
  echo "cannot locate repo root; run from the intec-kit checkout" >&2
  exit 1
fi
DRY=0
START=1
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY=1 ;;
    --no-start) START=0 ;;
    *) echo "usage: $0 [--dry-run] [--no-start]" >&2; exit 2 ;;
  esac
done

say() { printf '==> %s\n' "$*"; }
run() {
  if ((DRY)); then
    printf '+ '
    printf '%q ' "$@"
    printf '\n'
  else
    "$@"
  fi
}

cd "$ROOT"
command -v node >/dev/null || { echo "Node 20+ is required" >&2; exit 1; }
MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
((MAJOR >= 20)) || { echo "Node 20+ is required (found $(node -v))" >&2; exit 1; }

NODE="$(command -v node)"
NODE="$(readlink -f "$NODE" 2>/dev/null || realpath "$NODE" 2>/dev/null || printf '%s' "$NODE")"
CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}/mausbot-orca/config.json"
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/mausbot-orca"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT="$UNIT_DIR/mausbot-orca.service"
CLI="$ROOT/packages/mausbot-orca/dist/cli.js"

if [ ! -d node_modules ]; then
  say "Installing dependencies"
  run npm install
fi

say "Building"
run npm run build:bridge

say "Linking mausbot-orca"
if ! run npm link ./packages/mausbot-orca; then
  say "npm link failed; linking into ~/.local/bin"
  run mkdir -p "$HOME/.local/bin"
  run chmod +x "$CLI"
  run ln -sfn "$CLI" "$HOME/.local/bin/mausbot-orca"
fi

if [ ! -f "$CONFIG" ]; then
  say "Writing sample config"
  run node "$CLI" init --config "$CONFIG" --data-dir "$STATE"
fi

if ((DRY)); then
  say "Would write $UNIT"
else
  mkdir -p "$UNIT_DIR"
  if [ -f "$UNIT" ]; then cp "$UNIT" "$UNIT.bak"; fi
  parts=("$(dirname "$NODE")")
  for bin in orca openmausbot; do
    found="$(command -v "$bin" || true)"
    [ -n "$found" ] && parts+=("$(dirname "$found")")
  done
  parts+=("$HOME/.local/bin" "/usr/local/bin" "/usr/bin" "/bin")
  UNIT_PATH="$(printf '%s\n' "${parts[@]}" | awk '!seen[$0]++' | paste -sd: -)"
  cat > "$UNIT" <<EOF
[Unit]
Description=MausBot Orca watcher
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment="PATH=$UNIT_PATH"
ExecStart="$NODE" "$CLI" watch
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
  say "Wrote $UNIT"
fi

if command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
  run systemctl --user daemon-reload
  run systemctl --user enable mausbot-orca.service
  if ((START)); then
    if [ ! -f "$CONFIG" ] || grep -q 'id:repo_123' "$CONFIG"; then
      say "Config still has the sample project; edit $CONFIG, then:"
      say "  systemctl --user start mausbot-orca.service"
    else
      run systemctl --user restart mausbot-orca.service
    fi
  fi
else
  say "systemd user session not available; unit is at $UNIT"
fi

cat <<EOF

Installed.
  config: $CONFIG
  state:  $STATE
  logs:   journalctl --user -u mausbot-orca -f
EOF

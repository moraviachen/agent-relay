#!/bin/bash
# Run Agent Relay in the background on macOS: starts at login, restarts if it crashes.
#
#   npm run service -- install     build the UI and start the background service
#   npm run service -- restart     restart it (after pulling changes: run `npm run build` first)
#   npm run service -- status      is it running?
#   npm run service -- logs        follow the server log (Ctrl+C to stop watching)
#   npm run service -- uninstall   stop it and remove it from login items
#   npm run service -- install --dry-run   print the launchd file without installing
set -euo pipefail

LABEL="com.agentrelay.server"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="${RELAY_HOME:-$HOME/.agent-relay}"
LOG="$LOG_DIR/server.log"
DOMAIN="gui/$(id -u)"

xml_escape() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"; }

plist() {
  local node path
  node="$(command -v node)"
  # Capture this shell's PATH so the service finds node, claude and ollama like your Terminal does.
  path="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "$REPO/packages/server")</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$node")</string>
    <string>$(xml_escape "$REPO/node_modules/tsx/dist/cli.mjs")</string>
    <string>src/index.ts</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(xml_escape "$path")</string>
    <key>HOME</key>
    <string>$(xml_escape "$HOME")</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>$(xml_escape "$LOG")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$LOG")</string>
</dict>
</plist>
EOF
}

is_loaded() { launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; }

case "${1:-}" in
  install)
    if [[ "${2:-}" == "--dry-run" ]]; then plist; exit 0; fi
    if lsof -nP -iTCP:8765 -sTCP:LISTEN >/dev/null 2>&1 && ! is_loaded; then
      echo "Something is already using port 8765, probably \`npm start\` in another window."
      echo "Stop it (Ctrl+C there), then run this again."
      exit 1
    fi
    echo "Building the web UI…"
    (cd "$REPO" && npm run build --silent)
    mkdir -p "$(dirname "$PLIST")" "$LOG_DIR"
    is_loaded && launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    plist >"$PLIST"
    launchctl bootstrap "$DOMAIN" "$PLIST"
    sleep 2
    if is_loaded && curl -fsS -m 3 http://127.0.0.1:8765/api/health >/dev/null 2>&1; then
      echo "Agent Relay is running in the background and will start at login."
    else
      echo "Installed, but the server isn't answering yet. Check: npm run service -- logs"
    fi
    echo "Logs: $LOG"
    ;;
  restart)
    launchctl kickstart -k "$DOMAIN/$LABEL" && echo "Restarted."
    ;;
  status)
    if is_loaded; then
      launchctl print "$DOMAIN/$LABEL" | grep -E "^\s*(state|pid|last exit code)" || true
      curl -fsS -m 3 http://127.0.0.1:8765/api/health >/dev/null 2>&1 && echo "Server: answering on :8765" || echo "Server: not answering"
    else
      echo "Not installed. Run: npm run service -- install"
    fi
    ;;
  logs)
    touch "$LOG"
    tail -n 50 -f "$LOG"
    ;;
  uninstall)
    is_loaded && launchctl bootout "$DOMAIN/$LABEL" || true
    rm -f "$PLIST"
    echo "Stopped and removed. Your sessions and settings in $LOG_DIR are untouched."
    ;;
  *)
    sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac

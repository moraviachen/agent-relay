#!/bin/bash
# Run the v2 daemon in the background on macOS: starts at login, reconnects
# after sleep, restarts if it crashes. Connect it first (npm run daemon -- connect …).
#
#   npm run daemon:service -- install                 start it now and at every login
#   npm run daemon:service -- install --keep-awake    same, and keep the Mac from idle-sleeping while it runs
#                                                     (kept on reinstall; --no-keep-awake turns it off)
#   npm run daemon:service -- restart                 restart it (after pulling changes)
#   npm run daemon:service -- status                  is it running and connected?
#   npm run daemon:service -- logs                    follow the daemon log (Ctrl+C to stop watching)
#   npm run daemon:service -- uninstall               stop it and remove it from login items
#   npm run daemon:service -- install --dry-run       print the launchd file without installing
set -euo pipefail

LABEL="com.agentrelay.daemon"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
RELAY_HOME_DIR="${RELAY_HOME:-$HOME/.agent-relay}"
LOG="$RELAY_HOME_DIR/daemon.log"
DOMAIN="gui/$(id -u)"

xml_escape() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"; }

plist() {
  local keep_awake="$1" node path caffeinate=""
  node="$(command -v node)"
  # This shell's PATH, so the daemon finds node, claude and git like your Terminal does.
  path="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
  # caffeinate -i: no idle sleep while the daemon runs (closing the lid still sleeps).
  [[ "$keep_awake" == "1" ]] && caffeinate="    <string>/usr/bin/caffeinate</string>
    <string>-i</string>
"
  # Only PATH and HOME are passed on (plus a flag saying it runs as a service):
  # in particular no ANTHROPIC_API_KEY, so
  # Claude steps use your claude.ai plan, never API billing.
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "$REPO/packages/daemon")</string>
  <key>ProgramArguments</key>
  <array>
${caffeinate}    <string>$(xml_escape "$node")</string>
    <string>$(xml_escape "$REPO/node_modules/tsx/dist/cli.mjs")</string>
    <string>src/main.ts</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(xml_escape "$path")</string>
    <key>HOME</key>
    <string>$(xml_escape "$HOME")</string>
    <key>RELAY_DAEMON_SERVICE</key>
    <string>1</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <!-- Restart after crashes, not after a clean exit (stopped, or revoked on the relay). -->
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>$(xml_escape "$LOG")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$LOG")</string>
</dict>
</plist>
PLIST
}

is_loaded() { launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; }

case "${1:-}" in
  install)
    keep_awake=0
    # Reinstalling (e.g. after connecting again) keeps --keep-awake if it was on.
    [[ -f "$PLIST" ]] && grep -q caffeinate "$PLIST" && keep_awake=1
    for arg in "${@:2}"; do
      case "$arg" in
        --dry-run) dry=1 ;;
        --keep-awake) keep_awake=1 ;;
        --no-keep-awake) keep_awake=0 ;;
      esac
    done
    if [[ "${dry:-0}" == "1" ]]; then plist "$keep_awake"; exit 0; fi
    if [[ ! -f "$RELAY_HOME_DIR/daemon.json" ]]; then
      echo "Connect this Mac first: npm run daemon -- connect <relay-url>"
      exit 1
    fi
    if [[ -n "${ANTHROPIC_API_KEY:-}" ]]; then
      echo "Note: ANTHROPIC_API_KEY is set in this shell. The service won't get it (Claude steps use your plan)."
    fi
    mkdir -p "$(dirname "$PLIST")" "$RELAY_HOME_DIR"
    is_loaded && launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    plist "$keep_awake" >"$PLIST"
    : >>"$LOG"
    start_line=$(wc -l <"$LOG")
    launchctl bootstrap "$DOMAIN" "$PLIST"
    echo "Starting… (the local model check can take a minute)"
    for _ in $(seq 1 60); do
      if tail -n +"$((start_line + 1))" "$LOG" | grep -q "connected to"; then
        echo "The daemon is running in the background, connected, and will start at login."
        echo "Logs: $LOG"
        exit 0
      fi
      sleep 2
    done
    echo "Installed, but it hasn't connected yet. Check: npm run daemon:service -- logs"
    ;;
  restart)
    launchctl kickstart -k "$DOMAIN/$LABEL" && echo "Restarted. Logs: npm run daemon:service -- logs"
    ;;
  status)
    if is_loaded; then
      launchctl print "$DOMAIN/$LABEL" | grep -E "^\s*(state|pid|last exit code)" || true
      echo "Last connection lines:"
      grep -E "connected to|disconnected|Not retrying|WARNING" "$LOG" 2>/dev/null | tail -n 3 || true
    else
      echo "Not installed. Run: npm run daemon:service -- install"
    fi
    ;;
  logs)
    touch "$LOG"
    tail -n 50 -f "$LOG"
    ;;
  uninstall)
    is_loaded && launchctl bootout "$DOMAIN/$LABEL" || true
    rm -f "$PLIST"
    echo "Stopped and removed. Pairing and logs in $RELAY_HOME_DIR are untouched."
    ;;
  *)
    sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac

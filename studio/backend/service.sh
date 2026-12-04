#!/usr/bin/env bash
# install | uninstall | status: a LaunchAgent that runs run.sh at login and every 5 minutes, so the yoji backend
# container comes back after a reboot or a crash, and one (studio.yoji-relay) that keeps tailnet-relay.mjs running, so
# the backend can reach its own https address to check sign-ins. Logs: ~/Library/Logs/yoji-backend.log, yoji-relay.log
set -euo pipefail
LABEL=studio.yoji-backend
DIR="$(cd "$(dirname "$0")" && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
LOG="$HOME/Library/Logs/yoji-backend.log"
RELAY=studio.yoji-relay
RELAY_PLIST="$HOME/Library/LaunchAgents/$RELAY.plist"
RELAY_LOG="$HOME/Library/Logs/yoji-relay.log"
NODE=/opt/homebrew/bin/node
case "${1:-status}" in
  install)
    cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$DIR/run.sh</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string><key>HOME</key><string>$HOME</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>300</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PL
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    launchctl bootstrap "$DOMAIN" "$PLIST"
    echo "installed $PLIST"
    TS_IP=$(tailscale ip -4)
    cat > "$RELAY_PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$RELAY</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$DIR/tailnet-relay.mjs</string><string>$TS_IP</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$RELAY_LOG</string>
  <key>StandardErrorPath</key><string>$RELAY_LOG</string>
</dict>
</plist>
PL
    launchctl bootout "$DOMAIN/$RELAY" 2>/dev/null || true
    launchctl bootstrap "$DOMAIN" "$RELAY_PLIST"
    echo "installed $RELAY_PLIST";;
  uninstall)
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    launchctl bootout "$DOMAIN/$RELAY" 2>/dev/null || true
    rm -f "$PLIST" "$RELAY_PLIST"
    echo "removed $LABEL and $RELAY";;
  status)
    launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E "state|last exit" || echo "LaunchAgent not installed"
    launchctl print "$DOMAIN/$RELAY" 2>/dev/null | grep -E "^\s+state|pid =" || echo "relay LaunchAgent not installed"
    container list 2>/dev/null | grep yoji-backend || echo "container not running";;
esac

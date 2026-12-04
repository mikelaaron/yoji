#!/usr/bin/env bash
# Connects yoji (the Studio backend) to the Shared Space board as an agent. Makes a fresh random token and hands it
# to both sides over pipes: Shared Space keeps only its SHA-256 (scripts/yoji-token.mjs), yoji seals it in its
# backend (agents:connectMcpFromEnv). It's never printed, never an argument, never a plain-text file. Run it again
# any time to replace the token. Needs the backend running (studio/backend/run.sh) and Shared Space with the bridge.
set -euo pipefail
YOJI="$(cd "$(dirname "$0")/.." && pwd)"
SS="${SHARED_SPACE_DIR:-$HOME/Developer/shared-space}"
URL="http://127.0.0.1:4501/yoji"   # the backend container's forward to the Mac (studio/backend/entry.sh)
IP=$(container list 2>/dev/null | awk '$1=="yoji-backend" {sub("/.*","",$6); print $6}')
[ -n "$IP" ] || { echo "yoji-backend isn't running: studio/backend/run.sh" >&2; exit 1; }
TOKEN=$(openssl rand -hex 32)
printf %s "$TOKEN" | node "$SS/scripts/yoji-token.mjs"
{ container exec yoji-backend ./generate_admin_key.sh 2>/dev/null; printf '%s\n' "$TOKEN"; } | \
container run -i --rm --cpus 4 --memory 8G -v "$YOJI:/work" -w /work -e CONVEX_SELF_HOSTED_URL="http://$IP:3210" studio-render:1 bash -c '
  set -euo pipefail
  read -r CONVEX_SELF_HOSTED_ADMIN_KEY; export CONVEX_SELF_HOSTED_ADMIN_KEY
  read -r TOKEN
  printf %s "$TOKEN" | npx convex env set YOJI_MCP_AGENT_TOKEN >/dev/null
  trap "npx convex env remove YOJI_MCP_AGENT_TOKEN >/dev/null 2>&1 || true" EXIT
  npx convex run agents:connectMcpFromEnv "{\"url\":\"'"$URL"'\",\"label\":\"Shared Space\"}" >/dev/null
  echo "connected yoji to Shared Space at '"$URL"'"
'
unset TOKEN

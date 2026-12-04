#!/usr/bin/env bash
# Starts (or restarts) yoji's self-hosted Convex backend on the Mac Studio. Idempotent; the LaunchAgent runs it at login.
# Data lives outside the repo in DATA_DIR (its credentials/ holds the instance secret; keep it private and backed up).
set -euo pipefail
NAME=yoji-backend
IMAGE=yoji-backend:1
DATA_DIR="${YOJI_BACKEND_DATA:-$HOME/Library/Application Support/yoji-backend/data}"
HOST=michaels-mac-studio.tail8d105e.ts.net
mkdir -p "$DATA_DIR"; chmod 700 "$(dirname "$DATA_DIR")" "$DATA_DIR"
container system start >/dev/null 2>&1 || true
# The backend checks signed-in calls against its own https://$HOST:8443, which a container can't reach over Tailscale:
# point that name at the gateway, where tailnet-relay.mjs (service.sh's relay LaunchAgent) passes it on to tailscale serve.
self_host() { container exec "$NAME" sh -c "grep -q ' $HOST\$' /etc/hosts || echo '192.168.64.1 $HOST' >> /etc/hosts"; }
if container list --quiet 2>/dev/null | grep -qx "$NAME"; then self_host; echo "$NAME already running"; exit 0; fi
container delete "$NAME" >/dev/null 2>&1 || true
container run -d --name "$NAME" --cpus 4 --memory 4G \
  -p 127.0.0.1:3210:3210 -p 127.0.0.1:3211:3211 \
  -v "$DATA_DIR:/convex/data" \
  -e CONVEX_CLOUD_ORIGIN="https://$HOST" \
  -e CONVEX_SITE_ORIGIN="https://$HOST:8443" \
  -e DISABLE_BEACON=1 \
  -e REDACT_LOGS_TO_CLIENT=1 \
  -e DOCUMENT_RETENTION_DELAY=172800 \
  "$IMAGE" >/dev/null
for i in $(seq 1 30); do curl -sf http://127.0.0.1:3210/version >/dev/null && { self_host; echo "$NAME up: $(curl -s http://127.0.0.1:3210/version)"; exit 0; }; sleep 1; done
echo "$NAME did not answer on 127.0.0.1:3210" >&2; container logs "$NAME" | tail -20 >&2; exit 1

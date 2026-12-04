#!/usr/bin/env bash
# Runs the Convex CLI against the Studio's yoji backend, in a container, with the admin key piped in.
# e.g. studio/backend/convex.sh data connections   |   studio/backend/convex.sh logs
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
IP=$(container list 2>/dev/null | awk '$1=="yoji-backend" {sub("/.*","",$6); print $6}')
[ -n "$IP" ] || { echo "yoji-backend isn't running: studio/backend/run.sh" >&2; exit 1; }
container exec yoji-backend ./generate_admin_key.sh 2>/dev/null | \
container run -i --rm --cpus 4 --memory 8G -v "$REPO:/work" -w /work -e CONVEX_SELF_HOSTED_URL="http://$IP:3210" studio-render:1 \
  bash -c 'read -r CONVEX_SELF_HOSTED_ADMIN_KEY; export CONVEX_SELF_HOSTED_ADMIN_KEY; exec npx convex "$@" </dev/null' convex "$@"

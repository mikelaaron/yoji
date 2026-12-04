#!/usr/bin/env bash
# Pushes this checkout's Convex functions to the Studio's yoji backend and sets any deployment secrets it is missing.
# Runs the Convex CLI in a container (studio-render:1). The admin key goes from the backend container to the CLI
# over a pipe: never printed, never an argument, never a file. Safe to run again; existing secrets are kept.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
IP=$(container list 2>/dev/null | awk '$1=="yoji-backend" {sub("/.*","",$6); print $6}')
[ -n "$IP" ] || { echo "yoji-backend isn't running: studio/backend/run.sh" >&2; exit 1; }
container exec yoji-backend ./generate_admin_key.sh 2>/dev/null | \
container run -i --rm --cpus 8 --memory 16G -v "$REPO:/work" -w /work -e CONVEX_SELF_HOSTED_URL="http://$IP:3210" studio-render:1 bash -c '
  set -euo pipefail
  read -r CONVEX_SELF_HOSTED_ADMIN_KEY; export CONVEX_SELF_HOSTED_ADMIN_KEY
  corepack enable >/dev/null 2>&1; export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
  [ -d node_modules ] || pnpm install --frozen-lockfile >/dev/null
  npx convex deploy -y 2>&1 | grep -vE "^\s*$" | tail -4
  have=$(npx convex env list 2>/dev/null | cut -d= -f1)
  setif() { grep -qx "$1" <<<"$have" && echo "kept $1" || { eval "$2" | npx convex env set "$1" >/dev/null && echo "set $1"; }; }
  setif YOJI_ENCRYPTION_KEY "openssl rand -base64 32"
  setif FILE_PROXY_SECRET "openssl rand -hex 32"
  setif YOJI_ALLOW_PRIVATE_URLS "printf 1"
  node scripts/authKeys.mjs 2>&1 | tail -2
  echo "env names: $(npx convex env list 2>/dev/null | cut -d= -f1 | tr "\n" " ")"
'

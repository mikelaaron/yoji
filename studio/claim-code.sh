#!/usr/bin/env bash
# A claim code for the Studio's yoji backend: the code that "Create your account" asks for, which makes the device
# that enters it this yoji's owner. Does what `pnpm run setup -- --new-claim-code` does, against the self-hosted
# container (through convex.sh) instead of a Convex Cloud project.
#
# The code is printed only to this terminal; the backend keeps only its SHA-256 (convex/claim.ts). It works once, for
# an hour, and replaces any earlier code. When a device enters it, this script shows the device and a check number
# (the app shows the same number) and lets it in only if you answer y. Ctrl-C stops waiting; run it again for a new code.
set -euo pipefail
CONVEX="$(cd "$(dirname "$0")" && pwd)/backend/convex.sh"
[ -t 0 ] && [ -t 1 ] || { echo "claim-code: run this in a terminal; the code is shown only there, and you confirm the device there." >&2; exit 1; }

json() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
call() { "$CONVEX" run "claim:$1" "$2" 2>/dev/null; }

code=$(openssl rand -hex 32)
hash=$(printf '%s' "$code" | tr 'A-Z' 'a-z' | shasum -a 256 | cut -d' ' -f1)
echo "Making a claim code on the backend…"
minted=$(call mint "{\"hash\":\"$hash\",\"confirm\":true}")
id=$(json 'd["id"]' <<<"$minted")
until=$(json 'd["expiresAt"]//1000' <<<"$minted")
owned=$(json 'd["owned"]' <<<"$minted")

echo
echo "  Claim code   $code"
echo
echo "  Paste it into yoji's Code field. It works once, until $(date -r "$until" '+%H:%M'), and isn't saved anywhere."
[ "$owned" = "True" ] && echo "  This yoji already has an owner: after signing in, sign out any lost device in Settings → Devices."
echo
echo "Waiting for a sign-in with the claim code… (Ctrl-C to stop)"

asked=" "
while :; do
  s=$(call state "{\"id\":\"$id\"}") || { sleep 3; continue; }
  st=$(json 'd["state"]' <<<"$s")
  case "$st" in
    used)     echo; echo "✓ $(json 'd.get("usedBy",{}).get("device","The device")' <<<"$s") signed in as this yoji's owner. The claim code is used up."; exit 0;;
    expired)  echo; echo "The claim code expired. Run this script again for a new one."; exit 1;;
    replaced) echo; echo "A newer claim code replaced this one."; exit 1;;
  esac
  next=$(json '" ".join("{}|{}|{}|{}".format(r["id"],r["check"],(r.get("device") or "An unnamed device").replace(" ","_"),r.get("platform") or "") for r in d["waiting"])' <<<"$s")
  for r in $next; do
    IFS='|' read -r rid check dev plat <<<"$r"
    case "$asked" in *" $rid "*) continue;; esac
    asked="$asked$rid "
    echo
    echo "Sign-in request   ${dev//_/ }${plat:+ ($plat)}"
    echo "Check number      $check   (the app shows the same number)"
    echo "Only say yes if you just entered the code in yoji yourself."
    read -r -p "Let it sign in as this yoji's owner? [y/N] " yn
    case "$yn" in [yY]|[yY][eE][sS]) approve=true;; *) approve=false;; esac
    result=$(call decide "{\"id\":\"$rid\",\"approve\":$approve}" | tr -d '"[:space:]')
    if [ "$result" = approved ]; then echo "Approved. Waiting for the app to finish signing in…"
    else echo "Not approved ($result). If you didn't expect that request, press Ctrl-C and run this again for a fresh code."; fi
  done
  sleep 2
done

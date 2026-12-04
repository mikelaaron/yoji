#!/usr/bin/env bash
# Forwards the container's 127.0.0.1:4501 to the Mac's Shared Space bridge (the container network gateway),
# then starts Convex as the stock image does.
GATEWAY=${BRIDGE_HOST:-$(ip route 2>/dev/null | awk '/default/ {print $3; exit}')}
GATEWAY=${GATEWAY:-192.168.64.1}
socat TCP-LISTEN:4501,bind=127.0.0.1,fork,reuseaddr TCP:"$GATEWAY":4501 &
exec ./run_backend.sh "$@"

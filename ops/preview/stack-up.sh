#!/usr/bin/env bash
# ops/preview/stack-up.sh — bring the isolated UAT preview up (idempotent).
#
# Quick tunnels are ephemeral: Cloudflare reclaims a *.trycloudflare.com host
# within hours, and the hostname stops resolving even while cloudflared is still
# running. That is what makes a previously shared URL "unreachable". This script
# always provisions a FRESH hostname and records it, so the answer to "what is
# the URL?" is always the file it prints.
#
#   STACK_ROOT   default /tmp/paynow-r4-integ
#   CF_BIN       default $STACK_ROOT/tools/cf/cloudflared
#   ATTEMPTS     tunnel provisioning attempts (Cloudflare returns 429 under load)
#
# Usage:  ops/preview/stack-up.sh [--no-tunnel]
set -uo pipefail

STACK_ROOT="${STACK_ROOT:-/tmp/paynow-r4-integ}"
WT="${WT:-$STACK_ROOT/wt}"
CF_BIN="${CF_BIN:-$STACK_ROOT/tools/cf/cloudflared}"
LOGS="$STACK_ROOT/staging/logs"
ATTEMPTS="${ATTEMPTS:-12}"
WANT_TUNNEL=1
[ "${1:-}" = "--no-tunnel" ] && WANT_TUNNEL=0

say() { printf '[stack-up] %s\n' "$*"; }
need() { curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$1"; }

mkdir -p "$LOGS"

# ── 1. services (start only what is down) ────────────────────────────
start_if_down() {
  local port="$1" script="$2" name="$3"
  if [ -n "$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null)" ]; then
    say "$name already listening on :$port"
    return 0
  fi
  say "$name is down — starting"
  ( nohup "$script" >/dev/null 2>&1 & )
}

set -a
# shellcheck disable=SC1091
. "$STACK_ROOT/staging/stack.env"
# shellcheck disable=SC1091
. "$STACK_ROOT/staging/secrets.env"
set +a
export PAYMENT_CHARGE_MODE="${PAYMENT_CHARGE_MODE:-order_total}"

start_if_down 4310 "$STACK_ROOT/start-trailbase.sh" trailbase
start_if_down 3002 "$STACK_ROOT/start-engine.sh"    trade-engine
start_if_down 3006 "$STACK_ROOT/start-finance.sh"   finance
start_if_down 4330 "$STACK_ROOT/start-next.sh"      next
start_if_down 4340 "$STACK_ROOT/start-gateway.sh"   gateway
start_if_down 4350 "$STACK_ROOT/start-gate.sh"      access-gate

for i in $(seq 1 20); do
  [ "$(need http://127.0.0.1:4350/__gate/health)" = "200" ] && break
  sleep 1
done

say "local health probe:"
for p in 4310 3002 3006 4330 4340 4350; do
  printf '  :%-5s %s\n' "$p" "$( [ -n "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null)" ] && echo up || echo DOWN )"
done

[ "$WANT_TUNNEL" = "1" ] || exit 0

# ── 2. fresh tunnel ──────────────────────────────────────────────────
# Kill any stale connector: a reclaimed tunnel leaves the process alive but the
# hostname dead, which is indistinguishable from "nothing is running".
pkill -f "cloudflared tunnel --url http://127.0.0.1:4350" 2>/dev/null
sleep 1

URLFILE="$STACK_ROOT/staging/public-url.txt"
rm -f "$URLFILE"
for attempt in $(seq 1 "$ATTEMPTS"); do
  CUR="$LOGS/tunnel-cur.log"
  : > "$CUR"
  ( "$CF_BIN" tunnel --url http://127.0.0.1:4350 --no-autoupdate --protocol http2 --loglevel info >"$CUR" 2>&1 & )
  for _ in $(seq 1 30); do
    sleep 2
    if grep -q "Registered tunnel connection" "$CUR" 2>/dev/null; then
      URL=$(grep -oE "https://[a-z0-9-]+\.trycloudflare\.com" "$CUR" | tail -1)
      if [ -n "$URL" ]; then
        printf '%s\n' "$URL" > "$URLFILE"
        say "tunnel up: $URL"
        printf '\nPUBLIC URL: %s\n' "$URL"
        exit 0
      fi
    fi
    grep -q "provisioning failed" "$CUR" 2>/dev/null && break
  done
  say "attempt $attempt failed ($(grep -oE 'status [0-9]+' "$CUR" | tail -1)) — retrying"
  pkill -f "cloudflared tunnel --url http://127.0.0.1:4350" 2>/dev/null
  sleep 20
done

say "could not provision a tunnel after $ATTEMPTS attempts"
say "local access only: http://127.0.0.1:4350 (gate) — credentials in staging/gate.env"
exit 1

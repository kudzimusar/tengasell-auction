#!/usr/bin/env bash
# TENGASELL-BACKEND-READINESS-01 Gate 1 — full isolated-stack restart (durability
# proof). Kills EVERY service by port (never by process-name pattern — this
# sandbox hosts unrelated services), restarts in dependency order, prints a
# health table. Data must survive in the disposable stores.
set -uo pipefail
STACK=/home/z/tgs-integ
REPO=/home/z/tengasell
LOGS=$STACK/logs

kill_port() {
  local pid
  # lsof misses the Next standalone server's binding shape on this host —
  # always cross-check with ss before declaring a port free.
  pid=$(lsof -nP -iTCP:$1 -sTCP:LISTEN -t 2>/dev/null)
  [ -z "$pid" ] && pid=$(ss -tlnp 2>/dev/null | grep -E "[:.]$1\b" | grep -oP 'pid=\K[0-9]+' | head -1)
  [ -n "$pid" ] && kill "$pid" 2>/dev/null && echo "  stopped :$1 (pid $pid)"
}

echo "== stop (all ports) =="
for p in 4340 4330 3002 3004 3005 3006 3007 3008 4310; do kill_port $p; done
sleep 3

echo "== start (dependency order) =="
set -a; . $STACK/staging/stack.env; set +a

setsid nohup "$STACK/tools/tb/trail" --depot "$STACK/staging/traildepot" run --address 127.0.0.1:4310 >"$LOGS/trailbase-restart.log" 2>&1 < /dev/null &
for i in $(seq 1 60); do curl -fsS -o /dev/null "http://127.0.0.1:4310/api/records/v1/categories?limit=1" 2>/dev/null && break; sleep 1; done
echo "  trailbase :4310 up"

for svc in trade-engine finance-service comms-service trust-service govern-service gis-service; do
  ( cd "$REPO/mini-services/$svc" && setsid nohup bun index.ts > "$LOGS/$svc-restart.log" 2>&1 < /dev/null & )
done
sleep 4

( cd "$REPO" && HOSTNAME=127.0.0.1 PORT=4330 NODE_ENV=production setsid nohup node .next/standalone/server.js > "$LOGS/next-restart.log" 2>&1 < /dev/null & )
sleep 5
GATEWAY_PORT_MAP="3001=4310,3002=3002" GATEWAY_ALLOW_PORTS="3001,3002" GATEWAY_HOST=127.0.0.1 \
  setsid nohup node "$REPO/scripts/gateway.mjs" --port 4340 --app 4330 --host 127.0.0.1 > "$LOGS/gateway-restart.log" 2>&1 < /dev/null &
sleep 3

echo "== health table =="
printf '  %-12s %-6s %s\n' service port status
probe() { printf '  %-12s %-6s %s\n' "$1" "$2" "$(curl -s --max-time 4 -o /dev/null -w '%{http_code}' "$3" 2>/dev/null)"; }
probe trailbase 4310 "http://127.0.0.1:4310/api/records/v1/categories?limit=1"
probe engine 3002 "http://127.0.0.1:3002/"
probe finance 3006 "http://127.0.0.1:3006/health"
probe comms 3005 "http://127.0.0.1:3005/health"
probe trust 3007 "http://127.0.0.1:3007/health"
probe govern 3008 "http://127.0.0.1:3008/health"
probe gis 3004 "http://127.0.0.1:3004/health"
probe next-bff 4330 "http://127.0.0.1:4330/api/public/status"
probe gateway 4340 "http://127.0.0.1:4340/"
echo "== restart complete =="

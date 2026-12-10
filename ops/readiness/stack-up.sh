#!/usr/bin/env bash
# TENGASELL-BACKEND-READINESS-01 §0 — provision + boot the isolated stack.
# Idempotent: re-provisions anything missing, then delegates the start to
# stack-restart.sh (same dependency order, same health table).
#
# Layout (all disposable; the repository is never mutated by this driver):
#   /home/z/tgs-integ/staging/traildepot   records store (copy of the repo depot)
#   /home/z/tgs-integ/staging/db/*.db       finance/comms/trust/govern + prisma platform
#   /home/z/tgs-integ/staging/stack.env     the environment above
#   /home/z/tgs-integ/logs/                 service logs
set -uo pipefail
STACK=/home/z/tgs-integ
REPO=/home/z/tengasell

mkdir -p "$STACK/staging/db" "$STACK/logs" "$STACK/tools/tb"

# TrailBase v0.35.1 binary (digest-verified at download time)
if [ ! -x "$STACK/tools/tb/trail" ]; then
  echo "FATAL: $STACK/tools/tb/trail is missing — provision it first" >&2
  exit 2
fi

# Disposable records depot: a COPY of the repository depot, plus the three
# synthetic UAT participants migration. The canonical depot in the repository
# is never modified by the readiness programme.
if [ ! -f "$STACK/staging/traildepot/config.textproto" ]; then
  cp -r "$REPO/mini-services/trailbase-db/traildepot" "$STACK/staging/traildepot"
fi
if [ ! -f "$STACK/staging/traildepot/migrations/main/U1000000010__readiness_users.sql" ]; then
  cp "$REPO/ops/readiness/readiness-users.migration.sql" \
     "$STACK/staging/traildepot/migrations/main/U1000000010__readiness_users.sql"
fi

# Environment file
if [ ! -f "$STACK/staging/stack.env" ]; then
  echo "FATAL: $STACK/staging/stack.env is missing" >&2
  exit 2
fi

# The BFF must exist as a standalone build before it can boot.
if [ ! -f "$REPO/.next/standalone/server.js" ]; then
  echo "NOTE: .next/standalone missing — building (webpack path)"
  ( cd "$REPO" && npx next build --webpack >/dev/null 2>&1 ) || { echo "FATAL: next build failed"; exit 2; }
fi

exec "$REPO/ops/readiness/stack-restart.sh"

#!/usr/bin/env bash
# Tengasell mini-service launcher — idempotent, used by cron to start services
# detached from any agent shell (the sandbox reaps agent-shell process trees).
# Usage: launch-service.sh <service-folder-name> <port> [entry]
set -u

# R6 payment safety (dev sandbox convenience): the trade engine's simulated
# order settlement (order:pay for the classic methods) is allowed in the
# dev sandbox by default — production deployments must NOT set this (the
# engine then fails closed and orders settle through the Paynow gateway
# only; see docs/PAYNOW.md §6).
ALLOW_SIMULATED_PAYMENTS="${ALLOW_SIMULATED_PAYMENTS:-1}"
export ALLOW_SIMULATED_PAYMENTS

FOLDER_NAME="${1:?usage: launch-service.sh <folder> <port> [entry]}"
PORT="${2:?port required}"
ENTRY="${3:-index.ts}"
# Anchor service paths to this script, not a recycled agent's home path.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BASE="${SCRIPT_DIR}/${FOLDER_NAME}"

# Detect listeners on both macOS (lsof) and Linux (ss); do not infer
# success from a missing Linux-only command.
port_listening() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1
  elif command -v ss >/dev/null 2>&1; then
    ss -tln "sport = :${PORT}" 2>/dev/null | grep -q "LISTEN"
  elif command -v nc >/dev/null 2>&1; then
    nc -z 127.0.0.1 "${PORT}" >/dev/null 2>&1
  else
    return 1
  fi
}

# Already listening? Nothing to do.
if port_listening; then
  echo "[launch] ${FOLDER_NAME} already listening on :${PORT}"
  exit 0
fi

cd "${BASE}" || { echo "[launch] folder not found: ${BASE}"; exit 1; }

LOG="${BASE}/${FOLDER_NAME}.log"
if ! command -v bun >/dev/null 2>&1; then
  echo "[launch] bun is required to launch ${FOLDER_NAME}" >&2
  exit 1
fi
if command -v setsid >/dev/null 2>&1; then
  setsid nohup bun "${ENTRY}" >> "${LOG}" 2>&1 < /dev/null &
else
  # macOS has nohup but typically does not provide setsid.
  nohup bun "${ENTRY}" >> "${LOG}" 2>&1 < /dev/null &
fi
LAUNCHER_PID=$!

# Give it a moment to bind, then confirm.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  sleep 0.5
  if port_listening; then
    echo "[launch] ${FOLDER_NAME} started on :${PORT} (launcher pid ${LAUNCHER_PID})"
    exit 0
  fi
done

echo "[launch] FAILED to start ${FOLDER_NAME} on :${PORT} — tail of ${LOG}:"
tail -5 "${LOG}"
exit 1

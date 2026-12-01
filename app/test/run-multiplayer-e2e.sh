#!/usr/bin/env bash
# Starts the development servers, then runs the two-person live-editing test.
# The test starts its own relay (needs `npm ci` in ../relay).
# Usage (from app/): bash test/run-multiplayer-e2e.sh [screenshots folder]
set -euo pipefail
out="${1:-../results/multiplayer}"
mkdir -p "$out"
export LATCHWORKS_UI_PORT="${LATCHWORKS_UI_PORT:-5173}" LATCHWORKS_API_PORT="${LATCHWORKS_API_PORT:-5174}" LATCHWORKS_RELAY_PORT="${LATCHWORKS_RELAY_PORT:-5245}"
node ../tools/dev-backend.ts > "$out/backend.log" 2>&1 &
backend=$!
npx vite > "$out/vite.log" 2>&1 &
vite=$!
trap 'kill $backend $vite 2>/dev/null || true' EXIT
ready=0
for _ in $(seq 60); do
  if curl -sf -o /dev/null "http://localhost:$LATCHWORKS_UI_PORT/" && curl -sf -o /dev/null -X POST -H 'content-type: application/json' -d '{}' "http://127.0.0.1:$LATCHWORKS_API_PORT/api/listPdks"; then
    ready=1
    break
  fi
  sleep 0.5
done
if [ "$ready" -ne 1 ]; then
  echo "Timed out waiting for Latchworks UI ($LATCHWORKS_UI_PORT) and backend ($LATCHWORKS_API_PORT)." >&2
  exit 1
fi
node test/multiplayer.e2e.ts "$out"

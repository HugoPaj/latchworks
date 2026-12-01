#!/usr/bin/env bash
# Starts the development servers, then times the editor UI on large schematics.
# Usage (from app/): bash test/run-scale.sh [parts ...]
set -euo pipefail
export LATCHWORKS_UI_PORT="${LATCHWORKS_UI_PORT:-5173}" LATCHWORKS_API_PORT="${LATCHWORKS_API_PORT:-5174}"
log="$(mktemp -d)"
node ../tools/dev-backend.ts > "$log/backend.log" 2>&1 &
backend=$!
npx vite > "$log/vite.log" 2>&1 &
vite=$!
trap 'kill $backend $vite 2>/dev/null || true; rm -rf "$log"' EXIT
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
node test/scale.e2e.ts "$@"

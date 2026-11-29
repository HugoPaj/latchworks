#!/usr/bin/env bash
# Starts the development servers, then drives the UI with a headless browser on every PDK.
# Usage (from app/): bash test/run-e2e.sh [screenshots folder]
set -euo pipefail
out="${1:-../results/e2e}"
export LATCHWORKS_UI_PORT="${LATCHWORKS_UI_PORT:-5173}" LATCHWORKS_API_PORT="${LATCHWORKS_API_PORT:-5174}"
# Crash-recovery copies written by the tests stay with the results, not in ~/.latchworks.
export LATCHWORKS_RECOVERY_DIR="${LATCHWORKS_RECOVERY_DIR:-$out/recovery}"
mkdir -p "$out"
node ../tools/dev-backend.ts > "$out/backend.log" 2>&1 &
backend=$!
npx vite > "$out/vite.log" 2>&1 &
vite=$!
trap 'kill $backend $vite 2>/dev/null || true' EXIT
for _ in $(seq 60); do
  curl -sf -o /dev/null http://localhost:$LATCHWORKS_UI_PORT/ && curl -sf -o /dev/null -X POST -H 'content-type: application/json' -d '{}' http://127.0.0.1:$LATCHWORKS_API_PORT/api/listPdks && break
  sleep 0.5
done
for card in "SKY130" "GF180MCU" "IHP SG13G2"; do
  dir="$out/${card// /_}"
  mkdir -p "$dir"
  PDK_CARD="$card" node test/inverter.e2e.ts "$dir"
  PDK_CARD="$card" node test/devices.e2e.ts "$dir"
  PDK_CARD="$card" node test/analyses.e2e.ts "$dir"
  PDK_CARD="$card" node test/annotation.e2e.ts "$dir"
  PDK_CARD="$card" node test/specs.e2e.ts "$dir"
  PDK_CARD="$card" node test/signoff.e2e.ts "$dir"
  PDK_CARD="$card" node test/layout.e2e.ts "$dir"
done
node test/resilience.e2e.ts "$out"

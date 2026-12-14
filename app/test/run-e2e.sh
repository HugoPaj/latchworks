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
for card in "SKY130" "GF180MCU" "IHP SG13G2"; do
  dir="$out/${card// /_}"
  mkdir -p "$dir"
  PDK_CARD="$card" node test/inverter.e2e.ts "$dir"
  PDK_CARD="$card" node test/devices.e2e.ts "$dir"
  PDK_CARD="$card" node test/analyses.e2e.ts "$dir"
  PDK_CARD="$card" node test/annotation.e2e.ts "$dir"
  PDK_CARD="$card" node test/specs.e2e.ts "$dir"
  PDK_CARD="$card" node test/runs.e2e.ts "$dir"
  PDK_CARD="$card" node test/signoff.e2e.ts "$dir"
  PDK_CARD="$card" node test/layout.e2e.ts "$dir"
  PDK_CARD="$card" node test/hierarchy.e2e.ts "$dir"
  PDK_CARD="$card" node test/parasitics.e2e.ts "$dir"
done
# Fixed foundry cells (the bipolars) are declared by SKY130 and GF180MCU.
for card in "SKY130" "GF180MCU"; do
  PDK_CARD="$card" node test/foundry-cells.e2e.ts "$out/${card// /_}"
done
# Dummy fill needs a package that describes it (SKY130's has no density section).
for card in "GF180MCU" "IHP SG13G2"; do
  PDK_CARD="$card" node test/finishing.e2e.ts "$out/${card// /_}"
done
# Pad ring and seal ring: IHP SG13G2 declares its I/O library; SKY130 has none and must say so.
for card in "IHP SG13G2" "SKY130"; do
  PDK_CARD="$card" node test/pad-ring.e2e.ts "$out/${card// /_}"
done
# Dragging a cell from the browser onto the schematic does not depend on the package.
PDK_CARD="SKY130" node test/cell-drag.e2e.ts "$out/SKY130"
node test/resilience.e2e.ts "$out"
node test/review.e2e.ts "$out"
node test/wave-digital.e2e.ts "$out"
node test/schematic-constraints.e2e.ts "$out"
node test/tune.e2e.ts "$out"

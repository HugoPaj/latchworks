#!/bin/bash
# Runs one part of .github/workflows/iic-osic-tools.yml inside the IIC-OSIC-TOOLS image
# (hpretl/iic-osic-tools), with the image's own Magic, KLayout, Netgen, ngspice and Xyce found on
# PATH instead of the programs Latchworks bundles, so a difference between their versions and the
# bundled ones shows up as a failing test:
#
#   bash tools/iic-osic-tools-ci.sh <part>
#
# Parts: sky130, gf180mcu, ihp-sg13g2, ihp-sg13g2-padring (test/signoff-engine-<part>.test.ts with
# every deck required), correlation (tools/correlation.ts), xyce (test/xyce-engine.test.ts),
# librelane (test/librelane-engine.test.ts with the image's LibreLane: a project's RTL exported,
# hardened by LibreLane, imported and signed off).
# Node 24 or later must be on PATH (the workflow mounts the runner's at /opt/node).
part=${1:?name a part: sky130, gf180mcu, ihp-sg13g2, ihp-sg13g2-padring, correlation, xyce or librelane}

# The image sets PATH and LD_LIBRARY_PATH in a profile script that only login shells read; a
# `docker run` (or a CI container step) starts none, so read it here.
export IIC_OSIC_TOOLS_QUIET=1
# shellcheck source=/dev/null
source /etc/profile.d/iic-osic-tools-setup.sh
export PATH="/opt/node/bin:$PATH"
set -euo pipefail

# The image's programs, never the bundled ones: LATCHWORKS_SIGNOFF_TOOLS empty hides the bundled
# sign-off programs (core/signoff-tools.ts), so Magic, KLayout and Netgen come from PATH. ngspice
# and Xyce are named by their real paths: ngspice's code models sit at <bin>/../lib/ngspice, which
# the link in $TOOLS/bin does not have beside it.
export LATCHWORKS_SIGNOFF_TOOLS=""
export LATCHWORKS_NGSPICE="$(readlink -f "$(command -v ngspice)")"
export LATCHWORKS_XYCE="$(readlink -f "$(command -v Xyce)")"
export QT_QPA_PLATFORM=offscreen

echo "IIC-OSIC-TOOLS ${IIC_OSIC_TOOLS_VERSION:-unknown}; node $(node --version)"
for t in magic klayout netgen ngspice Xyce; do echo "$t: $(command -v "$t" || echo missing)"; done
magic --version || true
klayout -b -v || true
"$LATCHWORKS_NGSPICE" -v | head -n 3 || true
"$LATCHWORKS_XYCE" -v || true

case "$part" in
  sky130 | gf180mcu | ihp-sg13g2) pdks=$part ;;
  ihp-sg13g2-padring) pdks=ihp-sg13g2 ;;
  xyce | librelane) pdks=sky130 ;;
  correlation) pdks="sky130 gf180mcu ihp-sg13g2" ;;
  *) echo "Unknown part \"$part\"." >&2; exit 2 ;;
esac
# The PDKs' models, plug-ins and sign-off decks; no engine, no bundled programs, no Yosys.
# shellcheck disable=SC2086
node tools/setup.ts $pdks --skip-engine --skip-avt --skip-signoff-tools --skip-yosys

mkdir -p results
case "$part" in
  correlation)
    node tools/correlation.ts --out results/correlation-iic-osic-tools.md
    ;;
  xyce)
    LATCHWORKS_XYCE_REQUIRED=1 node --test test/xyce-engine.test.ts
    ;;
  librelane)
    # LibreLane reads the image's open_pdks build ($PDK_ROOT); the import and sign-off use the
    # package's own standard-cell netlist installed above.
    echo "librelane: $(command -v librelane || echo missing); PDK_ROOT=${PDK_ROOT:-unset}"
    LATCHWORKS_SIGNOFF_REQUIRED=1 LATCHWORKS_LIBRELANE_REQUIRED=1 node --test test/librelane-engine.test.ts
    ;;
  *)
    LATCHWORKS_SIGNOFF_REQUIRED=1 node --test "test/signoff-engine-$part.test.ts"
    ;;
esac

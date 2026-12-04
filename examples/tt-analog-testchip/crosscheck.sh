#!/bin/bash
# Checks a Tiny Tapeout submission's GDS without Latchworks: Magic DRC (full rules), Magic
# extraction and Netgen LVS against the submission's netlist, and KLayout DRC (FEOL, BEOL, off-grid),
# each driven directly by the stock open_pdks sky130A files that Tiny Tapeout's precheck installs
# (its magicrc, netgen setup and KLayout deck), not by Latchworks' sign-off jobs.
#
#   examples/tt-analog-testchip/crosscheck.sh <submission folder> <top cell> <work folder>
#
# Needs magic, netgen and klayout on PATH, and the PDK in $PDK_ROOT/sky130A (default: the one
# `node tools/tt-precheck.ts setup` installs). Exit 0 when all three are clean, 1 otherwise.
set -u
SUB=$(cd "$1" && pwd); TOP=$2; W=$3
PDK_ROOT=${PDK_ROOT:-${LATCHWORKS_TT_PRECHECK:-$HOME/.cache/latchworks/tt-precheck}/pdk}
PDK=sky130A; P=$PDK_ROOT/$PDK
export PDK_ROOT PDK
GDS=$SUB/gds/$TOP.gds; NET=$SUB/spice/$TOP.spice
for f in "$GDS" "$NET" "$P/libs.tech/magic/sky130A.magicrc"; do
  [ -f "$f" ] || { echo "Missing $f. Export the submission (build.ts <project> export <folder>) and run node tools/tt-precheck.ts setup."; exit 2; }
done
rm -rf "$W"; mkdir -p "$W"; cd "$W" || exit 2

cat > drc.tcl <<TCL
gds read $GDS
load $TOP
select top cell
drc style drc(full)
drc check
drc catchup
set f [open drc.txt w]
set n 0
foreach {why boxes} [drc listall why] { puts \$f "\$why: [llength \$boxes]"; incr n [llength \$boxes] }
close \$f
puts "DRC_COUNT \$n"
quit -noprompt
TCL
cat > ext.tcl <<TCL
gds read $GDS
load $TOP
select top cell
extract do local
extract all
ext2spice lvs
ext2spice -o layout.spice
quit -noprompt
TCL

ok=0
timeout 1200 magic -dnull -noconsole -rcfile "$P/libs.tech/magic/sky130A.magicrc" drc.tcl < /dev/null > drc.log 2>&1
if grep -q "^DRC_COUNT 0$" drc.log && [ ! -s drc.txt ]; then echo "Magic DRC: clean"; else echo "Magic DRC: errors (see $W/drc.txt, drc.log)"; ok=1; fi

timeout 1200 magic -dnull -noconsole -rcfile "$P/libs.tech/magic/sky130A.magicrc" ext.tcl < /dev/null > ext.log 2>&1
timeout 1200 netgen -batch lvs "layout.spice $TOP" "$NET $TOP" "$P/libs.tech/netgen/sky130A_setup.tcl" lvs.out < /dev/null > lvs.log 2>&1
if grep -q "Final result: Circuits match uniquely" lvs.out; then echo "Netgen LVS: $(grep -m1 'Number of devices' lvs.out | sed 's/|.*//;s/ *$//'), circuits match uniquely"; else echo "Netgen LVS: $(grep 'Final result' lvs.out) (see $W/lvs.out)"; ok=1; fi

timeout 1200 klayout -b -r "$P/libs.tech/klayout/drc/sky130A_mr.drc" -rd input="$GDS" -rd top_cell="$TOP" -rd report="$W/klayout.lyrdb" \
  -rd feol=true -rd beol=true -rd offgrid=true < /dev/null > klayout.log 2>&1
if [ -f klayout.lyrdb ]; then n=$(grep -c "<item>" klayout.lyrdb); else n=missing; fi
if [ "$n" = "0" ]; then echo "KLayout DRC: clean ($(grep -c '<category>' klayout.lyrdb) rules)"; else echo "KLayout DRC: $n findings (see $W/klayout.lyrdb)"; ok=1; fi
exit $ok

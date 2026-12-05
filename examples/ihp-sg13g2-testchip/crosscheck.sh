#!/bin/bash
# Checks the exported test chip without Latchworks: the IHP SG13G2 PDK's own deck files, run
# directly on the exported GDS and netlists (not through Latchworks' sign-off jobs or readers).
#
#   1. Magic DRC, full rules (ihp-sg13g2.magicrc, drc(full)): on the whole chip and on the core
#      alone. The only findings allowed are the foundry cells' own, which the PDK package records
#      per cell: 4 "LU.d, LU.d1" in each npn13G2 and 2 "Can't overlap those layers" in each
#      IOPadVdd / IOPadIOVdd where its neighbours abut it.
#   2. KLayout DRC (ihp-sg13g2.drc), antenna (antenna.drc) and density (density.drc): no finding.
#   3. KLayout LVS (sg13g2.lvs) of the whole chip against spice/<top>.cdl. The ring's abutting
#      substrate ties merge into one device whose perimeter differs from the CDL's, so the deck
#      never reports a clean chip; lvsdb-report.rb accepts only those ties (area within 1 %), the
#      ground pad's antenna diode, and the ring nets next to them, and checks that every net with a
#      pin name pairs with the schematic net of that name.
#   4. Netgen LVS (Magic extraction, ihp-sg13g2_setup.tcl) of the op-amp, the oscillator and the
#      core against spice/<top>.spice. On the core the only difference allowed is the npn13G2
#      emitter: IHP's Magic extraction leaves it unconnected inside the foundry's cell (which is why
#      Latchworks compares HBTs as black boxes in Netgen); KLayout LVS checks it.
#   5. Negative test: the op-amp's input and bias nets swapped in the CDL (and in the SPICE for
#      Netgen); both LVS checks must fail.
#
#   examples/ihp-sg13g2-testchip/crosscheck.sh <tapeout folder> <work folder>
#
# The tapeout folder is what `build.ts <project> export <folder>` writes (gds/, spice/). Needs
# magic, netgen and klayout on PATH and the PDK's tech files (default: the ones `npm run setup`
# installs; IHP_TECH moves them). Exit 0 when every check passes, 1 otherwise, 2 on bad usage.
set -u
[ $# -eq 2 ] || { echo "Usage: crosscheck.sh <tapeout folder> <work folder>"; exit 2; }
OUT=$(cd "$1" && pwd) || exit 2
W=$2
TOP=lw_ihp_testchip
CORE=chip
HERE=$(cd "$(dirname "$0")" && pwd)
T=${IHP_TECH:-$(ls -d "$HOME"/.cache/latchworks/pdks/ihp-sg13g2/*/tech 2>/dev/null | tail -1)}
GDS=$OUT/gds/$TOP.gds; SPICE=$OUT/spice/$TOP.spice; CDL=$OUT/spice/$TOP.cdl
for f in "$GDS" "$SPICE" "$CDL" "$T/magic/ihp-sg13g2.magicrc" "$T/klayout/lvs/sg13g2.lvs" "$T/netgen/ihp-sg13g2_setup.tcl"; do
  [ -f "$f" ] || { echo "Missing $f. Export the chip (build.ts <project> export <folder>) and install the PDK (npm run setup ihp-sg13g2), or set IHP_TECH."; exit 2; }
done
rm -rf "$W"; mkdir -p "$W"; W=$(cd "$W" && pwd); cd "$W" || exit 2
cp "$HERE/lvsdb-report.rb" .
ok=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; ok=1; }

# ---- 1. Magic DRC ----
magic_drc() { # <cell> <out>
  cat > "drc-$1.tcl" <<TCL
gds read $GDS
load $1
select top cell
expand
drc euclidean on
drc style drc(full)
drc check
drc catchup
set f [open $2 w]
foreach {why boxes} [drc listall why] { puts \$f "[llength \$boxes]\t\$why" }
close \$f
quit -noprompt
TCL
  timeout 10800 magic -dnull -noconsole -rcfile "$T/magic/ihp-sg13g2.magicrc" "drc-$1.tcl" < /dev/null > "drc-$1.log" 2>&1
}
# How many of each foundry cell the chip places, from the exported netlist.
n_npn=$(grep -cE "^X\S+ .* npn13G2( |$)" "$SPICE")
n_vdd=$(grep -cE "^XPAD_\S+ .* sg13g2_IOPadVdd$" "$SPICE")
n_iovdd=$(grep -cE "^XPAD_\S+ .* sg13g2_IOPadIOVdd$" "$SPICE")
check_magic() { # <label> <file> <expected LU.d> <expected overlap>
  [ -f "$2" ] || { fail "$1: Magic wrote no result (see ${2%.txt}.log)"; return; }
  local lu ov other
  lu=$(awk -F'\t' '$2 ~ /LU\.d, LU\.d1/ {n += $1} END {print n+0}' "$2")
  ov=$(awk -F'\t' '$2 ~ /^Can.t overlap those layers/ {n += $1} END {print n+0}' "$2")
  other=$(awk -F'\t' '$2 !~ /LU\.d, LU\.d1/ && $2 !~ /^Can.t overlap those layers/ {n += $1} END {print n+0}' "$2")
  if [ "$lu" = "$3" ] && [ "$ov" = "$4" ] && [ "$other" = 0 ]; then
    pass "$1: only the foundry cells' own findings ($lu LU.d in the npn13G2s, $ov overlap in the supply pads)"
  else
    fail "$1: $lu LU.d (expected $3), $ov overlap (expected $4), $other other; see $2"
  fi
}
magic_drc "$CORE" drc-core.txt
check_magic "Magic DRC, core" drc-core.txt $((4 * n_npn)) 0
magic_drc "$TOP" drc-chip.txt
check_magic "Magic DRC, chip" drc-chip.txt $((4 * n_npn)) $((2 * (n_vdd + n_iovdd)))

# ---- 2. KLayout DRC, antenna, density ----
for deck in drc:ihp-sg13g2.drc antenna:rule_decks/antenna.drc density:rule_decks/density.drc; do
  name=${deck%%:*}; file=$T/klayout/drc/${deck#*:}
  timeout 10800 klayout -b -r "$file" -rd input="$GDS" -rd report="$W/$name.lyrdb" -rd topcell=$TOP -rd log="$W/$name.log" -rd run_mode=flat \
    -rd drc_json="$T/klayout/drc/rule_decks/sg13g2_tech_default.json" < /dev/null > "$name.out" 2>&1
  if [ ! -f "$name.lyrdb" ]; then fail "KLayout $name: no report (see $W/$name.out)"; continue; fi
  n=$(grep -c "<item>" "$name.lyrdb")
  if [ "$n" = 0 ]; then pass "KLayout $name: no finding ($(grep -c '<category>' "$name.lyrdb") rules)"; else fail "KLayout $name: $n findings (see $W/$name.lyrdb)"; fi
done

# ---- 3. KLayout LVS of the whole chip ----
klayout_lvs() { # <schematic> <name>
  timeout 10800 klayout -b -r "$T/klayout/lvs/sg13g2.lvs" -rd input="$GDS" -rd report="$W/$2.lvsdb" -rd topcell=$TOP -rd schematic="$1" \
    -rd target_netlist="$W/$2_extracted.cir" -rd log="$W/$2.log" -rd run_mode=flat -rd combine_devices=true -rd disable_tap_extraction=false < /dev/null > "$2.out" 2>&1
  [ -f "$2.lvsdb" ] && klayout -b -r lvsdb-report.rb -rd lvsdb="$W/$2.lvsdb" > "$2.report" 2>&1
  grep "^VERDICT" "$2.report" 2>/dev/null || echo "VERDICT none"
}
v=$(klayout_lvs "$CDL" lvs)
case "$v" in
  "VERDICT match"*|"VERDICT accepted"*) pass "KLayout LVS, chip: $(grep -c '^DEVICE paired' lvs.report) ring ties and antenna diodes paired by area, $(grep -c '^NET' lvs.report) ring nets next to them; every other device and net matches (${v#VERDICT })" ;;
  *) fail "KLayout LVS, chip: $v (see $W/lvs.report)" ;;
esac

# ---- 4. Netgen LVS ----
# The npn13G2 cell is renamed first: a subcircuit named like the device model would stand for the
# device in Netgen's eyes; renamed, Netgen opens it up and compares the transistor inside.
cat > ext.tcl <<TCL
gds read $GDS
cellname rename npn13G2 npn13G2_cell
load $CORE
select top cell
extract all
ext2spice lvs
ext2spice -o layout.spice
quit -noprompt
TCL
timeout 3600 magic -dnull -noconsole -rcfile "$T/magic/ihp-sg13g2.magicrc" ext.tcl < /dev/null > ext.log 2>&1
netgen_lvs() { # <layout cell> <schematic file> <schematic cell> <out>
  timeout 3600 netgen -batch lvs "layout.spice $1" "$2 $3" "$T/netgen/ihp-sg13g2_setup.tcl" "$4" < /dev/null > "${4%.out}.log" 2>&1
}
for pair in opamp:cell_opamp osc:cell_osc; do
  l=${pair%%:*}; s=${pair#*:}
  netgen_lvs "$l" "$SPICE" "$s" "netgen-$l.out"
  if grep -qE "Netlists match uniquely|Circuits match uniquely" "netgen-$l.out"; then
    pass "Netgen LVS, $l: $(grep -m1 'Number of devices' "netgen-$l.out" | sed 's/|.*//;s/ *$//'), netlists match uniquely"
  else fail "Netgen LVS, $l: $(grep 'Final result' "netgen-$l.out" | tail -1) (see $W/netgen-$l.out)"; fi
done
netgen_lvs "$CORE" "$SPICE" "$CORE" netgen-core.out
# Unmatched layout nets, apart from the npn13G2 emitters inside the foundry cell.
emitter_only() { # <out>: true when the devices and pins agree and the only unmatched nets are npn13G2 emitters
  local dev bad
  dev=$(grep -m1 "Number of devices" "$1" | grep -c Mismatch)
  bad=$(grep -E "^Net: .*\|\(no matching net\)|\(no matching net\) *\|Net:" "$1" | grep -vc "npn13G2_cell:")
  [ "$dev" = 0 ] && [ "$bad" = 0 ] && grep -q "npn13G2_cell:.*(no matching net)" "$1" && ! grep -q "failed pin matching" "$1"
}
if emitter_only netgen-core.out; then
  pass "Netgen LVS, core: $(grep -m1 'Number of devices' netgen-core.out | sed 's/|.*//;s/ *$//'); every net matches but the npn13G2 emitters, which Magic's extraction leaves open"
else fail "Netgen LVS, core: more than the npn13G2 emitters differ (see $W/netgen-core.out)"; fi

# ---- 5. Negative test: the op-amp's input and bias swapped ----
swap='{ if (t) for (i = 1; i <= NF; i++) { if ($i == "ainp") $i = "aib"; else if ($i == "aib") $i = "ainp" } print }'
awk "/^\\.subckt $TOP /{t=1; print; next} /^XPAD_/{t=0} $swap" "$CDL" > swapped.cdl
v=$(klayout_lvs "$W/swapped.cdl" lvs-swapped)
case "$v" in
  "VERDICT FAIL"*) pass "negative: KLayout LVS fails with the op-amp's input and bias swapped ($(grep -c '^NAME' lvs-swapped.report) nets under the wrong pin name)" ;;
  *) fail "negative: KLayout LVS did not fail with the op-amp's input and bias swapped: $v" ;;
esac
awk "/^\\.subckt $CORE /{t=1; print; next} /^\\.ends $CORE\$/{t=0} $swap" "$SPICE" > swapped.spice
netgen_lvs "$CORE" swapped.spice "$CORE" netgen-swapped.out
if emitter_only netgen-swapped.out || grep -q "Circuits match uniquely" netgen-swapped.out; then
  fail "negative: Netgen LVS did not fail with the op-amp's input and bias swapped"
else pass "negative: Netgen LVS fails with the op-amp's input and bias swapped ($(grep 'Final result' netgen-swapped.out | tail -1 | sed 's/Final result: //;s/\.$//'), $(grep -c '\*\*Mismatch\*\*' netgen-swapped.out) pins and counts marked)"; fi

exit $ok

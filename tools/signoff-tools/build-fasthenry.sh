#!/usr/bin/env bash
# Builds FastHenry (MIT's partial-inductance solver, FastFieldSolvers' 64-bit port) for the EM
# jobs of the app (core/em-job.ts): one self-contained program, plain C, no libraries but libm.
#
#   tools/signoff-tools/build-fasthenry.sh <work dir> <pack dir>
#
# The pack is laid out as
#
#   fasthenry/bin/fasthenry[.exe]   the program
#   fasthenry/tool.json             how the app starts it (core/signoff-tools.ts reads it)
#   fasthenry/MANIFEST              the source and commit it was built from
#   licenses/fasthenry-LICENSE      MIT's 2003 licence and Kundert's (sparse) licence
#
# Runs on Linux and macOS (cc) and on Windows under MSYS2 UCRT64 (gcc, linked statically so
# no MinGW DLL goes with it). The source is K&R C from the 1990s: it is compiled as gnu89, with
# the diagnostics GCC 14+ and Clang 16+ turned into errors (implicit int and declarations,
# int/pointer conversions, `return;` in an int function) left as warnings.
# Two changes to the source, both checked: main() returns 0 (it fell off its end, so the exit
# status was whatever was in the register: 200 on x86-64 Linux), and on Windows a stand-in for
# sbrk(), which FastHenry calls only to print its memory use.
#
# Variables: FASTHENRY_REPO, FASTHENRY_COMMIT (the pinned source), FASTHENRY_SRC (a checkout to
# use instead of cloning), CC.
set -euo pipefail

work=$(mkdir -p "$1" && cd "$1" && pwd)
pack=$(mkdir -p "$2" && cd "$2" && pwd)
: "${FASTHENRY_REPO:=https://github.com/ediloren/FastHenry2.git}"
: "${FASTHENRY_COMMIT:=363e43ed57ad3b9affa11cba5a86624fad0edaa9}"
: "${FASTHENRY_VERSION:=3.0.1}"

case "$(uname -s)" in
  Linux) os=linux; exe= ;;
  Darwin) os=macos; exe= ;;
  MINGW*|MSYS*|UCRT*|CLANG*) os=windows; exe=.exe ;;
  *) echo "unsupported system $(uname -s)"; exit 2 ;;
esac
if [ "$os" = windows ]; then cc=${CC:-$(command -v gcc)}; else cc=${CC:-$(command -v cc || command -v gcc || command -v clang)}; fi
echo "building FastHenry $FASTHENRY_VERSION ($FASTHENRY_COMMIT) for $os with $cc"

# ---------- source ----------
src="$work/fasthenry-src"
if [ -n "${FASTHENRY_SRC:-}" ]; then
  rm -rf "$src" && cp -R "$FASTHENRY_SRC" "$src"
else
  rm -rf "$src"
  git init -q "$src"
  git -C "$src" fetch -q --depth 1 "$FASTHENRY_REPO" "$FASTHENRY_COMMIT"
  git -C "$src" checkout -q FETCH_HEAD
fi
got=$(git -C "$src" rev-parse HEAD 2>/dev/null || echo unknown)
[ -n "${FASTHENRY_SRC:-}" ] || [ "$got" = "$FASTHENRY_COMMIT" ] || { echo "checked out $got, not $FASTHENRY_COMMIT"; exit 1; }
fh="$src/src/fasthenry"

# main() falls off its end: make it return 0, so a run that worked exits 0.
perl -0pi -e 's/(printf\("   Total:               %lg\\n",totaltime\);\n)/$1  return 0;\n/' "$fh/induct.c"
grep -q '^  return 0;$' "$fh/induct.c" || { echo "could not patch main() in induct.c"; exit 1; }

# ---------- build ----------
obj="$work/fasthenry-obj"
rm -rf "$obj" && mkdir -p "$obj"
flags=(-O2 -std=gnu89 -w -fcommon -fno-strict-aliasing)
# Each compiler knows only some of these (GCC refuses -Wno-error= for a warning it lacks).
probe="$work/probe.c"
echo 'int latchworks_probe;' > "$probe"
for f in -Wno-error=implicit-int -Wno-error=implicit-function-declaration -Wno-error=int-conversion \
  -Wno-error=incompatible-pointer-types -Wno-error=incompatible-function-pointer-types \
  -Wno-error=return-mismatch -Wno-error=return-type; do
  "$cc" -Werror "$f" -c "$probe" -o "$work/probe.o" 2>/dev/null && flags+=("$f")
done
echo "flags: ${flags[*]}"
ldflags=()
# FOUR: BSD timers (getrusage), which Windows lacks; without it FastHenry times nothing.
[ "$os" = windows ] || flags+=(-DFOUR)
[ "$os" = windows ] && ldflags+=(-static)
sources=(
  sparse/spAllocate.c sparse/spBuild.c sparse/spFactor.c sparse/spOutput.c sparse/spSolve.c
  sparse/spUtils.c sparse/spCompat.c sparse/spFortran.c
  induct.c gmres.c savemat_mod.c readGeom.c joelself.c writefastcap.c SetupMulti.c calcp.c
  SetupComputePsi.c mulSetup.c BreakupSeg.c Precond.c addgroundplane.c findpaths.c fillM.c
  cx_ludecomp.c parse_command_line.c default_opts.c Prec_cost.c hole.c dist_betw_fils.c
  mutual.c newPrecond.c deg_mutual.c barnoldi.c regurgitate.c
  mulGlobal.c mulDo.c mulMulti.c mulLocal.c mulMats.c direct.c uglieralloc.c capsolve.c
  find_nonuni_path.c read_tree.c contact.c
)
if [ "$os" = windows ]; then
  # sbrk() only reports memory use; MinGW has none.
  printf '#include <stdint.h>\nstatic char latchworks_brk;\nchar *sbrk(intptr_t n) { (void)n; return &latchworks_brk; }\n' > "$fh/latchworks_sbrk.c"
  sources+=(latchworks_sbrk.c)
fi
for f in "${sources[@]}"; do
  "$cc" "${flags[@]}" -I"$fh" -I"$fh/sparse" -c "$fh/$f" -o "$obj/$(basename "${f%.c}").o"
done
out="$pack/fasthenry"
rm -rf "$out" && mkdir -p "$out/bin" "$pack/licenses"
"$cc" -o "$out/bin/fasthenry$exe" "$obj"/*.o "${ldflags[@]}" -lm
[ "$os" = windows ] || strip "$out/bin/fasthenry$exe" 2>/dev/null || true
ls -l "$out/bin/fasthenry$exe"

# ---------- smoke test: a straight wire 1000 x 10 x 2 µm of copper ----------
# R = l / (σ w t) = 1000 / (58 * 10 * 2) = 0.862 Ω at low frequency, more at 1 GHz (skin depth
# 2.1 µm); L ≈ 1.12 nH (Grover), so Im Z ≈ 7.05 Ω at 1 GHz.
t="$work/smoke"
rm -rf "$t" && mkdir -p "$t"
cat > "$t/wire.inp" <<'EOF'
* Latchworks smoke test: a straight copper wire, 1000 um x 10 um x 2 um
.units um
N1 x=0 y=0 z=0
N2 x=1000 y=0 z=0
E1 N1 N2 w=10 h=2 sigma=58 nwinc=3 nhinc=1
.external N1 N2 P1
.freq fmin=1e6 fmax=1e9 ndec=1
.end
EOF
(cd "$t" && "$out/bin/fasthenry$exe" wire.inp > smoke.log) || { cat "$t/smoke.log"; echo "FastHenry exited with $?"; exit 1; }
cat "$t/Zc.mat"
awk '
  /^Impedance matrix for frequency = / { f = $6; getline; im = $2; sub(/j$/, "", im); r[f] = $1; x[f] = im }
  END {
    if (!("1e+06" in r) || !("1e+09" in r)) { print "Zc.mat lacks the 1 MHz or the 1 GHz impedance"; exit 1 }
    l = x["1e+09"] / (2 * 3.141592653589793 * 1e9) * 1e9
    printf "smoke: R %.4f ohm at 1 MHz, %.4f ohm at 1 GHz, L %.4f nH\n", r["1e+06"], r["1e+09"], l
    if (r["1e+06"] < 0.85 || r["1e+06"] > 0.875 || l < 1.08 || l > 1.16 || r["1e+09"] <= r["1e+06"]) {
      print "out of range (R 0.862 ohm at DC rising with the skin effect, L 1.12 nH expected)"; exit 1
    }
  }' "$t/Zc.mat"

# ---------- how the app starts it ----------
cat > "$out/tool.json" <<EOF
{
  "tool": "fasthenry",
  "version": "$FASTHENRY_VERSION",
  "program": "bin/fasthenry$exe",
  "args": [],
  "env": {}
}
EOF
cat "$out/tool.json"
{
  echo "fasthenry $FASTHENRY_VERSION"
  echo "source $FASTHENRY_REPO"
  echo "commit $got"
  echo "built $(date -u +%Y-%m-%dT%H:%M:%SZ) on $os with $("$cc" --version 2>/dev/null | head -1)"
} > "$out/MANIFEST"

# ---------- licences ----------
{
  cat <<'EOF'
FastHenry, as built for Latchworks from https://github.com/ediloren/FastHenry2 (master: the
M.I.T. distribution with FastFieldSolvers S.R.L.'s 64-bit fixes). The M.I.T. code is under the
licence M.I.T. granted in 2003 (below; the 1990s headers in the source are superseded by it, as
FastFieldSolvers' own distribution states), the sparse matrix package under Kundert's.

----- License agreement for the M.I.T. copyrighted material

Copyright (C) 2003 by the Board of Trustees of Massachusetts Institute of
Technology, hereafter designated as the Copyright Owners.

License to use, copy, modify, sell and/or distribute this software and
its documentation for any purpose is hereby granted without royalty,
subject to the following terms and conditions:

1.  The above copyright notice and this permission notice must
appear in all copies of the software and related documentation.

2.  The names of the Copyright Owners may not be used in advertising or
publicity pertaining to distribution of the software without the specific,
prior written permission of the Copyright Owners.

3.  THE SOFTWARE IS PROVIDED "AS-IS" AND THE COPYRIGHT OWNERS MAKE NO
REPRESENTATIONS OR WARRANTIES, EXPRESS OR IMPLIED, BY WAY OF EXAMPLE, BUT NOT
LIMITATION.  THE COPYRIGHT OWNERS MAKE NO REPRESENTATIONS OR WARRANTIES OF
MERCHANTABILITY OR FITNESS FOR ANY PARTICULAR PURPOSE OR THAT THE USE OF THE
SOFTWARE WILL NOT INFRINGE ANY PATENTS, COPYRIGHTS TRADEMARKS OR OTHER
RIGHTS. THE COPYRIGHT OWNERS SHALL NOT BE LIABLE FOR ANY LIABILITY OR DAMAGES
WITH RESPECT TO ANY CLAIM BY LICENSEE OR ANY THIRD PARTY ON ACCOUNT OF, OR
ARISING FROM THE LICENSE, OR ANY SUBLICENSE OR USE OF THE SOFTWARE OR ANY
SERVICE OR SUPPORT.

LICENSEE shall indemnify, hold harmless and defend the Copyright Owners and
their trustees, officers, employees, students and agents against any and all
claims arising out of the exercise of any rights under this Agreement,
including, without limiting the generality of the foregoing, against any
damages, losses or liabilities whatsoever with respect to death or injury to
person or damage to property arising from or out of the possession, use, or
operation of Software or Licensed Program(s) by LICENSEE or its customers.

----- License agreement for the Kenneth S. Kundert and the University of California copyrighted material

Copyright (c) 1985,86,87,88
by Kenneth S. Kundert and the University of California.

Permission to use, copy, modify, and distribute this software and
its documentation for any purpose and without fee is hereby granted,
provided that the copyright notices appear in all copies and
supporting documentation and that the authors and the University of
California are properly credited.  The authors and the University of
California make no representations as to the suitability of this
software for any purpose.  It is provided `as is', without express
or implied warranty.
EOF
} > "$pack/licenses/fasthenry-LICENSE"
echo "packed into $pack"

#!/usr/bin/env bash
# Builds serial Xyce (no MPI) for the Latchworks Xyce add-on and for the Xyce CI check
# (.github/workflows/xyce-verify.yml): Trilinos with the packages Xyce's own initial cache
# (cmake/trilinos/trilinos-base.cmake) enables, then Xyce with FFTW, so harmonic balance is in.
#
#   tools/addons/build-xyce.sh <work dir> <pack dir>
#
# The pack is laid out as
#
#   xyce/bin/Xyce        the program
#   xyce/lib/            the libraries it loads (BLAS, LAPACK, FFTW, SuiteSparse AMD, ...),
#                        found through $ORIGIN / @loader_path rpaths
#   xyce/tool.json       how the app starts it (core/addons.ts, app/src-tauri/src/addons.rs)
#   xyce/MANIFEST        the sources it was built from, and each file's SHA-256
#   xyce/LICENSE         GPL-3.0 (Xyce), BSD (Trilinos)
#
# Then a smoke deck: a driven .HB of an RC low-pass (run without -r, which Xyce refuses for
# .HB), checked for its .HB.FD.prn table.
# Linux and macOS. Windows users take Sandia's own installer (https://xyce.sandia.gov/downloads).
# Needs cmake, C/C++/Fortran compilers, bison, flex, BLAS, LAPACK, FFTW 3 and SuiteSparse.
#
# Variables: XYCE_VERSION (a Release-<version> tag), TRILINOS_BRANCH, JOBS.
set -euo pipefail

work=$(mkdir -p "$1" && cd "$1" && pwd)
pack=$(mkdir -p "$2" && cd "$2" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
: "${XYCE_VERSION:=7.9.0}"
# The oldest Trilinos Xyce's INSTALL.md names, and the one its release was tested with.
: "${TRILINOS_BRANCH:=trilinos-release-14-4-branch}"
: "${JOBS:=4}"
case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=macos ;;
  *) echo "Xyce add-on builds on Linux and macOS; on Windows use Sandia's installer"; exit 2 ;;
esac

mkdir -p "$work/src"
[ -d "$work/src/Trilinos/.git" ] || git clone -q --depth 1 --branch "$TRILINOS_BRANCH" https://github.com/trilinos/Trilinos.git "$work/src/Trilinos"
[ -d "$work/src/Xyce/.git" ] || git clone -q --depth 1 --branch "Release-$XYCE_VERSION" https://github.com/Xyce/Xyce.git "$work/src/Xyce"

# Trilinos 14.4's kokkos-kernels reads SPADDHandle::sort_option without declaring it; newer clang
# (Apple clang 17) refuses that. Later kokkos-kernels declares it, as here.
spadd="$work/src/Trilinos/packages/kokkos-kernels/sparse/src/KokkosSparse_spadd_handle.hpp"
if [ -f "$spadd" ] && grep -q 'this->sort_option' "$spadd" && ! grep -q 'int sort_option' "$spadd"; then
  perl -0pi -e 's/(\n  int get_sort_option\(\) \{ return this->sort_option; \}\n)/$1\n  int sort_option = -1;\n/' "$spadd"
  grep -q 'int sort_option' "$spadd" || { echo "could not patch $spadd" >&2; exit 1; }
fi

prefix="$work/prefix"
extra=()
trilinos_extra=()
if [ "$os" = macos ]; then
  # Homebrew's bison and flex (macOS ships bison 2.3, too old) and its SuiteSparse.
  extra+=(-DBISON_EXECUTABLE="$(brew --prefix bison)/bin/bison" -DFLEX_EXECUTABLE="$(brew --prefix flex)/bin/flex" -DFLEX_INCLUDE_DIR="$(brew --prefix flex)/include")
  export CMAKE_PREFIX_PATH="$(brew --prefix suite-sparse):$(brew --prefix fftw):$(brew --prefix openblas):${CMAKE_PREFIX_PATH:-}"
  for d in "$(brew --prefix suite-sparse)/include/suitesparse" "$(brew --prefix suite-sparse)/include"; do
    if [ -f "$d/amd.h" ]; then trilinos_extra+=(-DAMD_INCLUDE_DIRS="$d"); break; fi
  done
else
  # Debian/Ubuntu libsuitesparse-dev installs amd.h under /usr/include/suitesparse.
  for d in /usr/include/suitesparse /usr/include; do
    if [ -f "$d/amd.h" ]; then trilinos_extra+=(-DAMD_INCLUDE_DIRS="$d"); break; fi
  done
fi

if [ ! -f "$prefix/lib/cmake/Trilinos/TrilinosConfig.cmake" ] && [ ! -f "$prefix/lib64/cmake/Trilinos/TrilinosConfig.cmake" ]; then
  rm -rf "$work/build-trilinos"
  cmake -S "$work/src/Trilinos" -B "$work/build-trilinos" -C "$work/src/Xyce/cmake/trilinos/trilinos-base.cmake" \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$prefix" -DBUILD_SHARED_LIBS=OFF "${trilinos_extra[@]}"
  cmake --build "$work/build-trilinos" -j "$JOBS" -t install
fi
rm -rf "$work/build-xyce"
cmake -S "$work/src/Xyce" -B "$work/build-xyce" -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$prefix" \
  -DTrilinos_ROOT="$prefix" -DBUILD_SHARED_LIBS=OFF "${extra[@]}"
cmake --build "$work/build-xyce" -j "$JOBS" -t install

out="$pack/xyce"
rm -rf "$out" && mkdir -p "$out/bin" "$out/lib"
cp "$prefix/bin/Xyce" "$out/bin/"
case $os in
  linux) "$here/linux-relocate.sh" "$out" "$out/lib" ;;
  macos) bash "$here/../signoff-tools/macos-relocate.sh" "$out" "$out/lib" ;;
esac
rmdir "$out/lib" 2>/dev/null || true
"$out/bin/Xyce" -capabilities | tee "$work/capabilities.txt"
grep -q 'FFT' "$work/capabilities.txt" || { echo "this Xyce has no FFT, so no harmonic balance (FFTW not found?)"; exit 1; }

cat > "$out/tool.json" <<JSON
{ "tool": "xyce", "version": "$XYCE_VERSION", "program": "bin/Xyce", "args": [], "capabilities": ["hb", "hb-multitone", "hb-oscillator", "lin", "noise"] }
JSON
{
  echo "Xyce $XYCE_VERSION (serial) add-on for Latchworks, built $(date -u +%Y-%m-%dT%H:%M:%SZ) on $(uname -sm)"
  echo "Xyce $(git -C "$work/src/Xyce" rev-parse HEAD) https://github.com/Xyce/Xyce (Release-$XYCE_VERSION)"
  echo "Trilinos $(git -C "$work/src/Trilinos" rev-parse HEAD) https://github.com/trilinos/Trilinos ($TRILINOS_BRANCH)"
  echo
  (cd "$out" && find . -type f ! -name MANIFEST | LC_ALL=C sort | while read -r f; do
    if command -v sha256sum >/dev/null; then sha256sum "$f"; else shasum -a 256 "$f"; fi
  done)
} > "$out/MANIFEST"
{ echo "Xyce: GPL-3.0 (https://github.com/Xyce/Xyce). Trilinos: BSD-3-Clause and LGPL-2.1 parts."; echo; cat "$work/src/Xyce/COPYING" 2>/dev/null || true; } > "$out/LICENSE"

# ---------- smoke test: a driven .HB, run as Latchworks runs it (no -r) ----------
smoke="$work/smoke"
rm -rf "$smoke" && mkdir -p "$smoke"
cat > "$smoke/circuit.cir" <<'CIR'
* Latchworks Xyce add-on smoke test: driven HB of an RC low-pass at its corner
V1 in 0 dc 0 sin(0 1 1e6)
R1 in out 1000
C1 out 0 1.59154943e-10
.hb 1000000
.options hbint numfreq=5
.print hb v(*)
.end
CIR
(cd "$smoke" && env -u LD_LIBRARY_PATH "$out/bin/Xyce" circuit.cir > run.log 2>&1) || { tail -40 "$smoke/run.log"; exit 1; }
test -s "$smoke/circuit.cir.HB.FD.prn" || { echo "no .HB.FD.prn"; tail -40 "$smoke/run.log"; exit 1; }
head -3 "$smoke/circuit.cir.HB.FD.prn"
echo "Xyce add-on ready in $out"

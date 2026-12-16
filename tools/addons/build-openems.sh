#!/usr/bin/env bash
# Builds openEMS (the FDTD solver) headless for the Latchworks openEMS add-on: the C++ program
# and the libraries it loads, no Python, no GUI (AppCSXCAD), no MPI. Latchworks writes the
# CSXCAD XML itself (core/em-extract.ts) and runs `openEMS <deck>.xml` (core/em-job.ts).
#
#   tools/addons/build-openems.sh <work dir> <pack dir>
#
# The pack is laid out as
#
#   openems/bin/openEMS[.exe]   the program
#   openems/lib/                fparser, CSXCAD, openEMS and the libraries they load (TinyXML,
#                               HDF5, Boost, zlib), found through $ORIGIN / @loader_path rpaths
#   openems/tool.json           how the app starts it (core/addons.ts, app/src-tauri/src/addons.rs)
#   openems/MANIFEST            the sources and commits it was built from, and each file's SHA-256
#   openems/LICENSE             GPL-3.0 (openEMS), LGPL-3.0 (CSXCAD, fparser)
#
# Then it runs a smoke deck: a 50 Ω microstrip thru between two lumped ports, written by
# tools/addons/openems-smoke.ts with the app's XML writer (core/em-openems.ts), one run per
# excited port, and reads S back with the app's code: passive, reciprocal, |S21| > 0.8. Needs cmake, a C++17 compiler, Boost, HDF5, TinyXML and zlib (the workflow
# installs them: apt on Linux, Homebrew on macOS, MSYS2 UCRT64 on Windows).
#
# Variables: OPENEMS_COMMIT, CSXCAD_COMMIT, FPARSER_COMMIT (the pinned sources), JOBS.
set -euo pipefail

work=$(mkdir -p "$1" && cd "$1" && pwd)
pack=$(mkdir -p "$2" && cd "$2" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
: "${OPENEMS_COMMIT:=c4f1f50576dab7a630de5a816eac6ee7320068aa}"
: "${CSXCAD_COMMIT:=7a24c756a47a293ce9e451b38cca5a6670cf5a62}"
: "${FPARSER_COMMIT:=4b9c845b449b520c4b8c5f23c74cd04820084f81}"
: "${JOBS:=4}"
case "$(uname -s)" in
  Linux) os=linux; exe= ;;
  Darwin) os=macos; exe= ;;
  MINGW*|MSYS*|UCRT*) os=windows; exe=.exe ;;
  *) echo "unsupported system $(uname -s)"; exit 2 ;;
esac

fetch() { # <name> <repo> <commit>
  local d="$work/src/$1"
  rm -rf "$d" && mkdir -p "$d"
  git -C "$d" init -q
  git -C "$d" fetch -q --depth 1 "$2" "$3" 2>/dev/null || git -C "$d" fetch -q "$2"
  git -C "$d" checkout -q "$3" 2>/dev/null || git -C "$d" checkout -q FETCH_HEAD
  echo "$1 $(git -C "$d" rev-parse HEAD) $2" >> "$work/sources"
}
rm -f "$work/sources"
fetch fparser https://github.com/thliebig/fparser.git "$FPARSER_COMMIT"
fetch CSXCAD https://github.com/thliebig/CSXCAD.git "$CSXCAD_COMMIT"
fetch openEMS https://github.com/thliebig/openEMS.git "$OPENEMS_COMMIT"

prefix="$work/prefix"
rm -rf "$prefix"
gen=()
[ "$os" = windows ] && gen=(-G "MSYS Makefiles")
for d in fparser CSXCAD openEMS; do
  b="$work/build-$d"
  rm -rf "$b" && mkdir -p "$b"
  cmake -S "$work/src/$d" -B "$b" ${gen[@]+"${gen[@]}"} -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$prefix" \
    -DCMAKE_PREFIX_PATH="$prefix" -DFPARSER_ROOT_DIR="$prefix" -DCSXCAD_ROOT_DIR="$prefix" -DWITH_MPI=0
  cmake --build "$b" -j "$JOBS"
  cmake --install "$b"
done

out="$pack/openems"
rm -rf "$out" && mkdir -p "$out/bin" "$out/lib"
cp "$prefix/bin/openEMS$exe" "$out/bin/"
case $os in
  linux)
    cp -L "$prefix"/lib/lib{fparser,CSXCAD,openEMS}.so* "$out/lib/" 2>/dev/null || true
    "$here/linux-relocate.sh" "$out" "$out/lib" ;;
  macos)
    cp -L "$prefix"/lib/lib{fparser,CSXCAD,openEMS}*.dylib "$out/lib/" 2>/dev/null || true
    bash "$here/../signoff-tools/macos-relocate.sh" "$out" "$out/lib" ;;
  windows)
    # The DLLs beside the program: Windows looks there first.
    cp "$prefix"/bin/*.dll "$out/bin/" 2>/dev/null || true
    for round in 1 2 3; do
      ldd "$out/bin/openEMS.exe" "$out"/bin/*.dll | awk '/ucrt64/ { print $3 }' | sort -u | while read -r dll; do cp -n "$dll" "$out/bin/" || true; done
    done ;;
esac
rmdir "$out/lib" 2>/dev/null || true

version=$(git -C "$work/src/openEMS" describe --tags --always 2>/dev/null || echo "$OPENEMS_COMMIT")
cat > "$out/tool.json" <<JSON
{ "tool": "openems", "version": "$version", "program": "bin/openEMS$exe", "args": [], "capabilities": ["em-fdtd"] }
JSON
{
  echo "openEMS add-on for Latchworks, built $(date -u +%Y-%m-%dT%H:%M:%SZ) on $(uname -sm)"
  cat "$work/sources"
  echo
  (cd "$out" && find . -type f ! -name MANIFEST | LC_ALL=C sort | while read -r f; do
    if command -v sha256sum >/dev/null; then sha256sum "$f"; else shasum -a 256 "$f"; fi
  done)
} > "$out/MANIFEST"
{
  echo "openEMS: GPL-3.0-or-later (https://github.com/thliebig/openEMS)"
  echo "CSXCAD and fparser: LGPL-3.0-or-later (https://github.com/thliebig/CSXCAD)"
  echo "The libraries in lib/ keep their own licences (Boost: BSL-1.0, HDF5: BSD-3-Clause, TinyXML: zlib, zlib: zlib)."
  echo
  cat "$work/src/openEMS/COPYING" 2>/dev/null || true
} > "$out/LICENSE"

# ---------- smoke test: the deck format Latchworks writes, on this build ----------
smoke="$work/smoke"
rm -rf "$smoke" && mkdir -p "$smoke"
node "$here/openems-smoke.ts" write "$smoke"
for deck in smoke_p1.xml smoke_p2.xml; do
  (cd "$smoke" && env -u LD_LIBRARY_PATH "$out/bin/openEMS$exe" "$deck" --disable-dumps --numThreads=2 > "$deck.log" 2>&1) || { tail -40 "$smoke/$deck.log"; exit 1; }
  grep -E "end-criteria|Time for" "$smoke/$deck.log" || true
done
node "$here/openems-smoke.ts" check "$smoke"
echo "openEMS add-on ready in $out"

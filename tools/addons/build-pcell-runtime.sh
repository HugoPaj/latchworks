#!/usr/bin/env bash
# Packs the PCell runtime add-on (core/addons.json, `pcell-runtime`): a relocatable CPython from
# python-build-standalone with KLayout's Python module from PyPI, both pinned. Latchworks runs its
# PCell driver (core/pcell-driver.ts) with it to draw the devices a package names a foundry PCell
# for (docs/pdk-package-format.md, PCells). Nothing is compiled.
#
#   tools/addons/build-pcell-runtime.sh <work dir> <pack dir> [platform]
#
# platform: linux-x64, darwin-arm64, darwin-x64 or win32-x64 (default: this computer's). The pack
# is laid out as
#
#   pcell-runtime/python/        CPython (bin/python3; python.exe on Windows) with klayout installed
#   pcell-runtime/tool.json      how the app starts it (core/addons.ts, app/src-tauri/src/addons.rs)
#   pcell-runtime/MANIFEST       the sources (with their SHA-256) and each file's SHA-256
#   pcell-runtime/LICENSE        Python's (PSF) and KLayout's (GPL-3.0-or-later)
#
# Then a smoke test with the packed Python alone (-I: no user site, no PYTHON* variables): it
# imports klayout at the pinned version and draws a PCell of KLayout's own Basic library.
# Runs on the platform it packs for (the wheel's and the interpreter's own platform).
#
# Variables: PBS_RELEASE and PYTHON_VERSION (python-build-standalone), KLAYOUT_VERSION.
set -euo pipefail

work=$(mkdir -p "$1" && cd "$1" && pwd)
pack=$(mkdir -p "$2" && cd "$2" && pwd)
: "${PBS_RELEASE:=20250106}"
: "${PYTHON_VERSION:=3.12.8}"
: "${KLAYOUT_VERSION:=0.30.14}"

platform="${3:-}"
if [ -z "$platform" ]; then
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) platform=linux-x64 ;;
    Darwin-arm64) platform=darwin-arm64 ;;
    Darwin-x86_64) platform=darwin-x64 ;;
    MINGW*-x86_64 | MSYS*-x86_64 | CYGWIN*-x86_64) platform=win32-x64 ;;
    *) echo "No PCell runtime for $(uname -sm): it is packed for linux-x64, darwin-arm64, darwin-x64 and win32-x64." >&2; exit 2 ;;
  esac
fi
# The interpreters of python-build-standalone $PBS_RELEASE, pinned by the release's SHA256SUMS.
case "$platform" in
  linux-x64) triple=x86_64-unknown-linux-gnu; sha=c8032747c8e44ce0164236fa70a6b767a43ef778dc51b99bd18f25984f8cba3b ;;
  darwin-arm64) triple=aarch64-apple-darwin; sha=5dfd4d81ad8ea0407e6153ed998a5fba332275c60ece81c6db2b58e443de60b9 ;;
  darwin-x64) triple=x86_64-apple-darwin; sha=ea29fd1b174daf71ff0b3d14e7a36f8afc3ded2a2b086d1d39b8a4ee95dada24 ;;
  win32-x64) triple=x86_64-pc-windows-msvc; sha=088964802ba013b6e4d727a0841b0c8328108e629d52b2f5a6ba8813074d3694 ;;
  *) echo "Unknown platform $platform: use linux-x64, darwin-arm64, darwin-x64 or win32-x64." >&2; exit 2 ;;
esac
if [ "$PBS_RELEASE" != 20250106 ] || [ "$PYTHON_VERSION" != 3.12.8 ]; then
  echo "The interpreters' SHA-256 are pinned for python-build-standalone 20250106 (CPython 3.12.8): pin the new release's here first." >&2
  exit 2
fi
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

archive="cpython-$PYTHON_VERSION+$PBS_RELEASE-$triple-install_only.tar.gz"
mkdir -p "$work/dl"
[ -s "$work/dl/$archive" ] || curl -fsSL -o "$work/dl/$archive" "https://github.com/astral-sh/python-build-standalone/releases/download/$PBS_RELEASE/$archive"
echo "$sha  $work/dl/$archive" | sha256 -c - >/dev/null || { echo "$archive does not have the pinned SHA-256." >&2; exit 1; }

out="$pack/pcell-runtime"
rm -rf "$out" && mkdir -p "$out"
tar -xzf "$work/dl/$archive" -C "$out"
if [ "$platform" = win32-x64 ]; then program=python/python.exe; else program=python/bin/python3; fi
py="$out/$program"
"$py" -I -c "import sys; assert sys.version.startswith('$PYTHON_VERSION'), sys.version"

# KLayout's wheel for this interpreter and platform, downloaded first so its SHA-256 goes into MANIFEST.
rm -rf "$work/wheels" && mkdir -p "$work/wheels"
"$py" -I -m pip download --quiet --no-deps --only-binary=:all: --dest "$work/wheels" "klayout==$KLAYOUT_VERSION"
wheel=$(ls "$work/wheels"/klayout-"$KLAYOUT_VERSION"-*.whl)
"$py" -I -m pip install --quiet --no-deps --no-index --no-compile --no-warn-script-location "$wheel"
# What the runtime does not need: Python's own test suite, pip (nothing is installed later), caches.
"$py" -I -m pip uninstall --quiet --yes pip
rm -rf "$out"/python/lib/python3.*/test "$out"/python/Lib/test
find "$out" -name __pycache__ -type d -prune -exec rm -rf {} +

cat > "$out/tool.json" <<JSON
{ "tool": "pcell-runtime", "version": "$PYTHON_VERSION-klayout$KLAYOUT_VERSION", "program": "$program", "args": ["-I", "-B"], "env": { "PYTHONUTF8": "1" }, "capabilities": ["pcell-klayout-python"] }
JSON
{
  echo "PCell runtime add-on for Latchworks ($platform), packed $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "CPython $PYTHON_VERSION, python-build-standalone $PBS_RELEASE https://github.com/astral-sh/python-build-standalone/releases/tag/$PBS_RELEASE"
  echo "  $(sha256 "$work/dl/$archive" | cut -d' ' -f1)  $archive"
  echo "KLayout $KLAYOUT_VERSION https://pypi.org/project/klayout/$KLAYOUT_VERSION/"
  echo "  $(sha256 "$wheel" | cut -d' ' -f1)  $(basename "$wheel")"
  echo
  (cd "$out" && find . -type f ! -name MANIFEST | LC_ALL=C sort | while read -r f; do sha256 "$f"; done)
} > "$out/MANIFEST"
{
  echo "Python: PSF License (https://docs.python.org/3/license.html), with the licences of the libraries"
  echo "python-build-standalone links in (see python/PYTHON.json and the files beside it)."
  echo "KLayout: GPL-3.0-or-later (https://www.klayout.de, https://github.com/KLayout/klayout)."
  echo
  for f in "$out"/python/lib/python3.*/LICENSE.txt "$out"/python/LICENSE.txt; do [ -f "$f" ] && { cat "$f"; break; }; done
} > "$out/LICENSE"

# ---------- smoke test: the packed Python alone draws a PCell ----------
env -u PYTHONPATH -u PYTHONHOME "$py" -I -B - <<PY
import klayout, klayout.db as db
assert klayout.__version__ == "$KLAYOUT_VERSION", klayout.__version__
ly = db.Layout()
ly.dbu = 0.001
cell = ly.create_cell("CIRCLE", "Basic", {"layer": db.LayerInfo(1, 0), "actual_radius": 10.0, "npoints": 64})
assert cell is not None and not cell.bbox().empty(), "the Basic library drew nothing"
print("klayout", klayout.__version__, "drew", cell.name, cell.bbox())
PY
echo "PCell runtime ready in $out"

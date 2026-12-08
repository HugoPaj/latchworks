#!/usr/bin/env bash
# Packs Yosys compiled to WebAssembly (YoWASP's @yowasp/yosys, built from
# https://codeberg.org/YoWASP/yosys) as the Latchworks `yosys` add-on: one archive for every
# computer (`archives.any` in core/addons.json), loaded by the app's webview and by Node (the CLI,
# the MCP server's single executable) from the add-on's folder. Nothing is compiled here: the
# release npm publishes is fetched at a pinned version, checked against the registry's integrity
# hash (npm pack), run once, and repacked.
#
#   tools/addons/pack-yosys-wasm.sh <work dir> <pack dir>
#
# The pack is laid out as
#
#   yosys/gen/bundle.js             YoWASP's JavaScript loader (`runYosys`, `commands`, `version`)
#   yosys/gen/yosys.core*.wasm      the modules; yosys.core.wasm is the main one
#   yosys/gen/yosys-resources.*.tar Yosys's share/ folder (techmap and simulation libraries)
#   yosys/lib/api.d.ts              the loader's types
#   yosys/package.json              npm's manifest of the release, unchanged
#   yosys/tool.json                 { tool, kind: "wasm", version, wasm, entry, contentSha256 }
#                                   (core/addons.ts, app/src-tauri/src/addons.rs)
#   yosys/MANIFEST                  the release, its integrity hash and each file's SHA-256
#   yosys/LICENSE                   ISC (Yosys and YoWASP)
#
# and <pack dir>/yosys-wasm-any.tar.gz, written reproducibly (sorted names, fixed times, no
# owners), whose SHA-256 and size it prints for core/addons.json. Needs Node 24 or later, npm,
# GNU tar or bsdtar, gzip.
#
# Variables: YOSYS_WASM_VERSION (the npm release; a `release` tag, never `latest`, which is a dev build).
set -euo pipefail

[ $# -eq 2 ] || { echo "usage: $0 <work dir> <pack dir>" >&2; exit 2; }
work=$(mkdir -p "$1" && cd "$1" && pwd)
pack=$(mkdir -p "$2" && cd "$2" && pwd)
: "${YOSYS_WASM_VERSION:=0.71.1284}"
pkg="@yowasp/yosys@$YOSYS_WASM_VERSION"

# ---------- fetch the release (npm checks it against the registry's integrity hash) ----------
dl="$work/npm"
rm -rf "$dl" && mkdir -p "$dl"
integrity=$(npm view "$pkg" dist.integrity)
[ -n "$integrity" ] || { echo "npm has no $pkg: set YOSYS_WASM_VERSION to a published release" >&2; exit 1; }
(cd "$dl" && npm pack --silent "$pkg" > packed)
tgz="$dl/$(tail -1 "$dl/packed")"
mkdir -p "$dl/x"
tar -xzf "$tgz" -C "$dl/x"
src="$dl/x/package"
got=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$src/package.json")
[ "$got" = "$YOSYS_WASM_VERSION" ] || { echo "the package is version $got, not $YOSYS_WASM_VERSION" >&2; exit 1; }
[ -f "$src/gen/bundle.js" ] && [ -f "$src/gen/yosys.core.wasm" ] || { echo "the package has no gen/bundle.js or gen/yosys.core.wasm: its layout changed, update this script" >&2; exit 1; }

# ---------- lay out the add-on ----------
out="$pack/yosys"
rm -rf "$out" && mkdir -p "$out/gen" "$out/lib"
cp "$src"/gen/bundle.js "$src"/gen/*.wasm "$src"/gen/*-resources*.tar "$out/gen/"
cp "$src/lib/api.d.ts" "$out/lib/"
cp "$src/package.json" "$out/"
sum() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
# The content hash (wasmContentDigestText in core/addons.ts): SHA-256 of the `<sha256>  <path>` lines
# of every file but tool.json, MANIFEST and LICENSE, sorted by path. The same release gives the same
# value in this pack, in tools/setup.ts's cache and in the app's resources/yosys, whatever the archive.
content=$(cd "$out" && find . -type f ! -path ./tool.json ! -path ./MANIFEST ! -path ./LICENSE | sed 's|^\./||' | LC_ALL=C sort | while read -r f; do sum "$f"; done | sum | awk '{ print $1 }')
cat > "$out/tool.json" <<JSON
{ "tool": "yosys", "kind": "wasm", "version": "$YOSYS_WASM_VERSION", "wasm": "gen/yosys.core.wasm", "entry": "gen/bundle.js", "capabilities": ["synthesis", "equiv"], "contentSha256": "$content" }
JSON
cp "$(dirname "$0")/yosys-LICENSE.txt" "$out/LICENSE"
{
  echo "Yosys (WebAssembly) add-on for Latchworks, packed $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "$pkg $integrity (https://codeberg.org/YoWASP/yosys)"
  echo "content SHA-256 $content"
  echo
  (cd "$out" && find . -type f ! -name MANIFEST | LC_ALL=C sort | while read -r f; do sum "$f"; done)
} > "$out/MANIFEST"

# ---------- smoke test: the loader runs Yosys from the add-on's folder ----------
smoke=$(node --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const m = await import(pathToFileURL(process.argv[1]).href);
  let text = "";
  const out = (b) => { if (b) text += new TextDecoder().decode(b); };
  const files = await m.runYosys(["-q", "-p", "read_verilog top.v; synth -top top; write_json out.json"], { "top.v": "module top(input a, b, output y); assign y = a & b; endmodule\n" }, { stdout: out, stderr: out });
  const raw = files["out.json"];
  const json = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
  if (!json.modules?.top) throw new Error("no module top in the netlist:\n" + text);
  console.log(`Yosys ${m.version}: synthesised top with ${Object.keys(json.modules.top.cells).length} cell(s)`);
' "$out/gen/bundle.js")
echo "$smoke"

# ---------- the archive ----------
archive="$pack/yosys-wasm-any.tar.gz"
rm -f "$archive"
if tar --version 2>/dev/null | grep -q "GNU tar"; then
  tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --format=ustar -C "$pack" -cf - yosys | gzip -n -9 > "$archive"
else
  (cd "$pack" && find yosys -print | LC_ALL=C sort > "$work/list" && tar --uid 0 --gid 0 --format ustar -cf - -T "$work/list" | gzip -n -9 > "$archive")
fi
sha=$(sum "$archive" | awk '{ print $1 }')
size=$(wc -c < "$archive" | tr -d ' ')
echo "Yosys add-on ready in $out (content SHA-256 $content)"
echo "archive: $archive"
echo "pin in core/addons.json → yosys.archives.any: { \"file\": \"yosys-wasm-any.tar.gz\", \"sha256\": \"$sha\", \"size\": $size }"

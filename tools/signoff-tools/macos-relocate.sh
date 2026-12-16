#!/usr/bin/env bash
# Makes the Mach-O programs and libraries under <dir> relocatable: every library they load that
# is not part of macOS is copied into <lib dir> (default <dir>) and loaded as @rpath/<name>,
# each file finds <lib dir> through an @loader_path rpath, and everything is signed again (ad
# hoc; tools/bundle.ts signs with the app's identity).
#
#   tools/signoff-tools/macos-relocate.sh <dir> [<lib dir>]
set -euo pipefail
top=$(cd "$1" && pwd)
root=$(cd "${2:-$1}" && pwd)

# The libraries a file loads (otool -L without a library's own install name).
deps() { local id; id=$(otool -D "$1" 2>/dev/null | tail -n +2 | head -1); otool -L "$1" | tail -n +2 | awk '{ print $1 }' | { grep -vxF "${id:-//none//}" || true; }; }
# Where each library copied in came from, so a copy's @loader_path and @rpath names are found
# where it was linked (Homebrew's suite-sparse loads @rpath/libsuitesparseconfig beside itself).
origins=$(mktemp)
trap 'rm -f "$origins"' EXIT
origin() { awk -F '\t' -v n="$1" '$1 == n { print $2; exit }' "$origins"; }
# The file an @rpath/, @loader_path/ or @executable_path/ name of <file> points to where <file>
# was built, or nothing.
resolve() {
  local f=$1 dep=$2 name dir r
  name=$(basename "$dep")
  dir=$(origin "$(basename "$f")"); dir=$(dirname "${dir:-$f}")
  for r in $(otool -l "$f" | awk '/cmd LC_RPATH/ { getline; getline; print $2 }') "$dir" "$(brew --prefix 2>/dev/null || true)/lib"; do
    r=${r/#@loader_path/$dir}; r=${r/#@executable_path/$dir}
    [ -f "$r/$name" ] && { echo "$r/$name"; return; }
  done
  return 0
}
machos() { find "$top" -type f \( -perm -u+x -o -name '*.dylib' -o -name '*.so' -o -name '*.bundle' \) -exec sh -c 'file -b "$1" | grep -q Mach-O' _ {} \; -print; }

for round in 1 2 3 4 5 6; do
  copied=0
  while read -r f; do
    while read -r dep; do
      case "$dep" in
        /usr/lib/*|/System/*) continue ;;
      esac
      name=$(basename "$dep")
      if [ ! -f "$root/$name" ]; then
        src=$dep
        case "$dep" in
          @*) src=$(resolve "$f" "$dep"); [ -n "$src" ] || continue ;; # beside the others, or the check below says so
        esac
        cp -L "$src" "$root/$name"
        chmod u+w "$root/$name"
        printf '%s\t%s\n' "$name" "$(cd "$(dirname "$src")" && pwd -P)/$(basename "$src")" >> "$origins"
        copied=1
      fi
      [ "$dep" = "@rpath/$name" ] || install_name_tool -change "$dep" "@rpath/$name" "$f" 2>/dev/null || true
    done < <(deps "$f")
  done < <(machos)
  [ $copied = 0 ] && break
done

while read -r f; do
  case "$f" in *.dylib) install_name_tool -id "@rpath/$(basename "$f")" "$f" ;; esac
  rel=$(python3 -c 'import os,sys; print(os.path.relpath(sys.argv[1], os.path.dirname(sys.argv[2])))' "$root" "$f")
  rp="@loader_path/$rel"
  [ "$rel" = "." ] && rp="@loader_path"
  # Drop rpaths into the build machine, keep (or add) the one into <dir>.
  for old in $(otool -l "$f" | awk '/cmd LC_RPATH/ { getline; getline; print $2 }'); do
    [ "$old" = "$rp" ] || install_name_tool -delete_rpath "$old" "$f" 2>/dev/null || true
  done
  # Only files that load @rpath libraries need the rpath (a stub-linked Tcl extension has none,
  # and may lack the header room for one).
  if deps "$f" | grep -q '^@rpath/'; then
    otool -l "$f" | grep -q "path $rp " || install_name_tool -add_rpath "$rp" "$f"
  fi
  codesign --force --sign - "$f"
done < <(machos)

# Nothing may still point outside the folder.
bad=0
while read -r f; do
  if deps "$f" | grep -v -e '^/usr/lib/' -e '^/System/' -e '^@rpath/' -e '^@loader_path/' -e '^@executable_path/'; then
    echo "^ $f still loads a library outside $top"
    bad=1
  fi
  for name in $(deps "$f" | sed -n 's|^@rpath/||p'); do
    [ -f "$root/$name" ] || { echo "$f loads @rpath/$name, which is not in $root"; bad=1; }
  done
done < <(machos)
exit $bad

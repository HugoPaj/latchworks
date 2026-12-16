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
        case "$dep" in
          @*) continue ;; # resolved below once the library is beside the others
        esac
        cp -L "$dep" "$root/$name"
        chmod u+w "$root/$name"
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
done < <(machos)
exit $bad

#!/usr/bin/env bash
# Makes the ELF programs and libraries under <dir> relocatable: every shared library they load
# that is not part of the C runtime (glibc, libstdc++, libgcc) is copied into <lib dir> and every
# file finds it through a $ORIGIN rpath (patchelf). The C runtime stays the system's: build on
# the oldest glibc the add-on should run on: the app's own Linux build's (ubuntu-24.04 in
# build.yml, as in addons.yml and signoff-tools.yml).
#
#   tools/addons/linux-relocate.sh <dir> <lib dir>
set -euo pipefail
top=$(cd "$1" && pwd)
lib=$(mkdir -p "$2" && cd "$2" && pwd)
system='^(linux-vdso|ld-linux|libc\.so|libm\.so|libdl\.so|librt\.so|libpthread\.so|libutil\.so|libresolv\.so|libstdc\+\+\.so|libgcc_s\.so)'
elves() { find "$top" -type f -exec sh -c 'head -c 4 "$1" | grep -q ELF' _ {} \; -print; }
for round in 1 2 3 4 5 6; do
  copied=0
  while read -r f; do
    while read -r name path; do
      [[ "$name" =~ $system ]] && continue
      [ -n "$path" ] && [ -f "$path" ] || continue
      if [ ! -f "$lib/$name" ]; then cp -L "$path" "$lib/$name"; chmod u+w "$lib/$name"; copied=1; fi
    done < <(ldd "$f" 2>/dev/null | awk '/=>/ { print $1, $3 }')
  done < <(elves)
  [ $copied = 0 ] && break
done
while read -r f; do
  rel=$(realpath --relative-to="$(dirname "$f")" "$lib")
  patchelf --set-rpath "\$ORIGIN/$rel" "$f"
done < <(elves)
# Nothing may still resolve outside the folder (but the C runtime).
bad=0
while read -r f; do
  while read -r name path; do
    [[ "$name" =~ $system ]] && continue
    case "$path" in "$top"/*|"$lib"/*) ;; *) echo "$f still loads $name from $path"; bad=1 ;; esac
  done < <(env -u LD_LIBRARY_PATH ldd "$f" 2>/dev/null | awk '/=>/ { print $1, $3 }')
done < <(elves)
exit $bad

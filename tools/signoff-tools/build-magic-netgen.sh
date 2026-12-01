#!/usr/bin/env bash
# Builds the Magic and Netgen part of the bundled sign-off tools: both run headless (Tcl only,
# no Tk, X11, OpenGL or Cairo; Magic with `-dnull -noconsole`, Netgen with `-batch`) on one
# shared, relocatable Tcl runtime, so the SKY130 decks run with nothing installed.
#
#   tools/signoff-tools/build-magic-netgen.sh <work dir> <pack dir>
#
# Linux and macOS build Tcl from source. Windows builds under Cygwin (Magic's supported Windows
# target) and ships the Cygwin runtime DLLs with it. The pack is laid out as
#
#   tcl/                  the Tcl runtime (bin/, lib/, lib/tcl8.6/); on Windows also
#                         magicdnull.exe and the Cygwin DLLs in bin/
#   magic/                CAD_ROOT for Magic: magic/tcl/ (magicdnull, tclmagic), magic/sys/
#   netgen/               netgen/tcl/ (tclnetgen, netgen.tcl)
#   <tool>/tool.json      how the app starts each tool (core/signoff-tools.ts reads it)
#   licenses/             each component's licence
#
# Versions come from the environment: TCL_VERSION, MAGIC_VERSION, NETGEN_VERSION.
set -euo pipefail

work=$(mkdir -p "$1" && cd "$1" && pwd)
pack=$(mkdir -p "$2" && cd "$2" && pwd)
: "${TCL_VERSION:=8.6.16}" "${MAGIC_VERSION:=8.3.709}" "${NETGEN_VERSION:=1.5.272}"
jobs=$( (nproc || sysctl -n hw.ncpu) 2>/dev/null || echo 4)

case "$(uname -s)" in
  Linux) os=linux; so=.so; exe= ;;
  Darwin) os=macos; so=.dylib; exe= ;;
  CYGWIN*) os=cygwin; so=.dll; exe=.exe ;;
  *) echo "unsupported system $(uname -s)"; exit 2 ;;
esac
echo "building Tcl $TCL_VERSION, Magic $MAGIC_VERSION, Netgen $NETGEN_VERSION for $os"

tclmajor=${TCL_VERSION%.*}
# Both tools are old-style C: newer compilers (C23 by default, stricter errors) refuse parts of it.
# On macOS, room in the headers for the install names and rpaths macos-relocate.sh writes.
[ "$os" = macos ] && export LDFLAGS="${LDFLAGS:-} -Wl,-headerpad_max_install_names"
export CFLAGS="${CFLAGS:--O2} -std=gnu17 -Wno-error=incompatible-pointer-types -Wno-error=implicit-function-declaration -Wno-error=int-conversion"
rm -rf "$pack"/{tcl,magic,netgen,licenses}
mkdir -p "$pack"/{tcl,magic,netgen,licenses}

fetch() { # url file
  [ -f "$work/$2" ] || curl -fsSL --retry 3 -o "$work/$2" "$1"
}

# ---------- Tcl ----------
if [ "$os" = cygwin ]; then
  # Cygwin's own Tcl (cygtcl8.6.dll): the tools and the runtime are built against it.
  tclconfig=/usr/lib
  mkdir -p "$pack/tcl/bin" "$pack/tcl/lib"
  tcllib=$(echo 'puts [info library]' | "tclsh$tclmajor" | tr -d '\r')
  echo "Cygwin Tcl library: $tcllib"
  cp -R "$tcllib" "$pack/tcl/lib/tcl$tclmajor"
  cp "/usr/bin/tclsh$tclmajor.exe" "$pack/tcl/bin/"
  cp "$(ls /usr/share/doc/tcl*/license.terms /usr/share/doc/Cygwin/tcl*.README 2>/dev/null | head -1)" "$pack/licenses/tcl-license.terms" 2>/dev/null || true
else
  fetch "https://prdownloads.sourceforge.net/tcl/tcl$TCL_VERSION-src.tar.gz" "tcl$TCL_VERSION-src.tar.gz"
  rm -rf "$work/tcl$TCL_VERSION" "$work/tcl-install"
  tar -C "$work" -xzf "$work/tcl$TCL_VERSION-src.tar.gz"
  (
    cd "$work/tcl$TCL_VERSION/unix"
    extra=()
    [ "$os" = macos ] && extra=(--disable-corefoundation --disable-framework)
    ./configure --prefix="$work/tcl-install" --enable-shared --enable-threads --disable-rpath "${extra[@]}"
    make -j"$jobs"
    make install-binaries install-libraries
  )
  tclconfig="$work/tcl-install/lib"
  mkdir -p "$pack/tcl/bin" "$pack/tcl/lib"
  cp "$work/tcl-install/bin/tclsh$tclmajor" "$pack/tcl/bin/"
  cp "$work/tcl-install/lib/libtcl$tclmajor$so" "$pack/tcl/lib/"
  cp -R "$work/tcl-install/lib/tcl$tclmajor" "$pack/tcl/lib/"
  # Bundled extension packages (sqlite, itcl, tdbc, thread) are not needed by either tool.
fi
[ "$os" = cygwin ] || cp "$work/tcl$TCL_VERSION/license.terms" "$pack/licenses/tcl-license.terms"

# ---------- Magic ----------
rm -rf "$work/magic" "$work/magic-install"
git clone -q --depth 1 --branch "$MAGIC_VERSION" https://github.com/RTimothyEdwards/magic "$work/magic"
(
  cd "$work/magic"
  # Cygwin's unistd.h declares sbrk; Magic's own old-style declaration of it conflicts.
  [ "$os" = cygwin ] && sed -i 's/^extern char \*sbrk();$//' utils/runstats.c
  ./configure --prefix="$work/magic-install" --with-tcl="$tclconfig" --without-tk --without-x \
    --without-opengl --without-cairo --disable-readline
  # Magic 8.3.709 turns on an experimental allocator by default (SUPPORT_DIRECT_MALLOC, "expected
  # to uncover issues"), which drops its long-standing deferred free. With it, the Cygwin build
  # extracts a SKY130 diode's area without one of its tiles (0.765 µm² for 1 µm²) where Linux
  # does not: the classic allocator gives the same results on every OS.
  perl -pi -e 's/^(FEATURE_FLAGS \+= -DSUPPORT_(DIRECT_MALLOC|REMOVE_MALLOC_LEGACY))/# $1/' defs.mak
  if grep -q '^FEATURE_FLAGS += -DSUPPORT' defs.mak; then echo "SUPPORT_* allocator flags still set in defs.mak" >&2; exit 1; fi
  make -j"$jobs" || make
  make install
)
cp -R "$work/magic-install/lib/magic" "$pack/magic/magic"
# Only the batch interpreter: the Tk wish stand-in, console and GUI scripts are of no use here.
rm -f "$pack/magic/magic/tcl/magicexec"* "$pack/magic/magic/tcl/tkcon.tcl"
rm -rf "$pack/magic/magic/doc" "$pack/magic/magic/tutorial"
cp "$work/magic/LICENSE" "$pack/licenses/magic-LICENSE"

# ---------- Netgen ----------
rm -rf "$work/netgen" "$work/netgen-install"
git clone -q --depth 1 --branch "$NETGEN_VERSION" https://github.com/RTimothyEdwards/netgen "$work/netgen"
(
  cd "$work/netgen"
  # netgen.tcl loads tclnetgen from the folder it was installed to; load it from beside itself.
  sed -i.orig -e 's%^load TCL_DIR/tclnetgenSHDLIB_EXT%load [file join [file dirname [file normalize [info script]]] tclnetgen[info sharedlibextension]]%' tcltk/netgen.tcl.in
  grep -n '^load ' tcltk/netgen.tcl.in
  # Netgen's configure wants Tk, though its batch build never calls it (netgenexec has Tk
  # commented out). A stand-in tkConfig.sh and tk.h that name Tcl itself satisfy it.
  stub="$work/tk-stub"
  rm -rf "$stub" && mkdir -p "$stub"
  ( . "$tclconfig/tclConfig.sh"
    cat > "$stub/tkConfig.sh" <<EOT
TK_VERSION='$TCL_VERSION'
TK_MAJOR_VERSION='$TCL_MAJOR_VERSION'
TK_MINOR_VERSION='$TCL_MINOR_VERSION'
TK_PREFIX='$TCL_PREFIX'
TK_EXEC_PREFIX='$TCL_EXEC_PREFIX'
TK_LIB_SPEC='$TCL_LIB_SPEC'
TK_STUB_LIB_SPEC='$TCL_STUB_LIB_SPEC'
TK_INCLUDE_SPEC='-I$stub'
EOT
  )
  echo '/* stand-in: netgen batch builds never use Tk */' > "$stub/tk.h"
  # It also turns Tcl off without X11, which the Tcl build does not need either.
  perl -0pi -e 's/(Cannot compile TCL version without X11, disabling\."\n\s*)usingTcl=/$1:/' scripts/configure
  grep -A1 'Cannot compile TCL version without X11' scripts/configure
  ./configure --prefix="$work/netgen-install" --with-tcl="$tclconfig" --with-tk="$stub" \
    --with-tkincls="$stub" --with-tklibs="$(dirname "$(find "$tclconfig/" "$tclconfig/../bin" -maxdepth 1 -name "*tcl$tclmajor$so*" -o -maxdepth 1 -name "*tcl${tclmajor/./}*$so*" | head -1)")" --without-x
  make -j"$jobs" || make
  make install
)
mkdir -p "$pack/netgen/netgen/tcl"
cp "$work/netgen-install/lib/netgen/tcl/tclnetgen$so" "$work/netgen-install/lib/netgen/tcl/netgen.tcl" "$pack/netgen/netgen/tcl/"
cp "$work/netgen/Copying" "$pack/licenses/netgen-Copying" 2>/dev/null || cp "$work/netgen/LICENSE" "$pack/licenses/netgen-LICENSE"

# ---------- make it relocatable ----------
echo "--- making the pack relocatable"
[ "$os" = cygwin ] && set -x
# Installed files can be read-only (strip and install_name_tool write them). Not needed under
# Cygwin, where chmod on the NTFS ACLs can fail without a message.
[ "$os" = cygwin ] || chmod -R u+w "$pack"
case "$os" in
  linux)
    patchelf --set-rpath '$ORIGIN/../lib' "$pack/tcl/bin/tclsh$tclmajor"
    patchelf --set-rpath '$ORIGIN/../../../tcl/lib' "$pack/magic/magic/tcl/magicdnull" "$pack/magic/magic/tcl/tclmagic.so"
    patchelf --set-rpath '$ORIGIN/../../../tcl/lib' "$pack/netgen/netgen/tcl/tclnetgen.so"
    strip --strip-unneeded "$pack/tcl/bin/tclsh$tclmajor" "$pack/tcl/lib/"*.so "$pack/magic/magic/tcl/magicdnull" "$pack/magic/magic/tcl/"*.so "$pack/netgen/netgen/tcl/"*.so
    ;;
  macos)
    bash "$(cd "$(dirname "$0")" && pwd)/macos-relocate.sh" "$pack" "$pack/tcl/lib"
    ;;
  cygwin)
    # Every DLL the programs load that is not part of Windows: the Cygwin runtime and Tcl.
    for f in "$pack/tcl/bin/tclsh$tclmajor.exe" "$pack/magic/magic/tcl/magicdnull.exe" "$pack/magic/magic/tcl/tclmagic.dll" "$pack/netgen/netgen/tcl/tclnetgen.dll"; do
      ls -l "$f"
      cygcheck "$f" > "$work/deps.txt" 2>&1 || true
      cat "$work/deps.txt"
      tr -d '\r' < "$work/deps.txt" | sed 's/^ *//' | { grep -i '\\cygwin[^\\]*\\bin\\[^\\]*\.dll$' || true; } >> "$work/dlls.txt"
    done
    sort -u "$work/dlls.txt" | while read -r dll; do cp -v "$(cygpath -u "$dll")" "$pack/tcl/bin/"; done
    [ -f "$pack/tcl/bin/cygwin1.dll" ] || { echo "cygwin1.dll was not collected"; exit 1; }
    set +x
    # Windows finds a program's DLLs beside it first, so both programs live in tcl/bin with the
    # runtime (magicdnull finds Magic's files through CAD_ROOT). PATH is set as well.
    mv "$pack/magic/magic/tcl/magicdnull.exe" "$pack/tcl/bin/"
    ls "$pack/tcl/bin"
    cp /usr/share/doc/Cygwin/CYGWIN_LICENSE "$pack/licenses/cygwin-CYGWIN_LICENSE" 2>/dev/null || true
    ;;
esac

# ---------- how the app starts them ----------
# {dir} is the tool's own folder. "paths": "cygwin" makes the app hand Cygwin-style paths
# (/cygdrive/c/...) to the program and in these variables.
paths=native
pathvar=
magicprog=magic/tcl/magicdnull
[ "$os" = cygwin ] && magicprog=../tcl/bin/magicdnull.exe
if [ "$os" = cygwin ]; then paths=cygwin; pathvar=', "PATH": "{dir}/../tcl/bin"'; fi
cat > "$pack/magic/tool.json" <<EOF
{
  "tool": "magic",
  "version": "$MAGIC_VERSION",
  "program": "$magicprog",
  "args": ["-nowrapper"],
  "env": { "CAD_ROOT": "{dir}", "TCL_LIBRARY": "{dir}/../tcl/lib/tcl$tclmajor"$pathvar },
  "paths": "$paths"
}
EOF
cat > "$pack/netgen/tool.json" <<EOF
{
  "tool": "netgen",
  "version": "$NETGEN_VERSION",
  "program": "../tcl/bin/tclsh$tclmajor$exe",
  "args": ["{dir}/netgen/tcl/netgen.tcl"],
  "env": { "TCL_LIBRARY": "{dir}/../tcl/lib/tcl$tclmajor"$pathvar },
  "paths": "$paths"
}
EOF
{
  echo "tcl $TCL_VERSION"
  echo "magic $MAGIC_VERSION"
  echo "netgen $NETGEN_VERSION"
} > "$pack/MANIFEST"
echo "packed into $pack"

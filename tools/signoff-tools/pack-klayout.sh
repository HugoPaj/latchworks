#!/usr/bin/env bash
# Packs a batch-only KLayout build (strmrun, no Qt or Python; see signoff-tools.yml) with the
# Ruby it runs the decks in, so it runs from any folder on a computer without Ruby:
#
#   tools/signoff-tools/pack-klayout.sh <KLayout bin dir> <pack dir>
#
# The pack is klayout/ (strmrun, its libraries, Ruby's library in lib/ruby, tool.json) and
# licenses/klayout-*. Runs on Linux (patchelf), macOS (install_name_tool) and MSYS2 UCRT64.
set -euo pipefail

src=$(cd "$1" && pwd)
pack=$(mkdir -p "$2" && cd "$2" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
: "${KLAYOUT_VERSION:?set KLAYOUT_VERSION}"
out="$pack/klayout"
rm -rf "$out" && mkdir -p "$out/lib" "$pack/licenses"

cp -R "$src/." "$out/"
# Only the batch runner: the GUI program and the stream utilities are not used.
rm -f "$out"/klayout "$out"/klayout.exe "$out"/strm2* "$out"/strmclip* "$out"/strmcmp* "$out"/strmxor* "$out"/ut_runner*
rm -rf "$out"/*.app

# Keep one file per library, under the name programs load it by (its soname / install name),
# instead of a file and its version symlinks: archives and installers carry no symlinks.
soname() {
  case "$(uname -s)" in
    Linux) patchelf --print-soname "$1" 2>/dev/null || true ;;
    Darwin) otool -D "$1" 2>/dev/null | tail -n +2 | head -1 | xargs basename 2>/dev/null || true ;;
  esac
}
for d in "$out" "$out"/*_plugins; do
  [ -d "$d" ] || continue
  for f in "$d"/*; do
    [ -L "$f" ] || continue
    t=$(cd "$d" && cd "$(dirname "$(readlink "$f")")" && pwd)/$(basename "$(readlink "$f")")
    while [ -L "$t" ]; do t=$(cd "$(dirname "$t")" && cd "$(dirname "$(readlink "$t")")" && pwd)/$(basename "$(readlink "$t")"); done
    if [ -f "$t" ] && [ "$(dirname "$t")" = "$d" ] && [ "$(soname "$t")" = "$(basename "$f")" ]; then
      rm "$f"
      mv "$t" "$f"
    fi
  done
  find "$d" -maxdepth 1 -type l -delete
done
# KLayout loads every lib*.so in a plug-in folder (not lib*.so.0): plug-ins keep the plain name.
for f in "$out"/*_plugins/*.so.*; do [ -f "$f" ] && mv "$f" "${f%%.so.*}.so"; done

rubylib=$(ruby -e 'print RbConfig::CONFIG["rubylibdir"]')
rubyarch=$(ruby -e 'print RbConfig::CONFIG["archdir"]')
rubyver=$(ruby -e 'print RUBY_VERSION')
cp -R "$rubylib" "$out/lib/ruby"
# The compiled extensions (encodings, set, json, ...); inside rubylibdir on some systems.
case "$rubyarch" in
  "$rubylib"/*) arch="lib/ruby/${rubyarch#"$rubylib"/}" ;;
  *) cp -R "$rubyarch" "$out/lib/ruby-arch"; arch="lib/ruby-arch" ;;
esac
# Ruby 3.4 and later moved libraries the decks use (logger, ...) out into bundled gems: their
# library folders (and compiled extensions) go into lib/ruby-gems, which RUBYLIB names too.
mkdir -p "$out/lib/ruby-gems"
ruby -e '
  skip = %w[rbs typeprof debug rake test-unit minitest power_assert repl_type_completor rdoc]
  Gem::Specification.each do |s|
    # The gems that come with this Ruby (Homebrew keeps them in its Cellar, outside Gem.default_dir), none installed later.
    next if s.default_gem? || !s.full_gem_path.start_with?(RbConfig::CONFIG["rubylibprefix"]) || skip.include?(s.name)
    s.full_require_paths.each { |d| puts d if File.directory?(d) }
  end' | tr -d '\r' | while read -r d; do
  [ "$(uname -s)" = Linux ] || d=$(cygpath -u "$d" 2>/dev/null || echo "$d")
  echo "bundled gem library: $d"
  # Homebrew installs them read-only, and gems share file names (gem.build_complete).
  cp -Rf "$d/." "$out/lib/ruby-gems/"
  chmod -R u+w "$out/lib/ruby-gems"
done
# Debug symbols are not shipped; copied files may be read-only (relocation writes them).
find "$out" -name '*.dSYM' -prune -exec rm -rf {} +
chmod -R u+w "$out"
# Ruby loads RubyGems at start-up (gem_prelude), so it stays.
rm -rf "$out/lib/ruby/rdoc" "$out/lib/ruby/bundler" "$out/lib/ruby/ri"

exe=
sep=:
case "$(uname -s)" in
  Linux)
    # The libruby KLayout was linked with (RbConfig's libdir is wrong on Ubuntu).
    libruby=$(ldd "$out"/*.so* | awk '/libruby/ { print $3; exit }')
    [ -f "$libruby" ] || { echo "libruby not found among KLayout's libraries" >&2; exit 1; }
    cp -L "$libruby" "$out/"
    # libruby's own libraries that are not part of every Linux (libcrypt.so.1 is optional on Fedora).
    for lib in $(ldd "$out"/libruby* | awk '/=> \// { print $3 }'); do
      case "$(basename "$lib")" in libc.so*|libm.so*|libpthread*|libdl*|librt*|ld-linux*) ;; *) cp -L "$lib" "$out/" ;; esac
    done
    for f in "$out"/strmrun "$out"/*.so*; do patchelf --set-rpath '$ORIGIN' "$f"; done
    for f in "$out"/db_plugins/*.so* "$out"/lay_plugins/*.so*; do [ -f "$f" ] && patchelf --set-rpath '$ORIGIN/..' "$f"; done
    strip --strip-unneeded "$out"/strmrun "$out"/*.so* "$out"/db_plugins/*.so* 2>/dev/null || true
    ;;
  Darwin)
    bash "$here/macos-relocate.sh" "$out"
    ;;
  MINGW*|MSYS*)
    exe=.exe
    sep=';'
    # Every DLL strmrun, its plug-ins and Ruby's extensions load that is not part of Windows.
    for f in "$out"/strmrun.exe "$out"/*.dll "$out"/db_plugins/*.dll $(find "$out/$arch" "$out/lib/ruby-gems" -name '*.so'); do
      ntldd -R "$f" 2>/dev/null | awk '/ucrt64/ { print $3 }'
    done | tr '\\' '/' | sort -u | while read -r dll; do
      [ -f "$out/$(basename "$dll")" ] || cp "$(cygpath -u "$dll")" "$out/"
    done
    ;;
esac

# Loaded by strmrun before each script (patched in by signoff-tools.yml): what klayout -b
# offers and strmrun has not, as far as the decks use it.
cat > "$out/lib/klayout_batch_prelude.rb" <<EOF
module RBA
  unless const_defined?(:Application)
    # The application object of klayout -b, as far as decks ask for it: no window, no events.
    # Anything else fails loudly, naming what was asked for, so a deck that needs more of it is
    # seen at once (signoff-tools.yml compares every deck's results with a full klayout -b).
    class Application
      def self.instance; @instance ||= new; end
      def version; "KLayout $KLAYOUT_VERSION"; end
      def process_events; end
      def main_window; nil; end
      def is_editable?; false; end
      def get_config(name)
        warn "Latchworks batch KLayout: RBA::Application#get_config(#{name.inspect}) has no configuration here and returns nil"
        nil
      end
      def method_missing(name, *_args)
        raise NotImplementedError, "RBA::Application##{name} is not available in Latchworks' batch KLayout (strmrun $KLAYOUT_VERSION); only version, process_events, main_window, is_editable? and get_config are"
      end
      def respond_to_missing?(_name, _private = false) = false
    end
  end
end

# On Windows KLayout gives a deck its own path with backslashes (__dir__), and decks build glob
# patterns from it (GF180MCU: Dir[File.join(__dir__, "rule_decks", "*.{rb}")]), which Ruby's glob
# matches nothing on. Patterns are given with forward slashes, which Windows takes as well.
if File::ALT_SEPARATOR
  module LatchworksGlobSlashes
    def glob(pattern, *rest, **opts, &block)
      pattern = pattern.is_a?(Array) ? pattern.map { |p| p.to_s.tr("\x5c", "/") } : pattern.to_s.tr("\x5c", "/")
      super(pattern, *rest, **opts, &block)
    end

    def [](*patterns, **opts)
      super(*patterns.map { |p| p.to_s.tr("\x5c", "/") }, **opts)
    end
  end
  Dir.singleton_class.prepend(LatchworksGlobSlashes)
end
EOF
cat > "$out/tool.json" <<EOF
{
  "tool": "klayout",
  "version": "$KLAYOUT_VERSION",
  "program": "strmrun$exe",
  "args": [],
  "argStyle": "strmrun",
  "env": { "RUBYLIB": "{dir}/lib$sep{dir}/lib/ruby$sep{dir}/$arch$sep{dir}/lib/ruby-gems" },
  "ruby": "$rubyver"
}
EOF
cat "$out/tool.json"
# KLAYOUT_SRC: the source tree, for its licence text (GPL).
[ -n "${KLAYOUT_SRC:-}" ] && cp "$KLAYOUT_SRC/LICENSE" "$pack/licenses/klayout-LICENSE"
{
  echo "KLayout $KLAYOUT_VERSION, batch build (strmrun), and Ruby $rubyver."
  echo "KLayout is free software under the GNU General Public License, version 3 or later."
  echo "Source: https://github.com/KLayout/klayout/tree/v$KLAYOUT_VERSION"
  echo "Built by .github/workflows/signoff-tools.yml of Latchworks (https://github.com/HugoPaj/latchworks), which shows every change made to the source."
  echo "Ruby is distributed under the Ruby licence or the 2-clause BSD licence: https://www.ruby-lang.org/en/about/license.txt"
} > "$pack/licenses/klayout-NOTICE.txt"

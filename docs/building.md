# Building Latchworks

The installers are built by GitHub Actions ([`.github/workflows/build.yml`](../.github/workflows/build.yml))
on Windows, macOS and Linux. Every run also installs the result and checks that it
simulates on all three PDKs, so the workflow file is the exact, tested recipe. This
page explains the same steps for building on your own machine.

## What you need

All systems: [Node.js](https://nodejs.org) 24 or newer (24+ runs development servers and tests; **Node 26+** is required for `tools/bundle.ts` and `tools/build-mcp.ts`, which build the standalone MCP executable with `node --build-sea`) and [Rust](https://rustup.rs) (stable).

| System | Also needed |
|---|---|
| Windows 10/11 | Microsoft C++ Build Tools (for Rust), 7-Zip on the PATH, and MinGW-w64 `gcc` on the PATH (only used to link the IHP simulator plug-in). WebView2 is part of Windows 11. |
| macOS 11+ | Xcode command line tools (`xcode-select --install`). |
| Linux | A C toolchain, `bison`, `flex`, the LLVM 18 runtime, WebKitGTK 4.1 development files, and packaging/headless display tools. Ubuntu 24.04: `sudo apt install build-essential bison flex libllvm18 libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf xvfb rpm libfuse2t64`. |

## Steps

```
npm run setup                    # ngspice, PDK model files, sign-off decks, simulator plug-ins (checksum-pinned)
npm test                         # unit tests
(cd app && npm ci)               # app dependencies (collab and MCP engine tests import yjs from app/)
(cd relay && npm ci)             # relay dependencies (MCP live-session test starts a relay)
npm run test:engine              # simulations on every PDK package

node tools/bundle.ts             # copy ngspice, PDK packages, and the MCP executable into app/src-tauri/resources (Node 26+)
cd app
npx tauri build                  # installers appear in app/src-tauri/target/release/bundle/
```

`npm run setup` downloads into `~/.cache/latchworks` (`%USERPROFILE%\.cache\latchworks`
on Windows; override with `LATCHWORKS_CACHE`):

- **Windows:** the official ngspice 47 build is downloaded and unpacked.
- **macOS and Linux:** ngspice 47 is compiled from the official source archive, with
  options chosen so the program needs only the system's standard libraries. This takes
  a few minutes the first time.
- The IHP plug-in is compiled with OpenVAF-Reloaded, which is downloaded for the
  current system.

What comes out:

| System | Installer | Notes |
|---|---|---|
| Windows | `bundle/nsis/Latchworks_<version>_x64-setup.exe` | Installs for the current user, no administrator rights. Release CI signs `latchworks.exe`, `latchworks-mcp.exe` and the setup executable via SignPath Foundation when configured; local/unsigned builds trigger Windows SmartScreen ("More info" → "Run anyway"). |
| macOS | `bundle/dmg/Latchworks_<version>_aarch64.dmg` | Built for the Mac it is built on (Apple silicon in CI). Not notarised yet: the first time, right-click the app and choose **Open**, or run `xattr -dr com.apple.quarantine /Applications/Latchworks.app`. |
| Linux | `bundle/deb/*.deb`, `bundle/rpm/*.rpm`, `bundle/appimage/*.AppImage` | Built on Ubuntu 24.04, so they need glibc 2.39 or newer and WebKitGTK 4.1. |

Each GitHub Release also attaches `SHA256SUMS.txt` containing the SHA-256 digests of every installer (`sha256sum -c SHA256SUMS.txt` on Linux/macOS, or `Get-FileHash <installer> -Algorithm SHA256` on Windows).

### Windows code signing (SignPath Foundation)

[`.github/workflows/build.yml`](../.github/workflows/build.yml) signs Windows binaries (`latchworks.exe`, `latchworks-mcp.exe`) and the NSIS installer (`*-setup.exe`) on `v*` tag releases and manual `workflow_dispatch` runs when these repository settings are present:

- Secrets: `SIGNPATH_API_TOKEN` (submitter token) and `SIGNPATH_ORGANIZATION_ID` (also accepted as a repository variable).
- Optional variables: `SIGNPATH_PROJECT_SLUG` (default `latchworks`), `SIGNPATH_RELEASE_POLICY_SLUG` (default `release-signing`), `SIGNPATH_TEST_POLICY_SLUG` (default `test-signing`), and `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG` (defaults to the project's default artifact configuration).
- Both signing steps upload a ZIP containing `.exe` files, so a single SignPath artifact configuration matching `<zip-file><pe-file-set><include path="**/*.exe" /><for-each><authenticode-sign /></for-each></pe-file-set></zip-file>` covers both. When the secrets are unset, CI builds unsigned installers as before.

## Checking a build

```
node tools/ci-check.ts <path to the latchworks program>
```

runs the three checks CI runs: `latchworks --selftest <report.json>` (the bundled ngspice
simulates a NAND2 with every bundled PDK, no window), a window check where the real
app creates a project per PDK, builds an inverter and a NAND2 block test bench,
simulates them, and saves and re-opens the project, and a live AI-agent edit check that
launches `latchworks mcp --project <folder>`, patches a schematic live while the window
is open, and verifies the window applies, undoes, and saves it. On Linux without a
display, wrap it in `xvfb-run -a`.

## Optional external tools

Latchworks bundles ngspice 47, its own built-in DRC, LVS, PEX, and digital RTL-to-GDS
engines, and the foundry sign-off programs (KLayout, Magic, Netgen; `npm run setup` installs
them into the build cache for a checkout, `tools/bundle.ts` copies them into the app), so no
extra tools are required. Alternative simulator engines, or another copy of a sign-off program,
are taken from `PATH` or from these environment variables (which come before the bundled copy):

| Tool | Role | Environment variable |
|---|---|---|
| Magic | Foundry DRC / PEX | `LATCHWORKS_MAGIC` |
| KLayout | Foundry DRC / LVS (GF180MCU, IHP SG13G2) / layout viewing | `LATCHWORKS_KLAYOUT` |
| Netgen | Foundry LVS | `LATCHWORKS_NETGEN` |
| Xyce | Alternative simulator engine (harmonic balance, multi-core) | `LATCHWORKS_XYCE` |
| VACASK | Alternative Verilog-A-native simulator engine (multi-core, OSDI) | `LATCHWORKS_VACASK` |

`npm run setup` installs the sign-off tech decks for the bundled PDKs and the sign-off programs
from the `signoff-tools-v1` prerelease (pinned in `tools/engines.lock.json`;
`--skip-signoff-tools` leaves them out). They are built by
[`.github/workflows/signoff-tools.yml`](../.github/workflows/signoff-tools.yml) (run by hand:
KLayout with `tools/signoff-tools/pack-klayout.sh`, Magic and Netgen with
`tools/signoff-tools/build-magic-netgen.sh`), which also runs every PDK's decks with them on
each OS and compares every KLayout deck's results with a full KLayout of the same version
(`node tools/compare-klayout.ts --reference <klayout>`). The `correlation` job of [`.github/workflows/build.yml`](../.github/workflows/build.yml)
builds its own Magic, KLayout and Netgen to compare against.

## Working on the app

```
cd app
npm run backend    # terminal 1: small local server that runs ngspice from ~/.cache/latchworks
npm run dev        # terminal 2: the UI at http://localhost:5173 in any browser
npx tauri dev      # or: the UI in the real desktop window (after `node ../tools/bundle.ts`)
bash test/run-e2e.sh   # drives the tutorial with a headless Chrome on every PDK
```

`app/src/bridge.ts` is the only file that talks to a backend; it uses the Rust
commands inside the desktop app and the local server in a browser.

## Measuring speed

```
npm run bench               # ngspice: start-up, model load, 10 to 5 000 transistors, a 2M-point run
npm run bench:editor        # the editor's own work on 1 000 and 10 000 part sheets
cd app && bash test/run-scale.sh 1000 10000   # frame times of the real UI in a headless Chrome
node tools/scale-snapshot.ts    # fingerprint of nets, checks and netlists; must not change after a speed fix
```

`npm run test:engine` includes `test/scale.test.ts`, which fails when an editor operation
or a 1 000-transistor simulation becomes slow in kind (budgets are far above the measured
times), and CI runs the UI check at 1 000 parts with a 100 ms frame budget.

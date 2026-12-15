# Foundry digital flow: RTL to GDS on a foundry standard-cell library

The agreed architecture for hardening Verilog into a foundry-clean, LVS-clean macro inside
Latchworks, with no native EDA install: synthesis in WebAssembly, placement, clock tree, routing
and timing in pure TypeScript, and the foundry's own decks as the judge. This document is the
contract the milestones below build against; it changes only by agreement.

What exists today: `core/digital-flow.ts` synthesises and places onto *abstract* cells (its
geometry stands in for the foundry's and the tapeout precheck fails it on purpose: item
`abstract`). The physical-tool bridge's `openroad` action used to run a placeholder script that
exited 0; it now refuses (`OPENROAD_NOT_CONFIGURED` in `core/physical-tools.ts` and
`app/src-tauri/src/signoff.rs`), because nothing behind it hardens anything.

## Principles

- **One engine everywhere.** The desktop app, the browser build, the CLI and the MCP server's
  single executable run the same code. Anything native would need a build per OS and a sidecar;
  so the flow is TypeScript and WebAssembly only. The optional WebAssembly router (Gate 1a) is
  the one exception to "TypeScript", never to "everywhere".
- **Deterministic.** The same RTL, library, constraints and seed give byte-identical DEF, GDS and
  reports on every OS (no `Map` iteration order leaks, no floating-point reductions in an
  unspecified order, seeded RNG only). Hashes are compared in CI across Linux, macOS and Windows.
- **The foundry decks judge.** Built-in DRC/LVS give fast feedback; sign-off is the package's
  Magic/KLayout/Netgen decks (`core/signoff.ts`), as for analog layouts.
- **No PDK names in `app/` or `core/`.** Library paths, cell lists, pin-access templates, tracks,
  corners and tie/fill/tap cells come from the package (`pdks/<id>/pdk.json`, a new
  `digital` section).
- **Every refusal says what to do.**

## Synthesis: Yosys as a WebAssembly add-on

- The `yosys` add-on (`core/addons.json`): `kind: "wasm"`, `@yowasp/yosys` mirrored from
  <https://codeberg.org/YoWASP/yosys>, ISC, capabilities `synthesis` and `equiv`, one archive
  `archives.any` (`yosys-wasm-any.tar.gz`) for every computer. `addonSource` resolves `any`
  before it looks at (or rejects) the platform, so it installs on any OS and architecture.
- `tools/addons/pack-yosys-wasm.sh` fetches a pinned npm release (checked against the
  registry's integrity hash), runs a smoke synthesis with it, and packs `yosys/` (loader
  `gen/bundle.js`, modules `gen/*.wasm`, resources, `tool.json`, `MANIFEST`, `LICENSE`)
  reproducibly; it prints the SHA-256 and size to pin. The archive goes into an add-on release
  like openEMS and Xyce, never over an old one.
- Bundled: the same release ships with the app in `resources/yosys/` (`npm run setup` fetches
  `@yowasp/yosys` pinned in `tools/engines.lock.json` into `<cache>/engines/yosys-wasm-<version>`;
  `tools/bundle.ts` copies it and runs `latchworks-mcp --selftest-yosys` on it, and
  `tools/ci-check.ts` runs `latchworks mcp --selftest-yosys` on every installed app, so a broken
  Yosys package fails CI before release). Lookup order: `LATCHWORKS_YOSYS` (a native Yosys), else
  the installed add-on, else the bundled copy (`resources/yosys`, then the setup cache), else
  `yosys` on PATH (`findYosys` in `core/yosys-wasm-node.ts`; `addons_status` in Rust reports the
  same with `source: "env" | "addon" | "bundled" | "path"`). The add-on and the bundled copy of
  one release share one content hash (`contentSha256`), so a macro's toolchain stamp does not
  depend on which of the two ran.
- Loading: Node finds the module with `wasmAddonInfo(id)` / `addonAssetPath(id, rel)` /
  `bundledYosysInfo` (`core/addons-node.ts`) and imports the loader from that folder (the MCP
  server's single executable does the same with `createRequire`; nothing is bundled into it). The desktop webview needs
  `'wasm-unsafe-eval'` in `script-src` (`app/src-tauri/tauri.conf.json`); the Rust side only
  installs and reports (`wasm_addon_in` in `app/src-tauri/src/addons.rs`).
- Flow: `read_verilog` → `synth -top` → `dfflibmap -liberty` / `abc -liberty` onto the foundry
  library → `hilomap` and `insbuf` with the package's tie and buffer cells → `opt_clean` →
  `write_json`. Equivalence (`equiv_make`/`equiv_induct`) checks the mapped netlist against the
  RTL before anything is placed. `LATCHWORKS_YOSYS` names a native copy instead.
- Built: `buildYosysSynthScript` / `parseYosysStat` (`core/yosys-wasm.ts`, pure) and
  `runYosysSynth` / `runYosysEquiv` (`core/yosys-wasm-node.ts`: LATCHWORKS_YOSYS, else the add-on's
  loader, else PATH; without one, what to install). `hardenRtl` (`core/digital-harden-node.ts`)
  chains synthesis, `hardenDigitalBlock` and the equivalence proof for CLI `harden` and MCP
  `harden_digital_block`; `importMacroFolder` serves CLI `import-macro` and MCP
  `import_hardened_macro`. The Digital workspace badges its zero-tool flow "Instant Preview
  (estimate only)", shows the PDK's readiness and which Yosys would run in its Foundry tab
  (Bundled, Add-on, Custom (`LATCHWORKS_YOSYS`), PATH, or Missing with the fix:
  `yosysStatusView` in `app/src/model/macros.ts`) and opens a `macro.json` read-only in its Macro
  tab (`app/src/screens/DigitalFoundry.tsx`).
- The app's **Harden** button runs the same `hardenRtl` out of process, so it can be cancelled:
  `latchworks-mcp --harden` (`runHardenCommand` / `hardenRequest` in `tools/harden-request.ts`)
  reads one JSON request on stdin (`projectDir`, `verilog`, `top`, `sdc`, `clockMHz`,
  `utilization`, `maxRouteLayer`, `enableEco`, `isolateGround`, `dnwellTie`, `parentGround`,
  `xspice`, `sdf`, `save`), writes `macros/<top>/` when `save` is not false, and prints one JSON
  reply on stdout (`{ ok: true, top, engine, manifest, entry, equivalence, worstSlack, saved, … }`
  or `{ ok: false, step, error, fix }`; anything else goes to stderr), exit 0 or 1. The desktop
  app starts its bundled executable with `LATCHWORKS_RESOURCES` (`harden_digital` in
  `app/src-tauri/src/macros.rs`; `LATCHWORKS_MCP_EXE` overrides the program), the dev backend
  starts `node tools/mcp-server.ts --harden` (`runHardenChild` in `tools/dev-backend.ts`); both
  register the run under the request's `job`, so Cancel (`cancel_jobs` / `cancel`) kills it and
  the reply says `cancelled`.

## Timing: Liberty reader and static timing

- A foundry Liberty reader in `core/` (pure): cells, pins, functions, NLDM delay and slew
  tables, capacitances, setup/hold/recovery constraints, leakage. Large `.lib` files are parsed
  incrementally and cached per package by hash.
- STA in TypeScript over the mapped netlist at three corners, **SS / TT / FF** (the package maps
  them to its Liberty files and to its SPICE corners). Wire load from placement (HPWL), then from
  the routed RC (the existing PEX). Reports: worst setup and hold slack per clock, critical
  paths, slew and capacitance violations.
- Correlated to OpenSTA on reference designs per package (CI, by hand, like the sign-off tools):
  slack within agreed tolerances; differences are documented, not tuned away.

## Placement, clock tree and repair (pure TypeScript)

- **Floorplan**: core area from utilisation and aspect, rows from the library's site, I/O pins
  on the edges (or as the macro's parent asks), tap and end-cap cells from the package.
- **Placer**: deterministic global placement (analytic, seeded) then legalisation onto rows and
  sites, then detailed placement (cell swaps and shifts) for HPWL and timing.
- **CTS**: a balanced buffer tree from the package's clock buffers, built for skew and slew
  targets, then legalised; reported skew and insertion delay per corner.
- **Repair**: slew/capacitance repair by buffering and resizing, then **margin-driven hold
  repair** (delay cells until every hold endpoint has the package's hold margin at FF, without
  breaking setup at SS). Filler and decap cells close the rows.

## Routing

- **Two-level gridded router** in TypeScript: global routing on GCells with congestion
  negotiation, then detailed routing on the package's tracks with the foundry's spacing and via
  rules (`core/layout-types.ts` rules, `pushViaStack`), checked with the built-in DRC.
- The detailed router's inner loop runs on a **flat typed-buffer kernel** (track occupancy,
  costs and back-pointers in `Int32Array`s, no per-node objects), so it can be swapped for, or
  checked against, WebAssembly.
- **Gate 1a (optional)**: `qrouter` compiled to WebAssembly as an add-on behind the same kernel
  interface, used only if the TypeScript router misses the M1b quality or speed gates on the
  reference designs.
- **Pin access** comes from **offline, CI-verified templates**: for every standard cell of a
  package, the legal access points per pin on the track grid, generated once by a tool in
  `tools/`, verified with the foundry DRC deck on every cell in every orientation, and stored in
  the package. The router never invents an access point at run time.

### What is built (`core/digital-router.ts`, `core/digital-harden.ts`)

- **Kernel** (`runDetailedRouteKernel`): a union lattice of the routing layers' tracks and the
  terminals' coordinates. Static masks say per node whether it is free, blocked or usable by one
  net only. Each net is a multi-source A* tree inside its corridor, with the whole grid as
  fallback, on a typed-array binary heap. PathFinder negotiation (present and history costs)
  runs until no node is shared. A net that cannot be routed gets a status and a problem node.
- **Global routing** (`globalRouteCorridors`): GCell capacities from the free tracks, an MST
  over each net's GCells, negotiated overflow, and a corridor per net.
- **`routeDesign`**:
  - routes on the tracks up to `maxRouteLayer`, never on the pin-access layer, landing only on
    the `selectRowPinPatterns` access points;
  - keeps FIXED clock trunks, rails and straps, with wide-metal spacing, cell OBS and via-cut
    clearance;
  - if a clock trunk crowds another net's metal, leaves it out with a warning
    (`droppedFixedRoutes`);
  - patches islands below minimum area;
  - `onlyNets` reroutes some nets and leaves every other net byte-identical.
- **Antenna prevention**: a same-layer run over the limit (`antenna.maxLayerLengthUm`, else from
  the package's antenna ratio) is cut by a wall across that layer's tracks, which forces a hop
  on another metal. When no other metal of that direction can cross, the wall shrinks to one
  node, so the run jogs to the next track. A run the router still cannot break is a warning
  that says what to do (`routeAntennaViolations`).
- **Hardening**:
  - `extractRoutedNetRcs` gives RC trees from `layout.parasitics`.
  - `insertPortAntennaDiodes` places the package's `antennaDiodeCell` beside each input pin.
  - `runBoundedEcoLoop` runs at most 3 passes. Each pass runs STA at SS/TT/FF and the antenna
    check. A pass removes the fillers, adds delay cells and diodes (`ecoInsertCells`),
    re-legalises, reroutes only the touched nets and puts the fillers back. A pass that does
    not strictly reduce the violations stops the loop with what to do.
  - `assembleHardenedMacro` writes the layout, with standard cells as `hierarchicalLvs`
    structures, plus GDS, LEF (N-well halo, port antenna areas), powered CDL, an interface
    Liberty, SPEF and a `MacroManifest`.
  - `hardenDigitalBlock` runs the whole chain (`m1aMode` stops before routing).
- Tests: `test/digital-router.test.ts`.

## Verification

- DRC: built-in on every step; the package's decks at sign-off.
- LVS: **hierarchical, transistor-level**. The macro's layout is compared with the mapped
  netlist expanded through the foundry's CDL/SPICE of each standard cell (the same decks as
  analog, `buildSignoffJob`), with the standard cells as subcircuits so mismatches are reported
  per instance, not per transistor.
- **Single ground domain in Phase 1**: one supply and one ground net per macro; level shifters,
  multiple voltage domains and power gating are out of scope until a later phase.
- The tapeout precheck's `abstract` item passes only for foundry geometry; a hardened macro
  replaces the abstract placement.

## Storage and live sessions

- A hardened block is an **opaque macro** stored as `macros/<cell>/` in the project:
  GDS, LEF (abstract), the mapped Verilog, the timing model (Liberty of the macro at each
  corner), the reports, and a `macro.json` manifest.
- `macro.json` carries a **canonical hash**: SHA-256 over the RTL, the constraints, the package's
  library hashes, the flow version and the options, with keys and file lists sorted, so the same
  inputs name the same macro on every computer and a stale macro is detected, not trusted.
- **Yjs live-session contract**: the shared document carries only the macro's manifest (hash,
  ports, size, status), never its files; peers fetch the files by hash from the project folder
  (or the host), and an edit to the RTL or constraints marks the macro stale for everyone.
  Undo covers placing and removing a macro, not its internal geometry.
- The analog layout places a macro like a foundry cell (opaque, its LEF obstructions as
  keep-out), and the parent's LVS sees it as a black box with the macro's own LVS result.

What exists now (`core/digital-macro.ts`, pure; `core/digital-macro-node.ts` for the folder;
`test/digital-macro.test.ts`):

- `macro.json` is `MacroManifest` (schema 1): cell, package, `origin` (`hardened` | `imported`),
  `contentHash`, `toolchain` (app version, Yosys add-on, cell-library and pin-access hashes),
  outline, N-well halo, the one supply and ground net, ports with antenna areas, cell counts,
  unqualified cells, warnings, a sign-off summary and the optional behavioural Verilog file.
  `contentHash` is `computeMacroContentHash`: SHA-256 (`core/sha256.ts`) over the GDS with its
  BGNLIB/BGNSTR dates zeroed (`canonicalizeGdsForHash`), the LEF, the powered CDL and the
  Liberty. The input hash above (RTL, constraints, options) is the hardener's, still to come.
- `importHardenedMacro` (M0.5) takes a macro hardened elsewhere: unqualified standard cells warn
  and set `usePerCellSignoffRecords: false`; a master missing from the package's CDL, a second
  supply or ground, an unpowered CDL or a ground other than the parent's refuses.
  `checkMacroBehavioralSim` allows behavioural simulation only with Verilog `core/verilog.ts` reads.
- `evaluateMacroSyncState`: `ready`, `can_regenerate` (missing, same toolchain), `missing_local`,
  `hash_mismatch`, `toolchain_mismatch`; anything but `ready` blocks sign-off, and the tapeout
  precheck's `macros` item (`PrecheckOptions.macroChecks`) fails on it or on a second ground.
- `macroAbstractToFoundry` is the placement record a parent keeps (outline, pins, OBS, halo).
- Hierarchical LVS: `GdsExportOptions.preserveStructures` keeps named cells whole (SREFs from the
  flattened top); `buildSignoffJob` does so for LVS with every cell or foundry cell marked
  `hierarchicalLvs` (`SignoffInput.hierarchicalStdCells` overrides; `job.hierarchical` lists
  them), and `layout.lvsBlackBox` stays for the package's declared pad and ring cells. A cell the
  package lists in `stdCells.flatLvsCells` is compared flat instead (`flatLvsStructures`): its calls
  in the schematic are opened up and its definition dropped (`inlineSubcktInstances`), so KLayout
  flattens the layout's cell too (GF180MCU's antenna cell, whose well diodes the deep mode hoists).

Standard cells and pin access (`core/digital-stdcell.ts`, pure; `test/digital-stdcell.test.ts`):

- The package declares its library in `layout.stdCells` (`PdkStdCellConfig` in `core/pdk.ts`):
  site, pin-access layer, access via, first routing layer and the routing tracks, the power grid
  (rails, straps, supply/ground and bulk names), the tap policy (`periodic`, `endcap_and_filltie`,
  `self_tapped`) with its tap, end-cap and fill cells, tie/buffer/delay/clock cells, the N-well
  halo, the Liberty file per corner, the LEF, GDS and CDL files, the qualified cells and the
  pin-access table's hash.
- `buildStdCellLibrary` reads every MACRO of the LEF (`parseLefMacros` in `core/macro-char.ts`),
  resolves its layers through `layout.layers[*].name`, gives each cell a role and its size in nm
  and sites, and hashes the library (`cellLibraryHash`).
- `generatePinAccessTable`: for every cell with signal pins and every orientation its SYMMETRY
  allows (N, FN, FS, S), up to three patterns, each one access point per signal pin: a cut inside
  the pin with the package's enclosure, on a first-layer track where one crosses the pin (else at
  the pin's centre on the grid), and a landing lengthened along its track (+, − or centred, each a
  separate option) to the layer's minimum area, inside the cell and clear of its obstructions and
  rails; the points of a pattern clear each other. A cell with no pattern in an orientation is
  dropped with why (`droppedCells`). `hash` is the `pinAccessTableHash`.
- `selectRowPinPatterns`: one pattern per placed cell of a row by exact dynamic programming over
  the abutting cells' cuts and landings, or the first clashing pair with what to do (a one-site
  filler between them, or a flip).
- `buildRowQualificationLayout` (Phase 0): every candidate cell in every orientation between two
  abutting neighbours (upright rows N/FN, flipped rows FS/S), the tap policy's cells, rows filled
  to one width, rails on every row boundary and, with a table, each row's chosen cuts and
  landings drawn. The cells are foundry cells (the package's `gds`) marked `hierarchicalLvs`, so
  the layout goes into the built-in DRC and `buildSignoffJob` as it is.

Place and route, engine-agnostic (`core/digital-pnr.ts`, pure; `test/digital-pnr.test.ts`):

- `parseYosysJsonNetlist`: the top module of `write_json` as a `StaNetlist` on the package's cells
  (each bit named by its port, else its shortest visible net name; constants driven by one
  `tieHiCell` / `tieLoCell` each); unknown cells or pins, x/z bits and inout ports are refused.
- `planFloorplan`: a fixed outline (`widthUm`, `heightUm`) or a core from `utilization` and
  `aspectRatio`, whole sites and rows (alternating N / FS), the tracks of every routing layer up to
  `maxRouteLayer`, and I/O pins on the edge's tracks clear of the straps (`{ name, side, offsetUm }`
  constraints, the rest spread evenly). A rail or strap layer above `maxRouteLayer` is refused.
- `buildPowerGrid`: rails on every row boundary, supply / ground strap pairs at `strapPitch`, a
  via stack at every crossing of a net, and the tap policy's taps (staggered) or end caps.
- `placeStandardCells`: barycentre attraction to net centroids and the fixed pins, anchored rounds
  of recursive capacity spreading with every one-row bin held to `maxBinDensity` (0.75), Abacus
  legalisation onto sites, then one pin-access pattern per cell and row (`selectRowPinPatterns`),
  flipping a cell or opening a one-site spacer where two clash. 5 000 cells place in under a second.
- `synthesizeClockTree`: a balanced tree of the package's clock buffer (median bisection, at most
  `maxFanout` loads each, every sink behind the same number of buffers), legalised into free sites,
  with `FIXED` trunks and branches on the highest non-strap layers within `maxRouteLayer`; the
  skew bound comes from the timed latency at each corner.
- `estimateNetRcs` (a rectilinear MST per net with `layout.parasitics`) and `repairPreRoute`:
  fanout / capacitance / slew buffering, then hold repair only at endpoints whose worst hold slack
  over SS / TT / FF is under the skew bound plus `holdMargin`, a delay cell at a time, taken out
  again where it would break setup. `insertFillersAndDecaps` closes the rows (decaps, then fewest
  fillers) and `removeFillersAndDecaps` reopens them for an ECO.
- `emitDef` (DEF 5.8, byte-identical for the same design), `parseDefRoutes` (any router's
  `ROUTED` / `FIXED` nets back to segments and vias in nm), `emitPoweredCdl` (every placed instance
  with supply, ground and bulk pins, in the library CDL's pin order).
- `checkStructuralEquivalence` folds inserted buffers, clock buffers, delay cells and antenna
  diodes (checked against the Liberty function), ignores physical cells, and requires every logic
  cell and port to match one-to-one, naming the instance, pin and net that differ;
  `buildYosysEquivScript` writes the formal proof (`read_liberty`, both sides split into one-bit wires with `splitnets` so
  `equiv_make` pairs a register bit renamed after its output port, `equiv_simple`, `equiv_induct`,
  `equiv_status -assert`).

## Milestones

| Milestone | What it delivers | Gate |
|---|---|---|
| **M0** | Add-on support for `any` archives and `kind: "wasm"` (TS and Rust), the `yosys` catalog entry and its pack script, `'wasm-unsafe-eval'` in the desktop CSP, the OpenROAD stub replaced by an honest refusal, this document | `npm test`, app tests, `cargo test` |
| **M0.5** | Yosys WebAssembly synthesis and equivalence onto each package's foundry library from the CLI, the app and the MCP server; Liberty reader; pin-access templates generated and verified for every package | Reference RTL maps on every package; templates DRC-clean with the foundry decks |
| **M1a** | Floorplan, placer, CTS, slew/cap and hold repair, TS STA at SS/TT/FF correlated to OpenSTA | Legal placement; timing within tolerance of OpenSTA; byte-identical results across OSes |
| **M1b** | Two-level router on the typed-buffer kernel; GDS/LEF/macro output; hierarchical LVS; foundry DRC/LVS clean on reference designs | Every reference design DRC- and LVS-clean with the foundry decks on every package; Gate 1a decided |
| **M2** | Macros in projects and live sessions (`macros/<cell>/`, canonical hash, Yjs contract), placed in analog layouts and through the tapeout precheck | A mixed-signal test chip with a hardened macro passes the precheck and the decks |

M2 so far: a saved macro signs off on its own (`cli signoff --macro`, MCP `signoff_macro`, recorded
in `macros/<cell>/signoff.json`), simulates as a block through its XSPICE view, and is placed in an
analog layout as an opaque cell with its pins brought out (`core/layout-macro.ts`; the generator,
`place_cell`, `cli place`), its GDS copied into the export and its CDL compared by the decks. Each
package's hardened counter placed beside an inverter is clean on every deck, and wrong wiring at the
macro fails LVS, also with the inverter's transistors in the cell itself (laid out as a block of their
own beside the macro). The app places a macro from Insert → Cell (its access wiring follows the
placement when it is moved, turned or rewired), signs one off from the Macro tab, and reads placed
macros' files for its decks and export; the tapeout precheck holds each placed macro to its own
current sign-off. Left: the mixed-signal test chip through the shuttle's precheck.

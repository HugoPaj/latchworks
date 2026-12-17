# Working on Latchworks (for developers and AI agents)

## Layout

```
app/       desktop app: React UI (app/src), Rust/Tauri backend (app/src-tauri)
  src/model/    runs, results, specs, testbenches, layout store, files, symbol drawing
  src/collab/   live sessions (Yjs document, presence, relay connection)
  src/store.ts  app state entry: composes src/store/ (state, derived, persistence, actions)
  src/model/layout-store.ts  layout state entry: composes src/model/layout-store/ (state,
                project and worker sync, helpers, view/edit/route/signoff-pex/hierarchy/chip actions)
  src/ui/       ribbon, panels, dialogs; the result viewer is Waveforms.tsx with wave-*.ts
  src/screens/  editor, layout workspace (LayoutWorkspace.tsx, LayoutCanvas.tsx,
                LayoutPanels.tsx, layout-draw.ts, layout-view.ts), digital workspace
core/      PDK-agnostic engine: netlister, ngspice/Xyce/VACASK runners, raw files,
           measurements, layout/DRC/LVS/PEX (`layout-*.ts`), sign-off jobs, optimizer,
           SOA lint, tapeout, engineering notation (`format.ts`)
  model/        schematic document model shared by app, CLI, MCP server and tests:
                types, symbols (geometry), connectivity, circuit, checks, analyses,
                edit, diff, templates, xschem
pdks/      one package per PDK (SKY130, GF180MCU, IHP SG13G2), each also a plug-in (latchworks-plugin.json)
relay/     self-hostable relay for live sessions (plaintext and E2EE opaque rooms)
tools/     cli.ts, MCP server (mcp-server.ts and mcp-*.ts), setup, bundling, CI checks, dev backend
test/      unit (*.test.ts) and simulator (*-engine.test.ts) suites
skills/    agent skills (latchworks-ic-design)
examples/  example projects; tt-analog-testchip/ is a test chip built by one script (build.ts)
python/    the Python package `latchworks` over `latchworks cli … --json` (not bundled, not on PyPI yet)
```

Nothing in `app/` or `core/` names a PDK; everything process-specific comes from `pdks/`.

## Running things

Node 24 or later runs the TypeScript directly; there is no build step for `core/` or `tools/`.

| What | Command |
|---|---|
| Unit tests (fast, no simulator) | `npm test` |
| Install ngspice, PDK models, sign-off decks, plug-ins, Yosys (WebAssembly); measure each transistor's AVt | `npm run setup` |
| Re-measure AVt from the models (`--write` updates `pdks/*/pdk.json`) | `node tools/measure-avt.ts [pdk-id] [--write]` |
| Re-measure device noise for phase noise (`--write` updates `pdks/*/pdk.json`) | `node tools/measure-noise.ts [pdk-id] [--write]` |
| Re-measure capacitors' capacitance against size (`--write` updates `pdks/*/pdk.json`) | `node tools/measure-capacitance.ts [pdk-id] [--write]` |
| Simulator tests on every PDK | `npm run test:engine` |
| Built-in DRC/LVS/PEX vs Magic, KLayout, Netgen (writes `docs/correlation.md`) | `node tools/correlation.ts` |
| App type-check / tests / web build | `cd app && npm ci && npm run typecheck && npm test && npm run build` |
| Rust backend unit tests (run in CI) | `cd app/src-tauri && cargo test` |
| Python package tests and examples (any Python 3.10+, with NumPy and pytest) | `cd python && pip install -e ".[test]" && pytest` |
| A plug-in folder checked, then its PDK's devices laid out and simulated | `node tools/cli.ts plugin check <dir>`, `node tools/cli.ts plugin test <dir>` |
| App in a browser with a dev backend | `cd app && npm run backend` and `npm run dev` |
| Desktop app | `cd app && npx tauri dev` |
| README and website screenshots (needs `npm run dev` and `npm run backend`) | `cd app && node test/readme-screenshots.ts` |
| MCP server executable (into app resources, Node 26; also `latchworks cli`) | `node tools/build-mcp.ts` |
| Save this project format's fixtures, before bumping it (docs/compatibility.md) | `node tools/format-fixtures.ts` |
| One part of the IIC-OSIC-TOOLS job inside that image (docs/iic-osic-tools.md) | `bash tools/iic-osic-tools-ci.sh <part>` |

New unit suites must be added to the `test` script in `package.json`; CI runs exactly that.
`test:engine` runs six files at a time, the slowest first, so a new engine suite goes in its list
by how long it takes; the suites that hold the time to a budget (`test/scale.test.ts`,
`test/layout-scale.test.ts`) run alone after them. `test/signoff-engine.test.ts` runs there one package per file
(`test/signoff-engine-<pdk>.test.ts` through `onPdk` in `test/engine-pdk.ts`; IHP's pad ring
apart, `LATCHWORKS_SIGNOFF_PART=padring|other`); alone, it runs every package.

## Headless CLI

```
node tools/cli.ts new     <projectDir> --pdk <pdkId> [--name n]
node tools/cli.ts check   <projectDir> [--cell name] [--json]
node tools/cli.ts sim     <projectDir> [--cell name] [--corner id] [--engine ngspice|xyce|vacask] [--post-layout [--pex distributed|lumped|magic]] [--raw dir] [--json]
node tools/cli.ts verify  <projectDir> [--cell name] [--testbench name] [--engine ngspice|xyce|vacask] [--json]
node tools/cli.ts signoff <projectDir> [--cell name] [--check drc-magic|drc-klayout|lvs-netgen|lvs-klayout|antenna-magic|antenna-klayout|density-klayout,...] [--fill] [--die µm] [--timeout minutes] [--no-cache] [--json]
node tools/cli.ts signoff <projectDir> --macro name [--check id,...] [--timeout minutes] [--no-cache] [--json]
node tools/cli.ts view    <projectDir> --cell name [--add spice|extracted|behavioral [--from file] [--id id] [--name n] [--subckt s] | --macro name | --delete id] [--json]
node tools/cli.ts density <projectDir> [--cell name] [--die µm] [--fill [--save]] [--out dir] [--json]
node tools/cli.ts export  <projectDir> --format spice|xschem|cace|gds|oasis|lef|lib|lyp|librelane|tapeout --out <dir> [--cell name] [--shuttle id] [--unpack] [--signoff [--timeout minutes] [--no-cache]] [--top name] [--title t] [--author a] [--description d] [--uses pin=what,...] [--clock MHz] [--util 0.5] [--die WxH] [--json]
node tools/cli.ts migrate <projectDir> --to <pdkId> --out <dir> [--no-scale-voltages] [--keep-widths] [--json]
node tools/cli.ts import-gds <file.gds|file.oas> --pdk <pdkId> [--cell name] [--map 81/4=MET2,...] [--json]
node tools/cli.ts import-gds <file.gds|file.oas> --project <dir> --into <cell> [--cell name] [--map ...] [--save] [--json]
node tools/cli.ts import-xschem <projectDir> <file.sch|folder>... [--lib dir,...] [--pdk <pdkId>] [--json]
node tools/cli.ts padring <projectDir> [--cell name] [--pads S:analog:in,E:vdd,...] [--die WxH] [--supply net] [--ground net] [--no-seal] [--check id,...] [--no-cache] [--out dir] [--save | --remove] [--json]
node tools/cli.ts harness <projectDir> [--cell name] [--harness id] [--pins ua[0]=in,...] [--power VPWR=vdd,VGND=0] [--check id,...] [--no-cache] [--out dir] [--save | --remove] [--json]
node tools/cli.ts place   <projectDir> [--cell parent] (--child name [--at x,y] [--id name] [--rot 0|90|180|270] [--mirror] [--nets a=b,...] | --id name --array RxC [--pitch x,y] [--nets a=b{i},...] [--names pattern] | --delete name) [--save] [--json]
node tools/cli.ts route   <projectDir> [--cell name] [--nets a,b,...] [--layers MET2,MET3,...] [--save] [--json]
node tools/cli.ts diff-layout <projectBefore> <projectAfter> [--cell name] [--include-fill] [--svg out.svg] [--json]
node tools/cli.ts em      <projectDir> [--cell name] [--solver openems|palace|fasthenry|rlc] [--fstart GHz] [--fstop GHz] [--points n] [--export-only] [--no-substrate-c] [--out dir] [--insert cell [--model physical|sparam] [--connect pin=net,...]] [--json]
node tools/cli.ts rf      <projectDir> [--cell name] [--kind inductor|transformer|line|momcap] [--turns n] [--inner µm] [--width µm] [--spacing µm] [--topology t] [--pgs] [--guard-ring] [--line cpw|microstrip] [--length µm] [--gap µm] [--fingers n] [--freq GHz] [--via-fence] [--bend] | --probe-frame [--signals-w a,b] [--signals-e c] [--ground net] [--save] [--json]
node tools/cli.ts addons  [list|status|install <id>|remove <id>] [--archive file.tar.gz] [--json]
node tools/cli.ts pdk check <pdkId | packageDir> [--json]
node tools/cli.ts pdk import <packageDir> [--lyt file.lyt] [--lyp file.lyp] [--map file.map] [--symbols dir] [--models dir] [--id id] [--name n] [--supply V] [--force] [--json]
node tools/cli.ts plugins [list|add-marketplace <url|dir>|remove-marketplace <name>|install <id>|update [id]|remove <id>] [--marketplace name] [--offline] [--json]
node tools/cli.ts plugin check <pluginDir> [--json]
node tools/cli.ts plugin test <pluginDir> [--devices a,b] [--no-sim] [--json]
node tools/cli.ts pins    <projectDir> [--freeze | --clear] [--json]
node tools/cli.ts pcells  <projectDir> [--json]
node tools/cli.ts script  <file.tcl> [--project dir] [--cell name] [--pdk id] [--save] [--json]
node tools/cli.ts import-macro <projectDir> (--dir <macroDir> | --librelane <runDir>) [--cell name] [--ground net] [--save] [--json]
node tools/cli.ts harden  <projectDir> [--verilog file.v] [--top name] [--sdc file.sdc] [--clock MHz] [--util 0.55] [--max-layer MET4] [--no-eco] [--isolate-ground [--dnwell-tie net] [--ground net]] [--xspice] [--sdf] [--out dir] [--save] [--json]
```

`import-macro` checks a macro hardened elsewhere (`<cell>.gds`, `.lef`, powered `.cdl`, `.lib`,
optional `.v`) against the project's PDK (`importMacroFolder` in `core/digital-harden-node.ts`,
over `importHardenedMacro`): exit 1 when refused (a second ground, `--ground` other than the
macro's, an unpowered CDL, a master the package's CDL lacks), warnings for unqualified cells and
behavioural-simulation eligibility; `--save` writes `macros/<cell>/` (`writeMacroDir`). `harden`
runs RTL (`--verilog`, else the Digital workspace's files: `projectHardenInput`, every source in
`rtl/` with its headers' includes inlined, the `.sdc` files and the top) through `hardenRtl`: `runYosysSynth`
(`core/yosys-wasm-node.ts` `findYosys`: LATCHWORKS_YOSYS, else the `yosys` WebAssembly add-on, else
the bundled WebAssembly Yosys, else PATH; the script
is `buildYosysSynthScript` in `core/yosys-wasm.ts`), `hardenDigitalBlock` and `runYosysEquiv`
(`buildYosysEquivScript` through the same runner); `--save` writes `macros/<top>/`, `--out` the
files, SPEF and a report. Without an SDC the constraints are `defaultSdc`, with a false path from each
asynchronous reset input (`asyncResetPorts`). `--isolate-ground` (with `--dnwell-tie`, `--ground`) puts the macro's
ground in the package's deep N-well, `--xspice` adds `<top>.xspice.cir`, `--sdf` writes `<top>.sdf`
into `--out`. `--max-layer` below the package's strap layers (a shuttle that keeps the top metals) takes
the highest vertical routing layer at or below it for the straps (`powerStrapLayersUpTo`), since straps
along the rows join no row's rails; `checkLayers` refuses such a grid, and a strap on the layer just
above the first routing layer keeps pin landings from under it (`powerGridAccessShapes`). It exits 2, saying what to do, when the PDK declares no `layout.stdCells` (SKY130 declares
`sky130_fd_sc_hd`, IHP SG13G2 `sg13g2_stdcell`, GF180MCU `gf180mcu_fd_sc_mcu7t5v0`), no `layout.stdCells.isolation` for
`--isolate-ground`, or Yosys is missing. MCP:
`import_hardened_macro` and `harden_digital_block` (`isolateGround`, `dnwellTie`, `parentGround`,
`xspice`, `sdf`, `outDir`). The add-on runs Yosys with `-q -l <log>` (YoWASP's linked ABC throws when
Yosys echoes its log to stdout) and silences the loader's download progress. Tests:
`test/digital-cli-mcp.test.ts` (a stand-in Yosys; the synthetic library installed as custom packages,
`installSynthPdks` in `test/digital-fixture.ts`) and `test/digital-yosys-engine.test.ts` (in
`npm run test:engine`: real Yosys synthesis with and without `maxFanout`, the equivalence proof and a
mutant, `hardenRtl` and the CLI on it, the hardened GDS read by KLayout and Magic; skipped without
Yosys unless `LATCHWORKS_YOSYS_REQUIRED=1`). `test/digital-sky130-engine.test.ts` (in `npm run test:engine`)
runs SKY130's real `sky130_fd_sc_hd`: the Phase 0 row qualification layout of the 66 qualified cells
clean under Magic DRC, KLayout DRC and Magic + Netgen LVS (`schematicNetlist`: the library's SPICE and
`layoutStdCellCdl`), a broken copy and a shorted schematic failing, and a hardened counter clean on
SS/TT/FF STA (setup, hold, recovery, removal) and the three decks, also with its ground isolated; skipped
without the cells or the tools unless `LATCHWORKS_SIGNOFF_REQUIRED=1`. `test/digital-ihp-engine.test.ts` (in
`npm run test:engine`) does the same for IHP SG13G2's real `sg13g2_stdcell` on all four of its decks (Magic
DRC, KLayout DRC, Magic + Netgen LVS, KLayout LVS in the deck's deep mode, `hierarchicalVariables`): the 53
qualified cells (self-tapped rows; the straps' via stacks over fillers, since the rails are on Metal1 below
the first routing layer), a broken copy and a miswired schematic failing both DRCs and both LVS decks, a
hardened counter clean on SS/TT/FF STA and the four decks, and the reset's recovery and removal timed (met
at a 0.5 ns input delay, refused at −0.1 ns). `test/digital-gf180-engine.test.ts` (in `npm run test:engine`) does
the same for GF180MCU's real `gf180mcu_fd_sc_mcu7t5v0` on its two KLayout decks (DRC; LVS in deep mode with
the antenna cell compared flat, `flatLvsCells`): the 61 qualified cells in rows of end caps with tie fillers
(`tapCell` under `endcap_and_filltie`, every `tapPitchNm`, also in `buildPowerGrid`), a broken copy and a
miswired schematic failing, a hardened counter and shift register clean on 3.3 V SS/TT/FF STA and both
decks, and the reset's recovery and removal (met at a 3 ns input delay, refused at 0); no isolated
ground (the deck flags a deep N-well around the macro). The built-in DRC measures width on the merged
metal (a foundry pin stub shorter than the rule, standing on its rail, is part of the rail). The built-in DRC's wide-metal spacing takes a `runLength`
(`rules.wideSpacing`, IHP's M1.e/Mn.e: only past 1 µm of parallel run). The post-route ECO counts
recovery, removal and clock-gating violations too: a block that fails them does not harden, and the
fix names the reset's `set_false_path` or input delay.

LibreLane both ways (`core/librelane.ts`, pure; the config keys are LibreLane 3's, checked against
`hpretl/iic-osic-tools:2026.12`'s LibreLane 3.1). Out: `export --format librelane` (MCP `export_design`
`librelane` with `top`, `clockMHz`, `utilization` or `dieUm`; the Digital workspace's Output →
LibreLane, `librelaneExport` in `app/src/model/librelane-export.ts`, a zip of `<top>/`) writes
`librelaneDesign`: `config.json` (LibreLane's PDK and library names from the package's
`layout.stdCells.librelane`, the outline from `--util` or `--die`, the power grid's pitch, width and
supply names from `stdCells.powerGrid`, `RT_MAX_LAYER`), `src/` (the RTL as `hardenInput` gathers it),
the SDC (the project's, else `defaultSdc` with a false path from each asynchronous reset; `sdcClock`
reads its clock back) and `pin_order.cfg` (inputs west, outputs east, as Harden places them;
`rtlModulePorts`), with the command to run (`librelaneCommand`) and notes. In: `import-macro --librelane <runDir>` (MCP
`import_hardened_macro` `librelane`; `importLibrelaneRun` in `core/digital-harden-node.ts`) reads
`runs/<tag>/final/` (`librelaneRunViews`: a run folder, its `final/`, or the design folder's newest
run), writes the powered netlist (`pnl/<design>.pnl.v`) as CDL against the package's standard
cells (`poweredVerilogToCdl`, pins in the cells' CDL order) and checks it with
`importHardenedMacro`; `--save` keeps the nominal SPEF beside the macro. `test/librelane.test.ts`
(the config, the CDL, the fixture `test/fixtures/librelane/` from a real LibreLane run of a SKY130
counter in the image), `app/test/librelane-export.test.ts`, and `test/librelane-engine.test.ts` (in
`npm run test:engine`: the fixture imported and signed off clean by Magic DRC and Netgen LVS, two
flop inputs swapped failing LVS; with LibreLane (`LATCHWORKS_LIBRELANE`, else PATH, with `PDK_ROOT`)
a project's RTL exported, hardened, imported and signed off, its inputs on the west edge; skipped
without the tools unless `LATCHWORKS_SIGNOFF_REQUIRED=1` / `LATCHWORKS_LIBRELANE_REQUIRED=1`, which
the `librelane` part of `tools/iic-osic-tools-ci.sh` sets). OpenROAD alone is not driven.

A project's macros: `listMacroDirs` / `readMacroViews` / `writeMacroDir` (core/digital-macro-node.ts)
behind the dev backend's `listMacros`, `readMacro`, `writeMacro`, `importMacro` and `hardenDigital`
(`macroHandlers` in `tools/dev-backend.ts`, every path through `assertSafeDir` and `macroDir`), and
`app/src-tauri/src/macros.rs` (`list_macros`, `read_macro`, `write_macro`, `read_macro_source`,
`harden_digital`; the same canonical hash, checked against `core/digital-macro.ts` in its tests). The
desktop app imports in the window (`importMacroFromSource` in `app/src/model/macros.ts`) and hardens
with its bundled MCP executable: `harden_digital` starts `<resources>/mcp/latchworks-mcp --harden`
(`LATCHWORKS_MCP_EXE` overrides it; `LATCHWORKS_RESOURCES` passed), writes the request
(`HardenDigitalRequest` with `projectDir`) to its stdin and reads one JSON reply from its stdout
(`runHardenCommand` / `hardenRequest` in `tools/harden-request.ts`: `hardenRtl`, `macros/<top>/` with
`save`, everything else on stderr, exit 0 or 1). The dev backend's `hardenDigital` runs
`node tools/mcp-server.ts --harden` the same way (`runHardenChild`). Both register the run under the
request's `job` (`signoff::register_run`; `emJobs`), so Cancel in the Foundry tab (`cancelHarden`,
`cancel([job])`) kills it and the reply says `cancelled`. The Foundry tab names the Yosys that would
run (`yosysStatusView`: Bundled, Add-on, Custom (`LATCHWORKS_YOSYS`), PATH, or Missing with the fix).
`readMacro` / `read_macro` take `includeGds` (off by default) to also return `<cell>.gds` as
`gdsBase64`; opening a macro (its row in the Files panel or the Foundry tab, a finished Harden or
Import, or a Ready macro when the workspace opens) reads it onto the layout layers
(`macroLayoutFromGds` in `app/src/model/macros.ts`, over `importGds`) and the Layout panel shows it
read-only as Foundry, with a Foundry | Preview toggle beside the Instant Preview (`canvasView` in
`ui/digital-bridge.ts`); GDSII downloads whichever is shown. On a PDK with `layout.stdCells`,
Harden is the title bar's and the Flow tab's main action and Preview the quick estimate.
The Digital workspace (`app/src/screens/DigitalWorkspace.tsx`) is laid out like the schematic:
Files and Macros left (Ctrl+B), the open file in a wide code editor over the results dock (Ctrl+J:
Summary, Precheck, Foundry, Macro, each tab's sections side by side, `.dg-cols`), the silicon right
(Ctrl+Shift+B; `leftOpen`, `bottomOpen`, `rightOpen` in `useDigitalFlow`). Its RTL is
`Project.digital.files` (`app/src/model/digital-files.ts`: safe flat names `.v`, `.sv`, `.vh`,
`.svh`, `.sdc`; `normalizeDigitalFiles` shows a legacy one-file `source` as one file until it is
edited; the top module is chosen or detected), saved as `<project>/rtl/<name>` (`toFiles`; project.json
keeps only `activeFile` and `top`) and read back from there by every backend (`read_project` /
`rtl_files` in main.rs, `rtlFolderFiles` in `tools/rtl-folder.ts` for the dev backend and the CLI),
so edits in another editor load (the folder signature includes `rtl/`); a whole-project save removes
stale ones (`prune_stale_rtl`, `pruneStaleRtl`). The shared document keeps each file its own entry
(`digital.files`). A harden request takes `verilogFiles` (else `verilog`), `sdc` and `top`;
the Instant Preview maps one module (`previewSource`). Tests: `app/test/digital-files.test.ts`.
`Project.macros` holds each
macro's manifest and placement abstract only (`ProjectMacroRecord`; saved in project.json, a nested
map in the shared document), and the Foundry tab lists it beside the folder with
`macroSyncRows` / `evaluateMacroSyncState` (Harden, Import macro, Add to project). Tests:
`test/dev-backend-macros.test.ts` (including cancelling a harden), `app/test/macros-live.test.ts`,
`cargo test` (`macros::tests`: a stand-in `--harden` program's JSON round trip, and cancelling a slow one).

A saved macro signs off on its own (`tools/macro-signoff.ts`, behind `cli signoff --macro`, MCP
`signoff_macro` and `harden_digital_block` with `signoff`): its GDS exactly as saved through the
package's DRC and LVS decks, LVS against the standard cells' netlist and its powered CDL
(`macroSignoffJobInput` in `core/macro-signoff.ts`, pure, over the macro's bytes; `macroSignoffInput`
reads them in Node), the result recorded as `macros/<cell>/signoff.json` (`macroSignoffRecordOf`,
`mergeMacroSignoff`; `writeMacroSignoff`, valid while the macro keeps its content hash). The app signs
off from the Macro tab (`signOffMacro` in `app/src/screens/DigitalFoundry.tsx`: a job per deck,
the record written with the backends' `writeMacroSignoff` / `write_macro_signoff`); `listMacros` /
`list_macros` return each macro's record (`LocalMacroInfo.signoff`), and the Foundry and Macro tabs
show its state (`macroSignoffStatus`, `localMacroSignoff`: Signed off, Not signed off, Stale,
Incomplete, Not clean). The tapeout precheck's `macros` item holds each placed macro to its files,
its placement's hash and that record (`placedMacroPrechecks`; `projectMacroPrechecks` for the CLI and
MCP, `placedMacroPrechecksOf` in the app's tapeout dialog; the ground read on the core, `layoutCoreOrSelf`,
since a harness or ring wires the core's ground out under its own name) and fails a layout that places a macro
when it was not given them. Its XSPICE model becomes a cell view with
`patch_schematic`'s `set_view` op (`{macro: true}`, view `xspice`) or `cli view --macro`; the same op
and command add a SPICE, extracted or Verilog view from text, checked before it is kept, and
`remove_view` / `--delete` drop one. ngspice loads XSPICE's code models through `.spiceinit`
(`buildInit`'s `codeModelPaths`). A saved macro is placed in an analog layout as an opaque cell
(`core/layout-macro.ts`, pure): `macroLayoutCell` turns its placement abstract into a stand-in
library cell like a foundry cell's (pins as conductors on the LEF's layers through `lefLayerMap`,
obstructions as keep-outs with a ring of the layer's clearance, opened at edge pins, the halo as a
well keep-out, refused when it reaches the top metal), `foundry.macro` holding its content hash,
CDL and supplies, and `hierarchicalLvs` so the decks keep it whole; `hookUpMacro` brings each pin out
past the keep-out (a stub on the pin's own layer from an edge pin, a strap one metal up from an inner
one, via stacks down to the route layer) and adds an access terminal there for the ratsnest and the
router. An inner pin (a supply strap) leaves by the end of the outline nearer what its net connects
to in the parent (other placements' pins, terminals, pins: `towardNet`), else by the nearer end, so
a macro in the row over its analog block reaches its supplies between the rows instead of round
the whole macro, which the assisted router's search window cannot see. Its shapes carry `owner` (the placement), so moving, turning, mirroring, renaming,
rewiring, arraying or removing the placement (`rehookPlacement` in `layout-hierarchy.ts` and
`translateItems`) strips and redraws them. The generator places a raw block whose cell has a saved
macro (`blockLayouts`, from `projectMacroCells` in `core/digital-macro-node.ts`, or in the app
`projectMacroLayouts` over `Project.macros`; the block's nets matched to the macro's pins by
`macroBlockNets`, `dac[3]` as `dac_3`) in a cell made of blocks only, orders up to seven blocks for
the shortest nets (`shortestBlockOrder`); a cell that also has devices of its own gets them as a
block of their own, `<cell>_devices` (`devicesBesideMacros`), so it is made of blocks (a net only those
devices use keeps the cell's name on the placement, `mid` not `XDEV/mid`, so LVS and the extraction match it); it turns a macro so its pins face their blocks (`faceMacros`)
and routes from the access points; `routeOpenNets` retries a failed connection once after the
others, then lets what is still open go round a block (a net between a wide macro's two faces).
`placeMacro` (`layout-hierarchy.ts`) places one by hand, its nets from the schematic's
first unplaced block of it, then the hookups: the app's Insert → Cell (`layoutActions.placeMacro`, one
undo step) and the Macro tab's Place in layout (`macroPlaceTargets` in `app/src/model/macros.ts`: the
cells whose schematic has a block of it, placed, generated or shown; else the open cell's layout), MCP `patch_layout`'s `place_cell` and `cli place --child`. For sign-off, export and the
tapeout bundle, `provideMacroFiles` (in the app, `loadPlacedMacros` inside `loadFoundryCells`, through
`listMacros` / `readMacro`) hands each placed macro's GDS and CDL over (refused when it is missing, its
files fail their hash or its hash differs from the placement's: `placedMacroFileProblem`) and `macroLvsSchematic` in
`core/signoff-job.ts` swaps the block's model for the macro's CDL with the standard cells' netlist
(`job.macros`; for Netgen without its instances of cells that hold no device, such as fillers, which
Magic's black-box extraction drops: `withoutEmptyCellInstances`). The built-in LVS compares the macro's pins and nets (`macroPinMismatches`: each pin's
net against the schematic block's, by port name); the decks compare its inside. It also fails a port
the laid-out devices or placed cells use that has no pin in the layout (supplies and ground aside);
the generator is given the cell's pins under their netlist names (`cellSpicePorts`: `d[1:0]` as
`d_1`, `d_0`; the app's `generateOptionsFor` and MCP `layoutPorts`), and MCP `layoutPorts` counts a
block on a raw `.subckt` (the macro's XSPICE view), so a port only the macro uses gets its pin. A
cell of blocks whose port finds no way out to the edge gets its pin on the block's own pin
(`composeBlockRows`), or a macro's access point, with a note. `foundry.macro.pinDirections` (from the LEF) lets `suggestPads` put a port
on a macro input or output on the library's digital input or output pad (a signal kind whose label
says input or output and not analog; IHP's `io_in` / `io_out4`); an input pad only where nothing
else in the core may drive the net (another block, a device terminal other than a gate).
Tests: `test/layout-macro.test.ts` (stand-in abstracts on every PDK: hookups DRC-clean, generated,
routed and built-in LVS-clean, a swap failing), the views and `signoff_macro` in
`test/dogfood-sar-adc.test.ts` and `test/digital-cli-mcp.test.ts`, and each
package's standard-cell engine test, which places its hardened counter beside an inverter and runs
every deck on the parent and on a parent with the inverter's transistors in the cell itself, with two
inputs swapped failing LVS (`test/macro-parent-fixture.ts`); `test/dev-backend-macros.test.ts` and
`cargo test` (`macros::tests`) for the record, `app/test/macros-live.test.ts` for the badges and
`app/test/macro-place.e2e.ts` for Insert → Cell, undo, a turn, the Foundry tab's sign-off and Place in layout.

`new` starts a project (the PDK's default corner, one empty cell `top`), keeping any RTL already in
the folder's `rtl/` as the project's; every other command on a folder without `project.json` says to run it.

The installed app runs the same CLI as `latchworks cli <command> …` (`cli` in `main.rs` starts the
bundled `resources/mcp/latchworks-mcp` with `cli` and the arguments; its entry in `tools/build-mcp.ts`
calls `runCli`), with the same flags, output and exit codes; `tools/ci-check.ts` runs `cli pdk check
sky130 --json`, `cli new` and `cli check` on every OS.

Formats and pins (docs/compatibility.md). A project folder is one format, `latchworks.project/<n>`
in project.json and `latchworks.cell/<n>` in each cell file (`PROJECT_FORMAT_VERSION`, and
`PDK_FORMAT_VERSION` for `latchworks.pdk/<n>`, also in `app/src-tauri/src/sim/pdk.rs`, in
`core/model/project-format.ts`). Every reader goes through `migrateProjectFiles` (pure: the app's
`readProjectFiles` in `app/src/model/files.ts`, which the CLI's `readProjectDir`, the MCP folder
store and the dev backend's files all reach): an older folder runs the migration chain
(`PROJECT_MIGRATIONS`, `n` to `n + 1` over the whole file map) in memory, and its first save writes
the files it was opened from to `.latchworks/backup/<n>/` (`projectBackupFiles`, with a README and a
`.gitignore`) and says so once (`migrationNotice`: the app's toast, the CLI's `note:` line, the MCP
reply through `takeSaveNotices`); a newer folder, or a newer cell file in it, is refused
(`NewerFormatError`, exit 2), as is a newer PDK package (`migratePdkData` in `validateCustomPdk`).
Today's chain is the identity. `test/fixtures/projects/v<n>/` holds every starter template and the
every-field project as format `n` saved them, with their checks (`node tools/format-fixtures.ts`,
which refuses to write over a version); `test/project-format.test.ts` opens each through the app's
loader, the CLI and the MCP server and holds it to those checks, and fails when the format's version
moves without its migration and fixtures (a stand-in chain, `useProjectFormatChain`, exercises the
migration, backup and notice in every reader). `Project.pins` (`app` a version range, `simulators`
and `tools` by name, `frozenAt`; `readPins`) with the project's `pdk.version` are checked against
what is installed (`pinProblems` in `core/version-pins.ts`; `runningVersions` in
`core/versions-node.ts` asks only what is pinned): a warning of `cli check`, `sim`, `verify`,
`signoff` and their MCP tools, a toast when the app opens the project, exit 1 of `cli pins`.
`cli pins --freeze` and MCP `pin_versions` `freeze` ("Tapeout freeze", `frozenPins`) pin this
Latchworks, the installed PDK and every simulator and program that reports a version; `--clear`
removes them. Every result records what made it (`RunVersions`): `versions` in the CLI's and MCP's
sim, verify and sign-off JSON, the app's run history (`WaveRun.versions`, `SpecRun.versions`), each
`SignoffReport.tools` (`withTools` in `core/physical-tools.ts`, `with_tools` in `signoff.rs`: each
program's version and where it was found) and the tapeout manifest's `versions`.

Exit codes: 0 success, 1 a check, spec or simulation failed, 2 bad usage or setup.
The flags each command takes are read from the usage text above (`COMMAND_FLAGS` in `tools/cli.ts`),
so a flag the command does not take is refused with exit 2 before it runs, naming the nearest one
(`checkFlags`); a flag added to a command goes into its usage line or it is refused, and the contract
test reads `tools/cli.ts` to fail any flag a command reads that its usage line lacks. A TypeError,
RangeError or ReferenceError is reported as an internal error to report, never as a usage message.
A project folder is written with `project.json` last (`writeProjectDir`, and the dev backend's
`writeProject`), so a write that fails part way leaves the previous project readable, and each cell's
file name is its name cut to 80 safe characters, unique without regard to case (`cellFileNames` in
`app/src/model/files.ts`: `a b` and `a_b` are `a_b` and `a_b_2`). RF structure sizes are held to a
chip's scale before anything is drawn (`checkRfSizes` in `core/rf-sizes.ts`: lengths up to 10 mm,
up to 20 turns, up to 1 THz; the RF PCells and the probe frame call it), and a die to a reticle's
(`dieSizeProblem` in `core/layout-types.ts`: each side above 0 and at most `MAX_DIE_UM`, 30 mm; `dieAround`,
the pad ring's die, the CLI's `--die`, MCP `pad_ring`'s `dieWidthUm` / `dieHeightUm` (one side alone a square
die, a 0 refused, not taken as the smallest), the app's die field and the Pad Ring dialog's plan), and so is
what is already drawn (`oversizeProblem`: a core the pad ring plans round, `refuseOversizedCore`, a ring whose
smallest die would pass it, and the area density and fill step windows over, which would never end) and an
edit (`layoutExtentProblem`, which reads labels and pins too: MCP `edit_layout` and each `patch_layout` op,
whose lengths and points are refused past `MAX_DIE_UM` as they are read (`umNm`), the app's `applyEdit`,
`cli place`, a Tcl script's every edit (`commit` in `core/tcl-magic.ts`); `pointExtentProblem` in `addTap`,
labels and `assistRoute`). A cut array (`cutArray`, `pushViaStack`) is held to `MAX_CUTS`, 250 000
(`cutCountProblem`; also the MIM plates' cuts and `Builder.cuts`), a device to `MAX_DRAWN_COPIES`, 20 000 fingers
or copies (a varactor pair's `nx` combs counted), and
a width or length on the die (`drawnSizeProblem` in `core/layout-generate.ts`: a value a schematic kept with
`allowErrors`), an RF cell to the die however its fields add up (`heldToDie` in `core/layout-rf.ts`), a GDSII
AREF or an OASIS repetition to `MAX_ARRAY_COPIES` (4 194 304, `core/gds.ts`) and an imported layout to the
die (`importGds`), and `SpatialIndex` never steps bin by bin over a span with no end or past `BIN_LIMIT`
(`eachCell`; a shape beyond it is kept with the largest). A digital floorplan is held to the die
(`planFloorplan`: a tiny `--util` or a huge outline), an OASIS length or CBLOCK to what the file can hold,
and Tcl's `lrepeat` to a million items.
`sim` measures the cell's specs on the run and gives each its limits and `pass` (text: pass, or FAIL
with the limits); its exit code is the simulation's, and `verify` is the spec gate. `import-gds --into`
runs the built-in LVS against the cell's schematic (`lvs` in the JSON with `into` and `saved`) and
exits 1 on a DRC finding, a lost label or LVS not clean. `migrate` scales a cell's fixed voltages by
the ratio of the supply it runs on to that supply's counterpart (`cellSupply`: the one its supply
symbols and its blocks' name, else the default; IHP's bandgap on its 3.3 V I/O supply keeps its levels
on GF180MCU's 3.3 V core supply), and a spec's limits on a node's voltage with them, as the sources (a crossing's level, not its time; an `expr` spec given
unit `V`, a threshold or hysteresis read off other specs, too; not a current, `@dev[i]` or a source or
supply by name), and a DC spec's x axis (a crossing's value, a value's point, its window) when the
sweep is of a voltage source, each listed in the report as info; any other expression's limits (an
`=` signal, an `expr` without unit V) are kept with a warning to review them, as are a swing's (`slew`,
`hb_fund`, `hb_iip3_v`: `SWING_KINDS`). Every testbench of a cell is migrated, not only the active one.
A device goes to the target's closest of its kind (`matchDevice`), a varactor only to a varactor and a
fixed capacitor only to a fixed one, whatever their supplies (`isVaractor`: a `mosVaractor` or
`varactorPair` layout, or named one).
An extracted view taken from the layout migration clears is removed (and every choice of it in the
project, read against the cell it names: each cell's and testbench's view configuration by `cell:` or
`inst:`, a block's `view`; `withoutRemovedViews`), a SPICE view or imported library naming the
old package's models is flagged, the DRC waivers go (they name the old rules), and each hardened macro is flagged
to harden again. What happens to each field of a cell and a project is `MIGRATED_CELL_FIELDS` /
`MIGRATED_PROJECT_FIELDS` in `core/pdk-migrate.ts` (typed over every key, so a new field fails the
typecheck until it is decided there; `test/project-field-matrix.test.ts` fills every field and holds each
to it).

`pdk check` checks a PDK package before use: the loader's own validation (`validateCustomPdk`),
then the references between its parts in `core/pdk-check.ts` (pure: device templates against their
pins and parameters, every drawn layer with its rules, `layout.devices`, foundry cells, decks,
`lvsBlackBox`, pad ring, harnesses, `stdCells`; a device neither `signoff: true` nor with a
`signoffNote` is a warning), and in `core/pdk-check-node.ts` the files it names when its data is
installed (`pdkFileReferences`; missing data is a warning to run `npm run setup`), the standard
cells in their LEF and each harness frame against its template (`harnessFrameProblems`). Each
finding has a severity, a JSON path, a message and a fix; exit 1 on any error. Tests:
`test/pdk-check.test.ts`.

`pdk import` starts a package from the foundry's own files (docs/pdk-package-format.md, Starting
a package from the foundry's files). `core/pdk-import-layers.ts` (pure) reads KLayout's `.lyp`
(`parseLyp`), `.lyt` (`parseLyt`: grid, connectivity, symbols) and the LEF/DEF `.map`
(`parseLayerMap`), and `mapLayers` finds the layout layers from the connectivity bottom up, else
by name. Poly and the metals get pin and label purposes. `core/pdk-import-devices.ts` (pure)
reads xschem symbols (`readXschemDeviceSymbol`, `xschemAttrs`) and SPICE libraries
(`parseSpiceLibrary`: `.lib` sections, includes, subcircuits, models; `cornerLibraries`,
`compiledModelTypes`). `importDevices` makes a device per symbol of a device kind: pins from the
subcircuit's ports, roles by name then place, parameters from the template in µm, the SPICE line
from the format (a Tcl format falls back to pins, model and parameters), and the symbol renamed
to the device's pins. `importPdk` (`core/pdk-import.ts`) assembles the package. Its corners come
from the corner library that reads the default NMOS, model sets from the others, and an xschem
section too. Its report lists what was filled and what is left (manifest, rules, unit,
`layout.devices`, decks, ratings, compiled models). `runPdkImport` (`core/pdk-import-node.ts`)
reads the files (the `.lyp` and `.map` beside a `.lyt`). It writes `pdk.json` last, after
`symbols/` and `data/models/`, refuses a project folder or an existing package without
`--force`, then runs `checkPdkPackage`: exit 1 until what is left is written, 2 on bad usage.
No MCP tool: the parity table says why. Tests: `test/pdk-import.test.ts` (IHP-Open-PDK
266cbed6's files in `test/fixtures/pdk-import/ihp-sg13g2`, SHA-256 pinned in `sources.json`,
against `pdks/ihp-sg13g2`: every layer and device, each difference listed with why; hostile
inputs for every parser; the CLI).

Symbols in the package (docs/pdk-package-format.md, Symbols): a device's `symbol` names an entry of
`Pdk.symbols`, read from `<package>/symbols/<name>.json` (`PdkSymbolDef`: shapes, pins, box, name and
value slots) or an xschem `<name>.sym` (`readXschemSymbol` in `core/model/pdk-symbol.ts`, pure: lines,
boxes, polygons, arcs, `B 5` pins, `@name` and the first other `@` text as the slots), merged in by
`withSymbolFiles` (`core/pdk-node.ts`; `with_symbol_files` in `app/src-tauri/src/sim/pdk.rs` for the
desktop's package list; `tools/bundle.ts` copies the folder). `deviceSymbol` (memoized per package)
matches the symbol's pins to the device's by name, else by role, case-blind; a device without one,
or whose symbol is broken or lacks a device pin, keeps its kind's drawing. Every consumer reads it:
`localPins` / `localBox` / `sideLabels` in `core/model/symbols.ts` (connectivity, label placement),
the canvas (`drawShapes` in `app/src/model/symbols-draw.ts`), `renderSchematicSvg` (`shapesSvg`) and
the xschem export and import (`xsPins`: an xschem symbol of the same name keeps its own pin points).
`symbolProblems` (`pdk check`, over the files in `core/pdk-check-node.ts`): a broken symbol, a device
naming one the package lacks or missing a device pin are errors, a symbol pin the device lacks a
warning. Tests: `test/pdk-symbols.test.ts` (a custom package with an xschem and a JSON symbol through
the loader, connectivity under rotation, the SVG, labels, MCP, xschem both ways and `pdk check`),
`app/test/pdk-symbol-draw.test.ts`, `cargo test` (`custom_pdk_save_list_and_delete_roundtrip`).

## Tcl scripting (Magic's layout commands)

`core/tcl.ts` (pure) is a Tcl interpreter: Tcl's word and substitution rules, lists, `expr`
(integers apart from doubles, `eq`/`ne`/`in`, `?:`, the math functions), procedures, `upvar`,
`uplevel`, `catch`, arrays, `string`, `format`, `switch`, `regexp`, `file`, `source`; errors carry
the script line and Tcl's trace. Not there: namespaces (beyond `::name`), `dict`, `clock`, `scan`,
`trace`, channels other than stdout/stderr, 64-bit integers (numbers are JavaScript's). The
embedder registers commands and gives it a `TclFs`. `core/tcl-magic.ts` (pure) adds Magic's
layout commands over a `LayoutCell`: `box`, `paint`/`erase` (Magic's layer names through the
package's `layout.layers[*].name`: met4 is SKY130's MET5; a contact paints its cuts and both
layers), `label`, `port make|use|class|connections|index|remove`, `def read` (`parseDefPins`:
DIEAREA as the fixed box and a BOUNDARY shape, pins as painted, labelled ports with the DEF's
direction and use), `cellname rename`, `load`, `select`/`delete`, `property FIXED_BBOX`,
`drc check|count|why` (built-in DRC), `gds write|read`, `lef write [-hide]` (BLOCK, pins in port
order with their class and use) and `save`/`writeall` (a Magic .mag file: metal, li, poly and
well paint, port labels, FIXED_BBOX; anything else is refused with what to do, and `save <name>`,
which renames the cell as in Magic, renames it only once the file can be written). Bare numbers are
lambda (twice the package grid, 10 nm on all three packages, as in their Magic techs);
`snap internal|lambda|user` and `units microns` change that; suffixes (`2um`, `0.25u`, `5nm`,
`10i`, `3l`) are read as written. Tiny Tapeout's analog template
(`examples/scripts/tt_analog_init.tcl`, unchanged) gives the GDS, LEF and .mag that Magic 8.3.709
writes from it (`test/fixtures/tcl`, compared in `test/tcl-magic.test.ts`). A cell the script
starts with a BOUNDARY (a project's layout) keeps the editor's bounds after each edit (`commit`
through `withUpdatedBounds`: two lambda round what is drawn, the BOUNDARY on it); a cell it draws from
nothing has Magic's, the drawn extent or `FIXED_BBOX`. CLI `script` runs a
file from the current folder; the app's console (`app/src/ui/TclConsole.tsx`) is a transcript with a
command line docked under the layout canvas, shown with Ctrl+J or the panel toggles
(`consoleOpen` in `layout-store.ts`): Enter runs a command once its braces and quotes balance,
Up and Down walk the history, Layout → Edit → Run script picks a .tcl with its inputs and
sources it, each written file is a transcript row with Save and the Files menu lists the
console's in-memory folder; each run that changes the layout is one undo step
(`app/test/tcl-console.e2e.ts`). `test/tcl.test.ts` covers the language.

## Layout and sign-off

Mask layers, design rules, parasitics and the foundry decks come from the `layout` section
of each `pdks/<id>/pdk.json` ([docs/pdk-package-format.md](docs/pdk-package-format.md)).
`core/layout.ts` is the entry every importer uses; it holds no code of its own and re-exports
the split pure modules: `core/layout-types.ts` (layers, `deriveRules`, `maskLayer`),
`core/layout-spatial.ts` (geometry, `SpatialIndex`: a grid with coarser levels for long shapes, so
a query never scans every large one; `flattenLayout`), `core/layout-extract.ts`,
`core/layout-drc.ts`, `core/layout-lvs.ts`, `core/layout-gds.ts`, and the PCell generator:
`core/layout-pcell.ts` (the unit `Builder`, ties, `tieShapes`), `core/layout-mos.ts`
(transistor strips, matched pairs, guard rings), `core/layout-passives.ts` (resistors, plate
and MIM capacitors, diodes, bipolars), `core/layout-foundry-place.ts` (a fixed foundry cell
placed as a device), `core/layout-via-stack.ts` (`pushViaStack`), `core/layout-generate.ts`
(`generateLayoutFromCell`: placement in a row, neighbours apart by their wells (none between PMOS wells the row joins), their markers and the
spacing of the metal at their facing edges, `wellGapBetween` / `edgeGapBetween` (IHP's MIM straps on
TopMetal1), the metal-3 channel router, pins; `bodyTies: false`
draws the transistors without their own taps; a loop probe between two of the cell's pins is a wire
there, and a note names the pin left out and says to put the probe in a test bench), `core/layout-place.ts` (`optimizePlacement`: the
order and mirroring of the units, by default, for the fewest channel tracks and the shortest
tracks; `placement: "schematic"` keeps the schematic's order; matched pairs, modgens and a
device's set orientation are never mirrored; `test/layout-placement.test.ts`),
`core/layout-supply-pins.ts` (`supplyNets`, `addSupplyPins`), `core/layout-instance.ts`
(move, turn, mirror an instance; `instanceGroup`, `withUpdatedBounds`) and
`core/layout-route.ts` (`addRouteSegment`, deleting shapes and net routing, the ruler).
`core/layout-hierarchy.ts` and `core/layout-edit.ts` are imported directly. `core/signoff.ts`
(pure; the entry for `core/signoff-checks.ts`: checks, tools, job/run/report shapes and file
names; `core/signoff-job.ts`: building a job; `core/signoff-read.ts`: reading a run back)
builds a job (files, steps, outputs) for Magic DRC, KLayout DRC, Netgen LVS or KLayout
LVS (`layout.signoff.klayoutLvs`: GF180MCU and IHP SG13G2, so both run DRC and LVS with KLayout
alone) and
reads the result; a backend only runs it: `runSignoffJob` in `core/physical-tools.ts`
(CLI, MCP server), `runSignoffJobAsync` there (dev backend: an `AbortSignal` stops it) and
`app/src-tauri/src/signoff.rs` (desktop app). Several decks run side by side, each in its own
folder: `runSignoffJobs` in `core/physical-tools.ts` (CLI `signoff`, `export --signoff`, `padring`,
`harness`, the macro sign-off and the MCP tools; `signoffConcurrency`: up to four, one per 3 GB of
memory, `LATCHWORKS_SIGNOFF_JOBS` sets it), and in the app up to three (`signoffLanes`). The decks
of one run share one GDS export per set of export options (`buildSignoffJobs`, or one
`signoffGdsShare()` passed to each `buildSignoffJob` of a layout: `SignoffInput.share`). A deck
whose inputs are those of an earlier finished run is not run again (`core/signoff-cache.ts`,
`signoff_cache.rs` in the desktop app): the key hashes the job's files by content, its steps and
outputs, the tech folder by content (a file's hash kept while its size and time stay) and each
program by path, size, time, version and launch settings; only runs whose every step exited 0 are
kept (`<cache>/signoff-runs`, the newest 256), and a hit comes back with `SignoffRun.reused` /
`SignoffReport.reused` and says so in its summary. `cache: false` (`SignoffRunOptions`; the CLI's
`--no-cache`, KLayout's comparison) or LATCHWORKS_SIGNOFF_CACHE=0 runs every deck, and the
variable with a path moves the folder. Magic's DRC script checks in one pass: with background DRC
off and nothing marked as the GDS is read (`gds drccheck no`), and the masks Magic would rebuild
from its own layers read as drawn (`gds maskhints yes`, as Tiny Tapeout's precheck reads them: without
it Magic grows SKY130's RPM from the poly and flags rpm.1 on a 0.35 µm resistor), it checks each placed cell's own
tree, then `drc listall why` runs the rules over the top cell and takes each placed cell's errors
from that check (Magic's `DRCWhyAll` reads nothing else), the same findings as checking the whole
chip and then naming its errors. Its extractions for LVS and the antenna check take no parasitics
(`MAGIC_EXTRACT_DEVICES_ONLY`); IHP SG13G2's KLayout DRC and antenna decks run deep (a pad ring's
DRC 281 s to 61 s, the same findings). In the app each deck run is a job in the Jobs tab
(`runSignoff` in `layout-store.ts`); Cancel (the job, or the deck's row in
Verify) calls the backend's `cancel` with the job's name (`SignoffJob.job`), which kills the
program, and the run comes back `cancelled` (`readSignoffRun`: status `cancelled`, with what to
do). The
decks are installed by `npm run setup` into `<pdk data>/tech` and bundled into
`resources/pdk-data/<id>/tech` (foundry cell files over 1 MB, such as the IHP pad library,
as Brotli `<file>.br`, unpacked by `readTechFile` in `core/pdk-node.ts` and by
`read_pdk_cell_file` in `app/src-tauri/src/sim/pdk.rs`, and checked against the package's pinned
`subset[].sha256`; `test/packed-cells.test.ts`). The programs ship with the app on every OS
(`resources/signoff/<tool>/`, each with a `tool.json`: program, leading arguments, variables,
`argStyle: "strmrun"` to turn KLayout's `-b -r -rd` into strmrun's `-v ... <script>`, and
`paths: "cygwin"` to hand Cygwin paths to the Windows Magic and Netgen); `core/signoff-tools.ts`
reads them (`bundledTool`, `launchCommand`) for `runSignoffJob`, and `bundled_tool` /
`launch_command` in `signoff.rs` for the desktop app. A tool is found as `LATCHWORKS_MAGIC` /
`LATCHWORKS_KLAYOUT` / `LATCHWORKS_NETGEN`, else the bundled copy (`LATCHWORKS_SIGNOFF_TOOLS`
moves or, empty, hides the folder; in a checkout the setup cache's
`engines/signoff-tools-v1-<platform>`), else PATH. Magic and Netgen split search paths at
spaces, so when the tech folder's path has one (a Windows account "First Last"), their steps
reach it as `tech` in the job folder: real folders down to Magic's rc file, its folder's files
copied (IHP's rc file finds itself with `file normalize`, which follows links), every other
folder linked (junctions on Windows) or copied (`techNeedsLink`, `placeTech`; `place_tech` in
`signoff.rs`), and `magicLoadProblem` fails a Magic run whose log
shows it loaded no rules or no layout (Magic still exits 0 and reports nothing then;
`test/fixtures/signoff/magic-no-rules.json`, and the "space in its path" engine test). `.github/workflows/signoff-tools.yml` (run
by hand) builds them: KLayout 0.30.14 batch-only with its Ruby (`tools/signoff-tools/pack-klayout.sh`),
Magic 8.3.709 and Netgen 1.5.272 headless on one Tcl 8.6 (`tools/signoff-tools/build-magic-netgen.sh`;
Windows under Cygwin), made relocatable (`macos-relocate.sh` on macOS), and runs every PDK's
decks with them per OS. The bundled KLayout is `strmrun`, patched to load
`klayout_batch_prelude.rb` (written by `pack-klayout.sh`) before each script: a stand-in for
`RBA::Application` (version, `process_events`; anything else raises, naming the method) and, on
Windows, glob patterns with forward slashes. Its `compare` job runs `tools/compare-klayout.ts`,
which runs every PDK's KLayout decks on the same layouts (clean ones and ones the decks must
flag) with the bundled copy and with KLayout's own `klayout -b` of the same version, and fails
on any difference in status, cleanliness or findings per rule. Magic is built with
`-fno-strict-aliasing` (without it the Windows build extracts devices without their first
tile). Its archives are the `signoff-tools-v1` prerelease, pinned in
`tools/engines.lock.json` and installed by `npm run setup`. A new build goes into a new release
(`-v2`), never over the old one. `tools/bundle.ts` copies them (signing every Mach-O with
`APPLE_SIGNING_IDENTITY`, ad hoc by default) and writes an inverter job per DRC/LVS deck into
`resources/selftest/signoff`, which `latchworks --selftest-signoff` runs and `tools/ci-check.ts`
reads back clean in each installed app.

`npm test` checks the parsers against captured tool outputs (`test/fixtures/signoff`) and the
bundled-tool start-up (`test/signoff-tools.test.ts`).
`test/signoff-engine.test.ts` (in `npm run test:engine`) and `app/test/signoff.e2e.ts` run
the real decks and skip a check whose program is missing; `LATCHWORKS_SIGNOFF_REQUIRED=1`
and `SIGNOFF_REQUIRED=1` make that a failure. Mark a device `signoff: true` in a package
only after every deck passes on it, and give every other device a `signoffNote` that says why
(which deck fails, and on what). The engine tests run every signed-off device alone at m=2 and
beside an inverter: passives in groups that agree on their `lvsVariables` (GF180MCU's KLayout
LVS compares one `poly_res` and one `mim_cap` per run), and the transistors other than the
default pair in a test of their own. A foundry cell declares the `params` it was drawn with; an
instance with other values is drawn as a placeholder (`foundryCellMismatch`). What a package
offers per device is pure logic in `core/device-offer.ts`, shared by the properties panel, the
device menu, the checks, the netlister, agent edits (`core/agent-ops.ts`), the generator, the
tapeout precheck, the CLI and the MCP server: `paramChoices` (the models' `choices`, or a fixed
cell's one size), `paramValueProblem` (why a value is not offered: a value the package
`withheld`s with its reason, a fixed cell's size), `sizePairProblem` / `pairedChoices` / `fitSizePair` (a device's
`sizePairs`: the W/L combinations its binned models exist at; any other is a check error that stops the run), and `deviceSignoff` (ready or not, and the note:
`signoffNote`, or for a ready foundry cell boxed for Netgen how it is checked and its
`foundryFindings` count). A device whose foundry cell has `foundryFindings` may be `signoff` with
exactly that many findings per placement inside the cell and none outside: `buildSignoffJob` puts
the record on each placement (`SignoffFoundryCell.expected`) and `readSignoffRun` passes the run
when every placement matches it exactly (count and rules, `foundryRecord`; findings marked
`foundryRecorded`) and fails it with expected against found otherwise, so the app, the CLI exit
code and the MCP results follow `clean` (the engine tests hold every run to it). A fixed cell
whose findings depend on its neighbours records them on the cell itself
(`layout.cells.<id>.foundryFindings.<check>`): `findings` by rule and box in the cell's own
coordinates (`cellLocalBox` turns a run's box back; a cell read as its abstract view expects none) and
`devices`, KLayout LVS device differences by class with the layout's and the schematic's values
(`klayoutLvsDeviceDifferences` reads them from the lvsdb, `lvsDeviceRecord` matches the layout
side inside the placement and the schematic side from the records, each exactly; IHP's ground
pad's antenna diode). The ring's substrate ties, which the deck merges where ring cells abut
(so their perimeter, and which cell holds them, depend on the ring), are not recorded: a tie
device of `signoff.klayoutLvs.mergedTies` inside a ring cell pairs with a schematic tie of its
class whose area is within 1 %, on any ring (a tie merged along a whole side sits, for KLayout, at
the merged shape's centre, inside the ring on a large die: it is the ring's when every tie it merged
lies in a ring cell, `KlayoutDeviceDifferences.parts`). A KLayout LVS chip run whose core matches and whose
every device difference is recorded or such a tie is clean; anything else fails with expected
against found. With standard cells or a macro kept whole, only the core step takes
`hierarchicalVariables`; the full chip keeps the deck's own mode, since the foundry's pad cells do not
compare cell by cell. The engine test's ring and the IHP test chip's pass, and the test's three wrong
rings fail both decks. A cell with `upright` refuses a quarter turn
(`refuseQuarterTurn`), and `deviceOrientationNote` says so before (properties panel, the layout's
side panel, MCP `get_pdk_devices`). A `withheld` value simulates with a warning
(`withheldValueWarning`: checks and netlist) and stays an error for layout, sign-off and the
tapeout precheck. `test/device-offer.test.ts` covers this.

Layout hierarchy: a `LayoutCell` may place other cells (`refs`, each with rotation, mirror
and a map from the child's nets to the parent's; the placed layouts are kept in `library`).
The generator makes a placed sub-cell of every block whose subcircuit the circuit defines; a cell
made only of blocks goes into rows with `maxWidth` (or `blockRows` by instance name, or when a block's
given layout has pins off its top edge or metal above its pins (`pinsOffTop`: a layout generated
on its own, its channel over its pins), which the channel router cannot reach), routed by
`routeOpenNets` with each port on a pin at the N or S edge, cut to the wire it ends on (the other edge
when no way out reaches its own; a macro's port with neither gets its pin at the macro's access
point, since a macro's own pins are not the cell's) (`composeBlockRows` in
`core/layout-compose.ts`; MCP `generate_and_verify_layout` `maxWidthUm`, `blockRows`, and
`useSavedBlocks` to place the blocks' saved layouts, `blockLayouts`). Rows the composer makes itself
(from `maxWidth`) that leave a connection open are tried in the rows' other orders, top to bottom
(every order up to four rows, else reversed: `rowOrders`), and so are rows that route a connection
round a block; the one with the fewest open nets, then the fewest detours, then the shortest wiring,
is kept with a note naming both orders; `blockRows` is kept as given, and a net that has to go round
a block there is routed round it with a note (`Routing <net>: it goes round a block, …`). Each row
is centred on the widest, so a lone block under a row of two sits between them.
The port pins' own routes do not go round (a pin moves along the edge instead: `maxDetour: 0`). A saved layout's pin the block
does not bring out (a net its own test bench probed) stays the placement's own net (`X1/n1`,
`blockUnit`), and the built-in LVS takes a modgen inside a placed cell as drawn in more fingers.
`flattenLayout` copies the placements in (ids `X1/…`), and extraction, DRC, LVS, PEX and the
ratsnest work on that. A net whose current-carrying metal (a pin, a working transistor's source or
drain, another device's terminal; not taps, guard rings or dummies) is in pieces joined only through
an N-well or the substrate is a soft join (`Extraction.softJoins`, `pieces[].part`): Magic and
Netgen take it as one net, Magic's extraction measures kΩ, so the ratsnest shows each piece and
`routeOpenNets` wires them (blocks whose rails do not abut), and the built-in LVS reports one left
(`netMismatches` kind `soft`; `test/dogfood-pfd-cp.test.ts`); the schematic side is `flattenBlocks`. GDSII and OASIS keep one
structure per cell, but the foundry decks are given a flattened GDS. Placing, moving,
turning, mirroring, arraying (`arrayRef`: rows x columns of one placement, each copy a real
instance with its own name and, with `{r}`/`{c}`/`{i}` in `nets`, its own nets; `defaultRefPitch`
keeps the copies a layer spacing apart) and updating placements are pure functions in
`core/layout-hierarchy.ts`; a placed cell is also a `LayoutItem` (`kind: "ref"`), so
`alignItems`, `distributeItems` and `translateItems` in `core/layout-edit.ts` arrange it with
shapes and devices. By hand: the app (Insert → Cell, Edit → Array on a selected placed cell,
Shift+click or a box to select several, `selectedRefIds` in `layout-store.ts`), the CLI's `place`
and `route`, and MCP `patch_layout` ops `place_cell`, `remove_placement`, `set_placement`,
`array_placement`, `align`, `distribute` and `route_open` (`routeOpenNets` in
`core/layout-compose.ts`: every open connection, shortest first, with the assisted router kept to
the window around each connection's ends; the connections left open get one more direct pass once
the others are in (when something routed), then a last pass in which a route may go round a block
within the router's detour bound, so every direct route is drawn before any detour takes its room
(a connection that found no path near its ends, `onlyRound`, skips that window there with
`goRound`; one the DRC refused or closed in is not tried again); each detour is in `RouteOpenResult.notes`,
which the composer, the CLI's `route`, MCP `route_open` and Insert → Route open nets show);
`test/layout-hierarchy.test.ts` keeps them DRC/LVS/PEX-clean on every PDK, the "placed
sub-cells" tests in `test/signoff-engine.test.ts` run the foundry decks on them, and
`app/test/hierarchy.e2e.ts` drives place, descend and return in the UI.

Chip finishing: `core/density.ts` (pure) measures each layer's density over the chip and in
stepped windows against the package's `layout.density` limits, with a fix per finding;
`core/fill.ts` (pure) adds dummy fill (role `"fill"`: extraction, LVS and PEX ignore it, the
built-in DRC skips it in tap-distance and enclosure rules, GDS export writes it on the
package's fill layer; it keeps `fill.deviceCellKeepout` from each placed foundry device cell, such
as a bipolar transistor, and `fill.keepoutMasks` from the masks the package writes around devices,
`derivedMaskShapes`: GF180MCU's poly fill 19.7 µm and active fill 3.5 µm from RES_MK, DPF.8 and DCF.8a, and
both from Dualgate, LVPWELL and DNWELL, DPF.6 and DCF.6; IHP's
poly fill 1.1 µm from the SalBlock and pSD round its resistors and the nBuLay of its varactor, GFil.d and
GFil.e, active fill 1 µm from nBuLay, AFil.d). `test/fill-rules-engine.test.ts` reads the fill rules from
the installed KLayout DRC deck itself (`deckFillRules` in `test/deck-fill-rules.ts`: the decks' layer
definitions, joins, values and loops; a rule it cannot follow fails the test) and holds the package to
them: every layer a rule names that the package writes, drawn or a derived mask, has a keep-out at
least the rule's distance (so fill meets it by construction, not by where its grid falls), and fill
beside every signed-off device (`everySignedOffBeside` in `test/signoff-circuits.ts`) at every phase of
its grid in x and y, 250 nm steps, keeps every rule's distance on the flattened GDS the decks get
(`fillViolations`), and breaks one without the mask keep-outs. The "fill beside every signed-off
device" test in `test/signoff-engine.test.ts` runs the real DRC decks on the same layout at each
500 nm step of the diagonal. The antenna and density decks (`antenna-magic`, `antenna-klayout`,
`density-klayout`) are SignoffJobs like DRC; "run every check" (app, CLI without `--check`,
MCP `generate_and_verify_layout`) leaves density out unless a die or fill is given, because
its limits are the whole chip's; on a chip with its pad ring `cli signoff` runs it, and without fill its note
says to run again with `--fill`. `cli density` and MCP `check_density` on a block (no `LayoutCell.chip`,
no die given) report its densities with a note that the limits are the chip's (`densityScopeNote`), and
the CLI exits 0 on them; with `--die` / `dieUm` the findings fail. The tapeout precheck's `density` item (`densityItem` in
`core/digital-flow.ts`) holds a layout that is the whole die (`LayoutCell.chip`) to a foundry density
deck given in `signoff`, else to the built-in estimate, each layer's worst window named with the fix (draw
more of a layer the package has no fill for); foundry cells whose GDS is not loaded (`DensityReport.unread`)
make it a warning; a core alone or a harnessed core is the shuttle's to fill. A foundry cell's own dummy
fill (the package's fill layers) counts as its layer (`foundryCellGeometry`).
`unionArea` is a sweep with a segment tree of cover counts (a pad ring's hundreds of thousands of boxes
per layer). `cli export --format tapeout --json` carries each bundle's precheck (`precheck`: pass, summary,
the failed items) and still exits 0, the bundle being written; it names the design's supply and ground
as the power nets (`powerNets`, as MCP `export_design` and the app's dialog do), and on a package with
no pad library or seal ring the precheck's ring items say so (`chipFinishing`'s notes) instead of
asking for a ring it cannot draw; `--format cace` with no specs exits 2. On a cell mostly under an RF device's keep-out (a coil's own cell), a
density finding and fill's shortfall say the keep-out is why (fill would lower Q) and that the limits are
the chip's (`mostlyRf` in `core/density.ts`, read from `flattenLayout` since the density view drops
keep-outs; `rfShare` in `core/fill.ts`). The Density row of the layout workspace's Verify tab (`DensityBody` in
`app/src/screens/LayoutVerify.tsx`, Verify → Chip finishing) shows the estimate and runs
Fill (one undo step) and the decks. `test/chip-finishing.test.ts` covers MIM capacitors,
density, fill, the CLI, the MCP tools and the antenna/density parsers on captured output;
the "fill … clean" and "Antenna" tests in `test/signoff-engine.test.ts` run the real decks;
`app/test/finishing.e2e.ts` drives it in the UI (GF180MCU and IHP SG13G2). MIM capacitors
are drawn from `layout.devices.<id>.mim`, MOS varactors from `mosVaractor` (one gate across an
N-well tie) and `varactorPair` (two poly combs, each bar contacted along its length and strapped on
metal 2 with a via 1 over every finger; the buried layer written around the well marks the core,
and extraction measures w inside it and keeps each plate's fingers, `ExtractedDevice.plates`;
`test/dogfood-lc-vco.test.ts`), a Schottky diode from `schottky` (an n+ cathode
and an unimplanted anode under the diode marker, a substrate ring around the deep N-well the
package writes around that marker; `bareIn` exempts the anode from the implant rule). No device
of the three packages is a placeholder now. A device a check cannot compare (`uncompared`: IHP's
varactor in Netgen, which skips the Verilog-A line Magic writes for it) is left out of that
check's schematic (`job.uncompared`), and `readSignoffRun` says so in the summary and note; a
KLayout LVS schematic C line with four nets and a numeric one is wrapped in a subcircuit the deck
flattens (its reader takes at most three nets on a C line). The "LVS decks flag" tests in
`test/signoff-engine.test.ts` hold a wrong varactor or Schottky diode to failing.

Pad ring and seal ring: `core/pad-ring.ts` (pure; the entry, which plans and places the ring
and re-exports `core/pad-ring-package.ts` (`chipFinishing`, pad sides), `core/pad-ring-drawn.ts`
(bond pad, seal ring), `core/pad-ring-route.ts` (the ring's wiring, `pinApproaches`) and
`core/pad-ring-lvs.ts` (`padRingCircuit`)) puts a package's I/O library around a core
from `layout.padRing` (pads, corners and fillers placed as foundry cells that close the ring by
abutment, each signal pad wired to its core pin on the `route` layers from outside the core,
the supply pads tied to the core's rails (a core that uses no supply at all, a resistor ladder, leaves
the supply pad powering the ring's rail alone, with a note; one with a transistor, a foundry cell or a
macro, or a device on a supply-named net, and no supply pin is refused), bond pads drawn from `bondpad`) and draws the seal
ring from `layout.sealRing` (a drawn foundry cell, `LayoutFoundry.drawn`). The result is the
cell's layout, with `LayoutCell.chip` (die, core placement, pads, rails); `removePadRing` gives
the core back. `layoutCore` (`core/layout-core.ts`, no imports; `layoutCoreOrSelf` when the
core placement is lost) is the core of a chip, harnessed layout or RF frame, on which layout
constraints (MCP, the app's Inspector, the digest, layout diffs) and MCP `rank_parasitic_nets` are
checked, and which `cli sim --post-layout`, an extracted view (`extractView`), MCP `useSavedBlocks`,
the supply pins added on load and "Update from schematic" work on (`wrapsCore`, `wrapperName`). Wrapping
again has one rule, `coreForWrapper`, which the CLI (`padring`, `harness`, `rf --probe-frame`), the MCP
tools and the app's chip actions share: the same wrapper is made again around the core, an RF probe frame
is replaced by any wrapper, and a pad ring and a harness refuse each other and a probe frame, saying
what to remove first (the Pad Ring dialog's forms show that instead of the form, `WrapperRefusal`; the
generators themselves refuse a layout in another wrapper; `test/layout-wrappers.test.ts`); `rewrapCore` (`core/chip-rewrap.ts`) puts a regenerated core back in the
cell's previous ring (same pads, smallest die; when a new floorplan brings a pin out on another edge
or swaps two pins along one, the same pads each on the side `suggestPads` gives its pin now, in the
planner's order, a supply pad kept on its side when it can be and a pad of the user's own kind
following its net, with a note naming the pads moved: `residePads`), harness (same wiring) or RF probe
frame (the same pattern, pads, pitch, signals, DC pads, trace, ring and gap, from its record:
`rfProbeFrameOptions`), else returns it alone with why, so MCP `generate_and_verify_layout` on a chip keeps its ring (`layout.placedIn`; a core it could
not put back stays the session's with its ring remembered, `Runtime.unwrapped`, so the next generation
tries it again). The tapeout
precheck's die-area item names the core when even the ring round it with no pads
(`padRingSizing` with none) exceeds the shuttle, instead of saying to spread the pads; the
generator says to fold long straight resistors that make a cell a strip (`longResistorNote`:
folds for legs of about 20 µm; `test/dogfood-r2r-dac.test.ts`). The smallest die (`padRingSizing`) is the larger of each side's pads and the core
with its four routing channels; each channel holds what that side carries (`tracks`: one track per
connection from that side's pads, one more beside the edge a corner-turning connection reaches its
core pin across), at the track pitch with wide-wire spacing, the vias' metal and the pads' landings
(`channel`), and the core sits so each side keeps its channel (`padRingCoreBox`, which the preview
uses too). `suggestPads` plans for that die: the pads wired to core pins (supply ties included), in
clockwise order of their pins round the core, are cut into four runs, one per side, every cut sized
with `padRingSizing`'s own rules (`padRingSizer`: prefix sums, nothing allocated per plan; every cut
up to 40 pads, past that a coarse grid then all four cuts refined together); a pad goes only on a
side its pin can be reached from (`pinApproaches`). The shortest longer side wins, then the
smallest area, then the fewest pads off the side their pin faces; each side keeps its pins'
clockwise order (so no two connections cross), and the pads with no core pin go where the die grows
least (a 16-port core on IHP: 2050 × 690 µm with every pad on the north side, 1010 × 1010 µm spread).
Pads the caller gives are placed as given. `routeHookups` draws every landing first, then gives each connection the nearest tracks
on which none of its wires comes within spacing of another net's (or a cut within cut spacing of
its own net's), so connections that do not overlap share a track and a pad level with another
side's tracks is passed by; the nearest track is a greedy choice, so a connection left with no free
track is routed first and the rest again (each connection put first at most once, so the retries
end), and one that still finds none is refused with what to do. A north or south pad whose track runs on into its core pin drops to that track on the pad
pin's own metal when it lies below the track's, else on the metal just below the track's (never on
the track's own metal, which would block the channel's other tracks: IHP's pad pins are on Metal4), so the run to the gate is joined to the
pad's diodes as soon as it is made (the antenna rule). `core/chip-ring.ts` checks the ring's wiring for the built-in LVS (`runLvs` on a
chip compares the core and adds the ring's opens and shorts), extraction joins a foundry cell's
same-named pins (bond pad to core-side pin), `padRingCircuit` makes every ring cell an
instance of the foundry's CDL subcircuit for the decks (`buildSignoffJob`), and the tapeout
precheck has `padring`/`sealring` items from `ShuttleTemplate.finishing` (a ring the shuttle
requires and the chip lacks is a failure; "ask" stays a warning). Setup installs the
pad GDS (subset to the 13 declared cells), CDL and LEF with pinned hashes. Netgen LVS of a chip
compares the ring cells the package lists in `layout.lvsBlackBox` as closed boxes
(`lvsBlackBoxes`: the LEF's abstract views without their `OBS`, `ext2spice blackbox on`, empty
subcircuits in the schematic, `netgen -blackbox`, their GDS structures written empty); a wire
through a ring cell is left to the built-in DRC's keep-out, which covers the LEF's obstructions; KLayout LVS of a chip runs the core alone
first and says where the chip's differences lie; DRC findings inside a foundry cell carry
`foundryCell` and are counted apart (`readSignoffRun`). The same black-box LVS covers device
cells the foundry ships no LEF of (`layout.lvsBlackBox.fromPins`, IHP's HBTs and ESD diodes):
`pinAbstractLef` writes their abstract from the package's declared pins, `boxedDeviceCircuit`
makes each schematic device (one per multiplier copy) an instance of the same-named empty box,
and `job.blackBoxDevices` names them for the report. IHP SG13G2 declares a pad library and a
seal ring, SKY130 a pad library alone (`sky130_ef_io`, the wrappers over `sky130_fd_io`: analog
pads, core, I/O and analog supply pads; its seal ring has 45° corners, so `chipNotes.sealRing`
says where it comes from and every chip carries the note); GF180MCU refuses with what to do
(`chipFinishing`). What a library drawn the other way from IHP's declares, all in the package:
- `coreEdge: "bottom"`: cells drawn core edge down (`drawnPlace` turns each half about its
  outline); the corner need not be square (`cellSize`: its width starts one side, its height ends
  the other), and `depth` is the deepest cell's height.
- No `bondpad`: the pad cells carry their own, and each pad's declared `bond` pin nearest the die
  edge (`outerPin`) is the chip's pin and label. A bond pin that is a port of its own is a net of
  its own (`vccd_pad` after the kind's `rail`, `in_pad` after the core net, numbered on repeats):
  a closed box joins it to the rail only inside itself.
- `rails` with role `bus`, `links` (cells every ring gets one of, `LINK_<side><n>`; the box of one
  has the rails its CDL leaves out, `boxPorts` in `padRingCircuit`), `padGap` (filler beside every
  pad: SKY130's low-voltage clamp pads strap 11 µm onto their neighbour), `netlists`
  (`padNetlistFiles`), and a source's `subset.also` (`gdsSubset` over several files).
- `lvsBlackBox.magicOpaque` (Magic's rules do not describe the cells from the inside): Magic DRC
  reads the ring cells as the LEF's abstract views (`magicDrcAbstracts`, `signoffAbstractLef`,
  `SignoffJob.abstractCells`; a finding wholly inside one is of the view's own pins, which leave out
  the metal joining them, and is left out and said, unless it touches a shape of the layout's own
  there (`abstractCells.ours`: a ring wire landing on a pad's pin), which is kept as the user's) and Magic's antenna check, which reads them in full for their
  diodes, leaves out what it reports inside them (`opaqueCells`); both reports say so. SKY130
  declares it.
- `lvsBlackBox.magicFlatten` (Magic misreads the cells' hierarchy): Magic DRC reads the ring cells
  flattened into the top cell (`magicDrcFlattened`; `gds flatglob` of each placed one and every
  structure under it, before `gds read`; `SignoffJob.flattenedCells`), so it checks their real
  geometry with the layout's own and holds what it finds inside them to the package's record; a
  finding there that touches a shape of the layout's own (`flattenedCells.ours`) is the user's.
  The report says "(foundry ring cells read flat)". IHP SG13G2 declares it: read hierarchically,
  the substrate contact ring that runs across every sg13g2_io pad is split between the pad, the
  cells inside it and its neighbours, and Magic's `exact_overlap` rule on contacts flags it
  ("This layer can't abut or partially overlap between subcells", over a hundred per seam where
  an input, output or I/O ground pad meets its neighbour), as IHP's own `read_sram_gds.tcl`
  flattens cells for.
A hierarchical KLayout deck reports a finding in the cell it lies in, in that cell's coordinates:
`parseKlayoutReport` keeps the cell (`SignoffFinding.inCell`) and `inFoundryCells` places it
(`cellTopBox`); one in a structure inside the foundry's cells always fails the run.
UI: `app/src/ui/PadRing.tsx` (Verify → Chip finishing → Pad Ring, and Layout → Chip), store
actions `generatePadRing`/`removePadRing` (one undo step each). What the dialog shows is pure, in
`app/src/ui/pad-ring-view.ts`: the form it opens on (`defaultChipMode`: the one the layout already
is, else the harness on a package with harnesses and no pad library), the plan's problems before
Generate (`padPlan`: each of the generator's refusals with what to do, per pad and per side, never
blocking Generate), the ring preview drawn to scale (`RingPreview`, from the generator's own
`padRingSizing`, `padRingCoreBox`, `padRingDieProblem` and `spreadOnSide` in `core/pad-ring.ts`, so a
pad and the core are drawn where they will be placed) and a harness's pin list (`harnessPinList`: Analog / Connected / All with
counts and a search over pin names and wired nets; 60 rows at a time). Tests:
`app/test/pad-ring-view.test.ts`. Every generated layout
brings the supply and ground nets its devices use (`supplyNets`: the circuit's globals and
ground) out as pins, whatever `ports` the caller names; a layout saved without them gets pins
on its own rails from `addSupplyPins` (nothing redrawn) when the app loads it
(`withSupplyPins` in `layout-store.ts`) and when `cli padring` / MCP `pad_ring` use it as the
core (`test/supply-pins.test.ts`).
Tests: `test/pad-ring.test.ts` (IHP; stand-in GDS, CDL and LEF; the black-box reports captured
from Magic and Netgen and KLayout's chip result in `test/fixtures/signoff`, on the plan they were
captured with, `capturedPlan`; GF180MCU's refusal; a many-port core's suggested plan against every pad
on its pin's side, routed and checked clean),
`test/pad-ring-own-bondpad.test.ts` (SKY130's library the same way: the ring closed from corner
to corner, the terminals, the filler beside each pad, the black-box schematic, the Magic DRC and
antenna jobs and reports, cell-local KLayout findings, a subset from several files, the CLI), the
MCP `pad_ring` test in `test/track5-mcp-agent.test.ts`, the "pad ring" tests in
`test/signoff-engine.test.ts` (real decks, IHP and SKY130: the chip through every DRC and LVS
deck, and a pad on the wrong net, a pad missing and a pad of the wrong kind that black-box LVS
must fail; on SKY130 also a too-narrow wire of ours failing Magic DRC beside the abstract views,
Magic's antenna check, and pads abutting without their filler failing KLayout DRC; on IHP Magic
DRC with the ring cells read flat, clean also with digital input and output pads, and a Metal2
sliver of ours inside an input pad failing as the user's), and
`app/test/pad-ring.e2e.ts` (IHP and SKY130; GF180MCU for the refusal and the harness).

Shuttle harness: `core/harness.ts` (pure) places a core in a shuttle's user area the package
declares (`layout.harnesses`: outline, every pin of the template's frame with its layer and
direction, the supply names, routing layers, the shuttle's own requirements; SKY130 and GF180MCU
declare Tiny Tapeout's analog tile, `tt_analog_1x2.def`, and SKY130 also Caravel's analog user
project area, `caravel-analog` from `user_analog_project_wrapper.def`: a pin drawn at several
places is declared once per place, its supplies are pins of the frame that the core's supplies are
wired to, pins may reach past the outline, `source.snap` rounds the template's coordinates, and
`top` fixes the top cell's name). `parseDefPins` reads the template DEF
(pins placed with their orientation, layer names mapped through `layout.layers[*].name`),
`harnessFrameProblems` compares it with the declared frame (setup downloads the file, pinned in
`sources.lock.json`, and fails on any difference; `test/fixtures/harness` holds copies),
`emptyLayoutProblems` compares the frame as drawn (`framePins`: each pin's metal reaching
`emptyLayout.reach` past the outline where it ends on it, plus `emptyLayout.pins`) with the shuttle's
own empty layout, which its precheck XORs the design with (Caravel's `user_analog_project_wrapper_empty`;
setup checks it the same way), `suggestHarnessConnections` wires the core's signal ports to the analog pins, and
`placeInHarness` draws the outline, every frame pin, the wiring (the pad ring's router:
`routeHookups`, `checkRouteWires` in `core/pad-ring-route.ts`) and the core's supply pins under
the template's names, with `LayoutCell.harness` holding the choice (the core is placed flipped top
to bottom, `mirror`, with a note, only when some wired pin cannot reach its core pin as drawn and
every one can flipped: a symmetric floorplan's output leaves northward only, and Tiny Tapeout's analog
pins are all on the south edge; `test/dogfood-ota-harness.test.ts`); `harnessCore` takes the core
back and `harnessCircuit` gives the decks the schematic with the core's nets named as wired
(`buildSignoffJob` uses it). The built-in LVS on a harness compares the core and adds
`checkHarnessWiring` (`core/chip-ring.ts`); the precheck has a `harness` item and checks the
area's outline. Supply stripes come from `layout.harnesses.<id>.stripes` (vertical, beside the
core, clear of the wired pins, joined to the core's supply pins with `Hookup.direct`; they are the
only supply pins) and the unused outputs the shuttle wants tied from `tie` (a bus to the tie
net's stripe; the tied pins carry no label). A harnessed layout keeps the area's outline through
edits (`withUpdatedBounds`). `core/harness-submission.ts` (pure) writes what the shuttle's
repository takes (`submission`: GDS with the top cell renamed, LEF with the frame's directions,
Verilog black box, info.yaml and docs from the package's templates; `{clockHz}` is the frequency of
the frame's `clockPin` when the design wires it: `clockHz` (`cli export --clock MHz`, MCP `build_tapeout_bundle`
`clockMHz`), else the
pulse or sine the cell's test bench drives that net with, `clockFrequencyOf`, including a bench
that places the cell, `benchSources` in `core/model/circuit.ts`) and lists, before writing,
what the shuttle's precheck would reject (`harnessSubmissionProblems`, which the precheck's
`harness` item and `buildTapeoutBundle` use). A device drawn on a layer the area keeps
(`forbiddenLayers`: the analog tile's Metal5, where every GF180MCU capacitor has its MIM top plate, and
SKY130's met5, `TOPMETAL1`;
`deviceDrawsOn` reads the device's `layout.devices` entry) is named with what to use instead: a
device of its kind drawn clear of it, else for a capacitor a MOS capacitor at the default NMOS's
measured `cox`, else off chip; MCP `harness` op=plan says so before placing (`harnessDeviceProblems`,
over the cell's on-chip devices and its blocks'). A placed macro's hookups on such a layer (its supply straps
brought out one metal up) are named with the macro and the `--max-layer` to harden it at. `cli export --format tapeout --unpack` and MCP
`build_tapeout_bundle` write those files (the title, author, description, each wired pin's use and the clock:
`--title`, `--author`, `--description`, `--uses`, `--clock`; MCP `title`, `author`, `description`, `uses`,
`clockMHz`; a use for a pin the design does not wire is refused, `pinUsesProblem`, and a refused export
removes the output folder it made); a harnessed layout goes to its harness's shuttle by
default (`defaultShuttle` in `core/digital-flow.ts`, also in the app's tapeout dialog; the precheck's
`harness` item on another shuttle names the one to choose), and the bundle's LEF takes each pin's direction and the supplies from the frame (Caravel's
`gpio_analog` pins are INOUT). A submission may also name the wrapper's port order (`ports`, a
`powerGuard` for the supplies), an LVS netlist (`files.spice`: `harnessNetlist` in `core/tapeout.ts`,
every frame pin a port in that order, `harnessPortBits`, the layout's dummies added), the pins it can configure (`wirable`) and
files from templates (`text`, with each pad's mode as `{gpio:<n>}` from `gpio`); SKY130's
`caravel-analog` writes caravel_user_project_analog's layout that way (user_defines.v, the xschem
netlist, lvs_config.json), and the bundle's `notes` say what it left out. `tools/cf-precheck.ts`
installs ChipFoundry's precheck (mpw_precheck at a pinned commit with its open_pdks build; `setup`,
into `<cache>/cf-precheck`, `LATCHWORKS_CF_PRECHECK` moves it) and runs it on such a folder
(`run <folder> [--magic-drc]`; magic, klayout, netgen and cvc_rv from PATH,
`LATCHWORKS_CF_PRECHECK_PATH` prepends a folder; the golden wrapper is the package's `emptyLayout`;
the run works on a copy, and a failed one keeps its logs in `<folder>-precheck`). `tools/tt-precheck.ts` installs Tiny Tapeout's own precheck at a pinned commit with its
pinned PDKs (`setup`, into `<cache>/tt-precheck`, `LATCHWORKS_TT_PRECHECK` moves it) and runs it
on a submission folder as Tiny Tapeout's action stages it (`run <folder> --pdk <id>`; Magic and
KLayout from PATH, `LATCHWORKS_TT_PRECHECK_PATH` prepends a folder); a failed run keeps the
precheck's reports in `<folder>-precheck` and lists the DRC findings by rule (`parseLyrdb`). CLI `harness`, MCP
`harness`, and in the app the Shuttle Harness tab of the Pad Ring dialog (`HarnessForm` in
`app/src/ui/PadRing.tsx`; Layout → Chip → Harness; store actions `placeInHarness` /
`removeHarness`, one undo step each). Tests: `test/harness.test.ts` (frame against the fixtures,
DEF orientation, placement DRC/LVS-clean on both packages, wrong wiring, precheck, CLI), the MCP
`harness` test in `test/track5-mcp-agent.test.ts`, and the "harness" tests in
`test/signoff-engine.test.ts` (every DRC, LVS and antenna deck clean; pins named the other way
round fail LVS); `test/harness-submission.test.ts` (stripes, tie-offs, each rejection, the files,
the bundle, the CLI) and `test/tt-precheck-engine.test.ts` (in `npm run test:engine`: the harnessed
inverter passes Tiny Tapeout's precheck on both packages; no stripes, a top cell other than
info.yaml's and a Metal5 shape fail it; skipped unless installed, unless
`LATCHWORKS_TT_PRECHECK_REQUIRED=1`), and `test/cf-precheck-engine.test.ts` (in `npm run test:engine`:
the inverter in Caravel's analog area passes ChipFoundry's precheck, LVS included; the frame without
the empty layout's pin metal fails the XOR, a netlist with input and output swapped fails LVS and a
wired pad in the invalid mode fails the GPIO defines; skipped unless installed, unless
`LATCHWORKS_CF_PRECHECK_REQUIRED=1`).

The tapeout netlist (`circuitToSpiceSubckt` in `core/tapeout.ts`, `spice/<top>.spice` in the
bundle) is what LVS compares the GDS with: the chip circuit (`chipCircuit`: the testbench left out
of the cell and of every block, `Subcircuit.offChip`; each probe a wire, `joinProbeNets`), a
harnessed core's nets under the harness's pin names (`harnessCircuit`), the supplies passed to
blocks as ports instead of `.global` (`globalsAsPorts`: Netgen keeps a global apart from a port of
the same name), and devices under their LVS names (`lvsNaming`, as `buildSignoffJob` writes them). A chip with a
pad ring is written by `padRingChipSpice` (the core as its own subcircuit under its GDS name, the
top placing it and every ring cell as the foundry's CDL subcircuit); the ground is passed to
every block as a port `0` (`globalsAsPorts` with `ground`), since Netgen reads a `0` inside a
subcircuit as that subcircuit's own net. For a package with `klayoutLvs.elements` the bundle adds
`spice/<top>.cdl`, the schematic the sign-off job gives KLayout (`klayoutLvsSchematicNetlist`:
blocks opened up, devices as elements), which the foundry's own KLayout LVS deck reads.
`examples/tt-analog-testchip/` is a SKY130 test chip for the analog tile built with Latchworks alone
(`build.ts`: the schematics through the MCP tools in process, each block from the generator, the
blocks placed and routed with `placeSubcell` and `assistRoute`, the harness and the submission
through the CLI), with `crosscheck.sh` (Magic DRC, Magic extraction with Netgen LVS, and KLayout
DRC driven by the stock open_pdks files the precheck installs) and a README of predicted
measurements and what was and was not verified.

Fixed foundry cells (`layout.cells` in a package, `layout.devices.<id>.cell`): the SKY130 and
GF180MCU bipolars are placed as the foundry's own GDS structures. `core/foundry-cells.ts`
makes the stand-in library cell (outline, pins as conductors, keep-out shapes with role
`keepout`) and holds the foundry GDS bytes (`provideFoundryGds`; `core/pdk-node.ts` registers a
loader over `<pdk data>/tech/cells`, the app fetches them with the backend's
`read_pdk_cell_file` / `readPdkCellFile` through `loadFoundryCells` in
`app/src/model/layout-store.ts`). `flattenLayout` lists placements as `opaque` instances, which
extraction turns into black-box devices; the built-in DRC checks only their keep-out;
`layoutToGds` copies the foundry's structures record for record (`GdsCell.raw`) and places them
by SREF, also in the flattened GDS the decks get. `tools/setup.ts` installs the files (a
source's `subset` cuts a library down to the named structures). `test/foundry-cells.test.ts`
covers it with stand-in GDS; the bipolar tests in `test/signoff-engine.test.ts` run the
foundry decks.

Foundry PCells (`layout.pcellLibraries`, `layout.devices.<id>.pcell`; docs/pdk-package-format.md):
a device drawn by the foundry's KLayout Python PCell, placed as a fixed foundry cell made at run
time. Only on request (`GenerateOptions.pcells: true`: MCP `generate_and_verify_layout` `pcells`, the
app's Generate options → Foundry PCells; `updateLayoutFromSource` keeps them when the layout already
places one), and our generator otherwise and whenever the PCell cannot be drawn, with a note
(`resolvePcell` in `core/pcell.ts`, pure: `pcellRequest` renders the parameters and the key,
`registerPcellEngine`, `pcellRecordOf`, `pcellFilesOf`). `core/pcell-node.ts` finds the runtime
(`findPcellRuntime`: LATCHWORKS_PYTHON, the `pcell-runtime` add-on, PATH, each importing `klayout`),
runs `core/pcell-driver.ts` (JSON on stdin and stdout) and caches each cell in `<cache>/pcells/<pdk>/<runtime>/`
(one folder per Python, KLayout and driver, checked before a hit: the key leaves the runtime out);
a project keeps them as `pcells/<device>-<key>.gds` and `.json` (`writeProjectPcells` before
project.json, `readProjectPcells` on read, in `tools/cli.ts` and the dev backend), so it signs off
without Python. The app fetches them from its backend before generating (`Backend.pcells`,
`app/src/model/pcells.ts`; the dev backend's `pcells`; the desktop app refuses, `PCELLS_NOT_IN_DESKTOP`).
CLI `pcells` and MCP `pcells` report the runtime, the package's PCell devices and the project's cells.
IHP SG13G2's `rsil`, `rppd` and `rhigh` use IHP's `sg13g2_pycell_lib`. The add-on is packed by
`tools/addons/build-pcell-runtime.sh` (not published). Tests: `test/pcell.test.ts`,
`app/test/pcells.test.ts`, and `test/pcell-engine.test.ts` (in `npm run test:engine`: the three by
IHP's PCell beside an inverter through every DRC and LVS deck; skipped without a runtime, IHP's
library or the tools unless `LATCHWORKS_PCELL_REQUIRED=1` or `LATCHWORKS_SIGNOFF_REQUIRED=1`).

Ways out (docs/leaving-latchworks.md: each format another tool reads, with the test that proves
it). `export --format lyp` (MCP `export_design` `lyp`) writes the package's layers as KLayout layer
properties (`klayoutLayerProperties` in `core/klayout-lyp.ts`, pure: every GDS pair the export can
write, drawn, pin and label purposes, derived and device masks, fill, named and coloured as in the
editor). `test/ways-out.test.ts` holds the files, and `test/ways-out-engine.test.ts` (in
`npm run test:engine`) has real KLayout open a GDS with its `.lyp` (every shape's layer named) and real
Magic read the `.mag` a Tcl script saves (`port` lines with direction and use: `port <n> <dirs>
[<use> <class>]`) and save it back line for line; skipped without the tools unless
`LATCHWORKS_SIGNOFF_REQUIRED=1`.

`core/oasis.ts` writes and reads OASIS over the same library model as `core/gds.ts`;
`test/oasis-engine.test.ts` has KLayout read each file next to the GDSII and compare them
(LayoutDiff), with a negative control. `core/ir-drop.ts` solves the static IR drop of the
supply nets on a resistor mesh of the drawn conductors (the PEX's sheet and cut resistances)
with the operating-point currents (each transistor's current enters on the diffusion beside each of
its channels, an equal share per finger and never on its gate poly, so it reaches the rail through
that terminal's own contacts); the analog lint runs it when
it has a layout. `core/em-check.ts` holds each branch's current to the package's `layout.em`, the
foundry's limits (SKY130's tech LEF at 90 °C, GF180MCU's design manual at 110 °C, IHP's process
specification at 105 °C with IMAX for narrow lines, `imax`), and generic ones moved to that
temperature where the foundry gives none (SKY130's li1 and licon); `test/em-check.test.ts` holds
each package to its table.
Back-annotation is in `core/pex.ts`: `backAnnotate` swaps the laid-out devices and blocks for
the extraction (`backAnnotatePorts` lists the nets it must bring out; a loop probe is a wire in the
layout, so its two nets are one and a probe left on one net is dropped, except a probe of the cell
that a loop-gain analysis uses, kept as a break (`loopBreaks`): the extraction moves the device pins
the schematic has on its other side to a port of their own (of a device extracted the other way
round, a mirrored resistor, the pin on the probe's net; `PexResult.loopBreaks` lists the pins
moved), so the probe and its analysis run after layout; a laid-out block's ideal R, C and L on its ports and rails, in no layout, stay on the
parent's nets, so a block is loaded after layout as before; with `observe`, from `observedNets` of
the cell's measurements (a signal's nets, `v(p, n)`'s two, an `=` signal's and an `expr`'s through
`waveExprDeps`), a net the specs read is brought out even when nothing on the bench loads
it, and so is a net of the run's `.ic` or `.nodeset` (MCP `set_analyses` `ic`, `nodeset`); an
extraction that keeps a schematic net inside (Magic's brings out the layout's pins only) has
`backAnnotate` add that node to its ports, on the net of that name (`innerNodes`: a net Magic's
resistance pass split into `y.t0`, `y.n1`, … on its most-connected node), so specs, plots, `.ic` and
`.nodeset` read it after layout; a placed hardened macro is written into the extraction as an instance of its block's model on
the nets at its pins, `PexResult.macros`, and `backAnnotate` drops that block from the parent; the extraction brings out every
net such a macro, or a standard cell placed in the cell, shares with the rest of the circuit (`backAnnotatePorts`' `held`: a
bench source driving only the macro's clock), which ports counted from the laid-out devices alone would keep inside),
The built-in extraction goes in as its own subcircuit (`PexResult.subckt`, which the netlister writes
as `pex.spice`; `Subcircuit.hideInner`, so its wiring nodes are not saved), so phase noise models
its transistors and wire resistors; Magic's extraction goes in as SPICE text (`rawSubckts`).
`pexOnlyNets` keeps one net's parasitics, and `rankParasiticNets` ranks nets by how far
they alone move the specs (a two-sided spec's move against half its window, `specScales`; so does
`comparePrePost`'s %, so an offset near zero does not read as thousands of per cent), each against
the laid-out devices with no wiring (`pexOnlyNets` with no net: their drawn SA/SB and AD/AS move the
specs on their own, and would otherwise be counted to every net; MCP `rank_parasitic_nets`
`devicesOnly`, the PEX drawer's Devices row). A net's lumped R is the largest between its terminals
(`effectiveNetResistance`): a transistor's gate is reached on the poly of each of its own fingers
(`ExtractedDevice.gates`; a modgen's outline holds its partner's fingers too) through the contacts
onto its bar, the fingers one terminal (`group`) at the mean of their resistances, as a bar feeding
fingers along its length is, so a gate bar shared by fingers counts for each gate net alike (a
latch's output, also a drain nearby, is not cut short on that drain's metal); a dummy transistor is
no terminal; its other terminals at its middle, any
other device on its lowest metal inside each copy it was merged from (`deviceAnchors` with the
terminal's role, `ExtractedDevice.parts`; a transistor's source or drain whose fingers stand in
several clusters, a split modgen's halves, one anchor per cluster, joined as one terminal), and poly
no terminal lands on (a resistor's head) is left to the device. Up to 128 nodes and 32 anchors the
mesh is solved exactly, so mirrored nets measure alike (past that, anchors are sampled in geometric order).
A piece of a net with fewer than two terminals is measured from one end to the node farthest from
it, and the mesh's 1 µΩ joins are merged before the solve, so a mirrored copy measures the same.
`comparePrePost` leaves a measurement with neither limits nor a direction unjudged (`unjudged`) but
names one that moved by more than half its value in the summary. An extracted view records the
layout it was taken from (`CellView.layoutHash`, `layoutGeometryHash` in `core/model/cell-views.ts`:
shapes, devices and placements with their nets, not pins; the app's built-in and Magic
extractions record it, a view added as text does not), and the checks flag a block on one whose layout has
changed since (`stale-view-<part>`): the view the run uses (the part's own or the view
configuration's), at any depth. `cli view --add extracted` without `--from`, and `patch_schematic`'s
`set_view` with kind `extracted` and no code, extract the cell's saved layout (a harnessed one's
core, or the core inside a pad ring) into that view (`extractView` in `core/agent-ops.ts`, warning
when LVS is not clean). Layout, LVS, PEX, sign-off and export take the cell's circuit with every
block on its schematic (`layoutCircuit` in `core/model/circuit.ts`), whatever view a block's part
or the bench simulates, so an extracted view of a block does not hide its devices from LVS. A cell
whose input pins have no source runs them undriven: `cli sim`, MCP `simulate` and the pre/post
comparison warn and name the test benches that drive it (`undrivenInputsNote` in `core/model/checks.ts`);
a power pin no source drives (one named like the supply takes the supply symbols' net away from
them) is the check `undriven-<net>`. A block on an extracted or SPICE view is wired to the
subcircuit's ports by name (`buildInstances` in `core/model/circuit.ts`; the view's names as the
netlister writes them, `d[0]` as `d_0`), also when the view has more ports than the cell's pins: a
supply port goes to its rail (a standard cell's `VPWR` to the default supply's; the global one
unless the parent has a power pin of that name), ground and the substrate (`VSUBS`, `VGND`, `VNB`)
to `0`, any other (a net the cell's own test bench probed) to a
node of that instance alone; a supply the view uses inside as a global gets its source; a view
with as many ports as the cell, none named after its pins, is wired in order, and any other
(some pins named, others not; two ports one net name, `y` and `y_`) is refused. Each extracted transistor gets its drawn layout-dependent values
(`core/pex-lde.ts`): SA/SB/SD, the well proximity, and AD/AS/PD/PS from the drawn diffusion (a
region shared with another transistor counts half to each), written only where the device's
template passes them; a device whose fingers stand in several alike diffusion islands (a modgen's)
is written as that many copies (`m`) with the islands' own SA/SB (`LdeDevice.islands`);
`test/back-annotation-engine.test.ts` shows the delay growing through ngspice,
`test/post-layout-engine.test.ts` runs `cli sim --post-layout` (`postLayout` in `tools/cli.ts`: the
cell's saved layout, the core of one in a harness or inside a pad ring, else a generated one, placing the saved layouts
of the cells its blocks use and the project's hardened macros, `blockLayouts`, whose files Magic's extraction is handed; a block the run simulates on an extracted view, an
author's own extraction, is left out of a generated layout and keeps its view; by default (`--pex distributed`)
it simulates the built-in extraction with each net as an RC network (`core/pex-distributed.ts`: a transistor's
terminal joins every finger of its own diffusion of the net, or the poly over each gate finger, so a
many-fingered device's current shares out over all its contacts and a diode-connected one keeps drain and gate
apart; a varactor's terminal joins the poly of each of its plate's fingers, any other device (a resistor,
capacitor, diode, bipolar: `at: "metal"`) the net's lowest metal node inside each copy it was merged from,
`parts`, nearest its middle (a resistor's within `RESISTOR_HEAD_REACH` of its body, where its heads lie,
so a head's metal 1 wins over a route passing over the body), else the nearest metal node within 2 µm,
else the poly or diffusion there, since its head's poly and its diffusion are the model's own resistance; each device meets only the nets of the
roles its model has a pin for (a MIM capacitor's plates, not the substrate under it, which would float); a package inductor's model subcircuit is written before the
extraction's own, `subcktSpice`; reduced to within 0.3 % of the unreduced network's figures); `--pex lumped` (`builtin`, its older name)
one R and C per net, as `extractParasiticSubckt` does by default for the fast budget, net ranking and
scaling built on it; the app's PEX drawer (Distributed RC by default), MCP `generate_and_verify_layout`
`pexMode`, `layout_experiment`'s compare and the extracted view (`extractView`) take the same default.
The capacitances are reckoned on each net's geometry with no area counted twice (`disjointPieces` in
`core/pex-overlap.ts`: a via pad on its riser, a strap over a rail), as Magic's merged geometry is;
a MIM capacitor's plates are the device's own capacitance, so no conductor above its bottom plate
couples to it inside the body (`Extraction.dielectrics`, taken by `overlapCapacitance`, `edgeFringe`
and the fast budget; Magic's SKY130 deck orders the MIM plane after the metals and counts the top
plate's strap over the bottom plate again, about 46 fF on a 22 µm capacitor).
`--pex magic` simulates the
package's Magic extraction, `core/signoff-pex.ts`, which refuses a layout with a device cell Magic
leaves a terminal of open, `magicPexUnextracted`, and one that places a hardened macro (`magicPexMacros`: Magic
gives it at transistor level, its standard cells' inner nodes held at the top by negative corrections only; the
built-in extraction keeps it as its model); every subcircuit of Magic's netlist other than the top is renamed under
the extraction's name (a standard cell's `.subckt` would meet the schematic's own); the job extracts capacitance only first
(`MAGIC_PEX_CAP_OUT`), then with the wire resistance network (`extract do resistance` before
`extract all`, `ext2spice extresist on`; the older ext2sim and `extresist` give the same network but
crash Magic 8.3.709 on an NMOS dummy finger, whose gate, source and drain are on the substrate's net;
that pass writes every device's substrate
terminal as the node `error`, which `withLostTerminals` takes from the first netlist's same device,
refusing the run when it cannot), and `readMagicPexRun` adopts the first netlist,
saying it has no wire resistance, when Magic's resistance pass crashes, as Magic 8.3.709 does on a
layout with a foundry bipolar beside resistors and a MIM capacitor) with the Miller op-amp's loop gain after layout, and
`app/test/parasitics.e2e.ts` drives it, the wire properties, the IR-drop table and the OASIS
export in the UI.

Layout edits (rectangles, polygons, paths, via stacks, stretch, align, distribute, arrays)
are pure functions in `core/layout-edit.ts` that return a new cell snapped to the PDK grid;
`app/src/model/layout-store.ts` applies them through its undo history, reruns the live
DRC, and writes `cell.layout` into the project (`app/src/model/files.ts` persists
`cell.layout` inside `cells/<cell>.cell.json` and `layout-store.ts` hydrates it on load).
Moving, turning or mirroring a device in place takes its own wiring with it (`instanceGroup`
in `core/layout-instance.ts`: the route and via shapes that touch only that device, such as the tie
and strap of a pin on ground, not shared rails).
Taps: `addTap` places a substrate tap (outside any N-well) or an N-well tap (inside one; a well
tap outside every well gets its own N-well), or a row of them between two points, on the well's
net or the NMOS bulk by default, with a via 1 and metal-2 pad to route from; `addBodyTaps` puts
one beside every MOS device the built-in DRC's tap-distance rule flags, on its bulk net (in a
PMOS's well, stretched out to it), checked with a region DRC, and lists what it could not place.
They are not wired: a tap with no device is a ratsnest anchor (`buildNetMst`), so
`routeOpenNets` joins it, and a layout generated with `bodyTies: false`, given body taps and
routed, is DRC- and LVS-clean. App: the Tap tool (T: click one, drag a row) and Insert → Add
body taps / Route open nets; MCP `patch_layout` ops `add_tap` and `add_body_taps`.
`test/layout-edit.test.ts` keeps them DRC- and LVS-clean on every PDK, and
`app/test/layout.e2e.ts` drives them with the mouse and keyboard.

MOS strips (`mosStrip` in `core/layout-mos.ts`): a finger starts its island on the terminal the
next finger cannot share (a series stack shares its middle diffusion), except in a modgen
(`gateOrder`), where sharing one side only would move a centroid; there every island of a group
of several devices holds the same number of fingers (two when every run is even, else one), so
each device's fingers see the same stress, and the dummies stand on islands of their own. A strip
takes any number of drain nets: one bus across the diffusion, or buses above and below it in turn,
the odd ones leaving left and the even ones right (a mirror with four outputs). Devices on different
sources (a folded cascode's pair) share no source rail: each source is a bus like a drain. A shared
source rail with more than one (non-dummy) finger on it has a metal-2 strap over it with a via 1 at
every finger, so a far finger is not hundreds of ohms down a resistive metal 1 (SKY130's li1) from
the riser; a one-finger rail leaves metal 2 free for a route under the strip. `split` (the generator's
`diffusion: "per-device" | "per-finger"`) breaks the diffusion between devices or between every
finger, dummies then on islands of their own. The generator's `wiring` (`route: false` is
"no-channel") "devices-only" draws no channel and no risers (`bareUnit` in `layout-generate.ts`):
each device keeps its own gate bar, rails and buses, and each column ends on its metal-2 pad
(`Column.at`: terminal, label and pin); `updateLayoutFromSource` honours it
(`test/layout-generate-options.test.ts`). Dummy fingers are real
transistors with gate, source, drain and bulk on the strip's bulk (own island and tie when the
end diffusion is another net); extraction marks such a transistor `dummy`, the built-in LVS
leaves shorted transistors out on both sides (`LvsReport.dummies`), and `buildSignoffJob` adds
the layout's dummies to the schematic the foundry decks compare (`job.dummyDevices`: Netgen and
both KLayout decks count a shorted transistor as a device; one wider than the device's `w`
limit is written as equal copies within it). Guard rings take their width,
contact pitch and clearance from the rules; `guardRings: "double"` adds the opposite ring (an
N-well ring on the supply around NMOS, a substrate ring on ground around PMOS). Dummy resistors
copy their neighbour's poly (`dummyResistor`), and the metal-3 channel's tracks come from
`channelGeometry`. A metal-2 riser whose net has a diffusion and which would trip the antenna
rule (`runAntennaCheck` on the drawn cell, up to three passes) is drawn as a bridge instead: a
short riser to a metal-3 landing in a band under the channel, then metal 4 up to its track, so
the long run joins the gate only after a diffusion has. The built-in DRC also checks notches inside one piece of metal,
corner-to-corner spacing, `rules.layerSpacing` (on a metal, the metal joined to what the shape
touches is its own: a MIM capacitor's plate and its via pads, which SKY130's capm.11 clearance
leaves out), `rules.wideSpacing` and the process antenna
(`rules.antenna`, layer by layer bottom up; `cumulative` over the whole net), and exempts a
`pin` only where its foundry cell's keep-out covers it. Rule `pin`: every pin, the cell's own and
those of the cells it places (not foundry cells), lies on drawn metal of its layer (a polygon covers
its outline), since the decks' flattened GDS turns placed cells' pins into labels and only the
exported GDS keeps them as pin shapes. `test/physical-blind-spots.test.ts`.

Layout XL: `core/layout-modgen.ts` (pure) draws matched MOS groups as one modgen (1D and 2D
common centroid, interdigitated, ratioed mirrors; widths in whole ratios, a 4 µm and an 8 µm,
drawn as more fingers of the narrowest, which the built-in LVS accepts) and folds a transistor
into rows; a group it draws one by one gets a layout note, which `checkLayoutConstraints` gives as
the finding's fix;
`serpentineResistorUnit` in `core/layout-passives.ts` draws a resistor as legs (extraction joins
them back into one body); `slotResistorUnit` stands a resistor 20 µm or longer upright
(`SLOT_UPRIGHT_NM` in `layout-generate.ts`), its far head bridged down on metal 2, so a resistor
split into segments in series (`realize` with `sizing.maxL`) stands side by side in the row. A matched group of MIM capacitors with the pattern `common-centroid-2d`
is drawn as a 2D array (`core/layout-cap-array.ts`, pure: `capArrayShape`, the weighted order
`capArrayOrder` with every capacitor's units centred, `mimArrayUnits` one unit per column for the
row placer, each bottom plate down to metal 2 on a riser of its own, the top plates joined along a
spine); capacitors of one device and unit size whose top plates share a net (a binary-weighted DAC)
qualify, anything else is matched in one row with a note (`capArrayProblem`).
`core/layout-constraints.ts` (pure) holds a cell's layout intent
(`Cell.layoutConstraints`, saved in its file: matched groups, symmetry, net rules, per-device
overrides), edits and validates the list, and checks a layout against it
(`checkLayoutConstraints`). `generateLayoutFromCell` takes `layoutConstraints`, `floorplan`
(`row`, `2d-rows`: PMOS over NMOS with the channel between, `symmetric`; `floorplanOf`: left out,
`symmetric` when the cell has a vertical symmetry constraint, else `row`, in the app (Floorplan:
Automatic), the MCP tools and the CLI, which passes each cell's constraints, `constraintsOf`) and `pinEdges`.
`symmetric` mirrors the first vertical symmetry constraint's pairs about its axis and draws the
channel mirrored too (`mirrorNets`, `symmetricTracks`): two nets whose columns mirror share a track
when apart, cross over at the axis on two tracks a free track apart when they overlap (`TWIST_STEP`: the row
between them is used only at the crossover and may hold another pair's, which halves the pair's
coupling to each other; one on a metal-3 jog, the other
on a metal-4 jumper, `twistShapes`, alternating along the lower and upper track when stacked; the
jog's net hops its own track through two via 3s on a short metal 4 between the crossover and its
columns, `twistHop`, so the pair's resistances stay within the mismatch check's 5 % (IHP's split
input pair: 9 % without it); a pair whose crossover comes within spacing of another net's metal 3,
metal 4 or via 3, or that the built-in DRC flags on it, is drawn again without the hops beside it,
then side by side, with a note: `twistConflicts`), and a net
that is its own mirror gets a track of its own, so each net of a
pair sees the same wiring around it (a StrongARM's offset after layout: 0.6 mV against 74 mV,
`test/layout-modgen-constraints.test.ts`; its outputs' coupling, `test/dogfood-strongarm-latch.test.ts`). A net width rule over several track rows, or an edge pin
on a mirrored net, leaves those tracks unmirrored with a note; any other floorplan with a vertical
symmetry constraint says in a note that the pairs are not mirrored. With PMOS and other devices it
draws two rows, PMOS over the channel and the rest under it, each mirrored about one axis
(`placeTwoRows`, `SymmetricRows`; a pair split across the rows is noted). A matched group of two
devices that is also a pair of the symmetry is split about the axis (`splitModgen`: ABBA | BAAB,
each half's fingers doubled and halved in width until each half draws in its pattern; `Unit.half`,
`LayoutDevice.split`), so its nets mirror and, with a common-centroid pattern, each device's
centroid is on the axis. An update in place (`updateLayoutFromSource`, `regenerateDevice`) leaves
split halves as drawn, with a note to regenerate. A mirrored net's pin is its column
nearest the axis, so a pair's pins are mirror images for the parent.
`core/layout-eco.ts` (pure) diffs a layout against its schematic (`diffLayoutAgainstSource`)
and updates it in place (`updateLayoutFromSource`: devices and blocks added, removed, resized
and rewired, with the rest of the layout and its hand edits kept (a pin on a placed block's metal too); `regenerateDevice` redraws
one device with its overrides) and abuts two transistors (`abutInstances`). In the app,
`app/src/model/layout-xl-store.ts` wires them (each one undo step), `LayoutInspector.tsx` is the
inspector (Q), and the toolbar and ribbon show "Update from schematic" with a badge while the
two differ. Tests: `test/layout-modgen-constraints.test.ts` and `test/layout-eco.test.ts`
(DRC- and LVS-clean on every PDK), `app/test/layout-xl.e2e.ts` in the UI.

Layout intent from the schematic: `app/src/model/schematic-constraints.ts` (pure) turns the
selection into `Cell.layoutConstraints` edits, the same list the Layout Inspector edits:
`matchSelection` (one kind and, for MOS, one device; `patternsFor`: 2D for transistors and
capacitors only; the same devices keep their group's id, a device leaves its old group),
`symmetrizeSelection` (pairs read from the drawing, each part with the same-type part at its mirror
position about the selection's middle, a part on the middle self-symmetric; merged into the cell's
first vertical symmetry, which the generator mirrors), `setNetRule` (`minWidthNm`, `shielded` with
`shieldNet`, `diff-pair` with `partnerNet`; one role per net, an empty rule goes), each refused with
a short fix and against `validateConstraints`. `constraintBadges` / `layoutBadges` / `badgeAt` place
the canvas tags (`canvas/constraint-badges.ts`: a matched group's id with its A/B swatch, a mirror
glyph and the partner, a net's rule; dots below zoom 0.8, none below 0.45; a click selects the group,
pair or net). Entry points: Edit → Layout intent (`con-match`, `con-symmetric`, `con-net-rule`), the
right-click menu (`canvas/schematic-constraint-menu.ts`) and Properties (`ui/ConstraintProps.tsx`);
each change is one undo step (`model/schematic-constraints-actions.ts`). Tests:
`app/test/schematic-constraints.test.ts`, `app/test/schematic-constraints.e2e.ts`.

Net width rules (RF-aware routing): a net constraint's `minWidthNm` (`netWidthRules` in
`core/layout-constraints.ts`) is drawn by the generator: the net's channel track at that width
over as many track rows as it needs (packed first, lowest, at the wide-wire spacing), its
risers and its units' own metal-2 risers widened as far as the neighbours allow
(`widenColumns`; the wires left narrower, `narrowWires`, which `checkLayoutConstraints` flags, get
a layout note), and cut arrays where its metals overlap (`arrayWideCuts`, `cutArrayIn`), all in
`core/layout-generate.ts`. Inside the units, `widenDeviceWiring` widens a device's riser on metal 3
and up (a foundry cell's) and grows each device via landing (the cut on a foundry pin, the
riser-to-riser cut, a resistor head's via 1, a MIM plate's way down) on both metals into a cut array,
its cuts kept at their spacing from the cut layer's other cuts and from every layer the package keeps
it apart from (`layerSpacing`: IHP's Via4 from the MIM beside a bottom plate's way down), each edit kept
only when the built-in DRC around it finds nothing new (an IHP HBT's emitter: 48 Ω to 3.5 Ω at 2 µm).
On every net, a device that already rises on the channel's metal 3 (a foundry cell's riser above its
keep-out) runs straight up into its metal-3 track (`straightRisers`: diffusion terminals only, where
no other net's metal 3 is within spacing and the built-in DRC around it finds nothing new), so the
column does not drop to metal 2 and climb back through two via junctions; the unit's metal-2 column
stays as the terminal. A poly resistor's head holds a row of contacts across it under one metal-1
strap (`headContacts` in `core/layout-passives.ts`, `resistorUnit` and `serpentineResistorUnit`), as
the foundries' PCells draw it; the body, and so the extracted w and l, is unchanged.
`assistRoute` with `taper: true` routes a `width` it cannot leave or reach a terminal at by
starting and ending at the routing width and widening once clear (a
phase in its A* state; `RouteTaper` lists where); `routeOpenNets` (MCP `route_open`, CLI `route`)
routes nets with a rule at its width with tapers, and MCP `assist_route` takes the rule's width
by default and reports `tapers`. `checkLayoutConstraints` allows such a taper (`pinAccess`: a
narrower wire touching the net's terminal or device metal, at most twice the width or 2 µm long).
Tests: `test/rf-routing.test.ts` (every PDK; the routing's R against no rule; each package's
foundry bipolar and resistor head on cut arrays, the head's contact row, the riser joined straight
to its track; IHP's HBT emitter through MCP).

The layout's heavy work runs in one worker (`app/src/model/drc.worker.ts`, reached only through
`layout-worker.ts`'s `runInWorker`; the messages are in `layout-worker-protocol.ts`): the live DRC,
the extraction with its flightlines and ratsnest (`requestAnalysis` after each edit; the canvas
draws the ratsnest, net names, marked nets and DRD halos from `LayoutState.analysis`, the last
one, until the edited layout's arrives), the built-in LVS (`runLvsNow`), the PEX extraction
(`extractPex`) and the live spec budget's fast parasitics. A layout is sent once and named by a
key after that (the worker holds the last three); without a worker (or when a request does not
clone) the work runs on the main thread. A click that needs a net now (`layoutExtraction`) uses
the worker's extraction when it is of the same layout object, else extracts.
`test/layout-scale.test.ts` (in `npm run test:engine`) holds moving a device, extraction, the
built-in DRC and the PEX of a 2 000-transistor chain to budgets and to growth with the layout.

The layout UI: `app/src/screens/LayoutWorkspace.tsx` is the screen (toolbar, dialogs,
keyboard shortcuts); `LayoutCanvas.tsx` the interactive canvas (it sets
`window.latchworksLayoutView` for browser tests), drawn by `layout-draw.ts` over the view
transform, drag and route state and tool hints of `layout-view.ts`; `LayoutPanels.tsx` the
layer palette and the PEX and Export tabs; `LayoutVerify.tsx` the Verify tab (the built-in DRC, LVS
and density and every foundry deck on one list; the ribbon's DRC, LVS and Density open their rows);
`LayoutInspector.tsx` the Inspect tab. Each right-hand tab is a pane with its actions in a pinned
footer (DESIGN.md, Panels). The panels are the schematic's cards (`.card`, a `card-head` and the
body inset as `.si-inset`; `.si-cards` in `silicon.css`): Layers, the canvas with its toolbar, the
Tcl console and the right-hand panel, each its own card (the digital workspace's Files, code
editor, results dock and Layout too); the split view keeps one frame.

Interactive routing and editing (pure, in `core/`): `pushViaStack` and `addRouteSegment` put an
N x M array of cuts under a wide wire (`cutsAcross`, `cutBetween`). `core/layout-router.ts`
(re-exported by `layout.ts`) holds the routing aids (a route that stops just short of its own net's metal fills
the notch with exactly the notch's box, never onto another net's metal: `sameNetBridges`):
- `drdSnapAndHalos`: the other nets' spacing halos around a moving box, and the box snapped to
  exactly the minimum spacing.
- `assistRoute`: A* on the track lattice of the package's metal stack (`routingStack`), with via
  footprints from `pushViaStack`, checked with the built-in DRC. It searches a window around the
  two ends (8 pitches, or a quarter of their distance, past them). Only when A* finds no path there
  (not when the DRC refuses the one it found) does it search again, in the same A* cost, in that
  window grown to take in the obstacles it touches (a block or macro keep-out between the ends, 8
  pitches round them: `detourWindows`), then in the box every path within `maxDetour` stays inside;
  so connections that already routed route exactly as before, and a net between two faces of a
  wide block is found round it. `maxDetour` bounds how much longer than the Manhattan distance
  between the ends the route may be (default twice the distance, at least 96 pitches; 0 keeps to
  the first window, as the autofix and the composer's port pins do); a route that went round
  carries `detourNm` and says so, and none within the bound fails saying the bound and what to do.
  With `taper`, the plain and tapered searches both run in the first window before either goes round.
  It does not go round when an end is closed in (A* from the start, then a flood from the end, never
  reaches the window's edge: it says so at once), and going round it leaves out every lattice point
  whose distances to the two ends sum past the bound (a closed-in end fails as fast as a direct
  search; a wall too long to pass, in about two thirds of the time it took before).
  A route the DRC refuses only for the process antenna (a long low-metal run reaching a gate before a
  diffusion or a foundry pin joins it; not a cumulative rule) is searched again with the flagged metal
  and those below it used only within 3 pitches of either end, with tracks every pitch there
  (`withAntennaJump`), so the long stretch runs a metal up and the message says so.
- `routeBus`, `routeDiffPair`, `mirrorRouteSegments` with `partnerNetOf` (symmetry).
- `addShielding`: side rails and a coaxial plate, dropping any part that would add a violation.
- `wireParasitics`: R and C for the HUD.

`core/layout-edit.ts` adds `copyShapes`/`pasteShapes`/`duplicateItems`, `mergeShapes`/`chopShapes`
and pin and label add/update/delete (the pin functions keep `ports`). `markNet` in
`core/layout-extract.ts` traces a net with its islands (opens) and shorts.
`placementContext` in `core/layout-hierarchy.ts` gives the parent's shapes around a placement,
which edit-in-place draws dimmed.

In the app, the store (`layout-store.ts`) keeps:
- `routeMode`, with the routing bar under the toolbar in `LayoutWorkspace.tsx`;
- `snap`, `drd`, `marked`, `selectable`, `usedOnly`, the layer presets and `clipboard`;
- `selectedPin`, which the Inspector edits.

Spacing to wide metal (`rules.wideSpacing`) is `spacingBetween` / `clearanceOf` in
`core/layout-types.ts`: the assisted router, the DRD halos, shields, the pad ring's wiring and the
array, duplicate and placement pitches use it, and `defaultRouteWidth` and the channel's tracks
stay at most a package's narrowest wide-wire width (`wideWireThreshold`), so plain routing never
needs the wider spacing. `spacingBetween(…, {parallelRun: true})` applies a rule with a `runLength`
only where the two run side by side past it, as the built-in DRC does: the pad ring's
`pinApproaches` and `checkRouteWires` use it, so a pin between risers at a 2 µm pitch gets out.

Keys 1–7 pick the package's metals bottom up. `commitRouteInMode` in `LayoutCanvas.tsx` commits
a drawn route in the current mode. Above 20 000 shapes the canvas draws the mask shapes with the
WebGL2 instanced renderer `layout-webgl.ts` under the Canvas2D overlay, and falls back to Canvas2D
for them when WebGL2 is missing (`window.latchworksLayoutRenderer()` says which one it uses).

Tests:
- `test/layout-router.test.ts` and `test/layout-ergonomics.test.ts`: DRC- and LVS-clean on
  every PDK.
- `app/test/routing.e2e.ts`: drives this in the UI.

Layout copilot (agents drive the layout engine with intent, verified at every step):
- `core/layout-autofix.ts` (pure, re-exported by `layout.ts`): `autofixLayoutDrc` repairs
  built-in DRC findings (off-grid, cut size, width, area, enclosure, notch, spacing,
  tap distance, antenna: a long run broken near either end or in the middle and the gap jumped on
  the next metal up) with local edits to routed and hand-drawn shapes, or metal added beside the
  device's own; device geometry (gates, channels, diffusion) is never edited. A fix is kept
  only when the DRC count strictly drops, no short or open appears and LVS does not get
  worse; the result lists every action and every skip with why and what to do. Foundry
  findings (`{rule, layer, bbox}`) are matched to the built-in finding at the same place.
- `core/layout-digest.ts` (pure): `describeLayoutDigest`, the compact layout summary for
  agents (floorplan, devices, ratsnest, constraints, DRC clusters, LVS, optional parasitics
  and EM/IR); `renderLayoutSvg` in `core/agent-svg.ts` crops (`viewportUm`, `focusBox`),
  numbers DRC markers and highlights nets.
- `rankLayoutVariants` in `core/agent-experiments.ts` ranks layout variants.
- MCP (`tools/mcp-tools-copilot.ts`): `get_layout_constraints`, `set_layout_constraints`,
  `patch_layout` (atomic multi-op layout transaction, rolled back on a failing op, an LVS
  regression or more DRC violations; an op given a field it neither reads nor lists in the tool's
  description (`OP_FIELDS`), such as `rot` on `set_placement`, fails naming the op that takes it,
  `applyOpChecked`; `route_open` with nothing open
  succeeds, a net the layout lacks fails), `inspect_layout_digest`, `layout_experiment`; the
  `layout-analog-block` prompt in `mcp-rpc.ts`; `generate_and_verify_layout` takes
  `floorplan`, `pinEdges`, `pexMode`, `includeLde`, `checkEmIr` and honours the cell's
  constraints. With `simulate`, it and `layout_experiment`'s compare judge a cell with no specs of
  its own by the first test bench with specs, and no layout of its own, that places it as drawn (no
  other parameters, no other view, after its view configuration: `specBenchOf` in `mcp-core.ts`): the
  bench simulated with that layout in it at the same `pexMode` (`benchSpecsWithLayout`, over the CLI's `postLayout`;
  `prePost.bench`, a variant's `specsFrom`), and when there is none they say so (`prePost.note`,
  `simulateNote`) instead of leaving the specs out.
- Tests: `test/layout-copilot.test.ts` (every PDK, the MCP workflow in-process).

Live spec budget (edit → live PEX → spec risk):
- `core/pex-budget.ts` (pure): `computeFastNetParasitics` (per-net R, C and coupling from geometry
  alone, the same numbers as `extractParasiticSubckt`'s lumped nets) and `updateFastNetParasitics`
  (recomputes only the nets an edit touched and the nets over or under it; device, diffusion or
  poly edits fall back to a full computation); `calibrateParasiticBudget` (finite differences on
  C, R and coupling of the critical nets through `scaleNetParasitics` in `core/pex.ts`, with each
  net's remaining fF / Ω budget, anchored to `schematicHashOf` and `specsHashOf`);
  `predictSpecRisk` (linear estimate, ok / tight / risk, top drivers, a HUD line for a wire being
  drawn); `checkParasiticMismatch` (diff pairs, symmetric devices, and a placed block's pairs under
  the parent's names, `matchedNetPairs` source `block`, also behind the block's own diff-pair rule
  on the same nets: total C and R, and coupling to a net the
  symmetry maps onto itself, `selfMirroredNets`, so a clock wire by one output only is flagged;
  MCP `generate_and_verify_layout` lists them as `pex.unbalanced`, no simulation; a pair one side
  of which a loop probe joins to another net, a unity-gain buffer's input pair, is two different nets
  on the chip and is listed in `notCompared` instead, `joined` from `probeJoinedNets` in
  `core/chip-parts.ts`, in the tool and the app's strip);
  `estimateSupplyRisk` (IR drop / EM from cached operating-point currents).
- App: the layout worker also answers `fast-pex` (`runInWorker`; it keeps the incremental state
  per cell); `app/src/model/pex-budget-store.ts` schedules it on layout edits, holds calibrations,
  Auto-verify (SPICE after 1.5 s still, a job in `jobs-store.ts`) and the HUD's preview warnings;
  `app/src/screens/SpecBudgetBar.tsx` is the strip under the routing bar (shown only with a
  calibration, matched nets, or "Show strip" in the PEX drawer); `SpecBudgetSection` in
  `PexTools.tsx` is the per-net budget table.
- Tests: `test/pex-budget.test.ts` (every PDK; analytic spec models with exact derivatives).

Visual layout diffs: `core/layout-diff.ts` (pure, re-exported by `layout.ts`) compares two
layouts of a cell on three levels. `diffLayouts(before, after, opts)` gives the semantic diff
(devices by id: added, removed, moved with its vector, turned or mirrored, resized, overrides,
rewired; placed sub-cells; pins, labels and layout constraints; nets whose wiring changed per
layer), the exact per-layer XOR of the flattened geometry (`layoutXor`, dummy fill left out
unless `ignoreFill: false`) clustered into review hunks (`clusterDiffHunks`, gap max(2 µm, 20 λ)),
and the scorecard: built-in DRC fixed/introduced, LVS verdicts and regression, constraints,
PEX ΔC/ΔR per net, IR-drop/EM (with `deviceCurrents`) and size. `renderLayoutDiffSvg` draws it
standalone (unchanged dimmed, added green, removed red, move arrows, hunks, scorecard line);
`layoutDiffJson` is the JSON form. In the app, `app/src/ui/LayoutCompare.tsx` is the viewer
(overlay/XOR, side by side with a shared view and cursor, swipe; layer and fill filters; hunks,
devices and nets; accept/reject and "Pin comment here" in proposal review). Compare shows it
under a Schematic | Layout toggle when either version has a layout (Layout first when opened
from the Layout workspace or from the proposal); the review dock's Proposals tab shows each
changed layout's summary (`app/src/model/layout-review.ts`) and "Inspect layout diff". The CLI's
`diff-layout` exits 1 when the change adds DRC violations, worsens LVS or breaks a constraint.
Tests: `test/layout-diff.test.ts` (every PDK, the CLI).

RF layout (pure, in `core/`):
- 45° geometry: a `LayoutRect` may carry `points` (an octilinear outline; its box is the bounding
  box). `core/layout-octo.ts` makes wire outlines on the grid (`octOutline`); `addPolygonShape` and
  `addOctagonalPath` in `layout-edit.ts` draw them. Flatten, instance and placement transforms,
  copy/paste, GDS/OASIS export and import keep the points. The built-in DRC, extraction, PEX and
  density see a polygon through `rectilinearView` (inscribed slabs half the layer's least width
  tall, ids `<id>~k`, so a 45° wire's slabs overlap); the built-in DRC measures a slanted polygon's
  width and notches on its outline (perpendicular to a 45° edge) and its spacing between outlines
  (`core/layout-drc-poly.ts`; a gap whose end lies inside another shape of the layer, or whose middle
  one fills, is not a gap), so a 45° wire at the least width is clean (`test/layout-drc-slanted.test.ts`).
  `octOutline` rounds a 45° edge's offset outward (`octShift`), so the wire is never narrower than
  drawn. The canvas draws polygons with Canvas2D even when WebGL draws the rectangles.
- PCells in `core/layout-rf.ts` (re-exported by `layout.ts`): `spiralInductorCell` (single or
  symmetric with a centre tap, PGS tied to the guard ring when both are on, a Mohan estimate whose
  Q and SRF include the substrate, the shield and the inter-turn and underpass C), `transformerBalunCell`
  (interleaved or stacked; its readout, Lp, Ls, |k| and each winding's R, is the drawn windings'
  own `extractRfParasitics` at 10 MHz, `transformerFromDrawing`; without a given inner diameter the
  centre opens until the windings and, stacked, the four ports fit, with a note; each underpass's
  via keeps the spacing to the 45° sides beside it, its own turns' or the other winding's, and lands
  on the last side even with many turns), `cpwLineCell` (CPW with a via fence, or microstrip; ε_eff of the oxide over
  the silicon and the silicon's loss), `momCapCell`. Each
  carries a GUARD keep-out (`role: "keepout"`), which blocks fill on every layer. RF transistors can
  have their gate contacted at both ends (`doubleGateContact`: a layout constraint, a generator option).
- `core/pad-ring-rf.ts` (re-exported by `pad-ring.ts`): `generateRfProbeFrame` puts GSG/GSGSG
  probe pads, a ground ring and 45° launches around a core on every PDK (`LayoutCell.rfProbe`).
- Stackup: `layout.stackup` in each `pdk.json` (substrate, oxide, metal heights, thicknesses,
  conductivities), read by `core/rf-stackup.ts` (also the skin effect of a rectangular conductor,
  solved on its cross-section's filaments as FastHenry does, and the C_ox + (R_sub ∥ C_sub) shunt).
- `core/pex-rf.ts` `extractRfParasitics`: Grover self and mutual inductance along each pin-to-pin
  path (parallel segments at the geometric mean distance of their two cross-sections,
  `rectangleGmd`, which a stacked transformer's coupling needs; Neumann's integral for segments at an angle), K couplings, skin effect, each wire's shunt
  as C_ox in series with R_sub ∥ C_sub (C_ox alone when the stackup gives no resistivity), a
  shield's C, inter-turn and underpass C lumped by energy, and closed grounded loops (guard rings)
  as shorted turns coupled to the coil, written as an RLCK subcircuit; `network`,
  `rfNetworkImpedance` and `rfImpedanceSweep` give Z, Q(f) and the SRF of the same network.
- `core/em-extract.ts` `buildEmJob`: openEMS, Palace (`config.json` with every metal and via a
  `Boundaries.Conductivity` surface of its conductivity and thickness, `geometry.json`, Gmsh
  `mesh.py`) and FastHenry (`.inp`, with guard rings as closed loops and the PEX's substrate network
  and pin capacitances carried into the report) decks. A port to ground returns to the nearest
  on-chip ground (`groundNet`, a ground pin's net, a guard ring) by a short bridge, or to a contact
  at the silicon surface with a note, never through the wafer (a vertical port ends on the bottom of its
  pin's own stack of metals and vias, `stackBottom`, so it never runs through them); each port keeps its own `z0`
  (`zToS` / `sToZ` take one per port). `parseFastHenryZ` reads `Zc.mat` as S-parameters.
  `emTouchstoneToCellModel` turns a result into a SPICE model and an `sparam` part. With no on-chip ground
  and no ports given, openEMS and Palace drive each conductor between its ends as FastHenry does
  (`pinPairPorts`; a port to a contact on the silicon would see kilohms of spreading resistance), and
  openEMS reads such a port back as the network between the pins, each referred to ground
  (`terminalAdmittance`). Palace's deck cuts each conductor out of the mesh and gives its skin the
  conductor's own DC conductance (`Thickness` A·t/(2A + P·t) for a metal, A/P for a via, with
  `External`, which Palace 0.12 reads as twice the thickness); mesh.py keeps a port sheet's pieces
  outside the conductors (`in_conductor`). `test/palace-engine.test.ts` (in `npm run test:engine`)
  meshes SKY130's spiral with Gmsh and solves it with Palace: L within 8 % and R at 1 GHz within 5 % of
  Grover's (−3 % and +1 % on Palace 0.12); skipped without Palace (LATCHWORKS_PALACE, else PATH;
  LATCHWORKS_PALACE_NP) and Gmsh's Python (LATCHWORKS_GMSH_PYTHON, else python3) unless
  `LATCHWORKS_PALACE_REQUIRED=1`. Palace has no prebuilt binary (Spack builds it), so no workflow
  installs it.
- openEMS (`core/em-openems.ts`, pure): CSXCAD XML openEMS runs itself, no Python
  (`openEmsDeckXml`: metals as `LinPoly` extrusions with their thickness meshed, lumped ports as
  openEMS's Python `AddLumpedPort` builds them, `smoothMeshLines` graded ≤ 1.5×), one
  `<cell>_p<k>.xml` per excited port, each leaving `e<k>_port_ut<j>` / `e<k>_port_it<j>` probes;
  `openEmsSParameters` takes their DFT to waves and S (openEMS's own `calcPort` conventions). The
  `_openems.py` script stays beside the XML. `tools/addons/openems-smoke.ts` is the 50 Ω microstrip
  thru every openEMS build must pass (`test/em-openems-engine.test.ts`, |S11| < 0.1, |S21| > 0.95,
  passive, reciprocal; skipped without openEMS unless `LATCHWORKS_OPENEMS_REQUIRED=1`).
- EM jobs, modelled on SignoffJob: `core/em-job.ts` (pure) gives the FastHenry job (files, `steps`,
  `outputs: ["Zc.mat"]`, `terminals`, `substrateCFf`) and the openEMS job (a step per port, the
  probe files as outputs, `points`); Palace jobs are `runnable: false`)
  and `readEmRun` (never throws: `ok`, `missing`, `failed`, `cancelled`, `manual`, each with a fix):
  FastHenry's floating series impedance (`parseFastHenryImpedance`) becomes a ground-referenced
  network between the pins with half of each branch's substrate C per pin, then L(f), R(f), Q(f),
  the single-ended self-resonance (pin driven, the next grounded, the others open), passivity, a
  Touchstone file and the sparam model (fitted at the fewest poles per decade within 2 %); openEMS's
  probes become S (passive within 1 %), each port's Z (L, R, Q, the resonance) and the same file and
  model (`<cell>_openems.s<N>p`). A backend
  only runs it: `runEmJob` in `core/physical-tools.ts` (CLI, dev backend; a cancel kills the process
  group) and `app/src-tauri/src/em.rs` (`run_em_job`, `detect_em_tools`, sharing the sign-off
  cancel registry). FastHenry is found as `LATCHWORKS_FASTHENRY`, else the bundled
  `fasthenry/tool.json` beside the sign-off tools (an optional archive: `OPTIONAL_BUNDLED_TOOLS`),
  else PATH; openEMS as `LATCHWORKS_OPENEMS`, else its add-on, else PATH. `cli em --solver fasthenry|openems` runs it when found and
  otherwise writes the deck (`--export-only` always does; `LATCHWORKS_EM_REQUIRED=1` makes a
  missing solver exit 2). In the app the PEX drawer's EM section runs it as a job, shows the
  report and inserts the S-parameter block in one step. FastHenry 3.0.1 is built by
  `tools/signoff-tools/build-fasthenry.sh` (the `fasthenry` part of `signoff-tools.yml`, released
  as `signoff-tools-v2`; `npm run setup` installs it only when the lock pins it, so v1 keeps
  working: set `SIGNOFF_TOOLS_RELEASE` in `core/signoff-tools.ts` to `signoff-tools-v2` and run
  `node tools/setup.ts --update-lock`). Tests: `test/em-job.test.ts` (Zc.mat captured from real
  FastHenry in `test/fixtures/em`, a stand-in program, the CLI) and
  `test/em-correlation-engine.test.ts` (every PDK's spiral against Grover: L ±8 %, DC R ±3 %, R at
  5 GHz ±15 %, passive, the model in ngspice; each PDK's interleaved and stacked transformer readout
  against FastHenry's impedance matrix: L and R ±5 %, k ±0.04; skipped without FastHenry unless
  `LATCHWORKS_EM_REQUIRED=1`).

- Physical EM models: `calibrateRfToFastHenry` (core/em-job.ts) fits each branch of the RLCK
  extraction to a FastHenry run (`branchValues` on `extractRfParasitics`: an RL ladder from
  `fitSkinLadder`, non-negative least squares over the sweep, with the eddy loops in place; DC R
  from the deck's own segments, `fastHenryDeckDc`), keeping the shunts and the inter-turn C. Made of
  R, L, C and K, it is passive, exact at DC and noisy like the coil; the S-parameter fit is
  noiseless (its port realisation uses noiseless self-controlled G elements), so the checks warn
  (`sparam-noiseless`) when a noise analysis runs through an `sparam` block. `rfModelIntoProject`
  (core/rf-cell.ts) puts a physical model into a schematic as an imported subcircuit
  (`Project.libraries`) and an `extsubckt` block; `emModelIntoCell` the S-parameter block.
- Agents and scripts: `buildRfCell` and `rfRequestFromArgs` (core/rf-cell.ts) behind MCP `rf_layout`
  (device or probe_frame, into the session layout or saved) and `em_extract` (rlc, fasthenry,
  openems, palace; `insertInto`, `model`, `connections`) in `tools/mcp-tools-rf.ts`, and the CLI's
  `rf` and `em --insert` (without `--connect` it says which of the block's pins are left to wire). `insertInto` refuses, before changing anything, a connection to a pin the
  model lacks, except the layout's ground side wired to ground (a guard ring's `gnd`: dropped with a
  warning, since the model's shunts return to node 0 inside it). The model's block has no layout of its
  own: the generator leaves it out with a note (place the coil's cell by hand, which the built-in LVS
  reads as a wire, or use the package's inductor device where it has one, IHP's `inductor2` and
  `inductor3`). Tests: `test/rf-dogfood.test.ts`, `test/rf-dogfood-engine.test.ts`,
  `test/dogfood-ihp-lc-vco.test.ts` and `-engine.test.ts`.

UI: `app/src/ui/RfLayoutDialog.tsx` (Layout → RF → RF Device, with a live L/Q/k/Z0/C readout;
`insertRfCell` in `layout-store.ts`, one undo step), the RF Probe Frame form in `PadRing.tsx`, and
`app/src/screens/RfEmSection.tsx` in the PEX drawer. Tests: `test/rf-phase3.test.ts` (every PDK;
the RLCK model in ngspice when installed; the CLI).

Panel toggles: `app/src/ui/PanelToggles.tsx` is the one global way to show and hide the open
workspace's left, bottom and right panels: three icons beside the ribbon's command search (the
pane filled while shown; hidden below 700 px) and Ctrl+B, Ctrl+J and Ctrl+Shift+B (schematic:
Browser, Results, Properties; layout: Layers, Tcl console, the Inspect/Verify/PEX/Export panel;
`leftOpen`, `consoleOpen`, `drawerOpen` in `layout-store.ts`; digital: Files, Results, Layout). The
logic is `app/src/ui/panel-toggle.ts`.
Each panel keeps only its own close control (×, the results chevron); Q still opens Properties
and Inspect. Command search also matches a command's `hint`.

Names and sizes on a schematic: `placeLabels` in `core/model/label-place.ts` (pure) puts each part's
name and size beside it, or further out, above, below or on its other side when a symbol, a wire, a
net label (as wide as its text: `labelInputs`) or another name is there; the canvas and the SVG an
agent sees (`renderSchematicSvg` in `core/agent-svg.ts`) place them alike. An agent's `connections` on
a part that is itself the name of that net (a supply symbol on vdd, a pin called out) draw no stub and
second tag (`attachPin` in `core/agent-ops.ts`).

Placing a cell by dragging: a cell's row in the Browser drags onto the schematic sheet and drops
as a block where it is let go (`app/src/canvas/schematic-drop.ts`: `pressCellRow` follows the pointer
itself, since the desktop window's file drop handler takes HTML drag and drop on Windows; the canvas
registers with `registerCellDropTarget` and shows the place tool's ghost; `cellDropProblem` refuses a
cell with no pins or one that contains the open schematic, with a toast; Escape cancels). Its
right-click menu also has Place in the open schematic and Place in a new schematic. Test:
`app/test/cell-drag.e2e.ts`.

Docking: each workspace's panels (schematic, layout, digital) sit in a tree of splits and tab
groups (`app/src/ui/dock/`: `dock-model.ts` pure, with `movePanel`, `dockAtRootEdge`,
`projectDock`, `serializeDock` / `deserializeDock`; `dock-panels.ts` the panels and default
layouts; `dock-store.ts`; `DockLayout.tsx` the renderer, panels portalled into persistent hosts so
they keep their state when moved). Drag a tab onto another group's centre or edge, or a workspace
edge, or out of the window (or its pop-out banner) to pop it out; closing that window re-docks it.
A hidden panel (the toggles above) keeps its place. The layout is saved per workspace in
`localStorage` (`latchworks.dock.v1.<workspace>`); View → Panels → Reset layout (`reset-layout`)
restores the default and re-docks popped-out panels. Tests: `app/test/dock-model.test.ts`.

Project tabs: several projects open in one window (`app/src/store/project-tabs.ts`, the controller
over an adapter; `project-session.ts` what a session holds, taken out as a snapshot while another
tab is shown; `project-tabs-window.ts` the window's own). Opening an open folder shows its tab;
switching ends a live session and stops a running simulation. `ProjectTabBar.tsx` is the strip
above the title row: drag to reorder, pull a tab down out of the strip (or out of the window) to
open it in a peer window at the drop point (`openProjectWindow` in `bridge.ts`: the desktop
`open_project_window`, labels `project-<n>`, `index.html?project=<folder>` read by
`openLaunchProject`; `window.open` in a browser). Windows announce their projects on
`window-bus.ts` (BroadcastChannel, Tauri events) for Move to window. Each pop-out belongs to the
window that opened it (`POPOUT_PARENTS` in `main.rs`) and closes with it alone; only `main`'s
bounds are saved. Tests: `app/test/project-tabs.test.ts`, `cargo test` (`project_window_url`,
`popouts_of`).

Composition matrix: `test/composition-matrix-engine.test.ts` (in `npm run test:engine`) runs every
laid-out device of every package in a circuit built for its pins' roles through the generator, lumped
and distributed extraction and ngspice's op, AC, noise and transient, holding each figure after layout
near the schematic's (a passive's bench sized to its own value, `passiveValue` / `inductorOffer`, so a
wrong R, C or L moves its figures); and a five-transistor OTA with a symmetry constraint on every floorplan in every
wrapper its package offers (pad ring, harness), regenerated on the next floorplan in place (`rewrapCore`),
its digest read, built-in DRC and LVS clean at each step (and the symmetry constraint after the
rewrap) and the foundry decks once per wrapper, which must report something (skipped without the tools unless `LATCHWORKS_SIGNOFF_REQUIRED=1`; `LATCHWORKS_SKIP_SIGNOFF`,
`LATCHWORKS_PDKS`, `LATCHWORKS_DEVICES` narrow it, `LATCHWORKS_MATRIX_VERBOSE` prints the figures).
`tools/correlation.ts` holds the built-in DRC, LVS and PEX to Magic, KLayout and Netgen on the
starters, injected faults and the compositions the starters do not reach (`compositions`: two placed
inverter blocks with faults, an OTA on the symmetric floorplan, a MIM capacitor on a wide net, the OTA
in a pad ring and in a harness; `--circuits` picks some); `laidOutCircuit` (`core/correlation.ts`)
keeps a chip's or harness's core devices and its placed blocks. A difference that stays is listed in
`KNOWN_DIFFERENCES` with why (Magic counting a SKY130 MIM's top plate strap over its bottom plate).

Lint corpus: `test/lint-corpus-engine.test.ts` (in `npm run test:engine`) holds the checks, the analog
lint and the motif detector to every starter template, a five-transistor OTA in unity gain and a
clocked inverter on every PDK: no check or lint warning on any of them (an ideal part inside the cell
aside), the motifs each is built of and none it is not (`TEMPLATE_MOTIFS`, `NOT_MOTIFS`); and to
one-fault variants, each of which must raise the rule it breaks (a mismatched pair, a mirror of two
lengths, an NMOS bulk off ground, an NMOS bulk on the supply, an input too low for the tail's
headroom, a floating gate, an input below ground, an overdriven gate in a transient). A starter that the lint flags is fixed in the template, not waived: the LC VCO is a
complementary pair so its tank swings between the rails. The motif detector (`detectAnalogMotifs`
in `core/agent-motifs.ts`; `test/analog-motifs.test.ts`) reads a current probe as a wire, passives
in series on a net nothing else touches as one branch (a Miller capacitor with its nulling
resistor; a package passive by its two terminals, not its substrate), an NMOS-PMOS cross pair only when neither device is in a pair of its own kind, a passive
across a cross-coupled pair as its load rather than feedback, and a device with its gate on its own
drain as half of a pair (a unity-gain buffer's inverting input) unless it is a mirror's diode (a
copy on its gate and source), and two diodes on one node as no pair, as the lint's `diffpair-size` does.

## Review tools, run history, testbenches, E2EE live sessions

Pure logic in `app/src/model/` (`run-history.ts`, `comments.ts`, `jobs.ts`, `testbenches.ts`),
stores beside it (`app/src/run-history-store.ts`, `app/src/jobs-store.ts`), UI in
`app/src/ui/RunHistory.tsx` and `app/src/ui/ReviewDock.tsx`. The run history of a saved project
is kept in `.latchworks/runs/` (`index.json` and a gzipped `core/wire.ts` frame per waveform run,
`RUN_STORE` in `run-history.ts`), written by `listRunFiles`/`readRunFile`/`writeRunFile` of the
backends (`app/src-tauri/src/runs.rs`, `tools/dev-backend.ts`). `.latchworks/` is local working
data: the first write into it (a run or a version) adds a `.latchworks/.gitignore` of `*`
(`ignore_local_data` in `versions.rs`). Comments are a top-level map of
the shared document (`collab/shared.ts`) and `comments` in `project.json`. Review mode
(`collab/review.ts`) puts a staging copy of the document between the window and agents on
this computer (`AgentHub.setDoc`) and holds folder changes; Compare shows the proposal.
A cell's file and the shared document hold every testbench in a fixed order and no active
one (`savedCell` / `viewCell`); `SharedProject.remember` keeps each person's choice.
Live sessions default to end-to-end encryption (`app/src/collab/crypto.ts`,
`app/src/collab/connection.ts`): HKDF-SHA256 derives an `authKey` (for `hello.key`) and an
AES-256-GCM `encKey` from the URL fragment key, so `relay/relay.js` stores and relays opaque
encrypted sync/awareness frames without reading Yjs state (`relay/test/relay.test.js`,
`app/test/collab-e2ee-session.test.ts`); plaintext mode (`e2ee: false`) remains supported
for legacy/MCP peers.
Review mode holds relay agents too (`app/src/collab/review-session.ts`, pure, plain Yjs): the shared
document carries `reviewHolders` (person key → name; on while any person holds it, `setReviewHold`;
letting go drops absent holders), `reviewProposals` (written only by the agent: `ProposalRecord` with
the Yjs update against the shared document and its `fieldChanges`), `reviewDecisions` (written only
by windows) and `reviewApproved` (client → clock a person accepted, `approveUpdate`). `AgentReview`
(MCP `--session`, `Live.review`) edits a fork while review is on or a proposal of its waits,
republishes after each write, and reports decisions in tool replies (`reviewNote`, `reviewNotices`
in `mcp-rpc.ts`). Windows list them as `useCollab.remote` (`previewProposal`: own summary,
`overlaps`, `problem`) beside the local proposal; `acceptProposal` (approval, then the update under
the window's origin, one undo step, then the decision, in three transactions so Yjs keeps the
window's client id; refused when changed since shown, missing dependencies or touching the review
roots) and `rejectProposal`. `agentWrites` flags new design content from a client whose presence
says `agent: true` and that no approval covers (`useCollab.direct`, `review.undoDirect` /
`keepDirect`); deletions alone are not attributable, and a peer with the room key can pose as a
person. `ReviewGate.accept` approves too, and agents on this computer are held while the session
reviews. Tests: `app/test/review-relay.test.ts` (in-memory, a relay end-to-end encrypted and
plaintext, `session.ts`, the MCP server).
Browser tests: `app/test/runs.e2e.ts`, `app/test/review.e2e.ts` (comments, jobs, review mode
with the real MCP server), the testbench step of `app/test/multiplayer.e2e.ts`.

GDS import is `core/gds-import.ts` (layer report, polygons and paths as rectangles, taps
and label pins recovered, DRC); `app/src/ui/GdsImport.tsx` is the dialog,
`app/test/gds-import.e2e.ts` its browser test. A layer the package does not map is kept as drawn
(`LayoutCell.extraGds`, `keepUnmapped` in `gdsToLayout`) and written back unchanged; only its texts
are lost (the CLI's exit code counts those), except a device's recognition text the package names
(`deviceTextAt`: kept with the shape as an `extraGds` text, or made again from a spiral inductor). The
package's own cells come back as its cells (`packageCellFor`: a foundry cell by its structure name, a
bond pad or seal ring the package draws by name and exact geometry; `GdsImport.packageCells`, counted
in the summary), so a pad ring reads back as its ring and a bipolar as its device (untagged copies of
one foundry device in parallel are one device with `m`, `OpaqueInstance.untagged`; a two-gate varactor
by its markers, grouped per well). An N+ tap in an N-well is a tie even under poly (a varactor's well
contact). The export writes what it makes beyond the drawn shapes (derived masks, kept layers,
markers, an inductor's ports and texts) once and never over a drawn box or label, so a layout read
back writes the same file again. A poly resistor is found from its markers
(`markResistorBodies` cuts the poly at the package's `around: "body"` marker and adds the RES marker;
extraction names the device whose own marker layers all cover the body, `markedResistor`), labels keep
their case (the built-in LVS and the composer match names case-blind: `VDD` is the schematic's `vdd`,
`caseBlindNets`), and gate poly drawn as abutting rectangles is one gate. `writeGds` writes a
structure's texts before its shapes (Magic reads a text that follows a pin boundary as that pin's
port). The built-in LVS reads a raw `.subckt` made only of package devices (a standard cell's SPICE)
device by device (`rawDeviceSubckts`, `rawBlockDevices`), so the PEX keeps each transistor's model
(an hvt PMOS) and drops the block (`PexResult.cells`). Extraction never gives an unlabelled net a
label's name (`net1` of a schematic). xschem import (`importXschem` in `core/model/xschem.ts`, CLI
`import-xschem`, MCP `import_xschem`): xschem's nets as drawn, the package's symbols and variants, standard cells as
imported subcircuits, a `vss` that xschem keeps apart from ground renamed or, as a port, a ground
pin of its own, and an instance's `spice_sym_def` (inline, or a file it includes, read from beside
the schematics) as a view of the cell that instance runs (`symDefView`; a Magic netlist is an
extracted view). A bench's `.control` block brings its `op`, `ac`, `dc` (one or two sweeps) and
`noise` lines in as the cell's analyses (the AC input the source carrying an AC value). xschem's own
symbols carry the ideal parts both ways (`exportXschem` / `importXschem`): a current probe is
`ammeter.sym` (`V<name>`, read back as the probe `<name>`), controlled sources `vcvs`/`vccs` and
`ccvs`/`cccs` (with the 0 V sense source as an ammeter, joined back onto cp and cn; a second source naming the same ammeter is warned and left open, since ours carries its sense source inside), a behavioural
source `bsource`, a switch `switch_ngspice` with its `.model … sw` in a code block of the schematic,
a coupling `k.sym`, and an op-amp its single-pole macro (G, R, C, then E or a tanh B when clamped, in
a row below the drawing). Every name starts with its element's letter (`xsName`). What xschem has no
symbol for (an RF port, a transmission line, a balun, an S-parameter or Verilog block, an imported
subcircuit, a device the package maps to none) is left out and said (`xschemSkipped`, `xschemLeftOut`:
the CLI's `note:` lines and `notes`, MCP `export_design`'s `notExported`, the app's toast). Devices
drawn with one symbol (SKY130's two PNPs) are told apart by their template's literal attributes
(`model=…`), and a parameter the template writes at a scale (`w={w}e-6`) is read back at it. A pin our
symbol draws elsewhere than xschem's gets a stub from xschem's point only when something is there (a
drawn wire, a label, a supply or pin mark, another part's pin); a lone wire ending there that runs
over our pin is cut back to it, so no wire ends in mid-air. Tests: `test/import-dogfood.test.ts`, and
`test/dogfood-sky130-xschem-ota-engine.test.ts` (in `npm run test:engine`: an xschem OTA and bench
through MCP, its AC specs, the layout judged by the bench, two floorplans compared, nets ranked).

Round trips: `test/round-trip-matrix.test.ts` holds what goes out and comes back to being what went
out: a project with every field filled (`test/project-fixture.ts`, shared with the field matrix) and
every template through every store (project files, the CLI's folder, the shared document, a peer's
copy); every template's layout, an inverter in each wrapper and IHP's inductors through GDSII and
OASIS (the same file written again, no text lost, the same DRC and LVS, the package's cells read as
its own); a device moved and back, turned four times, mirrored twice; each wrapper taken off and put
back (`rewrapCore`); every template migrated to each other PDK and back (the same nets unless a step
warned, its analyses and specs unless it came back on another supply, which is said); every template
through xschem and back; and Tcl scripts that edit nothing.

Contracts: `test/mcp-contract-fuzz.test.ts` calls every MCP tool with arguments built from its schema
(names from the project: cells, parts, nets, specs, devices, layers) and slipped in seeded ways (a
wrong type, a required argument left out, an unknown key, a bad enum, an absurd number, a long list),
and every CLI command with an unknown flag, a value left off or a stray word. Every reply must be a
result or a refusal that says what to do: no TypeError or RangeError behind it, no `undefined`, `NaN`
or `[object Object]` in what the agent reads, a refused call changing nothing, nothing written outside
the project, and the CLI's exit codes 0, 1 (with a report) or 2 (with a reason, the folder unchanged).
`LATCHWORKS_FUZZ_SEED`, `LATCHWORKS_FUZZ_CALLS`, `LATCHWORKS_FUZZ_TOOLS` (tool names, `cli:<command>`)
and `LATCHWORKS_FUZZ_VERBOSE` steer it; a failure prints the seed and the call to replay. A
successful `patch_schematic`, `set_specs` or `set_analyses` call is also held to what it asked for
(`intentProblems`: the part, net, value, spec field or analysis setting is what was stored).
`test/mcp-stateful-fuzz.test.ts` runs seeded sequences of those tools on every PDK (parts, values,
nets, renames, variables, analyses, `.ic`, specs in each signal form; bad calls and server restarts
mixed in) against a plain model of what the steps asked for, read back from the folder after each
step (`LATCHWORKS_FUZZ_SEEDS`, `LATCHWORKS_FUZZ_STEPS`). `rename_net` renames the net wherever it is
read as one, in every testbench of the cell (`renameSignalNet` in `core/wavemath.ts`: a plain signal,
inside `v(…)`, a bare name of an '=' expression, the signal of an `expr`'s signal call (`SIGNAL_CALLS`);
the analysis settings that name nets), by its name as written (`x1.mid` and `v1#branch` are not the
nets `x1_mid` and `v1_branch`), and never a curve (`isCurveName`, which `traceVariable` and the
waveform evaluator's dependencies share), a constant inside an expression, a source or a spec
(`SOURCE_SIGNAL_KINDS`, `SOURCE_REFERENCE_KINDS`, held to the spec kinds in
`test/spec-kind-matrix.test.ts`). A load-pull grid is refused by its size before it is drawn
(`loadPullProblems`: at most 400 points).
`test/cli-mcp-parity.test.ts` holds the CLI and the MCP server to the same work: every flag of every
command (`COMMAND_FLAGS`) is decided in its `PARITY` table, as the argument of the MCP tool that does
it, another tool's, a patch op's field, or why an agent has no need of it; a new flag fails it until
decided, and so does an argument the table names that the tool's schema lacks.

Chromium aborts page loads with `ERR_NETWORK_CHANGED` while network interfaces come and go
(for example Docker containers starting); run a browser test in its own network namespace
then: `unshare -rn sh -c 'ip link set lo up && node test/review.e2e.ts'`.

## Resistors and capacitors sized to a value

`core/passive-size.ts` (pure): `sizePassive(pdk, device, value, {w, aspect, maxL, m, maxSegments,
tolerancePct})` sizes a package resistor from its measured `noise.resistance` (R = (rsh·l + rc) /
(w − dw) / m, `pdkResistance`; a width with a fit of its own in `resistance.widths`, `resistanceAt`) or a capacitor from its measured `capacitance` (C = (a·w·l +
p·2(w + l) + c0)·m), keeping to `paramChoices`, `sizePairs`, withheld values and limits
(`core/device-offer.ts`), with m in parallel or segments in series when one instance cannot reach
the value; `defaultPassiveDevice` picks one when none is named (a resistor: the highest sheet
resistance that still takes 3 squares; a capacitor: the densest that holds still with bias).
`capacitance` is measured by `core/capacitance-measure.ts` (ngspice AC at 1 MHz, five sizes, m = 2,
a bias sweep; `node tools/measure-capacitance.ts --write`). Agent edits: `add_device` with `value`
(and `sizing`) and the `realize` op (an ideal `res`/`cap` replaced on the same nets at its place),
both reporting `sized`; `passiveDensity` feeds the properties panel and MCP `get_pdk_devices`.
Tests: `test/passive-sizing.test.ts`, `test/passive-sizing-engine.test.ts` (ngspice within 2 %,
the stored capacitance against a fresh run).

## Package inductors (spiral coils as devices)

A device of `kind: "inductor"` (pins `plus`, `minus`, `substrate`, optionally `centretap`; params
`w`, `s`, `d` µm and `nr`) with `layout.devices.<id>.spiral` is drawn, extracted, compared and
simulated as its coil (`core/layout-inductor.ts`, pure; IHP SG13G2's `inductor2` and the
centre-tapped `inductor3`, both from IHP's 2 µm wire):
- Layout: `inductorUnit` (the generator's passive branch) draws `spiralInductorCell` (symmetric,
  `centreTap: false`; one turn: leads `s` apart) leads up, under the `IND` marker, with a via stack
  to metal 2 at each lead and a substrate tie on `sub`. GDS export adds the marker's port boxes and
  texts (`inductorMaskShapes`: IHP's LA/LB on 27/2 and 27/25) and the device text (`inductor2` on
  TEXT) in the marker. Fill keeps out of `IND` (`core/fill.ts`). A device with a `centretap` pin
  (`isTapped`) is drawn with `centreTap` and, with the spiral's `portsInside`, as IHP's PCell draws
  `inductor3` (`spiralInductorCell` `portsInside`: even turns, the ports leaving the innermost turn on
  TopMetal1 under the others, the tap leaving the outermost on TopMetal2; port texts LA, LC, LB).
- Extraction: `findInductors` finds each marker, measures w, s, d, nr from the coil (`measureCoil`)
  and its ports where the leads cross the marker's edge (`inductorPortRoles`: three ports give a
  tapped device, the tap the port on the odd layer out); `withoutCoilMetal` cuts the coil out of the
  wiring (`extractLayout`), so the device stands between its leads. `ExtractedDevice.params`; the
  built-in LVS compares w, s, d within 5 % and nr exactly (`paramDiff`), plus/minus unordered, the
  centre tap by its net, and never pairs `inductor2` with `inductor3`.
  `extractParasiticSubckt` back-annotates the measured size.
- Model: `{spiral}` in the device's `spice` line is `inductorModel`: `extractRfParasitics` of the
  drawn coil (Grover L and K, skin ladder, inter-turn and underpass C, C_ox + R_sub ∥ C_sub to the
  `sub` pin), one `.subckt <name> p n sub` (`p n ct sub` with a tap) per size written by
  `buildNetlist` (`extraSubckts`).
  Passive, R, L, C and K only. `inductorOffer` (L, R, Q, self-resonance) feeds the properties
  panel and MCP `get_pdk_devices` (`inductor`).
- Decks: KLayout LVS reads it as an `L` element (`klayoutLvs.elements.inductor`; a line with a
  numeric net such as `0` is wrapped, as for capacitors) and compares w, s, d (its own 5 %); its
  port texts name the port nets too, so `job.portTexts` lets `parseKlayoutLvsReport` accept a
  "Port mismatch 'LA,a' vs. 'A'" whose only extra name is such a text. Netgen does not compare it
  (`uncompared`); its GDS has the coil cut (`exportGds` `cutCoils`, `job.coilsCut`), since Magic
  reads a coil as a wire joining LA and LB. Magic DRC's TM2.bR inside the marker is exempt
  (`markerExempt`, `job.exemptAreas`, findings marked `exempt`): IHP's KLayout deck checks it
  outside IND only (a device names another marker with `layer`: IHP's MIM capacitor exempts
  Magic's Slt.c inside `MIM`, as IHP's rule Slt.e1 does). IHP's TopVia2 spacing is 1.06 µm (TV2.b). The deck orders `inductor3`'s
  terminals by port x (LA, LC, LB), so its `lvs` line writes `{pin.la} {pin.lc} {pin.lb} {pin.sub}`.
Tests: `test/inductor-device.test.ts`, `test/inductor-engine.test.ts` (every IHP deck on one to
four turns, at 2 µm, centre-tapped and beside a transistor; other turns or diameter, or a centre
tap on the wrong net, failing KLayout LVS).

## Power-up tests and spec checks

`SimSettings.rampSupplies` (Transient → Supply ramp; MCP `set_analyses` `tran.rampSupplies`) powers a
transient up: every DC source (the automatic supplies, a supply source of the cell's own, bias and
load sources; not a pulse, sine or PWL, nor one carrying transient noise other than a supply, which
is refused) is written `dc V pwl(0 0 t V)` (`SourceInstance.ramp`, set in `toCircuit`; `sourceLine` in
`core/netlist.ts`), so the transient starts at 0 everywhere (no junction biased by a load source up
before the supply) and the operating point, DC, AC and noise keep the level, and a supply corner or
sweep moves both. A start-up test is that, not `uic`,
whose start is not physical (every node without an `.ic`, the supply too, starts at 0 V). A transient
whose `.ic` holds a net more than 0.1 V from the operating point while that net swings past three times
the highest supply plus 0.5 V (an LC tank's outputs, tied to its centre tap at DC, kicked to 15 V) warns
with each `.ic` against its operating point and says to set it within tens of mV (`icKickWarning` in
`app/src/model/run.ts`: `runPlannedHeadless` for the CLI and MCP, a toast and the log in the app). The lint
reports a transient SOA peak in the start of a `uic` run (its first 1 % of time, at least three
samples, however finely the simulator stepped there: `startEnd`) as a warning that says so, unless
the rest of the run overstresses on its own (`peak` in `core/analog-lint.ts`); a PWL on a supply net drawn by hand is a rail at its final
level. Each transient SOA finding on a MOS terminal pair (`soa-tran-vgs` … `vsb`) says how long the stress
lasts (`overFor`, from the end of a uic run's start): a peak under the error margin that stays over
the rating for less than 1 % of the run is a brief overshoot (info), as
Spectre's device checks take a duration; past the margin it counts however brief
(`test/lint-transient-soa.test.ts`). The lint finds self-biased loops and their start-up injectors before the saturation rule, so
the transistor driving an injector's gate (the start-up's switch, in triode by design) is info, and
neither it nor the injector counts as a mirror copy (`startupDevice`). A current source in triode at
the operating point only because the switch its current flows through is off there (a charge pump's)
is a note, not a warning (`offSwitchOf`). Gate oxide to the bulk (`vgb`, at the operating point and
in a transient) counts only while the channel is off: once the gate is beyond the operating point's
|Vth| + 0.2 V of the source or drain the inversion layer screens the bulk and the oxide stands VGS and
VGD, checked apart (`inverted` in `core/analog-lint.ts`; without a Vth every instant counts), so a
bootstrapped switch's gate a supply above its input is no error. A PMOS well on the device's own source
or drain is a separate well (`bulk-pmos-source`, info) either way round, and the checks accept it on an
inner node (a bootstrapped plate; on a pin they still ask for a power pin: `ownWell` in
`core/model/checks.ts`). An `expr` spec's `at(x, t)` takes t as a time or as arithmetic over the other
specs (`at(v(in), t_fall)`: a Schmitt trigger's threshold; `measureExpr` in `app/src/model/specs.ts`,
`test/dogfood-gf180-schmitt.test.ts`). A spec on an '=' signal takes the unit the waveform evaluator's algebra gives
it (`combineUnits` / `finalUnit` in `core/wavemath.ts`, each signal standing in with `variableUnit`):
sums of one unit keep it, V·A is W, V/A Ω, A/V S, a mix none, and the product of every number that
scales it (in any order or grouping) keeps the unit between 0.01 and 100 (a mean, `(v(a)+v(b))/2`;
`*1e3` converts to another unit and gives none), unless the spec gives a unit (`expressionSignalUnit` in
`app/src/model/specs.ts`; `test/spec-units.test.ts`, with properties over random expressions); a signal missing from the results names the curve meant when it differs only
by case or separators (`loopgain` for `loop_gain`), else lists a result's few curves (`resultHint`).
Current sources in triode with |VDS| under 1 % of VDSAT, two or more of them, are one lint finding
(rule `starved`: the circuit rests dead or latched, the nets at a rail and the devices cut off named)
instead of a resize each. Where each analysis starts is `analysisDefaults` in `core/model/analyses.ts`
(the output pin or `out` net, the input, the probe, the first DC source, the PDK's temperature sweep),
the one source for the app's settings dialog and MCP `set_analyses` (`test/analysis-defaults.test.ts`
compares them on every template of every PDK). AC and noise default to the first source that carries an
AC value (`defaultAcInput`), and the
check `ac-input-mixed` warns when the AC input carries none while other sources do (its unit stimulus
adds to theirs; an input no longer drawn is left to the missing-input check). The props each part kind
takes are one table, `PART_PROPS` in `core/agent-ops.ts`, read by one reader, `kindFields`, for both
`add_part`'s `props` and `set_params`' `params` (the MCP schema's descriptions are generated from it);
the props are read through a proxy, and one the kind never read is refused by both (`refuseUnread`:
`acPhase` or `phase` on a source, an AC phase being `ac: {mag, phase}`; a name one slip from a real one
suggested), as is a value that does not parse (a pulse's `rise: "quick"`, a PWL out of time order, a
`wave` of no known type), a kind not in the table, and a device parameter the PDK device lacks (by
`add_device` and `set_params` alike), except a finger count under another package's name (`nf`, `ng`,
`fingers`, `nfing`: `FINGER_KEYS` in `core/pdk.ts`), read as the device's own with a warning
(`fingerAlias` in `core/agent-ops.ts`). A width past the package's widest says the copies in parallel
that reach it (`widerInParallel` in `core/model/checks.ts`: w and m within their limits). A value given under two names is refused (`r` and `value`); a
port's load is `z0` + j·`x0` or `gamma`, setting one drops the other. `offChip` is taken where
`canBeOffChip` (`core/model/types.ts`, also the Properties panel's switch) allows it: any electrical
part but a PDK device and a mutual coupling, so a block (a testbench's driver, a package model) may be
off chip. Optimizer and sensitivity knobs are checked the same way (`checkKnob` in
`tools/mcp-tools-sim.ts`: a device's parameters, a block's cell variables, else `tunablePartKeys`).
A package resistor's or capacitor's `value` (as `add_device` took it) is a knob of both tools too:
its length at its present width and multiplier, which R and C follow affinely, the value's bounds and
start turned into lengths within l's limits, with a note (`passiveValueKnob`; none when a parameter
is an expression).
`test/part-props.test.ts` checks every prop of every kind through both ops, the refusals, and, watching
the part while the netlist builder and the checks run, that every field they read is settable;
`test/patch-fuzz.test.ts` runs random add/connect/rename/remove/set_params sequences (with bad ops
mixed in, refused whole) on every PDK against a model of each pin's net. The `starved` finding needs a
sign of the dead state (a node at a rail or a device cut off) and leaves out MOS capacitors.
The sensitivity sweep reuses the nominal run for a step its bound holds there (a minimum length), MCP
`analyze_sensitivity_and_noise` lists a spec with no value at the nominal point under `notMeasured`
with why instead of a tornado of nulls, and
the optimizer says it settled, with the simulations it had left, when its steps only came back to
points already simulated (a bound it is pressed against; `summarize` in `core/optimizer.ts`).
`measurementProblem` in `app/src/model/specs.ts` says why a spec cannot be measured (an unknown kind,
with the one meant: `pp` is `pkpk`; a kind its analysis does not give: `op` for a voltage at the
operating point); MCP `set_specs` refuses such a spec and changes nothing, and a run says the same.
A spec names a supply by its key (`core`), its results name or its net (`supply` alone: the drawing's
one supply, `sourceId`), and a net signal names a
source's current as drawn, `i(VL)` or `i(core)` (`sourceCurrentNames`: `i(vvl)` in the results). A
"Supply current" or power counts what a source delivers, so a load reads negative; when only the
sign fails, MCP `run_sim` gives the measurement a `note` (`sourceSignNote`), as it does a per-cent
measurement (duty, overshoot) whose limits read as fractions (`percentScaleNote`; `measurementNote` gives
either). A delay whose signal edge came only after more reference edges (a latch's output already
past mid-swing at the start has no edge at the first clock) is given with a note naming the edge to
measure from (`delayBetween`'s `later`, `Measured.note`, `RunResult.notes`: the spec table's
tooltip, `cli sim`, MCP `run_sim`'s `note`; over a matrix, `Summary.note`, the worst run's, else the
first run's that has one, in `cli verify` and MCP `run_specs_matrix`). A loop gain that is positive
feedback at DC (`stbMeasures`' `positiveAtDc`) reads 0° and 0 dB of margin at most, with a note: a
latch does that, and so does a loop stable when closed while a second loop inside it is not with
this one broken, such as an LDO's pass device sharing a supply wire with the mirror after layout
(`test/dogfood-gf180-ldo.test.ts`). Below 0 dB a loop of that polarity has latched at a rail (fed
back to the non-inverting input): its gain carries the note and its UGF and margin say so in place
of "no unity-gain crossing" (`test/dogfood-sky130-mirror-ota.test.ts` and `-engine.test.ts`, a
current-mirror OTA driven through MCP: gm/ID with a mirror copy built from its diode's finger,
`size_with_gmid` `wFinger`, `fingerSplit`'s unit). A matrix's typical value
is its typical run's, or with Monte Carlo the median of the runs there (each run is a sample). A
power-sweep spec (`rf_ip1db`, `rf_op1db`, `rf_pae`: `SWEEP_WIDE_KINDS`) reads a whole sweep, which the
matrix runs a step at a time: `cli verify`, MCP `run_specs_matrix` and the app's spec table keep those
runs' plots (`keepsSweepPlots`) and `sweepWideSpecs` measures it once per corner, temperature and
supply over its steps, on the condition's nominal step (else its first), and a run's pass reads only
the specs it has (the yield, the CSV and HTML reports). `test/spec-kind-matrix.test.ts` holds every spec kind,
each with every field it takes, to every consumer: `measurementProblem`, the text (`describe` names an
occurrence, `nth`), the CACE round trip (edges, `nth`, every analysis), a direction for the pre/post
comparison (`HIGHER_KINDS` / `LOWER_KINDS` in `core/pex.ts`), `observedNets`, migration and the matrix. Tests:
`test/dogfood-bandgap.test.ts`, `test/dogfood-bandgap-engine.test.ts` (a GF180MCU bandgap powering
up, and staying dead without its start-up device), `test/dogfood-beta-multiplier.test.ts` and
`test/dogfood-beta-multiplier-engine.test.ts` (a SKY130 beta multiplier powering up with its load
source, its mirrors matched with NMOS dummies through Magic's wire resistance), and
`test/dogfood-pwm-dac.test.ts` (a hardened PWM's XSPICE view as a cell, a duty-cycle spec given as a fraction),
`test/dogfood-sky130-bootstrap.test.ts` (a SKY130 bootstrapped sample-and-hold: the wells, the oxide
screened while on, the MCP argument shapes, the labels, the unit, sensitivity and the optimizer),
`test/dogfood-ihp-fd-ota.test.ts` (an IHP fully differential OTA: the starved finding, `add_part`'s props,
the AC input, the scaled unit and the hint), `test/dogfood-ihp-lc-vco.test.ts` and `-engine.test.ts`
(an IHP LC VCO on a drawn spiral's EM model: the finger alias, the parallel copies, `em_extract`'s pins,
density and fill on the coil, the `.ic` kick, the coil model's phase noise),
`test/dogfood-gf180-miller-ota.test.ts` and `-engine.test.ts` (a GF180MCU two-stage Miller OTA to Tiny
Tapeout's analog tile: the capacitor's value as a knob, its MIM top plate on the tile's Metal5, the
input pair across the loop probe, a loop-gain spec's description in CACE).

## Interactive tuning

`app/src/model/tuning.ts` (pure: the open cell's tunables (variables, device parameters, passive
values), slider ↔ value (linear, log, the package's lists and steps through `paramChoices` /
`pairedChoices` / `snapToParamStep`), `applyOverrides`, the debounce / latest-wins `tuneStep`),
`app/src/tuning-store.ts` (300 ms after the last change it runs `actions.simulate` and, when shown,
the spec table, cancelling a tuning run in flight; Apply is one `editProject`, Revert discards),
`app/src/model/sim-override.ts` (Simulate and `runAll` plan from the tuned project; a tuned spec
table is marked `tuned:` and not saved) and `app/src/ui/TunePanel.tsx` (dock panel `tune`;
Simulate → Tune, a device's Tune menu item, the variables table). The previous tuning run is drawn
ghosted (`Family.ghost`, `overlaySets(…, ghost)`). Tests: `app/test/tuning.test.ts`,
`app/test/tune.e2e.ts`.

## Logic and bus lanes in the result viewer

`core/wave-digital.ts` (pure) reads a trace as logic (`toLogic`: 1 above `threshold` ± `hysteresis`/2,
0 below, X inside the band, edges interpolated so an edge through the band is X while inside it),
decodes bits MSB first as a bus (`decodeBus`, `formatBusValue`: hex, unsigned, signed, binary on
BigInt, X where any bit is X) and infers bit order from names (`parseBusBit`, `orderBusBits`,
`busSiblings`, `busName`: `d[3]`, `d<3>`, `d_3`, `v(x1.d_3)`); the default threshold is half the
run's `v(vdd)` maximum, else the traces' own midpoint (`defaultLogicLevels`), the band a tenth of
that swing. `WaveViewState.digital` keeps per slot the signals shown as logic and the buses
(`app/src/ui/wave-digital-lanes.ts`: `withDigitalLanes` puts each in a lane of its own,
`Lane.digital`, where its signal or first bit was; `groupAsBus`, `setLogic`, `updateBus`,
`ungroupBus`), `wave-digital-draw.ts` draws them (`laneLayout`: 24 px rows, analog lanes share the
rest; hexagon bus segments, X on `--error`, the value at cursors and pointer), and `WaveDigital.tsx`
adds Ctrl/Shift+click row selection, the trace menu's Show as logic and Group as bus (the selection,
else the row's bus by name), the lane menu (radix, reverse bit order, bits and threshold, rename,
ungroup) and the table rows with the values at the cursors. A sweep or Monte Carlo result's digital
lane reads its first run. Tests: `test/wave-digital.test.ts`, `app/test/wave-digital-lanes.test.ts`,
`app/test/wave-digital.e2e.ts`.

## Load-pull and oscillator phase noise on any engine

`core/rf-loadpull.ts` (pure): `sim.loadPull` steps the load port's Γ_L over a polar grid or a
list (`loadPullGammas`), drawing each as R_L > 0 with a series L or C at f0 (`synthesizeLoad`,
`withLoadGamma`); `planRuns` makes one transient per point (sweep target `loadpull`, the family
value is the point's index), and `loadPullFromRuns` / `analyzeLoadPull` read Pout = ½|V|²·Re(1/Z_L)
from the steady-state tone, G_T, drain efficiency and PAE from the `supply_*` sources, the optimum
loads and the Pout / PAE contours. `core/device-noise.ts` (pure): `sim.pnoise` has `planRuns` call `injectPhaseNoise`, which
adds `trnoise` sources (times `scale`, taken off again) at the top level and inside every
subcircuit: each resistor's 4kT/R (a package resistor's R from its measured `noise`), each MOSFET's
white and 1/f drain noise and each bipolar's 2q·Ic, 2q·Ib and base 1/f noise; a package spiral inductor
becomes a block of its own model (`noisyCoil`: `inductorModel`'s R, L, C and K as a `<model>_pn`
subcircuit, one per size, whose resistors get their 4kT/R, so the coil's and the substrate's loss is
noise; `injection.inductors`). A SPICE block written as text of R, L, C and K only, with plain values
(an EM coil's RLCK model from `rfModelIntoProject`), is read as a block the same way (`rlckSubcircuit`),
its resistors given their 4kT/R and counted in `inductors`; any other text block stays noiseless and is
named in `skipped`. The device sources are B-sources that follow the
device's current through the cycle, through a sense source in series with its drain or collector,
read from the package's `noise` tables (`PdkDevice.noise`, with a MOSFET's oxide capacitance `cox` for the
induced gate noise, from Cgg in strong inversion; measured with ngspice `.noise` by
`core/noise-measure.ts` / `node tools/measure-noise.ts [pdk] --write`). The run's `injection`
lists what was modelled, what was assumed and what was left out, with the bandwidths. White sources run to `fmax`
(default 1 / (4 × step); a warning below 2·f0), and the 1/f sources use at most 2^20 samples.
Every trnoise is on a voltage source: a noise current (a resistor's 4kT/R, `extra`) is a unit
VCCS from one (`noiseCurrent`), since ngspice 47 stalls at the second noise step when current and
voltage sources both carry trnoise. A MOSFET's induced gate noise follows |Id|/(W·m) through a
low-pass of half a noise step (`pnia_` into `pnil_`), not the drain current at once, which stalls
ngspice once the gate sits on wiring resistance (after layout). A run that stalls on a node of the
injected noise says to lower the Noise scale (`friendlyError`): after layout, 1 at most.
`core/rf-phase-noise.ts` (pure): `transientPhaseNoise` reads the excess phase from the output
band-passed to f0 ± f0/2 (an analytic signal, so additive noise off the carrier does not fold;
`filter: false` uses the raw zero crossings), jitter from the raw crossings, and L(Δf) (Welch PSD), f_osc and
FoM; with none of the asked offsets in the spectrum (a short run) L is given at the decades it
spans, else its 1-2-5 steps, else its middle, with a warning. The run gets a plot named like Xyce's
HB noise, so the `hb_pnoise` spec and the Noise view read either. `app/src/model/rf-results.ts` shares the summaries with the CLI (`sim` prints and
returns `loadPull` / `phaseNoise`) and the MCP `simulate` tool; `app/src/ui/LoadPullView.tsx` draws
the Smith chart (model in `loadPullChart`, `wave-rf.ts`); the settings are in the Transient tab.
Tests: `test/rf-roadmap.test.ts`, and `test/rf-roadmap-engine.test.ts` (the MOSVAR C-V curve, the
IHP VCO, a through load-pull against 1 − |Γ|², the PA on every PDK, an ideal LC oscillator against
Leeson), `test/phase-noise.test.ts` and `test/phase-noise-engine.test.ts` (trnoise
calibration, injected MOS noise against ngspice `.noise` on every PDK, the LC tank with its
resistor at the top level, in a block and as a package resistor, an LC oscillator on IHP's spiral
inductor against kT·Re(Y)/(C²·A²·Δω²) from the coil's own loss (and on a drawn coil's RLCK model in
`test/dogfood-ihp-lc-vco-engine.test.ts`), a CMOS ring's thermal and 1/f
regions, the stored `noise` against a fresh measurement), `test/dogfood-sky130-ring-vco.test.ts`
and `-engine.test.ts` (the template ring after layout: its extraction a subcircuit, the noise
inside it, the run on ngspice).

## Harmonic balance and Tauri backend parity

Harmonic balance is offered when the cell's engine has `capabilities.harmonicBalance`
(Xyce; the bundled ngspice 47 has neither `.hb` nor `.pss`; VACASK 0.3.4 has `hb`/`pss` but
Latchworks does not drive them yet). What Xyce 7.9 has, from its source and regression decks:
driven `.HB f1 [f2 ...]` with `.options hbint numfreq=h1,h2 startupperiods tahb` (`hbMultiTone`),
oscillator HB through `hbosc=1 refnode="V(node)"` (`hbOscillator`: in the code and the nightly
regression, not in the Reference Guide, so the UI calls it experimental and requires the
reference net), and no `.HBNOISE`/`.PNOISE`/`.PSS`: phase noise is the ngspice transient path
(`core/rf-phase-noise.ts`), and an old `hb.noise` setting is a check that says so. Xyce refuses
`-r` with `.HB` or `.LIN`, so `xyceCommandArgs` / `xyce_args` leave it out there and the results
come from `circuit.cir.HB.FD.prn` / `.HB.TD.prn` (`xyceTextPlots`, read with paren-aware
`xyceHeaderColumns`; real tables in `test/fixtures/xyce`) into one-sided peak phasors
(fundamental, THD, IM3, OIP3, conversion gain). `test/xyce-hb-engine.test.ts` runs the decks on
a real Xyce (RC corner, a clipper's THD, a cubic's IM3/OIP3 against the closed form, an LC
oscillator, `.HBNOISE` refused); skipped without Xyce unless `LATCHWORKS_XYCE_REQUIRED=1`, which
`.github/workflows/xyce-verify.yml` sets after building serial Xyce (`tools/addons/build-xyce.sh`).
The desktop backend (`app/src-tauri/src/main.rs`, `sim/`, `signoff.rs`) matches the dev
backend and CLI across commands: `save_custom_pdk`, `delete_custom_pdk`,
`characterize_gmid`, `find_xyce`, `find_vacask`, `list_simulators`, `simulate` (ngspice,
Xyce via `LATCHWORKS_XYCE` or its add-on, and user's VACASK via `LATCHWORKS_VACASK`, passing HB
tables in the result header's `files`), and `run_physical_tool` (`klayout`, `magic`,
`netgen`, `yosys`, `openroad`). `test/harmonic-balance.test.ts` and `cargo test` use
Xyce's own tables and stand-in binaries.

Beyond HB, Xyce runs one analysis per netlist (with `.tran` and `.ac` it stops; with `.op` beside a
sweep it writes the sweep alone), so a run is cut into one netlist per analysis
(`xyceAnalysisNetlists` in `core/simulator-xyce.ts`, in the Xyce adapter and in the desktop bridge)
and the plots joined. Its results come under ngspice's names (`normalizeXycePlots`: `out` →
`v(out)`, `v1#branch` → `i(v1)`, `x1:mid` → `v(x1.mid)`, its one-point DC sweep → "Operating
Point"; its device-internal nodes stay as Xyce names them), and noise from `.NOISE.prn` (written only
without `-r`) in V/√Hz with the integrated totals (`parseXyceNoisePrn`, `xyceNoisePlots`). The adapter
writes ngspice's `scale` as `.options parser scale`, braces a behavioural source's expression (Xyce
reads an unbraced one only to its first space) and leaves out of `.nodeset` a node a voltage source to
ground drives (Xyce fixes nodeset nodes in a first solve, and fixing one twice is a singular matrix);
a model parameter Xyce ignores is a run warning (`xyceIgnoredParameters`: SKY130's PNP temperature
parameters, so a bandgap's drift differs). A package whose models an engine cannot read says so in
`simulator.engines.<xyce|vacask>.unsupported`, and `engineProblem` refuses the run with that reason
(GF180MCU on Xyce: its MOSFET subcircuits' unbraced `l=l w=w`; IHP SG13G2 on Xyce: PSP 103 as OSDI,
and on VACASK: `.if` blocks). `test/xyce-engine.test.ts` (in `npm run test:engine`; also in
`xyce-verify.yml`) runs an RC through each analysis and SKY130's starter templates against ngspice.

VACASK 0.3.4 reads ngspice netlists itself (`include "circuit.spice" lang=ngspice`), so
`adaptForVacask` (`core/simulator-vacask.ts`) writes a native deck with the analyses and the
ngspice netlist in an `embed` block, which both backends write out before starting VACASK
(`vacaskEmbeddedFiles`; `write_vacask_embedded` in `sim/engines.rs`); VACASK writes one raw file per
analysis, read in deck order (`vacask_analysis_names`) and renamed to ngspice's names and units
(`normalizeVacaskPlots`: noise as V/√Hz with totals). Its reader's faults are worked round or said:
a top-level PWL source written natively, integers past 2^31 in exponent form, `scale` a native option,
an RF port as its source behind Z0, a behavioural expression braced, a pulse or sine whose first value
is not its DC value warned (VACASK's operating point takes the first). `test/vacask-engine.test.ts`
(in `npm run test:engine`) runs an RC, the worked-round faults, a DC sweep and every SKY130 and
GF180MCU starter but the S-parameter ones against ngspice; skipped without VACASK unless
`LATCHWORKS_VACASK_REQUIRED=1`.

## On-demand add-ons (openEMS, Xyce, Yosys WebAssembly)

`core/addons.json` is the catalog (release `addons-v1`; per add-on its version, capabilities,
licence and one `.tar.gz` per platform pinned by `sha256` and `size`; `null` = not published;
an `any` archive is offered on every computer and looked at before the platform's,
`addonArchiveFor` / `archive_for`). A `kind: "wasm"` add-on (Yosys, packed by
`tools/addons/pack-yosys-wasm.sh` from YoWASP's npm release) names a `.wasm` module and a
JavaScript `entry` in its `tool.json` instead of a program; Node finds them with `wasmAddonInfo` /
`addonAssetPath` (`core/addons-node.ts`), Rust with `wasm_addon_in`, and the desktop CSP allows
`'wasm-unsafe-eval'`. Yosys also ships with the app: `npm run setup` fetches `@yowasp/yosys` from npm
(pinned in `tools/engines.lock.json` and by npm's integrity hash) into `<cache>/engines/yosys-wasm-<version>`
in the add-on's layout, and `tools/bundle.ts` copies it to `resources/yosys` (its licence to
`resources/licenses/yosys-license.txt`; LATCHWORKS_REQUIRE_SIGNOFF_TOOLS=1 makes it required) and
runs `latchworks-mcp --selftest-yosys` on it; `tools/ci-check.ts` runs `latchworks mcp
--selftest-yosys` on every installed app (no add-on, no LATCHWORKS_YOSYS, the cache moved) and fails
unless it synthesises from `source: "bundled"`. Lookup order: LATCHWORKS_YOSYS, the add-on, the
bundled copy, PATH. `bundledWasmAddon` / `bundledYosysInfo` (Node) and
`BundledRoots` / `bundled_wasm_addon` (Rust, `addons_status` with `source: "bundled"`) find it
after an installed add-on: `<resources>/yosys`, then `<cache>/engines/yosys-wasm-<version>`, then
`engines/yosys-wasm`. A WebAssembly add-on's `tool.json` carries `contentSha256`: the SHA-256 of
sha256sum's lines over every file but tool.json, MANIFEST and LICENSE, sorted by path
(`wasmContentDigestText`, `wasmContentSha256`, `wasm_content_sha256`, the pack script), so one
release has one value as an add-on, bundled or cached. A hardened macro's
`toolchain.yosysAddonSha256` is that hash measured from the files (`yosysToolchainStamp` in
`core/digital-harden-node.ts`), `native:<version>` for a native Yosys; `sameToolchain` and
`inferLocalToolchain` (`core/digital-macro.ts`) never match a Yosys that is not a content hash
(`isPinnedYosys`), so a peer fetches such a macro instead of regenerating it. The MCP
executable's ESM SEA refuses `import()` of a file (ERR_UNKNOWN_BUILTIN_MODULE), so
`loadWasmLoader` loads YoWASP's loader there with `createRequire` (no top-level await in it), and
the executable stamps the app's version (`LATCHWORKS_APP_VERSION`, set by `tools/build-mcp.ts`).
`test/mcp-executable.test.ts` (Node 26, after setup) builds the executable and hardens a SKY130
counter through it with the bundled Yosys. The foundry digital flow it serves is planned in
[docs/digital-foundry-flow.md](docs/digital-foundry-flow.md). Its standard cells: a package's `layout.stdCells`
(`PdkStdCellConfig`) and `core/digital-stdcell.ts` (pure): `buildStdCellLibrary` over the LEF's
macros (`parseLefMacros`), `generatePinAccessTable` (up to three mutually legal access patterns
per cell and orientation, min-area landings, a pin no track crosses where a via fits landed off
track (at its centre, its sides and its ends) with its pad run across to the nearest track, unreachable cells dropped with why, a hash),
`selectRowPinPatterns` (row DP over abutting cells) and `buildRowQualificationLayout` (Phase 0:
every cell in every orientation between neighbours, with the tap policy, for the built-in DRC and
hierarchical `buildSignoffJob`); `test/digital-stdcell.test.ts`.
Place and route on it: `core/digital-pnr.ts` (pure; no Node, no PDK names, seeded and sorted so the
same inputs give byte-identical DEF; the entry re-exports `digital-pnr-types.ts` (the design model,
shared step helpers), `-floorplan.ts`, `-place.ts`, `-cts.ts`, `-timing.ts`, `-repair.ts`, `-io.ts` and
`-equiv.ts`; the digital modules share `cmp`, `r6`/`r9`, `metalIndex`, `cutsBetween`, `enclosure` and
`detLn` from `core/digital-util.ts`): `parseYosysJsonNetlist` (Yosys `write_json` to a `StaNetlist`,
one tie cell per constant; an output port sharing a net with another port or an input gets its own
tie copy or `PORTBUF_<port>` buffer), `planFloorplan` (fixed outline or utilisation, pins on tracks clear of
the straps, nothing above `maxRouteLayer`), `buildPowerGrid` (rails, straps, via stacks, taps or end
caps by the tap policy), `placeStandardCells` (barycentre attraction with bin-capped recursive
spreading, `maxBinDensity` 0.75, Abacus legalisation in x order, or widest first into segments when the taps leave
a wide cell no room, `selectRowPinPatterns` per row with a flip or a
one-site spacer on a clash, every landing clear of the power grid's straps and via stacks
(`powerGridAccessShapes` in `assignPinAccess`: a cell no pattern of which clears them is flipped, else
moved one site)), `synthesizeClockTree` (balanced median-bisection buffer tree, each buffer's
fanout at most 16 or the buffer's Liberty `max_fanout` / `default_max_fanout` and the SDC's
`set_max_fanout`, `clockBufferFanoutLimit`: IHP allows 8, `FIXED`
trunks within `maxRouteLayer`, each L on the nearest tracks clear of the power grid, the I/O pins, cell
metal and the tree's other trunks, so the router drops none), `estimateNetRcs` (MST RC from `layout.parasitics`), `repairPreRoute`
(fanout/cap/slew buffering, then delay cells only where hold slack across SS/TT/FF is under skew
bound + `holdMargin`, reverted if setup breaks), `insertFillersAndDecaps` / `removeFillersAndDecaps`,
`emitDef`, `parseDefRoutes`, `emitPoweredCdl`, `checkStructuralEquivalence` (buffers folded,
physical cells ignored) and `buildYosysEquivScript` (`read_liberty`, `splitnets` on both sides so a register bit synthesis
names after its output port still pairs, `equiv_induct`,
`equiv_status -assert`); `ecoInsertCells` adds delay chains and antenna diodes to a placed design;
`test/digital-pnr.test.ts`. Routing: `core/digital-router.ts` (pure; the entry re-exports
`digital-router-types.ts` (buffers, layers, results, the typed heap, `routerStack`), `-kernel.ts`
(over `-kernel-grid.ts`, the state and claims, and `-kernel-runs.ts`, the run repairs), `-global.ts`
and `-design.ts`):
- `runDetailedRouteKernel` routes on flat typed buffers: a typed-array heap, multi-source A* in
  each net's corridor and PathFinder until no node is shared.
- `globalRouteCorridors` computes GCell capacities and the corridors.
- `routeDesign` routes to `maxRouteLayer`, landing on the chosen access points. It keeps FIXED
  trunks, straps and rails, patches minimum area, and its `onlyNets` leaves every other net
  byte-identical.
- Antenna walls force a hop on another metal; `routeAntennaViolations` lists what is left.
- `routedNetShapes` fills the gap between two of a net's landings closer than the spacing: on one
  wired track, and face to face on neighbouring tracks (two pins of one cell on one net, joined by a
  one-pitch jog the kernel's `selfNotch` cannot forbid).
- `test/digital-pin-reach-engine.test.ts` (in `npm run test:engine`) places and routes eight copies of
  every qualified cell of each package's real library at two utilizations: every pin reached, both
  row orientations, built-in DRC clean.
Hardening: `core/digital-harden.ts` (pure):
- `extractRoutedNetRcs`;
- `insertPortAntennaDiodes` (`antennaDiodeCell`);
- `runBoundedEcoLoop`: at most 3 strictly improving passes of STA at SS/TT/FF plus the antenna
  check, each rerouting only the touched nets;
- `assembleHardenedMacro`: GDS, LEF, CDL, Liberty, SPEF and the manifest;
- `hardenDigitalBlock`, which runs the whole chain.
Tests: `test/digital-router.test.ts`, with the shared library in `test/digital-fixture.ts`.
Static timing: `core/digital-sta.ts` (pure; the entry re-exports `digital-sta-types.ts`,
`digital-sdc.ts` (the SDC reader), `digital-sta-engine.ts` (envelope, graph, generated clocks,
`runSta`, `insertBuffer`) over `digital-sta-corner.ts` (one corner's propagation, checks, power) and
`digital-timing-io.ts` (`emitSpef`, `emitSdf`); `test/digital-sta.test.ts`).
Pro timing: `create_generated_clock` (`-divide_by`, `-multiply_by`, `-invert`,
`-duty_cycle`; `-edges` refused) with the master's latency up to the target (a divider flop's
clock-to-Q included, a pin `-source`'s master found by the timer), integrated clock-gating cells
(Liberty `clock_gating_integrated_cell`, `clock_gate_*_pin`; checks `clock_gating_setup` /
`clock_gating_hold` on the enable), `clockDerate` with CRPR (`crpr`, `crprNode` on each path) and
`emitSdf` (SDF 3.0, FF:TT:SS triplets; `HardenResult.sdf`). `sizeGatesForSetup` in
`core/digital-pnr.ts` upsizes the worst setup path within `driveStrengthFamilies` (run by
`repairPreRoute` before hold; `sizeForSetup: false` turns it off), and
`checkStructuralEquivalence` accepts such a resize when given the Liberty.
Tests: `test/digital-pro-timing.test.ts`.
Isolated ground and co-simulation: a package's `layout.stdCells.isolation` (`PdkIsolationConfig`:
the deep N-well's and isolated P-well's GDS layers, enclosure, N-well ring width and overlap, tie net,
an optional substrate ring) lets `hardenDigitalBlock` / `buildHardenedLayout` take `isolateGround`
(`resolveIsolation`, refused with what to do on a package without it): the deep N-well and P-well
are `LayoutCell.extraGds` (boxes on a GDS layer the layout model has no name for; `cellToGds`
writes them, `flattenLayout` carries them up), the N-well ring with its N+ tap ring is joined to the
supply strap, the outline, LEF, CDL, Liberty and halo grow with the rings, and the manifest records
`isolatedGround`, which `macroGroundDomainProblem` / `importHardenedMacro` accept as the one way a
macro's ground may differ from the parent's. `core/digital-cosim.ts` (pure) compiles a mapped
`StaNetlist` with its Liberty into one ngspice XSPICE `.subckt` (`emitXspiceDigitalSubckt`: `adc_bridge`
/ `dac_bridge` on the ports, ratiometric with `supplyPorts`; native gates or `d_lut` from each
cell's `function` through `parseLibertyBool` / `evalLibertyBool` / `libertyTruthTable`; `d_dff` and
`d_dlatch` from `ff` / `latch`, clock gates as a latch and a gate, tie cells as pull-ups; physical
cells left out, anything else refused); `hardenDigitalBlock` with `xspice` writes it as
`files.xspice` / `xspiceModelFile` (`checkMacroXspiceModel`; not in the content hash), each port's direction on
`*.PININFO` lines as CDL writes them, which `spicePorts` reads, so a cell made from the view gets input and output pins. Tests:
`test/digital-cosim-isolation.test.ts` (the ngspice runs skip without ngspice).
read by `core/addons.ts` (pure: `addonSource`, `checkAddonArchive`, `safeEntryPath`,
`safeLinkTarget`, `AddonStatus`), `core/addons-node.ts` (`listAddons`, `installAddon`,
`removeAddon`, `addonLaunch`, `untarSafe`) and `app/src-tauri/src/addons.rs` (`include_str!`;
commands `addons_status`, `addons_install`, `addons_remove`; curl downloads). An add-on is
`<LATCHWORKS_ADDONS or <cache>/addons>/<id>/tool.json` plus its files. Install = download into a
staging folder, refuse unless hash and size match the pin (a placeholder or missing pin is
refused; `--archive` installs a local build only while the pin is null), unpack with no entry or
link leaving the folder, check `tool.json` and the program, then rename into place (the old copy
is put back on failure). Programs are found as `LATCHWORKS_<TOOL>`, else the add-on, else the
bundled copy, else PATH (`emToolLaunch`, `find_em_tool`, Xyce's `detect`, `find_xyce`). UI:
Help → Add-ons (`app/src/ui/Addons.tsx`), and `AddonInstallPrompt` in the HB tab of
Simulate → Analyses and in the PEX drawer's EM section (`useAddonsRevision` re-detects after an
install). `.github/workflows/addons.yml` (by hand) builds openEMS (`tools/addons/build-openems.sh`:
linux-x64, darwin-arm64, win32-x64) and Xyce (`build-xyce.sh`: linux-x64, darwin-arm64), installs
each archive with the CLI and runs its engine test from it, and with "publish" uploads them to
the prerelease and prints the pins to put in `core/addons.json`. A new build goes into a new
release, never over the old one. Tests: `test/addons.test.ts` (stand-in fetch, no network) and
`cargo test` (`addons::tests`).

## Plug-ins and marketplaces

docs/plugins.md is the format (API 1) and how to use it. The plug-in code:

- `core/plugins.ts` (pure):
  - the manifest (`latchworks.plugin/0`, `PLUGIN_API_VERSION` 1, `readManifest`,
    `manifestFindings`; `pcells` and `simulators` refused with `LATER_KINDS`' reasons) and
    `pluginFit` (`requires` against the app's version through `satisfiesVersion` in
    `core/version-pins.ts`, and the API);
  - the marketplace index (`latchworks.marketplace/0`, `readMarketplace`; sources `{git, commit,
    path?}`, `{url}`, `{path}`, each with `sha256`);
  - the content hash's text (`pluginTreeDigestText`);
  - the report the CLI, the backends and the dialog share (`PluginsReport`);
  - `missingPdkMessage` (the plug-in a project's PDK needs, or one that is off).
- `core/plugins-installed.ts`: what the enabled plug-ins bring, loaded whole or off with why
  (`loadPluginFolder`, `installedPlugins` memoised on the folder's manifests and records):
  - `pluginPdkPackages`, which `loadPdk` and `listPdkIds` read before the bundled ones, a plug-in
    of a bundled id replacing it, with data from `pluginPdkDataDir` in `core/pdk-node.ts`;
  - `pluginSymbolDirs`;
  - `pluginTool`, which `addonLaunch` falls back to: LATCHWORKS_<TOOL>, add-on, plug-in, bundled,
    PATH;
  - `pluginSkills` (the MCP resources `latchworks://skills/<plugin>/<name>`);
  - `pluginScripts` / `readPluginScript`.
- `core/plugins-node.ts`: the marketplaces and the installer.
  - `<plugins>/marketplaces.json` lists the marketplaces; without it, only the official one,
    `OFFICIAL_MARKETPLACE`. `<plugins>/.marketplaces/<name>/` keeps the last copy read, so
    `missingPdk` works offline.
  - `addMarketplace` says that a marketplace other than the official one is not reviewed.
  - `installPlugin` (`findEntry`, staging, the hash pin, id and version against the manifest,
    `pluginFit`, the platform's pinned archive merged without replacing a file, `checkPlugin`
    with `installing`, the install record, a rename with the old copy put back), `updatePlugins`
    and `removePlugin` (a bundled plug-in is refused).
  - `bundledPlugins`: `pdks/*/latchworks-plugin.json` and `signoff-tools`.
  - `pluginsReport`.
  - GitHub sources take the codeload tarball, else git (`init`, `fetch --depth 1 <commit>`, a
    full fetch when that is refused, `checkout` with `core.autocrlf=false`). A symbolic link in
    a fetched plug-in is refused.
- `core/plugin-check-node.ts`: `checkPlugin` (`cli plugin check`) and `pluginTreeSha256`.
  - It extends `checkPdkPackage` with paths prefixed by the manifest entry.
  - It checks symbols against their PDK (the plug-in's own, else the installed one), `tool.json`
    (a program from `archives` is a warning until installed), skills' front matter, scripts
    through `Tcl.parse`, and symbolic links.
- `tools/plugin-test.ts` (`cli plugin test`): each PDK read as an installed plug-in's
  (`loadPdkFile`).
  - Every device with a layout goes through `deviceMatrixCell` in `tools/device-matrix.ts`
    (shared with `test/composition-matrix-engine.test.ts`; the CLI passes `postLayout` and
    `runPlannedHeadless` in as `MatrixRunners`, since importing `tools/cli.ts` from it deadlocks
    on its top-level await).
  - The generated layout must be built-in DRC and LVS clean. With ngspice and the models, the
    schematic and the lumped extraction simulate with the operating point kept.
  - What is missing is skipped and said.
- The CLI's `plugins` and `plugin check|test`, and MCP `plugins` (in the parity table). A
  command on a project whose PDK is missing names the plug-in (`load` in `tools/cli.ts`).
- The dev backend: `pluginsStatus`, `pluginAction`, `pluginScripts`, `readPluginScript`.
- The desktop app, `app/src-tauri/src/plugins.rs`:
  - It reads the enabled plug-ins natively (`installed_in`, `satisfies_version` as the core's):
    `plugin_pdk` in `read_pdk` / `pdk_data_dir` / `pdk_tech_dir` / `list_pdks` (with `plugin`;
    symbols through `with_all_symbols`), `plugin_tool_launch` in `addons::addon_launch` and
    `signoff::tool_launch`, and the scripts.
  - `plugins_status` and `plugins_action` run the bundled CLI (`cli_program`:
    LATCHWORKS_MCP_EXE, else `<resources>/mcp/latchworks-mcp`; `cli plugins … --json` with
    LATCHWORKS_APP_VERSION).
- The UI:
  - Help → Plug-ins (`app/src/ui/Plugins.tsx`: Installed, Marketplaces, Add-ons; the rows from
    `app/src/model/plugins-view.ts`).
  - `startPluginsCheck`'s toast, once per version, for plug-ins an update turned off.
  - The Welcome rail's Plug-ins.
  - A project whose PDK is missing opens Plug-ins with `missingPdkMessage`.
  - The Tcl console's Plug-in scripts menu (`runPluginScript`).
- `tools/bundle.ts` copies each `latchworks-plugin.json` with its package.
- Tests:
  - `test/plugins.test.ts`: the formats, the bundled manifests (version equal to pdk.json's),
    plug-in check, a git marketplace end to end with a third-party PDK (missing-PDK message,
    tampered pin, install, use, update, off on `requires`, remove), an archive source, the CLI
    and MCP;
  - `app/test/plugins-view.test.ts`;
  - `cargo test` (`plugins::tests`).
- The official index is prepared outside this repository; see docs/ecosystem-plan.md B.

## Python package

`python/` is the `latchworks` package (Python 3.10+, NumPy). Latchworks never starts it.

- `_cli.py`:
  - `find_cli` looks for LATCHWORKS_CLI (a program, with `cli` added for the app or
    `latchworks-mcp`, `node` for a `cli.ts`, or a command line), then the installed app per OS,
    then `node tools/cli.ts` of a checkout above the package or the current folder.
  - `run` maps keywords to flags. Exit 0 and 1 are results; exit 2 raises `LatchworksError`
    with the CLI's message.
- `commands.py`: typed `check`, `sim` (`raw=True` reads `cli sim --raw <dir>`'s files),
  `verify`, `signoff`, `export`, `new`, `pdk`.
- `raw.py`: `read_raw` / `parse_raw` for ngspice and Xyce raw files: binary and ASCII, real and
  complex, several plots, a partial last plot.
- `project.py`: `Project`, to change values in a copy.
- Examples: `examples/corner_sweep.py`, `optimise_compensation.py` and `batch_signoff.py`, on
  copies of `examples/projects/`.
- Tests: `tests/test_raw.py` (fixtures ngspice wrote, `-text`), `tests/test_cli.py` (a stand-in
  CLI) and `tests/test_installed.py` (the real CLI; skipped without one).
- `build.yml` runs the tests and the three examples against the installed app on Linux, macOS
  and Windows (Python 3.10).
- `cli sim --raw <dir>` writes each cell's run as `<dir>/<cell>.raw` (`writeRaw` in
  `core/rawfile.ts`: ngspice's binary format, several plots).

## Updates (signed, with a prompt)

The desktop app updates itself through Tauri's updater plugin (`app/src-tauri/src/updater.rs`:
`updater_info`, `check_update`, `download_update`, `install_update`, `open_release_page`). It is off
while `plugins.updater.pubkey` in `tauri.conf.json` is the placeholder (`PUBKEY_PLACEHOLDER`), with
`LATCHWORKS_NO_UPDATE` set (`tools/ci-check.ts` sets it), in a debug build, or with Help → Updates →
Check for updates off. Channels: `stable` (the default; releases without a prerelease suffix) and
`latest` (every release), each a `latest.json` on the `updater-<channel>` prerelease. The main window
checks on start and once a day (`checkDue`), downloads in the background (the plugin verifies the
signature) and shows "Latchworks X is ready" with the release notes, Restart now (saves and asks about
running jobs first: `quitReason` in `desktop-lifecycle.ts`), Later and Skip this version
(`app/src/ui/UpdatePrompt.tsx` over `app/src/update-store.ts`; the pure part, `app/src/model/updates.ts`,
names an open project whose `pins.app` the new version would leave, `pinnedAgainst`). On Linux only the
AppImage installs itself (`install_kind` reads the bundle type Tauri patches into the binary); a `.deb`
or `.rpm` install reads the AppImage's entry and is told to download from the release page. Settings
are this window's `localStorage` (`latchworks.updates`). `build.yml` signs only when the
`TAURI_SIGNING_PRIVATE_KEY` secret is set and the app has a real public key (`createUpdaterArtifacts`
through `tauri.updater.conf.json`; the SignPath-signed Windows installer signed again with `tauri signer
sign`; the macOS `.app.tar.gz` named with version and architecture), and its release job writes
`latest.json` (`tools/updater-manifest.ts` over `core/updater-manifest.ts`: `{os}-{arch}-{installer}`
keys, `linux-<arch>-appimage` alone on Linux) onto the release and each channel's prerelease
(`channelsOf`); without the secret it skips all of it. Tests: `app/test/updates.test.ts`,
`test/updater-manifest.test.ts`, `cargo test` (`updater::tests`, including that the shipped
config's key is the placeholder or a minisign public key).

## MCP server

`tools/mcp-server.ts` (stdio) exposes 43 tools to MCP clients, with strict single-type JSON
Schemas and metadata defined in `tools/mcp-schemas.ts` (and `outDir` path containment
enforced by `resolveOutDir` in `tools/mcp-core.ts` / `safeExportPath`; a relative `outDir` starts at the
output folder, `--out` else `<project>/tapeout`, as each tool's description says); one item given where the
schema takes a list of them (`upsert: {name, …}`, `remove: "gain"`, `nets: "vout"`, at any depth) is
made that list (`wrapLoneItems`, an object being one item when it has a key the item's schema names;
one row given flat where rows are asked, `blockRows: ["X1", "X2"]`, is that one row), and a call whose
argument has another shape than its schema's (a list for one string, an object for a list other than
a point or a box the tool reads as one, `boxOrObject`, a fixed-length list, `S.tuple`, of another
length; an object for text; anything but an object for an object, other than `true`/`false` for an
object with an `on` switch and `[x, y]` for a point) is refused before the tool runs (`missingArgs`,
which names every required argument left out or null at any depth with its description, then
`badShapeArgs`, then `badEnumArgs`, in `mcp-rpc.ts`; an enum value in another case reaches the tool in the schema's own spelling, `canonicalEnums`); a number or boolean given for free text is read
as its text, except where the tool reads that shape too (`toolReads`: `set_view`'s `macro: false`, a
sensitivity knob as `{target, deltaPct}`). `patch_schematic` ops name the field they need when it is missing (`OP_NEEDS` in
`core/agent-ops.ts`), and `set_analyses` saves what it is given and returns the checks' `problems`
with it (a sweep of one value). An argument a tool does not take names the tool that does that work when one is
known (`run_sim`'s `postLayout`: `generate_and_verify_layout` with `simulate`) or the one to three
tools whose schema takes it (`misplacedArgHint` in `mcp-schemas.ts`). `get_pdk_devices` refuses a kind the package lacks, naming its kinds, and `set_specs`
a `remove` of a spec it does not have. `mcp-server.ts`
creates the server and runs the command line, and re-exports the public API; the rest is split
by concern: `mcp-core.ts` (types, `defTool`, shared helpers), one file per tool family
(`mcp-tools-schematic.ts`, `-sim.ts`, `-layout.ts`, `-copilot.ts`, `-rf.ts`, `-export.ts`, `-project.ts`, listed in
`tools/list` order by `mcp-tools.ts`), `mcp-session.ts` (folder and memory stores, live sessions
and the app link) and `mcp-rpc.ts` (JSON-RPC dispatch, resources, prompts, stdio). `edit_layout` edits stay in the server's
in-memory session cache (for `render_view_svg`, `export_design`, and `build_tapeout_bundle`)
unless `save: true` writes the edited layout into the cell's file, as `patch_layout`'s does. When a
cell's saved layout changes from outside the session (the app, the CLI's `harness` or `density --fill`,
an editor), `target` drops the session's copy with its rewrap and sign-off state (`dropStaleLayouts` in
`mcp-core.ts`: the saved layout last read per cell with the cell's id, `savedLayouts`, the session's
own saves recorded once written; a cell removed, or another made under its name, counts too; `layout_experiment` checks first),
so a regeneration does not save over it, and the next reply says so (`server.notices`). Experiment
branches (`experiment`, `layout_experiment`; `ExperimentManager` in `core/agent-experiments.ts`)
are kept in `<project>/.latchworks/experiments/<name>.json` (`folderExperiments` in
`tools/experiment-store.ts`: the folder named, else the one the attached app has open; in memory
without a folder), so the next server process can compare and promote them.
`run_sim` with `postLayout` simulates after layout as `cli sim --post-layout` does (`postLayout` in
`tools/cli.ts` through `simulateCell`'s `transform`), on the session's layout else the saved one, by
`pexMode` (distributed, lumped or magic); the devices' operating-point table and `Runtime.op` stay the
schematic's, and `run_analog_lint` simulates again rather than read post-layout plots
(`Runtime.plotsAfterLayout`). `run_specs_matrix` takes `engine` as `cli verify --engine`. `signoff`
runs the package's decks on the cell's layout as it stands, as `cli signoff` (`checks`, `dieUm`,
`fill`, `timeoutMinutes`, `cache`; `runDecks` in `mcp-tools-layout.ts`, shared with
`generate_and_verify_layout`), recording the result for `build_tapeout_bundle` when no die or fill was
added. `pin_versions` shows the project's version pins with what differs here, freezes them or
clears them, as `cli pins` does; the run, matrix and sign-off replies carry `versions` and any `pins`
that differ. `import_xschem` imports xschem schematics as `cli import-xschem` does (`readXschemFiles` and
`importXschemInto` in `tools/xschem-import.ts`): `paths` and `lib` inside the project folder, or
`sources` as text.
`import_gds` reads a GDSII or OASIS file (`file`, relative to the project folder, or `gdsBase64`)
as the layout editor does (`importGds`): without `into` it only reports (layer report, unmapped
layers kept and their lost labels, derived layers, DRC); with `into=<cell>` the layout becomes that
cell's session layout, LVS runs against its schematic, and `save: true` stores it in the cell's
file. Tests: `test/gds-import-mcp.test.ts`.

- **Project folder**: `node tools/mcp-server.ts --project <dir>`. When the desktop app on this
  computer has that project open, the server attaches to it and edits it live (no relay, no
  link): the window shows each edit at once, Ctrl+Z there undoes it, and the app saves as
  usual. Otherwise it reads and writes the folder, and an open window reloads (and merges)
  when the files change. It keeps looking for the app, so opening it later works too.
  `--no-app` keeps it on the folder. Without `--project` it uses whatever project the app has open.
- **Live peer**: `node tools/mcp-server.ts --session <ws://relay#room.key> --name <agent>`
  joins a live session through a relay, for an agent on another computer.
- **Relay**: `node tools/mcp-server.ts --relay [--host 0.0.0.0] [--port 5245]` hosts a relay
  (`relay/relay.js`); the app's **Share → Host a session from this computer** runs this.

How the app is found: while it runs it listens on 127.0.0.1 and writes
`~/.latchworks/live/<pid>.json` (port, random key, open project; owner-only). The backend side
is `app/src-tauri/src/agent_link.rs` (mirrored for the browser build in
`tools/dev-agent-link.ts`), the window side `app/src/collab/agent-link.ts`, the server side
`tools/app-link.ts`. `LATCHWORKS_LIVE_DIR` moves the folder (tests). `npm run test:engine`
covers it with a stand-in app, `app/test/agent-live.e2e.ts` through the real UI, and
`tools/ci-check.ts` in the installed desktop app on every OS.

The desktop app ships the server as a single executable at `resources/mcp/latchworks-mcp`
(`.exe` on Windows) inside its resource folder, and starts it with `latchworks mcp <flags>`
(`app/src-tauri/src/main.rs`). Client configs point at the app (or the AppImage file), never
at the executable inside it, so they survive updates and work from an AppImage. The executable
is built by `node tools/build-mcp.ts`, run by `tools/bundle.ts`; both need **Node 26 or later**
(for `node --build-sea`) and `cd app && npm ci`, while everything else runs on Node 24. It
finds the bundled ngspice and PDKs next to it (`LATCHWORKS_RESOURCES` overrides the folder).
`node tools/mcp-smoke.ts <app> mcp` proves an installed copy works.

In the app, **Export → Together → AI Agent** (or Simulate → Inspect) gives the one command
that connects Claude Code (`claude mcp add --scope user latchworks -- <app> mcp --project <dir>`,
quoted for PowerShell or bash), configs for Claude Desktop, Codex, Cursor and Antigravity, the
agents connected now with their latest edits, and copies a compact **design brief** (checks, failing specs with worst
corner and Cpk, devices out of saturation, DRC/LVS) to paste into the agent's chat.

For the design workflow an agent should follow, read
[`skills/latchworks-ic-design/SKILL.md`](skills/latchworks-ic-design/SKILL.md).

## Conventions

- UI follows [DESIGN.md](DESIGN.md): tokens, type and radius scales, components, motion and
  copy rules. Read it before adding a panel, dialog or control.
- Keep `core/` free of DOM and app imports; keep pure logic out of React components so
  the CLI, MCP server and tests can share it (for example `app/src/ui/agent-brief.ts`).
  The app imports `core/` (including the document model in `core/model/`), never the other
  way round; `test/core-boundary.test.ts` fails on any import from `core/` into `app/`.
- Tests import `.ts` files directly; use `import type` for type-only imports.
- Every user-visible message says what to do next. Checks always carry a fix.
- Browser tests (`app/test/*.e2e.ts`) start Chromium with `launchBrowser()` and make folders
  with `tempDir()` from `app/test/e2e-env.ts`, so the folders are removed when the test ends,
  even when it fails (`LATCHWORKS_KEEP_E2E=1` keeps them). Tests and tools clean up their
  temporary files.
- Mount every panel, workspace and dialog inside a `PanelBoundary` (`app/src/ui/ErrorBoundary.tsx`)
  where it is placed, so a render error shows a notice there instead of blanking the window.
  `window.latchworks.crashPanel(id)` makes one fail on purpose (`app/test/resilience.e2e.ts`).
- Unsaved changes are journaled for crash recovery outside the project folder
  (`app/src/model/recovery.ts` decides, `app/src/recovery-journal.ts` wires it; the backends keep
  the copies in `~/.latchworks/recovery`, `LATCHWORKS_RECOVERY_DIR` moves them).

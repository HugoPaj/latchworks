<p align="center">
  <img src="assets/icon.svg" width="96" height="96" alt="Latchworks">
</p>

<h1 align="center">Latchworks</h1>

<p align="center">
  An integrated-circuit design suite for open-source PDKs.<br>
  Schematic, simulation, layout, verification and tapeout in one desktop app.
</p>

<p align="center">
  <a href="https://latchworks.org/">Website</a> ·
  <a href="https://github.com/HugoPaj/latchworks/releases/latest">Download</a> ·
  <a href="docs/building.md">Build from source</a> ·
  <a href="AGENTS.md">Developer and AI-agent guide</a>
</p>

![The schematic workspace with a simulated inverter](docs/screenshots/editor-dark.png)

Latchworks replaces the xschem/ngspice-in-a-container workflow (and the Cadence-style
experience it imitates) with one modern desktop app. Its own UI, with the simulators
running invisibly underneath: no Docker, no Linux desktop, no terminal. A headless CLI
and an MCP server cover CI and AI agents. Free and open source (Apache-2.0).

**Status:** schematic to layout to tapeout bundle works end to end. Installers for
Windows, macOS and Linux are built and tested by GitHub Actions on every push, and each
`v*` tag publishes them as a [GitHub release](https://github.com/HugoPaj/latchworks/releases).

## The interface

It follows the pattern of current CAD tools:

- **Start page.** Recent projects, new or open project, join a live session, and
  starter circuits sized for the chosen PDK (two-stage Miller op-amp, folded-cascode
  OTA, ring oscillator, StrongARM comparator, LDO, bandgap core, RF LNA). Preferences,
  the guided tour and licences sit beside it.
- **Title bar** with the project and its PDK, the File menu, one tab per schematic,
  Share and Simulate.
- **Workspaces** (**Schematic**, **Layout**, **Digital flow**), each with its own ribbon.
  The ribbon holds every function in named groups (Draw, Edit, Simulate, View, Export,
  Help in the schematic; Layout, Verify, Export in layout) and compacts to fit the window.
- **Browser** tree of the project (schematics, transistors, sources, pins, nets),
  floating properties, a **results dock** with waveforms, checks, operating points and
  specs, and a **review dock** with comments (`Ctrl+Alt+C`), AI edit proposals
  (`Ctrl+Alt+P`) and the simulation job queue (`Ctrl+Alt+J`).
- Every ribbon button is also a keyboard shortcut and an entry in the command search
  (`Ctrl+K`). Light and dark themes.

| Start page | New project |
|---|---|
| ![Start page with starter circuits](docs/screenshots/start.png) | ![New project: choosing a PDK](docs/screenshots/new-project.png) |
| **Layout workspace, DRC clean** | **Light theme** |
| ![Layout generated from the schematic](docs/screenshots/layout-dark.png) | ![Light theme](docs/screenshots/editor-light.png) |

## What it does today

**Capture and structure**
- **Pick a process.** SKY130, GF180MCU and IHP SG13G2 are inside the installer; the
  picker says what each is good for and whether you can get a chip made. Start empty,
  from a starter circuit, or with the guided tour that builds an inverter step by step.
- **Draw** every device the PDK models can simulate, ideal R/L/C, controlled and
  behavioural sources, switches, ports, op-amp and transmission-line macros, and Verilog
  blocks. Sizes are edited in a panel that knows the PDK's limits; parameters can be
  expressions over design variables.
- **Hierarchy and buses.** Any schematic with pins becomes a block with a generated
  symbol (or one you draw); descend and return; buses and iterated instances (`X<3:0>`).
- **Live checks** with a fix for each: floating gates and bulks, over-voltage, missing
  ground, unconnected outputs and more.

**Simulate and verify**
- **One-button simulation** on ngspice, with Xyce and VACASK as alternative engines:
  transient, operating point, DC, AC, noise, stability (loop gain), S-parameters,
  sweeps and Monte Carlo, plus Verilog co-simulation for mixed-signal blocks.
  **Harmonic balance** (spectrum, fundamental, THD, conversion gain) is offered when the
  chosen engine has it: Xyce (your own copy, on PATH or in `LATCHWORKS_XYCE`), in the
  desktop app, the browser build and the CLI. **Pole-zero** (poles, zeros, Q, right-half-plane
  warning) and **transient noise** on a DC source are offered on ngspice.
- **Named testbenches per cell**, each with its own analyses and specs; CACE export writes
  one template per testbench, and `cli verify --testbench` runs one. Which testbench you look
  at is your own: it is not saved, and in a live session two people can each work on a
  different one. A cell with one testbench saves exactly as before testbenches existed.
- **Run history:** the last simulations and spec tables of each cell stay at hand, kept in
  the project folder (`.latchworks/runs`) so they are there after a restart; pin and name runs, overlay an earlier run's waveforms on the current plot,
  and inspect spec deltas between two spec runs (Simulate → Runs, `Ctrl+Shift+H`).
- **Job queue:** in the review dock (`Ctrl+Alt+J`), every simulation and spec condition
  that runs or waits, with its progress, a Cancel for each, and its simulator log.
- **Waveforms** with cursors, measurements, FFT, eye and XY views, gain/phase and Smith
  plots, PNG/CSV export;
  **operating points** (region, currents, gm) drawn beside every device.
- **Specs** across corners × temperatures × supplies × Monte Carlo, with worst case,
  yield and Cpk, and CACE YAML import/export.
- **Design assistants:** gm/ID sizing, a sizing optimizer, sensitivity and per-device
  noise tornado, per-transistor **mismatch contributions** (Pelgrom σVth, root-sum-square,
  with each transistor's AVt measured from the PDK's own mismatch models at setup),
  SOA/EM analog lint, and PDK migration between processes.

**Layout and tapeout**
- **Layout workspace:** layout generated from the schematic on the PDK's real mask layers
  and design rules (its pins: the schematic's, plus the supply and ground its devices use,
  which a layout saved without them gets on its own rails when opened), with editing (rectangles, polygons, paths, via stacks, stretch, align,
  distribute and arrays, all snapped to the PDK grid and undoable), rulers, ratsnest and
  schematic ⇄ layout cross-probing;
  live **DRC**, **LVS** and **parasitic extraction** (the PDK's own sheet resistances and
  capacitances). **Hierarchy:** a block whose cell is in the project becomes a placed
  sub-cell; place cells (I), move, turn (T) and mirror them, array one into rows and columns,
  align and distribute several (Shift+click), descend into one (X) to edit it and return
  (Shift+X); the CLI (`place`) and the MCP server (`patch_layout`) place and array cells too; DRC, LVS, PEX and the foundry decks see through the placements, and
  GDSII keeps one structure per cell. **Back-annotation:** the specs run on the schematic
  and again with the extracted layout in place of its devices, side by side; the nets are
  ranked by how much their parasitics alone move a spec, and a wire's properties show its
  R, C and coupling. The analog lint adds a **static IR drop** of the supply nets (a resistor
  mesh of the drawn metal, loaded with the operating-point currents). Ties are placed along long
  devices to meet the PDK's latch-up distance, which DRC checks. LVS is **incomplete**, not
  clean, while ideal parts inside the cell (R, C, L, op-amps) have no layout; it lists them
  with what to do. Sources, probes and loads on the cell's pins are the testbench, and any
  other part can be marked **Off chip** in its properties.
- **Foundry sign-off from the ribbon:** Verify → Sign-off runs the PDK's own decks in
  Magic, KLayout and Netgen (KLayout LVS on GF180MCU and IHP SG13G2), which come with the app on
  Linux, macOS and Windows (nothing to install), and lists
  their violations beside the built-in ones, each with its place and a fix. The generated
  transistor cells are clean in those decks on SKY130, GF180MCU and IHP SG13G2, and so are
  the junction diodes, poly resistors, MIM capacitors and bipolars each package marks
  `signoff: true` (alone, in parallel and beside other devices). Bipolars are placed as the
  foundry's own fixed cells: the GDS carries the foundry's structure byte for byte, the router
  lands on its pins and keeps out of the rest, and Descend shows its geometry read-only. The
  [correlation table](docs/correlation.md) compares the built-in DRC, LVS and PEX with
  Magic, KLayout and Netgen on every starter circuit and on deliberately broken layouts,
  disagreements included; CI reruns it.
- **Chip finishing:** Verify → Chip finishing shows each layer's density against the PDK's
  limits as you edit (per window, for the cell or a die size you give), adds **dummy fill**
  on the foundry's fill layers until every layer meets them (one undo step; LVS and
  extraction ignore it), and runs the foundry's **antenna** (Magic on SKY130, KLayout on
  GF180MCU and IHP SG13G2) and **density** decks (GF180MCU, IHP SG13G2). The filled 120 µm
  test die is clean in every deck. Also `cli density --fill` and the MCP tools
  `check_density` and `add_fill`.
- **Pad ring and seal ring** (IHP SG13G2, SKY130): Verify → Pad Ring puts the foundry's `sg13g2_io`
  pads, corners and fillers around the cell (one pad per core port suggested, plus the supply
  pads, spread round the die for the smallest die that routes; change side, kind, net and order,
  or the die size), wires
  each core pin to its pad, ties the supply pads to the core's supplies, draws the bond pads and
  IHP's seal ring, and keeps the chip as the cell's layout (Remove and Ctrl+Z take it away).
  The built-in DRC and LVS check it (LVS checks the ring's wiring too), the tapeout precheck
  checks the pads and seal ring against the shuttle (a shuttle that needs them drawn, such as
  IHP's MPW, fails a chip without them and says how to add them), and export writes the foundry's own cells.
  Also `cli padring` and the MCP tool `pad_ring`. On SKY130 the ring is built of `sky130_ef_io`
  (analog pads and the core, I/O and analog supply pads, whose cells carry their own bond pads)
  and has no seal ring: SkyWater's has 45° corners, so the chip says to get it from the shuttle
  or from open_pdks' generator. GF180MCU declares no pad library (its shuttles provide the pads)
  and says so.
- **Shuttle harness** (SKY130, GF180MCU): Layout → Chip → Harness (or the Shuttle Harness tab of
  the Pad Ring dialog) places the core in Tiny Tapeout's analog tile: the tile's outline and every
  pin of its frame where Tiny Tapeout's own template file puts them, the analog pins you choose
  wired to the core's pins, the core's supply and ground brought out as `VPWR` and `VGND`
  stripes on the layer, width and reach the tile asks for, and the unused outputs tied to ground
  (one undo step; Remove takes the core out). The frame is copied from that template, which
  `npm run setup` downloads with its hash pinned and checks the frame against. The built-in LVS
  checks the wiring, the foundry decks compare the tile with the core's nets named as wired, and
  the tapeout precheck for Tiny Tapeout asks for it and fails on what Tiny Tapeout would reject
  (the top cell's name, the stripes, the analog pins, forbidden layers). `cli export --format
  tapeout --unpack` writes the project repository's files (`gds/`, `lef/`, `src/project.v`,
  `info.yaml`, `docs/info.md`), and `node tools/tt-precheck.ts run <folder> --pdk <id>` runs Tiny
  Tapeout's own precheck on them (`node tools/tt-precheck.ts setup` installs it at a pinned
  commit). Also `cli harness` and the MCP tool `harness`. The 13 pad cells (41.7 MB of GDS)
  ship Brotli-compressed in the app (2.0 MB) and are checked against the package's pinned
  SHA-256 when they are unpacked.
- **Test chip** ([`examples/tt-analog-testchip/`](examples/tt-analog-testchip/README.md)): an
  analog test chip for Tiny Tapeout's SKY130 analog tile, built with Latchworks alone by one
  script: a ring oscillator divided by 8, a two-stage Miller op-amp as a buffer, and a bare NMOS
  and PMOS. It passes Tiny Tapeout's own precheck and a separate Magic, Netgen and KLayout check
  with the stock PDK files, and its README lists the predicted measurements at each corner. It has
  not been fabricated.
- **Digital flow workspace:** RTL → GDS on each package's foundry standard cells
  (`sky130_fd_sc_hd`, `sg13g2_stdcell`, `gf180mcu_fd_sc_mcu7t5v0`): Yosys synthesis (bundled as
  WebAssembly), placement, clock tree, routing, static timing at SS/TT/FF, an equivalence proof,
  and the hardened macro signed off with the package's DRC and LVS decks. A macro places into an
  analog layout as an opaque cell, simulates as an XSPICE model, and can have its ground in a
  deep N-well (SKY130).
- **GDS import:** Layout → Export → Import GDS (Ctrl+Shift+G) reads a GDSII or OASIS cell
  into the editor: shapes on the PDK's layers become editable rectangles (polygons and paths
  split as the editor draws them), placements stay placements, each layer with no layout
  layer is listed with its shape count and what to do (or read as a layer you pick), and DRC
  runs at once; Ctrl+Z undoes it. `cli import-gds` gives the same report headless.
- **Export:** SPICE, xschem `.sch`/`.sym` (and import), GDSII and OASIS (both read back
  by KLayout as the same layout; OASIS is written uncompressed), LEF and Liberty
  abstracts, Touchstone `.s2p`, and a shuttle **tapeout ZIP** bundle.

**Together, and with AI agents**
- **Live sessions.** Share a link and edit together with everyone's pointer and
  selection shown; undo is per person. The relay in [`relay/`](relay/README.md) is
  self-hosted.
- **MCP server** (`tools/mcp-server.ts`) so Claude, Codex, Cursor or Antigravity can
  work on a project folder, or **join your live session as a peer** with its own cursor
  and undo history. The desktop app ships it as one executable (no Node or checkout
  needed), and Export → Together → AI Agent writes the client config and copies a
  compact design brief (failing checks and specs, OP warnings, DRC/LVS). See
  [AGENTS.md](AGENTS.md).
- **Review dock and AI review mode** (Review AI: `Ctrl+Alt+R`, Proposals: `Ctrl+Alt+P`):
  the right-hand review dock groups **Comments**, **Proposals** and **Jobs** across
  workspaces. With review mode on, an agent's edits wait as a proposal, shown in Compare,
  until you accept them (one Ctrl+Z takes them back) or reject them; the default stays
  direct editing.
- **Comments** in the review dock (`Ctrl+Alt+C`), pinned to a part, a net or a layout
  spot (`Ctrl+Alt+M`), with replies and resolve; everyone in a live session sees them,
  agents read and write them through MCP (`review_comments`), and they are saved in
  `project.json`.
- **Headless CLI** (`node tools/cli.ts check|sim|verify|signoff|density|export|migrate|import-gds|padring|harness`) for CI;
  `sim --post-layout` simulates with the generated layout's parasitics.
- **Compare versions** from kept versions or git history; **plain files** (a project is
  a folder of readable JSON that records the PDK and its version).
- **Crash recovery:** changes that have not reached the project folder are kept aside until
  they do; after a crash the next start offers to recover or discard them, and a panel that
  fails to draw shows a notice with "Reload this panel" instead of taking the window down.

### Not there yet

Foundry sign-off covers 82 of the 86 devices (SKY130 26 of 28, GF180MCU 38 of 39, IHP
SG13G2 18 of 19): the transistors (SKY130's native `nfet_03v3_nvt` and `nfet_05v0_nvt`, its ESD
transistors and GF180MCU's native `nfet_06v0_nvt`, drawn one finger per strip, included), the
junction diodes (SKY130's 11 V ones and GF180MCU's N-well diodes `diode_nw2ps_03v3` and
`_06v0` included), the poly, diffusion and well resistors, the MIM capacitors and the bipolars
each package marks `signoff: true` (SKY130: `res_generic_po`, `res_generic_nd`,
`res_generic_pd`, `res_high_po` and `res_xhigh_po` with the foundry's slot contacts (at every
width, 0.35 and 0.69 µm included), `cap_mim_m3_1`, `cap_mim_m3_2`, the 5 V and 11 V junction diodes and the four
`npn_05v5`/`pnp_05v5` cells; GF180MCU: the four `*polyf_s`/`*polyf_u` resistors, the
high-resistance `ppolyf_u_1k`, `_2k` and `_3k`, `nplus_u`, `pplus_u`, `nplus_s`, `pplus_s`,
`nwell`, the 2 fF, 1.5 fF and 1 fF MIM capacitors, the 3.3 V / 6 V nd2ps, pd2nw and nw2ps
diodes and the ten `npn_*`/`pnp_*` cells; IHP SG13G2: `rsil`,
`rppd`, `rhigh`, `cap_cmim`, `dantenna`, `dpantenna`, and IHP's own `pnpMPA`, `npn13G2`,
`npn13G2l`, `npn13G2v`, `diodevdd_2kv`, `diodevdd_4kv`, `diodevss_2kv` and `diodevss_4kv` cells).
IHP's HBT and ESD diode cells are checked by Netgen as closed boxes (each copy present, of the
right kind and on the right nets; their insides are IHP's), by KLayout whole; Magic DRC reports
IHP's own latch-up findings inside the HBT cells (4 per `npn13G2`, 5 per `npn13G2l`/`npn13G2v`),
labelled as the foundry's, and nothing outside them; the package records those findings, so the
check passes when each copy has exactly them (count and rules) and nothing of yours is flagged,
and fails, saying expected against found and what to do, on any other count or rule. An HBT
cannot be turned a quarter (IHP's KLayout LVS deck reads its emitter length by orientation);
the properties panel and the layout's side panel say so when one is selected (as does the MCP
device list): mirror it or turn it 180° instead. SKY130's ESD NMOS is offered at its five widths
up to 26.5 µm only (30.25, 40.31 and 50.99 µm break latch-up rule LU.2 with one finger); an old
project with one of those widths still simulates, with a warning, but its layout is a
placeholder, and sign-off and the tapeout precheck fail on it. Every device of the three
packages is drawn: the MOS varactors (SKY130 `cap_var_lvt` and `cap_var_hvt`, a gate across an
N-well tie; IHP SG13G2 `sg13_hv_svaricap`, two interleaved poly combs over IHP's buried layer,
with the `SVaricap` text its decks look for) and GF180MCU's Schottky diode `sc_diode` (an n+
cathode and an unimplanted anode under the Schottky marker in a deep N-well, inside a substrate
ring) pass every deck of their package alone and beside an inverter, with their sizes compared.
IHP's Netgen LVS cannot compare `sg13_hv_svaricap`: the foundry's Magic extraction writes it as a
Verilog-A device, which Netgen 1.5 skips. That check leaves it out of its schematic and says so
in its result (`uncompared`); IHP's KLayout LVS compares it, with w, l and Nx. The GF180MCU
KLayout LVS deck does not compare a diode's area, and IHP's Netgen setup does not compare a
`cap_cmim`'s size (its KLayout LVS does), so a resized device there is not caught by that
deck; the built-in LVS does catch both (`test/foundry-cells.test.ts`). The installers include KLayout 0.30.14 (batch only, with its own Ruby), Magic 8.3.709 and
Netgen 1.5.272 (headless, on their own Tcl 8.6; on Windows built under Cygwin and shipped with its
runtime), built by `.github/workflows/signoff-tools.yml`; `LATCHWORKS_MAGIC`,
`LATCHWORKS_KLAYOUT` and `LATCHWORKS_NETGEN` still choose another copy, and a build without them
runs the ones on your PATH.
The pad ring is IHP SG13G2's and SKY130's, the seal ring IHP's only (GF180MCU declares no pad
library, and neither it nor SKY130 a seal ring; Tiny Tapeout's analog tile and, on SKY130,
Caravel's analog user project area are declared as harnesses; Caravel's digital and
wafer.space's user areas are not). On SKY130, the inverter with its ring is clean in KLayout DRC
(the pad cells in full) and in Magic DRC, which reads the pad cells as abstract views (Magic's
rules do not describe SkyWater's I/O cells from the inside, and say so in the report), passes
LVS with Magic and Netgen with the ring cells as closed boxes, and passes Magic's antenna check
with what it reports inside the pad cells left out; nothing compares the inside of SKY130's pad
cells with their netlist (the package has no KLayout LVS deck). On IHP, the inverter with its ring is
clean in KLayout DRC and passes LVS with Magic and Netgen, which compares IHP's pad, corner and
filler cells as closed boxes (present, of the right kind, on the right nets; their insides are
taken from the foundry as delivered; a wire of yours through a pad's inside is left to the
built-in DRC, which flags it) and the core device for device; a pad on the wrong net, a pad
missing and a pad of the wrong kind each fail it. Magic DRC reads IHP's pad cells flattened
into the chip (read hierarchically, Magic misreads the substrate contact ring split between the
pads and the cells inside them, as IHP's own Magic setup flattens such cells for) and finds
nothing inside them, also with digital input and output pads; a shape of yours inside a pad
fails it. IHP's KLayout LVS deck (which has no black-box option) finds 3 device differences
inside the pads: it compares the substrate-tie area of each abutted supply pad merged with its
neighbours' exactly with the per-cell value in IHP's CDL. The package records each of those
exactly (by device class with the layout's and the schematic's values), so the ringed inverter
passes with them marked as the foundry's, and any other finding, a recorded one missing, or a
ring that is wrong (the same three cases) fails with expected against found. The records hold
for the ring the engine test draws; another arrangement whose neighbours change them fails,
and its findings need reviewing before they are recorded. On
SKY130 and GF180MCU the inverter placed in Tiny Tapeout's analog tile is clean in every DRC,
LVS and antenna deck of its package, and pins named the other way round fail LVS; its files pass
every item of Tiny Tapeout's own precheck (tt-support-tools 53ac72e), and submissions without the
stripes, with the wrong top cell or (GF180MCU) with Metal5 fail it
(`test/tt-precheck-engine.test.ts`). Nothing has been submitted to a shuttle.
says. SKY130 has no density deck installed, so its density is not
checked. The digital flow is for small blocks (a counter, a SAR's logic), not a full-chip
digital implementation. There is no hosted relay
or accounts for live sessions yet: you run the relay yourself. Some PDK devices are left
out (for example extended-drain and RF devices, and ESD devices on GF180MCU, whose pinned
models have none); the PDK package files list what is in. An array of placed cells is
stored as separate placements (GDSII gets one SREF per copy, not an AREF).
The IR-drop check is static (DC currents from the operating point, no transient peaks, no
via-array current crowding) and uses the same sheet and cut resistances as the PEX; it has
not been compared with a foundry IR tool. Ranking nets by spec impact runs one simulation
per net. OASIS files are written without compression or name tables (any OASIS file is read,
compressed ones included), and a path of odd width is written as the polygon it covers. Harmonic balance runs on a real
Xyce 7.9 build in CI (`xyce-verify.yml`); VACASK is checked only against its documented output
format and a stand-in program. Oscillator phase noise comes from an ngspice transient with
the devices' own noise injected (resistors, MOSFET white and 1/f noise, bipolar shot and 1/f
noise, from each package's measured tables) and the carrier band-passed out; neither ngspice
nor Xyce has HB or PSS noise (`.hbnoise`, `.pnoise`), so there is no small-signal phase noise
analysis. SKY130's native transistors are modelled only at the W/L pairs the foundry's model
bins define; the checks refuse any other pair and list the ones there are. Mismatch contributions use the
AVt measured from each package's mismatch models; where the models carry none (SKY130 and
GF180MCU native and ESD transistors) or do not scale as Pelgrom says (SKY130
`nfet_03v3_nvt`), they fall back to an oxide estimate and say so. They are a linear
estimate; Monte Carlo remains the check. Agents that join a live session through a relay
are held by review mode while anyone in the session has it on; an older agent that ignores it
is flagged with Undo, and a client holding the room key can still bypass it. GDS import reads into the open schematic
cell's layout (layouts are saved per cell in the project folder; MCP `edit_layout`
edits stay in memory), and stores slanted edges as staircases. The CACE templates have not been run
with CACE itself.

## How it is checked

Every push, on Windows Server 2025, Ubuntu 24.04 and macOS (Apple silicon):

0. `npm test` (every unit suite), `cargo test`, and the app's type-check, tests and web
   build.
1. `npm run test:engine`: a NAND2, the tutorial inverter (transient and operating
   point) and a NAND2 used as a block are netlisted and simulated with each PDK package,
   and the waveforms are checked.
2. The installer is built, **installed**, and the installed app runs three checks
   (`tools/ci-check.ts`): an engine self-test, a check in the real window (creates a
   project per PDK, simulates, saves and re-opens it), and a live AI-agent edit check
   (`latchworks mcp --project <folder>` patches an open schematic while the window applies,
   undoes and saves it).
3. On Linux, headless browser tests build and simulate an inverter with the mouse and
   keyboard on each PDK, test multiplayer editing through a relay, exercise comments,
   the job queue, review mode and live AI agent edits, import GDS into the layout editor,
   and click through the ribbon, browser and netlist viewer.

Not checked automatically: how the window looks on Windows and macOS (only that it
works), and opening the xschem export in xschem itself.

## Documents

- [Building from source](docs/building.md) on Windows, macOS and Linux
- [Developer and AI-agent guide](AGENTS.md)
- [PDK package format](docs/pdk-package-format.md), with SKY130 as the worked example
- [Correlation of the built-in DRC, LVS and PEX with Magic, KLayout and Netgen](docs/correlation.md) (`node tools/correlation.ts`)
- [Phase 0 research report](docs/phase0-research.md) and the [Phase 2 plan](docs/phase2-plan.md)
- [Third-party notices](THIRD-PARTY-NOTICES.md)

## Engine results

One PDK-agnostic circuit ([`examples/nand2.circuit.json`](examples/nand2.circuit.json))
simulated by native ngspice 47 with each PDK package; only the package differs.

| PDK | VDD | tpHL | tpLH | Simulation time |
|---|---|---|---|---|
| SKY130 | 1.8 V | 43.2 ps | 28.9 ps | under 0.1 s |
| GF180MCU | 3.3 V | 60.0 ps | 39.7 ps | under 0.1 s |
| IHP SG13G2 | 1.2 V | 56.8 ps | 29.9 ps | about 0.15 s |

(Times measured on Linux.) Linux and macOS agree to six digits; Windows differs by less
than 0.01 %. SKY130 used to take 10 to 24 s because ngspice read the whole model
library; the package now includes only the files its transistors need, with identical
results.

## Repository

```
app/       the desktop app: React UI (app/src) and Rust backend (app/src-tauri)
core/      netlister, simulator runners, raw files, measurements, layout/DRC/LVS/PEX,
           optimizer, lint, tapeout
pdks/      one folder per PDK package
relay/     self-hostable relay for live sessions
tools/     CLI, MCP server, setup (pinned downloads, plug-in builds), bundling, CI checks
test/      unit tests and simulator tests
skills/    agent skill for designing with Latchworks
website/   project website and download page (hosted on Vercel at https://latchworks.org/)
docs/      reports, plans, build guide, screenshots
```

See [AGENTS.md](AGENTS.md) for how to run each test suite, the CLI and the MCP server.

Nothing in `app/` or `core/` names a PDK: everything a process needs comes from its
package in `pdks/`.

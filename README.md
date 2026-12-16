<p align="center">
  <img src="assets/icon.svg" width="96" height="96" alt="Latchworks">
</p>

<h1 align="center">Latchworks</h1>

<p align="center">
  The design environment for open-source PDKs.<br>
  Schematic, simulation, layout, verification and tapeout in one desktop app.
</p>

<p align="center">
  <a href="https://latchworks.org/">Website</a> ·
  <a href="https://github.com/HugoPaj/latchworks/releases/latest">Download</a> ·
  <a href="docs/building.md">Build from source</a> ·
  <a href="AGENTS.md">Developer and AI-agent guide</a>
</p>

![The schematic workspace with a simulated inverter](docs/screenshots/editor-dark.png)

Latchworks is where you draw, simulate, lay out and tape out an analog or mixed-signal design
on SKY130, GF180MCU or IHP SG13G2. It is the environment, not the engines. Simulation runs on
ngspice, Xyce or VACASK. Sign-off runs the foundry's own decks in Magic, KLayout and Netgen.
Synthesis runs on Yosys, and EM on FastHenry and openEMS. Each of these is a separate program,
which Latchworks drives through the standard files it already reads and writes. The installer
includes the ones most designs need, so there is no Docker, Linux desktop or terminal to set up.

The aim is one app in place of the usual xschem, Magic and scripts, with the same trusted engines
underneath, and a design that can leave in standard files whenever someone else needs it. A
headless CLI, a Tcl console and an MCP server cover CI, scripting and AI agents. Free and open
source (Apache-2.0).

**Status:** schematic to layout to tapeout bundle works end to end. Installers for
Windows, macOS and Linux are built and tested by GitHub Actions on every push, and each
`v*` tag publishes them as a [GitHub release](https://github.com/HugoPaj/latchworks/releases).
Nothing designed with it has been fabricated yet.

## How it fits together

```mermaid
flowchart LR
  PDK["PDK package<br/>models, layers, rules,<br/>decks, cells"]
  subgraph LW["Latchworks"]
    ED["Schematic, layout and<br/>digital workspaces"]
    TB["Test benches, corners,<br/>specs, experiments"]
    RV["Waveforms and<br/>results"]
  end
  SIM["ngspice · Xyce · VACASK"]
  SO["Magic · KLayout · Netgen"]
  EM["FastHenry · openEMS · Palace"]
  DIG["Yosys"]
  ED --> TB
  TB -- "SPICE netlist" --> SIM
  SIM -- "raw / .prn" --> RV
  ED -- "GDS, CDL" --> SO
  SO -- "reports" --> ED
  ED -- "EM deck" --> EM
  EM -- "Touchstone" --> TB
  ED -- "Verilog, Liberty" --> DIG
  PDK --> LW
  PDK --> SIM
  PDK --> SO
```

| Layer | What Latchworks does | Separate programs it runs | Interface |
|---|---|---|---|
| Design entry | Schematic, layout and digital workspaces | none | A project folder of readable JSON ([format and compatibility](docs/compatibility.md)) |
| Test benches | Analyses, corners, specs, Monte Carlo, optimizer, run history | none | Specs export as CACE |
| Simulation | Writes the netlist, adapts it per engine, reads the results | ngspice 47 (bundled); Xyce and VACASK (your own build) | SPICE netlist in; raw or `.prn` out |
| Sign-off | Builds one job per foundry deck and reads its report | Magic, KLayout, Netgen (bundled) with the foundry's decks | GDS and SPICE/CDL in; the tool's report out |
| Extraction | Built-in PEX for feedback while you edit | Magic for the foundry's extraction | SPICE |
| EM | Writes the deck and reads the result back as a model | FastHenry, openEMS, Palace (your own builds) | Touchstone, RLCK subcircuit |
| Digital | Placement, clock tree, routing, timing for small blocks | Yosys (bundled as WebAssembly) | Verilog, LEF/DEF, Liberty, SPEF, SDF |
| Process | Reads the package; nothing in the code names a PDK | none | [`pdk.json`](docs/pdk-package-format.md), with the foundry's models, decks and cells |

Each program is found in this order: an environment variable (`LATCHWORKS_MAGIC`,
`LATCHWORKS_XYCE` and so on), then an installed add-on, then the copy bundled with the app, then
`PATH`. You can always point Latchworks at your own build. If you know commercial flows: the
workspaces play the role of Custom Compiler, the test benches the role of PrimeWave, and the open
tools underneath fill the PrimeSim, IC Validator and StarRC roles.

### Built-in checks and sign-off

Latchworks has its own DRC, LVS, parasitic extraction, IR drop and EM checks. They run on every
edit, in milliseconds, so you see problems as you draw. They do not replace sign-off. Sign-off is
always the foundry's own decks in the foundry's own tools (Verify → Sign-off, or `cli signoff`).
The [correlation table](docs/correlation.md) compares the built-in checks with Magic, KLayout and
Netgen on every starter circuit and on broken layouts, disagreements included.

### What Latchworks is not

- **Not a simulator.** It writes netlists and reads results; the numbers come from ngspice, Xyce
  or VACASK.
- **Not a sign-off tool.** Its built-in checks are for feedback while you edit. Tapeout is judged
  by the foundry's decks.
- **Not a full-chip digital flow.** The digital workspace hardens small blocks, such as a counter
  or a SAR's logic, to place beside analog ones.
- **Not a closed format.** A project is a folder of readable files, and everything in it exports
  to standard formats.

### Ways in and out

- **Import:** xschem schematics, GDSII and OASIS, SPICE subcircuits, hardened macros (GDS, LEF,
  CDL, Liberty), CACE specs.
- **Export:** SPICE, xschem, GDSII, OASIS, LEF, Liberty, Touchstone, CACE, and tapeout bundles for
  Tiny Tapeout's analog tile and Caravel's analog user area.
- **Automation:** the CLI (`latchworks cli …` in the installed app, `node tools/cli.ts …` in a
  checkout; `--json` and fixed exit codes), a Tcl console with Magic's layout commands, and an MCP
  server for AI agents ([AGENTS.md](AGENTS.md)).
- **IIC-OSIC-TOOLS:** Latchworks runs inside that Docker image, with its own programs or the
  image's ([docs/iic-osic-tools.md](docs/iic-osic-tools.md)).
- **Reproducible work:** a project can pin the PDK, simulator and tool versions it was made with,
  and older project folders always open ([docs/compatibility.md](docs/compatibility.md)).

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

The full list, with the details, is in [docs/features.md](docs/features.md).

**Capture and simulate**
- Three processes in the installer (SKY130, GF180MCU, IHP SG13G2), starter circuits sized for each,
  and a guided tour.
- Every device the PDK models, ideal parts, sources, macros and Verilog blocks; hierarchy, buses
  and design variables; live checks, each with a fix.
- Transient, operating point, DC, AC, noise, loop gain, S-parameters, pole-zero, sweeps, Monte
  Carlo and Verilog co-simulation, plus harmonic balance on Xyce and oscillator phase noise.
- Named test benches per cell, specs across corners, temperatures, supplies and Monte Carlo with
  yield and Cpk, run history and a job queue.
- Waveforms with cursors, FFT, eye, XY and Smith views, and operating points drawn beside each
  device.
- gm/ID sizing, an optimizer, sensitivity and noise tornadoes, mismatch contributions, analog lint
  and interactive tuning.

**Layout and tapeout**
- Layout generated from the schematic on the PDK's real layers and rules, with matched groups,
  symmetry and net width rules; full editing, hierarchy, assisted routing and a Tcl console.
- Live DRC, LVS and parasitics; post-layout simulation with the extracted layout, and nets ranked
  by how much they move each spec.
- Foundry sign-off from the ribbon: DRC, LVS and antenna decks in Magic, KLayout and Netgen,
  which come with the app on every OS.
- Chip finishing: density and dummy fill, pad rings (IHP SG13G2, SKY130), IHP's seal ring, and
  shuttle harnesses for Tiny Tapeout's analog tile and Caravel's analog user area.
- RF layout: spiral inductors, transformers, transmission lines and probe frames, with EM models
  that go back into the schematic.
- A digital workspace from RTL to a signed-off macro on each package's standard cells, placed in
  analog layouts as an opaque cell.
- A [test chip](examples/tt-analog-testchip/README.md) for Tiny Tapeout's SKY130 analog tile, built
  with Latchworks alone, which passes Tiny Tapeout's own precheck.

**Together, and with AI agents**
- Live sessions with everyone's pointer and selection shown, end-to-end encrypted, through a relay
  you host ([`relay/`](relay/README.md)).
- An MCP server so Claude, Codex, Cursor or Antigravity can work on a project, or join a live
  session as a peer; review mode holds an agent's edits as a proposal until you accept them.
- Comments pinned to parts, nets or layout spots; version comparison for schematics and layouts;
  crash recovery.

## Not there yet

The full list is in [docs/limitations.md](docs/limitations.md). The main gaps:

- Foundry sign-off covers 82 of the 86 devices; the rest are marked in each PDK package with the
  reason.
- GF180MCU has no pad library or seal ring in Latchworks, and SKY130 no seal ring. Some foundry
  decks do not compare every device parameter; the limitations page says which.
- The digital flow is for small blocks, not full-chip digital.
- There is no hosted relay or accounts for live sessions yet: you run the relay yourself.
- There is no small-signal phase noise (no `.hbnoise` or `.pnoise`); phase noise comes from a
  transient with device noise injected. VACASK's harmonic balance is not driven yet.
- New simulators and check tools are added in TypeScript; there is no plug-in format yet
  ([plan](docs/ecosystem-plan.md)).
- Nothing has been submitted to a shuttle or fabricated.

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

Every week, the CLI also runs inside a pinned IIC-OSIC-TOOLS image, both with its own programs and
with the image's Magic, KLayout, Netgen, ngspice and Xyce (`.github/workflows/iic-osic-tools.yml`).

Not checked automatically: how the window looks on Windows and macOS (only that it
works), and opening the xschem export in xschem itself.

## Documents

- [Features](docs/features.md), everything in detail, and [limitations](docs/limitations.md)
- [Building from source](docs/building.md) on Windows, macOS and Linux
- [Developer and AI-agent guide](AGENTS.md)
- [PDK package format](docs/pdk-package-format.md), with SKY130 as the worked example
- [Correlation of the built-in DRC, LVS and PEX with Magic, KLayout and Netgen](docs/correlation.md) (`node tools/correlation.ts`)
- [Compatibility](docs/compatibility.md): project formats, migrations, version pinning
- [Latchworks inside IIC-OSIC-TOOLS](docs/iic-osic-tools.md)
- [Ecosystem plan](docs/ecosystem-plan.md): plug-ins, foundry content, scripting (draft)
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

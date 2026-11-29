<p align="center">
  <img src="assets/icon.svg" width="96" height="96" alt="Latchworks">
</p>

<h1 align="center">Latchworks</h1>

<p align="center">
  An integrated-circuit design suite for open-source PDKs.<br>
  Schematic, simulation, layout, verification and tapeout in one desktop app.
</p>

<p align="center">
  <a href="https://latchworks-eda.vercel.app/">Website</a> ·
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
  floating properties, and a **results dock** with waveforms, checks, operating points
  and specs.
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
  chosen engine has it: Xyce, in the browser build and the CLI.
- **Waveforms** with cursors, measurements, FFT, eye and XY views, gain/phase and Smith
  plots, PNG/CSV export;
  **operating points** (region, currents, gm) drawn beside every device.
- **Specs** across corners × temperatures × supplies × Monte Carlo, with worst case,
  yield and Cpk, and CACE YAML import/export.
- **Design assistants:** gm/ID sizing, a sizing optimizer, sensitivity and per-device
  noise tornado, SOA/EM analog lint, and PDK migration between processes.

**Layout and tapeout**
- **Layout workspace:** layout generated from the schematic on the PDK's real mask layers
  and design rules, with editing (rectangles, polygons, paths, via stacks, stretch, align,
  distribute and arrays, all snapped to the PDK grid and undoable), rulers, ratsnest and
  schematic ⇄ layout cross-probing;
  live **DRC**, **LVS** and **parasitic extraction** (the PDK's own sheet resistances and
  capacitances) with a pre- vs post-layout spec comparison. Ties are placed along long
  devices to meet the PDK's latch-up distance, which DRC checks. LVS is **incomplete**, not
  clean, while ideal parts inside the cell (R, C, L, op-amps) have no layout; it lists them
  with what to do. Sources, probes and loads on the cell's pins are the testbench, and any
  other part can be marked **Off chip** in its properties.
- **Foundry sign-off from the ribbon:** Verify → Sign-off runs the PDK's own decks in
  Magic, KLayout and Netgen when they are installed, and lists their violations beside
  the built-in ones, each with its place and a fix. The generated transistor cells are
  clean in those decks on SKY130, GF180MCU and IHP SG13G2. The
  [correlation table](docs/correlation.md) compares the built-in DRC, LVS and PEX with
  Magic, KLayout and Netgen on every starter circuit and on deliberately broken layouts,
  disagreements included; CI reruns it.
- **Digital flow workspace:** RTL → GDS for small Verilog blocks (synthesis, placement and routing on
  an abstract cell library; floorplan-accurate, not foundry sign-off).
- **Export:** SPICE, xschem `.sch`/`.sym` (and import), GDSII, LEF and Liberty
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
- **Headless CLI** (`node tools/cli.ts check|sim|verify|signoff|export|migrate`) for CI.
- **Compare versions** from kept versions or git history; **plain files** (a project is
  a folder of readable JSON that records the PDK and its version).
- **Crash recovery:** changes that have not reached the project folder are kept aside until
  they do; after a crash the next start offers to recover or discard them, and a panel that
  fails to draw shows a notice with "Reload this panel" instead of taking the window down.

### Not there yet

Foundry sign-off covers the transistors: resistors, capacitors, diodes and bipolars are
drawn as placeholders (the app says so on every layout that has one), so use the
foundry's cells for those. Magic, KLayout and Netgen are not bundled; the app runs the
copies you have installed. GF180MCU has sign-off DRC but no sign-off LVS yet. Antenna,
density and fill are chip-level steps Latchworks does not do, and the digital flow uses
an abstract cell library, not a foundry one. There is no hosted relay
or accounts for live sessions yet: you run the relay yourself. Some PDK devices are left
out (for example extended-drain and RF devices, and ESD devices on GF180MCU, whose pinned
models have none); the PDK package files list what is in. The layout editor has no
hierarchy editing (placing or descending into sub-cells) yet. Harmonic balance is
checked against the output format Xyce documents, not yet against a real Xyce run, and
the desktop app runs the bundled ngspice only.

## How it is checked

Every push, on Windows Server 2025, Ubuntu 24.04 and macOS (Apple silicon):

0. `npm test` (every unit suite) and the app's type-check, tests and web build.
1. `npm run test:engine`: a NAND2, the tutorial inverter (transient and operating
   point) and a NAND2 used as a block are netlisted and simulated with each PDK package,
   and the waveforms are checked.
2. The installer is built, **installed**, and the installed app is run twice: an engine
   self-test, and a check in the real window that creates a project per PDK, simulates,
   saves and re-opens it.
3. On Linux, a headless browser also builds and simulates an inverter with the mouse and
   keyboard on each PDK, and clicks through the ribbon, the browser and the netlist viewer.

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
website/   project website and download page (GitHub Pages)
docs/      reports, plans, build guide, screenshots
```

See [AGENTS.md](AGENTS.md) for how to run each test suite, the CLI and the MCP server.

Nothing in `app/` or `core/` names a PDK: everything a process needs comes from its
package in `pdks/`.

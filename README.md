<img src="app/public/icon.svg" width="64" height="64" alt="">

# Latchworks

An integrated-circuit design suite for open-source PDKs, meant to replace the
xschem/ngspice-in-a-container workflow (and the Cadence-style experience it imitates)
with one modern desktop app: schematic capture, simulation and verification, layout,
and tapeout export. Its own UI, with the simulators running invisibly underneath. No
Docker, no Linux desktop, no terminal, and a headless CLI and MCP server for CI and AI
agents. Free and open source (Apache-2.0).

**Status:** schematic to layout to tapeout bundle works end to end. Installers for
Windows, macOS and Linux are built and tested by GitHub Actions on every push; download
them from the latest run of the **Build and test** workflow.

![The editor with a simulated inverter](docs/screenshots/editor-dark.png)

The interface follows the pattern of current CAD tools: a title row with the File menu
and one tab per schematic, a ribbon that holds every function in named groups (Draw,
Edit, Simulate, View, Export, Help), a browser tree of the project (schematics,
transistors, sources, pins, nets), floating properties, and a results dock. Every ribbon
button is also a keyboard shortcut and an entry in the command search (`Ctrl+K`).

## What it does today

**Capture and structure**
- **Pick a process in plain language.** SKY130, GF180MCU and IHP SG13G2 are inside the
  installer; the picker says what each is good for and whether you can get a chip made.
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
- **Waveforms** with cursors, measurements, gain/phase and Smith plots, PNG/CSV export;
  **operating points** (region, currents, gm) drawn beside every device.
- **Specs** across corners × temperatures × supplies × Monte Carlo, with worst case,
  yield and Cpk, and CACE YAML import/export.
- **Design assistants:** gm/ID sizing, a sizing optimizer, sensitivity and per-device
  noise tornado, SOA/EM analog lint, and PDK migration between processes.

**Layout and tapeout**
- **Interactive layout** generated from the schematic, with editing, rulers, ratsnest,
  and schematic ⇄ layout cross-probing; **DRC**, **LVS** and **parasitic extraction**
  with a pre- vs post-layout spec comparison.
- **Digital RTL → GDS** for small Verilog blocks (synthesis, placement and routing on
  an abstract cell library; floorplan-accurate, not foundry sign-off).
- **Export:** SPICE, xschem `.sch`/`.sym` (and import), GDSII, LEF and Liberty
  abstracts, Touchstone `.s2p`, and a shuttle **tapeout ZIP** bundle.

**Together, and with AI agents**
- **Live sessions.** Share a link and edit together with everyone's pointer and
  selection shown; undo is per person. The relay in [`relay/`](relay/README.md) is
  self-hosted.
- **MCP server** (`tools/mcp-server.ts`) so Claude, Codex, Cursor or Antigravity can
  work on a project folder, or **join your live session as a peer** with its own cursor
  and undo history. Export → Together → AI Agent writes the client config and copies a
  compact design brief (failing checks and specs, OP warnings, DRC/LVS). See
  [AGENTS.md](AGENTS.md).
- **Headless CLI** (`node tools/cli.ts check|sim|verify|export|migrate`) for CI.
- **Compare versions** from kept versions or git history; **plain files** (a project is
  a folder of readable JSON that records the PDK and its version).

The ribbon holds every function; each button is also a shortcut and an entry in the
command search (`Ctrl+K`). Light and dark themes, and an optional guided tour.

| Choosing a process | Light theme |
|---|---|
| ![PDK picker](docs/screenshots/pdk-picker.png) | ![Light theme](docs/screenshots/editor-light.png) |

### Not there yet

Layout DRC/LVS/PEX and the digital flow are Latchworks' own implementations, not foundry
sign-off decks: run Magic/KLayout/Netgen before a real tapeout. There is no hosted relay
or accounts for live sessions yet: you run the relay yourself. Some PDK devices are left
out (for example extended-drain, RF and ESD devices); the PDK package files list what is in.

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
docs/      reports, plans, build guide
```

See [AGENTS.md](AGENTS.md) for how to run each test suite, the CLI and the MCP server.

Nothing in `app/` or `core/` names a PDK: everything a process needs comes from its
package in `pdks/`.

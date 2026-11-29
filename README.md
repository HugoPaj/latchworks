<img src="app/public/icon.svg" width="64" height="64" alt="">

# Latchworks

An integrated-circuit design tool for open-source PDKs, meant to replace the
xschem/ngspice-in-a-container workflow (and the Cadence-style experience it imitates)
with one modern desktop app: schematic capture, design checks, simulation and waveforms.
Its own UI, with ngspice running invisibly underneath. No Docker, no Linux desktop, no
terminal. Free and open source (Apache-2.0).

**Status:** first working version (schematic to waveform). Installers for Windows,
macOS and Linux are built and tested by GitHub Actions on every push; download them
from the latest run of the **Build and test** workflow. Layout, synthesis and
place-and-route are later phases.

![The editor with a simulated inverter](docs/screenshots/editor-dark.png)

The interface follows the pattern of current CAD tools: a title row with the File menu
and one tab per schematic, a ribbon that holds every function in named groups (Draw,
Edit, Simulate, View, Export, Help), a browser tree of the project (schematics,
transistors, sources, pins, nets), floating properties, and a results dock. Every ribbon
button is also a keyboard shortcut and an entry in the command search (`Ctrl+K`).

## What it does today

- **Pick a process in plain language.** SKY130, GF180MCU and IHP SG13G2 are all inside
  the installer; the picker says what each is good for and whether you can get a chip made.
- **Draw.** Every device the bundled PDK models can simulate (transistors, resistors,
  capacitors, diodes, bipolars), ideal R, L and C, voltage and current sources (DC, pulse,
  sine, piecewise-linear), ground, supply, wires, wire names, input and output pins. Pins
  snap, nets are named for you, sizes are edited in a side panel that knows the PDK's limits.
- **Live checks.** Floating gates and bulks, bulk on the wrong net, over-voltage,
  duplicate pin names, unconnected outputs, missing ground, each with how to fix it.
- **Simulate with one button** (or after every edit): transient, operating point, DC
  sweep, AC, noise, parameter and temperature sweeps and Monte Carlo, each set up in a
  form, with a corner dropdown and a Stop button. Model files and simulator plug-ins are
  never visible.
- **Waveforms.** Click a net to plot it; every simulator point is drawn; cursors, drag to
  zoom, stacked or overlaid traces, gain and phase plots, measurements, PNG and CSV export.
- **Operating points on the drawing.** Region, currents, voltages and gm beside every
  device, plus a sortable table.
- **Specs.** Save measurements with limits and run them across corners, temperatures and
  supplies in one click; a table shows pass or fail and the worst case.
- **Compare versions.** See what changed between two versions of a schematic, side by
  side or overlaid, from kept versions or git history, and tell a move from a rewire.
- **Work together.** Share a link and edit the same schematic live, with each person's
  pointer and selection shown. The relay in [`relay/`](relay/README.md) can be self-hosted.
- **Blocks.** Any schematic with pins can be placed inside another, with a symbol drawn
  for you.
- **Plain files.** A project is a normal folder of readable JSON that records the PDK
  and its version. Export a SPICE netlist or xschem `.sch`/`.sym` files.
- **See what the simulator sees.** The generated SPICE netlist and the ngspice log are one
  click away (Simulate → Netlist).
- **Browser.** Jump to any part, select a net, or plot it with the eye icon.
- Light and dark themes, undo/redo, a shortcut sheet (`?`), and an optional five-minute
  guided tour (Help → Guided Tour) for people new to the tool.

| Choosing a process | Light theme |
|---|---|
| ![PDK picker](docs/screenshots/pdk-picker.png) | ![Light theme](docs/screenshots/editor-light.png) |

### Not there yet

Layout, synthesis and place-and-route are later phases. There is no hosted relay or
accounts for live sessions yet: you run the relay yourself. Some PDK devices are left out
(for example extended-drain, RF and ESD devices); the PDK package files list what is in.

## How it is checked

Every push, on Windows Server 2025, Ubuntu 24.04 and macOS (Apple silicon):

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

## Layout

```
app/       the desktop app: React UI (app/src) and Rust backend (app/src-tauri)
core/      circuit model, netlister, ngspice runner, raw-file reader, measurements
pdks/      one folder per PDK package
tools/     setup (pinned downloads, plug-in builds), bundling, CI checks, dev backend
test/      unit tests and simulator tests
docs/      reports, plans, build guide
```

Nothing in `app/` or `core/` names a PDK: everything a process needs comes from its
package in `pdks/`.

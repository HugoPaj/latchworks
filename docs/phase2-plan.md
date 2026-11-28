# Phase 2 plan (MVP), for approval

> Approved and built. This is the plan as written before the work; the README describes what exists.

Nothing here is built yet. The engine layer from the spike (`core/`, `pdks/`) is the
foundation it sits on.

## Architecture

```
┌──────────────────────────── Tauri window (web UI, TypeScript) ───────────────────────────┐
│  Screens: Welcome · PDK picker · Editor · Waveforms · Tutorial                           │
│                                                                                           │
│  Document store   one project in memory, every change is a command (undo/redo, autosave) │
│  core/            circuit model · connectivity (nets) · netlister · design checks ·      │
│                   PDK package loader · measurements           ← exists, extended         │
│  Canvas           Canvas2D schematic renderer and tools                                  │
│  Plots            uPlot waveform viewer                                                  │
│                                                                                           │
│  bridge.ts        the only file that talks to the backend (keeps the UI shell-agnostic)  │
└───────────────────────────────────────────┬───────────────────────────────────────────────┘
                                            │ commands and events
┌───────────────────────────────────────────┴───────────────────────────────────────────────┐
│  Rust backend                                                                             │
│  sim        start / cancel ngspice per run folder, stream progress, map errors            │
│  waves      read raw files, keep full data, serve min/max-per-pixel windows to the UI     │
│  pdk        download, verify SHA-256, unpack and version PDK archives                     │
│  project    read / write the project folder, file watching, exports                       │
└───────────────────────────────────────────┬───────────────────────────────────────────────┘
                                            │
                    ngspice (bundled side-car) + PDK data folder (models, plug-ins)
```

Decisions:

- **Design checks and netlisting run in the UI process** (TypeScript), so they are
  instant on every edit and share one implementation with the tests.
- **Simulation is a job**: netlist in, run folder, raw file out. Live re-run after an
  edit is the same job, debounced and cancellable. `libngspice` streaming is a later
  optimisation, not needed for the MVP.
- **Errors are translated.** A table maps known ngspice messages (model not found for
  this size, singular matrix, timestep too small, unknown subcircuit) to a sentence
  and a suggested fix. The raw log is behind "Details".
- **Every edit is a command** with an inverse, which gives undo/redo everywhere and
  makes autosave trivial.

## Project files

A normal folder the user picks:

```
my-chip/
  project.json          name, PDK id and version, corner, list of cells
  cells/
    inverter.cell.json  schematic: instances, wires, labels, pins, sources, analyses
    nand2.cell.json
  symbols/
    nand2.symbol.json   auto-generated symbol for a cell used as a block
  sim/                  last results (can be deleted; not needed to reopen)
```

JSON, stable key order, one item per line where practical, so diffs are readable. The
cell file extends the circuit format the spike already uses with positions and wires.

Exports: SPICE netlist (exists), xschem `.sch`/`.sym` (each PDK package gains an
`xschem` mapping per device), PNG and CSV from the waveform viewer.

## Screens

1. **Welcome**: recent projects, New project, Open folder, "Start the 5-minute tutorial".
2. **New project / PDK picker**: three cards driven entirely by package text. Each
   shows the name, one-sentence summary, "good for" list, core voltage, and a
   "Can I make a real chip?" line with shuttle links. Intent shortcuts at the top
   ("I'm learning", "I want a real chip", "Analog or higher voltage") highlight the
   matching card. Picking a PDK not yet installed shows size and a Download button
   with progress.
3. **Editor** (main screen):
   - Left: parts palette from the PDK package (transistors) plus built-ins (voltage
     source DC/pulse, ground, VDD, input pin, output pin, net label, blocks from this
     project). Search box; number keys 1-9 place frequent parts.
   - Centre: canvas. Grid snap, pins snap to pins and wires, orthogonal wires with
     automatic junctions, drag keeps wires attached, nets named automatically and
     renamable by label.
   - Right: properties of the selection. Number fields with units, steppers and the
     PDK's limits shown inline; no attribute text.
   - Bottom drawer: **Checks** (live list; click to zoom to the problem; each has a
     "how to fix" line and, where safe, a one-click fix such as "connect bulk to
     ground") and **Waveforms**.
   - Top bar: project and cell name, corner dropdown, Simulate button with a
     "re-run on edit" toggle, analysis settings (transient: stop time and step;
     operating point), theme, `?` for the shortcut sheet, command palette on Ctrl+K.
4. **Waveform viewer** (bottom drawer, can be maximised or split beside the canvas):
   click a net on the schematic to add or remove its trace; overlay or stacked
   digital-style lanes; two cursors with delta time and values; box zoom, wheel zoom,
   fit; trace list with colour and visibility; export PNG and CSV. Operating-point
   results appear as voltage tags on the schematic.
5. **Block view**: "Make this a block" on a cell with pins generates a symbol (inputs
   left, outputs right, name in the middle), editable later. Double-click a block
   instance to descend; breadcrumb to go back.
6. **Tutorial**: a side panel of steps for "build an inverter and simulate it", using
   the picked PDK's default devices and supply. Each step highlights the control to
   use and completes by observing the document, not by clicking Next.

## Design checks (driven by the PDK package)

| Check | Source of truth | Fix text |
|---|---|---|
| Floating pin, gate or bulk | connectivity | "Connect this pin, or delete the part." |
| Bulk on the wrong net | `rules.bulk` | from the package, with one-click fix |
| Voltage above device rating | `supplies[].max`, `devices[].ratings`, source values | "This transistor is rated for 1.95 V; the supply on this net is 3.3 V." |
| Duplicate pin or label names | document | "Two pins are named A. Rename one." |
| Unconnected output pin | connectivity | "Nothing drives this output." |
| No ground | document | "Add a ground symbol; the simulator needs a 0 V reference." |
| Net with no DC path to ground | connectivity | "This net is only connected to gates." |
| Parameter outside limits | `devices[].params` | "Width must be between 0.42 and 100 µm." |

Errors block Simulate with an explanation; warnings do not.

## UX rules

Light and dark themes from one token set. Every action is in a menu or palette and has
a visible shortcut. Undo/redo covers every edit including property changes. No dialogs
that point at system folders: file pickers open in the project folder. Simulation never
blocks the UI.

## Build order

Each step ends with something you can run and judge.

1. **App shell**: Tauri project, themes, bridge, ngspice side-car wired in; a hidden
   dev page that runs the NAND2 example and plots Y. Proves the stack end to end on
   Windows, and is where the Linux WebView risk is measured.
2. **Editor core**: canvas, place/move/rotate/delete, wires with snapping and
   junctions, automatic nets, labels, undo/redo, save and load.
3. **PDK picker, palette, properties panel**, with PDK download.
4. **Checks drawer**, live.
5. **Simulate button, corner dropdown, waveform viewer**, error translation.
6. **Tutorial.**
7. **Hierarchy**: blocks and generated symbols.
8. **Exports**: SPICE, xschem, PNG, CSV.
9. **Packaging**: signed installers for Windows, macOS and Linux; PDK archives built
   and published by CI; build instructions for all three OSes.

Steps 1 to 6 are a usable product for the inverter tutorial; 7 to 9 complete the MVP.

## Open questions for you

1. **Licence of the app itself.** Open source or closed? It decides how ngspice's LGPL
   parts and the PSP "no charge for the model" clause are handled, and whether GPL
   code can ever be linked in.
2. **Offline first run.** Should the installer optionally include one PDK (GF180MCU and
   IHP are under 1 MB each; SKY130 is 52 MB) so the tutorial works with no network?
3. **UI framework.** I would use React with a plain store; say so if you prefer Svelte
   or Solid.
4. **Code signing.** Windows and macOS installers need paid certificates to avoid
   security warnings. Needed before any public release, not before then.

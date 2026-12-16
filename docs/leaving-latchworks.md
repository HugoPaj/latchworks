# Leaving Latchworks

Everything you make in Latchworks can be taken to other tools. This page lists each file Latchworks
writes, the tools that read it, and the test that proves it. A file without a test against the
other tool says so.

The CLI commands below also run as `latchworks cli …` in the installed app. Each has an MCP tool
with the same arguments (`export_design`, `build_tapeout_bundle`, `import_hardened_macro`).

## The project folder

| File | What it is | Read by |
|---|---|---|
| `project.json`, `cells/<cell>.cell.json` | The project and each cell: schematic, test benches, specs, layout, constraints. Plain JSON, `latchworks.project/<n>` (docs/compatibility.md) | Any JSON reader. Every later Latchworks release reads it. |
| `rtl/<file>.v`, `.sv`, `.vh`, `.svh`, `.sdc` | The Digital workspace's RTL and constraints, as written | Any HDL tool: Yosys, Verilator, Icarus, LibreLane |
| `macros/<cell>/` | A hardened or imported macro: `<cell>.gds`, `.lef`, `.cdl` (powered), `.lib`, optional `.v`, `.spef`, `.sdf`, `.xspice.cir`, `macro.json` | KLayout and Magic (GDS), OpenROAD and LibreLane (LEF, Liberty as a macro), Netgen (CDL), OpenSTA (Liberty, SPEF, SDF), ngspice (XSPICE) |

The folder is yours: it is ordinary files that version control handles. `.latchworks/` holds local
working data only (run history, backups, experiments) and ignores itself in git.

## Schematics and simulation

| Export | Command | Files | Read by | Proven by |
|---|---|---|---|---|
| xschem | `cli export <dir> --format xschem --out <d>` | `<cell>.sch`, `.sym` for each block | xschem; read back by `cli import-xschem` | `test/round-trip-matrix.test.ts` (every template out and back), `test/dogfood-sky130-xschem-ota-engine.test.ts` (an xschem OTA in through MCP) |
| SPICE netlist | `--format spice` | `<cell>.spice` | ngspice; Xyce and VACASK read the same netlist through their adapters | every `*-engine.test.ts` that simulates |
| CACE | `--format cace` | `cace.yaml` and the test benches as xschem schematics | CACE 2.x (`cace_format: 5.2`) | the format in `test/track4-tapeout-engine.test.ts`; not run under CACE itself |
| Touchstone | the PEX drawer's EM section, `cli em` | `<cell>_<solver>.s<N>p` | any S-parameter reader (scikit-rf, Qucs, ngspice through its SPICE model) | `test/track4-tapeout-engine.test.ts`, `test/em-job.test.ts` |

What xschem has no symbol for (an RF port, a transmission line, an S-parameter or Verilog block)
is left out with a note naming it (`xschemLeftOut`).

## Layout

| Export | Command | Files | Read by | Proven by |
|---|---|---|---|---|
| GDSII | `--format gds` | `<cell>.gds`, one structure per cell, the foundry's cells copied as they are | KLayout, Magic, every foundry flow | the foundry decks on it in `test/signoff-engine.test.ts`; KLayout with the layer properties in `test/ways-out-engine.test.ts` |
| OASIS | `--format oasis` | `<cell>.oas` | KLayout | `test/oasis-engine.test.ts` (KLayout compares it with the GDSII) |
| KLayout layer properties | `--format lyp` | `<pdk>.lyp`: every layer/datatype the export writes, with the package's name and colour | KLayout (File → Load Layer Properties, or `klayout -l <pdk>.lyp file.gds`) | `test/ways-out.test.ts` (every pair the export writes is named), `test/ways-out-engine.test.ts` (KLayout loads both and draws the view, on each package) |
| Magic `.mag` | the Tcl console's `save` (`cli script`) | `<cell>.mag`: metal, local interconnect, poly and well paint, port labels with their index, class and use, `FIXED_BBOX` | Magic, with the package's tech | `test/ways-out-engine.test.ts`: Tiny Tapeout's analog template on SKY130 (its ports, clean DRC, Magic's LEF equal to ours), and an IHP cell Magic saves back unchanged |
| LEF | `--format lef` | `<cell>.lef`: outline, pins with their directions, obstructions | OpenROAD, LibreLane, Magic, KLayout | `test/ways-out-engine.test.ts` (the LEF Magic writes from the `.mag` matches ours); not run under OpenROAD |
| Liberty | `--format lib` | `<cell>.lib`, timing estimated from the layout | OpenSTA, Yosys, LibreLane | `test/track4-tapeout-engine.test.ts` (the NLDM tables from ngspice) |

A layout with devices goes to Magic as GDS, not as `.mag`. The `.mag` writer refuses anything
other than the layers above and says what to do. Magic's `lef write` differs from ours in two
known ways: Magic makes a pin from all the metal joined to its label, and gives a ground pin
direction INPUT, where ours gives INOUT.

## Digital blocks

| Export | Command | Files | Read by | Proven by |
|---|---|---|---|---|
| LibreLane design | `--format librelane [--top t] [--clock MHz] [--util 0.5 \| --die WxH]` | `config.json`, `src/` (the RTL and the SDC), `pin_order.cfg` | LibreLane 3 (`librelane config.json`, in IIC-OSIC-TOOLS) | `test/librelane.test.ts` (the config), `test/librelane-engine.test.ts` (LibreLane runs it, when installed) |
| A LibreLane run back in | `cli import-macro <dir> --librelane <runDir> --save` | `macros/<top>/` from the run's final GDS, LEF, Liberty, SPEF and powered netlist | then signed off and placed like any macro | `test/librelane-engine.test.ts`: a real run of a counter is DRC- and LVS-clean under Magic and Netgen, and a miswired netlist fails |

The LibreLane design keeps Harden's choices: inputs on the west edge, outputs on the east, the
package's power grid pitch and width, and the same top routing layer. The package names its
LibreLane PDK and library in `layout.stdCells.librelane`.

## Tapeout

| Export | Command | Files | Read by | Proven by |
|---|---|---|---|---|
| Tapeout bundle | `--format tapeout [--unpack]` | GDS, LEF, Liberty, SPICE (and the KLayout CDL), CACE, a manifest with SHA-256 hashes; with a shuttle harness, what the shuttle's repository takes (`info.yaml`, the Verilog black box, docs) | the shuttle | `test/tt-precheck-engine.test.ts` (Tiny Tapeout's own precheck passes on SKY130 and GF180MCU), `test/cf-precheck-engine.test.ts` (ChipFoundry's precheck on Caravel's analog area, LVS included) |

## Not written

- Cadence formats (OpenAccess, Virtuoso schematics, SKILL). Use GDS, LEF, Liberty and SPICE.
- Magic `.mag` of a full layout with devices. Use GDS.
- KLayout's own `.lylvs`/`.lydrc` decks. The foundry's decks run on the GDS as they are.

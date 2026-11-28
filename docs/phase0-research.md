# Phase 0 research report

Checked on 2026-11-28. Items I could not confirm from a primary source are listed at
the end.

## 1. Build on something, or from scratch?

**Build from scratch. Reuse data and formats, not code.**

| Project | What it is | Why not build on it |
|---|---|---|
| [Revolution EDA](https://github.com/eskiyerli/revolution-eda) | Python/PySide6 schematic, symbol and layout editor, MPL-2.0 core with closed plug-ins. v1.0 in Oct 2026. | Netlists for Xyce, Spectre and VACASK, not ngspice. Virtuoso-style UX. One developer. No macOS build. |
| [Qucs-S](https://github.com/ra3xdh/qucs_s) | C++/Qt6 circuit simulator front end, GPL-2.0, active, native builds for all three OSes. | RF and board-level UX, Qt Widgets, GPL. Its IHP support needs a source build of a dev branch and a bash compile step; I found nobody running it natively on Windows. |
| [Xschem](https://xschem.sourceforge.io/stefan/index.html) | The standard open-PDK schematic editor, C + Tcl/Tk, GPL. | It is the UX this app replaces. Worth reading and writing its `.sch`/`.sym` files. |
| [Mosaic](https://github.com/NyanCAD/Mosaic) | Modern browser schematic editor, ClojureScript, MPL-2.0. | Closest in spirit, but ClojureScript and CouchDB-oriented. Inspiration only. |
| [EEcircuit-engine](https://github.com/eelab-dev/EEcircuit-engine) (was EEsim) | ngspice compiled to WebAssembly, MIT. | Works for bundled BSIM4 subsets, but OSDI plug-ins are native shared libraries with no WASM path, so IHP is out. One maintainer. |
| KiCad, Lepton, CircuitJS, Hdl21, SiliconCompiler | Various | Not IC-oriented, code-first, or not schematic tools. |

What is worth taking:

- xschem's symbol libraries and attribute names, for export compatibility.
- IHP's `.spiceinit` and Verilog-A build recipe (done in the spike).
- From [Flux](https://docs.flux.ai/Introduction/pcb-editor-shortcuts): a context-aware
  shortcut viewer, number-key slots for frequent parts, find-component, copy
  properties between parts, modifier-click to select a whole wire.
- From CircuitJS: results that update as you edit.

## 2. Stack

**Tauri 2, Rust backend, TypeScript UI, native ngspice as a bundled side-car.** Your
default holds.

- Tauri bundles side-car binaries per target and extra resources (DLLs, plug-ins),
  and installers are a few MB against 100 MB+ for Electron
  ([side-cars](https://v2.tauri.app/develop/sidecar/)).
- Windows uses WebView2 (Chromium) and macOS WKWebView; both are fine for canvas work.
- **The one real risk is Linux.** Tauri's own docs warn that WebKitGTK can put
  WebGL/canvas on a slow path and misbehave on NVIDIA
  ([Linux graphics](https://v2.tauri.app/develop/debug/linux-graphics/)). Mitigation:
  render with Canvas2D, not WebGL, and keep the UI free of Tauri-specific calls behind
  one small bridge, so an Electron shell stays possible if Linux proves bad.
- Qt was the realistic alternative (Qucs-S and Revolution EDA use it). It costs UI
  iteration speed and makes a consumer-grade look harder. Native Rust GUIs (egui,
  iced, Slint) would mean building property panels, text and accessibility by hand.

Where code lives:

- **TypeScript core** (`core/`, already started): circuit model, netlister, design
  checks, PDK package loading. It runs in the UI process so checks are instant while
  drawing, and in Node for tests. The spike exercises this code.
- **Rust**: starting and cancelling ngspice, reading raw files and reducing them to
  what the screen can show, file access, PDK downloads with checksum verification.

Libraries:

- Schematic canvas: custom Canvas2D over our own scene model. Schematics are
  thousands of primitives, not millions. React Flow models node-to-node edges, not
  nets with junctions; tldraw needs a paid production licence; Konva and PixiJS add
  weight without solving wiring.
- Waveforms: [uPlot](https://github.com/leeoniya/uPlot) (MIT) fed min/max-per-pixel
  data from Rust.

## 3. Licences and redistribution

| Item | Licence | Bundle in the installer? |
|---|---|---|
| ngspice 47 | Modified BSD; KLU and numparam LGPL-2; OSDI loader MPL-2.0; one code model, `table.cm`, GPL-2+ ([COPYING](https://sourceforge.net/p/ngspice/ngspice/ci/master/tree/COPYING)) | Yes, as a separate executable, with COPYING and a source offer. Leave `table.cm` out; nothing here needs it. |
| SKY130 | Apache-2.0 | Legally yes. Download on demand for size (52 MB of models). |
| GF180MCU | Apache-2.0 | Yes. Under 1 MB. |
| IHP SG13G2 model cards | Apache-2.0 | Yes. Under 1 MB. |
| IHP Verilog-A models | PSP 103.8.2: NXP / CEA-Leti licence (free to redistribute and modify; do not charge for the model itself; acknowledge the developers; keep notices). MOSVAR: similar ASU/Si2 terms. R3: Apache-2.0 with ECL-2.0 parts. VBIC 1.3: no licence text in the file. | Compiled plug-ins can be redistributed with a notices file and the acknowledgements. ngspice itself ships compiled PSP, R3 and MOSVAR. If the app is ever sold, state that the price is not for the models. Hold VBIC back until its terms are clear. |
| OpenVAF-Reloaded | GPL-3.0 | Do not bundle the compiler. Use it at build time and ship the compiled `.osdi` files. No explicit exception covers compiler output, but ngspice (BSD) already distributes OpenVAF-built files. |

**Recommendation:** the installer carries the app and ngspice. Each PDK is a
checksummed download on first use, so the installer stays small and PDK updates do
not need an app release. The app needs a "Licences and acknowledgements" screen per PDK.

## 4. Status of the target PDKs

| | SKY130 | GF180MCU | IHP SG13G2 |
|---|---|---|---|
| Maintained | Models effectively frozen; community-maintained under FOSSi Foundation since Efabless closed | Active under FOSSi; Google's repo archived Sept 2026 | Very active; v0.4.0 on 2026-11-19; IHP still calls it early access |
| Model source | [open_pdks](https://github.com/fossi-foundation/open-pdks) builds via [ciel](https://github.com/fossi-foundation/ciel) | [gf180mcu_fd_pr](https://github.com/fossi-foundation/globalfoundries-pdk-libs-gf180mcu_fd_pr) | [IHP-Open-PDK](https://github.com/IHP-GmbH/IHP-Open-PDK) |
| Shuttles today | [ChipFoundry](https://chipfoundry.io/) (about $15k for 15 mm², next tapeout 2026-12-07); [Tiny Tapeout](https://tinytapeout.com/runs) SKY runs | [wafer.space](https://wafer.space/) ($2k to $8k per slot, about every six months); Tiny Tapeout GF runs; Europractice | [IHP Open-Silicon MPW](https://dk.ihp-microelectronics.com/OpenSourceRequest.php) (€2,800/mm², next 2027-03-29, design must be published); Tiny Tapeout IHP run planned March 2027 |

What happened after Efabless: it shut down on 2025-03-01
([Tiny Tapeout notice](https://tinytapeout.com/news/efabless-shutsdown/)). Its
founders started ChipFoundry, which restored SKY130 access. The open PDK repositories
moved to FOSSi Foundation. Tiny Tapeout now runs on all three processes.

This changes the picker text slightly from your draft: SKY130 can be manufactured
again, so "Want a real chip" is true of all three. The honest distinction is cost and
route: Tiny Tapeout for a first small chip on any of them, wafer.space (GF180) as the
cheapest full-size option.

Other PDKs:

- **IHP SG13CMOS5L**: same repository, preview, cheaper shuttle (€1,500/mm²). The
  natural fourth package; it reuses the IHP models.
- **ICsprout55** (55 nm): open and active, but digital-focused with SPICE models still
  on its to-do list. Not usable for this app yet.
- **ASAP7** (BSD-3) and **FreePDK45** (Apache-2.0): teaching-only. ASAP7 uses BSIM-CMG,
  which ngspice ships as a plug-in; neither is tested here.
- SKY90FD is dead; SG13G3 and X-FAB processes are not open.

## 5. How IHP's OSDI setup works, and how to ship it

- IHP's `.spiceinit` runs `osdi '$PDK_ROOT/$PDK/libs.tech/ngspice/osdi/<model>.osdi'`
  for six models, and adds the model folder to ngspice's search path. It depends on
  the `PDK_ROOT` and `PDK` environment variables.
- The PDK ships **no** compiled plug-ins, only Verilog-A sources and a bash script
  that calls OpenVAF. That script is the step that fails for beginners on Windows.
- A `.osdi` file is a native shared library (a DLL on Windows), so it must be built
  for each OS and CPU.
- The core 1.2 V MOSFETs only need `psp103.osdi`.
- Latchworks does not use IHP's `.spiceinit`. The runner generates its own with an
  absolute path per plug-in, so nothing depends on environment variables.
- Shipping: CI compiles each plug-in on Windows, macOS (ARM and Intel) and Linux with
  OpenVAF-Reloaded and publishes them inside the PDK archive. See the spike results in
  the README for what works today.

## 6. Not verified

- Whether compiler output from OpenVAF is formally free of the GPL (no statement
  exists either way).
- The licence of VBIC 1.3 as shipped by IHP.
- ChipFoundry having acquired Efabless's assets (secondary sources only).
- Tiny Tapeout's current price per tile.
- IonQ's announced acquisition of SkyWater (January 2026) and any effect on SKY130.
- WebView canvas performance on macOS and on Linux with our actual workload.
- ASAP7 and FreePDK45 model compatibility with ngspice.

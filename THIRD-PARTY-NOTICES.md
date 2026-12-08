# Third-party notices

Latchworks itself is licensed under the Apache License 2.0 (see `LICENSE`).
The installer also contains the following work by others.

## Simulator

**ngspice 47** — https://ngspice.sourceforge.io — modified BSD licence, with parts under
LGPL-2.1 (KLU, numparam, frontend/trannoise parts). Copyright the ngspice team and the
Regents of the University of California. Source: https://sourceforge.net/projects/ngspice/files/ng-spice-rework/47/
Latchworks runs ngspice as a separate, unmodified program. On Windows the official
`ngspice-47_64.7z` build is used; on Linux and macOS it is built from the official
source archive with the options listed in `tools/setup.ts`. The GPL-licensed `table.cm`
code model is not included.

On Windows, the libraries that the official ngspice package ships next to the program are
included unchanged: **libsndfile** (LGPL-2.1, https://libsndfile.github.io/libsndfile/),
**libsamplerate** (BSD 2-Clause, https://libsndfile.github.io/libsamplerate/) and the
**LLVM OpenMP runtime** `libomp140` (Apache-2.0 with LLVM exception, distributed by
Microsoft). Microsoft Visual C++ runtime DLLs that these need are placed next to them, as
allowed by the Visual Studio redistribution terms.

## Sign-off programs

The installer contains these programs, run as separate programs on the foundry rule decks.
Each one's licence text is in `resources/licenses/signoff/`. They are built from the
unmodified sources below by `.github/workflows/signoff-tools.yml` (the build options and the
two source changes are listed there and in `tools/signoff-tools/`); the archives are the
assets of the `signoff-tools-v1` release of https://github.com/HugoPaj/latchworks.

**KLayout 0.30.14** — GPL-3.0-or-later — Copyright Matthias Köfferlein.
https://www.klayout.de, source: https://github.com/KLayout/klayout/tree/v0.30.14. Batch build
(`strmrun`) without Qt or Python; the build file `src/klayout.pri` is changed so the built-in
DRC and LVS macros are packed without Python, and `src/buddies/src/bd/strmrun.cc` so it loads
a Ruby file (`klayout_batch_prelude.rb`, in the bundle) before each script. As the GPL requires,
the corresponding source is the tag above plus those two changes (both in
`.github/workflows/signoff-tools.yml`), also offered on request for three years from each release.
It runs the decks in **Ruby** (Ruby licence or BSD-2-Clause, https://www.ruby-lang.org),
shipped with its standard library and the libraries it loads (GMP: LGPL-3.0-or-later;
libcrypt, zlib, libffi, libyaml, OpenSSL where the platform's Ruby uses them, each under its own
licence), and **expat** (MIT) and, on Linux and Windows, **libpng** (libpng licence).

**Magic 8.3.709** — BSD-style (Regents of the University of California; see `magic-LICENSE`).
http://opencircuitdesign.com/magic/, source: https://github.com/RTimothyEdwards/magic/tree/8.3.709.

**Netgen 1.5.272** — GPL-1.0-or-later as distributed by its authors (see `netgen-Copying`).
http://opencircuitdesign.com/netgen/, source: https://github.com/RTimothyEdwards/netgen/tree/1.5.272.
`netgen.tcl` loads its library from beside itself instead of the build folder.

**Tcl 8.6.16** — Tcl/Tk licence (BSD-style) — https://www.tcl-lang.org. On Windows, Magic,
Netgen and Tcl are built under **Cygwin** and ship with its runtime `cygwin1.dll` (LGPL-3.0-or-later,
source: https://cygwin.com/git/newlib-cygwin.git) and Cygwin's Tcl and zlib DLLs (source:
https://cygwin.com/packages/).

## Synthesis

**Yosys 0.71 as WebAssembly (`@yowasp/yosys` 0.71.1284)** — ISC — Copyright Claire Xenia Wolf
and the Yosys authors (https://github.com/YosysHQ/yosys); the WebAssembly build and its
JavaScript loader by Catherine and the YoWASP authors (ISC, https://codeberg.org/YoWASP/yosys).
Shipped unmodified in `resources/yosys/` as npm publishes it (checked against the registry's
integrity hash by `tools/setup.ts`); the licence text is `resources/licenses/yosys-license.txt`.
It includes ABC (Berkeley, MIT-style licence) linked into the module.

## Process design kits (transistor models)

**SkyWater SKY130** — Apache-2.0 — Copyright 2020 SkyWater PDK Authors.
Model files come from the `open_pdks` build of `sky130A`
(https://github.com/fossi-foundation/open-pdks, https://github.com/google/skywater-pdk).
Only the files needed for the 1.8 V transistors are included.

**GlobalFoundries GF180MCU** — Apache-2.0 — Copyright 2022 GlobalFoundries PDK Authors.
Model files come from the `open_pdks` build of `gf180mcuD`
(https://github.com/fossi-foundation/globalfoundries-pdk-libs-gf180mcu_fd_pr).
The KLayout DRC and LVS decks come from
https://github.com/fossi-foundation/globalfoundries-pdk-libs-gf180mcu_fd_pv (Apache-2.0).
One line of the LVS deck (`gf180mcu.lvs`, its memory-usage log prefix) is changed at
install time so the deck runs where `pmap` is missing; the change is listed in
`pdks/gf180mcu/pdk.json`.

**IHP SG13G2** — Apache-2.0 — Copyright 2023 IHP PDK Authors.
https://github.com/IHP-GmbH/IHP-Open-PDK

**PSP 103.8.2 / JUNCAP 200.6.2 transistor model** (compiled into `psp103.osdi`, used by
IHP SG13G2). Since 2015 PSP has been co-developed by NXP Semiconductors and CEA-Leti;
from 2012 to 2015 by NXP Semiconductors and Delft University of Technology; until 2011 by
NXP Semiconductors and Arizona State University. Each claims undivided ownership and
copyright for its part. The model is distributed free of charge under the NXP / CEA-Leti
model licence; Latchworks does not charge for it. We gratefully acknowledge the PSP
developers. The unmodified Verilog-A source is in the IHP Open PDK repository under
`ihp-sg13g2/libs.tech/verilog-a/psp103`.

**R3_CMC resistor model** (compiled into `r3_cmc.osdi`, used by the IHP SG13G2 polysilicon
resistors) — Educational Community License 2.0 — Copyright (c) 2020 Silicon Integration
Initiative, Inc. The R3_CMC standard was developed by the Silicon Integration Initiative's
Compact Model Coalition (http://www.si2.org/cmc). The unmodified Verilog-A source is in the
IHP Open PDK repository under `ihp-sg13g2/libs.tech/verilog-a/r3_cmc`.

Exact versions and checksums of every downloaded file are recorded in
`pdks/*/sources.lock.json` and `tools/engines.lock.json`.

## Build-time tools (not shipped)

**OpenVAF-Reloaded v24.0.2mob** — GPL-3.0 — compiles the Verilog-A model into a simulator
plug-in while the installer is being built. The compiler is not part of the installer.

## Application libraries

Tauri (MIT or Apache-2.0), React (MIT), Zustand (MIT), Yjs, y-protocols and lib0 (MIT,
Kevin Jahns and contributors; used for live shared editing), and the Rust crates and npm packages
they depend on, each under its own licence as recorded in `app/package-lock.json` and
`app/src-tauri/Cargo.lock`.

## Relay server (not part of the installer)

The optional relay in `relay/` uses **ws** (MIT), **Yjs**, **y-protocols** and **lib0**
(MIT), as recorded in `relay/package-lock.json`.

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

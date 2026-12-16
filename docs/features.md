# Features

Everything Latchworks does today, in detail. The [README](../README.md) has the overview and [limitations.md](limitations.md) what is missing.

## Capture and structure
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

## Simulate and verify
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

## Layout and tapeout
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
  [correlation table](correlation.md) compares the built-in DRC, LVS and PEX with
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
- **Test chip** ([`examples/tt-analog-testchip/`](../examples/tt-analog-testchip/README.md)): an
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

## Together, and with AI agents
- **Live sessions.** Share a link and edit together with everyone's pointer and
  selection shown; undo is per person. The relay in [`relay/`](../relay/README.md) is
  self-hosted.
- **MCP server** (`tools/mcp-server.ts`) so Claude, Codex, Cursor or Antigravity can
  work on a project folder, or **join your live session as a peer** with its own cursor
  and undo history. The desktop app ships it as one executable (no Node or checkout
  needed), and Export → Together → AI Agent writes the client config and copies a
  compact design brief (failing checks and specs, OP warnings, DRC/LVS). See
  [AGENTS.md](../AGENTS.md).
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


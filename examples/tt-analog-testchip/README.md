# Latchworks analog test chip (Tiny Tapeout, SKY130)

A small analog test chip for one 1 × 2 analog tile of Tiny Tapeout on SKY130, designed with
Latchworks alone: the schematics through Latchworks' MCP tools, every block's layout from its
generator, the blocks placed in rows and routed by the same generator (`generate_and_verify_layout`
with `blockRows` and `useSavedBlocks`), the core placed
in the tile by its harness, and the submission files from its export. Nothing was drawn or fixed
by hand in another tool.

**It has not been fabricated or submitted.** Everything below is a prediction from simulation,
and the checks listed are the ones that were run. Its purpose is to be measured: each number in
the table can be compared with silicon to show where Latchworks' models and extraction are right
and where they are not.

## What is on it

| Pin | Block | What to measure |
|---|---|---|
| `ua[0]` | Ring oscillator (7 stages, L = 1 µm) divided by 16 (four TSPC dividers), through a two-inverter driver | Frequency and swing on a scope or counter |
| `ua[1]` | Op-amp input | Drive it: DC sweep, 0.9 V → 1.3 V step |
| `ua[2]` | Op-amp output (two-stage Miller op-amp, connected as a unity-gain buffer) | Offset at 0.9 V, follower range, slew rate, small-signal bandwidth |
| `ua[3]` | Op-amp bias | Drive 20 µA into it (it sits at about one NMOS gate voltage above ground) |
| `ua[4]` | NMOS W/L = 2/0.5 µm, diode-connected (gate and drain on the pin, source on ground) | I-V curve: current into the pin vs voltage |
| `ua[5]` | PMOS W/L = 2/0.5 µm, diode-connected (gate and drain on the pin, source on VPWR) | I-V curve: current out of the pin vs voltage (the pin at 0.9 V and 0.6 V: near and above threshold) |

Supply: VPWR = 1.8 V, VGND = 0 V. The ring runs whenever the tile is powered; there is no
enable. All digital pins are unused (outputs tied to VGND as the shuttle asks).

The core is 118.0 × 78.3 µm, 76 transistors plus the Miller capacitor (MIM, 22 × 22 µm) and the
nulling resistor (high-resistance poly, 1.41 × 7.7 µm), in the 161 × 225.76 µm tile.

## Predicted measurements

Simulated with ngspice 47 and the SKY130 models of the Latchworks package `sky130 2026.11.20-4`, at
27 °C and 1.8 V, at the five process corners (tt, ss, ff, sf, fs). Every output that leaves the chip
goes through Tiny Tapeout's pad path as the testbenches model it: 500 Ω in series, then 5 pF at the
pad (off-chip parts, not laid out); the oscillator's and the op-amp's transient and AC figures are
taken at the pad. "Built-in PEX" replaces each block by Latchworks' extraction of its saved layout
(wire R and C, coupling, drawn diffusion areas, length-of-diffusion and well-proximity parameters);
"Magic PEX" by Magic's extraction of the same layout's GDS with the stock sky130A tech file
(`cli sim --post-layout --pex magic`). Each cell gives the typical value, then the lowest and
highest over the corners with the corner that gives them.

| Quantity | Unit | Schematic: tt (min … max) | Built-in PEX: tt (min … max) | Magic PEX: tt (min … max) |
|---|---|---|---|---|
| Oscillator output (ring ÷ 16) at the ua[0] pad | MHz | 8.32 (7.01 ss … 9.42 ff) | 2.81 (2.22 ss … 3.38 ff) | 2.78 (2.20 ss … 3.34 ff) |
| Oscillator swing at the pad | V | 1.79 (1.78 sf … 1.80 fs) | 1.80 (1.80 ff … 1.80 ss) | 1.80 (1.80 ff … 1.80 ss) |
| Ring oscillator alone (inside, not on a pin) | MHz | 133 (112 ss … 151 ff) | 45.1 (35.7 ss … 54.3 ff) | 44.5 (35.2 ss … 53.6 ff) |
| Oscillator supply current, mean | µA | 170 (139 ss … 196 ff) | 51.5 (40.6 ss … 63.4 ff) | 50.0 (39.5 ss … 61.9 ff) |
| Oscillator supply current, peak (limit 4 mA) | mA | 0.90 (0.65 ss … 1.32 ff) | 0.82 (0.61 sf … 1.03 fs) | 0.79 (0.58 sf … 1.00 ff) |
| Op-amp offset (out − in at 0.9 V) | mV | −0.8 (−1.2 fs … −0.5 sf) | −2.0 (−2.4 fs … −1.9 sf) | −0.8 (−1.2 fs … −0.5 sf) |
| Op-amp DC loop gain | dB | 67.5 (65.8 sf … 68.8 fs) | 66.4 (64.4 sf … 67.9 fs) | — |
| Op-amp loop unity-gain frequency | MHz | 23.9 (22.0 ss … 25.6 ff) | 22.8 (20.8 ss … 24.6 ff) | — |
| Op-amp phase margin | ° | 70.6 (69.3 sf … 71.9 fs) | 71.8 (70.5 ss … 73.3 ff) | — |
| Buffer −3 dB bandwidth at the ua[2] pad | MHz | 27.8 (25.8 fs … 29.0 sf) | 26.3 (24.2 fs … 27.8 sf) | 27.0 (25.2 fs … 28.3 sf) |
| Buffer AC peaking at the pad | dB | 0.04 (0.00 fs … 0.08 sf) | 0.02 (0 fs … 0.05 sf) | 0.04 (0.00 fs … 0.08 sf) |
| Step overshoot at the pad (0.9 → 1.3 V) | % | 0.86 (0 sf … 2.2 fs) | 0.57 (0.01 sf … 1.9 fs) | 0.85 (0 sf … 2.2 fs) |
| Slew rate at the pad, rising | V/µs | 17.9 (12.7 sf … 20.4 fs) | 16.9 (13.2 sf … 19.6 fs) | 17.5 (12.3 sf … 19.8 fs) |
| Slew rate at the pad, falling | V/µs | 19.9 (19.4 ss … 20.2 ff) | 19.4 (18.2 sf … 19.9 ff) | 19.2 (18.8 ss … 19.5 ff) |
| Buffer output at 0.2 V in | V | 0.189 (0.186 fs … 0.191 sf) | 0.188 (0.183 fs … 0.190 sf) | 0.189 (0.186 fs … 0.191 sf) |
| Buffer output at 1.4 V in | V | 1.36 (1.34 sf … 1.39 fs) | 1.33 (1.27 sf … 1.38 fs) | 1.36 (1.34 sf … 1.39 fs) |
| Buffer output at 1.6 V in | V | 1.44 (1.41 sf … 1.49 fs) | 1.38 (1.29 sf … 1.45 fs) | 1.44 (1.41 sf … 1.49 fs) |
| Op-amp supply current (20 µA bias) | µA | 212 (208 fs … 215 sf) | 235 (229 fs … 241 sf) | 212 (208 fs … 215 sf) |
| NMOS 2/0.5 diode current at 0.9 V, into ua[4] | µA | 36.9 (25.3 fs … 51.3 sf) | 33.0 (22.4 fs … 46.3 sf) | 36.9 (25.3 fs … 51.3 sf) |
| PMOS 2/0.5 diode current, ua[5] at 0.9 V (\|V<sub>GS</sub>\| = 0.9 V) | nA | 211 (82.2 sf … 518 fs) | 457 (189 sf … 1058 fs) | 211 (82.2 sf … 518 fs) |
| PMOS 2/0.5 diode current, ua[5] at 0.6 V (\|V<sub>GS</sub>\| = 1.2 V) | µA | 9.44 (5.93 sf … 14.3 fs) | 12.7 (8.31 sf … 18.7 fs) | 9.44 (5.93 sf … 14.3 fs) |
| Output driver rise time into 500 Ω + 5 pF | ns | 13.2 (10.2 fs … 17.7 sf) | 13.0 (10.2 fs … 17.3 sf) | 13.2 (10.2 fs … 17.8 sf) |

### Mismatch, temperature and supply

The op-amp's offset with mismatch (Monte Carlo, the package's mismatch models only, 200 runs, seed 1,
tt, 27 °C):

| | Mean | σ | Range over 200 runs |
|---|---|---|---|
| Schematic | −0.44 mV | 6.19 mV | −18.8 … +18.3 mV |
| Built-in PEX | −2.48 mV | 5.78 mV | −17.0 … +13.8 mV |

At tt, schematic / built-in PEX, over temperature (0, 27, 85 °C) and supply (1.62, 1.8, 1.98 V):

| Quantity | 1.62 V: 0 / 27 / 85 °C | 1.8 V: 0 / 27 / 85 °C | 1.98 V: 0 / 27 / 85 °C |
|---|---|---|---|
| Op-amp offset (mV), schematic | −1.49 / −1.42 / −1.33 | −0.81 / −0.83 / −0.88 | −0.64 / −0.66 / −0.71 |
| Op-amp offset (mV), built-in PEX | −3.41 / −3.25 / −3.03 | −2.02 / −2.05 / −2.12 | −1.66 / −1.70 / −1.79 |
| Loop gain (dB), built-in PEX | 59.3 / 59.9 / 60.8 | 66.7 / 66.4 / 65.8 | 69.3 / 68.9 / 68.0 |
| Unity-gain frequency (MHz), built-in PEX | 23.1 / 22.2 / 20.4 | 23.9 / 22.8 / 20.8 | 24.2 / 23.1 / 21.1 |
| Phase margin (°), built-in PEX | 73.2 / 72.1 / 70.4 | 72.9 / 71.8 / 70.3 | 72.9 / 71.9 / 70.3 |
| Slew rate, rising (V/µs), built-in PEX | 8.3 / 9.0 / 10.4 | 16.5 / 16.9 / 17.7 | 21.8 / 21.4 / 20.6 |
| Oscillator output (MHz), schematic | 6.65 / 6.51 / 6.25 | 8.68 / 8.32 / 7.69 | 10.6 / 10.0 / 9.04 |
| Oscillator output (MHz), built-in PEX | 2.18 / 2.15 / 2.10 | 2.91 / 2.81 / 2.64 | 3.63 / 3.45 / 3.16 |
| Oscillator swing at the pad (V), built-in PEX | 1.62 / 1.62 / 1.62 | 1.80 / 1.80 / 1.80 | 1.98 / 1.98 / 1.98 |
| Oscillator peak supply current (mA), built-in PEX | 0.61 / 0.63 / 0.65 | 0.81 / 0.82 / 0.84 | 1.02 / 1.02 / 1.03 |

Notes on the numbers:

- **Oscillator.** The output is the ring frequency divided by exactly 16. The layout slows the ring
  about 3× (wire and coupling capacitance on the 1 µm-long gates of small transistors). Latchworks'
  extraction and Magic's now agree within 1.5 % on the ring (45.1 against 44.5 MHz at tt) and 1.1 %
  at the pad (2.81 against 2.78 MHz). Before, the built-in extraction gave 50.3 MHz: it put each
  wire edge's whole fringe on the substrate and used a flat coupling capacitance per µm. It now
  takes the fringe to the plates under an edge, the share a neighbour shields, the deck's sidewall
  coupling with its distance offset, and an N-well under a wire as a plate of the well's net, all
  from numbers the package reads out of Magic's extraction deck (`docs/correlation.md` checks the
  coupling of every pair of nets against Magic). A measured frequency settles which is closer.
- **Magic PEX, DC.** Magic's netlist carries each transistor's drain and source areas but no
  diffusion lengths (SA, SB), so its DC figures (offset, currents, follower range) equal the
  schematic's; the built-in extraction passes the drawn lengths, which moves them (next note).
  Its loop-gain cells are empty because Magic's netlist has the loop probe's two nets as one
  wire; the built-in extraction keeps the probe as the loop's break.
- **PMOS current.** At |V<sub>GS</sub>| = 0.9 V this PMOS is near threshold, so its current is small
  and very sensitive. The schematic leaves the diffusion lengths at 0 and gets 211.17 nA. The
  extraction passes the drawn ones, SA = SB = 0.54 µm, and under `set ngbehavior=hsa` (which the
  SKY130 models need, and which the package sets) the stress model then gives 457.07 nA; the wire
  resistance takes 0.25 nA off, so 456.82 nA. The 386 nA quoted before came from a standalone
  ngspice run with the same SA and SB but without `hsa`, which reads the stress parameters
  differently. SKY130's `pfet_01v8` subcircuit does not pass the well-proximity parameters (SCA,
  SCB, SCC) to the model, so the well's distance does not enter. Above threshold
  (|V<sub>GS</sub>| = 1.2 V, the pin at 0.6 V) the same effect is +35 % (9.44 → 12.7 µA) instead of ×2.2.
- **Op-amp offset.** The table's offset is the systematic one. With mismatch the spread is
  σ ≈ 6 mV, so a part will show a few millivolts either way; the layout moves the mean by −2 mV.
- **Loop gain, unity-gain frequency and phase margin after layout** come from the same stability
  analysis (at the probe IP1) on the built-in extraction, with the probe kept as the loop's break.
- **Follower range.** The buffer tracks its input within 20 mV from 0.2 V to 1.2 V at every corner;
  above that the output stage limits it (1.29 V to 1.49 V for 1.6 V in, depending on corner and
  layout). At 1.62 V supply the 0.9 → 1.3 V step reaches that limit, so the rising slew rate halves.
- **Corner names.** At this size the foundry's `sf` corner gives the NMOS more current than `ff`
  does, and `fs` the PMOS more than `ff`. That comes from the SKY130 model files (the binned
  models at W = 2, L = 0.5 µm), not from Latchworks' corner setup, which includes the foundry's
  own corner files.
- **Pad path.** The 500 Ω and 5 pF are Tiny Tapeout's upper bounds. At the DUT pins (DC, not
  modelled) the 500 Ω adds at most 25 mV of drop at 50 µA.

## Checks that were run, and what they cover

All on the final GDS (`tt_um_latchworks_testchip`), in this order:

| Check | Tool, version, rules | Result |
|---|---|---|
| Built-in DRC and LVS | Latchworks | clean; 76 devices and 49 nets match |
| Foundry DRC | Magic 8.3.709, `drc(full)`, through `cli signoff` | clean |
| Foundry DRC | KLayout 0.30.14, `sky130A_mr.drc` (FEOL, BEOL, off-grid), through `cli signoff` | clean |
| Foundry LVS | Magic 8.3.709 extraction and Netgen 1.5.272, through `cli signoff` | match |
| Antenna | Magic 8.3.709, through `cli signoff` | clean |
| Tiny Tapeout's own precheck | tt-support-tools at commit `53ac72e`, PDK sky130A from open_pdks `d56f8a8` (as Tiny Tapeout's action installs it) | 19 of 19 items pass |
| Separate check, without Latchworks (`crosscheck.sh`) | Magic `drc(full)`; Magic extraction and Netgen LVS against the exported netlist; KLayout `sky130A_mr.drc`; each driven directly by the stock open_pdks sky130A files (magicrc, netgen setup, KLayout deck) | Magic DRC 0 errors; Netgen: circuits match uniquely (76 devices); KLayout: 0 findings over 256 rules |

As a check on the check, the same LVS fails ("Top level cell failed pin matching") when the
op-amp's input and output are swapped in the netlist.

Magic, Netgen and KLayout are the builds Latchworks ships (its `signoff-tools-v1` release); the
separate check uses them with the stock PDK files and none of Latchworks' job setup. Tiny
Tapeout's precheck runs its own Magic and KLayout scripts.

What none of this covers:

- The chip as Tiny Tapeout assembles it (their tile integration, the analog mux and pads, the
  whole-chip DRC and LVS they run before the shuttle tapes out).
- Electrical behaviour on silicon: ESD, latch-up, noise, and the board. Mismatch, temperature and
  supply are simulated (above), not measured.
- Whether the post-layout extraction is right: Latchworks' extraction and Magic's agree on the ring
  within 1.5 %, but both are rule-based; no field solver was run.
- Density and fill: the tile is filled by Tiny Tapeout, and the density deck was not run on the
  tile alone.

## How it was built, and what to run to reproduce it

```
node examples/tt-analog-testchip/build.ts <projectDir>            # schematics, layouts, composition, harness
node examples/tt-analog-testchip/build.ts <projectDir> export <out>  # the submission files
```

`project/` is the result of the first command on an empty folder (`build.ts
examples/tt-analog-testchip/project`). The build is deterministic: a rebuild gives the same layout
(the same shapes), and the same GDS apart from its timestamps.

Every number in "Predicted measurements" (Magic on PATH for the Magic column; about 20 minutes):

```
node examples/tt-analog-testchip/predict.ts examples/tt-analog-testchip/project [corners|mc|pvt|all] [--runs 200] [--json file]
```

One cell at one corner, as the predictions run it:

```
node tools/cli.ts sim examples/tt-analog-testchip/project --cell osc --corner tt [--post-layout [--pex builtin|magic]] [--json]
```

with `--cell` one of `ring`, `div2`, `drv`, `osc`, `opamp`, `dut` and `--corner` one of `tt`,
`ss`, `ff`, `sf`, `fs`.

The checks (Magic, Netgen and KLayout on PATH; `node tools/tt-precheck.ts setup` once):

```
node tools/cli.ts signoff examples/tt-analog-testchip/project --cell chip
node tools/tt-precheck.ts run <out> --pdk sky130
examples/tt-analog-testchip/crosscheck.sh <out> tt_um_latchworks_testchip <work folder>
```

### Steps

1. **Schematics** through the MCP server's `patch_schematic`, `set_analyses` and `set_specs`, in
   process. The op-amp is the `miller_opamp` starter circuit, whose inner nets are named (`ib`,
   `tail`, `x`, `o1`, `cz`, `fb`), so the pins connect to them by name. Its compensation capacitor
   and nulling resistor are replaced by the package's MIM capacitor and high-resistance poly (the
   starter uses ideal parts). The resistor is 1.41 µm wide because the 0.35 µm one trips Magic's
   `rpm.1` rule (a known exception in the package). The starter's load becomes the pad path.
2. **Leaf layouts** from `generate_and_verify_layout`, each DRC and LVS clean.
3. **Composition** also from `generate_and_verify_layout`, with `useSavedBlocks` (each block's saved
   layout) and `blockRows`: the oscillator's dividers in two rows over the ring and the driver, and
   the chip with the oscillator over the op-amp and the DUT (the tile's analog pins are on its south
   edge). The generator routes every connection between the blocks and brings the supplies out on
   the north edge and the signals on the south.
4. **Harness** through `cli harness`: each signal on an analog pin, the supplies on the tile's
   VPWR and VGND stripes.
5. **Submission** through `cli export --format tapeout --unpack`.
6. **Simulation windows.** The transients are long enough for the slowest corner after layout to
   show several output periods (100 ns for the ring, 2.4 µs for the oscillator). The driver's
   rise-time limit is 25 ns into the pad path.

### Bugs in Latchworks this chip found (all fixed)

Each fix has a unit test, except `cli sim --post-layout` using the saved layout, which only this
chip's post-layout runs exercise.

- The chip circuit left out only the top cell's testbench parts: a block's own off-chip
  capacitor and loop probe reached the LVS schematic (Netgen saw three ideal capacitors).
- A loop probe inside a block split its net in two: the generator brought the inner half out as a
  pin of its own and the built-in LVS passed a layout whose amplifier input floated. Netgen caught
  it.
- The decks' schematic kept the block-level supply names (`vdd`, `0`) where the harness renames
  them (`VPWR`, `VGND`): Netgen reported pin mismatches.
- Flattening repeated the supply labels of every placed cell, and Magic renamed them apart
  (`VGND_uq5`).
- `cli sim --post-layout` regenerated a layout instead of using the saved one, and could not run
  with a loop probe (ngspice refuses a source shorted on itself).
- The exported netlist named the harnessed core's nets as the core does while its ports carried the
  tile's pin names, reached the supplies through `.global` (which Netgen keeps apart from a port of
  the same name), and used the simulation name of the poly resistor. The stock Netgen setup could
  not match it with the GDS until all three were fixed.
- The post-layout netlist measured SA and SB from the drawn diffusion but kept the schematic's
  formula for the drain and source areas (0.29 µm on SKY130 against 0.54 µm drawn).
- `cli signoff` skipped a cell made only of placed blocks, and printed 0 devices for one in a
  harness.
- The SKY130 KLayout deck reads `top_cell`; the package passed `topcell`.
- The generator placed a cell's blocks in one row only, and composing them in rows and routing
  them needed core functions no public tool reached (now `blockRows`, `maxWidthUm`,
  `useSavedBlocks`, `cli route` and the `route_open` op of `patch_layout`).
- A cell made only of blocks got no supply pin, because the supplies were looked for in its own
  devices only: placed in the chip, the oscillator's `vdd` stayed apart from the chip's.
- A pin added without a label of its own was written to GDS as a box with no name, so Magic
  extracted the oscillator with no ports.
- The built-in PEX ran the ring 13 % faster than Magic's extraction (above).
- `cli sim --post-layout` could only use the built-in extraction (now `--pex magic` too), and the
  stability analysis could not run after layout (the probe is now kept as the loop's break).

## What was scaled down

- **SKY130 only.** The GF180MCU package declares the same tile, and the harness, submission and
  precheck work there (the inverter passes Tiny Tapeout's precheck on both), but this chip uses
  SKY130 devices and was not ported.
- **No current mirror or matched pair** as a separate block. The op-amp contains both.
- **The bare transistors are diode-connected**, one pin each: their I-V curve is measurable, but
  not output curves at a separate gate voltage (that needs two pins per device, and the tile has
  six analog pins).
- **No ring enable** and a fixed division by 16.
- **Mismatch, temperature and supply** are simulated at tt only, the corners at 27 °C and 1.8 V
  only.

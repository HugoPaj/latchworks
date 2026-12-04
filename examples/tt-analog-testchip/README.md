# Latchworks analog test chip (Tiny Tapeout, SKY130)

A small analog test chip for one 1 × 2 analog tile of Tiny Tapeout on SKY130, designed with
Latchworks alone: the schematics through Latchworks' MCP tools, every block's layout from its
generator, the blocks placed and routed with its hierarchy functions and router, the core placed
in the tile by its harness, and the submission files from its export. Nothing was drawn or fixed
by hand in another tool.

**It has not been fabricated or submitted.** Everything below is a prediction from simulation,
and the checks listed are the ones that were run. Its purpose is to be measured: each number in
the table can be compared with silicon to show where Latchworks' models and extraction are right
and where they are not.

## What is on it

| Pin | Block | What to measure |
|---|---|---|
| `ua[0]` | Ring oscillator (7 stages, L = 1 µm) divided by 8 (three TSPC dividers), through a two-inverter driver | Frequency and swing on a scope or counter |
| `ua[1]` | Op-amp input | Drive it: DC sweep, 0.9 V → 1.3 V step |
| `ua[2]` | Op-amp output (two-stage Miller op-amp, connected as a unity-gain buffer) | Offset at 0.9 V, follower range, slew rate, small-signal bandwidth |
| `ua[3]` | Op-amp bias | Drive 20 µA into it (it sits at about one NMOS gate voltage above ground) |
| `ua[4]` | NMOS W/L = 2/0.5 µm, diode-connected (gate and drain on the pin, source on ground) | I-V curve: current into the pin vs voltage |
| `ua[5]` | PMOS W/L = 2/0.5 µm, diode-connected (gate and drain on the pin, source on VPWR) | I-V curve: current out of the pin vs voltage |

Supply: VPWR = 1.8 V, VGND = 0 V. The ring runs whenever the tile is powered; there is no
enable. All digital pins are unused (outputs tied to VGND as the shuttle asks).

The core is 118.0 × 78.3 µm, 65 transistors plus the Miller capacitor (MIM, 22 × 22 µm) and the
nulling resistor (high-resistance poly, 1.41 × 7.7 µm), in the 161 × 225.76 µm tile.

## Predicted measurements

Simulated with ngspice 47 and the SKY130 models of the Latchworks package `sky130 2026.11.20-4`, at
27 °C and 1.8 V, at the five process corners (tt, ss, ff, sf, fs). "After layout" replaces each
block by Latchworks' extraction of its saved layout (wire R and C, coupling, drawn diffusion areas,
length-of-diffusion and well-proximity parameters). Each cell gives the typical value, then the
lowest and highest over the corners with the corner that gives them.

| Quantity | Unit | Schematic: tt (min … max over corners) | After layout: tt (min … max) |
|---|---|---|---|
| Oscillator output (ring ÷ 8), ua[0] | MHz | 16.6 (14.0 ss … 18.8 ff) | 6.30 (5.01 ss … 7.54 ff) |
| Ring oscillator alone (inside, not on a pin) | MHz | 133 (112 ss … 151 ff) | 50.3 (40.1 ss … 60.3 ff) |
| Oscillator supply current, 5 pF on ua[0] | µA | 289 (231 ss … 344 ff) | 82.4 (65.3 ss … 100.0 ff) |
| Op-amp offset (out − in at 0.9 V) | mV | -0.829 (-1.25 fs … -0.499 sf) | -2.05 (-2.39 fs … -1.88 sf) |
| Op-amp loop unity-gain frequency | MHz | 26.2 (24.0 ss … 28.1 ff) | schematic only |
| Op-amp phase margin | ° | 60.1 (57.6 sf … 63.1 fs) | schematic only |
| Op-amp DC loop gain | dB | 67.5 (65.8 sf … 68.8 fs) | schematic only |
| Buffer −3 dB bandwidth, 5 pF on ua[2] | MHz | 39.7 (36.3 fs … 42.1 ff) | 38.4 (34.7 fs … 41.3 ff) |
| Slew rate, rising (0.9 → 1.3 V step) | V/µs | 22.5 (15.5 sf … 25.6 fs) | 21.7 (16.7 sf … 25.1 fs) |
| Slew rate, falling | V/µs | 22.6 (22.3 ss … 23.0 ff) | 23.4 (22.4 sf … 24.1 ff) |
| Buffer output at 0.2 V in | V | 0.189 (0.186 fs … 0.191 sf) | 0.188 (0.183 fs … 0.190 sf) |
| Buffer output at 1.4 V in | V | 1.36 (1.34 sf … 1.39 fs) | 1.33 (1.27 sf … 1.38 fs) |
| Buffer output at 1.6 V in | V | 1.44 (1.41 sf … 1.49 fs) | 1.37 (1.29 sf … 1.45 fs) |
| Op-amp supply current (20 µA bias) | µA | 212 (208 fs … 215 sf) | 235 (229 fs … 241 sf) |
| NMOS 2/0.5 diode current at 0.9 V, into ua[4] | µA | 36.9 (25.3 fs … 51.3 sf) | 33.0 (22.4 fs … 46.3 sf) |
| PMOS 2/0.5 diode current at 0.9 V, out of ua[5] | nA | 211 (82.2 sf … 518 fs) | 457 (189 sf … 1058 fs) |
| Output driver rise time into 5 pF | ns | 13.2 (10.2 fs … 17.7 sf) | 13.0 (10.2 fs … 17.3 sf) |

Notes on the numbers:

- **Oscillator.** The output is the ring frequency divided by exactly 8; the layout slows the ring
  by about 2.6× (wire and coupling capacitance on 1 µm-long gates of small transistors).
  **Magic's extraction disagrees by 13 %**: the ring extracted from the GDS by Magic with the stock
  sky130A tech file and simulated the same way runs at 43.7 MHz (tt), 34.6 (ss), 52.7 (ff),
  41.1 (sf) and 42.7 MHz (fs), so 5.5 MHz (tt) at `ua[0]` instead of Latchworks' 6.3 MHz. The
  wiring capacitance per net agrees within 5 %; Magic puts more of it between neighbouring stages
  (about 5 fF from each stage's input to its output against Latchworks' 3 fF), which an inverting
  stage sees twice. A measured frequency settles which extraction is closer.
- **Op-amp offset** is the systematic offset only: no mismatch is simulated (no Monte Carlo), so
  a real part will show a few millivolts more, of either sign.
- **Loop gain, unity-gain frequency and phase margin** are from the schematic only: the
  loop-gain analysis breaks the loop at a probe, and the layout draws that probe as a wire. The
  closed-loop bandwidth of the buffer (an AC sweep from `ua[1]` to `ua[2]`) is the after-layout
  figure to compare with.
- **Follower range.** The buffer tracks its input within 20 mV from 0.2 V to 1.2 V at every corner;
  above that the output stage limits it (1.29 V to 1.49 V for 1.6 V in, depending on corner and
  layout).
- **PMOS current.** At |V<sub>GS</sub>| = 0.9 V this PMOS is near threshold, so its current is
  small and very sensitive. After layout it doubles, mostly because the extraction passes the drawn
  diffusion lengths to the model (SA = SB = 0.54 µm, the stress effect), which the schematic leaves
  at 0 (no stress): with only that changed, the PMOS gives 386 nA and the NMOS 34.3 µA at tt. The
  rest of the change (to 457 nA and 33.0 µA) was not traced.
- **Corner names.** At this size the foundry's `sf` corner gives the NMOS more current than `ff`
  does, and `fs` the PMOS more than `ff`. That comes from the SKY130 model files (the binned
  models at W = 2, L = 0.5 µm), not from Latchworks' corner setup, which includes the foundry's
  own corner files.
- **Pad path.** Tiny Tapeout's analog path from each `ua` pin to its pad has up to 500 Ω and
  5 pF. The simulations load the oscillator and op-amp outputs with 5 pF and leave out the 500 Ω;
  at the DUT pins it adds at most 25 mV of drop at 50 µA.

## Checks that were run, and what they cover

All on the final GDS (`tt_um_latchworks_testchip`), in this order:

| Check | Tool, version, rules | Result |
|---|---|---|
| Built-in DRC and LVS | Latchworks | clean; 65 devices and 42 nets match |
| Foundry DRC | Magic 8.3.709, `drc(full)`, through `cli signoff` | clean |
| Foundry DRC | KLayout 0.30.14, `sky130A_mr.drc` (FEOL, BEOL, off-grid), through `cli signoff` | clean |
| Foundry LVS | Magic 8.3.709 extraction and Netgen 1.5.272, through `cli signoff` | match |
| Antenna | Magic 8.3.709, through `cli signoff` | clean |
| Tiny Tapeout's own precheck | tt-support-tools at commit `53ac72e`, PDK sky130A from open_pdks `d56f8a8` (as Tiny Tapeout's action installs it) | 19 of 19 items pass |
| Separate check, without Latchworks (`crosscheck.sh`) | Magic `drc(full)`; Magic extraction and Netgen LVS against the exported netlist; KLayout `sky130A_mr.drc`; each driven directly by the stock open_pdks sky130A files (magicrc, netgen setup, KLayout deck) | Magic DRC 0 errors; Netgen: circuits match uniquely (65 devices); KLayout: 0 findings over 256 rules |

As a check on the check, the same LVS fails ("Top level cell failed pin matching") when the
op-amp's input and output are swapped in the netlist.

Magic, Netgen and KLayout are the builds Latchworks ships (its `signoff-tools-v1` release); the
separate check uses them with the stock PDK files and none of Latchworks' job setup. Tiny
Tapeout's precheck runs its own Magic and KLayout scripts.

What none of this covers:

- The chip as Tiny Tapeout assembles it (their tile integration, the analog mux and pads, the
  whole-chip DRC and LVS they run before the shuttle tapes out).
- Electrical behaviour on silicon: mismatch, temperature other than 27 °C, supply other than
  1.8 V, ESD, latch-up, noise, and the board.
- Whether the post-layout extraction is right: Latchworks' extraction and Magic's disagree on the
  ring (above); no field solver was run.
- Density and fill: the tile is filled by Tiny Tapeout, and the density deck was not run on the
  tile alone.

## How it was built, and what to run to reproduce it

```
node examples/tt-analog-testchip/build.ts <projectDir>            # schematics, layouts, composition, harness
node examples/tt-analog-testchip/build.ts <projectDir> export <out>  # the submission files
```

`project/` is the result of the first command (`build.ts examples/tt-analog-testchip/project`).
The build is deterministic: a rebuild gives the same GDS apart from its timestamps.

The predictions (one corner and one cell at a time; `--post-layout` for after layout):

```
node tools/cli.ts sim examples/tt-analog-testchip/project --cell osc --corner tt [--post-layout] [--json]
```

with `--cell` one of `ring`, `div2`, `drv`, `osc`, `opamp`, `dut` and `--corner` one of `tt`,
`ss`, `ff`, `sf`, `fs`.

The checks (Magic, Netgen and KLayout on PATH; `node tools/tt-precheck.ts setup` once):

```
node tools/cli.ts signoff examples/tt-analog-testchip/project --cell chip
node tools/tt-precheck.ts run <out> --pdk sky130
examples/tt-analog-testchip/crosscheck.sh <out> tt_um_latchworks_testchip <work folder>
```

### Steps, and the workarounds they needed

1. **Schematics** through the MCP server's `patch_schematic`, `set_analyses` and `set_specs`, in
   process. The op-amp is the `miller_opamp` starter circuit; its nets come out with generated
   names, so the script renames them with `connect` operations. Its compensation capacitor and
   nulling resistor are replaced by the package's MIM capacitor and high-resistance poly (the
   starter uses ideal parts). The resistor is 1.41 µm wide because the 0.35 µm one trips Magic's
   `rpm.1` rule (a known exception in the package).
2. **Leaf layouts** from `generate_and_verify_layout`, each DRC and LVS clean.
3. **Composition.** The generator places blocks in one row, which does not fit the tile, so the
   script places them in rows with `placeSubcell` and routes every connection with the router
   (`computeRatsnest`, `assistRoute`, metal 1 to metal 3). The op-amp and the DUT go in the bottom
   row because the tile's analog pins are on its south edge. `addPin` refuses the name `0`, so the
   ground pin is added directly.
4. **Harness** through `cli harness`: each signal on an analog pin, the supplies on the tile's
   VPWR and VGND stripes.
5. **Submission** through `cli export --format tapeout --unpack`.
6. **Simulation windows.** The ring and the oscillator after layout are slow enough at ss that the
   first windows saw too few edges; the transients were lengthened (100 ns and 1.2 µs). The
   driver's rise-time limit was relaxed from 10 ns to 25 ns, and the oscillator's swing limit from
   1.5 V to 1.4 V: without the wiring the schematic runs 2.5× faster, and at sf its edges into 5 pF
   do not reach the rails (1.47 V); after layout every corner swings the full 1.8 V.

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

## What was scaled down

- **SKY130 only.** The GF180MCU package declares the same tile, and the harness, submission and
  precheck work there (the inverter passes Tiny Tapeout's precheck on both), but this chip uses
  SKY130 devices and was not ported.
- **No current mirror or matched pair** as a separate block. The op-amp contains both.
- **The bare transistors are diode-connected**, one pin each: their I-V curve is measurable, but
  not output curves at a separate gate voltage (that needs two pins per device, and the tile has
  six analog pins).
- **No ring enable** and a fixed division by 8.
- **No Monte Carlo, one temperature, one supply.**

# Latchworks BiCMOS test chip (IHP SG13G2)

A small standalone BiCMOS test chip on IHP's open 130 nm SiGe process, designed with Latchworks
alone. The schematics come from Latchworks' MCP tools, and every block's layout from its generator
(`generate_and_verify_layout`). The blocks are placed in rows and routed by the same generator
(`blockRows`, `useSavedBlocks`). The command line adds the pad ring, bond pads and seal ring
(`cli padring`) and the dummy fill (`cli density --fill --save`), then writes the tapeout files
(`cli export`). Nothing was drawn or fixed by hand in another tool.

**It has not been fabricated or submitted.** Everything below is a prediction from simulation,
and the checks listed are the ones that were run. The chip exists to be measured: each number in
the tables can be compared with silicon, to show where Latchworks' models and extraction are right
and where they are not.

## What is on it

| Pad | Side | Block | What to measure |
|---|---|---|---|
| `hin` | N | HBT common-emitter stage, input (through the 2 × 28 × 28 µm MIM capacitor) | Drive a small sine (5 mV at 2 MHz in the testbench) |
| `hout` | N | HBT stage, collector (P+ poly load, 22 µm long) | Gain against frequency, collector voltage at rest |
| `hib` | N | HBT stage, bias: QREF, a diode-connected npn13G2, which mirrors its current to Q1 | Drive 100 µA into it. It is also the bare HBT: V<sub>BE</sub> against the current forced into it |
| `fout` | N | 7-stage ring oscillator (L = 1 µm) divided by 16 (four TSPC dividers), through a two-inverter driver | Frequency and swing |
| `ainp` | S | Op-amp input | DC sweep; 0.6 V → 0.8 V step |
| `aout` | S | Op-amp output (two-stage Miller op-amp, connected as a unity-gain buffer) | Offset at 0.6 V, follower range, slew rate, small-signal bandwidth |
| `aib` | S | Op-amp bias | Drive 20 µA into it |
| `vdd` | E | Core supply, 1.2 V (`sg13g2_IOPadVdd`) | Supply current |
| `0` | E | Core ground (`sg13g2_IOPadVss`) | |
| `iovdd` | W | I/O supply, 3.3 V (`sg13g2_IOPadIOVdd`): only the pads' ESD uses it | |
| `iovss` | W | I/O ground (`sg13g2_IOPadIOVss`) | |

Every signal pad is IHP's analog pad (`sg13g2_IOPadAnalog`): a bond pad with its ESD diodes, wired
straight to the core. The ring oscillator runs whenever the core is powered; there is no enable.

| | |
|---|---|
| Die | 930 × 770 µm (11 pads, the foundry's corner and filler cells, 70 × 77 µm bond pads, `sealring_930x770`) |
| Core | 238.33 × 86.185 µm, placed at (346.035, 425.5) µm. The HBT stage is the top row; the oscillator and the op-amp are the bottom row |
| Devices | 79: 39 NMOS and 33 PMOS (`sg13_lv_nmos` / `sg13_lv_pmos`), 2 npn13G2, 2 MIM capacitors (`cap_cmim`), 2 P+ poly resistors (`rppd`), 1 high-resistance poly resistor (`rhigh`). Every one is a device the package marks signed off |
| Pad centres (µm) | S: `ainp` 318, `aout` 425, `aib` 532 (y = 125). N: `hin` 385, `hout` 465, `hib` 545, `fout` 625 (y = 645). E: `vdd` y = 305, `0` y = 385 (x = 805). W: `iovdd` y = 385, `iovss` y = 465 (x = 125) |
| Fill | 83 559 dummy shapes from `cli density --fill` (all layers the package fills), 37 MB GDS |

Block sizes: HBT stage 194.96 × 32.87 µm, op-amp 100.55 × 32.25 µm, oscillator 131.38 × 42.13 µm.
The op-amp's Miller capacitor is a 26 × 26 µm MIM capacitor and its nulling resistor P+ poly
(1 × 7.4 µm). The HBT stage's input capacitor is two 28 × 28 µm plates: one plate larger than
30 µm both ways would need slots (rule Slt.c).

## Predicted measurements

Simulated with ngspice 47 and the SG13G2 models of the Latchworks package `ihp-sg13g2 0.4.0-2`, at
27 °C and 1.2 V, at the five process corners (tt, ss, ff, sf, fs). Every output is taken at its pad
with the off-chip load the testbenches model there: 2 pF for the bond pad and its ESD, and 1 pF for
the probe.

The three columns:
- **Schematic:** the circuit as drawn.
- **Built-in PEX:** each block replaced by Latchworks' extraction of its saved layout. This adds
  wire R and C, coupling, the drawn diffusion areas, and the length-of-diffusion and
  well-proximity parameters.
- **Magic PEX:** each block replaced by Magic's extraction of the same layout's GDS, using the
  stock IHP tech file (`cli sim --post-layout --pex magic`). The HBT stage has no Magic column:
  Magic's IHP extraction leaves the npn13G2's emitter unconnected inside the foundry's cell, so
  Latchworks refuses to simulate that netlist.

Each cell gives the typical value, then the lowest and highest over the corners, with the corner
that gives each.

| Quantity | Unit | Schematic: tt (min … max) | Built-in PEX: tt (min … max) | Magic PEX: tt (min … max) |
|---|---|---|---|---|
| **HBT stage** (100 µA into `hib`) | | | | |
| Collector at rest (`hout`) | V | 0.878 (0.834 ff … 0.940 ss) | 0.872 (0.828 ff … 0.936 ss) | — |
| V<sub>BE</sub> of QREF at 100 µA (`hib`) | mV | 790 (783 ff … 799 ss) | 791 (784 ff … 800 ss) | — |
| Supply current, with the 100 µA bias | µA | 156 (140 ss … 173 ff) | 157 (140 ss … 173 ff) | — |
| Gain at 300 kHz | dB | 15.8 (14.8 ss … 15.8 ff) | 15.7 (14.7 ss … 15.7 ff) | — |
| Gain at 2 MHz | dB | 20.4 (18.6 ss … 21.4 ff) | 19.5 (18.0 ss … 20.4 ff) | — |
| Gain at 20 MHz | dB | 13.3 (10.7 ss … 15.3 ff) | 12.8 (10.3 ss … 14.6 ff) | — |
| Output swing, 5 mV at 2 MHz in | mV pk-pk | 107 (87 ss … 121 ff) | 97 (81 ss … 107 ff) | — |
| **Op-amp as a unity-gain buffer** (20 µA into `aib`) | | | | |
| Offset (out − in at 0.6 V) | mV | −1.7 (−2.1 ss … −1.5 ff) | −1.8 (−2.1 ss … −1.5 ff) | −1.7 (−2.1 ss … −1.5 ff) |
| Loop gain at DC | dB | 48.2 (47.9 fs … 48.6 sf) | 48.1 (47.8 fs … 48.5 sf) | — |
| Loop unity-gain frequency | MHz | 28.7 (25.6 ss … 32.4 ff) | 27.5 (24.6 ss … 30.8 ff) | — |
| Phase margin | ° | 73.3 (68.5 ff … 77.9 ss) | 73.4 (68.7 ff … 77.9 ss) | — |
| −3 dB bandwidth at `aout` | MHz | 39.6 (32.6 ss … 47.6 ff) | 38.1 (31.6 ss … 45.7 ff) | 40.1 (33.1 ss … 47.9 ff) |
| AC peaking at `aout` | dB | 0 at every corner | 0 | 0 |
| Step overshoot (0.6 → 0.8 V) | % | 0.33 (0.01 ss … 1.5 ff) | 0.22 (0.00 ss … 1.3 ff) | 0.49 (0.02 ss … 1.9 ff) |
| Slew rate, rising | V/µs | 16.7 (14.1 ss … 19.8 ff) | 16.2 (13.6 ss … 19.0 ff) | 16.9 (14.3 ss … 19.9 ff) |
| Slew rate, falling | V/µs | 16.9 (14.7 ss … 19.3 ff) | 16.2 (14.1 ss … 18.4 ff) | 16.7 (14.6 ss … 19.0 ff) |
| Output at 0.3 V in | mV | 294 (293 ss … 296 ff) | 294 (293 ss … 296 ff) | 294 (293 ss … 296 ff) |
| Output at 0.9 V in | mV | 894 (886 fs … 897 sf) | 894 (886 fs … 897 sf) | 894 (886 fs … 897 sf) |
| Output at 1.0 V in | mV | 964 (941 fs … 982 sf) | 962 (939 fs … 981 sf) | 964 (941 fs … 982 sf) |
| Supply current, with the 20 µA bias | µA | 224 (218 ss … 230 ff) | 223 (217 ss … 229 ff) | 224 (218 ss … 230 ff) |
| **Oscillator** | | | | |
| Output at the `fout` pad (ring ÷ 16) | MHz | 8.64 (8.02 ss … 9.27 ff) | 3.12 (2.77 ss … 3.50 ff) | 3.43 (3.05 ss … 3.84 ff) |
| Ring alone (inside, not on a pad) | MHz | 138 (128 ss … 148 ff) | 49.9 (44.3 ss … 55.9 ff) | 54.7 (48.7 ss … 61.3 ff) |
| Output swing at the pad | V | 1.20 at every corner | 1.20 | 1.20 |
| Supply current, mean | µA | 91.2 (84.6 ss … 100.5 ff) | 47.1 (40.2 ss … 52.4 ff) | 48.8 (42.0 ss … 54.0 ff) |
| Supply current, peak | mA | 1.26 (1.01 ss … 1.63 ff) | 1.23 (0.98 ss … 1.56 ff) | 1.25 (1.00 ss … 1.59 ff) |
| Driver rise time into the pad | ns | 3.46 (2.72 ff … 4.22 ss) | 3.57 (2.83 ff … 4.34 ss) | 3.47 (2.73 ff … 4.24 ss) |

### Mismatch, temperature and supply

Mismatch Monte Carlo: 200 runs, seed 1, at tt and 27 °C, using only the package's mismatch models.

| | Mean | σ | Range over 200 runs |
|---|---|---|---|
| Op-amp offset, schematic | −1.67 mV | 4.50 mV | −15.4 … +8.9 mV |
| Op-amp offset, built-in PEX | −1.84 mV | 4.30 mV | −12.7 … +14.5 mV |
| HBT stage collector at rest, schematic | 877.9 mV | 22.3 mV | 798 … 941 mV |
| HBT stage collector at rest, built-in PEX | 870.9 mV | 23.2 mV | 801 … 921 mV |

At tt, over temperature (0, 27, 85 °C) and core supply (1.08, 1.2, 1.32 V):

| Quantity | 1.08 V: 0 / 27 / 85 °C | 1.2 V: 0 / 27 / 85 °C | 1.32 V: 0 / 27 / 85 °C |
|---|---|---|---|
| Op-amp offset (mV), schematic | −1.99 / −2.11 / −2.38 | −1.64 / −1.72 / −1.89 | −1.38 / −1.45 / −1.58 |
| Op-amp offset (mV), built-in PEX | −2.05 / −2.17 / −2.46 | −1.69 / −1.77 / −1.95 | −1.42 / −1.49 / −1.63 |
| Loop gain (dB), built-in PEX | 46.9 / 46.3 / 44.8 | 48.7 / 48.1 / 47.0 | 50.0 / 49.5 / 48.4 |
| Unity-gain frequency (MHz), built-in PEX | 28.9 / 27.0 / 23.3 | 29.4 / 27.5 / 23.8 | 29.8 / 27.8 / 24.1 |
| Phase margin (°), built-in PEX | 74.0 / 73.6 / 73.1 | 73.8 / 73.4 / 72.8 | 73.7 / 73.2 / 72.6 |
| Closed-loop bandwidth (MHz), built-in PEX | 39.8 / 37.4 / 32.6 | 40.5 / 38.1 / 33.4 | 41.1 / 38.6 / 33.8 |
| Slew rate, rising (V/µs), built-in PEX | 14.1 / 12.8 / 10.3 | 17.0 / 16.2 / 14.2 | 17.4 / 16.6 / 14.9 |
| HBT collector at rest (mV), built-in PEX | 747 / 753 / 754 | 866 / 872 / 873 | 985 / 991 / 992 |
| HBT V<sub>BE</sub> at 100 µA (mV), built-in PEX | 817 / 791 / 732 | 817 / 791 / 732 | 817 / 791 / 732 |
| HBT gain at 2 MHz (dB), built-in PEX | 20.4 / 19.5 / 18.1 | 20.4 / 19.5 / 18.1 | 20.4 / 19.5 / 18.1 |
| HBT gain at 20 MHz (dB), built-in PEX | 13.7 / 12.8 / 11.3 | 13.7 / 12.8 / 11.3 | 13.7 / 12.8 / 11.3 |
| Oscillator output (MHz), schematic | 8.08 / 7.51 / 6.51 | 9.33 / 8.64 / 7.42 | 10.50 / 9.70 / 8.28 |
| Oscillator output (MHz), built-in PEX | 2.84 / 2.65 / 2.32 | 3.36 / 3.12 / 2.70 | 3.85 / 3.57 / 3.06 |
| Oscillator supply current, mean (µA), built-in PEX | 37.0 / 35.2 / 30.0 | 49.8 / 47.1 / 40.3 | 61.1 / 57.7 / 52.0 |

The HBT stage's current is set by the 100 µA forced into `hib`, not by the supply. So its gain
and V<sub>BE</sub> do not move with the supply, and its collector follows the supply one for one.

Notes on the numbers:

- **Oscillator.** The output is exactly the ring frequency divided by 16. The layout slows the ring
  about 2.8×: wire and coupling capacitance load the 1 µm-long gates of small transistors. On this
  process the two extractions disagree by 9 % on the ring (49.9 MHz from Latchworks against
  54.7 MHz from Magic, at tt). On SKY130 they agree within 1.5 %. A measured frequency settles
  which one is closer.
- **Magic PEX, DC.** Magic's netlist carries each transistor's drain and source areas, but not
  the diffusion lengths (SA, SB). So its DC figures (offset, follower range, currents) equal the
  schematic's. Its loop-gain cells are empty because Magic's netlist turns the loop probe's two
  nets into one wire. The built-in extraction keeps the probe as the loop's break.
- **HBT stage.** QREF mirrors the bias to Q1 through RB, 80 µm of high-resistance poly that
  isolates the input from the bias. Q1's base current drops across RB, so Q1 carries less than the
  100 µA in QREF: about 56 µA at tt (the 156 µA supply current less the 100 µA bias, which the
  testbench draws from VDD). The gain is lower at 300 kHz than at 2 MHz because the input
  capacitor works against RB. It falls again by 20 MHz under the 3 pF of pad and probe on the
  collector. V<sub>BE</sub> at 100 µA falls about 1 mV/K: 816 mV at 0 °C, 732 mV at 85 °C.
- **Op-amp offset.** The table's offset is the systematic one. With mismatch the spread is
  σ ≈ 4.5 mV, so a part will show a few millivolts either way.
- **Loop gain, unity-gain frequency and phase margin after layout** come from the same stability
  analysis (at the probe in the op-amp's loop) on the built-in extraction, with the probe kept as
  the loop's break.
- **Follower range.** The buffer tracks its input within 6 mV from 0.3 V to 0.9 V at every corner.
  Above that the output stage limits it: 941 to 982 mV for 1.0 V in.

## Checks that were run, and what they cover

All of these ran on the final, filled chip (`lw_ihp_testchip`, 930 × 770 µm).

Through Latchworks (`cli signoff --cell chip`: every deck the package has, one after another,
19 min 37 s; exit 0):

| Check | Tool, rules | Result |
|---|---|---|
| Built-in DRC and LVS | Latchworks | DRC clean; LVS clean, 79 devices and 51 nets match |
| Foundry DRC | Magic 8.3.709, `ihp-sg13g2.magicrc`, `drc(full)` | Clean: nothing in the chip's own layout. The 12 findings inside the foundry's cells are exactly the ones the package records: 4 "LU.d, LU.d1" in each npn13G2, and 2 "Can't overlap those layers" in each of the `IOPadVdd` and `IOPadIOVdd` cells |
| Foundry DRC | KLayout 0.30.14, `ihp-sg13g2.drc` (flat) | Clean |
| Foundry LVS | Magic 8.3.709 extraction and Netgen 1.5.272 | Match. The core and the ring's wiring are compared, with the pad cells and the HBTs as closed boxes |
| Foundry LVS | KLayout 0.30.14, `sg13g2.lvs` | Match. The core alone matches; the whole chip matches apart from 3 device differences inside the foundry's pad cells (the package records them, or they are the ring's merged substrate ties) |
| Antenna | KLayout, `antenna.drc` | Clean |
| Density (after fill) | KLayout, `density.drc` | Clean. Every layer is within its limits; the built-in estimate gives, for example, Metal5 55.0 % (35–60 %) and TopMetal1 50.4 % (25–70 %) |

Separately, without Latchworks' jobs or readers (`crosscheck.sh`): the stock IHP deck files the
package installs, run directly on the exported GDS, SPICE and CDL. It exits 0, every check passing:

| Check | Result |
|---|---|
| Magic DRC, `drc(full)`, core alone | Only the foundry cells' own findings: 8 LU.d (4 in each npn13G2) |
| Magic DRC, `drc(full)`, whole chip | Only the foundry cells' own findings: 8 LU.d, and 4 overlap findings in the two supply pads |
| KLayout DRC, `ihp-sg13g2.drc` | No finding over 561 rules |
| KLayout antenna, `antenna.drc` | No finding over 31 rules |
| KLayout density, `density.drc` | No finding over 7 rules |
| KLayout LVS, `sg13g2.lvs`, whole chip against `spice/lw_ihp_testchip.cdl` | Every core device and net matches, and every pin pairs with the schematic net of its name. The deck itself never reports this chip as clean, because the I/O ring's substrate ties merge where the ring cells abut. `lvsdb-report.rb` accepts only those: 3 ties and antenna diodes paired by class and area within 1 %, and the 8 ring nets next to them (0 unexplained, 13 accepted) |
| Netgen LVS, op-amp and oscillator against `spice/lw_ihp_testchip.spice` | Netlists match uniquely (10 and 64 devices) |
| Netgen LVS, whole core | Devices match (79). Every net matches except the two npn13G2 emitters, which IHP's Magic extraction leaves unconnected inside the foundry's cell |
| Negative test: the op-amp's input and bias swapped, KLayout LVS | Fails: 2 nets under the wrong pin name |
| Negative test: the same swap, Netgen LVS | Fails: "Top level cell failed pin matching" |

Magic, Netgen and KLayout are the builds Latchworks ships (its `signoff-tools-v1` release).

Before the composer fix (`b4d6ceb`), the crosscheck's KLayout DRC found 5 Pin.f_M2 findings that
every Latchworks check had passed: three of the oscillator's port pins were 5 nm wider than their
wires. The flattened GDS that the sign-off jobs give the decks turns a placed cell's pins into
labels, so the decks never saw those pin shapes. The built-in DRC now checks pins itself
(`acac282`, below).

Tests run on the final code:

- `npm test`: 920 tests pass.
- `cd app && npm run typecheck && npm test`: clean; 53 tests pass.
- The IHP SG13G2 engine tests (`LATCHWORKS_SIGNOFF_REQUIRED=1 node --test
  --test-name-pattern="\[ihp-sg13g2\]" test/signoff-engine.test.ts`, the real decks): 50 tests pass, none skipped (15 minutes).

## How it was built, and what to run to reproduce it

```
node examples/ihp-sg13g2-testchip/build.ts <projectDir>                 # schematics, layouts, composition, pad ring, fill
node examples/ihp-sg13g2-testchip/build.ts <projectDir> export <out>    # the tapeout files
```

`build.ts` runs in stages (`schematics`, `layout`, `compose`, `padring`, `fill`, `export`). The
first command runs all of them except `export`. `project/` is the result of the stages up to
`padring` on an empty folder. The fill adds 83 559 shapes (8 MB), so it is not committed. Run it on
a copy before the decks or the export:

```
cp -r examples/ihp-sg13g2-testchip/project /tmp/chip
node examples/ihp-sg13g2-testchip/build.ts /tmp/chip fill
node examples/ihp-sg13g2-testchip/build.ts /tmp/chip export /tmp/chip-out
```

Every number in "Predicted measurements" (Magic on PATH for the Magic column; about 70 minutes):

```
node examples/ihp-sg13g2-testchip/predict.ts examples/ihp-sg13g2-testchip/project [corners|mc|pvt|all] [--runs 200] [--json file]
```

One cell at one corner, as the predictions run it:

```
node tools/cli.ts sim examples/ihp-sg13g2-testchip/project --cell opamp --corner tt [--post-layout [--pex builtin|magic]] [--json]
```

`--cell` is one of `hbt`, `opamp`, `ring`, `osc`, `drv`. `--corner` is one of `tt`, `ss`, `ff`,
`sf`, `fs`.

The checks (Magic, Netgen and KLayout on PATH; the PDK's decks from `npm run setup`):

```
node tools/cli.ts check   /tmp/chip --cell chip
node tools/cli.ts signoff /tmp/chip --cell chip --timeout 120
examples/ihp-sg13g2-testchip/crosscheck.sh /tmp/chip-out <work folder>
```

Use `--timeout 120` because Magic's full DRC of the filled chip takes about 10 minutes, and other
work on the same machine slows it.

### Steps

1. **Schematics** through the MCP server's `patch_schematic`, `set_analyses` and `set_specs`, in
   process. The op-amp is the `miller_opamp` starter circuit. Its compensation capacitor and
   nulling resistor are replaced by the package's MIM capacitor and P+ poly; the starter uses ideal
   parts. Each block's testbench loads every signal that leaves the chip with what it meets there:
   the bond pad with its ESD (2 pF) and a probe (1 pF), both off-chip parts (`offChip`) that the
   layout, LVS and tapeout leave out. The HBT stage's 100 µA bias source is off-chip too.
2. **Leaf layouts** (`hbt`, `ring`, `div2`, `drv`, `opamp`) from `generate_and_verify_layout`,
   each DRC and LVS clean.
3. **Composition**, also from `generate_and_verify_layout`, with `useSavedBlocks` and `blockRows`.
   The oscillator's dividers sit in two rows over the ring and the driver. The chip has the HBT
   stage over the oscillator and the op-amp. `pinEdges` puts each of the chip's pins on the core
   edge that faces its pad, so no ring wire crosses the core.
4. **Pad ring** through `cli padring --save`: IHP's I/O cells, corners and fillers closing the
   ring by abutment, bond pads, the seal ring, and each signal pad wired to its core pin.
5. **Fill** through `cli density --fill --save`.
6. **Tapeout files** through `cli export --format tapeout --unpack`: GDS, LEF, Liberty, the SPICE
   netlist (the core as its own subcircuit, the top placing it and every ring cell as the
   foundry's CDL subcircuit), the flat CDL that IHP's KLayout LVS reads, and the datasheet.

### Bugs in Latchworks this chip found (all fixed)

Each fix has an automated test.

- **Fill and density on a real chip** (`e9a3a54`):
  - The CLI's `signoff`, `density` and `export` generated a new layout instead of using the
    cell's saved one (the chip with its pad ring). `density --fill` could not save the filled
    layout. `signoff` never ran the density deck.
  - Density counted a placed foundry cell's keep-out as metal, and fill could not go into the
    ring's empty metal. Density and fill now see the cell's real geometry.
  - IHP's density limits apply to the whole chip and have no window, but they were checked per
    window.
  - IHP's poly fill must cover its active fill whole, and did not.
  - The built-in DRC's keep-out rule flagged fill.
  - Fill went too close to the HBTs. IHP's AFil.e, GFil.f, MFil.d and TM1Fil.d / TM2Fil.d now
    come from the package's `fill.deviceCellKeepout`.
- **KLayout LVS of a chip** (`4c70340`):
  - IHP's deck merges the substrate ties of abutting ring cells into one device, whose size and
    position depend on the ring. Such a tie now pairs with a schematic tie of its class by area
    within 1 %, on any ring.
  - An npn13G2 inside a placed block was not held to the package's record of its findings, so
    its findings counted as the user's.
- **Wide-metal spacing** (`9b877da`): IHP's Magic deck asks for 0.22 µm next to Metal1 wider than
  0.3 µm (M1.e), and 0.24 µm next to Metal2–5 wider than 0.39 µm (Mn.e). The package had neither
  rule, so the built-in DRC passed layouts that Magic flagged. With the rules in, the assisted
  router, the DRD halos, shields, the pad ring's wiring and every pitch now space wide metal
  correctly. Turning or mirroring a placed cell also drifted by a grid step; it no longer does.
- **Tapeout netlist** (`0f535eb`, `1dd4a58`):
  - A chip with a pad ring was exported as its core alone, so LVS of the exported GDS against
    the exported netlist could not match.
  - Netgen reads a `0` inside a subcircuit as a net of that subcircuit, so the exported netlist
    split the ground into one net per block. The ground is now passed as a port.
  - IHP's KLayout deck could not match the hierarchical netlist. The bundle now also has the flat
    CDL that Latchworks' own sign-off job gives KLayout.
- **Time limit for sign-off** (`afacac7`): `cli signoff` gave each deck 10 minutes. Magic's full
  DRC of this chip with fill takes longer, and a deck stopped at the limit was reported as "Magic
  stopped with an error", with advice to update the tool. The report now says that the deck ran
  out of time and how to give it more (`--timeout`, 60 minutes by default).
- **Magic PEX with an HBT** (`f1df1f0`):
  - Magic wrote the foundry's npn13G2 cell as `.subckt npn13G2`, the name of the model's own
    subcircuit, and ngspice refused the netlist. The job now renames the cell first.
  - Magic's IHP extraction leaves the npn13G2's emitter unconnected inside the cell, so the
    netlist would simulate a dead transistor. The job now refuses such a layout and says to use
    the built-in extraction.
- **Pins off their metal** (`b4d6ceb`, `acac282`): a cell made of blocks gave its port pins a
  width of 4 λ (0.4 µm on IHP) on wires drawn at the default route width (0.39 µm). IHP's KLayout
  DRC flags such a pin (Pin.f), but no check in Latchworks did, because the decks' flattened GDS
  turns a placed cell's pins into labels. Each composed pin is now cut to its wire. The built-in
  DRC has a `pin` rule for the cell's own pins and those of every cell it places. The rule also
  found the RF cells' port pins, which were centred on the ends of their lines, half off the metal.
- **Pin directions** (`fd60e08`): the LEF and the datasheet guessed each pin's direction from its
  name, so `aout`, `hout` and `fout` were written as inputs. They now take the direction of the
  schematic's pin.

## What it does not cover

- **Fabrication and the shuttle's own checks.** The chip has not been submitted. IHP's own
  submission checks, and whatever fill or sealing IHP adds, were not run.
- **The HBT's inside, in Netgen.** IHP's Magic extraction leaves the npn13G2's emitter unconnected
  inside the foundry's cell. Netgen LVS therefore compares HBTs as closed boxes; KLayout LVS checks
  them device by device. For the same reason the HBT stage has no Magic PEX column.
- **Which extraction is right.** Latchworks' and Magic's extractions differ by 9 % on the ring.
  Both are rule-based; no field solver was run.
- **Electrical behaviour on silicon:** ESD beyond what the foundry's pads give, latch-up beyond
  the decks' LU rules, noise, bonding and the board. The analog pads' series resistor (`padres`)
  is not used: each core pin is wired straight to its pad. The pad and probe are modelled as a
  lumped 2 pF + 1 pF, not from the pad cell's netlist.
- **Mismatch, temperature and supply** are simulated at tt only, and the corners at 27 °C and
  1.2 V only.
- **The desktop app's sign-off jobs** stop each deck step after 15 minutes (`STEP_LIMIT` in
  `app/src-tauri/src/signoff.rs`). A full Magic DRC of this filled chip took 10–20 minutes here,
  depending on what else the machine was doing, so run the decks from the command line with
  `--timeout`.
- **Slots in wide metal (Slt.c).** Magic's deck flags metal wider than 30 µm in both directions
  that has no slots; KLayout's deck does not have this rule. The HBT stage's input capacitor is
  therefore two 28 µm MIM plates rather than one plate about 40 µm square. Magic found no Slt.c finding on the
  chip.

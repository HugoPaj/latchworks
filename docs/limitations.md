# Limitations

What Latchworks does not do yet, or does only in part. The [README](../README.md) lists the headlines.

## Foundry sign-off coverage

Foundry sign-off covers 82 of the 86 devices (SKY130 26 of 28, GF180MCU 38 of 39, IHP SG13G2 18 of
19): the transistors (SKY130's native `nfet_03v3_nvt` and `nfet_05v0_nvt`, its ESD transistors and
GF180MCU's native `nfet_06v0_nvt`, drawn one finger per strip, included), the junction diodes
(SKY130's 11 V ones and GF180MCU's N-well diodes `diode_nw2ps_03v3` and `_06v0` included), the poly,
diffusion and well resistors, the MIM capacitors and the bipolars each package marks `signoff: true`
(SKY130: `res_generic_po`, `res_generic_nd`, `res_generic_pd`, `res_high_po` and `res_xhigh_po` with
the foundry's slot contacts (at every width, 0.35 and 0.69 µm included), `cap_mim_m3_1`,
`cap_mim_m3_2`, the 5 V and 11 V junction diodes and the four `npn_05v5`/`pnp_05v5` cells; GF180MCU:
the four `*polyf_s`/`*polyf_u` resistors, the high-resistance `ppolyf_u_1k`, `_2k` and `_3k`,
`nplus_u`, `pplus_u`, `nplus_s`, `pplus_s`, `nwell`, the 2 fF, 1.5 fF and 1 fF MIM capacitors, the
3.3 V / 6 V nd2ps, pd2nw and nw2ps diodes and the ten `npn_*`/`pnp_*` cells; IHP SG13G2: `rsil`,
`rppd`, `rhigh`, `cap_cmim`, `dantenna`, `dpantenna`, and IHP's own `pnpMPA`, `npn13G2`, `npn13G2l`,
`npn13G2v`, `diodevdd_2kv`, `diodevdd_4kv`, `diodevss_2kv` and `diodevss_4kv` cells). IHP's HBT and
ESD diode cells are checked by Netgen as closed boxes (each copy present, of the right kind and on
the right nets; their insides are IHP's), by KLayout whole; Magic DRC reports IHP's own latch-up
findings inside the HBT cells (4 per `npn13G2`, 5 per `npn13G2l`/`npn13G2v`), labelled as the
foundry's, and nothing outside them; the package records those findings, so the check passes when
each copy has exactly them (count and rules) and nothing of yours is flagged, and fails, saying
expected against found and what to do, on any other count or rule. An HBT cannot be turned a quarter
(IHP's KLayout LVS deck reads its emitter length by orientation); the properties panel and the
layout's side panel say so when one is selected (as does the MCP device list): mirror it or turn it
180° instead. SKY130's ESD NMOS is offered at its five widths up to 26.5 µm only (30.25, 40.31 and
50.99 µm break latch-up rule LU.2 with one finger); an old project with one of those widths still
simulates, with a warning, but its layout is a placeholder, and sign-off and the tapeout precheck
fail on it. Every device of the three packages is drawn: the MOS varactors (SKY130 `cap_var_lvt` and
`cap_var_hvt`, a gate across an N-well tie; IHP SG13G2 `sg13_hv_svaricap`, two interleaved poly
combs over IHP's buried layer, with the `SVaricap` text its decks look for) and GF180MCU's Schottky
diode `sc_diode` (an n+ cathode and an unimplanted anode under the Schottky marker in a deep N-well,
inside a substrate ring) pass every deck of their package alone and beside an inverter, with their
sizes compared. IHP's Netgen LVS cannot compare `sg13_hv_svaricap`: the foundry's Magic extraction
writes it as a Verilog-A device, which Netgen 1.5 skips. That check leaves it out of its schematic
and says so in its result (`uncompared`); IHP's KLayout LVS compares it, with w, l and Nx. The
GF180MCU KLayout LVS deck does not compare a diode's area, and IHP's Netgen setup does not compare a
`cap_cmim`'s size (its KLayout LVS does), so a resized device there is not caught by that deck; the
built-in LVS does catch both (`test/foundry-cells.test.ts`).

## Bundled sign-off programs

The installers include KLayout 0.30.14 (batch only, with its own Ruby), Magic 8.3.709 and Netgen
1.5.272 (headless, on their own Tcl 8.6; on Windows built under Cygwin and shipped with its
runtime), built by `.github/workflows/signoff-tools.yml`; `LATCHWORKS_MAGIC`, `LATCHWORKS_KLAYOUT`
and `LATCHWORKS_NETGEN` still choose another copy, and a build without them runs the ones on your
PATH.

## Pad ring, seal ring and shuttle harness

The pad ring is IHP SG13G2's and SKY130's, the seal ring IHP's only (GF180MCU declares no pad
library, and neither it nor SKY130 a seal ring; Tiny Tapeout's analog tile and, on SKY130, Caravel's
analog user project area are declared as harnesses; Caravel's digital and wafer.space's user areas
are not). On SKY130, the inverter with its ring is clean in KLayout DRC (the pad cells in full) and
in Magic DRC, which reads the pad cells as abstract views (Magic's rules do not describe SkyWater's
I/O cells from the inside, and say so in the report), passes LVS with Magic and Netgen with the ring
cells as closed boxes, and passes Magic's antenna check with what it reports inside the pad cells
left out; nothing compares the inside of SKY130's pad cells with their netlist (the package has no
KLayout LVS deck). On IHP, the inverter with its ring is clean in KLayout DRC and passes LVS with
Magic and Netgen, which compares IHP's pad, corner and filler cells as closed boxes (present, of the
right kind, on the right nets; their insides are taken from the foundry as delivered; a wire of
yours through a pad's inside is left to the built-in DRC, which flags it) and the core device for
device; a pad on the wrong net, a pad missing and a pad of the wrong kind each fail it. Magic DRC
reads IHP's pad cells flattened into the chip (read hierarchically, Magic misreads the substrate
contact ring split between the pads and the cells inside them, as IHP's own Magic setup flattens
such cells for) and finds nothing inside them, also with digital input and output pads; a shape of
yours inside a pad fails it. IHP's KLayout LVS deck (which has no black-box option) finds 3 device
differences inside the pads: it compares the substrate-tie area of each abutted supply pad merged
with its neighbours' exactly with the per-cell value in IHP's CDL. The package records each of those
exactly (by device class with the layout's and the schematic's values), so the ringed inverter
passes with them marked as the foundry's, and any other finding, a recorded one missing, or a ring
that is wrong (the same three cases) fails with expected against found. The records hold for the
ring the engine test draws; another arrangement whose neighbours change them fails, and its findings
need reviewing before they are recorded. On SKY130 and GF180MCU the inverter placed in Tiny
Tapeout's analog tile is clean in every DRC, LVS and antenna deck of its package, and pins named the
other way round fail LVS; its files pass every item of Tiny Tapeout's own precheck (tt-support-tools
53ac72e), and submissions without the stripes, with the wrong top cell or (GF180MCU) with Metal5
fail it (`test/tt-precheck-engine.test.ts`). Nothing has been submitted to a shuttle.

## Density

SKY130 has no density deck installed, so its density is not checked.

## Digital flow

The digital flow is for small blocks (a counter, a SAR's logic), not a full-chip digital
implementation.

## Live sessions

There is no hosted relay or accounts for live sessions yet: you run the relay yourself.

## Devices left out

Some PDK devices are left out (for example extended-drain and RF devices, and ESD devices on
GF180MCU, whose pinned models have none); the PDK package files list what is in.

## Layout hierarchy

An array of placed cells is stored as separate placements (GDSII gets one SREF per copy, not an
AREF).

## Analysis

The IR-drop check is static (DC currents from the operating point, no transient peaks, no via-array
current crowding) and uses the same sheet and cut resistances as the PEX; it has not been compared
with a foundry IR tool. Ranking nets by spec impact runs one simulation per net. OASIS files are
written without compression or name tables (any OASIS file is read, compressed ones included), and a
path of odd width is written as the polygon it covers. Harmonic balance runs on a real Xyce 7.9
build in CI (`xyce-verify.yml`); VACASK is checked only against its documented output format and a
stand-in program. Oscillator phase noise comes from an ngspice transient with the devices' own noise
injected (resistors, MOSFET white and 1/f noise, bipolar shot and 1/f noise, from each package's
measured tables) and the carrier band-passed out; neither ngspice nor Xyce has HB or PSS noise
(`.hbnoise`, `.pnoise`), so there is no small-signal phase noise analysis. SKY130's native
transistors are modelled only at the W/L pairs the foundry's model bins define; the checks refuse
any other pair and list the ones there are. Mismatch contributions use the AVt measured from each
package's mismatch models; where the models carry none (SKY130 and GF180MCU native and ESD
transistors) or do not scale as Pelgrom says (SKY130 `nfet_03v3_nvt`), they fall back to an oxide
estimate and say so. They are a linear estimate; Monte Carlo remains the check.

## AI agents

Agents that join a live session through a relay are held by review mode while anyone in the session
has it on; an older agent that ignores it is flagged with Undo, and a client holding the room key
can still bypass it.

## GDS import

GDS import reads into the open schematic cell's layout (layouts are saved per cell in the project
folder; MCP `edit_layout` edits stay in memory), and stores slanted edges as staircases.

## CACE

The CACE templates have not been run with CACE itself.

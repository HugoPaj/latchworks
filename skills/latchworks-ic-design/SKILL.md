---
name: latchworks-ic-design
description: Design, verify and tape out analog/mixed-signal cells in Latchworks through its MCP server (tools/mcp-server.ts). Use when asked to build or fix a schematic, size transistors, meet specs across corners, lay out a cell, or prepare a tapeout bundle on SKY130, GF180MCU or IHP SG13G2.
---

# Latchworks IC design

You drive a real design: every tool runs the actual netlister, ngspice, layout, DRC/LVS/PEX
and tapeout engines. Numbers come from simulation, not from you. Never claim a spec passes
until `run_sim` or `run_specs_matrix` says so.

The server runs in one of these modes:

- **Project folder** (`--project <dir>`): when the Latchworks app has that project open, you
  edit it live in the person's window (they see each change at once and can undo it);
  otherwise every edit is saved to the folder and the app picks it up. Either way, say what
  you are about to change.
- **Live session** (`--session <link> --name <you>`): you are a participant in someone's
  open design through a relay. They see your cursor and edits as they happen.

Make risky changes in an experiment (below), not on the live design.

## The loop

1. **`describe_circuit` and `review_comments`.** Read the digest first: devices with W/L
   and pin→net, nets, detected motifs (mirror, diff pair, cascode, inverter, feedback),
   check issues, specs and, after a run, operating regions. Use `render_view_svg`
   (`as: "image"`) when a picture helps. Call `review_comments {action: "list"}` before
   changing a reviewed design to see comments pinned to parts, nets, or layout spots.
2. **`size_with_gmid`.** Pick gm/ID per role: about 5–8 for speed or mirrors, 10–15 for
   gain or matching, 15–20 for low power. Give `id` and `l`, and get W (the total width),
   its fingers and m from live device characterization; `params` holds them by the
   package's names. Pass `applyTo: ["M1"]` to write them into the schematic. `ftEstimated`
   means the package gave no gate capacitance, so fT is a rough guide.
3. **`patch_schematic`.** Add devices by pin→net map. You never place coordinates; the
   tool wires stubs and labels for you. Patches are atomic: if an op fails or adds a check
   error, nothing changes and you get the reason. Fix the op and retry rather than passing
   `allowErrors`. To wire to a net `describe_circuit` shows by an automatic name (`n3`),
   name it first with `rename_net` (a patch that wires to `n3` is refused); several renames in
   one patch each name a net as `describe_circuit` showed it before the patch. `connect` on a pin
   already on another named net moves the pin (its wire to the old net is cut) and says so.
4. **`set_analyses` / `set_specs`, then `run_sim`.** Configure standard analyses (`tran`,
   `op`, `dc`, `ac`, `noise`, `stb`, `sp`, `sweep`, `mc`) plus `hb` (harmonic balance on
   Xyce), `pz` (pole-zero on ngspice), and `tranNoise` (transient noise on a DC source in
   ngspice). `mc.mode` picks what Monte Carlo varies: `both` (process and mismatch),
   `mismatch` (matching, at the selected corner) or `process`; `list_pdks` lists the modes a
   PDK offers (`monteCarloModes`). An oscillator with no time-varying source needs a kick:
   `ic: [{net, value}]` starts the transient there (`nodeset` guides the operating point),
   and the run after layout keeps it. To test start-up (a bandgap, a bias loop), power up with
   `tran: {rampSupplies: 5e-6}` rather than `uic`: the supplies and every other DC source rise from 0 in the transient
   while `op` and `dc` keep them, and `uic` starts every node, the supply too, at 0 V. Check the OP table. Every amplifying device should be `sat`, and nothing
   should sit in `triode` or `off` by accident. Pass `testbench` to `run_sim` when a cell
   defines multiple testbenches; `set_analyses` and `set_specs` with a new `testbench` name
   add one (a copy of the analyses, no specs) and edit it without changing which one later
   calls use. A source is named as drawn: `"vdd"` or `"core"` for the supply. Ask for `signals` to get numbers back, and use custom
   `measures` (`"tran: tr = rise(out, 0.1, 0.9)"`) for one-off questions. A sweep or
   Monte Carlo run gives each spec's worst value with its `run`, and `perRun` the values
   of every run; `op` comes from the first run (`opRun`).
5. **`optimize_circuit`.** Only after the topology is right. Bound each knob with the PDK
   limits (`MP.w`, `R1.value`, `V1.dc`, `var:ibias`), list `corners` to optimize the worst
   case, and run it in an experiment.
6. **`run_specs_matrix`.** Run corners × temperature × supply (passing `testbench` if
   targeting a non-default testbench) before you call a spec met. Report the worst corner
   and Cpk, not just the typical value. To see why a run fails, repeat it with `run_sim`
   (`corner`, `temperature`, `supply: "min"|"max"`) and look at its waveform with
   `render_view_svg`: a small-signal margin says nothing about a large step (a MOS
   capacitor whose bias collapses at one end of the swing oscillates there).
7. **`analyze_sensitivity_and_noise`.** Find which device dominates each spec and the
   noise, and fix that device, not its neighbours. Without `params` it ranks W and L of
   every MOS transistor and the chip's resistors and capacitors, a matched pair as one knob
   (`M1+M2.w`, which you can also give yourself and `optimize_circuit` takes; a 1:4 pair stays 1:4);
   `notRanked` lists what did not fit. Give bipolars and diodes in `params`.
8. **`run_analog_lint`.** Checks the real OP and waveforms for SOA overstress, devices out
   of saturation, floating gates and headroom. Errors here block tapeout.
9. **`generate_and_verify_layout`** (`simulate: true`), **`rank_parasitic_nets`**, and
   **`edit_layout`**. Generates the layout, then runs DRC, LVS and PEX, and gives pre- vs
   post-layout spec deltas. Run `rank_parasitic_nets` to find which nets' parasitics move
   specs most before editing routes. Use `edit_layout` (µm) for moves, rotates, flips, and
   routes, then verify again; note that `edit_layout` edits stay in the MCP server's
   in-memory session cache (used by `render_view_svg`, `export_design`, and
   `build_tapeout_bundle`) unless you pass `save: true`, which stores the edited layout in
   the project; unsaved edits are overwritten when `generate_and_verify_layout` regenerates
   from the schematic.
   LVS verdict `incomplete` means ideal parts inside the cell have no layout (`lvs.noLayout`,
   each with a fix): replace them with PDK devices, or, if one is testbench (a load), set
   `{offChip:true}` with `patch_schematic`. Before tapeout add `signoff: true`: it runs the
   PDK's own decks (Magic DRC, KLayout DRC, Netgen LVS) when those programs are installed,
   and returns each violation with its place and a fix. A check reported as `missing` did
   not run; tell the user what to install rather than calling the layout clean.
   `signoffNote` names devices whose shape is a placeholder, not the foundry's. After hand edits,
   a pad ring or fill, **`signoff`** runs the decks on the layout as it stands (without
   regenerating it; `dieUm` and `fill` for the chip's density decks), and **`run_sim`** with
   `postLayout: true` simulates that layout's extraction (`pexMode`).
   **Layout copilot** (the `layout-analog-block` prompt walks it): set intent first with
   `set_layout_constraints` (matched groups such as a `common-centroid-2d` quad, symmetry
   pairs, diff-pair / shielded / supply nets, per-device overrides; saved on the cell) and
   check it with `get_layout_constraints`. Generate with `floorplan` (`row`, `2d-rows`,
   `symmetric`; left out, `symmetric` when the cell has a vertical symmetry constraint) and
   `pinEdges`, or try several with `layout_experiment` fork → compare → promote. For a
   differential circuit whose offset matters (a comparator, a latch, an OTA's input stage),
   give each half-circuit's devices as symmetry pairs: the pairs and their channel tracks are
   mirrored (PMOS over the channel, the rest under it), and a matched group that is also a
   symmetry pair is split ABBA | BAAB about the axis, so both sides' parasitics match. A plain
   row with modgens matches the devices but not their wiring (a StrongARM's offset after
   layout was tens of mV in a row and under 1 mV mirrored). The block's wiring in its parent
   counts too: read `pex.unbalanced` from `generate_and_verify_layout` on the parent. A latch
   beside the comparator, or a clock wire climbing through it to the other edge, gave a
   comparator chip 6 to 9 mV. Put the load in a row of its own under the block (`blockRows`),
   and bring a pin that must leave the other way out on the block's side edge (`pinEdges`
   E or W on the block). Read the layout with `inspect_layout_digest` (ratsnest, constraint status, DRC
   clusters, LVS, top parasitics, `next` steps; `violationIndex`, `net` or `device` crops the
   SVG). Edit with one atomic `patch_layout` (`route_diff_pair`, `mirror_route`, `route_bus`,
   `assist_route`, `shield_net`, `abut`, `regenerate_device`, `update_from_schematic`,
   `fix_drc`, ...; blocks by hand with `place_cell`, `array_placement`, `align`,
   `distribute`, `set_placement`, `remove_placement`): a failing op, an LVS regression or more DRC violations roll the whole
   patch back with the reason, so read it and resend. `fix_drc` repairs off-grid, width,
   area, enclosure, notch, spacing and tap-distance findings deterministically and lists what
   it could not fix; feed foundry deck findings to it with `foundry`. Use `save: true` to
   keep the result in the project (`generate_and_verify_layout` regenerates from scratch).
   **RF passives and EM.** Draw a spiral, transformer, line or MOM capacitor with `rf_layout`
   (a new cell of its own; `save: true`), extract it with `em_extract` (`solver: "fasthenry"`
   when installed, else `"rlc"`), and put it back into the circuit with `insertInto` and
   `connections`. Keep `model: "physical"` for anything whose noise matters (an LNA's input
   match): the S-parameter block is noiseless, and the checks say so. Route low-resistance RF
   nets wide (a `minWidthNm` net rule) before trusting post-layout gain.
   **Capacitor DACs.** Give a binary-weighted MIM array one `common-centroid-2d` matched group
   (same device and unit size, each bit's weight as its `m`, top plates on one net): it is drawn
   as a 2D common-centroid array. A note saying it fell back to one row names what to change.
   **Digital macros in an analog chip.** Harden the logic with `harden_digital_block`
   (`save: true`, `xspice: true`, `signoff: true`); the cell of the same name then simulates
   through its XSPICE view, and the macro is signed off alone. Place it as a block (the cell's own
   devices may sit beside it: they are laid out as a block of their own) and run
   `generate_and_verify_layout` with `useSavedBlocks`: the macro goes in as an opaque cell, its
   pins brought out and routed, and `signoff: true` compares its inside against its CDL. By hand,
   `patch_layout`'s `place_cell` takes the macro's name; its access wiring moves with it. The
   tapeout precheck fails a macro that is not signed off for its current files. The block's
   connections name the macro's supply pins too (IHP `VDD`/`VSS`, SKY130 `VPWR`/`VGND`: wire them
   to `vdd` and `0`) and its buses as the model writes them (`d_0`). Stack the macro and its analog
   block in rows with `maxWidthUm` and leave the order to the generator: the macro's supplies leave
   toward the block they feed, and if a net is still left open it tries the rows in another order
   and says which it kept. Give `blockRows` only to fix the order yourself: a net that then has to go
   round a block (two faces of a wide macro) is routed round it with a note saying how much longer
   it is; reorder the rows or turn the block if that matters for the net. In the pad ring, a port on a
   macro's input or output takes a digital input or output pad (`pad_ring` suggests it), not an
   analog one: the output pad's buffer drives the bond pad, not the macro's smallest cell.
   **Die size.** The shuttle's die is a limit on each side, not on area. The ring's frame (corners,
   seal ring, edge) is fixed, so the busiest side sets the width. `pad_ring`'s suggested plan
   already spreads the pads over all four sides for the die with the shortest longer side (IHP's
   1 mm die takes four pads on a side): a pad whose core pin faces north may sit on the east or west
   side and turn the corner, which costs a routing track beside both edges, and each side keeps its
   pins' order so no wires cross. Keep its sides unless you have a reason (a pad by the block it
   serves); if you give your own `pads`, spread them the same way. Stack long blocks in rows
   (`blockRows`) so the core is not one long row. `pad_ring`'s plan gives the die before you save it.
10. **`export_design` and `build_tapeout_bundle`.** Use `export_design` to export a single
    format (`spice`, `xschem`, `cace`, `gds`, `oasis`, `lef`, or `lib`; outputs must stay
    inside the project or `--out` root). Use `build_tapeout_bundle` to write a ZIP with
    GDS, LEF, Liberty, SPICE, CACE YAML and a SHA-256 manifest. It only counts as
    tapeout-ready when DRC = 0, LVS is clean and every sign-off check ran clean.

## Experiments

- Use `experiment {action:"fork", name:"opt"}` and then pass `experiment:"opt"` to any
  tool. The live design stays as it was.
- Experiments are kept in the project folder (`.latchworks/experiments/`), so a later
  session can still compare and promote them.
- Use `experiment {action:"compare"}` to see the parameter diff and the metric deltas,
  with a verdict.
- Use `promote` only when the comparison says it is better and the human agrees, and
  `drop` dead ends.
- Use one experiment per idea and name it after the idea (`wider_tail`, `cascode_load`).
- Use `migrate_pdk {mode:"experiment"}` to try a port to another PDK without touching the
  original.
- Use `diff_versions` to show exactly what changed before you ask for a promotion.

## Patch op syntax

```json
[
  {"op":"add_device","name":"M1","device":"nmos","params":{"w":2,"l":0.5},"connections":{"d":"x","g":"inp","s":"tail"}},
  {"op":"add_part","kind":"res","name":"R1","props":{"value":"10k"},"connections":{"p":"out","n":"x"}},
  {"op":"add_device","name":"R2","device":"resistor","value":"2k","connections":{"p":"x","n":"0"}},
  {"op":"realize","name":"R1"},
  {"op":"add_part","kind":"vsource","name":"VB","props":{"dc":0.9},"connections":{"p":"vb","n":"0"}},
  {"op":"add_part","kind":"pin","name":"out","props":{"dir":"out"}},
  {"op":"set_params","name":"M1","params":{"w":"4","nf":2}},
  {"op":"set_vars","vars":{"ibias":"20u"}},
  {"op":"connect","net":"x","pins":["M2.g","M3.g"]},
  {"op":"rename_net","from":"x","to":"n1"},
  {"op":"remove_part","name":"R1"},
  {"op":"insert_template","templateId":"miller_opamp","mode":"new_cell","cellName":"ota"},
  {"op":"set_params","name":"vref","params":{"dir":"power"}},
  {"op":"set_view","kind":"spice","code":".subckt cmp inp inn out vdd 0 ...\n.ends cmp"},
  {"op":"set_view","macro":true}
]
```

- `device` takes a role (`nmos`, `pmos`, `nmos_lvt`, …) or a PDK device id
  (`nfet_01v8`). See `get_pdk_devices`.
- Pin aliases are `d/g/s/b` for MOS, `p/n` or `+/-` for two-terminal parts, and
  `inp/inn/out` for an op-amp.
- Ground is `0` (also `gnd`, `vss`). Use `vdd` for the default supply. An unconnected bulk
  is tied to its rail automatically, with a warning.
- Quantities accept SI suffixes: `10k`, `2.2u`, `1meg`, `20f`. W and L are in µm.
- For a package resistor or capacitor of a given value, do not work out W and L: use
  `add_device` with `value` (`"device":"resistor"`/`"capacitor"` picks the package's fit, or
  name one), or `realize` an ideal `res`/`cap` once the design works. The result's `sized`
  gives the params and the achieved value; `get_pdk_devices` shows each one's `density`.
  `realize` on a package resistor or capacitor sizes it again (`value`, `device`, or
  `sizing: {maxL: 50}` to split a long resistor into segments in series, which the layout
  stands side by side). `M` is milli, as in SPICE: write `2Meg` for 2 MΩ.
- `set_params` with `device` (beside `params` or in it) swaps a device for another of the same kind and pins (a low-Vt
  for a standard PMOS), keeping its nets and the sizes the new one takes.
- `set_view` adds a view to the patched cell (a SPICE, extracted or Verilog text, or with
  `macro` a hardened macro's XSPICE model); a cell with no schematic netlists its view.
  `remove_view` drops one. A pin's direction is `set_params` with `dir`. A block on an extracted
  view is wired by port name. An extraction the app made records its layout, and after a layout
  edit the checks flag a block on it (`stale-view-`) until the cell is extracted again; a view
  added as text is not checked, so add it again after the layout changes.
- Measures read SI suffixes too: `at(v(out), 5n)`, and take a wave expression inside the
  call: `at(v(outp)-v(outn), 50n)`, `vmax(v(outp)-v(outn))`. An `op` spec takes one too
  (`"=(v(outp)+v(outn))/2"` for a common mode).
- A source's current is the signal `i(VL)` (any analysis: `op`, `value` at a sweep point). Kind
  `current` counts what a source delivers, so a load source on an output reads negative.
- `duty` and `overshoot` are in per cent: a quarter is `min: 24, max: 26`, not 0.24.
- A pulse takes `delay, rise, fall, width, period` or SPICE's `td, tr, tf, pw, per`; any
  other field is refused. A patch that removes a net a spec measures warns: repoint it.
- A cell placed as a block keeps its own ideal parts, a 1 pF it was tested into too (also
  after layout): put the test load in a testbench cell, or the parent loads the block twice.
- Every argument must have the shape `tools/list` gives: a list where one string is asked
  for is refused (`harness` `check` takes several as `"drc-klayout,lvs-klayout"`).

## PDK quick reference

| PDK | Supplies | Core MOS | Lmin / Wmin (µm) | Corners |
|---|---|---|---|---|
| `sky130` | 1.8 V core (max 1.95), 3.3 V I/O | `nfet_01v8` / `pfet_01v8` (+ `_lvt`) | 0.15 / 0.42 | tt, ff, ss, sf, fs |
| `gf180mcu` | 3.3 V core (max 3.63), 5 V hv | `nfet_03v3` / `pfet_03v3` | 0.28 / 0.22 | typical, ff, ss, sf, fs |
| `ihp-sg13g2` | 1.2 V core (max 1.32), 3.3 V I/O | `sg13_lv_nmos` / `sg13_lv_pmos` (fingers are `ng`) | 0.13 / 0.15 | tt, ff, ss, sf, fs |

On every PDK, a supply above its max is an SOA error. Use the thick-oxide devices
(sky130 `*_g5v0d10v5`, gf180 `*_05v0` and `*_06v0`, IHP `sg13_hv_*`) for anything on the
I/O rail.

## Analog pitfalls to check every time

- **Minimum L.** It gives poor gain and poor matching. Use 2–4× Lmin for mirrors, diff
  pairs and loads.
- **Mirror and diff-pair matching.** The paired devices need the same L, the same
  orientation and the same `nf`.
- **Headroom.** Add up the V_DSsat of every stack against the supply at the slow corner and
  the lowest supply, not just at typical.
- **Floating nodes.** A high-impedance node needs a DC path, such as a CMFB loop or a bias
  set by feedback. The OP will "converge" anyway, to garbage.
- **Stability.** Use the `stb` analysis to check phase margin with the real load
  capacitance. Margins under 45° ring.
- **Post-layout.** If PEX moves a spec more than its margin, fix the layout (wire length,
  coupling) before you resize.
- **Typical isn't the answer.** A design that passes only at tt is not done.

## Reporting back

Lead with pass or fail per spec, giving the worst corner and its value. Then list what you
changed (part, parameter, from → to) and what is still open. Each open item says what to
do next. If you addressed open `review_comments`, reply on those threads (`action: "reply"`)
summarizing what changed (and `resolve` only when complete).

// Foundry Liberty reader upgrades (templates, constraints, ff/latch, when, bounded lookups) and the
// pure-TypeScript multi-corner STA with its SDC reader and SPEF writer (core/digital-sta.ts and its
// submodules).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { lookupTable, lookupTableBounded, parseLiberty, type LibertyLibrary } from "../core/macro-char.ts";
import { emitSpef, insertBuffer, parseSdc, runSta, type StaCorner, type StaNetlist, type StaNetRc } from "../core/digital-sta.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------- a small library at three corners ----------

/**
 * A hand-written library in the shape foundry libraries take: several templates (one with its axes
 * the other way round), 1-D power tables, a flop with reset (ff group, setup/hold, recovery/removal,
 * rising_edge and clear arcs), a delay cell, a latch, and `when` conditions. `k` scales every delay.
 */
function libText(name: string, k: number, voltage: number): string {
  const d = (base: number, slope: number, load: number) => (base + slope * load) * k;
  // delay_3x3: variable_1 slew, variable_2 load. delay_swap: variable_1 load, variable_2 slew.
  const table = (kind: string, base: number, slopeLoad: number, slopeSlew: number, swap = false) => {
    const slews = [0.01, 0.1, 0.5], loads = [0.001, 0.01, 0.05];
    if (!swap)
      return `${kind} (delay_3x3) { values ( ${slews.map((s) => `"${loads.map((c) => d(base + slopeSlew * s, slopeLoad, c).toFixed(5)).join(", ")}"`).join(", ")} ); }`;
    return `${kind} (delay_swap) { values ( ${loads.map((c) => `"${slews.map((s) => d(base + slopeSlew * s, slopeLoad, c).toFixed(5)).join(", ")}"`).join(", ")} ); }`;
  };
  const cons = (kind: string, v: number) => `${kind} (vio_3x3) { values ( ${[0.01, 0.1, 0.5].map((cs) => `"${[0.01, 0.1, 0.5].map((rs) => ((v + 0.1 * cs - 0.05 * rs) * k).toFixed(5)).join(", ")}"`).join(", ")} ); }`;
  const comb = (rel: string, sense: string, base: number, swap = false, when?: string) => `
      timing () { related_pin : "${rel}"; timing_sense : ${sense}; ${when ? `when : "${when}";` : ""}
        ${table("cell_rise", base, 4, 0.3, swap)} ${table("rise_transition", base * 0.5, 6, 0.2, swap)}
        ${table("cell_fall", base * 0.9, 3.5, 0.3, swap)} ${table("fall_transition", base * 0.4, 5, 0.2, swap)} }`;
  return `/* ${name}: hand-written test library */
library (${name}) {
  delay_model : table_lookup;
  time_unit : "1ns"; voltage_unit : "1V"; current_unit : "1mA"; leakage_power_unit : "1nW";
  capacitive_load_unit (1, pf); pulling_resistance_unit : "1kohm";
  nom_voltage : ${voltage}; nom_temperature : 25; nom_process : 1;
  default_max_transition : 1.5;
  slew_lower_threshold_pct_rise : 20; slew_upper_threshold_pct_rise : 80;
  lu_table_template (delay_3x3) { variable_1 : input_net_transition; variable_2 : total_output_net_capacitance;
    index_1 ("0.01, 0.1, 0.5"); index_2 ("0.001, 0.01, 0.05"); }
  lu_table_template (delay_swap) { variable_1 : total_output_net_capacitance; variable_2 : input_net_transition;
    index_1 ("0.001, 0.01, 0.05"); index_2 ("0.01, 0.1, 0.5"); }
  lu_table_template (vio_3x3) { variable_1 : constrained_pin_transition; variable_2 : related_pin_transition;
    index_1 ("0.01, 0.1, 0.5"); index_2 ("0.01, 0.1, 0.5"); }
  power_lut_template (pwr_1d) { variable_1 : input_transition_time; index_1 ("0.01, 0.5"); }
  power_lut_template (pwr_2d) { variable_1 : input_transition_time; variable_2 : total_output_net_capacitance;
    index_1 ("0.01, 0.5"); index_2 ("0.001, 0.05"); }
  cell (BUF) { area : 3; cell_leakage_power : 1.5;
    pg_pin (VPWR) { pg_type : primary_power; voltage_name : VPWR; } pg_pin (VGND) { pg_type : primary_ground; voltage_name : VGND; }
    pin (A) { direction : input; capacitance : 0.002; }
    pin (X) { direction : output; function : "A"; max_capacitance : 0.06; max_fanout : 8;
      internal_power () { related_pin : "A"; rise_power (pwr_2d) { values ("0.002, 0.003", "0.004, 0.005"); } fall_power (pwr_2d) { values ("0.002, 0.003", "0.004, 0.005"); } }
      ${comb("A", "positive_unate", 0.05)} } }
  cell (INV) { area : 2; cell_leakage_power : 1;
    pin (A) { direction : input; capacitance : 0.0015; }
    pin (Y) { direction : output; function : "!A"; max_capacitance : 0.06; ${comb("A", "negative_unate", 0.03, true)} } }
  cell (DLY) { area : 6; cell_leakage_power : 2;
    pin (A) { direction : input; capacitance : 0.0015; }
    pin (X) { direction : output; function : "A"; max_capacitance : 0.03; ${comb("A", "positive_unate", 0.4)} } }
  cell (NAND2) { area : 3; cell_leakage_power : 1.2;
    pin (A) { direction : input; capacitance : 0.002; } pin (B) { direction : input; capacitance : 0.002; }
    pin (Y) { direction : output; function : "!(A&B)"; max_capacitance : 0.06;
      ${comb("A", "negative_unate", 0.04, false, "B")} ${comb("A", "negative_unate", 0.06, false, "!B")} ${comb("B", "negative_unate", 0.045)} } }
  cell (DFFR) { area : 20; cell_leakage_power : 5;
    ff (IQ, IQN) { clocked_on : "CLK"; next_state : "D"; clear : "!RESET_B"; }
    pin (CLK) { direction : input; clock : true; capacitance : 0.0018;
      internal_power () { rise_power (pwr_1d) { values ("0.01, 0.012"); } fall_power (pwr_1d) { values ("0.008, 0.01"); } } }
    pin (D) { direction : input; capacitance : 0.0017;
      timing () { related_pin : "CLK"; timing_type : setup_rising; ${cons("rise_constraint", 0.12)} ${cons("fall_constraint", 0.15)} }
      timing () { related_pin : "CLK"; timing_type : hold_rising; ${cons("rise_constraint", -0.04)} ${cons("fall_constraint", -0.03)} } }
    pin (RESET_B) { direction : input; capacitance : 0.0019;
      timing () { related_pin : "CLK"; timing_type : recovery_rising; ${cons("rise_constraint", 0.2)} }
      timing () { related_pin : "CLK"; timing_type : removal_rising; ${cons("rise_constraint", 0.1)} } }
    pin (Q) { direction : output; function : "IQ"; max_capacitance : 0.06;
      timing () { related_pin : "CLK"; timing_sense : non_unate; timing_type : rising_edge;
        ${table("cell_rise", 0.3, 4, 0.2)} ${table("rise_transition", 0.05, 6, 0.1)} ${table("cell_fall", 0.28, 3.5, 0.2)} ${table("fall_transition", 0.04, 5, 0.1)} }
      timing () { related_pin : "RESET_B"; timing_sense : positive_unate; timing_type : clear;
        ${table("cell_fall", 0.25, 3.5, 0.2)} ${table("fall_transition", 0.04, 5, 0.1)} } } }
  cell (DLATCH) { area : 15; dont_use : true;
    latch (IQ, IQN) { enable : "GATE"; data_in : "D"; }
    pin (D) { direction : input; capacitance : 0.0017; }
    pin (GATE) { direction : input; capacitance : 0.0017; }
    pin (Q) { direction : output; function : "IQ"; } }
}`;
}

const SS = parseLiberty(libText("lib_ss", 1.5, 1.6));
const TT = parseLiberty(libText("lib_tt", 1.0, 1.8));
const FF = parseLiberty(libText("lib_ff", 0.6, 1.95));
const CORNERS: StaCorner[] = [
  { name: "ss", libraries: [SS], rcScale: { res: 1.2, cap: 1.1 } },
  { name: "tt", libraries: [TT] },
  { name: "ff", libraries: [FF], rcScale: { res: 0.8, cap: 0.9 } },
];

// ---------- Liberty reader ----------

test("parseLiberty reads every template and resolves each table's own template", () => {
  assert.deepEqual(Object.keys(TT.templates ?? {}).sort(), ["delay_3x3", "delay_swap", "pwr_1d", "pwr_2d", "vio_3x3"]);
  assert.equal(TT.templates!.delay_swap.variable1, "total_output_net_capacitance");
  assert.deepEqual(TT.templates!.vio_3x3.index1, [0.01, 0.1, 0.5]);
  assert.equal(TT.templates!.pwr_1d.kind, "power_lut_template");
  assert.equal(TT.defaultMaxTransition, 1.5);
  // INV's tables use the swapped template: read back in canonical order (index1 slew, index2 load).
  const buf = TT.cells.find((c) => c.name === "BUF")!.pins[1].timing[0].cellRise;
  const inv = TT.cells.find((c) => c.name === "INV")!.pins[1].timing[0].cellRise;
  assert.deepEqual(inv.index1, [0.01, 0.1, 0.5]);
  assert.deepEqual(inv.index2, [0.001, 0.01, 0.05]);
  assert.equal(inv.values.length, 3);
  assert.ok(inv.values[2][0] > inv.values[0][0], "rows follow slew after the transpose");
  assert.ok(inv.values[0][2] > inv.values[0][0], "columns follow load after the transpose");
  assert.ok(Math.abs(lookupTable(inv, 0.1, 0.01) - (0.03 + 0.3 * 0.1 + 4 * 0.01)) < 1e-9);
  assert.ok(Math.abs(lookupTable(buf, 0.1, 0.01) - (0.05 + 0.3 * 0.1 + 4 * 0.01)) < 1e-9);
  // 1-D power table over the input transition only.
  const clk = TT.cells.find((c) => c.name === "DFFR")!.pins.find((p) => p.name === "CLK")!;
  assert.deepEqual(clk.internalPower[0].risePower, { index1: [0.01, 0.5], index2: [], values: [[0.01], [0.012]] });
});

test("parseLiberty reads constraints, timing types, when, ff, latch, clock and dont_use", () => {
  const dff = TT.cells.find((c) => c.name === "DFFR")!;
  assert.deepEqual(dff.ff, { vars: ["IQ", "IQN"], clockedOn: "CLK", nextState: "D", clear: "!RESET_B" });
  assert.equal(dff.latch, undefined);
  assert.equal(dff.pins.find((p) => p.name === "CLK")!.clock, true);
  const d = dff.pins.find((p) => p.name === "D")!;
  assert.deepEqual(d.timing.map((t) => t.timingType), ["setup_rising", "hold_rising"]);
  const setup = d.timing[0];
  assert.deepEqual(setup.riseConstraint!.index1, [0.01, 0.1, 0.5]);
  assert.ok(Math.abs(lookupTable(setup.riseConstraint!, 0.1, 0.01) - (0.12 + 0.01 - 0.0005)) < 1e-9, "index1 is the constrained pin's slew");
  assert.ok(setup.fallConstraint);
  const q = dff.pins.find((p) => p.name === "Q")!;
  assert.deepEqual(q.timing.map((t) => [t.timingType, t.timingSense]), [["rising_edge", "non_unate"], ["clear", "positive_unate"]]);
  assert.deepEqual(q.timing[1].cellRise.values, [], "clear has only a fall arc");
  const rb = dff.pins.find((p) => p.name === "RESET_B")!;
  assert.deepEqual(rb.timing.map((t) => t.timingType), ["recovery_rising", "removal_rising"]);
  const nand = TT.cells.find((c) => c.name === "NAND2")!.pins.find((p) => p.name === "Y")!;
  assert.deepEqual(nand.timing.map((t) => t.when), ["B", "!B", undefined]);
  const latch = TT.cells.find((c) => c.name === "DLATCH")!;
  assert.deepEqual(latch.latch, { vars: ["IQ", "IQN"], enable: "GATE", dataIn: "D" });
  assert.equal(latch.dontUse, true);
});

test("lookupTable clamps (never extrapolates) and lookupTableBounded says where the query fell", () => {
  const t = { index1: [0.1, 0.5], index2: [1, 10], values: [[1, 2], [3, 4]] };
  const inside = lookupTableBounded(t, 0.3, 5.5);
  assert.deepEqual(inside, { value: 2.5, clampedLow: false, outOfRangeHigh: false, xOutOfRange: false, yOutOfRange: false });
  const low = lookupTableBounded(t, 0.0, 0.5);
  assert.deepEqual(low, { value: 1, clampedLow: true, outOfRangeHigh: false, xOutOfRange: true, yOutOfRange: true });
  const high = lookupTableBounded(t, 0.3, 100);
  assert.equal(high.value, 3, "clamped to the last load column, not extrapolated");
  assert.equal(high.outOfRangeHigh, true);
  assert.equal(high.yOutOfRange, true);
  assert.equal(high.xOutOfRange, false);
  assert.equal(lookupTable(t, 5, 100), 4, "both axes past the end: the corner value");
  assert.equal(lookupTable(t, -1, -1), 1);
  // The old reader extrapolated linearly (5, 100) to ~42: never again.
  assert.ok(lookupTable(t, 5, 100) <= 4);
  // Scalar and one-axis tables.
  assert.equal(lookupTable({ index1: [], index2: [], values: [[0.7]] }, 3, 3), 0.7);
  assert.equal(lookupTable({ index1: [0.1, 0.5], index2: [], values: [[1], [2]] }, 0.3, 9), 1.5);
});

// ---------- SDC ----------

const PORTS: StaNetlist["ports"] = [
  { name: "clk", direction: "input" },
  { name: "rst_n", direction: "input" },
  { name: "din", direction: "input" },
  { name: "dout", direction: "output" },
  { name: "VPWR", direction: "input", use: "power" },
];

test("parseSdc reads the Phase 1 commands through the Tcl interpreter", () => {
  const sdc = parseSdc(
    `set period 5.0
create_clock -name core -period $period -waveform {0 2.5} [get_ports clk]
create_clock -name vclk -period [expr {$period * 2}]
set_clock_uncertainty 0.1 [get_clocks core]
set_clock_uncertainty -hold 0.05 [get_clocks core]
set_clock_groups -asynchronous -group {core} -group [get_clocks vclk]
foreach p {din} { set_input_delay 1.0 -clock core [get_ports $p] }
set_input_delay -min 0.2 -clock core [get_ports din]
set_input_delay 0.5 -clock core [get_ports rst_n]
set_output_delay 1.5 -clock core [get_ports dout]
set_false_path -from [get_clocks vclk] -to [get_clocks core]
set_driving_cell -lib_cell BUF -pin X [all_inputs -no_clocks]
set_input_transition 0.05 [get_ports clk]
set_load 0.01 [get_ports dout]
set_max_fanout 10 [current_design]
set_max_transition 1.2 [current_design]
set_max_capacitance 0.08 [current_design]
set_units -time ns -capacitance pF
`,
    { ports: PORTS, design: "top" },
  );
  assert.deepEqual(sdc.clocks, [
    { name: "core", period: 5, waveform: [0, 2.5], sources: ["clk"] },
    { name: "vclk", period: 10, waveform: [0, 5], sources: [] },
  ]);
  assert.deepEqual(sdc.uncertainty, [{ clock: "core", setup: 0.1, hold: 0.1 }, { clock: "core", hold: 0.05 }]);
  assert.deepEqual(sdc.clockGroups, [[["core"], ["vclk"]]]);
  assert.deepEqual(sdc.inputDelays, [
    { port: "din", clock: "core", clockFall: false, max: 1, min: 0.2 },
    { port: "rst_n", clock: "core", clockFall: false, max: 0.5, min: 0.5 },
  ]);
  assert.deepEqual(sdc.outputDelays, [{ port: "dout", clock: "core", clockFall: false, max: 1.5, min: 1.5 }]);
  assert.deepEqual(sdc.falsePaths, [{ from: ["clock:vclk"], to: ["clock:core"], setup: true, hold: true }]);
  assert.deepEqual(Object.keys(sdc.drivingCells).sort(), ["din", "rst_n"]);
  assert.equal(sdc.inputTransitions.clk, 0.05);
  assert.equal(sdc.loads.dout, 0.01);
  assert.equal(sdc.maxFanout, 10);
  assert.equal(sdc.maxTransition, 1.2);
  assert.equal(sdc.maxCapacitance, 0.08);
});

test("parseSdc refuses constructs outside Phase 1 and names the line and the fix", () => {
  const refused: [string, RegExp][] = [
    ["create_clock -period 10 [get_ports clk]\ncreate_generated_clock -name div2 -source [get_ports clk] -edges {1 3 5} [get_pins u1/Q]", /line 2: create_generated_clock -edges is not supported in Phase 1\. Describe the clock with -divide_by/],
    ["create_clock -period 10 [get_ports clk]\ncreate_generated_clock -name div2 -source [get_ports clk] -divide_by 1.5 [get_pins u1/Q]", /-divide_by must be a whole number of 1 or more/],
    ["create_generated_clock -name div2 -source [get_ports clk] -divide_by 2 [get_pins u1/Q]", /no clock is defined on clk\. Define the master with create_clock/],
    ["create_clock -period 10 [get_ports clk]\nset_multicycle_path 2 -setup -from [get_ports din]", /set_multicycle_path is outside the Phase 1.*register the path/],
    ["create_clock -period 10 [get_ports clk]\nset_clock_latency 0.5 [get_clocks clk]", /set_clock_latency is outside.*propagated clock tree/],
    ["set_max_delay 2 -from [get_ports din]", /set_max_delay is outside/],
    ["set_case_analysis 0 [get_ports din]", /tie the pin in the RTL/],
    ["create_clock -period 10 [get_ports clk]\nset_input_delay 1 [get_ports din]", /-clock is missing\..*virtual clock/],
    ["create_clock -period 10 [get_ports clk]\nset_false_path -from [get_ports din] -through [get_pins u1/A]", /-through is not supported/],
    ["create_clock -period 10 [get_ports nope]", /no port|nothing matches "nope"/],
    ["set_input_delay 1 -clock ghost [get_ports din]", /no clock named "ghost"/],
    ["create_clock -period 10 -waveform {0 2 5 7} [get_ports clk]", /-waveform takes two edges/],
    ["set_units -time ps", /reads SDC in ns/],
    ["report_checks", /report_checks is not an SDC command the timer reads/],
    ["create_clock -period 10 [get_ports clk]\nset_output_delay 1 -clock clk [get_ports din]", /din is an input port\. Use set_input_delay/],
  ];
  for (const [text, re] of refused) assert.throws(() => parseSdc(text, { ports: PORTS }), re, text);
});

// ---------- a shift register with reset ----------

/** in -> ff1 -> ff2 -> out, clock through a buffer, reset through a buffer. */
function shiftRegister(): StaNetlist {
  return {
    name: "shreg",
    ports: PORTS,
    instances: [
      { name: "cbuf", cell: "BUF", pins: { A: "clk", X: "clk_b", VPWR: "VPWR", VGND: "VGND" } },
      { name: "rbuf", cell: "BUF", pins: { A: "rst_n", X: "rst_b" } },
      { name: "ff1", cell: "DFFR", pins: { CLK: "clk_b", D: "din", RESET_B: "rst_b", Q: "q1" } },
      { name: "ff2", cell: "DFFR", pins: { CLK: "clk_b", D: "q1", RESET_B: "rst_b", Q: "q2" } },
      { name: "obuf", cell: "BUF", pins: { A: "q2", X: "dout" } },
    ],
  };
}

const SDC = `create_clock -name clk -period 5 [get_ports clk]
set_input_transition 0.05 [get_ports clk]
set_clock_uncertainty -setup 0.1 [get_clocks clk]
set_input_delay 1.0 -clock clk [get_ports din]
set_input_delay 1.0 -clock clk [get_ports rst_n]
set_input_transition 0.05 [get_ports {din rst_n}]
set_output_delay 1.0 -clock clk [get_ports dout]
set_load 0.005 [get_ports dout]
`;

const NETS: StaNetRc[] = [
  // An RC tree: the clock buffer to both flops through a branch point.
  { net: "clk_b", segments: [
    { from: "cbuf/X", to: "n1", res: 0.1, cap: 0.002 },
    { from: "n1", to: "ff1/CLK", res: 0.05, cap: 0.001 },
    { from: "n1", to: "ff2/CLK", res: 0.08, cap: 0.0015 },
  ] },
  // Lumped.
  { net: "q1", res: 0.2, cap: 0.004 },
  { net: "dout", res: 0.1, cap: 0.003 },
];

test("runSta times setup, hold, recovery and removal at SS, TT and FF", () => {
  const r = runSta({ netlist: shiftRegister(), corners: CORNERS, sdc: SDC, nets: NETS });
  assert.equal(r.refused, false, r.errors.join("\n"));
  assert.equal(r.clean, true, r.errors.join("\n"));
  assert.deepEqual(r.corners.map((c) => c.corner), ["ss", "tt", "ff"]);
  for (const c of r.corners) {
    assert.equal(c.checks.setup.endpoints, 3, "ff1/D, ff2/D, dout");
    assert.equal(c.checks.hold.endpoints, 3);
    assert.equal(c.checks.recovery.endpoints, 2);
    assert.equal(c.checks.removal.endpoints, 2);
    assert.ok(c.power.total > 0 && c.power.switching > 0 && c.power.internal > 0 && c.power.leakage > 0);
  }
  // Setup is worst at SS, hold at FF.
  assert.equal(r.worst.setup!.corner, "ss");
  assert.equal(r.worst.hold!.corner, "ff");
  const ss = r.corners[0], tt = r.corners[1], ff = r.corners[2];
  assert.ok(ss.checks.setup.wns! < tt.checks.setup.wns! && tt.checks.setup.wns! < ff.checks.setup.wns!);
  // ff1 -> ff2 hold path at FF: clock tree, clk-to-q, wire.
  const h = ff.checks.hold.paths.find((x) => x.endpoint === "ff2/D")!;
  assert.equal(h.startpoint, "clk");
  assert.deepEqual(h.stages.map((s) => s.kind), ["clock", "clock", "clock", "clock", "launch", "wire"]);
  assert.deepEqual(h.stages.map((s) => s.pin), ["clk", "cbuf/A", "cbuf/X", "ff1/CLK", "ff1/Q", "ff2/D"]);
  assert.ok(Math.abs(h.stages[5].arrival - h.arrival) < 1e-9);
  assert.ok(h.stages[5].delay > 0, "Elmore wire delay on the lumped net");
  assert.ok(Math.abs(h.slack - (h.arrival - h.required)) < 1e-9);
  // The late path to ff2/D is the synchronous reset through ff1's clear arc (RESET_B -> Q).
  const p = ss.checks.setup.paths.find((x) => x.endpoint === "ff2/D")!;
  assert.equal(p.startpoint, "rst_n");
  assert.deepEqual(p.stages.map((s) => [s.pin, s.kind, s.cell ?? ""]), [["rst_n", "input", ""], ["rbuf/A", "wire", ""], ["rbuf/X", "cell", "BUF"], ["ff1/RESET_B", "wire", ""], ["ff1/Q", "cell", "DFFR"], ["ff2/D", "wire", ""]]);
  assert.ok(Math.abs(p.stages[5].arrival - p.arrival) < 1e-9);
  assert.ok(Math.abs(p.slack - (p.required - p.arrival)) < 1e-9);
  // Required = period + capture clock latency - setup - uncertainty.
  const capLat = ss.clockLatency["ff2/CLK"].min;
  assert.ok(Math.abs(p.required - (5 + capLat - p.margin - 0.1)) < 1e-9);
  // The RC tree puts ff2's clock pin later than ff1's (longer branch).
  assert.ok(ss.clockLatency["ff2/CLK"].max > ss.clockLatency["ff1/CLK"].max);
  // Recovery from the reset input through its buffer.
  const rec = ss.checks.recovery.paths[0];
  assert.match(rec.endpoint, /^ff[12]\/RESET_B$/);
  assert.equal(rec.startpoint, "rst_n");
  assert.equal(rec.stages[0].kind, "input");
  // Deterministic.
  assert.deepEqual(runSta({ netlist: shiftRegister(), corners: CORNERS, sdc: SDC, nets: NETS }), r);
});

test("a hold violation under clock skew is found at FF and fixed by delay cells", () => {
  const skew = { "ff2/CLK": 0.6 };
  const bad = runSta({ netlist: shiftRegister(), corners: CORNERS, sdc: SDC, nets: NETS, clockArrivals: skew });
  assert.equal(bad.clean, false);
  assert.equal(bad.worst.hold!.corner, "ff");
  assert.equal(bad.worst.hold!.endpoint, "ff2/D");
  assert.ok(bad.worst.hold!.slack < 0);
  assert.ok(bad.errors.some((e) => /^hold fails: .* ff2\/D \(corner ff\)\. Add delay cells/.test(e)), bad.errors.join("\n"));
  const hp = bad.corners[2].checks.hold.paths[0];
  assert.equal(hp.endpoint, "ff2/D");
  assert.ok(hp.required > 0.6, "the capture clock's extra skew is in the required time");

  // Insert two delay cells between ff1/Q and ff2/D.
  let fixed = insertBuffer(shiftRegister(), { net: "q1", sinks: ["ff2/D"], cell: "DLY", input: "A", output: "X", name: "hold1" });
  fixed = insertBuffer(fixed, { net: "hold1_out", sinks: ["ff2/D"], cell: "DLY", input: "A", output: "X", name: "hold2" });
  assert.deepEqual(fixed.instances.slice(-2).map((i) => [i.name, i.pins]), [["hold1", { A: "q1", X: "hold1_out" }], ["hold2", { A: "hold1_out", X: "hold2_out" }]]);
  const good = runSta({ netlist: fixed, corners: CORNERS, sdc: SDC, nets: NETS, clockArrivals: skew });
  assert.equal(good.clean, true, good.errors.join("\n"));
  assert.ok(good.worst.hold!.slack >= 0);
  assert.ok(good.worst.setup!.slack >= 0, "setup still met at SS");
  const path = good.corners[2].checks.hold.paths.find((x) => x.endpoint === "ff2/D")!;
  assert.deepEqual(path.stages.filter((s) => s.kind === "cell").map((s) => s.cell), ["DLY", "DLY"]);
  assert.throws(() => insertBuffer(shiftRegister(), { net: "q1", sinks: ["ff1/D"], cell: "DLY", input: "A", output: "X" }), /not a sink of net q1/);
});

test("a setup violation is reported with the critical path", () => {
  const tight = SDC.replace("-period 5", "-period 1.2");
  const r = runSta({ netlist: shiftRegister(), corners: CORNERS, sdc: tight, nets: NETS });
  assert.equal(r.clean, false);
  assert.equal(r.worst.setup!.corner, "ss");
  assert.ok(r.corners[0].checks.setup.violations > 0);
  assert.ok(r.corners[0].checks.setup.tns <= r.corners[0].checks.setup.wns!);
  assert.ok(r.errors.some((e) => /^setup fails:.*relax the clock period/.test(e)));
});

test("design-rule and above-range lookups are repair findings and sign-off failures", () => {
  // A 0.2 pF load on dout: above the BUF's max_capacitance (0.06) and its tables' last index (0.05).
  const heavy = SDC.replace("set_load 0.005", "set_load 0.2") + "set_max_fanout 1 [current_design]\n";
  const repair = runSta({ netlist: shiftRegister(), corners: CORNERS, sdc: heavy, nets: NETS, mode: "repair" });
  assert.equal(repair.refused, false);
  assert.ok(repair.capViolations.some((v) => v.pin === "obuf/X" && v.limit === 0.06 && v.load > 0.2), JSON.stringify(repair.capViolations));
  assert.ok(repair.rangeViolations.some((v) => v.instance === "obuf" && v.table === "cell_rise" && v.yMax === 0.05 && v.y > 0.2));
  assert.ok(repair.fanoutViolations.some((v) => v.pin === "cbuf/X" && v.fanout === 2 && v.limit === 1));
  assert.ok(repair.slewViolations.some((v) => v.pin === "dout" && v.limit === 1.5) || repair.slewViolations.length === 0);
  assert.equal(repair.clean, true, "repair mode: timing is met, the rest are findings for buffering");
  assert.ok(repair.warnings.some((w) => /capacitance \(max_capacitance\) violation/.test(w)));
  assert.ok(repair.warnings.some((w) => /above the characterised range.*clamps rather than extrapolates/.test(w)));

  const signoff = runSta({ netlist: shiftRegister(), corners: CORNERS, sdc: heavy, nets: NETS, mode: "signoff" });
  assert.equal(signoff.clean, false);
  assert.ok(signoff.errors.some((e) => /above the characterised range/.test(e)));
  assert.ok(signoff.errors.some((e) => /fanout violation/.test(e)));

  // A tight max_transition flags slews.
  const slew = runSta({ netlist: shiftRegister(), corners: CORNERS, sdc: SDC + "set_max_transition 0.06 [current_design]\n", nets: NETS, mode: "repair" });
  assert.ok(slew.slewViolations.length > 0 && slew.slewViolations.every((v) => v.slew > 0.06 && v.limit === 0.06));
});

test("the Phase 1 envelope: latches, undeclared ports, unknown cells and loops are refused with a fix", () => {
  const withLatch = shiftRegister();
  withLatch.instances.push({ name: "lat", cell: "DLATCH", pins: { D: "din", GATE: "clk_b", Q: "lq" } });
  const l = runSta({ netlist: withLatch, corners: CORNERS, sdc: SDC });
  assert.equal(l.refused, true);
  assert.match(l.errors.join("\n"), /Latches are outside the Phase 1 timing envelope.*lat \(DLATCH\).*flip-flops/);

  const undeclared = runSta({ netlist: shiftRegister(), corners: CORNERS, sdc: SDC.replace("set_output_delay 1.0 -clock clk [get_ports dout]\n", "").replace("set_input_delay 1.0 -clock clk [get_ports rst_n]\n", "") });
  assert.equal(undeclared.refused, true);
  assert.match(undeclared.errors[0], /rst_n \(input\), dout \(output\).*set_false_path -from.*asyncPorts/);

  // Declared asynchronous: a false path from the reset, asyncPorts for the output.
  const declared = runSta({
    netlist: shiftRegister(), corners: CORNERS, nets: NETS, asyncPorts: ["dout"],
    sdc: SDC.replace("set_output_delay 1.0 -clock clk [get_ports dout]\n", "").replace("set_input_delay 1.0 -clock clk [get_ports rst_n]\n", "") + "set_false_path -from [get_ports rst_n]\n",
  });
  assert.equal(declared.clean, true, declared.errors.join("\n"));
  assert.equal(declared.corners[0].checks.recovery.endpoints, 0, "an asynchronous reset is not timed");
  assert.equal(declared.corners[0].checks.setup.endpoints, 2);

  const unknown = shiftRegister();
  unknown.instances[0] = { ...unknown.instances[0], cell: "NOPE" };
  assert.match(runSta({ netlist: unknown, corners: CORNERS, sdc: SDC }).errors[0], /Cells missing from the corner libraries: NOPE.*Map the netlist/);

  const loop = shiftRegister();
  loop.instances.push({ name: "i1", cell: "INV", pins: { A: "l2", Y: "l1" } }, { name: "i2", cell: "INV", pins: { A: "l1", Y: "l2" } });
  assert.match(runSta({ netlist: loop, corners: CORNERS, sdc: SDC }).errors[0], /Combinational loop through .*i[12]\/[AY].*flip-flop/);

  const badSdc = runSta({ netlist: shiftRegister(), corners: CORNERS, sdc: SDC + "set_multicycle_path 2 -setup -from [get_ports din]\n" });
  assert.equal(badSdc.refused, true);
  assert.match(badSdc.errors[0], /^SDC line 9: set_multicycle_path is outside/);
});

test("two clocks: asynchronous groups are not timed against each other, related ones are", () => {
  const net: StaNetlist = {
    name: "cdc",
    ports: [{ name: "clka", direction: "input" }, { name: "clkb", direction: "input" }, { name: "d", direction: "input" }, { name: "q", direction: "output" }],
    instances: [
      { name: "fa", cell: "DFFR", pins: { CLK: "clka", D: "d", RESET_B: "one", Q: "x" } },
      { name: "inv", cell: "INV", pins: { A: "x", Y: "xn" } },
      { name: "fb", cell: "DFFR", pins: { CLK: "clkb", D: "xn", RESET_B: "one", Q: "q" } },
      { name: "tie", cell: "BUF", pins: { A: "d", X: "one" } },
    ],
  };
  const base = `create_clock -name a -period 4 [get_ports clka]
create_clock -name b -period 6 [get_ports clkb]
set_input_delay 0.5 -clock a [get_ports d]
set_output_delay 0.5 -clock b [get_ports q]
`;
  const related = runSta({ netlist: net, corners: CORNERS, sdc: base });
  assert.equal(related.refused, false, related.errors.join("\n"));
  const p = related.corners[1].checks.setup.paths.find((x) => x.endpoint === "fb/D")!;
  assert.equal(p.launchClock, "a");
  assert.equal(p.captureClock, "b");
  // Launch edges 0, 4, 8; capture 0, 6, 12: the tightest setup relation is 2 ns (4 -> 6).
  assert.ok(Math.abs(p.required + p.margin - (2 + related.corners[1].clockLatency["fb/CLK"].min)) < 1e-9);

  const async = runSta({ netlist: net, corners: CORNERS, sdc: base + "set_clock_groups -asynchronous -group a -group b\n" });
  assert.equal(async.corners[1].checks.setup.paths.some((x) => x.endpoint === "fb/D" && x.launchClock === "a"), false);
  const falseClocks = runSta({ netlist: net, corners: CORNERS, sdc: base + "set_false_path -from [get_clocks a] -to [get_clocks b]\n" });
  assert.equal(falseClocks.corners[1].checks.setup.paths.some((x) => x.endpoint === "fb/D" && x.launchClock === "a"), false);
});

test("an inverted clock and a half-cycle path use the falling edge", () => {
  const net: StaNetlist = {
    name: "neg",
    ports: [{ name: "clk", direction: "input" }, { name: "d", direction: "input" }, { name: "q", direction: "output" }],
    instances: [
      { name: "ci", cell: "INV", pins: { A: "clk", Y: "clkn" } },
      { name: "f1", cell: "DFFR", pins: { CLK: "clk", D: "d", RESET_B: "r", Q: "m" } },
      { name: "f2", cell: "DFFR", pins: { CLK: "clkn", D: "m", RESET_B: "r", Q: "q" } },
      { name: "rb", cell: "BUF", pins: { A: "d", X: "r" } },
    ],
  };
  const r = runSta({ netlist: net, corners: CORNERS, sdc: `create_clock -period 10 [get_ports clk]\nset_input_delay 1 -clock clk [get_ports d]\nset_output_delay 1 -clock clk [get_ports q]\n` });
  assert.equal(r.refused, false, r.errors.join("\n"));
  const p = r.corners[1].checks.setup.paths.find((x) => x.endpoint === "f2/D")!;
  // f2 captures on the clock's falling edge (through the inverter): a 5 ns relation.
  assert.ok(Math.abs(p.required - (5 + r.corners[1].clockLatency["f2/CLK"].min - p.margin)) < 1e-9);
  const h = r.corners[1].checks.hold.paths.find((x) => x.endpoint === "f2/D")!;
  assert.ok(Math.abs(h.required - (-5 + r.corners[1].clockLatency["f2/CLK"].max + h.margin)) < 1e-9);
});

// ---------- SPEF ----------

test("emitSpef writes IEEE 1481 SPEF of the RC model", () => {
  const spef = emitSpef({ netlist: shiftRegister(), libraries: [TT], nets: NETS });
  const lines = spef.split("\n");
  for (const h of ['*SPEF "IEEE 1481-1998"', '*DESIGN "shreg"', "*T_UNIT 1 NS", "*C_UNIT 1 PF", "*R_UNIT 1 KOHM", "*NAME_MAP", "*PORTS", "*DIVIDER /", "*DELIMITER :"]) assert.ok(lines.includes(h), h);
  const map = new Map<string, string>();
  for (const l of lines) {
    const m = /^\*(\d+) (\S+)$/.exec(l);
    if (m && lines.indexOf(l) < lines.indexOf("*PORTS")) map.set(`*${m[1]}`, m[2]);
  }
  const id = (name: string) => [...map].find(([, v]) => v === name)![0];
  assert.ok(lines.includes(`${id("clk")} I`) && lines.includes(`${id("dout")} O`), "ports with directions");
  assert.equal(lines.filter((l) => l.startsWith("*D_NET")).length, 3);
  // The clock tree: total wire C, its pins, one internal node, three resistors.
  const at = lines.indexOf(`*D_NET ${id("clk_b")} 0.0045`);
  assert.ok(at > 0, spef);
  const block = lines.slice(at, lines.indexOf("*END", at) + 1);
  assert.ok(block.includes(`*I ${id("cbuf")}:X O *D BUF`));
  assert.ok(block.includes(`*I ${id("ff1")}:CLK I *D DFFR`));
  assert.ok(block.includes(`1 ${id("cbuf")}:X ${id("clk_b")}:1 0.1`), block.join("\n"));
  assert.equal(block.filter((l) => /^\d+ \S+ \S+ [\d.e-]+$/.test(l)).length, 3);
  // A lumped net is the same star runSta times: driver to sink through R, half the C at each end.
  const q1 = lines.slice(lines.indexOf(`*D_NET ${id("q1")} 0.004`));
  assert.ok(q1.includes(`1 ${id("ff1")}:Q 0.002`) && q1.includes(`2 ${id("ff2")}:D 0.002`));
  assert.ok(q1.includes(`1 ${id("ff1")}:Q ${id("ff2")}:D 0.2`));
  // Escaped names, corner scale, reproducible.
  const esc = emitSpef({ netlist: { name: "e", ports: [{ name: "a", direction: "input" }], instances: [{ name: "$abc$1", cell: "BUF", pins: { A: "a", X: "n$2" } }, { name: "u2", cell: "BUF", pins: { A: "n$2", X: "z" } }] }, libraries: [TT], nets: [{ net: "n$2", res: 0.1, cap: 0.002 }], rcScale: { res: 2, cap: 0.5 } });
  assert.match(esc, /\\\$abc\\\$1/);
  assert.match(esc, /\*D_NET \*\d+ 0\.001\n/);
  assert.match(esc, /:X \*\d+:A 0\.2\n/);
  assert.equal(emitSpef({ netlist: shiftRegister(), libraries: [TT], nets: NETS }), spef);
});

// ---------- purity ----------

// The entry and its submodules, each importing only modules before it (acyclic).
const STA_MODULES = ["core/digital-sta-types.ts", "core/digital-sdc.ts", "core/digital-sta-corner.ts", "core/digital-sta-engine.ts", "core/digital-timing-io.ts", "core/digital-sta.ts"];

for (const [k, file] of STA_MODULES.entries())
  test(`${file} is pure, deterministic and small: no Node, DOM, PDK names, clocks or random numbers; acyclic imports`, () => {
    const src = readFileSync(join(root, file), "utf8");
    const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(imports.length > 0);
    for (const i of imports) {
      assert.ok(["./tcl.ts", "./macro-char.ts", "./digital-util.ts"].includes(i) || STA_MODULES.slice(0, k).includes(`core/${i.slice(2)}`), `${file} imports ${i}`);
    }
    assert.doesNotMatch(src, /Math\.random|Date\.now|new Date|performance\.now|process\.|require\(|globalThis|window\.|document\./);
    assert.doesNotMatch(src, /sky130|gf180|ihp|sg13g2/i);
    assert.doesNotMatch(src, /as any|@ts-ignore|@ts-expect-error/);
    const used = new Set([...src.matchAll(/Math\.(\w+)/g)].map((m) => m[1]));
    for (const f of used) assert.ok(["max", "min", "abs", "sqrt", "round", "ceil", "floor", "trunc", "imul", "sign"].includes(f), `Math.${f} is not on the deterministic list`);
    assert.ok(src.split("\n").length <= 720, `${file} has ${src.split("\n").length} lines; split it along a seam`);
  });

test("core/digital-sta.ts holds no code of its own: it re-exports its submodules", () => {
  const src = readFileSync(join(root, "core/digital-sta.ts"), "utf8");
  const code = src.split(/\r?\n/).filter((l) => !l.startsWith("//") && l.trim() !== "");
  for (const l of code) assert.match(l, /^(export \{|\s+(type )?\w+,?$|\} from "\.\/digital-[a-z-]+\.ts";)/, l);
});

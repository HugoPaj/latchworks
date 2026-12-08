// Pro timing on the foundry digital flow: generated (divided, inverted) clocks, integrated
// clock-gating checks, OCV clock derate with clock reconvergence pessimism removal, the IEEE 1497
// SDF 3.0 writer (core/digital-sta.ts), Liberty ICG attributes (core/macro-char.ts) and setup gate
// sizing within drive-strength families (sizeGatesForSetup in core/digital-pnr.ts).

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLiberty } from "../core/macro-char.ts";
import { emitSdf, insertBuffer, parseSdc, runSta, type StaCorner, type StaNetlist, type StaNetRc, type StaOptions, type StaPort } from "../core/digital-sta.ts";
import { buildStdCellLibrary, generatePinAccessTable } from "../core/digital-stdcell.ts";
import {
  buildPowerGrid,
  checkPlacementLegal,
  checkStructuralEquivalence,
  driveStrengthFamilies,
  placeStandardCells,
  planFloorplan,
  repairPreRoute,
  sizeGatesForSetup,
  timePlacedDesign,
  type PnrContext,
  type PnrTiming,
} from "../core/digital-pnr.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { CFG, libText, libraryLef, macro } from "./digital-fixture.ts";

// ---------- the fixture's library plus X4 gates, a flop with reset and an integrated clock gate ----------

const SLEWS = [0.01, 0.1, 0.5], LOADS = [0.001, 0.01, 0.05];
const table = (kind: string, base: number, sl: number, ss: number, k: number) =>
  `${kind} (d3) { values ( ${SLEWS.map((s) => `"${LOADS.map((c) => ((base + ss * s + sl * c) * k).toFixed(5)).join(", ")}"`).join(", ")} ); }`;
const cons = (kind: string, v: number, k: number) =>
  `${kind} (c3) { values ( ${SLEWS.map((a) => `"${SLEWS.map((b) => ((v + 0.1 * a - 0.05 * b) * k).toFixed(5)).join(", ")}"`).join(", ")} ); }`;
const arc = (rel: string, sense: string, base: number, sl: number, k: number, type = "") =>
  `timing () { related_pin : "${rel}"; timing_sense : ${sense}; ${type ? `timing_type : ${type};` : ""} ${table("cell_rise", base, sl, 0.3, k)} ${table("rise_transition", base * 0.5, sl * 1.5, 0.2, k)} ${table("cell_fall", base * 0.9, sl * 0.9, 0.3, k)} ${table("fall_transition", base * 0.4, sl * 1.25, 0.2, k)} }`;
const PG = `pg_pin (VPWR) { pg_type : primary_power; voltage_name : VPWR; } pg_pin (VGND) { pg_type : primary_ground; voltage_name : VGND; }`;

function proLib(name: string, k: number): string {
  const extra = `
  cell (syn_inv_4) { area : 6; cell_leakage_power : 3; ${PG} pin (A) { direction : input; capacitance : 0.003; }
    pin (Y) { direction : output; function : "(!A)"; max_capacitance : 0.2; ${arc("A", "negative_unate", 0.026, 0.8, k)} } }
  cell (syn_nand2_4) { area : 8; cell_leakage_power : 3; ${PG} pin (A) { direction : input; capacitance : 0.003; } pin (B) { direction : input; capacitance : 0.003; }
    pin (Y) { direction : output; function : "!(A * B)"; max_capacitance : 0.2; ${arc("A", "negative_unate", 0.034, 0.8, k)} ${arc("B", "negative_unate", 0.037, 0.8, k)} } }
  cell (syn_dffr_1) { area : 24; cell_leakage_power : 5; ${PG}
    ff (IQ, IQN) { clocked_on : "CLK"; next_state : "D"; clear : "!RESET_B"; }
    pin (CLK) { direction : input; clock : true; capacitance : 0.0018; }
    pin (D) { direction : input; capacitance : 0.0017;
      timing () { related_pin : "CLK"; timing_type : setup_rising; ${cons("rise_constraint", 0.12, k)} ${cons("fall_constraint", 0.15, k)} }
      timing () { related_pin : "CLK"; timing_type : hold_rising; ${cons("rise_constraint", -0.04, k)} ${cons("fall_constraint", -0.03, k)} } }
    pin (RESET_B) { direction : input; capacitance : 0.0019;
      timing () { related_pin : "CLK"; timing_type : recovery_rising; ${cons("rise_constraint", 0.2, k)} }
      timing () { related_pin : "CLK"; timing_type : removal_rising; ${cons("rise_constraint", 0.1, k)} } }
    pin (Q) { direction : output; function : "IQ"; max_capacitance : 0.06;
      timing () { related_pin : "CLK"; timing_sense : non_unate; timing_type : rising_edge;
        ${table("cell_rise", 0.3, 4, 0.2, k)} ${table("rise_transition", 0.05, 6, 0.1, k)} ${table("cell_fall", 0.28, 3.5, 0.2, k)} ${table("fall_transition", 0.04, 5, 0.1, k)} }
      timing () { related_pin : "RESET_B"; timing_sense : positive_unate; timing_type : clear; ${table("cell_fall", 0.25, 3.5, 0.2, k)} ${table("fall_transition", 0.04, 5, 0.1, k)} } } }
  cell (syn_icg_1) { area : 12; cell_leakage_power : 2; clock_gating_integrated_cell : "latch_posedge"; ${PG}
    latch (IQ, IQN) { enable : "!CLK"; data_in : "GATE"; }
    pin (CLK) { direction : input; clock : true; clock_gate_clock_pin : true; capacitance : 0.002; }
    pin (GATE) { direction : input; clock_gate_enable_pin : true; capacitance : 0.0015;
      timing () { related_pin : "CLK"; timing_type : clock_gating_setup; ${cons("rise_constraint", 0.18, k)} ${cons("fall_constraint", 0.2, k)} }
      timing () { related_pin : "CLK"; timing_type : hold_rising; ${cons("rise_constraint", 0.05, k)} ${cons("fall_constraint", 0.06, k)} } }
    pin (GCLK) { direction : output; clock_gate_out_pin : true; state_function : "CLK & IQ"; max_capacitance : 0.1; ${arc("CLK", "positive_unate", 0.06, 2, k, "combinational")} } }
`;
  return libText(name, k).replace(/\}\s*$/, `${extra}\n}`);
}

const LIBS = { ss: parseLiberty(proLib("pro_ss", 1.5)), tt: parseLiberty(proLib("pro_tt", 1.0)), ff: parseLiberty(proLib("pro_ff", 0.6)) };
const CORNERS: StaCorner[] = [
  { name: "ss", libraries: [LIBS.ss], rcScale: { res: 1.2, cap: 1.1 } },
  { name: "tt", libraries: [LIBS.tt] },
  { name: "ff", libraries: [LIBS.ff], rcScale: { res: 0.8, cap: 0.9 } },
];
const pinsOf = (n: StaNetlist) => n.instances.flatMap((i) => Object.keys(i.pins).map((p) => `${i.name}/${p}`));
const close = (a: number, b: number, tol = 1e-8, what = "") => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} vs ${b}`);

// ---------- Liberty ICG ----------

test("parseLiberty reads integrated clock-gating cells: the cell type, the clock / enable / out pins and clock_gating_setup", () => {
  const icg = LIBS.tt.cells.find((c) => c.name === "syn_icg_1")!;
  assert.equal(icg.clockGatingIntegratedCell, "latch_posedge");
  const pin = (n: string) => icg.pins.find((p) => p.name === n)!;
  assert.equal(pin("CLK").clockGateClockPin, true);
  assert.equal(pin("GATE").clockGateEnablePin, true);
  assert.equal(pin("GCLK").clockGateOutPin, true);
  assert.equal(pin("CLK").clockGateEnablePin, undefined);
  assert.deepEqual(pin("GATE").timing.map((t) => t.timingType), ["clock_gating_setup", "hold_rising"]);
  assert.ok(pin("GATE").timing[0].riseConstraint!.values.length === 3);
  assert.ok(icg.latch, "the ICG's latch is read");
  assert.equal(LIBS.tt.cells.find((c) => c.name === "syn_dff_1")!.clockGatingIntegratedCell, undefined);
});

// ---------- generated clocks ----------

/** clk -> divider flop (Q fed back through an inverter) -> clock buffer -> ffB, ffC; ffA on clk feeds ffB through two delay cells. */
function divider(): StaNetlist {
  return {
    name: "gen",
    ports: [{ name: "clk", direction: "input" }, { name: "din", direction: "input" }, { name: "dout", direction: "output" }],
    instances: [
      { name: "div", cell: "syn_dff_1", pins: { CLK: "clk", D: "divn", Q: "div_q" } },
      { name: "dinv", cell: "syn_inv_1", pins: { A: "div_q", Y: "divn" } },
      { name: "gbuf", cell: "syn_clkbuf_1", pins: { A: "div_q", X: "clk_div" } },
      { name: "ffA", cell: "syn_dff_1", pins: { CLK: "clk", D: "din", Q: "qa" } },
      // the divided clock arrives a clock-to-Q late: the master's data is held back to meet hold
      { name: "hd0", cell: "syn_dly_1", pins: { A: "qa", X: "qa1" } },
      { name: "hd1", cell: "syn_dly_1", pins: { A: "qa1", X: "qa2" } },
      { name: "ffB", cell: "syn_dff_1", pins: { CLK: "clk_div", D: "qa2", Q: "qb" } },
      { name: "ffC", cell: "syn_dff_1", pins: { CLK: "clk_div", D: "qb", Q: "qc" } },
      { name: "obuf", cell: "syn_buf_1", pins: { A: "qc", X: "dout" } },
    ],
  };
}
const DIV_SDC = (source: string) => `create_clock -name clk -period 10 [get_ports clk]
set_input_transition 0.05 [get_ports clk]
create_generated_clock -name div2 -source ${source} -divide_by 2 [get_pins div/Q]
set_input_delay 0.5 -clock clk [get_ports din]
set_output_delay 0.5 -clock div2 [get_ports dout]
`;
const DIV_NETS: StaNetRc[] = [{ net: "clk_div", res: 0.1, cap: 0.004 }, { net: "qa", res: 0.2, cap: 0.003 }];

test("create_generated_clock -divide_by 2: period and edges from the master, its latency inherited, master-to-divided paths timed", () => {
  const n = divider();
  const sdc = parseSdc(DIV_SDC("[get_ports clk]"), { ports: n.ports, pins: pinsOf(n) });
  const g = sdc.clocks.find((c) => c.name === "div2")!;
  assert.deepEqual({ period: g.period, waveform: g.waveform, sources: g.sources }, { period: 20, waveform: [0, 10], sources: ["div/Q"] });
  assert.deepEqual(g.generated, { master: "clk", source: "clk", divideBy: 2 });
  // divide_by 3 takes master edges 1, 4, 7: the fall at the master's second-cycle fall
  const d3 = parseSdc("create_clock -name clk -period 10 -waveform {0 4} [get_ports clk]\ncreate_generated_clock -name d3 -source [get_ports clk] -divide_by 3 [get_pins div/Q]", { ports: n.ports, pins: pinsOf(n) });
  assert.deepEqual(d3.clocks[1].waveform, [0, 14]);
  assert.equal(d3.clocks[1].period, 30);
  const m2 = parseSdc("create_clock -name clk -period 10 [get_ports clk]\ncreate_generated_clock -name m2 -source [get_ports clk] -multiply_by 2 -duty_cycle 25 [get_pins div/Q]", { ports: n.ports, pins: pinsOf(n) });
  assert.deepEqual([m2.clocks[1].period, m2.clocks[1].waveform], [5, [0, 1.25]]);

  const r = runSta({ netlist: n, corners: CORNERS, sdc: DIV_SDC("[get_ports clk]"), nets: DIV_NETS });
  assert.equal(r.refused, false, r.errors.join("\n"));
  assert.equal(r.clean, true, r.errors.join("\n"));
  assert.deepEqual(r.generatedClocks, [{ name: "div2", master: "clk", source: "clk", target: "div/Q", period: 20, waveform: [0, 10] }]);
  for (const c of r.corners) {
    // inherited latency: the master to the divider's clock pin, its clock-to-Q, the clock buffer and wire
    const launchQ = c.checks.setup.paths.find((x) => x.endpoint === "ffC/D")!.stages.find((s) => s.pin === "div/Q")!;
    assert.equal(launchQ.cell, "syn_dff_1");
    close(launchQ.arrival - launchQ.delay, c.clockLatency["div/CLK"].max, 1e-8, "the divided clock starts at the divider's clock pin");
    assert.ok(launchQ.delay > 0.1, "plus its clock-to-Q");
    assert.ok(c.clockLatency["ffB/CLK"].min > launchQ.arrival, `${c.corner}: ${JSON.stringify(c.clockLatency)}`);
    // master -> divided: launched at clk 10, captured at div2 20
    const p = c.checks.setup.paths.find((x) => x.endpoint === "ffB/D")!;
    assert.deepEqual([p.launchClock, p.captureClock], ["clk", "div2"]);
    close(p.required, 10 + c.clockLatency["ffB/CLK"].min - p.margin, 1e-8, "master->div2 setup");
    const h = c.checks.hold.paths.find((x) => x.endpoint === "ffB/D")!;
    close(h.required, 0 + c.clockLatency["ffB/CLK"].max + h.margin, 1e-8, "master->div2 hold");
    // within the divided domain: a whole 20 ns period
    const q = c.checks.setup.paths.find((x) => x.endpoint === "ffC/D")!;
    assert.deepEqual([q.launchClock, q.captureClock], ["div2", "div2"]);
    close(q.required, 20 + c.clockLatency["ffC/CLK"].min - q.margin, 1e-8, "div2 setup");
    // the launch clock path runs back through the divider to the master's port
    assert.deepEqual(q.stages.filter((s) => s.kind === "clock").map((s) => s.pin), ["clk", "div/CLK", "div/Q", "gbuf/A", "gbuf/X", "ffB/CLK"]);
    // the output is captured by the divided clock
    assert.equal(c.checks.setup.paths.find((x) => x.endpoint === "dout")!.captureClock, "div2");
  }
  // A pin source (the divider's clock pin): the master is found by the timer.
  const viaPin = parseSdc(DIV_SDC("[get_pins div/CLK]"), { ports: n.ports, pins: pinsOf(n) });
  assert.equal(viaPin.clocks[1].generated!.master, "");
  const r2 = runSta({ netlist: n, corners: CORNERS, sdc: DIV_SDC("[get_pins div/CLK]"), nets: DIV_NETS });
  assert.equal(r2.clean, true, r2.errors.join("\n"));
  assert.equal(r2.generatedClocks[0].master, "clk");
  assert.deepEqual(r2.corners.map((c) => c.checks.setup.wns), r.corners.map((c) => c.checks.setup.wns));
  // Deterministic.
  assert.deepEqual(runSta({ netlist: n, corners: CORNERS, sdc: DIV_SDC("[get_ports clk]"), nets: DIV_NETS }), r);
  // A source no clock reaches is refused with the fix.
  const bad = runSta({ netlist: n, corners: CORNERS, sdc: DIV_SDC("[get_pins obuf/A]"), nets: DIV_NETS });
  assert.equal(bad.refused, true);
  assert.match(bad.errors.join("\n"), /no clock reaches its -source obuf\/A\. Define the master/);
});

/** ffP on clk, ffN on clk through an inverter. */
function inverted(): StaNetlist {
  return {
    name: "inv",
    ports: [{ name: "clk", direction: "input" }, { name: "din", direction: "input" }, { name: "dout", direction: "output" }],
    instances: [
      { name: "cinv", cell: "syn_inv_1", pins: { A: "clk", Y: "clkn" } },
      { name: "ffP", cell: "syn_dff_1", pins: { CLK: "clk", D: "din", Q: "qp" } },
      { name: "ffN", cell: "syn_dff_1", pins: { CLK: "clkn", D: "qp", Q: "qn" } },
      { name: "obuf", cell: "syn_buf_1", pins: { A: "qn", X: "dout" } },
    ],
  };
}

test("create_generated_clock -invert: the falling edge as its own clock, with the inverter's latency", () => {
  const n = inverted();
  const base = `create_clock -name clk -period 10 [get_ports clk]
set_input_transition 0.05 [get_ports clk]
set_input_delay 0.5 -clock clk [get_ports din]
`;
  const withGen = base + "create_generated_clock -name clkn -source [get_ports clk] -invert [get_pins cinv/Y]\nset_output_delay 0.5 -clock clkn [get_ports dout]\n";
  const sdc = parseSdc(withGen, { ports: n.ports, pins: pinsOf(n) });
  assert.deepEqual([sdc.clocks[1].period, sdc.clocks[1].waveform], [10, [5, 10]]);
  const r = runSta({ netlist: n, corners: CORNERS, sdc: withGen });
  assert.equal(r.clean, true, r.errors.join("\n"));
  const plain = runSta({ netlist: n, corners: CORNERS, sdc: base + "set_output_delay 0.5 -clock clk -clock_fall [get_ports dout]\n" });
  assert.equal(plain.clean, true, plain.errors.join("\n"));
  r.corners.forEach((c, i) => {
    // the same latency as the master's falling edge through the inverter
    assert.deepEqual(c.clockLatency["ffN/CLK"], plain.corners[i].clockLatency["ffN/CLK"]);
    const p = c.checks.setup.paths.find((x) => x.endpoint === "ffN/D")!;
    assert.deepEqual([p.launchClock, p.captureClock], ["clk", "clkn"]);
    close(p.required, 5 + c.clockLatency["ffN/CLK"].min - p.margin, 1e-8, "half cycle");
    close(p.slack, plain.corners[i].checks.setup.paths.find((x) => x.endpoint === "ffN/D")!.slack, 1e-8, "same as the falling edge of clk");
  });
});

// ---------- integrated clock gating ----------

/** ffE (on clk) -> `dly` delay cells -> icg/GATE; clk -> icg -> ffG. */
function gated(dly: number): StaNetlist {
  const inst: StaNetlist["instances"] = [{ name: "ffE", cell: "syn_dff_1", pins: { CLK: "clk", D: "en_in", Q: dly ? "en_q0" : "en_d" } }];
  for (let i = 0; i < dly; i++) inst.push({ name: `d${i}`, cell: "syn_dly_1", pins: { A: `en_q${i}`, X: i === dly - 1 ? "en_d" : `en_q${i + 1}` } });
  inst.push(
    { name: "icg", cell: "syn_icg_1", pins: { CLK: "clk", GATE: "en_d", GCLK: "gclk" } },
    { name: "ffG", cell: "syn_dff_1", pins: { CLK: "gclk", D: "din", Q: "qg" } },
    { name: "obuf", cell: "syn_buf_1", pins: { A: "qg", X: "dout" } },
  );
  return { name: "icg", ports: [...["clk", "en_in", "din"].map((name): StaPort => ({ name, direction: "input" })), { name: "dout", direction: "output" }], instances: inst };
}
const ICG_SDC = (period: number) => `create_clock -name clk -period ${period} [get_ports clk]
set_input_transition 0.05 [get_ports clk]
set_input_delay 0.3 -clock clk [get_ports {en_in din}]
set_output_delay 0.3 -clock clk [get_ports dout]
`;

test("integrated clock gating: the clock passes through the ICG, and clock-gating setup / hold on its enable are caught and fixed", () => {
  const ok = runSta({ netlist: gated(0), corners: CORNERS, sdc: ICG_SDC(10) });
  assert.equal(ok.refused, false, ok.errors.join("\n"));
  assert.equal(ok.clean, true, ok.errors.join("\n"));
  for (const c of ok.corners) {
    assert.deepEqual(c.clockLatency["ffG/CLK"].gates, ["icg"], "the ICG is on ffG's clock path");
    assert.ok(c.clockLatency["ffG/CLK"].min > c.clockLatency["icg/CLK"].max, "GCLK adds the ICG's delay");
    assert.equal(c.checks.clock_gating_setup.endpoints, 1);
    assert.equal(c.checks.clock_gating_hold.endpoints, 1);
    assert.equal(c.checks.clock_gating_setup.paths[0].endpoint, "icg/GATE");
    assert.ok(!c.checks.setup.paths.some((p) => p.endpoint === "icg/GATE"), "not a plain setup check");
    const gp = c.checks.setup.paths.find((p) => p.endpoint === "dout")!;
    assert.ok(gp.stages.some((s) => s.pin === "icg/GCLK" && s.kind === "clock" && s.cell === "syn_icg_1"), JSON.stringify(gp.stages));
  }

  // A slow enable at a tight clock fails clock-gating setup.
  const slow = runSta({ netlist: gated(6), corners: CORNERS, sdc: ICG_SDC(3) });
  assert.equal(slow.clean, false);
  assert.equal(slow.worst.clock_gating_setup!.endpoint, "icg/GATE");
  assert.equal(slow.worst.clock_gating_setup!.corner, "ss");
  assert.ok(slow.corners[0].checks.clock_gating_setup.tns < 0);
  assert.ok(slow.errors.some((e) => /^clock_gating_setup fails: .* icg\/GATE \(corner ss\)\. Make the gating enable arrive earlier/.test(e)), slow.errors.join("\n"));
  // Fixed by taking the delay out of the enable path.
  assert.equal(runSta({ netlist: gated(0), corners: CORNERS, sdc: ICG_SDC(3) }).clean, true);

  // Skew at the ICG's clock pin fails clock-gating hold at FF ...
  const skew = { "icg/CLK": 1.2 };
  const hold = runSta({ netlist: gated(0), corners: CORNERS, sdc: ICG_SDC(10), clockArrivals: skew });
  assert.equal(hold.clean, false);
  assert.equal(hold.worst.clock_gating_hold!.endpoint, "icg/GATE");
  assert.equal(hold.worst.clock_gating_hold!.corner, "ff");
  assert.ok(hold.errors.some((e) => /^clock_gating_hold fails: .*Delay the gating enable/.test(e)), hold.errors.join("\n"));
  // ... and delay cells in front of the enable fix it.
  let fixed = gated(0);
  let r = hold;
  for (let k = 0; k < 8 && !r.clean; k++) {
    fixed = insertBuffer(fixed, { net: k ? `hold${k - 1}_out` : "en_d", sinks: ["icg/GATE"], cell: "syn_dly_1", input: "A", output: "X", name: `hold${k}` });
    r = runSta({ netlist: fixed, corners: CORNERS, sdc: ICG_SDC(10), clockArrivals: skew });
  }
  assert.equal(r.clean, true, r.errors.join("\n"));
  assert.ok(r.worst.clock_gating_hold!.slack >= 0);
  assert.ok(fixed.instances.some((i) => i.name === "hold0"));
});

// ---------- OCV derate and CRPR ----------

/** A two-buffer trunk shared by both flops, then one buffer to ffA and two to ffB. */
function trunk(): StaNetlist {
  return {
    name: "crpr",
    ports: [{ name: "clk", direction: "input" }, { name: "din", direction: "input" }, { name: "dout", direction: "output" }],
    instances: [
      { name: "root", cell: "syn_clkbuf_1", pins: { A: "clk", X: "c0" } },
      { name: "r2", cell: "syn_clkbuf_1", pins: { A: "c0", X: "c1" } },
      { name: "ba", cell: "syn_clkbuf_1", pins: { A: "c1", X: "ca" } },
      { name: "bb", cell: "syn_clkbuf_1", pins: { A: "c1", X: "cb" } },
      { name: "bb2", cell: "syn_clkbuf_1", pins: { A: "cb", X: "cb2" } },
      { name: "ffA", cell: "syn_dff_1", pins: { CLK: "ca", D: "din", Q: "qa" } },
      { name: "ffB", cell: "syn_dff_1", pins: { CLK: "cb2", D: "qa", Q: "qb" } },
      { name: "obuf", cell: "syn_buf_1", pins: { A: "qb", X: "dout" } },
    ],
  };
}
const TRUNK_SDC = `create_clock -name clk -period 4 [get_ports clk]
set_input_transition 0.05 [get_ports clk]
set_input_delay 0.5 -clock clk [get_ports din]
set_output_delay 0.5 -clock clk [get_ports dout]
`;
const TRUNK_NETS: StaNetRc[] = [{ net: "c0", res: 0.3, cap: 0.01 }, { net: "c1", res: 0.2, cap: 0.008 }, { net: "qa", res: 0.2, cap: 0.004 }];

test("OCV clock derate: CRPR removes the shared trunk's pessimism and keeps the branches' divergence", () => {
  const base: StaOptions = { netlist: trunk(), corners: CORNERS, sdc: TRUNK_SDC, nets: TRUNK_NETS };
  const nominal = runSta(base);
  const noCrpr = runSta({ ...base, clockDerate: { early: 0.92, late: 1.08 }, crpr: false });
  const crpr = runSta({ ...base, clockDerate: { early: 0.92, late: 1.08 } });
  for (const r of [nominal, noCrpr, crpr]) assert.equal(r.refused, false, r.errors.join("\n"));
  assert.deepEqual(runSta({ ...base, crpr: false }), nominal, "no derate and no CRPR: as before");
  const at = (r: typeof nominal, ci: number, check: "setup" | "hold", ep = "ffB/D") => r.corners[ci].checks[check].paths.find((p) => p.endpoint === ep)!;
  for (let ci = 0; ci < CORNERS.length; ci++) {
    const pN = at(nominal, ci, "setup"), p0 = at(noCrpr, ci, "setup"), p1 = at(crpr, ci, "setup");
    assert.equal(pN.crpr, undefined);
    assert.equal(p0.crpr, undefined);
    assert.equal(p1.crprNode, "r2/X", "the deepest node both clock paths share");
    // the credit is the derate spread at the common node: (late - early) x its nominal arrival
    const common = pN.stages.find((s) => s.pin === "r2/X" && s.kind === "clock")!;
    close(p1.crpr!, (1.08 - 0.92) * common.arrival, 1e-8, "credit");
    close(p1.slack, p0.slack + p1.crpr!, 1e-8, "setup slack gains the credit");
    // the unshared branches (ba against bb, bb2) are still derated: below the nominal slack
    assert.ok(p0.slack < p1.slack && p1.slack < pN.slack - 1e-4, `${p0.slack} < ${p1.slack} < ${pN.slack}`);
    const h0 = at(noCrpr, ci, "hold"), h1 = at(crpr, ci, "hold"), hN = at(nominal, ci, "hold");
    close(h1.slack, h0.slack + h1.crpr!, 1e-8, "hold slack gains the credit");
    assert.ok(h0.slack < h1.slack && h1.slack < hN.slack - 1e-4);
    // ports have no clock path to share
    assert.equal(at(crpr, ci, "setup", "dout").crpr, 0);
    assert.equal(at(crpr, ci, "setup", "ffA/D").crpr, 0);
  }
  // A flop launching into itself shares its whole tree up to its clock net's driver.
  const loop = trunk();
  loop.instances.find((i) => i.name === "ffA")!.pins.D = "qa_n";
  loop.instances.push({ name: "linv", cell: "syn_inv_1", pins: { A: "qa", Y: "qa_n" } });
  const self = runSta({ ...base, netlist: loop, clockDerate: { early: 0.92, late: 1.08 } });
  assert.equal(self.refused, false, self.errors.join("\n"));
  assert.equal(at(self, 0, "hold", "ffA/D").crprNode, "ba/X");
  // a derate with early above late is refused with the fix
  const bad = runSta({ ...base, clockDerate: { early: 1.1, late: 0.9 } });
  assert.equal(bad.refused, true);
  assert.match(bad.errors[0], /early <= late/);
});

// ---------- SDF ----------

function sdfDesign(): StaNetlist {
  return {
    name: "sdfd",
    ports: [...["clk", "rst_n", "din", "en"].map((name): StaPort => ({ name, direction: "input" })), { name: "dout", direction: "output" }],
    instances: [
      { name: "cb", cell: "syn_clkbuf_1", pins: { A: "clk", X: "c1" } },
      { name: "icg", cell: "syn_icg_1", pins: { CLK: "c1", GATE: "en", GCLK: "gclk" } },
      { name: "f1", cell: "syn_dffr_1", pins: { CLK: "c1", D: "din", RESET_B: "rst_n", Q: "q1" } },
      { name: "u$n[1]", cell: "syn_nand2_1", pins: { A: "q1", B: "din", Y: "y1" } },
      { name: "f2", cell: "syn_dff_1", pins: { CLK: "gclk", D: "y1", Q: "q2" } },
      { name: "ob", cell: "syn_buf_1", pins: { A: "q2", X: "dout" } },
    ],
  };
}
const SDF_SDC = `create_clock -name clk -period 10 [get_ports clk]
set_input_transition 0.05 [get_ports {clk rst_n din en}]
set_input_delay 0.5 -clock clk [get_ports {rst_n din en}]
set_output_delay 0.5 -clock clk [get_ports dout]
`;

test("emitSdf writes deterministic IEEE 1497 SDF 3.0 with INTERCONNECT, IOPATH and TIMINGCHECK triplets over FF:TT:SS", () => {
  const nets: StaNetRc[] = [{ net: "q1", res: 0.2, cap: 0.004 }, { net: "y1", res: 0.1, cap: 0.003 }];
  const sdf = emitSdf(sdfDesign(), CORNERS, nets, { sdc: SDF_SDC });
  assert.equal(emitSdf(sdfDesign(), CORNERS, nets, { sdc: SDF_SDC }), sdf, "deterministic");
  assert.ok(sdf.startsWith('(DELAYFILE\n  (SDFVERSION "3.0")\n  (DESIGN "sdfd")\n  (DATE "Thu Jan 1 00:00:00 1970")'), sdf.slice(0, 200));
  for (const h of ["(DIVIDER /)", "(TIMESCALE 1ns)", '(VENDOR "Latchworks")'] ) assert.ok(sdf.includes(h), h);
  let depth = 0;
  for (const ch of sdf.replace(/\\./g, "")) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    assert.ok(depth >= 0);
  }
  assert.equal(depth, 0, "balanced");
  const T = "\\((-?\\d+\\.\\d{6}):(-?\\d+\\.\\d{6}):(-?\\d+\\.\\d{6})\\)";
  const triplets = [...sdf.matchAll(/\((-?[\d.]+:[^()]*)\)/g)].map((m) => m[1]);
  assert.ok(triplets.length > 20);
  for (const t of triplets) assert.match(`(${t})`, new RegExp(`^${T}$`));
  const asc = (m: RegExpMatchArray | null, what: string, strict = true) => {
    assert.ok(m, what);
    const [a, b, c] = [Number(m![1]), Number(m![2]), Number(m![3])];
    assert.ok(strict ? a < b && b < c : a <= b && b <= c, `${what}: ${a}:${b}:${c}`);
  };
  // wires, with escaped names
  asc(sdf.match(new RegExp(`\\(INTERCONNECT f1/Q u\\\\\\$n\\\\\\[1\\\\\\]/A ${T} ${T}\\)`)), "INTERCONNECT f1/Q -> u$n[1]/A");
  asc(sdf.match(new RegExp(`\\(INTERCONNECT clk cb/A ${T}`)), "a port with no wiring", false);
  // cells
  const cell = (inst: string) => {
    const i = sdf.indexOf(`(INSTANCE ${inst})`);
    assert.ok(i > 0, inst);
    return sdf.slice(i, sdf.indexOf("\n  (CELL", i) > 0 ? sdf.indexOf("\n  (CELL", i) : undefined);
  };
  assert.match(sdf, /\(CELLTYPE "syn_nand2_1"\)\n {4}\(INSTANCE u\\\$n\\\[1\\\]\)/);
  asc(cell("u\\$n\\[1\\]").match(new RegExp(`\\(IOPATH A Y ${T}`)), "IOPATH A Y rise");
  asc(cell("u\\$n\\[1\\]").match(new RegExp(`\\(IOPATH B Y ${T} ${T}\\)`)), "IOPATH B Y");
  const f1 = cell("f1");
  asc(f1.match(new RegExp(`\\(IOPATH \\(posedge CLK\\) Q ${T} ${T}\\)`)), "clock to Q");
  assert.match(f1, /\(IOPATH RESET_B Q \(\) \(/, "the clear arc only falls");
  asc(f1.match(new RegExp(`\\(SETUP D \\(posedge CLK\\) ${T}\\)`)), "SETUP");
  assert.match(f1, new RegExp(`\\(HOLD D \\(posedge CLK\\) ${T}\\)`));
  asc(f1.match(new RegExp(`\\(RECOVERY RESET_B \\(posedge CLK\\) ${T}\\)`)), "RECOVERY");
  asc(f1.match(new RegExp(`\\(REMOVAL RESET_B \\(posedge CLK\\) ${T}\\)`)), "REMOVAL");
  const icg = cell("icg");
  asc(icg.match(new RegExp(`\\(IOPATH CLK GCLK ${T}`)), "ICG clock arc");
  assert.match(icg, new RegExp(`\\(SETUP GATE \\(posedge CLK\\) ${T}\\)`));
  assert.match(icg, new RegExp(`\\(HOLD GATE \\(posedge CLK\\) ${T}\\)`));
  // a refused design throws with the fix
  assert.throws(() => emitSdf({ ...sdfDesign(), instances: [...sdfDesign().instances, { name: "x", cell: "nope", pins: {} }] }, CORNERS, nets, { sdc: SDF_SDC }), /emitSdf: the timer refused the design: Cells missing/);
});

// ---------- setup gate sizing ----------

let sized: { pdk: Pdk; ctx: PnrContext } | null = null;
function sizingSetup() {
  if (sized) return sized;
  const base = loadPdk("sky130");
  const pdk: Pdk = { ...base, layout: { ...base.layout!, stdCells: CFG } };
  const lef = libraryLef(pdk).replace(
    "END LIBRARY",
    [macro(pdk, "syn_inv_4", "CORE", 5, [["A", 0, "INPUT"], ["Y", 4, "OUTPUT"]]), macro(pdk, "syn_nand2_4", "CORE", 6, [["A", 0, "INPUT"], ["B", 2, "INPUT"], ["Y", 5, "OUTPUT"]]), "END LIBRARY"].join("\n"),
  );
  const lib = buildStdCellLibrary(lef, CFG, pdk);
  sized = { pdk, ctx: { lib, pdk, pinAccess: generatePinAccessTable(lib, pdk) } };
  return sized;
}

/** ff0 -> 14 inverters and 2 NAND2s (X1) -> ff1. */
function chain(): StaNetlist {
  const instances: StaNetlist["instances"] = [{ name: "ff0", cell: "syn_dff_1", pins: { CLK: "clk", D: "din", Q: "s0" } }];
  for (let i = 0; i < 16; i++) {
    const nand = i === 5 || i === 11;
    instances.push({ name: `g${i}`, cell: nand ? "syn_nand2_1" : "syn_inv_1", pins: nand ? { A: `s${i}`, B: "din", Y: `s${i + 1}` } : { A: `s${i}`, Y: `s${i + 1}` } });
  }
  instances.push({ name: "ff1", cell: "syn_dff_1", pins: { CLK: "clk", D: "s16", Q: "q" } }, { name: "ob", cell: "syn_buf_1", pins: { A: "q", X: "dout" } });
  return { name: "chain", ports: [{ name: "clk", direction: "input" }, { name: "din", direction: "input" }, { name: "dout", direction: "output" }], instances };
}
const chainSdc = (period: number) => `create_clock -name clk -period ${period} [get_ports clk]
set_input_delay 0.2 -clock clk [all_inputs -no_clocks]
set_output_delay 0.2 -clock clk [all_outputs]
`;

test("sizeGatesForSetup upsizes the critical path within drive-strength families until setup closes, keeping placement, pin access and equivalence", () => {
  const { ctx } = sizingSetup();
  const fam = driveStrengthFamilies(ctx, [LIBS.tt]);
  assert.deepEqual(fam.get("syn_inv_1"), ["syn_inv_1", "syn_inv_4"]);
  assert.deepEqual(fam.get("syn_nand2_4"), ["syn_nand2_1", "syn_nand2_4"], "'!(A * B)' and '!(A&B)' are the same function");
  assert.equal(fam.get("syn_buf_1"), undefined);
  assert.equal(fam.get("syn_dff_1"), undefined);
  assert.equal(fam.get("syn_xor2_1"), undefined);

  const pre = chain();
  const fp = planFloorplan(pre, ctx, { widthUm: 40, heightUm: 24 });
  const placed = placeStandardCells(buildPowerGrid(fp, ctx), ctx, { maxBinDensity: 0.75 }).design;
  // a period the X1 chain misses at SS by a little
  const loose: PnrTiming = { corners: CORNERS, sdc: chainSdc(10) };
  const d1 = 10 - timePlacedDesign(placed, ctx, loose).worst.setup!.slack;
  const timing: PnrTiming = { corners: CORNERS, sdc: chainSdc(Math.round((d1 - 0.12) * 1000) / 1000) };
  const before = timePlacedDesign(placed, ctx, timing);
  assert.ok(before.worst.setup!.slack < 0, `X1 fails: ${before.worst.setup!.slack}`);

  const r = sizeGatesForSetup(placed, ctx, timing);
  assert.ok(r.wnsBefore! < 0);
  assert.ok(r.wnsAfter! >= 0, `setup closes: ${r.wnsAfter} after ${r.iterations} passes, ${JSON.stringify(r.resized)} ${r.warnings.join(" ")}`);
  assert.equal(r.sta.worst.setup!.slack, r.wnsAfter);
  assert.ok(r.resized.length > 0 && r.iterations <= 10);
  for (const z of r.resized) {
    assert.match(z.from, /_1$/);
    assert.equal(z.to, z.from.replace(/_1$/, "_4"));
    assert.equal(r.design.netlist.instances.find((i) => i.name === z.instance)!.cell, z.to);
    assert.equal(r.design.instances.find((i) => i.name === z.instance)!.cell, z.to);
  }
  assert.deepEqual(checkPlacementLegal(r.design, ctx), [], "legal placement");
  assert.equal(r.pinAccessOk, true, r.warnings.join(" "));
  const withPattern = new Set(r.design.pinAccess!.flat().filter(Boolean).map((c) => c.instName));
  for (const z of r.resized) assert.ok(withPattern.has(z.instance), `${z.instance} has a pin-access pattern`);
  const eq = checkStructuralEquivalence(pre, r.design, ctx.lib, { liberty: LIBS.tt });
  assert.equal(eq.equivalent, true, eq.errors.join("\n"));
  assert.deepEqual(eq.resized, r.resized.map((z) => z.instance).sort());
  const noLib = checkStructuralEquivalence(pre, r.design, ctx.lib);
  assert.equal(noLib.equivalent, false);
  assert.match(noLib.errors[0], /^g\d+ was syn_\w+_1 and is syn_\w+_4 after placement: the gate was swapped\.$/, "without Liberty a resize cannot be proven");
  // the input is not changed, and the result is deterministic
  assert.ok(placed.netlist.instances.every((i) => !i.cell.endsWith("_4")));
  assert.deepEqual(sizeGatesForSetup(placed, ctx, timing).resized, r.resized);

  // Wired into the pre-route repair, before hold.
  const rep = repairPreRoute(placed, ctx, { timing });
  assert.ok(rep.resized.length > 0);
  assert.ok(rep.sta.worst.setup!.slack >= 0, `${rep.sta.worst.setup!.slack}`);
  assert.deepEqual(checkPlacementLegal(rep.design, ctx), []);
  assert.equal(checkStructuralEquivalence(pre, rep.design, ctx.lib, { liberty: LIBS.tt }).equivalent, true);
  const off = repairPreRoute(placed, ctx, { timing, sizeForSetup: false });
  assert.deepEqual(off.resized, []);
  assert.ok(off.sta.worst.setup!.slack < 0);
});

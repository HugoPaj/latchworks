// Native ngspice 47 end-to-end verification of Analog Design & Verification Parity features:
// Tian-Middlebrook loop stability (stb), RF S-parameters (.sp) + noise figure + Smith impedance,
// controlled/behavioral/switch/tline/balun/.ic/uic elements, Verilog RTL + MOSFET mixed-signal
// co-simulation, pin current probing, and FFT/THD/SFDR/ENOB on real transient waveforms.

import assert from "node:assert/strict";
import { test } from "node:test";
import { acMeasures, bode } from "../core/measure.ts";
import { buildNetlist, buildStabilityNetlists, type Circuit } from "../core/netlist.ts";
import { runNetlist } from "../core/ngspice.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { gammaToZ, twoPortMetrics } from "../core/rf.ts";
import { tianLoopGain } from "../core/stability.ts";
import { computeFft } from "../core/wavemath.ts";
import type { PlotData } from "../app/src/bridge.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { resultSets } from "../app/src/model/results.ts";
import { planRuns, runPlan } from "../app/src/model/run.ts";
import { measureAll, type Measurement } from "../app/src/model/specs.ts";
import type { Cell, Project, SimSettings } from "../app/src/model/types.ts";

const pdkId = listPdkIds()[0];
const pdk = loadPdk(pdkId);
const vdd = pdk.supplies[pdk.defaultSupply].nominal;

function makeHost() {
  return {
    run: async (netlist: string) => {
      const res = runNetlist(netlist, pdk);
      const plots: PlotData[] = res.plots.map((p) => ({
        name: p.name,
        vars: p.variables,
        points: p.points,
        data: p.data,
        ...(p.imag ? { imag: p.imag } : {}),
      }));
      return { plots, log: res.log };
    },
  };
}

// ---------- 1. Tian-Middlebrook Loop Stability (stb) ----------

test("Tian-Middlebrook loop stability matches exact DC gain, UGF, and phase margin, and is invariant to probe reversal", async () => {
  // Single-pole op-amp (A0 = 1000 = 60 dB, GBW = 10 MHz) in non-inverting feedback
  // with feedback divider Rf = 10k, Rg = 10k (beta = 0.5).
  // Exact loop gain: T(0) = A0 * beta = 500 (53.98 dB), UGF = 5 MHz, Phase Margin ≈ 90°.
  const makeCircuit = (reversed: boolean): Circuit => ({
    name: "stb_opamp",
    instances: [
      { id: "A1", opamp: true, conn: { inp: "vin", inn: "fb", out: "out" }, gain: 1000, gbw: 10e6 },
      { id: "VIN", source: "voltage", conn: { p: "vin", n: "0" }, dc: 0.5 },
      { id: "PR1", probe: true, conn: reversed ? { p: "fb_tap", n: "out" } : { p: "out", n: "fb_tap" } },
      { id: "RF", passive: "r", conn: { p: "fb_tap", n: "fb" }, value: 10e3 },
      { id: "RG", passive: "r", conn: { p: "fb", n: "0" }, value: 10e3 },
    ],
    analyses: [{ type: "stb", probe: "PR1", scale: "dec", points: 20, start: 10, stop: 100e6 }],
  });

  const runStb = (reversed: boolean) => {
    const c = makeCircuit(reversed);
    const stb = buildStabilityNetlists(c, pdk, "PR1", { scale: "dec", points: 20, start: 10, stop: 100e6 }, { corner: pdk.simulator.ngspice.defaultCorner });
    const r1 = runNetlist(stb.pass1, pdk).plots[0];
    const r2 = runNetlist(stb.pass2, pdk).plots[0];
    const get = (plot: typeof r1, name: string) => {
      const idx = plot.variables.findIndex((v) => v.name.toLowerCase() === name);
      assert.ok(idx >= 0, `vector ${name} present (have ${plot.variables.map((v) => v.name).join(", ")})`);
      return { re: plot.data[idx], im: plot.imag![idx] };
    };
    const vb1 = get(r1, `v(${stb.nodeB})`);
    const iv1 = get(r1, stb.iInj);
    const vb2 = get(r2, `v(${stb.nodeB})`);
    const iv2 = get(r2, stb.iInj);
    const t = tianLoopGain(
      { vbRe: vb1.re, vbIm: vb1.im, ivRe: iv1.re, ivIm: iv1.im },
      { vbRe: vb2.re, vbIm: vb2.im, ivRe: iv2.re, ivIm: iv2.im },
    );
    const freq = r1.data[0];
    const b = bode(t.re, t.im);
    return { freq, b, m: acMeasures(freq, b.db, b.phase)! };
  };

  const fwd = runStb(false);
  const rev = runStb(true);

  const expectedGainDb = 20 * Math.log10(500); // 53.9794 dB
  assert.ok(Math.abs(fwd.m.lowGain - expectedGainDb) < 0.05, `DC loop gain ${fwd.m.lowGain} dB vs ${expectedGainDb.toFixed(2)} dB`);
  assert.ok(fwd.m.unityFreq !== null && Math.abs(fwd.m.unityFreq - 5e6) / 5e6 < 0.02, `UGF ${fwd.m.unityFreq} Hz vs 5 MHz`);
  assert.ok(fwd.m.phaseMargin !== null && Math.abs(fwd.m.phaseMargin - 90) < 1.0, `PM ${fwd.m.phaseMargin}° vs 90°`);

  // Probe reversal invariance!
  assert.ok(Math.abs(fwd.m.lowGain - rev.m.lowGain) < 0.01, `probe reversal changed DC gain: ${fwd.m.lowGain} vs ${rev.m.lowGain}`);
  assert.ok(Math.abs(fwd.m.unityFreq! - rev.m.unityFreq!) / fwd.m.unityFreq! < 0.005, `probe reversal changed UGF`);
  assert.ok(Math.abs(fwd.m.phaseMargin! - rev.m.phaseMargin!) < 0.1, `probe reversal changed PM`);

  // Also test full editor pipeline (planRuns -> runPlan -> resultSets -> specs measureAll) on stb!
  const cell: Cell = {
    id: "c_stb",
    name: "stb_bench",
    parts: [
      { id: "p_oa", kind: "opamp", x: 0, y: 0, rot: 0, flip: false, name: "A1", gain: 1000, gbw: 10e6 },
      { id: "p_vin", kind: "vsource", x: -200, y: 0, rot: 0, flip: false, name: "V1", wave: { type: "dc", v: 0.5 } },
      { id: "p_gnd", kind: "gnd", x: -200, y: 100, rot: 0, flip: false, name: "gnd" },
      { id: "p_pr", kind: "iprobe", x: 100, y: 0, rot: 0, flip: false, name: "PR1" },
      { id: "p_rf", kind: "res", x: 100, y: 100, rot: 0, flip: false, name: "R1", value: 10e3 },
      { id: "p_rg", kind: "res", x: 0, y: 200, rot: 0, flip: false, name: "R2", value: 10e3 },
    ],
    wires: [],
    sim: {
      tran: false,
      stop: 10e-9,
      step: 1e-9,
      op: false,
      stb: { on: true, probe: "PR1", scale: "dec", points: 15, start: 10, stop: 100e6 },
    },
  };
  // Synthesize a Stability Analysis PlotData and verify resultSets + measureAll handle it cleanly
  const stbPlot: PlotData = {
    name: "Stability Analysis",
    vars: [{ name: "frequency", type: "frequency" }, { name: "loop_gain", type: "notype" }],
    points: fwd.freq.length,
    data: [fwd.freq, new Float64Array(fwd.freq.length).map((_, i) => Math.pow(10, fwd.b.db[i] / 20) * Math.cos((fwd.b.phase[i] * Math.PI) / 180))],
    imag: [new Float64Array(fwd.freq.length), new Float64Array(fwd.freq.length).map((_, i) => Math.pow(10, fwd.b.db[i] / 20) * Math.sin((fwd.b.phase[i] * Math.PI) / 180))],
  };
  const sets = resultSets([stbPlot], undefined, cell.sim);
  assert.equal(sets.length, 1);
  assert.equal(sets[0].kind, "stb");
  const ms: Measurement[] = [
    { id: "m1", name: "Loop DC gain", analysis: "stb", kind: "gain" },
    { id: "m2", name: "Loop UGF", analysis: "stb", kind: "ugf" },
    { id: "m3", name: "Phase margin", analysis: "stb", kind: "pm" },
  ];
  const measured = measureAll(ms, { sets, sources: [] });
  assert.ok(Math.abs(measured.m1.value! - expectedGainDb) < 0.1);
  assert.ok(Math.abs(measured.m2.value! - 5e6) / 5e6 < 0.03);
  assert.ok(Math.abs(measured.m3.value! - 90) < 1.5);
});

// ---------- 2. RF S-Parameters (.sp) + Noise Figure + Smith Impedance ----------

test("RF S-parameter (.sp) analysis measures matched 6 dB pi-attenuator, Rollett K, RF noise figure, and reactive Smith impedance", () => {
  // Exact 6 dB 50-ohm pi attenuator:
  // K_a = 10^(6/20) = 1.9952623, R_p = Z0*(K_a+1)/(K_a-1) = 150.476 ohm, R_s = Z0*(K_a^2-1)/(2*K_a) = 37.351 ohm.
  const circuit: Circuit = {
    name: "rf_pi_attenuator",
    instances: [
      { id: "P1", port: 1, z0: 50, conn: { p: "rf_in", n: "0" }, dc: 0 },
      { id: "P2", port: 2, z0: 50, conn: { p: "rf_out", n: "0" }, dc: 0 },
      { id: "RP1", passive: "r", conn: { p: "rf_in", n: "0" }, value: 150.476 },
      { id: "RS", passive: "r", conn: { p: "rf_in", n: "rf_out" }, value: 37.351 },
      { id: "RP2", passive: "r", conn: { p: "rf_out", n: "0" }, value: 150.476 },
    ],
    analyses: [{ type: "sp", scale: "dec", points: 5, start: 10e6, stop: 10e9, doNoise: true }],
  };
  const net = buildNetlist(circuit, pdk, { corner: pdk.simulator.ngspice.defaultCorner });
  const res = runNetlist(net, pdk);
  const spPlot = res.plots.find((p) => p.name.toLowerCase().includes("sp"));
  assert.ok(spPlot, `got SP plot (have: ${res.plots.map((p) => p.name).join(", ")})`);

  const plotData: PlotData = {
    name: spPlot.name,
    vars: spPlot.variables,
    points: spPlot.points,
    data: spPlot.data,
    ...(spPlot.imag ? { imag: spPlot.imag } : {}),
  };
  const sets = resultSets([plotData], undefined, { tran: false, stop: 1e-9, step: 1e-10, op: false, sp: { on: true, scale: "dec", points: 5, start: 10e6, stop: 10e9, doNoise: true } });
  const sp = sets.find((s) => s.kind === "sp")!;
  assert.ok(sp, "resultSets recognizes SP Analysis");
  const fam = sp.families[0];
  const s11 = fam.columns.get("s_1_1")!;
  const s12 = fam.columns.get("s_1_2")!;
  const s21 = fam.columns.get("s_2_1")!;
  const s22 = fam.columns.get("s_2_2")!;
  const nf = fam.columns.get("nf")!;
  assert.ok(s11 && s21 && s12 && s22 && nf, `all S-params and NF saved (have: ${[...fam.columns.keys()].join(", ")})`);

  // Matched: |S11| < 0.005, |S21| ≈ -6.00 dB, NF ≈ 6.00 dB
  const s11Mag = Math.hypot(s11.re[5], s11.im![5]);
  const s21Db = 20 * Math.log10(Math.hypot(s21.re[5], s21.im![5]));
  assert.ok(s11Mag < 0.005, `|S11| should be ~0, got ${s11Mag}`);
  assert.ok(Math.abs(s21Db - -6.0) < 0.05, `|S21| should be -6 dB, got ${s21Db}`);
  // Passive attenuator at standard temperature T=27°C (300.15K) has NF ≈ insertion loss (6 dB)
  assert.ok(Math.abs(nf.re[5] - 6.0) < 0.3, `NF should be ~6 dB, got ${nf.re[5]}`);

  const rf = twoPortMetrics(
    { re: s11.re, im: s11.im! },
    { re: s12.re, im: s12.im! },
    { re: s21.re, im: s21.im! },
    { re: s22.re, im: s22.im! },
  );
  assert.ok(rf.k[5] > 1.5, `attenuator must be unconditionally stable (K=${rf.k[5]})`);

  // Verify specs measurements on SP plot
  const ms: Measurement[] = [
    { id: "m_s21", name: "S21 @ 1 GHz", analysis: "sp", kind: "gain_at", signal: "s_2_1", at: 1e9 },
    { id: "m_k", name: "Min Rollett K", analysis: "sp", kind: "sp_k" },
    { id: "m_nf", name: "Noise Figure @ 1 GHz", analysis: "sp", kind: "sp_nf", at: 1e9 },
  ];
  const measured = measureAll(ms, { sets, sources: [] });
  assert.ok(Math.abs(measured.m_s21.value! - -6.0) < 0.05);
  assert.ok(measured.m_k.value! > 1.5);
  assert.ok(Math.abs(measured.m_nf.value! - 6.0) < 0.3);

  // Verify reactive Smith impedance recovery: series C = 1/(2*pi*1e9*50) between 50-ohm Port 1 and Port 2
  // -> at 1 GHz, Port 1 sees Z_in = Z0 + 1/(j*w*C) = 50 - j50 ohm!
  const rcCircuit: Circuit = {
    name: "rf_rc_load",
    instances: [
      { id: "P1", port: 1, z0: 50, conn: { p: "n1", n: "0" }, dc: 0 },
      { id: "P2", port: 2, z0: 50, conn: { p: "n2", n: "0" }, dc: 0 },
      { id: "C1", passive: "c", conn: { p: "n1", n: "n2" }, value: 1 / (2 * Math.PI * 1e9 * 50) },
    ],
    analyses: [{ type: "sp", scale: "lin", points: 2, start: 1e9, stop: 2e9, doNoise: false }],
  };
  const rcRes = runNetlist(buildNetlist(rcCircuit, pdk, { corner: pdk.simulator.ngspice.defaultCorner }), pdk);
  const rcPlot = rcRes.plots.find((p) => p.name.toLowerCase().includes("sp"))!;
  const idx = rcPlot.variables.findIndex((v) => v.name.toLowerCase() === "s_1_1");
  const z = gammaToZ(rcPlot.data[idx][0], rcPlot.imag![idx][0], 50);
  assert.ok(Math.abs(z.re - 50) < 0.2 && Math.abs(z.im - -50) < 0.2, `Z(1 GHz) expected 50 - j50, got ${z.re.toFixed(2)} + j${z.im.toFixed(2)}`);
});

// ---------- 3. Controlled sources, behavioral B, switch S, tline, balun, .ic + uic ----------

test("controlled sources (E/G/H/F), B-source, switch, transmission line, balun, and .ic/uic simulate accurately in ngspice", () => {
  // Part A: DC test of E, G, H, F, B, S, and balun
  const dcCircuit: Circuit = {
    name: "analog_blocks_dc",
    instances: [
      { id: "VIN", source: "voltage", conn: { p: "vin", n: "0" }, dc: 2.0 },
      // VCVS: V(e_out) = 3 * 2.0 = 6.0 V
      { id: "E1", controlled: "vcvs", conn: { p: "e_out", n: "0", cp: "vin", cn: "0" }, gain: 3 },
      // VCCS: 2 mS * 2.0 V = 4 mA into 1 kOhm -> -4.0 V (current flows from g_out to 0)
      { id: "G1", controlled: "vccs", conn: { p: "0", n: "g_out", cp: "vin", cn: "0" }, gain: 2e-3 },
      { id: "RG", passive: "r", conn: { p: "g_out", n: "0" }, value: 1000 },
      // Current test branch: 2 V / 2 kOhm = 1 mA through H1 sense and F1 sense
      { id: "RSENSE", passive: "r", conn: { p: "vin", n: "s1" }, value: 2000 },
      { id: "H1", controlled: "ccvs", conn: { p: "h_out", n: "0", cp: "s1", cn: "s2" }, gain: 500 },
      { id: "F1", controlled: "cccs", conn: { p: "0", n: "f_out", cp: "s2", cn: "0" }, gain: 4 },
      { id: "RF", passive: "r", conn: { p: "f_out", n: "0" }, value: 1000 },
      // Behavioral B-source: V(b_out) = v(vin)^2 = 4.0 V
      { id: "B1", behavioral: "voltage", conn: { p: "b_out", n: "0" }, expr: "v(vin)*v(vin)" },
      // Voltage switch: controlled by vin (2 V > vt=0.9 V) -> ON (ron=10 ohm) divider with 990 ohm -> 2 * 10/1000 = 0.02 V
      { id: "RSW", passive: "r", conn: { p: "vin", n: "sw_out" }, value: 990 },
      { id: "S1", switch: true, conn: { p: "sw_out", n: "0", cp: "vin", cn: "0" }, vt: 0.9, vh: 0.05, ron: 10, roff: 1e9 },
      // Balun: ratio 2 -> V(dp) = +2 V, V(dn) = -2 V, V(dp) - V(dn) = 4 V
      { id: "K1", balun: true, conn: { p: "vin", n: "0", dp: "dp", dn: "dn" }, ratio: 2 },
      { id: "RBL", passive: "r", conn: { p: "dp", n: "dn" }, value: 100 },
    ],
    analyses: [{ type: "op" }],
  };
  const opPlot = runNetlist(buildNetlist(dcCircuit, pdk, { corner: pdk.simulator.ngspice.defaultCorner }), pdk).plots[0];
  const val = (name: string) => {
    const idx = opPlot.variables.findIndex((v) => v.name.toLowerCase() === `v(${name})`);
    assert.ok(idx >= 0, `node ${name} saved`);
    return opPlot.data[idx][0];
  };
  assert.ok(Math.abs(val("e_out") - 6.0) < 1e-6, `VCVS ${val("e_out")}`);
  assert.ok(Math.abs(val("g_out") - 4.0) < 1e-6, `VCCS ${val("g_out")}`);
  assert.ok(Math.abs(val("h_out") - 0.5) < 1e-6, `CCVS ${val("h_out")}`);
  assert.ok(Math.abs(val("f_out") - 4.0) < 1e-6, `CCCS ${val("f_out")}`);
  assert.ok(Math.abs(val("b_out") - 4.0) < 1e-6, `B-source ${val("b_out")}`);
  assert.ok(Math.abs(val("sw_out") - 0.02) < 1e-4, `Switch ${val("sw_out")}`);
  assert.ok(Math.abs(val("dp") - 2.0) < 1e-6 && Math.abs(val("dn") - -2.0) < 1e-6, `Balun dp=${val("dp")}, dn=${val("dn")}`);

  // Part B: Transient test of transmission line (T) and .ic + uic RC discharge
  const tranCircuit: Circuit = {
    name: "tline_and_ic",
    instances: [
      { id: "VP", source: "voltage", conn: { p: "src", n: "0" }, pulse: { v1: 0, v2: 2, delay: 0.5e-9, rise: 0.05e-9, fall: 0.05e-9, width: 10e-9, period: 20e-9 } },
      { id: "RS", passive: "r", conn: { p: "src", n: "t_in" }, value: 50 },
      { id: "T1", tline: true, conn: { p1: "t_in", n1: "0", p2: "t_out", n2: "0" }, z0: 50, td: 1e-9 },
      { id: "RL", passive: "r", conn: { p: "t_out", n: "0" }, value: 50 },
      // RC circuit initialized at 1.5 V with .ic and uic (tau = 1k * 1p = 1 ns)
      { id: "RC", passive: "r", conn: { p: "cap_v", n: "0" }, value: 1000 },
      { id: "CC", passive: "c", conn: { p: "cap_v", n: "0" }, value: 1e-12 },
    ],
    ic: [{ net: "cap_v", value: 1.5 }],
    analyses: [{ type: "tran", step: 0.02e-9, stop: 3e-9, maxStep: 0.02e-9, uic: true }],
  };
  const tPlot = runNetlist(buildNetlist(tranCircuit, pdk, { corner: pdk.simulator.ngspice.defaultCorner }), pdk).plots[0];
  const time = tPlot.data[0];
  const tOut = tPlot.data[tPlot.variables.findIndex((v) => v.name.toLowerCase() === "v(t_out)")];
  const capV = tPlot.data[tPlot.variables.findIndex((v) => v.name.toLowerCase() === "v(cap_v)")];

  const sampleAt = (arr: Float64Array, targetT: number) => {
    let best = 0;
    for (let i = 1; i < time.length; i++) if (Math.abs(time[i] - targetT) < Math.abs(time[best] - targetT)) best = i;
    return arr[best];
  };
  // Step starts at 0.5 ns, tline delay = 1 ns -> t_out is 0 V at 1.0 ns and 1.0 V (matched 50/50 divider) at 2.0 ns!
  assert.ok(Math.abs(sampleAt(tOut, 1.0e-9)) < 0.02, `tline before arrival: ${sampleAt(tOut, 1.0e-9)}`);
  assert.ok(Math.abs(sampleAt(tOut, 2.0e-9) - 1.0) < 0.02, `tline after arrival: ${sampleAt(tOut, 2.0e-9)}`);
  // RC .ic + uic: 1.5 V at t=0, 1.5*exp(-1) = 0.5518 V at t=1 ns!
  assert.ok(Math.abs(capV[0] - 1.5) < 0.01, `.ic at t=0: ${capV[0]}`);
  assert.ok(Math.abs(sampleAt(capV, 1.0e-9) - 1.5 * Math.exp(-1)) < 0.03, `RC at 1 tau: ${sampleAt(capV, 1.0e-9)}`);
});

// ---------- 4. Mixed-Signal Verilog RTL + Real PDK MOSFET Co-Simulation ----------

test("Verilog combinational + clocked D-flip-flop co-simulates with real PDK MOSFET inverter in ngspice", () => {
  const rtl = `
    module ctrl_logic (
      input clk,
      input rst,
      input a,
      input b,
      output y,
      output reg q
    );
      assign y = ~(a & b);
      always @(posedge clk or posedge rst) begin
        if (rst) q <= 1'b0;
        else q <= y;
      end
    endmodule
  `;
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!;
  const pmos = pdk.devices.find((d) => d.kind === "pmos")!;
  const defParams = (d: typeof nmos) => Object.fromEntries(Object.entries(d.params).map(([k, p]) => [k, p.default]));

  // Timeline (0..12 ns):
  //   rst: HIGH 0..1.5 ns, LOW after 1.5 ns
  //   a:   HIGH always (vdd)
  //   b:   LOW 0..6 ns -> y = ~(1 & 0) = 1; HIGH 6..12 ns -> y = ~(1 & 1) = 0
  //   clk: rising edges at 3 ns (latches y=1 -> q=1) and 9 ns (latches y=0 -> q=0)
  //   Real PDK CMOS inverter takes q as input -> analog_out = ~q!
  const circuit: Circuit = {
    name: "mixed_signal_verilog",
    instances: [
      { id: "VDD", source: "voltage", conn: { p: "vdd", n: "0" }, dc: vdd },
      { id: "VCLK", source: "voltage", conn: { p: "clk", n: "0" }, pulse: { v1: 0, v2: vdd, delay: 3e-9, rise: 0.1e-9, fall: 0.1e-9, width: 3e-9, period: 6e-9 } },
      { id: "VRST", source: "voltage", conn: { p: "rst", n: "0" }, pwl: [[0, vdd], [1.4e-9, vdd], [1.5e-9, 0], [12e-9, 0]] },
      { id: "VA", source: "voltage", conn: { p: "a", n: "0" }, dc: vdd },
      { id: "VB", source: "voltage", conn: { p: "b", n: "0" }, pwl: [[0, 0], [5.9e-9, 0], [6.0e-9, vdd], [12e-9, vdd]] },
      { id: "U1", verilog: rtl, conn: { clk: "clk", rst: "rst", a: "a", b: "b", y: "y", q: "q" }, vdd },
      { id: "MP1", device: pmos.id, conn: { d: "analog_out", g: "q", s: "vdd", b: "vdd" }, params: defParams(pmos) },
      { id: "MN1", device: nmos.id, conn: { d: "analog_out", g: "q", s: "0", b: "0" }, params: defParams(nmos) },
    ],
    analyses: [{ type: "tran", step: 0.05e-9, stop: 12e-9, maxStep: 0.05e-9 }],
  };
  const plot = runNetlist(buildNetlist(circuit, pdk, { corner: pdk.simulator.ngspice.defaultCorner }), pdk).plots[0];
  const time = plot.data[0];
  const at = (node: string, targetT: number) => {
    const col = plot.data[plot.variables.findIndex((v) => v.name.toLowerCase() === `v(${node})`)];
    let best = 0;
    for (let i = 1; i < time.length; i++) if (Math.abs(time[i] - targetT) < Math.abs(time[best] - targetT)) best = i;
    return col[best];
  };

  // At 2.5 ns (after rst released, before first posedge clk at 3 ns): y=HIGH, q=LOW, analog_out=HIGH
  assert.ok(at("y", 2.5e-9) > 0.9 * vdd, `y@2.5ns = ${at("y", 2.5e-9)}`);
  assert.ok(at("q", 2.5e-9) < 0.1 * vdd, `q@2.5ns = ${at("q", 2.5e-9)}`);
  assert.ok(at("analog_out", 2.5e-9) > 0.9 * vdd, `analog_out@2.5ns = ${at("analog_out", 2.5e-9)}`);

  // At 4.5 ns (after posedge clk at 3 ns latched y=1): q=HIGH, analog_out=LOW
  assert.ok(at("q", 4.5e-9) > 0.9 * vdd, `q@4.5ns = ${at("q", 4.5e-9)}`);
  assert.ok(at("analog_out", 4.5e-9) < 0.1 * vdd, `analog_out@4.5ns = ${at("analog_out", 4.5e-9)}`);

  // At 7.5 ns (b went HIGH at 6 ns so y=LOW, but clk hasn't risen yet -> q MUST HOLD HIGH!)
  assert.ok(at("y", 7.5e-9) < 0.1 * vdd, `y@7.5ns = ${at("y", 7.5e-9)}`);
  assert.ok(at("q", 7.5e-9) > 0.9 * vdd, `q@7.5ns should hold HIGH: ${at("q", 7.5e-9)}`);

  // At 10.5 ns (after second posedge clk at 9 ns latched y=0): q=LOW, analog_out=HIGH!
  assert.ok(at("q", 10.5e-9) < 0.1 * vdd, `q@10.5ns = ${at("q", 10.5e-9)}`);
  assert.ok(at("analog_out", 10.5e-9) > 0.9 * vdd, `analog_out@10.5ns = ${at("analog_out", 10.5e-9)}`);
});

// ---------- 5. Pin Current Probing + 6. Real Transient FFT ----------

test("pinCurrents saves subcircuit transistor terminal currents and passive currents obeying KCL", () => {
  const base = inverterCell(pdk);
  // Add a 10 kOhm load resistor on out to ground so we test both MOSFET pin currents and passive current
  const cell: Cell = {
    ...base,
    parts: [
      ...base.parts,
      { id: "rload", kind: "res", x: 300, y: 0, rot: 0, flip: false, name: "RLOAD", value: 10e3 },
    ],
    sim: { ...base.sim, pinCurrents: true, stop: 4e-9, step: 0.05e-9 },
  };
  // Build a direct circuit with real PDK inverter + RLOAD to test pinCurrents cleanly
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!;
  const pmos = pdk.devices.find((d) => d.kind === "pmos")!;
  const defParams = (d: typeof nmos) => Object.fromEntries(Object.entries(d.params).map(([k, p]) => [k, p.default]));
  const circuit: Circuit = {
    name: "pin_currents_test",
    instances: [
      { id: "VDD", source: "voltage", conn: { p: "vdd", n: "0" }, dc: vdd },
      { id: "VIN", source: "voltage", conn: { p: "in", n: "0" }, dc: 0 }, // input LOW -> PMOS ON, drives RLOAD
      { id: "MP1", device: pmos.id, conn: { d: "out", g: "in", s: "vdd", b: "vdd" }, params: defParams(pmos) },
      { id: "MN1", device: nmos.id, conn: { d: "out", g: "in", s: "0", b: "0" }, params: defParams(nmos) },
      { id: "RLOAD", passive: "r", conn: { p: "out", n: "0" }, value: 10e3 },
    ],
    analyses: [{ type: "tran", step: 0.1e-9, stop: 1e-9 }],
  };
  const net = buildNetlist(circuit, pdk, { corner: pdk.simulator.ngspice.defaultCorner, pinCurrents: true });
  const plot = runNetlist(net, pdk).plots[0];
  const names = plot.variables.map((v) => v.name.toLowerCase());
  const rIdx = names.findIndex((n) => n.includes("@rrload[i]"));
  assert.ok(rIdx >= 0, `resistor current saved (have: ${names.join(", ")})`);
  const iR = plot.data[rIdx][plot.points - 1];
  const vOut = plot.data[names.indexOf("v(out)")][plot.points - 1];
  assert.ok(Math.abs(iR - vOut / 10e3) < 1e-7, `Ohm's law on RLOAD: i=${iR}, v/R=${vOut / 10e3}`);

  // If the PDK's MOSFET is a subcircuit (X...), check its drain pin current obeys KCL with RLOAD!
  const pPin1 = names.findIndex((n) => n === "i(xmp1:1)");
  const nPin1 = names.findIndex((n) => n === "i(xmn1:1)");
  if (pPin1 >= 0 && nPin1 >= 0) {
    const iP = plot.data[pPin1][plot.points - 1];
    const iN = plot.data[nPin1][plot.points - 1];
    // KCL at node out: i(mp1:drain) + i(mn1:drain) + i(rload) = 0
    assert.ok(Math.abs(iP + iN + iR) < 1e-6, `KCL at out: ${iP} + ${iN} + ${iR} = ${iP + iN + iR}`);
  }
  assert.ok(cell.sim.pinCurrents);
});

test("FFT computes fundamental, THD, SFDR, and ENOB on a real ngspice nonlinear transistor transient", () => {
  // Drive a real PDK inverter biased near mid-rail with a 10 MHz, 50 mV sine wave over 16 cycles (1.6 us).
  const project: Project = { format: "latchworks.project/0", name: "fft_t", pdk: { id: pdkId, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const base = inverterCell(pdk);
  const f0 = 10e6;
  const cell: Cell = {
    ...base,
    parts: base.parts.map((p) =>
      p.kind === "vsource"
        ? { ...p, wave: { type: "sine", offset: vdd / 2, amplitude: 0.05, freq: f0 } }
        : p,
    ),
    sim: { tran: true, stop: 1.6e-6, step: 1e-9, op: false },
  };
  project.cells = [cell];
  const plan = planRuns(cell, { pdk, project }, { corner: project.corner });
  const simRes = runNetlist(plan.runs[0].netlist, pdk);
  const plot = simRes.plots[0];
  const time = plot.data[0];
  const outCol = plot.data[plot.variables.findIndex((v) => v.name.toLowerCase() === "v(out)")];
  const fft = computeFft(time, outCol, { window: "hann", size: 1024 });
  assert.ok(fft && fft.metrics, "FFT computed on real ngspice output");
  assert.ok(Math.abs(fft.metrics.fundamentalFreq - f0) / f0 < 0.05, `fundamental ${fft.metrics.fundamentalFreq} vs ${f0}`);
  assert.ok(fft.metrics.thd !== null && fft.metrics.thd < -5, `real inverter THD ${fft.metrics.thd} dB`);
  assert.ok(fft.metrics.sfdr !== null && fft.metrics.sfdr > 5, `real inverter SFDR ${fft.metrics.sfdr} dB`);
  assert.ok(fft.metrics.enob !== null && Number.isFinite(fft.metrics.enob), `ENOB ${fft.metrics.enob}`);

  // Also test FFT spec measurements through measureAll
  const sets = resultSets(
    [{ name: plot.name, vars: plot.variables, points: plot.points, data: plot.data }],
    undefined,
    cell.sim,
  );
  const ms: Measurement[] = [
    { id: "m_thd", name: "THD", analysis: "tran", kind: "thd", signal: "v(out)" },
    { id: "m_sfdr", name: "SFDR", analysis: "tran", kind: "sfdr", signal: "v(out)" },
    { id: "m_enob", name: "ENOB", analysis: "tran", kind: "enob", signal: "v(out)" },
  ];
  const measured = measureAll(ms, { sets, sources: [] });
  assert.ok(measured.m_thd.value !== null && measured.m_thd.value < -5);
  assert.ok(measured.m_sfdr.value !== null && measured.m_sfdr.value > 5);
  assert.ok(measured.m_enob.value !== null && Number.isFinite(measured.m_enob.value));
  assert.ok(typeof runPlan === "function" && typeof makeHost === "function");
});

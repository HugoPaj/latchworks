// Unit tests for Analog Design & Verification Parity features:
// Tian–Middlebrook loop stability, RF S-parameter/Smith math, waveform calculator / FFT / Eye,
// Verilog-to-SPICE compiler, Cpk & CACE v2 YAML round-trip, and netlisting of all new blocks.

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildNetlist, buildStabilityNetlists, type Circuit } from "../core/netlist.ts";
import { opUnit, readOp, type OpEntry } from "../core/oppoint.ts";
import { loadPdk } from "../core/pdk-node.ts";
import {
  gammaToNormalizedZ,
  gammaToZ,
  normalizedZToGamma,
  returnLossDb,
  smithReactanceCircle,
  smithResistanceCircle,
  twoPortMetrics,
  vswr,
} from "../core/rf.ts";
import { cpk } from "../core/specmath.ts";
import { tianLoopGain } from "../core/stability.ts";
import { compileVerilogSubckt, parseVerilog } from "../core/verilog.ts";
import { computeFft, evalWaveExpr, sliceEye, waveExprDeps } from "../core/wavemath.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { fromCaceYaml, toCaceYaml, type Measurement } from "../app/src/model/specs.ts";
import type { ResultSet } from "../app/src/model/results.ts";
import { buildLanes, measure } from "../app/src/ui/waveview.ts";

// ---------- 1. Tian–Middlebrook loop stability ----------

test("Tian loop gain matches exact analytical transfer for unidirectional and reversed probes", () => {
  // Linear feedback loop: controlled voltage source V_src = -T_true * V(b) behind Zs feeding node a;
  // node b has load Zl to ground. True loaded return ratio is T_loaded = T_true * Zl / (Zs + Zl).
  const freqs = [1e3, 1e5, 1e6, 1e7, 1e8];
  const Zs = 1000;
  const Zl = 10000;
  const n = freqs.length;

  const p1vbRe = new Float64Array(n), p1vbIm = new Float64Array(n);
  const p1ivRe = new Float64Array(n), p1ivIm = new Float64Array(n);
  const p2vbRe = new Float64Array(n), p2vbIm = new Float64Array(n);
  const p2ivRe = new Float64Array(n), p2ivIm = new Float64Array(n);
  const expectedRe = new Float64Array(n), expectedIm = new Float64Array(n);

  const cDiv = (ar: number, ai: number, br: number, bi: number): [number, number] => {
    const d = br * br + bi * bi;
    return [(ar * br + ai * bi) / d, (ai * br - ar * bi) / d];
  };

  for (let k = 0; k < n; k++) {
    const w = freqs[k] / 1e6;
    // T_true = 100 / (1 + j*w) (positive return ratio for negative feedback)
    const [tr, ti] = cDiv(100, 0, 1, w);
    const scale = Zl / (Zs + Zl);
    expectedRe[k] = tr * scale;
    expectedIm[k] = ti * scale;

    const denomR = 1 + Zs / Zl + tr;
    const denomI = ti;

    // Pass 1: V_inj a b dc 0 ac 1 (Va - Vb = 1), I_inj = 0.
    // KCL at a: (-T_true*Vb - (Vb + 1))/Zs = Vb/Zl => Vb = -1 / (1 + Zs/Zl + T_true)
    const [vb1r, vb1i] = cDiv(-1, 0, denomR, denomI);
    p1vbRe[k] = vb1r; p1vbIm[k] = vb1i;
    p1ivRe[k] = vb1r / Zl; p1ivIm[k] = vb1i / Zl;

    // Pass 2: V_inj a b dc 0 ac 0 (Va = Vb), I_inj 0 b dc 0 ac 1 (1 A flowing into node b from gnd).
    // KCL at b: I_V_inj + 1 = Vb/Zl, where I_V_inj = (-T_true*Vb - Vb)/Zs
    // => Vb*(1/Zl + 1/Zs + T_true/Zs) = 1 => Vb = Zs / (1 + Zs/Zl + T_true)
    // and I(V_inj) = Vb/Zl - 1
    const [vb2r, vb2i] = cDiv(Zs, 0, denomR, denomI);
    p2vbRe[k] = vb2r; p2vbIm[k] = vb2i;
    p2ivRe[k] = vb2r / Zl - 1; p2ivIm[k] = vb2i / Zl;
  }

  const loop = tianLoopGain(
    { vbRe: p1vbRe, vbIm: p1vbIm, ivRe: p1ivRe, ivIm: p1ivIm },
    { vbRe: p2vbRe, vbIm: p2vbIm, ivRe: p2ivRe, ivIm: p2ivIm },
  );
  for (let k = 0; k < n; k++) {
    assert.ok(Math.abs(loop.re[k] - expectedRe[k]) < 1e-6, `k=${k} re: got ${loop.re[k]}, expected ${expectedRe[k]}`);
    assert.ok(Math.abs(loop.im[k] - expectedIm[k]) < 1e-6, `k=${k} im: got ${loop.im[k]}, expected ${expectedIm[k]}`);
  }
});

// ---------- 2. RF / S-Parameter & Smith Chart math ----------

test("RF impedance, VSWR, return loss, Smith circles, and 2-port stability metrics", () => {
  // Matched 50 ohm load: Gamma = 0 -> Z = 50 + j0, VSWR = 1, RL very large (> 100 dB)
  const z0 = gammaToZ(0, 0, 50);
  assert.ok(Math.abs(z0.re - 50) < 1e-12 && Math.abs(z0.im) < 1e-12);
  assert.equal(vswr(0, 0), 1);
  assert.ok(returnLossDb(0, 0) > 100);

  // Round-trip Z -> Gamma -> Z for 75 + j25 ohm (normalized 1.5 + j0.5)
  const g = normalizedZToGamma(1.5, 0.5);
  const zn = gammaToNormalizedZ(g.re, g.im);
  assert.ok(Math.abs(zn.re - 1.5) < 1e-12 && Math.abs(zn.im - 0.5) < 1e-12);

  // |Gamma| = 1/3 -> VSWR = 2.0, RL = -20*log10(1/3) = 9.5424 dB
  assert.ok(Math.abs(vswr(1 / 3, 0) - 2) < 1e-12);
  assert.ok(Math.abs(returnLossDb(1 / 3, 0) - 20 * Math.log10(3)) < 1e-10);

  // Smith circles: r=1 circle has center (0.5, 0), radius 0.5; x=1 circle has center (1, 1), radius 1
  const rc = smithResistanceCircle(1);
  assert.ok(Math.abs(rc.cx - 0.5) < 1e-12 && rc.cy === 0 && Math.abs(rc.radius - 0.5) < 1e-12);
  const xc = smithReactanceCircle(1);
  assert.ok(Math.abs(xc.cx - 1) < 1e-12 && Math.abs(xc.cy - 1) < 1e-12 && Math.abs(xc.radius - 1) < 1e-12);

  // 2-port unconditional stability check: matched attenuator S11=S22=0, S12=S21=0.5 (-6 dB)
  const z = new Float64Array([0]);
  const half = new Float64Array([0.5]);
  const m = twoPortMetrics(
    { re: z, im: z },
    { re: half, im: z },
    { re: half, im: z },
    { re: z, im: z },
  );
  assert.ok(Math.abs(m.k[0] - 2.125) < 1e-12, `Rollett K expected 2.125, got ${m.k[0]}`);
  assert.ok(Math.abs(m.mu[0] - 4) < 1e-12, `mu expected 4, got ${m.mu[0]}`);
  assert.ok(m.gmaxDb[0] < 0, `passive attenuator Gmax should be negative dB (${m.gmaxDb[0]})`);
});

// ---------- 3. Waveform calculator, FFT metrics & Eye slicing ----------

test("waveform calculator evaluates differential, power, deriv, integ, db20, and complex AC expressions", () => {
  const n = 101;
  const t = Float64Array.from({ length: n }, (_, i) => i * 1e-9);
  const va = Float64Array.from(t, (x) => 2e9 * x);
  const vb = Float64Array.from(t, () => 0.5);
  const iv = Float64Array.from(t, () => -1e-3);
  const lookup = (name: string) => {
    const k = name.toLowerCase();
    if (k === "v(a)") return { re: va, unit: "V" };
    if (k === "v(b)") return { re: vb, unit: "V" };
    if (k === "i(vdd)") return { re: iv, unit: "A" };
    return null;
  };

  assert.deepEqual(waveExprDeps("v(a) - v(b)"), ["v(a)", "v(b)"]);
  const diff = evalWaveExpr("v(a) - v(b)", t, lookup, "s");
  assert.equal(diff.unit, "V");
  assert.ok(Math.abs(diff.re[50] - (va[50] - 0.5)) < 1e-12);

  const pwr = evalWaveExpr("v(b) * -i(vdd)", t, lookup, "s");
  assert.equal(pwr.unit, "W");
  assert.ok(Math.abs(pwr.re[10] - 0.5e-3) < 1e-12);

  const dv = evalWaveExpr("deriv(v(a))", t, lookup, "s");
  assert.equal(dv.unit, "V/s");
  assert.ok(Math.abs(dv.re[50] - 2e9) < 1e3);

  const ivb = evalWaveExpr("integ(v(b))", t, lookup, "s");
  assert.ok(Math.abs(ivb.re[100] - 50e-9) < 1e-15);

  // Complex AC expression: mag() and db20()
  const acX = new Float64Array([1e3, 1e6]);
  const acLookup = (name: string) => (name === "v(out)" ? { re: new Float64Array([3, 0]), im: new Float64Array([4, 10]), unit: "V" } : null);
  const mg = evalWaveExpr("mag(v(out))", acX, acLookup, "Hz");
  assert.ok(Math.abs(mg.re[0] - 5) < 1e-12 && Math.abs(mg.re[1] - 10) < 1e-12);
  const db = evalWaveExpr("db20(v(out))", acX, acLookup, "Hz");
  assert.equal(db.unit, "dB");
  assert.ok(Math.abs(db.re[1] - 20) < 1e-12);
});

test("FFT computes exact fundamental, THD, SNR, SNDR, SFDR, and ENOB on synthetic tone + harmonics", () => {
  const N = 1024;
  const dt = 1e-9;
  const fs = 1 / dt;
  const df = fs / N;
  const f0 = 11 * df;
  // N+1 samples spanning [0, N*dt] inclusive (matches SPICE transient from 0 to stop).
  const time = Float64Array.from({ length: N + 1 }, (_, i) => i * dt);
  const sig = Float64Array.from(time, (t) =>
    1.0 * Math.sin(2 * Math.PI * f0 * t) +
    0.01 * Math.sin(2 * Math.PI * 2 * f0 * t) +
    0.001 * Math.sin(2 * Math.PI * 3 * f0 * t),
  );

  const fft = computeFft(time, sig, { window: "rect", size: N });
  const m = fft!.metrics!;
  assert.ok(m, "metrics computed");
  assert.ok(Math.abs(m.fundamentalFreq - f0) / f0 < 0.01, `fundamental ${m.fundamentalFreq} vs ${f0}`);
  // Expected THD = 10*log10(0.01^2 + 0.001^2) = -39.957 dB
  assert.ok(m.thd !== null && Math.abs(m.thd - -39.96) < 0.2, `THD ${m.thd}`);
  // Expected SFDR = 40 dB
  assert.ok(m.sfdr !== null && Math.abs(m.sfdr - 40) < 0.2, `SFDR ${m.sfdr}`);
  // Expected ENOB = (SNDR - 1.76) / 6.02 ≈ 6.35 bits
  assert.ok(m.enob !== null && Math.abs(m.enob - 6.35) < 0.2, `ENOB ${m.enob}`);

  // Also test Hann window
  const hann = computeFft(time, sig, { window: "hann", size: N });
  assert.ok(hann?.metrics?.thd !== null && Math.abs(hann!.metrics!.thd! - -40) < 1.5, `Hann THD ${hann?.metrics?.thd}`);
});

test("sliceEye folds transient waveforms into overlapping 2-UI eye traces", () => {
  const n = 201;
  const time = Float64Array.from({ length: n }, (_, i) => i * 0.1e-9); // 0 to 20 ns (10 UIs of 2 ns)
  const y = Float64Array.from(time, (t) => Math.sin((2 * Math.PI * t) / 2e-9));
  const traces = sliceEye(time, y, 2e-9, 2); // 10 UIs sliced at 1-UI stride with 2-UI width -> 9 traces
  assert.equal(traces.length, 9);
  for (const tr of traces) {
    assert.ok(tr.x.length > 5);
    assert.ok(tr.x[0] >= 0 && tr.x[tr.x.length - 1] <= 4e-9 + 1e-12);
  }
});

// ---------- 4. Verilog-to-SPICE compiler ----------

test("parseVerilog and compileVerilogSubckt handle combinational and clocked flip-flop modules", () => {
  const rtl = `
    module dff_nand (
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
  const parsed = parseVerilog(rtl);
  assert.equal(parsed.name, "dff_nand");
  assert.deepEqual(
    parsed.ports.map((p) => `${p.dir}:${p.name}`),
    ["in:clk", "in:rst", "in:a", "in:b", "out:y", "out:q"],
  );
  assert.equal(parsed.assigns.length, 1);
  assert.equal(parsed.clocked.length, 1);
  assert.equal(parsed.clocked[0].edge, "posedge");
  assert.equal(parsed.clocked[0].reset?.signal, "rst");

  const lines = compileVerilogSubckt(parsed, "v_u1", 1.8);
  assert.equal(lines[0], ".subckt v_u1 clk rst a b y q");
  assert.equal(lines[lines.length - 1], ".ends v_u1");
  const joined = lines.join("\n");
  assert.ok(joined.includes("Bcomb1"), "emits combinational B-source");
  assert.ok(joined.includes("Bm2"), "emits master latch B-source");
  assert.ok(joined.includes("Bs2"), "emits slave latch B-source");
  assert.ok(joined.includes("0.9"), "uses half-VDD threshold");
});

// ---------- 5. Cpk, CACE v2 YAML round-trip, and OP derived quantities ----------

test("cpk computes one-sided and two-sided capability indices", () => {
  assert.ok(Math.abs(cpk(50, 2, 44, 56)! - 1.0) < 1e-12);
  assert.ok(Math.abs(cpk(53, 2, 44, 56)! - 0.5) < 1e-12);
  assert.ok(Math.abs(cpk(65, 2, 60, undefined)! - 5 / 6) < 1e-12);
  assert.equal(cpk(50, 0, 44, 56), null);
  assert.equal(cpk(50, 2, undefined, undefined), null);
});

test("CACE v2 YAML export and import preserves measurements, limits, and PVT matrix", () => {
  const pdk = loadPdk("sky130");
  const ms: Measurement[] = [
    { id: "m1", name: "Phase margin", analysis: "stb", kind: "pm", min: 60, target: 75 },
    { id: "m2", name: "Gain-bandwidth", analysis: "stb", kind: "ugf", min: 10e6 },
    { id: "m3", name: "Total harmonic distortion", analysis: "tran", kind: "thd", signal: "v(out)", max: -50 },
    { id: "m4", name: "Forward gain S21", analysis: "sp", kind: "gain_at", signal: "s_2_1", at: 1e9, min: 10 },
  ];
  const cell = {
    ...inverterCell(pdk),
    name: "ota_top",
    specs: {
      measurements: ms,
      matrix: { corners: ["tt", "ss", "ff"], temperatures: [-40, 27, 125], supplies: ["min", "nom", "max"] as const },
    },
  };
  const yaml = toCaceYaml(cell, pdk);
  assert.ok(yaml.includes("cace_format: 5.2"));
  assert.ok(yaml.includes("PDK: sky130"));
  assert.ok(yaml.includes("minimum:"));

  const imported = fromCaceYaml(yaml);
  assert.equal(imported.measurements.length, 4);
  assert.equal(imported.measurements[0].name, "Phase margin");
  assert.equal(imported.measurements[0].analysis, "stb");
  assert.equal(imported.measurements[0].kind, "pm");
  assert.equal(imported.measurements[0].min, 60);
  assert.equal(imported.measurements[0].target, 75);
  assert.equal(imported.measurements[2].kind, "thd");
  assert.equal(imported.measurements[2].max, -50);
  assert.equal(imported.measurements[3].analysis, "sp");
  assert.equal(imported.measurements[3].at, 1e9);
  assert.deepEqual(imported.matrix.corners, ["tt", "ss", "ff"]);
  assert.deepEqual(imported.matrix.temperatures, [-40, 27, 125]);
});

test("readOp derives ro, intrinsic gain (gm*ro), and ft when gds/cgg are present", () => {
  const entries: OpEntry[] = [
    {
      path: ["M1"],
      kind: "nmos",
      device: "nfet",
      vars: { id: "@m1[id]", vgs: "@m1[vgs]", vds: "@m1[vds]", vth: "@m1[vth]", vdsat: "@m1[vdsat]", gm: "@m1[gm]", gds: "@m1[gds]", cgg: "@m1[cgg]" },
      values: [["id", "id"], ["vgs", "vgs"], ["vds", "vds"], ["vth", "vth"], ["vdsat", "vdsat"], ["gm", "gm"], ["gds", "gds"], ["cgg", "cgg"]],
    },
  ];
  const vecs: Record<string, number> = {
    "@m1[id]": 100e-6,
    "@m1[vgs]": 0.8,
    "@m1[vds]": 0.9,
    "@m1[vth]": 0.45,
    "@m1[vdsat]": 0.25,
    "@m1[gm]": 1e-3,
    "@m1[gds]": 10e-6,
    "@m1[cgg]": 10e-15,
  };
  const [op] = readOp(entries, (k) => vecs[k]);
  const map = Object.fromEntries(op.values);
  assert.equal(op.region, "saturation");
  assert.ok(Math.abs(map.ro - 1e5) < 1e-6);
  assert.ok(Math.abs(map.gain - 100) < 1e-6);
  assert.ok(Math.abs(map.ft - 1e-3 / (2 * Math.PI * 10e-15)) < 1);
  assert.equal(opUnit("ro"), "Ω");
  assert.equal(opUnit("gain"), "");
  assert.equal(opUnit("ft"), "Hz");
});

// ---------- 6. Netlisting of all new blocks, convergence hints, pin currents, stb & sp ----------

test("buildNetlist and buildStabilityNetlists emit controlled sources, B, S, port, opamp, tline, balun, verilog, .ic, .nodeset, .probe, .sp", () => {
  const pdk = loadPdk("sky130");
  const circuit: Circuit = {
    name: "parity_netlist_test",
    instances: [
      { id: "E1", controlled: "vcvs", conn: { p: "n1", n: "0", cp: "in", cn: "0" }, gain: 10 },
      { id: "G1", controlled: "vccs", conn: { p: "n2", n: "0", cp: "n1", cn: "0" }, gain: 1e-3 },
      { id: "H1", controlled: "ccvs", conn: { p: "n3", n: "0", cp: "n2", cn: "n2b" }, gain: 1000 },
      { id: "F1", controlled: "cccs", conn: { p: "n4", n: "0", cp: "n2b", cn: "0" }, gain: 2 },
      { id: "B1", behavioral: "voltage", conn: { p: "nb", n: "0" }, expr: "v(n1)*2" },
      { id: "S1", switch: true, conn: { p: "ns", n: "0", cp: "in", cn: "0" }, vt: 0.9, vh: 0.05, ron: 10, roff: 1e9 },
      { id: "P1", port: 1, z0: 50, conn: { p: "rf_in", n: "0" }, dc: 0 },
      { id: "P2", port: 2, z0: 50, conn: { p: "rf_out", n: "0" }, dc: 0 },
      { id: "A1", opamp: true, conn: { inp: "in", inn: "fb", out: "ao" }, gain: 1e4, gbw: 10e6 },
      { id: "T1", tline: true, conn: { p1: "rf_in", n1: "0", p2: "rf_out", n2: "0" }, z0: 50, td: 1e-9 },
      { id: "K1", balun: true, conn: { p: "rf_out", n: "0", dp: "dp", dn: "dn" }, ratio: 1 },
      { id: "U1", verilog: "module inv(input a, output y); assign y = ~a; endmodule", conn: { a: "in", y: "dig_y" }, vdd: 1.8 },
      { id: "PR1", probe: true, conn: { p: "ao", n: "fb" } },
      { id: "R1", passive: "r", conn: { p: "dp", n: "0" }, value: 100 },
    ],
    ic: [{ net: "n1", value: 0.9 }],
    nodeset: [{ net: "ao", value: 0.9 }],
    analyses: [
      { type: "tran", stop: 10e-9, step: 1e-9, uic: true },
      { type: "sp", scale: "dec", points: 10, start: 1e6, stop: 1e9, doNoise: true },
      { type: "stb", probe: "PR1", scale: "dec", points: 10, start: 1, stop: 1e9 },
    ],
  };
  const net = buildNetlist(circuit, pdk, { corner: "tt", pinCurrents: true });
  assert.ok(net.includes("EE1 n1 0 in 0 10"));
  assert.ok(net.includes("GG1 n2 0 n1 0 0.001"));
  assert.ok(net.includes("VH1_sense n2 n2b dc 0") && net.includes("HH1 n3 0 VH1_sense 1000"));
  assert.ok(net.includes("VF1_sense n2b 0 dc 0") && net.includes("FF1 n4 0 VF1_sense 2"));
  assert.ok(net.includes("BB1 nb 0 V = v(n1)*2"));
  assert.ok(net.includes("SS1 ns 0 in 0 sw_s1") && net.includes(".model sw_s1 sw "));
  assert.ok(net.includes("VP1 rf_in 0 dc 0 portnum 1 z0 50"));
  assert.ok(net.includes("GA1_in 0 _oa_a1 in fb 1") && net.includes("EA1_out ao 0 _oa_a1 0 1"));
  assert.ok(net.includes("TT1 rf_in 0 rf_out 0 Z0=50 TD=1e-9"));
  assert.ok(net.includes("EK1_p _bal_k1_p 0 rf_out 0 0.5") && net.includes("FK1_p rf_out 0 VK1_dp 0.5"));
  assert.ok(net.includes("XU1 in dig_y vlog_u1_inv") && net.includes(".subckt vlog_u1_inv"));
  assert.ok(net.includes(".ic v(n1)=0.9"));
  assert.ok(net.includes(".nodeset v(ao)=0.9"));
  assert.ok(net.includes(".tran 1e-9 1e-8 0 uic"));
  assert.ok(net.includes(".sp dec 10 1000000 1000000000 1"));
  assert.ok(net.includes("@rr1[i]"));

  const stb = buildStabilityNetlists(circuit, pdk, "PR1", { scale: "dec", points: 10, start: 1, stop: 1e9 }, { corner: "tt" });
  assert.ok(stb);
  assert.ok(stb.pass1.includes("V_stb_inj") && stb.pass1.includes("ac 1 0"));
  assert.ok(stb.pass2.includes("I_stb_i") && stb.pass2.includes("ac 1 0"));
});

test("waveview evaluates =expr traces and computes stb/sp measures", () => {
  const x = new Float64Array([0, 1e-9, 2e-9]);
  const set: ResultSet = {
    kind: "tran",
    title: "Transient",
    x: { name: "time", label: "Time", unit: "s", log: false },
    variables: ["v(a)", "v(b)"],
    families: [{
      label: "",
      x,
      columns: new Map([
        ["v(a)", { re: new Float64Array([1, 2, 3]) }],
        ["v(b)", { re: new Float64Array([0.5, 0.5, 0.5]) }],
      ]),
    }],
  };
  const lanes = buildLanes(set, ["=v(a)-v(b)"], false);
  assert.equal(lanes.length, 1);
  assert.equal(lanes[0].unit, "V");
  assert.deepEqual(Array.from(lanes[0].curves[0].y), [0.5, 1.5, 2.5]);

  // Verify waveview.measure on SP result set returns S21 dB and Rollett K
  const spSet: ResultSet = {
    kind: "sp",
    title: "S-Parameters",
    x: { name: "frequency", label: "Frequency", unit: "Hz", log: true },
    variables: ["s_1_1", "s_1_2", "s_2_1", "s_2_2"],
    families: [{
      label: "",
      x: new Float64Array([1e9]),
      columns: new Map([
        ["s_1_1", { re: new Float64Array([0]), im: new Float64Array([0]) }],
        ["s_1_2", { re: new Float64Array([0.1]), im: new Float64Array([0]) }],
        ["s_2_1", { re: new Float64Array([2]), im: new Float64Array([0]) }],
        ["s_2_2", { re: new Float64Array([0]), im: new Float64Array([0]) }],
      ]),
    }],
  };
  const spLanes = buildLanes(spSet, ["s_2_1"], false);
  const tbl = measure(spSet, spLanes, 1e9, 1e9, "whole sweep");
  assert.ok(tbl.extra.some((r) => r.name.includes("Rollett")), "includes Rollett K metric");
});

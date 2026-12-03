// RF phase 1: h21 / fT / fmax, passive L / C / Q / SRF, stability and noise circles
// (core/rf.ts); the S-parameter and harmonic-balance spec kinds (app/src/model/specs.ts); the
// viewer's derived RF views (app/src/ui/wave-rf.ts); and the RF schematic primitives: the
// Touchstone `sparam` block, the `mutual` coupling and the RF port's dBm / two-tone drive,
// through the circuit, the checks, the netlist and the Xyce adaptation.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import {
  dbmToPeakVoltage,
  h21FromS,
  loadStabilityCircle,
  maxOscillationFrequency,
  noiseCircle,
  oneportPassiveMetrics,
  peakVoltageToDbm,
  sourceStabilityCircle,
  transitionFrequency,
  twoPortGroundedPassiveMetrics,
  yToS2,
  sToY2,
  zeroDbCrossing,
  type Complex,
  type Matrix2,
} from "../core/rf.ts";
import { dbm } from "../core/harmonic-balance.ts";
import { buildNetlist } from "../core/netlist.ts";
import { adaptForXyce } from "../core/simulators.ts";
import { chipScope } from "../core/chip-parts.ts";
import { runChecks } from "../core/model/checks.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { addPart } from "../core/model/edit.ts";
import { sparamModel } from "../core/model/sparam.ts";
import { partPins, sparamLayout, type Env } from "../core/model/symbols.ts";
import { defaultSim, type Cell, type Measurement, type Part, type Project } from "../core/model/types.ts";
import { patchSchematic } from "../core/agent-ops.ts";
import { renderSchematicSvg } from "../core/agent-svg.ts";
import { kindOf, measureAll, type EvalContext } from "../app/src/model/specs.ts";
import type { Family, ResultSet } from "../app/src/model/results.ts";
import { deriveSpSet, familyMixedMode, spSummary, spViews } from "../app/src/ui/wave-rf.ts";

const pdk: Pdk = loadPdk("sky130");
const close = (a: number | null | undefined, b: number, rel = 1e-6, what = "") => {
  assert.ok(a !== null && a !== undefined && Number.isFinite(a), `${what} is ${a}`);
  assert.ok(Math.abs(a - b) <= rel * Math.max(1, Math.abs(b)), `${what}: ${a} vs ${b}`);
};
const logSweep = (start: number, stop: number, n: number) => Float64Array.from({ length: n }, (_, i) => start * Math.pow(stop / start, i / (n - 1)));

// ---------- a small-signal transistor as S-parameters ----------

/** y11 = jωCgs + (ωCgs)²·Rg, y12 = 0, y21 = gm, y22 = gds: fT = gm / 2πCgs, fmax = fT / (2·sqrt(Rg·gds)). */
function fetSeries(freq: Float64Array, gm = 10e-3, cgs = 10e-15, rg = 100, gds = 1e-3, z0 = 50) {
  const cols = { s11: { re: new Float64Array(freq.length), im: new Float64Array(freq.length) }, s12: { re: new Float64Array(freq.length), im: new Float64Array(freq.length) }, s21: { re: new Float64Array(freq.length), im: new Float64Array(freq.length) }, s22: { re: new Float64Array(freq.length), im: new Float64Array(freq.length) } };
  freq.forEach((f, i) => {
    const w = 2 * Math.PI * f;
    const y: Matrix2 = [
      [{ re: (w * cgs) ** 2 * rg, im: w * cgs }, { re: 0, im: 0 }],
      [{ re: gm, im: 0 }, { re: gds, im: 0 }],
    ];
    const s = yToS2(y, z0);
    for (const [k, [r, c]] of [["s11", [0, 0]], ["s12", [0, 1]], ["s21", [1, 0]], ["s22", [1, 1]]] as const) {
      cols[k].re[i] = s[r][c].re;
      cols[k].im[i] = s[r][c].im;
    }
  });
  return cols;
}

/** fT of fetSeries: (ωC)²·(1 + (ωC·Rg)²) = gm². */
function exactFt(gm = 10e-3, cgs = 10e-15, rg = 100) {
  const u = rg > 0 ? (-1 + Math.sqrt(1 + 4 * rg * rg * gm * gm)) / (2 * rg * rg) : gm * gm;
  return Math.sqrt(u) / (2 * Math.PI * cgs);
}
/** fmax of fetSeries: U = gm² / (4·ω²Cgs²·Rg·gds) = 1. */
const exactFmax = (gm = 10e-3, cgs = 10e-15, rg = 100, gds = 1e-3) => gm / (2 * cgs * Math.sqrt(rg * gds)) / (2 * Math.PI);

test("h21 from S equals y21 / y11, and fT / fmax are read where |h21| and U cross 0 dB", () => {
  const s: Matrix2 = [
    [{ re: 0.3, im: -0.4 }, { re: 0.05, im: 0.02 }],
    [{ re: 2.1, im: 1.2 }, { re: 0.5, im: -0.2 }],
  ];
  const y = sToY2(s, 50);
  const expected = { re: (y[1][0].re * y[0][0].re + y[1][0].im * y[0][0].im) / (y[0][0].re ** 2 + y[0][0].im ** 2), im: (y[1][0].im * y[0][0].re - y[1][0].re * y[0][0].im) / (y[0][0].re ** 2 + y[0][0].im ** 2) };
  const h = h21FromS(s[0][0], s[0][1], s[1][0], s[1][1]);
  close(h.re, expected.re, 1e-9, "Re h21");
  close(h.im, expected.im, 1e-9, "Im h21");

  const freq = logSweep(1e9, 2e12, 61);
  const fet = fetSeries(freq);
  close(transitionFrequency(freq, fet.s11, fet.s12, fet.s21, fet.s22), exactFt(), 2e-3, "fT");
  // Without gate resistance h21 = gm / jωCgs exactly: fT = gm / 2πCgs.
  const ideal = fetSeries(freq, 10e-3, 10e-15, 0);
  close(transitionFrequency(freq, ideal.s11, ideal.s12, ideal.s21, ideal.s22), 10e-3 / (2 * Math.PI * 10e-15), 1e-6, "ideal fT");
  close(maxOscillationFrequency(freq, fet.s11, fet.s12, fet.s21, fet.s22), exactFmax(), 1e-3, "fmax");
  // A sweep that stops below fT has no crossing.
  const low = logSweep(1e9, 1e11, 11);
  const fl = fetSeries(low);
  assert.equal(transitionFrequency(low, fl.s11, fl.s12, fl.s21, fl.s22), null);
  // Log-frequency interpolation of a -20 dB/decade line is exact; no crossing from below.
  close(zeroDbCrossing([1e6, 1e7], [10, -10]), Math.sqrt(1e13), 1e-12, "midpoint");
  assert.equal(zeroDbCrossing([1, 2, 3], [-1, 1, 2]), null);
});

test("passive metrics: L_eff, C_eff, Q and SRF of 1-ports and of a grounded 2-port", () => {
  const z0 = 50;
  const gamma = (zr: number, zi: number): Complex => {
    const d = (zr + z0) ** 2 + zi ** 2;
    return { re: ((zr - z0) * (zr + z0) + zi * zi) / d, im: (zi * (zr + z0) - (zr - z0) * zi) / d };
  };
  const freq = logSweep(1e8, 2e10, 201);
  // Series R-L: L_eff = L, Q = ωL / R.
  const L = 1e-9, R = 2, C = 1e-12;
  const rl = { re: new Float64Array(freq.length), im: new Float64Array(freq.length) };
  const rlc = { re: new Float64Array(freq.length), im: new Float64Array(freq.length) };
  const cap = { re: new Float64Array(freq.length), im: new Float64Array(freq.length) };
  freq.forEach((f, i) => {
    const w = 2 * Math.PI * f;
    const g = gamma(R, w * L);
    rl.re[i] = g.re;
    rl.im[i] = g.im;
    // (R + jωL) in parallel with C: resonates near 1 / 2π√(LC).
    const zr = R, zi = w * L, yc = w * C;
    const den = (1 - yc * zi) ** 2 + (yc * zr) ** 2;
    const pr = zr / den, pi = (zi * (1 - yc * zi) - yc * zr * zr) / den;
    const gp = gamma(pr, pi);
    rlc.re[i] = gp.re;
    rlc.im[i] = gp.im;
    const gc = gamma(0.5, -1 / (w * C));
    cap.re[i] = gc.re;
    cap.im[i] = gc.im;
  });
  const m = oneportPassiveMetrics(freq, rl, z0);
  m.lEff.forEach((l) => close(l, L, 1e-9, "L_eff"));
  const i1g = freq.findIndex((f) => f >= 1e9);
  close(m.q[i1g], (2 * Math.PI * freq[i1g] * L) / R, 1e-9, "Q at 1 GHz");
  assert.equal(m.srf, null, "a series RL never resonates");
  const p = oneportPassiveMetrics(freq, rlc, z0);
  const f0 = 1 / (2 * Math.PI * Math.sqrt(L * C));
  // With loss the zero of Im(Z) sits at f0·sqrt(1 − R²C/L).
  close(p.srf, f0 * Math.sqrt(1 - (R * R * C) / L), 5e-3, "SRF");
  const cm = oneportPassiveMetrics(freq, cap, z0);
  cm.cEff.forEach((c) => close(c, C, 1e-9, "C_eff"));
  // A series inductor as a 2-port, port 2 grounded: Z_in = 1/Y11 = R + jωL.
  const s11 = { re: new Float64Array(freq.length), im: new Float64Array(freq.length) };
  const s21 = { re: new Float64Array(freq.length), im: new Float64Array(freq.length) };
  freq.forEach((f, i) => {
    const zr = R, zi = 2 * Math.PI * f * L;
    const d = (zr + 2 * z0) ** 2 + zi ** 2;
    s11.re[i] = (zr * (zr + 2 * z0) + zi * zi) / d;
    s11.im[i] = (zi * (zr + 2 * z0) - zr * zi) / d;
    s21.re[i] = (2 * z0 * (zr + 2 * z0)) / d;
    s21.im[i] = (-2 * z0 * zi) / d;
  });
  const g2 = twoPortGroundedPassiveMetrics(freq, s11, s21, s21, s11, z0);
  g2.lEff.forEach((l) => close(l, L, 1e-6, "2-port L_eff"));
  close(g2.q[i1g], (2 * Math.PI * freq[i1g] * L) / R, 1e-6, "2-port Q");
});

test("stability circles: |Γin| = 1 on the load circle, the unilateral and degenerate cases; noise circle edges", () => {
  const s11 = { re: 0.5, im: 0.1 }, s12 = { re: 0.1, im: 0.05 }, s21 = { re: 2, im: -0.5 }, s22 = { re: 0.5, im: -0.2 };
  const lc = loadStabilityCircle(s11, s12, s21, s22);
  for (const t of [0, 1, 2.5, 4]) {
    const gl = { re: lc.cx + lc.radius * Math.cos(t), im: lc.cy + lc.radius * Math.sin(t) };
    // Γin = S11 + S12·S21·ΓL / (1 − S22·ΓL)
    const num = { re: (s12.re * s21.re - s12.im * s21.im) * gl.re - (s12.re * s21.im + s12.im * s21.re) * gl.im, im: (s12.re * s21.re - s12.im * s21.im) * gl.im + (s12.re * s21.im + s12.im * s21.re) * gl.re };
    const den = { re: 1 - (s22.re * gl.re - s22.im * gl.im), im: -(s22.re * gl.im + s22.im * gl.re) };
    const d2 = den.re ** 2 + den.im ** 2;
    const gin = { re: s11.re + (num.re * den.re + num.im * den.im) / d2, im: s11.im + (num.im * den.re - num.re * den.im) / d2 };
    close(Math.hypot(gin.re, gin.im), 1, 1e-9, "|Γin| on the load stability circle");
  }
  const sc = sourceStabilityCircle(s11, s12, s21, s22);
  assert.ok(sc.radius > 0 && Number.isFinite(sc.cx));
  // Unilateral (S12 = 0): radius 0, centre at 1 / S22* outside the chart.
  const uni = loadStabilityCircle({ re: 0.3, im: 0 }, { re: 0, im: 0 }, { re: 3, im: 0 }, { re: 0.5, im: 0 });
  assert.equal(uni.radius, 0);
  close(uni.cx, 2, 1e-12, "unilateral centre");
  // |S22| = |Δ|: the circle degenerates into a line.
  const deg = loadStabilityCircle({ re: 0, im: 0 }, { re: 0.5, im: 0 }, { re: 1, im: 0 }, { re: 0.5, im: 0 });
  assert.equal(deg.radius, Infinity);
  assert.ok(Number.isNaN(deg.cx));
  // NF = NFmin: a point at Γopt; zero Rn: no circle; a larger NF grows the circle.
  const gopt = { re: 0.4, im: 0.3 };
  const n0 = noiseCircle(1.2, gopt, 0.2, 1.2);
  assert.equal(n0.radius, 0);
  close(n0.cx, gopt.re, 1e-12, "Γopt x");
  assert.equal(noiseCircle(1.2, gopt, 0, 3).radius, 0);
  assert.ok(noiseCircle(1.2, gopt, 0.2, 2).radius < noiseCircle(1.2, gopt, 0.2, 3).radius);
  assert.ok(noiseCircle(1.2, gopt, 0.2, 0.5).radius === 0, "below NFmin clamps to the point");
});

test("RF power: V_pk = sqrt(8·Z0·P_avail) and back", () => {
  close(dbmToPeakVoltage(-10, 50), 0.2, 1e-12, "-10 dBm into 50 Ω");
  close(dbmToPeakVoltage(0, 50), Math.sqrt(0.4), 1e-12, "0 dBm");
  close(dbmToPeakVoltage(0, 75), Math.sqrt(8 * 75 * 1e-3), 1e-12, "0 dBm, 75 Ω");
  close(peakVoltageToDbm(dbmToPeakVoltage(-23.5, 50), 50), -23.5, 1e-12, "round trip");
  // Half the open-circuit voltage reaches a matched load: dbm() of it is the available power.
  close(dbm(dbmToPeakVoltage(7, 50) / 2, 50), 7, 1e-12, "power in the matched load");
});

// ---------- specs ----------

function spSet(freq: Float64Array, cols: Record<string, { re: Float64Array; im?: Float64Array }>): ResultSet {
  const fam: Family = { label: "", value: null, x: freq, columns: new Map(Object.entries(cols)) };
  return { kind: "sp", x: { name: "Frequency", unit: "Hz", log: true }, familyName: null, families: [fam], variables: Object.keys(cols) };
}
const meas = (kind: string, extra: Partial<Measurement> = {}, analysis: Measurement["analysis"] = "sp"): Measurement => ({ id: kind, name: kind, analysis, kind, ...extra });

test("S-parameter specs: µ, Gmax, U, fmax, fT, worst return loss / VSWR and NFmin", () => {
  const freq = logSweep(1e9, 2e12, 61);
  const fet = fetSeries(freq);
  const nfmin = Float64Array.from(freq, (f) => 0.5 + f / 1e12);
  const set = spSet(freq, { s_1_1: fet.s11, s_1_2: fet.s12, s_2_1: fet.s21, s_2_2: fet.s22, nf: { re: nfmin.map((v) => v + 0.3) }, nfmin: { re: nfmin } });
  const ctx: EvalContext = { sets: [set], op: null, sources: {} };
  const ms = [
    meas("sp_mu"),
    meas("sp_gmax"),
    meas("sp_gmax", { id: "gmax10", at: 10e9 }),
    meas("sp_u", { at: 10e9 }),
    meas("sp_fmax"),
    meas("sp_ft"),
    meas("sp_rl", { signal: "s_1_1" }),
    meas("sp_rl", { id: "rl_at", signal: "s_2_2", at: 1e9 }),
    meas("sp_rl", { id: "rl_bad", signal: "s_2_1" }),
    meas("sp_vswr", { signal: "s_2_2", from: 1e9, to: 1e10 }),
    meas("sp_nfmin", { at: 1e11 }),
    meas("sp_u", { id: "u_none" }),
  ];
  const r = measureAll(ms, ctx);
  close(r.sp_ft.value, exactFt(), 2e-3, "sp_ft");
  close(r.sp_fmax.value, exactFmax(), 1e-3, "sp_fmax");
  // U = gm² / (4·Re(y11)·gds) at 10 GHz.
  const w = 2 * Math.PI * 10e9;
  close(r.sp_u.value, 10 * Math.log10(1e-4 / (4 * (w * 10e-15) ** 2 * 100 * 1e-3)), 1e-3, "sp_u");
  assert.ok(r.sp_mu.value !== null && Number.isFinite(r.sp_mu.value), "µ is measured");
  assert.ok(r.sp_gmax.value !== null && r.gmax10.value !== null && r.sp_gmax.value >= r.gmax10.value, "the peak is at least the value at 10 GHz");
  // Unilateral (S12 = 0): Gmax is the maximum unilateral gain |S21|² / ((1 − |S11|²)(1 − |S22|²)).
  const i10 = freq.findIndex((f) => f >= 10e9);
  const g = (c: { re: Float64Array; im: Float64Array }, i: number) => c.re[i] ** 2 + c.im[i] ** 2;
  const at10 = (k: number) => 10 * Math.log10(g(fet.s21, k) / ((1 - g(fet.s11, k)) * (1 - g(fet.s22, k))));
  close(measureAll([meas("sp_gmax", { at: freq[i10] })], ctx).sp_gmax.value, at10(i10), 1e-9, "unilateral Gmax");
  // Worst RL over the sweep is the lowest; at a frequency it is that point's RL; S21 is refused.
  const rls = Array.from(fet.s11.re, (re, i) => -20 * Math.log10(Math.hypot(re, fet.s11.im[i])));
  close(r.sp_rl.value, Math.min(...rls), 1e-9, "worst RL");
  close(r.rl_at.value, -20 * Math.log10(Math.hypot(fet.s22.re[0], fet.s22.im[0])), 1e-6, "RL at 1 GHz");
  assert.equal(r.rl_bad.value, null);
  assert.match(r.rl_bad.why!, /reflection/);
  const g22 = Math.hypot(fet.s22.re[0], fet.s22.im[0]);
  close(r.sp_vswr.value, (1 + g22) / (1 - g22), 1e-6, "VSWR (S22 is flat)");
  close(r.sp_nfmin.value, 0.6, 1e-3, "NFmin at 100 GHz");
  assert.match(r.u_none.why!, /frequency/);
  // A 1-port result cannot give 2-port figures, and says why.
  const one = measureAll([meas("sp_ft")], { sets: [spSet(freq, { s_1_1: fet.s11 })], op: null, sources: {} });
  assert.match(one.sp_ft.why!, /2-port/);
  for (const k of ["sp_mu", "sp_gmax", "sp_u", "sp_fmax", "sp_ft", "sp_rl", "sp_vswr", "sp_nfmin", "hb_power", "hb_imd3", "hb_oip3", "hb_iip3", "hb_iip3_v"]) assert.ok(kindOf(k), `${k} is a spec kind`);
});

test("harmonic-balance specs: tone power in dBm, IMD3 in dBc, OIP3 and IIP3 in dBm", () => {
  const freq = Float64Array.from([0, 9e6, 10e6, 11e6, 12e6]);
  const fam: Family = {
    label: "",
    value: null,
    x: freq,
    columns: new Map([
      ["v(out)", { re: Float64Array.from([0, 5e-4, 1, 1, 1e-3]), im: new Float64Array(5) }],
      ["v(in)", { re: Float64Array.from([0, 0, 0.1, 0.1, 0]), im: new Float64Array(5) }],
    ]),
  };
  const two: ResultSet = { kind: "hb", x: { name: "Frequency", unit: "Hz", log: false }, familyName: null, families: [fam], variables: ["v(out)", "v(in)"], tones: [10e6, 11e6] };
  // The input is driven by an RF port making −10 dBm available at each tone (50 Ω, matched: 0.1 V peak at IN).
  const port = { r: 50, tones: [{ freq: 10e6, dbm: -10 }, { freq: 11e6, dbm: -10 }] };
  const ctx: EvalContext = { sets: [two], op: null, sources: { p1: { p: "in", n: "0", port } } };
  const r = measureAll(
    [
      meas("hb_power", { signal: "out" }, "hb"),
      meas("hb_power", { id: "p12", signal: "out", at: 12e6 }, "hb"),
      meas("hb_imd3", { signal: "out" }, "hb"),
      meas("hb_oip3", { signal: "out" }, "hb"),
      meas("hb_iip3", { signal: "out", reference: "in" }, "hb"),
      meas("hb_iip3_v", { signal: "out", reference: "in" }, "hb"),
      meas("hb_power", { id: "p_missing", signal: "out", at: 5e6 }, "hb"),
    ],
    ctx,
  );
  close(r.hb_power.value, 10, 1e-9, "1 V peak into 50 Ω is +10 dBm");
  close(r.p12.value, dbm(1e-3, 50), 1e-9, "IM3 tone power");
  close(r.hb_imd3.value, -60, 1e-9, "IMD3");
  close(r.hb_oip3.value, 40, 1e-9, "OIP3 = 10 dBm + 60/2");
  // Matched, and one impedance on both sides: the voltage gain is the transducer gain here.
  close(r.hb_iip3.value, 20, 1e-9, "IIP3 = P_avs + 60/2 = OIP3 − 20 dB transducer gain");
  close(r.hb_iip3_v.value, 10, 1e-9, "IIP3 as voltage = −20 dBV + 60/2");
  assert.equal(r.p_missing.value, null);
  // One tone: IMD3 asks for the second one.
  const one = measureAll([meas("hb_imd3", { signal: "out" }, "hb")], { sets: [{ ...two, tones: [10e6] }], op: null, sources: {} });
  assert.match(one.hb_imd3.why!, /two-tone/);
});

test("viewer RF views: mixed-mode of a differential thru, Z/Y and passive views, and the summary rows", () => {
  const freq = logSweep(1e8, 1e10, 5);
  const z = () => ({ re: new Float64Array(freq.length), im: new Float64Array(freq.length) });
  const cols: Record<string, { re: Float64Array; im: Float64Array }> = {};
  for (let i = 1; i <= 4; i++) for (let j = 1; j <= 4; j++) cols[`s_${i}_${j}`] = z();
  // Ideal pair of lines: 1 -> 3 and 2 -> 4, with a small imbalance on the second line.
  cols.s_3_1.re.fill(1);
  cols.s_1_3.re.fill(1);
  cols.s_4_2.re.fill(0.9);
  cols.s_2_4.re.fill(0.9);
  const set = spSet(freq, cols);
  assert.deepEqual(spViews(set), ["s", "mixed", "z", "y", "passive"]);
  const mm = familyMixedMode(set.families[0])!;
  close(mm.get("sdd_2_1")!.re[0], 0.95, 1e-12, "Sdd21");
  close(mm.get("scc_2_1")!.re[0], 0.95, 1e-12, "Scc21");
  close(mm.get("scd_2_1")!.re[0], 0.05, 1e-12, "Scd21");
  close(mm.get("rf_cmrr")!.re[0], 20 * Math.log10(0.95 / 0.05), 1e-9, "CMRR");
  const mixed = deriveSpSet(set, "mixed");
  assert.ok(mixed.variables.includes("sdd_2_1") && mixed.variables.includes("rf_cmrr"));
  assert.ok(mixed.families[0].columns.has("s_1_1"), "the raw S columns stay for the summary");
  assert.ok(spSummary(set, 50, (v) => String(v)).some((r) => /CMRR/.test(r.name)));

  // A 2-port series inductor: Z view has Z11 = Z22, and the passive view L_eff = 1 nH.
  const L = 1e-9, z0 = 50;
  const s11 = z(), s21 = z();
  freq.forEach((f, i) => {
    const zi = 2 * Math.PI * f * L;
    const d = (2 * z0) ** 2 + zi ** 2;
    s11.re[i] = (zi * zi) / d;
    s11.im[i] = (zi * 2 * z0) / d;
    s21.re[i] = (4 * z0 * z0) / d;
    s21.im[i] = (-2 * z0 * zi) / d;
  });
  const ind = spSet(freq, { s_1_1: s11, s_1_2: s21, s_2_1: s21, s_2_2: s11 });
  const passive = deriveSpSet(ind, "passive", z0);
  passive.families[0].columns.get("rf_leff")!.re.forEach((l) => close(l, L, 1e-6, "L_eff view"));
  const yv = deriveSpSet(ind, "y", z0);
  // Y11 of a series inductor is 1 / (jωL).
  close(yv.families[0].columns.get("yim_1_1")!.re[0], -1 / (2 * Math.PI * freq[0] * L), 1e-6, "Im Y11");
  const rows = spSummary(ind, z0, (v, u) => `${v} ${u}`);
  assert.ok(rows.some((r) => r.name === "SRF" && /beyond/.test(r.value)), "no resonance in the sweep");
  assert.ok(rows.some((r) => r.name.startsWith("L_eff")));
});

// ---------- schematic primitives ----------

const projectOf = (cells: Cell[]): Project => ({ format: "latchworks.project/0", name: "rf", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells });
const blank = (name = "rf"): Cell => ({ id: `c_${name}`, name, parts: [], wires: [], sim: { ...defaultSim(), tran: false, op: true } });

/** Places a part and names the net on each of its pins with labels (ground with a ground symbol). */
function place(cell: Cell, env: Env, proto: Omit<Part, "id" | "name"> & { name?: string }, nets: Record<string, string>): { cell: Cell; part: Part } {
  const r = addPart(cell, proto as Omit<Part, "id">);
  let c = r.cell;
  for (const pin of partPins(r.part, env)) {
    const net = nets[pin.name];
    if (!net) continue;
    c = net === "0" ? addPart(c, { kind: "gnd", x: pin.x, y: pin.y, rot: 0, flip: false, name: "" }).cell : addPart(c, { kind: "label", name: net, x: pin.x, y: pin.y, rot: 0, flip: false }).cell;
  }
  return { cell: c, part: r.part };
}

const S2P = ["! 6 dB matched attenuator", "# GHZ S RI R 50", "1 0 0 0.5 0 0.5 0 0 0", "2 0 0 0.5 0 0.5 0 0 0", "4 0 0 0.5 0 0.5 0 0 0"].join("\n");
const S2P_ACTIVE = ["# GHZ S RI R 50", "1 0 0 2 0 0 0 0 0", "2 0 0 2 0 0 0 0 0"].join("\n");

test("sparam block: pins p1..pN, one deduplicated synthesized subcircuit, chip scope and checks", () => {
  // Symbol layout: 1 port left, 2 ports left/right, 5 ports 3 left + 2 right.
  assert.deepEqual(sparamLayout({ ports: 1 }).pins.map((p) => [p.name, Math.sign(p.x)]), [["p1", -1]]);
  assert.deepEqual(sparamLayout({ ports: 2 }).pins.map((p) => [p.name, Math.sign(p.x)]), [["p1", -1], ["p2", 1]]);
  assert.deepEqual(sparamLayout({ ports: 5 }).pins.map((p) => [p.name, Math.sign(p.x)]), [["p1", -1], ["p2", -1], ["p3", -1], ["p4", 1], ["p5", 1]]);

  let cell = blank();
  const env: Env = { pdk, project: projectOf([cell]) };
  const base = { rot: 0 as const, flip: false };
  cell = place(cell, env, { ...base, kind: "port", x: 0, y: 0, portNum: 1, z0: 50, wave: { type: "dc", v: 0 } }, { p: "in", n: "0" }).cell;
  cell = place(cell, env, { ...base, kind: "sparam", x: 200, y: 0, touchstone: S2P, touchstoneName: "att.s2p", ports: 2 }, { p1: "in", p2: "mid" }).cell;
  cell = place(cell, env, { ...base, kind: "sparam", x: 400, y: 0, touchstone: S2P, touchstoneName: "att.s2p", ports: 2 }, { p1: "mid", p2: "out" }).cell;
  cell = place(cell, env, { ...base, kind: "port", x: 600, y: 0, portNum: 2, z0: 50, wave: { type: "dc", v: 0 } }, { p: "out", n: "0" }).cell;
  cell = { ...cell, sim: { ...cell.sim, sp: { on: true, scale: "lin", points: 4, start: 1e9, stop: 4e9 } } };
  const e2: Env = { pdk, project: projectOf([cell]) };
  assert.deepEqual(runChecks(cell, e2).filter((i) => i.severity === "error").map((i) => i.title), []);
  const { circuit } = toCircuit(cell, e2);
  const blocks = circuit.instances.filter((i) => "block" in i && i.touchstone !== undefined);
  assert.equal(blocks.length, 2);
  assert.equal(circuit.rawSubckts?.length, 1, "identical files share one subcircuit");
  const nl = buildNetlist(circuit, pdk);
  const name = sparamModel({ touchstone: S2P, ports: 2 }).subcktName;
  assert.equal(nl.match(new RegExp(`^\\.subckt ${name} p1 p2`, "gm"))?.length, 1);
  assert.match(nl, new RegExp(`^XSP1 in mid ${name}$`, "m"));
  assert.match(nl, new RegExp(`^XSP2 mid out ${name}$`, "m"));
  // Not a layout: an on-chip block is a chip part to draw; off-chip it is the testbench.
  const scope = chipScope(circuit);
  assert.ok(scope.chip.some((p) => p.id === "SP1" && p.what === "S-parameter block") || scope.testbench.some((p) => p.id === "SP1"));
  const off = chipScope({ ...circuit, offChip: ["SP1", "SP2"] });
  assert.ok(off.testbench.some((p) => p.id === "SP1" && p.why === "marked off-chip"));

  // Diagnostics: no file, wrong port count, unreadable, non-passive.
  const sp = cell.parts.find((p) => p.kind === "sparam")!;
  const withPart = (patch: Partial<Part>) => ({ ...cell, parts: cell.parts.map((p) => (p.id === sp.id ? { ...p, ...patch } : p)) });
  const titles = (c: Cell) => runChecks(c, { pdk, project: projectOf([c]) }).map((i) => `${i.severity}: ${i.title}`);
  assert.ok(titles(withPart({ touchstone: undefined })).some((t) => /error: SP1: No Touchstone file/.test(t)));
  assert.ok(titles(withPart({ ports: 3 })).some((t) => /error: SP1: The file has 2 ports but the block shows 3/.test(t)));
  assert.ok(titles(withPart({ touchstone: "# GHZ S RI R 50\n1 x y" })).some((t) => /error: SP1: The Touchstone file could not be read/.test(t)));
  assert.ok(titles(withPart({ touchstone: S2P_ACTIVE })).some((t) => /warning: SP1: the S-parameters are not passive/.test(t)));
  assert.throws(() => toCircuit(withPart({ touchstone: undefined }), e2), /SP1: No Touchstone file/);
});

test("mutual coupling: K-element between two inductors, at the top and inside a block, with checks", () => {
  let cell = blank();
  const env: Env = { pdk, project: projectOf([cell]) };
  const base = { rot: 0 as const, flip: false };
  cell = place(cell, env, { ...base, kind: "vsource", x: 0, y: 0, wave: { type: "dc", v: 0 }, ac: { mag: 1, phase: 0 } }, { p: "a", n: "0" }).cell;
  cell = place(cell, env, { ...base, kind: "ind", x: 100, y: 0, value: 1e-9 }, { p: "a", n: "0" }).cell;
  cell = place(cell, env, { ...base, kind: "ind", x: 200, y: 0, value: 2e-9 }, { p: "b", n: "0" }).cell;
  cell = place(cell, env, { ...base, kind: "res", x: 300, y: 0, value: 50 }, { p: "b", n: "0" }).cell;
  const k = place(cell, env, { ...base, kind: "mutual", x: 150, y: 100, l1: "L1", l2: "L2", k: 0.8 }, {});
  cell = k.cell;
  assert.equal(k.part.name, "K1");
  assert.deepEqual(partPins(k.part, env), [], "a coupling has no pins");
  const e2: Env = { pdk, project: projectOf([cell]) };
  assert.deepEqual(runChecks(cell, e2).filter((i) => i.severity === "error").map((i) => i.title), []);
  const { circuit } = toCircuit(cell, e2);
  assert.deepEqual(circuit.couplings, [{ id: "K1", l1: "L1", l2: "L2", k: 0.8 }]);
  assert.match(buildNetlist(circuit, pdk), /^KK1 LL1 LL2 0\.8$/m);

  const withK = (patch: Partial<Part>) => ({ ...cell, parts: cell.parts.map((p) => (p.id === k.part.id ? { ...p, ...patch } : p)) });
  const errs = (c: Cell) => runChecks(c, { pdk, project: projectOf([c]) }).filter((i) => i.severity === "error").map((i) => i.title);
  assert.ok(errs(withK({ k: 1.5 })).some((t) => /k = 1\.5 is outside/.test(t)));
  assert.ok(errs(withK({ l2: "L9" })).some((t) => /L9, which is not an inductor/.test(t)));
  assert.ok(errs(withK({ l2: "L1" })).some((t) => /couples L1 to itself/.test(t)));
  assert.ok(errs(withK({ l1: "" })).some((t) => /does not name both/.test(t)));

  // Inside a block: the subcircuit carries the coupling.
  const child: Cell = { ...cell, id: "c_xfmr", name: "xfmr", parts: [...cell.parts.filter((p) => p.kind !== "vsource" && p.kind !== "res")] };
  const childWithPins = place(place(child, env, { ...base, kind: "pin", x: 100, y: -200, dir: "inout", name: "a" }, {}).cell, env, { ...base, kind: "pin", x: 200, y: -200, dir: "inout", name: "b" }, {}).cell;
  let top = blank("top");
  const projEnv: Env = { pdk, project: projectOf([childWithPins, top]) };
  top = place(top, projEnv, { ...base, kind: "block", x: 0, y: 0, cell: childWithPins.id }, { a: "x", b: "y" }).cell;
  top = place(top, projEnv, { ...base, kind: "vsource", x: -200, y: 0, wave: { type: "dc", v: 0 } }, { p: "x", n: "0" }).cell;
  const topEnv: Env = { pdk, project: projectOf([childWithPins, top]) };
  const tc = toCircuit(top, topEnv).circuit;
  assert.deepEqual(tc.subcircuits?.[0].couplings, [{ id: "K1", l1: "L1", l2: "L2", k: 0.8 }]);
  assert.match(buildNetlist(tc, pdk), /^\.subckt cell_xfmr[\s\S]*^KK1 LL1 LL2 0\.8$[\s\S]*^\.ends cell_xfmr$/m);
});

test("RF port in dBm with a second tone: Thevenin peak voltage, series two-tone source, Xyce port with its stimulus", () => {
  let cell = blank();
  const env: Env = { pdk, project: projectOf([cell]) };
  const base = { rot: 0 as const, flip: false };
  cell = place(cell, env, { ...base, kind: "port", x: 0, y: 0, portNum: 1, z0: 50, wave: { type: "dc", v: 0 }, ac: { mag: 1, phase: 0 }, powerDbm: -10, freq: 1e9, power2Dbm: -16, freq2: 1.001e9 }, { p: "in", n: "0" }).cell;
  cell = place(cell, env, { ...base, kind: "res", x: 100, y: 0, value: 50 }, { p: "in", n: "out" }).cell;
  cell = place(cell, env, { ...base, kind: "port", x: 200, y: 0, portNum: 2, z0: 50, wave: { type: "dc", v: 0 } }, { p: "out", n: "0" }).cell;
  cell = { ...cell, sim: { ...cell.sim, tran: true, stop: 20e-9, step: 1e-12, sp: { on: true, scale: "lin", points: 3, start: 1e8, stop: 1e9 } } };
  const e2: Env = { pdk, project: projectOf([cell]) };
  assert.deepEqual(runChecks(cell, e2).filter((i) => i.severity === "error").map((i) => i.title), []);
  const { circuit } = toCircuit(cell, e2);
  const port = circuit.instances.find((i) => "port" in i && i.id === "P1");
  assert.ok(port && "port" in port);
  // V_pk = sqrt(8 · Z0 · P_avail): -10 dBm into 50 Ω is 0.2 V open circuit, -16 dBm about 0.1 V.
  close(port.sine!.amplitude, Math.sqrt(8 * 50 * 1e-4), 1e-12, "tone 1 V_pk");
  close(port.tone2!.amplitude, Math.sqrt(8 * 50 * Math.pow(10, (-16 - 30) / 10)), 1e-12, "tone 2 V_pk");
  const nl = buildNetlist(circuit, pdk);
  assert.match(nl, /^VP1 in _rf2_p1 dc 0 ac 1 0 portnum 1 z0 50 sin\(0 0\.2 1000000000 0 0 0\)$/m);
  assert.match(nl, /^VP1_tone2 _rf2_p1 0 dc 0 sin\(0 0\.100237 1001000000 0 0 0\)$/m);
  assert.match(nl, /^VP2 out 0 dc 0 portnum 2 z0 50$/m);
  assert.match(nl, /^\.sp lin 3 /m);
  // Xyce: a P port that keeps its sine, the second tone a plain source, the transient replaced by .hb.
  const x = adaptForXyce(nl, { hb: { tones: [1e9, 1.001e9] } });
  assert.match(x.netlist, /^PP1 in _rf2_p1 port=1 z0=50 sin\(0 0\.2 1000000000 0 0 0\)$/m);
  assert.match(x.netlist, /^VP1_tone2 _rf2_p1 0 dc 0 sin\(0 0\.100237 1001000000 0 0 0\)$/m);
  assert.match(x.netlist, /^PP2 out 0 port=2 z0=50$/m);
  assert.match(x.netlist, /^\.hb 1000000000 1001000000$/m);
  // A biased port keeps its bias on the Xyce port.
  assert.match(adaptForXyce("* b\nVP1 a 0 dc 0.9 portnum 1 z0 50\n.end").netlist, /^PP1 a 0 dc 0\.9 port=1 z0=50$/m);

  // Checks: power without a frequency, a second tone alone, equal tones.
  const p1 = cell.parts.find((p) => p.name === "P1")!;
  const withP = (patch: Partial<Part>) => ({ ...cell, parts: cell.parts.map((p) => (p.id === p1.id ? { ...p, ...patch } : p)) });
  const errs = (c: Cell) => runChecks(c, { pdk, project: projectOf([c]) }).filter((i) => i.severity === "error").map((i) => i.title);
  assert.ok(errs(withP({ freq: undefined })).some((t) => /RF power but no frequency/.test(t)));
  assert.ok(errs(withP({ powerDbm: undefined })).some((t) => /second tone but no first/.test(t)));
  assert.ok(errs(withP({ freq2: 1e9 })).some((t) => /both tones are at/.test(t)));
});

test("agents place Touchstone blocks and couplings; the SVG draws them", () => {
  let cell = blank();
  const base = { rot: 0 as const, flip: false };
  const env: Env = { pdk, project: projectOf([cell]) };
  cell = place(cell, env, { ...base, kind: "ind", x: 0, y: 0, value: 1e-9 }, { p: "a", n: "0" }).cell;
  cell = place(cell, env, { ...base, kind: "ind", x: 100, y: 0, value: 1e-9 }, { p: "b", n: "0" }).cell;
  const r = patchSchematic(cell, [
    { op: "add_part", kind: "sparam", name: "PKG", props: { touchstone: S2P, touchstoneName: "pkg.s2p", offChip: true }, connections: { p1: "a", p2: "b" } },
    { op: "add_part", kind: "mutual", props: { l1: "L1", l2: "L2", k: "0.6" } },
    { op: "set_params", name: "K1", params: { k: -0.4 } },
  ], { pdk, project: projectOf([cell]) });
  assert.deepEqual(r.errors, []);
  const out = r.cell;
  const pkg = out.parts.find((p) => p.name === "PKG")!;
  assert.equal(pkg.kind, "sparam");
  assert.equal(pkg.ports, 2, "port count from the file name");
  assert.equal(pkg.offChip, true);
  const k1 = out.parts.find((p) => p.kind === "mutual")!;
  assert.deepEqual([k1.l1, k1.l2, k1.k], ["L1", "L2", -0.4]);
  const svg = renderSchematicSvg(out, { pdk, project: projectOf([out]) });
  assert.match(svg, /pkg\.s2p/);
  assert.match(svg, /k=-0\.4 \(L1, L2\)/);
});

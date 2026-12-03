// Two-tone intercepts from harmonic balance referred to the right quantity: IIP3 in dBm to the
// power the source makes available (not the input node's voltage), OIP3 to the power delivered
// into the actual load, and IIP3 in dBV to a node voltage. Synthetic spectra with closed forms.

import assert from "node:assert/strict";
import { test } from "node:test";
import { dbm, dbv, deliveredPowerW, hbIip3, hbImd3, hbIncidentPowerW, hbOip3, hbTransducerGain, wattsToDbm, type HbComplex, type HbSignal } from "../core/harmonic-balance.ts";
import { peakVoltageToDbm } from "../core/rf.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { contextOf, measureAll, planMatrix, sourcesOf, type EvalContext } from "../app/src/model/specs.ts";
import type { Family, ResultSet } from "../app/src/model/results.ts";
import type { PlotData } from "../app/src/bridge.ts";
import type { Measurement, SimSettings } from "../core/model/types.ts";
import { drawCell } from "./rf-cells.ts";

const close = (a: number | null | undefined, b: number, tol = 1e-9, what = "") => {
  assert.ok(a !== null && a !== undefined && Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`);
};

const F1 = 1.0e9;
const F2 = 1.001e9;
const FL = 2 * F1 - F2;
const FH = 2 * F2 - F1;

/**
 * Output spectrum of a memoryless cubic stage v_out = −R_L·(g1·v + g3·v³) driven at its input by
 * two equal tones of peak amplitude `a` (volts at the input node), in the small-signal limit:
 * fundamental R_L·g1·a, IM3 R_L·(3/4)·g3·a³. The input-voltage intercept is a_IP3² = (4/3)·g1/g3.
 */
function cubicStage(a: number, g1: number, g3: number, rl: number): HbSignal {
  const fund = rl * g1 * a;
  const im3 = rl * 0.75 * g3 * a ** 3;
  return { freq: [0, FL, F1, F2, FH], re: [0, -im3, -fund, -fund, -im3], im: [0, 0, 0, 0, 0] };
}
const tones = (a: number): HbSignal => ({ freq: [0, F1, F2], re: [0, a, a], im: [0, 0, 0] });

const G1 = 20e-3;
const G3 = 4e-3;
const A_IP3 = Math.sqrt((4 / 3) * (G1 / G3)); // gate-voltage intercept, V peak

test("IIP3 of an open MOSFET gate driven from 50 Ω is referred to the available power, not the gate voltage (+6 dB before)", () => {
  const rs = 50;
  const pavs = -30; // dBm per tone
  const vs = Math.sqrt(8 * rs * 10 ** ((pavs - 30) / 10)); // open-circuit EMF, V peak
  // An open gate takes the whole EMF: V_gate = Vs, twice the matched Vs / 2.
  const out = cubicStage(vs, G1, G3, 50);
  const exact = wattsToDbm((A_IP3 * A_IP3) / (8 * rs)); // the available power that puts A_IP3 on the gate
  close(hbIip3(out, F1, F2, { availableDbm: pavs }), exact, 1e-9, "power-referred IIP3");
  close(hbIip3(out, F1, F2, { availableDbm: [pavs, pavs] }), exact, 1e-9, "per-tone powers");
  // The old figure, OIP3 (dBm into 50 Ω) minus the voltage gain from the gate, read 6.02 dB high.
  const voltageGain = dbv(G1 * 50 * vs) - dbv(vs);
  const old = hbIip3(out, F1, F2, { gainDb: voltageGain, zLoad: 50 })!;
  close(old - exact, 10 * Math.log10(4), 1e-9, "the voltage-gain error");
  // And it is OIP3 minus the transducer gain P_out / P_avs.
  const gt = hbTransducerGain(out, F1, 50, pavs)!;
  close(hbIip3(out, F1, F2, { gainDb: gt, zLoad: 50 }), exact, 1e-9, "OIP3 − G_T");
  // Voltage-referred: the gate-voltage intercept in dBV, a different unit and quantity.
  close(hbIip3(out, F1, F2, { voltage: tones(vs) }), dbv(A_IP3), 1e-9, "dBV IIP3");
  close(hbOip3(out, F1, F2), dbv(G1 * 50 * A_IP3), 1e-9, "dBV OIP3 = gain · A_IP3");
});

test("unequal port impedances: IIP3 does not depend on Z_in or Z_out, OIP3 is the power into the real load", () => {
  const rsrc = 200;
  const rl = 25;
  const pavs = -25;
  const vs = Math.sqrt(8 * rsrc * 10 ** ((pavs - 30) / 10));
  const vin = vs / 2; // matched input: R_in = R_s = 200 Ω
  const out = cubicStage(vin, G1, G3, rl);
  const exact = wattsToDbm((A_IP3 * A_IP3) / (2 * rsrc)); // the input power at which V_in = A_IP3 (|Vs| = 2·A_IP3)
  close(hbIip3(out, F1, F2, { availableDbm: pavs }), exact, 1e-9, "IIP3");
  const oip3 = hbOip3(out, F1, F2, rl)!;
  close(oip3, wattsToDbm(deliveredPowerW(G1 * rl * A_IP3, rl)), 1e-9, "OIP3 into 25 Ω");
  close(oip3 - hbTransducerGain(out, F1, rl, pavs)!, exact, 1e-9, "IIP3 = OIP3 − G_T");
  // The old figure with one Z0 for both sides (the load's, 25 Ω) and the voltage gain misreads the
  // power gain by 10·log10(R_in / R_out) = 9.03 dB.
  const oneZ0 = hbIip3(out, F1, F2, { gainDb: dbv(G1 * rl * vin) - dbv(vin), zLoad: rl })!;
  close(oneZ0 - exact, 10 * Math.log10(rsrc / rl), 1e-9, "single-Z0 error");
  assert.ok(Math.abs(oneZ0 - exact) > 5);
});

test("reactive mismatch: the incident power wave is the available power, the terminal voltage is not", () => {
  const zs: HbComplex = { re: 50, im: 30 };
  const zin: HbComplex = { re: 10, im: -80 };
  const vs: HbComplex = { re: 0.12, im: -0.05 };
  const div = (a: HbComplex, b: HbComplex): HbComplex => {
    const d = b.re * b.re + b.im * b.im;
    return { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d };
  };
  const mul = (a: HbComplex, b: HbComplex): HbComplex => ({ re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re });
  const i = div(vs, { re: zs.re + zin.re, im: zs.im + zin.im });
  const v = mul(zin, i);
  const sig = (c: HbComplex): HbSignal => ({ freq: [0, F1], re: [0, c.re], im: [0, c.im] });
  const pavs = (vs.re ** 2 + vs.im ** 2) / (8 * zs.re);
  close(hbIncidentPowerW(sig(v), sig(i), zs, F1), pavs, 1e-15, "|a|²/2 = |Vs|²/(8·Rs)");
  close(wattsToDbm(hbIncidentPowerW(sig(v), sig(i), zs, F1)!), peakVoltageToDbm(Math.hypot(vs.re, vs.im), zs.re), 1e-9, "in dBm");
  // Matched (Zin = Zs*): delivered = available.
  const im = div(vs, { re: 2 * zs.re, im: 0 });
  const vm = mul({ re: zs.re, im: -zs.im }, im);
  close(hbIncidentPowerW(sig(vm), sig(im), zs, F1), pavs, 1e-15, "conjugate match");
  close(deliveredPowerW(Math.hypot(vm.re, vm.im), { re: zs.re, im: -zs.im }), pavs, 1e-15, "delivered at conjugate match");
  // The node voltage read as power into Re(Zs) is something else entirely.
  assert.ok(Math.abs(wattsToDbm((v.re ** 2 + v.im ** 2) / (2 * zs.re)) - wattsToDbm(pavs)) > 3);
  assert.equal(hbIncidentPowerW(sig(v), { freq: [0], re: [0], im: [0] }, zs, F1), null);
  // Power into a complex load: ½|V|²·R/|Z|².
  close(deliveredPowerW(2, { re: 30, im: 40 }), (0.5 * 4 * 30) / 2500, 1e-15, "complex load");
  close(dbm(1, 50), 10, 1e-12, "1 V peak into 50 Ω is +10 dBm (peak, not RMS)");
});

test("IMD3 picks the product at |2·f_lo − f_hi| when it falls below zero, and never one on a fundamental", () => {
  const s: HbSignal = { freq: [0, 5e6, 10e6, 25e6, 40e6], re: [0, 1e-3, 1, 1, 2e-3], im: [0, 0, 0, 0, 0] };
  const r = hbImd3(s, 10e6, 25e6)!;
  close(r.fLow, 5e6, 0, "|2·10 − 25| MHz");
  close(r.im3Low, 1e-3, 0, "low product");
  close(r.dbc, dbv(2e-3), 1e-9, "worst (upper)");
  // f_hi = 3·f_lo: |2·f_lo − f_hi| is f_lo itself.
  const t: HbSignal = { freq: [0, 10e6, 30e6, 50e6], re: [0, 1, 1, 1e-3], im: [0, 0, 0, 0] };
  const u = hbImd3(t, 10e6, 30e6)!;
  assert.equal(u.im3Low, null);
  close(u.im3High, 1e-3, 0, "upper only");
  // Unequal tones: the power mean of the two, in and out alike.
  const out: HbSignal = { freq: [FL, F1, F2, FH], re: [1e-3, 1, 0.5, 1e-3], im: [0, 0, 0, 0] };
  const mean = Math.sqrt((1 + 0.25) / 2);
  close(hbImd3(out, F1, F2)!.dbc, dbv(1e-3) - dbv(mean), 1e-9, "dBc against the power mean");
  const pin = 10 * Math.log10((10 ** (-2) + 10 ** (-2.6)) / 2);
  close(hbIip3(out, F1, F2, { availableDbm: [-20, -26] }), pin - (dbv(1e-3) - dbv(mean)) / 2, 1e-9, "unequal input tones");
});

// ---------- the spec path: RF ports in the drawing ----------

const pdk = loadPdk("sky130");
const hbSim: SimSettings = { tran: false, stop: 1e-6, step: 1e-9, op: false, engine: "xyce", hb: { on: true, f1: F1, f2: F2, harmonics: 3 } };

function hbResult(cols: Record<string, HbSignal>, value: number | null = null): ResultSet {
  const freq = cols[Object.keys(cols)[0]].freq;
  const fam: Family = {
    label: "",
    value,
    x: Float64Array.from(freq),
    columns: new Map(Object.entries(cols).map(([k, s]) => [k, { re: Float64Array.from(s.re), im: Float64Array.from(s.im) }])),
  };
  return { kind: "hb", x: { name: "Frequency", unit: "Hz", log: false }, familyName: null, families: [fam], variables: Object.keys(cols), tones: [F1, F2] };
}
const meas = (kind: string, extra: Partial<Measurement> = {}): Measurement => ({ id: extra.id ?? kind, name: kind, analysis: "hb", kind, ...extra });
const onFreqs = (s: HbSignal, freqs: number[]): HbSignal => ({
  freq: freqs,
  re: freqs.map((f) => { const i = Array.from(s.freq).indexOf(f); return i < 0 ? 0 : s.re[i]; }),
  im: freqs.map(() => 0),
});

test("specs: hb_iip3 reads the driving port's available power, OIP3 and tone power the load port's Z0", () => {
  const pavs = -30;
  const { cell, env } = drawCell(pdk, "lna", hbSim, [
    { proto: { kind: "port", name: "P1", portNum: 1, z0: 50, wave: { type: "dc", v: 0.8 }, powerDbm: pavs, freq: F1, power2Dbm: pavs, freq2: F2 }, nets: { p: "g", n: "0" } },
    { proto: { kind: "port", name: "P2", portNum: 2, z0: 25, wave: { type: "dc", v: 0 } }, nets: { p: "out", n: "0" } },
  ]);
  const sources = sourcesOf(cell, env);
  // The ports' tones round-trip from settings through the EMF the netlist draws.
  assert.equal(sources.p1.p, "g");
  close(sources.p1.port!.tones[0].dbm, pavs, 1e-9, "tone 1");
  close(sources.p1.port!.tones[1].dbm, pavs, 1e-9, "tone 2");
  assert.equal(sources.p2.port!.r, 25);
  assert.deepEqual(sources.p2.port!.tones, []);

  const vs = Math.sqrt(8 * 50 * 10 ** ((pavs - 30) / 10));
  const freqs = [0, FL, F1, F2, FH];
  const out = cubicStage(vs, G1, G3, 25); // open gate: V(g) = Vs
  const ctx: EvalContext = { sets: [hbResult({ "v(out)": out, "v(g)": onFreqs(tones(vs), freqs), "v(x)": onFreqs(tones(vs), freqs) })], op: null, sources };
  const r = measureAll(
    [
      meas("hb_iip3", { signal: "out", reference: "g" }),
      meas("hb_iip3", { id: "by_port", signal: "out", reference: "P1" }),
      meas("hb_iip3_v", { signal: "out", reference: "g" }),
      meas("hb_iip3", { id: "no_port", signal: "out", reference: "x" }),
      meas("hb_oip3", { signal: "out" }),
      meas("hb_power", { signal: "out" }),
      meas("hb_power", { id: "p_g", signal: "g" }),
    ],
    ctx,
  );
  const exact = wattsToDbm((A_IP3 * A_IP3) / (8 * 50));
  close(r.hb_iip3.value, exact, 1e-9, "spec IIP3 (dBm, available power)");
  close(r.by_port.value, exact, 1e-9, "reference by port name");
  close(r.hb_iip3_v.value, dbv(A_IP3), 1e-9, "spec IIP3 (dBV)");
  assert.equal(r.no_port.value, null);
  assert.match(r.no_port.why!, /not driven by one.*IIP3 as voltage/);
  close(r.hb_oip3.value, hbOip3(out, F1, F2, 25)!, 1e-12, "OIP3 into the 25 Ω load port");
  close(r.hb_power.value, dbm(G1 * 25 * vs, 25), 1e-12, "tone power into 25 Ω");
  // The gate's own tone, read into its port's 50 Ω.
  close(r.p_g.value, dbm(vs, 50), 1e-12, "power into the source port");
  close(r.hb_oip3.value! - (r.hb_power.value! - pavs), r.hb_iip3.value!, 1e-9, "IIP3 = OIP3 − G_T on the spec path");

  // A port that drives only f1: IIP3 says to set its second tone.
  const one = drawCell(pdk, "one", hbSim, [{ proto: { kind: "port", name: "P1", portNum: 1, z0: 50, wave: { type: "dc", v: 0 }, powerDbm: pavs, freq: F1 }, nets: { p: "g", n: "0" } }]);
  const r1 = measureAll([meas("hb_iip3", { signal: "out", reference: "g" })], { ...ctx, sources: sourcesOf(one.cell, one.env) });
  assert.equal(r1.hb_iip3.value, null);
  assert.match(r1.hb_iip3.why!, /does not drive both tones/);
});

test("specs: a port with a series reactance loads the output with R + jX(f)", () => {
  const { cell, env } = drawCell(pdk, "react", hbSim, [
    { proto: { kind: "port", name: "P2", portNum: 2, z0: 40, x0: 30, freq: 2e9, wave: { type: "dc", v: 0 } }, nets: { p: "out", n: "0" } },
  ]);
  const sources = sourcesOf(cell, env);
  const out: HbSignal = { freq: [0, F1], re: [0, 0.5], im: [0, 0] };
  const ctx: EvalContext = { sets: [hbResult({ "v(out)": out })], op: null, sources };
  const r = measureAll([meas("hb_power", { signal: "out" })], ctx);
  // An inductor of 30 Ω at 2 GHz is 15 Ω at 1 GHz.
  close(r.hb_power.value, dbm(0.5, { re: 40, im: 30 * (F1 / 2e9) }), 1e-12, "power into 40 + j15 Ω");
});

test("specs: a power sweep refers IIP3 to the swept power of each run", () => {
  const sweep = { on: true, target: "P1.powerDbm", start: -40, stop: -20, count: 3, scale: "lin" as const };
  const { cell, env } = drawCell(pdk, "sw", { ...hbSim, sweep }, [
    { proto: { kind: "port", name: "P1", portNum: 1, z0: 50, wave: { type: "dc", v: 0 }, powerDbm: -30, freq: F1, power2Dbm: -30, freq2: F2 }, nets: { p: "g", n: "0" } },
  ]);
  // In one context with the families: the first family's value is the power of tone 1.
  const sources = sourcesOf(cell, env);
  const ctx0 = contextOf([] as PlotData[], cell.sim, sources);
  assert.equal(ctx0.powerSweepPort, "P1");
  const vs = (p: number) => Math.sqrt(8 * 50 * 10 ** ((p - 30) / 10));
  const out = cubicStage(vs(-40), G1, G3, 50);
  const ctx: EvalContext = { ...ctx0, sets: [hbResult({ "v(out)": out }, -40)] };
  const got = measureAll([meas("hb_iip3", { signal: "out", reference: "g" })], ctx).hb_iip3.value!;
  // Tone 1 at −40 dBm (swept), tone 2 still at −30 dBm: the power mean of the two.
  const pin = 10 * Math.log10((10 ** -4 + 10 ** -3) / 2);
  close(got, pin - hbImd3(out, F1, F2)!.dbc / 2, 1e-9, "swept tone");
  // The spec matrix: every run carries its own stepped port power.
  const runs = planMatrix({ ...cell, specs: { measurements: [meas("hb_iip3", { signal: "out", reference: "g" })], matrix: { corners: [pdk.simulator.ngspice.defaultCorner], sweep: true } } }, env);
  const powers = runs.map((r) => r.sources.p1.port!.tones[0].dbm);
  assert.equal(powers.length, 3);
  powers.forEach((p, i) => close(p, [-40, -30, -20][i], 1e-9, `run ${i}`));
});

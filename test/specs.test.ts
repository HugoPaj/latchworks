// Saved measurements and specs without a simulator: every kind of measurement against
// waveforms whose answers are known exactly, then the run matrix, the pass/fail summary,
// the verdict line, the exports and the saved-results file.

import assert from "node:assert/strict";
import { test } from "node:test";
import { evalExpr } from "../core/expr.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { distribution, histogram } from "../core/specmath.ts";
import type { PlotData } from "../app/src/bridge.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { fromFiles, toFiles } from "../app/src/model/files.ts";
import {
  contextOf,
  describe,
  exprName,
  fingerprint,
  finishRun,
  formatValue,
  fromViewer,
  KINDS,
  limitsText,
  loadResults,
  matrixSize,
  measureAll,
  noiseCurve,
  passes,
  pendingRun,
  planMatrix,
  resolveMatrix,
  saveResults,
  suggestName,
  summarise,
  toCsv,
  toHtml,
  unitOf,
  type MatrixRun,
  type RunResult,
} from "../app/src/model/specs.ts";
import type { Env } from "../core/model/symbols.ts";
import type { Cell, Measurement, Project, SimSettings } from "../core/model/types.ts";

const close = (a: number | null | undefined, b: number, rel = 1e-9) =>
  assert.ok(a !== null && a !== undefined && Math.abs(a - b) <= rel * Math.max(1e-300, Math.abs(b)) + 1e-15 * (b === 0 ? 1 : 0), `${a} is not ${b} (within ${rel})`);

/** Samples straight lines through the given points on a shared grid. */
function line(grid: number[], points: [number, number][]): number[] {
  return grid.map((t) => {
    for (let i = 1; i < points.length; i++) {
      const [t0, y0] = points[i - 1];
      const [t1, y1] = points[i];
      if (t <= t1) return y0 + ((y1 - y0) * (t - t0)) / (t1 - t0);
    }
    return points[points.length - 1][1];
  });
}

const grid = Array.from({ length: 161 }, (_, i) => i / 10);
// Two trapezoid pulses, 8 s apart, with 1 s edges.
const A: [number, number][] = [[0, 0], [1, 0], [2, 1], [5, 1], [6, 0], [9, 0], [10, 1], [13, 1], [14, 0], [16, 0]];
// The same, inverted and half a second late.
const Y: [number, number][] = [[0, 1], [1.5, 1], [2.5, 0], [5.5, 0], [6.5, 1], [9.5, 1], [10.5, 0], [13.5, 0], [14.5, 1], [16, 1]];
// A step that overshoots by 20 %, dips to 0.95 and then rests at 1.
const S: [number, number][] = [[0, 0], [1, 0], [2, 1.2], [3, 0.95], [4, 1], [16, 1]];
const a = line(grid, A);

const tran: PlotData = {
  name: "Transient Analysis",
  vars: ["time", "v(a)", "v(y)", "v(s)", "v(vdd)", "v(rail)", "i(vsupply_core)", "i(vload)", "v(ys)"].map((name) => ({ name, type: "x" })),
  data: [grid, a, line(grid, Y), line(grid, S), grid.map(() => 2), a.map((v) => 2 + v), a.map((v) => -1e-3 * v), a.map((v) => -1e-3 * v), line(grid, Y).map((v) => 0.36 * v)].map((c) => Float64Array.from(c)),
};
const op: PlotData = {
  name: "Operating Point",
  vars: ["v(out)", "v(vdd)", "i(vsupply_core)"].map((name) => ({ name, type: "x" })),
  data: [[0.9], [1.8], [-2e-6]].map((c) => Float64Array.from(c)),
};
const sweep = Array.from({ length: 11 }, (_, i) => i / 10);
const dc: PlotData = {
  name: "DC transfer characteristic",
  vars: ["v-sweep", "v(out)"].map((name) => ({ name, type: "x" })),
  data: [sweep, sweep.map((x) => 1 - x)].map((c) => Float64Array.from(c)),
};
// One pole: 100 / (1 + j f / 1 kHz).
const freq = Array.from({ length: 8 * 50 + 1 }, (_, i) => 10 ** (i / 50));
const ac: PlotData = {
  name: "AC Analysis",
  vars: ["frequency", "v(out)"].map((name) => ({ name, type: "x" })),
  data: [freq, freq.map((f) => 100 / (1 + (f / 1e3) ** 2))].map((c) => Float64Array.from(c)),
  imag: [freq.map(() => 0), freq.map((f) => (-100 * (f / 1e3)) / (1 + (f / 1e3) ** 2))],
};
const nf = Array.from({ length: 6 * 20 + 1 }, (_, i) => 10 ** (i / 20));
const noise: PlotData = {
  name: "Noise Spectral Density Curves",
  vars: ["frequency", "onoise_spectrum", "inoise_spectrum"].map((name) => ({ name, type: "x" })),
  data: [nf, nf.map(() => 1e-6), nf.map((f) => 1e-6 / Math.sqrt(f))].map((c) => Float64Array.from(c)),
};

const sim: SimSettings = { tran: true, stop: 16, step: 0.1, op: true };
const sources = { supply_core: { p: "vdd", n: "0" }, load: { p: "rail", n: "0" } };
const ctx = contextOf([tran, op, dc, ac, noise], sim, sources);

let next = 0;
const m = (analysis: Measurement["analysis"], kind: string, rest: Partial<Measurement> = {}): Measurement => ({ id: `m${next++}`, name: rest.name ?? `${kind}${next}`, analysis, kind, ...rest });
const value = (x: Measurement) => measureAll([x], ctx)[x.id];

test("transient measurements give the exact figures of a known waveform", () => {
  close(value(m("tran", "min", { signal: "a" })).value, 0);
  close(value(m("tran", "max", { signal: "a" })).value, 1);
  close(value(m("tran", "pkpk", { signal: "rail" })).value, 1);
  // Two pulses of area 4 over 16 s.
  close(value(m("tran", "mean", { signal: "a" })).value, 0.5);
  close(value(m("tran", "rms", { signal: "a" })).value, Math.sqrt((6 + 4 / 3) / 16));
  close(value(m("tran", "mean", { signal: "a", from: 2, to: 5 })).value, 1);
  close(value(m("tran", "period", { signal: "a" })).value, 8);
  close(value(m("tran", "freq", { signal: "a" })).value, 0.125);
  close(value(m("tran", "duty", { signal: "a" })).value, 50);
  close(value(m("tran", "rise", { signal: "a" })).value, 0.8);
  close(value(m("tran", "fall", { signal: "a" })).value, 0.8);
  close(value(m("tran", "value", { signal: "a", at: 1.25 })).value, 0.25);
  close(value(m("tran", "slew", { signal: "a", edge: "rise" })).value, 1);
  close(value(m("tran", "slew", { signal: "s" })).value, 1.2);
});

test("crossings and delays honour the edge, the occurrence and the window", () => {
  close(value(m("tran", "cross", { signal: "a", at: 0.25, edge: "rise" })).value, 1.25);
  close(value(m("tran", "cross", { signal: "a", at: 0.25, edge: "rise", nth: 2 })).value, 9.25);
  close(value(m("tran", "cross", { signal: "a", at: 0.25, edge: "fall" })).value, 5.75);
  close(value(m("tran", "cross", { signal: "a", at: 0.25, edge: "either", nth: 2 })).value, 5.75);
  close(value(m("tran", "cross", { signal: "a", at: 0.25, edge: "rise", from: 8 })).value, 9.25);
  const never = value(m("tran", "cross", { signal: "a", at: 3 }));
  assert.equal(never.value, null);
  assert.match(never.why!, /never crosses 3 V/);

  const tphl = value(m("tran", "delay", { reference: "a", refEdge: "rise", signal: "y", edge: "fall" }));
  close(tphl.value, 0.5);
  assert.deepEqual(tphl.marks!.map((t) => Number(t.toFixed(9))), [1.5, 2]);
  const second = value(m("tran", "delay", { reference: "a", refEdge: "rise", nth: 2, signal: "y", edge: "fall" }));
  close(second.value, 0.5);
  close(second.marks![0], 9.5);
  close(value(m("tran", "delay", { reference: "a", refEdge: "fall", signal: "y", edge: "rise" })).value, 0.5);
  // From A rising to the next rising edge of Y: a whole pulse later.
  close(value(m("tran", "delay", { reference: "a", refEdge: "rise", signal: "y", edge: "rise" })).value, 4.5);
  // A signal that does not switch (a comparator output when the other one decided) has no edge to
  // time, however small its bumps: refused, saying how far each swings.
  const flat = value(m("tran", "delay", { reference: "a", refEdge: "rise", signal: "vdd", edge: "fall" }));
  assert.equal(flat.value, null);
  assert.match(flat.why!, /swings only 0 V while .* swings 1 V, so it does not switch in this window/);
  // A smaller swing is still an edge (a level shifter's 1.2 V output timed from its 3.3 V input).
  close(value(m("tran", "delay", { reference: "a", refEdge: "rise", signal: "ys", edge: "fall" })).value, 0.5);
});

test("settling time and overshoot of a step response", () => {
  // Leaves the ±2 % band for the last time on the way from 0.95 (t = 3) to 1 (t = 4).
  close(value(m("tran", "settle", { signal: "s", at: 2, from: 1 })).value, 2.6);
  close(value(m("tran", "settle", { signal: "s", at: 2 })).value, 3.6);
  // Within 10 %: on the way down from 1.2 (t = 2) to 0.95 (t = 3).
  close(value(m("tran", "settle", { signal: "s", at: 10, from: 1 })).value, 1.4);
  const o = value(m("tran", "overshoot", { signal: "s" }));
  close(o.value, 20);
  close(o.marks![0], 2);
  close(value(m("tran", "overshoot", { signal: "a", from: 0, to: 4 })).value, 0);
  assert.match(value(m("tran", "overshoot", { signal: "vdd" })).why!, /does not change/);
});

test("supply current and power, over time and at rest", () => {
  close(value(m("tran", "current", { signal: "supply_core" })).value, 0.5e-3);
  close(value(m("tran", "power", { signal: "supply_core" })).value, 1e-3);
  // Rail and current move together: the product is integrated exactly, not point by point.
  close(value(m("tran", "power", { signal: "load" })).value, 1e-3 * (2 * 0.5 + (6 + 4 / 3) / 16));
  close(value(m("tran", "current", { signal: "supply_core", from: 2, to: 5 })).value, 1e-3);
  close(value(m("op", "current", { signal: "supply_core" })).value, 2e-6);
  close(value(m("op", "power", { signal: "supply_core" })).value, 3.6e-6);
  close(value(m("op", "op", { signal: "out" })).value, 0.9);
  assert.match(value(m("tran", "current", { signal: "v9" })).why!, /not in the drawing/);
});

test("DC sweep measurements", () => {
  close(value(m("dc", "value", { signal: "out", at: 0.25 })).value, 0.75);
  close(value(m("dc", "cross", { signal: "out", at: 0.5 })).value, 0.5);
  const lowest = value(m("dc", "min", { signal: "out" }));
  close(lowest.value, 0);
  close(lowest.marks![0], 1);
  close(value(m("dc", "max", { signal: "out", from: 0.2, to: 0.6 })).value, 0.8);
  close(value(m("dc", "pkpk", { signal: "out" })).value, 1);
});

test("frequency-response measurements of a one-pole amplifier", () => {
  close(value(m("ac", "gain", { signal: "out" })).value, 40, 1e-5);
  close(value(m("ac", "bandwidth", { signal: "out" })).value, 1e3, 2e-3);
  close(value(m("ac", "ugf", { signal: "out" })).value, 1e3 * Math.sqrt(100 ** 2 - 1), 2e-3);
  close(value(m("ac", "pm", { signal: "out" })).value, 180 - (Math.atan(Math.sqrt(100 ** 2 - 1)) * 180) / Math.PI, 1e-3);
  close(value(m("ac", "gain_at", { signal: "out", at: 1e3 })).value, 40 - 10 * Math.log10(2), 1e-6);
  close(value(m("ac", "phase_at", { signal: "out", at: 1e3 })).value, -45, 1e-6);
  const gm = value(m("ac", "gm", { signal: "out" }));
  assert.equal(gm.value, null);
  assert.match(gm.why!, /never reaches 180°/);
  assert.match(value(m("ac", "gain_at", { signal: "out", at: 1e12 })).why!, /outside the simulated range/);
});

test("peaking: how far a resonant response rises above its low-frequency gain", () => {
  // Second order, Q = 2: the peak is Q / sqrt(1 - 1/(4 Q^2)) above the DC gain.
  const q = 2;
  const h = freq.map((f) => {
    const u = f / 1e3, re = 1 - u * u, im = u / q, d = re * re + im * im;
    return [re / d, -im / d];
  });
  const res: PlotData = { name: "AC Analysis", vars: ["frequency", "v(res)"].map((name) => ({ name, type: "x" })), data: [freq, h.map((z) => z[0])].map((c) => Float64Array.from(c)), imag: [freq.map(() => 0), h.map((z) => z[1])] };
  const rc = contextOf([res], sim, sources);
  const pk = m("ac", "peaking", { signal: "res" });
  close(measureAll([pk], rc)[pk.id].value, 20 * Math.log10(q / Math.sqrt(1 - 1 / (4 * q * q))), 1e-2);
  close(value(m("ac", "peaking", { signal: "out" })).value, 0, 1e-9);
});

test("noise measurements", () => {
  close(value(m("noise", "noise", { signal: "onoise_spectrum", from: 10, to: 1e4 })).value, 1e-6 * Math.sqrt(9990), 1e-6);
  close(value(m("noise", "noise", { signal: "onoise_spectrum" })).value, 1e-6 * Math.sqrt(1e6 - 1), 1e-6);
  close(value(m("noise", "noise_at", { signal: "onoise_spectrum", at: 100 })).value, 1e-6);
  // 1/f noise between two simulated points: read along the power law.
  close(value(m("noise", "noise_at", { signal: "inoise_spectrum", at: 150 })).value, 1e-6 / Math.sqrt(150), 1e-9);
});

test("expressions use other measurements, signal functions and the calculator", () => {
  const tphl = m("tran", "delay", { name: "t PHL", reference: "a", refEdge: "rise", signal: "y", edge: "fall" });
  const tplh = m("tran", "delay", { name: "t PLH", reference: "a", refEdge: "fall", signal: "y", edge: "rise" });
  const tpd = m("tran", "expr", { name: "tpd", expr: "(t_phl + t_plh) / 2" });
  const twice = m("tran", "expr", { name: "twice", expr: "2 * tpd" });
  const swing = m("tran", "expr", { name: "swing", expr: "db(pp(rail) / vmax(a)) + at(a, 1.25) + final(y) - initial(a) + avg(a) + rms(vdd) - vmin(a)" });
  const bad = m("tran", "expr", { name: "bad", expr: "tpd + nothing" });
  const never = m("tran", "cross", { name: "never", signal: "a", at: 3 });
  const uses = m("tran", "expr", { name: "uses", expr: "never * 2" });
  const out = measureAll([tpd, tphl, tplh, twice, swing, bad, never, uses], ctx);
  close(out[tpd.id].value, 0.5);
  close(out[twice.id].value, 1);
  close(out[swing.id].value, 0 + 0.25 + 1 - 0 + 0.5 + 2 - 0);
  // A time with an engineering suffix and unit reads as the number ("at(q, 35n)" read nothing before).
  const suffixed = m("tran", "expr", { name: "suffixed", expr: "at(a, 1250m) - at(a, 1.25s)" });
  const s2 = measureAll([suffixed], ctx);
  close(s2[suffixed.id].value, 0);
  assert.match(out[bad.id].why!, /"nothing" is not a measurement/);
  assert.match(out[uses.id].why!, /"never" has no value in this run/);
  assert.equal(exprName(" Gain (dB) "), "gain_db");
  assert.equal(exprName("3dB"), "_3db");
  close(evalExpr("db(10) + sqrt(16) + pow(2, 3) + log10(1000) + ln(exp(2))", {}), 20 + 4 + 8 + 3 + 2);
});

test("a measurement that cannot be read says why, in plain words", () => {
  const only = contextOf([tran], { ...sim, op: false }, sources);
  const why = (x: Measurement) => measureAll([x], only)[x.id].why!;
  assert.match(why(m("ac", "gain", { signal: "out" })), /No ac result: turn that analysis on/i);
  assert.match(why(m("op", "op", { signal: "out" })), /No operating point/);
  assert.match(why(m("tran", "max", { signal: "nowhere" })), /NOWHERE is not in the transient results/i);
  assert.match(why(m("tran", "delay", { signal: "y" })), /Choose the signal the delay starts from/);
  assert.match(why(m("tran", "freq", { signal: "vdd" })), /no two rising edges/);
  assert.match(why(m("ac", "rise", { signal: "a" })), /"Rise time" \(rise\) is read from the transient analysis, not the ac one/);
  // A noise measurement with no signal reads the output noise; every other kind without inputs says what is missing.
  for (const k of KINDS) for (const an of k.analyses) if (k.signal !== "noise") assert.ok(typeof measureAll([m(an, k.id)], ctx)[`m${next - 1}`].why === "string", `${k.id} without inputs explains itself`);
});

test("a noise measurement takes the output net or the words for its curves", () => {
  for (const s of [undefined, "", "out", "OUT", "output", "onoise", "onoise_spectrum"]) assert.equal(noiseCurve(s), "onoise_spectrum", String(s));
  for (const s of ["input", "inoise", "inoise_spectrum"]) assert.equal(noiseCurve(s), "inoise_spectrum", s);
});

test("units, descriptions and names", () => {
  assert.equal(unitOf(m("tran", "max", { signal: "a" })), "V");
  assert.equal(unitOf(m("tran", "max", { signal: "i(vv1)" })), "A");
  assert.equal(unitOf(m("tran", "cross", { signal: "a" })), "s");
  assert.equal(unitOf(m("dc", "cross", { signal: "a" })), "V");
  assert.equal(unitOf(m("ac", "pm", { signal: "a" })), "°");
  assert.equal(unitOf(m("tran", "expr", { unit: "ps" })), "ps");
  assert.equal(formatValue(1.2345e-9, "s"), "1.234 ns");
  assert.equal(formatValue(62.13, "°"), "62.13°");
  assert.equal(formatValue(null, "V"), "–");
  const d = m("tran", "delay", { reference: "a", refEdge: "rise", signal: "y", edge: "fall" });
  assert.equal(describe(d), "Delay A↑ → Y↓ · Transient");
  assert.equal(suggestName(d, []), "Delay A↑→Y↓");
  assert.equal(suggestName(d, ["Delay A↑→Y↓"]), "Delay A↑→Y↓ 2");
  assert.match(describe(m("tran", "power", { signal: "supply_core" })), /^Average power of CORE supply · Transient$/);
  assert.equal(limitsText({ ...d, max: 2e-9 }), "≤ 2 ns");
  assert.equal(limitsText({ ...d, min: 1e-9, max: 2e-9 }), "1 ns … 2 ns");
});

test("figures in the waveform panel map to saved measurements", () => {
  assert.deepEqual(fromViewer({ kind: "tran", row: "Rise", trace: "out" }), { analysis: "tran", kind: "rise", signal: "out" });
  assert.deepEqual(fromViewer({ kind: "tran", row: "Mean", trace: "out", from: 1, to: 2 }), { analysis: "tran", kind: "mean", signal: "out", from: 1, to: 2 });
  assert.deepEqual(fromViewer({ kind: "tran", row: "Delay IN↑ → OUT↓" }), { analysis: "tran", kind: "delay", reference: "in", refEdge: "rise", signal: "out", edge: "fall" });
  assert.deepEqual(fromViewer({ kind: "ac", row: "Phase margin", trace: "out" }), { analysis: "ac", kind: "pm", signal: "out" });
  assert.deepEqual(fromViewer({ kind: "noise", row: "RMS in range", trace: "onoise_spectrum", from: 10, to: 1e4 }), { analysis: "noise", kind: "noise", signal: "onoise_spectrum", from: 10, to: 1e4 });
  assert.equal(fromViewer({ kind: "tran", row: "Something else", trace: "out" }), null);
});

// ---------- across runs ----------

const delay: Measurement = { id: "d", name: "Delay", analysis: "tran", kind: "delay", reference: "in", signal: "out", max: 2e-9 };
const gain: Measurement = { id: "g", name: "Gain", analysis: "ac", kind: "gain", signal: "out", min: 20 };
const idd: Measurement = { id: "i", name: "Idd", analysis: "tran", kind: "current", signal: "supply_core" };
const run = (key: string, label: string, values: Record<string, number | null>, rest: Partial<RunResult> = {}): RunResult => ({ key, label, corner: key, temperature: 27, supply: "nom", supplyVolts: 1.8, nominal: false, status: "ok", values, ...rest });

test("the summary finds the range, the typical value and the worst case", () => {
  const runs = [
    run("tt", "Typical, 27 °C", { d: 1e-9, g: 30, i: 1e-6 }, { nominal: true }),
    run("ss", "Slow, 125 °C", { d: 1.9e-9, g: 18, i: 0.5e-6 }),
    run("ff", "Fast, -40 °C", { d: 0.5e-9, g: 35, i: 2e-6 }),
  ];
  const s = summarise([delay, gain, idd], runs);
  const [sd, sg, si] = s.rows;
  assert.deepEqual([sd.min, sd.typ, sd.max, sd.status, sd.passed, sd.failed], [0.5e-9, 1e-9, 1.9e-9, "pass", 3, 0]);
  // All pass: the worst case is the run closest to the limit.
  assert.deepEqual(sd.worst, { key: "ss", label: "Slow, 125 °C", value: 1.9e-9 });
  assert.deepEqual([sg.status, sg.passed, sg.failed, sg.worst?.key], ["fail", 2, 1, "ss"]);
  assert.deepEqual([si.status, si.worst, si.min, si.max], ["none", null, 0.5e-6, 2e-6]);
  assert.equal(s.verdict, "1 of 2 specs pass; Gain fails at Slow, 125 °C");
  assert.equal(s.tone, "fail");

  const fixed = summarise([delay, { ...gain, min: 15 }, idd], runs);
  assert.equal(fixed.verdict, "All 2 specs pass across 3 runs");
  assert.equal(fixed.tone, "pass");
});

test("a run that failed or a value that is missing is reported, not hidden", () => {
  const runs = [
    run("tt", "Typical, 27 °C", { d: 1e-9, g: 30 }, { nominal: true }),
    run("ss", "Slow, 125 °C", { d: null, g: 30 }, { why: { d: "OUT never crosses." } }),
    run("ff", "Fast, -40 °C", {}, { status: "failed", message: "The simulator did not converge." }),
  ];
  const s = summarise([delay, gain], runs);
  assert.equal(s.rows[0].status, "fail", "a spec with no value at a run fails there");
  assert.deepEqual(s.rows[0].worst, { key: "ss", label: "Slow, 125 °C", value: null, why: "OUT never crosses." }, "the worst run says why it has no value");
  assert.equal(s.verdict, "1 of 2 specs pass; Delay fails at Slow, 125 °C; 1 run failed to simulate");
  assert.equal(summarise([delay], []).verdict, "Not run yet");
  assert.equal(summarise([], []).verdict, "No measurements yet");
  assert.equal(summarise([idd], runs.slice(0, 1)).verdict, "1 measurement over 1 run; no limits set");
  assert.ok(passes(delay, 2e-9) && !passes(delay, 2.01e-9) && !passes(delay, null) && passes(idd, null));
});

test("spread of Monte Carlo values", () => {
  const d = distribution([1, 2, 3, 4, 5])!;
  close(d.mean, 3);
  close(d.sigma, Math.sqrt(2.5));
  assert.deepEqual(histogram([0, 0.1, 0.5, 0.9, 1], 2), { lo: 0, hi: 1, counts: [2, 3] });
  assert.deepEqual(histogram([2, 2], 4)!.counts.reduce((x, y) => x + y), 2);
  const runs = [1, 2, 3, 4, 5].map((v, i) => run(`r${i}`, `run ${i + 1}`, { d: v * 1e-9 }));
  const s = summarise([delay], runs).rows[0];
  close(s.mean, 3e-9);
  close(s.sigma, Math.sqrt(2.5) * 1e-9);
  assert.deepEqual([s.passed, s.failed], [2, 3]);
});

test("CSV and HTML exports carry every run and the verdict", () => {
  const runs = [run("tt", "Typical, 27 °C", { d: 1e-9, g: 30 }, { nominal: true }), run("ss", "Slow, 125 °C", { d: 3e-9, g: 30 }), run("ff", "Fast", {}, { status: "failed", message: "No convergence, \"again\"" })];
  const csv = toCsv([delay, gain], runs, (c) => c.toUpperCase()).split("\n");
  assert.equal(csv[0], "run,corner,temperature_c,supply_v,condition,status,Delay (s),Gain (dB),all_specs_pass");
  assert.equal(csv[1], '"Typical, 27 °C",TT,27,1.8,,ok,1e-9,30,yes');
  assert.equal(csv[2], '"Slow, 125 °C",SS,27,1.8,,ok,3e-9,30,no');
  assert.equal(csv[3], 'Fast,FF,27,1.8,,"failed: No convergence, ""again""",,,');
  assert.equal(csv[5], "limit: maximum,,,,,,2e-9,,");
  const html = toHtml([delay, { ...gain, name: "Gain <dB>" }], runs, { project: "p", cell: "inv", pdk: "sky130", at: "2026-01-02 10:00", stale: true, cornerLabel: (c) => c });
  assert.match(html, /1 of 2 specs pass; Delay fails at Slow, 125 °C; 1 run failed to simulate/);
  assert.match(html, /Gain &lt;dB&gt;/);
  assert.match(html, /has changed since/);
  assert.match(html, /<td class="fail">3 ns<\/td>/);
  assert.ok(!/<script/.test(html) && !/https?:/.test(html), "the report is one file with no scripts or outside references");
});

// ---------- the run matrix, on a real PDK package ----------

function inverter(id = "sky130"): { cell: Cell; env: Env } {
  const pdk = loadPdk(id);
  const cell = inverterCell(pdk);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  return { cell, env: { pdk, project } };
}

test("the matrix defaults to every corner at the default temperature and nominal supply", () => {
  const { cell, env } = inverter();
  const r = resolveMatrix(undefined, env.pdk, cell);
  assert.deepEqual(r.corners, Object.keys(env.pdk.simulator.ngspice.corners));
  assert.deepEqual(r.temperatures, [27]);
  assert.deepEqual(r.supplies, ["nom"]);
  const runs = planMatrix({ ...cell, specs: { measurements: [delay], matrix: {} } }, env);
  assert.equal(runs.length, r.corners.length);
  assert.equal(runs.filter((x) => x.nominal).length, 1);
  assert.equal(runs.find((x) => x.nominal)!.corner, env.project.corner);
  assert.equal(new Set(runs.map((x) => x.netlist)).size, runs.length, "every corner has its own netlist");
  assert.equal(new Set(runs.map((x) => x.key)).size, runs.length);
  const supply = Object.keys(runs[0].sources).find((k) => k.startsWith("supply_"))!;
  assert.equal(runs[0].sources[supply].n, "0");
  assert.match(runs[0].netlist, new RegExp(`^V${supply} ${runs[0].sources[supply].p} 0 `, "im"));
});

test("corners × temperatures × supplies, with supply voltages from the PDK", () => {
  const { cell, env } = inverter();
  const specs = { measurements: [delay], matrix: { temperatures: [125, -40, 27], supplies: ["max" as const, "min" as const, "nom" as const] } };
  const withSpecs = { ...cell, specs };
  const runs: MatrixRun[] = planMatrix(withSpecs, env);
  assert.equal(runs.length, 5 * 3 * 3);
  assert.equal(matrixSize(resolveMatrix(specs.matrix, env.pdk, cell), cell), 45);
  assert.equal(runs.filter((x) => x.nominal).length, 1);
  const supply = env.pdk.supplies[env.pdk.defaultSupply];
  const volts = [...new Set(runs.map((x) => x.supplyVolts))].sort();
  assert.deepEqual(volts, [Number((supply.nominal * 0.9).toPrecision(6)), supply.nominal, supply.max].sort());
  const hot = runs.find((x) => x.temperature === 125 && x.supply === "max")!;
  assert.match(hot.netlist, /\.temp 125/);
  assert.match(hot.netlist, new RegExp(`Vsupply_\\w+ \\S+ 0 (DC )?${supply.max}\\b`, "i"));
  assert.match(hot.label, /125 °C, .* V$/);
  assert.equal(new Set(runs.map((x) => x.netlist)).size, 45);
});

test("sweep points and Monte Carlo runs multiply the matrix; too many runs are refused", () => {
  const { cell, env } = inverter();
  const mc = planMatrix({ ...cell, specs: { measurements: [delay], matrix: { corners: [env.project.corner], mc: 4 } } }, env);
  assert.equal(mc.length, 4);
  assert.ok(mc.every((x) => x.sub?.kind === "mc"));
  assert.equal(new Set(mc.map((x) => x.netlist)).size, 4);
  assert.throws(() => planMatrix({ ...cell, specs: { measurements: [delay], matrix: { mc: 500, temperatures: [-40, 27, 125] } } }, env), /at most 2,000 runs/);
});

test("the fingerprint ignores moves, names and limits but not anything that changes a value", () => {
  const { cell, env } = inverter();
  const base = { ...cell, specs: { measurements: [delay], matrix: {} } };
  const print = fingerprint(base, env);
  const moved = { ...base, parts: base.parts.map((p) => (p.kind === "pin" ? { ...p } : p)) };
  assert.equal(fingerprint(moved, env), print);
  assert.equal(fingerprint({ ...base, specs: { measurements: [{ ...delay, name: "Other", max: 9 }], matrix: {} } }, env), print);
  assert.notEqual(fingerprint({ ...base, specs: { measurements: [{ ...delay, edge: "fall" as const }], matrix: {} } }, env), print);
  assert.notEqual(fingerprint({ ...base, specs: { measurements: [delay], matrix: { temperatures: [85] } } }, env), print);
  assert.notEqual(fingerprint({ ...base, sim: { ...base.sim, stop: base.sim.stop * 2 } }, env), print);
  const device = base.parts.find((p) => p.kind === "device")!;
  const wider = { ...base, parts: base.parts.map((p) => (p === device && p.kind === "device" ? { ...p, params: { ...p.params, w: 7 } } : p)) };
  assert.notEqual(fingerprint(wider, env), print);
});

test("measurements are saved with the cell, results in their own bounded file", () => {
  const { cell, env } = inverter();
  const withSpecs: Cell = { ...cell, specs: { measurements: [delay, gain], matrix: { temperatures: [-40, 27, 125], supplies: ["min", "nom"] } } };
  const project: Project = { ...env.project, cells: [withSpecs] };
  const back = fromFiles(toFiles(project));
  assert.deepEqual(back.cells[0].specs, withSpecs.specs);
  assert.equal(fromFiles(toFiles(env.project)).cells[0].specs, undefined);

  const runs = planMatrix(withSpecs, env).map(pendingRun);
  const done = runs.map((r, i) => (i === 1 ? { ...r, status: "failed" as const, message: "Did not converge." } : finishRun(r, { d: { value: 1e-9 * (i + 1), marks: [1, 2] }, g: { value: null, why: "No AC result." } }, 0.5)));
  const text = saveResults(withSpecs, "2026-01-02T10:00:00.000Z", "abc", [...done, { ...runs[0], key: "x", status: "stopped" }]);
  const loaded = loadResults(text, withSpecs)!;
  assert.equal(loaded.at, "2026-01-02T10:00:00.000Z");
  assert.equal(loaded.fingerprint, "abc");
  assert.deepEqual(loaded.runs, done, "stopped runs are not kept");
  assert.equal(loaded.runs[0].why!.g, "No AC result.");
  assert.equal(loadResults(text, { ...withSpecs, id: "another" }), null);
  assert.equal(loadResults("not json", withSpecs), null);
});

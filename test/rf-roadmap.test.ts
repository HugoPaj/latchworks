// Load-pull on any engine and oscillator phase noise from transient noise, without a
// simulator: the load synthesis, the point grid, the per-point figures, optima and contours,
// the planned runs and netlists, the phase-noise extractor against a known random-walk phase,
// the injected noise sources, the checks, the spec and the Smith-chart model.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { analyzeLoadPull, defaultLoadPull, gammaLabel, LOAD_PULL_TARGET, loadPullGammas, loadPullProblems, measureLoadPullPoint, synthesizeLoad, withLoadGamma, type LoadPullPointResult } from "../core/rf-loadpull.ts";
import { lcTankPhaseNoise, phaseNoisePlot, resistorNoiseDensity, risingCrossings, transientPhaseNoise, welchPsd } from "../core/rf-phase-noise.ts";
import { HB_PNOISE_PLOT_NAME } from "../core/harmonic-balance.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { defaultPnoise, simProblems, toAnalyses } from "../core/model/analyses.ts";
import { buildNetlist } from "../core/netlist.ts";
import { templateProject } from "../core/model/templates.ts";
import { planRuns } from "../app/src/model/run.ts";
import { measureAll } from "../app/src/model/specs.ts";
import { resultSets } from "../app/src/model/results.ts";
import { loadPullChart } from "../app/src/ui/wave-rf.ts";
import type { Measurement } from "../core/model/types.ts";
import { gaussian, throughPorts, vanDerPol } from "./rf-cells.ts";

const sky = loadPdk("sky130");
const close = (a: number | null | undefined, b: number, tol: number, what = "") => {
  assert.ok(a !== null && a !== undefined && Number.isFinite(a), `${what} is ${a}`);
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b} (±${tol})`);
};

// ---------- load-pull ----------

test("a load reflection becomes R_L > 0 with a series L or C that makes Z_L at f0", () => {
  const f0 = 2.4e9;
  const w = 2 * Math.PI * f0;
  for (const g of [{ re: 0, im: 0 }, { re: 0.5, im: 0 }, { re: -0.3, im: 0.4 }, { re: 0.2, im: -0.6 }]) {
    const s = synthesizeLoad(g, 50, f0);
    const d = (1 - g.re) ** 2 + g.im ** 2;
    close(s.z.re, (50 * (1 - g.re ** 2 - g.im ** 2)) / d, 1e-9, "R");
    close(s.z.im, (100 * g.im) / d, 1e-9, "X");
    assert.ok(s.z.re > 0);
    // Back to Γ from the drawn element's reactance at f0.
    const x = s.series ? (s.series.kind === "L" ? w * s.series.value : -1 / (w * s.series.value)) : 0;
    const back = { re: s.z.re - 50, im: x };
    const den = { re: s.z.re + 50, im: x };
    const m = den.re ** 2 + den.im ** 2;
    close((back.re * den.re + back.im * den.im) / m, g.re, 1e-9, "Γ re");
    close((back.im * den.re - back.re * den.im) / m, g.im, 1e-9, "Γ im");
    if (g.im > 0) assert.equal(s.series?.kind, "L");
    if (g.im < 0) assert.equal(s.series?.kind, "C");
  }
  assert.throws(() => synthesizeLoad({ re: 0.8, im: 0.7 }, 50, f0), /passive/);
});

test("the polar grid covers the disk around its centre, and a list keeps its points", () => {
  const s = defaultLoadPull("P2", 1e9);
  const g = loadPullGammas(s);
  assert.equal(g.length, 1 + 4 * 8);
  assert.ok(g.every((x) => Math.hypot(x.re, x.im) <= 0.7 + 1e-12));
  const off = loadPullGammas({ ...s, center: { mag: 0.5, angleDeg: 90 }, magMax: 0.6 });
  assert.ok(off.every((x) => Math.hypot(x.re, x.im) < 0.99), "points outside the chart are dropped");
  assert.ok(off.length < g.length);
  const list = loadPullGammas({ ...s, grid: "list", points: [{ mag: 0.2, angleDeg: 0 }, { mag: 0.4, angleDeg: 180 }, { mag: 1.2, angleDeg: 0 }] });
  assert.equal(list.length, 2);
  close(list[1].re, -0.4, 1e-12);
  assert.equal(gammaLabel({ re: 0, im: 0.35 }), "Γ 0.35∠90°");
});

test("each load point: delivered power ½|V|²·Re(1/Z_L), transducer gain, efficiency and PAE", () => {
  const f0 = 1e9;
  const gamma = { re: 0.3, im: 0.4 };
  const { z } = synthesizeLoad(gamma, 50, f0);
  const n = 4000;
  const dt = 1 / f0 / 100;
  const time = Float64Array.from({ length: n }, (_, k) => k * dt);
  const vLoad = Float64Array.from(time, (t) => 2 * Math.cos(2 * Math.PI * f0 * t + 0.3));
  const vdd = new Float64Array(n).fill(1.8);
  const idd = new Float64Array(n).fill(-0.05); // 90 mW delivered by the supply
  const p = measureLoadPullPoint({ gamma, time, vLoad, supplies: [{ v: vdd, i: idd }] }, 50, f0, 0);
  const pout = 0.5 * 4 * (z.re / (z.re ** 2 + z.im ** 2));
  close(p.poutDbm, 10 * Math.log10(pout / 1e-3), 0.01, "Pout");
  close(p.gainDb, p.poutDbm - 0, 1e-12, "G_T");
  close(p.pdcW, 0.09, 1e-9, "PDC");
  close(p.drainEffPct, (100 * 10 ** (p.poutDbm / 10) * 1e-3) / 0.09, 1e-6, "η");
  close(p.paePct, (100 * (10 ** (p.poutDbm / 10) * 1e-3 - 1e-3)) / 0.09, 1e-6, "PAE");
});

test("optimum loads and contours ring the optimum of a smooth load-pull surface", () => {
  const opt = { re: 0.3, im: 0.2 };
  const paeOpt = { re: 0.1, im: -0.3 };
  const pts: LoadPullPointResult[] = loadPullGammas({ on: true, port: "P2", f0: 1e9, grid: "polar", magMax: 0.8, rings: 6, spokes: 16 }).map((g) => {
    const d2 = (g.re - opt.re) ** 2 + (g.im - opt.im) ** 2;
    const e2 = (g.re - paeOpt.re) ** 2 + (g.im - paeOpt.im) ** 2;
    return { gamma: g, z: { re: 50, im: 0 }, poutDbm: 20 - 30 * d2, gainDb: 10 - 30 * d2, pdcW: 0.2, drainEffPct: 50 - 200 * e2, paePct: 40 - 200 * e2 };
  });
  const a = analyzeLoadPull(pts);
  assert.ok(Math.hypot(a.optPout!.gamma.re - opt.re, a.optPout!.gamma.im - opt.im) < 0.15, "Γopt,P near the true optimum");
  assert.ok(Math.hypot(a.optPae!.gamma.re - paeOpt.re, a.optPae!.gamma.im - paeOpt.im) < 0.15, "Γopt,PAE near the true optimum");
  assert.deepEqual(a.poutContours.map((c) => Number((a.optPout!.poutDbm - c.level).toFixed(6))), [1, 2, 3]);
  for (const c of a.poutContours) {
    assert.ok(c.lines.length >= 1, `contour at ${c.level}`);
    // The −1 dB circle is |Γ − Γopt| = √(1/30) for this surface.
    const want = Math.sqrt((a.optPout!.poutDbm - c.level) / 30);
    for (const p of c.lines[0]) close(Math.hypot(p.re - opt.re, p.im - opt.im), want, 0.06, `radius of the ${c.level} contour`);
  }
  assert.equal(a.paeContours.length, 3);
  const ch = loadPullChart(a, 200);
  assert.equal(ch.points.length, pts.length);
  assert.ok(ch.pout.every((c) => c.d.startsWith("M")) && ch.optPout && ch.optPae);
});

test("load-pull settings are checked, and planned as one transient per load", () => {
  const { cell, env } = throughPorts(sky, { powerDbm: -10, freq: 1e9, sim: { tran: true, stop: 20e-9, step: 10e-12, op: false, loadPull: { on: true, port: "P2", f0: 1e9, grid: "polar", magMax: 0.6, rings: 2, spokes: 6 } } });
  assert.deepEqual(simProblems(cell, sky), []);
  assert.deepEqual(loadPullProblems(cell, { ...cell.sim.loadPull!, port: "P9" }).length > 0, true);
  assert.match(loadPullProblems(cell, { ...cell.sim.loadPull!, input: "P2" }).join(" "), /different ports/);
  // A grid too large is refused by its size, without being drawn (spokes 1e300 never ended, 1e6 ran out of memory).
  for (const [rings, spokes, said] of [[4, 1e6, /4000001 points is too many/], [1e300, 1e300, /rings times the spokes are too many/], [Number.NaN, 8, /whole numbers/], [4, 100, /401 points is too many/]] as const) {
    const t = Date.now();
    assert.match(loadPullProblems(cell, { ...cell.sim.loadPull!, rings, spokes }).join(" "), said);
    assert.ok(Date.now() - t < 500, `rings ${rings}, spokes ${spokes} took ${Date.now() - t} ms`);
  }
  assert.throws(() => loadPullGammas({ ...cell.sim.loadPull!, spokes: 1e6 }), /too many/);
  assert.match(simProblems({ ...cell, sim: { ...cell.sim, tran: false } }, sky).map((p) => p.message).join(" "), /transient/);
  const plan = planRuns(cell, env, { corner: "tt" });
  assert.equal(plan.sweep?.target, LOAD_PULL_TARGET);
  assert.equal(plan.runs.length, 13);
  assert.equal(plan.runs[3].run?.label, gammaLabel(loadPullGammas(cell.sim.loadPull!)[3]));
  // A point with a reactance netlists the load port's resistance and a series element at f0.
  const g = { re: 0.3, im: 0.3 };
  const s = synthesizeLoad(g, 50, 1e9);
  const net = buildNetlist(toCircuit(withLoadGamma(cell, cell.sim.loadPull!, g), env).circuit, sky, { corner: "tt", analyses: toAnalyses(cell.sim).analyses });
  close(Number(/portnum 2 z0 ([\d.e+-]+)/.exec(net)?.[1]), s.z.re, 1e-3, "R_L in the netlist");
  close(Number(/^LP2_x \S+ a ([\d.e+-]+)/m.exec(net)?.[1]), s.series!.value, 1e-14, "series L in the netlist");
});

// ---------- phase noise from transient noise ----------

test("rising crossings are interpolated and counted once through noise", () => {
  const t = Float64Array.from({ length: 1001 }, (_, k) => k * 1e-3);
  const v = Float64Array.from(t, (x, k) => Math.sin(2 * Math.PI * 5 * x) + (k % 2 ? 0.02 : -0.02));
  const c = risingCrossings(t, v, 0, 0.1);
  // The edge at t = 0 has no low part before it, so the first counted one is at 0.2 s.
  assert.equal(c.length, 4);
  close(c[0], 0.2, 2e-3, "first crossing");
  for (let k = 1; k < c.length; k++) close(c[k] - c[k - 1], 0.2, 2e-3, "period");
});

test("a Welch spectrum of white noise is flat at its density", () => {
  const g = gaussian(7);
  const fs = 1000;
  const x = Float64Array.from({ length: 1 << 15 }, () => g());
  const { psd } = welchPsd(x, fs, 16);
  const mean = psd.slice(10).reduce((s, v) => s + v, 0) / (psd.length - 10);
  close(mean, 2 / fs, 0.1 * (2 / fs), "one-sided density of unit-variance white noise");
});

test("transient phase noise matches a random-walk phase: L(Δf) = D / (2πΔf)², jitter and FoM", () => {
  const g = gaussian(3);
  const f0 = 1e9;
  const per = 40;
  const dt = 1 / (f0 * per);
  const n = per * 20000;
  const D = 1e3;
  const time = new Float64Array(n);
  const wave = new Float64Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    time[i] = i * dt;
    wave[i] = 0.8 * Math.sin(2 * Math.PI * f0 * time[i] + ph);
    ph += Math.sqrt(D * dt) * g();
  }
  const r = transientPhaseNoise(time, wave, { from: 0, offsets: [1e6, 1e7, 1e8], pdcW: 2e-3 });
  close(r.fOsc, f0, 1e4, "f_osc");
  close(r.amplitude, 0.8, 0.01, "amplitude");
  assert.equal(r.at.length, 3);
  for (const a of r.at) close(a.dbcHz, 10 * Math.log10(D / (2 * Math.PI * a.offset) ** 2), 1.5, `L(${a.offset})`);
  // Period jitter of a random walk: σ = √(D·T) / (2π f0).
  close(r.jitter.periodRms, Math.sqrt(D / f0) / (2 * Math.PI * f0), 0.1 * Math.sqrt(D / f0) / (2 * Math.PI * f0), "period jitter");
  close(r.fom![1].dB, r.at[1].dbcHz - 20 * Math.log10(r.fOsc / 1e7) + 10 * Math.log10(2), 1e-9, "FoM");
  // A noise scale takes 20·log10(scale) off.
  const scaled = transientPhaseNoise(time, wave, { from: 0, offsets: [1e7], noiseScale: 10 });
  close(scaled.at[0].dbcHz, r.at[1].dbcHz - 20, 1e-9, "scale correction");
  const plot = phaseNoisePlot(r);
  assert.equal(plot.name, HB_PNOISE_PLOT_NAME);
  assert.deepEqual(plot.variables.map((v) => v.name), ["frequency", "phase_noise"]);
  assert.throws(() => transientPhaseNoise(time.subarray(0, 400), wave.subarray(0, 400)), /cycles|Simulate for longer/);
});

test("the LC tank reference: Leeson with F = 1 and the resistor's 4kT/R", () => {
  close(resistorNoiseDensity(1e3, 27), Math.sqrt((4 * 1.380649e-23 * 300.15) / 1e3), 1e-18);
  // −20 dB per decade, and 6 dB less for twice the amplitude.
  close(lcTankPhaseNoise(1e3, 1e-9, 1, 1e5) - lcTankPhaseNoise(1e3, 1e-9, 1, 1e4), -20, 1e-9);
  close(lcTankPhaseNoise(1e3, 1e-9, 2, 1e4) - lcTankPhaseNoise(1e3, 1e-9, 1, 1e4), -20 * Math.log10(2), 1e-9);
});

test("a phase-noise transient puts each resistor's thermal noise in the netlist, scaled", () => {
  const sim = { tran: true, stop: 1e-3, step: 4e-9, op: false, uic: true, ic: [{ net: "out", value: 1 }], pnoise: { ...defaultPnoise("out"), scale: 100, extraDensity: 1e-12 } };
  const { cell, env } = vanDerPol(sky, { l: 1e-6, c: 1e-9, r: 1e3, amplitude: 1, sim });
  assert.deepEqual(simProblems(cell, sky), []);
  // The noise goes in when the run is planned, not into the drawn circuit (layout and LVS read that).
  assert.doesNotMatch(buildNetlist(toCircuit(cell, env).circuit, sky, { corner: "tt", analyses: toAnalyses(cell.sim).analyses }), /trnoise/);
  const plan = planRuns(cell, env, { corner: "tt" });
  const net = plan.runs[0].netlist;
  const fmax = 1 / (4 * 4e-9);
  const m = /^Vpnu_R1 pnu_R1 0 dc 0 trnoise\(([^ ]+) ([^ ]+) 0 0\)/m.exec(net);
  assert.ok(m, net);
  close(Number(m[1]), 100 * resistorNoiseDensity(1e3, 27) * Math.sqrt(fmax), 1e-3 * Number(m[1]), "rms");
  close(Number(m[2]), 1 / (2 * fmax), 1e-15, "step");
  assert.match(net, /^Gpn_R1 out 0 pnu_R1 0 1$/m);
  assert.match(net, /^Gpn_extra out 0 pnu_extra 0 1$/m);
  // The run carries the phase-noise settings and what it injected for the extraction.
  assert.equal(plan.runs[0].pnoise?.settings.output, "out");
  assert.equal(plan.runs[0].pnoise?.injection?.resistors, 1);
  assert.equal(plan.runs[0].pnoise?.injection?.extraDensity, 1e-12);
  // Checks: the engine must add noise to a transient, the output must be set, and it runs alone.
  assert.match(simProblems({ ...cell, sim: { ...cell.sim, engine: "xyce" } }, sky).map((p) => p.message).join(" "), /cannot add noise to a transient.*Choose ngspice/);
  assert.match(simProblems({ ...cell, sim: { ...cell.sim, pnoise: { ...cell.sim.pnoise!, output: "" } } }, sky).map((p) => p.message).join(" "), /output net/);
  assert.match(simProblems({ ...cell, sim: { ...cell.sim, sweep: { on: true, target: "temp", start: 0, stop: 50, count: 2, scale: "lin" } } }, sky).map((p) => p.message).join(" "), /single transient/);
  // Off: no noise sources.
  const quiet = planRuns({ ...cell, sim: { ...cell.sim, pnoise: undefined } }, env, { corner: "tt" }).runs[0].netlist;
  assert.doesNotMatch(quiet, /trnoise/);
});

test("the phase-noise spec reads the ngspice phase-noise plot as it reads Xyce's", () => {
  const f = Float64Array.from([1e5, 1e6, 1e7]);
  const plots = [{ name: HB_PNOISE_PLOT_NAME, vars: [{ name: "frequency", type: "frequency" }, { name: "phase_noise", type: "dbc" }], points: 3, data: [f, Float64Array.from([-80, -100, -120])] }];
  const m: Measurement = { id: "pn", name: "pn", analysis: "tran", kind: "hb_pnoise", at: 1e6 };
  const got = measureAll([m], { sets: resultSets(plots, null, null), op: null, sources: {} });
  close(got.pn.value, -100, 1e-9, "L(1 MHz)");
});

test("the IHP LC VCO template and the PA template set up for phase noise and load-pull pass the checks", () => {
  const ihp = loadPdk("ihp-sg13g2");
  const vco = templateProject("rf_lc_vco", ihp).cells[0];
  assert.deepEqual(simProblems({ ...vco, sim: { ...vco.sim, pnoise: { ...defaultPnoise("outp", "outn"), settle: 10e-9 } } }, ihp), []);
  for (const pdk of [sky, ihp]) {
    const pa = templateProject("rf_pa", pdk).cells[0];
    const sim = { ...pa.sim, tran: true, sp: undefined, loadPull: defaultLoadPull("P2", 2.4e9) };
    assert.deepEqual(simProblems({ ...pa, sim }, pdk), [], pdk.id);
  }
});

// Analyses without a simulator: netlist lines, complex raw files, and the measurement
// math for frequency responses and noise, checked against known answers.

import assert from "node:assert/strict";
import { test } from "node:test";
import { acMeasures, bode, HALF_POWER_DB, integrateNoise, valueAtLog } from "../core/measure.ts";
import { buildNetlist, monteCarloUnsupported, withValue, type Circuit } from "../core/netlist.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { parseRaw } from "../core/rawfile.ts";
import { readPoleZero, trnoiseFromDensity } from "../core/pole-zero.ts";
import { ENGINE_CAPABILITIES } from "../core/simulators.ts";
import { defaultPz, defaultTranNoise, simProblems } from "../core/model/analyses.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Cell, Project } from "../core/model/types.ts";

const close = (a: number | null, b: number, rel = 1e-9) => assert.ok(a !== null && Math.abs(a - b) <= rel * Math.max(1e-300, Math.abs(b)), `${a} is not ${b} (within ${rel})`);

const amp: Circuit = {
  format: "latchworks.circuit/0",
  name: "amp",
  ground: "gnd",
  instances: [
    { id: "MP", device: "pmos", conn: { d: "y", g: "a", s: "vdd", b: "vdd" } },
    { id: "MN", device: "nmos", conn: { d: "y", g: "a", s: "gnd", b: "gnd" }, params: { w: 1 } },
    { id: "DD", source: "voltage", conn: { p: "vdd", n: "gnd" }, dc: { supply: "default" } },
    { id: "IN", source: "voltage", conn: { p: "a", n: "gnd" }, dc: { supply: "default", scale: 0.5 }, ac: { mag: 1, phase: 0 } },
  ],
  analyses: [],
};

test("every analysis becomes one netlist line", () => {
  const pdk = loadPdk("sky130");
  const lines = (c: Circuit) => buildNetlist(c, pdk).split("\n");
  const n = lines({
    ...amp,
    options: { reltol: 1e-4, method: "gear" },
    analyses: [
      { type: "op" },
      { type: "tran", step: 1e-11, stop: 1e-8, maxStep: 5e-12 },
      { type: "dc", source: "IN", start: 0, stop: 1.8, step: 0.01, second: { source: "temp", start: 100, stop: 0, step: 50 } },
      { type: "ac", scale: "dec", points: 20, start: 1, stop: 1e9 },
      { type: "noise", output: "y", input: "IN", scale: "oct", points: 5, start: 10, stop: 1e6 },
    ],
  });
  assert.ok(n.includes(".op"));
  assert.ok(n.includes(".tran 1e-11 1e-8 0 5e-12"));
  // A falling sweep gets a negative step.
  assert.ok(n.includes(".dc VIN 0 1.8 0.01 temp 100 0 -50"), n.filter((l) => l.startsWith(".dc")).join());
  assert.ok(n.includes(".ac dec 20 1 1000000000"));
  assert.ok(n.includes(".noise v(y) VIN oct 5 10 1000000"));
  assert.ok(n.includes(".options reltol=0.0001 method=gear"));
  assert.ok(n.some((l) => /^VIN a 0 dc 0\.9 ac 1 0$/.test(l)), "the AC stimulus is on the source line");
});

test("analysis mistakes are reported in plain language", () => {
  const pdk = loadPdk("sky130");
  const bad = (a: Circuit["analyses"][number], message: RegExp) => assert.throws(() => buildNetlist({ ...amp, analyses: [a] }, pdk), message);
  bad({ type: "dc", source: "V9", start: 0, stop: 1, step: 0.1 }, /uses source "V9", which is not in the drawing/);
  bad({ type: "dc", source: "", start: 0, stop: 1, step: 0.1 }, /needs a source: pick one/);
  bad({ type: "dc", source: "IN", start: 0, stop: 1, step: 0 }, /step must be larger than zero/);
  bad({ type: "dc", source: "IN", start: 1, stop: 1, step: 0.1 }, /start and stop are the same/);
  bad({ type: "ac", scale: "dec", points: 10, start: 1e6, stop: 1 }, /stop frequency must be above the start frequency/);
  bad({ type: "noise", output: "", input: "IN", scale: "dec", points: 10, start: 1, stop: 1e6 }, /needs an output net/);
});

test("a sweep changes one device parameter or one source value", () => {
  const w = withValue(amp, "MN.w", 2.5);
  assert.equal((w.instances[1] as { params: Record<string, number> }).params.w, 2.5);
  assert.equal((amp.instances[1] as { params: Record<string, number> }).params.w, 1, "the original is untouched");
  const v = withValue(amp, "IN", 0.3);
  assert.match(buildNetlist(v, loadPdk("sky130")), /^VIN a 0 dc 0\.3 ac 1 0$/m);
  assert.throws(() => withValue(amp, "M9.w", 1), /changes "M9.w", which is not in the drawing/);
  assert.throws(() => withValue(amp, "", 1), /needs something to change/);
});

test("Monte Carlo uses each PDK's statistical models, or says why it cannot", () => {
  const sky = loadPdk("sky130");
  const plain = buildNetlist(amp, sky);
  const mc = buildNetlist(amp, sky, { monteCarlo: { seed: 7 } });
  assert.match(plain, /mc_mm_switch=0/);
  assert.doesNotMatch(plain, /seed=/);
  assert.match(mc, /mc_mm_switch=1/);
  assert.doesNotMatch(mc, /mc_mm_switch=0/);
  assert.match(mc, /^\.options seed=7$/m);
  assert.match(buildNetlist(amp, loadPdk("gf180mcu"), { monteCarlo: { seed: 1 } }), /sm141064\.spice" statistical/);
  assert.match(buildNetlist(amp, loadPdk("ihp-sg13g2"), { monteCarlo: { seed: 1 } }), /sg13g2_moslv_stat\.lib/);
  assert.match(buildNetlist(amp, loadPdk("ihp-sg13g2"), { monteCarlo: { seed: 1, mode: "process" } }), /mos_tt_stat/);

  const { monteCarlo: _removed, ...ngspice } = sky.simulator.ngspice;
  const without = { ...sky, simulator: { ngspice } };
  assert.throws(() => buildNetlist(amp, without, { monteCarlo: { seed: 1 } }), /do not describe manufacturing variation, so Monte Carlo is not available/);
  assert.match(monteCarloUnsupported(without), /SKY130/i);
});

test("complex raw files keep real and imaginary parts", () => {
  const header = ["Title: t", "Plotname: AC Analysis", "Flags: complex", "No. Variables: 2", "No. Points: 3", "Variables:", "\t0\tfrequency\tfrequency grid=3", "\t1\tv(y)\tvoltage", "Binary:\n"].join("\n");
  const values = [1, 0, 0.5, -0.25, 10, 0, 0.125, 2, 100, 0, -3, 4];
  const body = Buffer.alloc(values.length * 8);
  values.forEach((v, i) => body.writeDoubleLE(v, i * 8));
  const realHeader = ["Title: t", "Plotname: Operating Point", "Flags: real", "No. Variables: 1", "No. Points: 1", "Variables:", "\t0\tv(y)\tvoltage", "Binary:\n"].join("\n");
  const real = Buffer.alloc(8);
  real.writeDoubleLE(1.25);
  const plots = parseRaw(Buffer.concat([Buffer.from(header, "latin1"), body, Buffer.from(realHeader, "latin1"), real]));
  assert.equal(plots.length, 2);
  assert.deepEqual(Array.from(plots[0].data[0]), [1, 10, 100]);
  assert.deepEqual(Array.from(plots[0].data[1]), [0.5, 0.125, -3]);
  assert.deepEqual(Array.from(plots[0].imag![1]), [-0.25, 2, 4]);
  assert.equal(plots[1].imag, undefined);
  assert.equal(plots[1].data[0][0], 1.25);
});

/** Samples a transfer function given by its poles (Hz) and DC gain, `per` points per decade. */
function response(gain: number, poles: number[], from: number, to: number, per: number) {
  const freq: number[] = [];
  const re: number[] = [];
  const im: number[] = [];
  const n = Math.round(Math.log10(to / from) * per);
  for (let i = 0; i <= n; i++) {
    const f = from * 10 ** (i / per);
    // gain / prod(1 + j f/p)
    let dr = 1;
    let di = 0;
    for (const p of poles) [dr, di] = [dr - (di * f) / p, di + (dr * f) / p];
    const d = dr * dr + di * di;
    freq.push(f);
    re.push((gain * dr) / d);
    im.push((-gain * di) / d);
  }
  return { freq, ...bode(re, im) };
}

test("gain, bandwidth, unity-gain frequency and phase margin of a single pole", () => {
  const A = 1000;
  const fp = 1e3;
  for (const sign of [1, -1]) {
    const r = response(sign * A, [fp], 1, 1e9, 200);
    const m = acMeasures(r.freq, r.db, r.phase)!;
    close(m.lowGain, 20 * Math.log10(A), 1e-6);
    close(m.bandwidth, fp, 1e-4);
    const fu = fp * Math.sqrt(A * A - 1);
    close(m.unityFreq, fu, 1e-4);
    close(m.phaseMargin, 180 - (Math.atan(fu / fp) * 180) / Math.PI, 1e-4);
    // One pole never reaches 180° of lag.
    assert.equal(m.phaseCrossFreq, null);
    assert.equal(m.gainMargin, null);
    // The response is exactly half power at the pole.
    close(valueAtLog(r.freq, r.db, fp), 20 * Math.log10(A) - HALF_POWER_DB, 1e-5);
  }
});

test("gain margin of three equal poles; phase is unwrapped past 180°", () => {
  const A = 100;
  const fp = 1e4;
  const r = response(A, [fp, fp, fp], 10, 1e8, 400);
  const m = acMeasures(r.freq, r.db, r.phase)!;
  // Each pole contributes 60° at sqrt(3)·fp, where |H| = A / 8.
  close(m.phaseCrossFreq, Math.sqrt(3) * fp, 1e-4);
  close(m.gainMargin, -20 * Math.log10(A / 8), 1e-3);
  // |H| = 1 where (1 + x²)^1.5 = A.
  const x = Math.sqrt(A ** (2 / 3) - 1);
  close(m.unityFreq, x * fp, 1e-4);
  close(m.phaseMargin, 180 - (3 * Math.atan(x) * 180) / Math.PI, 1e-3);
  assert.ok(m.phaseMargin! < 0, "this loop is unstable, so the margin is negative");
  // Far above the poles the lag approaches 270°, which only an unwrapped phase can show.
  close(r.phase[r.phase.length - 1], -270, 1e-3);
  // A gain below 0 dB everywhere has no unity-gain frequency.
  const low = response(0.5, [fp], 10, 1e8, 50);
  assert.equal(acMeasures(low.freq, low.db, low.phase)!.unityFreq, null);
});

test("integrated noise is exact for white and 1/f noise on a coarse grid", () => {
  const freq = [1, 10, 100, 1e3, 1e4, 1e5, 1e6];
  // White: 4 nV/√Hz over 1 Hz..1 MHz.
  close(integrateNoise(freq, freq.map(() => 4e-9)), 4e-9 * Math.sqrt(1e6 - 1), 1e-12);
  // A window that does not fall on grid points.
  close(integrateNoise(freq, freq.map(() => 4e-9), 250, 7.5e4), 4e-9 * Math.sqrt(7.5e4 - 250), 1e-12);
  // Flicker: power density K/f gives K·ln(f2/f1).
  const K = 1e-12;
  close(integrateNoise(freq, freq.map((f) => Math.sqrt(K / f))), Math.sqrt(K * Math.log(1e6)), 1e-9);
  close(integrateNoise(freq, freq.map((f) => Math.sqrt(K / f)), 3, 3e3), Math.sqrt(K * Math.log(1e3)), 1e-9);
  // Flicker plus white is not a single power law, so a coarse grid is only approximate; a fine one converges.
  const fine = Array.from({ length: 6001 }, (_, i) => 10 ** (i / 1000));
  close(integrateNoise(fine, fine.map((f) => Math.sqrt(K / f + 1e-18))), Math.sqrt(K * Math.log(1e6) + 1e-18 * (1e6 - 1)), 1e-6);
  assert.equal(integrateNoise(freq, freq.map(() => 1), 10, 10), 0);
});

test("pole-zero: the .pz line, poles read as frequency and Q, an unstable pole named with what to do", () => {
  const pdk = loadPdk("sky130");
  const net = buildNetlist({ ...amp, analyses: [{ type: "pz", input: "a", output: "y", transfer: "vol" }] }, pdk);
  assert.match(net, /^\.pz a 0 y 0 vol pz$/m);
  assert.match(buildNetlist({ ...amp, analyses: [{ type: "pz", input: "a", inputRef: "vdd", output: "y", transfer: "cur", find: "pol" }] }, pdk), /^\.pz a vdd y 0 cur pol$/m);
  // Two real poles of an RC ladder (rad/s), and a complex pair of Q 2 at 1 MHz.
  const w0 = 2 * Math.PI * 1e6, q = 2;
  const re = -w0 / (2 * q), im = Math.sqrt(w0 * w0 - re * re);
  const plot = { name: "Pole-Zero Analysis", vars: [{ name: "pole(1)" }, { name: "pole(2)" }, { name: "pole(3)" }, { name: "pole(4)" }, { name: "zero(1)" }], data: [[-2618033.99], [-381966.01], [re], [re], [5e9]], imag: [[0], [0], [im], [-im], [0]] };
  const r = readPoleZero([{ name: "Transient Analysis", vars: [], data: [] }, plot])!;
  assert.equal(r.poles.length, 4);
  close(r.poles[0].hz, 381966.01 / (2 * Math.PI), 1e-9);
  assert.equal(r.poles[0].q, 0.5, "a real pole");
  const pair = r.poles.filter((x) => x.im !== 0);
  assert.equal(pair.length, 2);
  close(pair[0].hz, 1e6, 1e-9);
  close(pair[0].q, 2, 1e-9);
  assert.equal(r.stable, true);
  assert.match(r.summary, /Q 2\.00 at 1 MHz.*peaking/);
  assert.equal(r.zeros[0].rhp, true, "a right-half-plane zero is reported as such");
  // The names ngspice's raw reader gives can carry v( … ).
  const unstable = readPoleZero([{ name: "pole-zero analysis", vars: [{ name: "v(pole(1))" }], data: [[1e5]], imag: [[0]] }])!;
  assert.equal(unstable.stable, false);
  assert.match(unstable.summary, /Unstable.*right half plane.*compensation/);
  // RHP complex poles report positive Q = |s|/(2*|re|), negative damping ratio, and rhp: true.
  const rhpPair = readPoleZero([{ name: "Pole-Zero Analysis", vars: [{ name: "pole(1)" }, { name: "pole(2)" }], data: [[1e5], [1e5]], imag: [[2e5], [-2e5]] }])!;
  assert.equal(rhpPair.stable, false);
  assert.equal(rhpPair.poles[0].rhp, true);
  assert.ok(rhpPair.poles[0].q > 0, `Q must stay positive for RHP complex poles (got ${rhpPair.poles[0].q})`);
  close(rhpPair.poles[0].q, Math.hypot(1e5, 2e5) / (2 * 1e5), 1e-9);
  assert.ok(rhpPair.poles[0].damping < 0, "RHP damping ratio is negative");
  assert.equal(readPoleZero([{ name: "AC Analysis", vars: [], data: [] }]), null);
});

test("transient noise: a trnoise source from a density, only on a DC source; engines that lack it say so", () => {
  const pdk = loadPdk("sky130");
  const tn = trnoiseFromDensity(1e-6, 1e9);
  close(tn.rms, 1e-6 * Math.sqrt(1e9));
  close(tn.step, 0.5e-9);
  const withNoise: Circuit = { ...amp, instances: amp.instances.map((i) => (i.id === "IN" ? { ...i, trnoise: tn } : i)), analyses: [{ type: "tran", step: 1e-10, stop: 1e-8 }] };
  assert.match(buildNetlist(withNoise, pdk), /^VIN a 0 dc 0\.9 ac 1 0 trnoise\(0\.0316228 5e-10 0 0\)$/m);
  const pulsed: Circuit = { ...withNoise, instances: withNoise.instances.map((i) => (i.id === "IN" ? { ...i, pulse: { v1: 0, v2: 1, delay: 0, rise: 1e-10, fall: 1e-10, width: 1e-9, period: 2e-9 } } : i)) };
  assert.throws(() => buildNetlist(pulsed, pdk), /transient noise goes on a DC source only/);
  assert.throws(() => trnoiseFromDensity(1e-9, 0), /bandwidth/);

  assert.equal(ENGINE_CAPABILITIES.ngspice.poleZero, true);
  assert.equal(ENGINE_CAPABILITIES.ngspice.transientNoise, true);
  assert.equal(ENGINE_CAPABILITIES.xyce.poleZero, false);
  // Xyce has no .HBNOISE (its parser has no such command): no engine offers a phase-noise analysis.
  for (const e of ["ngspice", "xyce", "vacask"] as const) assert.equal(ENGINE_CAPABILITIES[e].phaseNoise, false, `${e}: no phase noise analysis`);
  assert.equal(ENGINE_CAPABILITIES.xyce.hbMultiTone, true, "Xyce: .HB f1 f2");

  const cell: Cell = inverterCell(pdk);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  const src = cell.parts.find((p) => p.kind === "vsource")!;
  const msgs = (sim: Cell["sim"], c: Cell = cell) => simProblems({ ...c, sim }, pdk).map((x) => x.message);
  const base = { tran: false, stop: 1e-8, step: 1e-11, op: false };
  assert.deepEqual(msgs({ ...base, pz: defaultPz("in", "out") }), []);
  assert.ok(msgs({ ...base, pz: defaultPz("in", "out"), engine: "xyce" }).some((m) => /xyce has no pole-zero analysis\. Choose ngspice/.test(m)));
  assert.ok(msgs({ ...base, ac: { on: true, input: src.name, scale: "dec", points: 10, start: 1, stop: 1e9 }, pz: defaultPz("in", "out") }).some((m) => /Pole-zero runs on its own.*AC/.test(m)));
  assert.ok(msgs({ ...base, pz: defaultPz("in", "in") }).some((m) => /same net/.test(m)));
  const dcCell: Cell = { ...cell, parts: cell.parts.map((p) => (p.kind === "vsource" ? { ...p, wave: { type: "dc", v: 0.9 } } : p)) };
  assert.deepEqual(msgs({ ...base, tran: true, tranNoise: defaultTranNoise(src.name) }, dcCell), []);
  assert.ok(msgs({ ...base, tran: true, tranNoise: defaultTranNoise(src.name) }, { ...cell, parts: cell.parts.map((p) => (p.kind === "vsource" ? { ...p, wave: { type: "pulse", v1: 0, v2: 1, delay: 0, rise: 1e-10, fall: 1e-10, width: 1e-9, period: 2e-9 } } : p)) }).some((m) => /is a pulse source; noise goes on a DC source/.test(m)));
  assert.ok(msgs({ ...base, tran: false, op: true, tranNoise: defaultTranNoise(src.name) }, dcCell).some((m) => /needs the transient analysis/.test(m)));
  assert.ok(msgs({ ...base, tran: true, tranNoise: defaultTranNoise(src.name), engine: "vacask" }, dcCell).some((m) => /vacask cannot add noise/.test(m)));
  // The planner puts the noise on the chosen source, and gives the pole-zero input source an AC value.
  const env = { pdk, project: { ...project, cells: [dcCell] } };
  const noisy = toCircuit({ ...dcCell, sim: { ...base, tran: true, tranNoise: { ...defaultTranNoise(src.name), density: 1e-6, fmax: 1e9 } } }, env).circuit;
  const s = noisy.instances.find((i) => i.id === src.name) as { trnoise?: { rms: number } };
  close(s.trnoise!.rms, tn.rms);
  const pz = toCircuit({ ...dcCell, sim: { ...base, pz: defaultPz("in", "out") } }, env).circuit;
  assert.deepEqual((pz.instances.find((i) => i.id === src.name) as { ac?: unknown }).ac, { mag: 1, phase: 0 });
});

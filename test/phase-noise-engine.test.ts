// Phase noise from transient noise on real ngspice: the trnoise calibration the injection relies
// on (white and 1/f), a transistor's injected noise against ngspice's own `.noise` of the same
// device at the same bias, the ideal LC oscillator against kT / (R·C²·A²·Δω²) with its resistor
// at the top level, inside a block and as the package's resistor, a CMOS ring oscillator with no
// resistor at all (the transistors' own noise, thermal and 1/f), and the stored noise of every
// package against a fresh measurement. A test whose PDK models are not installed is skipped.
//
// Select PDKs with LATCHWORKS_PDKS=sky130,ihp-sg13g2 (default: all packages).

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { findNgspice, runNetlist } from "../core/ngspice.ts";
import { listPdkIds, loadPdk, modelsDir, type LoadedPdk } from "../core/pdk-node.ts";
import { buildNetlist, type Circuit, type Instance } from "../core/netlist.ts";
import { flickerDensity, injectPhaseNoise, mosNoise, pdkResistance, trnoiseFromDensity, whiteDensity } from "../core/device-noise.ts";
import { copySpectra } from "../core/noise-measure.ts";
import { lcTankPhaseNoise, welchPsd } from "../core/rf-phase-noise.ts";
import { findDevice, type PdkDevice } from "../core/pdk.ts";
import { planRuns } from "../app/src/model/run.ts";
import { runPlannedHeadless } from "../tools/cli.ts";
import { measurePdkNoise, storedNoiseMatches } from "../tools/measure-noise.ts";
import { drawCell, vanDerPol } from "./rf-cells.ts";

let ngspice = false;
try {
  findNgspice();
  ngspice = true;
} catch {
  ngspice = false;
}
const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();
const installed = (pdk: LoadedPdk) => existsSync(modelsDir(pdk)) || existsSync(join(pdk.dataDir, "models"));
const skipFor = (pdk: LoadedPdk) => (!ngspice ? "ngspice is not installed" : !installed(pdk) ? `${pdk.id} models are not installed (npm run setup)` : false);
const first = loadPdk(ids[0]);
const db = (x: number) => 10 * Math.log10(x);

/** A column of a transient result resampled every `dt` (trnoise draws exactly on that grid). */
function uniform(plot: { variables: { name: string }[]; data: ArrayLike<number>[] }, name: string, dt: number): Float64Array {
  const t = plot.data[plot.variables.findIndex((v) => v.name.toLowerCase() === "time")];
  const y = plot.data[plot.variables.findIndex((v) => v.name.toLowerCase() === name)];
  assert.ok(t && y, `no ${name} in the result`);
  const n = Math.floor(t[t.length - 1] / dt);
  const out = new Float64Array(n);
  let i = 1;
  for (let k = 0; k < n; k++) {
    const at = k * dt;
    while (i < t.length - 1 && t[i] < at) i++;
    const a = t[i] > t[i - 1] ? (at - t[i - 1]) / (t[i] - t[i - 1]) : 0;
    out[k] = y[i - 1] + a * (y[i] - y[i - 1]);
  }
  return out;
}

/** Mean density over ±`share` around f. */
function around(f: Float64Array, s: Float64Array, at: number, share = 0.1): number {
  let sum = 0, c = 0;
  for (let i = 0; i < f.length; i++) if (f[i] > (1 - share) * at && f[i] < (1 + share) * at) {
    sum += s[i];
    c++;
  }
  assert.ok(c > 0, `no bins around ${at} Hz`);
  return sum / c;
}

test("ngspice trnoise gives the densities the injection asks for: white 2·NA²·NT, 1/f 2·NT·NAMP²·(2πf·NT)^−α", { skip: skipFor(first) }, (t) => {
  const fmax = 5e8;
  const white = trnoiseFromDensity(3e-9, fmax);
  const fl1 = trnoiseFromDensity(0, fmax, { k: 1e-12, alpha: 1 });
  const fl084 = trnoiseFromDensity(0, fmax, { k: 1e-12, alpha: 0.84 });
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: "trnoise",
    ground: "0",
    instances: [
      { id: "W", source: "voltage", conn: { p: "w", n: "0" }, dc: 0, trnoise: white },
      { id: "F", source: "voltage", conn: { p: "f", n: "0" }, dc: 0, trnoise: fl1 },
      { id: "G", source: "voltage", conn: { p: "g", n: "0" }, dc: 0, trnoise: fl084 },
      { id: "RW", passive: "r", conn: { p: "w", n: "0" }, value: 1e3 },
      { id: "RF", passive: "r", conn: { p: "f", n: "0" }, value: 1e3 },
      { id: "RG", passive: "r", conn: { p: "g", n: "0" }, value: 1e3 },
    ],
    analyses: [{ type: "tran", step: white.step, stop: 4e-4 }],
  };
  const r = runNetlist(buildNetlist(circuit, first, { save: "nets" }), first);
  const dt = white.step;
  const results: string[] = [];
  // Bands wide enough to average Welch bins; at 300 kHz (±25 %) only a couple of 61 kHz bins
  // fall in the band, so single-run Welch scatter is ~0.5 dB (1.8 dB is >3σ while catching any
  // factor-of-2 / 3 dB calibration error).
  for (const [col, expect, offsets, tol, share] of [
    ["v(w)", (_f: number) => 9e-18, [1e6, 1e7, 1e8], 0.8, 0.5],
    ["v(f)", (f: number) => 1e-12 / f, [3e5, 1e6, 3e6], 1.8, 0.25],
    ["v(g)", (f: number) => 1e-12 / f ** 0.84, [3e5, 1e6, 3e6], 1.8, 0.25],
  ] as const) {
    const { f, psd } = welchPsd(uniform(r.plots[0], col, dt), 1 / dt, 32);
    for (const at of offsets) {
      const err = db(around(f, psd, at, share)) - db(expect(at));
      results.push(`${col} ${at}: ${err.toFixed(2)} dB`);
      assert.ok(Math.abs(err) < tol, results.join("; "));
    }
  }
  t.diagnostic(results.join("; "));
  // The formulas the injection uses.
  assert.ok(Math.abs(db(whiteDensity(white.rms, white.step)) - db(9e-18)) < 1e-9);
  assert.ok(Math.abs(db(flickerDensity(fl084.amp!, fl084.step, 0.84, 1e6)) - db(1e-12 / 1e6 ** 0.84)) < 1e-9);
});

/** An NMOS of the package held at Vgs, Vds by sources, the drain through `VD`. */
function biasedMos(dev: PdkDevice, vgs: number, vds: number): Instance[] {
  const pin = (role: string) => dev.pins.find((p) => p.role === role)!.name;
  return [
    { id: "M1", device: dev.id, conn: { [pin("drain")]: "d", [pin("gate")]: "g", [pin("source")]: "0", [pin("bulk")]: "0" }, params: { w: 2, l: 0.5 } },
    { id: "VG", source: "voltage", conn: { p: "g", n: "0" }, dc: vgs },
    { id: "VD", source: "voltage", conn: { p: "dd", n: "0" }, dc: vds },
  ];
}

for (const id of ids) {
  const pdk = loadPdk(id);
  const nmos = findDevice(pdk, "nmos");
  test(`${id} ${nmos.id}: the injected drain noise matches ngspice's own .noise of the device at the same bias (thermal and 1/f)`, { skip: skipFor(pdk) }, (tc) => {
    const vdd = pdk.supplies[nmos.supply].nominal;
    const vgs = 0.6 * vdd, vds = 0.5 * vdd;
    // ngspice's .noise: the drain current through a 1 Ω CCVS.
    const ac: Circuit = {
      format: "latchworks.circuit/0",
      name: "ac",
      ground: "0",
      instances: [
        ...biasedMos(nmos, vgs, vds).map((i) => (i.id === "VG" ? { ...i, ac: { mag: 1 } } : i.id === "M1" ? { ...i, id: "pnq0" } : i)),
        { id: "H0", controlled: "ccvs", conn: { p: "n0", n: "0", cp: "d", cn: "dd" }, gain: 1 },
      ],
      analyses: [{ type: "op" }, { type: "noise", output: "n0", input: "VG", scale: "dec", points: 10, start: 1e5, stop: 3e8 }],
    };
    const r = runNetlist(buildNetlist(ac, pdk, { temperature: 27, save: "all" }).replace(/^(\.noise .*)$/m, "$1 1"), pdk);
    const nz = r.plots.find((p) => p.variables.some((v) => v.name === "onoise_spectrum"))!;
    const op = r.plots.find((p) => p.variables.some((v) => v.name.toLowerCase() === "i(vvd)"))!;
    const idc = Math.abs(op.data[op.variables.findIndex((v) => v.name.toLowerCase() === "i(vvd)")][0]);
    const { f: fn, s } = copySpectra(nz, 1);
    const spice = (at: number) => {
      const i = fn.findIndex((x) => x >= at * 0.999);
      return s[0][i];
    };
    // The transient with the injection, the drain held by VD through a 0 V source: its current's spectrum.
    const fmax = 1e9;
    const tran: Circuit = {
      format: "latchworks.circuit/0",
      name: "tran",
      ground: "0",
      instances: [...biasedMos(nmos, vgs, vds), { id: "VS", source: "voltage", conn: { p: "dd", n: "d" }, dc: 0 }],
      analyses: [{ type: "tran", step: 1 / (2 * fmax), stop: 4e-4 }],
      options: { maxStep: 1 / (2 * fmax) },
    };
    const { circuit: noisy, injection } = injectPhaseNoise(tran, pdk, { fmax, scale: 1, celsius: 27, stop: 4e-4 });
    assert.equal(injection.mos, 1);
    const t = runNetlist(buildNetlist(noisy, pdk, { temperature: 27, save: "nets" }), pdk);
    const dt = 1 / (2 * fmax);
    const { f, psd } = welchPsd(uniform(t.plots[0], "i(vvs)", dt), 1 / dt, 16);
    const model = mosNoise(nmos.noise as Extract<NonNullable<PdkDevice["noise"]>, { kind: "mos" }>, 2, 0.5, 1, idc);
    const lines: string[] = [];
    // [transient − model, model − ngspice, allowed transient scatter]: at 300 kHz only a few Welch
    // bins fall in the band and the 1/f source dominates, so one run scatters as the trnoise
    // calibration test above allows (1.8 dB); a factor-of-2 error (3 dB) still fails.
    const errs: [number, number, number][] = [];
    for (const at of [3e5, 1e6, 1e7, 1e8]) {
      const tr = db(around(f, psd, at, 0.25));
      const sp = db(spice(at));
      const md = db(model.thermal + model.flicker1Hz / at ** model.ef);
      lines.push(`${at} Hz: transient ${tr.toFixed(1)}, model ${md.toFixed(1)}, ngspice .noise ${sp.toFixed(1)} dB(A²/Hz)`);
      errs.push([tr - md, md - sp, at < 1e6 ? 1.8 : 1.5]);
    }
    tc.diagnostic(lines.join("; "));
    // The injection draws its model's density, and the model is the device's own noise.
    assert.ok(errs.every(([a, , tol]) => Math.abs(a) < tol), lines.join("; "));
    assert.ok(errs.every(([, b]) => Math.abs(b) < 1), lines.join("; "));
  });
}

test("ideal LC oscillator: the resistor's noise at the top level, inside a block and as the package's resistor all give kT / (R·C²·A²·Δω²)", { skip: skipFor(first) }, async (t) => {
  const pdk = first;
  const c = 1e-9;
  const sim = { tran: true, stop: 1.1e-3, step: 4e-9, op: false, uic: true, ic: [{ net: "out", value: 1 }], options: { maxStep: 4e-9 }, pnoise: { on: true, output: "out", settle: 1e-4, scale: 1000, offsets: [3e4, 5e4, 1e5, 2e5] } };
  const { cell, env } = vanDerPol(pdk, { l: 1e-6, c, r: 1e3, amplitude: 1, sim });
  // The package resistor nearest 1 kΩ at its default width.
  const res = pdk.devices.find((d) => d.kind === "resistor" && d.noise?.kind === "resistor" && !d.params.l.choices && d.pins.every((p) => ["plus", "minus", "substrate"].includes(p.role)))!;
  const rn = res.noise as Extract<NonNullable<PdkDevice["noise"]>, { kind: "resistor" }>;
  const w = res.params.w.choices ? res.params.w.choices[res.params.w.choices.length - 1] : res.params.w.default;
  const l = Math.min(Math.max((1e3 * (w - rn.resistance.dw) - rn.resistance.rc) / rn.resistance.rsh, res.params.l.min ?? 0), res.params.l.max ?? Infinity);
  const rPdk = pdkResistance(rn, w, l, 1);
  const variants: { name: string; r: number; transform: (c: Circuit) => Circuit }[] = [
    { name: "top level", r: 1e3, transform: (x) => x },
    {
      name: "in a block",
      r: 1e3,
      transform: (x) => ({
        ...x,
        subcircuits: [...(x.subcircuits ?? []), { name: "cell_rblk", ports: ["a", "b"], instances: [{ id: "R1", passive: "r", conn: { p: "a", n: "b" }, value: 1e3 }] }],
        instances: x.instances.map((i) => ("passive" in i && i.id === "R1" ? { id: "X1", block: "cell_rblk", nets: [i.conn.p, i.conn.n] } : i)),
      }),
    },
    {
      name: `as ${res.id}`,
      r: rPdk,
      transform: (x) => ({
        ...x,
        instances: x.instances.map((i) => ("passive" in i && i.id === "R1" ? { id: "R1", device: res.id, conn: Object.fromEntries(res.pins.map((p) => [p.name, p.role === "plus" ? i.conn.p : "0"])), params: { w, l, m: 1 } } : i)),
      }),
    },
  ];
  for (const v of variants) {
    const plan = planRuns(cell, env, { corner: pdk.simulator.ngspice.defaultCorner, transform: v.transform });
    const inj = plan.runs[0].pnoise!.injection!;
    assert.equal(inj.resistors + inj.pdkResistors, 1, `${v.name}: one resistor with noise`);
    const out = await runPlannedHeadless(plan.runs[0], pdk);
    const pn = out.phaseNoise;
    assert.ok(pn, `${v.name}: ${out.warnings.join("; ")}${out.log}`);
    assert.deepEqual(pn.warnings, []);
    const err = pn.at.map((a) => a.dbcHz - lcTankPhaseNoise(v.r, c, pn.amplitude, a.offset));
    t.diagnostic(`${v.name} (R ${v.r.toPrecision(4)} Ω): L − theory ${err.map((e) => e.toFixed(2)).join(", ")} dB at ${pn.at.map((a) => a.offset).join(", ")} Hz`);
    const mean = err.reduce((s, e) => s + e, 0) / err.length;
    assert.ok(Math.abs(mean) < 2.5, `${v.name}: L(Δf) − theory ${err.map((e) => e.toFixed(2)).join(", ")} dB`);
    assert.ok(err.every((e) => Math.abs(e) < 5), `${v.name}: each offset within 5 dB: ${err.map((e) => e.toFixed(2)).join(", ")}`);
  }
});

test("an LC oscillator on IHP's spiral inductor: the coil's own loss gives kT·Re(Y)/(C²·A²·Δω²)", { skip: !ids.includes("ihp-sg13g2") ? "IHP SG13G2 not selected" : skipFor(loadPdk("ihp-sg13g2")) }, async (t) => {
  const pdk = loadPdk("ihp-sg13g2");
  const coil = findDevice(pdk, "inductor2");
  const conn = { la: "a", lb: "0", sub: "0" };
  // The coil's admittance from an AC run of its model; the tank resonates where C cancels its susceptance.
  const c = 3.9e-12;
  const ac: Circuit = { name: "coil", instances: [{ id: "LC", device: coil.id, conn }, { id: "IA", source: "current", conn: { p: "0", n: "a" }, dc: 0, ac: { mag: 1 } }], analyses: [{ type: "ac", scale: "lin", points: 2001, start: 1e9, stop: 5e9 }] };
  const plot = runNetlist(buildNetlist(ac, pdk, { corner: pdk.simulator.ngspice.defaultCorner }), pdk).plots[0];
  const col = (re: RegExp) => plot.variables.findIndex((v) => re.test(v.name));
  const fi = col(/^freq/i), ai = col(/^v\(a\)$/i);
  const f = [...plot.data[fi]];
  const y = f.map((_, i) => { const re = plot.data[ai][i], im = plot.imag![ai][i], m = re * re + im * im; return { g: re / m, b: -im / m }; });
  const k = y.findIndex((v, i) => i > 0 && y[i - 1].b + 2 * Math.PI * f[i - 1] * c < 0 && v.b + 2 * Math.PI * f[i] * c >= 0);
  assert.ok(k > 0, "the coil resonates with C between 1 and 5 GHz");
  const f0 = f[k], g = y[k].g;
  // A noiseless cubic negative conductance half again the coil's loss; the coil is the only noise.
  const amplitude = 0.5, g1 = 1.5 * g, g3 = ((4 / 3) * (g1 - g)) / (amplitude * amplitude);
  const sim = { tran: true, stop: 1.05e-6, step: 4e-12, op: false, uic: true, ic: [{ net: "out", value: 0.4 }], options: { maxStep: 4e-12 }, pnoise: { on: true, output: "out", settle: 5e-8, scale: 10, offsets: [2e7, 5e7, 1e8] } };
  const { cell, env } = drawCell(pdk, "coilvdp", sim as never, [
    { proto: { kind: "device", name: "LC", device: coil.id, params: {} } as never, nets: { la: "out", lb: "0", sub: "0" } },
    { proto: { kind: "cap", name: "C1", value: c }, nets: { p: "out", n: "0" } },
    { proto: { kind: "bsource", name: "B1", behavKind: "current", expr: `-${g1}*V(out)+${g3}*V(out)^3` } as never, nets: { p: "out", n: "0" } },
  ]);
  const plan = planRuns(cell, env, { corner: pdk.simulator.ngspice.defaultCorner });
  const inj = plan.runs[0].pnoise!.injection!;
  assert.deepEqual([inj.inductors, inj.resistors, inj.pdkResistors], [1, 0, 0]);
  const out = await runPlannedHeadless(plan.runs[0], pdk);
  const pn = out.phaseNoise;
  assert.ok(pn, `${out.warnings.join("; ")}${out.log}`);
  assert.ok(Math.abs(pn.fOsc / f0 - 1) < 0.02, `oscillates at ${pn.fOsc} Hz, the tank resonates at ${f0} Hz`);
  const err = pn.at.map((a) => a.dbcHz - lcTankPhaseNoise(1 / g, c, pn.amplitude, a.offset));
  t.diagnostic(`f0 ${(f0 / 1e9).toFixed(3)} GHz, Rp ${(1 / g).toFixed(1)} Ω, A ${pn.amplitude.toFixed(3)} V: L − theory ${err.map((e) => e.toFixed(2)).join(", ")} dB at ${pn.at.map((a) => a.offset).join(", ")} Hz`);
  const mean = err.reduce((sum, e) => sum + e, 0) / err.length;
  assert.ok(Math.abs(mean) < 2.5, `L(Δf) − theory ${err.map((e) => e.toFixed(2)).join(", ")} dB`);
});

/** A five-stage CMOS ring with a load capacitor per stage and no resistor at all. */
function ring(pdk: LoadedPdk, size: { wn: number; wp: number; l: number }, sim: Record<string, unknown>) {
  const n = findDevice(pdk, "nmos"), p = findDevice(pdk, "pmos");
  const vdd = pdk.supplies[n.supply].nominal;
  const parts: Parameters<typeof drawCell>[3] = [{ proto: { kind: "vsource", name: "VDD", wave: { type: "dc", v: vdd } }, nets: { p: "vdd", n: "0" } }];
  for (let k = 0; k < 5; k++) {
    const a = `n${k}`, b = `n${(k + 1) % 5}`;
    parts.push({ proto: { kind: "device", name: `MP${k}`, device: p.id, params: { w: size.wp, l: size.l } }, nets: { d: b, g: a, s: "vdd", b: "vdd" } });
    parts.push({ proto: { kind: "device", name: `MN${k}`, device: n.id, params: { w: size.wn, l: size.l } }, nets: { d: b, g: a, s: "0", b: "0" } });
    parts.push({ proto: { kind: "cap", name: `C${k}`, value: 1e-13 }, nets: { p: b, n: "0" } });
  }
  return drawCell(pdk, "ring", sim as never, parts);
}

const sky = ids.includes("sky130") ? loadPdk("sky130") : null;
/** Offsets from 1 to 10 MHz the ring's thermal slope is fitted over. */
const DECADE = [1e6, 1.5e6, 2e6, 3e6, 5e6, 7e6, 1e7];

test("sky130 CMOS ring oscillator, no resistor: the transistors' own thermal and 1/f noise give its phase noise", { skip: !sky ? "SKY130 not selected" : skipFor(sky) }, async (t) => {
  const pdk = sky!;
  const stop = 40e-6, step = 1e-10;
  const sim = (pnoise: Record<string, unknown>) => ({ tran: true, stop, step, op: false, uic: true, ic: [{ net: "n0", value: 0 }], options: { maxStep: step }, pnoise: { on: true, output: "n0", settle: stop / 10, scale: 10, offsets: [3e5, ...DECADE], ...pnoise } });
  const size = { wn: 0.42, wp: 0.42, l: 0.15 };
  const run = async (pnoise: Record<string, unknown>) => {
    const { cell, env } = ring(pdk, size, sim(pnoise));
    const plan = planRuns(cell, env, { corner: "tt" });
    const out = await runPlannedHeadless(plan.runs[0], pdk);
    assert.ok(out.phaseNoise, out.warnings.join("; "));
    return out.phaseNoise;
  };
  const [all, thermal, none] = await Promise.all([run({}), run({ flicker: false }), run({ devices: false })]);
  assert.equal(all.injection?.mos, 10);
  assert.equal(all.injection?.flicker, 10);
  assert.equal(all.injection?.resistors, 0);
  assert.equal(thermal.injection?.flicker, 0);
  assert.ok(all.fOsc > 1e7 && all.fOsc < 1e9, `f_osc ${all.fOsc}`);
  const at = (pn: typeof all, o: number) => pn.at.find((a) => a.offset === o)!.dbcHz;
  for (const [name, pn] of [["thermal + 1/f", all], ["thermal", thermal], ["no device noise", none]] as const) t.diagnostic(`${name}: f0 ${(pn.fOsc / 1e6).toFixed(2)} MHz, ${pn.at.map((a) => `${a.offset / 1e6} MHz ${a.dbcHz.toFixed(1)}`).join(", ")} dBc/Hz, accumulated jitter ${(pn.jitter.accumulatedRms * 1e12).toFixed(1)} ps`);
  // The transistors' thermal noise: about −20 dB/decade from 1 to 10 MHz, and far above the simulator's own noise.
  // A line through seven offsets of the decade: two points alone scatter by several dB (eight Welch
  // averages over 36 µs), which made this slope miss its range on some runs.
  const xs = DECADE.map((o) => Math.log10(o)), ys = DECADE.map((o) => at(thermal, o));
  const xm = xs.reduce((a, v) => a + v, 0) / xs.length, ym = ys.reduce((a, v) => a + v, 0) / ys.length;
  const slope = xs.reduce((a, v, i) => a + (v - xm) * (ys[i] - ym), 0) / xs.reduce((a, v) => a + (v - xm) ** 2, 0);
  assert.ok(slope < -16 && slope > -24, `thermal: ${slope.toFixed(1)} dB/decade (${DECADE.map((o) => at(thermal, o).toFixed(1)).join(", ")} dBc/Hz)`);
  assert.match(none.warnings.join(" "), /Nothing in the circuit had noise/);
  assert.ok(at(thermal, 1e6) > at(none, 1e6) + 20, `device noise ${at(thermal, 1e6)} vs none ${at(none, 1e6)}`);
  // 1/f noise adds at low offsets (up-converted into 1/Δf³) and hardly at high ones.
  const low = at(all, 3e5) - at(thermal, 3e5);
  const high = at(all, 1e7) - at(thermal, 1e7);
  assert.ok(low > 3, `1/f noise at 300 kHz: +${low.toFixed(1)} dB`);
  assert.ok(low > high + 2, `more at 300 kHz (+${low.toFixed(1)} dB) than at 10 MHz (+${high.toFixed(1)} dB)`);
  // The accumulated jitter, set by the lowest offsets, grows with the 1/f noise.
  assert.ok(all.jitter.accumulatedRms > thermal.jitter.accumulatedRms, `accumulated jitter ${all.jitter.accumulatedRms} vs ${thermal.jitter.accumulatedRms}`);
});

for (const id of ids) {
  const pdk = loadPdk(id);
  test(`${id}: the stored noise of every transistor and resistor is what its models give now`, { skip: skipFor(pdk) }, async () => {
    const report = await measurePdkNoise(pdk);
    assert.deepEqual(report.errors, []);
    assert.ok(storedNoiseMatches(report), `run node tools/measure-noise.ts ${id} --write`);
  });
}

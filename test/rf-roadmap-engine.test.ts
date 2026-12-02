// The RF roadmap features against native ngspice: IHP SG13G2's MOS varactor through the
// MOSVAR OSDI plug-in (its C-V curve, the LC VCO tuned by it), load-pull by coherent transient
// (a through connection against the mismatch formula, the PA template on every PDK) and
// oscillator phase noise from transient noise (an ideal LC oscillator against Leeson, the IHP
// VCO). A test whose PDK models or plug-in are not installed is skipped.
//
// Select PDKs with LATCHWORKS_PDKS=sky130,ihp-sg13g2 (default: all packages).

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { findNgspice } from "../core/ngspice.ts";
import { listPdkIds, loadPdk, modelsDir, pluginPath, type LoadedPdk } from "../core/pdk-node.ts";
import { templateProject } from "../core/model/templates.ts";
import type { Project } from "../core/model/types.ts";
import { lcTankPhaseNoise } from "../core/rf-phase-noise.ts";
import { planRuns } from "../app/src/model/run.ts";
import { loadPullOfPlots } from "../app/src/model/rf-results.ts";
import { column, plotKind } from "../app/src/model/results.ts";
import { runCli, runPlannedHeadless, writeProjectDir } from "../tools/cli.ts";
import { drawCell, throughPorts, vanDerPol } from "./rf-cells.ts";

let ngspice = false;
try {
  findNgspice();
  ngspice = true;
} catch {
  ngspice = false;
}
const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();
const installed = (pdk: LoadedPdk) => existsSync(modelsDir(pdk)) || existsSync(join(pdk.dataDir, "models"));
const root = mkdtempSync(join(tmpdir(), "latchworks-rf-roadmap-"));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const saved = (project: Project) => {
  const dir = join(root, `p${dirs++}`);
  writeProjectDir(dir, project);
  return dir;
};

const ihp = ids.includes("ihp-sg13g2") ? loadPdk("ihp-sg13g2") : null;
const mosvar = ihp?.simulator.ngspice.plugins.find((p) => p.id === "mosvar");
const varactorReady = !!ihp && !!mosvar && ngspice && installed(ihp) && existsSync(pluginPath(ihp, mosvar));
const varactorSkip = !ngspice ? "ngspice is not installed" : !ihp ? "IHP SG13G2 not selected" : !varactorReady ? "the MOSVAR plug-in is not built (npm run setup)" : false;

// ---------- IHP's MOS varactor ----------

test("IHP sg13_hv_svaricap: the capacitance falls monotonically as the well rises (MOSVAR OSDI)", { skip: varactorSkip }, async () => {
  const pdk = ihp!;
  const f = 10e6;
  // Both gates on one AC source at the tank's DC level; the well stepped by VW.
  const { cell, env } = drawCell(pdk, "cv", { tran: false, stop: 1e-6, step: 1e-9, op: false, ac: { on: true, input: "VG", scale: "lin", points: 2, start: f, stop: 2 * f }, sweep: { on: true, target: "VW", start: -0.5, stop: 2.5, count: 7, scale: "lin" } }, [
    { proto: { kind: "device", name: "CV1", device: "sg13_hv_svaricap", params: { w: 9.74, l: 0.8, nx: 10, m: 1 } }, nets: { g1: "g", g2: "g", w: "w", bn: "0" } },
    { proto: { kind: "vsource", name: "VG", wave: { type: "dc", v: 1.2 }, ac: { mag: 1, phase: 0 } }, nets: { p: "g", n: "0" } },
    { proto: { kind: "vsource", name: "VW", wave: { type: "dc", v: 0 } }, nets: { p: "w", n: "0" } },
  ]);
  const plan = planRuns(cell, env, { corner: "tt" });
  assert.match(plan.runs[0].netlist, /sg13_hv_svaricap/);
  const caps: number[] = [];
  for (const planned of plan.runs) {
    const out = await runPlannedHeadless(planned, pdk);
    const ac = out.plots.find((p) => plotKind(p) === "ac");
    assert.ok(ac, out.log);
    const im = ac.imag?.[ac.vars.findIndex((v) => v.name === "i(vvg)")];
    assert.ok(im, `i(vvg) in ${ac.vars.map((v) => v.name).join(", ")}`);
    caps.push(-im[0] / (2 * Math.PI * f));
  }
  for (let i = 1; i < caps.length; i++) assert.ok(caps[i] < caps[i - 1] * 1.001, `C falls with the well voltage: ${caps.map((c) => (c * 1e15).toFixed(1)).join(", ")} fF`);
  assert.ok(caps[0] > 1.6 * caps[caps.length - 1], `a useful tuning ratio: ${(caps[0] / caps[caps.length - 1]).toFixed(2)}`);
  assert.ok(caps[0] > 200e-15 && caps[0] < 2e-12, `two gates of 10 × 9.74 × 0.8 µm: ${caps[0]}`);
});

test("IHP rf_lc_vco: oscillates on the real varactor, and VTUNE tunes it", { skip: varactorSkip }, async () => {
  const pdk = ihp!;
  const freqs: number[] = [];
  for (const v of [0, 3]) {
    const project = templateProject("rf_lc_vco", pdk);
    const cell = project.cells[0];
    assert.ok(cell.parts.some((p) => p.kind === "device" && p.device === "sg13_hv_svaricap"));
    for (const p of cell.parts) if (p.name === "VTUNE") p.wave = { type: "dc", v };
    const sim = await runCli(["sim", saved(project), "--json"]);
    assert.equal(sim.code, 0, sim.stdout + sim.stderr);
    const r = JSON.parse(sim.stdout).cells[0];
    const freq = Object.values(r.measurements as Record<string, { value: number | null }>)[0].value;
    assert.ok(freq !== null && freq > 2e9 && freq < 3.5e9, `oscillation frequency ${freq}`);
    for (const m of Object.values(r.measurements as Record<string, { value: number | null }>)) assert.notEqual(m.value, null);
    freqs.push(freq);
  }
  assert.ok(freqs[1] > freqs[0] * 1.04, `the well up lowers C and raises f: ${freqs.join(" → ")}`);
});

// ---------- load-pull ----------

test("load-pull by transient: a 50 Ω source into Γ_L delivers Pavs·(1 − |Γ_L|²)", { skip: !ngspice && "ngspice is not installed" }, async () => {
  const pdk = loadPdk(ids[0]);
  const { cell, env } = throughPorts(pdk, { powerDbm: -10, freq: 1e9, sim: { tran: true, stop: 30e-9, step: 5e-12, op: false, loadPull: { on: true, port: "P2", f0: 1e9, grid: "polar", magMax: 0.8, rings: 2, spokes: 6 } } });
  const plan = planRuns(cell, env, { corner: pdk.simulator.ngspice.defaultCorner });
  const plots = [];
  for (const planned of plan.runs) plots.push(...(await runPlannedHeadless(planned, pdk)).plots.map((p) => ({ ...p, run: planned.run })));
  const a = await loadPullOfPlots(plots, cell, env);
  assert.equal(a.points.length, 13);
  for (const p of a.points) {
    const want = 10 * Math.log10(1 - (p.gamma.re ** 2 + p.gamma.im ** 2));
    assert.ok(Math.abs(p.gainDb - want) < 0.05, `G_T at Γ ${p.gamma.re.toFixed(2)}${p.gamma.im >= 0 ? "+" : ""}${p.gamma.im.toFixed(2)}j: ${p.gainDb.toFixed(3)} dB, mismatch formula ${want.toFixed(3)} dB`);
  }
  assert.ok(Math.hypot(a.optPout!.gamma.re, a.optPout!.gamma.im) < 1e-9, "the matched load is the optimum");
  assert.equal(a.optPae, null, "no supply, no PAE");
  assert.ok(a.poutContours.every((c) => c.lines.length > 0), "Pout contours around the centre");
});

for (const id of ids) {
  const pdk = loadPdk(id);
  test(`${id}: load-pull of the class-AB PA template finds Γopt for Pout and PAE`, { skip: !ngspice ? "ngspice is not installed" : !installed(pdk) ? `${id} is not installed` : false }, async () => {
    const project = templateProject("rf_pa", pdk);
    const cell = project.cells[0];
    cell.sim = { ...cell.sim, tran: true, op: false, stop: 12e-9, step: 2e-12, sp: undefined, loadPull: { on: true, port: "P2", f0: 2.4e9, grid: "polar", magMax: 0.6, rings: 3, spokes: 8 } };
    for (const p of cell.parts) if (p.name === "P1") p.powerDbm = 0;
    cell.specs = undefined;
    const sim = await runCli(["sim", saved(project), "--json"]);
    assert.equal(sim.code, 0, sim.stdout + sim.stderr);
    const r = JSON.parse(sim.stdout).cells[0];
    assert.equal(r.runs, 25);
    const lp = r.loadPull;
    assert.ok(lp?.optimumPout && lp.optimumPae, JSON.stringify(lp));
    assert.equal(lp.points.length, 25);
    for (const p of lp.points) {
      assert.ok(Number.isFinite(p.poutDbm) && p.pdcMw > 0, JSON.stringify(p));
      assert.ok(p.drainEffPct > 0 && p.drainEffPct < 100 && p.paePct < p.drainEffPct, JSON.stringify(p));
    }
    const pouts = lp.points.map((p: { poutDbm: number }) => p.poutDbm);
    assert.ok(Math.max(...pouts) - Math.min(...pouts) > 0.5, "the load moves the output power");
    assert.deepEqual(lp.poutContoursDbm.map((l: number) => Number((lp.optimumPout.poutDbm - l).toFixed(2))), [1, 2, 3]);
  });
}

// ---------- phase noise ----------

test("transient-noise phase noise of an ideal LC oscillator matches kT / (R·C²·A²·Δω²)", { skip: !ngspice && "ngspice is not installed" }, async () => {
  const pdk = loadPdk(ids[0]);
  const r = 1e3, c = 1e-9;
  const sim = { tran: true, stop: 1.1e-3, step: 4e-9, op: false, uic: true, ic: [{ net: "out", value: 1 }], options: { maxStep: 4e-9 }, pnoise: { on: true, output: "out", settle: 1e-4, scale: 1000, offsets: [3e4, 5e4, 1e5, 2e5] } };
  const { cell, env } = vanDerPol(pdk, { l: 1e-6, c, r, amplitude: 1, sim });
  const plan = planRuns(cell, env, { corner: pdk.simulator.ngspice.defaultCorner });
  const out = await runPlannedHeadless(plan.runs[0], pdk);
  const pn = out.phaseNoise;
  assert.ok(pn, out.warnings.join("; ") + out.log);
  assert.ok(Math.abs(pn.fOsc - 1 / (2 * Math.PI * Math.sqrt(1e-6 * c))) < 0.01 * pn.fOsc, `f_osc ${pn.fOsc}`);
  assert.ok(Math.abs(pn.amplitude - 1) < 0.05, `amplitude ${pn.amplitude}`);
  assert.equal(pn.at.length, 4);
  const err = pn.at.map((a) => a.dbcHz - lcTankPhaseNoise(r, c, pn.amplitude, a.offset));
  const mean = err.reduce((s, e) => s + e, 0) / err.length;
  assert.ok(Math.abs(mean) < 2.5, `L(Δf) − theory: ${err.map((e) => e.toFixed(2)).join(", ")} dB`);
  assert.ok(err.every((e) => Math.abs(e) < 5), `each offset within 5 dB: ${err.map((e) => e.toFixed(2)).join(", ")}`);
  // The plot reads as phase noise over the offset frequency.
  const plot = out.plots.find((p) => p.vars.some((v) => v.name === "phase_noise"));
  assert.ok(plot && plotKind(plot) === "noise");
  assert.ok(column(plot, "phase_noise")!.every((v) => v < -100), "the noise scale is taken off");
});

test("IHP rf_lc_vco: phase noise from transient noise on ngspice, −20 dB/decade, with jitter and FoM", { skip: varactorSkip }, async () => {
  const project = templateProject("rf_lc_vco", ihp!);
  const cell = project.cells[0];
  cell.sim = { ...cell.sim, stop: 1.2e-6, step: 5e-12, options: { maxStep: 5e-12 }, pnoise: { on: true, output: "outp", ref: "outn", settle: 10e-9, scale: 10, offsets: [2e7, 1e8] } };
  cell.specs = { measurements: [{ id: "m1", name: "Phase noise at 100 MHz", analysis: "tran", kind: "hb_pnoise", at: 1e8, max: -100 }], matrix: {} };
  const sim = await runCli(["sim", saved(project), "--json"]);
  assert.equal(sim.code, 0, sim.stdout + sim.stderr);
  const r = JSON.parse(sim.stdout).cells[0];
  const pn = r.phaseNoise;
  assert.ok(pn, JSON.stringify(r));
  assert.ok(pn.fOscHz > 2e9 && pn.fOscHz < 3.5e9, `f_osc ${pn.fOscHz}`);
  assert.equal(pn.phaseNoiseDbcHz.length, 2);
  const [a, b] = pn.phaseNoiseDbcHz.map((x: { dbcHz: number }) => x.dbcHz);
  assert.ok(a < -100 && a > -190, `L(20 MHz) ${a}`);
  assert.ok(Math.abs(b - a - 20 * Math.log10(2e7 / 1e8)) < 4, `about −20 dB/decade: ${a} → ${b}`);
  assert.ok(pn.jitter.periodRmsS > 0 && pn.jitter.periodRmsS < 1e-12, `period jitter ${pn.jitter.periodRmsS}`);
  assert.ok(pn.fomDb?.length === 2 && pn.fomDb[0].dB < -150, `FoM ${JSON.stringify(pn.fomDb)}`);
  assert.ok(Math.abs(r.measurements.m1.value - b) < 0.05, `the phase-noise spec reads the ngspice result: ${JSON.stringify(r.measurements.m1)} vs ${b}`);
});

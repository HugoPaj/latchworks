// RF phase 2: matching synthesis (core/rf-match.ts), power sweeps, tone extraction and
// load-pull contours (core/rf-sweeps.ts), RF device sizing (core/rf-char.ts), Xyce oscillator HB
// directives (and that HB noise, which Xyce does not have, is refused), complex port impedances, the RF power sweep target,
// the power-sweep and phase-noise spec kinds, the RF lint rules, the IHP varactor and the three
// RF starter templates on every PDK. ngspice runs only when it is installed.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { loadPdk, modelsDir } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import {
  allMatchSolutions,
  insertMatchNetwork,
  matchTrajectory,
  networkInput,
  portImpedanceFromSparams,
  synthesizeLMatch,
  synthesizePiMatch,
  synthesizeStubMatch,
  synthesizeTMatch,
} from "../core/rf-match.ts";
import { analyzePowerSweep, averagePower, dbmToWatts, extractToneFromTransient, loadPullContours, loadPullGrid, wattsToDbm, type PowerSweepPoint } from "../core/rf-sweeps.ts";
import { buildAnalyticalRfTable, characterizeRfNgspice, gmFromS, rfDevices, rfPointFromPlots, sizeForRfTarget } from "../core/rf-char.ts";
import { phaseNoiseAt, dbm } from "../core/harmonic-balance.ts";
import { adaptForXyce, buildHarmonicBalanceDirective, SIMULATOR_META } from "../core/simulators.ts";
import { buildNetlist } from "../core/netlist.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { runChecks } from "../core/model/checks.ts";
import { powerSweepPort, powerSweepTarget, simProblems, sweepChoices, toAnalyses } from "../core/model/analyses.ts";
import { STARTER_TEMPLATES, templateProject } from "../core/model/templates.ts";
import type { Cell, Measurement, Project } from "../core/model/types.ts";
import type { Env } from "../core/model/symbols.ts";
import { runAnalogLint } from "../core/analog-lint.ts";
import { findNgspice } from "../core/ngspice.ts";
import { kindOf, measureAll, type EvalContext } from "../app/src/model/specs.ts";
import type { Family, ResultSet } from "../app/src/model/results.ts";
import { yToS2, type Complex } from "../core/rf.ts";

const PDKS = ["sky130", "gf180mcu", "ihp-sg13g2"].map((id) => loadPdk(id));
const ihp = PDKS[2];
const envOf = (project: Project, pdk: Pdk): Env => ({ pdk, project });
const close = (a: number | null | undefined, b: number, tol: number, what = "") => {
  assert.ok(a !== null && a !== undefined && Number.isFinite(a), `${what} is ${a}`);
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b} (±${tol})`);
};
const closeZ = (a: Complex, b: Complex, tol: number, what: string) => {
  close(a.re, b.re, tol, `${what} re`);
  close(a.im, b.im, tol, `${what} im`);
};
const meas = (kind: string, extra: Partial<Measurement> = {}, analysis: Measurement["analysis"] = "hb"): Measurement => ({ id: kind, name: kind, analysis, kind, ...extra });
let ngspice = false;
try {
  findNgspice();
  ngspice = true;
} catch {
  ngspice = false;
}

// ---------- matching ----------

test("L, Pi, T and stub matches make the load look like Z_S* at the design frequency", () => {
  const f = 2.4e9;
  const cases: [Complex, Complex][] = [
    [{ re: 10, im: -15 }, { re: 50, im: 10 }],
    [{ re: 200, im: 40 }, { re: 50, im: 0 }],
    [{ re: 25, im: 0 }, { re: 75, im: -20 }],
  ];
  for (const [zL, zS] of cases) {
    const target = { re: zS.re, im: -zS.im };
    const l = synthesizeLMatch(zL, zS, f);
    assert.ok(l.length >= 1, "an L section exists");
    for (const s of [...l, ...synthesizePiMatch(zL, zS, f, 5), ...synthesizeTMatch(zL, zS, f, 5), ...synthesizeStubMatch(zL, zS, f, 50, "open"), ...synthesizeStubMatch(zL, zS, f, 50, "short")]) {
      closeZ(s.zIn, target, 1e-6, s.name);
      closeZ(networkInput(zL, s.elements, f), target, 1e-6, `${s.name} again`);
      assert.ok(s.q > 0 && s.bandwidth > 0, `${s.name} has a Q and a bandwidth`);
    }
    // Pi and T reach the Q asked for (the highest node Q is at least it).
    for (const s of synthesizePiMatch(zL, zS, f, 5)) assert.ok(s.q >= 5 - 1e-6, `Pi Q ${s.q}`);
  }
  // Every element of a match is positive and finite.
  const all = allMatchSolutions({ re: 10, im: -15 }, { re: 50, im: 0 }, f, { q: 4 });
  assert.ok(all.solutions.length >= 6, `${all.solutions.length} solutions`);
  for (const s of all.solutions) for (const e of s.elements) assert.ok("value" in e ? e.value > 0 && Number.isFinite(e.value) : e.thetaDeg > 0 && e.thetaDeg <= 180 && e.td > 0, JSON.stringify(e));
  assert.throws(() => synthesizeLMatch({ re: -5, im: 0 }, { re: 50, im: 0 }, f));
});

test("the matching path on the Smith chart ends at Γ(Z_in), and lumped steps keep R or G constant", () => {
  const f = 1e9;
  const zL = { re: 10, im: 5 };
  const zS = { re: 50, im: 0 };
  const sol = synthesizeLMatch(zL, zS, f)[0];
  const tr = matchTrajectory(zL, sol.elements, f, 50, 32);
  const dz = (zL.re + 50) ** 2 + zL.im ** 2;
  close(Math.hypot(tr.start.re - (zL.re ** 2 - 2500 + zL.im ** 2) / dz, tr.start.im - (100 * zL.im) / dz), 0, 1e-9, "start");
  close(Math.hypot(tr.end.re, tr.end.im), 0, 1e-6, "a 50 Ω source match ends at the centre");
  for (const step of tr.steps) {
    assert.equal(step.z.length, 33);
    if (step.element.kind.startsWith("series")) step.z.forEach((z) => close(z.re, step.z[0].re, 1e-9, "constant R"));
    if (step.element.kind.startsWith("shunt")) {
      const g0 = step.z[0].re / (step.z[0].re ** 2 + step.z[0].im ** 2);
      step.z.forEach((z) => close(z.re / (z.re ** 2 + z.im ** 2), g0, 1e-12, "constant G"));
    }
  }
});

test("a match inserts into a schematic as parts and wires that pass the checks", () => {
  const pdk = PDKS[0];
  const project = templateProject("rf_pa", pdk);
  const cell = project.cells[0];
  for (const sol of allMatchSolutions({ re: 20, im: -10 }, { re: 50, im: 0 }, 2.4e9, { q: 3 }).solutions) {
    const r = insertMatchNetwork(cell, sol.elements, 2000, 0);
    assert.equal(r.cell.parts.length - cell.parts.length, r.partIds.length);
    const added = r.cell.parts.filter((p) => r.partIds.includes(p.id));
    const names = added.filter((p) => p.name).map((p) => p.name);
    assert.equal(new Set(names).size, names.length, "fresh names");
    for (const p of added) if (p.kind === "ind" || p.kind === "cap" || p.kind === "tline") assert.ok(!/\?/.test(p.name), `${p.name} is numbered`);
    // The network's two ends stay open until they are wired to the source and the load.
    const errors = runChecks(r.cell, envOf({ ...project, cells: [r.cell] }, pdk)).filter((i) => i.severity === "error" && !/ (is not connected|is wired to nothing else)$/.test(i.title));
    assert.deepEqual(errors.map((e) => e.title), [], sol.name);
  }
});

test("Z_S or Z_L read from an S-parameter result: Z = Z0 (1 + Γ) / (1 − Γ) at the nearest frequency", () => {
  const z = { re: 30, im: 20 };
  const d = (z.re + 50) ** 2 + z.im ** 2;
  const g = { re: (z.re * z.re - 2500 + z.im * z.im) / d, im: (100 * z.im) / d };
  const plot = { name: "SP Analysis", vars: [{ name: "frequency" }, { name: "s_1_1" }], data: [[1e9, 2e9, 3e9], [0, g.re, 0]], imag: [[0, 0, 0], [0, g.im, 0]] };
  const r = portImpedanceFromSparams(plot, 1, 2.1e9);
  assert.ok(r);
  assert.equal(r.freq, 2e9);
  closeZ(r.z, z, 1e-9, "Z");
  assert.equal(portImpedanceFromSparams(plot, 2, 2e9), null, "no S22");
});

// ---------- power sweeps, tones, load-pull ----------

/** A Rapp amplifier: 20 dB gain, saturating at 1 V peak into 50 Ω (+10 dBm), with an AM-PM of 10° at saturation. */
function rapp(pinDbm: number): PowerSweepPoint {
  const g = 10;
  const vin = Math.sqrt(2 * 50 * dbmToWatts(pinDbm));
  const x = (g * vin) / 1;
  const vout = (g * vin) / (1 + x ** 4) ** 0.25;
  const pout = wattsToDbm((vout * vout) / 100);
  return { pinDbm, poutDbm: pout, phaseDeg: 10 * (x ** 2 / (1 + x ** 2)), pdcW: 0.05 };
}

test("power sweep: small-signal gain, IP1dB / OP1dB, Psat, PAE and AM-PM", () => {
  const pts = Array.from({ length: 31 }, (_, i) => rapp(-30 + i));
  const a = analyzePowerSweep(pts);
  close(a.smallSignalGainDb, 20, 0.01, "gain");
  assert.ok(a.ip1dbDbm !== null && a.op1dbDbm !== null);
  // Exact 1 dB point of this Rapp model: (1 + x⁴)^(-1/4) = 10^(-1/20).
  const x1 = Math.pow(10 ** (4 / 20) - 1, 1 / 4);
  const pinExact = wattsToDbm((x1 / 10) ** 2 / 100);
  close(a.ip1dbDbm, pinExact, 0.15, "IP1dB");
  close(a.op1dbDbm, a.ip1dbDbm + a.smallSignalGainDb - 1, 1e-9, "OP1dB = IP1dB + G − 1");
  close(a.psatDbm, Math.max(...pts.map((p) => p.poutDbm)), 1e-12, "Psat");
  assert.ok(a.psatDbm < 10 && a.psatDbm > 9, `Psat ${a.psatDbm}`);
  assert.ok(a.paePct && a.efficiencyPct && a.peakPae);
  const last = pts.length - 1;
  close(a.paePct[last], (100 * (dbmToWatts(pts[last].poutDbm) - dbmToWatts(pts[last].pinDbm))) / 0.05, 1e-9, "PAE");
  assert.ok(a.efficiencyPct[last] > a.paePct[last]);
  assert.ok(a.amPmDeg && a.amPmDeg[last] > 8.5 && a.amPmAtP1dbDeg !== null);
  // A linear sweep never compresses.
  const lin = analyzePowerSweep([-30, -20, -10].map((p) => ({ pinDbm: p, poutDbm: p + 12 })));
  assert.equal(lin.ip1dbDbm, null);
  assert.equal(lin.paePct, null);
});

test("a tone is read from the steady state of a transient, and the average power over it", () => {
  const f = 1e9;
  const t = Float64Array.from({ length: 4001 }, (_, i) => (i * 40e-9) / 4000);
  // Settles from zero, then 0.7 V at 30°, 0.1 V of DC and a third harmonic.
  const v = Float64Array.from(t, (x) => (1 - Math.exp(-x / 2e-9)) * (0.1 + 0.7 * Math.cos(2 * Math.PI * f * x + Math.PI / 6) + 0.05 * Math.cos(6 * Math.PI * f * x)));
  const tone = extractToneFromTransient(t, v, f, { periods: 10 });
  close(tone.amplitude, 0.7, 2e-3, "amplitude");
  close(tone.phaseDeg, 30, 0.3, "phase");
  close(tone.dc, 0.1, 1e-3, "DC");
  close(tone.to - tone.from, 10 / f, 1e-15, "window");
  close(extractToneFromTransient(t, v, f, { harmonic: 3, periods: 10 }).amplitude, 0.05, 1e-3, "third harmonic");
  const i = Float64Array.from(t, () => 0.01);
  close(averagePower(t, v, i, tone.from, tone.to), 0.1 * 0.01, 1e-5, "average V·I");
  assert.throws(() => extractToneFromTransient(t.subarray(0, 20), v.subarray(0, 20), f), /period/i);
});

test("load-pull: the grid covers the disk and contours ring the optimum", () => {
  const grid = loadPullGrid(0.8, 5);
  assert.equal(grid.length, 1 + 6 * (1 + 2 + 3 + 4 + 5));
  for (const p of grid) {
    const d = (50 + p.z.re) ** 2 + p.z.im ** 2;
    close((p.z.re ** 2 - 2500 + p.z.im ** 2) / d, p.gamma.re, 1e-9, "Γ from Z");
  }
  const g0 = { re: 0.3, im: -0.2 };
  const fine = loadPullGrid(0.9, 12);
  const samples = fine.map((p) => ({ gamma: p.gamma, value: 20 - 100 * ((p.gamma.re - g0.re) ** 2 + (p.gamma.im - g0.im) ** 2) }));
  const lp = loadPullContours(samples, [19, 16], { resolution: 101 });
  assert.ok(lp.optimum && Math.hypot(lp.optimum.gamma.re - g0.re, lp.optimum.gamma.im - g0.im) < 0.08, "optimum near Γ0");
  for (const c of lp.contours) {
    const r = Math.sqrt((20 - c.level) / 100);
    const pts = c.lines.flat();
    assert.ok(pts.length > 10, `contour ${c.level} has points`);
    for (const p of pts) close(Math.hypot(p.re - g0.re, p.im - g0.im), r, 0.03, `radius of ${c.level}`);
  }
  // Minimising (noise figure): the optimum is the lowest sample.
  const nf = loadPullContours(samples.map((s) => ({ ...s, value: -s.value })), [-19], { minimize: true });
  assert.equal(nf.optimum?.value, Math.min(...samples.map((s) => -s.value)));
});

// ---------- harmonic balance: oscillators, and no HB noise ----------

test("Xyce oscillator HB directives, as Xyce's parser and its regression test lcosc.cir write them", () => {
  const osc = buildHarmonicBalanceDirective([2.4e9], { oscillator: { node: "outp" } });
  assert.deepEqual(osc, [".hb 2400000000", '.options hbint numfreq=7 hbosc=1 refnode="V(outp)"']);
  assert.throws(() => buildHarmonicBalanceDirective([2.4e9]  , { oscillator: {} }), /net of the oscillator/);
  assert.throws(() => buildHarmonicBalanceDirective([1e9, 1.1e9], { oscillator: { node: "x" } }), /one tone/);
  // No engine Latchworks drives has a phase-noise analysis: Xyce has no .HBNOISE.
  for (const e of ["ngspice", "xyce", "vacask"] as const) assert.equal(SIMULATOR_META[e].capabilities.phaseNoise, false, e);
  assert.equal(SIMULATOR_META.xyce.capabilities.hbOscillator, true);
  const x = adaptForXyce("* t\nv1 a 0 dc 1\n.hb 1e6\n.hbnoise v(out) dec 10 1k 1meg\n.end\n");
  assert.doesNotMatch(x.netlist, /hbnoise/i);
  assert.ok(x.warnings.some((w) => /no HB noise/.test(w)), x.warnings.join("\n"));

  const off = Float64Array.from([1e3, 1e4, 1e5, 1e6]), l = Float64Array.from([-60, -80, -100, -120]);
  close(phaseNoiseAt(off, l, 1e5), -100, 1e-9, "at a point");
  close(phaseNoiseAt(off, l, Math.sqrt(1e5 * 1e6)), -110, 1e-9, "log-interpolated");
  assert.equal(phaseNoiseAt(off, l, 1e7), null);
});

test("the LC VCO with oscillator HB netlists for Xyce; HB phase noise points to the transient", () => {
  const project = templateProject("rf_lc_vco", ihp);
  const cell = structuredClone(project.cells[0]);
  cell.sim.engine = "xyce";
  cell.sim.hb = { ...cell.sim.hb!, on: true, oscillator: true, oscNode: "outp" };
  for (const v of Object.values(cell.sim)) if (v && typeof v === "object" && "on" in v && v !== cell.sim.hb) (v as { on: boolean }).on = false;
  cell.sim.tran = false;
  cell.sim.op = false;
  const a = toAnalyses(cell.sim);
  const hb = a.analyses.find((x) => x.type === "hb");
  assert.ok(hb && "oscillator" in hb && hb.oscillator);
  const net = buildNetlist(toCircuit(cell, envOf(project, ihp)).circuit, ihp, { corner: ihp.simulator.ngspice.defaultCorner, analyses: a.analyses });
  assert.match(net, /^\.hb /m);
  assert.match(net, /^\.options hbint numfreq=\d+ startupperiods=20 hbosc=1 refnode="V\(outp\)"$/m);
  assert.doesNotMatch(net, /hbnoise|\.options hbosc/i);
  const x = adaptForXyce(net);
  assert.match(x.netlist, /^\.print hb v\(\*\)/m);
  assert.deepEqual(simProblems(cell, ihp).filter((p) => p.tab === "hb"), []);
  // An oscillator without its net, and HB noise left on in an older project: plain problems with the way out.
  const noNode = structuredClone(cell);
  noNode.sim.hb!.oscNode = "";
  assert.ok(simProblems(noNode, ihp).some((p) => p.tab === "hb" && /net/.test(p.message)));
  const old = structuredClone(cell);
  old.sim.hb!.noise = { on: true, output: "outp", scale: "dec", points: 10, start: 1e3, stop: 1e7 };
  const pn = simProblems(old, ihp).find((p) => p.tab === "hb" && /phase noise/i.test(p.message));
  assert.ok(pn && /Transient/.test(pn.message), pn?.message);
});

// ---------- complex ports and the power sweep target ----------

test("a port with a reactance or a Γ netlists a series L or C at its frequency", () => {
  const pdk = PDKS[0];
  const project = templateProject("rf_pa", pdk);
  const cell = structuredClone(project.cells[0]);
  const p2 = cell.parts.find((p) => p.kind === "port" && p.portNum === 2)!;
  const env = envOf(project, pdk);
  const f = 2.4e9;
  // +j30 Ω at 2.4 GHz: L = 30 / ω.
  Object.assign(p2, { x0: 30, freq: f });
  let net = buildNetlist(toCircuit(cell, env).circuit, pdk, { corner: pdk.simulator.ngspice.defaultCorner });
  const lLine = net.split("\n").find((l) => /^L\S*_x\b/i.test(l));
  assert.ok(lLine, net);
  close(Number(lLine.trim().split(/\s+/)[3]) / (30 / (2 * Math.PI * f)), 1, 1e-5, "series L");
  // Γ = 0.5∠90°: Z = 50 (1 + j0.5) / (1 − j0.5) = 30 + j40 Ω.
  Object.assign(p2, { x0: undefined, gamma: { mag: 0.5, angleDeg: 90 } });
  const circ = toCircuit(cell, env).circuit;
  const port = circ.instances.find((i) => "port" in i && (i as { port: number }).port === 2) as unknown as { z0: number; x0: number };
  close(port.z0, 30, 1e-9, "R from Γ");
  close(port.x0, 40, 1e-9, "X from Γ");
  // −j: a capacitor.
  Object.assign(p2, { gamma: { mag: 0.5, angleDeg: -90 } });
  net = buildNetlist(toCircuit(cell, env).circuit, pdk, { corner: pdk.simulator.ngspice.defaultCorner });
  const cLine = net.split("\n").find((l) => /^C\S*_x\b/i.test(l));
  assert.ok(cLine, net);
  close(Number(cLine.trim().split(/\s+/)[3]) * (2 * Math.PI * f * 40), 1, 1e-5, "series C");
});

test("an RF port's power is a sweep target in dBm", () => {
  const pdk = PDKS[0];
  const project = templateProject("rf_pa", pdk);
  const cell = project.cells[0];
  const p1 = cell.parts.find((p) => p.kind === "port" && p.portNum === 1)!;
  const target = powerSweepTarget(p1.name);
  const choice = sweepChoices(cell, pdk).find((c) => c.value === target);
  assert.ok(choice, `${target} is offered`);
  assert.equal(choice.unit, "dBm");
  assert.equal(powerSweepPort(cell, target), p1.name);
  assert.equal(powerSweepPort(cell, "temp"), null);
});

// ---------- specs ----------

function hbSweepSet(points: PowerSweepPoint[], f0: number, supply?: { v: number; i: (p: PowerSweepPoint) => number }): ResultSet {
  const families: Family[] = points.map((p) => {
    const amp = Math.sqrt(2 * 50 * dbmToWatts(p.poutDbm));
    const ph = ((p.phaseDeg ?? 0) * Math.PI) / 180;
    const cols = new Map<string, { re: Float64Array; im?: Float64Array }>([["v(out)", { re: Float64Array.from([0, amp * Math.cos(ph)]), im: Float64Array.from([0, amp * Math.sin(ph)]) }]]);
    if (supply) {
      cols.set("v(vdd)", { re: Float64Array.from([supply.v, 0]), im: new Float64Array(2) });
      cols.set("i(vvdd)", { re: Float64Array.from([-supply.i(p), 0]), im: new Float64Array(2) });
    }
    return { label: `${p.pinDbm} dBm`, value: p.pinDbm, x: Float64Array.from([0, f0]), columns: cols };
  });
  return { kind: "hb", x: { name: "Frequency", unit: "Hz", log: false }, familyName: "RF power", families, variables: [...families[0].columns.keys()], tones: [f0] };
}

test("P1dB and PAE specs read a power sweep; phase noise reads the HB noise set", () => {
  for (const k of ["hb_pnoise", "rf_ip1db", "rf_op1db", "rf_pae"]) assert.ok(kindOf(k), `${k} is a spec kind`);
  const pts = Array.from({ length: 31 }, (_, i) => rapp(-30 + i));
  const set = hbSweepSet(pts, 2.4e9, { v: 1.8, i: (p) => (p.pdcW ?? 0) / 1.8 });
  const ctx: EvalContext = { sets: [set], op: null, sources: { vdd: { p: "vdd", n: "0" } } };
  const ref = analyzePowerSweep(pts);
  const r = measureAll([meas("rf_ip1db", { signal: "out" }), meas("rf_op1db", { signal: "out" }), meas("rf_pae", { signal: "out", reference: "vdd" })], ctx);
  close(r.rf_ip1db.value, ref.ip1dbDbm!, 0.02, "IP1dB");
  close(r.rf_op1db.value, ref.op1dbDbm!, 0.02, "OP1dB");
  close(r.rf_pae.value, ref.peakPae!.pct, 0.05, "PAE");
  // Too few steps, and no supply chosen: plain messages.
  const short = measureAll([meas("rf_ip1db", { signal: "out" })], { sets: [hbSweepSet(pts.slice(0, 2), 2.4e9)], op: null, sources: {} });
  assert.equal(short.rf_ip1db.value, null);
  assert.match(short.rf_ip1db.why ?? "", /sweep/i);
  const noRef = measureAll([meas("rf_pae", { signal: "out" })], ctx);
  assert.match(noRef.rf_pae.why ?? "", /supply/i);
  // Output tone level is right: Pout of a family equals dbm() of its amplitude.
  const o = set.families[0].columns.get("v(out)")!;
  close(dbm(Math.hypot(o.re[1], o.im![1]), 50), pts[0].poutDbm, 1e-9, "Pout");

  const fam: Family = { label: "", value: null, x: Float64Array.from([1e3, 1e4, 1e5, 1e6]), columns: new Map([["phase_noise", { re: Float64Array.from([-60, -80, -100, -120]) }]]) };
  const noise: ResultSet = { kind: "noise", x: { name: "Offset frequency", unit: "Hz", log: true }, familyName: null, families: [fam], variables: ["phase_noise"] };
  const p = measureAll([meas("hb_pnoise", { at: 1e5 })], { sets: [noise], op: null, sources: {} });
  close(p.hb_pnoise.value, -100, 1e-9, "L(100 kHz)");
  assert.match(measureAll([meas("hb_pnoise", { at: 1e5 })], { sets: [], op: null, sources: {} }).hb_pnoise.why ?? "", /phase noise/i);
});

// ---------- RF sizing ----------

test("RF sizing: analytical tables and sizes for MOSFETs and bipolars on every PDK", () => {
  for (const pdk of PDKS) {
    const devs = rfDevices(pdk);
    assert.ok(devs.some((d) => d.kind === "nmos"), `${pdk.id} has an NMOS to size`);
    for (const dev of devs.filter((d) => d.id === pdk.defaultDevices.nmos || d.kind === "npn").slice(0, 3)) {
      const t = buildAnalyticalRfTable(pdk, dev.id, { freq: 2.4e9 });
      assert.equal(t.source, "analytical");
      assert.ok(t.points.length >= 8);
      for (const p of t.points) assert.ok(p.ft > 0 && p.fmax !== null && p.fmax > 0 && Number.isFinite(p.nfMinDb) && p.current > 0 && p.noise === "analytical", `${dev.id} point`);
      for (const mode of ["peak_ft", "peak_fmax", "min_nf"] as const) {
        const s = sizeForRfTarget(t, pdk, dev.id, { mode, current: 2e-3 });
        // A bipolar without an emitter count comes in whole devices, so its current is rounded.
        close(s.current, 2e-3, 2e-3 * (s.kind === "mos" || dev.params.nx ? 0.35 : 0.75), `${pdk.id} ${dev.id} ${mode} current`);
        assert.ok(s.params && Object.keys(s.params).length > 0);
        if (s.kind === "mos") assert.ok(s.w! > 0 && s.l! > 0 && s.params.w === s.w);
        assert.ok(s.warnings.some((w) => /analytical/.test(w)), "says it is an estimate");
      }
      // min_nf biases lower than peak_ft.
      const lo = sizeForRfTarget(t, pdk, dev.id, { mode: "min_nf", current: 2e-3 });
      const hi = sizeForRfTarget(t, pdk, dev.id, { mode: "peak_ft", current: 2e-3 });
      assert.ok(lo.density <= hi.density, `${dev.id}: NFmin density ${lo.density} ≤ peak-fT density ${hi.density}`);
    }
  }
  const t = buildAnalyticalRfTable(ihp, "sg13_lv_nmos");
  assert.throws(() => sizeForRfTarget(t, ihp, "sg13_lv_nmos", { mode: "peak_ft" }), /current/);
  assert.throws(() => sizeForRfTarget(t, ihp, "sg13_lv_nmos", { mode: "custom", current: 1e-3 }), /density/);
});

test("RF sizing: ngspice characterisation of IHP's NMOS and HBT", { skip: (!ngspice || !existsSync(modelsDir(ihp))) && "ngspice or IHP models are not installed (npm run setup)" }, async () => {
  const mos = await characterizeRfNgspice(ihp, "sg13_lv_nmos", { steps: 5 });
  assert.equal(mos.source, "ngspice");
  const peak = Math.max(...mos.points.map((p) => p.ft));
  assert.ok(peak > 30e9 && peak < 300e9, `lv_nmos fT ${peak / 1e9} GHz`);
  const hbt = await characterizeRfNgspice(ihp, "npn13G2", { steps: 5 });
  const peakB = Math.max(...hbt.points.map((p) => p.ft));
  assert.ok(peakB > 100e9, `npn13G2 fT ${peakB / 1e9} GHz`);
  const s = sizeForRfTarget(hbt, ihp, "npn13G2", { mode: "peak_ft", current: 5e-3 });
  assert.ok(s.nx! >= 1 && !s.warnings.some((w) => /analytical/.test(w)));
  // Noise and fmax are the models' own: nothing in the table is filled in from the estimate.
  assert.ok(hbt.points.every((p) => p.noise === "ngspice" && p.fmax !== p.ft), JSON.stringify(hbt.points));
});

test("RF points: gm is Re(Y21), fmax is null rather than fT, and noise is marked where it is estimated", async () => {
  // An ideal transconductor with output conductance, 50 Ω ports: Y = [[jωC, 0], [gm, gds]].
  const freqs = [1e8, 2e8, 4e8, 8e8, 1.6e9, 3.2e9];
  const gm = 10e-3;
  const gds = 2e-3;
  const cin = 50e-15;
  const s = freqs.map((f) => yToS2([[{ re: 0, im: 2 * Math.PI * f * cin }, { re: 0, im: 0 }], [{ re: gm, im: 0 }, { re: gds, im: 0 }]]));
  const col = (i: number, j: number) => ({ re: s.map((m) => m[i][j].re), im: s.map((m) => m[i][j].im) });
  const names = ["s_1_1", "s_1_2", "s_2_1", "s_2_2"];
  const cols = [col(0, 0), col(0, 1), col(1, 0), col(1, 1)];
  const sp = { name: "SP Analysis", vars: [{ name: "frequency" }, ...names.map((name) => ({ name }))], data: [freqs, ...cols.map((c) => c.re)], imag: [freqs.map(() => 0), ...cols.map((c) => c.im)] };
  const op = { name: "Operating Point", vars: [{ name: "i(vvd)" }], data: [[1e-3]] };
  const p = rfPointFromPlots({ freq: 1e9 }, 0.8, (i) => i, [op, sp])!;
  // The old |S21| / (2·Z0) read gm / (1 + gds·Z0) = 9.09 mS here; Y21 gives gm itself.
  close(p.gm, gm, 1e-9 * gm, "gm from Y21");
  close(gmFromS(s[0][0][0], s[0][0][1], s[0][1][0], s[0][1][1]), gm, 1e-9 * gm, "gmFromS");
  close(p.ft, gm / (2 * Math.PI * cin), 1e-3 * p.ft, "fT from h21");
  // No input loss: U has no finite value, so there is no fmax, and nothing stands in for it.
  assert.equal(p.fmax, null);
  assert.ok(p.fmaxMissing === "no-u" || p.fmaxMissing === "u-high", p.fmaxMissing);
  // No noise columns: NFmin and Zopt are not numbers here; nothing is estimated at this level.
  assert.ok(Number.isNaN(p.nfMinDb) && Number.isNaN(p.zOpt.re));

  // Through the characterisation (a stand-in runner giving the same two-port at every bias):
  // the noise comes from the estimate, marked per point and in the notes; fmax stays null.
  const t = await characterizeRfNgspice(ihp, "sg13_lv_nmos", { steps: 4 }, async () => [op, sp]);
  assert.equal(t.source, "ngspice");
  assert.ok(t.points.every((q) => q.noise === "analytical" && Number.isFinite(q.nfMinDb) && q.fmax === null));
  assert.ok(t.notes.some((n) => /NFmin and Zopt at 4 of 4 biases are analytical estimates/.test(n)), t.notes.join("\n"));
  assert.ok(t.notes.some((n) => /fmax is not available at 4 of 4 biases/.test(n)), t.notes.join("\n"));
  assert.throws(() => sizeForRfTarget(t, ihp, "sg13_lv_nmos", { mode: "peak_fmax", current: 1e-3 }), /no fmax/);
  const sized = sizeForRfTarget(t, ihp, "sg13_lv_nmos", { mode: "peak_ft", current: 1e-3 });
  assert.equal(sized.fmax, null);
  assert.equal(sized.noise, "analytical");
  assert.ok(sized.warnings.some((w) => /NFmin and Zopt here are analytical/.test(w)) && sized.warnings.some((w) => /fmax is not available/.test(w)), sized.warnings.join("\n"));
});

// ---------- lint ----------

test("RF lint: stability over the S-parameter sweep, DC-floating islands and port impedances", () => {
  const pdk = PDKS[0];
  const project = templateProject("rf_pa", pdk);
  const cell = project.cells[0];
  const circuit = toCircuit(cell, envOf(project, pdk)).circuit;
  const series = (v: Complex) => ({ re: Float64Array.from([v.re, v.re]), im: Float64Array.from([v.im, v.im]) });
  const stable = { freq: [1e9, 2e9], s11: series({ re: 0.2, im: 0 }), s12: series({ re: 0.01, im: 0 }), s21: series({ re: 3, im: 0 }), s22: series({ re: 0.2, im: 0 }) };
  const unstable = { ...stable, s12: series({ re: 0.5, im: 0 }), s21: series({ re: 5, im: 0 }) };
  const rf = (sp: typeof stable | null, c = circuit) => runAnalogLint({ circuit: c, pdk, sp }).findings.filter((f) => f.category === "rf");
  assert.deepEqual(rf(stable).map((f) => f.rule), [], "the template is clean");
  const u = rf(unstable).find((f) => f.rule === "rf-stability");
  assert.ok(u && u.severity === "error" && u.fix);
  // A net reached only through capacitors, with a resistor to another such net: it floats at DC.
  const floating = structuredClone(circuit);
  floating.instances.push({ id: "CX1", passive: "c", conn: { p: "out", n: "isl" }, value: 1e-12 } as never, { id: "RX1", passive: "r", conn: { p: "isl", n: "isl2" }, value: 1e3 } as never);
  const fl = rf(stable, floating).find((f) => f.rule === "rf-floating-dc");
  assert.ok(fl, JSON.stringify(rf(stable, floating)));
  assert.ok(fl.fix);
  // Port impedances.
  const bad = structuredClone(circuit);
  const port = bad.instances.find((i) => "port" in i) as unknown as { z0: number };
  port.z0 = 0;
  assert.ok(rf(stable, bad).some((f) => f.rule === "rf-port-z0" && f.severity === "error"));
  port.z0 = 1000;
  assert.ok(rf(stable, bad).some((f) => f.rule === "rf-port-z0" && f.severity === "warning"));
});

// ---------- IHP varactor ----------

test("IHP's MOS varactor simulates through the MOSVAR plug-in and tunes the LC VCO", () => {
  const dev = ihp.devices.find((d) => d.id === "sg13_hv_svaricap");
  assert.ok(dev, "sg13_hv_svaricap is in the package");
  assert.equal(dev.kind, "capacitor");
  assert.deepEqual(dev.pins.map((p) => p.name).sort(), ["bn", "g1", "g2", "w"]);
  assert.equal(dev.simNote, undefined, "the MOSVAR plug-in is compiled, so the varactor simulates");
  const mosvar = ihp.simulator.ngspice.plugins.find((p) => p.id === "mosvar");
  assert.ok(mosvar, "the package compiles verilog-a/mosvar");
  assert.equal(mosvar.source, "verilog-a/mosvar/mosvar.va");
  assert.ok(ihp.sources.some((s) => s.dest === "src/verilog-a/mosvar" && s.files?.includes("mosvar.va")), "the MOSVAR source is downloaded");
  assert.equal(ihp.defaultDevices.varactor, "sg13_hv_svaricap");
  const lay = ihp.layout?.devices?.sg13_hv_svaricap;
  assert.equal(lay?.signoff, true, "drawn as the foundry's decks extract it");
  assert.ok(lay?.uncompared?.["lvs-netgen"], "the package says why Netgen cannot compare it");
  const project = templateProject("rf_lc_vco", ihp);
  const cell = project.cells[0];
  const cv = cell.parts.find((p) => p.kind === "device" && p.device === "sg13_hv_svaricap");
  assert.ok(cv, "the VCO tank uses the package's varactor");
  assert.ok(cell.parts.some((p) => p.kind === "vsource" && p.name === "VTUNE"), "with a tuning source");
  const net = buildNetlist(toCircuit(cell, envOf(project, ihp)).circuit, ihp, { corner: ihp.simulator.ngspice.defaultCorner, analyses: toAnalyses(cell.sim).analyses });
  // The model ignores m, so m = 2 is two copies (multiplierCopies).
  assert.match(net, /^XCV1 .* sg13_hv_svaricap w=9\.74u l=0\.8u Nx=10 m=1$/m);
  assert.match(net, /^XCV1__2 .* sg13_hv_svaricap w=9\.74u l=0\.8u Nx=10 m=1$/m);
  assert.match(net, /cornerMOShv\.lib/);
  const issues = runChecks(cell, envOf(project, ihp));
  assert.ok(!issues.some((i) => /nosim/.test(i.id ?? "")), issues.map((i) => i.title).join("; "));
  // A package without a varactor keeps the ideal tank capacitor.
  for (const pdk of PDKS.filter((p) => !p.defaultDevices.varactor)) {
    const c = templateProject("rf_lc_vco", pdk).cells[0];
    assert.ok(!c.parts.some((p) => p.name === "VTUNE"), pdk.id);
    assert.equal(c.parts.find((p) => p.name === "CT")?.kind, "cap");
  }
});

// ---------- templates ----------

test("the RF starter templates build on every PDK and pass the checks", () => {
  for (const id of ["rf_lc_vco", "rf_mixer", "rf_pa"]) {
    assert.ok(STARTER_TEMPLATES.some((t) => t.id === id), `${id} is offered`);
    for (const pdk of PDKS) {
      const project = templateProject(id, pdk);
      for (const cell of project.cells as Cell[]) {
        const errors = runChecks(cell, envOf(project, pdk)).filter((i) => i.severity === "error");
        assert.deepEqual(errors.map((e) => e.title), [], `${id} on ${pdk.id}`);
        assert.deepEqual(simProblems(cell, pdk), [], `${id} on ${pdk.id} simulates as set up`);
        assert.ok(cell.specs?.measurements.length, `${id} has specs`);
      }
    }
  }
});

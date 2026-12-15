// Every analysis on every PDK package, through the editor's model and native ngspice:
// settings -> planned runs -> netlists -> simulator -> result sets -> measurements.

import assert from "node:assert/strict";
import { test } from "node:test";
import { acMeasures, bode, integrateNoise } from "../core/measure.ts";
import { runNetlist } from "../core/ngspice.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { PlotData } from "../app/src/bridge.ts";
import { defaultAc, defaultDc, defaultMc, defaultNoise, defaultPz, defaultTranNoise, simProblems } from "../core/model/analyses.ts";
import { readPoleZero } from "../core/pole-zero.ts";
import { addPart } from "../core/model/edit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { exportXschem, xschemAnalyses } from "../core/model/xschem.ts";
import { resultSets, type ResultSet } from "../app/src/model/results.ts";
import { planRuns } from "../app/src/model/run.ts";
import type { Env } from "../core/model/symbols.ts";
import type { Cell, Project, SimSettings } from "../core/model/types.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();
const off: SimSettings = { tran: false, stop: 10e-9, step: 10e-12, op: false };

/** The example inverter with its input held at half the supply, so it works as an amplifier. */
function amplifier(id: string): { cell: Cell; env: Env; vdd: number } {
  const pdk = loadPdk(id);
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const base = inverterCell(pdk);
  const cell: Cell = { ...base, parts: base.parts.map((p) => (p.kind === "vsource" ? { ...p, wave: { type: "dc", v: vdd / 2 } } : p)) };
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  return { cell, env: { pdk, project }, vdd };
}

/** Plans and runs a cell with the given settings, the way the editor's Simulate does, and returns the plots. */
function runPlots(cell: Cell, env: Env, sim: SimSettings): { plots: PlotData[]; plan: ReturnType<typeof planRuns> } {
  const subject = { ...cell, sim };
  assert.deepEqual(simProblems(subject, env.pdk), [], "the settings are valid");
  const plan = planRuns(subject, env, { corner: env.project.corner });
  const pdk = loadPdk(env.pdk.id);
  const plots: PlotData[] = plan.runs.flatMap((r) =>
    runNetlist(r.netlist, pdk).plots.map((p) => ({ name: p.name, vars: p.variables, points: p.points, data: p.data, ...(p.imag ? { imag: p.imag } : {}), ...(r.run ? { run: r.run } : {}) })),
  );
  return { plots, plan };
}

function simulate(cell: Cell, env: Env, sim: SimSettings): ResultSet[] {
  const { plots, plan } = runPlots(cell, env, sim);
  return resultSets(plots, plan.sweep, sim);
}

const only = (sets: ResultSet[], kind: ResultSet["kind"]) => {
  const set = sets.find((s) => s.kind === kind);
  assert.ok(set, `there is a ${kind} result (have: ${sets.map((s) => s.kind).join(", ")})`);
  return set;
};
const out = (set: ResultSet, family = 0, name = "v(out)") => set.families[family].columns.get(name)!;

for (const id of ids) {
  const source = "V1";

  test(`DC sweep, alone and nested in a temperature sweep, on ${id}`, () => {
    const { cell, env, vdd } = amplifier(id);
    const dc = { ...defaultDc(source, vdd), step: vdd / 50 };
    const one = only(simulate(cell, env, { ...off, dc }), "dc");
    assert.equal(one.families.length, 1);
    assert.equal(one.x.unit, "V");
    const x = one.families[0].x;
    assert.equal(x.length, 51);
    assert.ok(Math.abs(x[0]) < 1e-12 && Math.abs(x[50] - vdd) < 1e-9, "the sweep covers 0 V to the supply");
    const y = out(one).re;
    assert.ok(y[0] > 0.98 * vdd && y[50] < 0.02 * vdd, `the inverter's transfer curve goes from the supply to ground (${y[0]} .. ${y[50]})`);
    for (let i = 1; i < y.length; i++) assert.ok(y[i] <= y[i - 1] + 1e-6, "and never rises");
    // The supply current is there to plot too.
    assert.ok(one.variables.some((v) => v.startsWith("i(")), `source currents are saved (${one.variables.join(" ")})`);

    const two = only(simulate(cell, env, { ...off, dc: { ...dc, second: { on: true, source: "temp", start: -40, stop: 120, step: 80 } } }), "dc");
    assert.deepEqual(two.families.map((f) => f.label), ["-40 °C", "40 °C", "120 °C"]);
    assert.equal(two.familyName, "Temperature");
    for (const f of two.families) assert.equal(f.x.length, 51);
    const mid = two.families.map((f) => f.columns.get("v(out)")!.re[25]);
    assert.ok(new Set(mid.map((v) => v.toFixed(5))).size === 3, `temperature moves the switching point (${mid.join(", ")})`);

    // Sweeping temperature itself.
    const t = only(simulate(cell, env, { ...off, dc: { on: true, source: "temp", start: 0, stop: 100, step: 25 } }), "dc");
    assert.equal(t.x.unit, "°C");
    assert.deepEqual(Array.from(t.families[0].x, (v) => Math.round(v)), [0, 25, 50, 75, 100]);
  });

  test(`AC gain and phase on ${id}`, () => {
    const { cell, env } = amplifier(id);
    const ac = only(simulate(cell, env, { ...off, ac: { ...defaultAc(source), points: 10, start: 1, stop: 1e12 } }), "ac");
    assert.equal(ac.x.log, true);
    const f = ac.families[0].x;
    assert.equal(f.length, 121);
    const y = out(ac);
    assert.ok(y.im, "AC results are complex");
    const { db, phase } = bode(y.re, y.im!);
    assert.ok(db[0] > 3, `${id}: the inverter amplifies at low frequency (${db[0].toFixed(2)} dB)`);
    assert.ok(Math.abs(Math.abs(phase[0]) - 180) < 1, `and inverts (${phase[0].toFixed(2)}°)`);
    // Above the bandwidth the gain settles at the gate-drain capacitive divider, below 0 dB.
    assert.ok(db[db.length - 1] < 0, `the gain has fallen below 0 dB at 1 THz (${db[db.length - 1].toFixed(2)} dB)`);
    const m = acMeasures(f, db, phase)!;
    assert.ok(m.bandwidth !== null && m.bandwidth > 1e6 && m.bandwidth < 1e12, `-3 dB bandwidth ${m.bandwidth}`);
    assert.ok(m.unityFreq !== null && m.unityFreq > m.bandwidth!, `unity-gain frequency ${m.unityFreq}`);
    assert.ok(m.phaseMargin !== null && m.phaseMargin > 0 && m.phaseMargin < 180, `phase margin ${m.phaseMargin}`);
    // The stimulus itself is 1 V at 0°.
    const input = out(ac, 0, "v(in)");
    assert.ok(Math.abs(input.re[0] - 1) < 1e-9 && Math.abs(input.im![0]) < 1e-9);
  });

  test(`noise on ${id}`, () => {
    const { cell, env } = amplifier(id);
    const noise = only(simulate(cell, env, { ...off, noise: { ...defaultNoise("out", source), points: 20, start: 1, stop: 1e9 } }), "noise");
    assert.deepEqual(noise.variables.sort(), ["inoise_spectrum", "onoise_spectrum"]);
    const fam = noise.families[0];
    const on = fam.columns.get("onoise_spectrum")!.re;
    assert.ok(on.every((v) => v > 0), "the density is positive everywhere");
    assert.ok(on[0] > 10 * on[on.length - 1], "flicker noise dominates at 1 Hz");
    const total = fam.totals?.onoise_total;
    assert.ok(total && total > 0, "the simulator's total is kept");
    const ours = integrateNoise(fam.x, on);
    assert.ok(Math.abs(ours - total) < 0.02 * total, `${id}: integrating the density (${ours}) agrees with the simulator's total (${total})`);
    // Input-referred noise is the output noise divided by the gain.
    const inTotal = fam.totals!.inoise_total;
    assert.ok(inTotal > 0 && inTotal < total);
  });

  test(`pole-zero on ${id}: the dominant pole sits at the AC bandwidth, in the left half plane`, () => {
    const { cell, env } = amplifier(id);
    const { plots, plan } = runPlots(cell, env, { ...off, pz: defaultPz("in", "out") });
    assert.match(plan.runs[0].netlist, /^\.pz in 0 out 0 vol pz$/m);
    const pz = readPoleZero(plots);
    assert.ok(pz, "there is a pole-zero result");
    assert.ok(pz.poles.length >= 1, `${id}: poles found (${pz.summary})`);
    assert.equal(pz.stable, true, pz.summary);
    assert.ok(pz.poles.every((p) => p.re < 0));
    const ac = only(simulate(cell, env, { ...off, ac: { ...defaultAc(source), points: 20, start: 1, stop: 1e12 } }), "ac");
    const y = out(ac);
    const { db, phase } = bode(y.re, y.im!);
    const bw = acMeasures(ac.families[0].x, db, phase)!.bandwidth!;
    const dominant = pz.poles[0].hz;
    assert.ok(dominant > bw / 1.5 && dominant < bw * 1.5, `${id}: dominant pole ${dominant} Hz vs -3 dB bandwidth ${bw} Hz`);
  });

  test(`transient noise on ${id}: the source carries the white noise it was given`, () => {
    const { cell, env, vdd } = amplifier(id);
    const density = 1e-6, fmax = 1e9;
    const { plots, plan } = runPlots(cell, env, { ...off, tran: true, stop: 200e-9, step: 0.5e-9, tranNoise: { ...defaultTranNoise(source), density, fmax } });
    assert.match(plan.runs[0].netlist, /^VV1 in 0 dc [^ ]+ trnoise\(/m);
    const tran = plots.find((p) => /^transient/i.test(p.name))!;
    const vin = tran.data[tran.vars.findIndex((v) => v.name === "v(in)")];
    const mean = vin.reduce((a, v) => a + v, 0) / vin.length;
    const rms = Math.sqrt(vin.reduce((a, v) => a + (v - mean) ** 2, 0) / vin.length);
    const want = density * Math.sqrt(fmax);
    assert.ok(Math.abs(mean - vdd / 2) < 0.2 * want + 1e-6, `${id}: the DC value stays (${mean})`);
    assert.ok(rms > 0.6 * want && rms < 1.4 * want, `${id}: input noise ${rms} V rms vs ${want} V rms asked for`);
    const vout = tran.data[tran.vars.findIndex((v) => v.name === "v(out)")];
    const om = vout.reduce((a, v) => a + v, 0) / vout.length;
    assert.ok(Math.sqrt(vout.reduce((a, v) => a + (v - om) ** 2, 0) / vout.length) > rms, `${id}: the amplifier makes the noise larger at its output`);
    // Without the setting the input is quiet.
    const quiet = runPlots(cell, env, { ...off, tran: true, stop: 20e-9, step: 0.5e-9 }).plots.find((p) => /^transient/i.test(p.name))!;
    const q = quiet.data[quiet.vars.findIndex((v) => v.name === "v(in)")];
    assert.ok(Math.max(...q) - Math.min(...q) < 1e-9);
  });

  test(`parameter sweep and temperature sweep on ${id}`, () => {
    const { cell, env, vdd } = amplifier(id);
    const nmos = cell.parts.find((p) => p.kind === "device" && p.device === env.pdk.defaultDevices.nmos)!;
    const w = env.pdk.devices.find((d) => d.id === nmos.device)!.params.w;
    const sweep = { on: true, target: `${nmos.name}.w`, start: w.default, stop: w.default * 4, count: 3, scale: "lin" as const };
    const sets = simulate(cell, env, { ...off, op: true, tran: true, stop: 1e-9, step: 1e-11, sweep });
    // Operating points of a sweep come back as one curve against the swept value.
    const op = only(sets, "op");
    assert.deepEqual(Array.from(op.families[0].x), [w.default, w.default * 2.5, w.default * 4]);
    const y = out(op).re;
    assert.ok(y[0] > y[1] && y[1] > y[2], `a wider NMOS pulls the output lower (${y.join(", ")})`);
    // And every other analysis becomes a family of curves.
    const tran = only(sets, "tran");
    assert.equal(tran.families.length, 3);
    assert.match(tran.families[1].label, /µm$/);
    assert.ok(tran.familyName?.includes(nmos.name));

    const temp = only(simulate(cell, env, { ...off, op: true, sweep: { on: true, target: "temp", start: -40, stop: 125, count: 3, scale: "lin" } }), "op");
    assert.deepEqual(Array.from(temp.families[0].x), [-40, 42.5, 125]);
    assert.equal(temp.x.unit, "°C");
    assert.equal(new Set(out(temp).re.map((v) => v.toFixed(6))).size, 3, "temperature changes the operating point");

    // Sweeping a source value replaces its DC level.
    const src = only(simulate(cell, env, { ...off, op: true, sweep: { on: true, target: source, start: 0, stop: vdd, count: 2, scale: "lin" } }), "op");
    const v = out(src).re;
    assert.ok(v[0] > 0.98 * vdd && v[1] < 0.02 * vdd, `input at 0 V and at the supply (${v.join(", ")})`);

    // A value outside the PDK's limits is refused before anything runs.
    const bad = simProblems({ ...cell, sim: { ...off, op: true, sweep: { ...sweep, stop: (w.max ?? 1e6) * 2 } } }, env.pdk);
    assert.match(bad.map((b) => b.message).join(), /must stay between/);
  });

  test(`Monte Carlo on ${id}`, () => {
    const { cell, env } = amplifier(id);
    assert.ok(env.pdk.simulator.ngspice.monteCarlo, `${id} declares statistical models`);
    const sim: SimSettings = { ...off, op: true, mc: { ...defaultMc(), runs: 6, seed: 11 } };
    const first = out(only(simulate(cell, env, sim), "op")).re;
    assert.equal(first.length, 6);
    assert.ok(new Set(first.map((v) => v.toFixed(6))).size >= 5, `${id}: runs differ (${first.join(", ")})`);
    const again = out(only(simulate(cell, env, sim), "op")).re;
    assert.deepEqual(again, first, "the same seed gives the same runs");
    const other = out(only(simulate(cell, env, { ...sim, mc: { ...sim.mc!, seed: 500 } }), "op")).re;
    assert.notDeepEqual(other, first, "another seed gives other runs");
  });

  test(`simulator options and maximum time step on ${id}`, () => {
    const { cell, env } = amplifier(id);
    const sim: SimSettings = { ...off, tran: true, stop: 2e-9, step: 1e-10, options: { reltol: 1e-5, abstol: 1e-14, vntol: 1e-7, gmin: 1e-13, method: "gear", maxStep: 2e-12 } };
    const plan = planRuns({ ...cell, sim }, env, { corner: env.project.corner });
    assert.match(plan.runs[0].netlist, /^\.options reltol=0\.00001 abstol=1e-14 vntol=1e-7 gmin=1e-13 method=gear$/m);
    assert.match(plan.runs[0].netlist, /^\.tran 1e-10 2e-9 0 2e-12$/m);
    const tran = only(simulate(cell, env, sim), "tran");
    const t = tran.families[0].x;
    let widest = 0;
    for (let i = 1; i < t.length; i++) widest = Math.max(widest, t[i] - t[i - 1]);
    assert.ok(widest <= 2e-12 * 1.001, `no time step is longer than the limit (${widest})`);
  });
}

test("a PDK without statistical models says so instead of failing", () => {
  const { cell, env } = amplifier(ids[0]);
  const { monteCarlo: _removed, ...ngspice } = env.pdk.simulator.ngspice;
  const pdk = { ...env.pdk, simulator: { ngspice } };
  const sim: SimSettings = { ...off, op: true, mc: defaultMc() };
  const problems = simProblems({ ...cell, sim }, pdk);
  assert.equal(problems.length, 1);
  assert.equal(problems[0].tab, "mc");
  assert.match(problems[0].message, /do not describe manufacturing variation, so Monte Carlo is not available for this process/);
  assert.throws(() => planRuns({ ...cell, sim }, { ...env, pdk }, { corner: env.project.corner }), /Monte Carlo is not available/);
});

test("settings mistakes are caught with plain messages", () => {
  const { cell, env, vdd } = amplifier(ids[0]);
  const messages = (sim: SimSettings) => simProblems({ ...cell, sim }, env.pdk).map((p) => p.message);
  assert.deepEqual(messages(off), ["Turn on at least one analysis."]);
  assert.match(messages({ ...off, ac: { ...defaultAc(""), on: true } }).join(), /AC: choose a source: .*V1/);
  // A cell with no source of its own (a parent of blocks) is told to add one, not to choose.
  const bare = { ...cell, parts: cell.parts.filter((p) => !["vsource", "isource", "vdd", "port"].includes(p.kind)) };
  assert.deepEqual(simProblems({ ...bare, sim: { ...off, ac: { ...defaultAc(""), on: true } } }, env.pdk).map((p) => p.message), [
    "AC: the drawing has no source to choose. Add one with an AC value (a voltage or current source, ac: 1) to this cell; a source inside a block does not count.",
  ]);
  assert.match(messages({ ...off, ac: defaultAc("V7") }).join(), /source V7 is not in the drawing\. Choose one of /);
  assert.match(messages({ ...off, noise: defaultNoise("", "V1") }).join(), /choose the output net/);
  assert.match(messages({ ...off, dc: { ...defaultDc("V1", vdd), step: 0 } }).join(), /step must be larger than zero/);
  assert.match(messages({ ...off, dc: { on: true, source: "temp", start: -200, stop: 100, step: 10 } }).join(), /characterised from -40 °C to 125 °C/);
  assert.match(messages({ ...off, op: true, sweep: { on: true, target: "temp", start: 0, stop: 50, count: 3, scale: "lin" }, mc: defaultMc() }).join(), /cannot run together/);
  assert.match(messages({ ...off, op: true, options: { reltol: 2 } }).join(), /Relative tolerance must be below 1/);
});

test("the xschem export carries every enabled analysis, and ngspice accepts what it writes", () => {
  const { cell: base, env, vdd } = amplifier(ids[0]);
  // A current source on the output, as a second source to sweep.
  const cell: Cell = addPart(base, { kind: "isource", rot: 0, flip: false, x: 360, y: 180, wave: { type: "dc", v: 0 } }).cell;
  const temp = env.pdk.simulator.ngspice.temperature;
  const sim: SimSettings = {
    tran: true,
    stop: 20e-9,
    step: 10e-12,
    op: true,
    dc: { on: true, source: "I1", start: -10e-6, stop: 10e-6, step: 1e-6, second: { on: true, source: "temp", start: temp.max, stop: temp.min, step: 50 } },
    ac: { ...defaultAc("V1"), points: 5, stop: 1e6 },
    noise: { ...defaultNoise("out", "V1"), points: 5, stop: 1e6 },
    temperature: 85,
    options: { reltol: 1e-4, method: "gear", maxStep: 5e-12 },
    sweep: { on: true, target: "V1", start: 0.2, stop: vdd, count: 3, scale: "lin" },
  };
  const { lines, notExported } = xschemAnalyses({ ...cell, sim }, env);
  assert.deepEqual(notExported, []);
  for (const want of [".temp 85", ".op", ".tran 1e-11 2e-8 0 5e-12", ".dc I1 -0.00001 0.00001 0.000001 temp", ".ac dec 5 1 1000000", ".noise v(out) V1 dec 5 1 1000000", ".control", "  alter V1 dc = $latchworks_value", "  run", ".endc"]) {
    assert.ok(lines.some((l) => l.startsWith(want)), `${want} is among:\n${lines.join("\n")}`);
  }
  assert.match(lines.find((l) => l.startsWith(".dc"))!, new RegExp(`temp ${temp.max} ${temp.min} -50$`), "a falling sweep steps downwards");
  assert.match(lines.find((l) => l.startsWith(".options"))!, /reltol=0?\.0001|reltol=1e-0?4/);
  assert.match(lines.find((l) => l.startsWith(".options"))!, /method=gear/);
  assert.match(lines.find((l) => l.startsWith("foreach"))!, new RegExp(`^foreach latchworks_value 0\\.2 .* ${vdd}$`));

  // The schematic holds the same commands, and the AC input carries the small-signal stimulus.
  const sch = exportXschem({ ...cell, sim }, { ...env, project: { ...env.project, cells: [{ ...cell, sim }] } })["inverter.sch"];
  assert.ok(sch.includes(".noise v(out) V1 dec 5 1 1000000") && sch.includes(".dc I1"), "the analyses are in the code block");
  assert.match(sch, /name=V1 value="dc [\d.]+ ac 1 0"/);
  assert.match(sch, /devices\/isource\.sym\} \d+ \d+ 0 0 \{name=I1 value=0\}/);

  // A sweep of the supply names xschem's supply source; device sizes and Monte Carlo are reported, not silently dropped.
  const supply = `supply_${env.pdk.defaultSupply}`;
  const more = xschemAnalyses({ ...cell, sim: { ...off, op: true, ac: defaultAc(supply), sweep: { on: true, target: "temp", start: 0, stop: 50, count: 3, scale: "lin" } } }, env);
  assert.ok(more.lines.includes("  set temp = $latchworks_value") && more.lines.includes("foreach latchworks_value 0 25 50"));
  const width = xschemAnalyses({ ...cell, sim: { ...off, op: true, sweep: { on: true, target: "M1.w", start: 1, stop: 2, count: 2, scale: "lin" }, mc: defaultMc() } }, env);
  assert.equal(width.notExported.length, 2);
  assert.ok(width.lines.every((l) => !l.startsWith(".control")));
  assert.ok(width.lines.some((l) => l.startsWith("* Parameter sweep of M1.w")) && width.lines.some((l) => l.startsWith("* Monte Carlo")));

  // ngspice runs the commands on a circuit that uses the names xschem gives the sources.
  const deck = ["* xschem-style names", `V1 in 0 dc ${vdd / 2} ac 1 0`, "I1 out 0 0", "R1 in out 10k", "R2 out 0 10k", "C1 out 0 1p", ...lines, ".end"].join("\n");
  const ran = runNetlist(deck, loadPdk(ids[0]));
  const plots = ran.plots.map((p) => p.name);
  for (const name of ["Transient Analysis", "DC transfer characteristic", "AC Analysis", "Noise Spectral Density Curves", "Operating Point"]) {
    assert.ok(plots.includes(name), `${name} was run (plots: ${plots.join(", ")})`);
  }
  // The loop ran the analyses once per value before the final pass (which is the only one a batch run writes to the file).
  const passes = (ran.log.match(/No\. of Data Rows/g) ?? []).length;
  assert.ok(passes >= 4 * 5, `the loop repeated the five analyses for each of the three values, then the final pass (${passes} analyses in the log)`);
  assert.match(ran.log, new RegExp(`\\bin\\s+${vdd}\\b`), "the last stepped value was applied to V1");
  assert.doesNotMatch(ran.log, /unknown|unrecognized|syntax error/i);
});

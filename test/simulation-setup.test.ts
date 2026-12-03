// Unit tests for the simulation set-up and spec features: SPICE convergence options in the
// netlist and their Xyce form (core/netlist.ts, core/simulators.ts), the noise analysis's
// reference net and the pole-zero analysis's reference nets and search (core/model/analyses.ts),
// the nested parameter sweep (planRuns in app/src/model/run.ts and its checks), spec signals
// written as expressions, the Monte Carlo mode of a spec matrix, and the two-port noise
// parameters as spec kinds (app/src/model/specs.ts). No simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_RUNS, secondSweep, simProblems, sweepChoices, sweepRunCount, toAnalyses } from "../core/model/analyses.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { buildNetlist, CONVERGENCE_OPTIONS } from "../core/netlist.ts";
import { adaptForVacask, adaptForXyce } from "../core/simulators.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { defaultMonteCarloMode, monteCarloModes } from "../core/pdk.ts";
import type { Cell, Measurement, Project, SimSettings } from "../core/model/types.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { planRuns } from "../app/src/model/run.ts";
import { resultSets, type ResultSet } from "../app/src/model/results.ts";
import { expressionColumn, isExpressionSignal, measureAll, resolveMatrix, specSim, unitOf, type EvalContext } from "../app/src/model/specs.ts";
import { twoPortNoiseParams } from "../core/rf.ts";
import type { PlotData } from "../app/src/bridge.ts";

const pdk = loadPdk(listPdkIds()[0]);

function setup(sim?: Partial<SimSettings>) {
  const base = inverterCell(pdk);
  const cell: Cell = { ...base, sim: { ...base.sim, ...sim } };
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  return { cell, env: { pdk, project } };
}
const netlistOf = (sim: Partial<SimSettings>) => {
  const { cell, env } = setup(sim);
  return buildNetlist(toCircuit(cell, env).circuit, pdk, {});
};
const optionsLine = (netlist: string) => netlist.split("\n").find((l) => /^\.options\b/i.test(l)) ?? "";

// ---------- convergence options ----------

test("convergence options are written on the .options line: counts as integers, noopiter as a flag, unset ones left out", () => {
  const n = netlistOf({ options: { itl1: 300.4, itl2: 80, itl4: 25, gminsteps: 0, srcsteps: 12, noopiter: true, gshunt: 1e-12, cshunt: 1e-15, trtol: 1, rshunt: 1e12 } });
  const line = optionsLine(n);
  for (const w of ["itl1=300", "itl2=80", "itl4=25", "gminsteps=0", "srcsteps=12", "noopiter", "trtol=1"]) assert.ok(line.split(/\s+/).includes(w), `${w} in ${line}`);
  assert.match(line, /\bgshunt=1e-12\b|\bgshunt=1p\b/i);
  assert.match(line, /\bcshunt=\S+/);
  assert.match(line, /\brshunt=\S+/);
  // A false flag and an option left unset write nothing.
  const off = optionsLine(netlistOf({ options: { noopiter: false, itl1: 120 } }));
  assert.ok(!/noopiter/.test(off), off);
  assert.ok(!/itl4|gminsteps|cshunt/.test(off), off);
  // Every knob the UI offers is one the netlister knows.
  assert.deepEqual([...CONVERGENCE_OPTIONS].sort(), ["cshunt", "gminsteps", "gshunt", "itl1", "itl2", "itl4", "noopiter", "rshunt", "srcsteps", "trtol"]);
  // toAnalyses passes them on, and drops undefined ones.
  const { options } = toAnalyses({ ...setup().cell.sim, options: { itl1: 200, cshunt: undefined } });
  assert.deepEqual(options, { itl1: 200 });
});

test("on Xyce, the Newton limits become nonlin / nonlin-tran maxstep, and the stepping options are left out with a reason", () => {
  const n = netlistOf({ options: { itl1: 300, itl4: 40, gminsteps: 5, srcsteps: 5, noopiter: true, gshunt: 1e-12 } });
  const x = adaptForXyce(n);
  assert.ok(x.netlist.split("\n").includes(".options nonlin maxstep=300"), x.netlist);
  assert.ok(x.netlist.split("\n").includes(".options nonlin-tran maxstep=40"), x.netlist);
  for (const k of ["gminsteps=5", "srcsteps=5", "noopiter"]) assert.ok(x.warnings.some((w) => w.includes(k) && /chooses its own/.test(w)), k);
  assert.ok(x.warnings.some((w) => w.includes("gshunt") && /no Xyce equivalent/.test(w)));
  assert.ok(!/itl1|gminsteps/.test(x.netlist));
  // VACASK has no such knobs: they are left out with a warning, never passed through.
  const v = adaptForVacask(n);
  assert.ok(!/itl1|gminsteps|noopiter/.test(v.netlist));
  assert.ok(v.warnings.length > 0);
});

// ---------- noise reference, pole-zero ----------

test("the noise analysis can be measured between two nets, and pole-zero takes reference nets and what to search for", () => {
  const noise = { on: true, output: "out", reference: "in", input: "V1", scale: "dec" as const, points: 10, start: 1, stop: 1e9 };
  const { analyses } = toAnalyses({ ...setup().cell.sim, noise });
  assert.equal(analyses.find((a) => a.type === "noise")!.type, "noise");
  assert.deepEqual((analyses.find((a) => a.type === "noise") as { reference?: string }).reference, "in");
  assert.match(netlistOf({ noise }), /^\.noise v\(out,in\) /m);
  // Ground as the reference is the plain single-ended form.
  assert.match(netlistOf({ noise: { ...noise, reference: "0" } }), /^\.noise v\(out\) /m);
  const ground = toAnalyses({ ...setup().cell.sim, noise: { ...noise, reference: "0" } }).analyses.find((a) => a.type === "noise") as { reference?: string };
  assert.equal(ground.reference, undefined);

  const pz = { on: true, input: "in", output: "out", transfer: "vol" as const, inputRef: "0", outputRef: "in", find: "pol" as const };
  const a = toAnalyses({ ...setup().cell.sim, tran: false, pz }).analyses.find((x) => x.type === "pz") as Record<string, unknown>;
  assert.equal(a.outputRef, "in");
  assert.equal(a.inputRef, undefined);
  assert.equal(a.find, "pol");
  assert.match(netlistOf({ tran: false, pz }), /^\.pz in 0 out in vol pol$/m);
  // The default search ("pz") and ground references write the classic line.
  assert.match(netlistOf({ tran: false, pz: { on: true, input: "in", output: "out", transfer: "cur" } }), /^\.pz in 0 out 0 cur pz$/m);
});

// ---------- nested parameter sweep ----------

test("a nested sweep runs the inner sweep once per outer value, outer-major, with both values on each run", () => {
  const { cell, env } = setup();
  const choices = sweepChoices(cell, pdk, env.project.params);
  const source = choices.find((c) => c.value !== "temp" && !c.value.includes("."))!.value;
  const sweep: NonNullable<SimSettings["sweep"]> = { on: true, target: source, start: 0, stop: 1, count: 3, scale: "lin", second: { on: true, target: "temp", start: -40, stop: 85, count: 2, scale: "lin" } };
  const sim = { ...cell.sim, sweep };
  assert.deepEqual(simProblems({ ...cell, sim }, pdk, env.project.params), []);
  assert.equal(sweepRunCount(sweep), 6);
  const plan = planRuns({ ...cell, sim }, env, {});
  assert.equal(plan.runs.length, 6);
  assert.deepEqual(plan.sweep!.values, [0, 0.5, 1]);
  assert.deepEqual(plan.sweep!.outer!.values, [-40, 85]);
  assert.equal(plan.sweep!.outer!.target, "temp");
  assert.deepEqual(plan.runs.map((r) => r.run!.index), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(plan.runs.map((r) => r.run!.value), [0, 0.5, 1, 0, 0.5, 1]);
  assert.deepEqual(plan.runs.map((r) => r.run!.outer!.value), [-40, -40, -40, 85, 85, 85]);
  // Each netlist carries both values: the temperature and the source's DC value.
  for (const r of plan.runs) {
    assert.ok(r.netlist.split("\n").includes(`.temp ${r.run!.outer!.value}`), r.run!.label);
    assert.ok(r.run!.label.includes(", "), r.run!.label);
  }
  assert.notEqual(plan.runs[0].netlist, plan.runs[1].netlist);
  assert.notEqual(plan.runs[0].netlist, plan.runs[3].netlist);
  // Turned off, or without `second`, it is the plain sweep it always was.
  const flat = planRuns({ ...cell, sim: { ...sim, sweep: { ...sweep, second: { ...sweep.second!, on: false } } } }, env, {});
  assert.equal(flat.runs.length, 3);
  assert.equal(flat.sweep!.outer, undefined);
  assert.equal(flat.runs[0].run!.outer, undefined);
  const { second: _s, ...plain } = sweep;
  const old = planRuns({ ...cell, sim: { ...sim, sweep: plain } }, env, {});
  assert.deepEqual(old.runs.map((r) => r.netlist), flat.runs.map((r) => r.netlist));
  assert.equal(secondSweep(plain), null);
});

test("a nested sweep is refused past MAX_RUNS runs in total, or when both sweeps step the same quantity", () => {
  const { cell, env } = setup();
  const sweep: NonNullable<SimSettings["sweep"]> = { on: true, target: "temp", start: 0, stop: 50, count: 30, scale: "lin", second: { on: true, target: "temp", start: 0, stop: 1, count: 2, scale: "lin" } };
  const msgs = (s: typeof sweep) => simProblems({ ...cell, sim: { ...cell.sim, sweep: s } }, pdk, env.project.params).map((p) => p.message);
  assert.ok(msgs(sweep).some((m) => /Outer sweep: it steps the same quantity/.test(m)));
  const other = sweepChoices(cell, pdk, env.project.params).find((c) => c.value !== "temp")!;
  const big = { ...sweep, second: { on: true, target: other.value, start: 0, stop: 1, count: 20, scale: "lin" as const } };
  assert.ok(30 * 20 > MAX_RUNS);
  assert.ok(msgs(big).some((m) => m.includes(`30 × 20 = 600 runs, at most ${MAX_RUNS}`)), msgs(big).join("\n"));
  assert.throws(() => planRuns({ ...cell, sim: { ...cell.sim, sweep: big } }, env, {}), /at most/);
  assert.ok(msgs({ ...big, second: { ...big.second, count: 1 } }).some((m) => /Outer sweep: at least two values/.test(m)));
  assert.ok(msgs({ ...big, second: { ...big.second, scale: "log", start: -1 } }).some((m) => /Outer sweep: logarithmic spacing/.test(m)));
});

test("a nested sweep's operating points become one curve per outer value against the inner value", () => {
  const sweep = { kind: "sweep" as const, target: "V1", label: "V1", unit: "V", values: [0, 1, 2], outer: { target: "temp", label: "Temperature", unit: "°C", values: [0, 100] } };
  const plots: PlotData[] = [];
  for (const [k, t] of [0, 100].entries())
    for (const [i, v] of [0, 1, 2].entries())
      plots.push({ name: "Operating Point", points: 1, vars: [{ name: "v(out)", type: "voltage" }], data: [Float64Array.from([v * 2 + t])], run: { index: k * 3 + i, value: v, label: `${v} V, ${t} °C`, outer: { value: t, label: `${t} °C` } } } as unknown as PlotData);
  const op = resultSets(plots, sweep, null).find((s) => s.kind === "op")!;
  assert.equal(op.families.length, 2);
  assert.equal(op.familyName, "Temperature");
  assert.deepEqual(op.families.map((f) => f.label), ["0 °C", "100 °C"]);
  assert.deepEqual([...op.families[1].x], [0, 1, 2]);
  assert.deepEqual([...op.families[1].columns.get("v(out)")!.re], [100, 102, 104]);
});

// ---------- spec signals as expressions ----------

function tranSet(): ResultSet {
  const x = Float64Array.from({ length: 101 }, (_, i) => i * 1e-9);
  const p = Float64Array.from(x, (t) => 0.9 + 0.1 * Math.sin(2 * Math.PI * 1e7 * t));
  const n = Float64Array.from(x, (t) => 0.9 - 0.1 * Math.sin(2 * Math.PI * 1e7 * t));
  return { kind: "tran", x: { name: "Time", unit: "s", log: false }, familyName: null, families: [{ label: "", value: null, x, columns: new Map([["v(outp)", { re: p }], ["v(outn)", { re: n }]]) }], variables: ["v(outp)", "v(outn)"] };
}
const ctxOf = (sets: ResultSet[]): EvalContext => ({ sets, op: null, sources: {} });
const meas = (m: Partial<Measurement> & Pick<Measurement, "kind" | "analysis">): Measurement => ({ id: m.kind, name: m.kind, ...m });

test("a spec may measure an expression of signals: the differential output's peak to peak, mean and unit", () => {
  const set = tranSet();
  assert.ok(isExpressionSignal(" =v(outp)-v(outn)"));
  assert.ok(!isExpressionSignal("outp"));
  const c = expressionColumn(set, "=v(outp)-v(outn)");
  assert.ok(typeof c !== "string");
  assert.ok(Math.abs(Math.max(...c.re) - 0.2) < 1e-6);
  const r = measureAll(
    [meas({ kind: "pkpk", analysis: "tran", signal: "=v(outp)-v(outn)" }), meas({ kind: "mean", analysis: "tran", signal: "=(v(outp)+v(outn))/2" }), meas({ kind: "max", analysis: "tran", signal: "outp" })],
    ctxOf([set]),
  );
  assert.ok(Math.abs(r.pkpk.value! - 0.4) < 1e-3, `${r.pkpk.value}`);
  assert.ok(Math.abs(r.mean.value! - 0.9) < 1e-9, `${r.mean.value}`);
  assert.ok(Math.abs(r.max.value! - 1) < 1e-3);
  // The unit is the one given for the expression.
  assert.equal(unitOf(meas({ kind: "pkpk", analysis: "tran", signal: "=v(outp)-v(outn)", unit: "V" })), "V");
  // An empty or broken expression says why.
  assert.equal(expressionColumn(set, "= "), "Enter the signal expression.");
  const bad = measureAll([meas({ kind: "max", analysis: "tran", signal: "=v(nowhere)*2" })], ctxOf([set]));
  assert.equal(bad.max.value, null);
  assert.ok(bad.max.why && bad.max.why.length > 10, bad.max.why);
});

test("an expression over an AC result stays complex, so gain and phase come from it", () => {
  const x = Float64Array.from([1e3, 1e6, 1e9]);
  const set: ResultSet = {
    kind: "ac",
    x: { name: "Frequency", unit: "Hz", log: true },
    familyName: null,
    families: [{ label: "", value: null, x, columns: new Map([["v(outp)", { re: Float64Array.from([2, 2, 0]), im: Float64Array.from([0, 0, 2]) }], ["v(outn)", { re: Float64Array.from([-2, -2, 0]), im: Float64Array.from([0, 0, -2]) }]]) }],
    variables: ["v(outp)", "v(outn)"],
  };
  const c = expressionColumn(set, "=v(outp)-v(outn)");
  assert.ok(typeof c !== "string" && c.im);
  assert.deepEqual([...c.re], [4, 4, 0]);
  assert.deepEqual([...c.im!], [0, 0, 4]);
});

// ---------- Monte Carlo mode of a spec matrix ----------

test("a spec matrix's Monte Carlo mode overrides the simulation's, and is left out when not given", () => {
  const mc = loadPdk(listPdkIds().find((id) => monteCarloModes(loadPdk(id)).length > 1) ?? listPdkIds()[0]);
  const modes = monteCarloModes(mc);
  const { cell: c0 } = setup();
  const cell: Cell = { ...c0, sim: { ...c0.sim, mc: { on: false, runs: 10, seed: 1, mode: modes[0] } } };
  const pick = modes[modes.length - 1];
  const r = resolveMatrix({ corners: [], temperatures: [], mc: 5, mcMode: pick }, mc, cell);
  assert.equal(r.mcMode, pick);
  const sim = specSim(cell, r);
  assert.equal(sim.mc?.on, true);
  assert.equal(sim.mc?.mode, pick);
  const plain = resolveMatrix({ corners: [], temperatures: [], mc: 5 }, mc, cell);
  assert.equal("mcMode" in plain, false);
  assert.equal(specSim(cell, plain).mc?.mode, modes[0]);
  assert.ok(modes.includes(defaultMonteCarloMode(mc)));
});

// ---------- two-port noise parameters ----------

test("the S-parameter noise kinds read NFmin, Γopt and Rn and give NF at 50 Ω, Rn, |Γopt| and its angle", () => {
  const x = Float64Array.from([1e9, 2e9, 3e9]);
  const set: ResultSet = {
    kind: "sp",
    x: { name: "Frequency", unit: "Hz", log: true },
    familyName: null,
    families: [{ label: "", value: null, x, columns: new Map([["nfmin", { re: Float64Array.from([1, 1.5, 2]) }], ["sopt", { re: Float64Array.from([0.3, 0.3, 0.3]), im: Float64Array.from([0.4, 0.4, 0.4]) }], ["rn", { re: Float64Array.from([20, 20, 20]) }]]) }],
    variables: ["nfmin", "sopt", "rn"],
  };
  const r = measureAll(
    ["sp_nf50", "sp_rn", "sp_gopt", "sp_gopt_phase", "sp_nfmin"].map((kind) => meas({ kind, analysis: "sp", at: 2e9 })),
    ctxOf([set]),
  );
  const expect = twoPortNoiseParams(1.5, { re: 0.3, im: 0.4 }, 20, 50);
  assert.ok(Math.abs(r.sp_nf50.value! - expect.nf50Db) < 1e-9);
  assert.ok(r.sp_nf50.value! > 1.5, "NF at 50 Ω is never below NFmin");
  assert.ok(Math.abs(r.sp_rn.value! - 20) < 1e-9);
  assert.ok(Math.abs(r.sp_gopt.value! - 0.5) < 1e-9);
  assert.ok(Math.abs(r.sp_gopt_phase.value! - (Math.atan2(0.4, 0.3) * 180) / Math.PI) < 1e-9);
  assert.ok(Math.abs(r.sp_nfmin.value! - 1.5) < 1e-9);
  // Without the noise parameters, the figures say what to turn on.
  const bare = measureAll([meas({ kind: "sp_nf50", analysis: "sp", at: 2e9 })], ctxOf([{ ...set, families: [{ ...set.families[0], columns: new Map() }] }]));
  assert.match(bare.sp_nf50.why!, /turn on RF noise/);
  const outside = measureAll([meas({ kind: "sp_rn", analysis: "sp", at: 9e9 })], ctxOf([set]));
  assert.match(outside.sp_rn.why!, /outside the simulated range/);
});

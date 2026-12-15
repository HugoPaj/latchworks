// Every spec kind through every consumer that reads specs: a new kind (or a new consumer) that does
// not handle the others fails here, instead of in a dogfood round that happens to use the pair.
// Each kind is measured in full: every field its kind takes (signal, reference, level, edges, the
// occurrence, a window) and limits.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { migrateProjectPdk } from "../core/pdk-migrate.ts";
import { observedNets, specDirections } from "../core/pex.ts";
import { SOURCE_REFERENCE_KINDS, SOURCE_SIGNAL_KINDS } from "../core/agent-ops.ts";
import type { Cell, Project } from "../core/model/types.ts";
import { KINDS, SWEEP_WIDE_KINDS, atUnit, contextOf, describe, finishRun, fromCaceYaml, limitsText, toCsv, measureAll, measurementProblem, pendingRun, suggestName, summarise, sweepWideSpecs, toCaceYaml, unitOf, type KindDef, type MatrixRun, type Measurement } from "../app/src/model/specs.ts";
import type { PlotData } from "../app/src/bridge.ts";

const JUNK = /undefined|NaN|\[object|null\b/;

/** One measurement of kind `k` on `analysis` with every field the kind takes. */
function full(k: KindDef, analysis = k.analyses[0]): Measurement {
  const m: Measurement = { id: `m_${k.id}_${analysis}`, name: `S ${k.id} ${analysis}`, analysis, kind: k.id, min: 1, max: 2 };
  if (k.signal === "net") m.signal = "out";
  else if (k.signal === "source") m.signal = "supply";
  else if (k.signal === "noise") m.signal = "onoise_spectrum";
  if (k.id === "expr") m.expr = "2 * 1";
  if (k.reference) m.reference = k.refSource ? "supply" : "in";
  if (k.at) m.at = k.at.unit === "%" ? 2 : k.at.unit === "y" ? 0.9 : analysis === "tran" ? 5e-9 : analysis === "dc" ? 0.6 : 1e6;
  if (k.edge) m.edge = "fall";
  if (k.refEdge) m.refEdge = "fall";
  if (k.nth) m.nth = 2;
  if (k.window) Object.assign(m, analysis === "tran" ? { from: 1e-9, to: 1e-6 } : analysis === "dc" ? { from: 0.1, to: 1.2 } : { from: 10, to: 1e9 });
  return m;
}

const every = KINDS.flatMap((k) => k.analyses.map((a) => ({ k, m: full(k, a) })));

test("every spec kind is measurable on each analysis it names, and refused with a fix on another", () => {
  for (const { k, m } of every) assert.equal(measurementProblem(m), null, `${k.id} on ${m.analysis}`);
  for (const k of KINDS) {
    const other = (["tran", "dc", "ac", "noise", "op", "stb", "sp", "hb"] as const).find((a) => !k.analyses.includes(a));
    if (!other) continue;
    const why = measurementProblem({ kind: k.id, analysis: other });
    assert.ok(why && new RegExp(k.analyses.map((a) => ({ tran: "transient", dc: "dc", ac: "ac", noise: "noise", op: "operating", stb: "stability|loop", sp: "s-param", hb: "harmonic" })[a]).join("|"), "i").test(why), `${k.id} on ${other}: ${why}`);
  }
});

test("every spec kind reads as text with no placeholder in it", () => {
  for (const { k, m } of every) {
    for (const [what, text] of [["describe", describe(m)], ["suggestName", suggestName(m, [])], ["limitsText", limitsText(m)], ["unitOf", unitOf(m)], ["atUnit", atUnit(m)]] as const)
      assert.doesNotMatch(text, JUNK, `${k.id} on ${m.analysis}: ${what} "${text}"`);
    // An occurrence other than the first, and a falling edge, are part of what the spec measures.
    if (k.nth) assert.match(describe(m), /2nd/, `${k.id}: describe names the occurrence: ${describe(m)}`);
  }
});

test("every spec kind survives a CACE datasheet and back", () => {
  const sky = loadPdk("sky130");
  const ms = every.map(({ m }) => m);
  const cell = { id: "c", name: "amp", parts: [], wires: [], sim: { tran: true, stop: 1e-6, step: 1e-9 }, specs: { measurements: ms, matrix: {} } } as unknown as Cell;
  const back = fromCaceYaml(toCaceYaml(cell, sky)).measurements;
  assert.equal(back.length, ms.length);
  const fields = ["name", "analysis", "kind", "signal", "reference", "at", "edge", "refEdge", "nth", "from", "to", "expr", "min", "max", "target"] as const;
  for (let i = 0; i < ms.length; i++)
    for (const f of fields) assert.deepEqual(back[i][f], ms[i][f], `${ms[i].kind} on ${ms[i].analysis}: ${f}`);
});

test("every spec kind is better one way, or is listed here as having no way", () => {
  // A window around a value (a level, a frequency, a point on the curve) is better nowhere in
  // particular: a spec of one of these is judged by its limits alone.
  const NEITHER = new Set(["min", "max", "pkpk", "mean", "rms", "value", "cross", "freq", "period", "duty", "op", "phase_at", "sp_gopt", "sp_gopt_phase", "expr"]);
  const dirs = specDirections(KINDS.map((k) => ({ name: k.id, kind: k.id })));
  for (const k of KINDS) assert.equal(k.id in dirs, !NEITHER.has(k.id), `${k.id}: ${k.id in dirs ? "has a direction but is listed as having none" : "has no direction: add it to HIGHER_KINDS or LOWER_KINDS in core/pex.ts, or to NEITHER here"}`);
});

test("renaming a net leaves alone the spec fields that name a source or a curve, and only those", () => {
  // rename_net (core/agent-ops.ts) cannot read KINDS, which is the app's: its lists must be KINDS' own.
  assert.deepEqual([...SOURCE_SIGNAL_KINDS].sort(), KINDS.filter((k) => k.signal === "source" || k.signal === "noise").map((k) => k.id).sort());
  assert.deepEqual([...SOURCE_REFERENCE_KINDS].sort(), KINDS.filter((k) => k.refSource).map((k) => k.id).sort());
});

test("the nets every spec kind reads are brought out after layout", () => {
  for (const { k, m } of every) {
    const nets = observedNets([m]);
    if (k.signal === "net") assert.ok(nets.includes("out"), `${k.id}: its signal`);
    if (k.reference && !k.refSource) assert.ok(nets.includes("in"), `${k.id}: its reference`);
  }
  // A signal written as an expression, a differential voltage, or a spec expression reads its nets too.
  assert.deepEqual(observedNets([{ signal: "=v(a)-v(b)" }]).sort(), ["a", "b"]);
  assert.deepEqual(observedNets([{ signal: "v(p, n)" }]).sort(), ["n", "p"]);
  assert.deepEqual(observedNets([{ signal: "=db20(v(o)/v(i))" }]).sort(), ["i", "o"]);
  assert.ok(observedNets([{ expr: "at(v(vin), t_fall)" }]).includes("vin"));
  assert.ok(!observedNets([{ signal: "i(V1)" }, { signal: "=i(VL)*2" }]).some((n) => /i\(|^vl$|^v1$/i.test(n)), "a source's current is no net");
});

test("migrating to another supply scales, flags or keeps every spec kind, as its unit says", () => {
  const sky = loadPdk("sky130"), ihp = loadPdk("ihp-sg13g2");
  // A kind whose figure follows the supply: scaled. One that may (a swing, a slew): kept, flagged for
  // review. One in time, frequency, a ratio, dB, degrees, a count, or a budget (current, power, noise):
  // kept. Each kind on a net called out, whose limits are 1 and 2.
  const SCALED = new Set(["min", "max", "pkpk", "mean", "rms", "value", "op"]);
  const LEVEL = new Set(["cross"]); // its level (at) is scaled, its limits (a time) are not
  const FLAGGED = new Set(["slew", "hb_fund", "hb_iip3_v"]);
  const ms = KINDS.filter((k) => k.id !== "expr").map((k) => full(k, k.analyses.includes("tran") ? "tran" : k.analyses[0]));
  const cell = { id: "c", name: "amp", parts: [], wires: [], sim: { tran: true, stop: 1e-6, step: 1e-9 }, specs: { measurements: ms, matrix: {} } } as unknown as Cell;
  const p0: Project = { format: "latchworks.project/0", name: "p", pdk: { id: sky.id, version: sky.version }, corner: sky.simulator.ngspice.defaultCorner, cells: [cell] };
  const { project, report } = migrateProjectPdk(p0, sky, ihp);
  const k = ihp.supplies[ihp.defaultSupply].nominal / sky.supplies[sky.defaultSupply].nominal;
  for (const m of project.cells[0].specs!.measurements) {
    const was = ms.find((x) => x.id === m.id)!;
    const flagged = report.some((r) => r.part === m.name && r.severity === "warning");
    const near = (a: number | undefined, b: number) => a !== undefined && Math.abs(a - b) <= 1e-5 * Math.abs(b);
    if (SCALED.has(m.kind)) assert.ok(near(m.min, 1 * k) && near(m.max, 2 * k), `${m.kind}: limits follow the supply`);
    else assert.ok(m.min === 1 && m.max === 2, `${m.kind}: limits kept`);
    if (LEVEL.has(m.kind)) assert.ok(near(m.at, was.at! * k), `${m.kind}: its level follows the supply`);
    else if (m.kind !== "value") assert.equal(m.at, was.at, `${m.kind}: at kept`);
    assert.equal(flagged, FLAGGED.has(m.kind), `${m.kind}: ${flagged ? "flagged" : "not flagged"}`);
  }
});

test("a power-sweep spec in a spec matrix is measured over its condition's steps, once per condition", () => {
  // The kinds read over a whole sweep are exactly the power-sweep kinds.
  assert.deepEqual([...SWEEP_WIDE_KINDS].sort(), KINDS.filter((k) => /\(power sweep\)/.test(k.label)).map((k) => k.id).sort());
  // An amplifier of 10 dB that compresses as tanh into 1 V, at 1 GHz, its input stepped from −20 to
  // 10 dBm: the matrix runs each step as a run of its own, under two corners; at ss it is 1 dB weaker.
  const f0 = 1e9, n = 2000;
  const t = Float64Array.from({ length: n }, (_, i) => (i * 20) / f0 / (n - 1));
  const plotAt = (pin: number, corner: string): PlotData => {
    const a = Math.sqrt(100 * 10 ** ((pin + (corner === "ss" ? 9 : 10) - 30) / 10));
    return { name: "Transient Analysis", vars: [{ name: "time", type: "time" }, { name: "v(out)", type: "voltage" }], points: n, data: [t, t.map((x) => Math.tanh(a) * Math.sin(2 * Math.PI * f0 * x))] };
  };
  const sim = { tran: true, stop: 20 / f0, step: 0.01 / f0, sweep: { on: true, target: "P1.powerDbm", start: -20, stop: 10, count: 31, scale: "lin" } } as never;
  const pins = Array.from({ length: 31 }, (_, i) => -20 + i);
  // The typical run is the nominal corner's middle step, as planMatrix marks it.
  const matrix: MatrixRun[] = ["ss", "tt"].flatMap((corner) => pins.map((pin, i) => ({ key: `${corner}|${i}`, label: `${corner}, P1 ${pin} dBm`, corner, temperature: 27, supply: "nom" as const, supplyVolts: 1.8, sub: { kind: "sweep" as const, label: `P1 ${pin} dBm`, value: pin }, nominal: corner === "tt" && i === 15, netlist: "", cacheKey: "", sim, sources: {} })));
  const ms: Measurement[] = [
    { id: "p1", name: "IP1dB", analysis: "tran", kind: "rf_ip1db", signal: "out", at: f0, min: -10 },
    { id: "mx", name: "Peak", analysis: "tran", kind: "max", signal: "out", max: 2 },
  ];
  const plots = new Map(matrix.map((r) => [r.key, [plotAt(r.sub!.value, r.corner)]]));
  const runs = matrix.map((r) => finishRun(pendingRun(r), measureAll(ms, contextOf(plots.get(r.key)!, r.sim, r.sources)), 0));
  assert.ok(runs.every((r) => r.values.p1 === null), "a step alone has no P1dB");
  const done = sweepWideSpecs(ms, matrix, runs, (k) => plots.get(k));
  // Each condition's value on its nominal step, else its first.
  const hosts = new Set(["tt|15", "ss|0"]);
  const at = (k: string) => done.find((r) => r.key === k)!.values.p1!;
  assert.ok(Math.abs(at("tt|15") - -4.5) < 0.5 && Math.abs(at("ss|0") - -3.5) < 0.5, `P1dB ${at("tt|15")} at tt, ${at("ss|0")} at ss`);
  assert.ok(done.filter((r) => !hosts.has(r.key)).every((r) => !("p1" in r.values) && !r.why?.p1), "the other steps leave it out");
  assert.ok(done.every((r) => r.values.mx !== undefined), "a spec read step by step is left as it was");
  const row = summarise(ms, done).rows.find((x) => x.id === "p1")!;
  assert.equal(row.n, 2, "one value per condition");
  assert.equal(row.status, "pass");
  assert.equal(row.typ, at("tt|15"), "the typical value is the nominal corner's");
  // A step without the spec is judged on the specs it has: every step passes here.
  const csv = toCsv(ms, done, (c) => c);
  assert.ok(!/,no\r?$/m.test(csv), "no step reads as failing for leaving the sweep's spec out");
  assert.equal(csv.split(/\r?\n/).filter((l) => /,yes$/.test(l)).length, 62, "every step passes");
});

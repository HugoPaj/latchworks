// Dogfood: a GF180MCU Schmitt trigger built through MCP, its thresholds read as spec expressions over
// other specs (at(v(in), t_fall)), migrated to SKY130 with those thresholds following the supply, and its
// layout's density reported as the chip's to meet.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { migrateProjectPdk } from "../core/pdk-migrate.ts";
import type { Cell, Project } from "../core/model/types.ts";
import { resultSets, type PlotData } from "../app/src/model/results.ts";
import { measureAll, type Measurement } from "../app/src/model/specs.ts";

// A triangle on in (0 → 3.3 V over 10 µs and back) and the inverting output switching at 5.45 µs and 16.25 µs.
function transient() {
  const n = 2001;
  const t = new Float64Array(n).map((_, i) => (i * 20e-6) / (n - 1));
  const vin = t.map((x) => (x <= 10e-6 ? (3.3 * x) / 10e-6 : (3.3 * (20e-6 - x)) / 10e-6));
  const vout = t.map((x) => (x < 5.4e-6 ? 3.3 : x < 5.5e-6 ? 3.3 * (1 - (x - 5.4e-6) / 0.1e-6) : x < 16.2e-6 ? 0 : x < 16.3e-6 ? (3.3 * (x - 16.2e-6)) / 0.1e-6 : 3.3));
  const plot: PlotData = { name: "Transient Analysis", vars: [{ name: "time", type: "time" }, { name: "v(in)", type: "voltage" }, { name: "v(out)", type: "voltage" }], points: n, data: [t, vin, vout] };
  return resultSets([plot], undefined, { tran: true, stop: 20e-6, step: 10e-9 } as never);
}

const SPECS: Measurement[] = [
  { id: "a", name: "t_fall", analysis: "tran", kind: "cross", signal: "out", at: 1.65, edge: "fall" },
  { id: "b", name: "t_rise", analysis: "tran", kind: "cross", signal: "out", at: 1.65, edge: "rise" },
  { id: "c", name: "VTH_hi", analysis: "tran", kind: "expr", expr: "at(v(in), t_fall)", unit: "V", min: 1.6, max: 2.6 },
  { id: "d", name: "VTH_lo", analysis: "tran", kind: "expr", expr: "at(v(in), t_rise)", unit: "V", min: 0.7, max: 1.7 },
  { id: "e", name: "Hyst", analysis: "tran", kind: "expr", expr: "vth_hi - vth_lo", unit: "V", min: 0.2 },
];

test("a spec expression reads a signal at the time another spec measured, or at arithmetic over specs", () => {
  const extra: Measurement[] = [
    { id: "f", name: "Later", analysis: "tran", kind: "expr", expr: "at(in, t_fall + 1e-6)", unit: "V" },
    { id: "g", name: "t_never", analysis: "tran", kind: "cross", signal: "out", at: 5, edge: "fall" },
    { id: "h", name: "Never", analysis: "tran", kind: "expr", expr: "at(v(in), t_never)", unit: "V" },
    { id: "i", name: "Typo", analysis: "tran", kind: "expr", expr: "at(v(in), t_fal)", unit: "V" },
    { id: "j", name: "Plain", analysis: "tran", kind: "expr", expr: "at(v(in), 5u)", unit: "V" },
    { id: "o", name: "Huge", analysis: "tran", kind: "expr", expr: "at(v(in), 5e999)", unit: "V" },
    { id: "p", name: "Infinite", analysis: "tran", kind: "expr", expr: "at(v(in), 1/0)", unit: "V" },
  ];
  const m = measureAll([...SPECS, ...extra], { sets: transient(), op: null, sources: {} });
  assert.ok(Math.abs(m.c.value! - 3.3 * 5.45 / 10) < 0.01, `VTH_hi ${m.c.value}`);
  assert.ok(Math.abs(m.d.value! - 3.3 * (20 - 16.25) / 10) < 0.01, `VTH_lo ${m.d.value}`);
  assert.ok(Math.abs(m.e.value! - (m.c.value! - m.d.value!)) < 1e-12, "an expression over the two thresholds");
  assert.ok(Math.abs(m.f.value! - 3.3 * 6.45 / 10) < 0.01, "arithmetic over a spec");
  assert.equal(m.j.value !== null && Math.abs(m.j.value - 1.65) < 0.01, true, "a plain time still reads");
  assert.equal(m.h.value, null);
  assert.match(m.h.why!, /"t_never" has no value in this run, so at\(v\(in\), t_never\) has none/);
  assert.equal(m.i.value, null);
  assert.match(m.i.why!, /t_fal in at\(v\(in\), t_fal\) is neither a number nor a spec: write it as 5e-9, 5n or a spec's name/);
  for (const k of ["o", "p"]) {
    assert.equal(m[k].value, null, `${k} has no value, not 0`);
    assert.match(m[k].why!, /is not a finite number/);
  }
});

test("migrating to another supply scales an expression spec given in volts and flags any other expression's limits", () => {
  const gf = loadPdk("gf180mcu"), sky = loadPdk("sky130");
  const tb: Cell = { id: "tb", name: "tb_st", parts: [], wires: [], sim: { tran: true, stop: 20e-6, step: 10e-9 } as never, specs: { measurements: [
    ...SPECS,
    { id: "k", name: "Ratio", analysis: "tran", kind: "expr", expr: "vth_hi / vth_lo", min: 1.2 },
    { id: "l", name: "Diff", analysis: "tran", kind: "max", signal: "=v(out)-v(in)", max: 3 },
    { id: "m", name: "t_diff", analysis: "tran", kind: "cross", signal: "=v(out)-v(in)", at: 0, max: 1e-5 },
  ], matrix: {} } } as Cell;
  const p0: Project = { format: "latchworks.project/0", name: "st", pdk: { id: gf.id, version: gf.version }, corner: gf.simulator.ngspice.defaultCorner, cells: [tb] };
  const { project, report } = migrateProjectPdk(p0, gf, sky);
  const ms = project.cells[0].specs!.measurements;
  const by = (name: string) => ms.find((m) => m.name === name)!;
  const k = 1.8 / 3.3;
  assert.ok(Math.abs(by("VTH_hi").min! - 1.6 * k) < 1e-5 && Math.abs(by("VTH_hi").max! - 2.6 * k) < 1e-5);
  assert.ok(Math.abs(by("Hyst").min! - 0.2 * k) < 1e-5, "the hysteresis, in volts, follows the supply");
  assert.ok(Math.abs(by("t_fall").at! - 1.65 * k) < 1e-5, "a crossing's level, as before");
  assert.equal(by("Ratio").min, 1.2, "a ratio is kept");
  assert.equal(by("Diff").max, 3, "an '=' signal's limits are kept");
  const flagged = report.filter((r) => r.kind === "spec" && r.severity === "warning").map((r) => r.part).sort();
  assert.deepEqual(flagged, ["Diff", "Ratio", "t_diff"]);
  assert.equal(by("t_diff").max, 1e-5, "a crossing's limits are its time, not a voltage");
  assert.match(report.find((r) => r.part === "t_diff")!.changes[0], /an expression's crossing level is kept/);
  assert.match(report.find((r) => r.part === "Ratio")!.changes[0], /give it unit V to scale them as a voltage/);
  assert.ok(report.some((r) => r.part === "VTH_hi" && r.severity === "info" && /voltage limits × 0\.5455/.test(r.changes[0])));
});

// Specs through native ngspice on every PDK package: the example inverter across all
// corners and three temperatures, with delay and power measurements, checking the table,
// the pass/fail counts and the worst-case logic against figures computed independently.

import assert from "node:assert/strict";
import { test } from "node:test";
import { runNetlist } from "../core/ngspice.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { PlotData } from "../app/src/bridge.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { contextOf, finishRun, measureAll, pendingRun, planMatrix, summarise, toCsv, type RunResult } from "../app/src/model/specs.ts";
import type { Env } from "../app/src/model/symbols.ts";
import type { Cell, Measurement, Project } from "../app/src/model/types.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();

for (const id of ids) {
  test(`inverter specs across all corners and three temperatures on ${id}`, () => {
    const pdk = loadPdk(id);
    const base = inverterCell(pdk);
    const supplyKey = `supply_${pdk.defaultSupply}`;
    const measurements: Measurement[] = [
      { id: "tphl", name: "t PHL", analysis: "tran", kind: "delay", reference: "in", refEdge: "rise", signal: "out", edge: "fall" },
      { id: "tplh", name: "t PLH", analysis: "tran", kind: "delay", reference: "in", refEdge: "fall", signal: "out", edge: "rise" },
      { id: "tpd", name: "tpd", analysis: "tran", kind: "expr", expr: "(t_phl + t_plh) / 2", unit: "s" },
      { id: "power", name: "Power", analysis: "tran", kind: "power", signal: supplyKey },
      { id: "leak", name: "Leakage", analysis: "op", kind: "current", signal: supplyKey },
      { id: "high", name: "Output high", analysis: "tran", kind: "max", signal: "out" },
    ];
    const temperatures = [pdk.simulator.ngspice.temperature.min, 27, pdk.simulator.ngspice.temperature.max];
    const cell: Cell = { ...base, specs: { measurements, matrix: { temperatures } } };
    const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
    const env: Env = { pdk, project };

    const corners = Object.keys(pdk.simulator.ngspice.corners);
    const matrix = planMatrix(cell, env);
    assert.equal(matrix.length, corners.length * 3, "one run per corner and temperature");

    const runs: RunResult[] = matrix.map((r) => {
      const out = runNetlist(r.netlist, pdk);
      const plots: PlotData[] = out.plots.map((p) => ({ name: p.name, vars: p.variables, data: p.data.map((d) => Array.from(d)), ...(p.imag ? { imag: p.imag.map((d) => Array.from(d)) } : {}) }));
      return finishRun(pendingRun(r), measureAll(measurements, contextOf(plots, r.sim, r.sources)), out.seconds ?? 0);
    });

    // Every figure exists and is physically sensible at every run.
    const vdd = pdk.supplies[pdk.defaultSupply].nominal;
    for (const r of runs) {
      assert.deepEqual(r.why, undefined, `${r.label}: every measurement has a value (${JSON.stringify(r.why)})`);
      const v = r.values as Record<string, number>;
      assert.ok(v.tphl > 1e-13 && v.tphl < 5e-9, `${r.label}: t PHL is ${v.tphl}`);
      assert.ok(v.tplh > 1e-13 && v.tplh < 5e-9, `${r.label}: t PLH is ${v.tplh}`);
      assert.ok(Math.abs(v.tpd - (v.tphl + v.tplh) / 2) < 1e-18);
      assert.ok(v.power > 0 && v.power < 1e-3, `${r.label}: power is ${v.power}`);
      assert.ok(v.leak > 0 && v.leak < 1e-4, `${r.label}: leakage is ${v.leak}`);
      assert.ok(Math.abs(v.high - vdd) < 0.2 * vdd, `${r.label}: the output reaches the supply (${v.high})`);
    }

    // Slow silicon is slower than fast silicon at the same temperature, and leaks less.
    const at = (corner: string, t: number) => runs.find((r) => r.corner === corner && r.temperature === t)!.values as Record<string, number>;
    for (const t of temperatures) {
      assert.ok(at("ss", t).tpd > at("ff", t).tpd, `slow is slower than fast at ${t} °C`);
      assert.ok(at("ss", t).leak < at("ff", t).leak, `slow leaks less than fast at ${t} °C`);
    }
    // Leakage rises with temperature at every corner.
    for (const c of corners) assert.ok(at(c, temperatures[2]).leak > at(c, temperatures[0]).leak, `${c} leaks more when hot`);

    // The summary against figures worked out here.
    const tpds = runs.map((r) => r.values.tpd as number);
    const sorted = [...tpds].sort((a, b) => a - b);
    const slowest = runs[tpds.indexOf(sorted[sorted.length - 1])];
    const nominal = runs.filter((r) => r.nominal);
    assert.equal(nominal.length, 1);
    assert.deepEqual([nominal[0].corner, nominal[0].temperature], [pdk.simulator.ngspice.defaultCorner, 27]);

    // A limit every run meets: the worst case is the run closest to it.
    const loose = measurements.map((m) => (m.id === "tpd" ? { ...m, max: sorted[sorted.length - 1] * 1.5 } : m.id === "power" ? { ...m, max: 1e-3 } : m));
    const pass = summarise(loose, runs);
    const row = pass.rows.find((r) => r.id === "tpd")!;
    assert.deepEqual([row.min, row.max, row.typ], [sorted[0], sorted[sorted.length - 1], nominal[0].values.tpd]);
    assert.deepEqual([row.status, row.passed, row.failed], ["pass", runs.length, 0]);
    assert.equal(row.worst!.key, slowest.key);
    assert.equal(pass.verdict, `All 2 specs pass across ${runs.length} runs`);

    // A limit between the fastest and the slowest run: exactly the slower runs fail.
    const limit = (sorted[Math.floor(sorted.length / 2) - 1] + sorted[Math.floor(sorted.length / 2)]) / 2;
    const tight = measurements.map((m) => (m.id === "tpd" ? { ...m, max: limit } : m.id === "power" ? { ...m, max: 1e-3 } : m));
    const fail = summarise(tight, runs);
    const bad = fail.rows.find((r) => r.id === "tpd")!;
    assert.equal(bad.failed, tpds.filter((v) => v > limit).length);
    assert.equal(bad.passed + bad.failed, runs.length);
    assert.equal(bad.status, "fail");
    assert.equal(bad.worst!.key, slowest.key, "the worst case is the slowest run");
    assert.equal(fail.verdict, `1 of 2 specs pass; tpd fails at ${slowest.label}`);
    assert.match(slowest.label, /, -?\d+ °C$/);

    // The table as exported: one line per run, and the failing runs say so.
    const csv = toCsv(tight, runs, (c) => pdk.simulator.ngspice.corners[c].label).trim().split("\n");
    assert.equal(csv.length, 1 + runs.length + 2);
    assert.equal(csv.filter((l) => l.endsWith(",no")).length, bad.failed);
  });
}

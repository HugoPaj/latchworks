// The editor's model, end to end and without a window: example drawings -> live checks ->
// netlist -> native ngspice, on every PDK package. Also hierarchy, saving and xschem export.

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildNetlist } from "../core/netlist.ts";
import { runNetlist } from "../core/ngspice.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { trace } from "../core/rawfile.ts";
import { valueAt } from "../core/measure.ts";
import { runChecks } from "../app/src/model/checks.ts";
import { toCircuit } from "../app/src/model/circuit.ts";
import { removeSelection, updatePart } from "../app/src/model/edit.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import { fromFiles, toFiles } from "../app/src/model/files.ts";
import type { Env } from "../app/src/model/symbols.ts";
import type { Cell, Project } from "../app/src/model/types.ts";
import { exportXschem } from "../app/src/model/xschem.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();
const ns = 1e-9;

function projectOf(id: string, cells: Cell[]): { env: Env; project: Project } {
  const pdk = loadPdk(id);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells };
  return { env: { pdk, project }, project };
}

function run(cell: Cell, env: Env) {
  const issues = runChecks(cell, env);
  assert.deepEqual(issues.map((i) => `${i.severity}: ${i.title}`), [], "a correct drawing has no issues");

  const netlist = buildNetlist(toCircuit(cell, env).circuit, env.pdk);
  const pdk = loadPdk(env.pdk.id);
  const plot = runNetlist(netlist, pdk).plots.find((p) => p.variables[0].name === "time")!;
  const t = trace(plot, "time");
  return { netlist, at: (net: string, when: number) => valueAt(t, trace(plot, `v(${net})`), when) };
}

for (const id of ids) {
  test(`inverter drawing simulates on ${id}`, () => {
    const { env } = projectOf(id, [inverterCell(loadPdk(id))]);
    const vdd = env.pdk.supplies[env.pdk.defaultSupply].nominal;
    const r = run(env.project.cells[0], env);
    assert.ok(Math.abs(r.at("in", 2.5 * ns) - vdd) < 0.01 * vdd, "input is high at 2.5 ns");
    assert.ok(r.at("out", 2.5 * ns) < 0.02 * vdd, "output is low while the input is high");
    assert.ok(r.at("out", 7.5 * ns) > 0.98 * vdd, "output is high while the input is low");
  });

  test(`NAND2 used as a block simulates on ${id}`, () => {
    const nand = nand2Cell(loadPdk(id));
    const bench = nand2BenchCell(nand);
    const { env } = projectOf(id, [nand, bench]);
    const vdd = env.pdk.supplies[env.pdk.defaultSupply].nominal;
    const gate = runChecks(nand, env);
    assert.deepEqual(gate.filter((i) => i.severity === "error").map((i) => i.title), []);
    assert.deepEqual(gate.filter((i) => i.stopsSimulation).map((i) => i.title), ["Input A has no source yet", "Input B has no source yet"]);
    const r = run(bench, env);
    assert.match(r.netlist, /\.subckt cell_nand2 a b y/);
    assert.match(r.netlist, /^XX1 a b y cell_nand2$/m);
    // a, b = 11, 01, 10, 00 in successive 5 ns windows.
    const y = [2.5, 7.5, 12.5, 17.5].map((t) => r.at("y", t * ns));
    assert.ok(y[0] < 0.02 * vdd, `y is low when both inputs are high (${y[0]})`);
    for (const v of y.slice(1)) assert.ok(v > 0.98 * vdd, `y is high otherwise (${v})`);
  });
}

test("DC operating point gives one resting voltage per net", () => {
  for (const id of ids) {
    const cell = inverterCell(loadPdk(id));
    const { env } = projectOf(id, [{ ...cell, sim: { ...cell.sim, tran: false, op: true } }]);
    const netlist = buildNetlist(toCircuit(env.project.cells[0], env).circuit, env.pdk);
    assert.match(netlist, /^\.op$/m);
    assert.doesNotMatch(netlist, /^\.tran/m);
    const plots = runNetlist(netlist, loadPdk(id)).plots;
    assert.equal(plots.length, 1);
    assert.equal(plots[0].points, 1);
    // The pulse source rests at 0 V, so the inverter output rests at the supply.
    const vdd = env.pdk.supplies[env.pdk.defaultSupply].nominal;
    assert.ok(Math.abs(trace(plots[0], "v(out)")[0] - vdd) < 0.01 * vdd, `${id}: out rests at VDD`);
    assert.ok(Math.abs(trace(plots[0], "v(in)")[0]) < 0.01 * vdd, `${id}: in rests at 0`);
  }
});

test("checks explain what is wrong and how to fix it", () => {
  const pdk = loadPdk("sky130");
  const good = inverterCell(pdk);
  const check = (cell: Cell) => runChecks(cell, projectOf("sky130", [cell]).env);
  const ids = (cell: Cell) => check(cell).map((i) => i.id.replace(/-p[a-z0-9]+/g, "").replace(/-w[a-z0-9]+.*/, ""));

  const noGround = removeSelection(good, good.parts.filter((p) => p.kind === "gnd").map((p) => p.id), []);
  assert.ok(ids(noGround).includes("no-ground"));

  // Cut the PMOS bulk wire: floating bulk.
  const bulkWire = good.wires.find((w) => w.x1 === 220 && w.y1 === 100)!;
  const floating = check(removeSelection(good, [], [bulkWire.id]));
  const float = floating.find((i) => i.id.startsWith("float-") && i.id.endsWith("-b"));
  assert.ok(float, "floating bulk is reported");
  assert.match(float.title, /bulk/i);
  assert.ok(float.fix.length > 10);

  // Raise the pulse above what the transistors survive: over-voltage.
  const source = good.parts.find((p) => p.kind === "vsource")!;
  const hot = updatePart(good, source.id, { wave: { type: "pulse", v1: 0, v2: 5, delay: 0, rise: 1e-10, fall: 1e-10, width: 5e-9, period: 1e-8 } });
  assert.ok(check(hot).some((i) => i.id.startsWith("overv-")), "over-voltage is reported");

  // Width below the PDK minimum.
  const mos = good.parts.find((p) => p.kind === "device")!;
  const thin = updatePart(good, mos.id, { params: { w: 0.01 } });
  assert.ok(check(thin).some((i) => i.id.startsWith("param-")), "parameter limit is reported");

  // Two pins with one name.
  const nand = nand2Cell(pdk);
  const y = nand.parts.find((p) => p.kind === "pin" && p.name === "y")!;
  assert.ok(check(updatePart(nand, y.id, { name: "a" })).some((i) => i.id.startsWith("dup-") || i.id.startsWith("clash-")), "duplicate pin name is reported");

  // An output pin connected to nothing.
  const open = removeSelection(nand, [], nand.wires.filter((w) => w.x2 === 400 || w.x1 === 400).map((w) => w.id));
  assert.ok(check(open).some((i) => i.id.startsWith("pin-open-") || i.id.startsWith("out-undriven-")), "unconnected output is reported");
});

test("projects save as readable JSON and load back unchanged", () => {
  const nand = nand2Cell(loadPdk("gf180mcu"));
  const { project } = projectOf("gf180mcu", [nand, nand2BenchCell(nand)]);
  const files = toFiles(project);
  assert.deepEqual(Object.keys(files).sort(), ["cells/bench.cell.json", "cells/nand2.cell.json", "project.json"]);
  const index = JSON.parse(files["project.json"]);
  assert.equal(index.pdk.id, "gf180mcu");
  assert.equal(index.pdk.version, loadPdk("gf180mcu").version);
  assert.deepEqual(fromFiles(files), project);
});

test("xschem export uses each PDK's own symbols", () => {
  for (const id of ids) {
    const pdk = loadPdk(id);
    const nand = nand2Cell(pdk);
    const bench = nand2BenchCell(nand);
    const { env } = projectOf(id, [nand, bench]);
    const files = exportXschem(bench, env);
    assert.deepEqual(Object.keys(files).sort(), ["bench.sch", "bench.sym", "nand2.sch", "nand2.sym"]);
    for (const dev of [pdk.defaultDevices.nmos, pdk.defaultDevices.pmos]) {
      assert.ok(files["nand2.sch"].includes(pdk.xschem!.devices[dev].symbol), `${id}: ${dev} symbol`);
    }
    assert.match(files["bench.sch"], /C \{nand2\.sym\}/);
    assert.match(files["nand2.sym"], /name=a dir=in/);
    assert.match(files["nand2.sch"], /^v \{xschem version=/);
  }
});

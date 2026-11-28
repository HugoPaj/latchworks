// The schematic diff: geometry-only edits, value edits, rewiring, unknown fields.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { diffCells, fieldChanges, parseCellFile } from "../app/src/model/diff.ts";
import { addPart, addWires, moveSelection, removeSelection, updatePart } from "../app/src/model/edit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Env } from "../app/src/model/symbols.ts";
import { defaultSim, type Cell, type Part, type Project } from "../app/src/model/types.ts";

const pdk = loadPdk("sky130");
const base = inverterCell(pdk);
const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: "sky130", version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [base] };
const env: Env = { pdk, project };
const diff = (after: Cell) => diffCells(base, after, env);
const byName = (c: Cell, name: string) => c.parts.find((p) => p.name === name)!;

test("identical cells have no differences", () => {
  const d = diff(structuredClone(base));
  assert.equal(d.identical, true);
  assert.equal(d.summary, "No differences");
});

test("a parameter change is a value change with old and new, connectivity unchanged", () => {
  const m = base.parts.find((p) => p.kind === "device")!;
  const d = diff(updatePart(base, m.id, { params: { ...m.params, w: 4.2 } }));
  assert.equal(d.parts.length, 1);
  assert.deepEqual(d.parts[0].tags, ["values"]);
  assert.equal(d.parts[0].fields[0].field, "params.w");
  assert.equal(d.parts[0].fields[0].to, "4.2");
  assert.equal(d.connectivityChanged, false);
  assert.equal(d.summary, "1 part changed, connectivity unchanged");
});

test("moving parts together with their wires changes nothing electrically", () => {
  const moved = moveSelection(base, env, base.parts.map((p) => p.id), base.wires.map((w) => w.id), 40, -20);
  const d = diff(moved);
  assert.equal(d.connectivityChanged, false, JSON.stringify(d.pins));
  assert.equal(d.parts.length, base.parts.length);
  assert.ok(d.parts.every((p) => p.status === "changed" && p.tags.join() === "moved"));
  assert.ok(d.wires.every((w) => w.status === "moved"));
});

test("pulling a part off its wires is reported as rewired, pin by pin", () => {
  const src = base.parts.find((p) => p.kind === "vsource")!;
  const d = diff(updatePart(base, src.id, { x: src.x - 200 }));
  const change = d.parts.find((p) => p.id === src.id)!;
  assert.deepEqual(change.tags, ["moved", "rewired"]);
  assert.equal(d.connectivityChanged, true);
  const p = d.pins.find((x) => x.label === `${src.name}.p`)!;
  assert.equal(p.from, "in");
  assert.equal(p.to, "nothing");
});

test("added and removed parts and wires; a redrawn wire is not a change", () => {
  const gate = base.wires[0];
  let c = removeSelection(base, [], [gate.id]);
  c = addWires(c, [{ x1: gate.x2, y1: gate.y2, x2: gate.x1, y2: gate.y1 }]);
  assert.equal(diff(c).identical, true);

  const out = byName(base, "out");
  c = removeSelection(base, [out.id], []);
  c = addPart(c, { kind: "label", name: "probe", x: 300, y: 150, rot: 0, flip: false }).cell;
  const d = diff(c);
  assert.deepEqual(d.parts.filter((p) => p.status !== "changed").map((p) => p.status).sort(), ["added", "removed"]);
  assert.equal(d.connectivityChanged, true);
  assert.match(d.summary, /1 part added, 1 part removed/);
  assert.match(d.summary, /connectivity changed$/);
});

test("renaming a net label renames the net for every pin on it", () => {
  const label = byName(base, "in");
  const d = diff(updatePart(base, label.id, { name: "vin" }));
  assert.ok(d.parts.find((p) => p.id === label.id)!.tags.includes("renamed"));
  assert.ok(d.pins.length >= 3);
  assert.ok(d.pins.every((p) => p.from === "in" && p.to === "vin"));
});

test("fields and part kinds this code does not know are still compared", () => {
  const odd = { id: "r1", kind: "resistor", x: 0, y: 0, rot: 0, flip: false, name: "R1", value: { r: 1000, tol: [1, 2] } } as unknown as Part;
  const a: Cell = { id: "c", name: "c", parts: [odd], wires: [], sim: defaultSim() };
  const b: Cell = { ...a, parts: [{ ...odd, value: { r: 2200, tol: [1, 2] }, model: "poly" } as unknown as Part], sim: { ...defaultSim(), stop: 1e-6 } };
  const d = diffCells(a, b, env);
  assert.deepEqual(d.parts[0].fields, [
    { field: "value.r", from: "1000", to: "2200" },
    { field: "model", from: "(not set)", to: "poly" },
  ]);
  assert.deepEqual(d.settings.map((s) => s.field), ["sim.stop"]);
  assert.deepEqual(fieldChanges(5, { supply: "default" }, "v"), [{ field: "v", from: "5", to: '{"supply":"default"}' }]);
});

test("cell files are checked before use", () => {
  assert.throws(() => parseCellFile("nope", defaultSim()), /not a Latchworks schematic/);
  assert.throws(() => parseCellFile('{"format":"other"}', defaultSim()), /not a Latchworks schematic/);
  const c = parseCellFile('{"format":"latchworks.cell/0","id":"x","name":"n","parts":[]}', defaultSim());
  assert.deepEqual([c.wires, c.sim], [[], defaultSim()]);
});

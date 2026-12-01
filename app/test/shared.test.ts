// The shared document used for live editing: run with `node --test test/shared.test.ts` in app/.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { SharedProject, writeProject } from "../src/collab/shared.ts";
import { fromFiles, toFiles } from "../src/model/files.ts";
import type { Cell, Part, Project } from "../../core/model/types.ts";

const part = (id: string, x: number, extra: Record<string, unknown> = {}): Part =>
  ({ id, kind: "device", x, y: 0, rot: 0, flip: false, name: id.toUpperCase(), device: "nmos", params: { w: 1, l: 0.15 }, ...extra }) as Part;

function sample(): Project {
  const inv: Cell = {
    id: "c1",
    name: "inverter",
    parts: [part("m1", 0), part("m2", 40, { device: "pmos" }), { id: "v1", kind: "vsource", x: -80, y: 0, rot: 0, flip: false, name: "V1", wave: { type: "pulse", v1: 0, v2: { supply: "default" }, delay: 0, rise: 1e-10, fall: 1e-10, width: 5e-9, period: 1e-8 } }],
    wires: [{ id: "w1", x1: 0, y1: 0, x2: 40, y2: 0 }, { id: "w2", x1: 40, y1: 0, x2: 40, y2: 30 }],
    sim: { tran: true, stop: 40e-9, step: 10e-12, op: false },
  };
  const top: Cell = { id: "c2", name: "top", parts: [{ id: "x1", kind: "block", x: 0, y: 0, rot: 0, flip: false, name: "X1", cell: "c1" }], wires: [], sim: { tran: true, stop: 1e-9, step: 1e-12, op: true } };
  return { format: "latchworks.project/0", name: "demo", pdk: { id: "sky130", version: "1.0.0" }, corner: "tt", cells: [inv, top] };
}

/** A peer: its document, the project it shows, and a way to edit like the app does. */
function peer(initial?: Project) {
  const doc = new Y.Doc();
  const shared = new SharedProject(doc);
  if (initial) doc.transact(() => writeProject(doc, null, initial));
  return {
    doc,
    shared,
    get project() {
      return shared.read();
    },
    edit(fn: (p: Project) => Project) {
      const prev = shared.read();
      doc.transact(() => writeProject(doc, prev, fn(prev)), "local");
    },
    editCell(id: string, fn: (c: Cell) => Cell) {
      this.edit((p) => ({ ...p, cells: p.cells.map((c) => (c.id === id ? fn(c) : c)) }));
    },
  };
}

function sync(a: Y.Doc, b: Y.Doc) {
  const ua = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
  const ub = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
  Y.applyUpdate(b, ua);
  Y.applyUpdate(a, ub);
}

test("a project survives the shared document unchanged, down to the saved files", () => {
  const project = sample();
  const a = peer(project);
  assert.deepEqual(a.project, project);
  assert.deepEqual(toFiles(a.project), toFiles(project));
  // A second person who only receives the document sees the same files.
  const b = peer();
  assert.equal(b.shared.ready(), false);
  sync(a.doc, b.doc);
  assert.equal(b.shared.ready(), true);
  assert.deepEqual(toFiles(b.project), toFiles(project));
  assert.deepEqual(fromFiles(toFiles(b.project)), fromFiles(toFiles(project)));
});

test("part kinds and fields this code has never heard of are carried", () => {
  const project = sample();
  const odd = { id: "r1", kind: "resistor", x: 5, y: 5, rot: 1, flip: true, name: "R1", value: { ohms: 1e3, tol: [1, 2] }, note: null } as unknown as Part;
  project.cells[0].parts.push(odd);
  (project.cells[0] as unknown as Record<string, unknown>).analyses = [{ type: "ac", from: 1, to: 1e9 }];
  (project as unknown as Record<string, unknown>).specs = { gain: { min: 40 } };
  const a = peer(project);
  const b = peer();
  sync(a.doc, b.doc);
  assert.deepEqual(b.project, project);
  assert.deepEqual(Object.keys(b.project.cells[0].parts[3]), Object.keys(odd));
  assert.deepEqual(Object.keys(b.project.cells[0]), Object.keys(project.cells[0]));
});

test("unchanged cells, parts and wires keep their identity across edits", () => {
  const a = peer(sample());
  const before = a.project;
  a.editCell("c1", (c) => ({ ...c, parts: c.parts.map((p) => (p.id === "m1" ? { ...p, x: 100 } : p)) }));
  const after = a.project;
  assert.notEqual(after, before);
  assert.equal(after.cells[1], before.cells[1]);
  assert.equal(after.cells[0].parts[1], before.cells[0].parts[1]);
  assert.equal(after.cells[0].wires[0], before.cells[0].wires[0]);
  assert.equal(after.cells[0].parts[0].x, 100);
  assert.equal(a.project, after, "reading twice gives the same object");
});

test("two people moving different parts both keep their move", () => {
  const a = peer(sample());
  const b = peer();
  sync(a.doc, b.doc);
  a.editCell("c1", (c) => ({ ...c, parts: c.parts.map((p) => (p.id === "m1" ? { ...p, x: 100, y: 20 } : p)) }));
  b.editCell("c1", (c) => ({ ...c, parts: c.parts.map((p) => (p.id === "m2" ? { ...p, x: -60 } : p)) }));
  sync(a.doc, b.doc);
  assert.deepEqual(a.project, b.project);
  const [m1, m2] = a.project.cells[0].parts;
  assert.deepEqual([m1.x, m1.y, m2.x], [100, 20, -60]);
});

test("the same part moved by two people ends in one place for everyone; other fields merge", () => {
  const a = peer(sample());
  const b = peer();
  sync(a.doc, b.doc);
  a.editCell("c1", (c) => ({ ...c, parts: c.parts.map((p) => (p.id === "m1" ? { ...p, x: 100 } : p)) }));
  b.editCell("c1", (c) => ({ ...c, parts: c.parts.map((p) => (p.id === "m1" ? { ...p, x: 200, params: { w: 2, l: 0.15 } } : p)) }));
  sync(a.doc, b.doc);
  assert.deepEqual(a.project, b.project);
  const m1 = a.project.cells[0].parts[0];
  assert.ok(m1.x === 100 || m1.x === 200);
  assert.deepEqual(m1.params, { w: 2, l: 0.15 }, "a width change survives someone else's move");
});

test("concurrent adds, deletes and new cells converge in the same order", () => {
  const a = peer(sample());
  const b = peer();
  sync(a.doc, b.doc);
  a.editCell("c1", (c) => ({ ...c, parts: [...c.parts, part("m3", 300)], wires: c.wires.filter((w) => w.id !== "w1") }));
  b.editCell("c1", (c) => ({ ...c, parts: [...c.parts.filter((p) => p.id !== "v1"), part("m4", 400)], wires: [...c.wires, { id: "w3", x1: 1, y1: 1, x2: 2, y2: 1 }] }));
  b.edit((p) => ({ ...p, corner: "ss", cells: [...p.cells, { id: "c3", name: "nand2", parts: [], wires: [], sim: p.cells[0].sim }] }));
  a.editCell("c2", (c) => ({ ...c, sim: { ...c.sim, stop: 5e-9 } }));
  sync(a.doc, b.doc);
  assert.deepEqual(a.project, b.project);
  assert.deepEqual(toFiles(a.project), toFiles(b.project));
  const c1 = a.project.cells[0];
  assert.deepEqual(c1.parts.map((p) => p.id).slice(0, 2), ["m1", "m2"]);
  assert.deepEqual(new Set(c1.parts.map((p) => p.id)), new Set(["m1", "m2", "m3", "m4"]));
  assert.deepEqual(c1.wires.map((w) => w.id), ["w2", "w3"]);
  assert.deepEqual(a.project.cells.map((c) => c.name), ["inverter", "top", "nand2"]);
  assert.equal(a.project.corner, "ss");
  assert.equal(a.project.cells[1].sim.stop, 5e-9);
});

test("undo only takes back one's own edits", () => {
  const a = peer(sample());
  const b = peer();
  sync(a.doc, b.doc);
  const undoA = new Y.UndoManager([a.doc.getMap("project"), a.doc.getMap("cells")], { trackedOrigins: new Set(["local"]), captureTimeout: 0 });
  a.editCell("c1", (c) => ({ ...c, parts: c.parts.map((p) => (p.id === "m1" ? { ...p, x: 100 } : p)) }));
  b.editCell("c1", (c) => ({ ...c, parts: c.parts.map((p) => (p.id === "m2" ? { ...p, x: -60 } : p)) }));
  sync(a.doc, b.doc);
  undoA.undo();
  sync(a.doc, b.doc);
  assert.deepEqual(a.project, b.project);
  assert.equal(a.project.cells[0].parts[0].x, 0, "own move undone");
  assert.equal(a.project.cells[0].parts[1].x, -60, "the other person's move stays");
  undoA.redo();
  assert.equal(a.project.cells[0].parts[0].x, 100);
});

test("a part inserted in the middle stays in the middle", () => {
  const a = peer(sample());
  a.editCell("c1", (c) => ({ ...c, parts: [c.parts[0], part("mid", 7), ...c.parts.slice(1)] }));
  assert.deepEqual(a.project.cells[0].parts.map((p) => p.id), ["m1", "mid", "m2", "v1"]);
});

test("repeated middle insertions rebalance order keys before IEEE-754 midpoint collapse", () => {
  const a = peer(sample());
  const b = peer();
  sync(a.doc, b.doc);

  // Move right neighbor past m1 to index 1 with order 2 (between order 1 and 2, precision collapses in ~53 steps).
  // Starting from [m1(0), m2(1), v1(2)], inserting between m2 and v1 repeatedly hits (1 + (1 + 2^-52)) / 2 collapse at ~53 steps.
  const expected = ["m1", "m2", "v1"];
  for (let i = 0; i < 80; i++) {
    const id = `ins_${String(i).padStart(3, "0")}`;
    expected.splice(2, 0, id);
    a.editCell("c1", (c) => ({ ...c, parts: [...c.parts.slice(0, 2), part(id, i), ...c.parts.slice(2)] }));
  }
  assert.deepEqual(a.project.cells[0].parts.map((p) => p.id), expected);

  sync(a.doc, b.doc);
  assert.deepEqual(b.project.cells[0].parts.map((p) => p.id), expected);
  assert.deepEqual(b.project, a.project);
});

test("batch insertion of >60 parts between two existing parts preserves exact order", () => {
  const a = peer(sample());
  const b = peer();
  sync(a.doc, b.doc);
  const batch = Array.from({ length: 70 }, (_, i) => part(`b_${String(i).padStart(2, "0")}`, i));
  a.editCell("c1", (c) => ({ ...c, parts: [c.parts[0], c.parts[1], ...batch, c.parts[2]] }));
  const expected = ["m1", "m2", ...batch.map((p) => p.id), "v1"];
  assert.deepEqual(a.project.cells[0].parts.map((p) => p.id), expected);
  sync(a.doc, b.doc);
  assert.deepEqual(b.project.cells[0].parts.map((p) => p.id), expected);
});

test("structural equality handles nested objects, arrays and undefined properties", () => {
  const p0 = sample();
  (p0.cells[0].parts[0] as unknown as Record<string, unknown>).meta = { tags: ["a", "b"], nested: { k: 1, opt: undefined } };
  const a = peer(p0);
  const b = peer();
  sync(a.doc, b.doc);
  // Editing with an equivalent nested object should not leave stale or mismatched values.
  a.editCell("c1", (c) => ({
    ...c,
    parts: c.parts.map((p, idx) =>
      idx === 0 ? ({ ...p, meta: { nested: { k: 1 }, tags: ["a", "b"] } } as unknown as Part) : p,
    ),
  }));
  sync(a.doc, b.doc);
  assert.deepEqual(
    (b.project.cells[0].parts[0] as unknown as Record<string, unknown>).meta,
    { nested: { k: 1 }, tags: ["a", "b"] },
  );
});

test("cell.layout syncs granularly by shape/device/ref id and serializes diff-friendly", () => {
  const p0 = sample();
  const layout = {
    name: "inverter",
    pdk: "sky130",
    lambda: 55,
    shapes: [
      { id: "s1", layer: "met1", x1: 0, y1: 0, x2: 1, y2: 1, net: "in" },
      { id: "s2", layer: "met1", x1: 2, y1: 0, x2: 3, y2: 1, net: "out" },
    ],
    labels: [{ text: "in", layer: "met1", x: 0.5, y: 0.5 }],
    pins: [{ name: "in", net: "in", layer: "met1", x1: 0, y1: 0, x2: 1, y2: 1 }],
    devices: [{ id: "M1", kind: "mos", device: "nmos", w: 1, l: 0.15, m: 1, bbox: { x1: 0, y1: 0, x2: 1, y2: 1 } }],
    terminals: [],
    ports: ["in", "out"],
    bbox: { x1: 0, y1: 0, x2: 3, y2: 1 },
    rules: { grid: 0.005 },
    notes: [],
  } as unknown as Cell["layout"];
  p0.cells[0].layout = layout;

  const a = peer(p0);
  const b = peer();
  sync(a.doc, b.doc);
  assert.deepEqual(b.project, p0);

  // Unchanged shapes keep their object identity when one shape is edited.
  const beforeLayout = a.project.cells[0].layout!;
  const s2Before = beforeLayout.shapes[1];
  a.editCell("c1", (c) => ({
    ...c,
    layout: {
      ...c.layout!,
      shapes: [
        { ...c.layout!.shapes[0], x2: 1.5 },
        c.layout!.shapes[1],
      ],
    },
  }));
  const afterLayout = a.project.cells[0].layout!;
  assert.equal(afterLayout.shapes[1], s2Before, "unchanged shape keeps identity");
  assert.equal(afterLayout.shapes[0].x2, 1.5);

  // Concurrent edits to different shapes merge cleanly.
  b.editCell("c1", (c) => ({
    ...c,
    layout: {
      ...c.layout!,
      shapes: [
        ...c.layout!.shapes,
        { id: "s3", layer: "met2", x1: 4, y1: 0, x2: 5, y2: 1, net: "vdd" } as unknown as (typeof c.layout.shapes)[number],
      ],
    },
  }));
  sync(a.doc, b.doc);
  assert.deepEqual(a.project, b.project);
  assert.equal(a.project.cells[0].layout!.shapes[0].x2, 1.5);
  assert.deepEqual(a.project.cells[0].layout!.shapes.map((s) => s.id), ["s1", "s2", "s3"]);

  // Diff-friendly serialization puts shapes/devices/pins/labels on separate lines and round-trips cleanly.
  const files = toFiles(a.project);
  const cellText = files["cells/inverter.cell.json"];
  assert.match(cellText, /"shapes": \[\n/);
  assert.match(cellText, /"id":"s1"/);
  assert.match(cellText, /"id":"s3"/);
  assert.deepEqual(fromFiles(files), a.project);
});

test("layout constraints are saved in the cell's file and carried by the shared document", () => {
  const constraints = [
    { id: "MG1", kind: "matched-group" as const, devices: ["M1", "M2"], pattern: "common-centroid-2d" as const, dummies: true },
    { id: "D1", kind: "device" as const, device: "M3", folds: 2 },
  ];
  const p = sample();
  const withC: Project = { ...p, cells: p.cells.map((c) => (c.id === "c1" ? { ...c, layoutConstraints: constraints } : c)) };
  assert.deepEqual(fromFiles(toFiles(withC)).cells[0].layoutConstraints, constraints);
  assert.equal(fromFiles(toFiles(p)).cells[0].layoutConstraints, undefined, "a cell without constraints saves unchanged");
  const a = peer(p);
  a.editCell("c1", (c) => ({ ...c, layoutConstraints: constraints }));
  const b = peer();
  Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc));
  assert.deepEqual(b.project.cells.find((c) => c.id === "c1")!.layoutConstraints, constraints);
});

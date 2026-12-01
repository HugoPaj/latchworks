// Testbenches in a live session (src/collab/shared.ts): the document holds every testbench in
// a fixed order and no active one, so two people can look at different testbenches, and
// edits to different testbenches made at once both survive. Folder merges keep the shown one.
// Run with `node --test test/testbenches-live.test.ts` in app/.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { mergeProjects } from "../src/collab/agent-link.ts";
import { SharedProject, writeProject } from "../src/collab/shared.ts";
import { activeTestbench, addTestbench, listTestbenches, switchTestbench } from "../src/model/testbenches.ts";
import { defaultSim, type Cell, type Project } from "../../core/model/types.ts";

function sample(): Project {
  const cell: Cell = { id: "c1", name: "amp", parts: [], wires: [], sim: { ...defaultSim(), tran: true, stop: 1e-6 }, specs: { matrix: { corners: ["tt"] }, measurements: [] } };
  return { format: "latchworks.project/0", name: "demo", pdk: { id: "sky130", version: "1" }, corner: "tt", cells: [addTestbench(cell, "ac")] };
}

/** One person: a document, their view of it, and how their edits are written (as collab/session.ts does). */
function person(doc: Y.Doc) {
  const shared = new SharedProject(doc);
  return {
    shared,
    read: () => shared.read(),
    edit(fn: (c: Cell) => Cell) {
      const prev = shared.read();
      const next = { ...prev, cells: prev.cells.map(fn) };
      shared.remember(next);
      doc.transact(() => writeProject(doc, prev, next), "local");
    },
  };
}

const sync = (a: Y.Doc, b: Y.Doc) => {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
};

test("two people look at different testbenches of one cell", () => {
  const docA = new Y.Doc();
  const start = sample();
  docA.transact(() => writeProject(docA, null, start));
  const docB = new Y.Doc();
  sync(docA, docB);
  const a = person(docA);
  const b = person(docB);
  assert.equal(activeTestbench(a.read().cells[0]), "default", "everyone starts on the first testbench");
  const cellMap = docA.getMap<Y.Map<unknown>>("cells").get("c1")!;
  assert.equal(cellMap.has("sim"), false, "no active testbench in the document");
  assert.equal(cellMap.has("testbench"), false);

  b.edit((c) => switchTestbench(c, "ac"));
  sync(docA, docB);
  assert.equal(activeTestbench(b.read().cells[0]), "ac", "B looks at ac");
  assert.equal(activeTestbench(a.read().cells[0]), "default", "A still looks at default");

  // At the same time: A edits default's analyses, B edits ac's.
  a.edit((c) => ({ ...c, sim: { ...c.sim, stop: 5e-6 } }));
  b.edit((c) => ({ ...c, sim: { ...c.sim, ac: { on: true, input: "V1", scale: "dec", points: 10, start: 1, stop: 1e9 } } }));
  sync(docA, docB);
  for (const p of [a, b]) {
    const all = listTestbenches(p.read().cells[0]);
    assert.deepEqual(all.map((t) => t.name), ["default", "ac"], "the same fixed order for both");
    assert.equal(all[0].sim.stop, 5e-6, "A's change kept");
    assert.equal(all[1].sim.ac?.on, true, "B's change kept");
  }
  assert.equal(activeTestbench(a.read().cells[0]), "default");
  assert.equal(activeTestbench(b.read().cells[0]), "ac");

  // B removes the testbench A looks at: A falls back to the one left.
  b.edit((c) => addTestbench(c, "noise"));
  a.edit((c) => switchTestbench(c, "ac"));
  sync(docA, docB);
  assert.equal(activeTestbench(a.read().cells[0]), "ac");
  assert.deepEqual(listTestbenches(a.read().cells[0]).map((t) => t.name), ["default", "ac", "noise"]);
});

test("a three-way merge with the folder keeps the testbench shown here", () => {
  const base = sample();
  const ours = { ...base, cells: [switchTestbench(base.cells[0], "default")] };
  const mine = { ...ours, cells: [switchTestbench(ours.cells[0], "ac")] };
  const theirs = { ...base, cells: [{ ...base.cells[0], name: "amp2" }] };
  const merged = mergeProjects(base, mine, theirs);
  assert.equal(merged.cells[0].name, "amp2");
  assert.equal(activeTestbench(merged.cells[0]), "ac");
});

// Store actions without a window: Ctrl+D keeps the clipboard, and Shift+click probing plots the
// hierarchical net inside a descended block.
//   node --test test/edit-actions.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Project } from "../../core/model/types.ts";

if (typeof (globalThis as Record<string, unknown>).window === "undefined") {
  (globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} };
}

function sample(): Project {
  return {
    format: "latchworks.project/0",
    name: "dup",
    pdk: { id: "sky130", version: "1.0.0" },
    corner: "tt",
    cells: [
      {
        id: "c1",
        name: "top",
        parts: [
          { id: "r1", kind: "res", x: 0, y: 0, rot: 0, flip: false, name: "R1", value: 1000 },
          { id: "c1p", kind: "cap", x: 100, y: 0, rot: 0, flip: false, name: "C1", value: 1e-12 },
        ],
        wires: [],
        sim: { tran: false, op: true, stop: 1e-9, step: 1e-12 },
      },
      { id: "c2", name: "amp", parts: [], wires: [], sim: { tran: false, op: true, stop: 1e-9, step: 1e-12 } },
    ],
  } as Project;
}

test("Ctrl+D duplicates the selection and leaves the clipboard as it was", async () => {
  const { useApp, actions } = await import("../src/store.ts");
  useApp.setState({ project: sample(), dir: null, cellId: "c1", hierarchyStack: [], clip: null, past: [], future: [] });
  // Copy the capacitor, then duplicate the resistor.
  actions.select(["c1p"], []);
  actions.copy();
  const clip = useApp.getState().clip;
  assert.ok(clip);
  actions.select(["r1"], []);
  actions.duplicate();
  const s = useApp.getState();
  assert.equal(s.clip, clip, "the clipboard still holds the capacitor");
  const parts = s.project!.cells[0].parts;
  assert.equal(parts.filter((p) => p.kind === "res").length, 2, "the resistor was duplicated");
  assert.equal(parts.filter((p) => p.kind === "cap").length, 1);
  assert.equal(s.selection.parts.length, 1);
  assert.notEqual(s.selection.parts[0], "r1", "the copy is selected");
  // Pasting still gives the capacitor.
  actions.paste();
  assert.equal(useApp.getState().project!.cells[0].parts.filter((p) => p.kind === "cap").length, 2);
});

test("Shift+click probing plots the hierarchical net inside a descended block, and saves it on the top cell", async () => {
  const { useApp, actions } = await import("../src/store.ts");
  const { onProbeSignal } = await import("../src/model/crossprobe.ts");
  const seen: string[] = [];
  const off = onProbeSignal((s) => seen.push(s));
  try {
    useApp.setState({ project: sample(), dir: null, cellId: "c1", hierarchyStack: [], past: [], future: [] });
    actions.plotNet("out");
    assert.deepEqual(seen, ["v(out)"], "at the top level, the net itself");
    useApp.setState({ cellId: "c2", hierarchyStack: [{ cellId: "c1", instanceName: "X1" }] });
    actions.plotNet("Mid");
    assert.equal(seen[1], "v(xx1.mid)");
    assert.deepEqual(useApp.getState().project!.cells[0].sim.probeNets, ["xx1.mid"], "saved by the next run of the top cell");
    // Plotting again does not take it off (unlike the Probe tool's toggle).
    actions.plotNet("Mid");
    assert.equal(seen[2], "v(xx1.mid)");
    assert.deepEqual(useApp.getState().project!.cells[0].sim.probeNets, ["xx1.mid"]);
  } finally {
    off();
  }
});

test("Ctrl+X copies the selection and removes it in one undo step", async () => {
  const { useApp, actions } = await import("../src/store.ts");
  useApp.setState({ project: sample(), dir: null, cellId: "c1", hierarchyStack: [], clip: null, past: [], future: [] });
  actions.select(["r1"], []);
  actions.cut();
  let s = useApp.getState();
  assert.ok(s.clip, "the resistor is on the clipboard");
  assert.equal(s.project!.cells[0].parts.some((p) => p.id === "r1"), false, "and gone from the sheet");
  assert.deepEqual(s.selection, { parts: [], wires: [] });
  assert.equal(s.past.length, 1, "one undo step");
  actions.paste();
  s = useApp.getState();
  assert.equal(s.project!.cells[0].parts.filter((p) => p.kind === "res").length, 1, "paste brings it back");
  actions.undo();
  actions.undo();
  assert.ok(useApp.getState().project!.cells[0].parts.some((p) => p.id === "r1"), "undo restores the cut part");
});

test("Duplicate schematic copies a cell under a free name and refuses a taken one", async () => {
  const { useApp, actions } = await import("../src/store.ts");
  useApp.setState({ project: sample(), dir: null, cellId: "c1", hierarchyStack: [], clip: null, past: [], future: [] });
  actions.duplicateCell("c1", "top copy");
  const s = useApp.getState();
  const copy = s.project!.cells.find((c) => c.name === "top_copy");
  assert.ok(copy, "named with the unsafe characters replaced");
  assert.notEqual(copy!.id, "c1");
  assert.equal(copy!.parts.length, 2);
  assert.equal(s.cellId, copy!.id, "the copy is opened");
  assert.throws(() => actions.duplicateCell("c1", "AMP"), /already a schematic called "AMP"/);
});

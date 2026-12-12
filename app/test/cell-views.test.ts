// Cells and views in the app, without a window: the Browser's rows and tags under a cell, the
// view editor's port line, New cell's starting views, adding / removing views, the saved view
// configuration as an undoable edit of the active testbench, and that configuration merging in a
// live session.
//   node --test test/cell-views.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { defaultSim, type Cell, type Project } from "../../core/model/types.ts";
import { cellViewRows, cellViewTags, layoutDeviceCount, showsSchematic, viewPortLine } from "../src/model/cell-views-ui.ts";
import { SharedProject, writeProject } from "../src/collab/shared.ts";
import { addTestbench, switchTestbench } from "../src/model/testbenches.ts";

if (typeof (globalThis as Record<string, unknown>).window === "undefined") {
  (globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} };
}

const VERILOG = "module amp(input a, output y);\n  assign y = a;\nendmodule";

function sample(): Project {
  return {
    format: "latchworks.project/0",
    name: "views",
    pdk: { id: "sky130", version: "1.0.0" },
    corner: "tt",
    cells: [
      {
        id: "c1",
        name: "top",
        parts: [{ id: "b1", kind: "block", cell: "c2", name: "X1", x: 0, y: 0, rot: 0, flip: false }],
        wires: [],
        sim: defaultSim(),
      },
      {
        id: "c2",
        name: "amp",
        parts: [
          { id: "p1", kind: "pin", dir: "in", name: "a", x: 0, y: 0, rot: 0, flip: false },
          { id: "p2", kind: "pin", dir: "out", name: "y", x: 100, y: 0, rot: 0, flip: false },
        ],
        wires: [],
        sim: defaultSim(),
        views: [{ id: "rtl", name: "rtl", kind: "behavioral", code: VERILOG }],
      },
    ],
  } as Project;
}

test("Browser rows: a cell's schematic, symbol, layout and each view; compact tags when collapsed", () => {
  const amp = sample().cells[1];
  assert.deepEqual(cellViewRows(amp).map((r) => [r.kind, r.name, r.detail]), [
    ["schematic", "Schematic", "2 parts"],
    ["symbol", "Symbol", "auto"],
    ["view", "rtl", "RTL"],
  ]);
  assert.deepEqual(cellViewTags(amp), ["SCH", "RTL"]);
  // A Verilog-only cell: no Schematic row, its view is the default one.
  const rtlOnly: Cell = { id: "c3", name: "rtlonly", parts: [], wires: [], sim: defaultSim(), views: [{ id: "behavioral", name: "Behavioural", kind: "behavioral", code: VERILOG }, { id: "spice", name: "SPICE", kind: "spice", code: ".subckt x a y\n.ends\n" }] };
  assert.equal(showsSchematic(rtlOnly), false);
  const rows = cellViewRows(rtlOnly);
  assert.deepEqual(rows.map((r) => r.key), ["symbol", "view:behavioral", "view:spice"]);
  assert.equal(rows.find((r) => r.key === "view:behavioral")!.isDefault, true);
  assert.deepEqual(cellViewTags(rtlOnly), ["RTL", "SPICE"]);
  // A layout-only cell.
  const lay: Cell = { id: "c4", name: "pads", parts: [], wires: [], sim: defaultSim(), layout: { devices: [], shapes: [{}, {}], pins: [] } as never, symbol: { preset: "opamp", halfW: 30, halfH: 30, pins: [], shapes: [] } };
  assert.deepEqual(cellViewRows(lay).map((r) => [r.kind, r.detail]), [["symbol", "opamp"], ["layout", "2 shapes"]]);
  assert.deepEqual(cellViewTags(lay), ["LAY"]);
  // An empty new cell still shows its (empty) schematic.
  assert.deepEqual(cellViewRows({ id: "e", name: "e", parts: [], wires: [], sim: defaultSim() }).map((r) => [r.kind, r.detail]), [["schematic", "empty"], ["symbol", "auto"]]);
});

test("Browser Layout row: devices counted through placed cells, as a harnessed core places them", () => {
  const dev = { id: "M1" } as never;
  const core = { devices: [dev, dev, dev, dev, dev, dev], shapes: [], pins: [] } as never;
  const harnessed: Cell = { id: "h", name: "top", parts: [], wires: [], sim: defaultSim(), layout: { devices: [], shapes: [], pins: [], refs: [{ id: "CORE", cell: "core", x: 0, y: 0, rot: 0 }], library: { core } } as never };
  assert.equal(layoutDeviceCount(harnessed.layout!), 6);
  assert.deepEqual(cellViewRows(harnessed).find((r) => r.kind === "layout")!.detail, "6 devices");
  // A placed cell whose layout is not at hand still counts once.
  assert.equal(layoutDeviceCount({ devices: [dev], shapes: [], pins: [], refs: [{ id: "X", cell: "gone", x: 0, y: 0, rot: 0 }] } as never), 2);
});

test("the view editor's port line: in sync, differing, unreadable", () => {
  const amp = sample().cells[1];
  assert.deepEqual(viewPortLine(amp, amp.views![0]), { ok: true, text: "2 ports, in sync with the cell's schematic pins." });
  const off = viewPortLine(amp, { id: "s", name: "s", kind: "spice", code: ".subckt amp a out vdd\n.ends\n" });
  assert.equal(off.ok, false);
  assert.equal(off.text, "Ports differ from the cell's schematic pins: missing y; not in the cell: out, vdd. Blocks connect by name, so rename them to match.");
  assert.match(viewPortLine(amp, { id: "s", name: "s", kind: "spice", code: "R1 a b 1k" }).text, /^No \.subckt line found/);
  assert.match(viewPortLine(amp, { id: "v", name: "v", kind: "behavioral", code: "module (" }).text, /cannot be read/);
  const own: Cell = { id: "c3", name: "rtlonly", parts: [], wires: [], sim: defaultSim(), views: [{ id: "behavioral", name: "B", kind: "behavioral", code: VERILOG }] };
  assert.equal(viewPortLine(own, own.views![0]).text, "2 ports; the cell takes its ports from this view.");
});

test("New cell: a blank schematic, a layout-only, a Verilog or a SPICE cell, each opened where it is edited", async () => {
  const { useApp, actions } = await import("../src/store.ts");
  const { loadPdk } = await import("../../core/pdk-node.ts");
  useApp.setState({ project: sample(), pdks: [{ pdk: loadPdk("sky130") } as never], dir: null, cellId: "c1", hierarchyStack: [], past: [], future: [], workspace: "schematic", modal: "new-cell", viewEditor: null });

  actions.addCell("lay one", "layout");
  let s = useApp.getState();
  let cell = s.project!.cells.at(-1)!;
  assert.equal(cell.name, "lay_one");
  assert.equal(cell.layout?.pdk, "sky130", "an empty layout on the project's PDK");
  assert.equal(cell.layout?.shapes.length, 0);
  assert.equal(s.cellId, cell.id);
  assert.equal(s.workspace, "layout", "opened in the Layout workspace");

  actions.setWorkspace("schematic");
  actions.addCell("rtl", "behavioral");
  s = useApp.getState();
  cell = s.project!.cells.at(-1)!;
  assert.equal(cell.views?.[0].kind, "behavioral");
  assert.match(cell.views![0].code, /^module rtl\(/);
  assert.equal(s.modal, "cell-view", "opened in the view editor");
  assert.equal(s.viewEditor, "behavioral");

  actions.addCell("sp", "spice");
  s = useApp.getState();
  cell = s.project!.cells.at(-1)!;
  assert.match(cell.views![0].code, /^\.subckt sp /);
  assert.equal(s.viewEditor, "spice");

  actions.addCell("blank");
  s = useApp.getState();
  assert.deepEqual(s.project!.cells.at(-1)!.views, undefined);
  assert.throws(() => actions.addCell("AMP", "spice"), /already a cell called "AMP"/);
});

test("views: add with the cell's ports, edit, remove (blocks and configurations set to it forget it)", async () => {
  const { useApp, actions } = await import("../src/store.ts");
  const { loadPdk } = await import("../../core/pdk-node.ts");
  useApp.setState({ project: sample(), pdks: [{ pdk: loadPdk("sky130") } as never], dir: null, cellId: "c2", hierarchyStack: [], past: [], future: [], modal: null, viewEditor: null });
  const id = actions.addCellView("spice");
  assert.equal(id, "spice");
  let amp = useApp.getState().project!.cells[1];
  const view = amp.views!.find((v) => v.id === "spice")!;
  assert.match(view.code, /^\.subckt amp a y\n/, "the cell's ports on the .subckt line");
  assert.equal(useApp.getState().modal, "cell-view");
  // Typing is one undo step per view.
  actions.saveCellView({ ...view, code: view.code + "* one\n" });
  actions.saveCellView({ ...view, code: view.code + "* one\n* two\n" });
  amp = useApp.getState().project!.cells[1];
  assert.match(amp.views!.find((v) => v.id === "spice")!.code, /\* two/);
  const pastBefore = useApp.getState().past.length;

  // The top cell sets X1 to that view, and its configuration chooses it too.
  // Another block X2 of a third cell that ALSO has a "spice" view must keep its viewConfig entry,
  // while inactive testbenches on top and "extracted-builtin" for "extracted" are cleaned too.
  actions.openCell("c1");
  actions.editProject((p) => {
    const other: Cell = {
      id: "c3",
      name: "buf",
      parts: [{ id: "bp1", kind: "pin", dir: "in", name: "a", x: 0, y: 0, rot: 0, flip: false }],
      wires: [],
      sim: defaultSim(),
      views: [{ id: "spice", name: "SPICE", kind: "spice", code: ".subckt buf a\n.ends\n" }],
    };
    const topBase: Cell = {
      ...p.cells[0],
      parts: [
        ...p.cells[0].parts.map((q) => ({ ...q, view: "spice" })),
        { id: "b2", kind: "block", cell: "c3", name: "X2", x: 200, y: 0, rot: 0, flip: false },
      ],
      viewConfig: { "cell:c2": "spice", "inst:X1": "rtl", "inst:X2": "spice" },
    };
    const topWithTbs = switchTestbench(
      { ...addTestbench(topBase, "post"), viewConfig: { "inst:X1": "extracted-builtin", "inst:X2": "spice" } },
      "default",
    );
    const ampWithExt: Cell = {
      ...p.cells[1],
      views: [...(p.cells[1].views ?? []), { id: "extracted", name: "Extracted (PEX)", kind: "extracted", code: ".subckt amp_pex a y\n.ends\n" }],
    };
    return { ...p, cells: [topWithTbs, ampWithExt, other] };
  });
  actions.openCellView("c2", "spice");
  assert.equal(useApp.getState().cellId, "c2");
  actions.removeCellView("spice");
  let s = useApp.getState();
  assert.deepEqual(s.project!.cells[1].views!.map((v) => v.id), ["rtl", "extracted"]);
  assert.equal(s.project!.cells[0].parts[0].view, undefined, "the block goes back to its default view");
  assert.deepEqual(s.project!.cells[0].viewConfig, { "inst:X1": "rtl", "inst:X2": "spice" }, "forgets removed view on c2 without touching X2 on c3");
  assert.equal(s.viewEditor, "rtl", "advances to the next remaining view");
  assert.ok(s.past.length > pastBefore);

  // Deleting "extracted" cleans "extracted-builtin" even on an inactive testbench ("post").
  actions.removeCellView("extracted");
  s = useApp.getState();
  assert.deepEqual(switchTestbench(s.project!.cells[0], "post").viewConfig, { "inst:X2": "spice" });
});

test("the view configuration is an undoable edit of the active testbench", async () => {
  const { useApp, actions } = await import("../src/store.ts");
  const start = sample();
  start.cells[0] = addTestbench(start.cells[0], "post");
  useApp.setState({ project: start, dir: null, cellId: "c1", hierarchyStack: [], past: [], future: [] });
  actions.setViewChoice("inst:X1", "rtl");
  let top = useApp.getState().project!.cells[0];
  assert.equal(top.testbench, "post");
  assert.deepEqual(top.viewConfig, { "inst:X1": "rtl" });
  assert.equal(switchTestbench(top, "default").viewConfig, undefined, "the other testbench keeps its own (none)");
  actions.setViewChoice("inst:X1", null);
  top = useApp.getState().project!.cells[0];
  assert.equal("viewConfig" in top, false, "an empty configuration is removed");
  actions.undo();
  assert.deepEqual(useApp.getState().project!.cells[0].viewConfig, { "inst:X1": "rtl" });
});

test("live session: two people choosing views for different blocks both keep theirs", () => {
  const sync = (a: Y.Doc, b: Y.Doc) => {
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
  };
  const docA = new Y.Doc();
  const start = sample();
  start.cells[0] = { ...start.cells[0], viewConfig: { "inst:X1": "rtl" } };
  docA.transact(() => writeProject(docA, null, start));
  const docB = new Y.Doc();
  sync(docA, docB);
  const edit = (doc: Y.Doc, fn: (c: Cell) => Cell) => {
    const shared = new SharedProject(doc);
    const prev = shared.read();
    doc.transact(() => writeProject(doc, prev, { ...prev, cells: prev.cells.map((c) => (c.id === "c1" ? fn(c) : c)) }), "local");
  };
  edit(docA, (c) => ({ ...c, viewConfig: { ...c.viewConfig, "inst:X2": "macro" } }));
  edit(docB, (c) => ({ ...c, viewConfig: { ...c.viewConfig, "cell:c2": "rtl" } }));
  sync(docA, docB);
  for (const doc of [docA, docB]) assert.deepEqual(new SharedProject(doc).read().cells[0].viewConfig, { "inst:X1": "rtl", "inst:X2": "macro", "cell:c2": "rtl" });
});

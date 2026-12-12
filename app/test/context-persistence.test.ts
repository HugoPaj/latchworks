// Working context kept across tab, workspace and cell switches: the result viewer's view and
// traces per cell and testbench, the layout canvas's views, the digital workspace's run and its
// RTL saved in the project.
//   node --test test/context-persistence.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Project } from "../../core/model/types.ts";

if (typeof (globalThis as Record<string, unknown>).window === "undefined") {
  (globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} };
}

const sim = { tran: false, op: true, stop: 1e-9, step: 1e-12 };
function sample(): Project {
  return {
    format: "latchworks.project/0",
    name: "ctx",
    pdk: { id: "sky130", version: "1.0.0" },
    corner: "tt",
    cells: [
      { id: "c1", name: "top", parts: [], wires: [], sim },
      { id: "c2", name: "amp", parts: [], wires: [], sim },
    ],
  };
}

test("wave view state is kept per cell and testbench, across remounts, until reset", async () => {
  const w = await import("../src/model/wave-view-store.ts");
  w.resetWaveViewStore();
  const a = w.waveViewKey({ id: "c1" });
  const aTb = w.waveViewKey({ id: "c1", testbench: "tb2" });
  assert.equal(a, "c1::");
  assert.equal(w.waveViewKey({ id: "c1", testbench: "default" }), a, "the default testbench is the cell's own slot");
  assert.notEqual(a, aTb);
  assert.equal(w.waveKeyCell(aTb), "c1");

  w.setWaveViewField(a, "range", [1e-9, 2e-9]);
  w.setWaveViewField(a, "cursors", { a: 1.5e-9, b: null });
  w.setWaveViewField(a, "yZoom", { "0:OUT": [0, 1] });
  w.setWaveViewField(a, "plotMode", "fft");
  w.setWaveViewField(a, "calcExpr", "v(out)*2");
  w.setWaveViewField(a, "stacked", (s) => !s);
  // A remount reads the same slot back.
  const v = w.getWaveView(a);
  assert.deepEqual(v.range, [1e-9, 2e-9]);
  assert.deepEqual(v.cursors, { a: 1.5e-9, b: null });
  assert.deepEqual(v.yZoom, { "0:OUT": [0, 1] });
  assert.equal(v.plotMode, "fft");
  assert.equal(v.calcExpr, "v(out)*2");
  assert.equal(v.stacked, false);
  // Another testbench and another cell start from the defaults.
  assert.deepEqual(w.getWaveView(aTb), w.defaultWaveView());
  assert.deepEqual(w.getWaveView(w.waveViewKey({ id: "c2" })), w.defaultWaveView());
  // Setting a value to what it is changes nothing.
  const before = w.useWaveViews.getState();
  w.setWaveViewField(a, "plotMode", "fft");
  assert.equal(w.useWaveViews.getState(), before);

  // A changed analysis resets only zoom and cursors and records what they now belong to.
  w.resetWaveZoom(a, "c1|ac|default|f|1");
  const r = w.getWaveView(a);
  assert.equal(r.range, null);
  assert.deepEqual(r.cursors, { a: null, b: null });
  assert.deepEqual(r.yZoom, {});
  assert.equal(r.plotMode, "fft");
  assert.equal(r.viewKey, "c1|ac|default|f|1");

  w.resetWaveViewStore();
  assert.deepEqual(w.getWaveView(a), w.defaultWaveView());
  assert.equal(w.storedTraces(a), undefined);
});

test("traces follow the open cell and testbench", async () => {
  const w = await import("../src/model/wave-view-store.ts");
  const { useApp } = await import("../src/store/state.ts");
  const { actions } = await import("../src/store.ts");
  w.resetWaveViewStore();
  useApp.setState({ project: sample(), cellId: "c1", traces: [], hierarchyStack: [], past: [], future: [] });
  useApp.setState({ traces: ["out", "in"] });
  assert.deepEqual(w.storedTraces("c1::"), ["out", "in"]);

  actions.openCell("c2");
  assert.deepEqual(useApp.getState().traces, [], "a cell shown for the first time plots nothing");
  useApp.setState({ traces: ["vout"] });
  actions.openCell("c1");
  assert.deepEqual(useApp.getState().traces, ["out", "in"]);
  actions.openCell("c2");
  assert.deepEqual(useApp.getState().traces, ["vout"]);

  // Descending into a block and back.
  actions.descendBlock("c1", "X1");
  assert.deepEqual(useApp.getState().traces, ["out", "in"]);
  actions.ascendHierarchy();
  assert.deepEqual(useApp.getState().traces, ["vout"]);

  // Switching the testbench (any edit of cell.testbench): a new one starts with the cell's
  // signals, then each keeps its own.
  const withTb = (tb: string | undefined) => {
    const p = useApp.getState().project!;
    useApp.setState({ project: { ...p, cells: p.cells.map((c) => (c.id === "c2" ? { ...c, testbench: tb } : c)) } });
  };
  withTb("tb2");
  assert.deepEqual(useApp.getState().traces, ["vout"]);
  useApp.setState({ traces: ["vout", "iout"] });
  withTb(undefined);
  assert.deepEqual(useApp.getState().traces, ["vout"]);
  withTb("tb2");
  assert.deepEqual(useApp.getState().traces, ["vout", "iout"]);

  useApp.setState({ project: null, traces: [] });
  w.resetWaveViewStore();
});

test("project.digital round-trips through the files and is left out when unset", async () => {
  const { fromFiles, toFiles } = await import("../src/model/files.ts");
  const plain = toFiles(sample());
  assert.ok(!("digital" in JSON.parse(plain["project.json"])), "an unused digital workspace writes nothing");
  assert.equal(fromFiles(plain).digital, undefined);

  const p = { ...sample(), digital: { templateId: "tt", source: "module top(input a, output y); assign y = a; endmodule\n", clockMHz: 25 } };
  const files = toFiles(p);
  assert.deepEqual(JSON.parse(files["project.json"]).digital, p.digital);
  assert.deepEqual(fromFiles(files).digital, p.digital);

  // Nothing worth saving, or values that cannot be read, are left out.
  assert.ok(!("digital" in JSON.parse(toFiles({ ...sample(), digital: {} })["project.json"])));
  const odd = JSON.parse(files["project.json"]);
  odd.digital = { clockMHz: "fast", templateId: 3 };
  assert.equal(fromFiles({ ...files, "project.json": JSON.stringify(odd) }).digital, undefined);
});

test("the digital run is kept while the workspace is closed, until reset", async () => {
  const d = await import("../src/ui/digital-bridge.ts");
  d.resetDigitalState();
  assert.equal(d.useDigitalRun.getState().result, null);
  d.useDigitalRun.setState({ error: "syntax error", dockTab: "precheck" });
  // The workspace unmounts and mounts again: the store is the same.
  assert.equal(d.useDigitalRun.getState().error, "syntax error");
  assert.equal(d.useDigitalRun.getState().dockTab, "precheck");
  d.resetDigitalState();
  assert.deepEqual(d.useDigitalRun.getState(), { result: null, precheck: null, error: null, dockTab: "summary", macro: null, localMacros: null, macrosRev: 0, macroBusy: null, signoffRun: null, hardenJob: null, macroProblem: null, macroLayout: null, macroGds: null, macroLayoutCell: null, macroLayoutLoading: null, macroLayoutProblem: null, macroAutoLoaded: false, canvasView: "preview" });
});

test("the digital workspace's three panels toggle like the schematic's, and stay as left", async () => {
  const { panelName, togglePanel } = await import("../src/ui/panel-toggle.ts");
  const { useDigitalFlow } = await import("../src/ui/digital-bridge.ts");
  const { useApp } = await import("../src/store.ts");
  assert.deepEqual([panelName("digital", "left"), panelName("digital", "bottom"), panelName("digital", "right")], ["Files", "Results", "Layout"]);
  const was = useApp.getState().workspace;
  useApp.setState({ workspace: "digital" });
  useDigitalFlow.setState({ leftOpen: true, bottomOpen: true, rightOpen: true });
  togglePanel("bottom");
  togglePanel("right");
  assert.deepEqual([useDigitalFlow.getState().leftOpen, useDigitalFlow.getState().bottomOpen, useDigitalFlow.getState().rightOpen], [true, false, false]);
  togglePanel("left");
  togglePanel("bottom");
  assert.deepEqual([useDigitalFlow.getState().leftOpen, useDigitalFlow.getState().bottomOpen], [false, true]);
  useDigitalFlow.setState({ leftOpen: true, bottomOpen: true, rightOpen: true });
  useApp.setState({ workspace: was });
});

test("layout views are kept per cell and layout, refit when the layout changed a lot", async () => {
  const w = await import("../src/model/wave-view-store.ts");
  w.resetLayoutViews();
  const key = w.layoutViewKey("c1", "top", false);
  assert.notEqual(key, w.layoutViewKey("c1", "top", true), "the read-only preview keeps its own view");
  assert.notEqual(key, w.layoutViewKey("c2", "top", false));
  assert.equal(w.layoutViewKey(null, "gds", true), "gds:gds:ro");

  const bbox = { x1: 0, y1: 0, x2: 10_000, y2: 5_000 };
  const saved = { view: { scale: 0.2, ox: 30, oy: 400 }, auto: false, bbox };
  w.layoutViews.set(key, saved);
  assert.equal(w.restoreLayoutView(w.layoutViews.get(key), bbox), saved);
  assert.equal(w.restoreLayoutView(w.layoutViews.get(key), { ...bbox, x2: 12_000 }), saved, "an edit keeps the view");
  assert.equal(w.restoreLayoutView(w.layoutViews.get(key), { x1: 0, y1: 0, x2: 100_000, y2: 50_000 }), null, "ten times larger: fit");
  assert.equal(w.restoreLayoutView(w.layoutViews.get(key), { x1: 50_000, y1: 0, x2: 60_000, y2: 5_000 }), null, "moved away: fit");
  assert.equal(w.restoreLayoutView(undefined, bbox), null);
  w.resetLayoutViews();
  assert.equal(w.layoutViews.size, 0);
});

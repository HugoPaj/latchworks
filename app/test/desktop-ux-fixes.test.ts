// Regression tests for Section 1.D: Desktop CAD UX, State, Collab Undo, Waveforms & LayoutCanvas.
//   node --test test/desktop-ux-fixes.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import type { LayerName, LayoutCell, LayoutRect } from "../../core/layout.ts";
import { SpatialIndex } from "../../core/layout-spatial.ts";
import type { Project } from "../../core/model/types.ts";
import { startRelay } from "../../relay/relay.js";

if (typeof (globalThis as Record<string, unknown>).window === "undefined") {
  (globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} };
}

function sampleProject(name = "ux-test"): Project {
  return {
    format: "latchworks.project/0",
    name,
    pdk: { id: "sky130", version: "1.0.0" },
    corner: "tt",
    cells: [
      {
        id: "c1",
        name: "top",
        parts: [
          { id: "r1", kind: "res", x: 0, y: 0, rot: 0, flip: false, name: "R1", value: 1000 },
        ],
        wires: [],
        sim: { tran: false, op: true, stop: 1e-9, step: 1e-12 },
      },
    ],
  } as Project;
}

function sampleLayout(shapes: LayoutRect[]): LayoutCell {
  return {
    name: "top",
    pdk: "sky130",
    lambda: 50,
    bbox: { x1: 0, y1: 0, x2: 10000, y2: 10000 },
    shapes,
    devices: [],
    terminals: [],
    pins: [],
    labels: [],
    rules: {
      minWidth: { MET1: 140, MET2: 140, POLY: 150 },
      minSpacing: { MET1: 140, MET2: 140, POLY: 210 },
      minEnclosure: {},
      minArea: {},
      viaSize: {},
    },
  } as unknown as LayoutCell;
}

test("closeProject() awaits pending debounced save and handles CHANGED_ON_DISK before clearing state", async () => {
  const { useApp, actions } = await import("../src/store.ts");
  const { runtime } = await import("../src/store/persistence.ts");
  const { toFiles } = await import("../src/model/files.ts");

  const origFetch = globalThis.fetch;
  const writes: { dir: string; files: Record<string, string>; doneAt: number }[] = [];
  let failFirstWithConflict = true;
  let diskFiles: Record<string, string> = toFiles(sampleProject("disk-initial"));

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith("/api/writeProject")) {
      // Simulate async I/O latency so an unawaited save would race with closeProject() returning.
      await new Promise((r) => setTimeout(r, 30));
      if (failFirstWithConflict) {
        failFirstWithConflict = false;
        return new Response("CHANGED_ON_DISK: external edit", { status: 500 });
      }
      diskFiles = body.files;
      writes.push({ dir: body.dir, files: body.files, doneAt: Date.now() });
      return new Response("null", { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/api/readProject")) {
      return new Response(JSON.stringify(diskFiles), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("null", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    const initial = sampleProject("before");
    useApp.setState({ project: initial, dir: "/tmp/lw-close-test", cellId: "c1", past: [], future: [], saveState: "saved", autoRun: false });
    runtime.onDisk = { dir: "/tmp/lw-close-test", project: initial };

    // Trigger an edit (arms 700 ms debounce saveTimer).
    actions.edit((c) => ({ ...c, parts: c.parts.map((p) => ({ ...p, value: 2200 })) }));
    assert.ok(runtime.saveTimer !== null, "debounce timer should be armed");
    assert.equal(useApp.getState().saveState, "unsaved");

    // closeProject() must flush synchronously-awaited via saveNow(), handle CHANGED_ON_DISK retry, and write before resolving.
    await actions.closeProject();
    assert.equal(runtime.saveTimer, null, "debounce timer cleared");
    assert.equal(writes.length, 1, "merged project was written to disk before closeProject() resolved");
    assert.equal(useApp.getState().project, null, "project cleared only after save finished");
    assert.ok(writes[0].files["cells/top.cell.json"]?.includes("2200"), "edited value persisted to disk");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Layout ribbon layoutButtonMask activates chop/pin/label/marknet/zoombox and enables lay-return when descended", async () => {
  const { layoutButtonMask } = await import("../src/ui/ribbon-state.ts");
  const { useLayout } = await import("../src/model/layout-store.ts");

  const base = useLayout.getState();
  const layout = sampleLayout([]);
  const withLayout = { ...base, layouts: { c1: layout } };

  for (const tool of ["chop", "pin", "label", "marknet", "zoombox"] as const) {
    const mask = layoutButtonMask({ ...withLayout, tool }, `lay-${tool}`, "c1", false);
    assert.equal(mask & 1, 1, `lay-${tool} should be active when tool === ${tool}`);
    assert.equal(mask & 2, 0, `lay-${tool} should be enabled when cell has a layout`);
  }

  // lay-return passes cellId = "" from LayoutButton; must still be enabled when descended or foundryPeek is set.
  const descendedMask = layoutButtonMask({ ...base, layouts: {}, foundryPeek: null }, "lay-return", "", true);
  assert.equal(descendedMask & 2, 0, "lay-return must be enabled when descended even with cellId === ''");

  const peekMask = layoutButtonMask({ ...base, layouts: {}, foundryPeek: { name: "npn", layout } }, "lay-return", "", false);
  assert.equal(peekMask & 2, 0, "lay-return must be enabled during foundryPeek");

  const idleMask = layoutButtonMask({ ...base, layouts: {}, foundryPeek: null }, "lay-return", "", false);
  assert.equal(idleMask & 2, 2, "lay-return must be disabled when neither descended nor peeking");
});

test("Live collab session: layout edits and layout undo/redo do not pollute schematic Y.UndoManager", async () => {
  const { useApp, actions } = await import("../src/store.ts");
  const { useLayout, layoutActions } = await import("../src/model/layout-store.ts");
  const { collab } = await import("../src/collab/session.ts");

  const relay = await startRelay({ port: 0, host: "127.0.0.1" });
  try {
    const proj = sampleProject("collab-undo");
    const l1 = sampleLayout([{ id: "s1", layer: "MET1", x1: 0, y1: 0, x2: 500, y2: 500, role: "wire" }]);
    const l2 = sampleLayout([
      { id: "s1", layer: "MET1", x1: 0, y1: 0, x2: 500, y2: 500, role: "wire" },
      { id: "s2", layer: "MET1", x1: 1000, y1: 0, x2: 1500, y2: 500, role: "wire" },
    ]);
    proj.cells[0].layout = l1;

    useApp.setState({ project: proj, dir: null, cellId: "c1", past: [], future: [], saveState: "saved", autoRun: false });
    useLayout.setState({ layouts: { c1: l1 }, past: {}, future: {} });

    collab.start(relay.url, "Alice");
    // 1. Make one schematic edit (R1: 1000 -> 3300).
    actions.edit((c) => ({ ...c, parts: c.parts.map((p) => ({ ...p, value: 3300 })) }));
    assert.equal(useApp.getState().project!.cells[0].parts[0].value, 3300);
    assert.equal(useApp.getState().sharedUndo?.undo, true);

    // 2. Make a layout edit (push l1 into layout past, set l2) and then layout undo + redo.
    useLayout.setState((s) => ({ layouts: { ...s.layouts, c1: l2 }, past: { ...s.past, c1: [l1] }, future: { ...s.future, c1: [] } }));
    actions.setCellLayout("c1", l2);
    assert.equal(useApp.getState().project!.cells[0].layout?.shapes.length, 2);

    layoutActions.undo();
    assert.equal(useApp.getState().project!.cells[0].layout?.shapes.length, 1, "layout undo restored 1 shape");
    layoutActions.redo();
    assert.equal(useApp.getState().project!.cells[0].layout?.shapes.length, 2, "layout redo restored 2 shapes");

    // 3. Schematic Ctrl+Z must undo the schematic edit (3300 -> 1000) directly, NOT the layout edits!
    actions.undo();
    assert.equal(useApp.getState().project!.cells[0].parts[0].value, 1000, "one schematic undo reverted the schematic edit directly");
    assert.equal(useApp.getState().project!.cells[0].layout?.shapes.length, 2, "schematic undo left layout untouched");
    assert.equal(useApp.getState().sharedUndo?.undo, false, "no stray layout entries left on schematic UndoManager");
  } finally {
    collab.leave();
    await actions.closeProject();
    await relay.close();
  }
});

test("reconcileWaveViewport preserves zoom and cursors on overlapping re-sim and resets non-overlapping", async () => {
  const { reconcileWaveViewport } = await import("../src/ui/waveview.ts");

  // Same/overlapping sweep domain [0, 10e-9]: preserve zoom and cursors.
  const kept = reconcileWaveViewport([2e-9, 5e-9], { a: 3e-9, b: 4e-9 }, [0, 10e-9]);
  assert.deepEqual(kept.range, [2e-9, 5e-9]);
  assert.deepEqual(kept.cursors, { a: 3e-9, b: 4e-9 });

  // Shortened sweep [0, 3.5e-9]: zoom still overlaps, cursor A stays, cursor B (4ns) cleared.
  const partial = reconcileWaveViewport([2e-9, 5e-9], { a: 3e-9, b: 4e-9 }, [0, 3.5e-9]);
  assert.deepEqual(partial.range, [2e-9, 5e-9]);
  assert.deepEqual(partial.cursors, { a: 3e-9, b: null });

  // Disjoint sweep [0, 1e-9]: zoom resets to null and both cursors clear.
  const reset = reconcileWaveViewport([2e-9, 5e-9], { a: 3e-9, b: 4e-9 }, [0, 1e-9]);
  assert.equal(reset.range, null);
  assert.deepEqual(reset.cursors, { a: null, b: null });
});

test("pickShapeAt and pickRouteTargetAt use SpatialIndex and exact pointInPolygon for 45-degree polygons", async () => {
  const { pickShapeAt, pickRouteTargetAt, ALL_LAYERS_VISIBLE } = await import("../src/screens/layout-view.ts");

  // Build >200 filler shapes so SpatialIndex is exercised, plus a 45° chamfered octagon on MET2.
  const shapes: LayoutRect[] = [];
  for (let i = 0; i < 220; i++) {
    const x = 10000 + (i % 20) * 500;
    const y = 10000 + Math.floor(i / 20) * 500;
    shapes.push({ id: `fill_${i}`, layer: "MET2", x1: x, y1: y, x2: x + 200, y2: y + 200, role: "wire" });
  }
  // Diamond/octagon inside [0, 1000] x [0, 1000]: corners (500,0), (1000,500), (500,1000), (0,500).
  // Point (500, 500) is INSIDE; point (50, 50) is inside the bbox [0,1000]^2 but OUTSIDE the polygon!
  const diamond: LayoutRect = {
    id: "diag1",
    layer: "MET2",
    x1: 0,
    y1: 0,
    x2: 1000,
    y2: 1000,
    points: [
      [500, 0],
      [1000, 500],
      [500, 1000],
      [0, 500],
    ],
    role: "wire",
  };
  shapes.push(diamond);

  const shapesByLayer = new Map<LayerName, LayoutRect[]>([["MET2", shapes]]);
  const shapeIndexByLayer = new Map<LayerName, SpatialIndex<LayoutRect>>([["MET2", new SpatialIndex(shapes, 2000)]]);

  assert.equal(pickShapeAt(500, 500, shapesByLayer, shapeIndexByLayer, ALL_LAYERS_VISIBLE, {}), "diag1", "center of diamond hits");
  assert.equal(pickShapeAt(50, 50, shapesByLayer, shapeIndexByLayer, ALL_LAYERS_VISIBLE, {}), null, "corner outside 45° polygon must not hit");

  // Route target resolution uses cached netOfShape map and respects 45° polygons.
  const netOfShape = new Map<string, string>([["diag1", "vout"]]);
  assert.deepEqual(
    pickRouteTargetAt(500, 500, "MET1", shapesByLayer, shapeIndexByLayer, netOfShape),
    { layer: "MET2", net: "vout" },
  );
  assert.equal(pickRouteTargetAt(50, 50, "MET1", shapesByLayer, shapeIndexByLayer, netOfShape), null);
});

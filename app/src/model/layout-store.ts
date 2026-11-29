// Layout workspace state: one LayoutCell per schematic cell, interactive editing tools
// (select, move, route, ruler, rect), undo/redo history, live DRC / LVS / PEX results,
// and Virtuoso XL cross-probing with the schematic and waveforms.

import { create } from "zustand";
import {
  addRouteSegment,
  computeFlightlines,
  computeRatsnest,
  deleteLayoutShape,
  deleteNetRoutes as deleteNetRoutesCore,
  exportGds,
  extractLayout,
  flipLayoutInstance,
  generateLayoutFromCell,
  LAYERS,
  moveLayoutInstance,
  rotateLayoutInstance,
  runDrc,
  runLvs,
  type Box,
  type DrcViolation,
  type Extraction,
  type Flightline,
  type GenerateOptions,
  type LayerName,
  type LayoutCell,
  type LvsReport,
  type RatsnestLine,
  type RouteSegmentOptions,
} from "../../../core/layout.ts";
import {
  addPath as addPathCore,
  addPolygon as addPolygonCore,
  addRectangle,
  alignItems,
  arrayItems,
  defaultArrayPitch,
  defaultPathWidth,
  distributeItems,
  gridNm,
  placeVia as placeViaCore,
  selectionItems,
  shapesInside,
  stretchShapes,
  type AlignMode,
  type Edge,
  type EditResult,
  type LayoutItem,
} from "../../../core/layout-edit.ts";
import { buildSignoffJob, readSignoffRun, signoffChecks, type SignoffCheck, type SignoffReport } from "../../../core/signoff.ts";
import { comparePrePost, extractParasiticSubckt, parsePexStats, type PexResult, type PexStats, type PrePostComparison } from "../../../core/pex.ts";
import { backend } from "../bridge.ts";
import { useSpecs } from "../specs-run.ts";
import { actions, currentCell, derived, useApp } from "../store.ts";
import { toCircuit } from "./circuit.ts";
import { clearHighlight, highlightNetAndDevice } from "./crossprobe.ts";
import { cellPorts } from "./symbols.ts";
import type { CellView } from "./types.ts";

export type LayoutTool = "select" | "move" | "route" | "ruler" | "rect" | "polygon" | "path" | "via" | "stretch";

/** Settings of the drawing tools and the Array dialog. */
export interface LayoutDrawOptions {
  /** Via tool: the two layers the stack joins. */
  viaFrom: LayerName;
  viaTo: LayerName;
  /** Path tool: width as a multiple of the layer's minimum width. */
  pathScale: number;
  /** Array dialog: open, rows, columns and pitch in nm (0: from the selection's size and spacing). */
  arrayOpen: boolean;
  rows: number;
  cols: number;
  pitchX: number;
  pitchY: number;
}
export type LayoutDrawer = "drc" | "lvs" | "pex" | "export";

export interface LayoutPt {
  x: number;
  y: number;
}

export interface LayoutRuler {
  a: LayoutPt;
  b: LayoutPt;
}

export interface LayoutGenOptions {
  addDummies: boolean;
  matchPairs: false | "common-centroid" | "interdigitated";
  guardRings: boolean;
  route: boolean;
}

const MAX_HISTORY = 50;

export interface LayoutState {
  /** Layout of each schematic cell, by cell id. */
  layouts: Record<string, LayoutCell>;
  /** Undo history of manual edits, per cell (capped at 50). */
  past: Record<string, LayoutCell[]>;
  /** Redo history of undone edits, per cell (capped at 50). */
  future: Record<string, LayoutCell[]>;
  activeLayer: LayerName;
  visible: Record<LayerName, boolean>;
  tool: LayoutTool;
  /** Selected shape ids. */
  selected: string[];
  /** Selected device instance id (for Move / Rotate / Flip). */
  selectedInstance: string | null;
  drc: DrcViolation[];
  drcAt: string | null;
  liveDrc: boolean;
  lvs: LvsReport | null;
  /** Cross-probe: highlighted net / device, shared with the schematic selection. */
  highlightedNet: string | null;
  highlightedDevice: string | null;
  showRatsnest: boolean;
  /** Alias kept in sync with showRatsnest. */
  showFlightlines: boolean;
  /** Persistent measurement rulers in nm coordinates. */
  rulers: LayoutRuler[];
  gen: LayoutGenOptions;
  pex: PexResult | null;
  /** Statistics of an imported external PEX netlist. */
  pexImported: { name: string; stats: PexStats } | null;
  /** Spec results captured before and after layout. */
  preMetrics: Record<string, number> | null;
  postMetrics: Record<string, number> | null;
  prePost: PrePostComparison | null;
  drawer: LayoutDrawer;
  drawerOpen: boolean;
  /** Bumped to ask the canvas to zoom to a box (or fit when absent). */
  zoomRequest: { n: number; box?: Box };
  hoverViolation: string | null;
  /** Results of the PDK's own decks (Magic, KLayout, Netgen), with the layout each ran on. */
  signoff: Partial<Record<SignoffCheck, SignoffResult>>;
  /** Checks running now. */
  signoffBusy: SignoffCheck[];
  draw: LayoutDrawOptions;
  /** Points clicked so far with the Polygon or Path tool. */
  draft: LayoutPt[];
  error: string | null;
}

export interface SignoffResult {
  report: SignoffReport;
  cellId: string;
  /** The layout the deck ran on; a different object now means the result is out of date. */
  layout: LayoutCell;
}

const allVisible = Object.fromEntries(LAYERS.map((l) => [l.name, l.name !== "BOUNDARY"])) as Record<LayerName, boolean>;

export const useLayout = create<LayoutState>(() => ({
  layouts: {},
  past: {},
  future: {},
  activeLayer: "MET1",
  visible: allVisible,
  tool: "select",
  selected: [],
  selectedInstance: null,
  drc: [],
  drcAt: null,
  liveDrc: true,
  lvs: null,
  highlightedNet: null,
  highlightedDevice: null,
  showRatsnest: true,
  showFlightlines: true,
  rulers: [],
  gen: { addDummies: false, matchPairs: "common-centroid", guardRings: false, route: true },
  pex: null,
  pexImported: null,
  preMetrics: null,
  postMetrics: null,
  prePost: null,
  drawer: "drc",
  drawerOpen: true,
  zoomRequest: { n: 0 },
  hoverViolation: null,
  signoff: {},
  signoffBusy: [],
  draw: { viaFrom: "MET1", viaTo: "MET2", pathScale: 1, arrayOpen: false, rows: 1, cols: 2, pitchX: 0, pitchY: 0 },
  draft: [],
  error: null,
}));

const get = useLayout.getState;
const set = useLayout.setState;

/** The layout of the cell open in the schematic editor. */
export function currentLayout(s: LayoutState = get()): LayoutCell | null {
  const id = useApp.getState().cellId;
  return s.layouts[id] ?? null;
}

export function canUndo(s: LayoutState = get()): boolean {
  const id = useApp.getState().cellId;
  return (s.past[id]?.length ?? 0) > 0;
}

export function canRedo(s: LayoutState = get()): boolean {
  const id = useApp.getState().cellId;
  return (s.future[id]?.length ?? 0) > 0;
}

// Extraction, flightlines and ratsnest are cached on the layout object identity.
let exCache: { layout: LayoutCell; ex: Extraction; fl: Flightline[]; rn: RatsnestLine[] } | null = null;
export function layoutExtraction(layout: LayoutCell): { ex: Extraction; flightlines: Flightline[]; ratsnest: RatsnestLine[] } {
  if (!exCache || exCache.layout !== layout) {
    const ex = extractLayout(layout);
    exCache = {
      layout,
      ex,
      fl: computeFlightlines(layout, ex),
      rn: computeRatsnest(layout, ex),
    };
  }
  return { ex: exCache.ex, flightlines: exCache.fl, ratsnest: exCache.rn };
}

function schematicCircuit() {
  const d = derived();
  if (!d) throw new Error("Open a schematic first.");
  return { ...toCircuit(d.cell, d.env), cell: d.cell, env: d.env };
}

function putLayout(layout: LayoutCell, record = true) {
  const id = useApp.getState().cellId;
  const s = get();
  const prev = s.layouts[id];
  if (prev === layout) return;
  set({
    layouts: { ...s.layouts, [id]: layout },
    past: record && prev ? { ...s.past, [id]: [...(s.past[id] ?? []).slice(-(MAX_HISTORY - 1)), prev] } : s.past,
    future: record ? { ...s.future, [id]: [] } : s.future,
  });
}

function fail(e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  set({ error: message });
  actions.toast(message);
}

const boxOf = (ids: string[], layout: LayoutCell): Box | null => {
  const shapes = layout.shapes.filter((s) => ids.includes(s.id));
  if (!shapes.length) return null;
  return {
    x1: Math.min(...shapes.map((s) => s.x1)),
    y1: Math.min(...shapes.map((s) => s.y1)),
    x2: Math.max(...shapes.map((s) => s.x2)),
    y2: Math.max(...shapes.map((s) => s.y2)),
  };
};

/**
 * Runs one editing operation on the open layout as a single undoable step: records history,
 * selects what it made (or keeps the selection), clears the stale LVS result and re-runs live DRC.
 * An operation that throws shows its message (which says what to do) instead.
 */
function applyEdit(fn: (layout: LayoutCell) => LayoutCell | EditResult, opts: { select?: "added" | "keep" } = {}): boolean {
  const layout = currentLayout();
  if (!layout) {
    actions.toast("Generate the layout first (Layout tab, Generate), then edit it.");
    return false;
  }
  try {
    const out = fn(layout);
    const next = "layout" in out && "added" in out ? out.layout : (out as LayoutCell);
    if (next === layout) return false;
    putLayout(next);
    const added = "added" in out ? (out as EditResult).added : null;
    set({ lvs: null, error: null, ...(opts.select !== "keep" && added?.length ? { selected: added, selectedInstance: null } : {}) });
    if (get().liveDrc) layoutActions.runDrcNow();
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

/** The net already on `layer` at a point (a generated name like net3 counts as none). */
function netAt(layout: LayoutCell, p: LayoutPt, layers: LayerName[]): string | undefined {
  const { ex } = layoutExtraction(layout);
  const hit = ex.pieces.find((q) => layers.includes(q.layer) && p.x >= q.box.x1 && p.x <= q.box.x2 && p.y >= q.box.y1 && p.y <= q.box.y2);
  return hit && !/^net\d+$/.test(hit.net) ? hit.net : undefined;
}

/** What the selection stands for: drawn shapes, and whole devices for any device shape selected. */
export function selectedItems(s: LayoutState = get()): LayoutItem[] {
  const layout = currentLayout(s);
  if (!layout) return [];
  return selectionItems(layout, s.selected, s.selectedInstance && !s.selected.length ? [s.selectedInstance] : []);
}

/** Nominal spec results of the current cell, by measurement name. */
function specMetrics(): Record<string, number> | null {
  const cell = currentCell();
  const sp = useSpecs.getState();
  if (!cell || sp.cellId !== cell.id) return null;
  const run = sp.runs.find((r) => r.nominal && r.status === "ok") ?? sp.runs.find((r) => r.status === "ok");
  if (!run) return null;
  const out: Record<string, number> = {};
  for (const m of cell.specs?.measurements ?? []) {
    const v = run.values[m.id];
    if (typeof v === "number" && Number.isFinite(v)) out[m.name] = v;
  }
  return Object.keys(out).length ? out : null;
}

export const layoutActions = {
  setGen(patch: Partial<LayoutGenOptions>) {
    set({ gen: { ...get().gen, ...patch } });
  },

  /** Generates the layout of the open schematic cell from its devices and nets. */
  generateFromSchematic() {
    try {
      const { circuit, cell, env } = schematicCircuit();
      const g = get().gen;
      const opts: GenerateOptions = { addDummies: g.addDummies, guardRings: g.guardRings, route: g.route, matchPairs: g.matchPairs || false, name: cell.name };
      const ports = cellPorts(cell).map((p) => p.name);
      if (ports.length) opts.ports = ports;
      const layout = generateLayoutFromCell(circuit, { pdk: env.pdk }, opts);
      if (!layout.devices.length) throw new Error("This schematic has no PDK devices to lay out (ideal sources and behavioural parts have no layout).");
      putLayout(layout);
      set({ selected: [], selectedInstance: null, lvs: null, pex: null, error: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
      layoutActions.runDrcNow();
      actions.toast(`Generated ${layout.devices.length} device${layout.devices.length > 1 ? "s" : ""} (${layout.shapes.length} shapes).`);
    } catch (e) {
      fail(e);
    }
  },

  setTool(tool: LayoutTool) {
    set({ tool, draft: [] });
  },

  /** Adds a corner to the polygon or path being drawn; each step is kept horizontal or vertical. */
  addDraftPoint(p: LayoutPt) {
    const d = get().draft;
    const last = d[d.length - 1];
    const q = last ? (Math.abs(p.x - last.x) >= Math.abs(p.y - last.y) ? { x: p.x, y: last.y } : { x: last.x, y: p.y }) : p;
    if (last && last.x === q.x && last.y === q.y) return;
    set({ draft: [...d, q] });
  },

  undoDraftPoint() {
    set({ draft: get().draft.slice(0, -1) });
  },

  cancelDraft() {
    if (get().draft.length) set({ draft: [] });
  },

  /** Finishes the polygon (closing it) or path being drawn. */
  finishDraft() {
    const { draft, tool } = get();
    if (!draft.length) return;
    set({ draft: [] });
    if (tool === "polygon") layoutActions.addPolygon(draft);
    else if (tool === "path") layoutActions.addPath(draft);
  },
  setActiveLayer(layer: LayerName) {
    set({ activeLayer: layer, visible: { ...get().visible, [layer]: true } });
  },
  setLayerVisible(layer: LayerName, on: boolean) {
    set({ visible: { ...get().visible, [layer]: on } });
  },
  setAllLayersVisible(on: boolean) {
    set({ visible: Object.fromEntries(LAYERS.map((l) => [l.name, on])) as Record<LayerName, boolean> });
  },
  setShowRatsnest(on: boolean) {
    set({ showRatsnest: on, showFlightlines: on });
  },
  toggleFlightlines() {
    const next = !get().showRatsnest;
    set({ showRatsnest: next, showFlightlines: next });
  },
  setLiveDrc(on: boolean) {
    set({ liveDrc: on });
    if (on) layoutActions.runDrcNow();
  },
  openDrawer(tab: LayoutDrawer) {
    set({ drawer: tab, drawerOpen: true });
  },
  toggleDrawer() {
    set({ drawerOpen: !get().drawerOpen });
  },
  zoomTo(box?: Box) {
    set({ zoomRequest: { n: get().zoomRequest.n + 1, ...(box ? { box } : {}) } });
  },
  hoverViolation(id: string | null) {
    if (get().hoverViolation !== id) set({ hoverViolation: id });
  },

  // ---------- interactive editing ----------

  /** Moves a device instance by `(dx, dy)` nm snapped to grid, recording undo and re-running live DRC. */
  moveInstance(instId: string, dx: number, dy: number) {
    const layout = currentLayout();
    if (!layout) return;
    const next = moveLayoutInstance(layout, instId, dx, dy, { gridUm: gridNm(layout) / 1000 });
    if (next === layout) return;
    putLayout(next);
    set({ selectedInstance: instId, lvs: null });
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  /** Rotates a device instance 90° clockwise around its grid-snapped center. */
  rotateInstance(instId?: string) {
    const layout = currentLayout();
    const target = instId ?? get().selectedInstance ?? get().highlightedDevice;
    if (!layout || !target) return;
    const next = rotateLayoutInstance(layout, target, { gridUm: gridNm(layout) / 1000 });
    if (next === layout) return;
    putLayout(next);
    set({ selectedInstance: target, lvs: null });
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  /** Mirrors a device instance across its center axis (`"x"` or `"y"`). */
  flipInstance(instId?: string, axis: "x" | "y" = "x") {
    const layout = currentLayout();
    const target = instId ?? get().selectedInstance ?? get().highlightedDevice;
    if (!layout || !target) return;
    const next = flipLayoutInstance(layout, target, axis, { gridUm: gridNm(layout) / 1000 });
    if (next === layout) return;
    putLayout(next);
    set({ selectedInstance: target, lvs: null });
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  /** Commits one or more Manhattan route segments (with automatic PDK via stacks) in a single undoable step. */
  commitRoute(segments: RouteSegmentOptions | RouteSegmentOptions[]) {
    const layout = currentLayout();
    if (!layout) return;
    const list = Array.isArray(segments) ? segments : [segments];
    let next = layout;
    for (const seg of list) {
      next = addRouteSegment(next, { gridUm: gridNm(layout) / 1000, ...seg });
    }
    if (next === layout) return;
    putLayout(next);
    set({ lvs: null });
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  /** Deletes all route/via shapes for a given net without removing device PCells. */
  deleteNetRoutes(net: string) {
    const layout = currentLayout();
    if (!layout) return;
    const next = deleteNetRoutesCore(layout, net);
    if (next === layout) return;
    putLayout(next);
    set({ lvs: null });
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  /** Draws a rectangle on the active layer (manual layout editing). */
  addRect(box: Box, layer: LayerName = get().activeLayer, net?: string) {
    applyEdit((l) => addRectangle(l, layer, box, { net }));
  },

  /** Draws a rectilinear polygon on the active layer (stored as the rectangles that cover it). */
  addPolygon(points: LayoutPt[], layer: LayerName = get().activeLayer) {
    applyEdit((l) => addPolygonCore(l, layer, points, { net: netAt(l, points[0], [layer]) }));
  },

  /** Draws a path (the layer's minimum width times the set factor) through the points on the active layer. */
  addPath(points: LayoutPt[], layer: LayerName = get().activeLayer) {
    const k = get().draw.pathScale;
    applyEdit((l) => addPathCore(l, layer, points, { width: defaultPathWidth(l, layer) * k, net: points.length ? netAt(l, points[0], [layer]) ?? netAt(l, points[points.length - 1], [layer]) : undefined }));
  },

  /** Places a via stack between the Via tool's two layers at a point; it takes the net found there. */
  placeVia(at: LayoutPt) {
    const { viaFrom, viaTo } = get().draw;
    applyEdit((l) => placeViaCore(l, at, viaFrom, viaTo, { net: netAt(l, at, [viaFrom, viaTo]) }));
  },

  setDraw(patch: Partial<LayoutDrawOptions>) {
    set({ draw: { ...get().draw, ...patch } });
  },

  /** Moves one edge of the given shapes (or the selection) by `delta` nm. */
  stretch(ids: string[], edge: Edge, delta: number) {
    let skipped = 0;
    const ok = applyEdit((l) => {
      const r = stretchShapes(l, ids, edge, delta);
      skipped = r.skipped.length;
      if (!r.stretched.length && r.skipped.length) throw new Error("Cuts keep the PDK's exact size, so they cannot be stretched. Stretch the metal around them, or place more cuts with the Via tool.");
      return r.layout;
    }, { select: "keep" });
    if (ok && skipped) actions.toast(`${skipped} cut${skipped > 1 ? "s were" : " was"} left at the exact size; the other shapes were stretched.`);
  },

  /** Selects every visible shape entirely inside a box (Shift adds to the selection). */
  selectArea(box: Box, add = false) {
    const layout = currentLayout();
    if (!layout) return;
    const ids = shapesInside(layout, box, get().visible);
    const next = add ? [...new Set([...get().selected, ...ids])] : ids;
    const items = selectionItems(layout, next);
    const inst = items.find((i) => i.kind === "instance")?.id ?? null;
    set({ selected: next, selectedInstance: inst });
  },

  /** Aligns the selected shapes and instances. */
  align(mode: AlignMode) {
    const items = selectedItems();
    applyEdit((l) => alignItems(l, items, mode), { select: "keep" });
  },

  /** Spreads the selected shapes and instances with equal gaps along x or y. */
  distribute(axis: "x" | "y") {
    const items = selectedItems();
    applyEdit((l) => distributeItems(l, items, axis), { select: "keep" });
  },

  /** Opens the Array dialog with a pitch from the selection's size and spacing. */
  openArray() {
    const layout = currentLayout();
    const items = selectedItems();
    if (!layout || !items.some((i) => i.kind === "shape")) {
      actions.toast("Select drawn shapes to array first (drag a box around a via or wire). Device instances come from the schematic: raise their m or fingers there.");
      return;
    }
    const p = defaultArrayPitch(layout, items);
    set({ draw: { ...get().draw, arrayOpen: true, pitchX: p.x, pitchY: p.y } });
  },

  /** Copies the selected shapes into rows x columns at the Array dialog's pitch. */
  arraySelection(rows = get().draw.rows, cols = get().draw.cols, pitchX = get().draw.pitchX, pitchY = get().draw.pitchY) {
    const items = selectedItems();
    let skipped = 0;
    const ok = applyEdit((l) => {
      const r = arrayItems(l, items, rows, cols, pitchX, pitchY);
      skipped = r.skippedInstances.length;
      return r;
    }, { select: "keep" });
    if (ok) {
      set({ draw: { ...get().draw, rows, cols, pitchX, pitchY, arrayOpen: false } });
      actions.toast(`Arrayed ${rows} x ${cols}.${skipped ? ` ${skipped} device instance${skipped > 1 ? "s were" : " was"} not copied: add devices in the schematic (or raise m) and regenerate.` : ""}`);
    }
  },

  grid(): number {
    const layout = currentLayout();
    return layout ? gridNm(layout) : 5;
  },

  /** A wire of the active layer's routing width from a to b (horizontal or vertical). */
  addWire(a: LayoutPt, b: LayoutPt) {
    const layout = currentLayout();
    if (!layout) return;
    const layer = get().activeLayer;
    const { ex } = layoutExtraction(layout);
    const start = ex.pieces.find((p) => p.layer === layer && a.x >= p.box.x1 && a.x <= p.box.x2 && a.y >= p.box.y1 && a.y <= p.box.y2);
    const net = start && !/^net\d+$/.test(start.net) ? start.net : "";
    layoutActions.commitRoute({ net, layer, points: [a, b] });
  },

  deleteSelected() {
    const layout = currentLayout();
    const sel = get().selected;
    if (!layout || !sel.length) return;
    const region = boxOf(sel, layout);
    let next = layout;
    for (const id of sel) next = deleteLayoutShape(next, id);
    if (next === layout) return;
    putLayout(next);
    set({ selected: [], lvs: null });
    if (get().liveDrc && region) layoutActions.runDrcNow(region);
  },

  addRuler(a: LayoutPt, b: LayoutPt) {
    if (a.x === b.x && a.y === b.y) return;
    set({ rulers: [...get().rulers, { a, b }] });
  },

  clearRulers() {
    if (get().rulers.length) set({ rulers: [] });
  },

  undo() {
    const id = useApp.getState().cellId;
    const s = get();
    const stack = s.past[id] ?? [];
    if (!stack.length) return;
    const cur = s.layouts[id];
    const prev = stack[stack.length - 1];
    set({
      layouts: { ...s.layouts, [id]: prev },
      past: { ...s.past, [id]: stack.slice(0, -1) },
      future: cur ? { ...s.future, [id]: [cur, ...(s.future[id] ?? [])].slice(0, MAX_HISTORY) } : s.future,
      selected: [],
      lvs: null,
    });
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  redo() {
    const id = useApp.getState().cellId;
    const s = get();
    const stack = s.future[id] ?? [];
    if (!stack.length) return;
    const cur = s.layouts[id];
    const next = stack[0];
    set({
      layouts: { ...s.layouts, [id]: next },
      past: cur ? { ...s.past, [id]: [...(s.past[id] ?? []).slice(-(MAX_HISTORY - 1)), cur] } : s.past,
      future: { ...s.future, [id]: stack.slice(1) },
      selected: [],
      lvs: null,
    });
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  /** Select shapes (and optional device instance), and cross-probe their net / device to the schematic. */
  select(ids: string[], instanceId?: string | null) {
    const layout = currentLayout();
    const shape = layout?.shapes.find((s) => s.id === ids[0]);
    const inst = instanceId !== undefined
      ? instanceId
      : shape?.device ?? (shape && layout ? layout.devices.find((d) => shape.x1 >= d.bbox.x1 && shape.x2 <= d.bbox.x2 && shape.y1 >= d.bbox.y1 && shape.y2 <= d.bbox.y2)?.id ?? null : null);
    set({ selected: ids, selectedInstance: inst });
    if (!layout || (!shape && !inst)) {
      set({ highlightedNet: null, highlightedDevice: null });
      clearHighlight();
      return;
    }
    const { ex } = layoutExtraction(layout);
    const rawNet = shape ? (ex.netOfShape.get(shape.id) ?? shape.net ?? null) : null;
    const net = rawNet && !/^net\d+$/.test(rawNet) ? rawNet : shape?.net ?? null;
    layoutActions.probe(net, inst ?? shape?.device ?? null);
  },

  /** Highlight a net and/or device here, broadcast via crossprobe, and select matching part in schematic. */
  probe(net: string | null, device: string | null) {
    set({ highlightedNet: net, highlightedDevice: device, ...(device ? { selectedInstance: device } : {}) });
    if (net || device) highlightNetAndDevice(net, device);
    else clearHighlight();
    if (device) {
      const cell = currentCell();
      const part = cell?.parts.find((p) => p.name === device);
      if (part) useApp.setState({ selection: { parts: [part.id], wires: [] } });
    }
  },

  /** Follow the schematic: when a device is selected there, highlight it here. */
  syncFromSchematic() {
    const app = useApp.getState();
    const cell = currentCell(app);
    const id = app.selection.parts[0];
    const part = id ? cell?.parts.find((p) => p.id === id) : undefined;
    if (part && part.name !== get().highlightedDevice) {
      set({ highlightedDevice: part.name, selectedInstance: part.name });
      highlightNetAndDevice(null, part.name);
    }
  },

  /** DRC of the whole layout, or only around `region` (incremental). */
  runDrcNow(region?: Box) {
    const layout = currentLayout();
    if (!layout) return;
    try {
      if (!region) {
        set({ drc: runDrc(layout), drcAt: new Date().toISOString() });
        return;
      }
      const near = (b: Box) => b.x1 <= region.x2 + 20 * layout.lambda && b.x2 >= region.x1 - 20 * layout.lambda && b.y1 <= region.y2 + 20 * layout.lambda && b.y2 >= region.y1 - 20 * layout.lambda;
      const keep = get().drc.filter((v) => !near(v.bbox) && v.shapes.every((id) => layout.shapes.some((s) => s.id === id)));
      const fresh = runDrc(layout, layout.rules, { region });
      const seen = new Set(keep.map((v) => `${v.rule}|${v.layer}|${[...v.shapes].sort().join(",")}`));
      set({ drc: [...keep, ...fresh.filter((v) => !seen.has(`${v.rule}|${v.layer}|${[...v.shapes].sort().join(",")}`))], drcAt: new Date().toISOString() });
    } catch (e) {
      fail(e);
    }
  },

  runLvsNow() {
    const layout = currentLayout();
    if (!layout) return;
    try {
      const { circuit, env } = schematicCircuit();
      const lvs = runLvs(circuit, layout, { pdk: env.pdk });
      set({ lvs, drawer: "lvs", drawerOpen: true });
      actions.toast(lvs.summary);
    } catch (e) {
      fail(e);
    }
  },

  /**
   * Runs the PDK's own decks on the layout: one check, every DRC deck ("drc"), or all of
   * them. Results join the built-in DRC list; LVS results show in the LVS panel.
   */
  async runSignoff(which: SignoffCheck | "drc" | "all" = "all") {
    const layout = currentLayout();
    if (!layout) {
      actions.toast("Generate the layout first (Layout tab, Generate), then run the sign-off checks.");
      return;
    }
    let job: { circuit: ReturnType<typeof schematicCircuit>["circuit"]; pdk: ReturnType<typeof schematicCircuit>["env"]["pdk"] };
    try {
      const { circuit, env } = schematicCircuit();
      job = { circuit, pdk: env.pdk };
    } catch (e) {
      fail(e);
      return;
    }
    const all = signoffChecks(job.pdk);
    const checks = all.filter((c) => which === "all" || (which === "drc" ? c.kind === "drc" : c.check === which));
    if (!checks.length) {
      actions.toast(
        all.length
          ? `The ${job.pdk.manifest.name} package has no deck for that check. Its sign-off checks are: ${all.map((c) => c.title).join(", ")}.`
          : `The ${job.pdk.manifest.name} package declares no sign-off decks. Use the built-in DRC and LVS, or add a "layout.signoff" section to its pdk.json.`,
      );
      return;
    }
    const cellId = useApp.getState().cellId;
    set({ drawer: checks.every((c) => c.kind === "lvs") ? "lvs" : "drc", drawerOpen: true });
    const api = await backend();
    for (const c of checks) {
      if (get().signoffBusy.includes(c.check)) continue;
      set({ signoffBusy: [...get().signoffBusy, c.check] });
      try {
        const built = buildSignoffJob(c.check, { pdk: job.pdk, layout, circuit: job.circuit });
        const report = readSignoffRun(built, await api.runSignoff(built));
        set({ signoff: { ...get().signoff, [c.check]: { report, cellId, layout } } });
        actions.toast(report.fix ? `${report.summary} ${report.fix}` : report.summary);
      } catch (e) {
        fail(e);
      } finally {
        set({ signoffBusy: get().signoffBusy.filter((x) => x !== c.check) });
      }
    }
  },

  clearSignoff() {
    set({ signoff: {} });
  },

  /** Extracts parasitics and stores the result as the cell's "extracted" view. */
  extractPexToCellView() {
    const layout = currentLayout();
    if (!layout) return;
    try {
      const { circuit, cell, env } = schematicCircuit();
      const ports = cellPorts(cell).map((p) => p.name);
      const pex = extractParasiticSubckt(circuit, layout, { pdk: env.pdk }, { ports: ports.length ? ports : undefined, name: `${cell.name.replace(/[^A-Za-z0-9_]/g, "_")}_pex` });
      const view: CellView = { id: "extracted", name: "Extracted (PEX)", kind: "extracted", code: pex.spice, subckt: pex.name };
      const views = [...(cell.views ?? []).filter((v) => v.id !== "extracted"), view];
      actions.setCellViews(views);
      set({ pex, drawer: "pex", drawerOpen: true });
      actions.toast(`Extracted ${pex.stats.resistors} R and ${pex.stats.capacitors} C into the "${view.name}" view.`);
    } catch (e) {
      fail(e);
    }
  },

  /** Reads an external PEX SPICE file (Magic, KLayout, ...) and reports its parasitics. */
  async importPexSpice() {
    const s = useApp.getState();
    const file = await (await backend()).pickTextFile("Import a post-layout SPICE netlist", s.dir ?? undefined);
    if (!file) return;
    set({ pexImported: { name: file.name, stats: parsePexStats(file.text) }, drawer: "pex", drawerOpen: true });
  },

  /** Store the current spec results (nominal run) as the pre- or post-layout figures. */
  captureMetrics(which: "pre" | "post") {
    const m = specMetrics();
    if (!m) {
      actions.toast("Run the specs first: the nominal run's measurements are used.");
      return;
    }
    set(which === "pre" ? { preMetrics: m } : { postMetrics: m });
    const s = get();
    if (s.preMetrics && s.postMetrics) set({ prePost: comparePrePost(s.preMetrics, s.postMetrics) });
  },

  setMetrics(pre: Record<string, number> | null, post: Record<string, number> | null) {
    set({ preMetrics: pre, postMetrics: post, prePost: pre && post ? comparePrePost(pre, post) : null });
  },

  exportGdsBytes(): Uint8Array | null {
    const layout = currentLayout();
    // The PDK's real mask layers and datatypes; generic numbers only when the package has no layer map.
    return layout ? exportGds(layout, { pdk: derived()?.env.pdk }) : null;
  },

  async downloadGds() {
    const layout = currentLayout();
    const bytes = layoutActions.exportGdsBytes();
    if (!layout || !bytes) return;
    const s = useApp.getState();
    if (await (await backend()).saveFile(`${layout.name}.gds`, bytes, s.dir ?? undefined)) actions.toast(`Saved ${layout.name}.gds (${(bytes.length / 1024).toFixed(1)} KiB).`);
  },

  clearError() {
    set({ error: null });
  },
};

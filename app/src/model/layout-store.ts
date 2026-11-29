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
  newShapeId,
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
  type LayoutRect,
  type LvsReport,
  type RatsnestLine,
  type RouteSegmentOptions,
} from "../../../core/layout.ts";
import { comparePrePost, extractParasiticSubckt, parsePexStats, type PexResult, type PexStats, type PrePostComparison } from "../../../core/pex.ts";
import { backend } from "../bridge.ts";
import { useSpecs } from "../specs-run.ts";
import { actions, currentCell, derived, useApp } from "../store.ts";
import { toCircuit } from "./circuit.ts";
import { clearHighlight, highlightNetAndDevice } from "./crossprobe.ts";
import { cellPorts } from "./symbols.ts";
import type { CellView } from "./types.ts";

export type LayoutTool = "select" | "move" | "route" | "ruler" | "rect";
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
  error: string | null;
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
    set({ tool });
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
    const next = moveLayoutInstance(layout, instId, dx, dy);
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
    const next = rotateLayoutInstance(layout, target);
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
    const next = flipLayoutInstance(layout, target, axis);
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
      next = addRouteSegment(next, seg);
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
    const layout = currentLayout();
    if (!layout) return;
    const x1 = Math.round(Math.min(box.x1, box.x2) / 5) * 5, x2 = Math.round(Math.max(box.x1, box.x2) / 5) * 5;
    const y1 = Math.round(Math.min(box.y1, box.y2) / 5) * 5, y2 = Math.round(Math.max(box.y1, box.y2) / 5) * 5;
    if (x2 <= x1 || y2 <= y1) return;
    const rect: LayoutRect = { id: newShapeId("u"), layer, x1, y1, x2, y2, role: "user", ...(net ? { net } : {}) };
    putLayout({ ...layout, shapes: [...layout.shapes, rect] });
    set({ selected: [rect.id], lvs: null });
    if (get().liveDrc) layoutActions.runDrcNow({ x1, y1, x2, y2 });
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
    return layout ? exportGds(layout) : null;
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

// Layout workspace state: one LayoutCell per schematic cell, the drawing tool, DRC / LVS /
// PEX results and the net / device cross-probed with the schematic. Kept apart from the
// document store: layouts are generated from (and checked against) the schematic.

import { create } from "zustand";
import { computeFlightlines, extractLayout, exportGds, generateLayoutFromCell, LAYERS, newShapeId, runDrc, runLvs, type Box, type DrcViolation, type Extraction, type Flightline, type GenerateOptions, type LayerName, type LayoutCell, type LayoutRect, type LvsReport } from "../../../core/layout.ts";
import { comparePrePost, extractParasiticSubckt, parsePexStats, type PexResult, type PexStats, type PrePostComparison } from "../../../core/pex.ts";
import { backend } from "../bridge.ts";
import { useSpecs } from "../specs-run.ts";
import { actions, currentCell, derived, useApp } from "../store.ts";
import { toCircuit } from "./circuit.ts";
import { cellPorts } from "./symbols.ts";
import type { CellView } from "./types.ts";

export type LayoutTool = "select" | "rect" | "route" | "measure";
export type LayoutDrawer = "drc" | "lvs" | "pex" | "export";

export interface LayoutGenOptions {
  addDummies: boolean;
  matchPairs: false | "common-centroid" | "interdigitated";
  guardRings: boolean;
  route: boolean;
}

export interface LayoutState {
  /** Layout of each schematic cell, by cell id. */
  layouts: Record<string, LayoutCell>;
  /** Undo history of manual edits, per cell. */
  past: Record<string, LayoutCell[]>;
  activeLayer: LayerName;
  visible: Record<LayerName, boolean>;
  tool: LayoutTool;
  /** Selected shape ids. */
  selected: string[];
  drc: DrcViolation[];
  drcAt: string | null;
  liveDrc: boolean;
  lvs: LvsReport | null;
  /** Cross-probe: highlighted net / device, shared with the schematic selection. */
  highlightedNet: string | null;
  highlightedDevice: string | null;
  showFlightlines: boolean;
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
  activeLayer: "MET1",
  visible: allVisible,
  tool: "select",
  selected: [],
  drc: [],
  drcAt: null,
  liveDrc: true,
  lvs: null,
  highlightedNet: null,
  highlightedDevice: null,
  showFlightlines: true,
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

// Extraction and flightlines are cached on the layout object.
let exCache: { layout: LayoutCell; ex: Extraction; fl: Flightline[] } | null = null;
export function layoutExtraction(layout: LayoutCell): { ex: Extraction; flightlines: Flightline[] } {
  if (!exCache || exCache.layout !== layout) {
    const ex = extractLayout(layout);
    exCache = { layout, ex, fl: computeFlightlines(layout, ex) };
  }
  return { ex: exCache.ex, flightlines: exCache.fl };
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
  set({
    layouts: { ...s.layouts, [id]: layout },
    past: record && prev ? { ...s.past, [id]: [...(s.past[id] ?? []).slice(-49), prev] } : s.past,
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
  return { x1: Math.min(...shapes.map((s) => s.x1)), y1: Math.min(...shapes.map((s) => s.y1)), x2: Math.max(...shapes.map((s) => s.x2)), y2: Math.max(...shapes.map((s) => s.y2)) };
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
      set({ selected: [], lvs: null, pex: null, error: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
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
  toggleFlightlines() {
    set({ showFlightlines: !get().showFlightlines });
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

  /** Draws a rectangle on the active layer (manual layout editing). */
  addRect(box: Box, layer: LayerName = get().activeLayer, net?: string) {
    const layout = currentLayout();
    if (!layout) return;
    const x1 = Math.round(Math.min(box.x1, box.x2) / 5) * 5, x2 = Math.round(Math.max(box.x1, box.x2) / 5) * 5;
    const y1 = Math.round(Math.min(box.y1, box.y2) / 5) * 5, y2 = Math.round(Math.max(box.y1, box.y2) / 5) * 5;
    if (x2 <= x1 || y2 <= y1) return;
    const rect: LayoutRect = { id: newShapeId("u"), layer, x1, y1, x2, y2, role: "user", ...(net ? { net } : {}) };
    putLayout({ ...layout, shapes: [...layout.shapes, rect] });
    set({ selected: [rect.id] });
    if (get().liveDrc) layoutActions.runDrcNow({ x1, y1, x2, y2 });
  },

  /** A wire of the active layer's minimum width from a to b (horizontal or vertical). */
  addWire(a: { x: number; y: number }, b: { x: number; y: number }) {
    const layout = currentLayout();
    if (!layout) return;
    const layer = get().activeLayer;
    const w = layout.rules.minWidth[layer] ?? 3 * layout.lambda;
    const horizontal = Math.abs(b.x - a.x) >= Math.abs(b.y - a.y);
    const box: Box = horizontal ? { x1: a.x, y1: a.y - w / 2, x2: b.x, y2: a.y + w / 2 } : { x1: a.x - w / 2, y1: a.y, x2: a.x + w / 2, y2: b.y };
    if (horizontal ? box.x1 === box.x2 : box.y1 === box.y2) return;
    // the wire carries the net it starts on
    const { ex } = layoutExtraction(layout);
    const start = ex.pieces.find((p) => p.layer === layer && a.x >= p.box.x1 && a.x <= p.box.x2 && a.y >= p.box.y1 && a.y <= p.box.y2);
    layoutActions.addRect(box, layer, start && !/^net\d+$/.test(start.net) ? start.net : undefined);
  },

  deleteSelected() {
    const layout = currentLayout();
    const sel = get().selected;
    if (!layout || !sel.length) return;
    const region = boxOf(sel, layout);
    putLayout({ ...layout, shapes: layout.shapes.filter((s) => !sel.includes(s.id)) });
    set({ selected: [] });
    if (get().liveDrc && region) layoutActions.runDrcNow(region);
  },

  undo() {
    const id = useApp.getState().cellId;
    const s = get();
    const stack = s.past[id] ?? [];
    if (!stack.length) return;
    set({ layouts: { ...s.layouts, [id]: stack[stack.length - 1] }, past: { ...s.past, [id]: stack.slice(0, -1) }, selected: [] });
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  /** Select shapes, and cross-probe their net / device to the schematic. */
  select(ids: string[]) {
    set({ selected: ids });
    const layout = currentLayout();
    const shape = layout?.shapes.find((s) => s.id === ids[0]);
    if (!layout || !shape) {
      set({ highlightedNet: null, highlightedDevice: null });
      return;
    }
    const { ex } = layoutExtraction(layout);
    const net = ex.netOfShape.get(shape.id) ?? shape.net ?? null;
    layoutActions.probe(net && !/^net\d+$/.test(net) ? net : shape.net ?? null, shape.device ?? null);
  },

  /** Highlight a net and/or device here and select the matching part in the schematic. */
  probe(net: string | null, device: string | null) {
    set({ highlightedNet: net, highlightedDevice: device });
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
    if (part && part.name !== get().highlightedDevice) set({ highlightedDevice: part.name });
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

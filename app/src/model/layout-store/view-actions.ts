// View actions: the generator's settings and Generate, tools and drafts, layer visibility, panels
// and zoom, undo and redo, selection and cross-probing, and the layer palette.
// Composed into `layoutActions` in model/layout-store.ts; import them from there, never from this file.

import { LAYERS, type Box, type LayerName, type LayoutCell } from "../../../../core/layout.ts";
import { redoLayoutHistory, undoLayoutHistory } from "../layout-history.ts";
import { actions, currentCell, useApp } from "../../store.ts";
import { clearHighlight, highlightNetAndDevice } from "../crossprobe.ts";
import { type LayerPreset, type LayoutDrawer, type LayoutGenOptions, type LayoutPt, type LayoutTool, get, set } from "./state.ts";
import { currentLayout } from "./project-sync.ts";
import { layoutExtraction } from "./worker-sync.ts";
import { fail, fetchPcellsFor, generateFor, putLayout, schematicCircuit } from "./helpers.ts";
import { layoutActions } from "../layout-store.ts";

export const viewActions = {
  setGen(patch: Partial<LayoutGenOptions>) {
    set({ gen: { ...get().gen, ...patch } });
  },

  /** Generates the layout of the open schematic cell from its devices and nets. */
  generateFromSchematic(pcellsFetched = false): void | Promise<void> {
    try {
      const { cell } = schematicCircuit();
      // The foundry PCells its devices name, from the backend first (the generator cannot run Python
      // here); asked again on each Generate, once.
      const fetching = pcellsFetched ? null : fetchPcellsFor(cell);
      // Only for the cell it was asked for: another opened meanwhile is left alone.
      if (fetching) return fetching.then(() => (useApp.getState().cellId === cell.id ? viewActions.generateFromSchematic(true) : undefined));
      // The generator always brings the supply and ground nets the devices use out as pins.
      const layout = generateFor(cell);
      const blocks = layout.refs?.length ?? 0;
      if (!layout.devices.length && !blocks) throw new Error("This schematic has no PDK devices to lay out (ideal sources and behavioural parts have no layout). Place PDK transistors, resistors or blocks made of them.");
      putLayout(layout);
      set({ selected: [], selectedInstance: null, selectedRef: null, lvs: null, pex: null, error: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
      layoutActions.runDrcNow();
      actions.toast(`Generated ${layout.devices.length} device${layout.devices.length === 1 ? "" : "s"}${blocks ? ` and ${blocks} placed block${blocks > 1 ? "s" : ""}` : ""} (${layout.shapes.length} shapes).`);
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
  /** Shows one layer alone (it becomes the drawing layer too). */
  showOnlyLayer(layer: LayerName) {
    set({ visible: { ...(Object.fromEntries(LAYERS.map((l) => [l.name, false])) as Record<LayerName, boolean>), [layer]: true } });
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
  setConsoleOpen(open: boolean) {
    set({ consoleOpen: open });
  },
  setLeftOpen(open: boolean) {
    set({ leftOpen: open });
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

  undo() {
    const id = useApp.getState().cellId;
    const s = get();
    const step = undoLayoutHistory(s, id, s.layouts[id]);
    if (!step) return;
    const prev = step.layout;
    set({
      layouts: { ...s.layouts, [id]: prev },
      ...step.history,
      selected: [],
      lvs: null,
    });
    actions.setCellLayout(id, prev);
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  redo() {
    const id = useApp.getState().cellId;
    const s = get();
    const step = redoLayoutHistory(s, id, s.layouts[id]);
    if (!step) return;
    const next = step.layout;
    set({
      layouts: { ...s.layouts, [id]: next },
      ...step.history,
      selected: [],
      lvs: null,
    });
    actions.setCellLayout(id, next);
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  /** Select shapes (and optional device instance), and cross-probe their net / device to the schematic. */
  select(ids: string[], instanceId?: string | null) {
    const layout = currentLayout();
    const shape = layout?.shapes.find((s) => s.id === ids[0]);
    const inst = instanceId !== undefined
      ? instanceId
      : shape?.device ?? (shape && layout ? layout.devices.find((d) => shape.x1 >= d.bbox.x1 && shape.x2 <= d.bbox.x2 && shape.y1 >= d.bbox.y1 && shape.y2 <= d.bbox.y2)?.id ?? null : null);
    set({ selected: ids, selectedInstance: inst, selectedRef: null });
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

  /** Puts an imported layout (core/gds-import.ts) in place of the open cell's, as one undoable step, and checks it. */
  importLayout(layout: LayoutCell) {
    putLayout(layout);
    set({ selected: [], selectedInstance: null, selectedRef: null, lvs: null, pex: null, error: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
    layoutActions.runDrcNow();
  },

  clearError() {
    set({ error: null });
  },

  // ---------- layer palette ----------

  /** Makes a layer's shapes pickable by clicks and area selects (or not: a locked layer is still drawn). */
  setLayerSelectable(layer: LayerName, on: boolean) {
    set({ selectable: { ...get().selectable, [layer]: on } });
  },

  /**
   * Shows a set of layers: every layer, the device layers (wells to contacts and metal 1), the
   * lower routing metals and their vias, or the top metals. `present` limits it to the layers
   * the PDK package has.
   */
  applyLayerPreset(preset: LayerPreset, present?: LayerName[]) {
    const has = (l: LayerName) => !present || present.includes(l);
    const devices = new Set<string>(["NWELL", "DIFF", "POLY", "NIMP", "PIMP", "CONT", "MET1", "RES", "DIODE", "BJT", "MIM", "GUARD"]);
    const routing = new Set<string>(["MET1", "VIA1", "MET2", "VIA2", "MET3"]);
    const top = new Set<string>(["MET4", "VIA4", "MET5", "TOPVIA1", "TOPMETAL1", "TOPVIA2", "TOPMETAL2", "VIA3", "MIM"]);
    const on = (l: LayerName) => (preset === "all" ? l !== "BOUNDARY" : preset === "devices" ? devices.has(l) : preset === "routing" ? routing.has(l) : top.has(l)) && has(l);
    const visible = Object.fromEntries(LAYERS.map((l) => [l.name, on(l.name)])) as Record<LayerName, boolean>;
    const metals = (["MET1", "MET2", "MET3", "MET4", "MET5", "TOPMETAL1", "TOPMETAL2"] as LayerName[]).filter((l) => visible[l]);
    const active = visible[get().activeLayer] ? get().activeLayer : metals[0] ?? get().activeLayer;
    set({ visible, activeLayer: active });
  },

  setUsedOnly(on: boolean) {
    set({ usedOnly: on });
  },
};

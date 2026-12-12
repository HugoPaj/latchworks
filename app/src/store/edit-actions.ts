// Editing actions: every document change (undoable, through `editProject` / `edit`), undo and
// redo, selection and clipboard, cells and hierarchy, project settings, and view requests.
// Composed into `actions` in store.ts; import them from there, never from this file.

import type { LayoutCell } from "../../../core/layout.ts";
import * as ops from "../../../core/model/edit.ts";
import { alignParts, createBlockFromSelection, distributeParts, replacePart, type AlignEdge, type ReplaceTarget } from "../../../core/model/edit-arrange.ts";
import { emptyCell } from "../../../core/tcl-magic.ts";
import { freeViewId, starterSpice, starterVerilog } from "../../../core/model/cell-views.ts";
import { cellPorts } from "../../../core/model/symbols.ts";
import { choiceOf, type ViewChoice, type ViewConfig } from "../../../core/model/view-config.ts";
import { defaultSim, uid, type Cell, type CellView, type CustomSymbol, type ExternalSubckt, type Part, type Project } from "../../../core/model/types.ts";
import { get, openWaveKey, set, type State, type Tool } from "./state.ts";
import { tracesOnSwitch, waveViewKey } from "../model/wave-view-store.ts";
import { currentCell, derived } from "./derived.ts";
import { afterChange, designChanged, runtime, scheduleSave } from "./persistence.ts";
import { actions } from "../store.ts";
import { pasteOffset, transformClip } from "../canvas/schematic-paste.ts";
import { hierarchicalNetName, requestPlotSignal } from "../model/crossprobe.ts";
import { withEvaluatedLiterals } from "../../../core/model/expr-literals.ts";

/** The traces to show on opening `cellId`: what it (and its testbench) showed last (model/wave-view-store.ts). */
function tracesFor(s: State, cellId: string): string[] {
  const cell = s.project?.cells.find((c) => c.id === cellId);
  return cell ? tracesOnSwitch(openWaveKey(s), waveViewKey(cell), s.traces) : s.traces;
}

export const editActions = {
  /** Replace the whole project (undoable). `merge` coalesces rapid edits of the same kind. */
  editProject(fn: (p: Project) => Project, merge?: string) {
    const s = get();
    if (!s.project) return;
    // A changed variable or expression updates the number stored beside each expression, so
    // everything reading the stored sizes sees what the netlist simulates (core/model/expr-literals.ts).
    const next = withEvaluatedLiterals(fn(s.project));
    if (next === s.project) return;
    const now = Date.now();
    const coalesce = merge && s.lastMerge?.key === merge && now - s.lastMerge.at < 1500;
    if (runtime.shared) {
      set({ lastMerge: merge ? { key: merge, at: now } : null });
      return runtime.shared.apply(s.project, next, !!coalesce);
    }
    set({
      project: next,
      past: coalesce ? s.past : [...s.past.slice(-199), s.project],
      future: [],
      lastMerge: merge ? { key: merge, at: now } : null,
      sim: s.sim.status === "idle" || !designChanged(s.project, next) ? s.sim : { ...s.sim, stale: true },
    });
    afterChange(designChanged(s.project, next));
  },

  edit(fn: (c: Cell) => Cell, merge?: string) {
    const id = get().cellId;
    actions.editProject((p) => {
      const cell = p.cells.find((c) => c.id === id);
      if (!cell) return p;
      const next = fn(cell);
      return next === cell ? p : { ...p, cells: p.cells.map((c) => (c.id === id ? next : c)) };
    }, merge);
  },

  /** Persists a cell's layout on the project without pushing onto the schematic undo stack. */
  setCellLayout(cellId: string, layout: LayoutCell | undefined) {
    const s = get();
    if (!s.project) return;
    const cell = s.project.cells.find((c) => c.id === cellId);
    if (!cell || cell.layout === layout) return;
    const next: Project = {
      ...s.project,
      cells: s.project.cells.map((c) => {
        if (c.id !== cellId) return c;
        if (layout) return { ...c, layout };
        const { layout: _l, ...rest } = c;
        return rest;
      }),
    };
    if (runtime.shared) {
      runtime.shared.apply(s.project, next, false, false);
    } else {
      set({ project: next });
      afterChange(false);
    }
  },

  undo() {
    if (runtime.shared) return runtime.shared.undo();
    const s = get();
    const prev = s.past[s.past.length - 1];
    if (!prev || !s.project) return;
    const keepLayouts = {
      ...prev,
      cells: prev.cells.map((c) => {
        const cur = s.project!.cells.find((x) => x.id === c.id);
        if (!cur || cur.layout === c.layout) return c;
        if (cur.layout) return { ...c, layout: cur.layout };
        const { layout: _l, ...rest } = c;
        return rest;
      }),
    };
    set({ project: keepLayouts, past: s.past.slice(0, -1), future: [s.project, ...s.future], lastMerge: null, selection: { parts: [], wires: [] }, sim: { ...s.sim, stale: s.sim.status !== "idle" } });
    if (!keepLayouts.cells.some((c) => c.id === s.cellId)) set({ cellId: keepLayouts.cells[0].id });
    scheduleSave();
  },

  redo() {
    if (runtime.shared) return runtime.shared.redo();
    const s = get();
    const next = s.future[0];
    if (!next || !s.project) return;
    const keepLayouts = {
      ...next,
      cells: next.cells.map((c) => {
        const cur = s.project!.cells.find((x) => x.id === c.id);
        if (!cur || cur.layout === c.layout) return c;
        if (cur.layout) return { ...c, layout: cur.layout };
        const { layout: _l, ...rest } = c;
        return rest;
      }),
    };
    set({ project: keepLayouts, past: [...s.past, s.project], future: s.future.slice(1), lastMerge: null, selection: { parts: [], wires: [] }, sim: { ...s.sim, stale: s.sim.status !== "idle" } });
    if (!keepLayouts.cells.some((c) => c.id === s.cellId)) set({ cellId: keepLayouts.cells[0].id });
    scheduleSave();
  },

  select(parts: string[], wires: string[] = []) {
    set({ selection: { parts, wires } });
  },

  setTool(tool: Tool) {
    set({ tool });
  },

  /** Adds a part (one undo step). A two-pin part dropped on a straight wire goes in series with it (`splitWireUnderPart`). */
  place(proto: Omit<Part, "id" | "name"> & { name?: string }) {
    let placed: Part | null = null;
    const env = derived()?.env;
    actions.edit((c) => {
      const r = ops.addPart(c, proto);
      placed = r.part;
      return env ? ops.splitWireUnderPart(r.cell, env, r.part).cell : r.cell;
    });
    if (placed) set({ selection: { parts: [(placed as Part).id], wires: [] } });
  },

  deleteSelection() {
    const { parts, wires } = get().selection;
    if (!parts.length && !wires.length) return;
    actions.edit((c) => ops.removeSelection(c, parts, wires));
    set({ selection: { parts: [], wires: [] } });
  },

  transform(op: "rotate" | "flip") {
    const { parts } = get().selection;
    const env = derived()?.env;
    if (parts.length) actions.edit((c) => ops.transformSelection(c, parts, op, env));
  },

  copy() {
    const cell = currentCell();
    const { parts, wires } = get().selection;
    if (cell && (parts.length || wires.length)) set({ clip: ops.copySelection(cell, parts, wires) });
  },

  /** Copies the selection to the clipboard and deletes it: one undo step (Ctrl+X). */
  cut() {
    const cell = currentCell();
    const { parts, wires } = get().selection;
    if (!cell || (!parts.length && !wires.length)) return;
    set({ clip: ops.copySelection(cell, parts, wires) });
    actions.edit((c) => ops.removeSelection(c, parts, wires));
    set({ selection: { parts: [], wires: [] } });
  },

  /** Swaps a part for another that connects at the same points (core/model/edit-arrange.ts). */
  replacePart(partId: string, target: ReplaceTarget) {
    const d = derived();
    if (!d) return;
    try {
      actions.edit((c) => replacePart(c, d.env, partId, target));
      set({ selection: { parts: [partId], wires: [] } });
    } catch (e) {
      actions.toast((e as Error).message);
    }
  },

  /** Lines the selected parts up on an edge or centre line (one undo step). */
  alignSelection(edge: AlignEdge) {
    const d = derived();
    const { parts } = get().selection;
    if (d && parts.length > 1) actions.edit((c) => alignParts(c, d.env, parts, edge));
  },

  /** Spaces three or more selected parts evenly (one undo step). */
  distributeSelection(axis: "x" | "y") {
    const d = derived();
    const { parts } = get().selection;
    if (d && parts.length > 2) actions.edit((c) => distributeParts(c, d.env, parts, axis));
  },

  /**
   * Makes a new schematic of the selection and puts a block of it in its place, wired to the same
   * nets (one undo step). Gives the new cell's id, or why it could not.
   */
  createBlockFromSelection(name: string): { cellId: string } | { error: string } {
    const s = get();
    const d = derived(s);
    if (!d || !s.project) return { error: "Open a schematic first." };
    try {
      const r = createBlockFromSelection(s.project, d.env, s.cellId, s.selection.parts, s.selection.wires, name);
      actions.editProject(() => r.project);
      set({ selection: { parts: [r.instanceId], wires: [] } });
      actions.toast(`Made block "${name.trim()}" with ${r.ports.length} port${r.ports.length === 1 ? "" : "s"}. Double-click it to open it.`);
      return { cellId: r.cellId };
    } catch (e) {
      return { error: (e as Error).message };
    }
  },

  paste(dx = 20, dy = 20) {
    const clip = get().clip;
    if (!clip) return;
    let sel = { parts: [] as string[], wires: [] as string[] };
    actions.edit((c) => {
      const r = ops.paste(c, clip, dx, dy);
      sel = { parts: r.parts, wires: r.wires };
      return r.cell;
    });
    set({ selection: sel });
  },

  /** Ctrl+V on the sheet: the clipboard floats under the pointer until a click drops it (`pasteAt`). */
  startPaste() {
    if (!get().clip) return;
    set({ tool: { type: "paste" } });
  },

  /** Drops the clipboard with its middle on the grid point nearest (x, y): one undo step. */
  pasteAt(x: number, y: number) {
    const clip = get().clip;
    if (!clip) return;
    const { dx, dy } = pasteOffset(clip, { x, y });
    actions.paste(dx, dy);
  },

  /** Turns or mirrors what is on the clipboard (R / M while pasting). */
  transformClip(op: "rotate" | "flip") {
    const clip = get().clip;
    if (clip) set({ clip: transformClip(clip, op) });
  },

  /** Copies the selection beside itself; the clipboard keeps what was copied (Ctrl+D). */
  duplicate() {
    const dx = 20, dy = 20;
    const cell = currentCell();
    const { parts, wires } = get().selection;
    if (!cell || (!parts.length && !wires.length)) return;
    const clip = ops.copySelection(cell, parts, wires);
    let sel = { parts: [] as string[], wires: [] as string[] };
    actions.edit((c) => {
      const r = ops.paste(c, clip, dx, dy);
      sel = { parts: r.parts, wires: r.wires };
      return r.cell;
    });
    set({ selection: sel });
  },

  selectAll() {
    const cell = currentCell();
    if (cell) set({ selection: { parts: cell.parts.map((p) => p.id), wires: cell.wires.map((w) => w.id) } });
  },

  // ----- cells -----

  openCell(id: string) {
    if (get().project?.cells.some((c) => c.id === id)) {
      set((s) => ({ cellId: id, traces: tracesFor(s, id), hierarchyStack: [], selection: { parts: [], wires: [] }, tool: { type: "select" }, viewRequest: { n: s.viewRequest.n + 1 } }));
    }
  },

  descendBlock(targetCellId: string, instanceName: string) {
    const s = get();
    if (!s.project?.cells.some((c) => c.id === targetCellId)) return;
    set({
      cellId: targetCellId,
      traces: tracesFor(s, targetCellId),
      hierarchyStack: [...s.hierarchyStack, { cellId: s.cellId, instanceName }],
      selection: { parts: [], wires: [] },
      tool: s.tool.type === "probe" ? s.tool : { type: "select" },
      viewRequest: { n: s.viewRequest.n + 1 },
    });
  },

  ascendHierarchy(toDepth?: number) {
    const s = get();
    if (s.hierarchyStack.length === 0) return;
    const idx = toDepth === undefined ? s.hierarchyStack.length - 1 : Math.max(0, Math.min(s.hierarchyStack.length - 1, toDepth));
    const target = s.hierarchyStack[idx];
    set({
      cellId: target.cellId,
      traces: tracesFor(s, target.cellId),
      hierarchyStack: s.hierarchyStack.slice(0, idx),
      selection: { parts: [], wires: [] },
      viewRequest: { n: s.viewRequest.n + 1 },
    });
  },

  setProjectParams(params: Record<string, string>) {
    const clean = Object.fromEntries(Object.entries(params).filter(([k]) => k.trim()));
    actions.editProject((p) => ({ ...p, params: Object.keys(clean).length ? clean : undefined }), "project-params");
  },

  setCellParams(params: Record<string, string>) {
    const clean = Object.fromEntries(Object.entries(params).filter(([k]) => k.trim()));
    actions.edit((c) => ({ ...c, params: Object.keys(clean).length ? clean : undefined }), "cell-params");
  },

  setCellSymbol(symbol: CustomSymbol | undefined) {
    actions.edit((c) => ({ ...c, symbol }), "cell-symbol");
  },

  setCellViews(views: CellView[]) {
    actions.edit((c) => ({ ...c, views: views.length ? views : undefined }), "cell-views");
  },

  /** Adds or replaces (by id) one view of the open cell. */
  saveCellView(view: CellView) {
    actions.edit((c) => {
      const list = c.views ?? [];
      return { ...c, views: list.some((v) => v.id === view.id) ? list.map((v) => (v.id === view.id ? view : v)) : [...list, view] };
    }, `cell-view:${view.id}`);
  },

  /** Removes one view of the open cell; blocks set to it go back to the cell's default, and view configurations that chose it forget it. */
  removeCellView(viewId: string) {
    const id = get().cellId;
    let nextEditorView: string | null = null;
    actions.editProject((p) => {
      const target = p.cells.find((c) => c.id === id);
      const removed = target?.views?.find((v) => v.id === viewId);
      const remaining = (target?.views ?? []).filter((v) => v.id !== viewId);
      nextEditorView = remaining[0]?.id ?? null;
      // Match the view's own id, its named choice (e.g. "extracted-builtin" for "extracted"), and
      // legacy "behavioral" when the last behavioural view on this cell is removed.
      const dropChoices = new Set<string>([viewId]);
      if (removed) dropChoices.add(choiceOf(removed));
      if (removed?.kind === "behavioral" && !remaining.some((v) => v.kind === "behavioral")) dropChoices.add("behavioral");
      const cleanCfg = (cell: Cell, cfg: ViewConfig | undefined): ViewConfig | undefined => {
        if (!cfg) return undefined;
        let changed = false;
        const kept: ViewConfig = {};
        for (const [k, v] of Object.entries(cfg)) {
          const targetsRemoved =
            k === `cell:${id}` ||
            (k.startsWith("inst:") && cell.parts.some((q) => q.kind === "block" && q.cell === id && q.name === k.slice(5)));
          if (targetsRemoved && dropChoices.has(v)) changed = true;
          else kept[k] = v;
        }
        return changed ? (Object.keys(kept).length ? kept : undefined) : cfg;
      };
      return {
        ...p,
        cells: p.cells.map((c) => {
          let next = c;
          if (c.id === id) {
            next = { ...c, views: remaining.length ? remaining : undefined };
          }
          if (next.parts.some((q) => q.kind === "block" && q.cell === id && q.view === viewId)) {
            next = { ...next, parts: next.parts.map((q) => (q.kind === "block" && q.cell === id && q.view === viewId ? (({ view: _v, ...rest }) => rest)(q) : q)) };
          }
          const cleaned = cleanCfg(next, next.viewConfig);
          if (cleaned !== next.viewConfig) next = withViewConfig(next, cleaned);
          if (next.testbenches?.length) {
            let tbChanged = false;
            const tbs = next.testbenches.map((tb) => {
              const ctb = cleanCfg(next, tb.viewConfig);
              if (ctb === tb.viewConfig) return tb;
              tbChanged = true;
              const { viewConfig: _old, ...rest } = tb;
              return ctb ? { ...rest, viewConfig: ctb } : rest;
            });
            if (tbChanged) next = { ...next, testbenches: tbs };
          }
          return next;
        }),
      };
    });
    if (get().viewEditor === viewId) set({ viewEditor: nextEditorView });
  },

  /** Opens a cell's view in the view editor (opening the cell first). */
  openCellView(cellId: string, viewId: string) {
    if (get().cellId !== cellId) actions.openCell(cellId);
    set({ viewEditor: viewId, modal: "cell-view" });
  },

  /** Adds a behavioural or SPICE view to the open cell with its ports filled in, and opens it in the view editor. */
  addCellView(kind: "behavioral" | "spice"): string | null {
    const cell = currentCell();
    if (!cell) return null;
    const ports = cellPorts(cell);
    const id = freeViewId(cell, kind === "behavioral" ? "behavioral" : "spice");
    const view: CellView = kind === "behavioral" ? { id, name: id === "behavioral" ? "Behavioural" : id, kind, code: starterVerilog(cell.name, ports) } : { id, name: id === "spice" ? "SPICE" : id, kind, code: starterSpice(cell.name, ports) };
    actions.saveCellView(view);
    set({ viewEditor: id, modal: "cell-view" });
    return id;
  },

  /** The open cell's (active testbench's) view configuration; an empty one is removed. */
  setViewConfig(config: ViewConfig | undefined) {
    actions.edit((c) => withViewConfig(c, config));
  },

  /** Sets (or clears, with null) one entry of the open cell's view configuration. */
  setViewChoice(key: string, choice: ViewChoice | null) {
    const cell = currentCell();
    if (!cell) return;
    const next: ViewConfig = { ...(cell.viewConfig ?? {}) };
    if (choice) next[key] = choice;
    else delete next[key];
    actions.setViewConfig(next);
  },

  importLibraries(libs: ExternalSubckt[]) {
    if (!libs.length) return;
    actions.editProject((p) => {
      const existing = p.libraries ?? [];
      const byName = new Map(existing.map((l) => [l.name.toLowerCase(), l]));
      for (const lib of libs) byName.set(lib.name.toLowerCase(), lib);
      return { ...p, libraries: [...byName.values()] };
    });
    actions.toast(`Imported ${libs.length} SPICE subcircuit${libs.length === 1 ? "" : "s"}.`);
  },

  importCells(cells: Cell[]) {
    if (!cells.length) return;
    let firstId = "";
    actions.editProject((p) => {
      const taken = new Set(p.cells.map((c) => c.name.toLowerCase()));
      const added: Cell[] = [];
      for (const c of cells) {
        let name = c.name;
        if (taken.has(name.toLowerCase())) {
          let k = 2;
          while (taken.has(`${name}_${k}`.toLowerCase())) k++;
          name = `${name}_${k}`;
        }
        taken.add(name.toLowerCase());
        added.push({ ...c, name });
      }
      firstId = added[added.length - 1]?.id ?? "";
      return { ...p, cells: [...p.cells, ...added] };
    });
    if (firstId) actions.openCell(firstId);
    actions.toast(`Imported ${cells.length} schematic${cells.length === 1 ? "" : "s"} from Xschem.`);
  },

  /** Probes a net in the current view; when descended into a block, saves & toggles the hierarchical net v(x1.net). */
  probeNet(netName: string) {
    if (!netName || netName === "0") return;
    const vec = registerHierProbe(netName);
    actions.toggleTrace(vec ?? netName);
  },

  /**
   * Plots a net (Alt+click in the schematic, Alt/Shift+click in the layout) without taking it
   * off when it is already shown; inside a descended block it plots the hierarchical net.
   */
  plotNet(netName: string) {
    if (!netName || netName === "0") return;
    const vec = registerHierProbe(netName);
    requestPlotSignal(vec ?? `v(${hierarchicalNetName([], netName)})`);
  },

  /**
   * Adds a cell and opens it: a blank schematic, or a cell that starts from another view (an
   * empty layout, a Verilog model or a SPICE .subckt), opened where that view is edited.
   */
  addCell(name: string, start: CellStart = "schematic") {
    const clean = name.trim().replace(/[^A-Za-z0-9_-]+/g, "_");
    const project = get().project;
    if (!project || !clean) return;
    if (project.cells.some((c) => c.name.toLowerCase() === clean.toLowerCase())) throw new Error(`There is already a cell called "${clean}".`);
    let cell: Cell = { id: uid("c"), name: clean, parts: [], wires: [], sim: defaultSim() };
    if (start === "layout") {
      const pdk = derived()?.env.pdk;
      if (!pdk) throw new Error("Open a project with a PDK first, then add a layout cell.");
      cell = { ...cell, layout: emptyCell(clean, pdk) };
    } else if (start === "behavioral") {
      cell = { ...cell, views: [{ id: "behavioral", name: "Behavioural", kind: "behavioral", code: starterVerilog(clean, []) }] };
    } else if (start === "spice") {
      cell = { ...cell, views: [{ id: "spice", name: "SPICE", kind: "spice", code: starterSpice(clean, []) }] };
    }
    actions.editProject((p) => ({ ...p, cells: [...p.cells, cell] }));
    actions.openCell(cell.id);
    if (start === "layout") actions.setWorkspace("layout");
    else if (start !== "schematic") actions.openCellView(cell.id, cell.views![0].id);
  },

  renameCell(id: string, name: string) {
    const clean = name.trim().replace(/[^A-Za-z0-9_-]+/g, "_");
    if (clean) actions.editProject((p) => ({ ...p, cells: p.cells.map((c) => (c.id === id ? { ...c, name: clean } : c)) }));
  },

  /** Copies a schematic (with its symbol, testbenches, layout and constraints) under a new name, and opens it. */
  duplicateCell(id: string, name: string) {
    const clean = name.trim().replace(/[^A-Za-z0-9_-]+/g, "_");
    const project = get().project;
    const src = project?.cells.find((c) => c.id === id);
    if (!project || !src || !clean) return;
    if (project.cells.some((c) => c.name.toLowerCase() === clean.toLowerCase())) throw new Error(`There is already a cell called "${clean}".`);
    const copy: Cell = { ...structuredClone(src), id: uid("c"), name: clean };
    if (copy.layout) copy.layout = { ...copy.layout, name: clean };
    actions.editProject((p) => ({ ...p, cells: [...p.cells, copy] }));
    actions.openCell(copy.id);
  },

  deleteCell(id: string) {
    const project = get().project;
    if (!project || project.cells.length < 2) return;
    const used = project.cells.find((c) => c.id !== id && c.parts.some((p) => p.cell === id));
    if (used) return actions.toast(`"${used.name}" uses this cell as a block. Remove it there first.`);
    actions.editProject((p) => ({ ...p, cells: p.cells.filter((c) => c.id !== id) }));
    if (get().cellId === id) actions.openCell(get().project!.cells[0].id);
  },

  setCorner(corner: string) {
    actions.editProject((p) => ({ ...p, corner }));
  },

  /** What is written beside the devices after an operating-point run. A view choice kept with the project: results stay current. */
  setAnnotate(annotate: NonNullable<Project["annotate"]>) {
    const sim = get().sim;
    actions.editProject((p) => ({ ...p, annotate }));
    if (!runtime.shared && get().sim !== sim) set({ sim });
  },

  zoomTo(at?: { x: number; y: number }) {
    set((s) => ({ viewRequest: { n: s.viewRequest.n + 1, at } }));
  },

  zoomBy(factor: number) {
    set((s) => ({ viewRequest: { n: s.viewRequest.n + 1, zoom: factor } }));
  },
};

/**
 * Inside a descended block, registers the net's hierarchical name on the top cell (so the next
 * simulation saves it) and returns its vector `v(x1.net)`; at the top level returns null.
 */
function registerHierProbe(netName: string): string | null {
  const s = get();
  if (s.hierarchyStack.length === 0 && !netName.includes("/")) return null;
  const hierNet = hierarchicalNetName(s.hierarchyStack, netName);
  const rootCellId = s.hierarchyStack[0]?.cellId ?? s.cellId;
  actions.editProject(
    (p) => ({
      ...p,
      cells: p.cells.map((c) => {
        if (c.id !== rootCellId) return c;
        const prev = c.sim.probeNets ?? [];
        if (prev.includes(hierNet)) return c;
        return { ...c, sim: { ...c.sim, probeNets: [...prev, hierNet] } };
      }),
    }),
    "probe-net",
  );
  actions.toast(`Probing hierarchical net ${hierNet.toUpperCase()} (re-simulate top cell if not yet saved).`);
  return `v(${hierNet})`;
}

/** What a new cell starts from. */
export type CellStart = "schematic" | "layout" | "behavioral" | "spice";

/** The cell with `config` as its view configuration; an empty one is left out. */
function withViewConfig(cell: Cell, config: ViewConfig | undefined): Cell {
  const { viewConfig: _old, ...rest } = cell;
  return config && Object.keys(config).length ? { ...rest, viewConfig: config } : rest;
}

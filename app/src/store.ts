// Application state. Every document change goes through `edit`, which records undo history,
// marks results stale and schedules autosave.

import { create } from "zustand";
import type { Pdk } from "../../core/pdk.ts";
import { waveExprDeps } from "../../core/wavemath.ts";
import { backend, CHANGED_ON_DISK, type PdkInfo, type PlotData } from "./bridge.ts";
import { runChecks, type Issue } from "./model/checks.ts";
import { simEngine, simProblems, sourceUnit } from "./model/analyses.ts";
import { fetchColumns, plotKind, resultIds, resultSets, traceVariable, unfetched, type ResultSet } from "./model/results.ts";
import { planRuns, runControl, runPlan, type Plan, type RunControl, type SweepInfo } from "./model/run.ts";
import { connectivity, type Connectivity } from "./model/connectivity.ts";
import * as ops from "./model/edit.ts";
import { friendlyError, type Friendly } from "./model/errors.ts";
import { describeEdit, mergeProjects } from "./collab/agent-link.ts";
import { samePath } from "./collab/paths.ts";
import { fromFiles, toFiles } from "./model/files.ts";
import type { Env } from "./model/symbols.ts";
import { createTemplateCell } from "./model/templates.ts";
import { defaultSim, uid, type Cell, type CellView, type CustomSymbol, type ExternalSubckt, type Part, type Project, type SimSettings } from "./model/types.ts";

export type Tool =
  | { type: "select" }
  | { type: "wire" }
  | { type: "probe" }
  | { type: "place"; proto: Omit<Part, "id" | "x" | "y" | "name"> & { name?: string } };

export interface SimState {
  status: "idle" | "running" | "done" | "error";
  /** Results belong to this cell. */
  cellId: string | null;
  plots: PlotData[];
  error: (Friendly & { log: string }) | null;
  netlist: string;
  log: string;
  seconds: number;
  /** The drawing changed since these results were computed. */
  stale: boolean;
  /** What the runs stepped through, when the results come from a sweep or Monte Carlo. */
  sweep?: SweepInfo | null;
  /** The settings these results were computed with. */
  ran?: SimSettings | null;
  /** While running several runs: how many have finished. */
  progress?: { done: number; total: number } | null;
  /** While running: seconds spent and, for a single run, the analysis being written and how far it has got. */
  live?: { seconds: number; plot: string | null; value: number | null } | null;
  /** While running: the user asked to stop and the simulator is being stopped. */
  stopping?: boolean;
  /** The run was stopped part-way; the plots hold what had been calculated. */
  partial?: boolean;
}

export type Modal =
  | null
  | "shortcuts"
  | "commands"
  | "new-project"
  | "new-cell"
  | "about"
  | "sim-setup"
  | "netlist"
  | "compare"
  | "share"
  | "symbol"
  | "import-xschem"
  | "import-subckt"
  | "gmid"
  | "pdk-tools"
  | "templates"
  | "verification"
  | "tapeout"
  | "agent";

export type WorkspaceId = "schematic" | "layout" | "digital";

export interface HierarchyFrame {
  cellId: string;
  /** Instance name of the descended block (e.g. "X1"). */
  instanceName: string;
}

export type RibbonTab = "draw" | "edit" | "simulate" | "view" | "export" | "help" | "layout" | "verify" | "layout-export" | "flow";

interface State {
  pdks: PdkInfo[];
  bootError: string | null;
  project: Project | null;
  dir: string | null;
  cellId: string;
  /** Ancestor frames when descended into a block instance for hierarchical editing / probing. */
  hierarchyStack: HierarchyFrame[];
  past: Project[];
  future: Project[];
  lastMerge: { key: string; at: number } | null;
  selection: { parts: string[]; wires: string[] };
  tool: Tool;
  clip: ops.Clip | null;
  sim: SimState;
  traces: string[];
  autoRun: boolean;
  theme: "light" | "dark";
  bottomTab: "checks" | "waves" | "op" | "specs";
  bottomOpen: boolean;
  modal: Modal;
  /** The start screen shown over an open project (Home, File > New, Preferences), or null. */
  backstage: BackstagePage | null;
  tutorial: boolean;
  saveState: "saved" | "saving" | "unsaved" | "error";
  toast: string | null;
  /** Bumped to ask the canvas to zoom to fit, to a point, or in/out by a factor; `pan` scrolls a point into view. */
  viewRequest: { n: number; at?: { x: number; y: number }; zoom?: number; pan?: { x: number; y: number } };
  /** Set during a live session, where undo and redo cover only one's own edits. */
  sharedUndo: { undo: boolean; redo: boolean } | null;
  workspace: WorkspaceId;
  ribbonTab: RibbonTab;
  grid: boolean;
  browserOpen: boolean;
}

export type BackstagePage = "start" | "new" | "prefs";

/** A user preference kept in this browser / app profile. */
export function readPref(key: string): string {
  try {
    return localStorage.getItem(`latchworks.pref.${key}`) ?? "";
  } catch {
    return "";
  }
}
export function writePref(key: string, value: string) {
  try {
    if (value) localStorage.setItem(`latchworks.pref.${key}`, value);
    else localStorage.removeItem(`latchworks.pref.${key}`);
  } catch {}
}

const emptySim: SimState = { status: "idle", cellId: null, plots: [], error: null, netlist: "", log: "", seconds: 0, stale: false };

const savedTheme = (): "light" | "dark" => {
  try {
    const t = localStorage.getItem("latchworks.theme");
    if (t === "light" || t === "dark") return t;
  } catch {}
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
};

/** The runs in flight, so that they can be stopped. */
let activeRun: RunControl | null = null;
/** Signals being fetched, so that the same ones are not asked for twice. */
const loading = new Set<string>();

export const useApp = create<State>(() => ({
  pdks: [],
  bootError: null,
  project: null,
  dir: null,
  cellId: "",
  hierarchyStack: [],
  past: [],
  future: [],
  lastMerge: null,
  selection: { parts: [], wires: [] },
  tool: { type: "select" },
  clip: null,
  sim: emptySim,
  traces: [],
  autoRun: readPref("autoRun") === "1",
  theme: savedTheme(),
  bottomTab: "checks",
  bottomOpen: true,
  modal: null,
  backstage: null,
  tutorial: false,
  saveState: "saved",
  toast: null,
  viewRequest: { n: 0 },
  sharedUndo: null,
  workspace: "schematic",
  ribbonTab: "draw",
  grid: true,
  browserOpen: true,
}));

const get = useApp.getState;
const set = useApp.setState;

// ---------- derived data (cached on object identity) ----------

export function pdkOf(project: Project | null, pdks: PdkInfo[] = get().pdks): Pdk | null {
  return pdks.find((p) => p.pdk.id === project?.pdk.id)?.pdk ?? null;
}

export function currentCell(s: State = get()): Cell | null {
  return s.project?.cells.find((c) => c.id === s.cellId) ?? null;
}

let cache: { project: Project; cellId: string; env: Env; conn: Connectivity; issues: Issue[] } | null = null;

export function derived(s: State = get()): { env: Env; cell: Cell; conn: Connectivity; issues: Issue[] } | null {
  const cell = currentCell(s);
  const pdk = pdkOf(s.project, s.pdks);
  if (!s.project || !cell || !pdk) return null;
  if (!cache || cache.project !== s.project || cache.cellId !== s.cellId || cache.env.pdk !== pdk) {
    const env: Env = { pdk, project: s.project };
    const conn = connectivity(cell, env);
    cache = { project: s.project, cellId: s.cellId, env, conn, issues: runChecks(cell, env, conn) };
  }
  return { env: cache.env, cell, conn: cache.conn, issues: cache.issues };
}

// ---------- recent projects ----------

export interface Recent {
  dir: string;
  name: string;
  pdk: string;
  at: number;
}

export function recents(): Recent[] {
  try {
    return JSON.parse(localStorage.getItem("latchworks.recent") ?? "[]");
  } catch {
    return [];
  }
}

/** Drop a project from the recent list (the folder itself is left alone). */
export function forgetRecent(dir: string) {
  try {
    localStorage.setItem("latchworks.recent", JSON.stringify(recents().filter((r) => r.dir !== dir)));
  } catch {}
}

function remember(dir: string, project: Project) {
  const list = [{ dir, name: project.name, pdk: project.pdk.id, at: Date.now() }, ...recents().filter((r) => r.dir !== dir)].slice(0, 8);
  try {
    localStorage.setItem("latchworks.recent", JSON.stringify(list));
  } catch {}
}

// ---------- saving ----------

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let runTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * The project as its folder holds it (last read or written here). Changes other programs make
 * to the folder are merged against it, so neither side's edits are lost.
 */
let onDisk: { dir: string; project: Project } | null = null;

/** The open project's folder as last read or written here (crash recovery keeps it as the base). */
export const savedProject = (): { dir: string; project: Project } | null => onDisk;

const sameFiles = (a: Project, b: Project) => {
  const fa = toFiles(a);
  const fb = toFiles(b);
  const keys = Object.keys(fa);
  return keys.length === Object.keys(fb).length && keys.every((k) => fa[k] === fb[k]);
};

async function saveNow(retry = true) {
  const { project, dir } = get();
  if (!project || !dir) return;
  set({ saveState: "saving" });
  try {
    await (await backend()).writeProject(dir, toFiles(project));
    onDisk = { dir, project };
    if (get().project === project) set({ saveState: "saved" });
  } catch (e) {
    const message = (e as Error).message ?? String(e);
    // Another program changed the folder since we last read it: take its changes in first.
    if (retry && message.includes(CHANGED_ON_DISK)) {
      await actions.reloadFromDisk(dir);
      return saveNow(false);
    }
    set({ saveState: "error", toast: `Could not save: ${message}` });
  }
}

function scheduleSave() {
  // Someone who joined a session has no folder until they save a copy.
  if (!get().dir) return;
  set({ saveState: "unsaved" });
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 700);
}

// ---------- live sessions ----------

/** While a live session runs it applies and undoes edits through the shared document (collab/session.ts). */
export interface SharedHooks {
  apply(prev: Project, next: Project, coalesce: boolean): void;
  undo(): void;
  redo(): void;
}
let shared: SharedHooks | null = null;

export function setSharedHooks(hooks: SharedHooks | null) {
  shared = hooks;
  set({ sharedUndo: hooks ? { undo: false, redo: false } : null, past: [], future: [], lastMerge: null });
}

function afterChange() {
  scheduleSave();
  if (get().autoRun) {
    if (runTimer) clearTimeout(runTimer);
    runTimer = setTimeout(() => void actions.simulate(true), 500);
  }
}

/** The shared document changed, through anyone's edit: show it. */
export function adoptShared(project: Project, can: { undo: boolean; redo: boolean }) {
  const s = get();
  if (!s.project) return;
  if (project === s.project) return set({ sharedUndo: can });
  const cell = project.cells.find((c) => c.id === s.cellId) ?? project.cells[0];
  const parts = new Set(cell.parts.map((p) => p.id));
  const wires = new Set(cell.wires.map((w) => w.id));
  const keep = s.selection.parts.every((id) => parts.has(id)) && s.selection.wires.every((id) => wires.has(id));
  set({
    project,
    cellId: cell.id,
    sharedUndo: can,
    selection: keep ? s.selection : { parts: s.selection.parts.filter((id) => parts.has(id)), wires: s.selection.wires.filter((id) => wires.has(id)) },
    sim: s.sim.status === "idle" ? s.sim : { ...s.sim, stale: true },
  });
  afterChange();
}

// ---------- actions ----------

export const actions = {
  async boot() {
    try {
      set({ pdks: await (await backend()).listPdks(), bootError: null });
    } catch (e) {
      set({ bootError: (e as Error).message });
    }
  },

  setWorkspace(workspace: WorkspaceId) {
    set({ workspace });
  },

  setTheme(theme: "light" | "dark") {
    try {
      localStorage.setItem("latchworks.theme", theme);
    } catch {}
    // Before any component redraws, so canvases read the new colours.
    document.documentElement.dataset.theme = theme;
    set({ theme });
  },

  toast(message: string | null) {
    set({ toast: message });
    if (message) setTimeout(() => get().toast === message && set({ toast: null }), 4500);
  },

  /** A new project in `dir`. `template` starts it from a starter circuit; `tutorial` from an empty "inverter" sheet with the guided tour. */
  async createProject(name: string, dir: string, pdkId: string, opts: { tutorial?: boolean; template?: string } = {}) {
    const tutorial = !!opts.tutorial;
    const info = get().pdks.find((p) => p.pdk.id === pdkId);
    if (!info) throw new Error("Pick a process (PDK) first.");
    const b = await backend();
    if (await b.readProject(dir)) throw new Error("That folder already contains a project. Choose another folder or open it instead.");
    actions.closeProject();
    const cell: Cell = opts.template && !tutorial ? createTemplateCell(opts.template, info.pdk) : { id: uid("c"), name: tutorial ? "inverter" : "main", parts: [], wires: [], sim: defaultSim() };
    const project: Project = {
      format: "latchworks.project/0",
      name,
      pdk: { id: info.pdk.id, version: info.pdk.version },
      corner: info.pdk.simulator.ngspice.defaultCorner,
      cells: [cell],
    };
    await b.writeProject(dir, toFiles(project));
    remember(dir, project);
    onDisk = { dir, project };
    set({ project, dir, cellId: cell.id, past: [], future: [], selection: { parts: [], wires: [] }, sim: emptySim, traces: [], tool: { type: "select" }, modal: null, tutorial, saveState: "saved", bottomTab: "checks" });
    if (opts.template && !tutorial) set((s) => ({ viewRequest: { n: s.viewRequest.n + 1 } }));
  },

  async openProject(dir: string) {
    const files = await (await backend()).readProject(dir);
    if (!files) throw new Error("That folder does not contain a Latchworks project (no project.json).");
    const project = fromFiles(files);
    if (!pdkOf(project)) throw new Error(`This project uses the PDK "${project.pdk.id}", which is not installed.`);
    actions.closeProject();
    remember(dir, project);
    onDisk = { dir, project };
    set({ project, dir, cellId: project.cells[0].id, past: [], future: [], selection: { parts: [], wires: [] }, sim: emptySim, traces: [], tool: { type: "select" }, modal: null, tutorial: false, saveState: "saved" });
    set((s) => ({ viewRequest: { n: s.viewRequest.n + 1 } }));
  },

  /** Show a project received from a live session. It has no folder until a copy is saved. */
  openShared(project: Project) {
    if (!pdkOf(project)) throw new Error(`This session uses the PDK "${project.pdk.id}", which is not installed here.`);
    set({ project, dir: null, cellId: project.cells[0].id, past: [], future: [], selection: { parts: [], wires: [] }, sim: emptySim, traces: [], tool: { type: "select" }, modal: null, tutorial: false, saveState: "saved" });
    set((s) => ({ viewRequest: { n: s.viewRequest.n + 1 } }));
  },

  /** Write the project into a folder of one's own and keep saving there. */
  async saveCopyTo(dir: string) {
    const project = get().project;
    if (!project) return;
    const b = await backend();
    if (await b.readProject(dir)) throw new Error("That folder already contains a project. Choose another folder.");
    await b.writeProject(dir, toFiles(project));
    remember(dir, project);
    onDisk = { dir, project };
    set({ dir, saveState: "saved" });
  },

  /** Write the open project to its folder now; says in plain words what happened. */
  async flushSave(): Promise<string> {
    const { project, dir } = get();
    if (!project) return "No project is open, so there is nothing to save.";
    if (!dir) return "This project has no folder yet (it came from a live session). Reload the window and use Save a copy.";
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    await saveNow();
    return get().saveState === "saved" ? `Saved ${project.name} to ${dir}. You can reload the window now.` : `Could not save to ${dir}. Copy the error details; unsaved changes are offered for recovery when the project opens again.`;
  },

  /** Show the start screen over the open project; `null` goes back to the project. */
  showBackstage(page: BackstagePage | null = "start") {
    set({ backstage: page, modal: null });
  },

  closeProject() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      void saveNow();
    }
    onDisk = null;
    set({ project: null, dir: null, tutorial: false, sim: emptySim, backstage: null });
  },

  /**
   * Another program (an AI agent working on the folder, git, an editor) changed the open
   * project's files: bring them in. Unsaved edits made here are merged with them, never
   * dropped; the update is one undo step.
   */
  async reloadFromDisk(changedDir?: string) {
    const { project, dir } = get();
    if (!project || !dir || (changedDir && !samePath(changedDir, dir))) return;
    let disk: Project;
    try {
      const files = await (await backend()).readProject(dir);
      if (!files) return;
      disk = fromFiles(files);
    } catch (e) {
      actions.toast(`The project folder changed, but it could not be read: ${(e as Error).message}`);
      return;
    }
    const now = get();
    if (now.dir !== dir || !now.project) return;
    const base = onDisk?.dir === dir ? onDisk.project : null;
    onDisk = { dir, project: disk };
    if (base && sameFiles(base, disk)) return;
    const ours = now.project;
    const unsaved = !base || !sameFiles(base, ours);
    const next = base && unsaved ? mergeProjects(base, ours, disk) : disk;
    if (sameFiles(next, ours)) return;
    if (!next.cells.length) return;
    actions.editProject(() => next);
    if (!next.cells.some((c) => c.id === get().cellId)) set({ cellId: next.cells[0].id, selection: { parts: [], wires: [] } });
    actions.toast(`Updated from the project folder (changed outside the app): ${describeEdit(ours, next)}.${unsaved && base ? " Merged with your unsaved changes." : ""} Ctrl+Z undoes it.`);
  },

  /** Replace the whole project (undoable). `merge` coalesces rapid edits of the same kind. */
  editProject(fn: (p: Project) => Project, merge?: string) {
    const s = get();
    if (!s.project) return;
    const next = fn(s.project);
    if (next === s.project) return;
    const now = Date.now();
    const coalesce = merge && s.lastMerge?.key === merge && now - s.lastMerge.at < 1500;
    if (shared) {
      set({ lastMerge: merge ? { key: merge, at: now } : null });
      return shared.apply(s.project, next, !!coalesce);
    }
    set({
      project: next,
      past: coalesce ? s.past : [...s.past.slice(-199), s.project],
      future: [],
      lastMerge: merge ? { key: merge, at: now } : null,
      sim: s.sim.status === "idle" ? s.sim : { ...s.sim, stale: true },
    });
    afterChange();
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

  undo() {
    if (shared) return shared.undo();
    const s = get();
    const prev = s.past[s.past.length - 1];
    if (!prev || !s.project) return;
    set({ project: prev, past: s.past.slice(0, -1), future: [s.project, ...s.future], lastMerge: null, selection: { parts: [], wires: [] }, sim: { ...s.sim, stale: s.sim.status !== "idle" } });
    if (!prev.cells.some((c) => c.id === s.cellId)) set({ cellId: prev.cells[0].id });
    scheduleSave();
  },

  redo() {
    if (shared) return shared.redo();
    const s = get();
    const next = s.future[0];
    if (!next || !s.project) return;
    set({ project: next, past: [...s.past, s.project], future: s.future.slice(1), lastMerge: null, selection: { parts: [], wires: [] }, sim: { ...s.sim, stale: s.sim.status !== "idle" } });
    if (!next.cells.some((c) => c.id === s.cellId)) set({ cellId: next.cells[0].id });
    scheduleSave();
  },

  select(parts: string[], wires: string[] = []) {
    set({ selection: { parts, wires } });
  },

  setTool(tool: Tool) {
    set({ tool });
  },

  place(proto: Omit<Part, "id" | "name"> & { name?: string }) {
    let placed: Part | null = null;
    actions.edit((c) => {
      const r = ops.addPart(c, proto);
      placed = r.part;
      return r.cell;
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
    if (parts.length) actions.edit((c) => ops.transformSelection(c, parts, op));
  },

  copy() {
    const cell = currentCell();
    const { parts, wires } = get().selection;
    if (cell && (parts.length || wires.length)) set({ clip: ops.copySelection(cell, parts, wires) });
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

  duplicate() {
    actions.copy();
    actions.paste();
  },

  selectAll() {
    const cell = currentCell();
    if (cell) set({ selection: { parts: cell.parts.map((p) => p.id), wires: cell.wires.map((w) => w.id) } });
  },

  // ----- cells -----

  openCell(id: string) {
    if (get().project?.cells.some((c) => c.id === id)) {
      set((s) => ({ cellId: id, hierarchyStack: [], selection: { parts: [], wires: [] }, tool: { type: "select" }, viewRequest: { n: s.viewRequest.n + 1 } }));
    }
  },

  descendBlock(targetCellId: string, instanceName: string) {
    const s = get();
    if (!s.project?.cells.some((c) => c.id === targetCellId)) return;
    set({
      cellId: targetCellId,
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
    const s = get();
    if (s.hierarchyStack.length === 0) {
      actions.toggleTrace(netName);
      return;
    }
    const rootCellId = s.hierarchyStack[0].cellId;
    const prefix = s.hierarchyStack.map((f) => `x${f.instanceName.toLowerCase()}`).join(".");
    const hierNet = `${prefix}.${netName.toLowerCase()}`;
    const vec = `v(${hierNet})`;
    // Register hierarchical probe net on the root cell so the next simulation saves it.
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
    actions.toggleTrace(vec);
    actions.toast(`Probing hierarchical net ${hierNet.toUpperCase()} (re-simulate top cell if not yet saved).`);
  },

  addCell(name: string) {
    const clean = name.trim().replace(/[^A-Za-z0-9_-]+/g, "_");
    const project = get().project;
    if (!project || !clean) return;
    if (project.cells.some((c) => c.name.toLowerCase() === clean.toLowerCase())) throw new Error(`There is already a schematic called "${clean}".`);
    const cell: Cell = { id: uid("c"), name: clean, parts: [], wires: [], sim: defaultSim() };
    actions.editProject((p) => ({ ...p, cells: [...p.cells, cell] }));
    actions.openCell(cell.id);
  },

  renameCell(id: string, name: string) {
    const clean = name.trim().replace(/[^A-Za-z0-9_-]+/g, "_");
    if (clean) actions.editProject((p) => ({ ...p, cells: p.cells.map((c) => (c.id === id ? { ...c, name: clean } : c)) }));
  },

  deleteCell(id: string) {
    const project = get().project;
    if (!project || project.cells.length < 2) return;
    const used = project.cells.find((c) => c.id !== id && c.parts.some((p) => p.cell === id));
    if (used) return actions.toast(`"${used.name}" uses this schematic as a block. Remove it there first.`);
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
    if (!shared && get().sim !== sim) set({ sim });
  },

  // ----- simulation -----

  toggleTrace(net: string) {
    if (!net || net === "0") return;
    set((s) => ({ traces: s.traces.includes(net) ? s.traces.filter((t) => t !== net) : [...s.traces, net], bottomTab: "waves", bottomOpen: true }));
  },

  async simulate(quiet = false) {
    const s = get();
    const d = derived(s);
    if (!d || !s.project || s.sim.status === "running") return;
    const errors = d.issues.filter((i) => i.severity === "error" || i.stopsSimulation);
    if (errors.length) {
      if (!quiet) {
        set({ bottomTab: "checks", bottomOpen: true });
        actions.toast(errors.length === 1 ? "Fix the problem listed below, then simulate." : `Fix the ${errors.length} problems listed below, then simulate.`);
      }
      return;
    }
    const problems = simProblems(d.cell, d.env.pdk, s.project.params);
    if (problems.length) {
      if (quiet) return;
      actions.toast(problems[0].message);
      set({ modal: "sim-setup" });
      return;
    }
    let plan: Plan;
    try {
      plan = planRuns(d.cell, d.env, { corner: s.project.corner, engine: simEngine(d.cell.sim) }); // ngspice unless the settings choose another engine the backend has
    } catch (e) {
      const message = (e as Error).message;
      set({ sim: { ...emptySim, status: "error", cellId: d.cell.id, error: { title: message, hint: "Fix this in the drawing or in the simulation settings, then simulate again.", log: "" } }, bottomTab: "waves", bottomOpen: true });
      return;
    }
    const netlist = plan.runs[0].netlist;
    const project = s.project;
    const ran = d.cell.sim;
    const many = plan.runs.length > 1;
    set({ sim: { ...s.sim, status: "running", cellId: d.cell.id, error: null, netlist, ran, stopping: false, live: { seconds: 0, plot: null, value: null }, progress: many ? { done: 0, total: plan.runs.length } : null } });
    const control = runControl();
    activeRun = control;
    const before = s.sim;
    try {
      const out = await runPlan(project.pdk.id, plan, {
        control,
        onProgress: (done, total) => many && set((st) => ({ sim: { ...st.sim, progress: { done, total } } })),
        onLive: (live) => get().sim.status === "running" && set((st) => ({ sim: { ...st.sim, live } })),
      });
      const stale = get().project !== project;
      if (!out.ok && out.cancelled) {
        // Stopped before anything was calculated: what was on screen stays.
        set({ sim: before.status === "running" ? emptySim : { ...before, stale: before.stale || stale, progress: null, live: null, stopping: false } });
        if (!quiet) actions.toast("Simulation stopped.");
        return;
      }
      if (!out.ok) {
        set({ sim: { ...emptySim, status: "error", cellId: d.cell.id, netlist: out.netlist || netlist, log: out.log, error: { ...friendlyError(out.message, out.log), log: out.log || out.message }, stale }, bottomTab: "waves", bottomOpen: true });
        return;
      }
      // First run: show the pins, which is what a beginner wants to see.
      const names = new Set(out.plots.flatMap((p) => p.vars.map((v) => v.name)));
      let traces = get().traces.filter((t) => (t.startsWith("=") ? waveExprDeps(t.slice(1)).every((dep) => names.has(dep)) : names.has(traceVariable(t))));
      if (traces.length === 0) {
        traces = d.cell.parts.filter((p) => p.kind === "pin" && p.name && names.has(`v(${p.name})`)).sort((a, b) => (a.dir === b.dir ? a.y - b.y : a.dir === "in" ? -1 : 1)).map((p) => p.name);
        if (traces.length === 0 && names.has("loop_gain")) traces = ["loop_gain"];
        if (traces.length === 0) {
          const sp = [...names].filter((n) => /^s_\d+_\d+$/.test(n));
          if (sp.length) traces = sp;
        }
        traces = [...new Set(traces)];
      }
      set({ sim: { status: "done", cellId: d.cell.id, plots: out.plots, error: null, netlist, log: out.log, seconds: out.seconds, stale, sweep: out.sweep, ran, progress: null, ...(out.partial ? { partial: true } : {}) }, traces, bottomTab: "waves", bottomOpen: true });
    } catch (e) {
      set({ sim: { ...emptySim, status: "error", cellId: d.cell.id, netlist, error: { ...friendlyError(String(e), ""), log: String(e) } }, bottomTab: "waves", bottomOpen: true });
    } finally {
      if (activeRun === control) activeRun = null;
    }
  },

  /** Stops the running simulation. A transient run keeps what had been calculated; a sweep keeps its finished runs. */
  stopSimulation() {
    if (get().sim.status !== "running" || !activeRun) return;
    set((st) => ({ sim: { ...st.sim, stopping: true } }));
    activeRun.cancel();
  },

  /**
   * Fetches the values of the named variables ("v(out)", "i(vv1)") where a large result
   * has not sent them yet. Does nothing when they are already here.
   */
  async loadSignals(names: string[]) {
    const plots = get().sim.plots;
    const want = unfetched(plots, names).filter((n) => !loading.has(n));
    if (!want.length) return;
    for (const n of want) loading.add(n);
    try {
      const next = await fetchColumns(plots, want);
      // A newer result may have arrived meanwhile; these values belong to the old one.
      if (get().sim.plots === plots) set((st) => ({ sim: { ...st.sim, plots: next } }));
      else if (unfetched(get().sim.plots, want).length) setTimeout(() => void actions.loadSignals(want), 0);
    } catch (e) {
      actions.toast(`Could not read the results: ${String(e)}`);
    } finally {
      for (const n of want) loading.delete(n);
    }
  },

  zoomTo(at?: { x: number; y: number }) {
    set((s) => ({ viewRequest: { n: s.viewRequest.n + 1, at } }));
  },

  zoomBy(factor: number) {
    set((s) => ({ viewRequest: { n: s.viewRequest.n + 1, zoom: factor } }));
  },
};

/** Results of the transient / operating-point analysis for the open cell. */
export function simData(s: State) {
  if (s.sim.cellId !== s.cellId || s.sim.status !== "done") return { tran: null, op: null };
  // With a sweep or Monte Carlo these are the first run's.
  const tran = s.sim.plots.find((p) => plotKind(p) === "tran") ?? null;
  const op = s.sim.plots.find((p) => plotKind(p) === "op") ?? null;
  return { tran, op };
}

/** Every analysis result of the open cell, grouped for the viewer. */
export function simResults(s: State): ResultSet[] {
  if (s.sim.cellId !== s.cellId || s.sim.status !== "done") return [];
  const cell = s.project?.cells.find((c) => c.id === s.cellId);
  return resultSets(s.sim.plots, s.sim.sweep ?? null, s.sim.ran ?? null, cell ? (source) => sourceUnit(cell, source) : undefined);
}

// Large results stay with the backend until nothing shows them any more.
useApp.subscribe((s, prev) => {
  if (s.sim.plots === prev.sim.plots) return;
  const kept = new Set(resultIds(s.sim.plots));
  const gone = resultIds(prev.sim.plots).filter((id) => !kept.has(id));
  if (gone.length) void backend().then((api) => api.release(gone)).catch(() => {});
});

// "Live: re-run after every change" is a preference: it stays as the user left it.
useApp.subscribe((s, prev) => {
  if (s.autoRun !== prev.autoRun) writePref("autoRun", s.autoRun ? "1" : "");
});

// The store's state: its shape and types, the Zustand store itself (`useApp`) and the
// preferences kept in this browser / app profile. Actions live beside it (store/*-actions.ts);
// store.ts composes them.

import { create } from "zustand";
import type { PlotData, PdkInfo } from "../bridge.ts";
import type { Friendly } from "../model/errors.ts";
import type { SweepInfo } from "../model/run.ts";
import type * as ops from "../../../core/model/edit.ts";
import type { Part, Project, SimSettings } from "../../../core/model/types.ts";
import { saveTraces, tracesOnSwitch, waveViewKey } from "../model/wave-view-store.ts";

export type Tool =
  | { type: "select" }
  | { type: "wire" }
  | { type: "probe" }
  /** Drag a box to zoom into it; hands back to Select after one zoom. */
  | { type: "zoombox" }
  /** The clipboard floats under the pointer; a click drops it there (Shift+click: several copies). */
  | { type: "paste" }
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
  | "cell-view"
  | "import-xschem"
  | "import-subckt"
  | "gmid"
  | "rf-sizing"
  | "rf-match"
  | "pdk-tools"
  | "templates"
  | "verification"
  | "tapeout"
  | "agent"
  | "runs"
  | "gds-import"
  | "addons"
  | "plugins"
  | "updates";

export type WorkspaceId = "schematic" | "layout" | "digital";

export interface HierarchyFrame {
  cellId: string;
  /** Instance name of the descended block (e.g. "X1"). */
  instanceName: string;
}

export type RibbonTab = "draw" | "edit" | "simulate" | "view" | "export" | "help" | "layout" | "verify" | "layout-export" | "flow";

export interface State {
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
  /** The view of the open cell shown in the view editor (modal "cell-view"); null for none. */
  viewEditor: string | null;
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

export const emptySim: SimState = { status: "idle", cellId: null, plots: [], error: null, netlist: "", log: "", seconds: 0, stale: false };

const savedTheme = (): "light" | "dark" => {
  try {
    const t = localStorage.getItem("latchworks.theme");
    if (t === "light" || t === "dark") return t;
  } catch {}
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
};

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
  viewEditor: null,
}));

export const get = useApp.getState;
export const set = useApp.setState;

/** The result-viewer slot of the open cell and its testbench (model/wave-view-store.ts), or null without a project. */
export function openWaveKey(s: Pick<State, "project" | "cellId">): string | null {
  const cell = s.project?.cells.find((c) => c.id === s.cellId);
  return cell ? waveViewKey(cell) : null;
}

// `traces` always holds the open cell's and testbench's signals: every change is recorded under
// its slot, and opening another cell or testbench (from any action, undo or a peer) brings back
// what that one showed.
let tracesKey: string | null = null;
let tracesSeen: string[] | null = null;
useApp.subscribe((s) => {
  const key = openWaveKey(s);
  if (key === tracesKey) {
    if (key && s.traces !== tracesSeen) saveTraces(key, s.traces);
    tracesSeen = s.traces;
    return;
  }
  const from = tracesKey;
  tracesKey = key;
  tracesSeen = s.traces;
  if (!key) return;
  const next = tracesOnSwitch(from, key, s.traces);
  saveTraces(key, next);
  if (next !== s.traces) {
    tracesSeen = next;
    set({ traces: next });
  }
});

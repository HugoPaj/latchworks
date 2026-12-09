// One open project's session in this window: everything the stores hold about it (the document,
// undo history, selection, results, the layout and wave views, the digital run, the console)
// taken out as a snapshot while another project tab is shown, and put back when its tab is
// clicked. project-tabs.ts decides when; this file knows what a session is made of.

import { backend } from "../bridge.ts";
import { toFiles } from "../model/files.ts";
import { resultIds } from "../model/results.ts";
import { hydrateLayouts, resetLayoutStore, useLayout } from "../model/layout-store.ts";
import type { LayoutState } from "../model/layout-store/state.ts";
import { layoutViews, resetLayoutViews, resetWaveViewStore, useWaveViews, type SavedLayoutView } from "../model/wave-view-store.ts";
import { resetDigitalState, useDigitalRun, type DigitalRunState } from "../ui/digital-bridge.ts";
import { consoleProjectKey, resetTclConsole, setTclConsoleProject, tclConsole } from "../desktop-lifecycle.ts";
import type { Project } from "../../../core/model/types.ts";
import { emptySim, get, set, type State } from "./state.ts";
import { clearDerivedCache } from "./derived.ts";
import { runtime, saveNow, tabSwitchHooks } from "./persistence.ts";

/** The parts of the app state that belong to the open project (the rest is the window's). */
export const SESSION_KEYS = [
  "project",
  "dir",
  "cellId",
  "hierarchyStack",
  "past",
  "future",
  "lastMerge",
  "selection",
  "tool",
  "sim",
  "traces",
  "workspace",
  "ribbonTab",
  "bottomTab",
  "bottomOpen",
  "browserOpen",
  "saveState",
  "tutorial",
  "sharedUndo",
] as const satisfies readonly (keyof State)[];

export type SessionApp = Pick<State, (typeof SESSION_KEYS)[number]>;

export interface ProjectSession {
  app: SessionApp;
  layout: LayoutState;
  waveViews: ReturnType<typeof useWaveViews.getState>;
  layoutViews: [string, SavedLayoutView][];
  digitalRun: DigitalRunState;
  /** The Tcl console's project key (its transcript and files stay in the console's own map). */
  consoleKey: string;
  /** The project as its folder holds it (runtime.onDisk). */
  onDisk: { dir: string; project: Project } | null;
}

/** What a tab shows about its project. */
export interface SessionMeta {
  dir: string | null;
  name: string;
  pdk: string;
  saveState: State["saveState"];
}

export function sessionMeta(): SessionMeta | null {
  const s = get();
  return s.project ? { dir: s.dir, name: s.project.name, pdk: s.project.pdk.id, saveState: s.saveState } : null;
}

export const metaOfSession = (snap: ProjectSession): SessionMeta | null =>
  snap.app.project ? { dir: snap.app.dir, name: snap.app.project.name, pdk: snap.app.project.pdk.id, saveState: snap.app.saveState } : null;

/**
 * Writes the open project's unsaved edits to its folder. False when another project was opened
 * meanwhile (the caller stops: the window has moved on).
 */
export async function flushSession(): Promise<boolean> {
  const hadTimer = runtime.saveTimer !== null;
  if (runtime.saveTimer) {
    clearTimeout(runtime.saveTimer);
    runtime.saveTimer = null;
  }
  const epoch = runtime.projectEpoch;
  const s = get();
  if (s.project && s.dir && (hadTimer || s.saveState !== "saved" || runtime.activeSave)) {
    if (hadTimer || s.saveState !== "saved") await saveNow();
    else if (runtime.activeSave) await runtime.activeSave;
    if (runtime.projectEpoch !== epoch) return false;
  }
  return true;
}

/** Runs the hooks that must see the open project before another is shown (a live session ends). */
export function beforeSessionSwitch() {
  for (const fn of [...tabSwitchHooks]) {
    try {
      fn();
    } catch (e) {
      console.error("[latchworks] a tab switch hook failed", e);
    }
  }
}

/** The open project's session, to put back later. A simulation in flight is stopped by the switch. */
export function captureSession(): ProjectSession {
  const s = get();
  const app = Object.fromEntries(SESSION_KEYS.map((k) => [k, s[k]])) as SessionApp;
  if (app.sim.status === "running") app.sim = { ...app.sim, status: app.sim.plots.length ? "done" : "idle", stopping: false, live: null, progress: null, partial: app.sim.plots.length > 0 };
  return {
    app,
    layout: useLayout.getState(),
    waveViews: useWaveViews.getState(),
    layoutViews: [...layoutViews.entries()],
    digitalRun: useDigitalRun.getState(),
    consoleKey: tclConsole.current().key,
    onDisk: runtime.onDisk,
  };
}

/**
 * Stops what belongs to the shown project (its save and run timers, a simulation in flight) and
 * empties the caches derived from it. Late answers to anything it started see a new epoch.
 */
export function endSessionRuntime() {
  if (runtime.saveTimer) {
    clearTimeout(runtime.saveTimer);
    runtime.saveTimer = null;
  }
  if (runtime.runTimer) {
    clearTimeout(runtime.runTimer);
    runtime.runTimer = null;
  }
  if (runtime.activeRun) {
    runtime.activeRun.cancel();
    runtime.activeRun = null;
  }
  runtime.projectEpoch++;
  runtime.onDisk = null;
  clearDerivedCache();
  runtime.loading.clear();
}

/** Shows a session taken out earlier, exactly as it was left. */
export function restoreSession(snap: ProjectSession) {
  endSessionRuntime();
  resetLayoutStore();
  useLayout.setState(snap.layout, true);
  // The wave views first: the traces follow the open cell's slot (store/state.ts) and read them.
  useWaveViews.setState(snap.waveViews, true);
  resetLayoutViews();
  for (const [k, v] of snap.layoutViews) layoutViews.set(k, v);
  useDigitalRun.setState(snap.digitalRun, true);
  runtime.onDisk = snap.onDisk;
  set((s) => ({ ...snap.app, modal: null, backstage: null, toast: s.toast, viewRequest: { n: s.viewRequest.n + 1 } }));
  setTclConsoleProject(snap.consoleKey);
}

/** Shows a project just read, created or received (no history, no results yet). */
export function startSession(project: Project, dir: string | null, opts: { tutorial?: boolean; bottomTab?: State["bottomTab"] } = {}) {
  endSessionRuntime();
  hydrateLayouts(project);
  resetWaveViewStore();
  resetLayoutViews();
  resetDigitalState();
  runtime.onDisk = dir ? { dir, project } : null;
  set((s) => ({
    project,
    dir,
    cellId: project.cells[0].id,
    hierarchyStack: [],
    past: [],
    future: [],
    lastMerge: null,
    selection: { parts: [], wires: [] },
    tool: { type: "select" },
    sim: emptySim,
    traces: [],
    modal: null,
    backstage: null,
    tutorial: !!opts.tutorial,
    saveState: "saved",
    ...(opts.bottomTab ? { bottomTab: opts.bottomTab } : {}),
    viewRequest: { n: s.viewRequest.n + 1 },
  }));
  setTclConsoleProject(consoleProjectKey(dir, project.name));
}

/** No project shown: the start screen. `forgetConsoles` empties every project's console (the window's last tab closed). */
export function blankSession(forgetConsoles = true) {
  endSessionRuntime();
  resetLayoutStore();
  resetWaveViewStore();
  resetLayoutViews();
  resetDigitalState();
  set({
    project: null,
    dir: null,
    cellId: "",
    hierarchyStack: [],
    past: [],
    future: [],
    lastMerge: null,
    selection: { parts: [], wires: [] },
    tool: { type: "select" },
    tutorial: false,
    sim: emptySim,
    traces: [],
    modal: null,
    backstage: null,
    saveState: "saved",
  });
  if (forgetConsoles) resetTclConsole();
  else setTclConsoleProject(null);
}

/** Writes a stashed session's project to its folder (a tab closed while its last save had failed). */
export async function saveSessionSnapshot(snap: ProjectSession): Promise<boolean> {
  const { project, dir } = snap.app;
  if (!project || !dir) return true;
  try {
    await (await backend()).writeProject(dir, toFiles(project));
    return true;
  } catch {
    return false;
  }
}

/** The large results a stashed session's plots refer to (kept by the backend while its tab is open). */
export const sessionResultIds = (snap: ProjectSession): number[] => resultIds(snap.app.sim.plots);

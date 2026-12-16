// Persistence and live sessions: the module state the actions share (`runtime`), the recent
// projects list, autosave to the project folder, and the hooks a live session applies and
// undoes edits through.

import { backend, CHANGED_ON_DISK } from "../bridge.ts";
import type { RunControl } from "../model/run.ts";
import { toFiles } from "../model/files.ts";
import { syncLayoutsFromProject } from "../model/layout-store.ts";
import type { Cell, Project } from "../../../core/model/types.ts";
import { migrationNotice } from "../../../core/model/project-format.ts";
import { get, set } from "./state.ts";
import { actions } from "../store.ts";

/** While a live session runs it applies and undoes edits through the shared document (collab/session.ts). */
export interface SharedHooks {
  apply(prev: Project, next: Project, coalesce: boolean, trackUndo?: boolean): void;
  undo(): void;
  redo(): void;
}

/** The mutable state the actions share across the store's modules. */
export const runtime = {
  /** The runs in flight, so that they can be stopped. */
  activeRun: null as RunControl | null,
  /** The save currently writing to disk, so concurrent saves and closeProject() serialize cleanly. */
  activeSave: null as Promise<void> | null,
  /** Incremented on close/open so late async saves or simulations never touch a different project session. */
  projectEpoch: 0,
  /** Signals being fetched, so that the same ones are not asked for twice. */
  loading: new Set<string>(),
  saveTimer: null as ReturnType<typeof setTimeout> | null,
  runTimer: null as ReturnType<typeof setTimeout> | null,
  /**
   * The project as its folder holds it (last read or written here). Changes other programs make
   * to the folder are merged against it, so neither side's edits are lost.
   */
  onDisk: null as { dir: string; project: Project } | null,
  /**
   * Set while agents' edits are reviewed before they apply: a change to the project folder made
   * outside the app is offered to it, and is not applied when it returns true.
   */
  outsideChange: null as ((change: { ours: Project; next: Project; summary: string }) => boolean) | null,
  shared: null as SharedHooks | null,
};

/**
 * Called before the window shows another project tab (or opens a project in a new one) while the
 * open project stays open in its tab. A live session ends there (collab/session.ts): its hooks
 * act on whatever project is shown.
 */
export const tabSwitchHooks = new Set<() => void>();
export function onProjectTabSwitch(fn: () => void): () => void {
  tabSwitchHooks.add(fn);
  return () => void tabSwitchHooks.delete(fn);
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

export function remember(dir: string, project: Project) {
  const list = [{ dir, name: project.name, pdk: project.pdk.id, at: Date.now() }, ...recents().filter((r) => r.dir !== dir)].slice(0, 8);
  try {
    localStorage.setItem("latchworks.recent", JSON.stringify(list));
  } catch {}
}

// ---------- saving ----------

/**
 * Folders opened in an older format and not saved since: the files their first save writes beside
 * the project's (the old ones, under .latchworks/backup/<version>/), and the version they came from.
 */
const pendingBackups = new Map<string, { files: Record<string, string>; from: number }>();

/** Remembers that the next save to `dir` keeps the files it was opened from (app/src/model/files.ts readProjectFiles). */
export function rememberBackup(dir: string, backup: Record<string, string> | null, from: number | undefined) {
  if (backup && from !== undefined) pendingBackups.set(dir, { files: backup, from });
  else pendingBackups.delete(dir);
}

export function setOutsideChangeHandler(fn: typeof runtime.outsideChange) {
  runtime.outsideChange = fn;
}

/** Writes the open project to its folder now (taking back changes made there that were rejected). */
export const saveProjectNow = () => saveNow();

/** The open project's folder as last read or written here (crash recovery keeps it as the base). */
export const savedProject = (): { dir: string; project: Project } | null => runtime.onDisk;

export const sameFiles = (a: Project, b: Project) => {
  const fa = toFiles(a);
  const fb = toFiles(b);
  const keys = Object.keys(fa);
  return keys.length === Object.keys(fb).length && keys.every((k) => fa[k] === fb[k]);
};

async function runSave(retry: boolean): Promise<void> {
  const epoch = runtime.projectEpoch;
  const { project, dir } = get();
  if (!project || !dir) return;
  set({ saveState: "saving" });
  try {
    // The first save of a project opened in an older format keeps its old files, and says so once.
    const backup = pendingBackups.get(dir);
    await (await backend()).writeProject(dir, backup ? { ...backup.files, ...toFiles(project) } : toFiles(project));
    if (backup) {
      pendingBackups.delete(dir);
      actions.toast(migrationNotice(backup.from));
    }
    if (runtime.projectEpoch !== epoch) return;
    runtime.onDisk = { dir, project };
    if (get().project === project) {
      if (runtime.saveTimer) {
        clearTimeout(runtime.saveTimer);
        runtime.saveTimer = null;
      }
      set({ saveState: "saved" });
    }
  } catch (e) {
    if (runtime.projectEpoch !== epoch) return;
    const message = (e as Error).message ?? String(e);
    // Another program changed the folder since we last read it: take its changes in first.
    if (retry && message.includes(CHANGED_ON_DISK)) {
      await actions.reloadFromDisk(dir);
      if (runtime.projectEpoch !== epoch) return;
      return runSave(false);
    }
    set({ saveState: "error", toast: `Could not save: ${message}` });
  }
}

export async function saveNow(retry = true): Promise<void> {
  const epoch = runtime.projectEpoch;
  while (runtime.activeSave) {
    await runtime.activeSave;
    if (runtime.projectEpoch !== epoch) return;
  }
  const p = runSave(retry);
  runtime.activeSave = p;
  try {
    await p;
  } finally {
    if (runtime.activeSave === p) runtime.activeSave = null;
  }
}

export function scheduleSave() {
  // Someone who joined a session has no folder until they save a copy.
  if (!get().dir) return;
  set({ saveState: "unsaved" });
  if (runtime.saveTimer) clearTimeout(runtime.saveTimer);
  runtime.saveTimer = setTimeout(() => {
    runtime.saveTimer = null;
    void saveNow();
  }, 700);
}

// ---------- live sessions ----------

export function setSharedHooks(hooks: SharedHooks | null) {
  runtime.shared = hooks;
  set({ sharedUndo: hooks ? { undo: false, redo: false } : null, past: [], future: [], lastMerge: null });
}

const cellDesignSame = (a: Cell, b: Cell): boolean =>
  a === b ||
  (a.id === b.id &&
    a.name === b.name &&
    a.parts === b.parts &&
    a.wires === b.wires &&
    a.sim === b.sim &&
    a.specs === b.specs &&
    a.params === b.params &&
    a.symbol === b.symbol &&
    a.views === b.views &&
    a.viewConfig === b.viewConfig &&
    a.testbenches === b.testbenches);

/** False when only what a simulation does not read changed (review comments, layout): no re-run, results stay fresh. */
export function designChanged(prev: Project, next: Project): boolean {
  if (prev.cells.length !== next.cells.length || prev.cells.some((c, i) => !cellDesignSame(c, next.cells[i]))) return true;
  return prev.pdk !== next.pdk || prev.corner !== next.corner || prev.params !== next.params || prev.libraries !== next.libraries || prev.annotate !== next.annotate;
}

export function afterChange(design = true) {
  scheduleSave();
  if (design && get().autoRun) {
    if (runtime.runTimer) clearTimeout(runtime.runTimer);
    runtime.runTimer = setTimeout(() => {
      runtime.runTimer = null;
      void actions.simulate(true);
    }, 500);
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
  const changed = designChanged(s.project, project);
  set({
    project,
    cellId: cell.id,
    sharedUndo: can,
    selection: keep ? s.selection : { parts: s.selection.parts.filter((id) => parts.has(id)), wires: s.selection.wires.filter((id) => wires.has(id)) },
    sim: s.sim.status === "idle" || !changed ? s.sim : { ...s.sim, stale: true },
  });
  syncLayoutsFromProject(project);
  afterChange(changed);
}

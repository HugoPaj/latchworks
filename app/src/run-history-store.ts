// Earlier runs in the app: every finished Simulate and every finished spec table is kept
// (model/run-history.ts bounds how many and how much memory), and the user can pin, name,
// overlay and compare them. Kept in memory for the session; nothing here is written to the
// project folder.

import { create } from "zustand";
import { backend, type PlotData } from "./bridge.ts";
import { describeEdit } from "./collab/agent-link.ts";
import { fetchColumns, unfetched } from "./model/results.ts";
import {
  addSpecRun,
  addWaveRun,
  defaultRunName,
  deserializePinnedHistory,
  emptyHistory,
  heldResultIds,
  pinnedHistoryKey,
  pinRun,
  plotsSize,
  releasable,
  removeRun,
  renameRun,
  serializePinnedHistory,
  type History,
  type SpecRun,
  type WaveRun,
} from "./model/run-history.ts";
import { activeTestbench } from "./model/testbenches.ts";
import { uid, type Project } from "../../core/model/types.ts";
import { useSpecs } from "./specs-run.ts";
import { actions, setResultHolder, useApp } from "./store.ts";

interface RunsState extends History {
  /** The waveform run drawn under the current one, per cell. */
  overlay: Record<string, string>;
  /** The spec table the current one is compared with, per cell. */
  compareSpecs: Record<string, string>;
}

export const useRuns = create<RunsState>(() => ({ ...emptyHistory(), overlay: {}, compareSpecs: {} }));
const get = useRuns.getState;
const set = useRuns.setState;

setResultHolder(() => heldResultIds(get()));

let counter = 0;
let specCounter = 0;

function projectStorageKey(dir: string | null, project: Project | null): string | null {
  if (!project) return null;
  return dir || project.name || null;
}

function savePinnedRuns(h: History) {
  if (typeof localStorage === "undefined") return;
  const { dir, project } = useApp.getState();
  const key = projectStorageKey(dir, project);
  if (!key) return;
  try {
    const json = serializePinnedHistory(h);
    if (json) localStorage.setItem(pinnedHistoryKey(key), json);
    else localStorage.removeItem(pinnedHistoryKey(key));
  } catch {
    // Ignore storage quota or security errors.
  }
}

function loadPinnedRuns(dir: string | null, project: Project | null): History {
  if (typeof localStorage === "undefined") return emptyHistory();
  const key = projectStorageKey(dir, project);
  if (!key) return emptyHistory();
  try {
    const h = deserializePinnedHistory(localStorage.getItem(pinnedHistoryKey(key)));
    for (const w of h.waves) {
      const m = /^Run (\d+)\b/.exec(w.name);
      if (m) counter = Math.max(counter, Number(m[1]));
    }
    for (const s of h.specs) {
      const m = /^Specs (\d+)\b/.exec(s.name);
      if (m) specCounter = Math.max(specCounter, Number(m[1]));
    }
    return h;
  } catch {
    return emptyHistory();
  }
}

function drop(dropped: WaveRun[]) {
  if (!dropped.length) return;
  const gone = new Set(dropped.map((w) => w.id));
  const overlay = Object.fromEntries(Object.entries(get().overlay).filter(([, id]) => !gone.has(id)));
  set({ overlay });
  const ids = releasable(dropped, get(), useApp.getState().sim.plots);
  if (ids.length) void backend().then((api) => api.release(ids)).catch(() => {});
}

/** Keeps the run that has just finished. */
export function recordWaveRun(r: { cellId: string; plots: PlotData[]; sweep: WaveRun["sweep"]; ran: WaveRun["ran"]; seconds: number; project: Project; at?: number }) {
  const at = r.at ?? Date.now();
  const run: WaveRun = { id: uid("run"), cellId: r.cellId, at, name: defaultRunName(++counter, at), pinned: false, plots: r.plots, sweep: r.sweep, ran: r.ran, seconds: r.seconds, project: r.project, size: plotsSize(r.plots) };
  const out = addWaveRun(get(), run);
  set({ waves: out.history.waves, specs: out.history.specs });
  drop(out.dropped);
  return run;
}

export function recordSpecRun(r: Omit<SpecRun, "id" | "name" | "pinned">) {
  const run: SpecRun = { ...r, id: uid("specrun"), name: `Specs ${++specCounter} · ${new Date(r.at).toLocaleTimeString()}`, pinned: false };
  const h = addSpecRun(get(), run);
  set({ waves: h.waves, specs: h.specs });
  return run;
}

export function pin(kind: "waves" | "specs", id: string, pinned: boolean) {
  const out = pinRun(get(), kind, id, pinned);
  if (out.error) return actions.toast(out.error);
  set({ waves: out.history.waves, specs: out.history.specs });
  savePinnedRuns(out.history);
  drop(out.dropped);
}

export function rename(kind: "waves" | "specs", id: string, name: string) {
  const h = renameRun(get(), kind, id, name);
  set({ waves: h.waves, specs: h.specs });
  savePinnedRuns(h);
}

export function remove(kind: "waves" | "specs", id: string) {
  const out = removeRun(get(), kind, id);
  const compareSpecs = Object.fromEntries(Object.entries(get().compareSpecs).filter(([, v]) => v !== id));
  set({ waves: out.history.waves, specs: out.history.specs, compareSpecs });
  savePinnedRuns(out.history);
  drop(out.dropped);
}

/** Draws an earlier run under the current one in the waveform viewer; null stops. */
export function setOverlay(cellId: string, runId: string | null) {
  const overlay = { ...get().overlay };
  if (runId) overlay[cellId] = runId;
  else delete overlay[cellId];
  set({ overlay });
}

export function setCompareSpecs(cellId: string, runId: string | null) {
  const compareSpecs = { ...get().compareSpecs };
  if (runId) compareSpecs[cellId] = runId;
  else delete compareSpecs[cellId];
  set({ compareSpecs });
}

/** The waveform runs of a cell, newest first; the first is normally the one on screen. */
export const wavesOf = (s: History, cellId: string) => s.waves.filter((w) => w.cellId === cellId);
export const specsOf = (s: History, cellId: string) => s.specs.filter((w) => w.cellId === cellId);

/** What changed in the cell between an earlier run and now, in a line. */
export function changedSince(project: Project, cellId: string): string {
  const now = useApp.getState().project;
  if (!now) return "";
  const pick = (p: Project): Project => ({ ...p, cells: p.cells.filter((c) => c.id === cellId) });
  return describeEdit(pick(project), pick(now));
}

const loading = new Set<string>();

/** A large result's columns of an overlaid run are fetched like those of the current one. */
export async function loadOverlaySignals(runId: string, names: string[]) {
  const run = get().waves.find((w) => w.id === runId);
  if (!run) return;
  const want = unfetched(run.plots, names).filter((n) => !loading.has(`${runId}|${n}`));
  if (!want.length) return;
  for (const n of want) loading.add(`${runId}|${n}`);
  try {
    const plots = await fetchColumns(run.plots, want);
    set((s) => ({ waves: s.waves.map((w) => (w.id === runId ? { ...w, plots, size: plotsSize(plots) } : w)) }));
  } catch (e) {
    actions.toast(`Could not read the earlier run's results: ${String(e)}. Remove the overlay and simulate again.`);
  } finally {
    for (const n of want) loading.delete(`${runId}|${n}`);
  }
}

// Every finished Simulate (running -> done) is kept.
useApp.subscribe((s, prev) => {
  if (s.sim.status !== "done" || prev.sim.status !== "running" || s.sim.plots === prev.sim.plots || !s.sim.cellId || !s.project) return;
  recordWaveRun({ cellId: s.sim.cellId, plots: s.sim.plots, sweep: s.sim.sweep ?? null, ran: s.sim.ran ?? null, seconds: s.sim.seconds, project: s.project });
});

// Every spec table that finished (running -> idle with results) is kept.
useSpecs.subscribe((s, prev) => {
  if (s.status !== "idle" || prev.status === "idle" || !s.cellId || !s.at || !s.runs.some((r) => r.status === "ok")) return;
  const project = useApp.getState().project;
  const cell = project?.cells.find((c) => c.id === s.cellId);
  if (!project || !cell) return;
  recordSpecRun({ cellId: cell.id, at: s.at, testbench: activeTestbench(cell), measurements: cell.specs?.measurements ?? [], runs: s.runs, project });
});

// A project closed or another one opened: its runs go, and any pinned runs for the opened project restore.
useApp.subscribe((s, prev) => {
  if (s.dir === prev.dir && !!s.project === !!prev.project) return;
  // Saving an unsaved project to disk for the first time keeps its runs and migrates pinned ones to the new folder key.
  if (prev.project && s.project && !prev.dir && s.dir && prev.project.name === s.project.name) {
    savePinnedRuns(get());
    return;
  }
  const dropped = get().waves;
  const restored = s.project ? loadPinnedRuns(s.dir, s.project) : emptyHistory();
  set({ ...restored, overlay: {}, compareSpecs: {} });
  drop(dropped);
});

if (typeof window !== "undefined") (window as unknown as { latchworksRuns: unknown }).latchworksRuns = { useRuns, pin, rename, remove, setOverlay, setCompareSpecs };

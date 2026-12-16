// Earlier runs in the app: every finished Simulate and every finished spec table is kept
// (model/run-history.ts bounds how many and how much memory), and the user can pin, name,
// overlay and compare them. A saved project keeps them in its folder (`.latchworks/runs/`),
// so they are there again when it is opened next; an unsaved one keeps them in memory until
// it is saved.

import { create } from "zustand";
import { backend, type PlotData } from "./bridge.ts";
import { describeEdit } from "./collab/agent-link.ts";
import { fetchColumns, unfetched } from "./model/results.ts";
import {
  addSpecRun,
  addWaveRun,
  defaultRunName,
  decodeRunPlots,
  deserializePinnedHistory,
  emptyHistory,
  encodeRunPlots,
  packRun,
  parseRunIndex,
  heldResultIds,
  HISTORY_LIMITS,
  pinnedHistoryKey,
  pinRun,
  plotsSize,
  releasable,
  removeRun,
  renameRun,
  isRunStoreName,
  RUN_STORE,
  runDataFile,
  runIndexJson,
  unpackRun,
  type History,
  type SpecRun,
  type WaveRun,
} from "./model/run-history.ts";
import { activeTestbench } from "./model/testbenches.ts";
import { uid, type Project } from "../../core/model/types.ts";
import type { RunVersions } from "../../core/version-pins.ts";
import { pdkOf } from "./store/derived.ts";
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

/** The simulators' versions as the backend reports them, asked once (the first runs may record none). */
let simulatorVersions: Record<string, string | null> | null = null;
let askedSimulators = false;

/** What a run of `project` on `engine` is made with, for its record (core/version-pins.ts). */
function versionsOf(project: Project, engine: string): RunVersions {
  if (!askedSimulators) {
    askedSimulators = true;
    void backend()
      .then((b) => b.listSimulators())
      .then((list) => void (simulatorVersions = Object.fromEntries(list.map((x) => [x.id, x.available ? (x.version ?? null) : null]))))
      .catch(() => {});
  }
  const pdk = pdkOf(project);
  return { app: typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev", pdk: { id: project.pdk.id, version: pdk?.version ?? project.pdk.version }, simulator: { engine, version: simulatorVersions?.[engine] ?? null } };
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
  const run: WaveRun = { id: uid("run"), cellId: r.cellId, at, name: defaultRunName(++counter, at), pinned: false, plots: r.plots, sweep: r.sweep, ran: r.ran, seconds: r.seconds, project: r.project, size: plotsSize(r.plots), versions: versionsOf(r.project, r.ran?.engine ?? "ngspice") };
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
  drop(out.dropped);
}

export function rename(kind: "waves" | "specs", id: string, name: string) {
  const h = renameRun(get(), kind, id, name);
  set({ waves: h.waves, specs: h.specs });
}

export function remove(kind: "waves" | "specs", id: string) {
  const out = removeRun(get(), kind, id);
  const compareSpecs = Object.fromEntries(Object.entries(get().compareSpecs).filter(([, v]) => v !== id));
  set({ waves: out.history.waves, specs: out.history.specs, compareSpecs });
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
  recordSpecRun({ cellId: cell.id, at: s.at, testbench: activeTestbench(cell), measurements: cell.specs?.measurements ?? [], runs: s.runs, project, versions: versionsOf(project, cell.sim.engine ?? "ngspice") });
});

// ---------- kept in the project folder ----------

/** The folder the history is written to, and which waveform runs have their values there. */
interface Disk {
  dir: string;
  /** Runs whose values are on disk. */
  stored: Set<string>;
  /** Runs kept as a summary only: too large, or their values could no longer be read. */
  summary: Set<string>;
}

let disk: Disk | null = null;
let writing: Promise<void> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | null = null;
let opening = 0;

const valueCount = (plots: PlotData[]) => plots.reduce((n, p) => n + p.vars.length * p.points * (p.imag ? 2 : 1), 0);

/** A run's values as a frame for disk, fetching the columns a large result left behind; null when it is kept as a summary. */
async function runBytes(w: WaveRun): Promise<Uint8Array | null> {
  if (!w.plots.length || valueCount(w.plots) > RUN_STORE.maxValues) return null;
  let plots = w.plots;
  if (plots.some((p) => p.pending)) {
    try {
      plots = await fetchColumns(plots, new Set(plots.flatMap((p) => p.vars.map((v) => v.name))));
    } catch {
      return null;
    }
    if (unfetched(plots, new Set(plots.flatMap((p) => p.vars.map((v) => v.name)))).length) return null;
  }
  return encodeRunPlots(plots);
}

/** Writes new runs' values, then the index, then removes the values of runs no longer kept. */
async function sync(d: Disk, h: History) {
  const api = await backend();
  for (const w of h.waves) {
    if (d.stored.has(w.id) || d.summary.has(w.id) || !w.plots.length) continue;
    const name = runDataFile(w.id);
    const bytes = name ? await runBytes(w) : null;
    if (!name || !bytes) {
      d.summary.add(w.id);
      continue;
    }
    await api.writeRunFile(d.dir, name, await packRun(bytes));
    d.stored.add(w.id);
  }
  await api.writeRunFile(d.dir, RUN_STORE.index, new TextEncoder().encode(runIndexJson(h, (w) => d.stored.has(w.id))));
  const kept = new Set(h.waves.map((w) => w.id));
  for (const id of [...d.stored]) {
    if (kept.has(id)) continue;
    await api.writeRunFile(d.dir, runDataFile(id)!, null);
    d.stored.delete(id);
  }
}

function flush() {
  if (timer) clearTimeout(timer);
  timer = null;
  const d = disk;
  if (!d) return;
  const h = { waves: get().waves, specs: get().specs };
  writing = writing
    .then(() => sync(d, h))
    .catch((e) => actions.toast(`Could not keep the run history in the project folder: ${String((e as Error)?.message ?? e)}. Check that the folder can be written to; the runs stay here until the app closes.`));
}

function persist() {
  if (!disk) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(flush, 300);
}

function numberRuns(h: History) {
  for (const w of h.waves) {
    const m = /^Run (\d+)\b/.exec(w.name);
    if (m) counter = Math.max(counter, Number(m[1]));
  }
  for (const s of h.specs) {
    const m = /^Specs (\d+)\b/.exec(s.name);
    if (m) specCounter = Math.max(specCounter, Number(m[1]));
  }
}

/** Earlier versions kept pinned runs (without values) in the browser's storage, keyed by folder. */
function takeOldPinnedRuns(dir: string): History {
  try {
    if (typeof localStorage === "undefined") return emptyHistory();
    const key = pinnedHistoryKey(dir);
    const h = deserializePinnedHistory(localStorage.getItem(key));
    localStorage.removeItem(key);
    return h;
  } catch {
    return emptyHistory();
  }
}

/** Reads the history kept in a project folder, then each kept run's values, newest first. */
async function openStore(dir: string) {
  const turn = ++opening;
  const api = await backend();
  let index: Uint8Array | null = null;
  try {
    index = await api.readRunFile(dir, RUN_STORE.index);
  } catch {
    // An unreadable index is treated as none; the next run writes a new one.
  }
  if (turn !== opening) return;
  const { history, withData } = index ? parseRunIndex(new TextDecoder().decode(index)) : { history: takeOldPinnedRuns(dir), withData: [] as string[] };
  numberRuns(history);
  const d: Disk = { dir, stored: new Set(withData), summary: new Set() };
  // Runs that finished while the folder was being read come first.
  const now = get();
  set({ waves: [...now.waves, ...history.waves.filter((w) => !now.waves.some((x) => x.id === w.id))], specs: [...now.specs, ...history.specs.filter((s) => !now.specs.some((x) => x.id === s.id))] });
  disk = d;
  persist();
  let budget = HISTORY_LIMITS.numbers - get().waves.reduce((n, w) => n + w.size, 0);
  for (const w of history.waves) {
    if (!d.stored.has(w.id)) continue;
    try {
      const bytes = await api.readRunFile(dir, runDataFile(w.id)!);
      if (turn !== opening) return;
      if (!bytes) throw new Error("missing");
      const plots = decodeRunPlots(await unpackRun(bytes));
      const size = plotsSize(plots);
      // Over the memory bound the rest stay on disk, listed as summaries until opened again.
      if (size > budget) break;
      budget -= size;
      set((s) => ({ waves: s.waves.map((x) => (x.id === w.id ? { ...x, plots, size } : x)) }));
    } catch {
      if (turn !== opening) return;
      d.stored.delete(w.id);
      d.summary.add(w.id);
      persist();
    }
  }
  // Values left behind by a run that is no longer listed (the app closed between writes).
  try {
    for (const name of await api.listRunFiles(dir)) {
      if (turn !== opening) return;
      if (isRunStoreName(name) && name !== RUN_STORE.index && ![...d.stored].some((id) => runDataFile(id) === name)) await api.writeRunFile(dir, name, null);
    }
  } catch {
    // Left for the next time the project is opened.
  }
}

// Every change to the kept runs is written to the project folder: a run added or removed at
// once (the app may be closed right after), renames and pins after a short pause.
useRuns.subscribe((s, prev) => {
  if (s.waves.length !== prev.waves.length || s.specs.length !== prev.specs.length) flush();
  else if (s.waves !== prev.waves || s.specs !== prev.specs) persist();
});

// A project closed or another one opened: its runs go, and the opened project's come back.
useApp.subscribe((s, prev) => {
  if (s.dir === prev.dir && !!s.project === !!prev.project) return;
  // An unsaved project saved to a folder for the first time keeps its runs, now written there.
  if (prev.project && s.project && !prev.dir && s.dir && prev.project.name === s.project.name) {
    disk = { dir: s.dir, stored: new Set(), summary: new Set() };
    persist();
    return;
  }
  flush();
  disk = null;
  opening++;
  const dropped = get().waves;
  set({ ...emptyHistory(), overlay: {}, compareSpecs: {} });
  drop(dropped);
  if (s.project && s.dir) void openStore(s.dir);
});

if (typeof window !== "undefined") (window as unknown as { latchworksRuns: unknown }).latchworksRuns = { useRuns, pin, rename, remove, setOverlay, setCompareSpecs };

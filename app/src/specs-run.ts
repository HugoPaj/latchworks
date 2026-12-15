// Running specs in the app: the matrix of runs with progress and stop, results kept with
// the project, re-running when the drawing changes, and the links to the waveform viewer.

import { create } from "zustand";
import { backend, type PlotData } from "./bridge.ts";
import { friendlyError } from "./model/errors.ts";
import { uid } from "../../core/model/types.ts";
import type { ResultKind } from "./model/results.ts";
import { runControl, runPlan, type RunControl } from "./model/run.ts";
import { finishJob, onCancel, patchJob, queueJobs, startJob, useJobs, wasCancelled } from "./jobs-store.ts";
import {
  contextOf,
  emptySpecs,
  fingerprint,
  finishRun,
  fromViewer,
  keepsSweepPlots,
  kindOf,
  loadResults,
  measureAll,
  pendingRun,
  planMatrix,
  resultsFile,
  saveResults,
  suggestName,
  sweepWideSpecs,
  type MatrixRun,
  type RunResult,
} from "./model/specs.ts";
import type { Cell, Measurement, SpecMatrix, SpecSettings } from "../../core/model/types.ts";
import { actions, derived, useApp } from "./store.ts";
import { simOverride } from "./model/sim-override.ts";

interface SpecsState {
  /** The cell the runs belong to. */
  cellId: string | null;
  status: "idle" | "running" | "stopping";
  runs: RunResult[];
  /** ISO date the table was computed. */
  at: string | null;
  /** Fingerprint of what the table was computed from. */
  print: string | null;
  /** Why the runs could not be planned, in plain language. */
  error: string | null;
  /** Measurement being edited in the form; "new" for a fresh one. */
  editing: string | null;
}

export const useSpecs = create<SpecsState>(() => ({ cellId: null, status: "idle", runs: [], at: null, print: null, error: null, editing: null }));
const get = useSpecs.getState;
const set = useSpecs.setState;

/** Runs side by side; the simulator is single-threaded, so this uses otherwise idle cores. */
const PARALLEL = 4;

// ---------- results kept in memory ----------

// Raw results by netlist: the same netlist always gives the same result, so a run whose
// netlist is here is not simulated again. Bounded by how many numbers it holds.
const cache = new Map<string, { plots: PlotData[]; seconds: number; size: number }>();
let cached = 0;
const CACHE_NUMBERS = 24e6;

function remember(netlist: string, plots: PlotData[], seconds: number) {
  const size = plots.reduce((n, p) => n + p.data.reduce((k, d) => k + d.length, 0) * (p.imag ? 2 : 1), 0);
  if (size > CACHE_NUMBERS / 4) return;
  cache.delete(netlist);
  cache.set(netlist, { plots, seconds, size });
  cached += size;
  for (const [key, entry] of cache) {
    if (cached <= CACHE_NUMBERS) break;
    cache.delete(key);
    cached -= entry.size;
  }
}

/** The planned runs of the table on screen, and where each figure was taken, for the viewer. */
let matrix = new Map<string, MatrixRun>();
let marks = new Map<string, Record<string, number[]>>();
let generation = 0;
/** Handle on the runs in flight, so Stop ends them instead of waiting for them. */
let control: RunControl | null = null;
/** Handles on each condition running now. */
const perRun = new Set<RunControl>();

/** Cursor positions waiting for the waveform viewer to pick them up. */
let pendingMarks: { kind: ResultKind; at: number[]; plots: PlotData[] } | null = null;

/**
 * Where the cursors go for the results on screen. They stay available while those results
 * are shown (effects may run more than once), and lapse with the next simulation.
 */
export function takeMarks(kind: ResultKind | undefined, plots: PlotData[]): number[] | null {
  if (pendingMarks && pendingMarks.plots !== plots) pendingMarks = null;
  return pendingMarks && pendingMarks.kind === kind ? pendingMarks.at : null;
}

/** The result kind the viewer should show for the run just opened, if one is waiting. */
export const wantedView = (plots: PlotData[]): ResultKind | null => (pendingMarks?.plots === plots ? pendingMarks.kind : null);

// ---------- editing the saved measurements ----------

const specsOf = (c: Cell): SpecSettings => c.specs ?? emptySpecs();

export function setMatrix(patch: Partial<SpecMatrix>) {
  actions.edit((c) => ({ ...c, specs: { ...specsOf(c), matrix: { ...specsOf(c).matrix, ...patch } } }), "specs-matrix");
}

export function saveMeasurement(m: Measurement) {
  actions.edit((c) => {
    const s = specsOf(c);
    const exists = s.measurements.some((x) => x.id === m.id);
    return { ...c, specs: { ...s, measurements: exists ? s.measurements.map((x) => (x.id === m.id ? m : x)) : [...s.measurements, m] } };
  });
}

export function removeMeasurement(id: string) {
  actions.edit((c) => ({ ...c, specs: { ...specsOf(c), measurements: specsOf(c).measurements.filter((m) => m.id !== id) } }));
}

export function moveMeasurement(id: string, by: number) {
  actions.edit((c) => {
    const list = [...specsOf(c).measurements];
    const i = list.findIndex((m) => m.id === id);
    const j = i + by;
    if (i < 0 || j < 0 || j >= list.length) return c;
    [list[i], list[j]] = [list[j], list[i]];
    return { ...c, specs: { ...specsOf(c), measurements: list } };
  });
}

/** "Save as measurement" from a figure in the waveform panel. */
export function saveFromViewer(v: { kind: ResultKind; row: string; variable?: string; from?: number; to?: number }) {
  const d = derived();
  if (!d) return;
  const made = fromViewer({ kind: v.kind, row: v.row, trace: v.variable ? /^v\((.*)\)$/.exec(v.variable)?.[1] ?? v.variable : undefined, from: v.from, to: v.to });
  if (!made) return actions.toast("That figure cannot be saved as a measurement yet. Add it from the Specs tab instead.");
  const taken = specsOf(d.cell).measurements.map((m) => m.name);
  const m: Measurement = { id: uid("m"), name: "", ...made };
  m.name = suggestName(m, taken);
  saveMeasurement(m);
  actions.toast(`Saved "${m.name}" as a measurement. Set its limits in the Specs tab.`);
}

// ---------- running ----------

const patchRun = (key: string, fn: (r: RunResult) => RunResult) => set((s) => ({ runs: s.runs.map((r) => (r.key === key ? fn(r) : r)) }));

/** True when every run of the current matrix has its raw results in memory. */
function allCached(cell: Cell): MatrixRun[] | null {
  const d = derived();
  if (!d) return null;
  try {
    const runs = planMatrix(cell, d.env);
    return runs.every((r) => cache.has(r.cacheKey)) ? runs : null;
  } catch {
    return null;
  }
}

/** Runs every combination of the matrix. Quiet runs (from Live) say nothing when they cannot start. */
export async function runAll(quiet = false, planned?: MatrixRun[]) {
  const app = useApp.getState();
  const d = derived(app);
  if (!d || !app.project) return;
  if (get().status !== "idle") return;
  const measurements = specsOf(d.cell).measurements;
  if (!measurements.length) {
    if (!quiet) {
      useApp.setState({ bottomTab: "specs", bottomOpen: true });
      set({ editing: "new" });
    }
    return;
  }
  const errors = d.issues.filter((i) => i.severity === "error" || i.stopsSimulation);
  if (errors.length) {
    if (!quiet) {
      useApp.setState({ bottomTab: "checks", bottomOpen: true });
      actions.toast(errors.length === 1 ? "Fix the problem listed below, then run the specs." : `Fix the ${errors.length} problems listed below, then run the specs.`);
    }
    return;
  }
  // While tuning, the table measures the tuned values (model/sim-override.ts): it is marked as
  // such, so it is not kept with the project and the design's own table runs again after.
  const tunedProject = planned ? null : simOverride(app.project, d.cell.id);
  const tunedCell = tunedProject?.cells.find((c) => c.id === d.cell.id) ?? null;
  const tuned = tunedProject && tunedCell ? { cell: tunedCell, env: { ...d.env, project: tunedProject } } : null;
  let runs: MatrixRun[];
  try {
    runs = planned ?? planMatrix(tuned?.cell ?? d.cell, tuned?.env ?? d.env);
  } catch (e) {
    if (quiet) return;
    set({ error: (e as Error).message, cellId: d.cell.id });
    useApp.setState({ bottomTab: "specs", bottomOpen: true });
    return;
  }
  const mine = ++generation;
  const pdkId = app.project.pdk.id;
  const print = tuned ? `${TUNED_PRINT}${fingerprint(tuned.cell, tuned.env)}` : fingerprint(d.cell, d.env);
  const cellId = d.cell.id;
  matrix = new Map(runs.map((r) => [r.key, r]));
  marks = new Map();
  set({ cellId, status: "running", runs: runs.map(pendingRun), at: new Date().toISOString(), print, error: null });
  if (!quiet) useApp.setState({ bottomTab: "specs", bottomOpen: true });

  // A power-sweep spec (P1dB, PAE) reads every step of a condition's sweep at once: those steps' plots
  // are kept until every run is in (`sweepWideSpecs`).
  const kept = new Map<string, PlotData[]>();
  const measure = (r: MatrixRun, plots: PlotData[], seconds: number) => {
    if (keepsSweepPlots(measurements, r)) kept.set(r.key, plots);
    const measured = measureAll(measurements, contextOf(plots, r.sim, r.sources));
    marks.set(r.key, Object.fromEntries(Object.entries(measured).filter(([, v]) => v.marks).map(([id, v]) => [id, v.marks!])));
    patchRun(r.key, (x) => finishRun(x, measured, seconds));
  };

  const running = (control = runControl());
  // Each condition is a job in the queue (Jobs tab of the review dock), with its own Cancel and log.
  const cellName = d.cell.name;
  const jobIds = queueJobs(runs.map((r) => ({ kind: "spec" as const, label: `Specs ${cellName}: ${r.label}`, cellId, batch: `specs-${mine}` })));
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= runs.length || mine !== generation) return;
      const r = runs[i];
      const job = jobIds[i];
      if (get().status === "stopping" || wasCancelled(job)) {
        patchRun(r.key, (x) => ({ ...x, status: "stopped" }));
        finishJob(job, "cancelled", { message: "Cancelled before it ran." });
        continue;
      }
      const hit = cache.get(r.cacheKey);
      if (hit) {
        measure(r, hit.plots, hit.seconds);
        finishJob(job, "done", { message: "Taken from memory: the same netlist ran a moment ago, so it was not simulated again." });
        continue;
      }
      patchRun(r.key, (x) => ({ ...x, status: "running" }));
      // Its own handle, so one condition can be cancelled; Stop ends them all.
      const own = runControl();
      perRun.add(own);
      onCancel(job, () => own.cancel());
      patchJob(job, { status: "running" });
      try {
        const out = await runPlan(pdkId, { runs: [{ netlist: r.netlist, ...(r.stability ? { stability: r.stability } : {}) }], sweep: null }, { control: own, cancelled: () => running.cancelled });
        if (mine !== generation) return;
        if ((running.cancelled || own.cancelled) && (!out.ok || out.partial)) {
          patchRun(r.key, (x) => ({ ...x, status: "stopped" }));
          finishJob(job, "cancelled", { message: "Stopped while it ran.", log: out.log });
        } else if (out.ok) {
          remember(r.cacheKey, out.plots, out.seconds);
          measure(r, out.plots, out.seconds);
          finishJob(job, "done", { log: out.log });
        } else {
          const f = friendlyError(out.message, out.log);
          patchRun(r.key, (x) => ({ ...x, status: "failed", message: `${f.title}. ${f.hint}` }));
          finishJob(job, "failed", { message: `${f.title}. ${f.hint}`, log: out.log || out.message });
        }
      } catch (e) {
        if (mine !== generation) return;
        const message = `The simulator could not be run: ${String((e as Error).message ?? e)}`;
        patchRun(r.key, (x) => ({ ...x, status: "failed", message }));
        finishJob(job, "failed", { message: `${message}. Check the simulator setup, then run the specs again.`, log: String(e) });
      } finally {
        perRun.delete(own);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, runs.length) }, worker));
  // Another table replaced this one before every condition ran: what is left never will.
  for (const id of jobIds) if (useJobs.getState().jobs.some((j) => j.id === id && (j.status === "queued" || j.status === "running"))) finishJob(id, "cancelled", { message: "Dropped: another schematic was opened or the specs were run again before it ran." });
  if (mine !== generation) return;
  if (kept.size) set((s) => ({ runs: sweepWideSpecs(measurements, runs, s.runs, (k) => kept.get(k)) }));
  set({ status: "idle" });
  if (!tuned) void persist(cellId);
}

/** The start of the fingerprint of a table measured with tuned values. */
export const TUNED_PRINT = "tuned:";

/** Stops the runs in flight and launches no more. */
export function stop() {
  if (get().status === "running") set({ status: "stopping" });
  control?.cancel();
  for (const c of perRun) c.cancel();
}

// ---------- saved with the project ----------

async function persist(cellId: string) {
  const app = useApp.getState();
  const cell = app.project?.cells.find((c) => c.id === cellId);
  const s = get();
  if (!app.dir || !cell || s.cellId !== cellId || !s.at || !s.print) return;
  try {
    await (await backend()).writeProject(app.dir, { [resultsFile(cell)]: saveResults(cell, s.at, s.print, s.runs) });
  } catch {
    // The table stays on screen; the project itself reports when its folder cannot be written.
  }
}

let loadedFor = "";

/** Shows the table saved for the open cell, when there is one. */
async function load() {
  const app = useApp.getState();
  const cell = app.project?.cells.find((c) => c.id === app.cellId);
  const key = cell ? `${app.dir ?? ""}|${cell.id}` : "";
  if (key === loadedFor) return;
  loadedFor = key;
  generation++;
  matrix = new Map();
  marks = new Map();
  set({ cellId: cell?.id ?? null, status: "idle", runs: [], at: null, print: null, error: null, editing: null });
  if (!cell || !app.dir) return;
  try {
    const files = await (await backend()).readProject(app.dir);
    const text = files?.[resultsFile(cell)];
    const saved = text ? loadResults(text, cell) : null;
    if (saved && loadedFor === key && get().runs.length === 0) set({ cellId: cell.id, runs: saved.runs, at: saved.at, print: saved.fingerprint });
  } catch {
    // No saved table: start empty.
  }
}

// ---------- following the drawing ----------

let timer: ReturnType<typeof setTimeout> | null = null;

/** After an edit: re-run when Live is on or when nothing needs simulating again. */
function refresh() {
  const app = useApp.getState();
  const d = derived(app);
  const s = get();
  if (!d || s.status !== "idle" || s.cellId !== d.cell.id || !s.runs.length || !specsOf(d.cell).measurements.length) return;
  if (fingerprint(d.cell, d.env) === s.print) return;
  if (app.autoRun) return void runAll(true);
  // Only measurements changed: the raw results are still here, so nothing is simulated.
  const ready = allCached(d.cell);
  if (ready) void runAll(true, ready);
}

let seen: { project: unknown; cellId: string | null; dir: string | null; autoRun: boolean } = { project: null, cellId: null, dir: null, autoRun: false };
queueMicrotask(() => {
  useApp.subscribe((s) => {
    if (s.project === seen.project && s.cellId === seen.cellId && s.dir === seen.dir && s.autoRun === seen.autoRun) return;
    const moved = s.cellId !== seen.cellId || s.dir !== seen.dir || !s.project;
    seen = { project: s.project, cellId: s.cellId, dir: s.dir, autoRun: s.autoRun };
    if (moved) void load();
    if (timer) clearTimeout(timer);
    timer = setTimeout(refresh, 600);
  });
});

// ---------- opening a run in the viewer ----------

/** Puts one run's waveforms in the viewer, with the cursors on the points a figure was taken at. */
export async function openRun(key: string, measurementId?: string) {
  const app = useApp.getState();
  const d = derived(app);
  if (!d || !app.project || app.sim.status === "running") return;
  let run = matrix.get(key);
  if (!run) {
    try {
      run = planMatrix(d.cell, d.env).find((r) => r.key === key);
    } catch (e) {
      return actions.toast((e as Error).message);
    }
  }
  if (!run) return actions.toast("That run is no longer part of the conditions. Run the specs again.");
  let plots = cache.get(run.cacheKey)?.plots;
  let seconds = cache.get(run.cacheKey)?.seconds ?? 0;
  if (!plots) {
    actions.toast(`Simulating ${run.label}…`);
    const own = runControl();
    const job = startJob({ kind: "open-run", label: `Open ${d.cell.name}: ${run.label}`, cellId: d.cell.id, cancel: () => own.cancel() });
    const out = await runPlan(app.project.pdk.id, { runs: [{ netlist: run.netlist, ...(run.stability ? { stability: run.stability } : {}) }], sweep: null }, { control: own });
    if (!out.ok) {
      const f = friendlyError(out.message, out.log);
      finishJob(job, out.cancelled ? "cancelled" : "failed", { message: `${f.title}. ${f.hint}`, log: out.log || out.message });
      return actions.toast(`${run.label}: ${f.title}.`);
    }
    finishJob(job, "done", { log: out.log });
    remember(run.cacheKey, out.plots, out.seconds);
    plots = out.plots;
    seconds = out.seconds;
  }
  const measurements = specsOf(d.cell).measurements;
  const m = measurements.find((x) => x.id === measurementId);
  let traces = app.traces;
  pendingMarks = null;
  if (m) {
    const k = kindOf(m.kind);
    const wanted: string[] = [];
    if (k?.signal === "net") wanted.push(...[m.reference, m.signal].filter((x): x is string => !!x));
    if (k?.signal === "source" && m.signal) wanted.push(`i(v${m.signal.toLowerCase()})`);
    if (wanted.length) traces = [...new Set([...wanted, ...app.traces])];
    const at = marks.get(key)?.[m.id] ?? measureAll(measurements, contextOf(plots, run.sim, run.sources))[m.id]?.marks;
    if (m.analysis !== "op") pendingMarks = { kind: m.analysis, at: at ?? [], plots };
  }
  if (!traces.length) traces = d.cell.parts.filter((p) => p.kind === "pin" && p.name).map((p) => p.name);
  useApp.setState({
    sim: { status: "done", cellId: d.cell.id, plots, error: null, netlist: run.netlist, log: "", seconds, stale: get().print !== fingerprint(d.cell, d.env), sweep: null, ran: run.sim, progress: null },
    traces,
    bottomTab: "waves",
    bottomOpen: true,
  });
  actions.toast(`Showing ${run.label}${m ? `: ${m.name}` : ""}`);
}

/** For tests and the console. */
export const specs = { useSpecs, runAll, stop, openRun, saveMeasurement, removeMeasurement, setMatrix, saveFromViewer };
if (typeof window !== "undefined") (window as unknown as { latchworksSpecs: unknown }).latchworksSpecs = specs;

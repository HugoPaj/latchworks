// Interactive tuning in the app: the Tune panel's quantities and their tuned values, and the
// loop that re-runs the open cell's analyses (and its spec table, when one is shown) a moment
// after the last change, cancelling a tuning run in flight so the latest value always wins.
// Runs go through the one simulation path: Simulate and the spec table read the tuned project
// from model/sim-override.ts, and the design stays as drawn until Apply (one undo step) writes
// the values into it; Revert discards them. The pure logic is model/tuning.ts.

import { create } from "zustand";
import { findDevice } from "../../core/pdk.ts";
import { actions, derived, onProjectTabSwitch, useApp } from "./store.ts";
import { runtime } from "./store/persistence.ts";
import { runAll as runSpecs, stop as stopSpecs, useSpecs } from "./specs-run.ts";
import { useRuns, wavesOf } from "./run-history-store.ts";
import { setSimOverride } from "./model/sim-override.ts";
import { dockActions } from "./ui/dock/dock-store.ts";
import {
  allowedValues,
  applyOverrides,
  buildOverrides,
  changedTunables,
  formatTuned,
  idleMachine,
  isEmptyOverrides,
  machinePhase,
  overridesKey,
  partTunables,
  refreshTunables,
  setRange as rangeOf,
  sliderToValue,
  snapTuned,
  TUNE_DEBOUNCE_MS,
  tuneStep,
  variableTunables,
  widenRange,
  type Tunable,
  type TuneEvent,
} from "./model/tuning.ts";

export interface TuneState {
  /** The Tune panel is shown. */
  open: boolean;
  /** The cell being tuned; the quantities belong to it. */
  cellId: string | null;
  items: Tunable[];
  /** Tuned values by tunable id. */
  values: Record<string, number>;
  /** idle, waiting for the debounce, or a tuning run in flight. */
  phase: "idle" | "waiting" | "running";
  /** The values the results on screen were simulated with (`overridesKey`); null when they are the design's. */
  shown: string | null;
  /** The previous tuning run, drawn ghosted under the current one. */
  ghost: { cellId: string; runId: string } | null;
}

const fresh = (): Omit<TuneState, "open"> => ({ cellId: null, items: [], values: {}, phase: "idle", shown: null, ghost: null });

export const useTuning = create<TuneState>(() => ({ open: false, ...fresh() }));
const get = useTuning.getState;
const set = useTuning.setState;

/** The earlier run the viewer ghosts under the current one for this cell, while tuning. */
export const useGhostRun = (cellId: string | null) => useTuning((s) => (cellId && s.ghost?.cellId === cellId ? s.ghost.runId : null));

const overridesNow = (s: TuneState = get()) => buildOverrides(s.items, s.values);
const keyOf = (s: TuneState = get()) => {
  const o = overridesNow(s);
  return isEmptyOverrides(o) ? null : overridesKey(o);
};

// ---------- the simulations see the tuned values ----------

/** The key of the values the last planned run used. */
let plannedKey: string | null = null;
/** Some run (a tuning round, Simulate, Live, the spec table) planned tuned values since the last Revert. */
let tunedPlanned = false;

setSimOverride((project, cellId) => {
  const s = get();
  if (s.cellId !== cellId || !s.items.length) return null;
  const o = overridesNow(s);
  plannedKey = isEmptyOverrides(o) ? null : overridesKey(o);
  if (plannedKey) tunedPlanned = true;
  return plannedKey ? applyOverrides(project, cellId, o) : null;
});

// ---------- the loop ----------

let machine = idleMachine;
let timer: ReturnType<typeof setTimeout> | null = null;
/** The run in flight was asked to stop. */
let cancelled = false;
/** The spec table running now was started by tuning (so a newer value may stop it). */
let ourSpecs = false;
/** Our spec run was asked to stop: the next round waits for it to end. */
let ourSpecsStopping = false;
/** The newest finished run of the tuned cell: the next run ghosts it. */
let lastRun: string | null = null;

function dispatch(e: TuneEvent) {
  const r = tuneStep(machine, e);
  machine = r.m;
  for (const effect of r.effects) {
    if (effect === "arm" || effect === "disarm") {
      if (timer) clearTimeout(timer);
      timer = effect === "arm" ? setTimeout(() => ((timer = null), dispatch("timer")), TUNE_DEBOUNCE_MS) : null;
    } else if (effect === "cancel") {
      cancelled = true;
      actions.stopSimulation();
      if (ourSpecs) {
        stopSpecs();
        ourSpecsStopping = true;
      }
    } else if (effect === "start") void runRound();
  }
  const phase = machinePhase(machine);
  if (get().phase !== phase) set({ phase });
}

/** Resolves once no simulation and no spec table of ours is running, or the round is cancelled. */
function whenIdle(): Promise<void> {
  const specsIdle = () => useSpecs.getState().status === "idle";
  const idle = () => {
    if (ourSpecsStopping && specsIdle()) ourSpecsStopping = false;
    return cancelled || (useApp.getState().sim.status !== "running" && !ourSpecsStopping);
  };
  if (idle()) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (!idle()) return;
      offApp();
      offSpecs();
      offTune();
      resolve();
    };
    const offApp = useApp.subscribe(check);
    const offSpecs = useSpecs.subscribe(check);
    const offTune = useTuning.subscribe(check);
  });
}

const specsShown = (cellId: string) => {
  const sp = useSpecs.getState();
  const cell = useApp.getState().project?.cells.find((c) => c.id === cellId);
  return sp.cellId === cellId && sp.runs.length > 0 && !!cell?.specs?.measurements.length;
};

/** One tuning run: the cell's analyses with the values as they are now, then its spec table when one is shown. */
async function runRound() {
  cancelled = false;
  try {
    await Promise.resolve();
    const cellId = get().cellId;
    const app = useApp.getState();
    if (!cellId || !app.project || app.cellId !== cellId) return;
    // A run that is not ours (Simulate, Live) gives way to the newer values.
    if (app.sim.status === "running") actions.stopSimulation();
    await whenIdle();
    if (cancelled) return;
    plannedKey = null;
    const running = actions.simulate(true);
    const key = plannedKey;
    await running;
    const sim = useApp.getState().sim;
    if (sim.status === "done" && sim.cellId === cellId && !sim.partial) {
      set({ shown: key });
      const newest = wavesOf(useRuns.getState(), cellId)[0];
      if (newest && newest.plots === sim.plots) {
        const prev = lastRun && lastRun !== newest.id && useRuns.getState().waves.some((w) => w.id === lastRun) ? lastRun : null;
        if (get().open && get().cellId === cellId) set({ ghost: prev ? { cellId, runId: prev } : null });
        lastRun = newest.id;
      }
    }
    // The spec table follows too, unless a spec run someone else started is still going.
    if (cancelled || !specsShown(cellId) || useSpecs.getState().status !== "idle") return;
    ourSpecs = true;
    await runSpecs(true);
  } finally {
    ourSpecs = false;
    dispatch("done");
  }
}

// ---------- the panel's actions ----------

function context() {
  const d = derived();
  return d ? { cell: d.cell, env: d.env, pdk: d.env.pdk } : null;
}

/** Starts tuning the open cell (forgetting another cell's quantities). */
/** The session (`runtime.projectEpoch`) the tuned cell belongs to. */
let tunedEpoch = -1;

function begin(): boolean {
  const c = context();
  if (!c) return false;
  if (get().cellId === c.cell.id && tunedEpoch === runtime.projectEpoch) return true;
  dispatch("stop");
  const sim = useApp.getState().sim;
  const newest = wavesOf(useRuns.getState(), c.cell.id)[0];
  lastRun = newest && newest.plots === sim.plots ? newest.id : null;
  tunedEpoch = runtime.projectEpoch;
  set({ ...fresh(), cellId: c.cell.id });
  return true;
}

function show() {
  if (useApp.getState().workspace !== "schematic") actions.setWorkspace("schematic");
  set({ open: true });
  dockActions.activate("schematic", "tune");
}

function add(list: Tunable[]) {
  if (!begin()) return;
  const s = get();
  const items = [...s.items];
  const values = { ...s.values };
  for (const t of list) {
    if (items.some((x) => x.id === t.id)) continue;
    items.push(t);
    values[t.id] = t.base;
  }
  set({ items, values });
  show();
}

/** The parameters a device is tuned by first: a transistor's W and L; else its sizes (not counts). */
function firstParams(list: Tunable[], device: string | undefined): Tunable[] {
  const c = context();
  let kind = "";
  try {
    kind = c && device ? findDevice(c.pdk, device).kind : "";
  } catch {}
  if (kind === "nmos" || kind === "pmos") {
    const wl = list.filter((t) => t.key === "w" || t.key === "l");
    if (wl.length) return wl;
  }
  const sizes = list.filter((t) => !t.integer);
  return sizes.length ? sizes : list;
}

export const tuneActions = {
  /** Shows the Tune panel; with a part selected, adds what it offers to tune. */
  open() {
    const app = useApp.getState();
    const c = context();
    if (!c) return actions.toast("Open a cell first, then tune it.");
    const picked = app.selection.parts.length === 1 ? c.cell.parts.find((p) => p.id === app.selection.parts[0]) : undefined;
    if (picked && partTunables(picked, c.pdk).length) return tuneActions.addPart(picked.id);
    begin();
    show();
  },

  /** Adds a part's tunables (a transistor's W and L, a passive's value). */
  addPart(partId: string) {
    const c = context();
    const part = c?.cell.parts.find((p) => p.id === partId);
    if (!c || !part) return;
    const list = partTunables(part, c.pdk);
    if (!list.length) return actions.toast(`${part.name} has nothing to tune. Tune a device, a passive or a variable.`);
    add(part.kind === "device" ? firstParams(list, part.device) : list);
  },

  /** Adds tunables by id ("var:wn", "M1.m"), from what the open cell offers. */
  addIds(ids: string[]) {
    const c = context();
    if (!c) return;
    const all = [...variableTunables(c.cell, c.env), ...c.cell.parts.flatMap((p) => partTunables(p, c.pdk))];
    add(ids.map((id) => all.find((t) => t.id === id)).filter((t): t is Tunable => !!t));
  },

  addVar(name: string) {
    tuneActions.addIds([`var:${name}`]);
  },

  remove(id: string) {
    const s = get();
    const wasChanged = changedTunables(s.items, s.values).some((t) => t.id === id);
    const values = { ...s.values };
    delete values[id];
    set({ items: s.items.filter((t) => t.id !== id), values });
    if (wasChanged) dispatch("change");
  },

  /** Sets a tuned value (snapped to what the package offers) and schedules a run. */
  setValue(id: string, raw: number) {
    const s = get();
    const t = s.items.find((x) => x.id === id);
    const c = context();
    if (!t || !c) return;
    const { value, problem } = snapTuned(t, raw, c.pdk, s.values);
    if (problem) return actions.toast(problem);
    if (s.values[id] === value) return;
    set({ items: s.items.map((x) => (x.id === id ? widenRange(x, value) : x)), values: { ...s.values, [id]: value } });
    dispatch("change");
  },

  /** Moves a slider to position `pos` (0..sliderSteps). */
  setSlider(id: string, pos: number) {
    const s = get();
    const t = s.items.find((x) => x.id === id);
    if (!t) return;
    tuneActions.setValue(id, sliderToValue(t, pos, allowedValues(t, context()?.pdk ?? null, s.values)));
  },

  /** Changes a slider's range, step or scale. */
  setRange(id: string, patch: { min?: number; max?: number; step?: number | null; log?: boolean }) {
    const s = get();
    const t = s.items.find((x) => x.id === id);
    if (!t) return;
    const next = rangeOf(t, patch);
    if ("error" in next) return actions.toast(next.error);
    set({ items: s.items.map((x) => (x.id === id ? next : x)) });
    const v = s.values[id];
    if (v !== undefined && (v < next.min || v > next.max)) tuneActions.setValue(id, Math.min(next.max, Math.max(next.min, v)));
  },

  /** One quantity back to the design's value. */
  reset(id: string) {
    const t = get().items.find((x) => x.id === id);
    if (t) tuneActions.setValue(id, t.base);
  },

  /** Discards the tuned values; the results go back to the design's. */
  revert() {
    const s = get();
    const values = Object.fromEntries(s.items.map((t) => [t.id, t.base]));
    set({ values });
    // Results of tuned values on screen (or on their way), from tuning or from Simulate, are run
    // again with the design's.
    const tunedOnScreen = s.shown !== null || s.phase !== "idle" || (tunedPlanned && useApp.getState().sim.status !== "idle");
    tunedPlanned = false;
    dispatch(tunedOnScreen ? "change" : "stop");
  },

  /** Writes the tuned values into the design, one undo step. */
  apply() {
    const s = get();
    const app = useApp.getState();
    const o = overridesNow(s);
    if (!s.cellId || !app.project || isEmptyOverrides(o)) return;
    const key = overridesKey(o);
    const onScreen = s.shown === key && s.phase === "idle";
    const n = changedTunables(s.items, s.values).length;
    dispatch("stop");
    const cellId = s.cellId;
    actions.editProject((p) => applyOverrides(p, cellId, o));
    // The items now read their design values from the edited design (the subscription below).
    set({ shown: null, ghost: null });
    // The results on screen were simulated with exactly these values: they are the design's now.
    if (onScreen) useApp.setState((st) => ({ sim: { ...st.sim, stale: false } }));
    actions.toast(n === 1 ? "Applied the tuned value. Ctrl+Z undoes it." : `Applied ${n} tuned values. Ctrl+Z undoes them.`);
  },

  /** Hides the panel; tuned values not applied are discarded. */
  close() {
    tuneActions.revert();
    set({ open: false, ghost: null });
  },
};

/** The value a tunable shows, in its unit. */
export const tunedText = (t: Tunable, v: number) => formatTuned(t, v);

// ---------- following the design ----------

/** Ends tuning: nothing applied, nothing ghosted, no overrides left for the next run. */
function endTuning() {
  dispatch("stop");
  lastRun = null;
  set({ ...fresh() });
}

let seen: { project: unknown; cellId: string } = { project: null, cellId: "" };
useApp.subscribe((app) => {
  if (app.project === seen.project && app.cellId === seen.cellId) return;
  seen = { project: app.project, cellId: app.cellId };
  const s = get();
  if (!s.cellId) return;
  // Another cell or another project opened (a cell id repeats across projects), or the project
  // closed: this cell's tuning ends, nothing applied.
  if (!app.project || app.cellId !== s.cellId || runtime.projectEpoch !== tunedEpoch) {
    endTuning();
    return;
  }
  const c = context();
  if (!c) return;
  // An edit, Apply, undo or a peer's change: each quantity's design value read again.
  const items = refreshTunables(s.items, c.cell, c.env);
  if (items.length === s.items.length && items.every((t, i) => t === s.items[i])) return;
  const kept = new Set(items.map((t) => t.id));
  const values = Object.fromEntries(Object.entries(s.values).filter(([id]) => kept.has(id)));
  // A quantity whose tuned value Apply just wrote: its design value is that value now.
  set({ items, values });
});

if (typeof window !== "undefined") (window as unknown as { latchworksTune: unknown }).latchworksTune = { useTuning, tuneActions };

// Another project tab shown: its cells are not this tuning's, even under the same cell id.
onProjectTabSwitch(endTuning);

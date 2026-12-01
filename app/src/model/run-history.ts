// Earlier runs of a cell, kept so the user can overlay an earlier run's waveforms on the
// current one and see what a change did to the specs ("what did that W change do").
//
// Pure: the app's store (app/src/run-history-store.ts) holds a History and applies these.
// Waveform runs hold the simulator's values, so they are bounded twice: a few unpinned runs
// per cell, and a total number of values across all of them. Pinned runs are kept until
// unpinned or removed, up to a few per cell. Spec tables are small (one number per
// measurement and condition) and are kept in larger numbers.

import type { PlotData } from "../bridge.ts";
import type { ResultSet } from "./results.ts";
import type { SweepInfo } from "./run.ts";
import { hasLimits, summarise, unitOf, type RunResult, type Summary } from "./specs.ts";
import type { Measurement, Project, SimSettings } from "../../../core/model/types.ts";

/** One press of Simulate, kept with what it was run on. */
export interface WaveRun {
  id: string;
  cellId: string;
  /** Milliseconds since 1970. */
  at: number;
  name: string;
  pinned: boolean;
  plots: PlotData[];
  sweep: SweepInfo | null;
  ran: SimSettings | null;
  seconds: number;
  /** The project as it was simulated, to say what changed since. */
  project: Project;
  /** How many values the plots hold (bounds the memory). */
  size: number;
}

/** One finished spec table. */
export interface SpecRun {
  id: string;
  cellId: string;
  /** ISO date. */
  at: string;
  name: string;
  pinned: boolean;
  testbench?: string;
  measurements: Measurement[];
  runs: RunResult[];
  project: Project;
}

export interface History {
  /** Newest first. */
  waves: WaveRun[];
  specs: SpecRun[];
}

export const HISTORY_LIMITS = {
  /** Unpinned waveform runs kept per cell. */
  waves: 5,
  /** Pinned waveform runs per cell. */
  pinnedWaves: 5,
  /** Values (64-bit numbers) held by all kept waveform runs together: 24e6 is about 190 MB. */
  numbers: 24e6,
  /** Unpinned spec tables kept per cell. */
  specs: 10,
  /** Pinned spec tables per cell. */
  pinnedSpecs: 20,
};

export const emptyHistory = (): History => ({ waves: [], specs: [] });

/** Values the plots hold in memory (a large result's unfetched columns hold none). */
export const plotsSize = (plots: PlotData[]) => plots.reduce((n, p) => n + p.data.reduce((k, d) => k + d.length, 0) * (p.imag ? 2 : 1), 0);

/** Ids under which the backend keeps large results referenced by kept runs. */
export function heldResultIds(h: History): Set<number> {
  return new Set(h.waves.flatMap((w) => w.plots.flatMap((p) => (p.pending ? [p.pending.result] : []))));
}

const clock = (at: number) => {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
};

/** "Run 4 · 14:05:12": numbered per cell, never reused while the app runs. */
export function defaultRunName(n: number, at: number): string {
  return `Run ${n} · ${clock(at)}`;
}

/** Drops what is over the limits: the oldest unpinned runs first. Returns what was dropped. */
function trim(h: History): { history: History; dropped: WaveRun[] } {
  const dropped: WaveRun[] = [];
  const perCell = new Map<string, number>();
  let waves = h.waves.filter((w) => {
    if (w.pinned) return true;
    const n = (perCell.get(w.cellId) ?? 0) + 1;
    perCell.set(w.cellId, n);
    if (n > HISTORY_LIMITS.waves) {
      dropped.push(w);
      return false;
    }
    return true;
  });
  let total = waves.reduce((n, w) => n + w.size, 0);
  // Over the memory bound: drop the oldest unpinned runs, never the newest one (it is on screen).
  for (let i = waves.length - 1; i > 0 && total > HISTORY_LIMITS.numbers; i--) {
    if (waves[i].pinned) continue;
    total -= waves[i].size;
    dropped.push(waves[i]);
    waves = waves.filter((_, k) => k !== i);
  }
  const specCount = new Map<string, number>();
  const specs = h.specs.filter((s) => {
    if (s.pinned) return true;
    const n = (specCount.get(s.cellId) ?? 0) + 1;
    specCount.set(s.cellId, n);
    return n <= HISTORY_LIMITS.specs;
  });
  return { history: { waves, specs }, dropped };
}

export function addWaveRun(h: History, run: WaveRun): { history: History; dropped: WaveRun[] } {
  return trim({ ...h, waves: [run, ...h.waves.filter((w) => w.id !== run.id)] });
}

export function addSpecRun(h: History, run: SpecRun): History {
  return trim({ ...h, specs: [run, ...h.specs.filter((s) => s.id !== run.id)] }).history;
}

/** Pins or unpins a run. Refuses, with what to do, when a cell already has the most pinned runs. */
export function pinRun(h: History, kind: "waves" | "specs", id: string, pinned: boolean): { history: History; error?: string; dropped: WaveRun[] } {
  const list = h[kind] as (WaveRun | SpecRun)[];
  const run = list.find((r) => r.id === id);
  if (!run) return { history: h, error: "That run is no longer kept. Simulate again to make a new one.", dropped: [] };
  if (pinned && !run.pinned) {
    const limit = kind === "waves" ? HISTORY_LIMITS.pinnedWaves : HISTORY_LIMITS.pinnedSpecs;
    const count = list.filter((r) => r.cellId === run.cellId && r.pinned).length;
    if (count >= limit) return { history: h, error: `This cell already has ${limit} pinned runs. Unpin or remove one first.`, dropped: [] };
  }
  const next = { ...h, [kind]: list.map((r) => (r.id === id ? { ...r, pinned } : r)) } as History;
  return { ...trim(next) };
}

export function renameRun(h: History, kind: "waves" | "specs", id: string, name: string): History {
  const clean = name.trim();
  if (!clean) return h;
  return { ...h, [kind]: (h[kind] as (WaveRun | SpecRun)[]).map((r) => (r.id === id ? { ...r, name: clean } : r)) } as History;
}

export function removeRun(h: History, kind: "waves" | "specs", id: string): { history: History; dropped: WaveRun[] } {
  const dropped = kind === "waves" ? h.waves.filter((w) => w.id === id) : [];
  return { history: { ...h, [kind]: (h[kind] as (WaveRun | SpecRun)[]).filter((r) => r.id !== id) } as History, dropped };
}

/** Result ids of dropped runs that nothing kept (nor the plots on screen) refers to any more. */
export function releasable(dropped: WaveRun[], h: History, onScreen: PlotData[]): number[] {
  const held = heldResultIds(h);
  for (const p of onScreen) if (p.pending) held.add(p.pending.result);
  return [...new Set(dropped.flatMap((w) => w.plots.flatMap((p) => (p.pending ? [p.pending.result] : []))))].filter((id) => !held.has(id));
}

// ---------- overlaying an earlier run ----------

/** Label of the current run's families when an earlier run is overlaid on it. */
export const NOW_LABEL = "Now";

/**
 * The current result sets with an earlier run's families added, each labelled with the
 * earlier run's name, so the viewer draws them as more families in their own colours and
 * lists them in its legend. A kind the earlier run does not have, or with another x axis,
 * is left as it is.
 */
export function overlaySets(current: ResultSet[], earlier: ResultSet[], label: string): ResultSet[] {
  return current.map((set) => {
    const old = earlier.find((e) => e.kind === set.kind);
    if (!old || old.x.unit !== set.x.unit || old.x.name !== set.x.name || set.kind === "op") return set;
    const tag = (base: string, l: string) => (l ? `${base}: ${l}` : base);
    const families = [...set.families.map((f) => ({ ...f, label: tag(NOW_LABEL, f.label) })), ...old.families.map((f) => ({ ...f, label: tag(label, f.label) }))];
    return { ...set, families, familyName: set.familyName ?? "Run" };
  });
}

/** True when the set carries an overlaid run (its families were relabelled by `overlaySets`). */
export const isOverlaid = (set: ResultSet) => set.families.some((f) => f.label === NOW_LABEL || f.label.startsWith(`${NOW_LABEL}: `));

// ---------- spec tables compared ----------

export type SpecChange = "fixed" | "broke" | "better" | "worse" | "same" | "new" | "gone" | "unknown";

export interface SpecDeltaRow {
  id: string;
  name: string;
  unit: string;
  now: Pick<Summary, "typ" | "worst" | "status"> | null;
  before: Pick<Summary, "typ" | "worst" | "status"> | null;
  /** typ(now) − typ(before), in the measurement's unit. */
  dTyp: number | null;
  /** Relative change of the typical value, in percent. */
  dTypPercent: number | null;
  dWorst: number | null;
  change: SpecChange;
}

/** How far a value is inside its limits (positive) or outside (negative); null without limits. */
function margin(m: Measurement, v: number | null): number | null {
  if (v === null || !hasLimits(m)) return null;
  const lo = m.min !== undefined ? v - m.min : Infinity;
  const hi = m.max !== undefined ? m.max - v : Infinity;
  return Math.min(lo, hi);
}

/**
 * Compares a spec table with an earlier one, measurement by measurement (matched by id;
 * a measurement renamed since is still the same one). Says per measurement whether it now
 * passes where it failed ("fixed"), fails where it passed ("broke"), or moved towards or
 * away from its limits.
 */
export function specDeltas(measurements: Measurement[], now: RunResult[], beforeMeasurements: Measurement[], before: RunResult[]): SpecDeltaRow[] {
  const a = summarise(measurements, now).rows;
  const b = summarise(beforeMeasurements, before).rows;
  const ids = [...measurements.map((m) => m.id), ...beforeMeasurements.filter((m) => !measurements.some((x) => x.id === m.id)).map((m) => m.id)];
  return ids.map((id): SpecDeltaRow => {
    const m = measurements.find((x) => x.id === id) ?? beforeMeasurements.find((x) => x.id === id)!;
    const sa = a.find((r) => r.id === id);
    const sb = b.find((r) => r.id === id);
    const pick = (s: Summary | undefined) => (s && s.status !== "unknown" ? { typ: s.typ, worst: s.worst, status: s.status } : null);
    const na = pick(sa);
    const nb = pick(sb);
    const dTyp = na?.typ != null && nb?.typ != null ? na.typ - nb.typ : null;
    const dTypPercent = dTyp !== null && nb!.typ ? (100 * dTyp) / Math.abs(nb!.typ!) : null;
    const dWorst = na?.worst?.value != null && nb?.worst?.value != null ? na.worst.value - nb.worst.value : null;
    let change: SpecChange;
    if (!na && !nb) change = "unknown";
    else if (!nb) change = "new";
    else if (!na) change = measurements.some((x) => x.id === id) ? "unknown" : "gone";
    else if (nb.status === "fail" && na.status === "pass") change = "fixed";
    else if (nb.status === "pass" && na.status === "fail") change = "broke";
    else {
      const ma = margin(m, na.worst?.value ?? na.typ);
      const mb = margin(m, nb.worst?.value ?? nb.typ);
      const eps = 1e-9 * Math.max(Math.abs(ma ?? 0), Math.abs(mb ?? 0), 1e-30);
      change = ma === null || mb === null ? (dTyp === 0 || dTyp === null ? "same" : "unknown") : ma > mb + eps ? "better" : ma < mb - eps ? "worse" : "same";
    }
    return { id, name: m.name, unit: unitOf(m), now: na, before: nb, dTyp, dTypPercent, dWorst, change };
  });
}

/** One line for the user: "2 specs fixed, 1 broke; GAIN +3.1 dB". */
export function deltaVerdict(rows: SpecDeltaRow[]): string {
  const count = (c: SpecChange) => rows.filter((r) => r.change === c).length;
  const parts: string[] = [];
  const fixed = count("fixed");
  const broke = count("broke");
  if (fixed) parts.push(`${fixed} ${fixed === 1 ? "spec" : "specs"} now pass`);
  if (broke) parts.push(`${broke} now fail`);
  const better = count("better");
  const worse = count("worse");
  if (better) parts.push(`${better} closer to passing or with more margin`);
  if (worse) parts.push(`${worse} with less margin`);
  if (!parts.length) return rows.some((r) => r.dTyp) ? "No spec changed pass or fail" : "Nothing changed";
  return parts.join(", ");
}

// ---------- pinned run persistence ----------

export const PINNED_STORAGE_MAX_BYTES = 512 * 1024;

export const pinnedHistoryKey = (projectKey: string) => `latchworks:pinned-runs:${projectKey}`;

function minimalProjectSnapshot(p: Project, cellId: string): Project {
  const cell = p.cells.find((c) => c.id === cellId);
  return {
    format: p.format,
    name: p.name,
    pdk: p.pdk,
    corner: p.corner,
    cells: cell ? [{ ...cell, layout: undefined }] : [],
  };
}

/**
 * Serializes pinned spec entries and pinned wave run summaries (without waveform arrays)
 * bounded to `maxBytes` so localStorage quota is never exceeded.
 */
export function serializePinnedHistory(h: History, maxBytes = PINNED_STORAGE_MAX_BYTES): string {
  const waves: WaveRun[] = h.waves
    .filter((w) => w.pinned)
    .map((w) => ({ ...w, plots: [], size: 0, project: minimalProjectSnapshot(w.project, w.cellId) }));
  const specs: SpecRun[] = h.specs
    .filter((s) => s.pinned)
    .map((s) => ({ ...s, project: minimalProjectSnapshot(s.project, s.cellId) }));
  if (!waves.length && !specs.length) return "";
  // Drop oldest wave summaries first, then oldest spec entries until within maxBytes.
  while (waves.length || specs.length) {
    const json = JSON.stringify({ v: 1, waves, specs });
    if (json.length <= maxBytes) return json;
    if (waves.length) waves.pop();
    else specs.pop();
  }
  return "";
}

/** Restores pinned runs from a serialized string, returning emptyHistory() on invalid data. */
export function deserializePinnedHistory(raw: string | null | undefined): History {
  if (!raw) return emptyHistory();
  try {
    const parsed = JSON.parse(raw) as { v?: number; waves?: WaveRun[]; specs?: SpecRun[] };
    if (!parsed || typeof parsed !== "object") return emptyHistory();
    const waves: WaveRun[] = Array.isArray(parsed.waves)
      ? parsed.waves
          .filter((w) => w && typeof w.id === "string" && typeof w.cellId === "string" && typeof w.name === "string")
          .map((w) => ({ ...w, pinned: true, plots: [], size: 0 }))
      : [];
    const specs: SpecRun[] = Array.isArray(parsed.specs)
      ? parsed.specs
          .filter((s) => s && typeof s.id === "string" && typeof s.cellId === "string" && typeof s.name === "string" && Array.isArray(s.runs))
          .map((s) => ({ ...s, pinned: true }))
      : [];
    return { waves, specs };
  } catch {
    return emptyHistory();
  }
}

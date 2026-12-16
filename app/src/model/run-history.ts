// Earlier runs of a cell, kept so the user can overlay an earlier run's waveforms on the
// current one and see what a change did to the specs ("what did that W change do").
//
// Pure: the app's store (app/src/run-history-store.ts) holds a History and applies these.
// Waveform runs hold the simulator's values, so they are bounded twice: a few unpinned runs
// per cell, and a total number of values across all of them. Pinned runs are kept until
// unpinned or removed, up to a few per cell. Spec tables are small (one number per
// measurement and condition) and are kept in larger numbers.

import type { PlotData } from "../bridge.ts";
import { decodeFrame, encodeFrame, type FrameColumn } from "../../../core/wire.ts";
import type { ResultSet } from "./results.ts";
import type { SweepInfo } from "./run.ts";
import { hasLimits, summarise, unitOf, type RunResult, type Summary } from "./specs.ts";
import type { Measurement, Project, SimSettings } from "../../../core/model/types.ts";
import type { RunVersions } from "../../../core/version-pins.ts";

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
  /** What made it: the app, the PDK and the simulator (core/version-pins.ts); absent in runs kept before it was recorded. */
  versions?: RunVersions;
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
  /** What made it (see WaveRun.versions). */
  versions?: RunVersions;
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
export function overlaySets(current: ResultSet[], earlier: ResultSet[], label: string, ghost = false): ResultSet[] {
  return current.map((set) => {
    const old = earlier.find((e) => e.kind === set.kind);
    if (!old || old.x.unit !== set.x.unit || old.x.name !== set.x.name || set.kind === "op") return set;
    const tag = (base: string, l: string) => (l ? `${base}: ${l}` : base);
    const families = [...set.families.map((f) => ({ ...f, label: tag(NOW_LABEL, f.label) })), ...old.families.map((f) => ({ ...f, label: tag(label, f.label), ...(ghost ? { ghost: true } : {}) }))];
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

// ---------- kept in the project folder ----------
//
// The history is written to `.latchworks/runs/` in the project folder (beside the cell
// snapshots in `.latchworks/history/`), so it survives closing the app:
//
//   index.json      every kept run: names, pins, the spec tables, what each was run on
//   <run id>.bin    one waveform run's values, the same frame as a simulation result
//                   (core/wire.ts: JSON header, then the raw 64-bit values), gzipped
//
// A run with more than RUN_STORE.maxValues values is kept as a summary only (name, time,
// settings, what changed since), as is a large result whose columns can no longer be read.

export const RUN_STORE = {
  /** Values of one waveform run written to disk at most: 4e6 is 32 MB before compression. */
  maxValues: 4e6,
  index: "index.json",
};

/** File holding a waveform run's values; null for an id that is not a plain name. */
export const runDataFile = (id: string) => (/^[A-Za-z0-9_-]+$/.test(id) ? `${id}.bin` : null);

/** True for the names `.latchworks/runs/` may hold. */
export const isRunStoreName = (name: string) => name === RUN_STORE.index || /^[A-Za-z0-9_-]+\.bin$/.test(name);

/** The project as a run saw it, cut to the run's cell (enough to say what changed since). */
function cellSnapshot(p: Project, cellId: string): Project {
  const cell = p.cells.find((c) => c.id === cellId);
  return { format: p.format, name: p.name, pdk: p.pdk, corner: p.corner, cells: cell ? [{ ...cell, layout: undefined }] : [] } as Project;
}

/** Index of the kept runs. `stored` names the waveform runs whose values are (or will be) on disk. */
export function runIndexJson(h: History, stored: (w: WaveRun) => boolean): string {
  const waves = h.waves.map((w) => ({ ...w, plots: [], size: 0, data: stored(w), project: cellSnapshot(w.project, w.cellId) }));
  const specs = h.specs.map((s) => ({ ...s, project: cellSnapshot(s.project, s.cellId) }));
  return JSON.stringify({ v: 2, waves, specs });
}

/** Reads an index back: the runs (waveform runs without their values) and which have values on disk. */
export function parseRunIndex(text: string | null | undefined): { history: History; withData: string[] } {
  const none = { history: emptyHistory(), withData: [] };
  if (!text) return none;
  try {
    const parsed = JSON.parse(text) as { waves?: (WaveRun & { data?: boolean })[]; specs?: SpecRun[] };
    if (!parsed || typeof parsed !== "object") return none;
    const ok = (r: { id?: unknown; cellId?: unknown; name?: unknown } | null) => !!r && typeof r.id === "string" && typeof r.cellId === "string" && typeof r.name === "string";
    const raw = Array.isArray(parsed.waves) ? parsed.waves.filter(ok) : [];
    const waves: WaveRun[] = raw.map(({ data: _data, ...w }) => ({ ...w, pinned: !!w.pinned, plots: [], size: 0, sweep: w.sweep ?? null, ran: w.ran ?? null }));
    const specs: SpecRun[] = Array.isArray(parsed.specs) ? parsed.specs.filter((s) => ok(s) && Array.isArray(s.runs)).map((s) => ({ ...s, pinned: !!s.pinned })) : [];
    return { history: { waves, specs }, withData: raw.filter((w) => w.data && runDataFile(w.id)).map((w) => w.id) };
  } catch {
    return none;
  }
}

interface StoredPlot {
  name: string;
  vars: { name: string; type: string }[];
  points: number;
  complex: boolean;
  run?: PlotData["run"];
}

/** A waveform run's values as one frame (every column must have been fetched). */
export function encodeRunPlots(plots: PlotData[]): Uint8Array {
  const columns: FrameColumn[] = [];
  const data: Float64Array[] = [];
  plots.forEach((p, plot) => {
    p.data.forEach((d, variable) => (columns.push({ plot, variable, length: d.length }), data.push(d)));
    p.imag?.forEach((d, variable) => (columns.push({ plot, variable, imag: true, length: d.length }), data.push(d)));
  });
  const header = { v: 1, plots: plots.map((p): StoredPlot => ({ name: p.name, vars: p.vars, points: p.points, complex: !!p.imag, ...(p.run ? { run: p.run } : {}) })), columns };
  return encodeFrame(header, data);
}

export function decodeRunPlots(bytes: Uint8Array): PlotData[] {
  const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? (bytes.buffer as ArrayBuffer) : (bytes.slice().buffer as ArrayBuffer);
  const { header, columns } = decodeFrame<{ plots: StoredPlot[]; columns: FrameColumn[] }>(buffer);
  const plots: PlotData[] = header.plots.map((p) => ({ name: p.name, vars: p.vars, points: p.points, data: p.vars.map(() => new Float64Array(0)), ...(p.complex ? { imag: p.vars.map(() => new Float64Array(0)) } : {}), ...(p.run ? { run: p.run } : {}) }));
  header.columns.forEach((c, i) => {
    const p = plots[c.plot];
    if (!p) throw new Error("The saved run is damaged");
    (c.imag ? p.imag! : p.data)[c.variable] = columns[i];
  });
  return plots;
}

const GZIP = [0x1f, 0x8b];

/** Gzips where the platform can (every current browser, WebView and Node); otherwise the bytes as they are. */
export async function packRun(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === "undefined") return bytes;
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function unpackRun(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes[0] !== GZIP[0] || bytes[1] !== GZIP[1]) return bytes;
  if (typeof DecompressionStream === "undefined") throw new Error("This system cannot read compressed runs");
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Earlier versions kept pinned runs (without their values) in the browser's storage; a
// project opened for the first time since moves them into its folder.

export const pinnedHistoryKey = (projectKey: string) => `latchworks:pinned-runs:${projectKey}`;

/** Restores the runs an earlier version kept in the browser's storage; emptyHistory() on bad data. */
export function deserializePinnedHistory(raw: string | null | undefined): History {
  const { history } = parseRunIndex(raw);
  return { waves: history.waves.map((w) => ({ ...w, pinned: true })), specs: history.specs.map((s) => ({ ...s, pinned: true })) };
}

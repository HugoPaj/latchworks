// Simulator plots -> what the result viewer shows: one result set per analysis, each a
// list of families (one per sweep point, Monte Carlo run or second DC variable) sharing
// the same signals.

import { backend, type PlotData } from "../bridge.ts";
import type { SweepInfo } from "./run.ts";
import type { SimSettings } from "../../../core/model/types.ts";

export type ResultKind = "tran" | "dc" | "ac" | "noise" | "op" | "stb" | "sp" | "hb";

export const RESULT_LABEL: Record<ResultKind, string> = {
  tran: "Transient",
  dc: "DC sweep",
  ac: "AC",
  noise: "Noise",
  op: "Operating point",
  stb: "Stability",
  sp: "S-parameters",
  hb: "Harmonic balance",
};

/** Which analysis wrote a plot, from the name the simulator gives it. */
export function plotKind(p: PlotData): ResultKind | "noise-total" | "pz" | null {
  const n = p.name.toLowerCase();
  if (n.startsWith("transient")) return "tran";
  if (n.startsWith("operating point")) return "op";
  if (n.startsWith("dc transfer")) return "dc";
  if (n.startsWith("ac analysis")) return "ac";
  if (n.startsWith("noise spectral")) return "noise";
  if (n.startsWith("integrated noise")) return "noise-total";
  if (n.startsWith("stability")) return "stb";
  if (n.startsWith("sp analysis")) return "sp";
  if (n.startsWith("harmonic balance")) return "hb";
  if (n.startsWith("pole-zero")) return "pz";
  return null;
}

// ---------- reading plots ----------
//
// Signal values are Float64Arrays holding exactly what the simulator wrote. In a large
// result only the first signal of each plot (time, frequency or the swept value) arrives
// with the result; the others are fetched when something asks for them. Code outside this
// file should read plots through these functions rather than indexing `plot.data`.

/** Position of a variable in a plot, or -1. Names are lower case, as the simulator writes them: "v(out)", "i(vv1)". */
export const variableIndex = (p: PlotData, name: string) => p.vars.findIndex((v) => v.name === name);

/** True when the values of variable `index` are here (always, except in large results). */
export const isFetched = (p: PlotData, index: number) => !p.pending || !p.pending.missing.includes(index);

/** Values of a variable; null when the plot has no such variable or its values have not been fetched yet (see `fetchColumns`). */
export function column(p: PlotData, name: string): Float64Array | null {
  const i = variableIndex(p, name);
  return i >= 0 && isFetched(p, i) ? p.data[i] : null;
}

/** Imaginary parts of a variable of a complex (AC) plot, under the same rules as `column`. */
export function imagColumn(p: PlotData, name: string): Float64Array | null {
  const i = variableIndex(p, name);
  return i >= 0 && p.imag && isFetched(p, i) ? p.imag[i] : null;
}

/** The plot's first variable: time, frequency or the swept value. Always present. */
export const sweepColumn = (p: PlotData): Float64Array => p.data[0];

/** First value of a variable, e.g. a node voltage of an operating point; null when absent or not fetched. */
export function scalar(p: PlotData, name: string): number | null {
  const c = column(p, name);
  return c && c.length ? c[0] : null;
}

/** Names among `names` whose values are not here yet in at least one of the plots. */
export function unfetched(plots: PlotData[], names: Iterable<string>): string[] {
  return [...names].filter((n) =>
    plots.some((p) => {
      const i = variableIndex(p, n);
      return i >= 0 && !isFetched(p, i);
    }),
  );
}

/**
 * Fetches the named variables wherever they are missing. Resolves to the same array when
 * nothing was missing, otherwise to a new array in which the affected plots are replaced
 * by copies holding the values; the originals are not changed.
 */
export async function fetchColumns(plots: PlotData[], names: Iterable<string>): Promise<PlotData[]> {
  const want = [...names];
  const jobs: Promise<void>[] = [];
  const next = [...plots];
  let api: Awaited<ReturnType<typeof backend>> | null = null;
  for (let k = 0; k < plots.length; k++) {
    const p = plots[k];
    if (!p.pending) continue;
    const vars = want.map((n) => variableIndex(p, n)).filter((i) => i >= 0 && !isFetched(p, i));
    if (!vars.length) continue;
    api ??= await backend();
    jobs.push(api.columns(p, [...new Set(vars)]).then((filled) => void (next[k] = filled)));
  }
  if (!jobs.length) return plots;
  await Promise.all(jobs);
  return next;
}

/** Ids under which the backend keeps the large results among these plots. */
export const resultIds = (plots: PlotData[]) => [...new Set(plots.flatMap((p) => (p.pending ? [p.pending.result] : [])))];

export interface Family {
  /** Text for the legend, e.g. "85 °C" or "run 3"; empty when there is only one family. */
  label: string;
  value: number | null;
  x: Float64Array;
  /** Variable name (as the simulator writes it, lower case) -> values. Holds the variables whose values are here. */
  columns: Map<string, { re: Float64Array; im?: Float64Array }>;
  /** Large results: variables that exist but whose values have not been fetched yet. */
  pending?: string[];
  /** Noise only: the simulator's own totals over the whole frequency range. */
  totals?: Record<string, number>;
  /** An earlier run drawn dimmed under the current one, in its colours (the previous tuning run). */
  ghost?: boolean;
}

export interface ResultSet {
  kind: ResultKind;
  x: { name: string; unit: string; log: boolean };
  /** What distinguishes the families, e.g. "Temperature" or "Monte Carlo run"; null for a single family. */
  familyName: string | null;
  families: Family[];
  /** Variables present in every family, without the x variable. */
  variables: string[];
  /** Harmonic balance: the tone frequencies that were run, the fundamental first. */
  tones?: number[];
}

/** Variables the viewer derives from S-parameters (mixed-mode, Z / Y, passive L, C, Q): see ui/wave-rf.ts. */
export const isRfDerived = (name: string) => /^(?:s(?:dd|cc|cd|dc)|[zy](?:re|im))_\d+_\d+$/.test(name) || ["rf_cmrr", "rf_leff", "rf_ceff", "rf_q", "rf_zin_re", "rf_zin_im"].includes(name);

/** The variable a trace (a net name, or a literal such as "i(vv1)", "s_2_1", "loop_gain") refers to. */
export const traceVariable = (trace: string) =>
  trace.startsWith("=") ||
  isRfDerived(trace) ||
  /^[a-z_@]+\(.*\)$/.test(trace) ||
  trace.startsWith("@") ||
  trace.includes("_spectrum") ||
  /^s_\d+_\d+$/.test(trace) ||
  trace === "loop_gain" ||
  trace === "nf" ||
  trace === "nfmin" ||
  trace === "phase_noise"
    ? trace
    : `v(${trace})`;

/** Unit of a variable, from its name. */
export function variableUnit(name: string): string {
  if (name.endsWith("_spectrum")) return "V/√Hz";
  if (name === "phase_noise") return "dBc/Hz";
  if (name === "nf" || name === "nfmin" || name === "rf_cmrr") return "dB";
  if (/^s(?:dd|cc|cd|dc)?_\d+_\d+$/.test(name) || name === "loop_gain" || name === "rf_q") return "";
  if (/^z(?:re|im)_/.test(name) || name === "rf_zin_re" || name === "rf_zin_im") return "Ω";
  if (/^y(?:re|im)_/.test(name)) return "S";
  if (name === "rf_leff") return "H";
  if (name === "rf_ceff") return "F";
  if (name.startsWith("i(") || name.startsWith("@")) return "A";
  return "V";
}

/**
 * How a variable is shown: "v(out)" -> "OUT", a block's net "v(xx1.n1)" -> "X1/N1" (its instance
 * path without the netlister's "x"), "i(vv1)" -> "I(V1)", "s_2_1" -> "S21", "loop_gain" -> "Loop gain".
 */
export function variableLabel(name: string): string {
  if (name.startsWith("=")) return name.slice(1).trim();
  if (name === "onoise_spectrum") return "Output noise";
  if (name === "inoise_spectrum") return "Input-referred noise";
  if (name === "loop_gain") return "Loop gain";
  if (name === "nf") return "Noise figure (NF)";
  if (name === "nfmin") return "Minimum NF (NFmin)";
  if (name === "phase_noise") return "Phase noise L(f)";
  const sp = /^s_(\d+)_(\d+)$/.exec(name);
  if (sp) return `S${sp[1]}${sp[2]}`;
  const mm = /^s(dd|cc|cd|dc)_(\d+)_(\d+)$/.exec(name);
  if (mm) return `S${mm[1]}${mm[2]}${mm[3]}`;
  const zy = /^([zy])(re|im)_(\d+)_(\d+)$/.exec(name);
  if (zy) return `${zy[2] === "re" ? "Re" : "Im"} ${zy[1].toUpperCase()}${zy[3]}${zy[4]}`;
  if (name === "rf_cmrr") return "CMRR";
  if (name === "rf_leff") return "L_eff";
  if (name === "rf_ceff") return "C_eff";
  if (name === "rf_q") return "Q";
  if (name === "rf_zin_re") return "Re Zin";
  if (name === "rf_zin_im") return "Im Zin";
  const h = /^v\(((?:x[^.()]+\.)+)([^.()]+)\)$/.exec(name);
  if (h) return [...h[1].slice(0, -1).split(".").map((x) => x.slice(1)), h[2]].join("/").toUpperCase();
  const v = /^v\((.*)\)$/.exec(name);
  if (v) return v[1].toUpperCase();
  const xi = /^i\(x([^:)]+):(\d+)\)$/.exec(name);
  if (xi) return `I(${xi[1].toUpperCase()}:${xi[2]})`;
  const pi = /^i\(@([rcl])([^[]+)\[i\]\)$/.exec(name) ?? /^@([rcl])([^[]+)\[i\]$/.exec(name);
  if (pi) return `I(${pi[2].toUpperCase()})`;
  const i = /^i\(v(.*)\)$/.exec(name);
  if (i) return `I(${i[1].toUpperCase()})`;
  return name.toUpperCase();
}

/** Variables a user can plot: net voltages (including probed hierarchical block nets), source/pin currents, S-parameters, loop gain, noise. */
export const isUserVariable = (name: string) =>
  /^v\([^.#@)]+\)$/.test(name) ||
  /^v\((?:x[a-z0-9_]+\.)+[a-z0-9_]+\)$/.test(name) ||
  /^i\(v[^.#)]+\)$/.test(name) ||
  /^i\(x[^.#)]+:\d+\)$/.test(name) ||
  /^i\(@[rcl][^[]+\[i\]\)$/.test(name) ||
  /^@[rcl][^[]+\[i\]$/.test(name) ||
  /^s_\d+_\d+$/.test(name) ||
  isRfDerived(name) ||
  name === "loop_gain" ||
  name === "nf" ||
  name === "nfmin" ||
  name === "phase_noise" ||
  name.endsWith("_spectrum");

function columnsOf(p: PlotData, from = 0, to = p.points): Map<string, { re: Float64Array; im?: Float64Array }> {
  const whole = from === 0 && to === p.points;
  // A view, not a copy: the values stay where the result message put them.
  const cut = (a: Float64Array) => (whole ? a : a.subarray(from, to));
  const out = new Map<string, { re: Float64Array; im?: Float64Array }>();
  for (let i = 1; i < p.vars.length; i++) if (isFetched(p, i)) out.set(p.vars[i].name, { re: cut(p.data[i]), ...(p.imag ? { im: cut(p.imag[i]) } : {}) });
  return out;
}

/** Variables of a plot whose values have not been fetched; nothing when there are none. */
function pendingOf(p: PlotData): { pending?: string[] } {
  const names = p.pending ? p.pending.missing.filter((i) => i > 0).map((i) => p.vars[i].name) : [];
  return names.length ? { pending: names } : {};
}

/** What a swept source is measured in, when the caller does not say: temperature in °C, sources in volts. */
const sweepUnit = (source: string) => (source === "temp" ? "°C" : "V");
/** The same, read from how the simulator typed the swept variable of a DC plot. */
const typeUnit = (type: string | undefined) => (type === "current" ? "A" : type === "voltage" ? "V" : /temp/i.test(type ?? "") ? "°C" : null);
const sweepName = (source: string) => (source === "temp" ? "Temperature" : source.startsWith("supply_") ? "Supply" : source.toUpperCase());
const short = (v: number) => String(Number(v.toPrecision(6)));
/** A stepped value for a legend: "0.9 V", "27 °C", "20 µA". */
function fmtSweep(v: number, unit: string): string {
  if (unit !== "A" || v === 0) return `${short(v)} ${unit}`;
  const steps: [number, string][] = [[1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"], [1e-15, "f"]];
  const [scale, prefix] = steps.find(([s]) => Math.abs(v) >= s * 0.9999) ?? steps[steps.length - 1];
  return `${short(v / scale)} ${prefix}${unit}`;
}

/**
 * Groups the plots of one Simulate press into result sets. `sweep` describes the outer
 * sweep or Monte Carlo runs, when there were any; `sim` are the settings that were run.
 */
export function resultSets(plots: PlotData[], sweep: SweepInfo | null, sim: SimSettings | null, unitOf: (source: string) => string = sweepUnit): ResultSet[] {
  const sets: ResultSet[] = [];
  const of = (kind: ResultKind | "noise-total") => plots.filter((p) => plotKind(p) === kind);
  const outerName = sweep ? (sweep.outer ? `${sweep.label}, ${sweep.outer.label}` : sweep.label) : null;
  const outerLabel = (p: PlotData) => p.run?.label ?? "";
  const has = (f: Family, v: string) => f.columns.has(v) || !!f.pending?.includes(v);
  const common = (families: Family[]) => (families.length ? [...families[0].columns.keys(), ...(families[0].pending ?? [])].filter((v) => families.every((f) => has(f, v))) : []);
  const push = (kind: ResultKind, x: ResultSet["x"], familyName: string | null, families: Family[]) => {
    if (families.length) sets.push({ kind, x, familyName: families.length > 1 ? familyName : null, families, variables: common(families) });
  };

  push("tran", { name: "Time", unit: "s", log: false }, outerName, of("tran").map((p) => ({ label: outerLabel(p), value: p.run?.value ?? null, x: p.data[0], columns: columnsOf(p), ...pendingOf(p) })));

  // DC sweep: a second swept variable makes the first restart; each pass is a family.
  const dc = of("dc");
  if (dc.length) {
    const second = sim?.dc?.second?.on ? sim.dc.second : null;
    const families: Family[] = [];
    for (const p of dc) {
      const x = p.data[0];
      const starts = [0];
      if (second) for (let i = 1; i < x.length; i++) if (x[i] === x[0]) starts.push(i);
      starts.forEach((from, k) => {
        const to = starts[k + 1] ?? x.length;
        const value = second ? second.start + k * (second.stop < second.start ? -second.step : second.step) : p.run?.value ?? null;
        const inner = second ? fmtSweep(value!, unitOf(second.source)) : "";
        families.push({ label: [outerLabel(p), inner].filter(Boolean).join(", "), value, x: x.subarray(from, to), columns: columnsOf(p, from, to), ...pendingOf(p) });
      });
    }
    const src = sim?.dc?.source ?? "";
    const names = [outerName, second ? sweepName(second.source) : null].filter(Boolean).join(", ");
    // The simulator says whether the swept variable is a voltage, a current or the temperature.
    push("dc", { name: sweepName(src), unit: typeUnit(dc[0].vars[0]?.type) ?? unitOf(src), log: false }, names || null, families);
  }

  const acLog = sim?.ac ? sim.ac.scale !== "lin" : true;
  push("ac", { name: "Frequency", unit: "Hz", log: acLog }, outerName, of("ac").map((p) => ({ label: outerLabel(p), value: p.run?.value ?? null, x: p.data[0], columns: columnsOf(p), ...pendingOf(p) })));

  const stbLog = sim?.stb ? sim.stb.scale !== "lin" : true;
  push("stb", { name: "Frequency", unit: "Hz", log: stbLog }, outerName, of("stb").map((p) => ({ label: outerLabel(p), value: p.run?.value ?? null, x: p.data[0], columns: columnsOf(p), ...pendingOf(p) })));

  const spLog = sim?.sp ? sim.sp.scale !== "lin" : true;
  push("sp", { name: "Frequency", unit: "Hz", log: spLog }, outerName, of("sp").map((p) => ({ label: outerLabel(p), value: p.run?.value ?? null, x: p.data[0], columns: columnsOf(p), ...pendingOf(p) })));

  // Harmonic balance: one-sided peak phasors at DC and every mixing product (core/harmonic-balance.ts).
  push("hb", { name: "Frequency", unit: "Hz", log: false }, outerName, of("hb").map((p) => ({ label: outerLabel(p), value: p.run?.value ?? null, x: p.data[0], columns: columnsOf(p), ...pendingOf(p) })));
  const hbSet = sets.find((x) => x.kind === "hb");
  if (hbSet && sim?.hb) hbSet.tones = sim.hb.f2 ? [sim.hb.f1, sim.hb.f2] : [sim.hb.f1];

  const totals = of("noise-total");
  const noiseLog = sim?.noise ? sim.noise.scale !== "lin" : true;
  push(
    "noise",
    { name: of("noise").some((p) => p.vars.some((v) => v.name === "phase_noise")) ? "Offset frequency" : "Frequency", unit: "Hz", log: noiseLog },
    outerName,
    of("noise").map((p, i) => {
      const t = totals.find((q) => (q.run?.index ?? 0) === (p.run?.index ?? 0)) ?? totals[i];
      const family: Family = { label: outerLabel(p), value: p.run?.value ?? null, x: p.data[0], columns: columnsOf(p), ...pendingOf(p) };
      // The totals are written as v(onoise_total) and v(inoise_total).
      if (t) family.totals = Object.fromEntries(t.vars.map((v, k) => [v.name.replace(/^v\((.*)\)$/, "$1"), t.data[k][0]]));
      return family;
    }),
  );

  // Operating points of a sweep become curves against the swept value.
  const op = of("op");
  if (op.length > 1 && sweep) {
    const names = op[0].vars.map((v) => v.name).filter((n) => op.every((p) => p.vars.some((v) => v.name === n)));
    // A nested sweep: one curve per outer value, against the inner value.
    const groups = new Map<string, { value: number | null; plots: PlotData[] }>();
    for (const p of op) {
      const key = sweep.outer && p.run?.outer ? p.run.outer.label : "";
      const g = groups.get(key) ?? { value: sweep.outer ? p.run?.outer?.value ?? null : null, plots: [] };
      g.plots.push(p);
      groups.set(key, g);
    }
    const families: Family[] = [...groups].map(([label, g]) => {
      const columns = new Map<string, { re: Float64Array }>();
      for (const n of names) columns.set(n, { re: Float64Array.from(g.plots, (p) => scalar(p, n) ?? NaN) });
      return { label, value: g.value, x: Float64Array.from(g.plots, (p) => p.run?.value ?? 0), columns };
    });
    sets.push({
      kind: "op",
      x: { name: sweep.label, unit: sweep.unit, log: false },
      familyName: families.length > 1 && sweep.outer ? sweep.outer.label : null,
      families,
      variables: names,
    });
  }
  return sets;
}

// ---------- reading plots ----------
// Code outside the result viewer reads plots through these, so it does not depend on how
// the values are stored.

/** Position of a variable in a plot, or -1. Names are as the simulator writes them, in lower case. */
export function plotIndex(p: PlotData, name: string): number {
  return p.vars.findIndex((v) => v.name === name);
}

/** How many points a plot has. */
export function plotLength(p: PlotData): number {
  return p.data[0]?.length ?? 0;
}

/** One value of a variable (the first point unless `at` is given), or undefined when the plot does not have it. */
export function plotValue(p: PlotData, name: string, at = 0): number | undefined {
  const i = plotIndex(p, name);
  if (i < 0) return undefined;
  const v = p.data[i]?.[at];
  return typeof v === "number" ? v : undefined;
}

/** A function that looks up the first value of variables of one plot, quickly, for many names. */
export function plotLookup(p: PlotData): (name: string) => number | undefined {
  const index = new Map(p.vars.map((v, i) => [v.name, i]));
  return (name) => {
    const i = index.get(name);
    const v = i === undefined ? undefined : p.data[i]?.[0];
    return typeof v === "number" ? v : undefined;
  };
}

/** The operating point of a single run: variable name -> value. Null when there is none. */
export function opPoint(plots: PlotData[]): Map<string, number> | null {
  const p = plots.find((q) => plotKind(q) === "op");
  if (!p) return null;
  const out = new Map<string, number>();
  p.vars.forEach((v, i) => out.set(v.name, p.data[i][0]));
  return out;
}

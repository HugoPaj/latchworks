// Simulator plots -> what the result viewer shows: one result set per analysis, each a
// list of families (one per sweep point, Monte Carlo run or second DC variable) sharing
// the same signals.

import type { PlotData } from "../bridge.ts";
import type { SweepInfo } from "./run.ts";
import type { SimSettings } from "./types.ts";

export type ResultKind = "tran" | "dc" | "ac" | "noise" | "op";

export const RESULT_LABEL: Record<ResultKind, string> = {
  tran: "Transient",
  dc: "DC sweep",
  ac: "AC",
  noise: "Noise",
  op: "Operating point",
};

/** Which analysis wrote a plot, from the name the simulator gives it. */
export function plotKind(p: PlotData): ResultKind | "noise-total" | null {
  const n = p.name.toLowerCase();
  if (n.startsWith("transient")) return "tran";
  if (n.startsWith("operating point")) return "op";
  if (n.startsWith("dc transfer")) return "dc";
  if (n.startsWith("ac analysis")) return "ac";
  if (n.startsWith("noise spectral")) return "noise";
  if (n.startsWith("integrated noise")) return "noise-total";
  return null;
}

export interface Family {
  /** Text for the legend, e.g. "85 °C" or "run 3"; empty when there is only one family. */
  label: string;
  value: number | null;
  x: number[];
  /** Variable name (as the simulator writes it, lower case) -> values. */
  columns: Map<string, { re: number[]; im?: number[] }>;
  /** Noise only: the simulator's own totals over the whole frequency range. */
  totals?: Record<string, number>;
}

export interface ResultSet {
  kind: ResultKind;
  x: { name: string; unit: string; log: boolean };
  /** What distinguishes the families, e.g. "Temperature" or "Monte Carlo run"; null for a single family. */
  familyName: string | null;
  families: Family[];
  /** Variables present in every family, without the x variable. */
  variables: string[];
}

/** The variable a trace (a net name, or a literal such as "i(vv1)") refers to. */
export const traceVariable = (trace: string) => (/^[a-z_@]+\(.*\)$/.test(trace) || trace.includes("_spectrum") ? trace : `v(${trace})`);

/** Unit of a variable, from its name. */
export function variableUnit(name: string): string {
  if (name.endsWith("_spectrum")) return "V/√Hz";
  if (name.startsWith("i(") || name.startsWith("@")) return "A";
  return "V";
}

/** How a variable is shown: "v(out)" -> "OUT", "i(vv1)" -> "I(V1)". */
export function variableLabel(name: string): string {
  if (name === "onoise_spectrum") return "Output noise";
  if (name === "inoise_spectrum") return "Input-referred noise";
  const v = /^v\((.*)\)$/.exec(name);
  if (v) return v[1].toUpperCase();
  const i = /^i\(v(.*)\)$/.exec(name);
  if (i) return `I(${i[1].toUpperCase()})`;
  return name.toUpperCase();
}

/** Variables a user can plot: net voltages and source currents, not model internals. */
export const isUserVariable = (name: string) => /^v\([^.#@)]+\)$/.test(name) || /^i\(v[^.#)]+\)$/.test(name) || name.endsWith("_spectrum");

function columnsOf(p: PlotData, from = 0, to = p.data[0]?.length ?? 0): Map<string, { re: number[]; im?: number[] }> {
  const whole = from === 0 && to === (p.data[0]?.length ?? 0);
  const cut = (a: number[]) => (whole ? a : a.slice(from, to));
  const out = new Map<string, { re: number[]; im?: number[] }>();
  for (let i = 1; i < p.vars.length; i++) out.set(p.vars[i].name, { re: cut(p.data[i]), ...(p.imag ? { im: cut(p.imag[i]) } : {}) });
  return out;
}

const sweepUnit = (source: string) => (source === "temp" ? "°C" : "V");
const sweepName = (source: string) => (source === "temp" ? "Temperature" : source.startsWith("supply_") ? "Supply" : source.toUpperCase());
const short = (v: number) => String(Number(v.toPrecision(6)));

/**
 * Groups the plots of one Simulate press into result sets. `sweep` describes the outer
 * sweep or Monte Carlo runs, when there were any; `sim` are the settings that were run.
 */
export function resultSets(plots: PlotData[], sweep: SweepInfo | null, sim: SimSettings | null): ResultSet[] {
  const sets: ResultSet[] = [];
  const of = (kind: ResultKind | "noise-total") => plots.filter((p) => plotKind(p) === kind);
  const outerName = sweep ? sweep.label : null;
  const outerLabel = (p: PlotData) => p.run?.label ?? "";
  const common = (families: Family[]) => (families.length ? [...families[0].columns.keys()].filter((v) => families.every((f) => f.columns.has(v))) : []);
  const push = (kind: ResultKind, x: ResultSet["x"], familyName: string | null, families: Family[]) => {
    if (families.length) sets.push({ kind, x, familyName: families.length > 1 ? familyName : null, families, variables: common(families) });
  };

  push("tran", { name: "Time", unit: "s", log: false }, outerName, of("tran").map((p) => ({ label: outerLabel(p), value: p.run?.value ?? null, x: p.data[0], columns: columnsOf(p) })));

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
        const inner = second ? `${short(value!)} ${sweepUnit(second.source)}` : "";
        families.push({ label: [outerLabel(p), inner].filter(Boolean).join(", "), value, x: x.slice(from, to), columns: columnsOf(p, from, to) });
      });
    }
    const src = sim?.dc?.source ?? "";
    const names = [outerName, second ? sweepName(second.source) : null].filter(Boolean).join(", ");
    push("dc", { name: sweepName(src), unit: sweepUnit(src), log: false }, names || null, families);
  }

  const acLog = sim?.ac ? sim.ac.scale !== "lin" : true;
  push("ac", { name: "Frequency", unit: "Hz", log: acLog }, outerName, of("ac").map((p) => ({ label: outerLabel(p), value: p.run?.value ?? null, x: p.data[0], columns: columnsOf(p) })));

  const totals = of("noise-total");
  const noiseLog = sim?.noise ? sim.noise.scale !== "lin" : true;
  push(
    "noise",
    { name: "Frequency", unit: "Hz", log: noiseLog },
    outerName,
    of("noise").map((p, i) => {
      const t = totals.find((q) => (q.run?.index ?? 0) === (p.run?.index ?? 0)) ?? totals[i];
      const family: Family = { label: outerLabel(p), value: p.run?.value ?? null, x: p.data[0], columns: columnsOf(p) };
      // The totals are written as v(onoise_total) and v(inoise_total).
      if (t) family.totals = Object.fromEntries(t.vars.map((v, k) => [v.name.replace(/^v\((.*)\)$/, "$1"), t.data[k][0]]));
      return family;
    }),
  );

  // Operating points of a sweep become curves against the swept value.
  const op = of("op");
  if (op.length > 1 && sweep) {
    const names = op[0].vars.map((v) => v.name).filter((n) => op.every((p) => p.vars.some((v) => v.name === n)));
    const columns = new Map<string, { re: number[] }>();
    for (const n of names) columns.set(n, { re: op.map((p) => p.data[p.vars.findIndex((v) => v.name === n)][0]) });
    sets.push({
      kind: "op",
      x: { name: sweep.label, unit: sweep.unit, log: false },
      familyName: null,
      families: [{ label: "", value: null, x: op.map((p) => p.run?.value ?? 0), columns }],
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

// What the result viewer draws and measures for one result set: lanes of curves in plot
// coordinates (log10 where an axis is logarithmic), and the measurement table.

import { acMeasures, bode, delays, integrateNoise, stats } from "../../../core/measure.ts";
import { isUserVariable, traceVariable, variableLabel, variableUnit, type ResultSet } from "../model/results.ts";
import { eng } from "./format.ts";

export interface Curve {
  key: string;
  /** Index of the signal among the shown signals; picks the colour. */
  signal: number;
  family: number;
  /** "OUT", or for AC "OUT gain" / "OUT phase". */
  label: string;
  familyLabel: string;
  /** Unit of the value as shown: "V", "A", "dB", "°", "V/√Hz". */
  unit: string;
  role: "value" | "gain" | "phase";
  /** Plot coordinates: log10 of the value where the axis is logarithmic. Ascending in x. */
  x: Float64Array;
  y: Float64Array;
  /**
   * The same points in real units, for measurements and export. Where no conversion is
   * needed these are the result's own arrays, not copies.
   */
  rx: Float64Array;
  ry: Float64Array;
}

export interface Lane {
  title: string;
  unit: string;
  log: boolean;
  curves: Curve[];
}

const log10 = (v: number) => Math.log10(Math.max(v, 1e-300));

/** Signals shown for a set: the chosen traces that exist in it; noise always shows its two densities. */
export function shownVariables(set: ResultSet, traces: string[]): string[] {
  if (set.kind === "noise") return ["onoise_spectrum", "inoise_spectrum"].filter((v) => set.variables.includes(v));
  const have = new Set(set.variables);
  return traces.map(traceVariable).filter((v) => have.has(v));
}

/** Variables that can still be added to the plot. */
export function addableVariables(set: ResultSet, traces: string[]): { trace: string; label: string }[] {
  if (set.kind === "noise") return [];
  const shown = new Set(shownVariables(set, traces));
  return set.variables
    .filter((v) => isUserVariable(v) && !shown.has(v))
    .map((v) => ({ trace: /^v\((.*)\)$/.exec(v)?.[1] ?? v, label: variableLabel(v) }));
}

export function buildLanes(set: ResultSet, traces: string[], stacked: boolean): Lane[] {
  const vars = shownVariables(set, traces);
  const curves: Curve[] = [];
  set.families.forEach((fam, f) => {
    // DC sweeps may run downwards; the viewer wants x ascending.
    const flip = fam.x.length > 1 && fam.x[0] > fam.x[fam.x.length - 1];
    const order = (a: Float64Array) => (flip ? Float64Array.from(a).reverse() : a);
    const rx = order(fam.x);
    const x = set.x.log ? rx.map(log10) : rx;
    vars.forEach((name, s) => {
      const col = fam.columns.get(name);
      if (!col) return;
      const base = { signal: s, family: f, familyLabel: fam.label, x, rx };
      const label = variableLabel(name);
      if (set.kind === "ac" && col.im) {
        const b = bode(order(col.re), order(col.im));
        const db = Float64Array.from(b.db);
        const phase = Float64Array.from(b.phase);
        curves.push({ ...base, key: `${name}|${f}|gain`, label: `${label} gain`, unit: "dB", role: "gain", y: db, ry: db });
        curves.push({ ...base, key: `${name}|${f}|phase`, label: `${label} phase`, unit: "°", role: "phase", y: phase, ry: phase });
      } else {
        const ry = order(col.re);
        curves.push({ ...base, key: `${name}|${f}`, label, unit: variableUnit(name), role: "value", y: set.kind === "noise" ? ry.map(log10) : ry, ry });
      }
    });
  });

  if (set.kind === "ac") {
    return [
      { title: "Gain", unit: "dB", log: false, curves: curves.filter((c) => c.role === "gain") },
      { title: "Phase", unit: "°", log: false, curves: curves.filter((c) => c.role === "phase") },
    ].filter((l) => l.curves.length);
  }
  const log = set.kind === "noise";
  if (stacked) {
    return vars.map((name, s) => ({ title: variableLabel(name), unit: variableUnit(name), log, curves: curves.filter((c) => c.signal === s) })).filter((l) => l.curves.length);
  }
  // Overlay: one lane per unit, so volts and amps never share an axis.
  const units = [...new Set(curves.map((c) => c.unit))];
  return units.map((unit) => ({ title: "", unit, log, curves: curves.filter((c) => c.unit === unit) }));
}

/** A value with its unit: SI prefixes for physical units, plain numbers for dB and degrees. */
export function fmtValue(v: number | null | undefined, unit: string, digits = 4): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "–";
  if (unit === "dB") return `${Number(v.toFixed(3))} dB`;
  if (unit === "°") return `${Number(v.toFixed(2))}°`;
  if (unit === "°C" || unit === "µm" || unit === "") return `${Number(v.toPrecision(Math.max(digits, 4)))}${unit ? ` ${unit}` : ""}`;
  return eng(v, unit, digits);
}

export interface MeasureTable {
  /** What the figures cover, e.g. "visible range". */
  scope: string;
  columns: { label: string; curve: Curve }[];
  rows: { name: string; tip: string; cells: string[] }[];
  /** Figures that are not per curve, e.g. propagation delay. */
  extra: { name: string; tip: string; value: string }[];
}

/** Most columns the measurement table shows. */
const MAX_COLUMNS = 8;

/**
 * Measurements for a set. `from`/`to` are in real units (seconds, hertz, volts...);
 * `scope` names what they are ("between A and B", "visible range", "whole run").
 */
export function measure(set: ResultSet, lanes: Lane[], from: number, to: number, scope: string): MeasureTable {
  const all = lanes.flatMap((l) => l.curves);
  const many = set.families.length > 1;
  const name = (c: Curve, label = c.label) => (many && c.familyLabel ? `${label} · ${c.familyLabel}` : label);
  const table: MeasureTable = { scope, columns: [], rows: [], extra: [] };
  const row = (n: string, tip: string, cells: string[]) => table.rows.push({ name: n, tip, cells });

  if (set.kind === "ac") {
    const gains = all.filter((c) => c.role === "gain").slice(0, MAX_COLUMNS);
    table.scope = "whole sweep";
    table.columns = gains.map((c) => ({ label: name(c, c.label.replace(/ gain$/, "")), curve: c }));
    const m = gains.map((g) => {
      const phase = all.find((c) => c.role === "phase" && c.signal === g.signal && c.family === g.family);
      return phase ? acMeasures(g.rx, g.ry, phase.ry) : null;
    });
    row("Low-freq gain", "Gain at the lowest simulated frequency", m.map((x) => fmtValue(x?.lowGain, "dB")));
    row("−3 dB bandwidth", "Where the gain has fallen to half power (3.01 dB below the low-frequency gain)", m.map((x) => fmtValue(x?.bandwidth, "Hz")));
    row("Unity-gain freq", "Where the gain falls through 0 dB", m.map((x) => fmtValue(x?.unityFreq, "Hz")));
    row("Phase margin", "180° minus the phase lag accumulated since low frequency, at the unity-gain frequency", m.map((x) => fmtValue(x?.phaseMargin, "°")));
    row("Gain margin", "How far the gain is below 0 dB where the accumulated phase lag reaches 180°", m.map((x) => fmtValue(x?.gainMargin, "dB")));
    row("at", "Frequency where the accumulated phase lag reaches 180°", m.map((x) => fmtValue(x?.phaseCrossFreq, "Hz")));
    return table;
  }

  const curves = all.slice(0, MAX_COLUMNS);
  table.columns = curves.map((c) => ({ label: name(c), curve: c }));

  if (set.kind === "noise") {
    row("RMS in range", "Square root of the integrated power density over the range", curves.map((c) => fmtValue(integrateNoise(c.rx, c.ry, from, to), "V")));
    const total = (c: Curve) => set.families[c.family].totals?.[c.signal === 0 && set.variables.includes("onoise_spectrum") ? "onoise_total" : "inoise_total"];
    row("RMS, whole run", "The simulator's own total over the whole frequency range", curves.map((c) => fmtValue(total(c), "V")));
    row("Density at start", "Noise density at the lowest frequency of the range", curves.map((c) => fmtValue(Math.sqrt(integrateDensityAt(c, from)), c.unit)));
    return table;
  }

  if (set.kind === "tran") {
    const st = curves.map((c) => stats(c.rx, c.ry, from, to));
    row("Min", "Lowest value", st.map((s, i) => fmtValue(s?.min, curves[i].unit)));
    row("Max", "Highest value", st.map((s, i) => fmtValue(s?.max, curves[i].unit)));
    row("Pk-Pk", "Highest minus lowest", st.map((s, i) => fmtValue(s ? s.max - s.min : null, curves[i].unit)));
    row("Mean", "Time-weighted average", st.map((s, i) => fmtValue(s?.mean, curves[i].unit)));
    row("RMS", "Root mean square", st.map((s, i) => fmtValue(s?.rms, curves[i].unit)));
    row("Freq", "From the 50 % rising crossings", st.map((s) => fmtValue(s?.period ? 1 / s.period : null, "Hz")));
    row("Period", "From the 50 % rising crossings", st.map((s) => fmtValue(s?.period, "s")));
    row("Duty", "Share of a period above 50 %", st.map((s) => (s?.duty != null ? `${(s.duty * 100).toFixed(2)} %` : "–")));
    row("Rise", "10 % to 90 %, first rising edge", st.map((s) => fmtValue(s?.rise, "s")));
    row("Fall", "90 % to 10 %, first falling edge", st.map((s) => fmtValue(s?.fall, "s")));
    // Propagation delay between the first two signals, per family.
    const arrow = (d: "rise" | "fall") => (d === "rise" ? "↑" : "↓");
    for (const a of all.filter((c) => c.signal === 0).slice(0, 4)) {
      const b = all.find((c) => c.signal === 1 && c.family === a.family);
      if (!b) continue;
      for (const d of delays(a.rx, a.ry, b.ry, from, to)) {
        table.extra.push({ name: `Delay ${a.label}${arrow(d.from)} → ${b.label}${arrow(d.to)}${many && a.familyLabel ? ` · ${a.familyLabel}` : ""}`, tip: "Between the 50 % crossings of the first two signals", value: fmtValue(d.time, "s") });
      }
    }
    return table;
  }

  // DC sweep, or operating points against a swept value.
  const inside = curves.map((c) => {
    const ys: number[] = [];
    const xs: number[] = [];
    c.rx.forEach((x, i) => {
      if (x >= from && x <= to) {
        xs.push(x);
        ys.push(c.ry[i]);
      }
    });
    return { xs, ys };
  });
  const min = (a: number[]) => (a.length ? a.reduce((m, v) => (v < m ? v : m), Infinity) : null);
  const max = (a: number[]) => (a.length ? a.reduce((m, v) => (v > m ? v : m), -Infinity) : null);
  row("Min", "Lowest value", inside.map((p, i) => fmtValue(min(p.ys), curves[i].unit)));
  row("Max", "Highest value", inside.map((p, i) => fmtValue(max(p.ys), curves[i].unit)));
  if (set.x.name === "Monte Carlo run") {
    const mean = (a: number[]) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
    const sd = (a: number[]) => {
      const m = mean(a);
      return m === null || a.length < 2 ? null : Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1));
    };
    row("Mean", "Average over the runs", inside.map((p, i) => fmtValue(mean(p.ys), curves[i].unit, 5)));
    row("Std dev", "Sample standard deviation over the runs", inside.map((p, i) => fmtValue(sd(p.ys), curves[i].unit)));
  } else {
    row("Pk-Pk", "Highest minus lowest", inside.map((p, i) => fmtValue(p.ys.length ? max(p.ys)! - min(p.ys)! : null, curves[i].unit)));
    const steepest = inside.map((p) => {
      let best: { slope: number; at: number } | null = null;
      for (let i = 1; i < p.xs.length; i++) {
        const dx = p.xs[i] - p.xs[i - 1];
        if (dx === 0) continue;
        const slope = (p.ys[i] - p.ys[i - 1]) / dx;
        if (!best || Math.abs(slope) > Math.abs(best.slope)) best = { slope, at: (p.xs[i] + p.xs[i - 1]) / 2 };
      }
      return best;
    });
    const per = set.x.unit || "step";
    row("Steepest slope", `Largest change per ${per}, between neighbouring points`, steepest.map((s, i) => (s ? `${fmtValue(s.slope, curves[i].unit)}/${per}` : "–")));
    row("at", "Where the steepest slope is", steepest.map((s) => fmtValue(s?.at, set.x.unit)));
  }
  return table;
}

/** Power density (unit²/Hz) of a noise curve at frequency f, interpolated on the log-log curve. */
function integrateDensityAt(c: Curve, f: number): number {
  const lx = log10(Math.min(Math.max(f, c.rx[0]), c.rx[c.rx.length - 1]));
  const xs = c.rx.map(log10);
  let i = 1;
  while (i < xs.length - 1 && xs[i] < lx) i++;
  const t = xs[i] === xs[i - 1] ? 0 : (lx - xs[i - 1]) / (xs[i] - xs[i - 1]);
  const ly = log10(c.ry[i - 1]) + t * (log10(c.ry[i]) - log10(c.ry[i - 1]));
  return (10 ** ly) ** 2;
}

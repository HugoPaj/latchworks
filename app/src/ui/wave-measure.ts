// One quick measurement of one trace, for the legend row's Measure ▸ menu: the value over the
// cursors' span (both placed) or the shown x range, as a line to read and copy. Pure: the
// numbers come from core/measure.ts and core/specmath.ts.

import { stats } from "../../../core/measure.ts";
import { overshoot } from "../../../core/specmath.ts";
import { fmtValue } from "./waveview.ts";

export type QuickMeasure = "min" | "max" | "pkpk" | "avg" | "rms" | "rise" | "fall" | "freq" | "overshoot";

export const QUICK_MEASURES: { id: QuickMeasure; label: string; time?: boolean }[] = [
  { id: "min", label: "Minimum" },
  { id: "max", label: "Maximum" },
  { id: "pkpk", label: "Peak to peak" },
  { id: "avg", label: "Average" },
  { id: "rms", label: "RMS" },
  { id: "rise", label: "Rise time (10–90 %)", time: true },
  { id: "fall", label: "Fall time (90–10 %)", time: true },
  { id: "freq", label: "Frequency", time: true },
  { id: "overshoot", label: "Overshoot", time: true },
];

export interface QuickMeasureResult {
  /** The number in its unit, or null when the trace has no such feature in the span. */
  value: number | null;
  unit: string;
  /** "Rise time of out: 1.2 ns", or why there is none and what to do. */
  text: string;
}

/**
 * Measures `y(x)` over [from, to]. Time measures (rise, fall, frequency, overshoot) only make sense
 * against time, so `xIsTime` false gives a reason instead.
 */
export function quickMeasure(what: QuickMeasure, name: string, x: ArrayLike<number>, y: ArrayLike<number>, unit: string, from: number, to: number, xIsTime: boolean): QuickMeasureResult {
  const def = QUICK_MEASURES.find((m) => m.id === what)!;
  const title = def.label.replace(/ \(.*\)$/, "");
  const none = (why: string): QuickMeasureResult => ({ value: null, unit, text: `${title} of ${name}: ${why}` });
  if (def.time && !xIsTime) return none("only measured against time. Run a transient analysis.");
  const s = stats(x, y, from, to);
  if (!s) return none("too few points in the span. Widen the view or move the cursors apart.");
  let value: number | null;
  let u = unit;
  switch (what) {
    case "min":
      value = s.min;
      break;
    case "max":
      value = s.max;
      break;
    case "pkpk":
      value = s.max - s.min;
      break;
    case "avg":
      value = s.mean;
      break;
    case "rms":
      value = s.rms;
      break;
    case "rise":
      value = s.rise;
      u = "s";
      break;
    case "fall":
      value = s.fall;
      u = "s";
      break;
    case "freq":
      value = s.period ? 1 / s.period : null;
      u = "Hz";
      break;
    case "overshoot": {
      const o = overshoot(x, y, from, to);
      value = o ? o.fraction * 100 : null;
      u = "%";
      break;
    }
  }
  if (value === null || !Number.isFinite(value)) {
    const why = what === "freq" ? "fewer than two full periods in the span. Widen the view." : what === "overshoot" ? "the trace does not step in the span. Put the cursors around one step." : "no complete edge in the span. Widen the view or move the cursors.";
    return none(why);
  }
  const shown = u === "%" ? `${Number(value.toPrecision(4))} %` : fmtValue(value, u, 5);
  return { value, unit: u, text: `${title} of ${name}: ${shown}` };
}

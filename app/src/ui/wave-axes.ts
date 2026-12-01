// Plot geometry and axis helpers for the result viewer (Waveforms.tsx): the margins, tick
// placement on linear and logarithmic axes, SI-prefixed axis labels and family colours.
// Pure: no DOM, no React.

import { fmtValue } from "./waveview.ts";

export const LEFT = 66;
export const RIGHT = 18;
export const TOP = 22;
export const BOTTOM = 28;
export const LANE_GAP = 10;
export const FONT = "Inter, system-ui, sans-serif";
/** Up to this many families each get their own colour and a legend entry. */
export const MAX_LEGEND = 12;
/** Value labels at the cursors and pointer are drawn for at most this many curves. */
export const MAX_LABELS = 8;

/** Index of the last point at or before x. */
export function indexAt(xs: ArrayLike<number>, x: number): number {
  let lo = 0;
  let hi = xs.length - 1;
  if (x <= xs[0]) return 0;
  if (x >= xs[hi]) return hi;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  return lo;
}

export interface Ticks {
  step: number;
  major: number[];
  minor: number[];
}

/** Major ticks on 1/2/5 steps, with minor ticks dividing each step in five (or four for 2). */
export function ticks(lo: number, hi: number, count: number): Ticks {
  const span = hi - lo;
  if (!(span > 0)) return { step: 1, major: [lo], minor: [] };
  const raw = span / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const m = [1, 2, 5, 10].find((x) => x * mag >= raw * (1 - 1e-9))!;
  const step = m * mag;
  const sub = step / (m === 2 ? 4 : 5);
  const major: number[] = [];
  const minor: number[] = [];
  const eps = sub * 1e-6;
  for (let k = Math.ceil((lo - eps) / sub); k * sub <= hi + eps; k++) {
    const v = k * sub;
    const onMajor = Math.abs(v / step - Math.round(v / step)) < 1e-6;
    (onMajor ? major : minor).push(onMajor ? Math.round(v / step) * step : v);
  }
  return { step, major, minor };
}

/**
 * Ticks for a logarithmic axis, in log10 coordinates. Zoomed out: one major tick per
 * decade (or every few decades) with minor ticks at 2..9. Zoomed inside a decade: ordinary
 * 1/2/5 ticks on the exponent would be meaningless, so the caller falls back to `inside`.
 */
export function logTicks(lo: number, hi: number, count: number): Ticks & { inside: boolean } {
  const decades = hi - lo;
  if (decades < 1.2) return { ...ticks(lo, hi, count), inside: true };
  const every = Math.max(1, Math.ceil(decades / Math.max(1, count)));
  const major: number[] = [];
  const minor: number[] = [];
  for (let k = Math.floor(lo); k <= Math.ceil(hi); k++) {
    if (k >= lo - 1e-9 && k <= hi + 1e-9) (k % every === 0 ? major : minor).push(k);
    if (every === 1) for (let d = 2; d <= 9; d++) {
      const v = k + Math.log10(d);
      if (v >= lo && v <= hi) minor.push(v);
    }
  }
  return { step: every, major, minor, inside: false };
}

const PREFIX: [number, string][] = [[1e12, "T"], [1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"], [1e-15, "f"], [1e-18, "a"]];
/** Units written with SI prefixes; the others (dB, degrees, °C, µm, counts) are plain numbers. */
const SI = new Set(["s", "Hz", "V", "A", "V/√Hz"]);

/**
 * Formats axis labels for one axis: every label uses the same prefix and as many decimals
 * as the tick step needs, so neighbouring labels never round to the same text.
 */
export function axisFormat(lo: number, hi: number, step: number, unit: string, allowBase = true): { fmt: (v: number) => string; base: number | null } {
  const ref = Math.max(Math.abs(lo), Math.abs(hi));
  const tailOf = (prefix: string) => (unit === "°" ? "°" : unit || prefix ? ` ${prefix}${unit}` : "");
  const pick = (size: number) => (SI.has(unit) ? PREFIX.find(([s]) => size >= s * 0.9999) ?? PREFIX[PREFIX.length - 1] : ([1, ""] as [number, string]));
  // A range that is tiny next to its values (1.8 V ± 100 nV, a picosecond at one millisecond)
  // would need labels too long to read or to fit: label the change from a base value
  // instead, and let the caller show the base once.
  if (allowBase && step > 0 && ref / step > 2e5) {
    const base = Math.round((lo + hi) / 2 / step) * step;
    const [scale, prefix] = pick(Math.max(Math.abs(lo - base), Math.abs(hi - base)));
    const dec = Math.max(0, Math.min(12, Math.ceil(-Math.log10(step / scale) - 1e-9)));
    return {
      base,
      fmt: (v) => {
        const text = ((v - base) / scale).toFixed(dec);
        return Number(text) === 0 ? "0" : `${Number(text) > 0 ? "+" : ""}${text}${tailOf(prefix)}`;
      },
    };
  }
  const [scale, prefix] = pick(ref);
  const dec = Math.max(0, Math.min(12, Math.ceil(-Math.log10(step / scale) - 1e-9)));
  return { base: null, fmt: (v) => `${(v / scale).toFixed(dec)}${tailOf(prefix)}` };
}

/** Label of a decade tick: 10^k written with its prefix, "1 kHz". */
export const decadeLabel = (k: number, unit: string) => fmtValue(10 ** k, unit, 3);

export interface Hover {
  x: number;
}

/** Colour of a family among n: a ramp from blue through green to red. */
export const familyColor = (k: number, n: number) => `hsl(${Math.round(225 - (225 * k) / Math.max(1, n - 1))} 78% 55%)`;

export type PlotMode = "default" | "fft" | "eye" | "xy" | "smith";

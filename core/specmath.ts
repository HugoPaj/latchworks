// Measurement math used by saved measurements and specs, beyond what the waveform viewer
// shows in its side panel. As in measure.ts, a waveform is taken as piecewise linear
// between the simulator's points, so every figure is exact for the data as drawn.

import { crossings, range, swings, valueAt, type Crossing } from "./measure.ts";

type Num = ArrayLike<number>;

export type Edge = "rise" | "fall" | "either";

const matches = (c: Crossing, edge: Edge) => edge === "either" || c.direction === edge;

/** The n-th (1-based) time v crosses `level` in the given direction inside [from, to]. */
export function crossingTime(time: Num, v: Num, level: number, edge: Edge = "either", n = 1, from = -Infinity, to = Infinity): number | null {
  const hits = crossings(time, v, level).filter((c) => c.time >= from && c.time <= to && matches(c, edge));
  return hits[Math.max(1, Math.round(n)) - 1]?.time ?? null;
}

export interface DelayOptions {
  /** Edge of the first signal that starts the clock, and which occurrence of it. */
  fromEdge?: Edge;
  nth?: number;
  /** Edge of the second signal that stops it: the first one at or after the start. */
  toEdge?: Edge;
  from?: number;
  to?: number;
  /** Threshold of each signal; half way between its lowest and highest value in the window when left out. */
  fromLevel?: number;
  toLevel?: number;
}

/** Time from a threshold crossing of `a` to the next threshold crossing of `b`. */
export function delayBetween(time: Num, a: Num, b: Num, o: DelayOptions = {}): { time: number; start: number; end: number; later: number } | null {
  const from = o.from ?? -Infinity;
  const to = o.to ?? Infinity;
  const mid = (v: Num) => {
    const r = range(time, v, from, to);
    return swings(r.min, r.max) ? (r.min + r.max) / 2 : null;
  };
  const la = o.fromLevel ?? mid(a);
  const lb = o.toLevel ?? mid(b);
  if (la === null || lb === null) return null;
  const start = crossingTime(time, a, la, o.fromEdge ?? "either", o.nth ?? 1, from, to);
  if (start === null) return null;
  const end = crossings(time, b, lb).find((c) => c.time >= start && c.time <= to && matches(c, o.toEdge ?? "either"));
  if (!end) return null;
  // How many more edges of the first signal, of the edge that starts the clock, came before the
  // stop: the stop then answers one of those, not the edge measured from.
  const later = crossings(time, a, la).filter((c) => c.time > start && c.time < end.time && matches(c, o.fromEdge ?? "either")).length;
  return { time: end.time - start, start, end: end.time, later };
}

/** The window [from, to] of a waveform, with its ends interpolated. */
function slice(time: Num, v: Num, from: number, to: number): { t: number[]; y: number[] } | null {
  const n = time.length;
  if (n < 2) return null;
  from = Math.max(from, time[0]);
  to = Math.min(to, time[n - 1]);
  if (!(to > from)) return null;
  const t: number[] = [from];
  const y: number[] = [valueAt(time, v, from)];
  for (let i = 0; i < n; i++) {
    if (time[i] <= from) continue;
    if (time[i] >= to) break;
    t.push(time[i]);
    y.push(v[i]);
  }
  t.push(to);
  y.push(valueAt(time, v, to));
  return { t, y };
}

/**
 * Settling time of a step response: how long after `from` the signal enters, for the last
 * time, the band of ±`tolerance` (a fraction of the step) around its final value. The
 * initial value is the one at `from`, the final value the one at `to`.
 */
export function settlingTime(time: Num, v: Num, tolerance = 0.01, from = -Infinity, to = Infinity): { time: number; at: number } | null {
  const w = slice(time, v, from, to);
  if (!w) return null;
  const { t, y } = w;
  const final = y[y.length - 1];
  const band = Math.abs(final - y[0]) * tolerance;
  if (!(band > 0) || !swings(Math.min(y[0], final), Math.max(y[0], final))) return null;
  // The last point outside the band, then where the line from it enters the band.
  let last = -1;
  for (let i = y.length - 1; i >= 0; i--) {
    if (Math.abs(y[i] - final) > band) {
      last = i;
      break;
    }
  }
  if (last < 0) return { time: 0, at: t[0] };
  if (last === y.length - 1) return null;
  const a = Math.abs(y[last] - final);
  const b = Math.abs(y[last + 1] - final);
  const at = t[last] + ((t[last + 1] - t[last]) * (a - band)) / (a - b);
  return { time: at - t[0], at };
}

/**
 * Overshoot of a step response, as a fraction of the step: how far the signal goes past
 * its final value (the one at `to`) in the direction of the step. Zero when it never does.
 */
export function overshoot(time: Num, v: Num, from = -Infinity, to = Infinity): { fraction: number; at: number } | null {
  const w = slice(time, v, from, to);
  if (!w) return null;
  const { t, y } = w;
  const final = y[y.length - 1];
  const step = final - y[0];
  if (!swings(Math.min(y[0], final), Math.max(y[0], final))) return null;
  let worst = 0;
  let at = t[t.length - 1];
  for (let i = 0; i < y.length; i++) {
    const past = step > 0 ? y[i] - final : final - y[i];
    if (past > worst) {
      worst = past;
      at = t[i];
    }
  }
  return { fraction: worst / Math.abs(step), at };
}

/**
 * Slew rate in units per second: the slope between `lo` and `hi` (fractions of the swing
 * in the window, 10 % and 90 % by default) of the first complete edge in the given
 * direction. Always positive.
 */
export function slewRate(time: Num, v: Num, edge: Edge = "either", from = -Infinity, to = Infinity, lo = 0.1, hi = 0.9): { rate: number; start: number; end: number } | null {
  const w = slice(time, v, from, to);
  if (!w) return null;
  const { t, y } = w;
  let min = Infinity;
  let max = -Infinity;
  for (const x of y) {
    if (x < min) min = x;
    if (x > max) max = x;
  }
  const swing = max - min;
  if (!swings(min, max)) return null;
  const low = crossings(t, y, min + swing * lo);
  const high = crossings(t, y, min + swing * hi);
  const tryEdge = (dir: "rise" | "fall") => {
    const [first, second] = dir === "rise" ? [low, high] : [high, low];
    for (const e of second) {
      if (e.direction !== dir) continue;
      let begin: number | null = null;
      for (const c of first) if (c.direction === dir && c.time <= e.time) begin = c.time;
      if (begin !== null && e.time > begin) return { rate: (swing * (hi - lo)) / (e.time - begin), start: begin, end: e.time };
    }
    return null;
  };
  const r = edge === "fall" ? null : tryEdge("rise");
  const f = edge === "rise" ? null : tryEdge("fall");
  if (r && f) return r.start <= f.start ? r : f;
  return r ?? f;
}

/**
 * Time-weighted average of a·b over [from, to]; leave `b` out for the average of a. Both
 * are linear between points, so the product is integrated exactly (it is a parabola).
 */
export function meanProduct(time: Num, a: Num, b: Num | null = null, from = -Infinity, to = Infinity): number | null {
  const wa = slice(time, a, from, to);
  if (!wa) return null;
  const wb = b ? slice(time, b, from, to) : null;
  const { t, y } = wa;
  let sum = 0;
  for (let i = 1; i < t.length; i++) {
    const dt = t[i] - t[i - 1];
    if (wb) {
      const a0 = y[i - 1];
      const a1 = y[i];
      const b0 = wb.y[i - 1];
      const b1 = wb.y[i];
      sum += (dt * (2 * a0 * b0 + a0 * b1 + a1 * b0 + 2 * a1 * b1)) / 6;
    } else sum += (dt * (y[i - 1] + y[i])) / 2;
  }
  return sum / (t[t.length - 1] - t[0]);
}

/** Mean, standard deviation (n − 1) and range of a list of numbers. */
export function distribution(values: number[]): { n: number; mean: number; sigma: number; min: number; max: number } | null {
  const n = values.length;
  if (!n) return null;
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const sigma = n > 1 ? Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1)) : 0;
  return { n, mean, sigma, min: Math.min(...values), max: Math.max(...values) };
}

/**
 * Process capability index Cpk = min((USL - mean)/(3*sigma), (mean - LSL)/(3*sigma)).
 * Returns null when sigma <= 0 or neither limit is set.
 */
export function cpk(mean: number | null, sigma: number | null, min?: number, max?: number): number | null {
  if (mean === null || sigma === null || !(sigma > 0)) return null;
  const parts: number[] = [];
  if (min !== undefined) parts.push((mean - min) / (3 * sigma));
  if (max !== undefined) parts.push((max - mean) / (3 * sigma));
  return parts.length ? Math.min(...parts) : null;
}

/** Counts per bin for a histogram of `bins` equal bins between the lowest and highest value. */
export function histogram(values: number[], bins: number): { lo: number; hi: number; counts: number[] } | null {
  if (!values.length) return null;
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (hi === lo) {
    const pad = Math.abs(lo) * 0.01 || 1;
    lo -= pad;
    hi += pad;
  }
  const counts = new Array<number>(bins).fill(0);
  for (const v of values) counts[Math.min(bins - 1, Math.floor(((v - lo) / (hi - lo)) * bins))]++;
  return { lo, hi, counts };
}

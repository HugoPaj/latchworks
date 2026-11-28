// Waveform measurements shared by tests and the waveform viewer.

type Num = ArrayLike<number>;

export interface Crossing {
  time: number;
  direction: "rise" | "fall";
}

/** Linearly interpolated times where v crosses `level`. */
export function crossings(time: Num, v: Num, level: number): Crossing[] {
  const out: Crossing[] = [];
  for (let i = 1; i < v.length; i++) {
    const a = v[i - 1] - level;
    const b = v[i] - level;
    if ((a < 0 && b >= 0) || (a >= 0 && b < 0)) {
      const t = time[i - 1] + ((time[i] - time[i - 1]) * a) / (a - b);
      out.push({ time: t, direction: b > a ? "rise" : "fall" });
    }
  }
  return out;
}

export function valueAt(time: Num, v: Num, t: number): number {
  let lo = 0;
  let hi = time.length - 1;
  if (t <= time[lo]) return v[lo];
  if (t >= time[hi]) return v[hi];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (time[mid] <= t) lo = mid;
    else hi = mid;
  }
  return v[lo] + ((v[hi] - v[lo]) * (t - time[lo])) / (time[hi] - time[lo]);
}

export function range(time: Num, v: Num, from = -Infinity, to = Infinity): { min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < v.length; i++) {
    if (time[i] < from || time[i] > to) continue;
    if (v[i] < min) min = v[i];
    if (v[i] > max) max = v[i];
  }
  return { min, max };
}

/** Intervals during which v is below `level`. */
export function lowIntervals(time: Num, v: Num, level: number): [number, number][] {
  const out: [number, number][] = [];
  let start: number | null = v[0] < level ? time[0] : null;
  for (const c of crossings(time, v, level)) {
    if (c.direction === "fall") start = c.time;
    else if (start !== null) {
      out.push([start, c.time]);
      start = null;
    }
  }
  if (start !== null) out.push([start, time[time.length - 1]]);
  return out;
}

export interface Stats {
  min: number;
  max: number;
  /** Time-weighted average over the window. */
  mean: number;
  rms: number;
  /** From 50 % rising crossings; null when there are fewer than two. */
  period: number | null;
  /** Fraction of a period spent above 50 %. */
  duty: number | null;
  /** 10 % to 90 % of the first complete rising edge. */
  rise: number | null;
  /** 90 % to 10 % of the first complete falling edge. */
  fall: number | null;
}

/**
 * Measurements over [from, to]. The waveform is taken as piecewise linear between the
 * simulator's time points, which makes the integrals exact for the data as drawn; the
 * window ends are interpolated, so they need not fall on a time point.
 */
export function stats(time: Num, v: Num, from = -Infinity, to = Infinity): Stats | null {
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

  let min = Infinity;
  let max = -Infinity;
  let area = 0;
  let sq = 0;
  for (let i = 0; i < t.length; i++) {
    if (y[i] < min) min = y[i];
    if (y[i] > max) max = y[i];
    if (i === 0) continue;
    const dt = t[i] - t[i - 1];
    const a = y[i - 1];
    const b = y[i];
    area += (dt * (a + b)) / 2;
    sq += (dt * (a * a + a * b + b * b)) / 3;
  }
  const span = to - from;
  const out: Stats = { min, max, mean: area / span, rms: Math.sqrt(sq / span), period: null, duty: null, rise: null, fall: null };
  const swing = max - min;
  if (!(swing > 1e-12 * Math.max(1, Math.abs(max), Math.abs(min)))) return out;

  const mid = crossings(t, y, min + swing * 0.5);
  const rises = mid.filter((c) => c.direction === "rise");
  if (rises.length >= 2) {
    const first = rises[0].time;
    const last = rises[rises.length - 1].time;
    out.period = (last - first) / (rises.length - 1);
    let high = 0;
    let up: number | null = null;
    for (const c of mid) {
      if (c.time < first || c.time > last) continue;
      if (c.direction === "rise") up = c.time;
      else if (up !== null) {
        high += c.time - up;
        up = null;
      }
    }
    out.duty = high / (last - first);
  }

  const lo = crossings(t, y, min + swing * 0.1);
  const hi = crossings(t, y, min + swing * 0.9);
  out.rise = edge(lo, hi, "rise");
  out.fall = edge(hi, lo, "fall");
  return out;
}

/** Time from the last `start` crossing before the first `end` crossing, both in `direction`. */
function edge(start: Crossing[], end: Crossing[], direction: "rise" | "fall"): number | null {
  const s = start.filter((c) => c.direction === direction);
  for (const e of end) {
    if (e.direction !== direction) continue;
    let begin: number | null = null;
    for (const c of s) if (c.time <= e.time) begin = c.time;
    if (begin !== null) return e.time - begin;
  }
  return null;
}

export interface Delay {
  /** Time from the 50 % crossing of the first signal to the next 50 % crossing of the second. */
  time: number;
  from: "rise" | "fall";
  to: "rise" | "fall";
}

/** Propagation delays from a to b in [from, to]: one for the first rising edge of a, one for the first falling edge. */
export function delays(time: Num, a: Num, b: Num, from = -Infinity, to = Infinity): Delay[] {
  const ra = range(time, a, from, to);
  const rb = range(time, b, from, to);
  if (!(ra.max > ra.min) || !(rb.max > rb.min)) return [];
  const inside = (c: Crossing) => c.time >= from && c.time <= to;
  const ca = crossings(time, a, (ra.min + ra.max) / 2).filter(inside);
  const cb = crossings(time, b, (rb.min + rb.max) / 2).filter(inside);
  const out: Delay[] = [];
  for (const dir of ["rise", "fall"] as const) {
    const start = ca.find((c) => c.direction === dir);
    if (!start) continue;
    const next = ca.find((c) => c.time > start.time);
    const end = cb.find((c) => c.time >= start.time && (!next || c.time < next.time));
    if (end) out.push({ time: end.time - start.time, from: dir, to: end.direction });
  }
  return out;
}

// Waveform measurements shared by tests and (later) the viewer's cursors.

export interface Crossing {
  time: number;
  direction: "rise" | "fall";
}

/** Linearly interpolated times where v crosses `level`. */
export function crossings(time: Float64Array, v: Float64Array, level: number): Crossing[] {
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

export function valueAt(time: Float64Array, v: Float64Array, t: number): number {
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

export function range(time: Float64Array, v: Float64Array, from = -Infinity, to = Infinity): { min: number; max: number } {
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
export function lowIntervals(time: Float64Array, v: Float64Array, level: number): [number, number][] {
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

// Value-axis ranges of the result viewer (Waveforms.tsx, wave-draw.ts): the auto range of a
// lane over the x window on screen, and the manual zoom and pan of one lane's value axis.
// Pure: no DOM, so the unit tests can check it.

import { pyramidOf } from "./envelope.ts";
import { indexAt } from "./wave-axes.ts";

export type YRange = [number, number];

/** Lowest and highest of `y[first..last]`, through the signal's block ranges where whole blocks fit. */
export function rangeIn(y: Float64Array, first: number, last: number): { min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  if (last < first) return { min, max };
  const pyr = pyramidOf(y);
  if (first === 0 && last === y.length - 1) return { min: pyr.min, max: pyr.max };
  let i = first;
  while (i <= last) {
    // The largest stored block that starts at i and ends inside the span.
    let used = false;
    for (let level = pyr.levels.length - 1; level >= 0; level--) {
      const size = pyr.block << level;
      if (i % size !== 0 || i + size - 1 > last) continue;
      const b = i / size;
      if (b >= pyr.levels[level].mn.length) continue;
      const lo = pyr.levels[level].mn[b];
      const hi = pyr.levels[level].mx[b];
      if (lo < min) min = lo;
      if (hi > max) max = hi;
      i += size;
      used = true;
      break;
    }
    if (!used) {
      const v = y[i];
      if (v < min) min = v;
      if (v > max) max = v;
      i++;
    }
  }
  return { min, max };
}

const lerpAt = (x: Float64Array, y: Float64Array, i: number, at: number) => {
  if (i + 1 >= x.length || x[i + 1] === x[i]) return y[i];
  return y[i] + ((y[i + 1] - y[i]) * (at - x[i])) / (x[i + 1] - x[i]);
};

/**
 * Lowest and highest value of the curves inside the x window [x0, x1] (plot coordinates),
 * with each curve's value interpolated at the window's edges, so that zooming into a
 * steady state after a large start-up step scales the value axis to what is on screen.
 * `whole` (XY plots, whose x is not monotonic) takes every point instead.
 */
export function visibleYRange(curves: { x: Float64Array; y: Float64Array }[], x0: number, x1: number, whole = false): { min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  const take = (v: number) => {
    if (!Number.isFinite(v)) return;
    if (v < min) min = v;
    if (v > max) max = v;
  };
  for (const c of curves) {
    const n = c.x.length;
    if (n === 0) continue;
    if (whole) {
      const r = pyramidOf(c.y);
      take(r.min);
      take(r.max);
      continue;
    }
    if (c.x[n - 1] < x0 || c.x[0] > x1) continue;
    const a = indexAt(c.x, x0);
    const b = indexAt(c.x, x1);
    // Points strictly inside the window.
    const first = c.x[a] >= x0 ? a : a + 1;
    const last = b;
    if (first <= last) {
      const r = rangeIn(c.y, first, last);
      take(r.min);
      take(r.max);
    }
    // The curve where it crosses the window's edges.
    if (c.x[0] < x0) take(lerpAt(c.x, c.y, a, x0));
    if (c.x[n - 1] > x1) take(lerpAt(c.x, c.y, b, x1));
  }
  return { min, max };
}

/** Zooms a value range by `k` (> 1 shows more) around the value `at`. */
export function zoomY([lo, hi]: YRange, at: number, k: number): YRange {
  const a = at - (at - lo) * k;
  const b = at + (hi - at) * k;
  const span = b - a;
  const min = Math.max(Math.abs(at), Math.abs(lo), Math.abs(hi), 1e-300) * 1e-12;
  if (!(span > min)) return [at - min / 2, at + min / 2];
  return [a, b];
}

/** Moves a value range by `dv`. */
export function panY([lo, hi]: YRange, dv: number): YRange {
  return [lo + dv, hi + dv];
}

/** The value at a pixel height `py` (from the top of the canvas) of a lane drawn over `range` from `top` to `top + height`. */
export function valueAtPixel(range: YRange, top: number, height: number, py: number): number {
  const [lo, hi] = range;
  return lo + ((top + height - py) / height) * (hi - lo);
}

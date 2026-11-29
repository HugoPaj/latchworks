// Lowest and highest value of a signal, for the whole of it and for blocks of it, worked
// out once per signal and kept for as long as the signal's values are. The viewer uses
// them so that drawing a multi-million-point trace does not read every point on every
// redraw. Nothing here approximates: a block's minimum and maximum are those of the
// simulator's points inside it.

export interface Pyramid {
  min: number;
  max: number;
  /** Points per block at level 0; level k has blocks of `block << k` points. */
  block: number;
  /** Per level, the minimum and maximum of each whole block. */
  levels: { mn: Float64Array; mx: Float64Array }[];
}

const BLOCK = 32;
/** Signals shorter than this keep only their overall range. */
const SMALL = 4096;

const cache = new WeakMap<Float64Array, Pyramid>();

export function pyramidOf(y: Float64Array): Pyramid {
  const hit = cache.get(y);
  if (hit) return hit;
  let min = Infinity;
  let max = -Infinity;
  const levels: Pyramid["levels"] = [];
  const n = y.length;
  if (n < SMALL) {
    for (let i = 0; i < n; i++) {
      const v = y[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
  } else {
    const blocks = Math.floor(n / BLOCK);
    let mn = new Float64Array(blocks);
    let mx = new Float64Array(blocks);
    for (let b = 0, i = 0; b < blocks; b++) {
      let lo = y[i];
      let hi = lo;
      for (const end = i + BLOCK; i < end; i++) {
        const v = y[i];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      mn[b] = lo;
      mx[b] = hi;
      if (lo < min) min = lo;
      if (hi > max) max = hi;
    }
    for (let i = blocks * BLOCK; i < n; i++) {
      const v = y[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    levels.push({ mn, mx });
    while (mn.length >= 4) {
      const half = mn.length >> 1;
      const nmn = new Float64Array(half);
      const nmx = new Float64Array(half);
      for (let b = 0; b < half; b++) {
        nmn[b] = Math.min(mn[2 * b], mn[2 * b + 1]);
        nmx[b] = Math.max(mx[2 * b], mx[2 * b + 1]);
      }
      levels.push({ mn: nmn, mx: nmx });
      mn = nmn;
      mx = nmx;
    }
  }
  const out = { min, max, block: BLOCK, levels };
  cache.set(y, out);
  return out;
}

/**
 * Walks points `first`..`last` of a curve for drawing at about `pixels` columns, calling
 * `feed(x, lowest, highest, firstValue, lastValue)` for runs of points in x order. Where
 * a whole block of points falls inside one pixel column (`columnOf` gives the column of an
 * x value), the block's stored range is used instead of its points; otherwise each point
 * is fed on its own. Either way every point is accounted for.
 */
export function walk(
  x: Float64Array,
  y: Float64Array,
  first: number,
  last: number,
  pixels: number,
  columnOf: (x: number) => number,
  feed: (column: number, lo: number, hi: number, enter: number, leave: number) => void,
): void {
  const pyr = pyramidOf(y);
  // The largest blocks that still leave a couple of blocks per pixel column.
  const perColumn = (last - first + 1) / Math.max(1, pixels);
  let level = -1;
  while (level + 1 < pyr.levels.length && (pyr.block << (level + 1)) * 2 <= perColumn) level++;
  if (level < 0) {
    for (let i = first; i <= last; i++) feed(columnOf(x[i]), y[i], y[i], y[i], y[i]);
    return;
  }
  const size = pyr.block << level;
  const { mn, mx } = pyr.levels[level];
  for (let i = first; i <= last; ) {
    if (i % size === 0 && i + size - 1 <= last) {
      const column = columnOf(x[i]);
      if (column === columnOf(x[i + size - 1])) {
        const b = i / size;
        feed(column, mn[b], mx[b], y[i], y[i + size - 1]);
        i += size;
        continue;
      }
    }
    feed(columnOf(x[i]), y[i], y[i], y[i], y[i]);
    i++;
  }
}

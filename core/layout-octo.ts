// Octilinear (0°/45°/90°) geometry on the manufacturing grid: a centerline path through points
// whose every step is horizontal, vertical or at 45°, and the outline polygon of a wire of a
// given width along it, with mitered joints. Every edge of the outline lies on a line
// `a·x + b·y = c` with a, b in {-1, 0, 1} and c on the grid, so a 45° edge is exactly 45° and an
// orthogonal-to-diagonal corner lands on the grid. Shared by the 45° path tool
// (`addOctagonalPath` in layout-edit.ts) and the RF PCells (layout-rf.ts, pad-ring-rf.ts).
// Pure; nothing here names a specific PDK.

import type { PolyPoints } from "./layout-spatial.ts";

export type OctPoint = [number, number];

const snapG = (v: number, g: number) => Math.round(v / g) * g || 0;

/** The step direction of a segment as a sign vector, or null when it is not octilinear. */
export function octDir(a: OctPoint, b: OctPoint): [number, number] | null {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  if (!dx && !dy) return null;
  if (dx && dy && Math.abs(dx) !== Math.abs(dy)) return null;
  return [Math.sign(dx), Math.sign(dy)];
}

/**
 * The points snapped to the grid with each non-octilinear step split into a 45° run and a
 * straight run (diagonal first), duplicates and straight-through vertices removed.
 */
export function octilinearize(points: OctPoint[], grid = 5): OctPoint[] {
  const pts = points.map(([x, y]): OctPoint => [snapG(x, grid), snapG(y, grid)]);
  const out: OctPoint[] = [];
  const push = (p: OctPoint) => {
    const last = out[out.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
  };
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const q = out[out.length - 1];
    if (q && !octDir(q, p)) {
      const dx = p[0] - q[0], dy = p[1] - q[1];
      const d = Math.min(Math.abs(dx), Math.abs(dy));
      push([q[0] + Math.sign(dx) * d, q[1] + Math.sign(dy) * d]);
    }
    push(p);
  }
  // Drop vertices where the path goes straight on.
  const clean: OctPoint[] = [];
  for (let i = 0; i < out.length; i++) {
    if (i > 0 && i + 1 < out.length) {
      const d1 = octDir(out[i - 1], out[i]), d2 = octDir(out[i], out[i + 1]);
      if (d1 && d2 && d1[0] === d2[0] && d1[1] === d2[1]) continue;
    }
    clean.push(out[i]);
  }
  return clean;
}

interface Line {
  a: number;
  b: number;
  c: number;
}

function meet(l1: Line, l2: Line): OctPoint | null {
  const det = l1.a * l2.b - l2.a * l1.b;
  if (!det) return null;
  return [(l1.c * l2.b - l2.c * l1.b) / det, (l1.a * l2.c - l2.a * l1.c) / det];
}

/**
 * The constant shift of a line `a·x + b·y = c` moved `h` nm along its unit normal, on the grid. A
 * 45° line's shift is rounded away from the centreline, so a 45° wire is never narrower than drawn
 * (to the nearest grid step it could lose a few nm, and fail a width rule at the least width).
 */
export const octShift = (a: number, b: number, h: number, g: number) => (a && b ? Math.sign(h) * Math.ceil((Math.abs(h) * Math.SQRT2) / g - 1e-9) * g || 0 : snapG(h, g));
const shift = octShift;

export interface OctOutlineOptions {
  grid?: number;
  /** Extend the wire past its first and last point by this much (nm; default 0, flush ends). */
  extendStart?: number;
  extendEnd?: number;
  /** Offsets of the strip's two edges from the centerline (left positive); default ±width/2. */
  left?: number;
  right?: number;
}

/**
 * The outline of a wire `width` nm wide along an octilinear centerline: one simple polygon,
 * counter-clockwise, mitered at every bend (a 90° bend is a square corner; use 45° steps for a
 * chamfered bend), vertices on the grid. Throws on a U-turn or a non-octilinear step.
 */
export function octOutline(points: OctPoint[], width: number, opts: OctOutlineOptions = {}): PolyPoints {
  const g = opts.grid && opts.grid > 0 ? opts.grid : 5;
  const pts = octilinearize(points, g);
  if (pts.length < 2) throw new Error("A 45° path needs two different points. Click where it starts, then each corner, and press Enter at the end.");
  const hl = opts.left ?? Math.floor(width / 2 / g) * g;
  const hr = opts.right ?? -(width - Math.floor(width / 2 / g) * g);
  const segs = pts.slice(1).map((p, i) => {
    const d = octDir(pts[i], p)!;
    // Left normal of the step, unnormalised.
    const a = -d[1], b = d[0];
    return { d, a, b, c: a * pts[i][0] + b * pts[i][1] };
  });
  for (let i = 1; i < segs.length; i++) if (segs[i].d[0] === -segs[i - 1].d[0] && segs[i].d[1] === -segs[i - 1].d[1]) throw new Error("A 45° path cannot turn back on itself. Add a corner so it turns 90° or less at each point.");
  const edge = (s: (typeof segs)[number], h: number): Line => ({ a: s.a, b: s.b, c: s.c + shift(s.a, s.b, h, g) });
  const cap = (s: (typeof segs)[number], p: OctPoint, ext: number): Line => {
    const a = s.d[0], b = s.d[1];
    return { a, b, c: a * p[0] + b * p[1] + shift(a, b, ext, g) };
  };
  const side = (h: number): OctPoint[] => {
    const out: OctPoint[] = [];
    const first = segs[0], last = segs[segs.length - 1];
    out.push(meet(edge(first, h), cap(first, pts[0], -(opts.extendStart ?? 0)))!);
    for (let i = 1; i < segs.length; i++) {
      const m = meet(edge(segs[i - 1], h), edge(segs[i], h));
      if (m) out.push(m);
    }
    out.push(meet(edge(last, h), cap(last, pts[pts.length - 1], opts.extendEnd ?? 0))!);
    return out;
  };
  const ring = [...side(hr), ...side(hl).reverse()].map(([x, y]): [number, number] => [snapG(x, g), snapG(y, g)]);
  const clean: PolyPoints = [];
  for (const p of ring) {
    const last = clean[clean.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) clean.push(p);
  }
  while (clean.length > 1 && clean[0][0] === clean[clean.length - 1][0] && clean[0][1] === clean[clean.length - 1][1]) clean.pop();
  return clean;
}

/** Length of a centerline in nm. */
export function pathLength(points: OctPoint[]): number {
  let l = 0;
  for (let i = 1; i < points.length; i++) l += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  return l;
}

/** Outward normals of a regular octagon's sides, counter-clockwise from the bottom side (unnormalised). */
export const OCT_NORMALS: [number, number][] = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];

/** The line of side `k` (0 bottom, counter-clockwise) of an octagon of apothem `apothem` about (cx, cy), on the grid. */
function octSide(k: number, apothem: number, cx: number, cy: number, g: number): Line {
  const [a, b] = OCT_NORMALS[((k % 8) + 8) % 8];
  return { a, b, c: a * cx + b * cy + shift(a, b, apothem, g) };
}

/** The corner where side `k - 1` meets side `k` of octagons of the two apothems, on the grid. */
export function octCorner(kPrev: number, aPrev: number, k: number, a: number, cx = 0, cy = 0, g = 5): OctPoint {
  const m = meet(octSide(kPrev, aPrev, cx, cy, g), octSide(k, a, cx, cy, g));
  if (!m) throw new Error("Parallel octagon sides do not meet.");
  return [snapG(m[0], g), snapG(m[1], g)];
}

/** The point of side `k` (apothem `a`) whose coordinate along the side is `t` (x on top/bottom sides, y on left/right ones). */
export function octSidePoint(k: number, a: number, t: number, cx = 0, cy = 0, g = 5): OctPoint {
  const kk = ((k % 8) + 8) % 8;
  const l = octSide(kk, a, cx, cy, g);
  if (kk === 0 || kk === 4) return [snapG(t, g), l.c / l.b];
  if (kk === 2 || kk === 6) return [l.c / l.a, snapG(t, g)];
  throw new Error("Pick a point on an orthogonal side.");
}

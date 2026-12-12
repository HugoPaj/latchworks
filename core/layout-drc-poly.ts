// Exact DRC measurements on a polygon's drawn outline (a 45° wire, an octagonal coil), which the
// built-in DRC otherwise sees as the axis-aligned slabs inscribed in it (`rectilinearView`): the
// slabs of a slanted stretch are narrower than the wire and step along its edge, so their own
// widths and the gaps between them say nothing about the metal. Here width and notch are measured
// between the outline's edges (perpendicular to a 45° edge), and spacing between two outlines.
// Pure.

import { pointInPolygon, type PolyPoints } from "./layout-spatial.ts";

type P = [number, number];

/** Two points the measured distance runs between, and the distance (nm). */
export interface OutlineGap {
  d: number;
  p: P;
  q: P;
}

const sub = (a: P, b: P): P => [a[0] - b[0], a[1] - b[1]];
const dot = (a: P, b: P) => a[0] * b[0] + a[1] * b[1];
const cross = (a: P, b: P) => a[0] * b[1] - a[1] * b[0];
const lerp = (a: P, b: P, t: number): P => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const clamp01 = (t: number) => (t < 0 ? 0 : t > 1 ? 1 : t);

/** The point of segment ab nearest to p, as its parameter along ab. */
function project(a: P, b: P, p: P): number {
  const ab = sub(b, a);
  const l2 = dot(ab, ab);
  return l2 ? clamp01(dot(sub(p, a), ab) / l2) : 0;
}

/**
 * The nearest points of segments a0a1 and b0b1. Parallel segments whose projections overlap are
 * measured at the middle of the overlap (so the gap's midpoint lies between them, not at a corner).
 */
export function segmentGap(a0: P, a1: P, b0: P, b1: P): OutlineGap {
  const u = sub(a1, a0), v = sub(b1, b0);
  const lu = Math.hypot(u[0], u[1]), lv = Math.hypot(v[0], v[1]);
  if (lu && lv && Math.abs(cross(u, v)) < 1e-9 * lu * lv) {
    // Parallel: the overlap of b's projection onto a.
    const t0 = dot(sub(b0, a0), u) / (lu * lu), t1 = dot(sub(b1, a0), u) / (lu * lu);
    const lo = Math.max(0, Math.min(t0, t1)), hi = Math.min(1, Math.max(t0, t1));
    if (hi >= lo) {
      const p = lerp(a0, a1, (lo + hi) / 2);
      const q = lerp(b0, b1, project(b0, b1, p));
      return { d: Math.hypot(q[0] - p[0], q[1] - p[1]), p, q };
    }
  } else if (lu && lv) {
    // Crossing segments touch.
    const w = sub(b0, a0), den = cross(u, v);
    const t = cross(w, v) / den, s = cross(w, u) / den;
    if (t >= 0 && t <= 1 && s >= 0 && s <= 1) {
      const p = lerp(a0, a1, t);
      return { d: 0, p, q: p };
    }
  }
  let best: OutlineGap | null = null;
  const tryPair = (p: P, q: P) => {
    const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (!best || d < best.d) best = { d, p, q };
  };
  tryPair(a0, lerp(b0, b1, project(b0, b1, a0)));
  tryPair(a1, lerp(b0, b1, project(b0, b1, a1)));
  tryPair(lerp(a0, a1, project(a0, a1, b0)), b0);
  tryPair(lerp(a0, a1, project(a0, a1, b1)), b1);
  return best!;
}

/** Signed area × 2 (positive counter-clockwise). */
function area2(pts: PolyPoints): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length];
    a += x1 * y2 - x2 * y1;
  }
  return a;
}

/** The outline's edges with each one's unit inward normal (zero-length edges dropped). */
function edgesOf(points: PolyPoints): { a: P; b: P; n: P }[] {
  const ccw = area2(points) > 0;
  const out: { a: P; b: P; n: P }[] = [];
  for (let i = 0; i < points.length; i++) {
    const a = points[i] as P, b = points[(i + 1) % points.length] as P;
    const d = sub(b, a), l = Math.hypot(d[0], d[1]);
    if (!l) continue;
    out.push({ a, b, n: ccw ? [-d[1] / l, d[0] / l] : [d[1] / l, -d[0] / l] });
  }
  return out;
}

const boxGap = (e: { a: P; b: P }, f: { a: P; b: P }) =>
  Math.max(0, Math.max(Math.min(e.a[0], e.b[0]), Math.min(f.a[0], f.b[0])) - Math.min(Math.max(e.a[0], e.b[0]), Math.max(f.a[0], f.b[0])), Math.max(Math.min(e.a[1], e.b[1]), Math.min(f.a[1], f.b[1])) - Math.min(Math.max(e.a[1], e.b[1]), Math.max(f.a[1], f.b[1])));

/**
 * Where the outline is narrower than `min` (inside) or has a notch narrower than `min` (outside):
 * pairs of edges that face each other (their normals more than 90° apart), the nearest points of
 * the two in front of each other, and the middle of the gap between them inside the polygon
 * (width) or outside it (notch). Neighbouring edges meet at a corner and are not a pair.
 */
function facingGaps(points: PolyPoints, min: number, inside: boolean): OutlineGap[] {
  const e = edgesOf(points);
  const out: OutlineGap[] = [];
  const n = e.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const A = e[i], B = e[j];
      if (dot(A.n, B.n) > -1e-9) continue;
      if (boxGap(A, B) >= min) continue;
      const g = segmentGap(A.a, A.b, B.a, B.b);
      if (g.d >= min || g.d <= 0) continue;
      const v = sub(g.q, g.p);
      const tol = 1e-9 * g.d;
      // Width: q lies inside A's edge, p inside B's; notch: each lies outside the other's edge.
      if (inside ? !(dot(v, A.n) > tol && dot(v, B.n) < -tol) : !(dot(v, A.n) < -tol && dot(v, B.n) > tol)) continue;
      const m: P = [(g.p[0] + g.q[0]) / 2, (g.p[1] + g.q[1]) / 2];
      if (pointInPolygon(m[0], m[1], points) !== inside) continue;
      out.push(g);
    }
  }
  return dedupe(out);
}

/** One finding per place: gaps whose middles lie within 10 nm of a narrower one's are the same place. */
function dedupe(gaps: OutlineGap[]): OutlineGap[] {
  const sorted = [...gaps].sort((a, b) => a.d - b.d);
  const kept: OutlineGap[] = [];
  const mid = (g: OutlineGap): P => [(g.p[0] + g.q[0]) / 2, (g.p[1] + g.q[1]) / 2];
  for (const g of sorted) {
    const m = mid(g);
    if (kept.some((k) => {
      const c = mid(k);
      return Math.hypot(c[0] - m[0], c[1] - m[1]) < 10;
    })) continue;
    kept.push(g);
  }
  return kept;
}

/** Where the polygon is narrower than `min`, measured across its inside between facing edges (perpendicular to a 45° edge). */
export const outlineWidthGaps = (points: PolyPoints, min: number): OutlineGap[] => facingGaps(points, min, true);

/** Where the polygon has a notch (a gap outside it between two of its own edges) narrower than `min`. */
export const outlineNotchGaps = (points: PolyPoints, min: number): OutlineGap[] => facingGaps(points, min, false);

/** The distance between two polygons' outlines (0 when they touch, cross or one holds the other), with its nearest points. */
export function outlineDistance(P: PolyPoints, Q: PolyPoints): OutlineGap {
  let best: OutlineGap | null = null;
  for (let i = 0; i < P.length; i++) {
    const a0 = P[i] as P, a1 = P[(i + 1) % P.length] as P;
    for (let j = 0; j < Q.length; j++) {
      const g = segmentGap(a0, a1, Q[j] as P, Q[(j + 1) % Q.length] as P);
      if (!best || g.d < best.d) best = g;
      if (best.d === 0) return best;
    }
  }
  if (pointInPolygon(P[0][0], P[0][1], Q)) return { d: 0, p: P[0] as P, q: P[0] as P };
  if (pointInPolygon(Q[0][0], Q[0][1], P)) return { d: 0, p: Q[0] as P, q: Q[0] as P };
  return best ?? { d: Infinity, p: [0, 0], q: [0, 0] };
}

/** Is the point inside the outline by more than `margin` nm (not on or near its edge)? */
export function deepInside(x: number, y: number, points: PolyPoints, margin = 0.5): boolean {
  if (!pointInPolygon(x, y, points)) return false;
  const p: P = [x, y];
  for (let i = 0; i < points.length; i++) {
    const a = points[i] as P, b = points[(i + 1) % points.length] as P;
    const t = project(a, b, p);
    const c = lerp(a, b, t);
    if (Math.hypot(c[0] - x, c[1] - y) <= margin) return false;
  }
  return true;
}

/** A box as an outline. */
export const boxOutline = (b: { x1: number; y1: number; x2: number; y2: number }): PolyPoints => [[b.x1, b.y1], [b.x2, b.y1], [b.x2, b.y2], [b.x1, b.y2]];

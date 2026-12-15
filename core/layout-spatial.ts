// Layout geometry utilities, spatial indexing, rectilinear polygon/path helpers, and hierarchy flattening.
// Pure: PDK-agnostic.

import type { Box, ExtraGdsShape, LayoutCell, LayoutMarker, LayoutRect, LayoutRef, OpaqueInstance, RefRotation } from "./layout-types.ts";

export interface Pt {
  x: number;
  y: number;
}

export const snapGrid = (v: number, g = 5) => Math.round(v / g) * g || 0;
export const ceilGrid = (v: number, g = 5) => Math.ceil(v / g) * g || 0;
export const snap = (v: number) => snapGrid(v, 5);
export const ceil5 = (v: number) => ceilGrid(v, 5);

export const overlaps = (a: Box, b: Box) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;

/** Touch or overlap along a positive length (corner-only contact does not count). */
export const touches = (a: Box, b: Box) => {
  if (a.x1 > b.x2 || b.x1 > a.x2 || a.y1 > b.y2 || b.y1 > a.y2) return false;
  const ox = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
  const oy = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
  return ox > 0 || oy > 0;
};

export const contains = (outer: Box, x: number, y: number) => x >= outer.x1 && x <= outer.x2 && y >= outer.y1 && y <= outer.y2;
export const inside = (inner: Box, outer: Box) => inner.x1 >= outer.x1 && inner.x2 <= outer.x2 && inner.y1 >= outer.y1 && inner.y2 <= outer.y2;
export const area = (b: Box) => (b.x2 - b.x1) * (b.y2 - b.y1);
export const cx = (b: Box) => (b.x1 + b.x2) / 2;
export const cy = (b: Box) => (b.y1 + b.y2) / 2;
export const grow = (b: Box, d: number): Box => ({ x1: b.x1 - d, y1: b.y1 - d, x2: b.x2 + d, y2: b.y2 + d });

export function bboxOf(boxes: Box[]): Box {
  if (!boxes.length) return { x1: 0, y1: 0, x2: 0, y2: 0 };
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const b of boxes) {
    x1 = Math.min(x1, b.x1);
    y1 = Math.min(y1, b.y1);
    x2 = Math.max(x2, b.x2);
    y2 = Math.max(y2, b.y2);
  }
  return { x1, y1, x2, y2 };
}

/** Rectangle minus rectangle: up to four pieces. */
export function subtract(a: Box, b: Box): Box[] {
  if (!overlaps(a, b)) return [a];
  const out: Box[] = [];
  if (b.y1 > a.y1) out.push({ x1: a.x1, y1: a.y1, x2: a.x2, y2: b.y1 });
  if (b.y2 < a.y2) out.push({ x1: a.x1, y1: b.y2, x2: a.x2, y2: a.y2 });
  const y1 = Math.max(a.y1, b.y1), y2 = Math.min(a.y2, b.y2);
  if (b.x1 > a.x1) out.push({ x1: a.x1, y1, x2: b.x1, y2 });
  if (b.x2 < a.x2) out.push({ x1: b.x2, y1, x2: a.x2, y2 });
  return out;
}

/** Is `b` fully covered by the union of `cover`? */
export function covered(b: Box, cover: Box[]): boolean {
  let rest: Box[] = [b];
  for (const c of cover) {
    const next: Box[] = [];
    for (const r of rest) next.push(...subtract(r, c));
    rest = next;
    if (!rest.length) return true;
  }
  return rest.every((r) => r.x2 <= r.x1 || r.y2 <= r.y1);
}

/** Area of a union of rectangles (coordinate compression). */
export function unionArea(rects: Box[]): number {
  const xs = [...new Set(rects.flatMap((r) => [r.x1, r.x2]))].sort((a, b) => a - b);
  let total = 0;
  for (let i = 0; i + 1 < xs.length; i++) {
    const xa = xs[i], xb = xs[i + 1];
    const spans = rects.filter((r) => r.x1 <= xa && r.x2 >= xb).map((r) => [r.y1, r.y2] as [number, number]).sort((a, b) => a[0] - b[0]);
    let len = 0, cur: [number, number] | null = null;
    for (const s of spans) {
      if (!cur || s[0] > cur[1]) {
        if (cur) len += cur[1] - cur[0];
        cur = [s[0], s[1]];
      } else cur[1] = Math.max(cur[1], s[1]);
    }
    if (cur) len += cur[1] - cur[0];
    total += len * (xb - xa);
  }
  return total;
}

/** Makes a closed point list rectilinear: a diagonal step becomes an L (horizontal first). */
export function manhattanize(points: Pt[]): Pt[] {
  const out: Pt[] = [];
  const push = (p: Pt) => {
    const last = out[out.length - 1];
    if (!last || last.x !== p.x || last.y !== p.y) out.push(p);
  };
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    push(a);
    if (a.x !== b.x && a.y !== b.y) push({ x: b.x, y: a.y });
  }
  while (out.length > 1 && out[0].x === out[out.length - 1].x && out[0].y === out[out.length - 1].y) out.pop();
  const clean: Pt[] = [];
  for (let i = 0; i < out.length; i++) {
    const p = out[(i - 1 + out.length) % out.length], c = out[i], n = out[(i + 1) % out.length];
    if ((p.x === c.x && c.x === n.x) || (p.y === c.y && c.y === n.y)) continue;
    clean.push(c);
  }
  return clean;
}

/** Strips of a rectilinear polygon along one axis, merged across the other (even-odd fill). */
function strips(pts: Pt[], horizontal: boolean): Box[] {
  const P = horizontal ? pts : pts.map((p) => ({ x: p.y, y: p.x }));
  const edges: { x: number; y1: number; y2: number }[] = [];
  for (let i = 0; i < P.length; i++) {
    const a = P[i], b = P[(i + 1) % P.length];
    if (a.x === b.x && a.y !== b.y) edges.push({ x: a.x, y1: Math.min(a.y, b.y), y2: Math.max(a.y, b.y) });
  }
  const ys = [...new Set(P.map((p) => p.y))].sort((a, b) => a - b);
  const done: Box[] = [];
  let open = new Map<string, Box>();
  for (let k = 0; k + 1 < ys.length; k++) {
    const ya = ys[k], yb = ys[k + 1], ym = (ya + yb) / 2;
    const xs = edges.filter((e) => e.y1 < ym && e.y2 > ym).map((e) => e.x).sort((a, b) => a - b);
    const next = new Map<string, Box>();
    for (let i = 0; i + 1 < xs.length; i += 2) {
      if (xs[i + 1] <= xs[i]) continue;
      const key = `${xs[i]},${xs[i + 1]}`;
      const cur = open.get(key);
      if (cur && cur.y2 === ya) {
        cur.y2 = yb;
        next.set(key, cur);
        open.delete(key);
      } else next.set(key, { x1: xs[i], x2: xs[i + 1], y1: ya, y2: yb });
    }
    done.push(...open.values());
    open = next;
  }
  done.push(...open.values());
  return horizontal ? done : done.map((b) => ({ x1: b.y1, y1: b.x1, x2: b.y2, y2: b.x2 }));
}

/**
 * The rectangles covering a rectilinear polygon: its maximal horizontal strips and its maximal
 * vertical strips (overlapping), so that every part of the polygon lies in a rectangle as wide
 * as the polygon is there, and the width check sees the polygon's real widths.
 */
export function decomposeRectilinear(points: Pt[]): Box[] {
  const pts = manhattanize(points);
  if (pts.length < 4) return [];
  const seen = new Set<string>();
  const out: Box[] = [];
  for (const b of [...strips(pts, true), ...strips(pts, false)]) {
    const k = `${b.x1},${b.y1},${b.x2},${b.y2}`;
    if (seen.has(k) || b.x2 <= b.x1 || b.y2 <= b.y1) continue;
    seen.add(k);
    out.push(b);
  }
  return out.filter((b, i) => !out.some((o, j) => j !== i && o.x1 <= b.x1 && o.y1 <= b.y1 && o.x2 >= b.x2 && o.y2 >= b.y2 && (o.x2 - o.x1) * (o.y2 - o.y1) > (b.x2 - b.x1) * (b.y2 - b.y1)));
}

/** The boxes covering a GDS/OASIS path centerline + width + pathtype (0 = flush, else extended by width/2). */
export function pathBoxesFromPoints(points: [number, number][], width: number, pathtype = 0): Box[] {
  if (!points.length) return [];
  const h = Math.round(Math.abs(width) / 2);
  if (h <= 0) return [];
  const end = pathtype === 0 ? 0 : h;
  const pts: [number, number][] = [];
  for (const [i, p] of points.entries()) {
    const q = points[i - 1];
    if (q && q[0] !== p[0] && q[1] !== p[1]) pts.push([p[0], q[1]]);
    pts.push(p);
  }
  if (pts.length === 1) return [{ x1: pts[0][0] - h, y1: pts[0][1] - h, x2: pts[0][0] + h, y2: pts[0][1] + h }];
  const boxes: Box[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[i + 1];
    if (ax === bx && ay === by) continue;
    const e0 = i === 0 ? end : h;
    const e1 = i + 2 === pts.length ? end : h;
    const dx = Math.sign(bx - ax), dy = Math.sign(by - ay);
    const x1 = ax - dx * e0, x2 = bx + dx * e1, y1 = ay - dy * e0, y2 = by + dy * e1;
    boxes.push(dy === 0 ? { x1: Math.min(x1, x2), y1: ay - h, x2: Math.max(x1, x2), y2: ay + h } : { x1: ax - h, y1: Math.min(y1, y2), x2: ax + h, y2: Math.max(y1, y2) });
  }
  return boxes;
}

// ---------- non-Manhattan polygons (`LayoutRect.points`) ----------

/** Polygon vertices in nm, not closed. */
export type PolyPoints = [number, number][];

/** The bounding box of a vertex list. */
export function boxOfPoints(points: PolyPoints): Box {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const [x, y] of points) {
    if (x < x1) x1 = x;
    if (x > x2) x2 = x;
    if (y < y1) y1 = y;
    if (y > y2) y2 = y;
  }
  return points.length ? { x1, y1, x2, y2 } : { x1: 0, y1: 0, x2: 0, y2: 0 };
}

/** Every edge horizontal or vertical. */
export function isManhattan(points: PolyPoints): boolean {
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    if (a[0] !== b[0] && a[1] !== b[1]) return false;
  }
  return true;
}

/** Signed area (positive counter-clockwise), nm². */
export function polygonSignedArea(points: PolyPoints): number {
  let a = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i], [x2, y2] = points[(i + 1) % points.length];
    a += x1 * y2 - x2 * y1;
  }
  return a / 2;
}

/** Is (x, y) inside the polygon (even-odd)? */
export function pointInPolygon(x: number, y: number, points: PolyPoints): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i], [xj, yj] = points[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** The points mapped through `f`, with duplicate consecutive vertices dropped. */
export function mapPoints(points: PolyPoints, f: (x: number, y: number) => { x: number; y: number }): PolyPoints {
  const out: PolyPoints = [];
  for (const [x, y] of points) {
    const p = f(x, y);
    const last = out[out.length - 1];
    if (!last || last[0] !== p.x || last[1] !== p.y) out.push([p.x + 0, p.y + 0]);
  }
  return out;
}

/** A shape moved through a point map: its `points` (when it has them) mapped and its box recomputed from them; else `box` is used. */
export function withMappedPoints<T extends Box & { points?: PolyPoints }>(s: T, box: Box, f: (x: number, y: number) => { x: number; y: number }): T {
  if (!s.points?.length) return { ...s, ...box };
  const points = mapPoints(s.points, f);
  return { ...s, ...boxOfPoints(points), points };
}

/**
 * The rectangles inscribed in a polygon of any angle, in horizontal slabs at most `step` nm
 * tall (vertex heights are slab edges) and snapped inward to the grid: what DRC and extraction
 * see of a 45° shape. Neighbouring slabs of one stroke touch, so connectivity is kept; a slab
 * never reaches outside the polygon, so no false short appears between close turns.
 */
export function polygonSlabs(points: PolyPoints, step: number, grid = 5): Box[] {
  if (points.length < 3) return [];
  if (isManhattan(points)) return decomposeRectilinear(points.map(([x, y]) => ({ x, y })));
  const g = grid > 0 ? grid : 5;
  const st = Math.max(g, Math.round(step / g) * g);
  const edges: { ax: number; ay: number; bx: number; by: number }[] = [];
  for (let i = 0; i < points.length; i++) {
    const [ax, ay] = points[i], [bx, by] = points[(i + 1) % points.length];
    if (ay !== by) edges.push(ay < by ? { ax, ay, bx, by } : { ax: bx, ay: by, bx: ax, by: ay });
  }
  const xAt = (e: (typeof edges)[number], y: number) => e.ax + ((e.bx - e.ax) * (y - e.ay)) / (e.by - e.ay);
  const ys = [...new Set(points.map((p) => p[1]))].sort((a, b) => a - b);
  const yMin = ys[0], yMax = ys[ys.length - 1];
  // Inside one band between vertex heights the edges are straight: the interior over [a, b] is
  // the x span inside both its ends.
  const bandSpans = (k: number, a: number, b: number): [number, number][] => {
    const lo = ys[k], hi = ys[k + 1];
    const m = (a + b) / 2;
    const xs = edges.filter((e) => e.ay <= lo && e.by >= hi).map((e) => ({ m: xAt(e, m), a: xAt(e, a), b: xAt(e, b) })).sort((p, q) => p.m - q.m);
    const out: [number, number][] = [];
    for (let j = 0; j + 1 < xs.length; j += 2) out.push([Math.max(xs[j].a, xs[j].b), Math.min(xs[j + 1].a, xs[j + 1].b)]);
    return out;
  };
  const meet = (p: [number, number][], q: [number, number][]) => {
    const out: [number, number][] = [];
    for (const [a1, a2] of p) for (const [b1, b2] of q) if (Math.min(a2, b2) > Math.max(a1, b1)) out.push([Math.max(a1, b1), Math.min(a2, b2)]);
    return out;
  };
  // The x spans inside the polygon over the whole of [a, b] (which may cross vertex heights).
  const window = (a: number, b: number): [number, number][] => {
    let acc: [number, number][] | null = null;
    for (let k = 0; k + 1 < ys.length; k++) {
      if (ys[k + 1] <= a || ys[k] >= b) continue;
      const spans = bandSpans(k, Math.max(a, ys[k]), Math.min(b, ys[k + 1]));
      acc = acc ? meet(acc, spans) : spans;
      if (!acc.length) break;
    }
    return acc ?? [];
  };
  const out: Box[] = [];
  const seen = new Set<string>();
  const emit = (a: number, b: number) => {
    if (b <= a) return;
    for (const [l, r] of window(a, b)) {
      const x1 = Math.ceil(l / g) * g, x2 = Math.floor(r / g) * g;
      const key = `${x1},${a},${x2},${b}`;
      if (x2 > x1 && !seen.has(key)) {
        seen.add(key);
        out.push({ x1, y1: a, x2, y2: b });
      }
    }
  };
  for (let k = 0; k + 1 < ys.length; k++) {
    const lo = ys[k], hi = ys[k + 1];
    const n = Math.max(1, Math.floor((hi - lo) / st));
    const cuts = [lo];
    for (let i = 1; i < n; i++) cuts.push(Math.floor((lo + ((hi - lo) * i) / n) / g) * g);
    cuts.push(hi);
    for (let i = 0; i + 1 < cuts.length; i++) emit(cuts[i], cuts[i + 1]);
    // A band thinner than a slab is also covered by full-height windows reaching up and down
    // from it, so the width check sees the polygon's real width there.
    if (hi - lo < st) {
      emit(lo, Math.min(lo + st, yMax));
      emit(Math.max(hi - st, yMin), hi);
    }
  }
  // Join slabs stacked with the same x span (vertical stretches of the polygon).
  out.sort((p, q) => p.x1 - q.x1 || p.x2 - q.x2 || p.y1 - q.y1);
  const merged: Box[] = [];
  for (const b of out) {
    const last = merged[merged.length - 1];
    if (last && last.x1 === b.x1 && last.x2 === b.x2 && b.y1 <= last.y2) last.y2 = Math.max(last.y2, b.y2);
    else merged.push({ ...b });
  }
  return merged;
}

const rectViewCache = new WeakMap<LayoutCell, LayoutCell>();

/**
 * The layout with every polygon shape (`points`) replaced by the rectangles inscribed in it
 * (`polygonSlabs`, slabs half as tall as the layer's minimum width), ids `<id>~<k>`. DRC, extraction
 * and parasitic extraction run on this view; a layout without polygons is returned as it is.
 */
export function rectilinearView(layout: LayoutCell): LayoutCell {
  if (!layout.shapes.some((s) => s.points?.length)) return layout;
  const hit = rectViewCache.get(layout);
  if (hit) return hit;
  const g = layout.rules.grid && layout.rules.grid > 0 ? layout.rules.grid : 5;
  const shapes: LayoutRect[] = [];
  for (const s of layout.shapes) {
    if (!s.points?.length) {
      shapes.push(s);
      continue;
    }
    const { points, ...rest } = s;
    // Half the layer's least width: the slabs of a 45° wire that narrow still overlap their
    // neighbours (a slab is w·√2 − step across), so the wire stays one piece of metal.
    const step = Math.max(g, Math.floor((layout.rules.minWidth[s.layer] ?? 3 * layout.lambda) / (2 * g)) * g);
    polygonSlabs(points, step, g).forEach((b, k) => shapes.push({ ...rest, ...b, id: `${s.id}~${k}` }));
  }
  const out = { ...layout, shapes };
  rectViewCache.set(layout, out);
  return out;
}

/** The id of the drawn shape a DRC or extraction piece came from (`rectilinearView` ids end in `~k`). */
export const sourceShapeId = (id: string) => id.replace(/~\d+$/, "");

const MAX_BINS_PER_SHAPE = 64;

/** Coarse cells per side a large shape may span on its own level of the index. */
const LARGE_CELLS = 8;
/** One number per bin (i, j): exact for |j| < 2^31 and |i| < 2^20. */
const binKey = (i: number, j: number) => i * 4294967296 + j;
/** The farthest bin index kept (binKey is exact well past it); a shape beyond it goes with the largest. */
const BIN_LIMIT = 2 ** 20;
const inBins = (...v: number[]) => v.every((x) => x >= -BIN_LIMIT && x <= BIN_LIMIT);

/**
 * Each list of `cells` in the bins i1..i2 × j1..j2, in the order a loop over i then j visits them. A
 * span far larger than the map (a query box past any die, or one with an endless side) walks the map's
 * own keys instead of every bin of the span, which would never end.
 */
function eachCell<V>(cells: Map<number, V>, i1: number, i2: number, j1: number, j2: number, visit: (v: V) => void): void {
  // No bin is kept past BIN_LIMIT, so the range is cut to it: exact, and every index a safe integer
  // (past 2^53, i + 1 === i and the loop would never end).
  i1 = Math.max(i1, -BIN_LIMIT), i2 = Math.min(i2, BIN_LIMIT), j1 = Math.max(j1, -BIN_LIMIT), j2 = Math.min(j2, BIN_LIMIT);
  // An inverted or NaN range holds nothing (and would not end when its other side is endless).
  if (!(i1 <= i2 && j1 <= j2)) return;
  const span = (i2 - i1 + 1) * (j2 - j1 + 1);
  if (span <= 65536 || span <= 4 * cells.size) {
    for (let i = i1; i <= i2; i++)
      for (let j = j1; j <= j2; j++) {
        const v = cells.get(binKey(i, j));
        if (v !== undefined) visit(v);
      }
    return;
  }
  if (!(span > 0)) return;
  const inside: [number, number, V][] = [];
  for (const [k, v] of cells) {
    const i = Math.round(k / 4294967296), j = k - i * 4294967296;
    if (i >= i1 && i <= i2 && j >= j1 && j <= j2) inside.push([i, j, v]);
  }
  inside.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (const [, , v] of inside) visit(v);
}

interface LargeEntry<T> { it: T; seq: number }
interface LargeLevel<T> { sx: number; sy: number; cells: Map<number, LargeEntry<T>[]> }

/**
 * Bucket grid for "which shapes are near this box" queries. A shape spanning more than
 * MAX_BINS_PER_SHAPE bins (a rail, a ring, a channel track) goes on a coarser grid of its own
 * proportions instead, so a long layout's many long wires are not all scanned by every query.
 * `query` gives every shape in the bins the box reaches (in bin order, then insertion order),
 * then the large shapes the box touches, in the order they were inserted.
 */
export class SpatialIndex<T extends Box> {
  bins = new Map<number, T[]>();
  levels = new Map<number, LargeLevel<T>>();
  /** Large shapes that fit no level (a coordinate that is not finite): scanned by every query. */
  huge: LargeEntry<T>[] = [];
  largeCount = 0;
  items: T[];
  bin: number;
  constructor(items: T[], bin = 2000) {
    this.items = items;
    this.bin = bin;
    for (const it of items) this.insert(it);
  }
  insert(it: T) {
    const ix1 = Math.floor(it.x1 / this.bin), ix2 = Math.floor(it.x2 / this.bin);
    const iy1 = Math.floor(it.y1 / this.bin), iy2 = Math.floor(it.y2 / this.bin);
    const nx = ix2 - ix1 + 1, ny = iy2 - iy1 + 1;
    // An inverted or NaN box lands in no bin, as before, and is never looped over when its other side is endless.
    if (!(ix1 <= ix2 && iy1 <= iy2)) return;
    // Past the bins kept (coordinates of 1e25): with the largest, never looped over.
    if (!inBins(ix1, ix2, iy1, iy2)) {
      this.insertLarge(it, Number.NaN, Number.NaN);
      return;
    }
    // Not `>`: a span with an endless side is NaN and goes with the largest shapes, never through the loop below.
    if (!(nx * ny <= MAX_BINS_PER_SHAPE)) {
      this.insertLarge(it, nx, ny);
      return;
    }
    for (let i = ix1; i <= ix2; i++)
      for (let j = iy1; j <= iy2; j++) {
        const k = binKey(i, j);
        const list = this.bins.get(k);
        if (list) list.push(it);
        else this.bins.set(k, [it]);
      }
  }
  private insertLarge(it: T, nx: number, ny: number) {
    const entry = { it, seq: this.largeCount++ };
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
      this.huge.push(entry);
      return;
    }
    const p = nx > LARGE_CELLS ? Math.ceil(Math.log2(nx / LARGE_CELLS)) : 0;
    const q = ny > LARGE_CELLS ? Math.ceil(Math.log2(ny / LARGE_CELLS)) : 0;
    // p and q are at most about 1024 (a double's exponent): 2048 keeps every pair its own level.
    const lk = p * 2048 + q;
    let level = this.levels.get(lk);
    if (!level) this.levels.set(lk, (level = { sx: this.bin * 2 ** p, sy: this.bin * 2 ** q, cells: new Map() }));
    const cx1 = Math.floor(it.x1 / level.sx), cx2 = Math.floor(it.x2 / level.sx);
    const cy1 = Math.floor(it.y1 / level.sy), cy2 = Math.floor(it.y2 / level.sy);
    if (!inBins(cx1, cx2, cy1, cy2) || (cx2 - cx1 + 1) * (cy2 - cy1 + 1) > 4 * LARGE_CELLS * LARGE_CELLS) {
      this.huge.push(entry);
      return;
    }
    for (let i = cx1; i <= cx2; i++)
      for (let j = cy1; j <= cy2; j++) {
        const k = binKey(i, j);
        const list = level.cells.get(k);
        if (list) list.push(entry);
        else level.cells.set(k, [entry]);
      }
  }
  query(b: Box): T[] {
    const bx1 = Math.floor(b.x1 / this.bin), bx2 = Math.floor(b.x2 / this.bin);
    const by1 = Math.floor(b.y1 / this.bin), by2 = Math.floor(b.y2 / this.bin);
    const seen = new Set<T>();
    eachCell(this.bins, bx1, bx2, by1, by2, (list) => {
      for (const it of list) seen.add(it);
    });
    if (!this.largeCount) return [...seen];
    const hit = (it: T) => it.x1 <= b.x2 && b.x1 <= it.x2 && it.y1 <= b.y2 && b.y1 <= it.y2;
    const found: LargeEntry<T>[] = [];
    const got = new Set<number>();
    for (const e of this.huge) if (hit(e.it)) { got.add(e.seq); found.push(e); }
    for (const level of this.levels.values()) {
      const cx1 = Math.floor(b.x1 / level.sx), cx2 = Math.floor(b.x2 / level.sx);
      const cy1 = Math.floor(b.y1 / level.sy), cy2 = Math.floor(b.y2 / level.sy);
      eachCell(level.cells, cx1, cx2, cy1, cy2, (list) => {
        for (const e of list) if (!got.has(e.seq) && hit(e.it)) { got.add(e.seq); found.push(e); }
      });
    }
    if (found.length > 1) found.sort((x, y) => x.seq - y.seq);
    for (const e of found) seen.add(e.it);
    return [...seen];
  }
}

export class UnionFind {
  parent: number[] = [];
  make(): number {
    this.parent.push(this.parent.length);
    return this.parent.length - 1;
  }
  find(a: number): number {
    while (this.parent[a] !== a) {
      this.parent[a] = this.parent[this.parent[a]];
      a = this.parent[a];
    }
    return a;
  }
  union(a: number, b: number) {
    const ra = this.find(a), rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

// ---------- hierarchy ----------

/** Where a point of the sub-cell lands in the parent. */
export function refPoint(ref: Pick<LayoutRef, "x" | "y" | "rot" | "mirror">, x: number, y: number): { x: number; y: number } {
  const my = ref.mirror ? -y : y;
  const [rx, ry] = ref.rot === 90 ? [-my, x] : ref.rot === 180 ? [-x, -my] : ref.rot === 270 ? [my, -x] : [x, my];
  return { x: rx + ref.x, y: ry + ref.y };
}

/** Where a box of the sub-cell lands in the parent. */
export function refBoxOf(ref: Pick<LayoutRef, "x" | "y" | "rot" | "mirror">, b: Box): Box {
  const a = refPoint(ref, b.x1, b.y1), c = refPoint(ref, b.x2, b.y2);
  return { x1: Math.min(a.x, c.x), y1: Math.min(a.y, c.y), x2: Math.max(a.x, c.x), y2: Math.max(a.y, c.y) };
}

type Place = Pick<LayoutRef, "x" | "y" | "rot" | "mirror">;
type Mat = [number, number, number, number];
const matOfPlace = (r: Place): Mat => {
  const c = Math.round(Math.cos((r.rot * Math.PI) / 180)), s = Math.round(Math.sin((r.rot * Math.PI) / 180));
  const my = r.mirror ? -1 : 1;
  return [c, -s * my, s, c * my];
};

/** The placement `inner` (inside a sub-cell) as seen from the parent that places the sub-cell at `outer`. */
export function composePlacement(outer: Place, inner: Place): { x: number; y: number; rot: RefRotation; mirror?: boolean } {
  const o = refPoint(outer, inner.x, inner.y);
  const a = matOfPlace(outer), b = matOfPlace(inner);
  const m: Mat = [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3]];
  const mirror = m[0] * m[3] - m[1] * m[2] < 0;
  const r = mirror ? [m[0], -m[1], m[2], -m[3]] : m;
  const rot = (((Math.round((Math.atan2(r[2], r[0]) * 180) / Math.PI) % 360) + 360) % 360) as RefRotation;
  return { x: o.x, y: o.y, rot, ...(mirror ? { mirror: true } : {}) };
}

/** The box a placed sub-cell covers in the parent; null when its cell is not in the library. */
export function refBounds(layout: LayoutCell, ref: LayoutRef): Box | null {
  const def = layout.library?.[ref.cell];
  return def ? refBoxOf(ref, def.bbox) : null;
}

/** The parent's name for a net of a placed sub-cell; null for a port the parent names by connection. */
export function refNet(child: Pick<LayoutCell, "ports">, ref: Pick<LayoutRef, "id" | "nets">, net: string): string | null {
  if (ref.nets && Object.prototype.hasOwnProperty.call(ref.nets, net)) return ref.nets[net];
  if (child.ports.includes(net)) return null;
  return `${ref.id}/${net}`;
}

export interface FlattenOptions {
  /** Keep the labels of a sub-cell's private nets (`X1/mid`). Default true; foundry tools get only the port names. */
  internalLabels?: boolean;
}

const flatCache = [new WeakMap<LayoutCell, LayoutCell>(), new WeakMap<LayoutCell, LayoutCell>()];

/**
 * The layout with every placed sub-cell copied into it (recursively): shapes, labels, devices
 * and terminals, transformed, with sub-cell ids and private nets prefixed by the instance name
 * (`X1/M1`, `X1/n1`) and port nets renamed to the parent's. A sub-cell's pins become labels
 * of the parent's net. DRC, LVS, parasitic extraction and the foundry decks run on this view.
 * A layout without sub-cells is returned as it is.
 */
export function flattenLayout(layout: LayoutCell, opts: FlattenOptions = {}, trail: string[] = []): LayoutCell {
  if (!layout.refs?.length) return layout;
  const keep = opts.internalLabels !== false;
  const cache = flatCache[keep ? 0 : 1];
  const hit = cache.get(layout);
  if (hit) return hit;
  const shapes = [...layout.shapes];
  const labels = [...layout.labels];
  const devices = [...layout.devices];
  const terminals = [...layout.terminals];
  const markers: LayoutMarker[] = [...(layout.markers ?? [])];
  const extraGds: ExtraGdsShape[] = [...(layout.extraGds ?? [])];
  const opaque: OpaqueInstance[] = [...(layout.opaque ?? [])];
  const notes = [...layout.notes];
  const boxes: Box[] = [layout.bbox];
  // For the foundry tools a net the cell names with its own pin keeps that one name: a placed
  // cell's labels on it would be more ports of the same name, which Magic renames apart (VGND_uq1).
  const ownPins = new Set(keep ? [] : layout.pins.map((p) => p.net));
  for (const ref of layout.refs) {
    const def = layout.library?.[ref.cell];
    if (!def) {
      notes.push(`${ref.id}: places cell ${ref.cell}, which is not in this layout's library. Delete ${ref.id} and place the cell again.`);
      continue;
    }
    if (trail.includes(def.name) || trail.length > 32) throw new Error(`Cell ${def.name} places itself (${[...trail, def.name].join(" > ")}). Delete that placement.`);
    const child = flattenLayout(def, opts, [...trail, layout.name]);
    const tb = (b: Box) => refBoxOf(ref, b);
    const tp = (x: number, y: number) => refPoint(ref, x, y);
    const net = (n: string) => refNet(child, ref, n);
    const pre = (id: string) => `${ref.id}/${id}`;
    for (const s of child.shapes) {
      if (s.layer === "BOUNDARY") continue;
      const { net: n, device, ...rest } = s;
      const mapped = n !== undefined ? net(n) : null;
      const placed = withMappedPoints(rest, tb(s), tp);
      shapes.push({ ...placed, id: pre(s.id), ...(mapped !== null ? { net: mapped } : {}), ...(device !== undefined ? { device: pre(device) } : {}) });
    }
    // A port the placement keeps as its own net (`X1/n1`, `blockUnit`) is private like any other.
    const own = (n: string, t: string) => t === pre(n);
    for (const l of child.labels) {
      const t = net(l.text);
      const isPort = !!ref.nets && Object.prototype.hasOwnProperty.call(ref.nets, l.text);
      if (t === null || (!keep && (!isPort || own(l.text, t))) || ownPins.has(t)) continue;
      labels.push({ ...l, text: t, ...tp(l.x, l.y) });
    }
    for (const p of child.pins) {
      const t = net(p.net);
      if (t === null || (!keep && own(p.net, t)) || ownPins.has(t)) continue;
      const c = tp((p.x1 + p.x2) / 2, (p.y1 + p.y2) / 2);
      labels.push({ text: t, layer: p.layer, x: c.x, y: c.y });
    }
    for (const d of child.devices) {
      const nets = Object.fromEntries(Object.entries(d.nets).map(([k, v]) => [k, net(v) ?? ""]));
      devices.push({ ...d, id: pre(d.id), bbox: tb(d.bbox), nets, ...(d.matchedWith ? { matchedWith: pre(d.matchedWith) } : {}) });
    }
    for (const t of child.terminals) terminals.push({ ...t, device: pre(t.device), net: net(t.net) ?? "", ...tp(t.x, t.y) });
    for (const m of child.markers ?? []) markers.push({ ...m, ...tb(m) });
    for (const e of child.extraGds ?? []) {
      const { net: en, ...erest } = e;
      const mapped = en !== undefined ? net(en) : null;
      extraGds.push({ ...erest, ...tb(e), ...(mapped !== null ? { net: mapped } : {}) });
    }
    if (def.foundry)
      opaque.push({
        id: ref.id,
        tag: ref.device ?? ref.id,
        ...(ref.device === undefined ? { untagged: true as const } : {}),
        foundry: def.foundry,
        ...composePlacement(ref, { x: 0, y: 0, rot: 0 }),
        bbox: tb(def.bbox),
        pins: def.pins.map((p) => ({ name: p.name, net: net(p.net) ?? p.net, layer: p.layer, box: tb(p) })),
      });
    for (const o of child.opaque ?? []) opaque.push({ ...o, id: pre(o.id), tag: pre(o.tag), mirror: undefined, ...composePlacement(ref, o), bbox: tb(o.bbox), pins: o.pins.map((p) => ({ ...p, net: net(p.net) ?? p.net, box: tb(p.box) })) });
    for (const n of child.notes) notes.push(`${ref.id}: ${n}`);
    boxes.push(tb(child.bbox));
  }
  const { refs: _r, library: _l, ...rest } = layout;
  const flat: LayoutCell = { ...rest, shapes, labels, devices, terminals, ...(markers.length ? { markers } : {}), ...(extraGds.length ? { extraGds } : {}), ...(opaque.length ? { opaque } : {}), notes, bbox: bboxOf(boxes) };
  cache.set(layout, flat);
  return flat;
}

/** Every cell a layout places, its own library's and theirs, once each by name (children before parents). */
export function layoutLibrary(layout: LayoutCell): LayoutCell[] {
  const out = new Map<string, LayoutCell>();
  const visit = (l: LayoutCell, trail: string[]) => {
    for (const def of Object.values(l.library ?? {})) {
      if (trail.includes(def.name)) throw new Error(`Cell ${def.name} places itself (${[...trail, def.name].join(" > ")}). Delete that placement.`);
      const seen = out.get(def.name);
      if (seen && seen !== def && JSON.stringify(seen) !== JSON.stringify(def)) throw new Error(`Two different layouts are both called ${def.name}. Rename one of the cells, then place it again.`);
      if (seen) continue;
      visit(def, [...trail, def.name]);
      out.set(def.name, def);
    }
  };
  visit(layout, [layout.name]);
  return [...out.values()];
}

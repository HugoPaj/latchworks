// Vertical overlap capacitance between conductors on different layers of the routing stack
// (poly and every metal), for the post-layout netlist (core/pex.ts). Where a wire crosses or
// runs over a wire of another net on a layer below, the area they share couples the two nets,
// and that area of the upper wire no longer sees the substrate (it is shielded), so its area
// capacitance to ground is taken off there to avoid counting it twice.
//
// Every pair of layers in the stack couples (or as many layers apart as `levels` allows), but
// only where nothing conducts on a layer between them: a metal 2 wire between metal 3 and
// metal 1 takes the field, so metal 3 couples to metal 2 and metal 2 to metal 1 there, and
// metal 3 to metal 1 only on the part of their overlap metal 2 leaves open. The areas are
// exact rectangle differences (`subtractBoxes`), so a shield covering the whole overlap leaves
// no direct coupling at all.
//
// Density: the package's `layout.parasitics.overlapCap["UPPER/LOWER"]` (aF/µm²) when it
// declares one; else derived from the two layers' area capacitance to substrate, which a
// parallel-plate picture gives as ε/h: the plate between the layers is ε/(h_upper − h_lower),
// that is 1 / (1/areaCap_upper − 1/areaCap_lower). Gate poly over diffusion is left to the
// MOS models (diffusion is not part of the stack here).
//
// The same file holds the same-layer shielding of side-by-side coupling (`unshieldedRun`),
// shared by core/pex.ts and core/pex-budget.ts. Pure: runs in the UI and in Node.

import { LAYER, ROUTING, type Box, type LayerName } from "./layout-types.ts";
import { SpatialIndex } from "./layout-spatial.ts";
import type { ParasiticTech } from "./pex.ts";

export interface OverlapPiece {
  id: string;
  layer: LayerName;
  box: Box;
  net: string;
}

export interface OverlapResult {
  /** Coupling between nets (aF), keyed by the two net names sorted and joined with NUL. */
  pairs: Map<string, number>;
  /** Per upper piece id: the area (µm²) shielded from the substrate by conductors below it. */
  shielded: Map<string, number>;
  /** Every overlap found between different nets (its unshielded area), for reports and tests. */
  overlaps: { upper: string; lower: string; upperNet: string; lowerNet: string; areaUm2: number; aF: number }[];
}

const areaCapOf = (tech: ParasiticTech | undefined, l: LayerName) => tech?.layers?.[l]?.areaCap ?? LAYER[l].areaCap ?? 0;

/** Overlap capacitance density between two layers (aF/µm²), `upper` above `lower`. */
export function overlapDensity(tech: ParasiticTech | undefined, upper: LayerName, lower: LayerName): number {
  const declared = tech?.overlapCap?.[`${upper}/${lower}`];
  if (declared !== undefined) return declared;
  const au = areaCapOf(tech, upper), al = areaCapOf(tech, lower);
  if (au <= 0) return 0;
  // Plates at heights ε/au and ε/al above the substrate.
  if (al > au) return 1 / (1 / au - 1 / al);
  return au;
}

const intersect = (a: Box, b: Box): Box | null => {
  const x1 = Math.max(a.x1, b.x1), y1 = Math.max(a.y1, b.y1), x2 = Math.min(a.x2, b.x2), y2 = Math.min(a.y2, b.y2);
  return x2 > x1 && y2 > y1 ? { x1, y1, x2, y2 } : null;
};

/** What is left of `box` once every one of `cutters` is taken out: disjoint rectangles. */
export function subtractBoxes(box: Box, cutters: Iterable<Box>): Box[] {
  let left: Box[] = [box];
  for (const c of cutters) {
    const next: Box[] = [];
    for (const r of left) {
      const o = intersect(r, c);
      if (!o) {
        next.push(r);
        continue;
      }
      // Up to four pieces around the cut: full-width bands below and above, then left and right.
      if (r.y1 < o.y1) next.push({ x1: r.x1, y1: r.y1, x2: r.x2, y2: o.y1 });
      if (o.y2 < r.y2) next.push({ x1: r.x1, y1: o.y2, x2: r.x2, y2: r.y2 });
      if (r.x1 < o.x1) next.push({ x1: r.x1, y1: o.y1, x2: o.x1, y2: o.y2 });
      if (o.x2 < r.x2) next.push({ x1: o.x2, y1: o.y1, x2: r.x2, y2: o.y2 });
    }
    left = next;
    if (!left.length) break;
  }
  return left;
}

const areaUm2 = (boxes: Box[]) => boxes.reduce((a, b) => a + (b.x2 - b.x1) * (b.y2 - b.y1), 0) / 1e6;
const boxArea = (b: Box) => (b.x2 - b.x1) * (b.y2 - b.y1);

/**
 * Area (nm²) of the union of `boxes`, swept along x with the boxes open at each step: near
 * linear when few boxes stand over any one x (the pieces under a long wire).
 */
function sweptUnionArea(boxes: Box[]): number {
  if (!boxes.length) return 0;
  const xs = [...new Set(boxes.flatMap((b) => [b.x1, b.x2]))].sort((a, b) => a - b);
  const byStart = [...boxes].sort((a, b) => a.x1 - b.x1);
  let next = 0;
  let open: Box[] = [];
  let total = 0;
  for (let i = 0; i + 1 < xs.length; i++) {
    const xa = xs[i], xb = xs[i + 1];
    while (next < byStart.length && byStart[next].x1 <= xa) open.push(byStart[next++]);
    open = open.filter((b) => b.x2 > xa);
    const spans = open.filter((b) => b.x2 >= xb).map((b) => [b.y1, b.y2] as [number, number]).sort((a, b) => a[0] - b[0]);
    let len = 0, lo = 0, hi = 0, have = false;
    for (const [s, e] of spans) {
      if (!have || s > hi) {
        if (have) len += hi - lo;
        lo = s; hi = e; have = true;
      } else if (e > hi) hi = e;
    }
    if (have) len += hi - lo;
    total += len * (xb - xa);
  }
  return total;
}

/** Below this many pieces under one wire the rectangle differences are taken directly. */
const MANY_BELOW = 24;

/**
 * Overlap capacitance among the pieces of the routing stack. `levels` is how many layers apart
 * two layers may be and still couple (default: the whole stack); conductors on the layers
 * between a pair shield it, and only the open part of their overlap couples directly.
 */
export function overlapCapacitance(pieces: OverlapPiece[], tech: ParasiticTech | undefined, opts: { levels?: number } = {}): OverlapResult {
  const levels = Math.max(1, Math.floor(opts.levels ?? ROUTING.length));
  const level = new Map(ROUTING.map((l, i) => [l, i]));
  const stack = pieces.filter((p) => level.has(p.layer));
  const pairs = new Map<string, number>();
  const shielded = new Map<string, number>();
  const overlaps: OverlapResult["overlaps"] = [];
  // A coarse grid over every piece, so each upper piece looks only near itself.
  const bin = 5000;
  const grid = new Map<string, OverlapPiece[]>();
  for (const p of stack)
    for (let gx = Math.floor(p.box.x1 / bin); gx <= Math.floor(p.box.x2 / bin); gx++)
      for (let gy = Math.floor(p.box.y1 / bin); gy <= Math.floor(p.box.y2 / bin); gy++) {
        const k = `${gx},${gy}`;
        const l = grid.get(k);
        if (l) l.push(p);
        else grid.set(k, [p]);
      }
  const order = new Map(stack.map((p, i) => [p, i]));
  const densities = new Map<string, number>();
  const densityOf = (upper: LayerName, lower: LayerName) => {
    const k = `${upper}/${lower}`;
    let d = densities.get(k);
    if (d === undefined) densities.set(k, (d = overlapDensity(tech, upper, lower)));
    return d;
  };
  for (const u of stack) {
    const j = level.get(u.layer)!;
    if (j === 0) continue;
    // Every conductor under this piece within reach, nearest layer first.
    const seen = new Set<OverlapPiece>();
    const below: { p: OverlapPiece; i: number; o: Box }[] = [];
    for (let gx = Math.floor(u.box.x1 / bin); gx <= Math.floor(u.box.x2 / bin); gx++)
      for (let gy = Math.floor(u.box.y1 / bin); gy <= Math.floor(u.box.y2 / bin); gy++)
        for (const l of grid.get(`${gx},${gy}`) ?? []) {
          if (seen.has(l)) continue;
          seen.add(l);
          const i = level.get(l.layer)!;
          if (i >= j || j - i > levels) continue;
          const o = intersect(u.box, l.box);
          if (o) below.push({ p: l, i, o });
        }
    if (!below.length) continue;
    below.sort((a, b) => b.i - a.i || order.get(a.p)! - order.get(b.p)!);
    // A long wire over many pieces: the same areas, from the union of the shields (exact in
    // whole nm², so the sums come out as the rectangle differences give them), with each
    // piece's shields looked up near it.
    const many = below.length > MANY_BELOW;
    // The upper plate over any of them no longer sees the substrate.
    if (many) shielded.set(u.id, areaUm2([u.box]) - (boxArea(u.box) - sweptUnionArea(below.map((b) => b.o))) / 1e6);
    else shielded.set(u.id, areaUm2([u.box]) - areaUm2(subtractBoxes(u.box, below.map((b) => b.o))));
    const belowIdx = many ? new SpatialIndex(below.map((b, m) => ({ ...b.o, m })), Math.max(bin, Math.ceil(Math.max(u.box.x2 - u.box.x1, u.box.y2 - u.box.y1) / 256))) : null;
    for (let k = 0; k < below.length; k++) {
      const { p: l, i, o } = below[k];
      if (l.net === u.net) continue;
      // Shields: conductors on the layers between, and a piece of this layer already counted.
      let area: number;
      if (belowIdx) {
        const cutters: Box[] = [];
        for (const c of belowIdx.query(o)) {
          const b = below[c.m];
          if (!(b.i > i || (b.i === i && c.m < k))) continue;
          const x = intersect(o, b.o);
          if (x) cutters.push(x);
        }
        area = (boxArea(o) - sweptUnionArea(cutters)) / 1e6;
      } else {
        const cutters: Box[] = [];
        for (let m = 0; m < below.length; m++) {
          const b = below[m];
          if (b.i > i || (b.i === i && m < k)) cutters.push(b.o);
        }
        area = areaUm2(subtractBoxes(o, cutters));
      }
      if (area <= 0) continue;
      const aF = area * densityOf(u.layer, l.layer);
      if (aF <= 0) continue;
      const key = [u.net, l.net].sort().join("\u0000");
      pairs.set(key, (pairs.get(key) ?? 0) + aF);
      overlaps.push({ upper: u.id, lower: l.id, upperNet: u.net, lowerNet: l.net, areaUm2: area, aF });
    }
  }
  return { pairs, shielded, overlaps };
}

/** The gap between two side-by-side pieces, as a box (where a shield would have to be). */
export function corridorOf(a: Box, b: Box): Box {
  const xa = Math.min(a.x2, b.x2), xb = Math.max(a.x1, b.x1), ya = Math.min(a.y2, b.y2), yb = Math.max(a.y1, b.y1);
  return { x1: Math.min(xa, xb), y1: Math.min(ya, yb), x2: Math.max(xa, xb), y2: Math.max(ya, yb) };
}

/**
 * Side-by-side coupling between two pieces of one layer, with same-layer shielding: the gap
 * between them and the length they face each other along (`run`), and how much of that run no
 * other conductor of the layer interrupts (`open`, with the open intervals along the run's
 * axis). A wire between two others takes their field, so only the open run couples them
 * directly. Null when the two do not face each other across a gap.
 */
export function unshieldedRun(a: Box, b: Box, others: Iterable<Box>): { gap: number; run: number; open: number; horizontal: boolean; intervals: [number, number][] } | null {
  const ox = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
  const oy = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
  let horizontal: boolean;
  if (ox > 0 && oy < 0) horizontal = true;
  else if (oy > 0 && ox < 0) horizontal = false;
  else return null;
  // Along the run [lo, hi]; across, the corridor [c1, c2] between the facing edges.
  const lo = horizontal ? Math.max(a.x1, b.x1) : Math.max(a.y1, b.y1);
  const hi = horizontal ? Math.min(a.x2, b.x2) : Math.min(a.y2, b.y2);
  const c1 = horizontal ? Math.min(a.y2, b.y2) : Math.min(a.x2, b.x2);
  const c2 = horizontal ? Math.max(a.y1, b.y1) : Math.max(a.x1, b.x1);
  const cuts: [number, number][] = [];
  for (const s of others) {
    if (s === a || s === b) continue;
    const [s1, s2, t1, t2] = horizontal ? [s.x1, s.x2, s.y1, s.y2] : [s.y1, s.y2, s.x1, s.x2];
    if (s2 <= lo || s1 >= hi || t2 <= c1 || t1 >= c2) continue;
    cuts.push([Math.max(lo, s1), Math.min(hi, s2)]);
  }
  cuts.sort((p, q) => p[0] - q[0]);
  const intervals: [number, number][] = [];
  let at = lo;
  for (const [s, e] of cuts) {
    if (s > at) intervals.push([at, s]);
    at = Math.max(at, e);
  }
  if (at < hi) intervals.push([at, hi]);
  const open = intervals.reduce((n, [s, e]) => n + (e - s), 0);
  return { gap: c2 - c1, run: hi - lo, open, horizontal, intervals };
}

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

/**
 * The routing-layer pieces cut where one overlaps another of its net and layer: each keeps what
 * the earlier ones there do not cover (`subtractBoxes`), as boxes that name it in `of`. A via
 * pad on its riser, a strap over a rail or two wires crossing then count their area, their
 * edges, their neighbours beside them and the plates over or under them once, as an extractor
 * that merges a net's geometry (Magic) does; the edges where the boxes meet are inside the
 * metal, which the edge model drops (`edgeFringe`: metal of the layer right against an edge);
 * `seam` is how much of a box's outline (nm) meets another box of its net and layer, for a
 * package without that model to leave out of the fringe. A piece that overlaps nothing of its
 * own comes back as it is, and pieces of other layers too (with `seam` 0).
 */
export function disjointPieces<P extends OverlapPiece>(pieces: readonly P[]): (P & { of: string; seam: number })[] {
  const routing = new Set<LayerName>(ROUTING);
  const groups = new Map<string, P[]>();
  for (const p of pieces) {
    if (!routing.has(p.layer)) continue;
    const k = `${p.layer}\u0000${p.net}`;
    const g = groups.get(k);
    if (g) g.push(p);
    else groups.set(k, [p]);
  }
  /** Each cut piece's boxes; a piece left out is kept whole. */
  const cut = new Map<P, Box[]>();
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const idx = new SpatialIndex(g.map((p, i) => ({ ...p.box, i })));
    g.forEach((p, i) => {
      const earlier: Box[] = [];
      for (const q of idx.query(p.box)) if (q.i < i && intersect(p.box, g[q.i].box)) earlier.push(g[q.i].box);
      if (earlier.length) cut.set(p, subtractBoxes(p.box, earlier));
    });
  }
  const out: (P & { of: string; seam: number })[] = [];
  for (const p of pieces) {
    const boxes = cut.get(p);
    if (!boxes) out.push({ ...p, of: p.id, seam: 0 });
    else boxes.forEach((box, k) => out.push({ ...p, id: `${p.id}~o${k}`, box, of: p.id, seam: 0 }));
  }
  // The boxes of a net and layer no longer overlap, so where two touch their shared edge is a seam.
  const byGroup = new Map<string, number[]>();
  out.forEach((p, i) => {
    if (!routing.has(p.layer) || (groups.get(`${p.layer}\u0000${p.net}`)?.length ?? 0) < 2) return;
    const k = `${p.layer}\u0000${p.net}`;
    const g = byGroup.get(k);
    if (g) g.push(i);
    else byGroup.set(k, [i]);
  });
  for (const g of byGroup.values()) {
    const idx = new SpatialIndex(g.map((i) => ({ ...out[i].box, i })));
    for (const i of g) {
      const a = out[i].box;
      for (const q of idx.query(a)) {
        if (q.i === i) continue;
        const b = out[q.i].box;
        if (a.x2 === b.x1 || a.x1 === b.x2) out[i].seam += Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
        else if (a.y2 === b.y1 || a.y1 === b.y2) out[i].seam += Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1));
      }
    }
  }
  return out;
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

/**
 * A device's dielectric over a layer (a MIM capacitor's body over its bottom plate): its top
 * plate lies just above `below` inside `box`, so no conductor higher up couples to `below`
 * there; the plates' own capacitance is the device's.
 */
export interface Dielectric {
  box: Box;
  below: LayerName;
}

/** The parts of `o` on `layer` that a dielectric covers (none when there are no dielectrics). */
function dielectricShields(list: Dielectric[] | undefined): (layer: LayerName, o: Box) => Box[] {
  if (!list?.length) return () => [];
  return (layer, o) => {
    const out: Box[] = [];
    for (const d of list) {
      if (d.below !== layer) continue;
      const x = intersect(o, d.box);
      if (x) out.push(x);
    }
    return out;
  };
}

/** Below this many pieces under one wire the rectangle differences are taken directly. */
const MANY_BELOW = 24;

/**
 * Overlap capacitance among the pieces of the routing stack. `levels` is how many layers apart
 * two layers may be and still couple (default: the whole stack); conductors on the layers
 * between a pair shield it, and only the open part of their overlap couples directly.
 */
export function overlapCapacitance(pieces: OverlapPiece[], tech: ParasiticTech | undefined, opts: { levels?: number; dielectrics?: Dielectric[] } = {}): OverlapResult {
  const levels = Math.max(1, Math.floor(opts.levels ?? ROUTING.length));
  const shieldsOf = dielectricShields(opts.dielectrics);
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
        cutters.push(...shieldsOf(l.layer, o));
        area = (boxArea(o) - sweptUnionArea(cutters)) / 1e6;
      } else {
        const cutters: Box[] = shieldsOf(l.layer, o);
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

// Fringe from a wire's edges to the conductors beside it on other layers (side overlap), and
// the substrate fringe those conductors, and the same layer's neighbours, take away. This is
// the model of Magic's extractor (ExtCouple.c), driven only by what the package declares:
//
// - `sideOverlapCap["EDGE/PLATE"]` (aF/µm): an edge on EDGE couples to a plate on PLATE that
//   lies outside it (above or below, on another net).
// - `fringeHalo` (µm, the deck's `sidehalo`, which Magic shields the fringe within; its
//   `fringeshieldhalo` is read and ignored): the fringe field spreads out from the edge.
//   A plate from dnear to dfar out takes (2/π)(atan(m·dfar) − atan(m·dnear)) of it, with
//   m = 0.02 · the two layers' overlap density per µm; the same fraction (with m from the edge
//   layer's area capacitance) is taken off the edge's fringe to the substrate when the plate
//   lies below it, and a neighbour on the edge's own layer at d takes 1 − (2/π)atan(m·d) of
//   that fringe and stops the search there. Without it (Magic's older model), only a plate
//   right at the edge takes the fringe, all of it over the length it runs along the edge.
//
// An edge with metal of its own layer right against it is no edge (the wire goes on), so it
// loses its fringe when either key is declared. Conductors on the layers between the edge and
// the plate shield that part of the plate. Pure.

export interface EdgeFringeResult {
  /** Side-overlap coupling between nets (aF), keyed as `OverlapResult.pairs`. */
  pairs: Map<string, number>;
  /** Per piece id: the fringe to the substrate (aF) that plates below and neighbours take away. */
  substrate: Map<string, number>;
  /** Each coupling, edge piece to plate piece, with where it sits. */
  couplings: { edge: string; plate: string; aF: number; x: number; y: number }[];
}

/** Whether the package declares the side-overlap model, and its halo (nm; null without one). */
export function edgeFringeModel(tech: ParasiticTech | undefined): { halo: number | null } | null {
  if (!tech?.sideOverlapCap && tech?.fringeHalo === undefined) return null;
  return { halo: tech.fringeHalo !== undefined && tech.fringeHalo > 0 ? tech.fringeHalo * 1000 : null };
}

const fringeCapOf = (tech: ParasiticTech | undefined, l: LayerName) => tech?.layers?.[l]?.fringeCap ?? LAYER[l].fringeCap ?? 0;
const spread = (x: number) => (2 / Math.PI) * Math.atan(x);

type Side = "N" | "S" | "E" | "W";
const SIDES: Side[] = ["N", "S", "E", "W"];

/**
 * Side-overlap coupling and the substrate fringe it (and the same layer's neighbours) takes
 * away, for the edges of `sources` (default: every piece) against all `pieces`. Empty when the
 * package declares no side-overlap model (`edgeFringeModel`). `levels` as in
 * `overlapCapacitance`.
 */
export function edgeFringe(pieces: OverlapPiece[], tech: ParasiticTech | undefined, opts: { levels?: number; sources?: Iterable<OverlapPiece>; dielectrics?: Dielectric[] } = {}): EdgeFringeResult {
  const out: EdgeFringeResult = { pairs: new Map(), substrate: new Map(), couplings: [] };
  const model = edgeFringeModel(tech);
  if (!model) return out;
  const levels = Math.max(1, Math.floor(opts.levels ?? ROUTING.length));
  const level = new Map(ROUTING.map((l, i) => [l, i]));
  const stack = pieces.filter((p) => level.has(p.layer));
  const halo = model.halo;
  // A plain grid over the pieces, with a stamp per piece so each one is listed once per query.
  const cell = Math.max(2000, halo ?? 0);
  const grid = new Map<number, number[]>();
  const key = (i: number, j: number) => i * 1_000_003 + j;
  stack.forEach((p, k) => {
    for (let i = Math.floor(p.box.x1 / cell); i <= Math.floor(p.box.x2 / cell); i++)
      for (let j = Math.floor(p.box.y1 / cell); j <= Math.floor(p.box.y2 / cell); j++) {
        const list = grid.get(key(i, j));
        if (list) list.push(k);
        else grid.set(key(i, j), [k]);
      }
  });
  const stamp = new Int32Array(stack.length).fill(-1);
  let visit = 0;
  const query = (q: Box): OverlapPiece[] => {
    const found: OverlapPiece[] = [];
    visit++;
    for (let i = Math.floor(q.x1 / cell); i <= Math.floor(q.x2 / cell); i++)
      for (let j = Math.floor(q.y1 / cell); j <= Math.floor(q.y2 / cell); j++)
        for (const k of grid.get(key(i, j)) ?? []) {
          if (stamp[k] === visit) continue;
          stamp[k] = visit;
          const b = stack[k].box;
          if (b.x1 <= q.x2 && q.x1 <= b.x2 && b.y1 <= q.y2 && q.y1 <= b.y2) found.push(stack[k]);
        }
    return found;
  };
  const byLayer = new Map<LayerName, true>();
  for (const p of stack) byLayer.set(p.layer, true);
  const sideCap = tech?.sideOverlapCap ?? {};
  // Per edge layer: the plate layers it sees (coupling or shielded from the substrate), each
  // with the layers between, its side-overlap density and its falloff.
  type Plate = { layer: LayerName; key: string; couples: boolean; below: boolean; between: LayerName[]; m: number };
  const platesOf = new Map<LayerName, Plate[]>();
  for (const a of byLayer.keys()) {
    const la = level.get(a)!;
    const list: Plate[] = [];
    for (const l of byLayer.keys()) {
      const lb = level.get(l)!;
      if (l === a || Math.abs(lb - la) > levels) continue;
      const key = `${a}/${l}`, couples = sideCap[key] !== undefined, below = lb < la;
      if (!couples && !below) continue;
      const between = [...byLayer.keys()].filter((x) => level.get(x)! > Math.min(la, lb) && level.get(x)! < Math.max(la, lb));
      list.push({ layer: l, key, couples, below, between, m: 0.02 * overlapDensity(tech, below ? a : l, below ? l : a) });
    }
    platesOf.set(a, list);
  }
  for (const p of opts.sources ?? stack) {
    const la = level.get(p.layer);
    if (la === undefined) continue;
    const fringe = fringeCapOf(tech, p.layer);
    const mSub = 0.02 * areaCapOf(tech, p.layer);
    const plates = platesOf.get(p.layer) ?? [];
    let taken = 0;
    const b = p.box;
    // Everything near enough on each layer, looked up once per piece.
    const h = Math.max(halo ?? 0, 1);
    const around = { x1: b.x1 - h, y1: b.y1 - h, x2: b.x2 + h, y2: b.y2 + h };
    const around_ = query(around);
    const reach = halo ?? 1;
    for (const s of SIDES) {
      // In the edge's own frame: `a` along the edge, `o` out from it (Box x = along, y = out).
      const horiz = s === "N" || s === "S";
      const lo = horiz ? b.x1 : b.y1, hi = horiz ? b.x2 : b.y2;
      const global = (a: number, o: number) => (s === "N" ? { x: a, y: b.y2 + o } : s === "S" ? { x: a, y: b.y1 - o } : s === "E" ? { x: b.x2 + o, y: a } : { x: b.x1 - o, y: a });
      // Every conductor out beyond this edge, within reach, beside some of its length.
      const same: { d: number; a1: number; a2: number }[] = [];
      const side = new Map<LayerName, { q: OverlapPiece; r: Box }[]>();
      for (const q of around_) {
        if (q === p) continue;
        const qb = q.box;
        // Cheap rejection in place before the local box is made.
        const a1 = horiz ? qb.x1 : qb.y1, a2 = horiz ? qb.x2 : qb.y2;
        if (a2 <= lo || a1 >= hi) continue;
        const f = s === "N" ? qb.y2 - b.y2 : s === "S" ? b.y1 - qb.y1 : s === "E" ? qb.x2 - b.x2 : b.x1 - qb.x1;
        const n = s === "N" ? qb.y1 - b.y2 : s === "S" ? b.y1 - qb.y2 : s === "E" ? qb.x1 - b.x2 : b.x1 - qb.x2;
        if (f <= 0 || n >= reach) continue;
        const r: Box = { x1: a1, x2: a2, y1: n, y2: f };
        if (q.layer === p.layer) same.push({ d: Math.max(0, r.y1), a1: Math.max(lo, r.x1), a2: Math.min(hi, r.x2) });
        else {
          const list = side.get(q.layer);
          if (list) list.push({ q, r });
          else side.set(q.layer, [{ q, r }]);
        }
      }
      same.sort((x, y) => x.d - y.d);
      // The same layer's nearest conductor out from each part of the edge.
      let open: [number, number][] = [[lo, hi]];
      const segs: { s: number; e: number; d: number | null }[] = [];
      for (const c of same) {
        if (!open.length) break;
        const next: [number, number][] = [];
        for (const [u, v] of open) {
          const a = Math.max(u, c.a1), z = Math.min(v, c.a2);
          if (z <= a) {
            next.push([u, v]);
            continue;
          }
          segs.push({ s: a, e: z, d: c.d });
          if (u < a) next.push([u, a]);
          if (z < v) next.push([z, v]);
        }
        open = next;
      }
      for (const [u, v] of open) segs.push({ s: u, e: v, d: null });
      // A dielectric over a plate layer below this edge, in the edge's frame: the field there
      // ends on the device's top plate, so it couples nothing to that layer.
      const veiled = new Map<LayerName, Box[]>();
      for (const d of opts.dielectrics ?? []) {
        if ((level.get(d.below) ?? Infinity) >= la) continue;
        const qb = d.box;
        const a1 = horiz ? qb.x1 : qb.y1, a2 = horiz ? qb.x2 : qb.y2;
        const f = s === "N" ? qb.y2 - b.y2 : s === "S" ? b.y1 - qb.y1 : s === "E" ? qb.x2 - b.x2 : b.x1 - qb.x1;
        const n = s === "N" ? qb.y1 - b.y2 : s === "S" ? b.y1 - qb.y2 : s === "E" ? qb.x1 - b.x2 : b.x1 - qb.x2;
        if (a2 <= lo || a1 >= hi || f <= 0 || n >= reach) continue;
        const list = veiled.get(d.below);
        const r: Box = { x1: a1, x2: a2, y1: n, y2: f };
        if (list) list.push(r);
        else veiled.set(d.below, [r]);
      }
      for (const g of segs) {
        const len = (g.e - g.s) / 1000;
        if (g.d === 0) {
          // Metal of this layer right against it: not an edge.
          taken += fringe * len;
          continue;
        }
        if (halo !== null && g.d !== null) taken += fringe * (1 - spread((mSub * g.d) / 1000)) * len;
        const box: Box = { x1: g.s, x2: g.e, y1: 0, y2: halo === null ? 1 : (g.d ?? halo) };
        for (const { layer: l, key, couples, below, between, m } of plates) {
          for (const { q, r: qr } of side.get(l) ?? []) {
            const o = intersect(box, qr);
            if (!o) continue;
            const shields: Box[] = [];
            for (const x of between) for (const w of side.get(x) ?? []) {
              const c = intersect(o, w.r);
              if (c) shields.push(c);
            }
            const veil = below ? veiled.get(l) : undefined;
            for (const r0 of shields.length ? subtractBoxes(o, shields) : [o]) {
              const rl0 = (r0.x2 - r0.x1) / 1000;
              if (rl0 <= 0) continue;
              if (below) taken += fringe * (halo === null ? 1 : spread((mSub * r0.y2) / 1000) - spread((mSub * r0.y1) / 1000)) * rl0;
              if (!couples || q.net === p.net) continue;
              for (const r of veil ? subtractBoxes(r0, veil) : [r0]) {
                const rl = (r.x2 - r.x1) / 1000;
                if (rl <= 0) continue;
                const dn = r.y1 / 1000, df = r.y2 / 1000;
                const cfrac = halo === null ? 1 : spread(m * df) - spread(m * dn);
                if (cfrac <= 0) continue;
                const aF = sideCap[key] * cfrac * rl;
                const k = p.net < q.net ? `${p.net}\u0000${q.net}` : `${q.net}\u0000${p.net}`;
                out.pairs.set(k, (out.pairs.get(k) ?? 0) + aF);
                const at = global((r.x1 + r.x2) / 2, (r.y1 + r.y2) / 2);
                out.couplings.push({ edge: p.id, plate: q.id, aF, x: at.x, y: at.y });
              }
            }
          }
        }
      }
    }
    if (taken > 0) out.substrate.set(p.id, taken);
  }
  return out;
}

/**
 * How far side-by-side coupling reaches on a layer (nm): `range` minimum spacings when the
 * caller gives one, else the package's `couplingHalo` (or 3 minimum spacings without one).
 */
export function couplingReach(tech: ParasiticTech | undefined, smin: number, range?: number): number {
  if (range !== undefined || !tech?.couplingHalo) return smin * (range ?? 3);
  return Math.max(3 * smin, tech.couplingHalo * 1000);
}

/**
 * Sidewall coupling (aF) of a run `open` nm long at `gap` nm: `couplingCap` (aF/µm at the minimum
 * spacing) scaled as 1/(gap + offset) (Magic's sidewall form; `offset` in µm, plain 1/gap
 * without one). A gap under the minimum is held where the formula would blow up.
 */
export function sidewallCoupling(couplingCap: number, offset: number | undefined, smin: number, gap: number, open: number): number {
  const off = (offset ?? 0) * 1000;
  const den = Math.max(gap + off, (smin + off) / 4, 1);
  return couplingCap * (open / 1000) * ((smin + off) / den);
}

/**
 * How much of a wire lies over each N-well: area (µm²) and edge length (µm) inside the well.
 * Where the package declares Magic's fringe model (`edgeFringeModel`), the well is a conductor
 * as in Magic's decks: the wire's capacitance there goes to the well's net, not to ground.
 */
export function overWells<W extends { box: Box; net: string }>(box: Box, wells: W[]): { well: W; net: string; box: Box; areaUm2: number; edgeUm: number }[] {
  const out: { well: W; net: string; box: Box; areaUm2: number; edgeUm: number }[] = [];
  const seen: Box[] = [];
  for (const w of wells) {
    const o = intersect(box, w.box);
    if (!o) continue;
    // Overlapping N-well shapes must not count the same wire area or edge twice.
    const fresh = seen.length ? subtractBoxes(o, seen) : [o];
    seen.push(o);
    if (!fresh.length) continue;
    let area = 0, edge = 0;
    for (const f of fresh) {
      area += (f.x2 - f.x1) * (f.y2 - f.y1);
      if (f.y1 === box.y1) edge += f.x2 - f.x1;
      if (f.y2 === box.y2) edge += f.x2 - f.x1;
      if (f.x1 === box.x1) edge += f.y2 - f.y1;
      if (f.x2 === box.x2) edge += f.y2 - f.y1;
    }
    out.push({ well: w, net: w.net, box: w.box, areaUm2: area / 1e6, edgeUm: edge / 1000 });
  }
  return out;
}

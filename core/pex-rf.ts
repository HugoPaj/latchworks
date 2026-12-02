// RF parasitic extraction: the series R, the partial self and mutual inductance and the
// substrate capacitance of the wiring between a cell's pins (an inductor's coil, a
// transformer's windings, a line), written as an RLCK subcircuit for ngspice.
//
// Each metal shape becomes centerline segments: a rectangle along its long side, and a 45°
// polygon drawn by `octOutline` along its centerline, recovered by pairing its two sides. Segments
// connect where they touch on one layer or where a cut of the via layer between theirs lies in
// both. For every conductor with two or more pins, the path from one pin to the farthest one
// gives the branches between consecutive pins, each segment oriented along the current.
// - Self inductance of a bar (Grover): L = μ0·l/2π · [ln(2l/(w+t)) + 1/2 + 0.2235·(w+t)/l].
// - Mutual inductance of parallel filaments (Grover): M = μ0/4π · Σ ±[x·asinh(x/d) − √(x²+d²)]
//   over the ends' offsets; perpendicular segments couple not at all; 45° segments by the cosine
//   of the angle and the projection of one onto the other.
// - Resistance: the sheet resistance at DC, times the skin-effect factor √(1 + (t/2δ)²) at the
//   extraction frequency, plus the via cuts on the path.
// - Capacitance: the area and fringe capacitance to the substrate, half at each end of a branch.
// Pure and PDK-agnostic: the numbers come from the package's stackup and parasitics.

import type { Pdk } from "./pdk.ts";
import { CUT_LINKS, LAYER, type LayerName, type LayoutCell, type LayoutPin, type LayoutRect } from "./layout-types.ts";
import { flattenLayout, polygonSignedArea, type PolyPoints } from "./layout-spatial.ts";
import { MU0, layerCutRes, layerSheetRes, layerSubstrateCap, skinFactor, stackLayer, stackupOf } from "./rf-stackup.ts";

export interface RfSegment {
  /** Source shape id. */
  shape: string;
  layer: LayerName;
  net?: string;
  /** Centerline ends, nm. */
  ax: number;
  ay: number;
  bx: number;
  by: number;
  /** Width, nm. */
  w: number;
}

export interface RfBranch {
  /** Element name stem (B1, B2, ...). */
  name: string;
  from: string;
  to: string;
  layers: LayerName[];
  lengthUm: number;
  lNh: number;
  rDcOhm: number;
  /** Series resistance at the extraction frequency (skin effect). */
  rOhm: number;
  /** Capacitance to the substrate, fF (half at each end). */
  cFf: number;
  /** ωL/R at the extraction frequency. */
  q: number;
  /** Via cuts the path crosses, as series resistance (Ω), included in rOhm / rDcOhm. */
  viaOhm: number;
}

export interface RfCoupling {
  a: string;
  b: string;
  mNh: number;
  k: number;
}

/** One branch's oriented centerline, for the EM decks (core/em-extract.ts). */
export interface RfPath {
  branch: string;
  from: string;
  to: string;
  segs: { layer: LayerName; sx: number; sy: number; ex: number; ey: number; w: number; zUm: number; tUm: number }[];
}

export interface RfParasiticsOptions {
  /** Extraction frequency for the skin effect, GHz (default 5). */
  fGhz?: number;
  /** Subcircuit name (default: the cell's name). */
  subcktName?: string;
  /** Only these pins (default every pin). */
  pins?: string[];
  /** Drop couplings weaker than this |k| (default 0.001). */
  minK?: number;
}

export interface RfParasitics {
  cell: string;
  fGhz: number;
  ports: string[];
  branches: RfBranch[];
  couplings: RfCoupling[];
  subcktName: string;
  subckt: string;
  segments: number;
  /** Each branch's oriented segments (nm), bottom of each metal at zUm. */
  paths: RfPath[];
  notes: string[];
  summary: string;
}

const METALS_AND_CUTS = CUT_LINKS.filter(([cut]) => cut !== "CONT");

/** The via layer between two metals, if they are neighbours. */
function cutBetween(a: LayerName, b: LayerName): LayerName | null {
  for (const [cut, [l1, l2]] of METALS_AND_CUTS) if ((l1 === a && l2 === b) || (l1 === b && l2 === a)) return cut;
  return null;
}

const sign = (v: number) => (v > 0 ? 1 : v < 0 ? -1 : 0);

/**
 * The centerline of a strip outline drawn along a path (each edge of one side parallel to the
 * matching edge of the other): points and the width of each step. Null when the polygon is not one.
 */
export function polygonCenterline(points: PolyPoints): { pts: [number, number][]; widths: number[] } | null {
  let p = points;
  if (p.length < 4 || p.length % 2) return null;
  if (polygonSignedArea(p) < 0) p = [...p].reverse();
  const n = p.length, m = n / 2;
  let best: { pts: [number, number][]; widths: number[]; score: number } | null = null;
  for (let k = 0; k < n; k++) {
    const a = (i: number) => p[(k + i) % n];
    const b = (i: number) => p[(((k - 1 - i) % n) + n) % n];
    let ok = true;
    let score = 0;
    const pts: [number, number][] = [];
    const widths: number[] = [];
    for (let i = 0; i < m && ok; i++) {
      const ai = a(i), bi = b(i);
      score += Math.hypot(ai[0] - bi[0], ai[1] - bi[1]);
      pts.push([(ai[0] + bi[0]) / 2, (ai[1] + bi[1]) / 2]);
      if (i + 1 < m) {
        const an = a(i + 1), bn = b(i + 1);
        const da = [sign(an[0] - ai[0]), sign(an[1] - ai[1])], db = [sign(bn[0] - bi[0]), sign(bn[1] - bi[1])];
        if ((!da[0] && !da[1]) || da[0] !== db[0] || da[1] !== db[1]) ok = false;
        else {
          const len = Math.hypot(an[0] - ai[0], an[1] - ai[1]);
          const ux = (an[0] - ai[0]) / len, uy = (an[1] - ai[1]) / len;
          widths.push(Math.abs(ux * (bi[1] - ai[1]) - uy * (bi[0] - ai[0])));
        }
      }
    }
    if (ok && (!best || score < best.score)) best = { pts, widths, score };
  }
  return best && { pts: best.pts, widths: best.widths };
}

/** Centerline segments of every metal shape (fill, keep-outs and markers left out). */
export function rfSegments(layout: LayoutCell): { segments: RfSegment[]; cuts: LayoutRect[] } {
  const flat = flattenLayout(layout);
  const segments: RfSegment[] = [];
  const cuts: LayoutRect[] = [];
  for (const s of flat.shapes) {
    if (s.role === "fill" || s.role === "keepout") continue;
    const kind = LAYER[s.layer]?.kind;
    if (kind === "cut") {
      cuts.push(s);
      continue;
    }
    if (kind !== "metal") continue;
    const cl = s.points ? polygonCenterline(s.points) : null;
    if (cl) {
      for (let i = 0; i + 1 < cl.pts.length; i++) {
        const [ax, ay] = cl.pts[i], [bx, by] = cl.pts[i + 1];
        if (ax === bx && ay === by) continue;
        segments.push({ shape: s.id, layer: s.layer, net: s.net, ax, ay, bx, by, w: cl.widths[i] });
      }
      continue;
    }
    const w = s.x2 - s.x1, h = s.y2 - s.y1;
    if (w >= h) segments.push({ shape: s.id, layer: s.layer, net: s.net, ax: s.x1, ay: (s.y1 + s.y2) / 2, bx: s.x2, by: (s.y1 + s.y2) / 2, w: h });
    else segments.push({ shape: s.id, layer: s.layer, net: s.net, ax: (s.x1 + s.x2) / 2, ay: s.y1, bx: (s.x1 + s.x2) / 2, by: s.y2, w });
  }
  return { segments, cuts };
}

/** Distance from a point to a segment. */
function pointSeg(px: number, py: number, s: RfSegment): number {
  const dx = s.bx - s.ax, dy = s.by - s.ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - s.ax) * dx + (py - s.ay) * dy) / l2)) : 0;
  return Math.hypot(px - (s.ax + t * dx), py - (s.ay + t * dy));
}

function segsIntersect(a: RfSegment, b: RfSegment): boolean {
  const o = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) => sign((qx - px) * (ry - py) - (qy - py) * (rx - px));
  const o1 = o(a.ax, a.ay, a.bx, a.by, b.ax, b.ay), o2 = o(a.ax, a.ay, a.bx, a.by, b.bx, b.by);
  const o3 = o(b.ax, b.ay, b.bx, b.by, a.ax, a.ay), o4 = o(b.ax, b.ay, b.bx, b.by, a.bx, a.by);
  return o1 !== o2 && o3 !== o4;
}

function segDist(a: RfSegment, b: RfSegment): number {
  if (segsIntersect(a, b)) return 0;
  return Math.min(pointSeg(a.ax, a.ay, b), pointSeg(a.bx, a.by, b), pointSeg(b.ax, b.ay, a), pointSeg(b.bx, b.by, a));
}

const segLen = (s: RfSegment) => Math.hypot(s.bx - s.ax, s.by - s.ay);

/** Grover's partial self inductance of a bar (H); lengths in m. */
export function barSelfInductance(l: number, w: number, t: number): number {
  if (l <= 0) return 0;
  const v = Math.log((2 * l) / (w + t)) + 0.5 + (0.2235 * (w + t)) / l;
  return Math.max(0, ((MU0 * l) / (2 * Math.PI)) * v);
}

/** Mutual inductance of two parallel filaments along one axis: [a1,a2] and [b1,b2] at distance d (H; m). */
export function parallelMutual(a1: number, a2: number, b1: number, b2: number, d: number): number {
  const G = (x: number) => x * Math.asinh(x / d) - Math.sqrt(x * x + d * d);
  return (MU0 / (4 * Math.PI)) * (G(a2 - b1) - G(a2 - b2) - G(a1 - b1) + G(a1 - b2));
}

interface Oriented {
  seg: RfSegment;
  /** Unit direction of the current. */
  ux: number;
  uy: number;
  /** Start point (nm). */
  sx: number;
  sy: number;
  len: number;
  z: number;
  t: number;
}

/** Signed mutual inductance of two oriented segments (H). */
function mutual(a: Oriented, b: Oriented): number {
  const cos = a.ux * b.ux + a.uy * b.uy;
  if (Math.abs(cos) < 1e-6) return 0;
  // Project b on a's axis.
  const pa = (x: number, y: number) => (x - a.sx) * a.ux + (y - a.sy) * a.uy;
  const ex = b.sx + b.ux * b.len, ey = b.sy + b.uy * b.len;
  let b1 = pa(b.sx, b.sy), b2 = pa(ex, ey);
  const mx = (b.sx + ex) / 2, my = (b.sy + ey) / 2;
  const perp = Math.abs((mx - a.sx) * a.uy - (my - a.sy) * a.ux);
  const gmd = 0.2235 * (Math.max(a.seg.w, b.seg.w) + Math.max(a.t, b.t));
  const d = Math.max(Math.hypot(perp, Math.abs(a.z - b.z)), gmd) * 1e-9;
  if (b1 > b2) [b1, b2] = [b2, b1];
  const m = parallelMutual(0, a.len * 1e-9, b1 * 1e-9, b2 * 1e-9, d);
  // Neumann: the coupling goes as cos θ over b's full length, and the projection on a's axis
  // shortens b by |cos θ|; the two cancel in magnitude, leaving the sign of cos θ.
  return sign(cos) * m;
}

const fmt = (v: number) => Number(v.toPrecision(6)).toString();
const spiceName = (s: string) => s.replace(/[^A-Za-z0-9_]/g, "_") || "n";

/**
 * Extracts the RLCK model of the wiring between a layout's pins at `fGhz`: one branch per pair of
 * neighbouring pins on a conductor, K couplings between every two branches, a subcircuit with
 * the pins as ports and the substrate at node 0.
 */
export function extractRfParasitics(layout: LayoutCell, pdk: Pdk, opts: RfParasiticsOptions = {}): RfParasitics {
  const fGhz = opts.fGhz ?? 5;
  const f = fGhz * 1e9;
  const stack = stackupOf(pdk);
  const notes: string[] = [];
  if (stack.generic) notes.push(`${pdk.manifest.name} has no layout.stackup: generic metal heights and thicknesses stand in. Add a stackup to the package for better numbers.`);
  const { segments, cuts } = rfSegments(layout);
  const layerOf = (l: LayerName) => stackLayer(pdk, l, stack);
  // Connectivity.
  const n = segments.length;
  const adj: number[][] = Array.from({ length: n }, () => []);
  const cutsBy = new Map<LayerName, LayoutRect[]>();
  for (const c of cuts) (cutsBy.get(c.layer) ?? cutsBy.set(c.layer, []).get(c.layer)!).push(c);
  const box = (s: RfSegment) => ({ x1: Math.min(s.ax, s.bx) - s.w / 2, y1: Math.min(s.ay, s.by) - s.w / 2, x2: Math.max(s.ax, s.bx) + s.w / 2, y2: Math.max(s.ay, s.by) + s.w / 2 });
  const boxes = segments.map(box);
  const viaCount = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const a = segments[i], ba = boxes[i];
    for (let j = i + 1; j < n; j++) {
      const b = segments[j], bb = boxes[j];
      if (ba.x2 < bb.x1 || bb.x2 < ba.x1 || ba.y2 < bb.y1 || bb.y2 < ba.y1) continue;
      if (a.layer === b.layer) {
        if (segDist(a, b) <= (a.w + b.w) / 2 + 1) {
          adj[i].push(j);
          adj[j].push(i);
        }
        continue;
      }
      const cut = cutBetween(a.layer, b.layer);
      if (!cut) continue;
      let k = 0;
      for (const c of cutsBy.get(cut) ?? []) {
        const cx = (c.x1 + c.x2) / 2, cy = (c.y1 + c.y2) / 2;
        if (pointSeg(cx, cy, a) <= a.w / 2 + 1 && pointSeg(cx, cy, b) <= b.w / 2 + 1) k++;
      }
      if (k) {
        adj[i].push(j);
        adj[j].push(i);
        viaCount.set(`${i}:${j}`, k);
        viaCount.set(`${j}:${i}`, k);
      }
    }
  }
  // Pins on segments.
  const pinList = layout.pins.filter((p) => !opts.pins || opts.pins.includes(p.name));
  const segOfPin = (p: LayoutPin): number => {
    const cx = (p.x1 + p.x2) / 2, cy = (p.y1 + p.y2) / 2;
    let best = -1, bd = Infinity;
    segments.forEach((s, i) => {
      if (s.layer !== p.layer) return;
      const d = pointSeg(cx, cy, s) - s.w / 2;
      if (d <= 1 && d < bd) {
        bd = d;
        best = i;
      }
    });
    return best;
  };
  const pinSeg = new Map<string, number>();
  for (const p of pinList) {
    const s = segOfPin(p);
    if (s < 0) notes.push(`Pin ${p.name} lies on no ${LAYER[p.layer].label} wiring; it is left out. Move the pin onto its wire, then extract again.`);
    else if (!pinSeg.has(p.name)) pinSeg.set(p.name, s);
  }
  // Conductors (components).
  const comp = new Array<number>(n).fill(-1);
  let nc = 0;
  for (let i = 0; i < n; i++) {
    if (comp[i] >= 0) continue;
    const st = [i];
    comp[i] = nc;
    while (st.length) {
      const u = st.pop()!;
      for (const v of adj[u]) if (comp[v] < 0) {
        comp[v] = nc;
        st.push(v);
      }
    }
    nc++;
  }
  const bfs = (from: number) => {
    const prev = new Array<number>(n).fill(-2);
    const dist = new Array<number>(n).fill(Infinity);
    prev[from] = -1;
    dist[from] = 0;
    const q = [from];
    for (let h = 0; h < q.length; h++) {
      const u = q[h];
      for (const v of adj[u]) if (prev[v] === -2) {
        prev[v] = u;
        dist[v] = dist[u] + 1;
        q.push(v);
      }
    }
    return { prev, dist };
  };
  const pinPos = (name: string): [number, number] => {
    const p = pinList.find((q) => q.name === name)!;
    return [(p.x1 + p.x2) / 2, (p.y1 + p.y2) / 2];
  };
  /** The segments of a chain, each oriented along the current from `startP` to `endP`. */
  const orient = (chain: number[], startP: [number, number], endP: [number, number]): Oriented[] => {
    const pos = (k: number): [number, number] => {
      const s = segments[chain[k]];
      return [(s.ax + s.bx) / 2, (s.ay + s.by) / 2];
    };
    return chain.map((idx, k) => {
      const s = segments[idx];
      const prevP = k > 0 ? pos(k - 1) : startP;
      const nextP = k + 1 < chain.length ? pos(k + 1) : endP;
      const fwd = Math.hypot(s.ax - prevP[0], s.ay - prevP[1]) + Math.hypot(s.bx - nextP[0], s.by - nextP[1]);
      const rev = Math.hypot(s.bx - prevP[0], s.by - prevP[1]) + Math.hypot(s.ax - nextP[0], s.ay - nextP[1]);
      const [sx, sy, ex, ey] = fwd <= rev ? [s.ax, s.ay, s.bx, s.by] : [s.bx, s.by, s.ax, s.ay];
      const len = Math.hypot(ex - sx, ey - sy);
      const L = layerOf(s.layer);
      return { seg: s, ux: (ex - sx) / len, uy: (ey - sy) / len, sx, sy, len, z: (L.zUm + L.thicknessUm / 2) * 1000, t: L.thicknessUm * 1000 };
    });
  };
  interface PathBranch {
    from: string;
    to: string;
    segs: Oriented[];
    viaOhm: number;
  }
  const paths: PathBranch[] = [];
  const byComp = new Map<number, string[]>();
  for (const [name, s] of pinSeg) (byComp.get(comp[s]) ?? byComp.set(comp[s], []).get(comp[s])!).push(name);
  for (const [, names] of byComp) {
    if (names.length < 2) continue;
    const start = names[0];
    const { prev, dist } = bfs(pinSeg.get(start)!);
    const end = [...names.slice(1)].sort((a, b) => dist[pinSeg.get(b)!] - dist[pinSeg.get(a)!])[0];
    const chain: number[] = [];
    for (let u = pinSeg.get(end)!; u >= 0; u = prev[u]) chain.unshift(u);
    // Pins along the chain, in order; a pin off it (a centre tap) joins it at a junction node.
    const stops: { name: string; at: number }[] = [];
    const stubs: { pin: string; junction: string; chain: number[] }[] = [];
    for (const nm of names) {
      const at = chain.indexOf(pinSeg.get(nm)!);
      if (at >= 0) {
        stops.push({ name: nm, at });
        continue;
      }
      const t = bfs(pinSeg.get(nm)!);
      let join = -1;
      chain.forEach((u, k) => {
        if (join < 0 || t.dist[u] < t.dist[chain[join]]) join = k;
      });
      const stub: number[] = [];
      for (let u = t.prev[chain[join]]; u >= 0; u = t.prev[u]) stub.push(u);
      const junction = `${nm}_j`;
      if (!stops.some((q) => q.at === join)) stops.push({ name: junction, at: join });
      stubs.push({ pin: nm, junction: stops.find((q) => q.at === join)!.name, chain: [chain[join], ...stub] });
    }
    stops.sort((a, b) => a.at - b.at);
    const viaOf = (c: number[], lo: number, hi: number) => {
      let ohm = 0;
      for (let k = lo; k < hi; k++) {
        const v = viaCount.get(`${c[k]}:${c[k + 1]}`);
        if (v) ohm += layerCutRes(pdk, cutBetween(segments[c[k]].layer, segments[c[k + 1]].layer)!) / v;
      }
      return ohm;
    };
    const oriented = orient(chain, pinPos(start), pinPos(end));
    for (let i = 0; i + 1 < stops.length; i++) {
      const lo = stops[i].at, hi = stops[i + 1].at;
      // The segment a stop sits on belongs to the branch that ends there.
      paths.push({ from: stops[i].name, to: stops[i + 1].name, segs: oriented.slice(i === 0 ? lo : lo + 1, hi + 1), viaOhm: viaOf(chain, lo, hi) });
    }
    for (const st of stubs) {
      const s0 = segments[st.chain[0]];
      const o = orient(st.chain, [(s0.ax + s0.bx) / 2, (s0.ay + s0.by) / 2], pinPos(st.pin));
      paths.push({ from: st.junction, to: st.pin, segs: o.slice(1), viaOhm: viaOf(st.chain, 0, st.chain.length - 1) });
    }
  }
  if (!paths.length) notes.push(`No two pins of ${layout.name} share a conductor, so there is nothing in series to extract. Give the coil or line a pin at each end, then extract again.`);
  // Per-branch numbers.
  const branches: RfBranch[] = paths.map((p, i) => {
    let L = 0, rdc = 0, rf = 0, cF = 0, len = 0;
    const layers = new Set<LayerName>();
    for (const a of p.segs) {
      layers.add(a.seg.layer);
      const sl = layerOf(a.seg.layer);
      const lm = a.len * 1e-9, wm = a.seg.w * 1e-9, tm = sl.thicknessUm * 1e-6;
      L += barSelfInductance(lm, wm, tm);
      const r = (layerSheetRes(pdk, a.seg.layer) * a.len) / Math.max(1, a.seg.w);
      rdc += r;
      rf += r * skinFactor(f, sl.conductivitySm, tm);
      const cap = layerSubstrateCap(pdk, a.seg.layer);
      cF += ((a.len / 1000) * (a.seg.w / 1000) * cap.area + 2 * (a.len / 1000) * cap.fringe) * 1e-3;
      len += a.len;
    }
    for (let x = 0; x < p.segs.length; x++) for (let y = 0; y < p.segs.length; y++) if (x !== y) L += mutual(p.segs[x], p.segs[y]);
    const rTot = rf + p.viaOhm;
    const lNh = L * 1e9;
    return {
      name: `B${i + 1}`, from: p.from, to: p.to, layers: [...layers], lengthUm: len / 1000, lNh, rDcOhm: rdc + p.viaOhm, rOhm: rTot, cFf: cF, viaOhm: p.viaOhm,
      q: rTot > 0 ? (2 * Math.PI * f * L) / rTot : Infinity,
    };
  });
  const couplings: RfCoupling[] = [];
  const minK = opts.minK ?? 1e-3;
  for (let i = 0; i < paths.length; i++) for (let j = i + 1; j < paths.length; j++) {
    let M = 0;
    for (const a of paths[i].segs) for (const b of paths[j].segs) if (a.seg !== b.seg) M += mutual(a, b);
    const li = branches[i].lNh * 1e-9, lj = branches[j].lNh * 1e-9;
    if (li <= 0 || lj <= 0) continue;
    const k = Math.max(-0.99, Math.min(0.99, M / Math.sqrt(li * lj)));
    if (Math.abs(k) >= minK) couplings.push({ a: branches[i].name, b: branches[j].name, mNh: M * 1e9, k });
  }
  // The subcircuit.
  const ports = [...new Set(paths.flatMap((p) => [p.from, p.to]))].filter((p) => pinSeg.has(p));
  const subcktName = spiceName(opts.subcktName ?? layout.name);
  const node = (pin: string) => (pin === "0" ? "0" : spiceName(pin));
  const lines = [
    `* RLCK model of ${layout.name} at ${fGhz} GHz (Latchworks RF extraction: Grover partial inductance, skin effect, substrate capacitance)`,
    `.subckt ${subcktName} ${ports.map(node).join(" ")}`,
  ];
  const cAt = new Map<string, number>();
  for (const b of branches) {
    lines.push(`* ${b.name}: ${b.from} -> ${b.to}, ${b.lengthUm.toFixed(1)} um on ${b.layers.join("/")}, L=${b.lNh.toFixed(4)} nH, Rdc=${b.rDcOhm.toFixed(4)} ohm, Q=${b.q.toFixed(2)}`);
    lines.push(`R${b.name} ${node(b.from)} ${b.name}_m ${fmt(Math.max(b.rOhm, 1e-6))}`);
    lines.push(`L${b.name} ${b.name}_m ${node(b.to)} ${fmt(b.lNh * 1e-9)}`);
    for (const pin of [b.from, b.to]) cAt.set(pin, (cAt.get(pin) ?? 0) + b.cFf / 2);
  }
  for (const [pin, c] of cAt) if (pin !== "0" && c > 0) lines.push(`C_${node(pin)} ${node(pin)} 0 ${fmt(c * 1e-15)}`);
  couplings.forEach((c, i) => lines.push(`K${i + 1} L${c.a} L${c.b} ${fmt(c.k)}`));
  lines.push(`.ends ${subcktName}`);
  const summary = branches.length
    ? `${layout.name}: ${branches.map((b) => `${b.from}–${b.to} ${b.lNh.toFixed(3)} nH, ${b.rOhm.toFixed(3)} Ω, Q ${b.q.toFixed(1)} at ${fGhz} GHz`).join("; ")}${couplings.length ? `; ${couplings.map((c) => `k(${c.a},${c.b}) ${c.k.toFixed(3)}`).join(", ")}` : ""}.`
    : `${layout.name}: nothing to extract. ${notes[notes.length - 1] ?? ""}`;
  const rfPaths: RfPath[] = paths.map((p, i) => ({
    branch: branches[i].name, from: p.from, to: p.to,
    segs: p.segs.map((a) => ({ layer: a.seg.layer, sx: a.sx, sy: a.sy, ex: a.sx + a.ux * a.len, ey: a.sy + a.uy * a.len, w: a.seg.w, zUm: layerOf(a.seg.layer).zUm, tUm: a.t / 1000 })),
  }));
  return { cell: layout.name, fGhz, ports, branches, couplings, subcktName, subckt: lines.join("\n") + "\n", segments: segments.length, paths: rfPaths, notes, summary };
}

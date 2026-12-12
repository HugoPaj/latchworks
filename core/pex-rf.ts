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
//   over the ends' offsets; perpendicular segments couple not at all; segments at 45° by Neumann's
//   integral (Gauss–Legendre), which FastHenry agrees with.
// - Resistance: the sheet resistance at DC, times the skin-effect factor of the wire's rectangular
//   cross-section at the extraction frequency (`skinFactor`), plus the via cuts on the path.
// - Shunt to the substrate, half at each end of a branch: the oxide capacitance (the package's area
//   and fringe capacitance) in series with the silicon under it, R_sub ∥ C_sub to ground (the
//   standard Π model; `substrateUnder` in core/rf-stackup.ts). Where a grounded shield (a patterned
//   ground shield, a ground plane) lies under the wire, that part of it couples to the shield instead,
//   with no silicon loss.
// - Capacitance between the wires: lateral between neighbouring parallel runs on one layer (adjacent
//   turns) and the overlap where wires on two layers cross (the underpass under the turns), each
//   lumped onto the branch ends by its energy: C·(f_a − f_b)² across a branch for two points at
//   fractions f_a, f_b of its length (the voltage along a coil is about linear), bilinearly between
//   two branches.
// - Closed loops of metal with no pins in series (a guard ring around the coil): a shorted turn
//   whose eddy current, coupled by its mutual inductance, takes inductance off the coil and adds loss.
// A patterned ground shield is a tree (no closed loop), so it carries no eddy current and acts only on
// the shunt. Pure and PDK-agnostic: the numbers come from the package's stackup and parasitics.

import type { Pdk } from "./pdk.ts";
import { CUT_LINKS, LAYER, type LayerName, type LayoutCell, type LayoutPin, type LayoutRect } from "./layout-types.ts";
import { flattenLayout, polygonSignedArea, type PolyPoints } from "./layout-spatial.ts";
import { EPS0, MU0, lateralCapPerM, layerCutRes, layerSheetRes, layerSubstrateCap, shuntAdmittance, skinFactor, stackLayer, stackupOf, substrateConductivity, substrateUnder } from "./rf-stackup.ts";
import { cadd, cinv, cx, invertComplex, solveComplex } from "./complex-matrix.ts";
import type { Complex } from "./rf.ts";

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
  /** The source shape's role (guard ring, shield, route). */
  role?: LayoutRect["role"];
  /**
   * The drawn outline of this piece (a convex quadrilateral: the rectangle, or the polygon's strip
   * between two centerline points). Connectivity, pins and cuts are tested against it, not against
   * the centerline widened by w/2, which would reach w/2 past a wire's end.
   */
  outline?: [number, number][];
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
  /** Oxide capacitance to the substrate, fF (half at each end), in series with the silicon below. */
  cFf: number;
  /** The silicon under it (R_sub ∥ C_sub, half at each end): fF and Ω; 0 and Infinity over an ideal ground. */
  cSubFf: number;
  rSubOhm: number;
  /** Capacitance to a grounded shield under the wire (no silicon loss), fF (half at each end). */
  cShieldFf: number;
  /** ωL/R at the extraction frequency (the wire alone). */
  q: number;
  /** Via cuts the path crosses, as series resistance (Ω), included in rOhm / rDcOhm. */
  viaOhm: number;
  /** With the eddy currents of closed loops nearby (guard rings) reflected in, at the extraction frequency. */
  lEffNh: number;
  rEffOhm: number;
  qEff: number;
}

/** A closed loop of metal with no pins in series (a guard ring): a shorted turn coupled to the branches. */
export interface RfLoop {
  /** Element name stem (G1, G2, ...). */
  name: string;
  net?: string;
  layers: LayerName[];
  lengthUm: number;
  lNh: number;
  rOhm: number;
  /** Its oriented centerline (counter-clockwise), as `RfPath.segs`. */
  segs: RfPath["segs"];
}

/** Two-stage Foster parallel-RL skin-effect ladder matching R_dc at DC, R(f0) at f0, and √f growth across the band. */
export interface SkinLadder {
  rDc: number;
  sections: { r: number; l: number }[];
  /** Main coupled inductance (H), reduced by the ladder's reactance at f0 so total L(f0) matches L_tot. */
  lMain: number;
}

/** Synthesizes a passive 2-stage Foster RL ladder for skin effect when R(f0) exceeds R_dc. */
/** A skin ladder's impedance at ω: rDc + jωL_main + Σ (R_k ∥ jωL_k). */
export function skinLadderImpedance(sk: SkinLadder, w: number): Complex {
  let re = sk.rDc, im = w * sk.lMain;
  for (const sec of sk.sections) {
    const wl = w * sec.l, den = sec.r * sec.r + wl * wl;
    re += (sec.r * wl * wl) / den;
    im += (wl * sec.r * sec.r) / den;
  }
  return { re, im };
}

export function buildSkinLadder(rDcOhm: number, rAtFOhm: number, lTotH: number, fHz: number): SkinLadder {
  const rDc = Math.max(rDcOhm, 1e-6);
  const dR = rAtFOhm - rDc;
  if (!(dR > 0.01 * rDc) || !(fHz > 0)) {
    return { rDc: Math.max(rAtFOhm, 1e-6), sections: [], lMain: lTotH };
  }
  const w0 = 2 * Math.PI * fHz;
  // Two geometric corner frequencies ω1 = ω0 / 2.5 and ω2 = 2.5 ω0 with equal R1 = R2 = dR:
  // Re{Z(jω0)} = rDc + dR * (2.5²/(1+2.5²) + 0.4²/(1+0.4²)) = rDc + dR = rAtFOhm identically,
  // while Z(0) = rDc exactly and Re{Z(jω)} tracks √f across [f0/4, 4 f0].
  const w1 = w0 / 2.5;
  const w2 = w0 * 2.5;
  const r1 = dR, r2 = dR;
  const l1 = r1 / w1, l2 = r2 / w2;
  const lAtF = l1 / (1 + 2.5 * 2.5) + l2 / (1 + 0.4 * 0.4);
  const lMain = lTotH > 2 * lAtF ? lTotH - lAtF : Math.max(0.5 * lTotH, lTotH - lAtF);
  return { rDc, sections: [{ r: r1, l: l1 }, { r: r2, l: l2 }], lMain };
}

/**
 * Ensures the symmetric normalized coupling matrix K (K_ii = 1, K_ij = k_ij) across all coupled
 * inductors is strictly positive-definite (λ_min >= minEig) so SPICE mutual-inductance matrices
 * never cause transient/AC divergence. When non-PD, uniformly scales off-diagonal couplings by
 * α = (1 - minEig) / (1 - λ_min), preserving all pairwise coupling ratios.
 */
export function enforcePositiveDefiniteCouplings(
  names: string[],
  couplings: RfCoupling[],
  minEig = 1e-3,
): { couplings: RfCoupling[]; shrunk: boolean; minEigenvalue: number } {
  const m = names.length;
  if (m < 2 || !couplings.length) return { couplings, shrunk: false, minEigenvalue: 1 };
  const idx = new Map(names.map((n, i) => [n, i]));
  const A: number[][] = Array.from({ length: m }, (_, i) => Array.from({ length: m }, (_, j) => (i === j ? 1 : 0)));
  for (const c of couplings) {
    const i = idx.get(c.a), j = idx.get(c.b);
    if (i === undefined || j === undefined || i === j) continue;
    A[i][j] = c.k;
    A[j][i] = c.k;
  }
  // Cyclic Jacobi eigenvalues of symmetric m×m matrix A.
  for (let sweep = 0; sweep < 24; sweep++) {
    let changed = false;
    for (let p = 0; p < m - 1; p++) {
      for (let q = p + 1; q < m; q++) {
        const apq = A[p][q];
        if (Math.abs(apq) < 1e-14) continue;
        changed = true;
        const tau = (A[q][q] - A[p][p]) / (2 * apq);
        const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
        const cs = 1 / Math.sqrt(1 + t * t);
        const sn = t * cs;
        const app = A[p][p], aqq = A[q][q];
        A[p][p] = app - t * apq;
        A[q][q] = aqq + t * apq;
        A[p][q] = A[q][p] = 0;
        for (let r = 0; r < m; r++) {
          if (r === p || r === q) continue;
          const arp = A[r][p], arq = A[r][q];
          A[r][p] = A[p][r] = cs * arp - sn * arq;
          A[r][q] = A[q][r] = sn * arp + cs * arq;
        }
      }
    }
    if (!changed) break;
  }
  let minLambda = Infinity;
  for (let i = 0; i < m; i++) if (A[i][i] < minLambda) minLambda = A[i][i];
  if (minLambda >= minEig) return { couplings, shrunk: false, minEigenvalue: minLambda };
  const targetEig = Math.min(0.5, minEig * 1.05 + 1e-6);
  const alpha = (1 - targetEig) / (1 - minLambda);
  return {
    couplings: couplings.map((c) => ({ ...c, k: c.k * alpha, mNh: c.mNh * alpha })),
    shrunk: true,
    minEigenvalue: minLambda,
  };
}

/** The model as a circuit: series R–L elements (mutually coupled), shunts to ground and capacitors, node "0" ground. */
export interface RfNetwork {
  /** Series R + jωL (or broadband Foster skin-effect RL ladder) between `a` and `b`; a loop's `a` and `b` are both "0". */
  inductors: { name: string; a: string; b: string; rOhm: number; lH: number; skin?: SkinLadder }[];
  /** Mutual inductance between two `inductors` (by name), H. */
  mutuals: { a: string; b: string; mH: number }[];
  /** At a node: the oxide capacitance in series with the silicon (G ∥ C) to ground, and a shield capacitance to ground. F, S. */
  shunts: { node: string; cOx: number; cSub: number; gSub: number; cShield: number }[];
  /** Between two nodes, F. */
  caps: { a: string; b: string; c: number }[];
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
  /**
   * A branch's series values set from a field solver instead of the formulas (by its two pins,
   * `${from}\u0000${to}` in either order): L, DC R and R at `fGhz`. The skin ladder, the shunts
   * and the couplings' k are kept (`calibrateRfToFastHenry`).
   */
  branchValues?: Record<string, { lNh?: number; rDcOhm?: number; rOhm?: number; ladder?: SkinLadder }>;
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
  /** Closed loops (guard rings) coupled to the branches. */
  loops: RfLoop[];
  /** Totals of the capacitance between the wires before lumping, fF: lateral (adjacent runs) and overlap (crossings). */
  lateralCFf: number;
  overlapCFf: number;
  /** The circuit the subcircuit writes, for `rfNetworkImpedance` and the EM decks. */
  network: RfNetwork;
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
export function polygonCenterline(points: PolyPoints): { pts: [number, number][]; widths: number[]; outlines: [number, number][][] } | null {
  let p = points;
  if (p.length < 4 || p.length % 2) return null;
  if (polygonSignedArea(p) < 0) p = [...p].reverse();
  const n = p.length, m = n / 2;
  let best: { pts: [number, number][]; widths: number[]; outlines: [number, number][][]; score: number } | null = null;
  for (let k = 0; k < n; k++) {
    const a = (i: number) => p[(k + i) % n];
    const b = (i: number) => p[(((k - 1 - i) % n) + n) % n];
    let ok = true;
    let score = 0;
    const pts: [number, number][] = [];
    const widths: number[] = [];
    const outlines: [number, number][][] = [];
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
          outlines.push([[ai[0], ai[1]], [an[0], an[1]], [bn[0], bn[1]], [bi[0], bi[1]]]);
        }
      }
    }
    if (ok && (!best || score < best.score)) best = { pts, widths, outlines, score };
  }
  return best && { pts: best.pts, widths: best.widths, outlines: best.outlines };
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
        segments.push({ shape: s.id, layer: s.layer, net: s.net, ax, ay, bx, by, w: cl.widths[i], ...(s.role ? { role: s.role } : {}), outline: cl.outlines[i] });
      }
      continue;
    }
    const w = s.x2 - s.x1, h = s.y2 - s.y1;
    const role = s.role ? { role: s.role } : {};
    const outline: [number, number][] = [[s.x1, s.y1], [s.x2, s.y1], [s.x2, s.y2], [s.x1, s.y2]];
    if (w >= h) segments.push({ shape: s.id, layer: s.layer, net: s.net, ax: s.x1, ay: (s.y1 + s.y2) / 2, bx: s.x2, by: (s.y1 + s.y2) / 2, w: h, ...role, outline });
    else segments.push({ shape: s.id, layer: s.layer, net: s.net, ax: (s.x1 + s.x2) / 2, ay: s.y1, bx: (s.x1 + s.x2) / 2, by: s.y2, w, ...role, outline });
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

/** Distance from a point to a segment's drawn outline (0 inside it); the widened centerline without one. */
function pointToPiece(px: number, py: number, s: RfSegment): number {
  const o = s.outline;
  if (!o) return Math.max(0, pointSeg(px, py, s) - s.w / 2);
  if (pointInPoly([px, py], o)) return 0;
  let d = Infinity;
  for (let i = 0; i < o.length; i++) {
    const [ax, ay] = o[i], [bx, by] = o[(i + 1) % o.length];
    d = Math.min(d, pointSeg(px, py, { shape: "", layer: s.layer, ax, ay, bx, by, w: 0 }));
  }
  return d;
}

/** Distance between two pieces' drawn outlines (0 where they overlap or touch). */
function pieceDist(a: RfSegment, b: RfSegment): number {
  const oa = a.outline, ob = b.outline;
  if (!oa || !ob) return Math.max(0, segDist(a, b) - (a.w + b.w) / 2);
  const edges = (o: [number, number][]) => o.map(([ax, ay], i): RfSegment => ({ shape: "", layer: a.layer, ax, ay, bx: o[(i + 1) % o.length][0], by: o[(i + 1) % o.length][1], w: 0 }));
  if (oa.some((p) => pointInPoly(p, ob)) || ob.some((p) => pointInPoly(p, oa))) return 0;
  let d = Infinity;
  for (const ea of edges(oa)) for (const eb of edges(ob)) d = Math.min(d, segDist(ea, eb));
  return d;
}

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

/**
 * ∬ ln √(u² + h²) du du (u's second antiderivative), for the mean log distance of two strips:
 * ½(u² − h²)·ln √(u² + h²) − ¾u² + h·u·atan(u/h).
 */
function lnDist2(u: number, h: number): number {
  const r2 = u * u + h * h;
  return (r2 > 0 ? 0.25 * (u * u - h * h) * Math.log(r2) : 0) - 0.75 * u * u + (h > 0 ? h * u * Math.atan(u / h) : 0);
}

const GAUSS3: [number, number][] = [[-0.7745966692414834, 5 / 9], [0, 8 / 9], [0.7745966692414834, 5 / 9]];

/**
 * Geometric mean distance of two parallel rectangular cross-sections (widths `w1`, `w2` side by side,
 * thicknesses `t1`, `t2`), their centres `dx` apart across and `dz` apart in height (nm): exact across
 * the widths, Gauss–Legendre through the thicknesses. Two wires stacked face to face are much further
 * apart than their centres (5 µm strips 1.3 µm apart: 2.1 µm), which the coupling of a stacked
 * transformer needs.
 */
export function rectangleGmd(w1: number, t1: number, w2: number, t2: number, dx: number, dz: number): number {
  let lnSum = 0;
  for (const [ga, wa] of GAUSS3) for (const [gb, wb] of GAUSS3) {
    const h = Math.abs(dz + (gb * t2) / 2 - (ga * t1) / 2);
    const I = lnDist2(w1 / 2 - dx + w2 / 2, h) - lnDist2(-w1 / 2 - dx + w2 / 2, h) - lnDist2(w1 / 2 - dx - w2 / 2, h) + lnDist2(-w1 / 2 - dx - w2 / 2, h);
    lnSum += ((wa * wb) / 4) * (I / (w1 * w2));
  }
  return Math.exp(lnSum);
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

const GAUSS4: [number, number][] = [[-0.8611363115940526, 0.3478548451374538], [-0.3399810435848563, 0.6521451548625461], [0.3399810435848563, 0.6521451548625461], [0.8611363115940526, 0.3478548451374538]];

/**
 * Signed mutual inductance of two oriented segments (H). Parallel ones: Grover's closed form for
 * filaments at the geometric mean distance of their two cross-sections (`rectangleGmd`). At an
 * angle (45° turns against straight ones): Neumann's integral μ0/4π · cos θ ∬ dl dl′/r, by
 * composite Gauss–Legendre with pieces no longer than the segments' distance, r floored at the same
 * mean distance. Perpendicular segments do not couple.
 */
function mutual(a: Oriented, b: Oriented): number {
  const cos = a.ux * b.ux + a.uy * b.uy;
  if (Math.abs(cos) < 1e-6) return 0;
  const gmd = 0.2235 * (Math.max(a.seg.w, b.seg.w) + Math.max(a.t, b.t));
  const dz = Math.abs(a.z - b.z);
  if (Math.abs(cos) > 1 - 1e-9) {
    // Project b on a's axis.
    const pa = (x: number, y: number) => (x - a.sx) * a.ux + (y - a.sy) * a.uy;
    const ex = b.sx + b.ux * b.len, ey = b.sy + b.uy * b.len;
    let b1 = pa(b.sx, b.sy), b2 = pa(ex, ey);
    const mx = (b.sx + ex) / 2, my = (b.sy + ey) / 2;
    const perp = Math.abs((mx - a.sx) * a.uy - (my - a.sy) * a.ux);
    // Close by (within a few widths), the cross-sections' own mean distance; further out, the centres'.
    const near = Math.hypot(perp, dz) < 4 * Math.max(a.seg.w, b.seg.w, a.t, b.t);
    const d = (near ? rectangleGmd(a.seg.w, a.t, b.seg.w, b.t, perp, dz) : Math.max(Math.hypot(perp, dz), gmd)) * 1e-9;
    if (b1 > b2) [b1, b2] = [b2, b1];
    return sign(cos) * parallelMutual(0, a.len * 1e-9, b1 * 1e-9, b2 * 1e-9, d);
  }
  const ex = a.sx + a.ux * a.len, ey = a.sy + a.uy * a.len;
  const fx = b.sx + b.ux * b.len, fy = b.sy + b.uy * b.len;
  const dmin = Math.max(gmd, Math.hypot(segDistXY(a.sx, a.sy, ex, ey, b.sx, b.sy, fx, fy), dz));
  const na = Math.max(1, Math.min(24, Math.ceil(a.len / dmin))), nb = Math.max(1, Math.min(24, Math.ceil(b.len / dmin)));
  let sum = 0;
  for (let i = 0; i < na; i++) for (const [ga, wa] of GAUSS4) {
    const ta = ((i + (ga + 1) / 2) / na) * a.len;
    const px = a.sx + a.ux * ta, py = a.sy + a.uy * ta;
    for (let j = 0; j < nb; j++) for (const [gb, wb] of GAUSS4) {
      const tb = ((j + (gb + 1) / 2) / nb) * b.len;
      const r = Math.hypot(px - (b.sx + b.ux * tb), py - (b.sy + b.uy * tb), dz);
      sum += (wa * wb) / Math.max(r, gmd);
    }
  }
  // Each piece's Gauss weights sum to 2 over its length len/n: dl = (len / 2n) per unit weight.
  return (MU0 / (4 * Math.PI)) * cos * sum * (a.len / (2 * na)) * (b.len / (2 * nb)) * 1e-9;
}

/** Shortest distance between two segments in the plane, nm. */
function segDistXY(ax: number, ay: number, bx: number, by: number, cx0: number, cy0: number, dx: number, dy: number): number {
  const s1: RfSegment = { shape: "", layer: "MET1", ax, ay, bx, by, w: 0 }, s2: RfSegment = { shape: "", layer: "MET1", ax: cx0, ay: cy0, bx: dx, by: dy, w: 0 };
  return segDist(s1, s2);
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
        if (pieceDist(a, b) <= 1) {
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
        if (pointToPiece(cx, cy, a) <= 1 && pointToPiece(cx, cy, b) <= 1) k++;
      }
      if (k) {
        adj[i].push(j);
        adj[j].push(i);
        viaCount.set(`${i}:${j}`, k);
        viaCount.set(`${j}:${i}`, k);
      }
    }
  }
  // A via array under a landing pad lies across several pieces of each metal (the wire, the pad,
  // the pieces of a polygon): every cut of the array under the pieces that touch either side's
  // piece carries the current in parallel, not only those under the two pieces the path takes.
  for (const [key, k0] of [...viaCount]) {
    const [i, j] = key.split(":").map(Number);
    if (i > j) continue;
    const near = (s: number) => [s, ...adj[s].filter((t) => segments[t].layer === segments[s].layer)].map((t) => segments[t]);
    const ai = near(i), bj = near(j);
    let k = 0;
    for (const c of cutsBy.get(cutBetween(segments[i].layer, segments[j].layer)!) ?? []) {
      const cx = (c.x1 + c.x2) / 2, cy = (c.y1 + c.y2) / 2;
      if (ai.some((a) => pointToPiece(cx, cy, a) <= 1) && bj.some((b) => pointToPiece(cx, cy, b) <= 1)) k++;
    }
    if (k > k0) {
      viaCount.set(`${i}:${j}`, k);
      viaCount.set(`${j}:${i}`, k);
    }
  }
  // Pins on segments.
  const pinList = layout.pins.filter((p) => !opts.pins || opts.pins.includes(p.name));
  const segOfPin = (p: LayoutPin): number => {
    const cx = (p.x1 + p.x2) / 2, cy = (p.y1 + p.y2) / 2;
    let best = -1, bd = Infinity;
    segments.forEach((s, i) => {
      if (s.layer !== p.layer) return;
      const d = pointToPiece(cx, cy, s);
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
  // Indices, the paths' conductors and their extent.
  const segIndex = new Map<RfSegment, number>(segments.map((sg, i) => [sg, i]));
  const pathComps = new Set(paths.flatMap((p) => p.segs.map((a) => comp[segIndex.get(a.seg)!])));
  const pb = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
  for (const p of paths) for (const a of p.segs) {
    const b = boxes[segIndex.get(a.seg)!];
    pb.x1 = Math.min(pb.x1, b.x1), pb.y1 = Math.min(pb.y1, b.y1), pb.x2 = Math.max(pb.x2, b.x2), pb.y2 = Math.max(pb.y2, b.y2);
  }
  const spanUm = paths.length ? Math.min(pb.x2 - pb.x1, pb.y2 - pb.y1) / 1000 : 0;
  const centre: [number, number] = [(pb.x1 + pb.x2) / 2, (pb.y1 + pb.y2) / 2];
  const asOriented = (sg: RfSegment): Oriented => {
    const len = Math.max(1e-9, segLen(sg));
    const L = layerOf(sg.layer);
    return { seg: sg, ux: (sg.bx - sg.ax) / len, uy: (sg.by - sg.ay) / len, sx: sg.ax, sy: sg.ay, len, z: (L.zUm + L.thicknessUm / 2) * 1000, t: L.thicknessUm * 1000 };
  };
  // Grounded metal off the paths, which shields the wiring from the silicon: a pin on it, or a guard ring.
  const pinnedComps = new Set([...pinSeg.values()].map((sg) => comp[sg]));
  const shields = segments.map((_, i) => i).filter((i) => !pathComps.has(comp[i]) && (pinnedComps.has(comp[i]) || segments[i].role === "guard")).map((i) => asOriented(segments[i]));
  const er = stack.oxideEr;
  const sigmaSub = substrateConductivity(stack);
  if (sigmaSub === null) notes.push(`${pdk.manifest.name}'s stackup gives no substrate resistivity: the oxide capacitance ends on an ideal ground (no substrate loss). Add substrate.resistivityOhmCm to its layout.stackup.`);
  // Per-branch numbers.
  let anyShield = false;
  const branches: RfBranch[] = paths.map((p, i) => {
    let L = 0, rdc = 0, rf = 0, cF = 0, cSub = 0, gSub = 0, cSh = 0, len = 0;
    const layers = new Set<LayerName>();
    for (const a of p.segs) {
      layers.add(a.seg.layer);
      const sl = layerOf(a.seg.layer);
      const lm = a.len * 1e-9, wm = a.seg.w * 1e-9, tm = sl.thicknessUm * 1e-6;
      L += barSelfInductance(lm, wm, tm);
      const r = (layerSheetRes(pdk, a.seg.layer) * a.len) / Math.max(1, a.seg.w);
      rdc += r;
      rf += r * skinFactor(f, sl.conductivitySm, tm, wm);
      // A grounded shield under the wire takes that part of its field off the silicon.
      const area = a.len * a.seg.w;
      let covered = 0, cShield = 0;
      for (const sh of shields) {
        const shl = layerOf(sh.seg.layer);
        const gap = sl.zUm - (shl.zUm + shl.thicknessUm);
        if (gap <= 0) continue;
        const ov = crossArea(a, sh);
        if (ov <= 0) continue;
        covered += ov;
        cShield += (EPS0 * er * ov * 1e-18) / (gap * 1e-6);
      }
      if (covered > area) {
        cShield *= area / covered;
        covered = area;
      }
      const open = 1 - covered / Math.max(area, 1e-9);
      if (covered > 0) anyShield = true;
      const cap = layerSubstrateCap(pdk, a.seg.layer);
      cF += open * ((a.len / 1000) * (a.seg.w / 1000) * cap.area + 2 * (a.len / 1000) * cap.fringe) * 1e-3;
      const su = substrateUnder(stack, { areaUm2: (open * area) / 1e6, widthUm: a.seg.w / 1000, heightUm: sl.zUm, spanUm });
      cSub += su.cSub;
      gSub += su.gSub;
      cSh += cShield;
      len += a.len;
    }
    for (let x = 0; x < p.segs.length; x++) for (let y = 0; y < p.segs.length; y++) if (x !== y) L += mutual(p.segs[x], p.segs[y]);
    const rTot = rf + p.viaOhm;
    const lNh = L * 1e9;
    return {
      name: `B${i + 1}`, from: p.from, to: p.to, layers: [...layers], lengthUm: len / 1000, lNh, rDcOhm: rdc + p.viaOhm, rOhm: rTot, cFf: cF, viaOhm: p.viaOhm,
      cSubFf: cSub * 1e15, rSubOhm: gSub > 0 ? 1 / gSub : Infinity, cShieldFf: cSh * 1e15,
      q: rTot > 0 ? (2 * Math.PI * f * L) / rTot : Infinity, lEffNh: lNh, rEffOhm: rTot, qEff: rTot > 0 ? (2 * Math.PI * f * L) / rTot : Infinity,
    };
  });
  if (anyShield) notes.push("A grounded shield lies under the wiring: the part of the wire over it couples to the shield (no substrate loss), the rest to the silicon.");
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
  // Capacitance between the wires: lateral between neighbouring parallel runs, overlap where two layers cross.
  interface At {
    o: Oriented;
    bi: number;
    /** Fraction of the branch's length at the segment's middle. */
    f: number;
  }
  const at: At[] = [];
  paths.forEach((p, bi) => {
    const total = p.segs.reduce((s, a) => s + a.len, 0) || 1;
    let run = 0;
    for (const a of p.segs) {
      at.push({ o: a, bi, f: (run + a.len / 2) / total });
      run += a.len;
    }
  });
  const capAcc = new Map<string, number>();
  const addCap = (a: string, b: string, c: number) => {
    if (a === b || !(c > 0)) return;
    const key = a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
    capAcc.set(key, (capAcc.get(key) ?? 0) + c);
  };
  const lump = (x: At, y: At, c: number) => {
    const A = paths[x.bi], B = paths[y.bi];
    if (x.bi === y.bi) return addCap(A.from, A.to, c * (x.f - y.f) ** 2);
    addCap(A.from, B.from, c * (1 - x.f) * (1 - y.f));
    addCap(A.from, B.to, c * (1 - x.f) * y.f);
    addCap(A.to, B.from, c * x.f * (1 - y.f));
    addCap(A.to, B.to, c * x.f * y.f);
  };
  let lateralC = 0, overlapC = 0;
  const lateralPairs = new Map<string, [number, number, number, number]>();
  for (let i = 0; i < at.length; i++) {
    const a = at[i].o;
    const best: [number, number][] = [[-1, Infinity], [-1, Infinity]];
    for (let j = 0; j < at.length; j++) {
      if (j === i) continue;
      const b = at[j].o;
      if (b.seg.layer !== a.seg.layer || Math.abs(a.ux * b.uy - a.uy * b.ux) > 1e-3) continue;
      const g = parallelGeometry(a, b);
      if (g.overlap <= 0) continue;
      const gap = Math.abs(g.perp) - (a.seg.w + b.seg.w) / 2;
      if (gap <= 1) continue;
      const side = g.perp > 0 ? 0 : 1;
      if (Math.abs(g.perp) < best[side][1]) best[side] = [j, Math.abs(g.perp)];
    }
    for (const [j] of best) {
      if (j < 0) continue;
      const b = at[j].o;
      const g = parallelGeometry(a, b);
      const key = i < j ? `${i}:${j}` : `${j}:${i}`;
      if (!lateralPairs.has(key)) lateralPairs.set(key, [Math.min(i, j), Math.max(i, j), g.overlap, Math.abs(g.perp) - (a.seg.w + b.seg.w) / 2]);
    }
  }
  for (const [i, j, overlap, gap] of lateralPairs.values()) {
    const a = at[i].o, b = at[j].o;
    const c = overlap * 1e-9 * lateralCapPerM(er, Math.min(a.t, b.t) * 1e-9, gap * 1e-9, Math.min(a.seg.w, b.seg.w) * 1e-9);
    lateralC += c;
    lump(at[i], at[j], c);
  }
  for (let i = 0; i < at.length; i++) for (let j = i + 1; j < at.length; j++) {
    const a = at[i].o, b = at[j].o;
    if (a.seg.layer === b.seg.layer) continue;
    const si = segIndex.get(a.seg)!, sj = segIndex.get(b.seg)!;
    if (viaCount.has(`${si}:${sj}`)) continue;
    const la = layerOf(a.seg.layer), lb = layerOf(b.seg.layer);
    const [lo, hi] = la.zUm < lb.zUm ? [la, lb] : [lb, la];
    const gap = hi.zUm - (lo.zUm + lo.thicknessUm);
    if (gap <= 0) continue;
    const ov = crossArea(a, b);
    if (ov <= 0) continue;
    const c = (EPS0 * er * ov * 1e-18) / (gap * 1e-6);
    overlapC += c;
    lump(at[i], at[j], c);
  }
  // Closed loops off the paths (guard rings): the largest cycle of each conductor around the paths' centre.
  const loops: RfLoop[] = [];
  const loopOriented: Oriented[][] = [];
  const byOther = new Map<number, number[]>();
  segments.forEach((_, i) => {
    if (!pathComps.has(comp[i])) (byOther.get(comp[i]) ?? byOther.set(comp[i], []).get(comp[i])!).push(i);
  });
  const coilArea = (pb.x2 - pb.x1) * (pb.y2 - pb.y1);
  for (const idx of paths.length ? byOther.values() : []) {
    if (idx.length < 3) continue;
    const cyc = largestCycle(idx, adj, segments);
    if (!cyc || cyc.area < 0.5 * coilArea || !pointInPoly(centre, cyc.poly)) continue;
    const cx0 = cyc.poly.reduce((s, q) => s + q[0], 0) / cyc.poly.length, cy0 = cyc.poly.reduce((s, q) => s + q[1], 0) / cyc.poly.length;
    // Counter-clockwise: each segment turned to run that way round the centre, and taken in that order.
    let area2 = 0;
    for (let k = 0; k < cyc.poly.length; k++) {
      const [x1, y1] = cyc.poly[k], [x2, y2] = cyc.poly[(k + 1) % cyc.poly.length];
      area2 += x1 * y2 - x2 * y1;
    }
    const order = area2 >= 0 ? cyc.segs : [...cyc.segs].reverse();
    const os = order.map((k) => {
      const o = asOriented(segments[k]);
      const mx = o.sx + (o.ux * o.len) / 2, my = o.sy + (o.uy * o.len) / 2;
      if ((mx - cx0) * o.uy - (my - cy0) * o.ux < 0) return { ...o, sx: o.sx + o.ux * o.len, sy: o.sy + o.uy * o.len, ux: -o.ux, uy: -o.uy };
      return o;
    });
    let L = 0, R = 0, len = 0;
    for (const o of os) {
      const sl = layerOf(o.seg.layer);
      L += barSelfInductance(o.len * 1e-9, o.seg.w * 1e-9, sl.thicknessUm * 1e-6);
      R += ((layerSheetRes(pdk, o.seg.layer) * o.len) / Math.max(1, o.seg.w)) * skinFactor(f, sl.conductivitySm, sl.thicknessUm * 1e-6, o.seg.w * 1e-9);
      len += o.len;
    }
    for (let x = 0; x < os.length; x++) for (let y = 0; y < os.length; y++) if (x !== y) L += mutual(os[x], os[y]);
    if (L <= 0) continue;
    const name = `G${loops.length + 1}`;
    const net = os.find((o) => o.seg.net)?.seg.net;
    loops.push({
      name, ...(net ? { net } : {}), layers: [...new Set(os.map((o) => o.seg.layer))], lengthUm: len / 1000, lNh: L * 1e9, rOhm: R,
      segs: os.map((a) => ({ layer: a.seg.layer, sx: a.sx, sy: a.sy, ex: a.sx + a.ux * a.len, ey: a.sy + a.uy * a.len, w: a.seg.w, zUm: layerOf(a.seg.layer).zUm, tUm: a.t / 1000 })),
    });
    loopOriented.push(os);
  }
  const w0 = 2 * Math.PI * f;
  loops.forEach((g, gi) => {
    const lg = g.lNh * 1e-9;
    branches.forEach((b, bi) => {
      let M = 0;
      for (const a of paths[bi].segs) for (const o of loopOriented[gi]) M += mutual(a, o);
      const lb = b.lNh * 1e-9;
      if (lb <= 0) return;
      const k = Math.max(-0.99, Math.min(0.99, M / Math.sqrt(lb * lg)));
      if (Math.abs(k) < minK) return;
      couplings.push({ a: b.name, b: g.name, mNh: M * 1e9, k });
      // The loop's eddy current reflects (ωM)² / (R_g + jωL_g) into the branch.
      const zr = cinv({ re: g.rOhm, im: w0 * lg });
      const m2 = (w0 * k * Math.sqrt(lb * lg)) ** 2;
      const rEff = b.rEffOhm + m2 * zr.re, xEff = w0 * b.lEffNh * 1e-9 + m2 * zr.im;
      b.rEffOhm = rEff;
      b.lEffNh = (xEff / w0) * 1e9;
      b.qEff = rEff > 0 ? xEff / rEff : Infinity;
    });
  });
  for (const g of loops) {
    const b0 = branches[0];
    notes.push(`${g.name}${g.net ? ` (${g.net})` : ""} is a closed loop of metal around the wiring (${g.lengthUm.toFixed(0)} µm, ${g.lNh.toFixed(3)} nH, ${g.rOhm.toFixed(2)} Ω): its eddy current is coupled in${b0 ? `, taking ${b0.name} from ${b0.lNh.toFixed(3)} to ${b0.lEffNh.toFixed(3)} nH and Q ${b0.q.toFixed(1)} to ${b0.qEff.toFixed(1)} at ${fGhz} GHz` : ""}. Open the ring (a gap) if it should not carry current.`);
  }
  // Enforce positive-definiteness of the mutual-inductance K matrix across all branches and eddy loops.
  const pdCheck = enforcePositiveDefiniteCouplings([...branches.map((b) => b.name), ...loops.map((g) => g.name)], couplings);
  const pdCouplings = pdCheck.couplings;
  if (pdCheck.shrunk) {
    notes.push(`Mutual-inductance matrix had λ_min = ${pdCheck.minEigenvalue.toFixed(4)} <= 0; couplings were uniformly scaled to keep L/M strictly positive-definite for SPICE.`);
  }
  for (const b of branches) {
    const set = opts.branchValues?.[`${b.from}\u0000${b.to}`] ?? opts.branchValues?.[`${b.to}\u0000${b.from}`];
    if (!set) continue;
    if (set.lNh !== undefined && set.lNh > 0) b.lNh = b.lEffNh = set.lNh;
    if (set.rDcOhm !== undefined && set.rDcOhm > 0) b.rDcOhm = set.rDcOhm;
    if (set.rOhm !== undefined && set.rOhm > 0) b.rOhm = b.rEffOhm = Math.max(set.rOhm, b.rDcOhm);
    if (set.ladder) {
      const z = skinLadderImpedance(set.ladder, 2 * Math.PI * f);
      b.rDcOhm = set.ladder.rDc;
      b.rOhm = b.rEffOhm = z.re;
      b.lNh = b.lEffNh = (z.im / (2 * Math.PI * f)) * 1e9;
    }
    b.q = b.qEff = b.rOhm > 0 ? (2 * Math.PI * f * b.lNh * 1e-9) / b.rOhm : Infinity;
  }
  // The circuit.
  const network: RfNetwork = { inductors: [], mutuals: [], shunts: [], caps: [] };
  const setOf = (b: RfBranch) => opts.branchValues?.[`${b.from}\u0000${b.to}`] ?? opts.branchValues?.[`${b.to}\u0000${b.from}`];
  const branchSkins = branches.map((b) => setOf(b)?.ladder ?? buildSkinLadder(b.rDcOhm, b.rOhm, b.lNh * 1e-9, f));
  branches.forEach((b, i) => network.inductors.push({ name: b.name, a: b.from, b: b.to, rOhm: Math.max(b.rOhm, 1e-6), lH: b.lNh * 1e-9, skin: branchSkins[i] }));
  for (const g of loops) network.inductors.push({ name: g.name, a: "0", b: "0", rOhm: Math.max(g.rOhm, 1e-6), lH: g.lNh * 1e-9 });
  for (const c of pdCouplings) network.mutuals.push({ a: c.a, b: c.b, mH: c.mNh * 1e-9 });
  const shuntAt = new Map<string, RfNetwork["shunts"][number]>();
  for (const b of branches) for (const pin of [b.from, b.to]) {
    const s0 = shuntAt.get(pin) ?? shuntAt.set(pin, { node: pin, cOx: 0, cSub: 0, gSub: 0, cShield: 0 }).get(pin)!;
    s0.cOx += (b.cFf / 2) * 1e-15;
    s0.cSub += (b.cSubFf / 2) * 1e-15;
    s0.gSub += Number.isFinite(b.rSubOhm) ? 1 / (2 * b.rSubOhm) : 0;
    s0.cShield += (b.cShieldFf / 2) * 1e-15;
  }
  network.shunts = [...shuntAt.values()].filter((s0) => s0.node !== "0");
  for (const [key, c] of capAcc) {
    const [a, b] = key.split("\u0000");
    network.caps.push({ a, b, c });
  }
  // The subcircuit.
  const ports = [...new Set(paths.flatMap((p) => [p.from, p.to]))].filter((p) => pinSeg.has(p));
  const subcktName = spiceName(opts.subcktName ?? layout.name);
  const node = (pin: string) => (pin === "0" ? "0" : spiceName(pin));
  const lines = [
    `* RLCK model of ${layout.name} at ${fGhz} GHz (Latchworks RF extraction: Grover partial inductance, Foster RL skin-effect ladder, oxide + substrate (R_sub || C_sub) shunts, inter-turn and overlap capacitance${loops.length ? ", eddy loops" : ""})`,
    `.subckt ${subcktName} ${ports.map(node).join(" ")}`,
  ];
  branches.forEach((b, i) => {
    const sk = branchSkins[i];
    lines.push(`* ${b.name}: ${b.from} -> ${b.to}, ${b.lengthUm.toFixed(1)} um on ${b.layers.join("/")}, L=${b.lNh.toFixed(4)} nH, Rdc=${b.rDcOhm.toFixed(4)} ohm, R(${fGhz}GHz)=${b.rOhm.toFixed(4)} ohm, Q=${b.q.toFixed(2)}`);
    if (sk.sections.length) {
      let cur = `${b.name}_s0`;
      lines.push(`R${b.name}_dc ${node(b.from)} ${cur} ${fmt(sk.rDc)}`);
      sk.sections.forEach((sec, si) => {
        const next = si + 1 < sk.sections.length ? `${b.name}_s${si + 1}` : `${b.name}_m`;
        lines.push(`R${b.name}_sk${si + 1} ${cur} ${next} ${fmt(sec.r)}`);
        lines.push(`L${b.name}_sk${si + 1} ${cur} ${next} ${fmt(sec.l)}`);
        cur = next;
      });
      lines.push(`L${b.name} ${b.name}_m ${node(b.to)} ${fmt(sk.lMain)}`);
    } else {
      lines.push(`R${b.name} ${node(b.from)} ${b.name}_m ${fmt(Math.max(b.rOhm, 1e-6))}`);
      lines.push(`L${b.name} ${b.name}_m ${node(b.to)} ${fmt(b.lNh * 1e-9)}`);
    }
  });
  for (const sh of network.shunts) {
    const nd = node(sh.node);
    if (sh.cOx > 0 && (sh.gSub > 0 || sh.cSub > 0)) {
      lines.push(`COX_${nd} ${nd} ${nd}_sub ${fmt(sh.cOx)}`);
      if (sh.gSub > 0) lines.push(`RSUB_${nd} ${nd}_sub 0 ${fmt(1 / sh.gSub)}`);
      if (sh.cSub > 0) lines.push(`CSUB_${nd} ${nd}_sub 0 ${fmt(sh.cSub)}`);
    } else if (sh.cOx > 0) lines.push(`C_${nd} ${nd} 0 ${fmt(sh.cOx)}`);
    if (sh.cShield > 0) lines.push(`CSH_${nd} ${nd} 0 ${fmt(sh.cShield)}`);
  }
  network.caps.forEach((c, i) => lines.push(`CC${i + 1} ${node(c.a)} ${node(c.b)} ${fmt(c.c)}`));
  for (const g of loops) {
    lines.push(`* ${g.name}: closed loop${g.net ? ` on ${g.net}` : ""}, ${g.lengthUm.toFixed(1)} um on ${g.layers.join("/")}, L=${g.lNh.toFixed(4)} nH, R=${g.rOhm.toFixed(4)} ohm`);
    lines.push(`R${g.name} 0 ${g.name}_m ${fmt(Math.max(g.rOhm, 1e-6))}`);
    lines.push(`L${g.name} ${g.name}_m 0 ${fmt(g.lNh * 1e-9)}`);
  }
  pdCouplings.forEach((c, i) => lines.push(`K${i + 1} L${c.a} L${c.b} ${fmt(c.k)}`));
  lines.push(`.ends ${subcktName}`);
  const summary = branches.length
    ? `${layout.name}: ${branches.map((b) => `${b.from}–${b.to} ${b.lNh.toFixed(3)} nH, ${b.rOhm.toFixed(3)} Ω, Q ${b.q.toFixed(1)} at ${fGhz} GHz${loops.length ? ` (${b.qEff.toFixed(1)} with the eddy loops)` : ""}`).join("; ")}${pdCouplings.length ? `; ${pdCouplings.map((c) => `k(${c.a},${c.b}) ${c.k.toFixed(3)}`).join(", ")}` : ""}; ${(lateralC * 1e15).toFixed(1)} fF lateral and ${(overlapC * 1e15).toFixed(1)} fF overlap between the wires.`
    : `${layout.name}: nothing to extract. ${notes[notes.length - 1] ?? ""}`;
  const rfPaths: RfPath[] = paths.map((p, i) => ({
    branch: branches[i].name, from: p.from, to: p.to,
    segs: p.segs.map((a) => ({ layer: a.seg.layer, sx: a.sx, sy: a.sy, ex: a.sx + a.ux * a.len, ey: a.sy + a.uy * a.len, w: a.seg.w, zUm: layerOf(a.seg.layer).zUm, tUm: a.t / 1000 })),
  }));
  return {
    cell: layout.name, fGhz, ports, branches, couplings: pdCouplings, subcktName, subckt: lines.join("\n") + "\n", segments: segments.length, paths: rfPaths, loops,
    lateralCFf: lateralC * 1e15, overlapCFf: overlapC * 1e15, network, notes, summary,
  };
}

/** Two parallel segments: b's offset across a's axis (signed, nm) and their run side by side along it (nm). */
function parallelGeometry(a: Oriented, b: Oriented): { perp: number; overlap: number } {
  const pa = (x: number, y: number) => (x - a.sx) * a.ux + (y - a.sy) * a.uy;
  const ex = b.sx + b.ux * b.len, ey = b.sy + b.uy * b.len;
  let b1 = pa(b.sx, b.sy), b2 = pa(ex, ey);
  if (b1 > b2) [b1, b2] = [b2, b1];
  const mx = (b.sx + ex) / 2, my = (b.sy + ey) / 2;
  return { perp: (mx - a.sx) * a.uy - (my - a.sy) * a.ux, overlap: Math.min(a.len, b2) - Math.max(0, b1) };
}

/** Area (nm²) where two wires' footprints overlap: side by side along a run, or where they cross. */
function crossArea(a: Oriented, b: Oriented): number {
  const cross = a.ux * b.uy - a.uy * b.ux;
  if (Math.abs(cross) < 1e-3) {
    const g = parallelGeometry(a, b);
    if (g.overlap <= 0) return 0;
    const wo = Math.min(a.seg.w, b.seg.w, (a.seg.w + b.seg.w) / 2 - Math.abs(g.perp));
    return wo > 0 ? g.overlap * wo : 0;
  }
  if (!segsIntersect(a.seg, b.seg)) return 0;
  return Math.min((a.seg.w * b.seg.w) / Math.abs(cross), a.len * a.seg.w, b.len * b.seg.w);
}

function pointInPoly(p: [number, number], poly: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** The cycle of segments (by their adjacency) enclosing the largest area, its segments in order and the polygon of their middles. */
function largestCycle(idx: number[], adj: number[][], segments: RfSegment[]): { segs: number[]; poly: [number, number][]; area: number } | null {
  const inSet = new Set(idx);
  const parent = new Map<number, number>();
  const depth = new Map<number, number>();
  let best: { segs: number[]; poly: [number, number][]; area: number } | null = null;
  const mid = (k: number): [number, number] => [(segments[k].ax + segments[k].bx) / 2, (segments[k].ay + segments[k].by) / 2];
  for (const root of idx) {
    if (parent.has(root)) continue;
    parent.set(root, -1);
    depth.set(root, 0);
    const q = [root];
    for (let h = 0; h < q.length; h++) {
      const u = q[h];
      for (const v of adj[u]) if (inSet.has(v) && !parent.has(v)) {
        parent.set(v, u);
        depth.set(v, depth.get(u)! + 1);
        q.push(v);
      }
    }
  }
  for (const u of idx) for (const v of adj[u]) {
    if (!inSet.has(v) || u > v || parent.get(v) === u || parent.get(u) === v) continue;
    // The tree path from u up to the common ancestor and back down to v closes the cycle.
    const up: number[] = [], down: number[] = [];
    let a = u, b = v;
    while (depth.get(a)! > depth.get(b)!) (up.push(a), (a = parent.get(a)!));
    while (depth.get(b)! > depth.get(a)!) (down.push(b), (b = parent.get(b)!));
    while (a !== b) {
      up.push(a), down.push(b);
      a = parent.get(a)!;
      b = parent.get(b)!;
      if (a === undefined || b === undefined) break;
    }
    if (a !== b) continue;
    const segs = [...up, a, ...down.reverse()];
    if (segs.length < 3) continue;
    const poly = segs.map(mid);
    let area = 0;
    for (let i = 0; i < poly.length; i++) {
      const [x1, y1] = poly[i], [x2, y2] = poly[(i + 1) % poly.length];
      area += x1 * y2 - x2 * y1;
    }
    area = Math.abs(area) / 2;
    if (!best || area > best.area) best = { segs, poly, area };
  }
  return best;
}

/**
 * The impedance of an RF model's circuit at `fHz`, driven at node `plus` with node `minus` grounded
 * ("0" by default) and every other port open: nodal analysis with the mutually coupled R–L branches
 * (closed loops included), the oxide + substrate shunts and the capacitors.
 */
export function rfNetworkImpedance(net: RfNetwork, fHz: number, plus: string, minus = "0"): Complex {
  if (plus === minus || plus === "0") throw new Error(`Drive the model between two different nodes (got ${plus} and ${minus}).`);
  const w = 2 * Math.PI * fHz;
  const idx = new Map<string, number>();
  const at = (n: string): number => {
    if (n === "0" || n === minus) return -1;
    if (!idx.has(n)) idx.set(n, idx.size);
    return idx.get(n)!;
  };
  at(plus);
  for (const e of net.inductors) (at(e.a), at(e.b));
  for (const s of net.shunts) at(s.node);
  for (const c of net.caps) (at(c.a), at(c.b));
  const N = idx.size;
  const Y: Complex[][] = Array.from({ length: N }, () => Array.from({ length: N }, () => cx(0)));
  const stamp = (a: number, b: number, y: Complex) => {
    if (a >= 0) Y[a][a] = cadd(Y[a][a], y);
    if (b >= 0) Y[b][b] = cadd(Y[b][b], y);
    if (a >= 0 && b >= 0) {
      Y[a][b] = cadd(Y[a][b], cx(-y.re, -y.im));
      Y[b][a] = cadd(Y[b][a], cx(-y.re, -y.im));
    }
  };
  const nb = net.inductors.length;
  if (nb) {
    const k = new Map(net.inductors.map((e, i) => [e.name, i]));
    const Zb = net.inductors.map((e, i) =>
      net.inductors.map((_, j) => {
        if (i !== j) return cx(0);
        if (e.skin?.sections.length) {
          let zRe = e.skin.rDc;
          let zIm = w * e.skin.lMain;
          for (const sec of e.skin.sections) {
            const wl = w * sec.l;
            const den = sec.r * sec.r + wl * wl;
            zRe += (sec.r * wl * wl) / den;
            zIm += (wl * sec.r * sec.r) / den;
          }
          return cx(Math.max(zRe, 1e-9), zIm);
        }
        return cx(Math.max(e.rOhm, 1e-9), w * e.lH);
      }),
    );
    for (const m of net.mutuals) {
      const i = k.get(m.a), j = k.get(m.b);
      if (i === undefined || j === undefined || i === j) continue;
      Zb[i][j] = cadd(Zb[i][j], cx(0, w * m.mH));
      Zb[j][i] = cadd(Zb[j][i], cx(0, w * m.mH));
    }
    const Yb = invertComplex(Zb);
    const ends = net.inductors.map((e) => [[at(e.a), 1], [at(e.b), -1]] as [number, number][]);
    for (let e1 = 0; e1 < nb; e1++) for (let e2 = 0; e2 < nb; e2++) {
      const y = Yb[e1][e2];
      for (const [n1, s1] of ends[e1]) for (const [n2, s2] of ends[e2]) if (n1 >= 0 && n2 >= 0) Y[n1][n2] = cadd(Y[n1][n2], cx(s1 * s2 * y.re, s1 * s2 * y.im));
    }
  }
  for (const s of net.shunts) {
    const y = shuntAdmittance(s, w);
    stamp(at(s.node), -1, cx(y.re, y.im + w * s.cShield));
  }
  for (const c of net.caps) stamp(at(c.a), at(c.b), cx(0, w * c.c));
  const rhs = Array.from({ length: N }, (_, i) => cx(i === at(plus) ? 1 : 0));
  return solveComplex(Y, rhs)[at(plus)];
}

/** L, R and Q of a model over frequency (driven at `plus`, `minus` grounded), its peak Q and the self-resonance (where the reactance turns capacitive). */
export function rfImpedanceSweep(net: RfNetwork, freqsHz: number[], plus: string, minus = "0"): { points: { fGhz: number; lNh: number; rOhm: number; q: number }[]; peakQ: number; peakQGhz: number; srfGhz: number | null } {
  const points = freqsHz.map((fHz) => {
    const z = rfNetworkImpedance(net, fHz, plus, minus);
    return { fGhz: fHz / 1e9, lNh: (z.im / (2 * Math.PI * fHz)) * 1e9, rOhm: z.re, q: z.re > 0 ? z.im / z.re : 0 };
  });
  const best = points.reduce((a, b) => (b.q > a.q ? b : a), points[0]);
  let srfGhz: number | null = null;
  for (let i = 1; i < points.length && srfGhz === null; i++) {
    const a = points[i - 1], b = points[i];
    const xa = a.lNh * a.fGhz, xb = b.lNh * b.fGhz;
    if (xa > 0 && xb <= 0) srfGhz = a.fGhz + ((b.fGhz - a.fGhz) * xa) / (xa - xb);
  }
  return { points, peakQ: best.q, peakQGhz: best.fGhz, srfGhz };
}

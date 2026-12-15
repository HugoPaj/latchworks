// RF passive PCells drawn from the package's own rules on its thickest metals:
//   spiralInductorCell     octagonal spiral inductor, single (p, n) or symmetric centre-tapped
//                          (p, n, ct), optional patterned ground shield, guard ring, fill keep-out
//   transformerBalunCell   octagonal interleaved (one metal) or stacked (two metals) transformer
//   cpwLineCell            coplanar waveguide (G-S-G) or microstrip line, optional via fence and
//                          a 45° chamfered bend
//   momCapCell             interdigitated finger MOM capacitor over a stack of metals
// Each returns a whole LayoutCell (place it with `placeSubcell`) and a first-order estimate
// (modified Wheeler / Mohan inductance, sheet resistance with skin effect, conformal-mapping
// and Hammerstad line impedance, lateral plate capacitance). Every 45° edge is a true polygon
// (`LayoutRect.points`); the coil's surroundings carry a `keepout` shape on the GUARD marker
// layer, which keeps dummy fill (`addFill`) out of the magnetic field.
//
// The built-in LVS sees a coil as a wire (its ports one net); its model comes from the
// estimate, `extractRfParasitics` (core/pex-rf.ts) or an EM solver (core/em-extract.ts).
// Pure; nothing here names a specific PDK: the metals are the package's top ones.

import { checkRfSizes, RF_SIZE_RANGES } from "./rf-sizes.ts";
import type { Pdk } from "./pdk.ts";
import { LAYER, MAX_DIE_UM, clearanceOf, deriveRules, newShapeId, type Box, type DrcRules, type EnclosureRule, type LayerName, type LayoutCell, type LayoutPin, type LayoutRect } from "./layout-types.ts";
import { bboxOf, boxOfPoints, decomposeRectilinear, grow, isManhattan } from "./layout-spatial.ts";
import { pushViaStack } from "./layout-via-stack.ts";
import { extractRfParasitics, rfNetworkImpedance, type RfNetwork } from "./pex-rf.ts";
import { OCT_NORMALS, octCorner, octOutline, octShift, pathLength, type OctOutlineOptions, type OctPoint } from "./layout-octo.ts";
import { C0, EPS0, MU0, lateralCapPerM, layerCutRes, layerSheetRes, layerSubstrateCap, rfMetalsTopDown, shuntAdmittance, skinFactor, stackLayer, stackupOf, substrateConductivity, substrateUnder, type SubstrateShunt } from "./rf-stackup.ts";

// ---------- shared drawing ----------

interface Ctx {
  pdk: Pdk;
  rules: DrcRules;
  g: number;
  shapes: LayoutRect[];
  pins: LayoutPin[];
  notes: string[];
}

function ctxOf(pdk: Pdk): Ctx {
  const rules = deriveRules(pdk);
  return { pdk, rules, g: rules.grid && rules.grid > 0 ? rules.grid : 5, shapes: [], pins: [], notes: [] };
}

const snapTo = (v: number, g: number) => Math.round(v / g) * g || 0;
/** A width in nm: an even number of grid steps (so a centred wire stays on the grid), at least `min`. */
const widthNm = (um: number, g: number, min = 0) => Math.max(Math.ceil(min / (2 * g)) * 2 * g, Math.round((um * 1000) / (2 * g)) * 2 * g, 2 * g);
const fmt = (v: number, d = 2) => Number(v.toFixed(d));

/** A wire along an octilinear centerline: one polygon shape (rectangles when it has no 45° edge). */
function stroke(c: Ctx, layer: LayerName, pts: OctPoint[], w: number, net: string | undefined, role: LayoutRect["role"] = "route", o: OctOutlineOptions = {}): void {
  const ring = octOutline(pts, w, { grid: c.g, ...o });
  const base = { layer, ...(net ? { net } : {}), role };
  if (isManhattan(ring)) for (const b of decomposeRectilinear(ring.map(([x, y]) => ({ x, y })))) c.shapes.push({ id: newShapeId("rf"), ...base, ...b });
  else c.shapes.push({ id: newShapeId("rf"), ...base, ...boxOfPoints(ring), points: ring });
}

function rect(c: Ctx, layer: LayerName, b: Box, net: string | undefined, role: LayoutRect["role"] = "route"): void {
  c.shapes.push({ id: newShapeId("rf"), layer, x1: Math.min(b.x1, b.x2), y1: Math.min(b.y1, b.y2), x2: Math.max(b.x1, b.x2), y2: Math.max(b.y1, b.y2), ...(net ? { net } : {}), role });
}

function via(c: Ctx, at: OctPoint, from: LayerName, to: LayerName, net: string, w: number): void {
  pushViaStack(c.shapes, at[0], at[1], from, to, net, c.rules, c.g, { width: w, height: w });
}

function pin(c: Ctx, net: string, layer: LayerName, at: OctPoint, w: number): void {
  const h = Math.floor(w / 2 / c.g) * c.g;
  c.pins.push({ name: net, net, layer, x1: at[0] - h, y1: at[1] - h, x2: at[0] - h + w, y2: at[1] - h + w });
}

function enc(rules: DrcRules, inner: LayerName, outer: LayerName, least: number, only?: EnclosureRule["only"]): number {
  let v = least;
  for (const r of rules.minEnclosure) if (r.inner === inner && r.outer.includes(outer) && (!r.only || r.only === only) && (!r.where || r.where === outer)) v = Math.max(v, r.value, r.ends ?? 0);
  return v;
}

function finish(c: Ctx, name: string): LayoutCell {
  // A pin square centred on a line's end reaches past the metal: it is cut to the drawn metal under
  // its centre, so no part of the pin marks bare field (the decks' Pin rules).
  c.pins = c.pins.map((p) => {
    const mx = (p.x1 + p.x2) / 2, my = (p.y1 + p.y2) / 2;
    const area = (s: Box) => Math.max(0, Math.min(s.x2, p.x2) - Math.max(s.x1, p.x1)) * Math.max(0, Math.min(s.y2, p.y2) - Math.max(s.y1, p.y1));
    // A 45° wire's outline ends square at its box, so its box bounds the pin as well.
    const under = c.shapes.filter((s) => s.layer === p.layer && s.role !== "keepout" && s.x1 <= mx && s.x2 >= mx && s.y1 <= my && s.y2 >= my).sort((a, b) => area(b) - area(a))[0];
    return under ? { ...p, x1: Math.max(p.x1, under.x1), y1: Math.max(p.y1, under.y1), x2: Math.min(p.x2, under.x2), y2: Math.min(p.y2, under.y2) } : p;
  });
  const solid = c.shapes.filter((s) => s.layer !== "BOUNDARY");
  const raw = grow(bboxOf([...solid, ...c.pins]), 2 * c.rules.lambda);
  const bbox: Box = { x1: snapTo(raw.x1, c.g), y1: snapTo(raw.y1, c.g), x2: snapTo(raw.x2, c.g), y2: snapTo(raw.y2, c.g) };
  c.shapes.push({ id: newShapeId("b"), layer: "BOUNDARY", ...bbox, role: "cell" });
  const labels = c.pins.map((p) => ({ text: p.net, layer: p.layer, x: snapTo((p.x1 + p.x2) / 2, c.g), y: snapTo((p.y1 + p.y2) / 2, c.g) }));
  return {
    name: name.replace(/[^A-Za-z0-9_]/g, "_") || "rf_cell",
    pdk: c.pdk.id,
    lambda: c.rules.lambda,
    shapes: c.shapes,
    labels,
    pins: c.pins,
    devices: [],
    terminals: [],
    ports: [...new Set(c.pins.map((p) => p.net))],
    bbox,
    rules: c.rules,
    notes: c.notes,
  };
}

/** The metals of an RF cell, top first, with a clear message when the package has too few. */
function metals(pdk: Pdk, need: number, what: string): LayerName[] {
  const m = rfMetalsTopDown(pdk);
  if (m.length < need) throw new Error(`${what} needs ${need} metal layers and the ${pdk.manifest?.name ?? pdk.id} package declares ${m.length}. Add the metals to its layout.layers, or pick another PDK.`);
  return m;
}

/** A substrate guard ring (P+ diffusion, metal 1, contacts) around `inner`, `width` nm wide; returns the width drawn. */
function guardRingAround(c: Ctx, inner: Box, width: number, net: string, bottom: LayerName): number {
  const { rules, g } = c;
  const cut = rules.cutSize?.CONT ?? rules.minWidth.CONT ?? 2 * rules.lambda;
  const space = Math.ceil((rules.minSpacing.CONT ?? cut) / g) * g;
  const e = Math.ceil(Math.max(enc(rules, "CONT", "DIFF", rules.lambda, "tap"), enc(rules, "CONT", bottom, rules.lambda)) / g) * g;
  const w = Math.max(width, Math.ceil((cut + 2 * e) / (2 * g)) * 2 * g);
  const ie = Math.ceil(enc(rules, "DIFF", "PIMP", 2 * rules.lambda, "tap") / g) * g;
  const sides: Box[] = [
    { x1: inner.x1 - w, y1: inner.y1 - w, x2: inner.x2 + w, y2: inner.y1 },
    { x1: inner.x1 - w, y1: inner.y2, x2: inner.x2 + w, y2: inner.y2 + w },
    { x1: inner.x1 - w, y1: inner.y1, x2: inner.x1, y2: inner.y2 },
    { x1: inner.x2, y1: inner.y1, x2: inner.x2 + w, y2: inner.y2 },
  ];
  for (const s of sides) {
    rect(c, "DIFF", s, net, "guard");
    rect(c, bottom, s, net, "guard");
    rect(c, "PIMP", grow(s, ie), undefined, "implant");
    const horizontal = s.x2 - s.x1 >= s.y2 - s.y1;
    const len = horizontal ? s.x2 - s.x1 : s.y2 - s.y1;
    // Contacts along the side, clear of the corners the other sides own.
    const lo = (horizontal ? s.x1 : s.y1) + (horizontal ? 0 : w) + e;
    const span = len - (horizontal ? 0 : 2 * w) - 2 * e;
    const n = Math.max(1, Math.floor((span - cut) / (cut + space)) + 1);
    const start = snapTo(lo + (span - (n * cut + (n - 1) * space)) / 2, g);
    const mid = snapTo(horizontal ? (s.y1 + s.y2) / 2 - cut / 2 : (s.x1 + s.x2) / 2 - cut / 2, g);
    for (let i = 0; i < n; i++) {
      const t = start + i * (cut + space);
      rect(c, "CONT", horizontal ? { x1: t, y1: mid, x2: t + cut, y2: mid + cut } : { x1: mid, y1: t, x2: mid + cut, y2: t + cut }, net, "contact");
    }
  }
  return w;
}

/**
 * A patterned ground shield on `layer`: strips across the spiral's sides in four triangles, tied by
 * an X spine (no closed loop). Returns its corner tab (where the ground pin is) and the fraction of
 * the area its strips cover.
 */
function patternedGroundShield(c: Ctx, half: number, layer: LayerName, net: string): { tab: Box; at: OctPoint; strip: number; fill: number } {
  const { g, rules } = c;
  const minW = rules.minWidth[layer] ?? 3 * rules.lambda;
  const minS = rules.minSpacing[layer] ?? 3 * rules.lambda;
  const sw = Math.max(Math.ceil((2 * minW) / (2 * g)) * 2 * g, widthNm(1, g));
  const slot = Math.max(Math.ceil(minS / g) * g, Math.ceil(sw / 2 / g) * g);
  const R = Math.ceil(half / g) * g;
  stroke(c, layer, [[-R, -R], [R, R]], sw, net, "user");
  stroke(c, layer, [[-R, R], [R, -R]], sw, net, "user");
  for (let x = -R; x + sw <= R; x += sw + slot) {
    const reach = Math.max(Math.abs(x), Math.abs(x + sw)) - Math.floor(sw / 2 / g) * g;
    if (R - reach < 2 * sw) continue;
    rect(c, layer, { x1: x, y1: -R, x2: x + sw, y2: -reach }, net, "user");
    rect(c, layer, { x1: x, y1: reach, x2: x + sw, y2: R }, net, "user");
    rect(c, layer, { x1: -R, y1: x, x2: -reach, y2: x + sw }, net, "user");
    rect(c, layer, { x1: reach, y1: x, x2: R, y2: x + sw }, net, "user");
  }
  // A tab at the lower-left corner for the ground pin.
  const tab: Box = { x1: -R - sw, y1: -R - sw, x2: -R + sw, y2: -R + sw };
  rect(c, layer, tab, net, "user");
  pin(c, net, layer, [-R, -R], sw);
  return { tab, at: [-R, -R], strip: sw, fill: sw / (sw + slot) };
}

// ---------- estimates ----------

const MOHAN: Record<"square" | "hexagonal" | "octagonal", [number, number]> = { square: [2.34, 2.75], hexagonal: [2.33, 3.82], octagonal: [2.25, 3.55] };

/** Modified Wheeler (Mohan 1999) inductance of a planar spiral, nH. */
export function mohanInductanceNh(turns: number, outerUm: number, innerUm: number, shape: keyof typeof MOHAN = "octagonal"): number {
  const [k1, k2] = MOHAN[shape];
  const davg = ((outerUm + innerUm) / 2) * 1e-6;
  const rho = (outerUm - innerUm) / (outerUm + innerUm);
  return ((k1 * MU0 * turns * turns * davg) / (1 + k2 * rho)) * 1e9;
}

export interface InductorEstimate {
  lNh: number;
  rDcOhm: number;
  /**
   * Quality factor at `fGhz`, driven at one port with the other grounded: the conductor loss (skin
   * effect), the oxide and silicon under the coil (C_ox + R_sub ∥ C_sub, or a shield's capacitance
   * where a patterned ground shield lies under it) and the capacitance across the coil, which roll it
   * off towards the self-resonance.
   */
  qEst: number;
  /** The highest Q of the same model, and where. */
  qPeak: number;
  qPeakGhz: number;
  fGhz: number;
  /** Self-resonance of the same model (the reactance turns capacitive). */
  srfGhz: number;
  /** Capacitance across the coil, fF: the inter-turn and underpass capacitance weighted by the voltage between them. */
  cParallelFf: number;
  /** Oxide capacitance to the substrate (or the shield), fF, the whole coil. */
  cOxFf: number;
  outerDiameterUm: number;
  innerDiameterUm: number;
  /** Centerline length of the coil on its top metal, µm. */
  lengthUm: number;
}

interface CoilGeometry {
  turns: number;
  outer: number;
  inner: number;
  top: LayerName;
  under: LayerName;
  lenTop: number;
  lenUnder: number;
  w: number;
  /** Space between neighbouring turns, nm. */
  space: number;
  fGhz: number;
  areaTop: number;
  /** Where the underpass (or crossings) overlap the turns, µm². */
  overlap: number;
  /** A patterned ground shield under the coil: its layer and the fraction of the area it covers. */
  shield?: { layer: LayerName; fill: number };
  /** The cuts of the via stacks in series from p to n (Ω), at every frequency. */
  rVia?: number;
}

/** One via stack's resistance as the generator draws it at width `w`: each cut layer's cuts in parallel, the layers in series. */
function viaStackRes(pdk: Pdk, c: Ctx, from: LayerName, to: LayerName, w: number): number {
  const tmp: LayoutRect[] = [];
  pushViaStack(tmp, 0, 0, from, to, "x", c.rules, c.g, { width: w, height: w });
  const cuts = new Map<LayerName, number>();
  for (const s of tmp) if (LAYER[s.layer].kind === "cut") cuts.set(s.layer, (cuts.get(s.layer) ?? 0) + 1);
  return [...cuts].reduce((r, [l, n]) => r + layerCutRes(pdk, l) / n, 0);
}

/**
 * The single-ended impedance of a coil's Π model at `f`: R(f) + jωL across, with the parallel
 * capacitance, and at the driven port half of the coil's shunt to ground (oxide in series with the
 * silicon, and the shield capacitance).
 */
function coilImpedance(f: number, L: number, rDcTop: number, rDcUnder: number, skin: (f: number) => [number, number], cPar: number, shunt: SubstrateShunt, cShield: number, rVia = 0): { re: number; im: number } {
  const w = 2 * Math.PI * f;
  const [kt, ku] = skin(f);
  const zs = { re: rDcTop * kt + rDcUnder * ku + rVia, im: w * L };
  const m = zs.re * zs.re + zs.im * zs.im;
  const ysh = shuntAdmittance({ cOx: shunt.cOx / 2, cSub: shunt.cSub / 2, gSub: shunt.gSub / 2 }, w);
  const y = { re: zs.re / m + ysh.re, im: -zs.im / m + w * cPar + ysh.im + (w * cShield) / 2 };
  const d = y.re * y.re + y.im * y.im;
  return { re: y.re / d, im: -y.im / d };
}

function coilEstimate(pdk: Pdk, o: CoilGeometry): InductorEstimate {
  const st = stackupOf(pdk);
  const lt = stackLayer(pdk, o.top, st), lu = stackLayer(pdk, o.under, st);
  const L = mohanInductanceNh(o.turns, o.outer / 1000, o.inner / 1000) * 1e-9;
  const rTop = (layerSheetRes(pdk, o.top) * o.lenTop) / o.w, rUnder = (layerSheetRes(pdk, o.under) * o.lenUnder) / o.w;
  const skin = (f: number): [number, number] => [skinFactor(f, lt.conductivitySm, lt.thicknessUm * 1e-6, o.w * 1e-9), skinFactor(f, lu.conductivitySm, lu.thicknessUm * 1e-6, o.w * 1e-9)];
  const sub = layerSubstrateCap(pdk, o.top);
  // The shield takes its share of the coil's field off the silicon.
  let open = 1, cShield = 0;
  if (o.shield) {
    const ls = stackLayer(pdk, o.shield.layer, st);
    const gap = lt.zUm - (ls.zUm + ls.thicknessUm);
    if (gap > 0) {
      open = 1 - o.shield.fill;
      cShield = (EPS0 * st.oxideEr * o.shield.fill * o.areaTop * 1e-12) / (gap * 1e-6);
    }
  }
  const cOx = open * (sub.area * (o.areaTop / 1e6) + sub.fringe * (2 * o.lenTop) / 1000) * 1e-18;
  const su = substrateUnder(st, { areaUm2: open * o.areaTop, widthUm: o.w / 1000, heightUm: lt.zUm, spanUm: o.outer / 1000 });
  const shunt: SubstrateShunt = { cOx, cSub: su.cSub, gSub: su.gSub };
  // Capacitance across the coil: neighbouring turns differ by about 1/N of the coil's voltage, and the
  // underpass (at the inner end) crosses turn k from the outside at about (k + 1/2)/N along it.
  const N = Math.max(1, o.turns);
  const cLat = o.turns > 1 ? ((o.lenTop * 1e-9 * (N - 1)) / N) * lateralCapPerM(st.oxideEr, lt.thicknessUm * 1e-6, o.space * 1e-9, o.w * 1e-9) : 0;
  const dz = Math.max(0.2, lt.zUm - (lu.zUm + lu.thicknessUm));
  const cOv = (EPS0 * st.oxideEr * (o.overlap * 1e-12)) / (dz * 1e-6);
  const cPar = cLat / (N * N) + (cOv * (4 * N * N - 1)) / (12 * N * N);
  const f = o.fGhz * 1e9;
  const rVia = o.rVia ?? 0;
  const z = (fh: number) => coilImpedance(fh, L, rTop, rUnder, skin, cPar, shunt, cShield, rVia);
  const zf = z(f);
  // Self-resonance: where Im Z turns negative, bracketed on a log grid and bisected.
  const cAll = cPar + shunt.cOx / 2 + cShield / 2;
  let srf = 1 / (2 * Math.PI * Math.sqrt(L * Math.max(cAll, 1e-18)));
  let lo = 1e7, prev = z(lo).im;
  let qPeak = 0, qPeakF = lo;
  for (let fh = lo * 1.05; fh < 2e12; fh *= 1.05) {
    const zz = z(fh);
    const q = zz.re > 0 ? zz.im / zz.re : 0;
    if (q > qPeak) (qPeak = q), (qPeakF = fh);
    if (prev > 0 && zz.im <= 0) {
      let a = lo, b = fh;
      for (let k = 0; k < 50; k++) {
        const mid = Math.sqrt(a * b);
        if (z(mid).im > 0) a = mid;
        else b = mid;
      }
      srf = Math.sqrt(a * b);
      break;
    }
    lo = fh;
    prev = zz.im;
  }
  return {
    lNh: fmt(L * 1e9, 3),
    rDcOhm: fmt(rTop + rUnder + rVia, 3),
    qEst: fmt(zf.re > 0 ? zf.im / zf.re : 0, 2),
    qPeak: fmt(qPeak, 2),
    qPeakGhz: fmt(qPeakF / 1e9, 2),
    fGhz: o.fGhz,
    srfGhz: fmt(srf / 1e9, 2),
    cParallelFf: fmt(cPar * 1e15, 2),
    cOxFf: fmt((cOx + cShield) * 1e15, 2),
    outerDiameterUm: fmt(o.outer / 1000, 3),
    innerDiameterUm: fmt(o.inner / 1000, 3),
    lengthUm: fmt(o.lenTop / 1000, 2),
  };
}

// ---------- the spiral winding ----------

interface Winding {
  /** Centerline from the outer port through the coil to its inner end. */
  center: OctPoint[];
  /** Inner end (where the underpass starts), the outer port and the underpass port. */
  inner: OctPoint;
  outerPort: OctPoint;
  innerPort: OctPoint;
  /** The underpass, inner end to its port (axis-aligned). */
  under: [OctPoint, OctPoint];
  /** Outer and inner centerline apothems (nm). */
  aOut: number;
  aIn: number;
}

/**
 * The apothem to draw an octagon's 45° sides at, for wires `w` wide whose neighbours lie `p` apart
 * (whole multiples of `p` from `anchor`). A 45° side's line and each edge of the wire along it are
 * rounded to the grid (`octOutline`), which can take a few nm off the space `p − w` between the 45°
 * edges of neighbouring turns: under a rule of exactly that space, a DRC finding. The lines of the
 * 45° sides step by the least grid multiple that keeps the whole space instead.
 */
function diagonalApothem(p: number, w: number, g: number, anchor: number): (a: number) => number {
  const hl = Math.floor(w / 2 / g) * g;
  const edges = Math.abs(octShift(1, 1, hl, g)) + Math.abs(octShift(1, 1, -(w - hl), g));
  const step = Math.ceil((edges + (p - w) * Math.SQRT2) / g - 1e-9) * g;
  const c0 = snapTo(anchor * Math.SQRT2, g);
  return (a) => (c0 + Math.ceil(((a - anchor) * step) / p / g - 1e-9) * g) / Math.SQRT2;
}

/** `octCorner` with the 45° sides drawn at `diag` of their apothem. */
function octCornerD(kPrev: number, aPrev: number, k: number, a: number, g: number, diag: (a: number) => number): OctPoint {
  const d = (side: number, ap: number) => (((side % 8) + 8) % 8) % 2 ? diag(ap) : ap;
  return octCorner(kPrev, d(kPrev, aPrev), k, d(k, a), 0, 0, g);
}

/**
 * An octagonal spiral of K sides (K/8 turns, K even) shrinking by `pitch` per turn, centred on
 * the origin, starting on the bottom side (going counter-clockwise) with a lead `lead` nm down
 * to its outer port, and ending on side K with an underpass straight out to its inner port.
 * `diag` places the 45° sides (`diagonalApothem`; by default for neighbours `pitch` apart).
 */
function winding(K: number, aIn: number, pitch: number, w: number, lead: number, g: number, diag = diagonalApothem(pitch, w, g, aIn), nextOut = { left: aIn + (9 * pitch) / 8, right: aIn + (7 * pitch) / 8 }, space = pitch - w): Winding {
  const A = (i: number) => aIn + (pitch * (K - i)) / 8;
  const corner = (i: number) => octCornerD(i - 1, A(i - 1), i, A(i), g, diag);
  const c0 = snapTo(A(0), g);
  const x8 = corner(8)[0];
  const xs = snapTo(x8 + pitch + w / 2, g);
  const V: OctPoint[] = [];
  for (let i = 1; i <= K; i++) V.push(corner(i));
  const kEnd = K % 8;
  const cK = snapTo(A(K), g);
  const VK = V[V.length - 1];
  const half = snapTo(0.414 * A(K), g);
  let inner: OctPoint;
  // Whole turns: the underpass leaves the last (bottom) side 1.5 pitches right of the outer lead, but
  // never before that side starts (many turns: the lead lies far out) nor within `space` of the
  // next conductor out's lower-left 45° side (−(x + y) on its centre line is √2 · its diagonal).
  if (kEnd === 0) inner = [Math.ceil(Math.max(xs + 1.5 * pitch + w / 2, VK[0] + w, cK + w - Math.SQRT2 * (diag(nextOut.left) - space - w / 2)) / g) * g, -cK];
  else if (kEnd === 4) inner = [VK[0] - half, cK];
  else if (kEnd === 2) inner = [cK, VK[1] + half];
  else inner = [-cK, VK[1] - half];
  // Its via (w square) must keep `space` to the next conductor out on the right too, whose 45° side
  // turns up past the via (x − y on that side's centre line is √2 · its diagonal).
  const crowded = kEnd === 0 && diag(nextOut.right) * Math.SQRT2 - (inner[0] + cK + w) < Math.SQRT2 * (space + w / 2);
  if (kEnd === 0 && (inner[0] > 0.4 * A(K) || crowded)) throw new Error(`The inner diameter is too small for ${K / 8} turns of this width: the underpass would not fit inside the last turn. Make the inner diameter at least ${Math.ceil(((2 * (inner[0] / 0.4 - w / 2)) / 1000) * 1.05)} µm, or narrow the wire.`);
  const [nx, ny] = OCT_NORMALS[kEnd];
  const out = c0 - cK + lead;
  const innerPort: OctPoint = [inner[0] + nx * out, inner[1] + ny * out];
  const outerPort: OctPoint = [xs, -c0 - lead];
  return { center: [outerPort, [xs, -c0], ...V, inner], inner, outerPort, innerPort, under: [inner, innerPort], aOut: A(0), aIn: A(K) };
}

const turnOf = (pts: OctPoint[], f: (p: OctPoint) => OctPoint) => pts.map(f);
const rot180 = (p: OctPoint): OctPoint => [-p[0] || 0, -p[1] || 0];
const mirrorX = (p: OctPoint): OctPoint => [-p[0] || 0, p[1]];

/** Draws a winding on `layer` with its underpass on `under`, ports pinned on `layer`. */
function drawWinding(c: Ctx, wd: Winding, layer: LayerName, under: LayerName, w: number, net: string, ports: [string, string], f: (p: OctPoint) => OctPoint = (p) => p, innerVia?: OctPoint): { lenTop: number; lenUnder: number } {
  const center = turnOf(wd.center, f);
  stroke(c, layer, center, w, net);
  const a = f(innerVia ?? wd.inner), b = f(wd.innerPort);
  if (innerVia) stroke(c, layer, [f(wd.inner), a], w, net);
  stroke(c, under, [a, b], w, net);
  via(c, a, under, layer, net, w);
  via(c, b, under, layer, net, w);
  pin(c, ports[0], layer, f(wd.outerPort), w);
  pin(c, ports[1], layer, b, w);
  return { lenTop: pathLength(center), lenUnder: pathLength([a, b]) };
}

// ---------- spiral inductor ----------

export interface SpiralInductorOptions {
  /** Turns: 1 to 10 (single: rounded to a quarter turn on an orthogonal side; symmetric: whole turns). Default 3. */
  turns?: number;
  /** Inner diameter across the flats of the innermost turn's inner edge, µm. Default 80. */
  innerDiameterUm?: number;
  /** Wire width, µm. Default 6. */
  widthUm?: number;
  /** Space between turns, µm. Default 2. */
  spacingUm?: number;
  /** "single": two ports p, n (default); "symmetric": differential p, n with a centre tap ct. */
  topology?: "single" | "symmetric";
  /** Symmetric: draw the centre tap (default true); without it the coil has the two ports p and n only. */
  centreTap?: boolean;
  /**
   * Symmetric: the ports leave the innermost turn and run out under the outer turns on the metal
   * the turns cross on, and the centre tap (with an even number of turns, on the ports' side)
   * leaves the outermost turn on the top metal; two metals only. IHP's three-port inductor is
   * drawn so (its decks look for the ports on the crossing metal and the tap on the winding).
   * Default false: the ports leave the outermost turn on the top metal, the tap the innermost one
   * on the third metal down.
   */
  portsInside?: boolean;
  /** How far the leads run out past the coil to their ports, µm (default two turn pitches; never less). */
  leadUm?: number;
  /** A patterned ground shield under the coil (default false), on `pgsLayer` (default the lowest metal). */
  pgs?: boolean;
  pgsLayer?: LayerName;
  /** A substrate guard ring around the keep-out (default false). */
  guardRing?: boolean;
  /** Fill and wiring keep-out margin around the coil, µm (default 10). */
  keepoutUm?: number;
  /** Port nets (default p, n, ct, gnd). */
  nets?: { p?: string; n?: string; ct?: string; gnd?: string };
  /** Frequency the Q estimate is given at, GHz (default 5). */
  freqGhz?: number;
  name?: string;
}

export interface SpiralInductorResult {
  layout: LayoutCell;
  estimate: InductorEstimate;
}

/**
 * An octagonal spiral inductor on the package's top metal, its underpass (and crossings) on
 * the metal below, as a layout cell with pins p, n (and ct, gnd), a fill keep-out, and the
 * first-order L, R, Q and self-resonance.
 */
/**
 * Each field within its range can still add up past any die (400 MOM fingers at a 10 mm pitch): the
 * drawn cell is held to MAX_DIE_UM, with what to do.
 */
function heldToDie<T extends { layout: LayoutCell }>(what: string, r: T): T {
  const b = r.layout.bbox, lim = MAX_DIE_UM * 1000;
  if (b.x2 - b.x1 <= lim && b.y2 - b.y1 <= lim) return r;
  throw new Error(`${what} would be ${Math.round((b.x2 - b.x1) / 1000)} × ${Math.round((b.y2 - b.y1) / 1000)} µm, larger than any die (at most ${MAX_DIE_UM} µm a side): use fewer turns or fingers, or less spacing.`);
}

export function spiralInductorCell(pdk: Pdk, opts: SpiralInductorOptions = {}): SpiralInductorResult {
  return heldToDie("The spiral inductor", spiralInductorCellDrawn(pdk, opts));
}

function spiralInductorCellDrawn(pdk: Pdk, opts: SpiralInductorOptions = {}): SpiralInductorResult {
  checkRfSizes("Spiral inductor", opts, RF_SIZE_RANGES.inductor);
  const topology = opts.topology ?? "single";
  const inside = topology === "symmetric" && !!opts.portsInside;
  const m = metals(pdk, topology === "symmetric" && opts.centreTap !== false && !inside ? 3 : 2, "A spiral inductor");
  const [T, U, V] = m;
  const c = ctxOf(pdk);
  const { g, rules } = c;
  const w = widthNm(opts.widthUm ?? 6, g, Math.max(rules.minWidth[T] ?? 0, rules.minWidth[U] ?? 0));
  const s0 = Math.max(Math.round((opts.spacingUm ?? 2) * 1000), rules.minSpacing[T] ?? 0, rules.minSpacing[U] ?? 0);
  const pitch = Math.ceil((w + s0) / (8 * g)) * 8 * g;
  const nets = { p: opts.nets?.p || "p", n: opts.nets?.n || "n", ct: opts.nets?.ct || "ct", gnd: opts.nets?.gnd || "gnd" };
  const din = Math.max(0, Math.round(((opts.innerDiameterUm ?? (topology === "symmetric" ? 120 : 80)) * 1000) / (2 * g)) * 2 * g);
  const aIn = snapTo(din / 2 + w / 2, g);
  const lead = Math.ceil(Math.max(2 * pitch, (opts.leadUm ?? 0) * 1000) / g) * g;
  const fGhz = opts.freqGhz ?? 5;
  let turns: number, lenTop = 0, lenUnder = 0, aOut: number, overlap = 0, stacks = 0;

  if (topology === "single") {
    const K = Math.max(8, Math.min(80, Math.round((opts.turns ?? 3) * 4) * 2));
    turns = K / 8;
    if (turns * 8 !== Math.round((opts.turns ?? 3) * 8)) c.notes.push(`Drawn with ${turns} turns (a whole number of quarter turns ending on a straight side), not ${opts.turns}.`);
    const wd = winding(K, aIn, pitch, w, lead, g);
    const r = drawWinding(c, wd, T, U, w, nets.p, [nets.p, nets.n]);
    lenTop = r.lenTop;
    lenUnder = r.lenUnder;
    stacks = 2;
    aOut = wd.aOut;
    overlap = ((wd.aOut - wd.aIn) / 1000 + w / 1000) * (w / 1000);
  } else {
    const N = Math.max(1, Math.min(10, Math.round(opts.turns ?? 3)));
    turns = N;
    if (opts.turns !== undefined && N !== opts.turns) c.notes.push(`A symmetric inductor has whole turns: drawn with ${N}.`);
    // Ring k: the ports' ring first (the outermost, or with `portsInside` the innermost).
    const A = (k: number) => aIn + (inside ? k : N - 1 - k) * pitch;
    const C = (k: number) => snapTo(A(k), g);
    // Towards the next ring: +1 outwards (ports inside), −1 inwards.
    const dn = inside ? 1 : -1;
    // The leads leave a pitch either side of the middle; one turn has no crossing to clear, so its
    // leads are the spacing apart, as the foundry draws a one-turn coil (and its decks measure s there).
    // Leads run out from the innermost turn beside the crossings on the ports' side (from three turns).
    const cross = Math.ceil((1.5 * pitch) / g) * g, hp = pitch / 2;
    const gp = N === 1 ? Math.ceil((w + s0) / 2 / g) * g : inside && N >= 3 ? Math.ceil((cross + w + s0) / g) * g : pitch;
    const aMin = Math.min(A(0), A(N - 1));
    if (N > 1 && 0.414 * aMin < cross + w) throw new Error(`The inner diameter is too small for the crossings of a symmetric coil of this width: make it at least ${Math.ceil((2 * ((cross + w) / 0.414 - w / 2)) / 1000 + 1)} µm, or narrow the wire.`);
    if (inside && 0.414 * A(0) < gp + w) throw new Error(`The inner diameter is too small for the ports to leave the innermost turn of a symmetric coil of this width: make it at least ${Math.ceil((2 * ((gp + w) / 0.414 - w / 2)) / 1000 + 1)} µm, or narrow the wire.`);
    const diag = diagonalApothem(pitch, w, g, aIn);
    const cor = (k: number, a: number, b: number) => octCornerD(a, A(k), b, A(k), g, diag);
    const left = (k: number): OctPoint[] => [cor(k, 0, 7), cor(k, 7, 6), cor(k, 6, 5), cor(k, 5, 4)];
    const right = (k: number): OctPoint[] => [cor(k, 0, 1), cor(k, 1, 2), cor(k, 2, 3), cor(k, 3, 4)];
    const yPort = -C(inside ? N - 1 : 0) - lead;
    // p: one continuous top-metal path, crossing at every ring on top metal (with the ports inside,
    // from the innermost turn; its lead runs out under the outer turns).
    const pp: OctPoint[] = inside ? [[-gp, -C(0)]] : [[-gp, yPort], [-gp, -C(0)]];
    // n: pieces between underpasses.
    const nPieces: OctPoint[][] = [inside ? [[gp, -C(0)]] : [[gp, yPort], [gp, -C(0)]]];
    const unders: OctPoint[][] = [];
    for (let k = 0; k < N; k++) {
      const last = k === N - 1;
      const cur = nPieces[nPieces.length - 1];
      if (k % 2 === 0) {
        pp.push(...left(k));
        cur.push(...right(k));
        if (!last) {
          pp.push([-hp, C(k)], [hp, C(k + 1)]);
          cur.push([cross, C(k)]);
          unders.push([[cross, C(k)], [cross, C(k) + dn * hp], [-cross, C(k) + dn * hp], [-cross, C(k + 1)]]);
          nPieces.push([[-cross, C(k + 1)]]);
        } else {
          pp.push([w / 2, C(k)]);
          cur.push([0, C(k)]);
        }
      } else {
        pp.push(...right(k).reverse());
        cur.push(...left(k).reverse());
        if (!last) {
          pp.push([hp, -C(k)], [-hp, -C(k + 1)]);
          cur.push([-cross, -C(k)]);
          unders.push([[-cross, -C(k)], [-cross, -C(k) - dn * hp], [cross, -C(k) - dn * hp], [cross, -C(k + 1)]]);
          nPieces.push([[cross, -C(k + 1)]]);
        } else {
          pp.push([-w / 2, -C(k)]);
          cur.push([0, -C(k)]);
        }
      }
    }
    stroke(c, T, pp, w, nets.p);
    for (const piece of nPieces) stroke(c, T, piece, w, nets.p);
    for (const u of unders) {
      stroke(c, U, u, w, nets.p);
      via(c, u[0], U, T, nets.p, w);
      via(c, u[u.length - 1], U, T, nets.p, w);
    }
    if (inside) {
      // The leads: from the innermost turn down under the outer turns on the crossing metal.
      for (const [x, net] of [[-gp, nets.p], [gp, nets.p]] as const) {
        stroke(c, U, [[x, -C(0)], [x, yPort]], w, net);
        via(c, [x, -C(0)], U, T, net, w);
      }
    }
    pin(c, nets.p, inside ? U : T, [-gp, yPort], w);
    pin(c, nets.n, inside ? U : T, [gp, yPort], w);
    if (inside && opts.centreTap !== false) {
      // Centre tap: the middle of the outermost turn, on the ports' side with an even number of
      // turns, straight out on the top metal.
      const top = (N - 1) % 2 === 0;
      const J: OctPoint = [0, top ? C(N - 1) : -C(N - 1)];
      const Jout: OctPoint = [0, top ? C(N - 1) + lead : yPort];
      stroke(c, T, [J, Jout], w, nets.ct);
      pin(c, nets.ct, T, Jout, w);
      c.notes.push(`Centre tap ${nets.ct} leaves the outermost turn on ${LAYER[T].label}; the ports leave the innermost turn on ${LAYER[U].label}.`);
    } else if (opts.centreTap !== false) {
      // Centre tap: from the middle of the innermost ring straight out on the metal under the crossings.
      const top = (N - 1) % 2 === 0;
      const J: OctPoint = [0, top ? C(N - 1) : -C(N - 1)];
      const Jout: OctPoint = [0, top ? C(0) + lead : yPort];
      stroke(c, V, [J, Jout], w, nets.ct);
      via(c, J, V, T, nets.ct, w);
      via(c, Jout, V, T, nets.ct, w);
      pin(c, nets.ct, T, Jout, w);
      c.notes.push(`Centre tap ${nets.ct} leaves on ${LAYER[V].label}; the crossings use ${LAYER[U].label}.`);
    }
    lenTop = pathLength(pp) + nPieces.reduce((a, p) => a + pathLength(p), 0);
    lenUnder = unders.reduce((a, u) => a + pathLength(u), 0) + (inside ? 2 * (C(N - 1) - C(0) + lead) : 0);
    stacks = 2 * unders.length + (inside ? 2 : 0);
    aOut = Math.max(A(0), A(N - 1));
    overlap = (unders.length * (2 * cross) * w + (inside ? 2 * (N - 1) * w * w : 0)) / 1e6;
  }
  const outer = 2 * (aOut + w / 2);
  const half = Math.ceil((aOut + w / 2 + w) / g) * g;
  const pgsLayer = opts.pgsLayer ?? m[m.length - 1];
  const shield = opts.pgs ? patternedGroundShield(c, half, pgsLayer, nets.gnd) : null;
  const ko = Math.round(((opts.keepoutUm ?? 10) * 1000) / g) * g;
  const keep: Box = grow({ x1: -half, y1: -half, x2: half, y2: half }, ko);
  c.shapes.push({ id: newShapeId("k"), layer: "GUARD", ...keep, role: "keepout" });
  if (opts.guardRing) {
    const ringMetal = m[m.length - 1];
    const ringW = guardRingAround(c, keep, widthNm(2, g), nets.gnd, ringMetal);
    if (shield) {
      // Tie the shield to the ring: a strap on the ring's metal from the ring's left side to the
      // shield's corner tab (and a via stack up to the shield when it is on another metal), so
      // neither floats and both reach ground through the one pin.
      const sw = shield.strip;
      rect(c, ringMetal, { x1: keep.x1 - ringW, y1: shield.tab.y1, x2: shield.at[0] + (pgsLayer === ringMetal ? 0 : Math.ceil(sw / 2 / g) * g), y2: shield.tab.y2 }, nets.gnd, "guard");
      if (pgsLayer !== ringMetal) via(c, shield.at, ringMetal, pgsLayer, nets.gnd, sw);
      c.notes.push(`The ground shield is tied to the guard ring on ${LAYER[ringMetal].label}; ${nets.gnd} is their one pin.`);
    }
    if (!c.pins.some((p) => p.net === nets.gnd)) {
      const gx = keep.x1 - Math.floor(widthNm(2, g) / 2 / g) * g;
      pin(c, nets.gnd, ringMetal, [gx, 0], Math.min(widthNm(2, g), w));
    }
    c.notes.push("The guard ring is a closed loop around the coil: its eddy current lowers L and Q (the RF PEX and FastHenry include it). Leave it out, or cut it, where Q matters most.");
  }
  c.notes.push(`The built-in LVS sees the coil as a wire (${nets.p} and ${nets.n} one net); model it from the estimate, the RF PEX or an EM job.`);
  const estimate = coilEstimate(pdk, { turns, outer, inner: din, top: T, under: U, lenTop, lenUnder, w, space: pitch - w, fGhz, areaTop: (lenTop * w) / 1e6, overlap, rVia: stacks * viaStackRes(pdk, c, U, T, w), ...(shield ? { shield: { layer: pgsLayer, fill: shield.fill } } : {}) });
  const name = opts.name ?? `ind_${topology === "symmetric" ? "sym" : "oct"}_${String(turns).replace(".", "p")}t_${Math.round(din / 1000)}u`;
  return { layout: finish(c, name), estimate };
}

// ---------- transformer / balun ----------

export interface TransformerOptions {
  /** "interleaved": both windings on the top metal, turns interleaved; "stacked": the secondary on the metal below. */
  topology?: "interleaved" | "stacked";
  turnsPrimary?: number;
  turnsSecondary?: number;
  innerDiameterUm?: number;
  widthUm?: number;
  spacingUm?: number;
  /** Centre taps of the primary and the secondary. */
  ctP?: boolean;
  ctS?: boolean;
  keepoutUm?: number;
  nets?: { p1?: string; p2?: string; s1?: string; s2?: string; ctp?: string; cts?: string };
  freqGhz?: number;
  name?: string;
}

export interface TransformerEstimate {
  lpNh: number;
  lsNh: number;
  kEst: number;
  outerDiameterUm: number;
  rpDcOhm: number;
  rsDcOhm: number;
}

/**
 * A transformer's windings read from its drawing at 10 MHz: each winding's L and R between its
 * ports with the other open, and k from the two in series (p2 joined to s1: Lp + Ls ± 2M), as a
 * magnitude (the sign is only which way the secondary is wound). Null when the extraction does
 * not see the two windings apart.
 */
function transformerFromDrawing(layout: LayoutCell, pdk: Pdk, nets: { p1: string; p2: string; s1: string; s2: string }): { lpNh: number; lsNh: number; k: number; rpOhm: number; rsOhm: number } | null {
  try {
    const x = extractRfParasitics(layout, pdk, { fGhz: 0.01 });
    const f = 1e7, w = 2 * Math.PI * f;
    const z = (n: RfNetwork, a: string, b: string) => rfNetworkImpedance(n, f, a, b);
    const zp = z(x.network, nets.p1, nets.p2), zs = z(x.network, nets.s1, nets.s2);
    const ren = (n: string) => (n === nets.s1 ? nets.p2 : n);
    const joined: RfNetwork = {
      ...x.network,
      inductors: x.network.inductors.map((e) => ({ ...e, a: ren(e.a), b: ren(e.b) })),
      shunts: x.network.shunts.map((q) => ({ ...q, node: ren(q.node) })),
      caps: x.network.caps.map((q) => ({ ...q, a: ren(q.a), b: ren(q.b) })),
    };
    const lp = zp.im / w, ls = zs.im / w, lser = z(joined, nets.p1, nets.s2).im / w;
    const k = Math.abs(lser - lp - ls) / 2 / Math.sqrt(lp * ls);
    if (!(lp > 0 && ls > 0 && k < 1 && Number.isFinite(k))) return null;
    return { lpNh: lp * 1e9, lsNh: ls * 1e9, k, rpOhm: zp.re, rsOhm: zs.re };
  } catch {
    return null;
  }
}

/** The middle of a winding by length, moved onto the nearest left or right side (orthogonal, away from the underpasses). */
function tapPoint(center: OctPoint[]): { at: OctPoint; out: [number, number] } {
  const total = pathLength(center);
  let best: { at: OctPoint; out: [number, number]; d: number } | null = null;
  let run = 0;
  for (let i = 1; i < center.length; i++) {
    const a = center[i - 1], b = center[i];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (a[0] === b[0] && Math.abs(b[1] - a[1]) > 0) {
      const mid: OctPoint = [a[0], Math.round((a[1] + b[1]) / 2 / 5) * 5];
      const d = Math.abs(run + l / 2 - total / 2);
      if (!best || d < best.d) best = { at: mid, out: [Math.sign(a[0]) || 1, 0], d };
    }
    run += l;
  }
  if (!best) throw new Error("The winding has no straight side for a centre tap. Give it at least one turn.");
  return best;
}

/**
 * An octagonal transformer (balun): primary ports p1, p2 at the bottom; interleaved puts the
 * secondary (s1, s2) on the top metal turned half way round, between the primary's turns;
 * stacked puts it on the metal below, mirrored, with the underpasses one metal lower again.
 */
export function transformerBalunCell(pdk: Pdk, opts: TransformerOptions = {}): { layout: LayoutCell; estimate: TransformerEstimate } {
  return heldToDie("The transformer", transformerBalunCellDrawn(pdk, opts));
}

function transformerBalunCellDrawn(pdk: Pdk, opts: TransformerOptions = {}): { layout: LayoutCell; estimate: TransformerEstimate } {
  checkRfSizes("Transformer", opts, RF_SIZE_RANGES.transformer);
  const topology = opts.topology ?? "interleaved";
  const m = metals(pdk, topology === "stacked" ? 4 : 3, "A transformer");
  const [T, U, V, W] = m;
  const c = ctxOf(pdk);
  const { g, rules } = c;
  const layers = topology === "stacked" ? [T, U, V] : [T, U];
  const w = widthNm(opts.widthUm ?? 5, g, Math.max(...layers.map((l) => rules.minWidth[l] ?? 0)));
  const s0 = Math.max(Math.round((opts.spacingUm ?? 2) * 1000), ...layers.map((l) => rules.minSpacing[l] ?? 0));
  const p = Math.ceil((w + s0) / (8 * g)) * 8 * g;
  const nets = { p1: opts.nets?.p1 || "p1", p2: opts.nets?.p2 || "p2", s1: opts.nets?.s1 || "s1", s2: opts.nets?.s2 || "s2", ctp: opts.nets?.ctp || "ctp", cts: opts.nets?.cts || "cts" };
  const Np = Math.max(1, Math.min(8, Math.round(opts.turnsPrimary ?? 2)));
  const Ns = Math.max(1, Math.min(8, Math.round(opts.turnsSecondary ?? Np)));
  const lead = Math.ceil((2 * p) / g) * g;
  // Interleaved: each winding has twice the pitch, the other's turns between its own.
  const pitch = topology === "interleaved" ? 2 * p : p;
  const plan = (din: number) => {
    const aInP = snapTo(din / 2 + w / 2, g);
    // Neighbouring conductors (of either winding) lie p apart: one placement of the 45° sides for both.
    const diag = diagonalApothem(p, w, g, aInP);
    const aInS = aInP + pitch * (Np - Ns);
    if (aInS < w * 2) throw new Error(`The secondary's ${Ns} turns do not fit inside the primary's outer turn. Give the secondary fewer turns or the primary more, or widen the inner diameter.`);
    // The nearest conductors outside a winding's last side, on its 45° sides left and right of the
    // underpass's via: its own turn before (9/8 and 7/8 of a pitch out), or interleaved, the other
    // winding's (turned half way round), whose 45° sides there lie 5/8 and 3/8 of a pitch out from its turns.
    const nextOut = (aIn: number, aOther: number, n: number) => {
      const near = (own: number, other: number) => {
        if (topology !== "interleaved") return aIn + own * pitch;
        const k = Math.max(0, Math.ceil((aIn - aOther) / pitch - other + 1e-9));
        return k < n ? Math.min(aIn + own * pitch, aOther + pitch * (other + k)) : aIn + own * pitch;
      };
      return { left: near(9 / 8, 5 / 8), right: near(7 / 8, 3 / 8) };
    };
    const prim = winding(8 * Np, aInP, pitch, w, lead, g, diag, nextOut(aInP, aInS, Ns), s0);
    const sec = winding(8 * Ns, aInS, pitch, w, lead + (prim.aOut - (aInS + pitch * Ns)), g, diag, nextOut(aInS, aInP, Np), s0);
    // Stacked: the four ports leave side by side at the bottom.
    const ports = [prim.outerPort[0], prim.innerPort[0], -sec.outerPort[0], -sec.innerPort[0]].sort((a, b) => a - b);
    const portsFit = topology !== "stacked" || ports.every((x, i) => i === 0 || x - ports[i - 1] >= w + s0);
    return { din, prim, aInS, sec, portsFit };
  };
  const din0 = Math.round(((opts.innerDiameterUm ?? 80) * 1000) / (2 * g)) * 2 * g;
  // Without a given inner diameter, the centre opens in 10-grid steps until the windings and
  // (stacked) the four ports fit; a given one is drawn as asked or refused with what to do.
  let pl: ReturnType<typeof plan> | null = null;
  let refusal: unknown = null;
  for (let d = din0; d <= 4 * din0 && !pl?.portsFit; d += 10 * 2 * g) {
    try {
      pl = plan(d);
    } catch (e) {
      refusal ??= e;
    }
    if (opts.innerDiameterUm !== undefined) break;
  }
  if (!pl) throw refusal;
  const { din, prim, aInS, sec } = pl;
  if (din !== din0) c.notes.push(`Inner diameter ${fmt(din / 1000, 1)} µm, the smallest at which ${topology === "stacked" ? "the four ports fit side by side" : "the windings fit"}.`);
  let rp: { lenTop: number; lenUnder: number }, rs: { lenTop: number; lenUnder: number };
  let fs: (q: OctPoint) => OctPoint;
  if (topology === "interleaved") {
    fs = rot180;
    rp = drawWinding(c, prim, T, U, w, nets.p1, [nets.p1, nets.p2]);
    rs = drawWinding(c, sec, T, U, w, nets.s1, [nets.s1, nets.s2], rot180);
  } else {
    fs = mirrorX;
    if (!pl.portsFit) throw new Error(`The four ports of a stacked transformer do not fit side by side at this inner diameter. Make the inner diameter larger (try ${Math.ceil((din / 1000) * 1.5)} µm), or narrow the wire.`);
    // The primary reaches its underpass one pitch inside its last turn, clear of the secondary below.
    const inward: OctPoint = [prim.inner[0], prim.inner[1] + p];
    rp = drawWinding(c, prim, T, V, w, nets.p1, [nets.p1, nets.p2], undefined, inward);
    rs = drawWinding(c, sec, U, V, w, nets.s1, [nets.s1, nets.s2], mirrorX);
  }
  const tapLayer = topology === "stacked" ? W : V;
  const tap = (center: OctPoint[], f: (q: OctPoint) => OctPoint, layer: LayerName, net: string, outerA: number) => {
    const t = tapPoint(center);
    const at = f(t.at);
    const dir = f([t.out[0], 0])[0] >= 0 ? 1 : -1;
    if (topology === "stacked" && layer === T) {
      // A tap via from the top winding would land on the secondary below: the tap is a pin on the winding.
      pin(c, net, T, at, w);
      c.notes.push(`Stacked: the primary's centre tap ${net} is a pin on its winding; reach it on ${LAYER[T].label}.`);
      return;
    }
    const outAt: OctPoint = [dir * (Math.ceil(outerA / g) * g + lead), at[1]];
    stroke(c, tapLayer, [at, outAt], w, net);
    via(c, at, tapLayer, layer, net, w);
    pin(c, net, tapLayer, outAt, w);
  };
  if (opts.ctP) tap(prim.center, (q) => q, T, nets.ctp, prim.aOut + w);
  if (opts.ctS) tap(sec.center, fs, topology === "stacked" ? U : T, nets.cts, prim.aOut + w);
  const half = Math.ceil((prim.aOut + w / 2 + w) / g) * g;
  const ko = Math.round(((opts.keepoutUm ?? 10) * 1000) / g) * g;
  c.shapes.push({ id: newShapeId("k"), layer: "GUARD", ...grow({ x1: -half, y1: -half, x2: half, y2: half }, ko), role: "keepout" });
  c.notes.push("The built-in LVS sees each winding as a wire; model the transformer from the estimate or an EM job (FastHenry gives its L and k).");
  const outer = 2 * (prim.aOut + w / 2);
  const dinS = 2 * (aInS - w / 2);
  const lp = mohanInductanceNh(Np, outer / 1000, din / 1000);
  const ls = mohanInductanceNh(Ns, (2 * (sec.aOut + w / 2)) / 1000, dinS / 1000);
  const rho = (outer - din) / (outer + din);
  const st = stackupOf(pdk);
  const lt = stackLayer(pdk, T, st), lu = stackLayer(pdk, U, st);
  const sym = Math.sqrt(Math.min(Np, Ns) / Math.max(Np, Ns));
  let kEst: number;
  if (topology === "interleaved") {
    const gapFactor = Math.exp(-0.35 * (s0 / Math.max(w, 1)));
    const thickBoost = 1 + 0.02 * Math.min(lt.thicknessUm, 4);
    kEst = Math.max(0.35, Math.min(0.92, (0.62 + 0.30 * rho) * gapFactor * thickBoost * sym));
  } else {
    const dzUm = Math.max(0.1, lt.zUm - (lu.zUm + lu.thicknessUm));
    const vertFactor = Math.exp(-0.35 * (dzUm / Math.max(w / 1000, 1)));
    kEst = Math.max(0.35, Math.min(0.95, (0.76 + 0.22 * rho) * vertFactor * sym));
  }
  const name = opts.name ?? `xfmr_${topology === "stacked" ? "stk" : "il"}_${Np}to${Ns}_${Math.round(din / 1000)}u`;
  const layout = finish(c, name);
  // The drawn windings with their leads, underpasses and vias, as the RF extraction sees them
  // (within 1 % of FastHenry); Mohan's formula and an empirical k if that cannot be read.
  const drawn = transformerFromDrawing(layout, pdk, nets);
  return {
    layout,
    estimate: {
      lpNh: fmt(drawn?.lpNh ?? lp, 3),
      lsNh: fmt(drawn?.lsNh ?? ls, 3),
      kEst: fmt(drawn?.k ?? kEst, 3),
      outerDiameterUm: fmt(outer / 1000, 2),
      rpDcOhm: fmt(drawn?.rpOhm ?? (layerSheetRes(pdk, T) * rp.lenTop + layerSheetRes(pdk, topology === "stacked" ? V : U) * rp.lenUnder) / w, 3),
      rsDcOhm: fmt(drawn?.rsOhm ?? (layerSheetRes(pdk, topology === "stacked" ? U : T) * rs.lenTop + layerSheetRes(pdk, topology === "stacked" ? V : U) * rs.lenUnder) / w, 3),
    },
  };
}

// ---------- transmission lines ----------

export interface LineOptions {
  kind?: "cpw" | "microstrip";
  lengthUm?: number;
  /** Signal width, µm (default 10). */
  widthUm?: number;
  /** CPW: signal-to-ground gap, µm (default 6). */
  gapUm?: number;
  /** CPW: each ground's width, µm (default 20). Microstrip: the ground plane's overhang on each side (default 3 x width). */
  groundWidthUm?: number;
  /** CPW: stitch the grounds to a ground on the metal below with via arrays every `viaPitchUm` (default 20). */
  viaFence?: boolean;
  viaPitchUm?: number;
  /** One 90° bend at half length, chamfered at 45°. */
  bend?: boolean;
  keepoutUm?: number;
  nets?: { in?: string; out?: string; gnd?: string };
  freqGhz?: number;
  name?: string;
}

export interface LineEstimate {
  z0Ohm: number;
  /** Effective permittivity (real part, lossless silicon). */
  epsEff: number;
  delayPs: number;
  /** Total attenuation: the conductors and the silicon. */
  lossDbPerMm: number;
  /** Of which the conducting silicon under the oxide. */
  substrateLossDbPerMm: number;
  lengthUm: number;
  fGhz: number;
}

/** K(k)/K(k') (complete elliptic integrals), Hilberg's approximation. */
function ellipticRatio(k: number): number {
  const kp = Math.sqrt(1 - k * k);
  if (k <= Math.SQRT1_2) return Math.PI / Math.log((2 * (1 + Math.sqrt(kp))) / (1 - Math.sqrt(kp)));
  return Math.log((2 * (1 + Math.sqrt(k))) / (1 - Math.sqrt(k))) / Math.PI;
}

/**
 * Filling factor of a dielectric layer `hUm` thick right under a CPW (signal `w`, gaps `gap`, µm):
 * q = ½·[K(k_h)/K(k_h')] / [K(k0)/K(k0')], k_h = sinh(πa/2h)/sinh(πb/2h), a = w/2, b = w/2 + gap
 * (Simons' partial capacitances); ½ for an infinitely thick layer.
 */
export function cpwFillingFactor(w: number, gap: number, hUm: number): number {
  if (!(hUm > 0)) return 0;
  const a = w / 2, b = w / 2 + gap;
  const k0 = a / b;
  const x = (Math.PI * a) / (2 * hUm), y = (Math.PI * b) / (2 * hUm);
  // sinh ratio without overflow: for large arguments sinh(x)/sinh(y) → e^(x−y).
  const kh = y > 300 ? Math.exp(x - y) : Math.sinh(x) / Math.sinh(y);
  if (!(kh > 0)) return 0;
  return Math.min(0.5, (0.5 * ellipticRatio(Math.min(kh, k0))) / ellipticRatio(k0));
}

/**
 * Quasi-static CPW and microstrip (Hammerstad) line parameters.
 * CPW: the signal on an oxide `h` µm thick (`er`) over silicon (`subEr`, `subThicknessUm`,
 * `subSigma` S/m), air above. Partial capacitances give ε_eff = 1 + q_t(ε_si − 1) + q_ox(ε_ox − ε_si)
 * (q_t for the oxide and silicon together, q_ox for the oxide alone): (ε_ox + 1)/2 over thick oxide,
 * rising towards (ε_si + 1)/2 as the oxide thins. The silicon's conductivity makes its permittivity
 * complex (ε_si − jσ/ωε0); the imaginary part of √ε_eff is its attenuation. Without the substrate
 * fields the oxide is a half space, as before.
 * Microstrip: over its ground plane on a lower metal, which screens the silicon.
 */
export function lineEstimate(o: { kind: "cpw" | "microstrip"; w: number; gap: number; h: number; er: number; lengthUm: number; rsOhmSq: number; sigma: number; t: number; fGhz: number; groundW: number; retRsOhmSq?: number; retSigma?: number; retT?: number; subEr?: number; subThicknessUm?: number; subSigma?: number | null; hOxUm?: number }): LineEstimate {
  let z0: number, eeff: number;
  const f = o.fGhz * 1e9;
  const w0 = 2 * Math.PI * f;
  let alphaSub = 0;
  if (o.kind === "cpw") {
    const k = o.w / (o.w + 2 * o.gap);
    const hOx = o.hOxUm;
    if (hOx !== undefined && hOx > 0 && o.subEr) {
      const qOx = cpwFillingFactor(o.w, o.gap, hOx);
      const qAll = cpwFillingFactor(o.w, o.gap, hOx + (o.subThicknessUm ?? 250));
      const qSi = Math.max(0, qAll - qOx);
      eeff = 1 + qAll * (o.subEr - 1) + qOx * (o.er - o.subEr);
      if (o.subSigma && o.subSigma > 0 && w0 > 0) {
        // √(ε_eff − j·q_si·σ/(ωε0)): its imaginary part times k0 is the attenuation (Np/m).
        const im = -(qSi * o.subSigma) / (w0 * EPS0);
        const mag = Math.hypot(eeff, im);
        const sqIm = -Math.sqrt(Math.max(0, (mag - eeff) / 2));
        alphaSub = (-sqIm * w0) / C0;
      }
    } else eeff = (o.er + 1) / 2;
    z0 = (30 * Math.PI) / Math.sqrt(eeff) / ellipticRatio(k);
  } else {
    const u = o.w / o.h;
    eeff = (o.er + 1) / 2 + ((o.er - 1) / 2) / Math.sqrt(1 + 12 / u);
    z0 = u <= 1 ? (60 / Math.sqrt(eeff)) * Math.log(8 / u + u / 4) : (120 * Math.PI) / (Math.sqrt(eeff) * (u + 1.393 + 0.667 * Math.log(u + 1.444)));
  }
  const sf = skinFactor(f, o.sigma, o.t, o.w * 1e-6);
  const retRs = o.retRsOhmSq ?? o.rsOhmSq;
  const retSigma = o.retSigma ?? o.sigma;
  const retT = o.retT ?? o.t;
  // Microstrip return current crowds beneath the strip (~w + 2h) on the lower ground plane;
  // CPW splits return across the two coplanar side grounds on the signal metal.
  const effRetW = o.kind === "microstrip" ? Math.min(o.groundW, o.w + 2 * o.h) : o.groundW;
  const sfRet = skinFactor(f, retSigma, retT, effRetW * 1e-6);
  const rSig = (o.rsOhmSq * sf) / (o.w * 1e-6);
  const rRet = o.kind === "cpw" ? (retRs * sfRet) / (2 * effRetW * 1e-6) : (retRs * sfRet) / (effRetW * 1e-6);
  const alpha = (rSig + rRet) / (2 * z0) + alphaSub;
  return {
    z0Ohm: fmt(z0, 2),
    epsEff: fmt(eeff, 3),
    delayPs: fmt(((o.lengthUm * 1e-6 * Math.sqrt(eeff)) / C0) * 1e12, 3),
    lossDbPerMm: fmt(8.686 * alpha * 1e-3, 4),
    substrateLossDbPerMm: fmt(8.686 * alphaSub * 1e-3, 4),
    lengthUm: fmt(o.lengthUm, 2),
    fGhz: o.fGhz,
  };
}

/** A coplanar waveguide (G-S-G on the top metal) or a microstrip (signal on the top metal over a plane on the lowest). */
export function cpwLineCell(pdk: Pdk, opts: LineOptions = {}): { layout: LayoutCell; estimate: LineEstimate } {
  return heldToDie("The line", cpwLineCellDrawn(pdk, opts));
}

function cpwLineCellDrawn(pdk: Pdk, opts: LineOptions = {}): { layout: LayoutCell; estimate: LineEstimate } {
  checkRfSizes("Transmission line", opts, RF_SIZE_RANGES.line);
  const kind = opts.kind ?? "cpw";
  const m = metals(pdk, 2, "A transmission line");
  const [T, U] = m;
  const B = m[m.length - 1];
  const c = ctxOf(pdk);
  const { g, rules } = c;
  const w = widthNm(opts.widthUm ?? 10, g, rules.minWidth[T] ?? 0);
  const gap = Math.max(Math.round(((opts.gapUm ?? 6) * 1000) / g) * g, Math.ceil((rules.minSpacing[T] ?? 0) / g) * g);
  const gw = widthNm(opts.groundWidthUm ?? (kind === "cpw" ? 20 : (3 * w) / 1000), g, rules.minWidth[kind === "cpw" ? T : B] ?? 0);
  const L = Math.max(4 * w, Math.round(((opts.lengthUm ?? 200) * 1000) / (2 * g)) * 2 * g);
  const nets = { in: opts.nets?.in || "in", out: opts.nets?.out || "out", gnd: opts.nets?.gnd || "gnd" };
  const fGhz = opts.freqGhz ?? 10;
  let pts: OctPoint[] = opts.bend ? [[0, 0], [L / 2, 0], [L / 2, L / 2]] : [[0, 0], [L, 0]];
  const hw = Math.floor(w / 2 / g) * g;
  if (opts.bend) {
    // Chamfer the bend with a 45° run long enough that every strip's inner edge keeps it.
    const dmax = kind === "cpw" ? hw + gap + gw : hw + gw;
    const ch = Math.ceil(Math.max(w, 0.6 * dmax) / g) * g;
    if (L / 2 - ch < 0.5 * dmax + w) throw new Error(`A ${Math.round(L / 1000)} µm line is too short for a bend at this width and ground: make it at least ${Math.ceil((2 * (ch + 0.5 * dmax + w)) / 1000)} µm long, or leave the bend out.`);
    pts = [[0, 0], [L / 2 - ch, 0], [L / 2, ch], [L / 2, L / 2]];
  }
  stroke(c, T, pts, w, nets.in);
  if (kind === "cpw") {
    const inner = hw + gap, outer = hw + gap + gw;
    stroke(c, T, pts, 0, nets.gnd, "route", { left: outer, right: inner });
    stroke(c, T, pts, 0, nets.gnd, "route", { left: -inner, right: -outer });
    if (opts.viaFence) {
      stroke(c, U, pts, 0, nets.gnd, "route", { left: outer, right: inner });
      stroke(c, U, pts, 0, nets.gnd, "route", { left: -inner, right: -outer });
      const pitch = Math.max(2 * gw, Math.round(((opts.viaPitchUm ?? 20) * 1000) / g) * g);
      const vw = Math.max(2 * g, Math.floor(Math.min(gw * 0.8, 4000) / (2 * g)) * 2 * g);
      const mid = hw + gap + Math.floor(gw / 2 / g) * g;
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1], [bx, by] = pts[i];
        if (ax !== bx && ay !== by) continue;
        const len = Math.abs(bx - ax) + Math.abs(by - ay);
        const dx = Math.sign(bx - ax), dy = Math.sign(by - ay);
        for (let t = pitch / 2; t + vw / 2 < len; t += pitch) {
          const x = snapTo(ax + dx * t, g), y = snapTo(ay + dy * t, g);
          // The grounds either side: left normal (-dy, dx).
          via(c, [x - dy * mid, y + dx * mid], U, T, nets.gnd, vw);
          via(c, [x + dy * mid, y - dx * mid], U, T, nets.gnd, vw);
        }
      }
    }
    pin(c, nets.gnd, T, [pts[0][0], pts[0][1] + hw + gap + Math.floor(gw / 2 / g) * g], Math.min(gw, w));
  } else {
    const over = hw + gw;
    stroke(c, B, pts, 0, nets.gnd, "route", { left: over, right: -over });
    pin(c, nets.gnd, B, [pts[0][0], pts[0][1] + over - Math.floor(w / 2 / g) * g], w);
  }
  pin(c, nets.in, T, pts[0], w);
  pin(c, nets.out, T, pts[pts.length - 1], w);
  // The output end carries the out pin on the same strip: the line is one conductor, `in` and `out` are its ends.
  c.notes.push(`The built-in LVS sees the line as a wire (${nets.in} and ${nets.out} one net); its model is the estimate or an EM job.`);
  const all = bboxOf(c.shapes);
  const ko = Math.round(((opts.keepoutUm ?? 5) * 1000) / g) * g;
  c.shapes.push({ id: newShapeId("k"), layer: "GUARD", ...grow(all, ko), role: "keepout" });
  const st = stackupOf(pdk);
  const lt = stackLayer(pdk, T, st), lb = stackLayer(pdk, B, st);
  const h = Math.max(0.5, lt.zUm - (lb.zUm + lb.thicknessUm));
  const estimate = lineEstimate({
    kind, w: w / 1000, gap: gap / 1000, h, er: st.oxideEr, lengthUm: pathLength(pts) / 1000, rsOhmSq: layerSheetRes(pdk, T), sigma: lt.conductivitySm, t: lt.thicknessUm * 1e-6, fGhz, groundW: (kind === "cpw" ? gw : 2 * gw + w) / 1000,
    ...(kind === "microstrip" ? { retRsOhmSq: layerSheetRes(pdk, B), retSigma: lb.conductivitySm, retT: lb.thicknessUm * 1e-6 } : {}),
    // The CPW's field reaches through the oxide (to the top metal's bottom) into the silicon.
    hOxUm: lt.zUm, subEr: st.substrate.er, subThicknessUm: st.substrate.thicknessUm, subSigma: substrateConductivity(st),
  });
  const name = opts.name ?? `${kind}_${Math.round(L / 1000)}u_w${String(w / 1000).replace(".", "p")}`;
  return { layout: finish(c, name), estimate };
}

// ---------- MOM capacitor ----------

export interface MomCapOptions {
  fingers?: number;
  /** Finger length, µm (default 10). */
  lengthUm?: number;
  /** Finger width and spacing, µm (default: the layers' minimum). */
  widthUm?: number;
  spacingUm?: number;
  /** Metals to stack, bottom to top (default the package's second to fourth metal). */
  layers?: LayerName[];
  nets?: { p?: string; n?: string };
  name?: string;
}

/** An interdigitated MOM capacitor: alternating p and n fingers on every metal of `layers`, buses tied by via arrays. */
export function momCapCell(pdk: Pdk, opts: MomCapOptions = {}): { layout: LayoutCell; estimate: { cFf: number; areaUm2: number } } {
  return heldToDie("The MOM capacitor", momCapCellDrawn(pdk, opts));
}

function momCapCellDrawn(pdk: Pdk, opts: MomCapOptions = {}): { layout: LayoutCell; estimate: { cFf: number; areaUm2: number } } {
  checkRfSizes("MOM capacitor", opts, RF_SIZE_RANGES.momcap);
  const stack = [...rfMetalsTopDown(pdk)].reverse();
  const layers = (opts.layers?.length ? opts.layers : stack.slice(1, 4)).filter((l) => stack.includes(l));
  if (!layers.length) throw new Error(`None of the MOM capacitor's layers is a metal of ${pdk.id} (${stack.join(", ")}). Pick metals from that list.`);
  layers.sort((a, b) => stack.indexOf(a) - stack.indexOf(b));
  const c = ctxOf(pdk);
  const { g, rules } = c;
  const minW = Math.max(...layers.map((l) => rules.minWidth[l] ?? 3 * rules.lambda));
  const minS = Math.max(...layers.map((l) => rules.minSpacing[l] ?? 3 * rules.lambda));
  const w = widthNm(opts.widthUm ?? minW / 1000, g, minW);
  const s = Math.max(Math.ceil(minS / g) * g, Math.round(((opts.spacingUm ?? minS / 1000) * 1000) / g) * g);
  const n = Math.max(2, Math.min(400, Math.round(opts.fingers ?? 10)));
  const Lf = Math.max(4 * w, Math.round(((opts.lengthUm ?? 10) * 1000) / g) * g);
  const nets = { p: opts.nets?.p || "p", n: opts.nets?.n || "n" };
  const cutMax = Math.max(...layers.map((l) => rules.cutSize?.[l] ?? 0), ...["VIA1", "VIA2", "VIA3", "VIA4", "TOPVIA1"].map((v) => rules.cutSize?.[v as LayerName] ?? 0));
  const bw = Math.max(2 * w, widthNm((cutMax + 4 * rules.lambda) / 1000, g));
  const span = n * w + (n - 1) * s;
  // A finger's tip keeps the spacing a bus this wide asks for (some packages space wide metal further).
  const busBox = { x1: 0, y1: 0, x2: span, y2: bw };
  const e = Math.ceil(Math.max(s, ...layers.map((l) => clearanceOf(rules, l, [busBox]))) / g) * g;
  for (let li = 0; li < layers.length; li++) {
    const l = layers[li];
    for (let i = 0; i < n; i++) {
      const x = i * (w + s);
      // Alternate finger polarity on consecutive metal layers (checkerboard MOM) so every finger
      // couples both laterally to its neighbours and vertically to the opposite-net finger above/below.
      const isP = (i + li) % 2 === 0;
      rect(c, l, { x1: x, y1: isP ? -s : e - s, x2: x + w, y2: isP ? Lf - e + s : Lf + s }, isP ? nets.p : nets.n, "plate");
    }
    rect(c, l, { x1: 0, y1: -s - bw, x2: span, y2: -s }, nets.p, "plate");
    rect(c, l, { x1: 0, y1: Lf + s, x2: span, y2: Lf + s + bw }, nets.n, "plate");
  }
  // Via arrays on both buses between consecutive layers.
  const step = Math.max(3 * bw, 2 * (w + s));
  for (let i = 1; i < layers.length; i++) {
    for (let x = Math.floor(bw / 2 / g) * g + g; x + bw / 2 <= span; x += step) {
      via(c, [snapTo(x, g), snapTo(-s - bw / 2, g)], layers[i - 1], layers[i], nets.p, bw);
      via(c, [snapTo(x, g), snapTo(Lf + s + bw / 2, g)], layers[i - 1], layers[i], nets.n, bw);
    }
  }
  const top = layers[layers.length - 1];
  pin(c, nets.p, top, [snapTo(span / 2, g), snapTo(-s - bw / 2, g)], Math.min(bw, w * 2));
  pin(c, nets.n, top, [snapTo(span / 2, g), snapTo(Lf + s + bw / 2, g)], Math.min(bw, w * 2));
  const st = stackupOf(pdk);
  let cF = 0;
  for (let li = 0; li < layers.length; li++) {
    const cur = stackLayer(pdk, layers[li], st);
    const t = cur.thicknessUm * 1e-6;
    // Lateral plates between neighbouring fingers on the same layer, plus end fringe.
    cF += 1.2 * (n - 1) * ((EPS0 * st.oxideEr * t * (Lf * 1e-9)) / (s * 1e-9));
    // Vertical inter-layer parallel-plate capacitance between opposite-polarity stacked fingers.
    if (li + 1 < layers.length) {
      const next = stackLayer(pdk, layers[li + 1], st);
      const dz = Math.max(0.05, next.zUm - (cur.zUm + cur.thicknessUm)) * 1e-6;
      cF += n * ((EPS0 * st.oxideEr * (w * 1e-9) * (Lf * 1e-9)) / dz);
    }
  }
  const name = opts.name ?? `mom_${n}f_${Math.round(Lf / 1000)}u_${layers.length}m`;
  const layout = finish(c, name);
  return { layout, estimate: { cFf: fmt(cF * 1e15, 3), areaUm2: fmt(((span / 1000) * (Lf + 2 * s + 2 * bw)) / 1000, 2) } };
}

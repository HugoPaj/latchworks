// Layout-dependent effects (LDE) of the drawn transistors, for the post-layout netlist
// (core/pex.ts): the length of diffusion (LOD, the BSIM4 stress parameters SA, SB and SD)
// measured from each gate finger to the edges of the diffusion it sits in, and the well
// proximity effect (WPE: the distance from the gates to the nearest N-well edge, and the
// BSIM4 SCA, SCB and SCC integrals over every edge facing them, `wpeOfGates`), and the drawn
// drain and source diffusion (AD, AS, PD, PS: each region from a gate to the diffusion's edge or
// to the next gate, half of one shared with another transistor). Values are in µm and µm²
// (SCA/SCB/SCC have no unit).
//
// Emitting them is the PDK's choice: a value is written into a device line only where the
// device's own SPICE template already passes that parameter to its model (`sa=0 sb=0 sd=0`),
// so a model that does not take it never sees it. Pure: runs in the UI and in Node.

import type { Box, LayoutCell } from "./layout-types.ts";
import type { Extraction, ExtractedDevice } from "./layout-extract.ts";
import type { PdkDevice } from "./pdk.ts";

export interface LdeDevice {
  /** Layout device id ("M1", "X1/M3"). */
  device: string;
  kind: "nmos" | "pmos";
  /** Gate fingers found. */
  fingers: number;
  /** Fingers in one unbroken diffusion (the BSIM4 multi-finger convention holds). */
  sharedDiffusion: boolean;
  /**
   * Separate diffusions the fingers stand in, when each holds the same number of them laid out
   * alike (a matched modgen's single or paired fingers): the device is then written as that many
   * parallel copies, each with its own SA, SB and SD. Absent otherwise (one diffusion, or unequal ones).
   */
  islands?: number;
  /** Distance from the first finger's gate edge to the diffusion edge on its outer side (µm). */
  sa: number;
  /** From the last finger's gate edge to the diffusion edge on its outer side (µm). */
  sb: number;
  /** Spacing between neighbouring fingers (µm), 0 for one finger. */
  sd: number;
  /** Effective SA and SB over every finger (BSIM4's 1/(SA+L/2) average). */
  saEff: number;
  sbEff: number;
  /** Gate length (µm). */
  l: number;
  /** "x": current flows along x (vertical poly). */
  axis: "x" | "y";
  /** Shortest distance from a gate side to an N-well edge it faces (µm); absent when none is within 10 µm. */
  wellEdge?: number;
  /** The gates sit inside an N-well (PMOS) or outside one (NMOS). */
  inWell: boolean;
  /** BSIM4 WPE integrals (SCref = 1 µm), the gate-area average over the fingers. */
  sca: number;
  scb: number;
  scc: number;
  /**
   * Drawn drain and source diffusion over every finger (µm², µm; the perimeter goes all round,
   * gate edge included, as the PDK templates and Magic count it). The regions alternate along each
   * diffusion: the odd ones (between the first two fingers, ...) are the drain's, as in a two-finger
   * device whose drain is shared in the middle.
   */
  ad: number;
  as: number;
  pd: number;
  ps: number;
}

const um = (nm: number) => nm / 1000;
const overlapLen = (a1: number, a2: number, b1: number, b2: number) => Math.min(a2, b2) - Math.max(a1, b1);

/** Merged intervals of [lo, hi] pairs that touch or overlap. */
function mergeIntervals(list: [number, number][]): [number, number][] {
  const s = [...list].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * BSIM4 well proximity integrals for one straight well edge at distance `sc` (µm) from a gate
 * whose dimension *perpendicular to that edge* is `d` (µm), with SCref = 1 µm. These are the
 * BSIM4 closed forms of the gate-area averages (1/(W·L)) ∬ f(x) dx dy: the distance x to the
 * edge varies only across the perpendicular dimension, so the average is (1/d) ∫ₛᶜ^(sc+d) f(x) dx
 * with f_A = SCref²/x², f_B = (x/SCref)·e^(−10x/SCref), f_C = (x/SCref)·e^(−20x/SCref).
 * The manual writes them with Wdrawn because its figure has the edge facing the channel width;
 * an edge parallel to the poly faces the gate length, and then `d` is L.
 */
export function wpeIntegrals(sc: number, d: number): { sca: number; scb: number; scc: number } {
  const SCref = 1;
  const s = Math.max(sc, 1e-3), D = Math.max(d, 1e-3);
  const sca = ((SCref * SCref) / D) * (1 / s - 1 / (s + D));
  const term = (k: number, x: number) => (SCref / k) * x * Math.exp((-k * x) / SCref) + ((SCref * SCref) / (k * k)) * Math.exp((-k * x) / SCref);
  const scb = (1 / (D * SCref)) * (term(10, s) - term(10, s + D));
  const scc = (1 / (D * SCref)) * (term(20, s) - term(20, s + D));
  return { sca, scb, scc };
}

/** How far the well proximity effect is looked for (µm). */
const WPE_RANGE = 10;

export interface WpeResult {
  sca: number;
  scb: number;
  scc: number;
  /** Shortest distance from a gate side to a well edge within range (µm). */
  wellEdge?: number;
}

/**
 * The BSIM4 WPE integrals of a transistor from its gate fingers and the N-well shapes (nm).
 * Each finger looks out of each of its four sides, perpendicular to the side: along the side,
 * wherever the well outline (the union of the shapes, so abutting shapes leave no edge between
 * them) is the same, the nearest well boundary in that direction lies at one distance `s`, and
 * that stretch adds `wpeIntegrals(s, depth)` weighted by its share of the side (an edge facing
 * only part of the gate counts for that part). From inside the well the boundary is where the
 * well ends (a PMOS); from outside it, where the next well begins (an NMOS, whose implanted
 * P-well in a twin-well process ends at the N-well edge). Edges beyond WPE_RANGE are left out.
 * The four directions add up (the BSIM4 sum over edges), and the fingers are averaged by gate
 * area, which is the gate-area average BSIM4 defines for the device.
 */
export function wpeOfGates(gates: Box[], wells: Box[]): WpeResult {
  let sca = 0, scb = 0, scc = 0, area = 0;
  let wellEdge = Infinity;
  for (const g of gates) {
    const ga = (g.x2 - g.x1) * (g.y2 - g.y1);
    if (ga <= 0) continue;
    area += ga;
    let fa = 0, fb = 0, fc = 0;
    for (const dir of ["+x", "-x", "+y", "-y"] as const) {
      const alongX = dir === "+x" || dir === "-x";
      const sign = dir[0] === "+" ? 1 : -1;
      // Along the side (p), and out of it (q, flipped so that it always grows outwards).
      const p1 = alongX ? g.y1 : g.x1, p2 = alongX ? g.y2 : g.x2;
      const q0 = sign * (alongX ? (sign > 0 ? g.x2 : g.x1) : sign > 0 ? g.y2 : g.y1);
      const depth = um(alongX ? g.x2 - g.x1 : g.y2 - g.y1);
      const cuts = new Set([p1, p2]);
      for (const w of wells) for (const v of alongX ? [w.y1, w.y2] : [w.x1, w.x2]) if (v > p1 && v < p2) cuts.add(v);
      const ps = [...cuts].sort((a, b) => a - b);
      for (let k = 1; k < ps.length; k++) {
        const mid = (ps[k - 1] + ps[k]) / 2;
        const spans = mergeIntervals(
          wells
            .filter((w) => (alongX ? w.y1 < mid && w.y2 > mid : w.x1 < mid && w.x2 > mid))
            .map((w): [number, number] => {
              const a = alongX ? w.x1 : w.y1, b = alongX ? w.x2 : w.y2;
              return sign > 0 ? [a, b] : [-b, -a];
            }),
        );
        // Inside: the span holding the gate side; outside: the next span out.
        const inside = spans.find(([a, b]) => a < q0 && q0 <= b);
        const next = inside ? inside[1] : spans.find(([a]) => a >= q0)?.[0];
        if (next === undefined) continue;
        const sc = um(next - q0);
        if (sc > WPE_RANGE) continue;
        wellEdge = Math.min(wellEdge, sc);
        const share = (ps[k] - ps[k - 1]) / (p2 - p1);
        const i = wpeIntegrals(sc, depth);
        fa += share * i.sca;
        fb += share * i.scb;
        fc += share * i.scc;
      }
    }
    sca += fa * ga;
    scb += fb * ga;
    scc += fc * ga;
  }
  if (area <= 0) return { sca: 0, scb: 0, scc: 0 };
  return { sca: sca / area, scb: scb / area, scc: scc / area, ...(Number.isFinite(wellEdge) ? { wellEdge } : {}) };
}

/**
 * The LOD and WPE parameters of every transistor of a flattened layout, from its extraction.
 * Gate fingers are the conducting poly that crosses active diffusion on the device's gate net.
 */
export function extractLde(layout: LayoutCell, ex: Extraction): LdeDevice[] {
  const active = layout.shapes.filter((s) => s.layer === "DIFF" && s.role !== "tap" && s.role !== "guard" && s.role !== "fill");
  const polys = layout.shapes.filter((s) => s.layer === "POLY" && s.role !== "fill");
  const wells = layout.shapes.filter((s) => s.layer === "NWELL");
  const out: LdeDevice[] = [];
  for (const d of ex.devices) {
    if (d.kind !== "nmos" && d.kind !== "pmos") continue;
    const lde = deviceLde(d, active, polys, wells, ex);
    if (lde) out.push(lde);
  }
  return out;
}

function deviceLde(d: ExtractedDevice, active: Box[], polys: (Box & { id: string })[], wells: Box[], ex: Extraction): LdeDevice | null {
  const gateNet = d.terms.gate;
  type Finger = { g: Box; od: [number, number]; vertical: boolean };
  const fingers: Finger[] = [];
  for (const p of polys) {
    if (p.x2 <= d.bbox.x1 || p.x1 >= d.bbox.x2 || p.y2 <= d.bbox.y1 || p.y1 >= d.bbox.y2) continue;
    if (gateNet && ex.netOfShape.get(p.id) && ex.netOfShape.get(p.id) !== gateNet) continue;
    for (const a of active) {
      const vertical = p.y1 <= a.y1 && p.y2 >= a.y2 && overlapLen(p.x1, p.x2, a.x1, a.x2) > 0;
      const horizontal = !vertical && p.x1 <= a.x1 && p.x2 >= a.x2 && overlapLen(p.y1, p.y2, a.y1, a.y2) > 0;
      if (!vertical && !horizontal) continue;
      const g: Box = vertical ? { x1: Math.max(p.x1, a.x1), y1: a.y1, x2: Math.min(p.x2, a.x2), y2: a.y2 } : { x1: a.x1, y1: Math.max(p.y1, a.y1), x2: a.x2, y2: Math.min(p.y2, a.y2) };
      // Inside the device's gate area: one of its own fingers (a modgen interleaves others' on the same gate net).
      const gx = (g.x1 + g.x2) / 2, gy = (g.y1 + g.y2) / 2;
      if (gx < d.bbox.x1 || gx > d.bbox.x2 || gy < d.bbox.y1 || gy > d.bbox.y2) continue;
      if (d.gates && !d.gates.some((b) => gx >= b.x1 && gx <= b.x2 && gy >= b.y1 && gy <= b.y2)) continue;
      // The unbroken diffusion along the current: every active shape across the gate's band, merged.
      const band = active
        .filter((o) => (vertical ? overlapLen(o.y1, o.y2, g.y1, g.y2) > 0 : overlapLen(o.x1, o.x2, g.x1, g.x2) > 0))
        .map((o): [number, number] => (vertical ? [o.x1, o.x2] : [o.y1, o.y2]));
      const lo = vertical ? g.x1 : g.y1, hi = vertical ? g.x2 : g.y2;
      const od = mergeIntervals(band).find(([x1, x2]) => x1 <= lo && x2 >= hi) ?? [lo, hi];
      if (!fingers.some((f) => f.g.x1 === g.x1 && f.g.y1 === g.y1 && f.g.x2 === g.x2 && f.g.y2 === g.y2)) fingers.push({ g, od, vertical });
    }
  }
  if (!fingers.length) return null;
  const vertical = fingers.filter((f) => f.vertical).length >= fingers.length / 2;
  const fs = fingers.filter((f) => f.vertical === vertical).sort((a, b) => (vertical ? a.g.x1 - b.g.x1 : a.g.y1 - b.g.y1));
  const lo = (b: Box) => (vertical ? b.x1 : b.y1), hi = (b: Box) => (vertical ? b.x2 : b.y2);
  const L = um(hi(fs[0].g) - lo(fs[0].g));
  const sas = fs.map((f) => um(lo(f.g) - f.od[0]));
  const sbs = fs.map((f) => um(f.od[1] - hi(f.g)));
  const shared = fs.every((f) => f.od[0] === fs[0].od[0] && f.od[1] === fs[0].od[1]);
  // Fingers grouped by their diffusion; alike when every group has the same fingers at the same offsets.
  const groups: Finger[][] = [];
  for (const f of fs) {
    const g = groups.find((x) => x[0].od[0] === f.od[0] && x[0].od[1] === f.od[1]);
    if (g) g.push(f);
    else groups.push([f]);
  }
  const shape = (g: Finger[]) => g.map((f) => `${lo(f.g) - f.od[0]}:${f.od[1] - hi(f.g)}`).join("|");
  const alike = groups.length > 1 && groups.every((g) => shape(g) === shape(groups[0]));
  const gaps: number[] = [];
  // Between neighbours on one diffusion: fingers in another row (a 2D modgen's) stand across, not beside.
  const across = (b: Box) => (vertical ? [b.y1, b.y2] : [b.x1, b.x2]) as [number, number];
  for (const g of groups) {
    for (let i = 1; i < g.length; i++) {
      const prev = g.slice(0, i).filter((f) => overlapLen(...across(f.g), ...across(g[i].g)) > 0).pop();
      const gap = prev ? lo(g[i].g) - hi(prev.g) : -1;
      if (gap > 0) gaps.push(um(gap));
    }
  }
  const sd = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : 0;
  const eff = (xs: number[]) => 1 / (xs.reduce((a, x) => a + 1 / (x + 0.5 * L), 0) / xs.length) - 0.5 * L;
  const saEff = eff(sas), sbEff = eff(sbs);
  // Well proximity, finger by finger (a box around all of them would count the source and
  // drain between them as gate).
  const gb: Box = fs.reduce<Box>((b, f) => ({ x1: Math.min(b.x1, f.g.x1), y1: Math.min(b.y1, f.g.y1), x2: Math.max(b.x2, f.g.x2), y2: Math.max(b.y2, f.g.y2) }), { ...fs[0].g });
  const cx = (gb.x1 + gb.x2) / 2, cy = (gb.y1 + gb.y2) / 2;
  const home = wells.some((w) => cx >= w.x1 && cx <= w.x2 && cy >= w.y1 && cy <= w.y2);
  const { sca, scb, scc, wellEdge } = wpeOfGates(fs.map((f) => f.g), wells);
  const j = junctions(fs, polys, vertical);
  const r = (v: number) => Math.round(v * 1e6) / 1e6;
  return {
    device: d.id,
    kind: d.kind as "nmos" | "pmos",
    fingers: fs.length,
    sharedDiffusion: shared,
    ...(alike ? { islands: groups.length } : {}),
    sa: r(sas[0]),
    sb: r(sbs[sbs.length - 1]),
    sd: r(sd),
    saEff: r(saEff),
    sbEff: r(sbEff),
    l: r(L),
    axis: vertical ? "x" : "y",
    ...(wellEdge !== undefined ? { wellEdge: r(wellEdge) } : {}),
    inWell: home,
    sca: r(sca),
    scb: r(scb),
    scc: r(scc),
    ad: r(j.ad),
    as: r(j.as),
    pd: r(j.pd),
    ps: r(j.ps),
  };
}

/**
 * The drawn drain and source diffusion of a device's fingers (µm², µm). Along each unbroken
 * diffusion, a region runs from a finger's gate to the diffusion's edge or to the next poly that
 * crosses it; a region that ends on another transistor's gate is shared with it, so half of it
 * counts here.
 */
function junctions(fs: { g: Box; od: [number, number] }[], polys: Box[], vertical: boolean): { ad: number; as: number; pd: number; ps: number } {
  const lo = (b: Box) => (vertical ? b.x1 : b.y1), hi = (b: Box) => (vertical ? b.x2 : b.y2);
  const across = (b: Box) => (vertical ? [b.y1, b.y2] : [b.x1, b.x2]);
  const out = { ad: 0, as: 0, pd: 0, ps: 0 };
  const strips = new Map<string, { g: Box; od: [number, number] }[]>();
  for (const f of fs) {
    const [a, b] = across(f.g);
    const k = `${f.od[0]}:${f.od[1]}:${a}:${b}`;
    strips.set(k, [...(strips.get(k) ?? []), f]);
  }
  for (const list of strips.values()) {
    const [a, b] = across(list[0].g);
    const W = um(b - a);
    const od = list[0].od;
    // Every poly crossing this diffusion: the device's own fingers and other transistors' gates.
    const gates = polys
      .filter((p) => (vertical ? p.y1 <= a && p.y2 >= b : p.x1 <= a && p.x2 >= b) && hi(p) > od[0] && lo(p) < od[1])
      .map((p): [number, number] => [Math.max(lo(p), od[0]), Math.min(hi(p), od[1])]);
    const own = list.map((f) => [lo(f.g), hi(f.g)] as [number, number]).sort((x, y) => x[0] - y[0]);
    const isOwn = (x1: number) => own.some(([o]) => o === x1);
    // Regions: before the first finger, between fingers, after the last.
    const bounds: { from: number; to: number; share: number }[] = [];
    const prevGate = (x: number) => gates.filter(([, h]) => h <= x).reduce<[number, number] | null>((m, gg) => (!m || gg[1] > m[1] ? gg : m), null);
    const nextGate = (x: number) => gates.filter(([l]) => l >= x).reduce<[number, number] | null>((m, gg) => (!m || gg[0] < m[0] ? gg : m), null);
    const first = own[0], last = own[own.length - 1];
    const before = prevGate(first[0]);
    bounds.push({ from: before ? before[1] : od[0], to: first[0], share: before && !isOwn(before[0]) ? 0.5 : 1 });
    for (let i = 1; i < own.length; i++) bounds.push({ from: own[i - 1][1], to: own[i][0], share: 1 });
    const after = nextGate(last[1]);
    bounds.push({ from: last[1], to: after ? after[0] : od[1], share: after && !isOwn(after[0]) ? 0.5 : 1 });
    bounds.forEach((r, i) => {
      const len = um(Math.max(0, r.to - r.from));
      const area = W * len * r.share, per = 2 * (W + len) * r.share;
      if (i % 2) { out.ad += area; out.pd += per; } else { out.as += area; out.ps += per; }
    });
  }
  return out;
}

/** LDE parameters a device's SPICE template passes to its model (`sa=…` written in the template). */
export function ldeParamsOf(dev: Pick<PdkDevice, "spice">): ("sa" | "sb" | "sd" | "sca" | "scb" | "scc" | "ad" | "as" | "pd" | "ps")[] {
  return (["sa", "sb", "sd", "sca", "scb", "scc", "ad", "as", "pd", "ps"] as const).filter((k) => new RegExp(`(^|\\s)${k}=`, "i").test(dev.spice));
}

/**
 * BSIM4's own multi-finger LOD average for an instance: the mean of 1/(SA + L/2 + i·(SD + L))
 * over its `nf` fingers (and the same with SB). 0 when SA is 0 (LOD off).
 */
export function bsim4InvSa(sa: number, sd: number, l: number, nf: number): number {
  if (!(sa > 0)) return 0;
  const n = Math.max(1, Math.round(nf));
  let inv = 0;
  for (let i = 0; i < n; i++) inv += 1 / (sa + 0.5 * l + i * (sd + l));
  return inv / n;
}

/** The SA to write so that BSIM4's average over `nf` fingers spaced `sd` apart is `target`. */
function solveSa(target: number, sd: number, l: number, nf: number): number {
  const min = 1e-3;
  if (target >= bsim4InvSa(min, sd, l, nf)) return min;
  let lo = min, hi = 1e6;
  for (let k = 0; k < 200 && hi - lo > 1e-9 * hi; k++) {
    const mid = Math.sqrt(lo * hi);
    if (bsim4InvSa(mid, sd, l, nf) > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * The values to write for a device: the parameters its template takes. `nf` is the finger
 * count the instance line gives the model (the layout's own count unless the device was split
 * into parallel copies). BSIM4 averages 1/(SA + L/2 + i·(SD + L)) over those fingers itself, so
 * the measured SA, SB and SD go as they are only when they describe exactly that: `nf` fingers
 * in one unbroken diffusion. Otherwise (fingers in separate diffusions, or a different count)
 * SD is 0 and SA and SB are chosen so that BSIM4's average equals the measured one over every
 * finger (for one finger that is the effective SA/SB).
 */
export function ldeValues(dev: Pick<PdkDevice, "spice">, lde: LdeDevice, nf: number = lde.fingers, copies = 1): Record<string, number> {
  const out: Record<string, number> = {};
  // One diffusion with every finger, or copies that are each one of the device's alike diffusions.
  const raw = lde.sharedDiffusion ? Math.round(nf) === lde.fingers : !!lde.islands && copies === lde.islands && Math.round(nf) * copies === lde.fingers;
  const fit = (eff: number) => Number(solveSa(1 / (eff + 0.5 * lde.l), 0, lde.l, nf).toPrecision(6));
  for (const k of ldeParamsOf(dev)) {
    // The drawn diffusion is the whole device's; an instance split into parallel copies has its share.
    const junction = k === "ad" || k === "as" || k === "pd" || k === "ps";
    const v = k === "sa" ? (raw ? lde.sa : fit(lde.saEff)) : k === "sb" ? (raw ? lde.sb : fit(lde.sbEff)) : k === "sd" ? (raw ? lde.sd : 0) : junction ? (lde[k] ?? NaN) / Math.max(1, copies) : lde[k];
    if (Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return out;
}

/** The unit suffix a template gives lengths ("u" for `L={l}u`, "" when the model takes µm as they are). */
export function lengthSuffix(dev: Pick<PdkDevice, "spice">): string {
  return /(?:^|\s)l=\{l\}([a-z]*)/i.exec(dev.spice)?.[1] ?? "";
}

/** Writes LDE values over the template's own `sa=…` tokens on one device line. */
export function applyLdeToLine(line: string, values: Record<string, number>, suffix: string): string {
  let out = line;
  for (const [k, v] of Object.entries(values)) {
    const dimensionless = k === "sca" || k === "scb" || k === "scc";
    // Areas take the square of the length unit: µm² is "p" where lengths are "u" (other units: left as the template writes them).
    const area = k === "ad" || k === "as";
    if (area && suffix !== "u" && suffix !== "") continue;
    const text = `${Number(v.toPrecision(6))}${dimensionless ? "" : area ? (suffix === "u" ? "p" : "") : suffix}`;
    out = out.replace(new RegExp(`(^|\\s)${k}=\\S+`, "i"), (_, sp: string) => `${sp}${k}=${text}`);
  }
  return out;
}

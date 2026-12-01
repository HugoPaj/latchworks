// Layout-dependent effects (LDE) of the drawn transistors, for the post-layout netlist
// (core/pex.ts): the length of diffusion (LOD, the BSIM4 stress parameters SA, SB and SD)
// measured from each gate finger to the edges of the diffusion it sits in, and the well
// proximity effect (WPE: the distance from the gates to the nearest N-well edge, and the
// BSIM4 SCA, SCB and SCC integrals of it). Values are in µm (SCA/SCB/SCC have no unit).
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
  /** Shortest distance from the gates to an N-well edge (µm); absent when no well is near. */
  wellEdge?: number;
  /** The gates sit inside an N-well (PMOS) or outside one (NMOS). */
  inWell: boolean;
  /** BSIM4 WPE integrals (SCref = 1 µm). */
  sca: number;
  scb: number;
  scc: number;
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
 * BSIM4 well proximity integrals for one straight well edge at distance `sc` (µm) facing a
 * device side `w` (µm) long, with SCref = 1 µm (the BSIM4 manual's closed forms).
 */
export function wpeIntegrals(sc: number, w: number): { sca: number; scb: number; scc: number } {
  const SCref = 1;
  const s = Math.max(sc, 1e-3), W = Math.max(w, 1e-3);
  const sca = ((SCref * SCref) / W) * (1 / s - 1 / (s + W));
  const term = (k: number, x: number) => (SCref / k) * x * Math.exp((-k * x) / SCref) + ((SCref * SCref) / (k * k)) * Math.exp((-k * x) / SCref);
  const scb = (1 / (W * SCref)) * (term(10, s) - term(10, s + W));
  const scc = (1 / (W * SCref)) * (term(20, s) - term(20, s + W));
  return { sca, scb, scc };
}

/** How far the well proximity effect is looked for (µm). */
const WPE_RANGE = 10;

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
      // Inside the device's gate area.
      const gx = (g.x1 + g.x2) / 2, gy = (g.y1 + g.y2) / 2;
      if (gx < d.bbox.x1 || gx > d.bbox.x2 || gy < d.bbox.y1 || gy > d.bbox.y2) continue;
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
  const gaps: number[] = [];
  for (let i = 1; i < fs.length; i++) if (fs[i].od[0] === fs[i - 1].od[0]) gaps.push(um(lo(fs[i].g) - hi(fs[i - 1].g)));
  const sd = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : 0;
  const eff = (xs: number[]) => 1 / (xs.reduce((a, x) => a + 1 / (x + 0.5 * L), 0) / xs.length) - 0.5 * L;
  const saEff = eff(sas), sbEff = eff(sbs);
  // Well proximity, from the box around the gates.
  const gb: Box = fs.reduce<Box>((b, f) => ({ x1: Math.min(b.x1, f.g.x1), y1: Math.min(b.y1, f.g.y1), x2: Math.max(b.x2, f.g.x2), y2: Math.max(b.y2, f.g.y2) }), { ...fs[0].g });
  const cx = (gb.x1 + gb.x2) / 2, cy = (gb.y1 + gb.y2) / 2;
  const home = wells.find((w) => cx >= w.x1 && cx <= w.x2 && cy >= w.y1 && cy <= w.y2);
  const edges: { sc: number; w: number }[] = [];
  if (home) {
    // Inside: the four edges of the well around it.
    edges.push({ sc: um(gb.x1 - home.x1), w: um(gb.y2 - gb.y1) }, { sc: um(home.x2 - gb.x2), w: um(gb.y2 - gb.y1) }, { sc: um(gb.y1 - home.y1), w: um(gb.x2 - gb.x1) }, { sc: um(home.y2 - gb.y2), w: um(gb.x2 - gb.x1) });
  } else {
    // Outside: the facing edge of each well nearby.
    for (const w of wells) {
      if (overlapLen(w.y1, w.y2, gb.y1, gb.y2) > 0) {
        if (w.x1 >= gb.x2) edges.push({ sc: um(w.x1 - gb.x2), w: um(gb.y2 - gb.y1) });
        else if (w.x2 <= gb.x1) edges.push({ sc: um(gb.x1 - w.x2), w: um(gb.y2 - gb.y1) });
      }
      if (overlapLen(w.x1, w.x2, gb.x1, gb.x2) > 0) {
        if (w.y1 >= gb.y2) edges.push({ sc: um(w.y1 - gb.y2), w: um(gb.x2 - gb.x1) });
        else if (w.y2 <= gb.y1) edges.push({ sc: um(gb.y1 - w.y2), w: um(gb.x2 - gb.x1) });
      }
    }
  }
  const near = edges.filter((e) => e.sc >= 0 && e.sc <= WPE_RANGE);
  let sca = 0, scb = 0, scc = 0;
  for (const e of near) {
    const i = wpeIntegrals(e.sc, e.w);
    sca += i.sca;
    scb += i.scb;
    scc += i.scc;
  }
  const wellEdge = near.length ? Math.min(...near.map((e) => e.sc)) : undefined;
  const r = (v: number) => Math.round(v * 1e6) / 1e6;
  return {
    device: d.id,
    kind: d.kind as "nmos" | "pmos",
    fingers: fs.length,
    sharedDiffusion: shared,
    sa: r(sas[0]),
    sb: r(sbs[sbs.length - 1]),
    sd: r(sd),
    saEff: r(saEff),
    sbEff: r(sbEff),
    l: r(L),
    axis: vertical ? "x" : "y",
    ...(wellEdge !== undefined ? { wellEdge: r(wellEdge) } : {}),
    inWell: !!home,
    sca: r(sca),
    scb: r(scb),
    scc: r(scc),
  };
}

/** LDE parameters a device's SPICE template passes to its model (`sa=…` written in the template). */
export function ldeParamsOf(dev: Pick<PdkDevice, "spice">): ("sa" | "sb" | "sd" | "sca" | "scb" | "scc")[] {
  return (["sa", "sb", "sd", "sca", "scb", "scc"] as const).filter((k) => new RegExp(`(^|\\s)${k}=`, "i").test(dev.spice));
}

/**
 * The values to write for a device: the parameters its template takes. With fingers in
 * separate diffusions the BSIM4 multi-finger formula does not hold, so the effective SA/SB
 * are written and SD is 0.
 */
export function ldeValues(dev: Pick<PdkDevice, "spice">, lde: LdeDevice): Record<string, number> {
  const out: Record<string, number> = {};
  const shared = lde.sharedDiffusion;
  for (const k of ldeParamsOf(dev)) {
    const v = k === "sa" ? (shared ? lde.sa : lde.saEff) : k === "sb" ? (shared ? lde.sb : lde.sbEff) : k === "sd" ? (shared ? lde.sd : 0) : lde[k];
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
    const text = `${Number(v.toPrecision(6))}${dimensionless ? "" : suffix}`;
    out = out.replace(new RegExp(`(^|\\s)${k}=\\S+`, "i"), (_, sp: string) => `${sp}${k}=${text}`);
  }
  return out;
}

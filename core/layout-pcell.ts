// The PCell builder the device generators share: a `Unit` (one device's shapes, its metal-2
// risers and access edge), the `Builder` that draws one (rectangles cut to the rules, contacts,
// vias, taps), and the well and substrate ties (`tieShapes`, the tie row of a long strip, the
// substrate tap of a passive). Pure; nothing here names a specific PDK.

import {
  LAYER,
  cutBox,
  cutCountProblem,
  newShapeId,
  type Box,
  type DrcRules,
  type EnclosureRule,
  type LayerName,
  type LayoutCell,
  type LayoutDevice,
  type LayoutRect,
  type LayoutRef,
} from "./layout-types.ts";
import { bboxOf, ceil5, ceilGrid, snap } from "./layout-spatial.ts";

export interface Column {
  net: string;
  pins: { device: string; pin: string }[];
  x1: number;
  x2: number;
  /** Bottom of the riser; it is extended up to the unit's access edge. */
  y1: number;
  /**
   * Devices-only wiring (`bareUnit`): the riser is gone and the column is reached on the metal-2
   * pad at its foot; this is the pad's centre (y), where its terminal, label and pin go.
   */
  at?: number;
}

export interface Unit {
  shapes: LayoutRect[];
  columns: Column[];
  devices: LayoutDevice[];
  /** The access edge: every riser ends here. */
  yMax: number;
  /** A placed sub-cell: drawn as a reference, not copied (its shapes above are for spacing only). */
  ref?: LayoutRef;
  /** A placed foundry cell: its definition; the unit's own shapes (all but the keep-out) are drawn. */
  library?: LayoutCell;
  /** The footprint placement spaces the unit by, when not its shapes' box (a dummy that stands in for a whole unit). */
  extent?: Box;
  /** One half of a modgen split about the symmetric floorplan's axis (`group`, the matched group): placed as a mirrored pair. */
  half?: { group: string; side: "left" | "right" };
}

export class Builder {
  shapes: LayoutRect[] = [];
  columns: Column[] = [];
  lam: number;
  rules: DrcRules;
  device?: string;
  constructor(rules: DrcRules, device?: string) {
    this.rules = rules;
    this.lam = rules.lambda;
    this.device = device;
  }
  r(layer: LayerName, x1: number, y1: number, x2: number, y2: number, net?: string, role?: LayoutRect["role"], device = this.device): LayoutRect {
    ({ x1, y1, x2, y2 } = cutBox(this.rules, layer, { x1, y1, x2, y2 }));
    const s: LayoutRect = { id: newShapeId(), layer, x1: Math.min(x1, x2), y1: Math.min(y1, y2), x2: Math.max(x1, x2), y2: Math.max(y1, y2), ...(net !== undefined ? { net } : {}), ...(device ? { device } : {}), ...(role ? { role } : {}) };
    this.shapes.push(s);
    return s;
  }
  /** The enclosure the rules ask of `inner` inside `outer` (the larger "end" value when there is one), at least `least`. */
  enc(inner: LayerName, outer: LayerName, least: number, only?: EnclosureRule["only"]): number {
    let v = least;
    for (const r of this.rules.minEnclosure) if (r.inner === inner && r.outer.includes(outer) && (!r.only || r.only === only) && (!r.where || r.where === outer)) v = Math.max(v, r.value, r.ends ?? 0);
    return ceilGrid(v, this.rules.grid && this.rules.grid > 0 ? this.rules.grid : 5);
  }
  /** A well or substrate tie: diffusion, its implant, a contact and a via 1, centred on (x, y). Returns the diffusion. */
  tap(x: number, y: number, implant: LayerName, net: string, role: "tap" | "guard" = "tap", via = true) {
    const lam = this.lam;
    const cut = this.rules.cutSize?.CONT ?? 2 * lam;
    const hw = 2 * lam, hh = Math.max(2 * lam, Math.ceil((cut / 2 + this.enc("CONT", "DIFF", lam, "tap")) / 10) * 10);
    const d = this.r("DIFF", x - hw, y - hh, x + hw, y + hh, net, role);
    const e = this.enc("DIFF", implant, 2 * lam, "tap");
    this.r(implant, d.x1 - e, d.y1 - e, d.x2 + e, d.y2 + e, undefined, "implant");
    this.contactPad(x, y, net);
    if (via) this.via1(x, y, net);
    return d;
  }
  /** A column of contacts (or vias) inside a box, keeping the enclosure. */
  cuts(layer: LayerName, b: Box, net?: string) {
    const c = 2 * this.lam, e = this.lam, s = layer === "CONT" ? 2 * this.lam : 3 * this.lam;
    const count = (lo: number, hi: number) => Math.max(1, Math.floor((hi - lo - 2 * e + s) / (c + s)));
    // A diode or plate of millions of contacts (a value kept with allowErrors) is refused before one is laid.
    const many = cutCountProblem(count(b.x1, b.x2), count(b.y1, b.y2));
    if (many) throw new Error(many);
    const fit = (lo: number, hi: number) => {
      const n = count(lo, hi);
      const used = n * c + (n - 1) * s;
      const start = snap(lo + (hi - lo - used) / 2);
      return Array.from({ length: n }, (_, i) => start + i * (c + s));
    };
    for (const x of fit(b.x1, b.x2)) for (const y of fit(b.y1, b.y2)) this.r(layer, x, y, x + c, y + c, net, "contact");
  }
  /** Contact + metal-1 pad centred on (x, y). Returns the pad. */
  contactPad(x: number, y: number, net?: string) {
    const lam = this.lam;
    this.r("CONT", x - lam, y - lam, x + lam, y + lam, net, "contact");
    return this.r("MET1", x - 2 * lam, y - 2 * lam, x + 2 * lam, y + 2 * lam, net, "strap");
  }
  /** Via 1 with metal 1 and metal 2 landing pads centred on (x, y). */
  via1(x: number, y: number, net?: string) {
    const lam = this.lam;
    this.r("VIA1", x - lam, y - lam, x + lam, y + lam, net, "via");
    this.r("MET1", x - 2 * lam, y - 2 * lam, x + 2 * lam, y + 2 * lam, net, "strap");
    this.r("MET2", x - 2 * lam, y - 2 * lam, x + 2 * lam, y + 2 * lam, net, "via");
  }
  column(net: string, x1: number, y1: number, pins: { device: string; pin: string }[], width = 4 * this.lam) {
    this.columns.push({ net, pins, x1, x2: x1 + width, y1 });
  }
  /** Close the unit: extend every riser to the access edge. */
  finish(devices: LayoutDevice[], extra = 4 * this.lam): Unit {
    const solid = this.shapes.filter((s) => LAYER[s.layer].kind !== "implant" && s.layer !== "NWELL");
    const yMax = bboxOf(solid).y2 + extra;
    for (const c of this.columns) this.r("MET2", c.x1, c.y1, c.x2, yMax, c.net, "riser");
    return { shapes: this.shapes, columns: this.columns, devices, yMax };
  }
}

/** Ties are added when a strip would use more than this share of the PDK's tap distance (a margin for rounding). */
export const TIE_REACH_USE = 0.8;

/**
 * A well or substrate tie centred on (x, y): diffusion, its implant (returned apart, so a
 * caller can keep other implants off it), a contact and a metal-1 pad. For layouts drawn
 * outside the device generator (the digital flow's tap cells).
 */
export function tieShapes(rules: DrcRules, x: number, y: number, implant: LayerName, net: string, device?: string): { shapes: LayoutRect[]; implant: Box } {
  const g = new Builder(rules, device);
  g.tap(x, y, implant, net, "tap", false);
  return { shapes: g.shapes, implant: bboxOf(g.shapes.filter((s) => s.layer === implant)) };
}

/**
 * A row of well or substrate ties centred on y = `yc` from x1 to x2: diffusion with its
 * implant, contacts along it at the contact pitch (each end kept the tie enclosure in), and a
 * metal-1 strap over them.
 */
export function tieRow(g: Builder, x1: number, x2: number, yc: number, implant: LayerName, net: string) {
  const lam = g.lam;
  const rules = g.rules;
  const cut = rules.cutSize?.CONT ?? 2 * lam;
  const hh = Math.max(2 * lam, Math.ceil((cut / 2 + g.enc("CONT", "DIFF", lam, "tap")) / 10) * 10);
  g.r("DIFF", x1, yc - hh, x2, yc + hh, net, "tap");
  const e = g.enc("DIFF", implant, 2 * lam, "tap");
  g.r(implant, x1 - e, yc - hh - e, x2 + e, yc + hh + e, undefined, "implant");
  const m = g.enc("CONT", "DIFF", lam, "tap");
  const pitch = Math.max(4 * lam, ceil5(cut + (rules.minSpacing.CONT ?? 2 * lam)));
  for (let x = x1 + m + cut / 2; x + cut / 2 <= x2 - m; x += pitch) {
    const c = snap(x);
    g.r("CONT", c - lam, yc - lam, c + lam, yc + lam, net, "contact");
  }
  g.r("MET1", x1, yc - 2 * lam, x2, yc + 2 * lam, net, "strap");
}

/** A tap to the substrate (for three- and four-terminal passives and bipolars). */
export function substrateTap(g: Builder, x: number, y: number, net: string, device: string, pin: string) {
  const lam = g.lam;
  g.tap(x + 2 * lam, y + 2 * lam, "PIMP", net);
  g.column(net, x, y, [{ device, pin }]);
}

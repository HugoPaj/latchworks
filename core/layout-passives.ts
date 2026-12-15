// PCells of the passives and bipolars drawn from rules: poly resistors, metal-plate and
// foundry-style MIM capacitors, diffusion and junction diodes, and a generic bipolar.
// Each returns a `Unit` for the placer in layout-generate.ts. Pure; names no PDK.

import type { PdkDevice, PdkDeviceLayout, PinRole } from "./pdk.ts";
import { cutCountProblem, newShapeId, pinOfRole, type DrcRules, type LayerName, type LayoutRect } from "./layout-types.ts";
import { bboxOf, ceil5, ceilGrid, grow, snap, snapGrid } from "./layout-spatial.ts";
import { Builder, substrateTap, tieRow, type Unit } from "./layout-pcell.ts";
import { pushViaStack } from "./layout-via-stack.ts";
import { guardRingWidth, ringOf } from "./layout-mos.ts";

/**
 * A poly head's contacts: a row of them across the head (the foundry PCells' convention), at the
 * contact pitch, `enc` in from the head's sides (`lo`, `hi` across it), centred; one contact at
 * `centre` when no more fit. `along` is the head's other coordinate (where the row stands);
 * `vertical`: the row runs along y. Metal 1 covers them as the single contact's pad would, one
 * strap over the whole row, so the head reaches its via 1 through every contact in parallel.
 * The via 1 at `centre` stands on the strap when there is one, else on its own pad.
 */
function headContacts(g: Builder, along: number, lo: number, hi: number, centre: number, vertical: boolean, net: string): void {
  const rules = g.rules, lam = g.lam;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const cut = rules.cutSize?.CONT ?? 2 * lam;
  const pitch = ceilGrid(cut + (rules.minSpacing.CONT ?? 2 * lam), grid);
  const e = g.enc("CONT", "POLY", 0);
  // The lowest and highest centre a contact may have, on the grid that keeps its edges on it.
  const first = ceilGrid(lo + e + cut / 2, grid), last = Math.floor((hi - e - cut / 2) / grid) * grid;
  const n = last >= first ? Math.floor((last - first) / pitch) + 1 : 1;
  const [vx, vy] = vertical ? [along, centre] : [centre, along];
  if (n < 2) {
    g.contactPad(vx, vy, net);
    g.via1(vx, vy, net);
    return;
  }
  const at = first + Math.floor((last - first - (n - 1) * pitch) / 2 / grid) * grid;
  for (let i = 0; i < n; i++) {
    const c = at + i * pitch;
    if (vertical) g.r("CONT", along - lam, c - lam, along + lam, c + lam, net, "contact");
    else g.r("CONT", c - lam, along - lam, c + lam, along + lam, net, "contact");
  }
  const a1 = Math.min(at, centre) - 2 * lam, a2 = Math.max(at + (n - 1) * pitch, centre) + 2 * lam;
  if (vertical) g.r("MET1", along - 2 * lam, a1, along + 2 * lam, a2, net, "strap");
  else g.r("MET1", a1, along - 2 * lam, a2, along + 2 * lam, net, "strap");
  // The via 1 on the strap (it covers the via's own pad): its cut and the metal-2 landing.
  g.r("VIA1", vx - lam, vy - lam, vx + lam, vy + lam, net, "via");
  g.r("MET2", vx - 2 * lam, vy - 2 * lam, vx + 2 * lam, vy + 2 * lam, net, "via");
}

export function resistorUnit(rules: DrcRules, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>, contactGap = 0, tieGap = 0): Unit {
  const g = new Builder(rules, id);
  const lam = rules.lambda;
  const plus = pinOfRole(dev, "plus")!, minus = pinOfRole(dev, "minus")!, sub = pinOfRole(dev, "substrate");
  // The head holds a contact 2 lambda in from its outer edge; it is widened so the contact keeps `contactGap` from the body.
  const cut = rules.cutSize?.CONT ?? 2 * lam;
  const hh = Math.max(wNm, 4 * lam), hw = Math.max(4 * lam, Math.ceil((2 * lam + cut / 2 + contactGap) / lam) * lam);
  const by1 = snap((hh - wNm) / 2), by2 = by1 + wNm;
  g.r("POLY", 0, 0, hw, hh, nets[plus], "head");
  g.r("POLY", hw, by1, hw + lNm, by2, undefined, "body");
  g.r("POLY", hw + lNm, 0, 2 * hw + lNm, hh, nets[minus], "head");
  g.r("RES", hw, by1, hw + lNm, by2, undefined, "marker");
  // Contacts sit 2 lambda in from the outer edge of each head, a row of them across it.
  for (const [x0, net, pin] of [[0, nets[plus], plus], [hw + lNm + hw - 4 * lam, nets[minus], minus]] as const) {
    headContacts(g, x0 + 2 * lam, 0, hh, snap(hh / 2), true, net);
    g.column(net, x0, snap(hh / 2) - 2 * lam, [{ device: id, pin }]);
  }
  if (sub) substrateTap(g, 2 * hw + lNm + Math.max(6 * lam, ceil5(tieGap)), snap(hh / 2) - 2 * lam, nets[sub], id, sub);
  const u = g.finish([]);
  u.devices = [{ id, kind: "resistor", device: dev.id, w: wNm / 1000, l: lNm / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

/**
 * A poly resistor with the foundry's slot-contact heads (`layout.devices.<id>.contactSlot`): the
 * body along x, each head the body's width and one slot (plus its enclosure) long, the slots
 * running from the body's end outward. Metal 1 covers each head and reaches `enclosure` over the
 * body; a grid of vias 1 on it carries the head up to metal 2, where the riser starts.
 * `upright` turns the body along y (a long one, so segments in series stand side by side): the
 * plus head at the bottom, its riser beside the body on metal 2.
 */
export function slotResistorUnit(rules: DrcRules, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>, rec: NonNullable<PdkDeviceLayout["contactSlot"]>, tieGap = 0, upright = false): Unit {
  const g = new Builder(rules, id);
  const lam = rules.lambda;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const plus = pinOfRole(dev, "plus")!, minus = pinOfRole(dev, "minus")!, sub = pinOfRole(dev, "substrate");
  const C = rec.layer as LayerName;
  const enc = ceilGrid(rec.enclosure, grid);
  const w = ceilGrid(Math.max(wNm, rec.width + 2 * enc), grid), L = ceilGrid(lNm, grid);
  const hl = rec.length + enc;
  // Slots across the head: as many as fit `enclosure` in from each side, centred.
  const n = Math.max(1, Math.floor((w - 2 * enc + rec.spacing) / (rec.width + rec.spacing)));
  const used = n * rec.width + (n - 1) * rec.spacing;
  const y0 = snapGrid((w - used) / 2, grid);
  const ys = Array.from({ length: n }, (_, i) => y0 + i * (rec.width + rec.spacing));
  g.r("POLY", 0, 0, hl, w, nets[plus], "head");
  g.r("POLY", hl, 0, hl + L, w, undefined, "body");
  g.r("POLY", hl + L, 0, 2 * hl + L, w, nets[minus], "head");
  g.r("RES", hl, 0, hl + L, w, undefined, "marker");
  const v1 = rules.cutSize?.VIA1 ?? 2 * lam;
  const v1Pitch = ceilGrid(v1 + (rules.minSpacing.VIA1 ?? 2 * lam), grid);
  const m2End = g.enc("VIA1", "MET2", lam);
  const fit = (lo: number, hi: number, e: number) => {
    const k = Math.max(1, Math.floor((hi - lo - 2 * e - v1) / v1Pitch) + 1);
    const start = snapGrid((lo + hi - (k - 1) * v1Pitch - v1) / 2, grid);
    return Array.from({ length: k }, (_, i) => start + i * v1Pitch);
  };
  const heads: { net: string; pin: string; strap: LayoutRect }[] = [];
  for (const [x1, x2, net, pin] of [[0, hl, nets[plus], plus], [hl + L, 2 * hl + L, nets[minus], minus]] as const) {
    // Slot cuts are pushed as drawn: the builder would cut them to the square contact size.
    const sx = x1 === 0 ? hl - rec.length : hl + L;
    for (const y of ys) g.shapes.push({ id: newShapeId(), layer: C, x1: sx, y1: y, x2: sx + rec.length, y2: y + rec.width, net, device: id, role: "contact" });
    g.r("MET1", x1 === 0 ? 0 : x1 - enc, 0, x1 === 0 ? x2 + enc : x2, w, net, "strap");
    const vx = fit(x1, x2, m2End), vy = fit(0, w, m2End);
    for (const x of vx) for (const y of vy) g.r("VIA1", x, y, x + v1, y + v1, net, "via");
    heads.push({ net, pin, strap: g.r("MET2", vx[0] - m2End, vy[0] - m2End, vx[vx.length - 1] + v1 + m2End, vy[vy.length - 1] + v1 + m2End, net, "via") });
  }
  const colAt = (b: LayoutRect) => snapGrid((b.x1 + b.x2) / 2 - 2 * lam, grid);
  if (!upright) {
    for (const h of heads) g.column(h.net, colAt(h.strap), h.strap.y1, [{ device: id, pin: h.pin }]);
    if (sub) substrateTap(g, 2 * hl + L + Math.max(6 * lam, ceil5(tieGap)), snap(w / 2) - 2 * lam, nets[sub], id, sub);
  } else {
    // Everything drawn so far, turned about the diagonal (x <-> y): the body runs up.
    for (const sh of g.shapes) [sh.x1, sh.y1, sh.x2, sh.y2] = [sh.y1, sh.x1, sh.y2, sh.x2];
    const [bot, top] = heads;
    g.column(top.net, colAt(top.strap), top.strap.y1, [{ device: id, pin: top.pin }]);
    // The bottom head's riser runs up beside the body, a metal-2 spacing clear of the top head's strap.
    const cx = ceilGrid(Math.max(w, top.strap.x2) + Math.max(3 * lam, rules.minSpacing.MET2 ?? 0), grid);
    g.r("MET2", bot.strap.x1, bot.strap.y1, cx + 4 * lam, bot.strap.y2, bot.net, "via");
    g.column(bot.net, cx, bot.strap.y1, [{ device: id, pin: bot.pin }]);
    if (sub) substrateTap(g, cx + 4 * lam + Math.max(6 * lam, ceil5(tieGap)), bot.strap.y1, nets[sub], id, sub);
  }
  const u = g.finish([]);
  u.devices = [{ id, kind: "resistor", device: dev.id, w: w / 1000, l: L / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

/**
 * A diffusion resistor (`layout.devices.<id>.diffusionBody`): a diffusion body inside the
 * resistor marker, a diffusion head on each end holding a row of contacts `contactGap` from the
 * body, all in the record's implant. On the substrate a substrate tie sits beside it; with
 * `well` an N-well covers it and a well tie in it carries the substrate pin.
 */
export function diffResistorUnit(rules: DrcRules, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>, rec: NonNullable<PdkDeviceLayout["diffusionBody"]>, contactGap = 0, tieGap = 0): Unit {
  const g = new Builder(rules, id);
  const lam = rules.lambda;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const plus = pinOfRole(dev, "plus")!, minus = pinOfRole(dev, "minus")!, sub = pinOfRole(dev, "substrate");
  const imp = rec.implant as LayerName;
  const cut = rules.cutSize?.CONT ?? 2 * lam;
  const ce = g.enc("CONT", "DIFF", lam);
  const w = ceilGrid(Math.max(wNm, cut + 2 * ce, rules.minWidth.DIFF ?? 0), grid), L = ceilGrid(lNm, grid);
  // The head: its contacts `contactGap` from the body, its end `ce` past them.
  const gap = ceilGrid(Math.max(contactGap, ce), grid);
  const hl = gap + cut + ce;
  g.r("DIFF", 0, 0, hl, w, nets[plus], "head");
  g.r("DIFF", hl, 0, hl + L, w, undefined, "body");
  g.r("DIFF", hl + L, 0, 2 * hl + L, w, nets[minus], "head");
  g.r("RES", hl, 0, hl + L, w, undefined, "marker");
  const ie = g.enc("DIFF", imp, 2 * lam);
  g.r(imp, -ie, -ie, 2 * hl + L + ie, w + ie, undefined, "implant");
  const pitch = ceilGrid(cut + (rules.minSpacing.CONT ?? 2 * lam), grid);
  const n = Math.max(1, Math.floor((w - 2 * ce - cut) / pitch) + 1);
  const y0 = snapGrid((w - (n - 1) * pitch - cut) / 2, grid);
  const m1e = g.enc("CONT", "MET1", 0);
  const m1s = ceilGrid(Math.max(rules.minEnclosure.find((r) => r.inner === "CONT" && r.outer.includes("MET1"))?.value ?? 0, ((rules.minWidth.MET1 ?? 0) - cut) / 2), grid);
  for (const [x, net, pin] of [[ce, nets[plus], plus], [hl + L + gap, nets[minus], minus]] as const) {
    for (let i = 0; i < n; i++) g.r("CONT", x, y0 + i * pitch, x + cut, y0 + i * pitch + cut, net, "contact");
    // Metal 1 along the row of contacts (its ends `m1e` past them), a via 1 at its middle.
    const cxm = snapGrid(x + cut / 2, grid), cym = snapGrid(w / 2, grid);
    g.r("MET1", x - m1s, y0 - m1e, x + cut + m1s, y0 + (n - 1) * pitch + cut + m1e, net, "strap");
    g.via1(cxm, cym, net);
    g.column(net, cxm - 2 * lam, cym - 2 * lam, [{ device: id, pin }]);
  }
  // The substrate (or well) pin: a row of ties along the whole resistor, below it, so no part of
  // the diffusion is farther from a tie than the row is (the latch-up rules).
  if (sub) {
    const tImp: LayerName = rec.well ? (imp === "PIMP" ? "NIMP" : "PIMP") : "PIMP";
    const te = g.enc("DIFF", tImp, 2 * lam, "tap");
    const tgap = ceil5(Math.max(rules.minSpacing.DIFF ?? 3 * lam, ie + te, 4 * lam, tieGap));
    const hh = Math.max(2 * lam, Math.ceil((cut / 2 + g.enc("CONT", "DIFF", lam, "tap")) / 10) * 10);
    const yc = snapGrid(-tgap - hh, grid);
    tieRow(g, 0, 2 * hl + L, yc, tImp, nets[sub]);
    const mx = snapGrid(hl + L / 2, grid);
    g.via1(mx, yc, nets[sub]);
    g.column(nets[sub], mx - 2 * lam, yc - 2 * lam, [{ device: id, pin: sub }]);
    if (rec.well) {
      const diff = bboxOf(g.shapes.filter((s) => s.layer === "DIFF"));
      const wb = grow(diff, Math.max(g.enc("DIFF", "NWELL", 5 * lam, "pmos"), g.enc("DIFF", "NWELL", 0, "tap"), ceil5(rules.deviceWell?.[dev.id] ?? 0)));
      g.r("NWELL", wb.x1, wb.y1, wb.x2, wb.y2, nets[sub], "well");
    }
  }
  const u = g.finish([]);
  u.devices = [{ id, kind: "resistor", device: dev.id, w: w / 1000, l: L / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

/**
 * An N-well resistor (`diffusionBody` with `layer: "NWELL"`): the well is the body inside the
 * resistor marker, each end a piece of the same well holding a well tie (the record's implant)
 * that carries the pin, and a row of substrate ties below it carries the substrate pin.
 */
export function wellResistorUnit(rules: DrcRules, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>, rec: NonNullable<PdkDeviceLayout["diffusionBody"]>, tieGap = 0): Unit {
  const g = new Builder(rules, id);
  const lam = rules.lambda;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const plus = pinOfRole(dev, "plus")!, minus = pinOfRole(dev, "minus")!, sub = pinOfRole(dev, "substrate");
  const imp = rec.implant as LayerName;
  const cut = rules.cutSize?.CONT ?? 2 * lam;
  const hh = Math.max(2 * lam, Math.ceil((cut / 2 + g.enc("CONT", "DIFF", lam, "tap")) / 10) * 10);
  const we = Math.max(g.enc("DIFF", "NWELL", 2 * lam, "tap"), g.enc("DIFF", imp, 2 * lam, "tap"));
  const W = ceilGrid(Math.max(wNm, rules.minWidth.NWELL ?? 0, 2 * hh + 2 * we), grid), L = ceilGrid(lNm, grid);
  const hl = ceilGrid(4 * lam + 2 * we, grid);
  g.r("NWELL", 0, 0, hl, W, nets[plus], "well");
  g.r("NWELL", hl, 0, hl + L, W, undefined, "body");
  g.r("NWELL", hl + L, 0, 2 * hl + L, W, nets[minus], "well");
  g.r("RES", hl, 0, hl + L, W, undefined, "marker");
  const yc = snapGrid(W / 2, grid);
  for (const [x, net, pin] of [[snapGrid(hl / 2, grid), nets[plus], plus], [snapGrid(hl + L + hl / 2, grid), nets[minus], minus]] as const) {
    g.tap(x, yc, imp, net);
    g.column(net, x - 2 * lam, yc - 2 * lam, [{ device: id, pin }]);
  }
  if (sub) {
    const te = g.enc("DIFF", "PIMP", 2 * lam, "tap");
    const tgap = ceil5(Math.max(rules.minSpacing.NWELL ?? 0, te, 4 * lam, tieGap));
    const ty = snapGrid(-tgap - hh, grid);
    tieRow(g, 0, 2 * hl + L, ty, "PIMP", nets[sub]);
    const mx = snapGrid(hl + L / 2, grid);
    g.via1(mx, ty, nets[sub]);
    g.column(nets[sub], mx - 2 * lam, ty - 2 * lam, [{ device: id, pin: sub }]);
  }
  const u = g.finish([]);
  u.devices = [{ id, kind: "resistor", device: dev.id, w: W / 1000, l: L / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

/**
 * A folded (serpentine) poly resistor: `legs` vertical legs of the body, side by side, joined
 * end to end by poly bends, a head with its contact on each free end. The legs carry the
 * resistor marker; extraction joins legs of one device in series again (one resistor of the
 * total length). The body's total length is the legs' sum, rounded up to the grid.
 */
export function serpentineResistorUnit(rules: DrcRules, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>, legs: number, contactGap = 0, tieGap = 0): Unit {
  const g = new Builder(rules, id);
  const lam = rules.lambda;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const plus = pinOfRole(dev, "plus")!, minus = pinOfRole(dev, "minus")!, sub = pinOfRole(dev, "substrate");
  const k = Math.max(2, Math.round(legs));
  const cut = rules.cutSize?.CONT ?? 2 * lam;
  const w = wNm;
  const leg = Math.max(ceilGrid(lNm / k, grid), 2 * lam);
  // Heads as in resistorUnit, turned to sit on a leg's end: across the leg hh, along it hw.
  const hh = Math.max(w, 4 * lam), hw = Math.max(4 * lam, Math.ceil((2 * lam + cut / 2 + contactGap) / lam) * lam);
  const over = ceilGrid((hh - w) / 2, grid);
  const bw = ceilGrid(Math.max(w, rules.minWidth.POLY ?? 2 * lam), grid);
  const pitch = ceilGrid(w + over + Math.max(rules.minSpacing.POLY ?? 3 * lam, 3 * lam), grid);
  const xs = Array.from({ length: k }, (_, i) => i * pitch);
  for (const x of xs) {
    g.r("POLY", x, 0, x + w, leg, undefined, "body");
    g.r("RES", x, 0, x + w, leg, undefined, "marker");
  }
  // Bends: legs 0-1 at the top, 1-2 at the bottom, and so on.
  for (let i = 0; i + 1 < k; i++) {
    const topBend = i % 2 === 0;
    g.r("POLY", xs[i], topBend ? leg : -bw, xs[i + 1] + w, topBend ? leg + bw : 0, undefined, "bar");
  }
  const lastTop = k % 2 === 1;
  const heads: [number, boolean, string, string][] = [[xs[0], false, nets[plus], plus], [xs[k - 1], lastTop, nets[minus], minus]];
  for (const [x, top, net, pin] of heads) {
    const cxm = snap(x + w / 2);
    const y1 = top ? leg : -hw, y2 = top ? leg + hw : 0;
    g.r("POLY", x - over, y1, x + w + over, y2, net, "head");
    const cy = top ? y2 - 2 * lam : y1 + 2 * lam;
    headContacts(g, cy, x - over, x + w + over, cxm, false, net);
    g.column(net, cxm - 2 * lam, cy - 2 * lam, [{ device: id, pin }]);
  }
  if (sub) substrateTap(g, xs[k - 1] + w + over + Math.max(6 * lam, ceil5(tieGap)), snap(leg / 2) - 2 * lam, nets[sub], id, sub);
  const u = g.finish([]);
  u.devices = [{ id, kind: "resistor", device: dev.id, w: w / 1000, l: (k * leg) / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes), folds: k }];
  return u;
}

export function capacitorUnit(rules: DrcRules, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>): Unit {
  const g = new Builder(rules, id);
  const lam = rules.lambda;
  const plus = pinOfRole(dev, "plus")!, minus = pinOfRole(dev, "minus")!, sub = pinOfRole(dev, "substrate");
  const W = Math.max(wNm, 4 * lam), H = Math.max(lNm, 4 * lam);
  // bottom plate (minus) on metal 2, MIM, top plate (plus) on metal 3
  g.r("MET2", 0, 0, W + 4 * lam, H + 4 * lam, nets[minus], "plate");
  g.r("MIM", 2 * lam, 2 * lam, 2 * lam + W, 2 * lam + H, undefined, "marker");
  g.r("MET3", 2 * lam, 2 * lam, 2 * lam + W, 2 * lam + H, nets[plus], "plate");
  const ty = snap(2 * lam + H / 2);
  const px = W + 12 * lam;
  g.r("MET3", 2 * lam + W - 4 * lam, ty - 2 * lam, px + 4 * lam, ty + 2 * lam, nets[plus], "route");
  g.r("VIA2", px + lam, ty - lam, px + 3 * lam, ty + lam, nets[plus], "via");
  g.r("MET2", px, ty - 2 * lam, px + 4 * lam, ty + 2 * lam, nets[plus], "via");
  g.column(nets[minus], 0, H, [{ device: id, pin: minus }]);
  g.column(nets[plus], px, ty - 2 * lam, [{ device: id, pin: plus }]);
  if (sub) substrateTap(g, px + 10 * lam, 0, nets[sub], id, sub);
  const u = g.finish([]);
  u.devices = [{ id, kind: "capacitor", device: dev.id, w: W / 1000, l: H / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

/**
 * A MIM capacitor as the foundry draws it (`layout.devices.<id>.mim`): the top plate (`MIM`)
 * on the bottom plate, an array of cuts on the top plate up to the metal above, that metal
 * carried past the bottom plate (by `clearance`) and taken down to metal 2, and the bottom
 * plate taken down to metal 2 from its own edge.
 */
/** The gap between the top plate and a cut of the bottom plate's way down. */
const ve0 = (rec: NonNullable<PdkDeviceLayout["mim"]>, grid: number) => ceilGrid(Math.max(rec.viaEnclosure, rec.bottomEnclosure), grid);

export function mimUnit(rules: DrcRules, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>, rec: NonNullable<PdkDeviceLayout["mim"]>): Unit {
  const g = new Builder(rules, id);
  const lam = rules.lambda;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const plus = pinOfRole(dev, "plus")!, minus = pinOfRole(dev, "minus")!;
  const B = rec.bottom as LayerName, T = rec.top as LayerName, V = rec.via as LayerName;
  const side = ceilGrid(Math.max(rec.minSide ?? 0, rules.minWidth.MIM ?? 0), grid);
  const W = ceilGrid(Math.max(wNm, side), grid), H = ceilGrid(Math.max(lNm, side), grid);
  g.r("MIM", 0, 0, W, H, undefined, "body");
  const be = ceilGrid(rec.bottomEnclosure, grid);
  // The bottom plate reaches out on the left for its own way down, clear of the top plate.
  const probe: LayoutRect[] = [];
  pushViaStack(probe, 0, 0, T, "MET2", "", rules, grid);
  const bh = Math.max(0, ...probe.filter((s) => s.layer !== T).map((s) => s.x2));
  const bx = -ceilGrid(be + ve0(rec, grid) + bh, grid);
  const bottom = g.r(B, bx - bh, -be, W + be, H + be, nets[minus], "plate");
  // Cuts on the top plate, kept `viaEnclosure` inside its edge.
  const cut = rules.cutSize?.[V] ?? rules.minWidth[V] ?? 2 * lam;
  const pitch = ceilGrid(rec.viaPitch ?? cut + (rules.minSpacing[V] ?? 2 * lam), grid);
  const ve = ceilGrid(rec.viaEnclosure, grid);
  const fit = (span: number) => {
    const n = Math.max(1, Math.floor((span - 2 * ve - cut) / pitch) + 1);
    const start = snapGrid((span - (n - 1) * pitch - cut) / 2, grid);
    return Array.from({ length: n }, (_, i) => start + i * pitch);
  };
  // A plate of millions of cuts (a value kept with allowErrors) is refused before one is laid.
  const cutsAlong = (span: number) => Math.max(1, Math.floor((span - 2 * ve - cut) / pitch) + 1);
  const many = cutCountProblem(cutsAlong(W), cutsAlong(H));
  if (many) throw new Error(many);
  const xs = fit(W), ys = fit(H);
  for (const x of xs) for (const y of ys) g.r(V, x, y, x + cut, y + cut, nets[plus], "via");
  const te = g.enc(V, T, 0);
  const cuts = { x1: xs[0], y1: ys[0], x2: xs[xs.length - 1] + cut, y2: ys[ys.length - 1] + cut };
  const top = g.r(T, cuts.x1 - te, cuts.y1 - te, cuts.x2 + te, cuts.y2 + te, nets[plus], "plate");
  // The top plate's way down: a strap on `T` past the bottom plate, then a via stack to metal 2.
  const stack = (x: number, y: number, from: LayerName, net: string) => {
    const added: LayoutRect[] = [];
    pushViaStack(added, x, y, from, "MET2", net, rules, grid);
    for (const s of added) g.shapes.push({ ...s, device: id });
    return added;
  };
  const reach = Math.max(0, ...probe.filter((s) => s.layer === B).map((s) => s.x2));
  const half = Math.max(0, ...probe.map((s) => s.x2));
  const sx = ceilGrid(bottom.x2 + ceilGrid(rec.clearance, grid) + reach, grid), sy = snapGrid(H / 2, grid);
  const tw = Math.max(top.y2 - top.y1 >= 2 * half ? 2 * half : top.y2 - top.y1, rules.minWidth[T] ?? 0);
  g.r(T, top.x2 - tw, sy - snapGrid(tw / 2, grid), sx + half, sy - snapGrid(tw / 2, grid) + ceilGrid(tw, grid), nets[plus], "route");
  stack(sx, sy, T, nets[plus]);
  g.column(nets[plus], sx - 2 * lam, sy - 2 * lam, [{ device: id, pin: plus }]);
  // The bottom plate's way down, from its tab on the left.
  stack(bx, sy, B, nets[minus]);
  g.column(nets[minus], bx - 2 * lam, sy - 2 * lam, [{ device: id, pin: minus }]);
  // The access edge keeps the device's clearance above the plates: the channel's tracks and
  // bridges on the bottom plate's metal stay that far from it (a foundry rule on unrelated metal).
  const u = g.finish([], Math.max(4 * lam, ceilGrid(rec.clearance, grid)));
  u.devices = [{ id, kind: "capacitor", device: dev.id, w: W / 1000, l: H / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

/**
 * A MOS varactor (`layout.devices.<id>.mosVaractor`): a vertical gate (the plus pin) l long
 * across a w tall n+ diffusion drawn as a tie of the device's own N-well (the minus pin). A
 * column of contacts on each side of the gate, `contactGap` from it, each under a metal-1
 * strip; both strips are joined on metal 2 over the gate. The gate is contacted on a poly head
 * above the diffusion. The N-well holds the diffusion with the well rule and all of the poly
 * with `wellPastPoly`; a substrate tie beside it carries the substrate pin.
 */
export function mosVaractorUnit(rules: DrcRules, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>, rec: NonNullable<PdkDeviceLayout["mosVaractor"]>): Unit {
  const g = new Builder(rules, id);
  const lam = rules.lambda;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const plus = pinOfRole(dev, "plus")!, minus = pinOfRole(dev, "minus")!, sub = pinOfRole(dev, "substrate");
  const gNet = nets[plus], nNet = nets[minus];
  const cut = rules.cutSize?.CONT ?? 2 * lam;
  const ce = g.enc("CONT", "DIFF", lam, "tap");
  const W = ceilGrid(Math.max(wNm, cut + 2 * ce), grid), L = ceilGrid(lNm, grid);
  const gap = ceilGrid(Math.max(rec.contactGap, lam), grid);
  const ext = gap + cut + ce;
  const X = 2 * ext + L;
  g.r("DIFF", 0, 0, X, W, nNet, "tap");
  const ie = g.enc("DIFF", "NIMP", 0, "tap");
  g.r("NIMP", -ie, -ie, X + ie, W + ie, undefined, "implant");
  // The contacts beside the gate, each column under a metal-1 strip with a via 1 at its middle.
  const pitch = ceilGrid(cut + (rules.minSpacing.CONT ?? 2 * lam), grid);
  const n = Math.max(1, Math.floor((W - 2 * ce - cut) / pitch) + 1);
  const y0 = snapGrid((W - (n - 1) * pitch - cut) / 2, grid);
  const m1e = g.enc("CONT", "MET1", 0);
  const m1s = ceilGrid(Math.max(0, ((rules.minWidth.MET1 ?? 0) - cut) / 2), grid);
  const cym = snapGrid(W / 2, grid);
  const vxs: number[] = [];
  for (const x of [ce, ext + L + gap]) {
    for (let i = 0; i < n; i++) g.r("CONT", x, y0 + i * pitch, x + cut, y0 + i * pitch + cut, nNet, "contact");
    g.r("MET1", x - m1s, y0 - m1e, x + cut + m1s, y0 + (n - 1) * pitch + cut + m1e, nNet, "strap");
    const cx = snapGrid(x + cut / 2, grid);
    g.via1(cx, cym, nNet);
    vxs.push(cx);
  }
  // The gate: poly from below the diffusion up to a contacted head above it, the head's
  // contact kept clear of the diffusion and its metal-1 pad clear of the strips.
  const gx = snapGrid(X / 2, grid);
  const endcap = ceilGrid(Math.max(2 * lam, rules.minWidth.POLY ?? 0), grid);
  const polyToDiff = Math.max(0, ...(rules.layerSpacing ?? []).filter((r) => r.a === "CONT" && r.aOn === "POLY" && r.b === "DIFF").map((r) => r.value));
  const stripTop = y0 + (n - 1) * pitch + cut + m1e;
  const hy = ceilGrid(Math.max(W + polyToDiff + cut / 2, stripTop + (rules.minSpacing.MET1 ?? 2 * lam) + 2 * lam, W + 2 * lam + (rules.minSpacing.POLY ?? 0) / 2), grid);
  const hh = Math.max(2 * lam, ceilGrid(cut / 2 + g.enc("CONT", "POLY", 0), grid));
  g.r("POLY", ext, -endcap, ext + L, hy, gNet, "gate");
  g.r("POLY", Math.min(ext, gx - hh), hy - hh, Math.max(ext + L, gx + hh), hy + hh, gNet, "head");
  g.contactPad(gx, hy, gNet);
  g.via1(gx, hy, gNet);
  g.column(gNet, gx - 2 * lam, hy - 2 * lam, [{ device: id, pin: plus }]);
  // The minus pin's riser: on the left, clear of the gate's.
  const m2s = rules.minSpacing.MET2 ?? 3 * lam;
  const rx = Math.min(vxs[0] - 2 * lam, snapGrid(gx - 2 * lam - m2s - 4 * lam, grid));
  g.r("MET2", rx, cym - 2 * lam, vxs[1] + 2 * lam, cym + 2 * lam, nNet, "strap");
  g.column(nNet, rx, cym - 2 * lam, [{ device: id, pin: minus }]);
  // The N-well: the well rule around the diffusion, `wellPastPoly` around every piece of poly.
  const diff = { x1: 0, y1: 0, x2: X, y2: W };
  const de = Math.max(g.enc("DIFF", "NWELL", 0, "pmos"), g.enc("DIFF", "NWELL", 0, "tap"), ceil5(rules.deviceWell?.[dev.id] ?? 0));
  const polys = bboxOf(g.shapes.filter((s) => s.layer === "POLY"));
  const pe = ceilGrid(rec.wellPastPoly, grid);
  const wb = bboxOf([grow(diff, de), grow(polys, pe)]);
  const wellMin = rules.minWidth.NWELL ?? 0;
  const well = { ...wb, x2: Math.max(wb.x2, wb.x1 + wellMin), y2: Math.max(wb.y2, wb.y1 + wellMin) };
  g.r("NWELL", well.x1, well.y1, well.x2, well.y2, nNet, "well");
  if (sub) {
    // The substrate tie: its implant clear of the varactor's, its diffusion clear of the well.
    const te = g.enc("DIFF", "PIMP", 2 * lam, "tap");
    const nimpX2 = X + ie;
    const tx = ceilGrid(Math.max(nimpX2 + (rules.minSpacing.NIMP ?? 0) + te + 2 * lam, well.x2 + Math.max(rec.tieGap ?? 0, 2 * lam) + 2 * lam), grid);
    g.tap(tx, cym, "PIMP", nets[sub]);
    g.column(nets[sub], tx - 2 * lam, cym - 2 * lam, [{ device: id, pin: sub }]);
  }
  const u = g.finish([]);
  u.devices = [{ id, kind: "capacitor", device: dev.id, w: W / 1000, l: L / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

/**
 * A differential MOS varactor (`layout.devices.<id>.varactorPair`) as two interleaved poly combs
 * of `nx` fingers each, l wide, on one n+ diffusion drawn as a tie of the device's N-well (the
 * bulk pin): the plus fingers rise from a contacted poly bar below the diffusion, the minus
 * fingers hang from one above it, so each plate is one piece of poly (the foundry's deck takes
 * exactly three terminal shapes per varactor). The varactor's core (the buried layer the package
 * writes around the well) ends `coreInset` inside the diffusion at top and bottom; each finger
 * crosses that edge and runs w into the core, ending a band short of the other edge, where the
 * diffusion between the fingers joins up and holds well contacts. The well contacts also stand
 * in a column on each side, joined on metal 2.
 */
export function pairVaractorUnit(rules: DrcRules, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>, rec: NonNullable<PdkDeviceLayout["varactorPair"]>): Unit {
  const g = new Builder(rules, id);
  const nx = Math.max(1, Math.round(p.nx ?? 1));
  const lam = rules.lambda;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const plus = pinOfRole(dev, "plus")!, minus = pinOfRole(dev, "minus")!, bulk = pinOfRole(dev, "bulk")!, sub = pinOfRole(dev, "substrate");
  const g1 = nets[plus], g2 = nets[minus], wn = nets[bulk];
  const cut = rules.cutSize?.CONT ?? 2 * lam;
  const cs = rules.minSpacing.CONT ?? 2 * lam;
  const ce = g.enc("CONT", "DIFF", lam, "tap");
  const pe = g.enc("CONT", "POLY", 0);
  const W = ceilGrid(wNm, grid), L = ceilGrid(Math.max(lNm, cut + 2 * pe), grid);
  const S = ceilGrid(rec.fingerSpacing, grid), E = ceilGrid(rec.endGap, grid), cg = ceilGrid(rec.contactGap, grid);
  const m = ceilGrid(rec.coreInset, grid);
  // The well contacts stand inside the core (the deck joins the diffusion there to the well's net).
  const side = m + ce + cut + cg;
  const fx = (k: number) => side + k * (L + S);
  // The band past each finger's end holds well contacts between the other plate's fingers (a tie
  // within reach of every part of the diffusion), so it is at least a contact and its gaps tall.
  const band = Math.max(E, ceilGrid(2 * cg + cut, grid));
  const X = fx(2 * nx - 1) + L + side, H = W + 2 * m + band;
  g.r("DIFF", 0, 0, X, H, wn, "tap");
  const ie = g.enc("DIFF", "NIMP", 0, "tap");
  g.r("NIMP", -ie, -ie, X + ie, H + ie, undefined, "implant");
  // The bars: clear of the diffusion by the poly-to-diffusion spacing, their contacts by the contact rule.
  const polyToDiff = Math.max(rules.minSpacing.POLY ?? 0, ...(rules.layerSpacing ?? []).filter((r) => r.a === "POLY" && r.b === "DIFF").map((r) => r.value));
  const contToDiff = Math.max(0, ...(rules.layerSpacing ?? []).filter((r) => r.a === "CONT" && r.aOn === "POLY" && r.b === "DIFF").map((r) => r.value));
  const bh = ceilGrid(Math.max(cut + 2 * pe, rules.minWidth.POLY ?? 0), grid);
  const pa = ceilGrid(Math.max(polyToDiff, contToDiff - pe, lam), grid);
  const m1e = g.enc("CONT", "MET1", 0);
  const m1s = ceilGrid(Math.max(0, ((rules.minWidth.MET1 ?? 0) - cut) / 2), grid);
  const pitch = ceilGrid(cut + cs, grid);
  const v = 2 * lam;
  // A bar is contacted along its length under one metal-1 strap, as the foundry's cell draws it, and
  // strapped on metal 2 with a via 1 over each of its fingers: a comb of ten 0.8 µm fingers is 20 µm
  // long, and its minimum-width metal 1 alone, fed from one end, is over 13 Ω (enough to stop an LC
  // oscillator whose tank the varactor tunes).
  const bar = (x1: number, x2: number, y1: number, net: string, fingers: number[]) => {
    g.r("POLY", x1, y1, x2, y1 + bh, net, "bar");
    const n = Math.max(1, Math.floor((x2 - x1 - 2 * pe - cut) / pitch) + 1);
    const x0 = snapGrid((x1 + x2 - (n - 1) * pitch - cut) / 2, grid);
    const yc = snapGrid(y1 + (bh - cut) / 2, grid);
    for (let i = 0; i < n; i++) g.r("CONT", x0 + i * pitch, yc, x0 + i * pitch + cut, yc + cut, net, "contact");
    g.r("MET1", x0 - m1e, yc - m1s, x0 + (n - 1) * pitch + cut + m1e, yc + cut + m1s, net, "strap");
    const y = snapGrid(y1 + bh / 2, grid);
    const xs = fingers.map((x) => snapGrid(x + L / 2, grid));
    for (const x of xs) g.via1(x, y, net);
    if (xs.length > 1) g.r("MET2", xs[0] - v, y - v, xs[xs.length - 1] + v, y + v, net, "strap");
    return y;
  };
  const px = Array.from({ length: nx }, (_, k) => fx(2 * k)), mx = Array.from({ length: nx }, (_, k) => fx(2 * k + 1));
  for (const x of px) g.r("POLY", x, -pa, x + L, m + W, g1, "gate");
  for (const x of mx) g.r("POLY", x, H - m - W, x + L, H + pa, g2, "gate");
  const by = bar(px[0], px[nx - 1] + L, -pa - bh, g1, px);
  const ty = bar(mx[0], mx[nx - 1] + L, H + pa, g2, mx);
  // The well contacts on both sides, each with a via 1 at its middle, joined on metal 2.
  const column = (x: number) => {
    const n = Math.max(1, Math.floor((H - 2 * (m + ce) - cut) / pitch) + 1);
    const y0 = snapGrid((H - (n - 1) * pitch - cut) / 2, grid);
    for (let i = 0; i < n; i++) g.r("CONT", x, y0 + i * pitch, x + cut, y0 + i * pitch + cut, wn, "contact");
    g.r("MET1", x - m1s, y0 - m1e, x + cut + m1s, y0 + (n - 1) * pitch + cut + m1e, wn, "strap");
    return snapGrid(x + cut / 2, grid);
  };
  const cym = snapGrid(H / 2, grid);
  const wx = column(m + ce), wr = column(X - m - ce - cut);
  g.via1(wx, cym, wn);
  g.via1(wr, cym, wn);
  g.r("MET2", wx - v, cym - v, wr + v, cym + v, wn, "strap");
  // Well contacts in the bands: below each minus finger, above each plus finger, on a metal-1 strip
  // from one side column to the other.
  for (const [yc, under] of [[snapGrid(m + band / 2, grid), mx], [snapGrid(H - m - band / 2, grid), px]] as const) {
    const y = snapGrid(yc - cut / 2, grid);
    for (const x of under) {
      const cx0 = snapGrid(x + (L - cut) / 2, grid);
      g.r("CONT", cx0, y, cx0 + cut, y + cut, wn, "contact");
    }
    g.r("MET1", wx - cut / 2 - m1s, y - m1s, wr + cut / 2 + m1s, y + cut + m1s, wn, "strap");
  }
  g.column(wn, wx - v, cym - v, [{ device: id, pin: bulk }]);
  // The plus bar leaves on metal 2 to a riser left of the well's; the minus bar from its right end, upwards.
  const m2s = rules.minSpacing.MET2 ?? 3 * lam;
  const gx = snapGrid(wx - v - m2s - lam - v, grid);
  const p1 = snapGrid(px[0] + L / 2, grid);
  g.r("MET2", gx - v, by - v, p1 + v, by + v, g1, "strap");
  g.column(g1, gx - v, by - v, [{ device: id, pin: plus }]);
  const p2 = snapGrid(mx[nx - 1] + L / 2, grid);
  g.column(g2, p2 - v, ty - v, [{ device: id, pin: minus }]);
  const de = ceilGrid(rec.wellEnclosure, grid);
  g.r("NWELL", -de, -de, X + de, H + de, wn, "well");
  if (sub) {
    const tx = ceilGrid(X + de + rec.tieGap + 2 * lam, grid);
    g.tap(tx, cym, "PIMP", nets[sub]);
    g.column(nets[sub], tx - 2 * lam, cym - 2 * lam, [{ device: id, pin: sub }]);
  }
  const u = g.finish([]);
  u.devices = [{ id, kind: "capacitor", device: dev.id, w: W / 1000, l: L / 1000, fingers: nx, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

export function diodeUnit(rules: DrcRules, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>): Unit {
  const g = new Builder(rules, id);
  const lam = rules.lambda;
  const an = pinOfRole(dev, "anode")!, ca = pinOfRole(dev, "cathode")!;
  const W = Math.max(wNm, 4 * lam), H = Math.max(lNm, 4 * lam);
  g.r("DIFF", 0, 0, W, H, nets[an], "sd");
  g.r("PIMP", -2 * lam, -2 * lam, W + 2 * lam, H + 2 * lam, undefined, "implant");
  g.cuts("CONT", { x1: 0, y1: 0, x2: W, y2: H }, nets[an]);
  g.r("MET1", 0, 0, W, H, nets[an], "strap");
  const kx = W + 4 * lam;
  g.r("DIFF", kx, 0, kx + 4 * lam, H, nets[ca], "sd");
  g.r("NIMP", kx - 2 * lam, -2 * lam, kx + 6 * lam, H + 2 * lam, undefined, "implant");
  g.cuts("CONT", { x1: kx, y1: 0, x2: kx + 4 * lam, y2: H }, nets[ca]);
  g.r("MET1", kx, 0, kx + 4 * lam, H, nets[ca], "strap");
  // A three-terminal diode (an ESD diode's other rail) gets a tie of its own, inside the marker.
  const sub = pinOfRole(dev, "substrate");
  g.r("DIODE", -lam, -lam, sub ? kx + 20 * lam : kx + 5 * lam, H + lam, undefined, "marker");
  const vy = snap(H / 2);
  g.via1(snap(W / 2), vy, nets[an]);
  g.via1(kx + 2 * lam, vy, nets[ca]);
  g.column(nets[an], snap(W / 2) - 2 * lam, vy - 2 * lam, [{ device: id, pin: an }]);
  g.column(nets[ca], kx, vy - 2 * lam, [{ device: id, pin: ca }]);
  if (sub) substrateTap(g, kx + 12 * lam, vy - 2 * lam, nets[sub], id, sub);
  const u = g.finish([]);
  u.devices = [{ id, kind: "diode", device: dev.id, w: W / 1000, l: H / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

/**
 * A junction diode as the foundry draws it (`layout.devices.<id>.junction`): the junction
 * diffusion on one terminal, inside the diode marker, with the other terminal reached through
 * the substrate (a substrate tie beside it) or through an N-well around it (a well tie in it).
 */
export function junctionDiodeUnit(rules: DrcRules, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>, rec: NonNullable<PdkDeviceLayout["junction"]>, tieGap = 0): Unit {
  const g = new Builder(rules, id);
  const lam = rules.lambda;
  const an = pinOfRole(dev, "anode")!, ca = pinOfRole(dev, "cathode")!;
  const jPin = rec.terminal === "anode" ? an : ca, oPin = rec.terminal === "anode" ? ca : an;
  const jImp: LayerName = rec.terminal === "anode" ? "PIMP" : "NIMP";
  const tImp: LayerName = rec.terminal === "anode" ? "NIMP" : "PIMP";
  const cut = rules.cutSize?.CONT ?? 2 * lam;
  const minW = Math.max(rules.minWidth.DIFF ?? 3 * lam, ceil5(cut + 2 * g.enc("CONT", "DIFF", lam)), 4 * lam);
  const W = Math.max(wNm, minW), H = Math.max(lNm, minW);
  g.r("DIFF", 0, 0, W, H, nets[jPin], "sd");
  const ie = g.enc("DIFF", jImp, 2 * lam);
  g.r(jImp, -ie, -ie, W + ie, H + ie, undefined, "implant");
  g.cuts("CONT", { x1: 0, y1: 0, x2: W, y2: H }, nets[jPin]);
  g.r("MET1", 0, 0, W, H, nets[jPin], "strap");
  const vy = snap(H / 2);
  g.via1(snap(W / 2), vy, nets[jPin]);
  g.column(nets[jPin], snap(W / 2) - 2 * lam, vy - 2 * lam, [{ device: id, pin: jPin }]);
  if (rec.other === "wellBeside") {
    // An N-well of the same size beside the p+ diffusion, its n+ tie in the middle carrying the
    // cathode; the marker covers both (the deck takes the p+ inside the marker as the anode and
    // the marked well as the cathode).
    const ne = Math.max(g.enc("DIFF", "NWELL", 0, "tap"), lam);
    const wellIn = { w: Math.max(W, 4 * lam + 2 * ne), h: Math.max(H, 4 * lam + 2 * ne) };
    const gap = ceil5(Math.max(rules.minSpacing.DIFF ?? 3 * lam, ie, tieGap));
    const wx = snap(W + gap);
    g.r("NWELL", wx, 0, wx + wellIn.w, wellIn.h, nets[oPin], "well");
    const tx = snap(wx + wellIn.w / 2), ty = snap(wellIn.h / 2);
    g.tap(tx, ty, tImp, nets[oPin]);
    g.column(nets[oPin], tx - 2 * lam, ty - 2 * lam, [{ device: id, pin: oPin }]);
    g.r("DIODE", 0, 0, wx + wellIn.w, Math.max(H, wellIn.h), undefined, "marker");
    const u = g.finish([]);
    u.devices = [{ id, kind: "diode", device: dev.id, w: W / 1000, l: H / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
    return u;
  }
  g.r("DIODE", 0, 0, W, H, undefined, "marker");
  // The tie for the other terminal, beside the junction: its implant abuts the junction's.
  const te = g.enc("DIFF", tImp, 2 * lam, "tap");
  const gap = ceil5(Math.max(rules.minSpacing.DIFF ?? 3 * lam, ie + te, 4 * lam, tieGap));
  const tx = snap(W + gap + 2 * lam);
  g.tap(tx, vy, tImp, nets[oPin]);
  g.column(nets[oPin], tx - 2 * lam, vy - 2 * lam, [{ device: id, pin: oPin }]);
  if (rec.other === "well") {
    const diff = bboxOf(g.shapes.filter((s) => s.layer === "DIFF"));
    const wb = grow(diff, Math.max(g.enc("DIFF", "NWELL", 5 * lam, "pmos"), g.enc("DIFF", "NWELL", 0, "tap"), ceil5(rules.deviceWell?.[dev.id] ?? 0)));
    g.r("NWELL", wb.x1, wb.y1, wb.x2, wb.y2, nets[ca], "well");
  }
  const u = g.finish([]);
  u.devices = [{ id, kind: "diode", device: dev.id, w: W / 1000, l: H / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

/**
 * A Schottky diode (`layout.devices.<id>.schottky`): the cathode an n+ diffusion of w x l, the
 * anode an unimplanted diffusion of the same size beside it (the metal-to-semiconductor junction), both
 * contacted under metal 1 and under one diode marker; the package writes the foundry's Schottky
 * marker and the deep N-well around that marker. A substrate-tie ring on `ground` surrounds the
 * well `ringGap` outside it, as the foundry asks of every deep N-well.
 */
export function schottkyUnit(rules: DrcRules, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>, rec: NonNullable<PdkDeviceLayout["schottky"]>, ground: string): Unit {
  const g = new Builder(rules, id);
  const lam = rules.lambda;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const an = pinOfRole(dev, "anode")!, ca = pinOfRole(dev, "cathode")!;
  const cut = rules.cutSize?.CONT ?? 2 * lam;
  // Drawn at the schematic's size down to one contact with its enclosure (the deck measures the cathode's area).
  const minW = Math.max(rules.minWidth.DIFF ?? 3 * lam, ceil5(cut + 2 * g.enc("CONT", "DIFF", 0)));
  const W = ceilGrid(Math.max(wNm, minW), grid), H = ceilGrid(Math.max(lNm, minW), grid);
  // The cathode: n+ diffusion, its implant kept off the anode.
  g.r("DIFF", 0, 0, W, H, nets[ca], "sd");
  const ie = g.enc("DIFF", "NIMP", 2 * lam);
  g.r("NIMP", -ie, -ie, W + ie, H + ie, undefined, "implant");
  // The via pads are 4 lambda wide, wider than a narrow diffusion: the gap keeps them apart too.
  const pad = 4 * lam;
  const gap = ceilGrid(Math.max(rec.anodeGap ?? 0, rules.minSpacing.DIFF ?? 3 * lam, ie + lam, (rules.minSpacing.MET1 ?? 3 * lam) + Math.max(0, pad - W)), grid);
  const ax = W + gap;
  g.r("DIFF", ax, 0, ax + W, H, nets[an], "sd");
  for (const [x, net] of [[0, nets[ca]], [ax, nets[an]]] as const) {
    g.cuts("CONT", { x1: x, y1: 0, x2: x + W, y2: H }, net);
    g.r("MET1", x, 0, x + W, H, net, "strap");
  }
  const marker = { x1: 0, y1: 0, x2: ax + W, y2: H };
  g.r("DIODE", marker.x1, marker.y1, marker.x2, marker.y2, undefined, "marker");
  const vy = snapGrid(H / 2, grid);
  for (const [x, pin] of [[0, ca], [ax, an]] as const) {
    const vx = snapGrid(x + W / 2, grid);
    g.via1(vx, vy, nets[pin]);
    g.column(nets[pin], vx - 2 * lam, vy - 2 * lam, [{ device: id, pin }]);
  }
  // The substrate ring around the deep well, its inside edge `ringGap` beyond the well.
  const w = guardRingWidth(rules);
  const inner = grow(marker, ceilGrid(rec.wellEnclosure + rec.ringGap, grid));
  ringOf(g, inner, w, "PIMP", ground);
  const rx = snapGrid(inner.x2 + w / 2, grid), ry = snapGrid(inner.y2 + w / 2, grid);
  g.r("VIA1", rx - lam, ry - lam, rx + lam, ry + lam, ground, "via");
  g.r("MET2", inner.x2, inner.y2, inner.x2 + w, inner.y2 + w, ground, "via");
  g.column(ground, inner.x2, inner.y2, [], w);
  const u = g.finish([]);
  u.devices = [{ id, kind: "diode", device: dev.id, w: W / 1000, l: H / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

export function bipolarUnit(rules: DrcRules, id: string, dev: PdkDevice, nets: Record<string, string>, p: Record<string, number>): Unit {
  const g = new Builder(rules, id);
  const lam = rules.lambda;
  const npn = dev.kind === "npn";
  const roles: PinRole[] = ["emitter", "base", "collector"];
  const S = 8 * lam;
  roles.forEach((role, i) => {
    const pin = pinOfRole(dev, role)!;
    const x0 = i * (S + 6 * lam);
    const imp: LayerName = (role === "base") === npn ? "PIMP" : "NIMP";
    g.r("DIFF", x0, 0, x0 + S, S, nets[pin], "sd");
    g.r(imp, x0 - 2 * lam, -2 * lam, x0 + S + 2 * lam, S + 2 * lam, undefined, "implant");
    g.cuts("CONT", { x1: x0, y1: 0, x2: x0 + S, y2: S }, nets[pin]);
    g.r("MET1", x0, 0, x0 + S, S, nets[pin], "strap");
    g.via1(x0 + 2 * lam, S - 2 * lam, nets[pin]);
    g.column(nets[pin], x0, S - 4 * lam, [{ device: id, pin }]);
  });
  const xEnd = 3 * S + 12 * lam;
  g.r("BJT", -lam, -lam, xEnd + lam, S + lam, undefined, "marker");
  const sub = pinOfRole(dev, "substrate");
  if (sub) substrateTap(g, xEnd + 6 * lam, 2 * lam, nets[sub], id, sub);
  const u = g.finish([]);
  u.devices = [{ id, kind: dev.kind, device: dev.id, w: S / 1000, l: S / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

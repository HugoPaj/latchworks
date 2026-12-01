// PCells of the passives and bipolars drawn from rules: poly resistors, metal-plate and
// foundry-style MIM capacitors, diffusion and junction diodes, and a generic bipolar.
// Each returns a `Unit` for the placer in layout-generate.ts. Pure; names no PDK.

import type { PdkDevice, PdkDeviceLayout, PinRole } from "./pdk.ts";
import { pinOfRole, type DrcRules, type LayerName, type LayoutRect } from "./layout-types.ts";
import { bboxOf, ceil5, ceilGrid, grow, snap, snapGrid } from "./layout-spatial.ts";
import { Builder, substrateTap, type Unit } from "./layout-pcell.ts";
import { pushViaStack } from "./layout-via-stack.ts";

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
  // Contacts sit 2 lambda in from the outer edge of each head.
  for (const [x0, net, pin] of [[0, nets[plus], plus], [hw + lNm + hw - 4 * lam, nets[minus], minus]] as const) {
    g.contactPad(x0 + 2 * lam, snap(hh / 2), net);
    g.via1(x0 + 2 * lam, snap(hh / 2), net);
    g.column(net, x0, snap(hh / 2) - 2 * lam, [{ device: id, pin }]);
  }
  if (sub) substrateTap(g, 2 * hw + lNm + Math.max(6 * lam, ceil5(tieGap)), snap(hh / 2) - 2 * lam, nets[sub], id, sub);
  const u = g.finish([]);
  u.devices = [{ id, kind: "resistor", device: dev.id, w: wNm / 1000, l: lNm / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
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
    g.contactPad(cxm, cy, net);
    g.via1(cxm, cy, net);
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
  const u = g.finish([]);
  u.devices = [{ id, kind: "capacitor", device: dev.id, w: W / 1000, l: H / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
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
  g.r("DIODE", 0, 0, W, H, undefined, "marker");
  const vy = snap(H / 2);
  g.via1(snap(W / 2), vy, nets[jPin]);
  g.column(nets[jPin], snap(W / 2) - 2 * lam, vy - 2 * lam, [{ device: id, pin: jPin }]);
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

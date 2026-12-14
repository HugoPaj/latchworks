// MOS transistor PCells: a device's fingers (or a matched pair's, common-centroid or
// interdigitated) as one strip with its contacts, gate bars, drain buses, source rail, body tie
// or guard ring and well, and the sizing (`mosSpec`) and pairing that feed it.
// Pure; nothing here names a specific PDK.

import type { DeviceInstance } from "./netlist.ts";
import type { Pdk, PdkDevice } from "./pdk.ts";
import { fingerKey, paramsOf, pinOfRole, tapDistanceFor, type Box, type DrcRules, type LayerName } from "./layout-types.ts";
import { bboxOf, ceil5, ceilGrid, grow, snap, snapGrid } from "./layout-spatial.ts";
import { Builder, TIE_REACH_USE, tieRow, type Unit } from "./layout-pcell.ts";

export interface MosSpec {
  id: string;
  device: string;
  kind: "nmos" | "pmos";
  s: string;
  d: string;
  g: string;
  b: string;
  pins: { d?: string; g?: string; s?: string; b?: string };
  /** Fingers and per-finger width (nm). */
  nf: number;
  wf: number;
  /** Gate length (nm). */
  L: number;
  wUm: number;
  lUm: number;
  m: number;
  /** The bulk pin is not connected: the bulk was taken from `b` (the substrate for an NMOS, the source for a PMOS) and the generator says so. */
  bulkDefaulted?: boolean;
}

/** The enclosure the rules ask of `inner` inside `outer` on every side (the smaller value, not the "ends" one), at least `least`. */
function sideEnc(rules: DrcRules, inner: LayerName, outer: LayerName, least: number, only?: "pmos" | "tap"): number {
  let v = least;
  for (const r of rules.minEnclosure) if (r.inner === inner && r.outer.includes(outer) && (!r.only || r.only === only) && (!r.where || r.where === outer)) v = Math.max(v, r.value);
  return ceilGrid(v, rules.grid && rules.grid > 0 ? rules.grid : 5);
}

/**
 * Diffusion not shared between transistors: "devices" gives every transistor of a strip its own
 * island (a matched pair's two devices apart), "fingers" every finger its own island. Islands sit
 * at the diffusion spacing, each region fully contacted; the strip's metal still joins a net's regions.
 */
export type DiffusionSplit = "devices" | "fingers";

/** A guard ring's second ring: a ring of the other type (an N-well ring around an NMOS, a substrate ring around a PMOS's well) on `net`. */
export interface OuterRing {
  net: string;
  /** PMOS: the N-well's enclosure of the device's diffusion (the well the caller draws), so the ring stays outside it. */
  wellEnclosure?: number;
}

/**
 * The width of a guard ring's diffusion and metal-1: wide enough for a contact with the tie's
 * enclosure across it, the layers' minimum widths, and at least 4 lambda.
 */
export function guardRingWidth(rules: DrcRules): number {
  const lam = rules.lambda;
  const cut = rules.cutSize?.CONT ?? 2 * lam;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  return ceilGrid(Math.max(4 * lam, rules.minWidth.DIFF ?? 0, rules.minWidth.MET1 ?? 0, cut + 2 * sideEnc(rules, "CONT", "DIFF", 0, "tap"), cut + 2 * sideEnc(rules, "CONT", "MET1", 0)), grid);
}

/** One ring of tie diffusion, implant, contacts and metal 1 around `inner` (its inside edge). */
export function ringOf(g: Builder, inner: Box, w: number, imp: LayerName, net: string) {
  const rules = g.rules;
  const lam = g.lam;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const sides: Box[] = [
    { x1: inner.x1 - w, y1: inner.y1 - w, x2: inner.x2 + w, y2: inner.y1 },
    { x1: inner.x1 - w, y1: inner.y2, x2: inner.x2 + w, y2: inner.y2 + w },
    { x1: inner.x1 - w, y1: inner.y1, x2: inner.x1, y2: inner.y2 },
    { x1: inner.x2, y1: inner.y1, x2: inner.x2 + w, y2: inner.y2 },
  ];
  const ie = g.enc("DIFF", imp, 2 * lam, "tap");
  const cut = rules.cutSize?.CONT ?? 2 * lam;
  // Contacts at the contact pitch, each kept the tie's end enclosure from the ends of its side.
  const pitch = ceilGrid(Math.max(cut + (rules.minSpacing.CONT ?? 2 * lam), 4 * lam), grid);
  const margin = Math.max(lam, g.enc("CONT", "DIFF", lam, "tap"), g.enc("CONT", "MET1", 0));
  for (const s of sides) {
    g.r("DIFF", s.x1, s.y1, s.x2, s.y2, net, "guard");
    g.r("MET1", s.x1, s.y1, s.x2, s.y2, net, "guard");
    g.r(imp, s.x1 - ie, s.y1 - ie, s.x2 + ie, s.y2 + ie, undefined, "implant");
    const horizontal = s.x2 - s.x1 > s.y2 - s.y1;
    const lo = horizontal ? s.x1 : s.y1, hi = horizontal ? s.x2 : s.y2;
    const n = Math.max(1, Math.floor((hi - lo - 2 * margin - cut) / pitch) + 1);
    const start = snapGrid((lo + hi - (n - 1) * pitch - cut) / 2, grid);
    const across = snapGrid(((horizontal ? s.y1 + s.y2 : s.x1 + s.x2) - cut) / 2, grid);
    for (let i = 0; i < n; i++) {
      const t = start + i * pitch;
      const x = horizontal ? t : across, y = horizontal ? across : t;
      g.r("CONT", x, y, x + cut, y + cut, net, "contact");
    }
  }
}

/**
 * Guard ring around everything built so far (a substrate tie around an NMOS, a well tie around a
 * PMOS), its width, implant, clearance and contacts from the PDK's rules; returns its outer box.
 * With `outer`, a second ring of the other type around it: an N-well ring (well tie) around an
 * NMOS's ring, or a substrate ring outside a PMOS's well, on `outer.net`.
 */
export function guardRing(g: Builder, kind: "nmos" | "pmos", net: string, devices: string[], outer?: OuterRing, diffClear = 0): Box {
  const lam = g.lam;
  const rules = g.rules;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const imp: LayerName = kind === "nmos" ? "PIMP" : "NIMP";
  const w = guardRingWidth(rules);
  // Clear of what is inside: its implants (the bounding box holds them), metal 1 and diffusion.
  const ie = g.enc("DIFF", imp, 2 * lam, "tap");
  // An implant of the ring's own type inside (a dummy's or a tie's) keeps that implant's spacing from the ring's.
  const sameImp = g.shapes.some((s) => s.layer === imp) ? rules.minSpacing[imp] ?? 0 : 0;
  const clear = ceilGrid(Math.max(4 * lam, ie + sameImp, rules.minSpacing.MET1 ?? 0, rules.minSpacing.DIFF ?? 0), grid);
  let inner = grow(bboxOf(g.shapes.filter((s) => s.layer !== "NWELL")), clear);
  // `diffClear`: the ring's diffusion stays at least this far from the devices' own diffusion.
  if (diffClear > 0) {
    const d = grow(bboxOf(g.shapes.filter((s) => s.layer === "DIFF")), ceilGrid(diffClear, grid));
    inner = { x1: Math.min(inner.x1, d.x1), y1: Math.min(inner.y1, d.y1), x2: Math.max(inner.x2, d.x2), y2: Math.max(inner.y2, d.y2) };
  }
  ringOf(g, inner, w, imp, net);
  let box = grow(inner, w);
  g.r("GUARD", box.x1, box.y1, box.x2, box.y2, net, "marker");
  // bulk access from the top-right corner
  const x = snapGrid(inner.x2 + w / 2, grid), y = snapGrid(inner.y2 + w / 2, grid);
  g.r("VIA1", x - lam, y - lam, x + lam, y + lam, net, "via");
  g.r("MET2", inner.x2, inner.y2, inner.x2 + w, inner.y2 + w, net, "via");
  g.column(net, inner.x2, inner.y2, devices.map((d) => ({ device: d, pin: "b" })), w);
  if (outer) box = outerRing(g, kind, box, outer);
  return box;
}

/**
 * The minority-carrier ring of a double guard ring. Around an NMOS: an N-well ring with a well
 * tie in it, kept the well's spacing from the N+ diffusion inside. Around a PMOS: a substrate
 * ring outside the device's well (drawn here, before the caller's well would swallow it).
 */
function outerRing(g: Builder, kind: "nmos" | "pmos", ring: Box, outer: OuterRing): Box {
  const lam = g.lam;
  const rules = g.rules;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const w = guardRingWidth(rules);
  const wellEnc = Math.max(g.enc("DIFF", "NWELL", 5 * lam, "pmos"), g.enc("DIFF", "NWELL", 0, "tap"));
  if (kind === "nmos") {
    // The well's inside edge keeps the well-to-N+ distance from the device inside (its implant box).
    const ie = g.enc("DIFF", "NIMP", 2 * lam, "tap");
    const inside = bboxOf(g.shapes.filter((s) => s.layer !== "NWELL" && s.layer !== "GUARD"));
    const gap = ceilGrid(Math.max(4 * lam, wellEnc, ie + g.enc("DIFF", "PIMP", 2 * lam, "tap")), grid);
    const wellIn = grow(inside, gap);
    const tapIn = grow(wellIn, wellEnc);
    ringOf(g, tapIn, w, "NIMP", outer.net);
    const tapOut = grow(tapIn, w);
    const wellOut = grow(tapOut, wellEnc);
    const ww = Math.max(wellOut.x2 - tapIn.x2 + wellEnc, rules.minWidth.NWELL ?? 0);
    const wo = grow(wellIn, ww);
    for (const s of [
      { x1: wo.x1, y1: wo.y1, x2: wo.x2, y2: wellIn.y1 },
      { x1: wo.x1, y1: wellIn.y2, x2: wo.x2, y2: wo.y2 },
      { x1: wo.x1, y1: wellIn.y1, x2: wellIn.x1, y2: wellIn.y2 },
      { x1: wellIn.x2, y1: wellIn.y1, x2: wo.x2, y2: wellIn.y2 },
    ]) g.r("NWELL", s.x1, s.y1, s.x2, s.y2, outer.net, "well");
    const x = snapGrid(tapIn.x1 - w / 2, grid), y = snapGrid(tapIn.y2 + w / 2, grid);
    g.r("VIA1", x - lam, y - lam, x + lam, y + lam, outer.net, "via");
    g.r("MET2", tapIn.x1 - w, tapIn.y2, tapIn.x1, tapIn.y2 + w, outer.net, "via");
    g.column(outer.net, tapIn.x1 - w, tapIn.y2, [], w);
    return wo;
  }
  // PMOS: the well around everything (the caller's well grows to the same box), then the substrate ring outside it.
  const diff = bboxOf(g.shapes.filter((s) => s.layer === "DIFF"));
  const well = grow(diff, Math.max(wellEnc, outer.wellEnclosure ?? 0));
  const te = g.enc("DIFF", "PIMP", 2 * lam, "tap");
  const gap = ceilGrid(Math.max(4 * lam, wellEnc, te), grid);
  const tapIn = grow(well, gap);
  ringOf(g, tapIn, w, "PIMP", outer.net);
  const x = snapGrid(tapIn.x1 - w / 2, grid), y = snapGrid(tapIn.y2 + w / 2, grid);
  g.r("VIA1", x - lam, y - lam, x + lam, y + lam, outer.net, "via");
  g.r("MET2", tapIn.x1 - w, tapIn.y2, tapIn.x1, tapIn.y2 + w, outer.net, "via");
  g.column(outer.net, tapIn.x1 - w, tapIn.y2, [], w);
  return grow(tapIn, w);
}

/** The N-well enclosure a PMOS strip's diffusion needs (the rule, or the device's own when larger). */
export function pmosWellEnclosure(g: Builder, device: string): number {
  return Math.max(g.enc("DIFF", "NWELL", 5 * g.lam, "pmos"), ceil5(g.rules.deviceWell?.[device] ?? 0));
}

/** The diffusion a PMOS's well must hold: all of it but a double guard ring's substrate ring. */
export const wellDiffusion = (g: Builder, bulk: string) => bboxOf(g.shapes.filter((s) => s.layer === "DIFF" && !(s.role === "guard" && s.net !== bulk)));

/**
 * A strip of MOS fingers for one device or a matched group (on one source, or each on its own
 * when the group's runs stand on islands of their own). Fingers are
 * vertical poly over a horizontal diffusion; S/D regions get contacts and metal-1 straps;
 * gates are tied by poly bars (above for the first gate net, below for the second); drains
 * run on metal-2 buses; every net leaves on its own metal-2 riser at the top edge.
 *
 * Dummies (`opts.dummies`) are real transistor fingers at both ends with all four terminals on
 * the bulk net, so they carry no current and LVS sees a fully shorted device: where the strip
 * ends on a bulk region the dummy shares that diffusion (an unbroken active edge); otherwise it
 * sits on an island of its own at the diffusion spacing, with a tie beside it. Each dummy gate
 * is contacted above the diffusion and joined to its diffusion by a metal-1 plate.
 */
export function mosStrip(rules: DrcRules, specs: MosSpec[], order: number[], opts: { dummies: boolean; guard: boolean; gateOrder?: string[]; tie?: boolean; doubleGate?: boolean; outerRing?: OuterRing; split?: DiffusionSplit; ringClear?: number }): Unit {
  const first = specs[0];
  const lam = rules.lambda;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const g = new Builder(rules, specs.length === 1 ? first.id : undefined);
  const kind = first.kind;
  const L = first.L, h = first.wf;
  const sdW = 6 * lam;
  const bulk = first.b;
  const gates: string[] = [];
  for (const g0 of opts.gateOrder ?? []) if (!gates.includes(g0) && order.some((i) => specs[i].g === g0)) gates.push(g0);
  for (const i of order) if (!gates.includes(specs[i].g)) gates.push(specs[i].g);
  // The source rail: the group's one source. Devices each on their own source (a cascode pair on
  // one gate) have none: every source runs on a bus like a drain, so the two halves are drawn alike.
  const source = specs.every((sp) => sp.s === first.s) ? first.s : "";
  const drains: string[] = [];
  for (const sp of specs) if (sp.d !== sp.s && !drains.includes(sp.d)) drains.push(sp.d);
  for (const sp of specs) if (sp.s !== source && !drains.includes(sp.s)) drains.push(sp.s);
  if (gates.length > 2) throw new Error("A MOS strip holds at most two gate nets");
  // RF: a gate bar with contacts at both ends of the fingers, tied by a metal-2 strap on the
  // left (one gate net and one drain net: the bottom side is free for it).
  const dbl = !!opts.doubleGate && gates.length === 1 && drains.length <= 1;
  // Both gate bars of a double gate contact run past the left end, where a dummy's gate contact would go.
  const dummies = opts.dummies && !dbl;

  // Walk the fingers: each finger sits between a source and a drain of its own device. A new
  // island starts on the side that lets the next finger share its diffusion (A B with a common
  // source: drain A, source, drain B in one island, not two).
  type Island = { regions: string[]; fingers: number[]; dummy?: boolean };
  const islands: Island[] = [];
  let cur: Island | null = null;
  // A matched group of several devices: every island holds the same number of fingers (two when
  // every run of one device's fingers is even, else one), so each device's fingers stand at the
  // same distances from a diffusion edge (the same stress, SA/SB) and none is offset by it.
  const runs: number[] = [];
  order.forEach((i, k) => (k > 0 && order[k - 1] === i ? runs[runs.length - 1]++ : runs.push(1)));
  const perIsland = opts.gateOrder && !opts.split && specs.length > 1 ? (runs.every((r) => r % 2 === 0) ? 2 : 1) : Infinity;
  order.forEach((i, k) => {
    const sp = specs[i];
    const last = cur?.regions[cur.regions.length - 1];
    const sameDev = k > 0 && order[k - 1] === i;
    if (!cur || opts.split === "fingers" || cur.fingers.length >= perIsland || (opts.gateOrder || opts.split === "devices" ? !sameDev : last !== sp.s && last !== sp.d)) {
      // Look ahead: start the island on the terminal the next finger cannot share, so they share
      // the other. A matched group (a modgen, `gateOrder`) only shares diffusion within runs of
      // the same device, keeping diffusion breaks symmetric around the center; `split` breaks it
      // between devices, or between every finger.
      const nx = k + 1 < order.length && !opts.gateOrder && !opts.split ? specs[order[k + 1]] : undefined;
      const fits = (end: string) => !nx || end === nx.s || end === nx.d;
      cur = { regions: [!fits(sp.d) && fits(sp.s) ? sp.d : sp.s], fingers: [] };
      islands.push(cur);
    }
    const left = cur.regions[cur.regions.length - 1];
    cur.fingers.push(i);
    cur.regions.push(left === sp.s ? sp.d : sp.s);
  });
  // Dummy fingers (-1) at both ends: on the end region's diffusion when it is the bulk, else on an island of their own.
  if (dummies) {
    const a = islands[0];
    // Not in a matched group's alike islands: a dummy sharing the end one would set it apart.
    if (a.regions[0] === bulk && !opts.split && perIsland === Infinity) {
      a.regions.unshift(bulk);
      a.fingers.unshift(-1);
    } else islands.unshift({ regions: [bulk, bulk], fingers: [-1], dummy: true });
    const b = islands[islands.length - 1];
    if (!b.dummy && !opts.split && perIsland === Infinity && b.regions[b.regions.length - 1] === bulk) {
      b.regions.push(bulk);
      b.fingers.push(-1);
    } else islands.push({ regions: [bulk, bulk], fingers: [-1], dummy: true });
  }

  // Diffusion height: fit the contacts and the drain buses (dogbone pads when narrow).
  const need = rules.source === "pdk" ? Math.ceil(((rules.cutSize?.CONT ?? 2 * lam) + 2 * g.enc("CONT", "DIFF", 0)) / 10) * 10 : 6 * lam;
  const ov = h >= need ? 0 : ceil5((need - h) / 2);
  const yBot = -ov, yTop = h + ov;

  // x positions
  type Region = { net: string; x1: number; x2: number; island: number; dummy?: boolean };
  const regions: Region[] = [];
  const fingers: { spec: number; x1: number; x2: number }[] = [];
  const islandGap = ceil5(Math.max(3 * lam, rules.minSpacing.DIFF ?? 0));
  let x = 0;
  islands.forEach((isl, k) => {
    const x0 = x;
    isl.regions.forEach((net, j) => {
      regions.push({ net, x1: x, x2: x + sdW, island: k });
      x += sdW;
      if (j < isl.fingers.length) {
        fingers.push({ spec: isl.fingers[j], x1: x, x2: x + L });
        x += L;
      }
    });
    g.r("DIFF", x0, 0, x, h, undefined, isl.dummy ? "dummy" : "channel", first.id);
    x += islandGap;
  });
  const Xl = 0, Xr = x - islandGap;
  // A region only dummies touch is a dummy's own (bulk) region.
  for (const r of regions) {
    const touching = fingers.filter((f) => f.x2 === r.x1 || f.x1 === r.x2);
    if (touching.length && touching.every((f) => f.spec < 0)) r.dummy = true;
  }
  const real = regions.filter((r) => !r.dummy);

  const gap = gates.length > 1 ? 5 * lam : 3 * lam;
  // A dummy's gate contact sits where a gate contact would (5 lambda above the diffusion); the top bar clears it.
  const dummyY = yTop + 5 * lam;
  const polySpace = ceil5(Math.max(3 * lam, rules.minSpacing.POLY ?? 0));
  const gapTop = dummies ? Math.max(gap, 7 * lam + polySpace) : gap;
  const bar0 = { y1: yTop + gapTop, y2: yTop + gapTop + 4 * lam };
  const bar1 = { y1: yBot - gap - 4 * lam, y2: yBot - gap };
  // Drain buses: one drain runs across the diffusion; more run above and below it in turn (even
  // ones above, odd ones below, each further out by a metal-2 pitch), so the diffusion keeps its
  // drawn width (no widened source/drain beside a gate). A mirror with four outputs has four.
  const busPitch = ceil5(4 * lam + Math.max(3 * lam, rules.minSpacing.MET2 ?? 0));
  const busY = drains.length > 1 ? drains.map((_, k) => (k % 2 === 0 ? yTop + 3 * lam + (k / 2) * busPitch : yBot - 3 * lam - ((k - 1) / 2) * busPitch)) : [snap((yBot + yTop) / 2)];
  const railY2 = Math.min((gates.length > 1 || dbl ? bar1.y1 : yBot) - 3 * lam, drains.length > 1 ? Math.min(...busY) - 5 * lam : Infinity);
  const railY1 = railY2 - 4 * lam;

  // S/D regions: pads, contacts, straps, bus vias
  const pinsFor = (net: string, role: "s" | "d" | "g" | "b") => specs.filter((sp) => sp[role] === net).map((sp) => ({ device: sp.id, pin: sp.pins[role] ?? role }));
  // A bus's terminals: the drains on it and any source of a device off the first one's source.
  const busPins = (net: string) => [...pinsFor(net, "d"), ...specs.filter((sp) => sp.s === net && sp.s !== source && sp.d !== net).map((sp) => ({ device: sp.id, pin: sp.pins.s ?? "s" }))];
  const regionDevice = (r: Region) => {
    const owners = new Set(fingers.filter((f) => f.spec >= 0 && (f.x2 === r.x1 || f.x1 === r.x2)).map((f) => specs[f.spec].id));
    return owners.size === 1 ? [...owners][0] : undefined;
  };
  // A pad wider than the channel keeps the field poly spacing from each gate beside it (a foundry
  // field-poly rule): the channel's own width runs up to the gate, the pad steps out short of it.
  const fieldPolyToDiff = Math.max(0, ...(rules.layerSpacing ?? []).filter((r) => r.a === "POLY" && r.b === "DIFF" && !r.aOn).map((r) => r.value));
  const padInset = (r: Region) => {
    // One contact column (2 lambda) in the middle, enclosed by the diffusion.
    const room = Math.floor(((r.x2 - r.x1) / 2 - lam - g.enc("CONT", "DIFF", 0)) / grid) * grid;
    return Math.max(0, Math.min(Math.ceil(fieldPolyToDiff / grid) * grid, room));
  };
  for (const r of regions) {
    const dev = r.dummy ? first.id : regionDevice(r);
    if (ov > 0) {
      const inset = padInset(r);
      const left = fingers.some((f) => f.x2 === r.x1) ? inset : 0;
      const right = fingers.some((f) => f.x1 === r.x2) ? inset : 0;
      g.r("DIFF", r.x1 + left, yBot, r.x2 - right, yTop, r.net, r.dummy ? "dummy" : "sd", dev);
    }
    const mid = (r.x1 + r.x2) / 2;
    g.cuts("CONT", { x1: mid - 2 * lam, y1: yBot, x2: mid + 2 * lam, y2: yTop }, r.net);
    const isSource = r.net === source;
    if (r.dummy && !isSource) {
      g.r("MET1", mid - 2 * lam, yBot, mid + 2 * lam, yTop, r.net, "strap", dev);
      continue;
    }
    const k = r.dummy ? -1 : drains.indexOf(r.net);
    const two = !isSource && drains.length > 1;
    const above = two && k >= 0 && k % 2 === 0, below = two && k % 2 === 1;
    g.r("MET1", mid - 2 * lam, isSource ? railY1 : below ? busY[k] - 2 * lam : yBot, mid + 2 * lam, above ? busY[k] + 2 * lam : yTop, r.net, "strap", dev);
    if (!isSource && k >= 0) {
      g.r("VIA1", mid - lam, busY[k] - lam, mid + lam, busY[k] + lam, r.net, "via", dev);
    }
  }

  // Gate fingers and bars
  for (const f of fingers) {
    if (f.spec < 0) continue;
    const sp = specs[f.spec];
    const top = sp.g === gates[0];
    g.r("POLY", f.x1, top ? (dbl ? bar1.y1 : yBot - 2 * lam) : bar1.y1, f.x2, top ? bar0.y2 : yTop + 2 * lam, sp.g, "gate", sp.id);
  }
  // Dummy fingers: poly over the diffusion up to a contact pad, and a metal-1 plate from the
  // region on its left to the one on its right over the contact (gate = source = drain = bulk).
  for (const f of fingers) {
    if (f.spec >= 0) continue;
    const fc = snapGrid((f.x1 + f.x2) / 2, grid);
    g.r("POLY", f.x1, yBot - 2 * lam, f.x2, dummyY + 2 * lam, bulk, "dummy", first.id);
    g.r("POLY", Math.min(f.x1, fc - 2 * lam), dummyY - 2 * lam, Math.max(f.x2, fc + 2 * lam), dummyY + 2 * lam, bulk, "dummy", first.id);
    g.contactPad(fc, dummyY, bulk);
    const lr = regions.find((r) => r.x2 === f.x1)!, rr = regions.find((r) => r.x1 === f.x2)!;
    g.r("MET1", (lr.x1 + lr.x2) / 2 - 2 * lam, yTop, (rr.x1 + rr.x2) / 2 + 2 * lam, dummyY + 2 * lam, bulk, "strap", first.id);
  }
  const g0Fingers = fingers.filter((f) => f.spec >= 0 && specs[f.spec].g === gates[0]);
  // gate 0: pad column at the far left of the diffusion (further out when the strip starts on a
  // drain, whose strap and bus reach up beside it)
  const g0x = dbl || (!regions[0].dummy && drains.includes(regions[0].net)) ? -8 * lam : -4 * lam;
  g.r("POLY", g0x, bar0.y1, Math.max(...g0Fingers.map((f) => f.x2)), bar0.y2, gates[0], "bar");
  g.contactPad(g0x + 2 * lam, (bar0.y1 + bar0.y2) / 2, gates[0]);
  g.via1(g0x + 2 * lam, (bar0.y1 + bar0.y2) / 2, gates[0]);
  if (dbl) {
    // The second bar under the fingers, its contact and the metal-2 strap up to the first one.
    const yc = (bar1.y1 + bar1.y2) / 2, yt = (bar0.y1 + bar0.y2) / 2;
    g.r("POLY", g0x, bar1.y1, Math.max(...g0Fingers.map((f) => f.x2)), bar1.y2, gates[0], "bar");
    g.contactPad(g0x + 2 * lam, yc, gates[0]);
    g.via1(g0x + 2 * lam, yc, gates[0]);
    g.r("MET2", g0x, yc - 2 * lam, g0x + 4 * lam, yt + 2 * lam, gates[0], "strap");
  }
  g.column(gates[0], g0x, bar0.y1, pinsFor(gates[0], "g"));
  let lx = g0x;
  // The drains below the diffusion (odd ones) leave on the left, the lowest bus furthest out, so
  // no bus crosses another's riser (each riser starts at its bus and runs up).
  for (let k = 1; k < drains.length; k += 2) {
    lx -= 8 * lam;
    const straps = real.filter((r) => r.net === drains[k]);
    g.r("MET2", lx, busY[k] - 2 * lam, Math.max(...straps.map((r) => (r.x1 + r.x2) / 2 + 2 * lam)), busY[k] + 2 * lam, drains[k], "bus");
    g.column(drains[k], lx, busY[k] - 2 * lam, busPins(drains[k]));
  }
  // source: metal-1 rail below, riser on the far left. With several source fingers (dummies carry
  // no current and do not count) a metal-2 strap runs over the rail with a via down at every one,
  // so each finger reaches the riser on metal 2: metal 1 is a resistive local interconnect on some
  // packages (over 10 Ω/sq), and a rail fed from its one end would put the far fingers hundreds of
  // ohms from the supply. One finger's rail is short, and leaving metal 2 free there keeps a route
  // under the strip.
  const srcStraps = regions.filter((r) => r.net === source);
  if (source && srcStraps.length) {
    lx -= 8 * lam;
    const railEnd = Math.max(...srcStraps.map((r) => (r.x1 + r.x2) / 2 + 2 * lam));
    const ry = (railY1 + railY2) / 2;
    g.r("MET1", lx, railY1, railEnd, railY2, source, "rail");
    g.via1(lx + 2 * lam, ry, source);
    const fed = srcStraps.filter((r) => !r.dummy);
    if (fed.length > 1) {
      g.r("MET2", lx, railY1, railEnd, railY2, source, "rail");
      for (const r of fed) g.r("VIA1", (r.x1 + r.x2) / 2 - lam, ry - lam, (r.x1 + r.x2) / 2 + lam, ry + lam, source, "via", regionDevice(r));
    }
    g.column(source, lx, railY1, pinsFor(source, "s"));
  }

  const imp: LayerName = kind === "nmos" ? "NIMP" : "PIMP";
  const tieImp: LayerName = kind === "nmos" ? "PIMP" : "NIMP";
  const ie = g.enc("DIFF", imp, 2 * lam);
  const te = g.enc("DIFF", tieImp, 2 * lam, "tap");
  const ty = snap(h / 2);
  // A dummy island not on the source rail gets a tie of its own beside it (outside the strip's
  // implant), joined to its outer region's strap by metal 1.
  let right = Xr + 3 * lam;
  for (const isl of dummies ? islands.filter((i) => i.dummy) : []) {
    if (isl.regions[0] === source) continue;
    const k = islands.indexOf(isl);
    const own = regions.filter((r) => r.island === k);
    const leftSide = k === 0;
    const outer = leftSide ? own[0] : own[own.length - 1];
    const tx = leftSide ? snap(Xl - ie - te - 2 * lam) : snap(Xr + ie + te + 2 * lam);
    g.tap(tx, ty, tieImp, bulk, "tap", false);
    const om = (outer.x1 + outer.x2) / 2;
    g.r("MET1", Math.min(tx, om) - 2 * lam, ty - 2 * lam, Math.max(tx, om) + 2 * lam, ty + 2 * lam, bulk, "strap", first.id);
    if (!leftSide) right = Math.max(right, tx + 2 * lam + Math.max(3 * lam, ceil5(rules.minSpacing.DIFF ?? 0)));
  }

  // right side
  let rx = right;
  // The drains above (even ones) leave on the right, the highest bus innermost, so a lower bus's
  // riser stands clear of the shorter buses above it.
  for (let k = drains.length ? (drains.length - 1) & ~1 : -1; k >= 0; k -= 2) {
    const straps = real.filter((r) => r.net === drains[k]);
    g.r("MET2", Math.min(...straps.map((r) => (r.x1 + r.x2) / 2 - 2 * lam)), busY[k] - 2 * lam, rx + 4 * lam, busY[k] + 2 * lam, drains[k], "bus");
    g.column(drains[k], rx, busY[k] - 2 * lam, busPins(drains[k]));
    rx += 8 * lam;
  }
  if (gates.length > 1) {
    const g1Fingers = fingers.filter((f) => f.spec >= 0 && specs[f.spec].g === gates[1]);
    g.r("POLY", Math.min(...g1Fingers.map((f) => f.x1)), bar1.y1, rx + 4 * lam, bar1.y2, gates[1], "bar");
    g.contactPad(rx + 2 * lam, (bar1.y1 + bar1.y2) / 2, gates[1]);
    g.via1(rx + 2 * lam, (bar1.y1 + bar1.y2) / 2, gates[1]);
    g.column(gates[1], rx, bar1.y1, pinsFor(gates[1], "g"));
    rx += 8 * lam;
  }

  g.r(imp, Xl - ie, yBot - ie, Xr + ie, yTop + ie, undefined, "implant");

  const wellEnc = kind === "pmos" ? pmosWellEnclosure(g, first.device) : 0;
  if (opts.guard) guardRing(g, kind, bulk, specs.map((s) => s.id), opts.outerRing ? { ...opts.outerRing, wellEnclosure: wellEnc } : undefined, opts.ringClear);
  else if (opts.tie !== false) {
    // The tie's implant stays outside the strip's (a strip with no drain bus, such as a MOS
    // capacitor, would otherwise put it closer to the strip's diffusion than the implant's spacing).
    const tx = Math.max(rx, snap(Xr + ie + te)) + 2 * lam;
    g.tap(tx, ty, tieImp, bulk);
    let colY = ty - 2 * lam;
    // Latch-up: a long strip whose far end is out of the end tie's reach gets a row of ties
    // under its source rail, along its whole length, joined to the bulk riser.
    const reach = tapDistanceFor(rules, kind === "pmos" ? "well" : "substrate", first.device)?.value;
    const cut = rules.cutSize?.CONT ?? 2 * lam;
    if (reach !== undefined && tx - cut / 2 - Xl > TIE_REACH_USE * reach) {
      const sp = ceil5(Math.max(rules.minSpacing.MET1 ?? 3 * lam, 3 * lam));
      const yc = snap(railY1 - sp - 2 * lam);
      tieRow(g, Xl, tx + 2 * lam, yc, tieImp, bulk);
      g.via1(tx, yc, bulk);
      colY = yc - 2 * lam;
    }
    g.column(bulk, rx, colY, specs.map((s) => ({ device: s.id, pin: s.pins.b ?? "b" })));
  }
  if (kind === "pmos") {
    const wb = grow(wellDiffusion(g, bulk), wellEnc);
    g.r("NWELL", wb.x1, wb.y1, wb.x2, wb.y2, bulk, "well");
  }

  const unit = g.finish([]);
  const bb = bboxOf(unit.shapes);
  unit.devices = specs.map((sp) => ({
    id: sp.id,
    kind: sp.kind,
    device: sp.device,
    w: sp.wUm * sp.m,
    l: sp.lUm,
    fingers: sp.nf,
    m: sp.m,
    nets: Object.fromEntries(Object.entries({ d: sp.d, g: sp.g, s: sp.s, b: sp.b }).map(([role, net]) => [sp.pins[role as "d"] ?? role, net])),
    bbox: bb,
    ...(specs.length > 1 ? { matchedWith: specs.find((o) => o !== sp)!.id } : {}),
    ...(dummies ? { dummies: true } : {}),
    ...(opts.guard ? { guardRing: true } : {}),
    ...(dbl ? { doubleGateContact: true } : {}),
  }));
  return unit;
}

export function mosSpec(pdk: Pdk, inst: DeviceInstance, dev: PdkDevice, rules: DrcRules, ground = "0"): MosSpec {
  const lam = rules.lambda;
  const p = paramsOf(dev, inst);
  const fk = fingerKey(dev);
  const m = Math.max(1, Math.round(p.m ?? 1));
  const nf = Math.max(1, Math.round(fk ? p[fk] : 1)) * m;
  const wUm = p.w ?? 1, lUm = p.l ?? (2 * lam) / 1000;
  const pins = { d: pinOfRole(dev, "drain"), g: pinOfRole(dev, "gate"), s: pinOfRole(dev, "source"), b: pinOfRole(dev, "bulk") };
  const net = (pin?: string) => (pin ? inst.conn[pin] ?? "" : "");
  // An unconnected bulk: an NMOS sits on the substrate (ground); a PMOS's well needs a net, and
  // its source is the one that keeps the junctions off. Either way the caller says so.
  const bulk = net(pins.b);
  const b = bulk || (dev.kind === "nmos" ? ground : net(pins.s));
  return {
    id: inst.id,
    device: dev.id,
    kind: dev.kind as "nmos" | "pmos",
    s: net(pins.s),
    d: net(pins.d),
    g: net(pins.g),
    b,
    ...(bulk ? {} : { bulkDefaulted: true }),
    pins,
    nf,
    wf: Math.max(snap((wUm * 1000) / (nf / m)), rules.source === "pdk" ? rules.minWidth.DIFF ?? 3 * lam : 3 * lam),
    L: Math.max(snap(lUm * 1000), rules.source === "pdk" ? rules.minWidth.POLY ?? 2 * lam : 2 * lam),
    wUm,
    lUm,
    m,
  };
}

/** Matched pairs: same device and size, sharing source and bulk. */
export function findPairs(specs: MosSpec[]): [MosSpec, MosSpec][] {
  const used = new Set<string>();
  const pairs: [MosSpec, MosSpec][] = [];
  for (const a of specs) {
    if (used.has(a.id) || a.s === a.d) continue;
    for (const b of specs) {
      if (b === a || used.has(b.id) || b.s === b.d) continue;
      if (a.device !== b.device || a.nf !== b.nf || a.wf !== b.wf || a.L !== b.L || a.s !== b.s || a.b !== b.b) continue;
      if (a.d === b.d) continue;
      if (a.d === b.s || b.d === a.s) continue;
      pairs.push([a, b]);
      used.add(a.id);
      used.add(b.id);
      break;
    }
  }
  return pairs;
}

export function pairOrder(n: number, style: "common-centroid" | "interdigitated"): number[] {
  if (style === "interdigitated") {
    const chunk = n % 2 === 0 ? 2 : 1;
    const out: number[] = [];
    let ia = 0, ib = 0, turn = 0;
    while (ia < n || ib < n) {
      for (let k = 0; k < chunk; k++) {
        if (turn === 0 && ia < n) { out.push(0); ia++; }
        else if (turn === 1 && ib < n) { out.push(1); ib++; }
      }
      turn = 1 - turn;
    }
    return out;
  }
  const a1 = Math.ceil(n / 2), a2 = n - a1;
  return [...Array(a1).fill(0), ...Array(n).fill(1), ...Array(a2).fill(0)];
}

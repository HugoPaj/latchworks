// MOS transistor PCells: a device's fingers (or a matched pair's, common-centroid or
// interdigitated) as one strip with its contacts, gate bars, drain buses, source rail, body tie
// or guard ring and well, and the sizing (`mosSpec`) and pairing that feed it.
// Pure; nothing here names a specific PDK.

import type { DeviceInstance } from "./netlist.ts";
import type { Pdk, PdkDevice } from "./pdk.ts";
import { fingerKey, paramsOf, pinOfRole, tapDistanceFor, type Box, type DrcRules, type LayerName } from "./layout-types.ts";
import { bboxOf, ceil5, grow, snap } from "./layout-spatial.ts";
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
}

/** Guard ring around everything built so far; returns the bulk access column x. */
export function guardRing(g: Builder, kind: "nmos" | "pmos", net: string, devices: string[]) {
  const lam = g.lam;
  const inner = grow(bboxOf(g.shapes.filter((s) => s.layer !== "NWELL")), 4 * lam);
  const w = 4 * lam;
  const sides: Box[] = [
    { x1: inner.x1 - w, y1: inner.y1 - w, x2: inner.x2 + w, y2: inner.y1 },
    { x1: inner.x1 - w, y1: inner.y2, x2: inner.x2 + w, y2: inner.y2 + w },
    { x1: inner.x1 - w, y1: inner.y1, x2: inner.x1, y2: inner.y2 },
    { x1: inner.x2, y1: inner.y1, x2: inner.x2 + w, y2: inner.y2 },
  ];
  const imp: LayerName = kind === "nmos" ? "PIMP" : "NIMP";
  for (const s of sides) {
    g.r("DIFF", s.x1, s.y1, s.x2, s.y2, net, "guard");
    g.r("MET1", s.x1, s.y1, s.x2, s.y2, net, "guard");
    g.r(imp, s.x1 - 2 * lam, s.y1 - 2 * lam, s.x2 + 2 * lam, s.y2 + 2 * lam, undefined, "implant");
    // contacts every 6 lambda along the side
    const horizontal = s.x2 - s.x1 > s.y2 - s.y1;
    const len = horizontal ? s.x2 - s.x1 : s.y2 - s.y1;
    const n = Math.max(1, Math.floor((len - 2 * lam) / (6 * lam)));
    for (let i = 0; i < n; i++) {
      const t = (horizontal ? s.x1 : s.y1) + 2 * lam + i * 6 * lam + lam;
      const x = horizontal ? t : s.x1 + lam;
      const y = horizontal ? s.y1 + lam : t;
      g.r("CONT", x, y, x + 2 * lam, y + 2 * lam, net, "contact");
    }
  }
  const outer = grow(inner, w);
  g.r("GUARD", outer.x1, outer.y1, outer.x2, outer.y2, net, "marker");
  // bulk access from the top-right corner
  const x = inner.x2 + 2 * lam, y = inner.y2 + 2 * lam;
  g.r("VIA1", x - lam, y - lam, x + lam, y + lam, net, "via");
  g.r("MET2", inner.x2, inner.y2, inner.x2 + w, inner.y2 + w, net, "via");
  g.column(net, inner.x2, inner.y2, devices.map((d) => ({ device: d, pin: "b" })));
}

/**
 * A strip of MOS fingers for one device or a matched pair sharing a source. Fingers are
 * vertical poly over a horizontal diffusion; S/D regions get contacts and metal-1 straps;
 * gates are tied by poly bars (above for the first gate net, below for the second); drains
 * run on metal-2 buses; every net leaves on its own metal-2 riser at the top edge.
 */
export function mosStrip(rules: DrcRules, specs: MosSpec[], order: number[], opts: { dummies: boolean; guard: boolean; gateOrder?: string[]; tie?: boolean; doubleGate?: boolean }): Unit {
  const first = specs[0];
  const lam = rules.lambda;
  const g = new Builder(rules, specs.length === 1 ? first.id : undefined);
  const kind = first.kind;
  const L = first.L, h = first.wf;
  const sdW = 6 * lam;
  const gates: string[] = [];
  for (const g0 of opts.gateOrder ?? []) if (!gates.includes(g0) && order.some((i) => specs[i].g === g0)) gates.push(g0);
  for (const i of order) if (!gates.includes(specs[i].g)) gates.push(specs[i].g);
  const source = first.s;
  const drains: string[] = [];
  for (const sp of specs) if (sp.d !== sp.s && !drains.includes(sp.d)) drains.push(sp.d);
  if (gates.length > 2 || drains.length > 2) throw new Error("A MOS strip holds at most two gate nets and two drain nets");
  // RF: a gate bar with contacts at both ends of the fingers, tied by a metal-2 strap on the
  // left (one gate net and one drain net: the bottom side is free for it).
  const dbl = !!opts.doubleGate && gates.length === 1 && drains.length <= 1;

  // Walk the fingers: each finger sits between a source and a drain of its own device.
  type Island = { regions: string[]; fingers: number[] };
  const islands: Island[] = [];
  let cur: Island | null = null;
  for (const i of order) {
    const sp = specs[i];
    const last = cur?.regions[cur.regions.length - 1];
    if (!cur || (last !== sp.s && last !== sp.d)) {
      cur = { regions: [sp.s], fingers: [] };
      islands.push(cur);
    }
    const left = cur.regions[cur.regions.length - 1];
    cur.fingers.push(i);
    cur.regions.push(left === sp.s ? sp.d : sp.s);
  }

  // Diffusion height: fit the contacts and the drain buses (dogbone pads when narrow).
  const need = rules.source === "pdk" ? Math.ceil(((rules.cutSize?.CONT ?? 2 * lam) + 2 * g.enc("CONT", "DIFF", 0)) / 10) * 10 : 6 * lam;
  const ov = h >= need ? 0 : ceil5((need - h) / 2);
  const yBot = -ov, yTop = h + ov;

  // x positions
  type Region = { net: string; x1: number; x2: number; island: number };
  const regions: Region[] = [];
  const fingers: { spec: number; x1: number; x2: number }[] = [];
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
    g.r("DIFF", x0, 0, x, h, undefined, "channel", first.id);
    x += 3 * lam;
  });
  const Xl = 0, Xr = x - 3 * lam;

  const gap = gates.length > 1 ? 5 * lam : 3 * lam;
  const bar0 = { y1: yTop + gap, y2: yTop + gap + 4 * lam };
  const bar1 = { y1: yBot - gap - 4 * lam, y2: yBot - gap };
  // Drain buses: one drain runs across the diffusion; two run above and below it, so the
  // diffusion keeps its drawn width (no widened source/drain beside a gate).
  const busY = drains.length > 1 ? [yTop + 3 * lam, yBot - 3 * lam] : [snap((yBot + yTop) / 2)];
  const railY2 = Math.min((gates.length > 1 || dbl ? bar1.y1 : yBot) - 3 * lam, drains.length > 1 ? busY[1] - 5 * lam : Infinity);
  const railY1 = railY2 - 4 * lam;

  // S/D regions: pads, contacts, straps, bus vias
  const pinsFor = (net: string, role: "s" | "d" | "g" | "b") => specs.filter((sp) => sp[role] === net).map((sp) => ({ device: sp.id, pin: sp.pins[role] ?? role }));
  const regionDevice = (r: Region) => {
    const owners = new Set(fingers.filter((f) => f.x2 === r.x1 || f.x1 === r.x2).map((f) => specs[f.spec].id));
    return owners.size === 1 ? [...owners][0] : undefined;
  };
  for (const r of regions) {
    const dev = regionDevice(r);
    if (ov > 0) g.r("DIFF", r.x1, yBot, r.x2, yTop, r.net, "sd", dev);
    const mid = (r.x1 + r.x2) / 2;
    g.cuts("CONT", { x1: mid - 2 * lam, y1: yBot, x2: mid + 2 * lam, y2: yTop }, r.net);
    const isSource = r.net === source;
    const k = drains.indexOf(r.net);
    const two = !isSource && drains.length > 1;
    g.r("MET1", mid - 2 * lam, isSource ? railY1 : two && k === 1 ? busY[1] - 2 * lam : yBot, mid + 2 * lam, two && k === 0 ? busY[0] + 2 * lam : yTop, r.net, "strap", dev);
    if (!isSource && k >= 0) {
      g.r("VIA1", mid - lam, busY[k] - lam, mid + lam, busY[k] + lam, r.net, "via", dev);
    }
  }

  // Gate fingers and bars
  for (const f of fingers) {
    const sp = specs[f.spec];
    const top = sp.g === gates[0];
    g.r("POLY", f.x1, top ? (dbl ? bar1.y1 : yBot - 2 * lam) : bar1.y1, f.x2, top ? bar0.y2 : yTop + 2 * lam, sp.g, "gate", sp.id);
  }
  const g0Fingers = fingers.filter((f) => specs[f.spec].g === gates[0]);
  const leftCols: { x1: number }[] = [];
  // gate 0: pad column at the far left of the diffusion
  const g0x = dbl ? -8 * lam : -4 * lam;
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
  leftCols.push({ x1: g0x });
  let lx = g0x;
  // drain 1 (second drain net) leaves on the left
  if (drains.length > 1) {
    lx -= 8 * lam;
    const straps = regions.filter((r) => r.net === drains[1]);
    g.r("MET2", lx, busY[1] - 2 * lam, Math.max(...straps.map((r) => (r.x1 + r.x2) / 2 + 2 * lam)), busY[1] + 2 * lam, drains[1], "bus");
    g.column(drains[1], lx, busY[1] - 2 * lam, pinsFor(drains[1], "d"));
  }
  // source: metal-1 rail below, riser on the far left
  lx -= 8 * lam;
  const srcStraps = regions.filter((r) => r.net === source);
  g.r("MET1", lx, railY1, Math.max(...srcStraps.map((r) => (r.x1 + r.x2) / 2 + 2 * lam)), railY2, source, "rail");
  g.via1(lx + 2 * lam, (railY1 + railY2) / 2, source);
  g.column(source, lx, railY1, pinsFor(source, "s"));

  // right side
  let rx = Xr + (opts.dummies ? 4 * lam + L : 3 * lam);
  if (drains.length > 0) {
    const straps = regions.filter((r) => r.net === drains[0]);
    g.r("MET2", Math.min(...straps.map((r) => (r.x1 + r.x2) / 2 - 2 * lam)), busY[0] - 2 * lam, rx + 4 * lam, busY[0] + 2 * lam, drains[0], "bus");
    g.column(drains[0], rx, busY[0] - 2 * lam, pinsFor(drains[0], "d"));
    rx += 8 * lam;
  }
  if (gates.length > 1) {
    const g1Fingers = fingers.filter((f) => specs[f.spec].g === gates[1]);
    g.r("POLY", Math.min(...g1Fingers.map((f) => f.x1)), bar1.y1, rx + 4 * lam, bar1.y2, gates[1], "bar");
    g.contactPad(rx + 2 * lam, (bar1.y1 + bar1.y2) / 2, gates[1]);
    g.via1(rx + 2 * lam, (bar1.y1 + bar1.y2) / 2, gates[1]);
    g.column(gates[1], rx, bar1.y1, pinsFor(gates[1], "g"));
    rx += 8 * lam;
  }

  if (opts.dummies) {
    g.r("POLY", -2 * lam - L, yBot, -2 * lam, yTop, undefined, "dummy");
    g.r("POLY", Xr + 2 * lam, yBot, Xr + 2 * lam + L, yTop, undefined, "dummy");
  }

  const imp: LayerName = kind === "nmos" ? "NIMP" : "PIMP";
  const ie = g.enc("DIFF", imp, 2 * lam);
  g.r(imp, Xl - ie, yBot - ie, Xr + ie, yTop + ie, undefined, "implant");

  const bulk = first.b;
  if (opts.guard) guardRing(g, kind, bulk, specs.map((s) => s.id));
  else if (opts.tie !== false) {
    const ty = snap(h / 2), tx = rx + 2 * lam;
    const tieImp: LayerName = kind === "nmos" ? "PIMP" : "NIMP";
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
    const diff = bboxOf(g.shapes.filter((s) => s.layer === "DIFF"));
    const wb = grow(diff, Math.max(g.enc("DIFF", "NWELL", 5 * lam, "pmos"), ceil5(rules.deviceWell?.[first.device] ?? 0)));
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
    ...(opts.dummies ? { dummies: true } : {}),
    ...(opts.guard ? { guardRing: true } : {}),
    ...(dbl ? { doubleGateContact: true } : {}),
  }));
  return unit;
}

export function mosSpec(pdk: Pdk, inst: DeviceInstance, dev: PdkDevice, rules: DrcRules): MosSpec {
  const lam = rules.lambda;
  const p = paramsOf(dev, inst);
  const fk = fingerKey(dev);
  const m = Math.max(1, Math.round(p.m ?? 1));
  const nf = Math.max(1, Math.round(fk ? p[fk] : 1)) * m;
  const wUm = p.w ?? 1, lUm = p.l ?? (2 * lam) / 1000;
  const pins = { d: pinOfRole(dev, "drain"), g: pinOfRole(dev, "gate"), s: pinOfRole(dev, "source"), b: pinOfRole(dev, "bulk") };
  const net = (pin?: string) => (pin ? inst.conn[pin] ?? "" : "");
  return {
    id: inst.id,
    device: dev.id,
    kind: dev.kind as "nmos" | "pmos",
    s: net(pins.s),
    d: net(pins.d),
    g: net(pins.g),
    b: net(pins.b) || (dev.kind === "nmos" ? "0" : ""),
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

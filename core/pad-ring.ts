// Chip finishing: a pad ring of the foundry's I/O cells and a seal ring around a core.
//
// `generatePadRing` places the package's pad cells (`layout.padRing`, each a fixed foundry cell
// of `layout.cells`) around a core layout: pads where the caller asks, corner cells, filler
// cells that close every gap so the ring's supply rails join by abutment, a bond pad on each
// pad drawn from the package's rules, and the seal ring (`layout.sealRing`) at the die edge. The
// core's nets are wired to the pads' core-side pins and its supply and ground to the ring's
// core rails. The result is one layout cell, the chip, whose `chip` field holds the die and the
// pads: density, fill, LVS and the tapeout bundle read it.
//
// Pure and PDK-agnostic: every cell name, size, pin, layer and distance comes from the package.
//
// The code is split by concern: pad-ring-package.ts (what the package offers, shared lookups),
// pad-ring-drawn.ts (bond pad and seal ring), pad-ring-route.ts (the ring's wiring) and
// pad-ring-lvs.ts (the chip's LVS schematic); this module plans and places the ring and
// re-exports the rest.

import type { Pdk, PdkPadKind, PdkPadRing } from "./pdk.ts";
import { foundryCellLayout } from "./foundry-cells.ts";
import { bboxOf, composePlacement, flattenLayout, overlaps, refBoxOf, SpatialIndex } from "./layout-spatial.ts";
import { LAYER, deriveRules, isLayer, newShapeId, type Box, type ChipPad, type ChipRing, type LayerName, type LayoutCell, type LayoutLabel, type LayoutPin, type LayoutRect, type LayoutRef } from "./layout-types.ts";
import { PAD_SIDES, PAD_SIDE_NAMES, cellWidth, chipFinishing, padRingOf, um, type PadSide } from "./pad-ring-package.ts";
import { bondpadCell, sealRingCell, sealRingDepth } from "./pad-ring-drawn.ts";
import { gap, grow, isVertical, pinApproaches, routeHookups, touchesOrOverlaps, type Hookup } from "./pad-ring-route.ts";

export { PAD_SIDES, PAD_SIDE_NAMES, chipFinishing, type ChipFinishingInfo, type PadSide } from "./pad-ring-package.ts";
export { bondpadCell, sealRingCell, sealRingDepth, sealRingGds } from "./pad-ring-drawn.ts";
export { pinApproaches } from "./pad-ring-route.ts";
export { padNetlistFile, padRingCircuit, readSubckts } from "./pad-ring-lvs.ts";
export { generateRfProbeFrame, removeRfProbeFrame, type RfProbeFrameOptions, type RfProbeFrameResult } from "./pad-ring-rf.ts";

/** One pad the caller asks for. Pads of a side are placed in the order given: left to right on the south and north sides, bottom to top on the east and west. */
export interface PadRequest {
  /** A pad kind of the package (`layout.padRing.kinds`). */
  kind: string;
  side: PadSide;
  /**
   * The core net on the pad's main core pin (signal pads). On a core supply or ground pad, the
   * supply domain it serves: the ring's core rail net (the default), or another of the core's
   * supply or ground nets, which then comes in on its own domain pad (`layout.padRing.domainPad`).
   */
  net?: string;
  /** Nets on the pad's other core pins, by pin name (an output pad's enable, ...). */
  nets?: Record<string, string>;
}

export interface PadRingOptions {
  pads: PadRequest[];
  /** Die size in nm; the smallest die that holds the core and the pads when left out. */
  die?: { width: number; height: number };
  /** Draw the seal ring (default: when the package has one). */
  sealRing?: boolean;
  /** The core's supply and ground nets the ring's core rails carry (default: guessed from the core's ports). */
  supply?: string;
  ground?: string;
  /**
   * Every supply and ground domain of the core (vdda and vddd, vssa and vssd, ...), the rail
   * nets first; default: every port named like a supply or a ground. The others each need a pad
   * of their own: the ring's rails carry one supply and one ground.
   */
  supplies?: string[];
  grounds?: string[];
  /** Name of the chip cell (default `<core>_chip`). */
  name?: string;
}

export interface PadRingResult {
  layout: LayoutCell;
  die: Box;
  /** Sentences about choices the generator made. */
  notes: string[];
}

const SUPPLY_NAME = /^(vdd|vcc|vdda|vddd|avdd|dvdd|vpwr|vccd\d?|vdd\d)$/i;
const SUPPLY_LIKE = /^(vdd|vcc|vpwr|avdd|dvdd)[a-z0-9_]{0,4}$/i;
const GROUND_NAME = /^(vss|gnd|vssa|vssd|agnd|dgnd|vgnd|vssd\d?)$/i;
const GROUND_LIKE = /^(vss|gnd|agnd|dgnd|vgnd)[a-z0-9_]{0,4}$/i;

/** The supply and ground domains of a core: the nets the ring's core rails carry, and every other supply and ground domain. */
export interface CoreSupplies {
  supply?: string;
  ground?: string;
  /** Every supply domain, the rail's first. */
  supplies: string[];
  /** Every ground domain, the rail's first. */
  grounds: string[];
}

/**
 * The core's supply and ground nets: given, else guessed from its ports (and the ground "0"),
 * with every supply and ground domain it has (a core with vdda and vddd has two).
 */
export function coreSupplies(core: LayoutCell, opts: { supply?: string; ground?: string; supplies?: string[]; grounds?: string[] } = {}): CoreSupplies {
  const ports = core.ports;
  const supply = opts.supply ?? opts.supplies?.[0] ?? ports.find((p) => SUPPLY_NAME.test(p)) ?? ports.find((p) => /^v(dd|cc)/i.test(p));
  const ground = opts.ground ?? opts.grounds?.[0] ?? (ports.includes("0") ? "0" : ports.find((p) => GROUND_NAME.test(p)) ?? ports.find((p) => /^(v?ss|gnd)/i.test(p)));
  const domains = (first: string | undefined, given: string[] | undefined, like: RegExp, other: string | undefined) =>
    [...new Set([...(first ? [first] : []), ...(given ?? ports.filter((p) => like.test(p)))])].filter((n) => n !== other && (n === first || ports.includes(n)));
  return { ...(supply ? { supply } : {}), ...(ground ? { ground } : {}), supplies: domains(supply, opts.supplies, SUPPLY_LIKE, ground), grounds: domains(ground, opts.grounds, GROUND_LIKE, supply) };
}

/** The pad kind that brings a further supply or ground domain in on its own: the package's `domainPad`, else its analog signal pad. */
export function domainPadKind(pdk: Pdk): string | undefined {
  const pr = padRingOf(pdk);
  if (pr.domainPad && pr.kinds[pr.domainPad]?.role === "signal" && (pr.kinds[pr.domainPad].core?.length ?? 0) >= 1) return pr.domainPad;
  return Object.entries(pr.kinds).find(([, k]) => k.role === "signal" && /analog/i.test(k.label))?.[0];
}

/**
 * A first pad plan for a core: one signal pad per port on the side nearest to the port's pin,
 * ordered along the side as the pins are, then the ring's supply pads (a core supply, a core
 * ground and the I/O supplies) on the sides with the fewest pads.
 */
export function suggestPads(core: LayoutCell, pdk: Pdk, opts: { supply?: string; ground?: string; supplies?: string[]; grounds?: string[] } = {}): PadRequest[] {
  const pr = padRingOf(pdk);
  const { supply, ground, supplies, grounds } = coreSupplies(core, opts);
  // A further supply or ground domain comes in on a supply or ground pad naming it (generatePadRing gives it its own pad).
  const domainRole = (net: string) => (net !== supply && supplies.includes(net) ? "core-supply" : net !== ground && grounds.includes(net) ? "core-ground" : null);
  const kindOf = (role: PdkPadKind["role"]) => Object.entries(pr.kinds).find(([, k]) => k.role === role)?.[0];
  const signal = Object.entries(pr.kinds).find(([, k]) => k.role === "signal" && /analog/i.test(k.label))?.[0] ?? kindOf("signal");
  const b = core.bbox, mx = (b.x1 + b.x2) / 2, my = (b.y1 + b.y2) / 2;
  const out: (PadRequest & { at: number })[] = [];
  const approaches = pinApproaches(core, pr.route.width);
  const edgeOf = (net: string | undefined) => {
    const pin = net ? core.pins.find((p) => p.net === net) : undefined;
    const side = pin ? approaches.get(pin.net)?.[0] : undefined;
    return pin && side ? { side, at: isVertical(side) ? (pin.x1 + pin.x2) / 2 - mx : (pin.y1 + pin.y2) / 2 - my } : null;
  };
  for (const net of core.ports) {
    if (net === supply || net === ground || !signal) continue;
    const e = edgeOf(net);
    const dr = domainRole(net);
    const dk = dr ? kindOf(dr) : undefined;
    if (e) out.push({ kind: dk && domainPadKind(pdk) ? dk : signal, net, ...e });
  }
  // The core's supply and ground pads go on the side their core pin faces (their tie runs there).
  for (const role of ["core-supply", "core-ground"] as const) {
    const kind = kindOf(role);
    const e = edgeOf(role === "core-supply" ? supply : ground);
    if (kind) out.push({ kind, ...(e ?? { side: "S" as PadSide, at: 0 }) });
  }
  out.sort((p, q) => PAD_SIDES.indexOf(p.side) - PAD_SIDES.indexOf(q.side) || p.at - q.at);
  const pads: PadRequest[] = out.map(({ at: _a, ...p }) => p);
  const count = (s: PadSide) => pads.filter((p) => p.side === s).length;
  for (const role of ["io-supply", "io-ground"] as const) {
    const kind = kindOf(role);
    if (!kind) continue;
    const side = [...PAD_SIDES].sort((p, q) => count(p) - count(q))[0];
    pads.push({ kind, side });
  }
  return pads;
}

// ---------- placement ----------

interface Placed {
  id: string;
  cell: string;
  ref: LayoutRef;
  side?: PadSide;
}

/** The placement of a ring cell whose bond edge lies on `side`, starting `s` along the side, `w` wide. */
function sidePlacement(side: PadSide, s: number, w: number, die: Box, edge: number, depth: number): Pick<LayoutRef, "x" | "y" | "rot"> {
  const L = die.x1 + edge + depth, B = die.y1 + edge + depth;
  if (side === "S") return { x: L + s, y: die.y1 + edge, rot: 0 };
  if (side === "E") return { x: die.x2 - edge, y: B + s, rot: 90 };
  if (side === "N") return { x: L + s + w, y: die.y2 - edge, rot: 180 };
  return { x: die.x1 + edge, y: B + s + w, rot: 270 };
}

const cornerPlacement = (side: PadSide, die: Box, edge: number): Pick<LayoutRef, "x" | "y" | "rot"> =>
  side === "S" ? { x: die.x1 + edge, y: die.y1 + edge, rot: 0 } : side === "E" ? { x: die.x2 - edge, y: die.y1 + edge, rot: 90 } : side === "N" ? { x: die.x2 - edge, y: die.y2 - edge, rot: 180 } : { x: die.x1 + edge, y: die.y2 - edge, rot: 270 };

/** Filler cells (widest first) that make up exactly `gap`, which is a multiple of the site. */
function fillerRun(pdk: Pdk, pr: PdkPadRing, gap: number): string[] {
  const fillers = [...pr.fillers].map((id) => [id, cellWidth(pdk, id)] as const).sort((a, b) => b[1] - a[1]);
  const out: string[] = [];
  let left = gap;
  for (const [id, w] of fillers) while (left >= w) {
    out.push(id);
    left -= w;
  }
  if (left !== 0) throw new Error(`The ${pr.library} fillers cannot close a gap of ${um(gap)} (${um(left)} left over). Make the die a multiple of ${um(pr.site)} larger, or fix the filler list in the package.`);
  return out;
}

/** A ring cell's pin of that name nearest its core edge (a pad's bond pin and its core pin may share a name). */
function innerPin(decl: { pins: { name: string; layer: string; box: [number, number, number, number] }[] }, name: string) {
  return decl.pins.filter((q) => q.name === name).sort((a, b) => b.box[3] - a.box[3])[0];
}

/**
 * Places a pad ring (and the seal ring) around `core`. Throws, saying what to do, when the
 * package has no pad library, a pad kind or net is unknown, the pads do not fit the die, or
 * two connections would cross on one layer.
 */
export function generatePadRing(core: LayoutCell, pdk: Pdk, opts: PadRingOptions): PadRingResult {
  const pr = padRingOf(pdk);
  if (core.chip) throw new Error(`${core.name} is already a chip with a pad ring. Remove its pad ring first (Pad Ring → Remove), then generate again.`);
  const rules = deriveRules(pdk);
  const grid = pdk.layout?.grid && pdk.layout.grid > 0 ? pdk.layout.grid : 5;
  const snap = (v: number) => Math.round(v / grid) * grid;
  const notes: string[] = [];
  const { supply, ground, supplies, grounds } = coreSupplies(core, opts);
  // A supply or ground pad naming another domain than the ring's rails is that domain's own pad.
  const domainKind = domainPadKind(pdk);
  const requested = opts.pads;
  opts = {
    ...opts,
    pads: requested.map((p, i) => {
      const k = pr.kinds[p.kind];
      if (!k || (k.role !== "core-supply" && k.role !== "core-ground") || !p.net) return p;
      const rail = k.role === "core-supply" ? supply : ground;
      if (p.net === rail) {
        const { net: _n, ...rest } = p;
        return rest;
      }
      const domain = k.role === "core-supply" ? supplies : grounds;
      if (!domain.includes(p.net)) throw new Error(`Pad ${i + 1} (${k.label}) serves "${p.net}", which is not one of the core's ${k.role === "core-supply" ? "supply" : "ground"} domains (${domain.join(", ") || "none"}). Pick one of them, or name "${p.net}" among the ${k.role === "core-supply" ? "supplies" : "grounds"}, then generate again.`);
      if (!domainKind) throw new Error(`Pad ${i + 1} (${k.label}) serves ${p.net}, but the ring's core rail carries ${rail ?? "nothing"} and the ${pr.library} library declares no pad to bring a second domain in on its own. Give the package a \`layout.padRing.domainPad\` (a signal pad kind), or use ${rail} for this pad, then generate again.`);
      notes.push(`${p.net} is a ${k.role === "core-supply" ? "supply" : "ground"} domain of its own: the ring's core rail carries ${rail}, so pad ${i + 1} brings ${p.net} in on its own pad (${pr.kinds[domainKind].label.toLowerCase()}) wired to its core pin.`);
      return { kind: domainKind, side: p.side, net: p.net };
    }),
  };
  const withSeal = opts.sealRing ?? !!pdk.layout?.sealRing;
  if (withSeal && !pdk.layout?.sealRing) throw new Error(chipFinishing(pdk).sealRingNote!);
  const H = pr.route.horizontal, V = pr.route.vertical;
  if (!isLayer(H) || !isLayer(V)) throw new Error(`The ${pr.library} routing layers (${H}, ${V}) are not layout layers. Fix layout.padRing.route in the package.`);
  const corePorts = new Set(core.ports);

  // Pads: check the kinds and nets.
  if (!opts.pads.length) throw new Error("Add at least one pad (each core net that leaves the chip needs one, and the ring needs its supply pads), then generate again.");
  const kinds = opts.pads.map((p, i) => {
    const k = pr.kinds[p.kind];
    if (!k) throw new Error(`Pad ${i + 1}: the ${pr.library} library has no pad kind "${p.kind}". Pick one of: ${Object.keys(pr.kinds).join(", ")}.`);
    if (!PAD_SIDES.includes(p.side)) throw new Error(`Pad ${i + 1}: side "${p.side}" is not one of S, E, N, W.`);
    return k;
  });
  for (const req of pr.required ?? []) {
    if (!opts.pads.some((p) => p.kind === req)) {
      const k = pr.kinds[req];
      throw new Error(`The ring needs at least one ${k?.label ?? req} pad (${req}). Add one on any side, then generate again.`);
    }
  }
  const coreRail = (role: "core-supply" | "core-ground") => (role === "core-supply" ? supply : ground);
  for (const [i, k] of kinds.entries()) {
    if (k.role === "core-supply" && !supply) throw new Error(`Pad ${i + 1} (${k.label}) ties the core's supply, but the core has no supply port. Give the core a pin on its supply net (in the app: Pad Ring, Generate the core with supply pins; or add a pin to the schematic and generate the layout again), or name the supply net, then generate again.`);
    if (k.role === "core-ground" && !ground) throw new Error(`Pad ${i + 1} (${k.label}) ties the core's ground, but the core has no ground port. Give the core a pin on its ground net (in the app: Pad Ring, Generate the core with supply pins; or add a pin to the schematic and generate the layout again), or name the ground net, then generate again.`);
  }
  // Every core pin a pad reaches, with its net.
  const padNets: Record<string, string>[] = opts.pads.map((p, i) => {
    const k = kinds[i];
    const nets: Record<string, string> = {};
    const corePins = k.core ?? [];
    corePins.forEach((pin, j) => {
      const n = j === 0 ? p.nets?.[pin] ?? p.net : p.nets?.[pin];
      if (!n) throw new Error(`Pad ${i + 1} (${k.label}) needs a core net on its pin "${pin}". Pick the net in the Pad Ring dialog (or give \`nets.${pin}\`), then generate again.`);
      if (!corePorts.has(n)) throw new Error(`Pad ${i + 1} (${k.label}): the core has no port "${n}". Pick one of its ports (${core.ports.join(", ")}), or add a pin for "${n}" to the core, then generate again.`);
      nets[pin] = n;
    });
    return nets;
  });
  const reached = new Set(padNets.flatMap((n) => Object.values(n)));
  for (const port of core.ports) {
    if (port === supply || port === ground || reached.has(port)) continue;
    const domain = supplies.includes(port) ? "supply" : grounds.includes(port) ? "ground" : null;
    notes.push(domain ? `The core's ${domain} domain ${port} has no pad: add a core ${domain} pad serving ${port} (it comes in on its own pad), then generate again.` : `Core port ${port} has no pad; it stays inside the chip.`);
  }

  // Sizes.
  const depth = pr.depth, edge = pr.edge, site = pr.site;
  const padW = opts.pads.map((p) => cellWidth(pdk, pr.kinds[p.kind].cell));
  const perSide = (s: PadSide) => opts.pads.map((p, i) => ({ p, i })).filter((x) => x.p.side === s);
  // Connections per band, for the channel between ring and core.
  const hookCount: Record<PadSide, number> = { S: 0, E: 0, N: 0, W: 0 };
  const trackW = Math.max(pr.route.width, rules.minWidth[H] ?? 0, rules.minWidth[V] ?? 0);
  const pitch = Math.ceil((trackW + Math.max(pr.route.spacing, rules.minSpacing[H] ?? 0, rules.minSpacing[V] ?? 0) + trackW) / grid) * grid;
  for (const [i, p] of opts.pads.entries()) {
    const n = Object.keys(padNets[i]).length + (kinds[i].tie && (kinds[i].role === "core-supply" || kinds[i].role === "core-ground") ? 1 : 0);
    hookCount[p.side] += n;
  }
  const cb = core.bbox;
  const coreW = cb.x2 - cb.x1, coreH = cb.y2 - cb.y1;
  // Every connection may use the band below or above the core and the band beside it.
  const totalHooks = Object.values(hookCount).reduce((a, b) => a + b, 0);
  const channel = pr.route.margin * 2 + (totalHooks + 1) * pitch;
  const ringInner = (len: number) => len - 2 * (edge + depth);
  const sideNeed = (s: PadSide) => perSide(s).reduce((a, x) => a + padW[x.i], 0);
  const roundUp = (v: number) => Math.ceil(v / site) * site;
  let dieW = roundUp(Math.max(coreW + 2 * channel, sideNeed("S"), sideNeed("N"))) + 2 * (edge + depth);
  let dieH = roundUp(Math.max(coreH + 2 * channel, sideNeed("E"), sideNeed("W"))) + 2 * (edge + depth);
  if (opts.die) {
    const w = Math.round(opts.die.width), h = Math.round(opts.die.height);
    if (w < dieW || h < dieH) throw new Error(`A ${um(w)} × ${um(h)} die is too small for this core and these pads: it needs at least ${um(dieW)} × ${um(dieH)}. Make the die larger or move pads to the emptier sides, then generate again.`);
    if ((w - 2 * (edge + depth)) % site || (h - 2 * (edge + depth)) % site) throw new Error(`The ${pr.library} ring is built of ${um(site)} sites: make the die width and height ${um(2 * (edge + depth))} plus a multiple of ${um(site)} (for example ${um(roundUp(w - 2 * (edge + depth)) + 2 * (edge + depth))} × ${um(roundUp(h - 2 * (edge + depth)) + 2 * (edge + depth))}).`);
    dieW = w;
    dieH = h;
  }
  const die: Box = { x1: 0, y1: 0, x2: dieW, y2: dieH };
  // The core in the middle of the die, on the grid.
  const cx0 = snap((dieW - coreW) / 2 - cb.x1), cy0 = snap((dieH - coreH) / 2 - cb.y1);
  const coreRef: LayoutRef = { id: "CORE", cell: core.name, x: cx0, y: cy0, rot: 0, nets: Object.fromEntries(core.ports.map((p) => [p, p])) };
  const coreBox = refBoxOf(coreRef, cb);

  // Ring cells.
  const library: Record<string, LayoutCell> = { [core.name]: core };
  const refs: LayoutRef[] = [coreRef];
  const placed: Placed[] = [];
  const cellOf = (id: string) => {
    const decl = pdk.layout!.cells![id];
    if (!library[decl.structure]) library[decl.structure] = foundryCellLayout(pdk, id);
    return decl.structure;
  };
  const chipPads: ChipPad[] = [];
  const hookups: Hookup[] = [];
  const bond = withSeal || pr.bondpad ? (pr.bondpad ? bondpadCell(pdk) : null) : null;
  if (bond) library[bond.name] = bond;
  const pins: LayoutPin[] = [];
  const labels: LayoutLabel[] = [];
  const ioNet = (rail: string) => {
    const r = pr.rails[rail];
    if (!r) return rail;
    if (r.role === "core-supply") return supply ?? rail;
    if (r.role === "core-ground") return ground ?? rail;
    return r.net ?? rail;
  };
  for (const side of PAD_SIDES) {
    const L = (isVertical(side) ? dieW : dieH) - 2 * (edge + depth);
    const list = perSide(side);
    const total = list.reduce((a, x) => a + padW[x.i], 0);
    if (total > L) throw new Error(`The ${PAD_SIDE_NAMES[side]} side is ${um(L)} long and its pads need ${um(total)}. Move pads to another side or make the die larger.`);
    // Spread the pads evenly along the side, each on the site grid.
    const starts: number[] = [];
    let prevEnd = 0;
    list.forEach((x, j) => {
      const centre = (L * (j + 0.5)) / list.length;
      let s = Math.round((centre - padW[x.i] / 2) / site) * site;
      s = Math.max(s, prevEnd);
      const after = list.slice(j + 1).reduce((a, y) => a + padW[y.i], 0);
      s = Math.min(s, L - after - padW[x.i]);
      starts.push(s);
      prevEnd = s + padW[x.i];
    });
    // Corner at the start of the side (the south side starts at the lower-left corner, and so on round).
    refs.push({ id: `CORNER_${side}`, cell: cellOf(pr.corner), ...cornerPlacement(side, die, edge) });
    let at = 0;
    const fill = (to: number) => {
      for (const f of fillerRun(pdk, pr, to - at)) {
        const w = cellWidth(pdk, f);
        refs.push({ id: `FILL_${side}${refs.length}`, cell: cellOf(f), ...sidePlacement(side, at, w, die, edge, depth) });
        at += w;
      }
    };
    list.forEach((x, j) => {
      const s = starts[j];
      fill(s);
      const k = kinds[x.i];
      const id = `PAD_${side}${j + 1}`;
      const pl = sidePlacement(side, s, padW[x.i], die, edge, depth);
      const ref: LayoutRef = { id, cell: cellOf(k.cell), ...pl };
      const decl = pdk.layout!.cells![k.cell];
      // The pad's nets: rails, core pins and the bond pad.
      const nets: Record<string, string> = {};
      for (const port of k.ports) {
        if (pr.rails[port]) nets[port] = ioNet(port);
        else if (padNets[x.i][port]) nets[port] = padNets[x.i][port];
      }
      const bondNet = nets[k.bond] ?? `${padNets[x.i][k.core?.[0] ?? ""] ?? id}_pad`;
      nets[k.bond] = bondNet;
      for (const port of k.ports) if (!nets[port]) nets[port] = `${id}/${port}`;
      ref.nets = Object.fromEntries(decl.pins.map((p) => [p.name, nets[p.name] ?? `${id}/${p.name}`]));
      refs.push(ref);
      placed.push({ id, cell: k.cell, ref, side });
      chipPads.push({ id, kind: x.p.kind, side, nets, bond: bondNet });
      // Core connections.
      for (const [pin, net] of Object.entries(padNets[x.i])) {
        const dp = innerPin(decl, pin);
        if (!dp || !isLayer(dp.layer)) throw new Error(`The ${pr.library} cell ${decl.structure} declares no pin "${pin}" on a layout layer. Fix its pins in the package.`);
        const cp = core.pins.find((q) => q.net === net);
        if (!cp) throw new Error(`The core has no pin for its net ${net}. Give ${net} a pin in the core's layout, then generate again.`);
        hookups.push({ net, side, pin: refBoxOf(ref, { x1: dp.box[0], y1: dp.box[1], x2: dp.box[2], y2: dp.box[3] }), layer: dp.layer as LayerName, what: `${id} ${pin}`, core: { ...cp, ...refBoxOf(coreRef, cp) }, band: side });
      }
      if (k.tie && (k.role === "core-supply" || k.role === "core-ground")) {
        const net = coreRail(k.role)!;
        const dp = innerPin(decl, k.tie);
        if (!dp || !isLayer(dp.layer)) throw new Error(`The ${pr.library} cell ${decl.structure} declares no tie pin "${k.tie}". Fix its pins in the package.`);
        const cp = core.pins.find((q) => q.net === net);
        if (!cp) notes.push(`The core has no pin for ${net}, so ${id} is not tied to it. Give ${net} a pin in the core and generate again.`);
        else hookups.push({ net, side, pin: refBoxOf(ref, { x1: dp.box[0], y1: dp.box[1], x2: dp.box[2], y2: dp.box[3] }), layer: dp.layer as LayerName, what: `${id} ${k.tie} (tie)`, core: { ...cp, ...refBoxOf(coreRef, cp) }, band: side });
      }
      // The bond pad, on the pad's bond edge, carrying the chip's terminal.
      if (bond && pr.bondpad) {
        const bpRef: LayoutRef = { id: `BOND_${side}${j + 1}`, cell: bond.name, ...composePlacement(ref, { x: pr.bondpad.x, y: pr.bondpad.y, rot: 0 }), nets: { pad: bondNet } };
        refs.push(bpRef);
        const b = refBoxOf(bpRef, bond.bbox);
        const layer = pr.bondpad.conductor as LayerName;
        pins.push({ name: bondNet, net: bondNet, layer, ...b });
        labels.push({ text: bondNet, layer, x: snap((b.x1 + b.x2) / 2), y: snap((b.y1 + b.y2) / 2) });
      }
      at = s + padW[x.i];
    });
    fill(L);
  }
  // Each connection reaches its core pin from outside the core edge nearest the pin.
  const approaches = pinApproaches(core, trackW);
  const opposite: Record<PadSide, PadSide> = { S: "N", N: "S", E: "W", W: "E" };
  for (const h of hookups) {
    const sides = approaches.get(h.net) ?? [];
    const side = sides.find((s) => s !== opposite[h.side]);
    if (!side) {
      throw new Error(sides.length
        ? `${h.what} is on the ${PAD_SIDE_NAMES[h.side]} side, and the core's ${h.net} pin can only be reached from the ${PAD_SIDE_NAMES[sides[0]]} side. Put that pad on the ${PAD_SIDE_NAMES[sides[0]]} side (or a side next to it), then generate again.`
        : `The core's ${h.net} pin cannot be reached from outside the core: every straight way out on its ${LAYER[h.core.layer].label} crosses other nets. Move the pin to the core's edge (or clear a way out on its layer), then generate again.`);
    }
    h.band = side;
  }

  const wires = routeHookups(hookups, { die, edge, depth, coreBox, H, V, w: trackW, pitch, margin: pr.route.margin, rules, grid });
  // Nothing of ours may cross the core's own shapes on a layer, except on the net itself.
  const flatCore = flattenLayout({ ...core, shapes: core.shapes });
  const coreShapes = flatCore.shapes.filter((s) => s.layer !== "BOUNDARY").map((s) => ({ ...s, ...refBoxOf(coreRef, s) }));
  const coreIdx = new SpatialIndex(coreShapes);
  for (const s of wires) {
    if (!overlaps(s.box, grow(coreBox, rules.minSpacing[s.layer] ?? 0))) continue;
    const space = rules.minSpacing[s.layer] ?? 0;
    for (const c of coreIdx.query(grow(s.box, space))) {
      if (c.layer !== s.layer || (c.net && c.net === s.net) || c.role === "keepout") continue;
      if (gap(c, s.box) >= space && !overlaps(c, s.box)) continue;
      if (!c.net && touchesOrOverlaps(c, s.box)) {
        // A shape of the core without a net that our wire lands on: only the pin's own metal may.
        const pin = core.pins.find((p) => p.net === s.net);
        if (pin && overlaps(refBoxOf(coreRef, pin), c)) continue;
      }
      throw new Error(`The wire from the pad ring to the core's ${s.net} pin would touch the core's ${LAYER[s.layer].label}${c.net ? ` of net ${c.net}` : ""} near (${um(c.x1)}, ${um(c.y1)}). Move the core's ${s.net} pin to the core's edge, or clear the metal above it, then generate again.`);
    }
  }
  // Two of our wires of different nets must keep apart on every layer.
  const own = new SpatialIndex(wires.map((x, i) => ({ ...x.box, i })));
  for (const [i, a] of wires.entries()) {
    const space = rules.minSpacing[a.layer] ?? 0;
    for (const o of own.query(grow(a.box, space))) {
      const b = wires[o.i];
      if (o.i <= i || b.layer !== a.layer || b.net === a.net) continue;
      if (gap(a.box, b.box) >= space) continue;
      throw new Error(`The connections of ${a.net} and ${b.net} would cross on ${LAYER[a.layer].label} near (${um(Math.max(a.box.x1, b.box.x1))}, ${um(Math.max(a.box.y1, b.box.y1))}). Put one of their pads on another side, or swap their order on the side, then generate again.`);
    }
  }

  // Seal ring over the whole die.
  if (withSeal) {
    const seal = sealRingCell(pdk, dieW, dieH);
    library[seal.name] = seal;
    refs.push({ id: "SEALRING", cell: seal.name, x: 0, y: 0, rot: 0 });
    const { side } = sealRingDepth(pdk.layout!.sealRing!);
    const bpLow = pr.bondpad ? Math.min(pr.bondpad.y, 0) : 0;
    if (edge + bpLow < side) throw new Error(`The ${pr.library} ring (edge ${um(edge)}) leaves no room for the seal ring (${um(side)}) and the bond pads. Fix layout.padRing.edge in the package.`);
  }

  const name = (opts.name ?? `${core.name}_chip`).replace(/[^A-Za-z0-9_$]/g, "_");
  const shapes: LayoutRect[] = [
    ...wires.map((x) => ({ id: newShapeId("pr"), layer: x.layer, ...x.box, net: x.net, role: "route" as const })),
    { id: newShapeId("b"), layer: "BOUNDARY", ...die, role: "cell" },
  ];
  const rails = Object.fromEntries(Object.keys(pr.rails).map((r) => [r, ioNet(r)]));
  // Every supply and ground domain with the pads that serve it: the rail's through the ring, the others through their own pads.
  const domainList: NonNullable<ChipRing["domains"]> = [
    ...supplies.map((net) => ({ net, role: "supply" as const })),
    ...grounds.map((net) => ({ net, role: "ground" as const })),
  ].map((d) => ({
    ...d,
    rail: d.net === supply || d.net === ground,
    pads: chipPads.filter((p) => (d.net === supply ? pr.kinds[p.kind]?.role === "core-supply" : d.net === ground ? pr.kinds[p.kind]?.role === "core-ground" : pr.kinds[p.kind]?.role === "signal" && Object.values(p.nets).includes(d.net))).map((p) => p.id),
  }));
  const chip: ChipRing = { die, core: coreRef.id, library: pr.library, pads: chipPads, sealRing: withSeal, ...(supply ? { supply } : {}), ...(ground ? { ground } : {}), rails, ...(domainList.length > 2 || supplies.length > 1 || grounds.length > 1 ? { domains: domainList } : {}) };
  const layout: LayoutCell = {
    name,
    pdk: pdk.id,
    lambda: rules.lambda,
    shapes,
    labels,
    pins,
    devices: [],
    terminals: [],
    ports: [...new Set(pins.map((p) => p.net))],
    bbox: die,
    rules,
    notes: [],
    refs,
    library,
    chip,
  };
  if (!withSeal && pdk.layout?.sealRing) notes.push("No seal ring: draw one before tapeout unless the shuttle adds it.");
  return { layout, die, notes };
}

// ---------- the chip as a whole ----------

/** The core a chip was made around (the layout itself when it is no chip). */
export function chipCore(layout: LayoutCell): LayoutCell {
  if (!layout.chip) return layout;
  const ref = layout.refs?.find((r) => r.id === layout.chip!.core);
  const def = ref ? layout.library?.[ref.cell] : undefined;
  if (!def) throw new Error(`The chip ${layout.name} has lost its core placement. Generate the pad ring again from the core's layout.`);
  return def;
}

/** The pad plan a chip was generated from (to edit it and generate again), in its order along each side. */
export function chipPadRequests(layout: LayoutCell, pdk: Pdk): PadRequest[] {
  const kinds = pdk.layout?.padRing?.kinds ?? {};
  return (layout.chip?.pads ?? []).map((p) => ({ kind: p.kind, side: p.side, ...(kinds[p.kind]?.role === "signal" ? { net: p.bond } : {}) }));
}

/** Removes the pad ring and seal ring: the core layout the chip was made around. */
export function removePadRing(layout: LayoutCell): LayoutCell {
  if (!layout.chip) throw new Error(`${layout.name} has no pad ring to remove.`);
  return chipCore(layout);
}

/** Bounding box of the ring cells around a core (for the panels). */
export function ringBox(layout: LayoutCell): Box | null {
  if (!layout.chip) return null;
  return bboxOf([layout.chip.die]);
}

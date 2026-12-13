// Chip finishing: a pad ring of the foundry's I/O cells and a seal ring around a core.
//
// `generatePadRing` places the package's pad cells (`layout.padRing`, each a fixed foundry cell
// of `layout.cells`) around a core layout: pads where the caller asks, corner cells, filler
// cells that close every gap so the ring's supply rails join by abutment, a bond pad on each
// pad drawn from the package's rules (or the pad cell's own, when the library's cells carry
// one), and the seal ring (`layout.sealRing`) at the die edge. The core's nets are wired to the pads' core-side pins and its supply and ground to the ring's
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
import { bboxOf, composePlacement, refBoxOf } from "./layout-spatial.ts";
import { LAYER, deriveRules, isLayer, newShapeId, spacingBetween, type Box, type ChipPad, type ChipRing, type LayerName, type LayoutCell, type LayoutLabel, type LayoutPin, type LayoutRect, type LayoutRef } from "./layout-types.ts";
import { PAD_SIDES, PAD_SIDE_NAMES, cellSize, cellWidth, chipFinishing, depthOf, drawnPlace, padRingOf, um, type PadSide } from "./pad-ring-package.ts";
import { bondpadCell, sealRingCell, sealRingDepth } from "./pad-ring-drawn.ts";
import { checkRouteWires, isVertical, pinApproaches, routeHookups, type Hookup } from "./pad-ring-route.ts";
import { pushViaStack } from "./layout-via-stack.ts";

export { PAD_SIDES, PAD_SIDE_NAMES, chipFinishing, type ChipFinishingInfo, type PadSide } from "./pad-ring-package.ts";
export { bondpadCell, sealRingCell, sealRingDepth, sealRingGds } from "./pad-ring-drawn.ts";
export { pinApproaches } from "./pad-ring-route.ts";
export { padNetlistFile, padNetlistFiles, padRingCircuit, readSubckts } from "./pad-ring-lvs.ts";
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
  // A port on a hardened macro's pins is digital: its input on the library's digital input pad, its
  // output on the digital output pad (when the library has them; else the analog pad).
  const digital = (dir: "input" | "output") => Object.entries(pr.kinds).find(([, k]) => k.role === "signal" && !/analog/i.test(k.label) && new RegExp(`\\b${dir}\\b`, "i").test(k.label))?.[0];
  const macroDirection = (net: string): "input" | "output" | undefined => {
    const dirs = (core.refs ?? []).flatMap((r) => {
      const known = core.library?.[r.cell]?.foundry?.macro?.pinDirections ?? {};
      return Object.entries(r.nets ?? {}).filter(([pin, n]) => n === net && known[pin]).map(([pin]) => known[pin]);
    });
    if (!dirs.length || dirs.includes("inout")) return undefined;
    if (dirs.includes("output")) return "output";
    // A digital input pad drives its net: only when nothing else in the core (an analog block, a
    // device) is on it, which might drive it too.
    // A transistor's gate only reads its net.
    const drives = (d: LayoutCell["devices"][number]) => Object.entries(d.nets).some(([pin, n]) => n === net && pdk.devices.find((x) => x.id === d.device)?.pins.find((q) => q.name === pin)?.role !== "gate");
    const elsewhere = (core.refs ?? []).some((r) => !core.library?.[r.cell]?.foundry?.macro && Object.values(r.nets ?? {}).includes(net)) || core.devices.some(drives);
    return elsewhere ? undefined : "input";
  };
  const b = core.bbox, mx = (b.x1 + b.x2) / 2, my = (b.y1 + b.y2) / 2;
  const out: (PadRequest & { at: number })[] = [];
  const approaches = pinApproaches(core, pr.route.width);
  // The side a port's pin leaves the core by; a pin with no clear way out still gets the side
  // nearest to it, so generating the ring says what to change instead of leaving the port
  // without a pad.
  const edgeOf = (net: string | undefined) => {
    const pin = net ? core.pins.find((p) => p.net === net) : undefined;
    if (!pin) return null;
    const px = (pin.x1 + pin.x2) / 2, py = (pin.y1 + pin.y2) / 2;
    const nearest = (["S", "E", "N", "W"] as PadSide[]).map((sd) => ({ sd, d: sd === "S" ? py - b.y1 : sd === "N" ? b.y2 - py : sd === "W" ? px - b.x1 : b.x2 - px })).sort((p, q) => p.d - q.d)[0].sd;
    const side = approaches.get(pin.net)?.[0] ?? nearest;
    return { side, at: isVertical(side) ? px - mx : py - my };
  };
  for (const net of core.ports) {
    if (net === supply || net === ground || !signal) continue;
    const e = edgeOf(net);
    const dr = domainRole(net);
    const dk = dr ? kindOf(dr) : undefined;
    const md = macroDirection(net);
    const dg = md ? digital(md) : undefined;
    if (e) out.push({ kind: dk && domainPadKind(pdk) ? dk : (dg ?? signal), net, ...e });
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
  // Every pad kind the ring needs one of.
  for (const kind of pr.required ?? []) {
    if (!pr.kinds[kind] || pads.some((p) => p.kind === kind)) continue;
    pads.push({ kind, side: [...PAD_SIDES].sort((p, q) => count(p) - count(q))[0] });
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

/**
 * The placement of a ring cell whose bond edge lies on `side`, starting `s` along the side, `w`
 * wide. `lo` is where each side starts: past the corner at its low end (the corner's width on
 * the south and east sides, its height on the north and west).
 */
function sidePlacement(side: PadSide, s: number, w: number, die: Box, edge: number, lo: Record<PadSide, number>): Pick<LayoutRef, "x" | "y" | "rot"> {
  const L = die.x1 + edge + lo[side], B = die.y1 + edge + lo[side];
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

type DeclPin = { name: string; layer: string; box: [number, number, number, number] };
const pinBox = (ref: LayoutRef, p: DeclPin): Box => refBoxOf(ref, { x1: p.box[0], y1: p.box[1], x2: p.box[2], y2: p.box[3] });

/** A placed ring cell's pin of that name nearest the core (a pad's bond pin and its core pin may share a name). */
function innerPin(decl: { pins: DeclPin[] }, name: string, ref: LayoutRef, side: PadSide, die: Box) {
  return decl.pins.filter((q) => q.name === name).sort((a, b) => depthOf(pinBox(ref, b), side, die).inner - depthOf(pinBox(ref, a), side, die).inner)[0];
}

/** A placed ring cell's pin of that name nearest the die edge: the bond pad. */
function outerPin(decl: { pins: DeclPin[] }, name: string, ref: LayoutRef, side: PadSide, die: Box) {
  return decl.pins.filter((q) => q.name === name).sort((a, b) => depthOf(pinBox(ref, a), side, die).outer - depthOf(pinBox(ref, b), side, die).outer)[0];
}

/** The sizes a pad plan fixes before anything is placed: what each side needs and the smallest die. */
export interface PadRingSizing {
  /** The smallest die (nm) that holds the core, its wiring channel and the pads. */
  minDie: { width: number; height: number };
  /** What a die side is longer than its run of cells by: both corners and both edges. */
  frame: number;
  /** Ring cells start on multiples of this along a side. */
  site: number;
  /** Filler kept on both sides of every pad and link cell. */
  gap: number;
  /** Each pad's width along its side, in the order of the pads. */
  padW: number[];
  /** The length each side's cells need (pads, link cells and the filler beside them). */
  need: Record<PadSide, number>;
  /** Where each side starts past the corner at its low end. */
  lo: Record<PadSide, number>;
  /** Cells every ring gets one of, and the side they go on. */
  links: string[];
  linkSide: PadSide | null;
  /** The ring wiring's track width and pitch. */
  trackW: number;
  pitch: number;
  /** The tracks the wiring runs along beside each core edge: one per connection from that side's pads, and one per connection that turns the corner to reach a core pin across that edge. */
  tracks: Record<PadSide, number>;
  /** The channel (nm) between each core edge and the ring's core side: the margin, the tracks at their pitch with their vias, and the pads' landings. */
  channel: Record<PadSide, number>;
  /** From the die edge to the ring's core side (nm). */
  ringDepth: number;
  grid: number;
}

/** The core's place on a die (its box in die coordinates): each side keeps its channel, and what is left over is shared evenly. */
export function padRingCoreBox(sizing: PadRingSizing, die: { width: number; height: number }, core: Box): Box {
  const { channel: ch, ringDepth: d, grid } = sizing;
  const w = core.x2 - core.x1, h = core.y2 - core.y1;
  const half = (v: number) => Math.floor(v / 2 / grid) * grid;
  const x1 = d + ch.W + half(die.width - 2 * d - ch.W - ch.E - w);
  const y1 = d + ch.S + half(die.height - 2 * d - ch.S - ch.N - h);
  return { x1, y1, x2: x1 + w, y2: y1 + h };
}

/**
 * The sizes of a pad plan around `core`: each side's need and the smallest die. `pads` name
 * kinds of the package (a supply pad of a further domain already as its domain pad); `opts.supply`
 * and `opts.ground` name the nets the ring's core rails carry (guessed from the core's ports when
 * left out), and `opts.approaches` is the core's `pinApproaches` at the track width when the
 * caller has it. Each
 * side's channel holds what that side carries: the routing follows `routeHookups`, which gives
 * every connection one track beside the core edge of its pads' side and, when it turns the corner
 * to reach its core pin across another edge, one beside that edge too. Throws when the package's
 * ring cells are not declared or its corner is deeper than the ring.
 */
export function padRingSizing(core: LayoutCell, pdk: Pdk, pads: PadRequest[], opts: { supply?: string; ground?: string; approaches?: Map<string, PadSide[]> } = {}): PadRingSizing {
  const pr = padRingOf(pdk);
  const rules = deriveRules(pdk);
  const grid = pdk.layout?.grid && pdk.layout.grid > 0 ? pdk.layout.grid : 5;
  const H = pr.route.horizontal as LayerName, V = pr.route.vertical as LayerName;
  const depth = pr.depth, edge = pr.edge, site = pr.site;
  const padW = pads.map((p) => cellWidth(pdk, pr.kinds[p.kind].cell));
  // The corner: its width lies along the side that starts at it, its height along the side that ends at it.
  const corner = cellSize(pdk, pr.corner);
  const lo: Record<PadSide, number> = { S: corner.w, E: corner.w, N: corner.h, W: corner.h };
  const corners = corner.w + corner.h;
  if (corner.w > depth || corner.h > depth) throw new Error(`The ${pr.library} corner cell (${um(corner.w)} × ${um(corner.h)}) is deeper than the ring (${um(depth)}). Fix layout.padRing.depth in the package: it is the height of the deepest ring cell.`);
  // Cells every ring gets one of (they join rails inside themselves) go on the side with the fewest pads.
  const links = pr.links ?? [];
  const linkW = links.reduce((a, id) => a + cellWidth(pdk, id), 0);
  const perSide = (s: PadSide) => pads.map((p, i) => ({ p, i })).filter((x) => x.p.side === s);
  const ceilG = (v: number) => Math.ceil(v / grid) * grid;
  // The tracks: as wide as the route asks and the layers allow, spaced for long parallel runs (wide-wire spacing included).
  const trackW = Math.max(pr.route.width, rules.minWidth[H] ?? 0, rules.minWidth[V] ?? 0);
  const longTrack = (x: number): Box => ({ x1: x, y1: 0, x2: x + trackW, y2: 1_000_000 });
  const space = Math.max(pr.route.spacing, ...[H, V].map((l) => spacingBetween(rules, l, longTrack(0), longTrack(trackW + 1), { parallelRun: true })));
  const pitch = ceilG(trackW + space + trackW);

  // Every connection, and the core edge it reaches its core pin across (as generatePadRing picks it).
  const rails = coreSupplies(core, { ...(opts.supply ? { supply: opts.supply } : {}), ...(opts.ground ? { ground: opts.ground } : {}) });
  let approaches = opts.approaches;
  const opposite: Record<PadSide, PadSide> = { S: "N", N: "S", E: "W", W: "E" };
  const tracks: Record<PadSide, number> = { S: 0, E: 0, N: 0, W: 0 };
  const padLayers = new Set<LayerName>(), coreLayers = new Set<LayerName>();
  for (const p of pads) {
    const k = pr.kinds[p.kind];
    if (!k || !PAD_SIDES.includes(p.side)) continue;
    const pins = [...new Set(k.core ?? [])].map((pin, j) => ({ pin, net: j === 0 ? p.nets?.[pin] ?? p.net : p.nets?.[pin] }));
    if (k.tie && (k.role === "core-supply" || k.role === "core-ground")) {
      const net = k.role === "core-supply" ? rails.supply : rails.ground;
      if (net && core.pins.some((q) => q.net === net)) pins.push({ pin: k.tie, net });
    }
    const decl = pdk.layout?.cells?.[k.cell];
    for (const { pin, net } of pins) {
      tracks[p.side]++;
      approaches ??= pinApproaches(core, trackW);
      const band = net ? (approaches.get(net) ?? []).find((s) => s !== opposite[p.side]) : undefined;
      if (band && band !== p.side) tracks[band]++;
      // The pad's pin nearest its core edge, and the core pin: the layers the via stacks start from.
      const near = (decl?.pins ?? []).filter((q) => q.name === pin).sort((a, b) => (pr.coreEdge === "bottom" ? a.box[1] - b.box[1] : b.box[3] - a.box[3]))[0];
      if (near && isLayer(near.layer)) padLayers.add(near.layer as LayerName);
      const cp = core.pins.find((q) => q.net === net);
      if (cp) coreLayers.add(cp.layer);
    }
  }
  // How far a via stack's metal reaches from its centre.
  const reachOf = (from: LayerName, to: LayerName) => {
    const added: LayoutRect[] = [];
    pushViaStack(added, 0, 0, from, to, "n", rules, grid);
    return Math.max(0, ...added.map((r) => Math.max(-r.x1, r.x2, -r.y1, r.y2)));
  };
  const half = Math.floor(trackW / 2 / grid) * grid;
  // A pad's landing: on its pin's layer from the ring's core side to a via three track widths in, up to the routing layers.
  const landing = 3 * trackW + Math.max(trackW - half, ...[...padLayers].flatMap((l) => [reachOf(l, V), reachOf(l, H)]));
  // A track's metal: the wire, the via between the routing layers, and the via down to a core pin.
  const trackReach = Math.max(half, trackW - half, reachOf(H, V), ...[...coreLayers].flatMap((l) => [reachOf(H, l), reachOf(V, l)]));
  // Everything that runs between the tracks and the landings: the routing layers, the pads' pin layers, the core pins' layers.
  const gapAll = Math.max(space, ...[...padLayers, ...coreLayers].map((l) => rules.minSpacing[l] ?? 0));
  const channelOf = (n: number) => ceilG(n ? pr.route.margin + (n - 1) * pitch + trackReach + gapAll + landing : pr.route.margin);
  const channel: Record<PadSide, number> = { S: channelOf(tracks.S), E: channelOf(tracks.E), N: channelOf(tracks.N), W: channelOf(tracks.W) };

  const cb = core.bbox;
  const coreW = cb.x2 - cb.x1, coreH = cb.y2 - cb.y1;
  const padNeed = (s: PadSide) => perSide(s).reduce((a, x) => a + padW[x.i], 0);
  const linkSide: PadSide | null = links.length ? [...PAD_SIDES].sort((p, q) => padNeed(p) - padNeed(q))[0] : null;
  // Filler the library wants on both sides of every pad and link (a pad may reach over its outline into its neighbour).
  const gap = Math.ceil(Math.max(0, pr.padGap ?? 0) / site) * site;
  const cellsOn = (s: PadSide) => perSide(s).length + (s === linkSide ? links.length : 0);
  const sideNeed = (s: PadSide) => padNeed(s) + (s === linkSide ? linkW : 0) + (cellsOn(s) ? (cellsOn(s) + 1) * gap : 0);
  const roundUp = (v: number) => Math.ceil(v / site) * site;
  // A side runs between two corners; the core and its channels lie inside the ring's depth.
  const frame = 2 * edge + corners, inside = 2 * depth - corners;
  const need = { S: sideNeed("S"), E: sideNeed("E"), N: sideNeed("N"), W: sideNeed("W") };
  const width = roundUp(Math.max(coreW + channel.W + channel.E + inside, need.S, need.N)) + frame;
  const height = roundUp(Math.max(coreH + channel.S + channel.N + inside, need.E, need.W)) + frame;
  return { minDie: { width, height }, frame, site, gap, padW, need, lo, links, linkSide, trackW, pitch, tracks, channel, ringDepth: edge + depth, grid };
}

/** Why a chosen die (nm) cannot hold this pad plan, with what to do; null when it can. */
export function padRingDieProblem(pdk: Pdk, sizing: PadRingSizing, die: { width: number; height: number }): string | null {
  const pr = padRingOf(pdk);
  const { frame, site, minDie } = sizing;
  const w = Math.round(die.width), h = Math.round(die.height);
  const roundUp = (v: number) => Math.ceil(v / site) * site;
  if (w < minDie.width || h < minDie.height) return `A ${um(w)} × ${um(h)} die is too small for this core and these pads: it needs at least ${um(minDie.width)} × ${um(minDie.height)}. Make the die larger or move pads to the emptier sides, then generate again.`;
  if ((w - frame) % site || (h - frame) % site) return `The ${pr.library} ring is built of ${um(site)} sites: make the die width and height ${um(frame)} plus a multiple of ${um(site)} (for example ${um(roundUp(w - frame) + frame)} × ${um(roundUp(h - frame) + frame)}).`;
  return null;
}

/** Where each cell of a side starts: spread evenly along the side's length `L`, on the site grid, `gap` apart and from the corners. */
export function spreadOnSide(L: number, widths: number[], gap: number, site: number): number[] {
  const starts: number[] = [];
  let prevEnd = gap;
  widths.forEach((w, j) => {
    const centre = (L * (j + 0.5)) / widths.length;
    let s = Math.round((centre - w / 2) / site) * site;
    s = Math.max(s, prevEnd);
    const after = widths.slice(j + 1).reduce((a, y) => a + y + gap, 0) + gap;
    s = Math.min(s, L - after - w);
    starts.push(s);
    prevEnd = s + w + gap;
  });
  return starts;
}

/**
 * Places a pad ring (and the seal ring) around `core`. Throws, saying what to do, when the
 * package has no pad library, a pad kind or net is unknown, the pads do not fit the die, or
 * two connections would cross on one layer.
 */
export function generatePadRing(core: LayoutCell, pdk: Pdk, opts: PadRingOptions): PadRingResult {
  const pr = padRingOf(pdk);
  if (core.chip) throw new Error(`${core.name} is already a chip with a pad ring. Remove its pad ring first (Pad Ring → Remove), then generate again.`);
  if (core.harness) throw new Error(`${core.name} is placed in the ${core.harness.label}, whose shuttle provides the pads. Take the core out of the harness first (Shuttle Harness → Remove), then generate the pad ring.`);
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
  const sizing = padRingSizing(core, pdk, opts.pads, { ...(supply ? { supply } : {}), ...(ground ? { ground } : {}) });
  const { padW, lo, links, linkSide, gap, frame, trackW, pitch } = sizing;
  const perSide = (s: PadSide) => opts.pads.map((p, i) => ({ p, i })).filter((x) => x.p.side === s);
  const cb = core.bbox;
  let dieW = sizing.minDie.width, dieH = sizing.minDie.height;
  if (opts.die) {
    const w = Math.round(opts.die.width), h = Math.round(opts.die.height);
    const problem = padRingDieProblem(pdk, sizing, { width: w, height: h });
    if (problem) throw new Error(problem);
    dieW = w;
    dieH = h;
  }
  const die: Box = { x1: 0, y1: 0, x2: dieW, y2: dieH };
  // The core in the middle of what its channels leave, on the grid.
  const placed0 = padRingCoreBox(sizing, { width: dieW, height: dieH }, cb);
  const cx0 = snap(placed0.x1 - cb.x1), cy0 = snap(placed0.y1 - cb.y1);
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
  // A ring cell where the generator's frame puts it (the library may draw its cells the other way up).
  const ringRef = (id: string, cell: string, at: Pick<LayoutRef, "x" | "y" | "rot">): LayoutRef => ({ id, cell: cellOf(cell), ...composePlacement(at, drawnPlace(pdk, pr, cell)) });
  // Each terminal once: several pads of one supply share its name; any other name twice gets a number.
  const terminals = new Map<string, number>();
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
    const L = (isVertical(side) ? dieW : dieH) - frame;
    // The side's pads in order, then the cells every ring gets one of.
    const list: { i: number; w: number; link?: string }[] = [...perSide(side).map((x) => ({ i: x.i, w: padW[x.i] })), ...(side === linkSide ? links.map((id) => ({ i: -1, w: cellWidth(pdk, id), link: id })) : [])];
    const total = list.reduce((a, x) => a + x.w, 0) + (list.length ? (list.length + 1) * gap : 0);
    if (total > L) throw new Error(`The ${PAD_SIDE_NAMES[side]} side is ${um(L)} long and its pads need ${um(total)}${gap ? ` (with ${um(gap)} of filler beside each)` : ""}. Move pads to another side or make the die larger.`);
    const starts = spreadOnSide(L, list.map((x) => x.w), gap, site);
    // Corner at the start of the side (the south side starts at the lower-left corner, and so on round).
    refs.push(ringRef(`CORNER_${side}`, pr.corner, cornerPlacement(side, die, edge)));
    let at = 0;
    const fill = (to: number) => {
      for (const f of fillerRun(pdk, pr, to - at)) {
        const w = cellWidth(pdk, f);
        refs.push(ringRef(`FILL_${side}${refs.length}`, f, sidePlacement(side, at, w, die, edge, lo)));
        at += w;
      }
    };
    list.forEach((x, j) => {
      const s = starts[j];
      fill(s);
      if (x.link) {
        // The rails' nets come from the ring (`chip.rails`); the cell joins some of them inside itself.
        refs.push(ringRef(`LINK_${side}${refs.length}`, x.link, sidePlacement(side, s, x.w, die, edge, lo)));
        at = s + x.w;
        return;
      }
      const k = kinds[x.i];
      const id = `PAD_${side}${j + 1}`;
      const ref = ringRef(id, k.cell, sidePlacement(side, s, padW[x.i], die, edge, lo));
      const decl = pdk.layout!.cells![k.cell];
      // The pad's nets: rails, core pins and the bond pad.
      const nets: Record<string, string> = {};
      for (const port of k.ports) {
        if (pr.rails[port]) nets[port] = ioNet(port);
        else if (padNets[x.i][port]) nets[port] = padNets[x.i][port];
      }
      // The terminal: the bond pin's own net when it is a rail or core pin of the cell. A bond pin
      // of its own is a net of its own, joined to the rail or the core pin only inside the cell:
      // named after the rail a supply pad feeds, else after the core net, with "_pad".
      let bondNet: string | undefined = nets[k.bond];
      if (!bondNet) {
        const base = `${k.rail && pr.rails[k.rail] ? k.rail.toLowerCase() : padNets[x.i][k.core?.[0] ?? ""] ?? id}_pad`;
        const n = (terminals.get(base) ?? 0) + 1;
        terminals.set(base, n);
        bondNet = n > 1 ? `${base}${n}` : base;
      }
      nets[k.bond] = bondNet;
      for (const port of k.ports) if (!nets[port]) nets[port] = `${id}/${port}`;
      ref.nets = Object.fromEntries(decl.pins.map((p) => [p.name, nets[p.name] ?? `${id}/${p.name}`]));
      refs.push(ref);
      placed.push({ id, cell: k.cell, ref, side });
      chipPads.push({ id, kind: opts.pads[x.i].kind, side, nets, bond: bondNet });
      // Core connections.
      for (const [pin, net] of Object.entries(padNets[x.i])) {
        const dp = innerPin(decl, pin, ref, side, die);
        if (!dp || !isLayer(dp.layer)) throw new Error(`The ${pr.library} cell ${decl.structure} declares no pin "${pin}" on a layout layer. Fix its pins in the package.`);
        const cp = core.pins.find((q) => q.net === net);
        if (!cp) throw new Error(`The core has no pin for its net ${net}. Give ${net} a pin in the core's layout, then generate again.`);
        hookups.push({ net, side, pin: pinBox(ref, dp), layer: dp.layer as LayerName, what: `${id} ${pin}`, core: { ...cp, ...refBoxOf(coreRef, cp) }, band: side });
      }
      if (k.tie && (k.role === "core-supply" || k.role === "core-ground")) {
        const net = coreRail(k.role)!;
        const dp = innerPin(decl, k.tie, ref, side, die);
        if (!dp || !isLayer(dp.layer)) throw new Error(`The ${pr.library} cell ${decl.structure} declares no tie pin "${k.tie}". Fix its pins in the package.`);
        const cp = core.pins.find((q) => q.net === net);
        if (!cp) notes.push(`The core has no pin for ${net}, so ${id} is not tied to it. Give ${net} a pin in the core and generate again.`);
        else hookups.push({ net, side, pin: pinBox(ref, dp), layer: dp.layer as LayerName, what: `${id} ${k.tie} (tie)`, core: { ...cp, ...refBoxOf(coreRef, cp) }, band: side });
      }
      // The bond pad, on the pad's bond edge, carrying the chip's terminal.
      if (bond && pr.bondpad) {
        const bpRef: LayoutRef = { id: `BOND_${side}${j + 1}`, cell: bond.name, ...composePlacement(ref, { x: pr.bondpad.x, y: pr.bondpad.y, rot: 0 }), nets: { pad: bondNet } };
        refs.push(bpRef);
        const b = refBoxOf(bpRef, bond.bbox);
        const layer = pr.bondpad.conductor as LayerName;
        pins.push({ name: bondNet, net: bondNet, layer, ...b });
        labels.push({ text: bondNet, layer, x: snap((b.x1 + b.x2) / 2), y: snap((b.y1 + b.y2) / 2) });
      } else if (!pr.bondpad) {
        // The pad cell carries its own bond pad: its bond pin is the chip's terminal.
        const bp = outerPin(decl, k.bond, ref, side, die);
        if (!bp || !isLayer(bp.layer)) throw new Error(`The ${pr.library} cell ${decl.structure} declares no bond pin "${k.bond}" on a layout layer, and the library declares no bond pad to draw. Give the cell's ${k.bond} pin its rectangle under layout.cells.${k.cell}.pins, or add layout.padRing.bondpad to the package.`);
        const b = pinBox(ref, bp);
        const layer = bp.layer as LayerName;
        pins.push({ name: bondNet, net: bondNet, layer, ...b });
        labels.push({ text: bondNet, layer, x: snap((b.x1 + b.x2) / 2), y: snap((b.y1 + b.y2) / 2) });
      }
      at = s + x.w;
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
  checkRouteWires(wires, core, coreRef, coreBox, rules, "the pad ring");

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
  if (!pdk.layout?.sealRing) notes.push(`No seal ring. ${chipFinishing(pdk).sealRingNote}`);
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
  // A signal pad's net is the one on its first core pin (its terminal may carry another name).
  return (layout.chip?.pads ?? []).map((p) => ({ kind: p.kind, side: p.side, ...(kinds[p.kind]?.role === "signal" ? { net: p.nets[kinds[p.kind].core?.[0] ?? ""] ?? p.bond } : {}) }));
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

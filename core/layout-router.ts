// Design-rule-driven (DRD) interactive routing: spacing halos and snap-to-minimum-spacing for a
// shape being drawn or moved, an obstacle-aware A* router over the metal stack with multi-cut
// via stacks, and the analog routing modes: differential pairs, symmetry-mirrored routes, buses
// and shield wires. Everything process-specific comes from the layout's `DrcRules` (widths,
// spacings, cut sizes, enclosures): nothing here names a specific PDK.
// Pure: no DOM, no Node; the app, the CLI and the tests share it.

import { LAYER, METAL_STACK, newShapeId, clearanceOf, pointExtentProblem, spacingBetween, type Box, type LayerName, type LayoutCell, type LayoutRect, type NetConstraint, type SymmetryConstraint } from "./layout-types.ts";
import { bboxOf, flattenLayout, grow, overlaps, SpatialIndex, subtract } from "./layout-spatial.ts";
import { extractLayout } from "./layout-extract.ts";
import { antennaRules, runDrc, type DrcViolation } from "./layout-drc.ts";
import { addRouteSegment, defaultRouteWidth, type RouteSegmentOptions } from "./layout-route.ts";
import { layerIndexInStack, pushViaStack } from "./layout-via-stack.ts";
import { withUpdatedBounds } from "./layout-instance.ts";

export interface Pt {
  x: number;
  y: number;
}

const gridOf = (layout: Pick<LayoutCell, "rules">) => (layout.rules.grid && layout.rules.grid > 0 ? layout.rules.grid : 5);
const snapTo = (v: number, g: number) => Math.round(v / g) * g || 0;
const ceilTo = (v: number, g: number) => Math.ceil(v / g) * g || 0;
const um = (nm: number) => `${(nm / 1000).toFixed(3).replace(/\.?0+$/, "") || "0"} µm`;

/** Euclidean gap between two boxes (0 when they touch or overlap). */
export function boxGap(a: Box, b: Box): number {
  const dx = Math.max(0, Math.max(a.x1, b.x1) - Math.min(a.x2, b.x2));
  const dy = Math.max(0, Math.max(a.y1, b.y1) - Math.min(a.y2, b.y2));
  return Math.hypot(dx, dy);
}

/** The metal layers this layout's rules define, bottom to top: the stack a router may use. */
export function routingStack(layout: Pick<LayoutCell, "rules">): LayerName[] {
  return METAL_STACK.filter((l) => layout.rules.minWidth[l] !== undefined);
}

/** The width a routed wire gets on a layer: the given width (at least the layer's minimum) or the default routing width, on the grid. */
export function routeWidthOn(layout: Pick<LayoutCell, "lambda" | "rules">, layer: LayerName, width?: number): number {
  const g = gridOf(layout);
  const want = width !== undefined ? Math.max(width, layout.rules.minWidth[layer] ?? 0) : defaultRouteWidth(layout, layer);
  return Math.max(g, width !== undefined ? ceilTo(want, g) : snapTo(want, g));
}

/** The base name of an extracted net ("out#2", an open island of out, is out). */
const baseNet = (n: string | undefined) => (n ? n.replace(/#\d+$/, "") : n);

/**
 * Who owns which net: a shape's extracted net, else the net it was drawn for. Built once per
 * layout; works on the flattened layout (ids of placed shapes are `X1/...`).
 */
export function shapeNets(layout: LayoutCell, extraction?: ReturnType<typeof extractLayout>): { flat: LayoutCell; netOf: (s: LayoutRect) => string | undefined } {
  const flat = flattenLayout(layout);
  let ex: ReturnType<typeof extractLayout> | null = extraction ?? null;
  if (!ex) {
    try {
      ex = extractLayout(layout);
    } catch {
      ex = null;
    }
  }
  const netOf = (s: LayoutRect) => {
    const n = ex?.netOfShape.get(s.id);
    if (n && !/^net\d+$/.test(n) && n !== "?") return baseNet(n);
    return s.net ?? (n && n !== "?" ? n : undefined);
  };
  return { flat, netOf };
}

const isObstacleShape = (s: LayoutRect) => s.layer !== "BOUNDARY" && s.role !== "pin";

// ---------- DRD halos and snap ----------

export interface DrdHalo {
  /** The other-net shape the halo is around. */
  shape: string;
  net?: string;
  layer: LayerName;
  box: Box;
  /** The shape grown by the layer's minimum spacing: keep the moving shape outside it. */
  halo: Box;
}

export interface DrdResult {
  /** Halos of the other-net shapes near the moving box. */
  halos: DrdHalo[];
  /** The moving box after the snap (unchanged when nothing was within reach). */
  box: Box;
  dx: number;
  dy: number;
  snapped: boolean;
  /** Halos the box still intrudes on after the snap (each one a spacing violation). */
  violations: DrdHalo[];
  /** The minimum spacing on the layer (nm). */
  spacing: number;
}

export interface DrdOptions {
  /** Snap when an edge is within this distance of a legal position (default: the layer's spacing). */
  snapNm?: number;
  /** Halos are shown for obstacles within this distance (default: 4 x spacing plus the box size). */
  reachNm?: number;
  /** Shapes to leave out (the ones being moved). */
  ignore?: Iterable<string>;
  /** A net resolver from `shapeNets`, to avoid extracting again on every mouse move. */
  nets?: ReturnType<typeof shapeNets>;
  /** The shapes to consider (on `layer`, near the box: from a spatial index); all of the layout's when left out. */
  candidates?: LayoutRect[];
}

/**
 * Design-rule-driven editing: the spacing halos of the other-net shapes on `layer` around a box
 * being drawn or moved, and the box snapped so its edges sit exactly at the minimum spacing from
 * a nearby halo when within the snap distance (the one that clears the most halos with the least
 * move). Same-net shapes have no halo: touching them connects.
 */
export function drdSnapAndHalos(layout: LayoutCell, movingBox: Box, layer: LayerName, net?: string, opts: DrdOptions = {}): DrdResult {
  const g = gridOf(layout);
  const spacing = layout.rules.minSpacing[layer] ?? layout.rules.minWidth[layer] ?? 3 * layout.lambda;
  const isCut = LAYER[layer].kind === "cut";
  const { flat, netOf } = opts.nets ?? shapeNets(layout);
  const pool = opts.candidates ?? flat.shapes;
  const ignore = new Set(opts.ignore ?? []);
  const size = Math.max(movingBox.x2 - movingBox.x1, movingBox.y2 - movingBox.y1);
  const reach = opts.reachNm ?? 4 * spacing + size;
  const snapNm = opts.snapNm ?? spacing;
  const near = grow(movingBox, reach);
  const halos: DrdHalo[] = [];
  for (const s of pool) {
    if (s.layer !== layer || !isObstacleShape(s) || ignore.has(s.id) || !overlaps(s, near)) continue;
    const n = netOf(s);
    // Cuts keep their spacing whatever their net; other layers only from other nets.
    if (!isCut && net && n && baseNet(n) === baseNet(net)) continue;
    // A wide shape (or a wide moving box) keeps the wide-wire spacing.
    const sp = isCut ? spacing : Math.max(spacing, spacingBetween(layout.rules, layer, s, movingBox));
    halos.push({ shape: s.id, ...(n ? { net: n } : {}), layer, box: { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }, halo: grow(s, sp) });
  }
  const intrudes = (b: Box) => halos.filter((h) => boxGap(b, h.box) < h.box.x1 - h.halo.x1);
  const shift = (b: Box, dx: number, dy: number): Box => ({ x1: b.x1 + dx, y1: b.y1 + dy, x2: b.x2 + dx, y2: b.y2 + dy });
  const xs = new Set<number>([0]), ys = new Set<number>([0]);
  const m = movingBox;
  for (const h of halos) {
    const hb = h.halo;
    if (m.y1 < hb.y2 && hb.y1 < m.y2) {
      for (const d of [hb.x2 - m.x1, hb.x1 - m.x2]) if (Math.abs(d) <= snapNm) xs.add(ceilTo(Math.abs(d), g) * Math.sign(d));
    }
    if (m.x1 < hb.x2 && hb.x1 < m.x2) {
      for (const d of [hb.y2 - m.y1, hb.y1 - m.y2]) if (Math.abs(d) <= snapNm) ys.add(ceilTo(Math.abs(d), g) * Math.sign(d));
    }
  }
  let best = { dx: 0, dy: 0, bad: intrudes(m).length, cost: 0 };
  for (const dx of xs)
    for (const dy of ys) {
      if (!dx && !dy) continue;
      const bad = intrudes(shift(m, dx, dy)).length;
      const cost = Math.abs(dx) + Math.abs(dy);
      if (bad < best.bad || (bad === best.bad && best.bad > 0 && cost < best.cost)) best = { dx, dy, bad, cost };
    }
  // A snap that clears nothing is no snap; a snap toward a halo edge when the box is already clear
  // is offered only when it lands exactly at the spacing (a "magnet" to the legal minimum).
  if (best.bad === intrudes(m).length && (best.dx || best.dy)) best = { dx: 0, dy: 0, bad: best.bad, cost: 0 };
  if (!best.dx && !best.dy && best.bad === 0) {
    let magnet: { dx: number; dy: number; cost: number } | null = null;
    for (const dx of xs)
      for (const dy of ys) {
        if ((dx && dy) || (!dx && !dy)) continue;
        const b = shift(m, dx, dy);
        if (intrudes(b).length) continue;
        const touching = halos.some((h) => Math.abs(boxGap(b, h.box) - spacing) < g / 2 + 1e-9);
        const cost = Math.abs(dx) + Math.abs(dy);
        if (touching && (!magnet || cost < magnet.cost)) magnet = { dx, dy, cost };
      }
    if (magnet) best = { ...magnet, bad: 0 };
  }
  const box = shift(m, best.dx, best.dy);
  return { halos, box, dx: best.dx, dy: best.dy, snapped: !!(best.dx || best.dy), violations: intrudes(box), spacing };
}

// ---------- A* assisted router ----------

export interface AssistRouteOptions {
  net: string;
  from: Pt;
  to: Pt;
  /** Layer of the shape at `from` (a metal, poly or diffusion): a via stack joins it. */
  startLayer: LayerName;
  endLayer: LayerName;
  /** Wire width (nm) on every routing layer; at least each layer's minimum. Default: the routing width. */
  width?: number;
  /** Metal layers the router may use (default: metal 1 up to metal 3, or the higher end layer). */
  allowedLayers?: LayerName[];
  /** Upper bound on lattice nodes (default 300 000); a coarser lattice is used beyond it. */
  maxNodes?: number;
  /**
   * With `width`: when the wire cannot leave `from` or reach `to` at that width (a terminal
   * narrower than it, among other nets' metal), start and end at the layer's routing width and
   * widen to `width` as soon as the wire is clear, within a taper of at most twice the width
   * (at least 2 µm) of each end. The result lists the tapers (`tapers`).
   */
  taper?: boolean;
  /**
   * How much longer than the Manhattan distance between its ends a route may be when it has to go
   * round what blocks the direct way (nm). The router searches a window around the two ends
   * first; only when nothing routes there does it widen the window to the obstacles in the way,
   * then to this bound, so the shortest legal path within it is found. Default: twice the
   * distance, and at least 96 routing pitches. 0 keeps to the window around the ends.
   */
  maxDetour?: number;
  /**
   * Skip the window around the ends, which the caller already found holds no path (a result with
   * `onlyRound`), and search the ways round straight away (within `maxDetour`, which must not be 0).
   */
  goRound?: boolean;
}

/** Where a tapered route changes width (`AssistRouteOptions.taper`). */
export interface RouteTaper {
  at: Pt;
  layer: LayerName;
  /** Which end of the route the taper serves. */
  end: "start" | "end";
  fromWidthNm: number;
  toWidthNm: number;
}

export interface AssistRouteResult {
  ok: boolean;
  segments: RouteSegmentOptions[];
  /** What happened, and what to do when it failed. */
  message: string;
  lengthNm: number;
  vias: number;
  layers: LayerName[];
  /** Built-in DRC violations the route would add (empty when ok). */
  problems: DrcViolation[];
  /** The routing pitch the lattice used (nm). */
  pitch: number;
  /** Where the route narrows to reach a terminal and widens again (with `taper`); empty when it runs at its width throughout. */
  tapers?: RouteTaper[];
  /**
   * Set when the route had to leave the window around its ends to go round what blocks the
   * direct way: how much longer it is than the Manhattan distance between them (nm).
   */
  detourNm?: number;
  /**
   * Set on a failure where nothing joined the ends in the window around them, though neither end
   * is closed in and the DRC refused nothing: only a route that goes round could make it
   * (`maxDetour` 0 kept it from trying). Retry with `goRound` to skip that window.
   */
  onlyRound?: boolean;
}

class MinHeap {
  private k: number[] = [];
  private v: number[] = [];
  get size() {
    return this.k.length;
  }
  push(key: number, val: number) {
    const k = this.k, v = this.v;
    let i = k.length;
    k.push(key);
    v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p];
      v[i] = v[p];
      i = p;
    }
    k[i] = key;
    v[i] = val;
  }
  pop(): number {
    const k = this.k, v = this.v;
    const top = v[0];
    const lk = k.pop()!, lv = v.pop()!;
    if (k.length) {
      let i = 0;
      const n = k.length;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i, mk = lk;
        if (l < n && k[l] < mk) (m = l), (mk = k[l]);
        if (r < n && k[r] < mk) m = r;
        if (m === i) break;
        k[i] = k[m];
        v[i] = v[m];
        i = m;
      }
      k[i] = lk;
      v[i] = lv;
    }
    return top;
  }
}

/** Pad half-sizes a via stack between two layers takes on each layer, and its cut boxes (relative to its centre). */
function viaFootprint(layout: LayoutCell, a: LayerName, b: LayerName, width: number | undefined): { pads: Map<LayerName, Box>; cuts: { layer: LayerName; box: Box }[] } {
  const tmp: LayoutRect[] = [];
  pushViaStack(tmp, 0, 0, a, b, "", layout.rules, gridOf(layout), width !== undefined ? { width } : {});
  const pads = new Map<LayerName, Box>();
  const cuts: { layer: LayerName; box: Box }[] = [];
  for (const s of tmp) {
    if (LAYER[s.layer].kind === "cut") cuts.push({ layer: s.layer, box: { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 } });
    else {
      const p = pads.get(s.layer);
      pads.set(s.layer, p ? bboxOf([p, s]) : { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 });
    }
  }
  return { pads, cuts };
}

/** How near its ends (in routing pitches) a route kept off a metal for the antenna rule may still use it. */
const ANTENNA_REACH = 3;

const metalOrMet1 = (stack: LayerName[], l: LayerName): LayerName => (stack.includes(l) ? l : stack[0]);

/**
 * Routes `net` from `from` to `to` around the other nets' shapes on a track lattice over the
 * allowed metal layers (A*: wire length, a cost per via and per bend, a penalty for running
 * against a layer's preferred direction). Layer changes get DRC-clean via stacks (a cut array on
 * a wide wire). The result is the `addRouteSegment` calls that draw it, checked with the
 * built-in DRC: `ok` is false, with the reason, when no route was found or it would add a
 * violation.
 *
 * The search keeps to a window around the two ends. Only when no path is found there (not when
 * one is found that the DRC refuses) does it search again in a window grown to the obstacles
 * between the ends, then to `maxDetour`: a route that has to go round a large block is found
 * that way, with `detourNm`, and one longer than the bound is refused with what to do. It does
 * not go round when an end is closed in (the search from it never reaches the window's edge), and
 * going round it leaves out every point no path within the bound can pass. A route the DRC refuses
 * only for the process antenna is searched again climbing above the flagged metal near its ends
 * (`withAntennaJump`).
 */
export function assistRoute(layout: LayoutCell, opts: AssistRouteOptions): AssistRouteResult {
  // The lattice is laid between the ends: ends past any die would make one too large to hold.
  const far = pointExtentProblem("The route's start", opts.from) ?? pointExtentProblem("The route's end", opts.to);
  if (far) return { ok: false, segments: [], message: far, lengthNm: 0, vias: 0, layers: [], problems: [], pitch: 0, tapers: [] };
  const nearOf = () => withAntennaJump(layout, opts, routeTapered(layout, opts, false), false);
  const near = opts.goRound && opts.maxDetour !== 0 ? null : nearOf();
  if (near && (near.res.ok || near.found || near.far || near.enclosed)) return near.res;
  if (near && opts.maxDetour === 0) return { ...near.res, onlyRound: true };
  const wide = routeTapered(layout, opts, true);
  // Nothing wider could be searched (the bound is within the first window, or every wider window is
  // too large for the lattice): the first window's result.
  if (wide.skipped) return (near ?? nearOf()).res;
  return withAntennaJump(layout, opts, wide, true).res;
}

/**
 * A route the DRC refuses only for the process antenna (a long run on a low metal that reaches a
 * gate before any diffusion joins it) is searched again with that metal, and every one below it,
 * allowed only within a few pitches of either end: the long stretch then runs on the next metal
 * up, which is built after the far end's diffusion (or pin) has joined the net. A cumulative rule
 * (the metals summed) is not helped by a jump and is left as it is.
 */
function withAntennaJump(layout: LayoutCell, opts: AssistRouteOptions, first: LatticeAttempt, wide: boolean): LatticeAttempt {
  const p = first.res.problems;
  if (first.res.ok || !first.found || !p.length || p.some((v) => v.rule !== "antenna")) return first;
  const stack = routingStack(layout);
  const rules = antennaRules(layout.rules);
  if (p.some((v) => !v.layer || !stack.includes(v.layer) || rules.find((r) => r.layer === v.layer)?.cumulative)) return first;
  const below = p.map((v) => v.layer!).reduce((a, b) => (stack.indexOf(b) > stack.indexOf(a) ? b : a));
  const upper = stack[stack.indexOf(below) + 1];
  const tell = (why: string): LatticeAttempt => ({ ...first, res: { ...first.res, message: `${first.res.message} ${why}` } });
  if (!upper) return tell(`There is no metal above ${LAYER[below].label} to jump to: add an antenna diode on the net beside the gate.`);
  if (opts.allowedLayers?.length && !opts.allowedLayers.includes(upper)) return tell(`Allow ${LAYER[upper].label} so the router can run the long stretch above ${LAYER[below].label}.`);
  const again = routeTapered(layout, opts, wide, below);
  if (again.res.ok) return { ...again, res: { ...again.res, message: `${again.res.message} It stays above ${LAYER[below].label} except near its ends, for the antenna rule at the gate.` } };
  return tell(`Climbing to ${LAYER[upper].label} near its ends did not clear it either: ${again.res.message}`);
}

/** One search, with `found` when A* reached the end (whether or not the DRC then accepts the route) and `over` when only routes longer than the detour bound were found. */
interface LatticeAttempt {
  res: AssistRouteResult;
  found: boolean;
  over?: boolean;
  /** Going round: nothing wider than the first window to search (the detour bound is within it). */
  skipped?: boolean;
  /** The ends are too far apart for the lattice. */
  far?: boolean;
  /**
   * No path, and the search never reached the edge of its window: other nets close round an end on
   * every layer it may use, so no wider window can route it either.
   */
  enclosed?: boolean;
}

function routeTapered(layout: LayoutCell, opts: AssistRouteOptions, wide: boolean, antennaBelow?: LayerName): LatticeAttempt {
  if (!opts.taper || opts.width === undefined) return routeOnLattice(layout, opts, false, wide, antennaBelow);
  const plain = routeOnLattice(layout, opts, false, wide, antennaBelow);
  if (plain.res.ok) return { ...plain, res: { ...plain.res, tapers: [] } };
  const tapered = routeOnLattice(layout, opts, true, wide, antennaBelow);
  if (tapered.res.ok) return tapered;
  // Neither routes: the plain search's reason, unless (going round) only the tapered one got further.
  const rank = (a: LatticeAttempt) => (a.found ? 2 : a.over ? 1 : 0);
  const pick = wide && rank(tapered) > rank(plain) ? tapered : plain;
  return { res: { ...pick.res, tapers: [] }, found: plain.found || tapered.found, ...(pick.over ? { over: true } : {}), ...(plain.skipped ? { skipped: true } : {}), ...(plain.far ? { far: true } : {}), ...(plain.enclosed && tapered.enclosed ? { enclosed: true } : {}) };
}

/**
 * `antennaBelow`: that metal and those under it are used only within ANTENNA_REACH pitches of
 * either end, so the route climbs above it near its ends (`withAntennaJump`).
 */
function routeOnLattice(layout: LayoutCell, opts: AssistRouteOptions, taper: boolean, wide: boolean, antennaBelow?: LayerName): LatticeAttempt {
  const g = gridOf(layout);
  const stack = routingStack(layout);
  const fail = (message: string, pitch = 0): LatticeAttempt => ({ res: { ok: false, segments: [], message, lengthNm: 0, vias: 0, layers: [], problems: [], pitch }, found: false });
  if (!stack.length) return fail("This layout's rules define no metal layers to route on. Pick a PDK package with a layout section.");
  const startMetal = metalOrMet1(stack, opts.startLayer);
  const endMetal = metalOrMet1(stack, opts.endLayer);
  let layers: LayerName[];
  if (opts.allowedLayers?.length) {
    layers = stack.filter((l) => opts.allowedLayers!.includes(l));
    for (const need of [startMetal, endMetal]) if (!layers.includes(need)) layers = stack.filter((l) => layers.includes(l) || l === need);
  } else {
    const top = Math.max(stack.indexOf("MET3"), stack.indexOf(startMetal), stack.indexOf(endMetal), antennaBelow ? stack.indexOf(antennaBelow) + 1 : -1);
    layers = stack.slice(0, top + 1);
  }
  const nl = layers.length;
  const from = { x: snapTo(opts.from.x, g), y: snapTo(opts.from.y, g) };
  const to = { x: snapTo(opts.to.x, g), y: snapTo(opts.to.y, g) };
  const startIdx = layers.indexOf(startMetal), endIdx = layers.indexOf(endMetal);

  // Per-layer wire width, spacing, and via footprints between neighbouring layers.
  const wOf = layers.map((l) => routeWidthOn(layout, l, opts.width));
  const sOf = layers.map((l) => layout.rules.minSpacing[l] ?? layout.rules.minWidth[l] ?? 3 * layout.lambda);
  const vias = layers.slice(0, -1).map((l, k) => viaFootprint(layout, l, layers[k + 1], opts.width !== undefined ? Math.min(wOf[k], wOf[k + 1]) : undefined));
  // A taper's narrow ends: the layer's routing width and single cuts, within `reach` of their end.
  const nOf = layers.map((l, k) => Math.min(wOf[k], routeWidthOn(layout, l)));
  const viasN = taper ? layers.slice(0, -1).map((l, k) => viaFootprint(layout, l, layers[k + 1], undefined)) : vias;
  const reach = Math.max(2 * (opts.width ?? 0), 2000) - Math.max(0, ...nOf);
  let pitch = 0;
  for (let k = 0; k < nl; k++) {
    let ext = wOf[k];
    for (const v of vias) {
      const p = v.pads.get(layers[k]);
      if (p) ext = Math.max(ext, p.x2 - p.x1, p.y2 - p.y1);
    }
    pitch = Math.max(pitch, ext + sOf[k]);
  }
  for (const v of vias)
    for (const c of v.cuts) pitch = Math.max(pitch, c.box.x2 - c.box.x1 + (layout.rules.minSpacing[c.layer] ?? 0));
  pitch = ceilTo(pitch, g);

  // Obstacles: other-net shapes on each routing layer, every cut on the cut layers.
  const nets = shapeNets(layout);
  const want = baseNet(opts.net);
  const layerObs = new Map<LayerName, SpatialIndex<LayoutRect>>();
  const cutLayers = new Set<LayerName>(vias.flatMap((v) => v.cuts.map((c) => c.layer)));
  const byLayer = new Map<LayerName, LayoutRect[]>();
  for (const s of nets.flat.shapes) {
    if (!isObstacleShape(s)) continue;
    if (layers.includes(s.layer)) {
      if (want && baseNet(nets.netOf(s)) === want && s.role !== "keepout") continue;
    } else if (!cutLayers.has(s.layer)) continue;
    (byLayer.get(s.layer) ?? byLayer.set(s.layer, []).get(s.layer)!).push(s);
  }
  for (const [l, list] of byLayer) layerObs.set(l, new SpatialIndex(list, Math.max(2000, pitch * 8)));
  // Clear of every obstacle by `space`, or by a wide-wire spacing where the obstacle or the piece is wide.
  const wideOn = (layer: LayerName) => Math.max(0, ...(layout.rules.wideSpacing ?? []).filter((r) => r.layer === layer).map((r) => r.value));
  const clearOn = (layer: LayerName, b: Box, space: number) => {
    const ix = layerObs.get(layer);
    if (!ix) return true;
    for (const o of ix.query(grow(b, Math.max(space, wideOn(layer))))) if (boxGap(b, o) < Math.max(space, spacingBetween(layout.rules, layer, b, o))) return false;
    return true;
  };

  // The lattice: tracks every `pitch` from the start, with the end's own track, over a window:
  // first the ends' box grown by `margin`; going round (`wide`), that box grown to take in the
  // obstacles between the ends, then the box every path within the detour bound stays inside.
  const span = Math.hypot(to.x - from.x, to.y - from.y);
  const margin = Math.max(8 * pitch, ceilTo(span * 0.25, pitch));
  const maxNodes = opts.maxNodes ?? 300_000;
  const ends: Box = { x1: Math.min(from.x, to.x), y1: Math.min(from.y, to.y), x2: Math.max(from.x, to.x), y2: Math.max(from.y, to.y) };
  const direct = ends.x2 - ends.x1 + ends.y2 - ends.y1;
  const maxDetour = Math.max(0, opts.maxDetour ?? Math.max(2 * direct, 96 * pitch));
  const near = grow(ends, margin);
  const windows: Box[] = wide ? detourWindows(near, ends, maxDetour, pitch, layers.map((l) => layerObs.get(l))) : [near];
  if (!windows.length) return { ...fail(""), skipped: true };
  const P = taper ? 3 : 1;
  const lowUpTo = antennaBelow ? stack.indexOf(antennaBelow) : -1;
  const lowReach = ANTENNA_REACH * pitch;
  // Going round, a node no path within the bound can pass (its distances to the two ends sum past
  // it) is left out: a wider window cannot use it either.
  const bound = direct + maxDetour;
  const inBound = (x: number, y: number) => !wide || Math.abs(x - from.x) + Math.abs(y - from.y) + Math.abs(x - to.x) + Math.abs(y - to.y) <= bound;
  type Search = { found: number; xs: number[]; ys: number[]; ny: number; came: Int32Array; edge: boolean };
  const search = (win: Box): Search | null => {
    let step = pitch;
    const axis = (a: number, b: number, lo: number, hi: number) => {
      const out: number[] = [];
      for (let v = a - Math.floor((a - lo) / step) * step; v <= hi; v += step) if (v === a || Math.abs(v - b) >= pitch) out.push(v);
      if (!out.includes(b)) out.push(b);
      // Kept off the low metals for the antenna rule: tracks every pitch near both ends, however coarse the lattice, to climb on.
      if (lowUpTo >= 0)
        for (let i = 1; i <= ANTENNA_REACH; i++)
          for (const v of [a - i * pitch, a + i * pitch, b - i * pitch, b + i * pitch]) if (v >= lo && v <= hi && out.every((u) => Math.abs(u - v) >= pitch)) out.push(v);
      return out.sort((p, q) => p - q);
    };
    let xs = axis(from.x, to.x, win.x1, win.x2), ys = axis(from.y, to.y, win.y1, win.y2);
    while (xs.length * ys.length * nl > maxNodes && step < 64 * pitch) {
      step *= 2;
      xs = axis(from.x, to.x, win.x1, win.x2);
      ys = axis(from.y, to.y, win.y1, win.y2);
    }
    const nx = xs.length, ny = ys.length;
    const N = nx * ny * nl;
    if (N > maxNodes * 4) return null;
    const node = (ix: number, iy: number, il: number) => (ix * ny + iy) * nl + il;
    const sx = xs.indexOf(from.x), sy = ys.indexOf(from.y), ex = xs.indexOf(to.x), ey = ys.indexOf(to.y);
    const startNode = node(sx, sy, startIdx), endNode = node(ex, ey, endIdx);

    const half = (w: number) => [Math.floor(w / 2 / g) * g, w - Math.floor(w / 2 / g) * g] as const;
    const nearAnEnd = (ix: number, iy: number) => Math.abs(xs[ix] - from.x) + Math.abs(ys[iy] - from.y) <= lowReach || Math.abs(xs[ix] - to.x) + Math.abs(ys[iy] - to.y) <= lowReach;
    // Free-space caches per width class: wide (the route's width) and, for a taper, narrow.
    const nodeState = new Int8Array(N); // 0 unknown, 1 free, 2 blocked
    const nodeStateN = taper ? new Int8Array(N) : nodeState;
    // In a taper the ends are free only to a narrow wire: the wide one must find room.
    const nodeFree = (id: number, ix: number, iy: number, il: number, narrow = false) => {
      if ((narrow || !taper) && (id === startNode || id === endNode)) return true;
      if (lowUpTo >= 0 && stack.indexOf(layers[il]) <= lowUpTo && !nearAnEnd(ix, iy)) return false;
      if (!inBound(xs[ix], ys[iy])) return false;
      const cache = narrow ? nodeStateN : nodeState;
      let st = cache[id];
      if (!st) {
        const [lo, hi] = half(narrow ? nOf[il] : wOf[il]);
        const b = { x1: xs[ix] - lo, y1: ys[iy] - lo, x2: xs[ix] + hi, y2: ys[iy] + hi };
        st = clearOn(layers[il], b, sOf[il]) ? 1 : 2;
        cache[id] = st;
      }
      return st === 1;
    };
    const edgeFree = (ax: number, ay: number, bx: number, by: number, il: number, narrow = false) => {
      const [lo, hi] = half(narrow ? nOf[il] : wOf[il]);
      const b = { x1: Math.min(ax, bx) - lo, y1: Math.min(ay, by) - lo, x2: Math.max(ax, bx) + hi, y2: Math.max(ay, by) + hi };
      return clearOn(layers[il], b, sOf[il]);
    };
    const viaState = new Int8Array(N);
    const viaStateN = taper ? new Int8Array(N) : viaState;
    const viaFree = (id: number, ix: number, iy: number, k: number, narrow = false) => {
      const cache = narrow ? viaStateN : viaState;
      const fp = narrow ? viasN : vias;
      let st = cache[id];
      if (!st) {
        const x = xs[ix], y = ys[iy];
        let ok = true;
        for (const [layer, p] of fp[k].pads) {
          const il = layers.indexOf(layer);
          const space = il >= 0 ? sOf[il] : layout.rules.minSpacing[layer] ?? 0;
          if (!clearOn(layer, { x1: x + p.x1, y1: y + p.y1, x2: x + p.x2, y2: y + p.y2 }, space)) {
            ok = false;
            break;
          }
        }
        if (ok)
          for (const c of fp[k].cuts)
            if (!clearOn(c.layer, { x1: x + c.box.x1, y1: y + c.box.y1, x2: x + c.box.x2, y2: y + c.box.y2 }, layout.rules.minSpacing[c.layer] ?? 0)) {
              ok = false;
              break;
            }
        st = ok ? 1 : 2;
        cache[id] = st;
      }
      return st === 1;
    };

    // A*: states are (node, how it was entered: 0 start/via, 1 horizontal, 2 vertical, and with a
    // taper its phase: 0 narrow from the start, 1 at the width, 2 narrow into the end).
    const viaCost = 3 * pitch;
    const bendCost = pitch;
    const prefHorizontal = (il: number) => stack.indexOf(layers[il]) % 2 === 0;
    const S = N * 3 * P;
    const gScore = new Float64Array(S).fill(Infinity);
    const came = new Int32Array(S).fill(-1);
    const closed = new Uint8Array(S);
    const h = (ix: number, iy: number, il: number) => Math.abs(xs[ix] - to.x) + Math.abs(ys[iy] - to.y) + Math.abs(il - endIdx) * viaCost;
    // A narrow piece stays within `reach` of its end, and costs more, so the wire widens as soon as it can.
    const nearStart = (ix: number, iy: number) => Math.abs(xs[ix] - from.x) + Math.abs(ys[iy] - from.y) <= reach;
    const nearEnd = (ix: number, iy: number) => Math.abs(xs[ix] - to.x) + Math.abs(ys[iy] - to.y) <= reach;
    const inPhase = (ph: number, ix: number, iy: number) => ph === 1 || (ph === 0 ? nearStart(ix, iy) : nearEnd(ix, iy));
    const narrowCost = 2;
    const heap = new MinHeap();
    const s0 = startNode * 3 * P;
    gScore[s0] = 0;
    heap.push(h(sx, sy, startIdx), s0);
    let found = -1;
    let expanded = 0;
    // Whether the search was stopped by the window's edge (or its node budget) anywhere.
    let edge = false;
    while (heap.size) {
      const st = heap.pop();
      if (closed[st]) continue;
      closed[st] = 1;
      const ph = st % P, sd = (st - ph) / P;
      const id = Math.floor(sd / 3), dir = sd % 3;
      const il = id % nl, rest = (id - il) / nl, iy = rest % ny, ix = (rest - iy) / ny;
      const narrow = taper && ph !== 1;
      if (id === endNode && (!taper || ph !== 1 || nodeFree(id, ix, iy, il))) {
        found = st;
        break;
      }
      if (++expanded > 4 * maxNodes) {
        edge = true;
        break;
      }
      const gHere = gScore[st];
      const relax = (nid: number, ndir: number, nph: number, cost: number, nix: number, niy: number, nil: number) => {
        const ns = (nid * 3 + ndir) * P + nph;
        if (closed[ns]) return;
        const gN = gHere + cost;
        if (gN >= gScore[ns]) return;
        gScore[ns] = gN;
        came[ns] = st;
        heap.push(gN + h(nix, niy, nil), ns);
      };
      // Same-layer steps
      const steps: [number, number, number][] = [[1, 0, 1], [-1, 0, 1], [0, 1, 2], [0, -1, 2]];
      for (const [ddx, ddy, ndir] of steps) {
        const nix = ix + ddx, niy = iy + ddy;
        if (nix < 0 || niy < 0 || nix >= nx || niy >= ny) {
          edge = true;
          continue;
        }
        if (taper && !inPhase(ph, nix, niy)) continue;
        const nid = node(nix, niy, il);
        if (!nodeFree(nid, nix, niy, il, narrow)) continue;
        if (!edgeFree(xs[ix], ys[iy], xs[nix], ys[niy], il, narrow)) continue;
        const len = Math.abs(xs[nix] - xs[ix]) + Math.abs(ys[niy] - ys[iy]);
        const wrong = (ndir === 1) !== prefHorizontal(il);
        const cost = len * (wrong ? 1.5 : 1) * (narrow ? narrowCost : 1) + (dir && dir !== ndir ? bendCost : 0);
        relax(nid, ndir, ph, cost, nix, niy, il);
      }
      // Layer changes
      for (const dl of [1, -1]) {
        const nil = il + dl;
        if (nil < 0 || nil >= nl) continue;
        const k = Math.min(il, nil);
        const nid = node(ix, iy, nil);
        if (!nodeFree(nid, ix, iy, nil, narrow)) continue;
        if (!viaFree(node(ix, iy, k), ix, iy, k, narrow)) continue;
        relax(nid, 0, ph, viaCost, ix, iy, nil);
      }
      // Width changes, in place: widen once the wire fits (0 -> 1), narrow into the end (1 -> 2), or
      // stay narrow from one end to the other when they are that close (0 -> 2).
      if (taper) {
        if (ph === 0 && nodeFree(id, ix, iy, il)) relax(id, dir, 1, 0, ix, iy, il);
        if (ph === 1 && nearEnd(ix, iy)) relax(id, dir, 2, 0, ix, iy, il);
        if (ph === 0 && nearEnd(ix, iy)) relax(id, dir, 2, 0, ix, iy, il);
      }
    }
    // A* grows from the start: when it found nothing, see whether the end's side reaches the
    // window's edge (a flood from the end, stopped as soon as it does); if not, the end is closed in.
    if (found < 0 && edge) {
      const seen = new Uint8Array(N);
      const queue = [endNode];
      seen[endNode] = 1;
      let out = false;
      while (queue.length && !out) {
        const id = queue.pop()!;
        const il = id % nl, rest = (id - il) / nl, iy = rest % ny, ix = (rest - iy) / ny;
        for (const [ddx, ddy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nix = ix + ddx, niy = iy + ddy;
          if (nix < 0 || niy < 0 || nix >= nx || niy >= ny) {
            out = true;
            break;
          }
          const nid = node(nix, niy, il);
          if (seen[nid] || !nodeFree(nid, nix, niy, il, taper) || !edgeFree(xs[ix], ys[iy], xs[nix], ys[niy], il, taper)) continue;
          seen[nid] = 1;
          queue.push(nid);
        }
        for (const dl of [1, -1]) {
          const nil = il + dl;
          if (out || nil < 0 || nil >= nl) continue;
          const nid = node(ix, iy, nil);
          if (seen[nid] || !nodeFree(nid, ix, iy, nil, taper) || !viaFree(node(ix, iy, Math.min(il, nil)), ix, iy, Math.min(il, nil), taper)) continue;
          seen[nid] = 1;
          queue.push(nid);
        }
      }
      edge = out;
    }
    return { found, xs, ys, ny, came, edge };
  };

  // Search each window in turn; going round, a route longer than the bound is not taken.
  let hit: Search | null = null;
  let path: { x: number; y: number; il: number; narrow: boolean; end: boolean }[] = [];
  let lengthNm = 0;
  let over = Infinity;
  let searched = 0;
  let enclosed = false;
  for (const win of windows) {
    const s = search(win);
    if (!s) {
      if (!wide) return { ...fail(`The two points are too far apart for the assisted router (${um(span)}). Route the long stretch by hand, then use the assisted router for the ends.`, pitch), far: true };
      continue;
    }
    searched++;
    if (s.found < 0) {
      // Nothing reached the window's edge: a wider window holds no way out either.
      if (!s.edge) {
        enclosed = true;
        break;
      }
      continue;
    }
    // Walk back, then group into runs on one layer at one width.
    const { xs, ys, ny, came } = s;
    const walked: typeof path = [];
    for (let st = s.found; st >= 0; st = came[st]) {
      const ph = st % P, sd = (st - ph) / P;
      const id = Math.floor(sd / 3);
      const il = id % nl, rest = (id - il) / nl, iy = rest % ny, ix = (rest - iy) / ny;
      walked.push({ x: xs[ix], y: ys[iy], il, narrow: taper && ph !== 1, end: ph === 2 });
    }
    walked.reverse();
    let len = 0;
    for (let i = 1; i < walked.length; i++) len += Math.abs(walked[i].x - walked[i - 1].x) + Math.abs(walked[i].y - walked[i - 1].y);
    if (wide && len - direct > maxDetour) {
      over = Math.min(over, len);
      continue;
    }
    hit = s;
    path = walked;
    lengthNm = len;
    break;
  }
  if (!hit) {
    if (wide && !searched) return { ...fail(""), skipped: true };
    // Closed in near the ends: no way round helps. (Going round, the search also stops at the
    // detour bound, so what stopped it is said as the bound.)
    if (enclosed && !wide) return { ...fail(`No DRC-clean route for ${opts.net || "this net"} from (${um(from.x)}, ${um(from.y)}) to (${um(to.x)}, ${um(to.y)}) on ${layers.map((l) => LAYER[l].label).join(", ")}: other nets close round one of its ends on every one of them. Allow more metal layers, move the blocking shapes, or route the crowded end by hand.`, pitch), enclosed: true };
    if (wide)
      return {
        ...fail(`No DRC-clean route for ${opts.net || "this net"} from (${um(from.x)}, ${um(from.y)}) to (${um(to.x)}, ${um(to.y)}): other nets block the direct way, and no way round is within ${um(maxDetour)} longer than the ${um(direct)} between its ends${over < Infinity ? ` (the shortest found is ${um(over)} long)` : ""}. Place the blocks so its ends face each other with nothing between them, allow more metal layers, or route it by hand.`, pitch),
        ...(over < Infinity ? { over: true } : {}),
      };
    return fail(`No DRC-clean route for ${opts.net || "this net"} from (${um(from.x)}, ${um(from.y)}) to (${um(to.x)}, ${um(to.y)}) on ${layers.map((l) => LAYER[l].label).join(", ")}${taper ? `, even narrowing to the routing width within ${um(reach)} of each end` : ""}: other nets block every way. Allow more metal layers, move the blocking shapes, or route the crowded end by hand.`, pitch);
  }
  const detourNm = wide ? lengthNm - direct : undefined;
  const runs: { layer: LayerName; points: Pt[]; startLayer?: LayerName; narrow: boolean; end: boolean }[] = [];
  for (const p of path) {
    const layer = layers[p.il];
    const cur = runs[runs.length - 1];
    if (cur && cur.layer === layer && cur.narrow === p.narrow) {
      const last = cur.points[cur.points.length - 1];
      if (last.x !== p.x || last.y !== p.y) cur.points.push({ x: p.x, y: p.y });
    } else {
      runs.push({ layer, points: [{ x: p.x, y: p.y }], narrow: p.narrow, end: p.end, ...(cur && cur.layer !== layer ? { startLayer: cur.layer } : {}) });
    }
  }
  // A run that only passes through a layer at one point joins the via stack of the next run (one
  // where the width changes stays: it draws its via stack at its own width).
  const folded: typeof runs = [];
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (r.points.length === 1 && i + 1 < runs.length && i > 0 && runs[i + 1].narrow === r.narrow) {
      runs[i + 1].startLayer = r.startLayer ?? r.layer;
      continue;
    }
    folded.push(r);
  }
  const collinear = (pts: Pt[]) => pts.filter((p, i) => i === 0 || i === pts.length - 1 || !((pts[i - 1].x === p.x && p.x === pts[i + 1].x) || (pts[i - 1].y === p.y && p.y === pts[i + 1].y)));
  let segments: RouteSegmentOptions[] = folded.map((r, i) => {
    const startLayer = i === 0 ? (opts.startLayer !== r.layer ? opts.startLayer : undefined) : r.startLayer;
    const endLayer = i === folded.length - 1 && opts.endLayer !== r.layer ? opts.endLayer : undefined;
    return {
      net: opts.net,
      layer: r.layer,
      points: collinear(r.points),
      ...(opts.width !== undefined && !r.narrow ? { width: wOf[layers.indexOf(r.layer)] } : {}),
      ...(startLayer ? { startLayer } : {}),
      ...(endLayer ? { endLayer } : {}),
      gridUm: g / 1000,
    };
  });
  const viaCount = segments.reduce((a, s) => a + (s.startLayer ? Math.abs(layerIndexInStack(s.layer) - layerIndexInStack(s.startLayer)) : 0) + (s.endLayer ? Math.abs(layerIndexInStack(s.endLayer) - layerIndexInStack(s.layer)) : 0), 0);
  let problems = newViolations(layout, segments);
  // A route that stops just short of its own net's metal leaves a notch: fill the gap, as one would by hand.
  const bridges = sameNetBridges(layout, segments, problems, opts.net, g);
  if (bridges.length) {
    const again = newViolations(layout, [...segments, ...bridges]);
    if (!again.length) {
      segments = [...segments, ...bridges];
      problems = [];
    }
  }
  const used = [...new Set(segments.map((s) => s.layer))];
  // Where the width changes along the route.
  const tapers: RouteTaper[] = [];
  for (let i = 1; i < folded.length; i++) {
    const a = folded[i - 1], b = folded[i];
    if (a.narrow === b.narrow) continue;
    const il = layers.indexOf(b.layer);
    tapers.push({ at: { ...b.points[0] }, layer: b.layer, end: a.narrow && !a.end ? "start" : "end", fromWidthNm: a.narrow ? nOf[il] : wOf[il], toWidthNm: b.narrow ? nOf[il] : wOf[il] });
  }
  const tapered = tapers.length
    ? ` Tapered ${tapers.map((t) => `${um(t.fromWidthNm)} to ${um(t.toWidthNm)} at (${um(t.at.x)}, ${um(t.at.y)}) on ${LAYER[t.layer].label}`).join("; ")}, where the ${tapers.length > 1 ? "ends leave their terminals" : `${tapers[0].end} leaves its terminal`}.`
    : taper && folded.every((r) => r.narrow) ? ` Too close to its ends to widen: routed at ${um(nOf[layers.indexOf(folded[0].layer)])} throughout.` : "";
  const round = detourNm !== undefined ? ` It goes round what blocks the direct way, ${um(detourNm)} longer than the ${um(direct)} between its ends; move the blocks so its ends face each other to shorten it.` : "";
  const res: AssistRouteResult = {
    ok: problems.length === 0,
    segments,
    message: problems.length
      ? `The route would add ${problems.length} DRC violation${problems.length > 1 ? "s" : ""} near its ends: ${problems[0].message} ${problems[0].fix}`
      : `Routed ${opts.net || "the net"}: ${um(lengthNm)} on ${used.map((l) => LAYER[l].label).join(", ")} with ${viaCount} via${viaCount === 1 ? "" : "s"}.${tapered}${round}`,
    lengthNm,
    vias: viaCount,
    layers: used,
    problems,
    pitch,
    ...(taper ? { tapers } : {}),
    ...(detourNm !== undefined ? { detourNm } : {}),
  };
  return { res, found: true };
}

/**
 * The windows a search that goes round tries, after `near` (the ends' box grown by the first
 * margin) found no path: `near` grown, up to three times, to take in every obstacle it touches
 * (a block or keep-out between the ends) with 8 pitches to pass it, then the box every path
 * at most `maxDetour` longer than the Manhattan distance between the ends stays inside. Each is
 * clamped to that box, and a window no larger than the one before is left out.
 */
function detourWindows(near: Box, ends: Box, maxDetour: number, pitch: number, obstacles: (SpatialIndex<LayoutRect> | undefined)[]): Box[] {
  const reach = grow(ends, ceilTo(maxDetour / 2, pitch) + pitch);
  const clamp = (b: Box): Box => ({ x1: Math.max(b.x1, reach.x1), y1: Math.max(b.y1, reach.y1), x2: Math.min(b.x2, reach.x2), y2: Math.min(b.y2, reach.y2) });
  const union = (a: Box, b: Box): Box => ({ x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1), x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2) });
  const inside = (a: Box, b: Box) => a.x1 >= b.x1 && a.y1 >= b.y1 && a.x2 <= b.x2 && a.y2 <= b.y2;
  if (inside(reach, near)) return [];
  let win = near;
  for (let i = 0; i < 3; i++) {
    let around = ends;
    for (const ix of obstacles) {
      if (!ix) continue;
      for (const o of ix.query(win)) if (overlaps(o, win)) around = union(around, o);
    }
    const next = clamp(union(win, grow(around, 8 * pitch)));
    if (inside(next, win)) break;
    win = next;
  }
  const out: Box[] = [];
  if (!inside(win, near)) out.push(win);
  if (!inside(reach, win)) out.push(reach);
  return out;
}

/**
 * Segments that fill the notches a route leaves against metal of its own net (each notch's gap,
 * across its width, made at least the layer's least width). Empty unless every problem is such a notch.
 */
export function sameNetBridges(layout: LayoutCell, segments: RouteSegmentOptions[], problems: DrcViolation[], net: string, grid: number): RouteSegmentOptions[] {
  if (!problems.length || !net || problems.some((p) => p.rule !== "notch" || !p.layer || !p.bbox)) return [];
  const flat = flattenLayout(applyRouteSegments(layout, segments));
  const netOf = new Map(flat.shapes.map((s) => [s.id, s.net]));
  if (problems.some((p) => p.shapes.some((id) => netOf.has(id) && netOf.get(id) !== net))) return [];
  const fills = problems.map((p) => {
    const b = p.bbox!;
    const minW = layout.rules.minWidth[p.layer!] ?? 0;
    const horizontalGap = b.x2 - b.x1 <= b.y2 - b.y1; // the gap runs across x: shapes left and right of it
    const across = horizontalGap ? b.x2 - b.x1 : b.y2 - b.y1;
    const grow = Math.ceil(Math.max(0, minW - across) / 2 / grid) * grid;
    const r = horizontalGap ? { x1: b.x1 - grow, x2: b.x2 + grow, y1: b.y1, y2: b.y2 } : { x1: b.x1, x2: b.x2, y1: b.y1 - grow, y2: b.y2 + grow };
    // One straight segment whose drawn rectangle is exactly r (addRouteSegment adds half the width
    // at each end): along r's longer side, as wide as its shorter one.
    const along = r.x2 - r.x1 >= r.y2 - r.y1;
    const w = along ? r.y2 - r.y1 : r.x2 - r.x1;
    const lo = Math.floor(w / 2 / grid) * grid, hi = w - lo;
    const points = along
      ? [{ x: r.x1 + lo, y: r.y1 + lo }, { x: r.x2 - hi, y: r.y1 + lo }]
      : [{ x: r.x1 + lo, y: r.y1 + lo }, { x: r.x1 + lo, y: r.y2 - hi }];
    // A square: one grid step longer, so the segment has a direction (and the box checked is the one drawn).
    const square = points[0].x === points[1].x && points[0].y === points[1].y;
    if (square) points[1] = { ...points[1], ...(along ? { x: points[1].x + grid } : { y: points[1].y + grid }) };
    const box = square ? { ...r, ...(along ? { x2: r.x2 + grid } : { y2: r.y2 + grid }) } : r;
    return { seg: { net, layer: p.layer!, points, width: w, gridUm: grid / 1000 }, box };
  });
  // A fill never lands on another net's metal (the DRC sees one piece of metal, not a short).
  const others = flat.shapes.filter((s) => s.net && s.net !== net && s.role !== "keepout");
  const touches = (a: Box, b: Box) => a.x1 <= b.x2 && b.x1 <= a.x2 && a.y1 <= b.y2 && b.y1 <= a.y2;
  if (fills.some((f) => others.some((s) => s.layer === f.seg.layer && touches(s, f.box)))) return [];
  return fills.map((f) => f.seg);
}

/** Draws route segments into a layout (one `addRouteSegment` each). */
export function applyRouteSegments(layout: LayoutCell, segments: RouteSegmentOptions[]): LayoutCell {
  let next = layout;
  for (const s of segments) next = addRouteSegment(next, { gridUm: gridOf(layout) / 1000, ...s });
  return next;
}

/** The built-in DRC violations that drawing `segments` would add (those that involve a new shape). */
export function newViolations(layout: LayoutCell, segments: RouteSegmentOptions[]): DrcViolation[] {
  const after = applyRouteSegments(layout, segments);
  return violationsOfNew(layout, after);
}

function violationsOfNew(before: LayoutCell, after: LayoutCell): DrcViolation[] {
  const old = new Set(before.shapes.map((s) => s.id));
  const fresh = after.shapes.filter((s) => !old.has(s.id));
  if (!fresh.length) return [];
  const ids = new Set(fresh.map((s) => s.id));
  return runDrc(after, after.rules, { region: bboxOf(fresh) }).filter((v) => v.shapes.some((id) => ids.has(id)));
}

// ---------- parallel tracks: buses and differential pairs ----------

/** Corner points made Manhattan (a diagonal step becomes an L), without repeats or collinear middles. */
export function manhattanPath(points: Pt[]): Pt[] {
  const out: Pt[] = [];
  const push = (p: Pt) => {
    const last = out[out.length - 1];
    if (last && last.x === p.x && last.y === p.y) return;
    out.push(p);
  };
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && last.x !== p.x && last.y !== p.y) push({ x: p.x, y: last.y });
    push(p);
  }
  // A middle point is dropped only where the path runs straight on through it (not where it turns back).
  return out.filter((p, i) => {
    if (i === 0 || i === out.length - 1) return true;
    const a = out[i - 1], c = out[i + 1];
    const straight = (a.x === p.x && p.x === c.x && Math.sign(p.y - a.y) === Math.sign(c.y - p.y)) || (a.y === p.y && p.y === c.y && Math.sign(p.x - a.x) === Math.sign(c.x - p.x));
    return !straight;
  });
}

/** A Manhattan polyline moved `d` nm to the left of its direction of travel (corners stay square). */
export function offsetPolyline(points: Pt[], d: number): Pt[] {
  const pts = manhattanPath(points);
  if (pts.length < 2 || !d) return pts;
  const normals = pts.slice(1).map((p, i) => {
    const dx = Math.sign(p.x - pts[i].x), dy = Math.sign(p.y - pts[i].y);
    return { x: -dy, y: dx };
  });
  for (let i = 1; i < normals.length; i++)
    if (normals[i].x === -normals[i - 1].x && normals[i].y === -normals[i - 1].y) throw new Error("The path turns back on itself, so parallel tracks would cross. Click the corners so each turn is 90°.");
  return pts.map((p, i) => {
    const a = normals[Math.max(0, i - 1)], b = normals[Math.min(normals.length - 1, i)];
    const n = i === 0 ? b : i === pts.length - 1 ? a : { x: a.x === b.x ? a.x : a.x + b.x, y: a.y === b.y ? a.y : a.y + b.y };
    return { x: p.x + d * n.x, y: p.y + d * n.y };
  });
}

const pathLength = (pts: Pt[]) => pts.slice(1).reduce((a, p, i) => a + Math.abs(p.x - pts[i].x) + Math.abs(p.y - pts[i].y), 0);

export interface BusOptions {
  /** Nets in track order: the first runs on the left of the direction of travel. */
  nets: string[];
  /** Centre line of the bus (corner points). */
  points: Pt[];
  layer: LayerName;
  width?: number;
  /** Gap between tracks (nm), at least the layer's minimum spacing. */
  spacing?: number;
  startLayer?: LayerName;
  endLayer?: LayerName;
}

export interface BusResult {
  segments: RouteSegmentOptions[];
  /** Centre-to-centre distance of neighbouring tracks (nm). */
  pitch: number;
  lengths: Record<string, number>;
}

/** The track pitch for parallel wires on `layer` that may each end in a via stack to `others`. */
export function parallelPitch(layout: LayoutCell, layer: LayerName, width: number, spacing: number | undefined, others: (LayerName | undefined)[] = []): number {
  const g = gridOf(layout);
  const s = Math.max(spacing ?? 0, layout.rules.minSpacing[layer] ?? 0);
  let pitch = width + s;
  for (const o of others) {
    if (!o || o === layer) continue;
    const v = viaFootprint(layout, layer, o, undefined);
    for (const [l, p] of v.pads) pitch = Math.max(pitch, Math.max(p.x2 - p.x1, width) + (layout.rules.minSpacing[l] ?? 0));
    for (const c of v.cuts) pitch = Math.max(pitch, c.box.x2 - c.box.x1 + (layout.rules.minSpacing[c.layer] ?? 0));
  }
  return ceilTo(pitch, 2 * g);
}

/** Routes nets side by side along one centre line at the width and spacing the rules allow (a bus). */
export function routeBus(layout: LayoutCell, opts: BusOptions): BusResult {
  if (!opts.nets.length) throw new Error("Name the bus's nets (for example d0, d1, d2) in the Bus field, then draw its centre line.");
  if (LAYER[opts.layer].kind !== "metal" && opts.layer !== "POLY") throw new Error(`Buses are drawn on a metal layer. Pick one (1-7), not ${LAYER[opts.layer].label}.`);
  const g = gridOf(layout);
  const w = routeWidthOn(layout, opts.layer, opts.width);
  const pitch = parallelPitch(layout, opts.layer, w, opts.spacing, [opts.startLayer, opts.endLayer]);
  const centre = manhattanPath(opts.points.map((p) => ({ x: snapTo(p.x, g), y: snapTo(p.y, g) })));
  if (centre.length < 2) throw new Error("Draw the centre line with at least two different points.");
  const n = opts.nets.length;
  const segments: RouteSegmentOptions[] = [];
  const lengths: Record<string, number> = {};
  opts.nets.forEach((net, k) => {
    const d = ((n - 1) / 2 - k) * pitch;
    const pts = offsetPolyline(centre, d);
    lengths[net] = pathLength(pts);
    segments.push({
      net,
      layer: opts.layer,
      points: pts,
      ...(opts.width !== undefined ? { width: w } : {}),
      ...(opts.startLayer && opts.startLayer !== opts.layer ? { startLayer: opts.startLayer } : {}),
      ...(opts.endLayer && opts.endLayer !== opts.layer ? { endLayer: opts.endLayer } : {}),
      gridUm: g / 1000,
    });
  });
  return { segments, pitch, lengths };
}

export interface DiffPairOptions {
  netA: string;
  netB: string;
  /** Centre line of the pair. */
  points: Pt[];
  layer: LayerName;
  width?: number;
  spacing?: number;
  startLayer?: LayerName;
  endLayer?: LayerName;
}

export interface DiffPairResult extends BusResult {
  lengthA: number;
  lengthB: number;
  /** Length difference of the two tracks from the turns (nm); zero when left and right turns balance. */
  mismatchNm: number;
  viasA: number;
  viasB: number;
}

/**
 * A differential pair: two coupled tracks at the legal width and spacing either side of one
 * centre line, with the same vias at the same places on both (via parity).
 */
export function routeDiffPair(layout: LayoutCell, opts: DiffPairOptions): DiffPairResult {
  if (!opts.netA || !opts.netB || opts.netA === opts.netB) throw new Error("A differential pair needs two different nets. Add a net constraint with the diff-pair role and its partner (Inspector, Constraints), or start on one of the pair.");
  const bus = routeBus(layout, { nets: [opts.netA, opts.netB], points: opts.points, layer: opts.layer, width: opts.width, spacing: opts.spacing, startLayer: opts.startLayer, endLayer: opts.endLayer });
  const viasOf = (s: RouteSegmentOptions) => (s.startLayer ? 1 : 0) + (s.endLayer ? 1 : 0);
  const lengthA = bus.lengths[opts.netA], lengthB = bus.lengths[opts.netB];
  return { ...bus, lengthA, lengthB, mismatchNm: Math.abs(lengthA - lengthB), viasA: viasOf(bus.segments[0]), viasB: viasOf(bus.segments[1]) };
}

// ---------- symmetry ----------

export interface MirrorAxis {
  /** "vertical": mirrored across the line x = at; "horizontal": across y = at. */
  axis: "vertical" | "horizontal";
  at: number;
}

/** Where a symmetry constraint's axis lies in a layout: the mean centre of its pairs and self-symmetric devices. */
export function symmetryAxisOf(layout: LayoutCell, c: Pick<SymmetryConstraint, "axis" | "pairs" | "selfSymmetric">): MirrorAxis {
  const g = gridOf(layout);
  const dev = (id: string) => layout.devices.find((d) => d.id === id);
  const centres: number[] = [];
  const mid = (b: Box) => (c.axis === "vertical" ? (b.x1 + b.x2) / 2 : (b.y1 + b.y2) / 2);
  for (const [a, b] of c.pairs) {
    const da = dev(a), db = dev(b);
    if (da && db) centres.push((mid(da.bbox) + mid(db.bbox)) / 2);
  }
  for (const s of c.selfSymmetric ?? []) {
    const d = dev(s);
    if (d) centres.push(mid(d.bbox));
  }
  if (!centres.length) throw new Error("None of the symmetry constraint's devices are in this layout. Generate the layout, or edit the constraint's pairs.");
  const at = centres.reduce((a, v) => a + v, 0) / centres.length;
  // Twice the axis on the grid, so every mirrored point lands on it.
  return { axis: c.axis, at: (Math.round((2 * at) / g) * g) / 2 };
}

/** Net pairs a symmetry constraint implies (the nets on the same pins of each device pair), both ways. */
export function partnerNets(layout: LayoutCell, c?: Pick<SymmetryConstraint, "pairs">): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of layout.layoutConstraints ?? []) {
    if (k.kind === "net" && k.partnerNet) {
      out[k.net] = k.partnerNet;
      out[k.partnerNet] = k.net;
    }
  }
  const pairs = c?.pairs ?? (layout.layoutConstraints ?? []).flatMap((k) => (k.kind === "symmetry" ? k.pairs : []));
  for (const [a, b] of pairs) {
    const da = layout.devices.find((d) => d.id === a), db = layout.devices.find((d) => d.id === b);
    if (!da || !db) continue;
    for (const [pin, na] of Object.entries(da.nets)) {
      const nb = db.nets[pin];
      if (!nb || nb === na || out[na] || out[nb]) continue;
      out[na] = nb;
      out[nb] = na;
    }
  }
  return out;
}

/** The partner of a net from the layout's diff-pair net constraints or symmetry pairs, if any. */
export function partnerNetOf(layout: LayoutCell, net: string): string | undefined {
  const nc = (layout.layoutConstraints ?? []).find((k): k is NetConstraint => k.kind === "net" && (k.net === net || k.partnerNet === net) && !!k.partnerNet);
  if (nc) return nc.net === net ? nc.partnerNet : nc.net;
  return partnerNets(layout)[net];
}

/**
 * Mirrors route segments across an axis onto the partner nets (`netMap`; a net without a
 * partner is self-symmetric and keeps its name), so a symmetric pair is routed identically.
 */
export function mirrorRouteSegments(segments: RouteSegmentOptions[], axis: MirrorAxis, netMap: Record<string, string> = {}): RouteSegmentOptions[] {
  const m = (p: Pt): Pt => (axis.axis === "vertical" ? { x: 2 * axis.at - p.x, y: p.y } : { x: p.x, y: 2 * axis.at - p.y });
  return segments.map((s) => ({ ...s, net: netMap[s.net] ?? s.net, points: s.points.map(m) }));
}

// ---------- shielding ----------

export interface ShieldOptions {
  /** The net to shield. */
  net: string;
  /** The net the shield wires carry (usually ground). */
  shieldNet: string;
  /** Only shield the net's wires on this layer (default: every metal layer it is routed on). */
  layer?: LayerName;
  /** Shield width (nm; default the layer's minimum width). */
  width?: number;
  /** Also cover the wires from the metal layer above, tied to the side shields by vias (coaxial). */
  coaxial?: boolean;
  /** Distance between tie vias along a side shield (nm; default 20 x the routing pitch). */
  tiePitch?: number;
}

export interface ShieldResult {
  layout: LayoutCell;
  added: string[];
  /** Side shields kept (pieces); shields that would break a rule were left out. */
  rails: number;
  ties: number;
  dropped: number;
  message: string;
}

/**
 * Shields a net's routed wires: a wire of `shieldNet` on each side at exactly the minimum
 * spacing (cut short where another net's shapes come within spacing), and with `coaxial` a
 * plate on the metal above tied to them with vias. Every added shape is checked with the
 * built-in DRC; any that would break a rule is left out (with its vias).
 */
export function addShielding(layout: LayoutCell, opts: ShieldOptions): ShieldResult {
  const g = gridOf(layout);
  if (!opts.net) throw new Error("Pick the net to shield: click one of its wires with the Shield tool.");
  if (!opts.shieldNet) throw new Error("Name the shield net (usually ground) in the Shield field, or set it on the net's constraint (Inspector, Constraints).");
  if (opts.net === opts.shieldNet) throw new Error("A net cannot shield itself. Pick another shield net (usually ground).");
  const nets = shapeNets(layout);
  const stack = routingStack(layout);
  const targets = layout.shapes.filter((s) => (s.role === "route" || s.role === "user") && LAYER[s.layer].kind === "metal" && stack.includes(s.layer) && (!opts.layer || s.layer === opts.layer) && baseNet(nets.netOf(s) ?? s.net) === opts.net);
  if (!targets.length) throw new Error(`${opts.net} has no routed wires${opts.layer ? ` on ${LAYER[opts.layer].label}` : ""} to shield. Route it first, then shield it.`);
  type Group = LayoutRect[];
  const groups: Group[] = [];
  const obstaclesOn = new Map<LayerName, LayoutRect[]>();
  const obs = (layer: LayerName) => {
    let list = obstaclesOn.get(layer);
    if (!list) {
      list = nets.flat.shapes.filter((s) => s.layer === layer && isObstacleShape(s) && baseNet(nets.netOf(s)) !== opts.shieldNet);
      obstaclesOn.set(layer, list);
    }
    return list;
  };
  const carve = (layer: LayerName, b: Box, space: number): Box[] => {
    let pieces: Box[] = [b];
    for (const o of obs(layer)) {
      const k = grow(o, Math.max(space, clearanceOf(layout.rules, layer, [o])));
      if (!overlaps(k, grow(b, 0))) continue;
      pieces = pieces.flatMap((p) => (overlaps(p, k) ? subtract(p, k) : [p]));
    }
    return pieces;
  };
  // A side shield is cut across its whole width wherever another net comes within spacing.
  const carveAlong = (layer: LayerName, b: Box, space: number, horiz: boolean): Box[] => {
    let spans: [number, number][] = [horiz ? [b.x1, b.x2] : [b.y1, b.y2]];
    for (const o of obs(layer)) {
      const k = grow(o, Math.max(space, clearanceOf(layout.rules, layer, [o])));
      if (!overlaps(k, b)) continue;
      const [c1, c2] = horiz ? [k.x1, k.x2] : [k.y1, k.y2];
      spans = spans.flatMap(([a1, a2]) => (c2 <= a1 || c1 >= a2 ? [[a1, a2]] : [...(c1 > a1 ? [[a1, c1]] : []), ...(c2 < a2 ? [[c2, a2]] : [])]) as [number, number][]);
    }
    return spans.map(([a1, a2]) => (horiz ? { x1: ceilTo(a1, g), y1: b.y1, x2: Math.floor(a2 / g) * g, y2: b.y2 } : { x1: b.x1, y1: ceilTo(a1, g), x2: b.x2, y2: Math.floor(a2 / g) * g }));
  };
  const keep = (layer: LayerName, p: Box) => {
    const minW = layout.rules.minWidth[layer] ?? 0, minA = layout.rules.minArea[layer] ?? 0;
    const w = p.x2 - p.x1, h = p.y2 - p.y1;
    return Math.min(w, h) >= Math.max(minW, g) && w * h >= minA;
  };
  const railIds = new Set<string>();
  for (const t of targets) {
    const layer = t.layer;
    const wr = ceilTo(Math.max(opts.width ?? 0, layout.rules.minWidth[layer] ?? 3 * layout.lambda), g);
    const horiz = t.x2 - t.x1 >= t.y2 - t.y1;
    // The rail's spacing from the wire it shields, and from other nets it is cut back from: the
    // minimum, or the wide-wire spacing where the wire, the rail or the other shape is wide.
    const railBox = horiz ? { x1: 0, y1: 0, x2: t.x2 - t.x1, y2: wr } : { x1: 0, y1: 0, x2: wr, y2: t.y2 - t.y1 };
    const s = clearanceOf(layout.rules, layer, [t, railBox]);
    const s0 = ceilTo(s, g);
    const sides: Box[] = horiz
      ? [{ x1: t.x1, y1: t.y2 + s0, x2: t.x2, y2: t.y2 + s0 + wr }, { x1: t.x1, y1: t.y1 - s0 - wr, x2: t.x2, y2: t.y1 - s0 }]
      : [{ x1: t.x1 - s0 - wr, y1: t.y1, x2: t.x1 - s0, y2: t.y2 }, { x1: t.x2 + s0, y1: t.y1, x2: t.x2 + s0 + wr, y2: t.y2 }];
    for (const side of sides) {
      for (const p of carveAlong(layer, side, s, horiz)) {
        if (!keep(layer, p)) continue;
        const rail: LayoutRect = { id: newShapeId("sh"), layer, ...p, net: opts.shieldNet, role: "route" };
        const group: Group = [rail];
        railIds.add(rail.id);
        groups.push(group);
        if (opts.coaxial) {
          const up = stack[stack.indexOf(layer) + 1];
          if (!up) continue;
          // Tie vias every tiePitch along the rail, where the via fits inside it.
          const pitch = opts.tiePitch ?? 20 * Math.max(wr + s, layout.lambda);
          const len = horiz ? p.x2 - p.x1 : p.y2 - p.y1;
          const count = Math.max(1, Math.floor(len / pitch) + 1);
          for (let i = 0; i < count; i++) {
            const along = count === 1 ? len / 2 : (len * (i + 0.5)) / count;
            const x = snapTo(horiz ? p.x1 + along : (p.x1 + p.x2) / 2, g), y = snapTo(horiz ? (p.y1 + p.y2) / 2 : p.y1 + along, g);
            const tie: LayoutRect[] = [];
            pushViaStack(tie, x, y, layer, up, opts.shieldNet, layout.rules, g);
            for (const r of tie) r.role = "via";
            groups.push(tie);
          }
        }
      }
    }
    if (opts.coaxial) {
      const up = stack[stack.indexOf(layer) + 1];
      if (up) {
        const su = layout.rules.minSpacing[up] ?? 0;
        const cover = horiz ? { x1: t.x1, y1: t.y1 - s0 - wr, x2: t.x2, y2: t.y2 + s0 + wr } : { x1: t.x1 - s0 - wr, y1: t.y1, x2: t.x2 + s0 + wr, y2: t.y2 };
        for (const p of carve(up, cover, su)) if (keep(up, p)) groups.push([{ id: newShapeId("sh"), layer: up, ...p, net: opts.shieldNet, role: "route" }]);
      }
    }
  }
  // Keep only what passes the built-in DRC: drop every group with a shape in a new violation.
  let live = groups.slice();
  let dropped = 0;
  for (let pass = 0; pass < 6 && live.length; pass++) {
    const after = withUpdatedBounds(layout, [...layout.shapes, ...live.flat()]);
    const bad = new Set(violationsOfNew(layout, after).flatMap((v) => v.shapes));
    if (!bad.size) break;
    const next = live.filter((grp) => !grp.some((r) => bad.has(r.id)));
    dropped += live.length - next.length;
    if (next.length === live.length) break;
    live = next;
  }
  // A tie via whose rail was dropped has nothing to tie: drop it too.
  const added = live.flat();
  if (!added.length) throw new Error(`No shield fits beside ${opts.net}: other nets sit within the minimum spacing all along it. Make room beside the wire, or route it where there is space for shields.`);
  const ties = live.filter((grp) => grp.length > 1).length;
  const railsKept = live.filter((grp) => railIds.has(grp[0].id)).length;
  return {
    layout: withUpdatedBounds(layout, [...layout.shapes, ...added]),
    added: added.map((s) => s.id),
    rails: railsKept,
    ties,
    dropped,
    message: `Shielded ${opts.net} with ${railsKept} ${opts.shieldNet} wire${railsKept === 1 ? "" : "s"}${ties ? ` and ${ties} tie via${ties === 1 ? "" : "s"}` : ""}${dropped ? ` (${dropped} piece${dropped === 1 ? "" : "s"} left out where another net was too close)` : ""}. Connect the shields to ${opts.shieldNet}, then run LVS.`,
  };
}

// ---------- live wire estimate ----------

/** Per-layer parasitics as a PDK package gives them (`layout.parasitics.layers`): ohm/sq, aF/µm², aF/µm. */
export type WireTech = Partial<Record<LayerName, { sheetRes?: number; areaCap?: number; fringeCap?: number }>>;

/**
 * A quick estimate of a straight wire's resistance (ohm) and capacitance to substrate (fF)
 * from the package's sheet resistance, area and fringe capacitance (the layer table's generic
 * values when the package gives none): what the routing HUD shows while drawing.
 */
export function wireParasitics(tech: WireTech | undefined, layer: LayerName, lengthNm: number, widthNm: number): { r: number; c: number } {
  const t = tech?.[layer] ?? {};
  const d = LAYER[layer];
  const sheet = t.sheetRes ?? d.sheetRes ?? 0, area = t.areaCap ?? d.areaCap ?? 0, fringe = t.fringeCap ?? d.fringeCap ?? 0;
  const L = Math.max(0, lengthNm) / 1000, W = Math.max(1e-9, widthNm / 1000);
  return { r: (sheet * L) / W, c: (area * L * W + fringe * 2 * L) / 1000 };
}

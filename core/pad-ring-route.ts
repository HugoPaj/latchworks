// The pad ring's wiring: each pad pin to its core pin on two routing layers (one per direction)
// in tracks around the core, with via stacks, merged cuts and notch fills; and which core edges
// each core pin can be reached across (`pinApproaches`). Pure and PDK-agnostic.

import { LAYER, METAL_STACK, deriveRules, spacingBetween, type Box, type LayerName, type LayoutCell, type LayoutPin, type LayoutRect, type LayoutRef } from "./layout-types.ts";
import { um } from "./pad-ring-package.ts";
import { flattenLayout, overlaps, refBoxOf, SpatialIndex } from "./layout-spatial.ts";
import { pushViaStack } from "./layout-via-stack.ts";
import { PAD_SIDES, PAD_SIDE_NAMES, type PadSide } from "./pad-ring-package.ts";

export interface Wire {
  layer: LayerName;
  box: Box;
  net: string;
}

/** One connection from a pad pin (or a rail tie) to a core pin. */
export interface Hookup {
  net: string;
  side: PadSide;
  /** The pad's pin in die coordinates, and the layer it is on. */
  pin: Box;
  layer: LayerName;
  what: string;
  /** The core pin. */
  core: LayoutPin;
  /** The core edge the connection reaches the core pin across (the edge nearest the pin). */
  band: PadSide;
  /**
   * The pin is a conductor on the vertical (or, on the E/W sides, horizontal) routing layer that
   * runs past every track of its side (a supply stripe): no landing is drawn, the wiring starts
   * with the via onto its track at the pin's centre line, and the caller draws the conductor.
   */
  direct?: boolean;
  /** Set by `routeHookups`: the track (y on the S/N sides, x on E/W) the connection runs along first. */
  track?: number;
}

export const isVertical = (s: PadSide) => s === "S" || s === "N";

export const grow = (b: Box, d: number): Box => ({ x1: b.x1 - d, y1: b.y1 - d, x2: b.x2 + d, y2: b.y2 + d });
export const touchesOrOverlaps = (a: Box, b: Box) => a.x1 <= b.x2 && b.x1 <= a.x2 && a.y1 <= b.y2 && b.y1 <= a.y2;
/** Edge-to-edge distance between two boxes (0 when they touch or overlap). */
export function gap(a: Box, b: Box): number {
  const dx = Math.max(0, Math.max(a.x1, b.x1) - Math.min(a.x2, b.x2));
  const dy = Math.max(0, Math.max(a.y1, b.y1) - Math.min(a.y2, b.y2));
  return Math.hypot(dx, dy);
}

export interface RouteEnv {
  die: Box;
  edge: number;
  depth: number;
  coreBox: Box;
  H: LayerName;
  V: LayerName;
  w: number;
  pitch: number;
  margin: number;
  rules: ReturnType<typeof deriveRules>;
  grid: number;
}

/**
 * Wires each pad pin to its core pin: a landing on the pad pin's own layer out past the pad's
 * core edge, a via up to the routing layers and out to a track of the pad's side, along it (and
 * round a corner to the band beside the core edge nearest the core pin, when that is another
 * side), then a via down to the core pin's layer outside the core and a short stub on that layer
 * into the pin. Wires along x run on `H` and along y on `V`, so connections cross only on
 * different layers; nothing of the ring is drawn above the core.
 *
 * Tracks are counted outward from the core, one `pitch` apart. Every landing is drawn first;
 * then each connection takes the first tracks (nearest the core) on which none of its wires
 * comes within spacing of another net's: two connections that do not overlap along a side share
 * a track, and a landing beside another side's channel (an east pad level with the north
 * tracks) is passed by. Throws, saying what to do, when a connection finds no free track before
 * the ring.
 */
export function routeHookups(hooks: Hookup[], env: RouteEnv): Wire[] {
  const { die, edge, depth, coreBox, H, V, w, pitch, margin, rules, grid } = env;
  const snap = (v: number) => Math.round(v / grid) * grid;
  const half = Math.floor(w / 2 / grid) * grid;
  /** Where the wires being built go: `drawn`, or one connection's trial. */
  let out: Wire[] = [];
  const seg = (layer: LayerName, x1: number, y1: number, x2: number, y2: number, net: string) => {
    out.push({ layer, net, box: { x1: Math.min(x1, x2) - half, y1: Math.min(y1, y2) - half, x2: Math.max(x1, x2) + w - half, y2: Math.max(y1, y2) + w - half } });
  };
  const via = (x: number, y: number, from: LayerName, to: LayerName, net: string) => {
    if (from === to) return;
    const added: LayoutRect[] = [];
    pushViaStack(added, x, y, from, to, net, rules, grid);
    for (const r of added) out.push({ layer: r.layer, net, box: { x1: r.x1, y1: r.y1, x2: r.x2, y2: r.y2 } });
  };
  /** The last piece: on the core pin's layer from the via at (x, y), outside the core, straight into the pin. */
  const stub = (h: Hookup, x: number, y: number) => {
    const c = h.core, layer = c.layer, min = rules.minWidth[layer] ?? grid;
    if (isVertical(h.band)) {
      const sw = Math.max(min, Math.min(w, c.x2 - c.x1));
      const x1 = snap(Math.min(Math.max(x - sw / 2, c.x1), c.x2 - sw));
      out.push({ layer, net: h.net, box: { x1, x2: x1 + sw, y1: Math.min(y - half, c.y1), y2: Math.max(y + w - half, c.y2) } });
    } else {
      const sw = Math.max(min, Math.min(w, c.y2 - c.y1));
      const y1 = snap(Math.min(Math.max(y - sw / 2, c.y1), c.y2 - sw));
      out.push({ layer, net: h.net, box: { y1, y2: y1 + sw, x1: Math.min(x - half, c.x1), x2: Math.max(x + w - half, c.x2) } });
    }
  };
  const inner = { S: die.y1 + edge + depth, N: die.y2 - edge - depth, W: die.x1 + edge + depth, E: die.x2 - edge - depth };
  // Tracks: per band, counted outward from the core, as far as the ring's core side leaves room for a wire.
  const trackAt = (band: PadSide, k: number) => {
    if (band === "S") return snap(coreBox.y1 - margin - k * pitch);
    if (band === "N") return snap(coreBox.y2 + margin + k * pitch);
    if (band === "W") return snap(coreBox.x1 - margin - k * pitch);
    return snap(coreBox.x2 + margin + k * pitch);
  };
  const space = Math.max(rules.minSpacing[H] ?? 0, rules.minSpacing[V] ?? 0);
  const fits = (band: PadSide, t: number) =>
    band === "S" ? t - half - space >= inner.S : band === "N" ? t + w - half + space <= inner.N : band === "W" ? t - half - space >= inner.W : t + w - half + space <= inner.E;
  const tracksOf = (band: PadSide) => {
    let k = 0;
    while (fits(band, trackAt(band, k))) k++;
    return Math.max(k, 1);
  };
  const capacity: Record<PadSide, number> = { S: tracksOf("S"), E: tracksOf("E"), N: tracksOf("N"), W: tracksOf("W") };
  const opposite: Record<PadSide, PadSide> = { S: "N", N: "S", E: "W", W: "E" };
  const order = [...hooks].sort((a, b) => PAD_SIDES.indexOf(a.side) - PAD_SIDES.indexOf(b.side) || centreDist(b, coreBox) - centreDist(a, coreBox));
  const reach = 3 * w;
  for (const h of order) if (h.band === opposite[h.side]) throw new Error(`${h.what} is on the ${PAD_SIDE_NAMES[h.side]} side and the core's ${h.net} pin faces the ${PAD_SIDE_NAMES[h.band]} side. Put that pad on the ${PAD_SIDE_NAMES[h.band]} side (or a side next to it), then generate again.`);
  // Each connection's pad end, at the pin's centre line (on the grid, inside the pin).
  const padAt = (h: Hookup) => (isVertical(h.side) ? snap(Math.min(Math.max((h.pin.x1 + h.pin.x2) / 2, h.pin.x1 + half), h.pin.x2 - (w - half))) : snap(Math.min(Math.max((h.pin.y1 + h.pin.y2) / 2, h.pin.y1 + half), h.pin.y2 - (w - half))));
  /**
   * The layer a north or south pad's drop to its track runs on (see `wiresOf`): the pad pin's own
   * metal when it is below H, the metal just below H when the pin is on H (a drop on H would cut
   * every other connection's run along the side), else V.
   */
  const dropLayer = (h: Hookup): LayerName => {
    const at = METAL_STACK.indexOf(h.layer), top = METAL_STACK.indexOf(H);
    if (h.band !== h.side || at < 0 || at > top) return V;
    return at < top ? h.layer : top > 0 ? METAL_STACK[top - 1] : V;
  };
  let drawn: Wire[] = [];
  // The landings: on the pad pin's layer from the pin out past the ring, and the via up to the routing layer of the side.
  for (const h of order) {
    if (h.direct) continue;
    out = drawn;
    const p = padAt(h), n = h.net;
    if (isVertical(h.side)) {
      const over = { x1: Math.max(h.pin.x1, p - half), x2: Math.min(h.pin.x2, p + w - half), y1: h.pin.y1, y2: h.pin.y2 };
      out.push({ layer: h.layer, net: n, box: over });
      const vy = snap(inner[h.side as "S" | "N"] + (h.side === "S" ? 1 : -1) * reach);
      out.push({ layer: h.layer, net: n, box: h.side === "S" ? { x1: over.x1, x2: over.x2, y1: h.pin.y2, y2: vy + w - half } : { x1: over.x1, x2: over.x2, y1: vy - half, y2: h.pin.y1 } });
      via(p, vy, h.layer, dropLayer(h), n);
    } else {
      const over = { y1: Math.max(h.pin.y1, p - half), y2: Math.min(h.pin.y2, p + w - half), x1: h.pin.x1, x2: h.pin.x2 };
      out.push({ layer: h.layer, net: n, box: over });
      const vx = snap(inner[h.side as "E" | "W"] + (h.side === "W" ? 1 : -1) * reach);
      out.push({ layer: h.layer, net: n, box: h.side === "W" ? { y1: over.y1, y2: over.y2, x1: h.pin.x2, x2: vx + w - half } : { y1: over.y1, y2: over.y2, x1: vx - half, x2: h.pin.x1 } });
      via(vx, p, h.layer, H, n);
    }
  }
  // One connection's wires from its landing on, with `k1` its track beside its own side and `k2` the one beside its pin's edge.
  const wiresOf = (h: Hookup, k1: number, k2: number): { wires: Wire[]; track: number } => {
    out = [];
    const n = h.net, p = padAt(h), coreLayer = h.core.layer;
    const cxp = snap((h.core.x1 + h.core.x2) / 2), cyp = snap((h.core.y1 + h.core.y2) / 2);
    const t1 = trackAt(h.side, k1);
    if (isVertical(h.side)) {
      if (h.direct) {
        // A stripe on the vertical layer: it crosses the track itself; only the via is needed.
        via(p, t1, h.layer, H, n);
      } else {
        const vy = snap(inner[h.side as "S" | "N"] + (h.side === "S" ? 1 : -1) * reach);
        // Out to a track that runs on into the core pin: the run on H reaches the gate behind that pin,
        // so the drop from the pad goes below H (on the pad pin's own layer when it is), and the run
        // is joined to the pad (its diodes) as soon as it is made, not one metal later (the antenna rule).
        const low = dropLayer(h);
        seg(low, p, vy, p, t1, n);
        via(p, t1, low, H, n);
      }
      if (h.band === h.side) {
        seg(H, p, t1, cxp, t1, n);
        via(cxp, t1, H, coreLayer, n);
        stub(h, cxp, t1);
      } else {
        const tv = trackAt(h.band, k2);
        seg(H, p, t1, tv, t1, n);
        via(tv, t1, H, V, n);
        seg(V, tv, t1, tv, cyp, n);
        via(tv, cyp, V, coreLayer, n);
        stub(h, tv, cyp);
      }
    } else {
      if (h.direct) throw new Error(`${h.what} runs along the ${PAD_SIDE_NAMES[h.side]} side; a stripe can only be joined from the north or south side. Fix the stripe's side, then place it again.`);
      const vx = snap(inner[h.side as "E" | "W"] + (h.side === "W" ? 1 : -1) * reach);
      seg(H, vx, p, t1, p, n);
      via(t1, p, H, V, n);
      if (h.band === h.side) {
        seg(V, t1, p, t1, cyp, n);
        via(t1, cyp, V, coreLayer, n);
        stub(h, t1, cyp);
      } else {
        const t = trackAt(h.band, k2);
        seg(V, t1, p, t1, t, n);
        via(t1, t, V, H, n);
        seg(H, t1, t, cxp, t, n);
        via(cxp, t, H, coreLayer, n);
        stub(h, cxp, t);
      }
    }
    return { wires: out, track: t1 };
  };
  // Another net's wire within spacing; or, of the same net, two cuts near but apart (overlapping ones
  // merge below), or two metals near but apart that face each other only corner to corner: the notch
  // fill below would be their whole bounding box, which may cover another net's wire.
  const diagonal = (p: Box, q: Box) => Math.min(p.x2, q.x2) <= Math.max(p.x1, q.x1) && Math.min(p.y2, q.y2) <= Math.max(p.y1, q.y1);
  const tooClose = (a: Wire, b: Wire, net: string) => {
    if (b.layer !== a.layer) return false;
    if (b.net !== net) return overlaps(a.box, b.box) || gap(a.box, b.box) < spacingBetween(rules, a.layer, a.box, b.box);
    if (overlaps(a.box, b.box)) return false;
    const d = gap(a.box, b.box), space = rules.minSpacing[a.layer] ?? 0;
    return LAYER[a.layer].kind === "cut" ? d < space : d > 0 && d < space && diagonal(a.box, b.box);
  };
  const clashes = (wires: Wire[], net: string) => {
    for (const [i, a] of wires.entries()) {
      const space = Math.max(rules.minSpacing[a.layer] ?? 0, ...(rules.wideSpacing ?? []).filter((r) => r.layer === a.layer).map((r) => r.value));
      for (const o of index.query(grow(a.box, space))) if (tooClose(a, drawn[o.i], net)) return true;
      if (LAYER[a.layer].kind === "cut" && wires.slice(i + 1).some((b) => tooClose(a, b, net))) return true;
    }
    return false;
  };
  const landings = drawn.slice();
  let index: SpatialIndex<Box & { i: number }>;
  // A connection that clashes everywhere on a die far larger than it needs would try every pair of
  // tracks: past this many trials it is refused as having none.
  const MAX_TRIALS = 20000;
  /** Each connection in turn on its nearest free tracks; the one that finds none, if any. */
  const routeInOrder = (seq: Hookup[]): Hookup | null => {
  drawn = landings.slice();
  index = new SpatialIndex(drawn.map((x, i) => ({ ...x.box, i })));
  for (const h of seq) {
    const turns = h.band !== h.side;
    let found: { wires: Wire[]; track: number } | null = null;
    let trials = 0;
    // The nearest free tracks: the fewest steps out from the core in all.
    for (let sum = 0; !found && trials < MAX_TRIALS && sum < capacity[h.side] + (turns ? capacity[h.band] : 0); sum++) {
      for (let k1 = Math.max(0, sum - (turns ? capacity[h.band] - 1 : 0)); k1 <= Math.min(sum, capacity[h.side] - 1) && trials < MAX_TRIALS; k1++, trials++) {
        const k2 = sum - k1;
        if (!turns && k2) continue;
        const trial = wiresOf(h, k1, k2);
        if (!clashes(trial.wires, h.net)) {
          found = trial;
          break;
        }
      }
    }
    if (!found) return h;
    h.track = found.track;
    drawn.push(...found.wires);
    index = new SpatialIndex(drawn.map((x, i) => ({ ...x.box, i })));
  }
  return null;
  };
  // The nearest free track is a greedy choice: a connection that took one early can wall in a later
  // one (a south pad's run across the pins of connections turning in from the east). The one left
  // without a track goes first next time, once per connection, before the side is given up on.
  let seq = order;
  let failed = routeInOrder(seq);
  const promoted = new Set<Hookup>();
  while (failed && !promoted.has(failed)) {
    const again: Hookup = failed;
    promoted.add(again);
    seq = [again, ...seq.filter((x) => x !== again)];
    failed = routeInOrder(seq);
  }
  if (failed) {
    const h = failed, turns = h.band !== h.side;
    const where = turns ? `the ${PAD_SIDE_NAMES[h.side]} and ${PAD_SIDE_NAMES[h.band]} sides` : `the ${PAD_SIDE_NAMES[h.side]} side`;
    throw new Error(`The connection of ${h.what} to the core's ${h.net} pin finds no free track between the core and the ring on ${where}. Make the die larger, or move pads to the emptier sides, then generate again.`);
  }
  out = drawn;
  // Two via stacks of a connection close together (a pad level with its core pin) would draw
  // overlapping cuts, which no cut rule allows: keep the first, whose metal pads the second's overlap.
  const cuts: Wire[] = [];
  const kept = out.filter((x) => {
    if (LAYER[x.layer].kind !== "cut") return true;
    if (cuts.some((c) => c.layer === x.layer && c.net === x.net && overlaps(c.box, x.box))) return false;
    cuts.push(x);
    return true;
  });
  // Two pieces of one net's metal closer than the layer's spacing (two via stacks of a pad
  // level with its core pin) leave a notch: fill the gap between them.
  const fills: Wire[] = [];
  for (const [i, a] of kept.entries()) {
    if (LAYER[a.layer].kind === "cut") continue;
    const space = rules.minSpacing[a.layer] ?? 0;
    for (const b of kept.slice(i + 1)) {
      if (b.layer !== a.layer || b.net !== a.net) continue;
      const g = gap(a.box, b.box);
      if (g === 0 || g >= space) continue;
      const x1 = Math.max(a.box.x1, b.box.x1), x2 = Math.min(a.box.x2, b.box.x2);
      const y1 = Math.max(a.box.y1, b.box.y1), y2 = Math.min(a.box.y2, b.box.y2);
      // Facing along y (their x ranges overlap): fill between them over the shared x range; along x likewise.
      // The fill spans both pieces along the gap, so it is no narrower than they are.
      const box = x2 > x1 ? { x1, x2, y1: Math.min(a.box.y1, b.box.y1), y2: Math.max(a.box.y2, b.box.y2) } : y2 > y1 ? { y1, y2, x1: Math.min(a.box.x1, b.box.x1), x2: Math.max(a.box.x2, b.box.x2) } : { x1: Math.min(a.box.x1, b.box.x1), y1: Math.min(a.box.y1, b.box.y1), x2: Math.max(a.box.x2, b.box.x2), y2: Math.max(a.box.y2, b.box.y2) };
      fills.push({ layer: a.layer, net: a.net, box });
    }
  }
  return [...kept, ...fills];
}

const centreDist = (h: Hookup, core: Box) => (isVertical(h.side) ? Math.abs((h.pin.x1 + h.pin.x2) / 2 - (core.x1 + core.x2) / 2) : Math.abs((h.pin.y1 + h.pin.y2) / 2 - (core.y1 + core.y2) / 2));

/** The edges of the core box from nearest to farthest from a core pin. */
function edgesByDistance(pin: Box, core: Box): PadSide[] {
  const px = (pin.x1 + pin.x2) / 2, py = (pin.y1 + pin.y2) / 2;
  const d: [PadSide, number][] = [["S", py - core.y1], ["N", core.y2 - py], ["W", px - core.x1], ["E", core.x2 - px]];
  return d.sort((a, b) => a[1] - b[1]).map((x) => x[0]);
}

/**
 * The core edges each of the core's pins can be reached across, nearest first: a straight piece
 * of the pin's own layer from the pin out to that edge must pass no shape of another net (with
 * the layer's spacing). In the core's own coordinates.
 */
export function pinApproaches(core: LayoutCell, w: number): Map<string, PadSide[]> {
  const rules = core.rules;
  const shapes = flattenLayout(core).shapes.filter((s) => s.layer !== "BOUNDARY" && s.role !== "keepout");
  const idx = new SpatialIndex(shapes);
  const b = core.bbox;
  const out = new Map<string, PadSide[]>();
  for (const pin of core.pins) {
    const space = rules.minSpacing[pin.layer] ?? 0;
    const reach = Math.max(space, ...(rules.wideSpacing ?? []).filter((r) => r.layer === pin.layer).map((r) => r.value));
    const sides = edgesByDistance(pin, b).filter((side) => {
      const sw = Math.min(w, isVertical(side) ? pin.x2 - pin.x1 : pin.y2 - pin.y1);
      const cx = (pin.x1 + pin.x2) / 2, cy = (pin.y1 + pin.y2) / 2;
      const run: Box =
        side === "S" ? { x1: cx - sw / 2, x2: cx + sw / 2, y1: b.y1 - space, y2: pin.y2 }
        : side === "N" ? { x1: cx - sw / 2, x2: cx + sw / 2, y1: pin.y1, y2: b.y2 + space }
        : side === "W" ? { y1: cy - sw / 2, y2: cy + sw / 2, x1: b.x1 - space, x2: pin.x2 }
        : { y1: cy - sw / 2, y2: cy + sw / 2, x1: pin.x1, x2: b.x2 + space };
      // Wide-wire spacing only where the way out runs beside a shape for longer than the rule's run
      // length (IHP's Mn.e): a pin at the core's edge between two risers still gets out.
      return !idx.query(grow(run, reach)).some((c) => c.layer === pin.layer && c.net !== pin.net && (overlaps(c, run) || gap(c, run) < spacingBetween(rules, pin.layer, c, run, { parallelRun: true })));
    });
    if (!out.has(pin.net)) out.set(pin.net, sides);
  }
  return out;
}

/**
 * Holds wires drawn around a placed core to two rules: nothing crosses the core's own shapes on
 * a layer except on the wire's net (and only the pin's own metal where a core shape has no net),
 * and wires of different nets keep the layer's spacing. Throws with what to do. `what` names the
 * wiring in messages ("the pad ring").
 */
export function checkRouteWires(wires: Wire[], core: LayoutCell, coreRef: Pick<LayoutRef, "x" | "y" | "rot" | "mirror"> & { nets?: Record<string, string> }, coreBox: Box, rules: ReturnType<typeof deriveRules>, what: string): void {
  // A core net as the wiring names it (a placement may rename the core's nets).
  const top = (n: string | undefined) => (n === undefined ? undefined : coreRef.nets?.[n] ?? n);
  // Nothing of ours may cross the core's own shapes on a layer, except on the net itself.
  const flatCore = flattenLayout({ ...core, shapes: core.shapes });
  const coreShapes = flatCore.shapes.filter((s) => s.layer !== "BOUNDARY").map((s) => ({ ...s, ...refBoxOf(coreRef, s), net: top(s.net) }));
  const coreIdx = new SpatialIndex(coreShapes);
  for (const s of wires) {
    if (!overlaps(s.box, grow(coreBox, rules.minSpacing[s.layer] ?? 0))) continue;
    const space = Math.max(rules.minSpacing[s.layer] ?? 0, ...(rules.wideSpacing ?? []).filter((r) => r.layer === s.layer).map((r) => r.value));
    for (const c of coreIdx.query(grow(s.box, space))) {
      if (c.layer !== s.layer || (c.net && c.net === s.net) || c.role === "keepout") continue;
      if (gap(c, s.box) >= spacingBetween(rules, s.layer, c, s.box, { parallelRun: true }) && !overlaps(c, s.box)) continue;
      if (!c.net && touchesOrOverlaps(c, s.box)) {
        // A shape of the core without a net that our wire lands on: only the pin's own metal may.
        const pin = core.pins.find((p) => top(p.net) === s.net);
        if (pin && overlaps(refBoxOf(coreRef, pin), c)) continue;
      }
      throw new Error(`The wire from ${what} to the core's ${s.net} pin would touch the core's ${LAYER[s.layer].label}${c.net ? ` of net ${c.net}` : ""} near (${um(c.x1)}, ${um(c.y1)}). Move the core's ${s.net} pin to the core's edge, or clear the metal above it, then generate again.`);
    }
  }
  // Two of our wires of different nets must keep apart on every layer.
  const own = new SpatialIndex(wires.map((x, i) => ({ ...x.box, i })));
  for (const [i, a] of wires.entries()) {
    const space = Math.max(rules.minSpacing[a.layer] ?? 0, ...(rules.wideSpacing ?? []).filter((r) => r.layer === a.layer).map((r) => r.value));
    for (const o of own.query(grow(a.box, space))) {
      const b = wires[o.i];
      if (o.i <= i || b.layer !== a.layer || b.net === a.net) continue;
      if (gap(a.box, b.box) >= spacingBetween(rules, a.layer, a.box, b.box)) continue;
      throw new Error(`The connections of ${a.net} and ${b.net} would cross on ${LAYER[a.layer].label} near (${um(Math.max(a.box.x1, b.box.x1))}, ${um(Math.max(a.box.y1, b.box.y1))}). Put one of their pads on another side, or swap their order on the side, then generate again.`);
    }
  }

}

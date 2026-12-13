// The pad ring's wiring: each pad pin to its core pin on two routing layers (one per direction)
// in tracks around the core, with via stacks, merged cuts and notch fills; and which core edges
// each core pin can be reached across (`pinApproaches`). Pure and PDK-agnostic.

import { LAYER, deriveRules, spacingBetween, type Box, type LayerName, type LayoutCell, type LayoutPin, type LayoutRect, type LayoutRef } from "./layout-types.ts";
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
 */
export function routeHookups(hooks: Hookup[], env: RouteEnv): Wire[] {
  const { die, edge, depth, coreBox, H, V, w, pitch, margin, rules, grid } = env;
  const snap = (v: number) => Math.round(v / grid) * grid;
  const half = Math.floor(w / 2 / grid) * grid;
  const out: Wire[] = [];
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
  // Tracks: per band, counted outward from the core.
  const used: Record<PadSide, number> = { S: 0, E: 0, N: 0, W: 0 };
  const track = (band: PadSide) => {
    const k = used[band]++;
    if (band === "S") return snap(coreBox.y1 - margin - k * pitch);
    if (band === "N") return snap(coreBox.y2 + margin + k * pitch);
    if (band === "W") return snap(coreBox.x1 - margin - k * pitch);
    return snap(coreBox.x2 + margin + k * pitch);
  };
  const opposite: Record<PadSide, PadSide> = { S: "N", N: "S", E: "W", W: "E" };
  const order = [...hooks].sort((a, b) => PAD_SIDES.indexOf(a.side) - PAD_SIDES.indexOf(b.side) || centreDist(b, coreBox) - centreDist(a, coreBox));
  const reach = 3 * w;
  for (const h of order) {
    const n = h.net;
    if (h.band === opposite[h.side]) throw new Error(`${h.what} is on the ${PAD_SIDE_NAMES[h.side]} side and the core's ${n} pin faces the ${PAD_SIDE_NAMES[h.band]} side. Put that pad on the ${PAD_SIDE_NAMES[h.band]} side (or a side next to it), then generate again.`);
    const cxp = snap((h.core.x1 + h.core.x2) / 2), cyp = snap((h.core.y1 + h.core.y2) / 2);
    const coreLayer = h.core.layer;
    if (isVertical(h.side)) {
      // Landing: over the pin, then out from its core-side edge to a via.
      const px = snap(Math.min(Math.max((h.pin.x1 + h.pin.x2) / 2, h.pin.x1 + half), h.pin.x2 - (w - half)));
      const dir = h.side === "S" ? 1 : -1;
      if (!h.direct) {
        const over = { x1: Math.max(h.pin.x1, px - half), x2: Math.min(h.pin.x2, px + w - half), y1: h.pin.y1, y2: h.pin.y2 };
        out.push({ layer: h.layer, net: n, box: over });
        const vy = snap(inner[h.side as "S" | "N"] + dir * reach);
        out.push({ layer: h.layer, net: n, box: h.side === "S" ? { x1: over.x1, x2: over.x2, y1: h.pin.y2, y2: vy + w - half } : { x1: over.x1, x2: over.x2, y1: vy - half, y2: h.pin.y1 } });
        via(px, vy, h.layer, V, n);
        const t0 = track(h.side);
        seg(V, px, vy, px, t0, n);
        via(px, t0, V, H, n);
        h.track = t0;
      } else {
        // A stripe on the vertical layer: it crosses the track itself; only the via is needed.
        h.track = track(h.side);
        via(px, h.track, h.layer, H, n);
      }
      const t = h.track;
      if (h.band === h.side) {
        seg(H, px, t, cxp, t, n);
        via(cxp, t, H, coreLayer, n);
        stub(h, cxp, t);
      } else {
        const tv = track(h.band);
        seg(H, px, t, tv, t, n);
        via(tv, t, H, V, n);
        seg(V, tv, t, tv, cyp, n);
        via(tv, cyp, V, coreLayer, n);
        stub(h, tv, cyp);
      }
    } else {
      if (h.direct) throw new Error(`${h.what} runs along the ${PAD_SIDE_NAMES[h.side]} side; a stripe can only be joined from the north or south side. Fix the stripe's side, then place it again.`);
      const py = snap(Math.min(Math.max((h.pin.y1 + h.pin.y2) / 2, h.pin.y1 + half), h.pin.y2 - (w - half)));
      const dir = h.side === "W" ? 1 : -1;
      const over = { y1: Math.max(h.pin.y1, py - half), y2: Math.min(h.pin.y2, py + w - half), x1: h.pin.x1, x2: h.pin.x2 };
      out.push({ layer: h.layer, net: n, box: over });
      const vx = snap(inner[h.side as "E" | "W"] + dir * reach);
      out.push({ layer: h.layer, net: n, box: h.side === "W" ? { y1: over.y1, y2: over.y2, x1: h.pin.x2, x2: vx + w - half } : { y1: over.y1, y2: over.y2, x1: vx - half, x2: h.pin.x1 } });
      via(vx, py, h.layer, H, n);
      const tv = track(h.side);
      seg(H, vx, py, tv, py, n);
      via(tv, py, H, V, n);
      if (h.band === h.side) {
        seg(V, tv, py, tv, cyp, n);
        via(tv, cyp, V, coreLayer, n);
        stub(h, tv, cyp);
      } else {
        const t = track(h.band);
        seg(V, tv, py, tv, t, n);
        via(tv, t, V, H, n);
        seg(H, tv, t, cxp, t, n);
        via(cxp, t, H, coreLayer, n);
        stub(h, cxp, t);
      }
    }
  }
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

// Shared model of the foundry digital flow's router (`core/digital-router.ts` is the entry): the
// detailed-routing kernel's flat-buffer input and output, the router's layers, cuts, vias and
// results, the typed-array heap and int list the searches run on, the router's layer stack for a
// package (`routerStack`), and the geometry of routed wires and vias.
//
// Pure: no Node or DOM imports, no PDK names. Deterministic: integer nm, every order by index or
// name, every heap tie broken by node index.

import type { Pdk, PdkStdCellRouteLayer } from "./pdk.ts";
import { CUT_LINKS, METAL_STACK, deriveRules, type Box, type DrcRules, type LayerName } from "./layout-types.ts";
import type { PnrRouteSegment } from "./digital-pnr.ts";
import { cmp, metalIndex } from "./digital-util.ts";

export const BIG = 1e300;

// =====================================================================================
// The kernel's flat typed buffers
// =====================================================================================

/**
 * Everything the detailed router needs, as flat buffers. A node is `(layer * ny + iy) * nx + ix`;
 * a node is on its layer's track when `valid` is 1. Ownership masks hold -1 (free), -2 (no net
 * may use it) or a net index (only that net may use it).
 */
export interface RouteGridKernelInput {
  nx: number;
  ny: number;
  nLayers: number;
  /** Column and row coordinates, nm, increasing. */
  xs: Int32Array;
  ys: Int32Array;
  /** Per layer: 0 horizontal (moves along x), 1 vertical (moves along y). */
  dir: Uint8Array;
  /** Per node: 1 on a track of its layer. */
  valid: Uint8Array;
  /** Per node: a wire through or ending at the node. */
  blockWire: Int32Array;
  /** Per node: the wire from the node to the next node along its layer's direction. */
  blockEdge: Int32Array;
  /** Per node of layers 0 .. nLayers-2: the via from the node up to the layer above. */
  blockVia: Int32Array;
  /** Per node (optional): the net whose own fixed metal lies just beyond the node along its track; that net's wire may not end there (it is lengthened to reach the metal). */
  nearAlong?: Int32Array;
  /** Per layer, nm: half the wire width, half the via landing along and across the track, spacing, track pitch. */
  wireHalf: Int32Array;
  padAlongHalf: Int32Array;
  padAcrossHalf: Int32Array;
  space: Int32Array;
  pitch: Int32Array;
  /** Per layer, nm²: the smallest island (0: no rule). */
  minArea: Float64Array;
  /** Per layer: cost per nm of wire. */
  layerCost: Float64Array;
  /** Per layer, nm: the longest same-layer run a net may have (0: no limit). */
  antennaMax: Float64Array;
  /** Per cut level (between layer k and k + 1), nm: half the cut and the cut spacing. */
  cutHalf: Int32Array;
  cutSpace: Int32Array;
  /** Cost of one via, in the same units as a nm of wire. */
  viaCost: number;
  nNets: number;
  /** Per net: 1 to route it. */
  route: Uint8Array;
  /** Per net, its terminal groups `groupStart[n] .. groupStart[n+1]`; per group its nodes `nodeStart[g] .. nodeStart[g+1]` in `groupNodes`. A group is one piece of metal (a pin landing, an I/O pin, a fixed wire). */
  groupStart: Int32Array;
  nodeStart: Int32Array;
  groupNodes: Int32Array;
  /** Per net, node-index bounds the search stays in first: ix1, iy1, ix2, iy2 (inclusive). */
  corridor: Int32Array;
  /** The nets to route, in order. */
  netOrder: Int32Array;
  maxIterations: number;
  presentFactor: number;
  presentGrowth: number;
  historyFactor: number;
  /** 1: lengthen islands below the layer's minimum area along their track. */
  minAreaPatch: number;
  /** Per node, carried over from an earlier call (optional). */
  history?: Float64Array;
}

export interface RouteGridKernelOutput {
  /** Per net: 0 routed, 1 a terminal could not be reached, 2 shorts or spacing left after the last iteration, 3 an island below the minimum area, 4 not routed (not asked for), 5 a notch against its own metal left after every retry. */
  status: Uint8Array;
  /** Per net `edgeStart[n] .. edgeStart[n+1]`: nodes whose wire to the next node along the layer the net uses (sorted). */
  edgeStart: Int32Array;
  edges: Int32Array;
  /** Per net: lower nodes of its vias (sorted). */
  viaStart: Int32Array;
  vias: Int32Array;
  /** Per net: every node it uses (sorted). */
  nodeStart: Int32Array;
  nodes: Int32Array;
  /** Per net: hops forced by the antenna limit; nodes added by the minimum-area patch. */
  antennaBreaks: Int32Array;
  patched: Int32Array;
  /** Per net: a node where a conflict or failure was left (-1 none). */
  problemNode: Int32Array;
  iterations: number;
  conflicts: number;
  expansions: number;
  history: Float64Array;
}

/** A binary min-heap of (key, node) on two growable typed arrays; ties by node index. */
export function typedHeap() {
  let keys = new Float64Array(4096);
  let vals = new Int32Array(4096);
  let size = 0;
  const less = (i: number, j: number) => keys[i] < keys[j] || (keys[i] === keys[j] && vals[i] < vals[j]);
  const swap = (i: number, j: number) => {
    const k = keys[i];
    keys[i] = keys[j];
    keys[j] = k;
    const v = vals[i];
    vals[i] = vals[j];
    vals[j] = v;
  };
  return {
    clear() {
      size = 0;
    },
    get size() {
      return size;
    },
    push(key: number, val: number) {
      if (size === keys.length) {
        const k2 = new Float64Array(keys.length * 2);
        k2.set(keys);
        keys = k2;
        const v2 = new Int32Array(vals.length * 2);
        v2.set(vals);
        vals = v2;
      }
      let i = size++;
      keys[i] = key;
      vals[i] = val;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!less(i, p)) break;
        swap(i, p);
        i = p;
      }
    },
    /** Pops the smallest; its key is left in `lastKey`. */
    pop(): number {
      const top = vals[0];
      this.lastKey = keys[0];
      size--;
      if (size > 0) {
        keys[0] = keys[size];
        vals[0] = vals[size];
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < size && less(l, m)) m = l;
          if (r < size && less(r, m)) m = r;
          if (m === i) break;
          swap(i, m);
          i = m;
        }
      }
      return top;
    },
    lastKey: 0,
  };
}

/** A growable list of int32 (no object per element). */
export function intList() {
  let a = new Int32Array(256);
  let n = 0;
  return {
    get length() {
      return n;
    },
    push(v: number) {
      if (n === a.length) {
        const b = new Int32Array(a.length * 2);
        b.set(a);
        a = b;
      }
      a[n++] = v;
    },
    at(i: number) {
      return a[i];
    },
    clear() {
      n = 0;
    },
    toSorted(): Int32Array {
      return a.slice(0, n).sort();
    },
  };
}

/** The first index of a sorted array whose value is `v` or more. */
export function lowerBound(a: Int32Array, v: number): number {
  let lo = 0, hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (a[m] < v) lo = m + 1;
    else hi = m;
  }
  return lo;
}

// =====================================================================================
// The router on the design
// =====================================================================================

/** One routing layer as the router uses it (nm). */
export interface RouterLayer {
  layer: LayerName;
  direction: "H" | "V";
  pitch: number;
  offset: number;
  width: number;
  spacing: number;
  /** The via landing on this layer, along and across its tracks (every landing on a layer is this size). */
  padAlong: number;
  padAcross: number;
  minArea: number;
  /** Longest same-layer run of one net (0: no limit). */
  antennaMaxNm: number;
}

/** One cut level between two routing layers (nm). */
export interface RouterCut {
  cut: LayerName;
  lower: LayerName;
  upper: LayerName;
  size: number;
  spacing: number;
}

export interface RouterVia {
  cut: LayerName;
  lower: LayerName;
  upper: LayerName;
  x: number;
  y: number;
}

/** Where a net's pin meets its wiring: the STA node (`inst/pin` or a port), its metal and a point on the grid. */
export interface RoutedPin {
  node: string;
  layer: LayerName;
  x: number;
  y: number;
  box: Box;
}

export interface RoutedNetGeometry {
  net: string;
  /** Wire centre lines (DEF style; drawn `width` wide and half a width past each end). */
  segments: PnrRouteSegment[];
  vias: RouterVia[];
  pins: RoutedPin[];
  /** Nodes added to reach a layer's minimum area. */
  minAreaPatches: number;
  /** Hops forced by the antenna limit. */
  antennaBreaks: number;
}

export interface RouteProblem {
  net: string;
  reason: string;
  fix: string;
}

export interface RouteResult {
  design: string;
  layers: RouterLayer[];
  cuts: RouterCut[];
  /** Every routed net (frozen ones included), sorted by name. */
  nets: RoutedNetGeometry[];
  /** Nets routed by this call (with `onlyNets`, the subset and any frozen net it had to free). */
  routedNets: string[];
  /** Clock nets whose FIXED wiring crowded another net's metal: left out, the net routed by the router (draw and time them without it). */
  droppedFixedRoutes: string[];
  /** Frozen nets that clashed with new cells or wires and were routed again. */
  unfrozen: string[];
  unrouted: RouteProblem[];
  /** Every net with two or more terminals is routed, with no short or spacing conflict left. */
  complete: boolean;
  iterations: number;
  global: { gcellNm: number; gx: number; gy: number; overflow: number; capacityH: number; capacityV: number };
  stats: { nodes: number; nets: number; expansions: number; minAreaPatches: number; antennaBreaks: number };
  warnings: string[];
}

export interface RouteOptions {
  /** Route only these nets; every other routed net of `previous` stays as it is (an obstruction). */
  onlyNets?: string[];
  /** The earlier routing `onlyNets` starts from. */
  previous?: RouteResult;
  /** PathFinder iterations (default 40). */
  maxIterations?: number;
  /** Longest same-layer run per net, µm (a number for every layer, or per layer); false turns the check off. Default: from the package's antenna ratios at `gateAreaUm2`. */
  antenna?: false | { maxLayerLengthUm?: number | Partial<Record<LayerName, number>>; gateAreaUm2?: number };
  /** Lengthen islands below the layer's minimum area (default true). */
  minAreaPatch?: boolean;
  /** GCell side, µm (default four rows). */
  gcellUm?: number;
  /** Per-layer cost factors (default 1, the pin-access layer's first routing layer 1.5). */
  layerCost?: Partial<Record<LayerName, number>>;
}

export interface Obstacle extends Box {
  layer: LayerName;
  /** Net index, or -1: belongs to no net (blocks every net). */
  net: number;
}

export interface Terminal {
  net: string;
  node: string;
  layer: LayerName;
  box: Box;
  x: number;
  y: number;
}

/** The pad of a via on one layer at (x, y): `along` follows the layer's tracks. */
export function padBox(l: RouterLayer, x: number, y: number): Box {
  const a = l.padAlong / 2, c = l.padAcross / 2;
  return l.direction === "H" ? { x1: x - a, y1: y - c, x2: x + a, y2: y + c } : { x1: x - c, y1: y - a, x2: x + c, y2: y + a };
}

/** The shapes (layer, box) a routed net draws: wires, via landings on both layers, cuts. */
export function routedNetShapes(net: Pick<RoutedNetGeometry, "segments" | "vias">, layers: RouterLayer[], cuts: RouterCut[]): { layer: LayerName; box: Box; kind: "wire" | "pad" | "cut" }[] {
  const out: { layer: LayerName; box: Box; kind: "wire" | "pad" | "cut" }[] = [];
  const byLayer = new Map(layers.map((l) => [l.layer, l]));
  for (const s of net.segments) {
    const h = s.width / 2;
    out.push({ layer: s.layer, box: { x1: Math.min(s.x1, s.x2) - h, y1: Math.min(s.y1, s.y2) - h, x2: Math.max(s.x1, s.x2) + h, y2: Math.max(s.y1, s.y2) + h }, kind: "wire" });
  }
  for (const v of net.vias) {
    const c = cuts.find((k) => k.cut === v.cut);
    const lo = byLayer.get(v.lower), hi = byLayer.get(v.upper);
    if (lo) out.push({ layer: lo.layer, box: padBox(lo, v.x, v.y), kind: "pad" });
    if (hi) out.push({ layer: hi.layer, box: padBox(hi, v.x, v.y), kind: "pad" });
    if (c) {
      const h = c.size / 2;
      out.push({ layer: c.cut, box: { x1: v.x - h, y1: v.y - h, x2: v.x + h, y2: v.y + h }, kind: "cut" });
    }
  }
  // Two landings on one wired track closer than the spacing: the slot the wider landings leave
  // beside the wire between them is filled at the landings' width (no notch).
  for (const l of layers) {
    const pads = out.filter((o) => o.kind === "pad" && o.layer === l.layer).map((o) => o.box);
    const h = l.direction === "H";
    const keyed = new Map<number, Box[]>();
    for (const b of pads) {
      const k = h ? b.y1 + b.y2 : b.x1 + b.x2;
      (keyed.get(k) ?? keyed.set(k, []).get(k)!).push(b);
    }
    for (const k of [...keyed.keys()].sort((a, b) => a - b)) {
      const list = keyed.get(k)!.sort((a, b) => (h ? a.x1 - b.x1 : a.y1 - b.y1));
      for (let i = 0; i + 1 < list.length; i++) {
        const a = list[i], b = list[i + 1];
        const lo = h ? a.x2 : a.y2, hi = h ? b.x1 : b.y1;
        if (!(hi > lo && hi - lo < l.spacing)) continue;
        const c2 = k / 2;
        const wired = net.segments.some((s) => s.layer === l.layer && (h ? s.y1 === c2 && s.y2 === c2 && Math.min(s.x1, s.x2) <= lo && Math.max(s.x1, s.x2) >= hi : s.x1 === c2 && s.x2 === c2 && Math.min(s.y1, s.y2) <= lo && Math.max(s.y1, s.y2) >= hi));
        if (!wired) continue;
        out.push({ layer: l.layer, box: h ? { x1: a.x1, y1: a.y1, x2: b.x2, y2: a.y2 } : { x1: a.x1, y1: a.y1, x2: a.x2, y2: b.y2 }, kind: "pad" });
      }
    }
    // Two landings face to face on neighbouring tracks closer than the spacing (a jog of one pitch
    // between two pins of one cell on one net, which the kernel cannot route otherwise): the gap
    // between them is filled. No other net's metal can be there, as it would be too near both.
    const across = new Map<string, Box[]>();
    for (const b of pads) {
      const k = h ? `${b.x1},${b.x2}` : `${b.y1},${b.y2}`;
      (across.get(k) ?? across.set(k, []).get(k)!).push(b);
    }
    for (const k of [...across.keys()].sort(cmp)) {
      const list = across.get(k)!.sort((a, b) => (h ? a.y1 - b.y1 : a.x1 - b.x1));
      for (let i = 0; i + 1 < list.length; i++) {
        const a = list[i], b = list[i + 1];
        const lo = h ? a.y2 : a.x2, hi = h ? b.y1 : b.x1;
        if (!(hi > lo && hi - lo < l.spacing)) continue;
        out.push({ layer: l.layer, box: h ? { x1: a.x1, y1: lo, x2: a.x2, y2: hi } : { x1: lo, y1: a.y1, x2: hi, y2: a.y2 }, kind: "pad" });
      }
    }
  }
  return out;
}

export function enclosureOf(rules: DrcRules, cut: LayerName, outer: LayerName): { value: number; ends: number } {
  let value = 0, ends = 0;
  for (const r of rules.minEnclosure) {
    if (r.inner !== cut || !r.outer.includes(outer) || r.only || (r.where && r.where !== outer)) continue;
    value = Math.max(value, r.value);
    ends = Math.max(ends, r.ends ?? r.value);
  }
  return { value, ends: Math.max(value, ends) };
}

/** The router's layers and cut levels for a package and a highest layer (`maxRouteLayer`). */
export function routerStack(pdk: Pdk, maxRouteLayer: LayerName, opts: Pick<RouteOptions, "antenna"> = {}): { layers: RouterLayer[]; cuts: RouterCut[] } {
  const cfg = pdk.layout?.stdCells;
  if (!cfg) throw new Error(`The package ${pdk.id} has no layout.stdCells section. Add one (docs/pdk-package-format.md) before routing a digital block.`);
  const rules = deriveRules(pdk);
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const up = (v: number) => Math.ceil(v / g - 1e-9) * g;
  const first = metalIndex(cfg.firstRouteLayer), top = metalIndex(maxRouteLayer);
  if (first < 0) throw new Error(`firstRouteLayer ${cfg.firstRouteLayer} is not a metal layer. Name one of ${METAL_STACK.join(", ")} in layout.stdCells.`);
  if (top < first) throw new Error(`maxRouteLayer ${maxRouteLayer} is below the first routing layer ${cfg.firstRouteLayer}. Raise maxRouteLayer.`);
  const rls: PdkStdCellRouteLayer[] = cfg.routeLayers
    .filter((l) => metalIndex(l.layer) >= first && metalIndex(l.layer) <= top && l.layer !== cfg.pinAccessLayer)
    .sort((a, b) => metalIndex(a.layer) - metalIndex(b.layer));
  if (!rls.length) throw new Error(`No routing layer of layout.stdCells.routeLayers lies between ${cfg.firstRouteLayer} and ${maxRouteLayer}. Add one or raise maxRouteLayer.`);
  for (let i = 0; i + 1 < rls.length; i++)
    if (metalIndex(rls[i + 1].layer) !== metalIndex(rls[i].layer) + 1)
      throw new Error(`The routing layers skip a metal between ${rls[i].layer} and ${rls[i + 1].layer}; the router needs every metal from ${cfg.firstRouteLayer} up. List it in layout.stdCells.routeLayers.`);
  const cuts: RouterCut[] = [];
  for (let i = 0; i + 1 < rls.length; i++) {
    const link = CUT_LINKS.find(([, ls]) => ls[0] === rls[i].layer && ls[1] === rls[i + 1].layer);
    if (!link) throw new Error(`No cut layer joins ${rls[i].layer} and ${rls[i + 1].layer}. Check the package's layers.`);
    const cut = link[0];
    const size = rules.cutSize?.[cut] ?? rules.minWidth[cut] ?? 20 * g;
    cuts.push({ cut, lower: rls[i].layer, upper: rls[i + 1].layer, size, spacing: rules.minSpacing[cut] ?? size });
  }
  const antenna = opts.antenna;
  const gate = (antenna && antenna.gateAreaUm2) || 0.5;
  const layers: RouterLayer[] = rls.map((l, i) => {
    const width = Math.max(l.width, rules.minWidth[l.layer] ?? 0);
    let along = width, across = width;
    for (const c of [cuts[i - 1], cuts[i]]) {
      if (!c) continue;
      const e = enclosureOf(rules, c.cut, l.layer);
      along = Math.max(along, c.size + 2 * e.ends);
      across = Math.max(across, c.size + 2 * e.value);
    }
    let antennaMaxNm = 0;
    if (antenna !== false) {
      const want = antenna?.maxLayerLengthUm;
      const v = typeof want === "number" ? want : want?.[l.layer];
      if (v !== undefined) antennaMaxNm = Math.round(v * 1000);
      else {
        const r = (rules.antenna ?? []).find((a) => a.layer === l.layer);
        if (r && r.ratio > 0) {
          const gateNm2 = gate * 1e6;
          antennaMaxNm = Math.floor(r.mode === "sidewall" && r.thickness ? (r.ratio * gateNm2) / (2 * r.thickness) : (r.ratio * gateNm2) / width);
        }
      }
    }
    return {
      layer: l.layer,
      direction: l.direction,
      pitch: l.pitch,
      offset: l.offset ?? l.pitch / 2,
      width: 2 * up(width / 2),
      spacing: rules.minSpacing[l.layer] ?? width,
      padAlong: 2 * up(along / 2),
      padAcross: 2 * up(across / 2),
      minArea: rules.minArea[l.layer] ?? 0,
      antennaMaxNm,
    };
  });
  return { layers, cuts };
}

/** A FIXED route's wires and vias as router geometry (its vias drawn with the router's landings and cut). */
export function fixedRouteGeometry(route: { segments: PnrRouteSegment[]; vias: { lower: LayerName; x: number; y: number }[] }, cuts: RouterCut[]): Pick<RoutedNetGeometry, "segments" | "vias"> {
  const vias: RouterVia[] = [];
  for (const v of route.vias) {
    const c = cuts.find((k) => k.lower === v.lower);
    if (c) vias.push({ cut: c.cut, lower: c.lower, upper: c.upper, x: v.x, y: v.y });
  }
  return { segments: route.segments.map((s) => ({ ...s })), vias };
}

/** Gap between two boxes: touching (or overlapping), else the Euclidean distance between them. */
export const gapOf = (a: Box, b: Box) => {
  const dx = Math.max(0, b.x1 - a.x2, a.x1 - b.x2), dy = Math.max(0, b.y1 - a.y2, a.y1 - b.y2);
  return { touch: dx === 0 && dy === 0, d: Math.sqrt(dx * dx + dy * dy) };
};

/**
 * The connected pieces of a net's fixed wiring, as a piece number per segment (the lowest index
 * in the piece): segments on one layer whose drawn boxes touch, and segments a via joins. The
 * clock tree draws one L per edge, and two edges leaving a driver on different layers (or from
 * neighbouring tracks) do not touch, so the router joins the pieces like any other terminals.
 */
export function fixedRoutePieces(segs: PnrRouteSegment[], vias: { lower: LayerName; upper: LayerName; x: number; y: number }[]): number[] {
  const parent = segs.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a: number, b: number) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };
  const boxes = segs.map((s) => {
    const h = (s.width ?? 0) / 2;
    return { x1: Math.min(s.x1, s.x2) - h, y1: Math.min(s.y1, s.y2) - h, x2: Math.max(s.x1, s.x2) + h, y2: Math.max(s.y1, s.y2) + h };
  });
  const touch = (a: Box, b: Box) => a.x1 <= b.x2 && b.x1 <= a.x2 && a.y1 <= b.y2 && b.y1 <= a.y2;
  for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++) if (segs[i].layer === segs[j].layer && touch(boxes[i], boxes[j])) union(i, j);
  for (const v of vias) {
    const at = { x1: v.x, y1: v.y, x2: v.x, y2: v.y };
    const on = segs.map((s, i) => ((s.layer === v.lower || s.layer === v.upper) && touch(boxes[i], at) ? i : -1)).filter((i) => i >= 0);
    for (const i of on.slice(1)) union(on[0], i);
  }
  return segs.map((_, i) => find(i));
}

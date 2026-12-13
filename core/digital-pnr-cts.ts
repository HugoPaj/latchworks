// Place and route (digital-pnr.ts): the balanced clock tree with its fixed trunks and branches.
//
// Pure: no Node or DOM imports, no PDK names. Deterministic: integer nm, every sort broken by name.

import type { PdkStdCellRouteLayer } from "./pdk.ts";
import { METAL_STACK, spacingBetween, type Box, type LayerName } from "./layout-types.ts";
import { orientBox } from "./digital-stdcell.ts";
import { parseSdc, type SdcConstraints } from "./digital-sta.ts";
import { cmp, cutsBetween, enclosure, metalIndex, r6 } from "./digital-util.ts";
import {
  prep,
  master,
  layerLabel,
  bufferPins,
  cloneDesign,
  routeLayersUpTo,
  pinPoint,
  netPins,
  assignPinAccess,
  occupancy,
  ecoPlace,
  syncInstances,
  type Ctx,
  type PnrFixedRoute,
  type PnrRouteSegment,
  type PnrViaInstance,
  type PnrDesign,
  type PnrContext,
} from "./digital-pnr-types.ts";
import { timeDesign, wireRcModel, type PnrTiming } from "./digital-pnr-timing.ts";

// =====================================================================================
// Clock tree
// =====================================================================================

export interface ClockTreeOptions {
  /** The clock's input port (default: the SDC's only clock source). */
  clockPort?: string;
  /** Most sinks or child buffers per buffer (default 16, or less when the buffer's Liberty or the SDC allows less fanout). */
  maxFanout?: number;
  /** Layers of the fixed trunks (horizontal) and branches (vertical); default the highest of each direction at or below maxRouteLayer that carries no power straps. */
  clockLayers?: { h?: LayerName; v?: LayerName };
  /** With the corners and constraints, the clock latency is timed at every corner. */
  timing?: PnrTiming;
}

export interface ClockTreeSink {
  pin: string;
  /** Buffers between the clock port and this sink. */
  level: number;
  /** Tree wire from the port to the sink, µm (Manhattan). */
  pathUm: number;
  /** Wire-only Elmore estimate, ns. */
  wireDelay: number;
}

export interface ClockTreeResult {
  design: PnrDesign;
  net: string;
  buffers: string[];
  depth: number;
  maxFanout: number;
  /** Largest number of loads any tree buffer drives. */
  worstFanout: number;
  sinks: ClockTreeSink[];
  /** Per corner when timed: latency over the sinks and the skew. */
  latency: { corner: string; min: number; max: number; skew: number }[];
  /** The skew the hold repair must allow for (ns): timed skew when timed, else the wire estimate's. */
  skewBoundNs: number;
  routes: PnrFixedRoute[];
}

function nearestTrack(v: number, layer: PdkStdCellRouteLayer): number {
  const off = layer.offset ?? layer.pitch / 2;
  return off + Math.round((v - off) / layer.pitch) * layer.pitch;
}

interface ClockShape extends Box {
  layer: LayerName;
  /** A pin's way in: wire of its own net must touch it or keep the spacing (a closer gap is a notch). */
  access?: boolean;
  /** The net, or null: blocks every net (a cell obstruction). */
  net: string | null;
}

/** Offsets in tracks tried around each end of a clock wire, nearest first. */
const TRACK_STEPS = [0, -1, 1, -2, 2, -3, 3, -4, 4];

/**
 * The fixed wiring of one clock edge, kept clear of everything the router will not move: the
 * power grid's rails, straps and via stacks, the I/O pins, the placed cells' metal on the clock
 * layers, and the trunks already drawn for the tree's other nets (each at its layer's spacing,
 * wide-metal spacing included). An edge is an L from the driver's track to the load's: the
 * horizontal run first or the vertical one first, on the nearest tracks or neighbouring ones,
 * the least moved clear choice winning. When no choice within four tracks is clear the nearest
 * L is kept with a warning, and the router wires that net itself.
 */
function clockWiring(design: PnrDesign, ctx: Ctx, hL: PdkStdCellRouteLayer, vL: PdkStdCellRouteLayer) {
  const { rules, cfg } = ctx;
  const fp = design.floorplan;
  const lowL = metalIndex(hL.layer) < metalIndex(vL.layer) ? hL.layer : vL.layer;
  const highL = lowL === hL.layer ? vL.layer : hL.layer;
  const viaLevels = cutsBetween(lowL, highL);
  const widthOf = (l: LayerName) => Math.max(cfg.routeLayers.find((r) => r.layer === l)?.width ?? 0, rules.minWidth[l] ?? 0);
  const cutSize = (c: LayerName) => rules.cutSize?.[c] ?? rules.minWidth[c] ?? ctx.g * 20;
  // A via's landing on a metal: wide enough for any cut next to it with its enclosure (the router's landing fits inside).
  const padOf = (l: LayerName) => {
    const i = metalIndex(l);
    let side = widthOf(l);
    for (const c of [...cutsBetween(METAL_STACK[i - 1] ?? l, l), ...cutsBetween(l, METAL_STACK[i + 1] ?? l)]) side = Math.max(side, cutSize(c.cut) + 2 * enclosure(rules, c.cut, l));
    return side;
  };
  const layers = new Set<LayerName>([hL.layer, vL.layer, ...viaLevels.flatMap((v) => [v.cut, v.lower, v.upper])]);
  const isCut = new Set(viaLevels.map((v) => v.cut));
  const spacingOf = (layer: LayerName, a: Box, b: Box) => (isCut.has(layer) ? (rules.minSpacing[layer] ?? cutSize(layer)) : spacingBetween(rules, layer, a, b));
  let reach = 0;
  for (const l of layers) reach = Math.max(reach, rules.minSpacing[l] ?? 0);
  for (const w of rules.wideSpacing ?? []) if (layers.has(w.layer)) reach = Math.max(reach, w.value);

  // ---- what the wiring must stay clear of ----
  const binW = 10000;
  const bins = new Map<string, ClockShape[]>();
  const add = (s: ClockShape) => {
    if (!layers.has(s.layer)) return;
    for (let bx = Math.floor(s.x1 / binW); bx <= Math.floor(s.x2 / binW); bx++)
      for (let by = Math.floor(s.y1 / binW); by <= Math.floor(s.y2 / binW); by++) {
        const k = `${bx},${by}`;
        (bins.get(k) ?? bins.set(k, []).get(k)!).push(s);
      }
  };
  const pg = design.powerGrid;
  if (pg) {
    for (const s of [...pg.rails, ...pg.straps]) add({ layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, net: s.net });
    const defs = new Map(pg.viaDefs.map((d) => [d.name, d]));
    for (const v of pg.vias) for (const r of defs.get(v.via)?.rects ?? []) add({ layer: r.layer, x1: r.x1 + v.x, y1: r.y1 + v.y, x2: r.x2 + v.x, y2: r.y2 + v.y, net: v.net });
  }
  for (const p of fp.pins) add({ layer: p.layer, ...p.box, net: p.net });
  const pinsOf = new Map<string, Record<string, string>>();
  for (const i of design.netlist.instances) pinsOf.set(i.name, i.pins);
  for (const inst of design.instances) {
    if (!inst.placed) continue;
    const m = ctx.masters.get(inst.cell);
    if (!m) continue;
    const place = (b: Box) => {
      const o = orientBox(b, inst.orientation, m.width, m.height);
      return { x1: o.x1 + inst.x, y1: o.y1 + inst.y, x2: o.x2 + inst.x, y2: o.y2 + inst.y };
    };
    for (const s of m.obs) if (layers.has(s.layer)) add({ layer: s.layer, ...place(s), net: null });
    for (const p of m.pins) for (const s of p.shapes) if (layers.has(s.layer)) add({ layer: s.layer, ...place(s), net: pinsOf.get(inst.name)?.[p.name] ?? inst.pins?.[p.name] ?? `${inst.name}/${p.name}` });
  }
  // The signal pins' ways in: each access landing on the first routing layer and the via up from
  // it on every cross track over it (the router's only ways onto the pin). A trunk over the only
  // one walls the pin in, and the router cannot move a fixed trunk.
  const chosen = new Map<string, { points: { pin: string; pad: Box }[]; y0: number }[]>();
  const rowY = new Map(fp.rows.map((r) => [r.index, r.y]));
  (design.pinAccess ?? []).forEach((row, ri) => {
    for (const ch of row ?? []) chosen.set(ch.instName, [{ points: ch.points, y0: rowY.get(ri) ?? 0 }]);
  });
  const reserve = (net: string, pad: Box) => {
    if (layers.has(cfg.firstRouteLayer)) add({ layer: cfg.firstRouteLayer, ...pad, net, access: true });
    const cross = [hL, vL].find((l) => l.layer !== cfg.firstRouteLayer && metalIndex(l.layer) === metalIndex(cfg.firstRouteLayer) + 1);
    if (!cross) return;
    const h = padOf(cross.layer) / 2;
    const horizontal = cross.direction === "H";
    const [lo, hi] = horizontal ? [pad.y1, pad.y2] : [pad.x1, pad.x2];
    const mid = horizontal ? (pad.x1 + pad.x2) / 2 : (pad.y1 + pad.y2) / 2;
    for (let t = nearestTrack(lo, cross); t <= hi; t += cross.pitch) {
      if (t < lo) continue;
      add(horizontal ? { layer: cross.layer, x1: mid - h, y1: t - h, x2: mid + h, y2: t + h, net, access: true } : { layer: cross.layer, x1: t - h, y1: mid - h, x2: t + h, y2: mid + h, net, access: true });
    }
  };
  for (const inst of design.instances) {
    if (!inst.placed) continue;
    const pins = pinsOf.get(inst.name) ?? inst.pins;
    if (!pins) continue;
    let sets = chosen.get(inst.name);
    if (!sets) {
      const entry = ctx.pinAccess?.entries.find((e) => e.cell === inst.cell && e.orientation === inst.orientation);
      sets = entry ? entry.patterns.map((p) => ({ points: p.points.map((q) => ({ pin: q.pin, pad: { x1: q.pad.x1 + inst.x, y1: q.pad.y1, x2: q.pad.x2 + inst.x, y2: q.pad.y2 } })), y0: inst.y })) : [];
    }
    for (const set of sets)
      for (const pt of set.points) {
        const net = pins[pt.pin];
        if (net) reserve(net, { x1: pt.pad.x1, y1: pt.pad.y1 + set.y0, x2: pt.pad.x2, y2: pt.pad.y2 + set.y0 });
      }
  }
  const clear = (shapes: ClockShape[]) => {
    for (const s of shapes)
      for (let bx = Math.floor((s.x1 - reach) / binW); bx <= Math.floor((s.x2 + reach) / binW); bx++)
        for (let by = Math.floor((s.y1 - reach) / binW); by <= Math.floor((s.y2 + reach) / binW); by++)
          for (const o of bins.get(`${bx},${by}`) ?? []) {
            if (o.layer !== s.layer) continue;
            const dx = Math.max(0, o.x1 - s.x2, s.x1 - o.x2), dy = Math.max(0, o.y1 - s.y2, s.y1 - o.y2);
            if (o.net !== null && o.net === s.net) {
              if (o.access && !(dx === 0 && dy === 0) && Math.sqrt(dx * dx + dy * dy) < spacingOf(s.layer, s, o)) return false;
              continue;
            }
            if ((dx === 0 && dy === 0) || Math.sqrt(dx * dx + dy * dy) < spacingOf(s.layer, s, o)) return false;
          }
    return true;
  };

  // ---- one edge ----
  type Wire = { segments: PnrRouteSegment[]; vias: PnrViaInstance[]; shapes: ClockShape[] };
  const viaName = (cut: LayerName) => `pnr_${cut}_${Math.max(hL.width, vL.width)}x${Math.max(hL.width, vL.width)}`;
  const build = (net: string, x0: number, y0: number, x1: number, y1: number, hFirst: boolean): Wire => {
    const w: Wire = { segments: [], vias: [], shapes: [] };
    const hy = hFirst ? y0 : y1, vx = hFirst ? x1 : x0;
    if (x0 !== x1) w.segments.push({ layer: hL.layer, x1: Math.min(x0, x1), y1: hy, x2: Math.max(x0, x1), y2: hy, width: hL.width });
    if (y0 !== y1) w.segments.push({ layer: vL.layer, x1: vx, y1: Math.min(y0, y1), x2: vx, y2: Math.max(y0, y1), width: vL.width });
    if (x0 !== x1 && y0 !== y1)
      for (const lvl of viaLevels) {
        w.vias.push({ net, via: viaName(lvl.cut), lower: lvl.lower, x: vx, y: hy });
        const c = cutSize(lvl.cut) / 2;
        w.shapes.push({ layer: lvl.cut, x1: vx - c, y1: hy - c, x2: vx + c, y2: hy + c, net });
        for (const l of [lvl.lower, lvl.upper]) {
          const h = padOf(l) / 2;
          w.shapes.push({ layer: l, x1: vx - h, y1: hy - h, x2: vx + h, y2: hy + h, net });
        }
      }
    for (const s of w.segments) {
      const h = s.width / 2;
      w.shapes.push({ layer: s.layer, x1: s.x1 - h, y1: s.y1 - h, x2: s.x2 + h, y2: s.y2 + h, net });
    }
    return w;
  };
  const inDie = (w: Wire) => w.shapes.every((s) => s.x1 >= fp.die.x1 && s.y1 >= fp.die.y1 && s.x2 <= fp.die.x2 && s.y2 <= fp.die.y2);
  const choices: { d: number[]; hFirst: boolean; cost: number; order: number }[] = [];
  for (const a of TRACK_STEPS)
    for (const b of TRACK_STEPS)
      for (const c of TRACK_STEPS)
        for (const e of TRACK_STEPS)
          for (const hFirst of [true, false]) choices.push({ d: [a, b, c, e], hFirst, cost: Math.abs(a) + Math.abs(b) + Math.abs(c) + Math.abs(e), order: choices.length });
  choices.sort((p, q) => p.cost - q.cost || p.order - q.order);
  return (net: string, from: { x: number; y: number }, at: { x: number; y: number }): { segments: PnrRouteSegment[]; vias: PnrViaInstance[] } => {
    const x0 = nearestTrack(from.x, vL), y0 = nearestTrack(from.y, hL);
    const x1 = nearestTrack(at.x, vL), y1 = nearestTrack(at.y, hL);
    let pick: Wire | null = null;
    for (const ch of choices) {
      const [a, b, c, e] = ch.d;
      // a straight run stays straight: moving its ends apart would only add an elbow
      if (x0 === x1 && a !== c) continue;
      if (y0 === y1 && b !== e) continue;
      const w = build(net, x0 + a * vL.pitch, y0 + b * hL.pitch, x1 + c * vL.pitch, y1 + e * hL.pitch, ch.hFirst);
      if (inDie(w) && clear(w.shapes)) {
        pick = w;
        break;
      }
    }
    if (!pick) {
      pick = build(net, x0, y0, x1, y1, true);
      design.warnings.push(`No clear track within ${TRACK_STEPS[TRACK_STEPS.length - 1]} pitches for the clock tree's fixed wiring of ${net} near (${x1}, ${y0}); the router will wire ${net} itself. Move the power straps or lower the utilisation to leave the clock layers room.`);
    }
    for (const s of pick.shapes) add(s);
    return { segments: pick.segments, vias: pick.vias };
  };
}

/** The most loads the timing allows `cell`'s output `pin`: its max_fanout, else its library's default_max_fanout, and the SDC's set_max_fanout, the least over the corners. */
export function clockBufferFanoutLimit(cell: string, pin: string, timing?: PnrTiming, sdc?: SdcConstraints): number | undefined {
  const lims: number[] = [];
  for (const c of timing?.corners ?? [])
    for (const lib of c.libraries) {
      const lc = lib.cells.find((x) => x.name === cell);
      if (!lc) continue;
      // Both the pin's and the library's default, the smaller binding, as the timer checks them.
      for (const v of [lc.pins.find((p) => p.name === pin)?.maxFanout, lib.defaultMaxFanout]) if (v !== undefined && v > 0) lims.push(v);
    }
  if (sdc?.maxFanout !== undefined && sdc.maxFanout > 0) lims.push(sdc.maxFanout);
  return lims.length ? Math.floor(Math.min(...lims)) : undefined;
}

/**
 * A balanced buffer tree for one clock: the sinks are cut by median bisection into groups of at
 * most `maxFanout` level by level, so every sink sits behind the same number of buffers; each
 * buffer goes to the centroid of what it drives and is legalised into the nearest free sites.
 * Every net of the tree gets fixed trunk (horizontal) and branch (vertical) wires on the upper
 * routing layers within maxRouteLayer, from the driver's track to each load's.
 */
export function synthesizeClockTree(design: PnrDesign, context: PnrContext, opts: ClockTreeOptions = {}): ClockTreeResult {
  const ctx = prep(context);
  const { cfg } = ctx;
  const fp = design.floorplan;
  if (opts.maxFanout !== undefined && !(opts.maxFanout >= 2)) throw new Error(`maxFanout ${opts.maxFanout} is too small for a clock tree. Give 2 or more.`);
  let port = opts.clockPort;
  const sdc = opts.timing ? (typeof opts.timing.sdc === "string" ? parseSdc(opts.timing.sdc, { ports: design.netlist.ports, design: design.netlist.name }) : opts.timing.sdc) : undefined;
  if (!port && sdc) {
    const srcs = sdc.clocks.flatMap((c) => c.sources);
    if (srcs.length === 1) port = srcs[0];
  }
  if (!port) throw new Error("Name the clock's input port (clockPort), or pass timing with an SDC that defines one clock on a port.");
  const p = design.netlist.ports.find((q) => q.name === port && q.direction === "input");
  if (!p) throw new Error(`${port} is not an input port of ${design.name}. Name the port the clock comes in on.`);
  const clockNet = p.net ?? p.name;

  // ---- layers ----
  const layers = routeLayersUpTo(cfg, fp.maxRouteLayer);
  const pick = (dir: "H" | "V", want?: LayerName) => {
    if (want) {
      if (metalIndex(want) > metalIndex(fp.maxRouteLayer))
        throw new Error(`Clock layer ${layerLabel(ctx.pdk, want)} (${want}) is above the highest routing layer ${layerLabel(ctx.pdk, fp.maxRouteLayer)} (${fp.maxRouteLayer}). Pick clock layers at or below it.`);
      const l = cfg.routeLayers.find((x) => x.layer === want);
      if (!l || l.direction !== dir) throw new Error(`Clock layer ${want} is not a ${dir === "H" ? "horizontal" : "vertical"} routing layer of layout.stdCells.routeLayers. Name one that is.`);
      return l;
    }
    const c = layers.filter((l) => l.direction === dir && !fp.powerStrapLayers.includes(l.layer));
    const l = c[c.length - 1] ?? layers.filter((x) => x.direction === dir).pop();
    if (!l) throw new Error(`No ${dir === "H" ? "horizontal" : "vertical"} routing layer at or below ${fp.maxRouteLayer} for the clock tree. Raise maxRouteLayer or add a layer to layout.stdCells.routeLayers.`);
    return l;
  };
  const hL = pick("H", opts.clockLayers?.h), vL = pick("V", opts.clockLayers?.v);

  const bufName = cfg.clockBufferCells.find((c) => ctx.masters.has(c)) ?? cfg.bufferCells.find((c) => ctx.masters.has(c));
  if (!bufName) throw new Error("The package lists no clock buffer or buffer cell its library has. Add one to layout.stdCells.clockBufferCells.");
  const bm = master(ctx, bufName);
  const bp = bufferPins(bm);
  // A tree buffer drives no more than the sign-off STA allows it (the Liberty's max_fanout or
  // default_max_fanout, the SDC's set_max_fanout), whichever is least.
  const F = opts.maxFanout ?? Math.max(2, Math.min(16, clockBufferFanoutLimit(bufName, bp.output, opts.timing, sdc) ?? 16));

  const out = cloneDesign(design);
  const ioPin = fp.pins.find((q) => q.name === port);
  const nets = netPins(out, ctx);
  const sinkNodes = (nets.get(clockNet)?.nodes ?? []).filter((n) => n.node !== port);
  type Node = { node: string; x: number; y: number };
  const sinks: Node[] = sinkNodes.map((s) => ({ ...s })).sort((a, b) => cmp(a.node, b.node));
  const result: ClockTreeResult = { design: out, net: clockNet, buffers: [], depth: 0, maxFanout: F, worstFanout: sinks.length, sinks: [], latency: [], skewBoundNs: 0, routes: [] };
  if (sinks.length <= 1) {
    out.clockTree = { net: clockNet, buffers: [], nets: [clockNet], depth: 0, skewBoundNs: 0 };
    result.design = out;
    return result;
  }
  let depth = 1;
  while (F ** depth < sinks.length) depth++;

  const partition = (pts: Node[], k: number): Node[][] => {
    if (k <= 1 || pts.length <= 1) return [pts];
    let x1 = Infinity, x2 = -Infinity, y1 = Infinity, y2 = -Infinity;
    for (const q of pts) {
      x1 = Math.min(x1, q.x);
      x2 = Math.max(x2, q.x);
      y1 = Math.min(y1, q.y);
      y2 = Math.max(y2, q.y);
    }
    const byX = x2 - x1 >= y2 - y1;
    const s = [...pts].sort((a, b) => (byX ? a.x - b.x || a.y - b.y : a.y - b.y || a.x - b.x) || cmp(a.node, b.node));
    const kA = Math.ceil(k / 2);
    const nA = Math.round((s.length * kA) / k);
    return [...partition(s.slice(0, nA), kA), ...partition(s.slice(nA), k - kA)];
  };

  interface TreeBuf {
    name: string;
    level: number;
    x: number;
    y: number;
    loads: ({ kind: "sink"; node: Node } | { kind: "buf"; buf: TreeBuf })[];
    outNet: string;
  }
  const taken = new Set([...out.instances.map((i) => i.name), ...out.netlist.instances.map((i) => i.name)]);
  const netsTaken = new Set([...out.netlist.instances.flatMap((i) => Object.values(i.pins)), ...out.netlist.ports.map((q) => q.net ?? q.name)]);
  const base = clockNet.replace(/[^A-Za-z0-9_]/g, "_");
  let serial = 0;
  const all: TreeBuf[] = [];
  const build = (pts: Node[], d: number, level: number): TreeBuf => {
    let name = `cts_${base}_${serial}`;
    while (taken.has(name)) name = `cts_${base}_${++serial}`;
    taken.add(name);
    let outNet = `${clockNet}_cts_${serial}`;
    for (let k = 1; netsTaken.has(outNet); k++) outNet = `${clockNet}_cts_${serial}_${k}`;
    netsTaken.add(outNet);
    serial++;
    const b: TreeBuf = { name, level, x: 0, y: 0, loads: [], outNet };
    all.push(b);
    if (d === 1) {
      b.loads = pts.map((node) => ({ kind: "sink" as const, node }));
    } else {
      const k = Math.ceil(pts.length / F ** (d - 1));
      b.loads = partition(pts, k).map((g) => ({ kind: "buf" as const, buf: build(g, d - 1, level + 1) }));
    }
    const ps = b.loads.map((l) => (l.kind === "sink" ? l.node : l.buf));
    b.x = ps.reduce((a, q) => a + q.x, 0) / ps.length;
    b.y = ps.reduce((a, q) => a + q.y, 0) / ps.length;
    return b;
  };
  const root = build(sinks, depth, 1);

  // ---- netlist: each buffer drives its loads ----
  const sinkNet = new Map<string, string>();
  for (const b of all) {
    for (const l of b.loads) if (l.kind === "sink") sinkNet.set(l.node.node, b.outNet);
  }
  const inNet = new Map<string, string>([[root.name, clockNet]]);
  for (const b of all) for (const l of b.loads) if (l.kind === "buf") inNet.set(l.buf.name, b.outNet);
  for (const inst of out.netlist.instances)
    for (const [pin, net] of Object.entries(inst.pins)) {
      const n = sinkNet.get(`${inst.name}/${pin}`);
      if (net === clockNet && n) inst.pins[pin] = n;
    }
  for (const q of out.netlist.ports) {
    const n = sinkNet.get(q.name);
    if (q.direction === "output" && (q.net ?? q.name) === clockNet && n) q.net = n;
  }
  for (const b of [...all].sort((a, c) => cmp(a.name, c.name))) out.netlist.instances.push({ name: b.name, cell: bm.name, pins: { [bp.input]: inNet.get(b.name)!, [bp.output]: b.outNet } });
  syncInstances(out, ctx, "cts");
  const occ = occupancy(out, ctx);
  const byName = new Map(out.instances.map((i) => [i.name, i]));
  for (const b of [...all].sort((a, c) => c.level - a.level || cmp(a.name, c.name))) ecoPlace(out, ctx, occ, byName.get(b.name)!, b.x, b.y);

  // ---- fixed trunks and branches ----
  const rcm = wireRcModel(context);
  const routes: PnrFixedRoute[] = [];
  const clockWire = clockWiring(out, ctx, hL, vL);
  const ptOf = (b: TreeBuf, pin: string) => pinPoint(ctx, byName.get(b.name)!, pin);
  const sinkInfo: ClockTreeSink[] = [];
  const walk = (b: TreeBuf, from: { x: number; y: number }, net: string, pathUm: number, delay: number) => {
    const at = ptOf(b, bp.input);
    const route = routes.find((r) => r.net === net) ?? (routes.push({ net, segments: [], vias: [] }), routes[routes.length - 1]);
    const wire = clockWire(net, from, at);
    route.segments.push(...wire.segments);
    route.vias.push(...wire.vias);
    const len = Math.abs(at.x - from.x) + Math.abs(at.y - from.y);
    const um = len / 1000;
    const d = delay + rcm.resPerUm * um * (rcm.capPerUm * um) / 2;
    const o = ptOf(b, bp.output);
    for (const l of b.loads) {
      if (l.kind === "buf") walk(l.buf, o, b.outNet, pathUm + um, d);
      else {
        const lu = (Math.abs(l.node.x - o.x) + Math.abs(l.node.y - o.y)) / 1000;
        sinkInfo.push({ pin: l.node.node, level: depth, pathUm: r6(pathUm + um + lu), wireDelay: r6(d + rcm.resPerUm * lu * (rcm.capPerUm * lu) / 2) });
      }
    }
  };
  walk(root, ioPin ? { x: ioPin.x, y: ioPin.y } : { x: fp.core.x1, y: fp.core.y1 }, clockNet, 0, 0);
  for (const r of routes) {
    r.segments.sort((a, b) => cmp(a.layer, b.layer) || a.x1 - b.x1 || a.y1 - b.y1 || a.x2 - b.x2 || a.y2 - b.y2);
    const seen = new Set<string>();
    r.segments = r.segments.filter((s) => {
      const k = `${s.layer},${s.x1},${s.y1},${s.x2},${s.y2}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const vs = new Set<string>();
    r.vias = r.vias.filter((v) => {
      const k = `${v.via},${v.x},${v.y}`;
      if (vs.has(k)) return false;
      vs.add(k);
      return true;
    });
  }
  routes.sort((a, b) => cmp(a.net, b.net));
  out.fixedRoutes = [...out.fixedRoutes.filter((r) => !routes.some((q) => q.net === r.net)), ...routes];
  sinkInfo.sort((a, b) => cmp(a.pin, b.pin));
  const wd = sinkInfo.map((s) => s.wireDelay);
  let skew = wd.length ? r6(Math.max(...wd) - Math.min(...wd)) : 0;
  const latency: ClockTreeResult["latency"] = [];
  if (opts.timing) {
    const sta = timeDesign(out, ctx, opts.timing);
    for (const c of sta.corners) {
      let lo = Infinity, hi = -Infinity;
      for (const s of sinkInfo) {
        const l = c.clockLatency[s.pin];
        if (!l) continue;
        lo = Math.min(lo, l.min);
        hi = Math.max(hi, l.max);
      }
      if (lo <= hi) latency.push({ corner: c.corner, min: r6(lo), max: r6(hi), skew: r6(hi - lo) });
    }
    if (latency.length) skew = Math.max(...latency.map((l) => l.skew));
  }
  const treeNets = [clockNet, ...all.map((b) => b.outNet)].sort(cmp);
  out.clockTree = { net: clockNet, buffers: all.map((b) => b.name).sort(cmp), nets: treeNets, depth, skewBoundNs: skew };
  const pa = assignPinAccess(out, ctx);
  pa.design.warnings.push(...pa.problems);
  return {
    design: pa.design,
    net: clockNet,
    buffers: out.clockTree.buffers,
    depth,
    maxFanout: F,
    worstFanout: Math.max(...all.map((b) => b.loads.length)),
    sinks: sinkInfo,
    latency,
    skewBoundNs: skew,
    routes,
  };
}


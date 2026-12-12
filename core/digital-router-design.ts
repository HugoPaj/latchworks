// Level 2 of the foundry digital flow's router (`core/digital-router.ts` is the entry): the placed
// design on one track lattice over the package's routing layers up to `maxRouteLayer` (never the
// pin-access layer), every obstruction rasterised once into O(1) per-node masks with the foundry's
// spacing (wide-metal spacing included), terminal groups and corridors handed to the kernel
// (`runDetailedRouteKernel`), and the kernel's nodes turned back into DEF-style wires and vias.
// `onlyNets` routes a subset with every other routed net frozen as an obstruction, their geometry
// left byte for byte as it was.
//
// Pure: no Node or DOM imports, no PDK names; everything process-specific comes from
// `layout.stdCells` and the package's rules. Deterministic: integer nm, every order by index or
// name.

import { deriveRules, spacingBetween, type Box, type DrcRules, type LayerName } from "./layout-types.ts";
import { orientBox, type StdCellMaster } from "./digital-stdcell.ts";
import type { PnrContext, PnrDesign, PnrRouteSegment } from "./digital-pnr.ts";
import { cmp, metalIndex } from "./digital-util.ts";
import {
  BIG, fixedRouteGeometry, fixedRoutePieces, gapOf, lowerBound, padBox, routedNetShapes, routerStack, type Obstacle,
  type RouteGridKernelInput, type RouteGridKernelOutput, type RouteOptions, type RouteProblem,
  type RouteResult, type RoutedNetGeometry, type RoutedPin, type RouterCut, type RouterLayer, type RouterVia,
  type Terminal,
} from "./digital-router-types.ts";
import { globalRouteCorridors } from "./digital-router-global.ts";
import { runDetailedRouteKernel } from "./digital-router-kernel.ts";

/** Every signal terminal of the placed design: pin landings from the pin-access choices, I/O pins. */
function designTerminals(design: PnrDesign, firstLayer: LayerName): { terminals: Terminal[]; problems: string[] } {
  const terminals: Terminal[] = [];
  const problems: string[] = [];
  const netOf = new Map<string, Record<string, string>>();
  for (const i of design.netlist.instances) netOf.set(i.name, i.pins);
  for (const i of design.instances) if (i.pins) netOf.set(i.name, i.pins);
  const rowY = new Map(design.floorplan.rows.map((r) => [r.index, r.y]));
  const byInst = new Map(design.instances.map((i) => [i.name, i]));
  const seen = new Set<string>();
  (design.pinAccess ?? []).forEach((row, ri) => {
    const y0 = rowY.get(ri) ?? 0;
    for (const ch of row ?? []) {
      const pins = netOf.get(ch.instName);
      for (const pt of ch.points) {
        const net = pins?.[pt.pin];
        seen.add(`${ch.instName}/${pt.pin}`);
        if (!net) continue;
        const box = { x1: pt.pad.x1, y1: pt.pad.y1 + y0, x2: pt.pad.x2, y2: pt.pad.y2 + y0 };
        terminals.push({ net, node: `${ch.instName}/${pt.pin}`, layer: firstLayer, box, x: pt.x, y: (box.y1 + box.y2) / 2 });
      }
    }
  });
  for (const [inst, pins] of netOf) {
    const pi = byInst.get(inst);
    if (!pi?.placed) continue;
    for (const pin of Object.keys(pins).sort(cmp))
      if (!seen.has(`${inst}/${pin}`) && !design.pinAccess) problems.push(`${inst}/${pin}`);
  }
  for (const p of design.floorplan.pins) terminals.push({ net: p.net, node: p.name, layer: p.layer, box: p.box, x: p.x, y: p.y });
  terminals.sort((a, b) => cmp(a.net, b.net) || cmp(a.node, b.node));
  return { terminals, problems };
}

/** Obstructions of placed cells on the routing layers: their OBS and their pins' metal there. */
function cellObstacles(design: PnrDesign, context: PnrContext, layerSet: Set<LayerName>, netIndex: (n: string | undefined) => number): Obstacle[] {
  const masters = new Map(context.lib.cells.map((m) => [m.name, m]));
  const cfg = context.lib.config;
  const pinsOf = new Map<string, Record<string, string>>();
  for (const i of design.netlist.instances) pinsOf.set(i.name, i.pins);
  for (const i of design.instances) if (i.pins) pinsOf.set(i.name, i.pins);
  const supply = design.powerGrid?.supply ?? cfg.powerGrid.vddName, ground = design.powerGrid?.ground ?? cfg.powerGrid.vssName;
  const out: Obstacle[] = [];
  for (const inst of [...design.instances].sort((a, b) => cmp(a.name, b.name))) {
    if (!inst.placed) continue;
    const m: StdCellMaster | undefined = masters.get(inst.cell);
    if (!m) continue;
    const place = (b: Box) => {
      const o = orientBox(b, inst.orientation, m.width, m.height);
      return { x1: o.x1 + inst.x, y1: o.y1 + inst.y, x2: o.x2 + inst.x, y2: o.y2 + inst.y };
    };
    for (const s of m.obs) if (layerSet.has(s.layer)) out.push({ layer: s.layer, ...place(s), net: -1 });
    for (const p of m.pins)
      for (const s of p.shapes) {
        if (!layerSet.has(s.layer)) continue;
        const net = p.use === "POWER" || p.name === cfg.powerGrid.vddName || p.name === cfg.powerGrid.bulkVddName ? supply : p.use === "GROUND" || p.name === cfg.powerGrid.vssName || p.name === cfg.powerGrid.bulkVssName ? ground : pinsOf.get(inst.name)?.[p.name];
        out.push({ layer: s.layer, ...place(s), net: netIndex(net) });
      }
  }
  return out;
}

/** The power grid's rails, straps and via stacks as obstructions. */
function powerObstacles(design: PnrDesign, netIndex: (n: string | undefined) => number): Obstacle[] {
  const pg = design.powerGrid;
  if (!pg) return [];
  const out: Obstacle[] = [];
  for (const s of [...pg.rails, ...pg.straps]) out.push({ layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, net: netIndex(s.net) });
  const defs = new Map(pg.viaDefs.map((d) => [d.name, d]));
  for (const v of pg.vias) {
    const d = defs.get(v.via);
    if (!d) continue;
    for (const r of d.rects) out.push({ layer: r.layer, x1: r.x1 + v.x, y1: r.y1 + v.y, x2: r.x2 + v.x, y2: r.y2 + v.y, net: netIndex(v.net) });
  }
  return out;
}

/** A binned index of obstructions answering whether shapes come within spacing of another net's metal. */
function obstacleIndex(rules: DrcRules, cuts: RouterCut[]) {
  const binW = 20000;
  const bins = new Map<string, Obstacle[]>();
  const cutOf = new Map(cuts.map((c) => [c.cut, c]));
  return {
    add(list: Obstacle[]) {
      for (const o of list)
        for (let bx = Math.floor(o.x1 / binW); bx <= Math.floor(o.x2 / binW); bx++)
          for (let by = Math.floor(o.y1 / binW); by <= Math.floor(o.y2 / binW); by++) {
            const k = `${bx},${by}`;
            (bins.get(k) ?? bins.set(k, []).get(k)!).push(o);
          }
    },
    clashes(shapes: Obstacle[]): boolean {
      for (const s of shapes)
        for (let bx = Math.floor((s.x1 - 2000) / binW); bx <= Math.floor((s.x2 + 2000) / binW); bx++)
          for (let by = Math.floor((s.y1 - 2000) / binW); by <= Math.floor((s.y2 + 2000) / binW); by++)
            for (const o of bins.get(`${bx},${by}`) ?? []) {
              if (o.layer !== s.layer || (o.net === s.net && o.net >= 0)) continue;
              const gp = gapOf(s, o);
              const sp = cutOf.get(s.layer)?.spacing ?? spacingBetween(rules, s.layer, s, o);
              if (gp.touch || gp.d < sp) return true;
            }
      return false;
    },
  };
}

/** What every step of routing the design shares. */
interface RouteSetup {
  design: PnrDesign;
  context: PnrContext;
  opts: RouteOptions;
  rules: DrcRules;
  cfg: PnrContext["lib"]["config"];
  fp: PnrDesign["floorplan"];
  layers: RouterLayer[];
  cuts: RouterCut[];
  nL: number;
  layerIx: Map<LayerName, number>;
  cutIx: Map<LayerName, number>;
  warnings: string[];
  terminals: Terminal[];
  /** FIXED wiring per net (a dropped one is taken out). */
  fixedByNet: Map<string, Pick<RoutedNetGeometry, "segments" | "vias">>;
  droppedFixed: string[];
  netNames: string[];
  supply: string;
  ground: string;
  allNets: string[];
  netIndex: (n: string | undefined) => number;
  termsOf: Map<string, Terminal[]>;
  obstacles: Obstacle[];
  shapesOf: (g: Pick<RoutedNetGeometry, "segments" | "vias">, net: string) => Obstacle[];
  clashIndex: ReturnType<typeof obstacleIndex>;
}

/** The layer stack, the nets and their terminals, the obstructions (power, cells, terminals), and the FIXED routes that may stay. */
function routeSetup(design: PnrDesign, context: PnrContext, opts: RouteOptions): RouteSetup {
  const pdk = context.pdk;
  const cfg = context.lib.config;
  const rules = deriveRules(pdk);
  const fp = design.floorplan;
  if (!design.pinAccess) throw new Error(`${design.name} has no pin-access choices. Place it with the package's pin-access table (PnrContext.pinAccess) before routing: the router never invents an access point.`);
  const { layers, cuts } = routerStack(pdk, fp.maxRouteLayer, opts);
  const nL = layers.length;
  const layerIx = new Map(layers.map((l, i) => [l.layer, i]));
  const cutIx = new Map(cuts.map((c, i) => [c.cut, i]));
  const warnings: string[] = [];

  // ---- nets ----
  const { terminals, problems: noAccess } = designTerminals(design, cfg.firstRouteLayer);
  if (noAccess.length) throw new Error(`Pins ${noAccess.slice(0, 6).join(", ")} have no access point. Place the design with the package's pin-access table so every pin has one.`);
  const fixedByNet = new Map(design.fixedRoutes.map((r) => [r.net, fixedRouteGeometry(r, cuts)]));
  const netNames = [...new Set([...terminals.map((t) => t.net), ...fixedByNet.keys()])].sort(cmp);
  const supply = design.powerGrid?.supply ?? cfg.powerGrid.vddName, ground = design.powerGrid?.ground ?? cfg.powerGrid.vssName;
  const allNets = [...netNames.filter((n) => n !== supply && n !== ground), supply, ground];
  const netId = new Map(allNets.map((n, i) => [n, i]));
  const netIndex = (n: string | undefined) => (n === undefined ? -1 : (netId.get(n) ?? -1));
  const termsOf = new Map<string, Terminal[]>();
  for (const t of terminals) (termsOf.get(t.net) ?? termsOf.set(t.net, []).get(t.net)!).push(t);

  // ---- obstructions: power, cells, terminals ----
  const layerSet = new Set<LayerName>([...layers.map((l) => l.layer), ...cuts.map((c) => c.cut)]);
  const obstacles: Obstacle[] = [...powerObstacles(design, netIndex), ...cellObstacles(design, context, layerSet, netIndex)];
  for (const t of terminals) obstacles.push({ layer: t.layer, ...t.box, net: netIndex(t.net) });
  const shapesOf = (g: Pick<RoutedNetGeometry, "segments" | "vias">, net: string): Obstacle[] =>
    routedNetShapes(g, layers, cuts).map((s) => ({ layer: s.layer, ...s.box, net: netIndex(net) }));
  const clashIndex = obstacleIndex(rules, cuts);
  clashIndex.add(obstacles);
  // A FIXED route that crowds another net's metal (a clock trunk over a pin landing) is dropped:
  // the router wires that net itself.
  const droppedFixed: string[] = [];
  for (const net of [...fixedByNet.keys()].sort(cmp)) {
    if (opts.previous?.droppedFixedRoutes?.includes(net) || clashIndex.clashes(shapesOf(fixedByNet.get(net)!, net))) {
      fixedByNet.delete(net);
      droppedFixed.push(net);
      warnings.push(`The clock tree's fixed wiring of ${net} crowds another net's metal; it was left out and ${net} routed like any other net.`);
    }
  }
  return { design, context, opts, rules, cfg, fp, layers, cuts, nL, layerIx, cutIx, warnings, terminals, fixedByNet, droppedFixed, netNames, supply, ground, allNets, netIndex, termsOf, obstacles, shapesOf, clashIndex };
}

/** The nets this call routes (with `onlyNets`, the subset and every net `previous` lacks). */
function selectNets(st: RouteSetup): { previous: Map<string, RoutedNetGeometry>; routable: string[]; toRoute: Set<string> } {
  const { opts, netNames, supply, ground, termsOf, fixedByNet, warnings } = st;
  const previous = new Map((opts.previous?.nets ?? []).map((n) => [n.net, n]));
  const routable = netNames.filter((n) => n !== supply && n !== ground && (termsOf.get(n)?.length ?? 0) + (fixedByNet.has(n) ? 1 : 0) >= 2);
  for (const n of netNames) if (n !== supply && n !== ground && !routable.includes(n)) warnings.push(`Net ${n} has one terminal only (${termsOf.get(n)?.[0]?.node ?? "a fixed wire"}); nothing to route.`);
  let toRoute = new Set(routable);
  if (opts.onlyNets) {
    if (!opts.previous) throw new Error("onlyNets routes a subset next to an earlier routing: pass that routing as previous.");
    const want = new Set(opts.onlyNets);
    toRoute = new Set(routable.filter((n) => want.has(n) || !previous.has(n)));
  }
  return { previous, routable, toRoute };
}

/** The track lattice: every layer's tracks and every terminal's grid point. */
interface Lattice {
  xs: Int32Array;
  ys: Int32Array;
  nx: number;
  ny: number;
  plane: number;
  N: number;
  dirArr: Uint8Array;
  valid: Uint8Array;
  nodeAt: (li: number, x: number, y: number) => number;
}

/** Builds the lattice; snaps each terminal's point onto the manufacturing grid inside its shape. */
function buildLattice(st: RouteSetup): Lattice {
  const { fp, layers, rules, terminals, layerIx, nL } = st;
  const trackOf = (l: RouterLayer) => fp.tracks.find((t) => t.layer === l.layer);
  const xsSet = new Set<number>(), ysSet = new Set<number>();
  const trackPos: number[][] = [];
  for (const l of layers) {
    const t = trackOf(l);
    const list: number[] = [];
    const start = t ? t.start : l.offset, step = t ? t.step : l.pitch;
    const span = l.direction === "H" ? fp.die.y2 : fp.die.x2;
    for (let p = start; p <= span; p += step) list.push(p);
    trackPos.push(list);
    for (const p of list) (l.direction === "H" ? ysSet : xsSet).add(p);
  }
  // a terminal's point on the manufacturing grid, inside its shape
  const gridG = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const snapIn = (v: number, lo: number, hi: number) => {
    let s = Math.round(v / gridG) * gridG;
    if (s < lo) s += gridG;
    if (s > hi) s -= gridG;
    return s;
  };
  for (const t of terminals) {
    t.x = snapIn(t.x, t.box.x1, t.box.x2);
    t.y = snapIn(t.y, t.box.y1, t.box.y2);
    const li = layerIx.get(t.layer);
    if (li === undefined) continue;
    if (layers[li].direction === "H") xsSet.add(t.x);
    else ysSet.add(t.y);
  }
  const xs = Int32Array.from([...xsSet].sort((a, b) => a - b));
  const ys = Int32Array.from([...ysSet].sort((a, b) => a - b));
  const nx = xs.length, ny = ys.length, plane = nx * ny, N = plane * nL;
  const dirArr = Uint8Array.from(layers.map((l) => (l.direction === "H" ? 0 : 1)));
  const valid = new Uint8Array(N);
  for (let li = 0; li < nL; li++) {
    const set = new Set(trackPos[li]);
    for (let iy = 0; iy < ny; iy++)
      for (let ix = 0; ix < nx; ix++) if (set.has(layers[li].direction === "H" ? ys[iy] : xs[ix])) valid[li * plane + iy * nx + ix] = 1;
  }
  const nodeAt = (li: number, x: number, y: number) => {
    const ix = lowerBound(xs, x), iy = lowerBound(ys, y);
    return ix < nx && iy < ny && xs[ix] === x && ys[iy] === y ? li * plane + iy * nx + ix : -1;
  };
  return { xs, ys, nx, ny, plane, N, dirArr, valid, nodeAt };
}

/** FIXED wires become obstructions; with `onlyNets` every other routed net is frozen, or freed when it clashes with another net's metal. */
function freezeNets(st: RouteSetup, toRoute: Set<string>, routable: string[], previous: Map<string, RoutedNetGeometry>): { unfrozen: string[]; frozen: RoutedNetGeometry[] } {
  const { fixedByNet, obstacles, clashIndex, shapesOf, opts } = st;
  for (const [net, g] of fixedByNet) {
    const sh = shapesOf(g, net);
    obstacles.push(...sh);
    clashIndex.add(sh);
  }
  // frozen nets: free any that clash with the obstructions of another net (a new cell's landing)
  const unfrozen: string[] = [];
  const frozen: RoutedNetGeometry[] = [];
  if (opts.onlyNets) {
    for (const n of routable) {
      if (toRoute.has(n)) continue;
      const g = previous.get(n);
      if (!g) continue;
      const clash = clashIndex.clashes(shapesOf(g, n));
      if (clash) {
        unfrozen.push(n);
        toRoute.add(n);
      } else frozen.push(g);
    }
    for (const g of frozen) obstacles.push(...shapesOf(g, g.net));
  }
  return { unfrozen, frozen };
}

/** The per-node ownership masks of wires, edges and vias, and the nets whose own metal lies just along a track. */
interface Masks {
  blockWire: Int32Array;
  blockEdge: Int32Array;
  blockVia: Int32Array;
  nearAlong: Int32Array;
  maxPitch: number;
}

/** Rasterises every obstruction once into the masks, with the foundry's spacing (wide-metal spacing included). */
function rasterise(st: RouteSetup, lat: Lattice): Masks {
  const { layers, cuts, rules, obstacles, layerIx, cutIx, nL } = st;
  const { xs, ys, nx, ny, plane, N, valid } = lat;
  const blockWire = new Int32Array(N).fill(-1), blockEdge = new Int32Array(N).fill(-1), blockVia = new Int32Array(N).fill(-1);
  const nearAlong = new Int32Array(N).fill(-1), touchOwn = new Uint8Array(N);
  const mergeOwner = (cur: number, own: number) => (cur === -2 || own === -2 ? -2 : cur === -1 ? own : cur === own ? cur : -2);
  let maxSp = 0, maxExt = 0, maxPitch = 0;
  for (const l of layers) {
    maxSp = Math.max(maxSp, l.spacing);
    maxExt = Math.max(maxExt, l.padAlong / 2, l.padAcross / 2, l.width / 2);
    maxPitch = Math.max(maxPitch, l.pitch);
  }
  for (const r of rules.wideSpacing ?? []) maxSp = Math.max(maxSp, r.value);
  for (const c of cuts) maxSp = Math.max(maxSp, c.spacing);
  const reachAll = maxSp + maxExt + maxPitch;
  for (const o of obstacles) {
    const li = layerIx.get(o.layer);
    const ci = cutIx.get(o.layer);
    if (li === undefined && ci === undefined) continue;
    const own = o.net >= 0 ? o.net : -2;
    const ix1 = lowerBound(xs, o.x1 - reachAll), ix2 = lowerBound(xs, o.x2 + reachAll + 1) - 1;
    const iy1 = lowerBound(ys, o.y1 - reachAll), iy2 = lowerBound(ys, o.y2 + reachAll + 1) - 1;
    if (ci !== undefined) {
      const c = cuts[ci];
      const h = c.size / 2;
      for (let iy = iy1; iy <= iy2; iy++)
        for (let ix = ix1; ix <= ix2; ix++) {
          const n = ci * plane + iy * nx + ix;
          const gp = gapOf({ x1: xs[ix] - h, y1: ys[iy] - h, x2: xs[ix] + h, y2: ys[iy] + h }, o);
          if (gp.touch || gp.d < c.spacing) blockVia[n] = -2;
        }
      continue;
    }
    const l = layers[li!];
    const wh = l.width / 2;
    for (let iy = iy1; iy <= iy2; iy++)
      for (let ix = ix1; ix <= ix2; ix++) {
        const n = li! * plane + iy * nx + ix;
        if (!valid[n]) continue;
        const x = xs[ix], y = ys[iy];
        const W = { x1: x - wh, y1: y - wh, x2: x + wh, y2: y + wh };
        // Touching a net's own metal: only that net. Near it without touching: other nets are too
        // close; the net itself may pass along the track toward it (its wire must then reach it,
        // `nearAlong`), but beside it on another track it would leave a notch, so nobody may.
        const sideways = (b: Box) => (l.direction === "H" ? Math.max(0, o.y1 - b.y2, b.y1 - o.y2) > 0 : Math.max(0, o.x1 - b.x2, b.x1 - o.x2) > 0);
        let gp = gapOf(W, o);
        if (gp.touch) {
          blockWire[n] = mergeOwner(blockWire[n], own);
          if (own >= 0) touchOwn[n] = 1;
        } else if (gp.d < spacingBetween(rules, l.layer, W, o)) {
          if (own < 0 || sideways(W)) blockWire[n] = -2;
          else {
            blockWire[n] = mergeOwner(blockWire[n], own);
            nearAlong[n] = mergeOwner(nearAlong[n], own);
          }
        }
        const next = l.direction === "H" ? (ix + 1 < nx ? n + 1 : -1) : iy + 1 < ny ? n + nx : -1;
        if (next >= 0 && valid[next]) {
          const E = l.direction === "H" ? { x1: x, y1: y - wh, x2: xs[ix + 1], y2: y + wh } : { x1: x - wh, y1: y, x2: x + wh, y2: ys[iy + 1] };
          gp = gapOf(E, o);
          if (gp.touch) blockEdge[n] = mergeOwner(blockEdge[n], own);
          else if (gp.d < spacingBetween(rules, l.layer, E, o)) blockEdge[n] = own < 0 || sideways(E) ? -2 : mergeOwner(blockEdge[n], own);
        }
        const P = padBox(l, x, y);
        gp = gapOf(P, o);
        const sp = spacingBetween(rules, l.layer, P, o);
        let v = -1;
        if (gp.touch) v = own;
        else if (gp.d < sp) v = -2;
        if (v !== -1) {
          if (li! < nL - 1) blockVia[n] = mergeOwner(blockVia[n], v);
          if (li! > 0) blockVia[n - plane] = mergeOwner(blockVia[n - plane], v);
        }
      }
  }
  for (let n = 0; n < N; n++) if (touchOwn[n]) nearAlong[n] = -1;
  return { blockWire, blockEdge, blockVia, nearAlong, maxPitch };
}

/** Each net's terminal groups (a FIXED route is one group, each pin landing another) as the kernel's flat buffers, with the routed pins. */
interface TerminalGroups {
  nNets: number;
  groups: number[][][];
  pinsOut: Map<string, RoutedPin[]>;
  failures: RouteProblem[];
  groupStart: Int32Array;
  nodeStart: Int32Array;
  flatGroups: number[];
  routeFlag: Uint8Array;
}

function terminalGroups(st: RouteSetup, lat: Lattice, routable: string[], toRoute: Set<string>): TerminalGroups {
  const { allNets, netIndex, fixedByNet, layerIx, termsOf } = st;
  const { xs, ys, nx, ny, plane, valid, nodeAt } = lat;
  const nNets = allNets.length;
  const groups: number[][][] = allNets.map(() => []);
  const pinsOut = new Map<string, RoutedPin[]>();
  const failures: RouteProblem[] = [];
  for (const net of routable) {
    const id = netIndex(net);
    const gs: number[][] = [];
    const fixed = fixedByNet.get(net);
    if (fixed) {
      // Each connected piece of the fixed wiring is a group of its own (`fixedRoutePieces`).
      const segs = fixed.segments.filter((s) => layerIx.has(s.layer));
      const piece = fixedRoutePieces(segs, fixed.vias);
      const byPiece = new Map<number, number[]>();
      segs.forEach((s, i) => {
        const li = layerIx.get(s.layer)!;
        const list = byPiece.get(piece[i]) ?? byPiece.set(piece[i], []).get(piece[i])!;
        const x1 = Math.min(s.x1, s.x2), x2 = Math.max(s.x1, s.x2), y1 = Math.min(s.y1, s.y2), y2 = Math.max(s.y1, s.y2);
        for (let iy = lowerBound(ys, y1); iy < ny && ys[iy] <= y2; iy++)
          for (let ix = lowerBound(xs, x1); ix < nx && xs[ix] <= x2; ix++) {
            const n = li * plane + iy * nx + ix;
            if (valid[n]) list.push(n);
          }
      });
      for (const k of [...byPiece.keys()].sort((a, b) => a - b)) {
        const nodes = byPiece.get(k)!;
        if (nodes.length) gs.push([...new Set(nodes)].sort((a, b) => a - b));
      }
    }
    const pins: RoutedPin[] = [];
    for (const t of termsOf.get(net) ?? []) {
      const li = layerIx.get(t.layer);
      const nodes: number[] = [];
      if (li !== undefined)
        for (let iy = lowerBound(ys, t.box.y1); iy < ny && ys[iy] <= t.box.y2; iy++)
          for (let ix = lowerBound(xs, t.box.x1); ix < nx && xs[ix] <= t.box.x2; ix++) {
            const n = li * plane + iy * nx + ix;
            if (valid[n]) nodes.push(n);
          }
      if (!nodes.length) {
        failures.push({ net, reason: `${t.node}'s access shape on ${t.layer} at (${t.box.x1}, ${t.box.y1}) lies on no routing track.`, fix: "Regenerate the package's pin-access table on its tracks (generatePinAccessTable), or move the pin onto a track." });
        continue;
      }
      const at = nodes.includes(nodeAt(li!, t.x, t.y)) ? nodeAt(li!, t.x, t.y) : nodes[0];
      pins.push({ node: t.node, layer: t.layer, x: xs[at % plane % nx], y: ys[Math.floor((at % plane) / nx)], box: { ...t.box } });
      gs.push(nodes);
    }
    pinsOut.set(net, pins);
    groups[id] = gs;
  }
  const groupStart = new Int32Array(nNets + 1);
  for (let n = 0; n < nNets; n++) groupStart[n + 1] = groupStart[n] + groups[n].length;
  const nodeStart = new Int32Array(groupStart[nNets] + 1);
  const flatGroups: number[] = [];
  let gi = 0;
  for (let n = 0; n < nNets; n++)
    for (const g of groups[n]) {
      flatGroups.push(...g);
      nodeStart[++gi] = flatGroups.length;
    }
  const routeFlag = new Uint8Array(nNets);
  for (const n of toRoute) if (!failures.some((f) => f.net === n) && groups[netIndex(n)].length >= 2) routeFlag[netIndex(n)] = 1;
  return { nNets, groups, pinsOut, failures, groupStart, nodeStart, flatGroups, routeFlag };
}

/** The nets in the kernel's order: shortest half-perimeter first, ties by name. */
function kernelNetOrder(st: RouteSetup, lat: Lattice, tg: TerminalGroups, toRoute: Set<string>): number[] {
  const { netIndex } = st;
  const { xs, ys, nx, plane } = lat;
  const { groups, routeFlag } = tg;
  return [...toRoute]
    .filter((n) => routeFlag[netIndex(n)])
    .map((n) => {
      let x1 = BIG, y1 = BIG, x2 = -BIG, y2 = -BIG;
      for (const g of groups[netIndex(n)])
        for (const v of g) {
          const x = xs[v % plane % nx], y = ys[Math.floor((v % plane) / nx)];
          x1 = Math.min(x1, x);
          x2 = Math.max(x2, x);
          y1 = Math.min(y1, y);
          y2 = Math.max(y2, y);
        }
      return { n, hpwl: x2 - x1 + (y2 - y1) };
    })
    .sort((a, b) => a.hpwl - b.hpwl || cmp(a.n, b.n))
    .map((o) => netIndex(o.n));
}

function kernelInputOf(st: RouteSetup, lat: Lattice, masks: Masks, tg: TerminalGroups, corridor: Int32Array, order: number[]): RouteGridKernelInput {
  const { opts, cfg, layers, cuts, nL } = st;
  const { xs, ys, nx, ny, dirArr, valid } = lat;
  const { blockWire, blockEdge, blockVia, nearAlong } = masks;
  const { nNets, routeFlag, groupStart, nodeStart, flatGroups } = tg;
  const costOf = (l: RouterLayer) => opts.layerCost?.[l.layer] ?? (l.layer === cfg.firstRouteLayer ? 1.5 : 1);
  return {
    nx,
    ny,
    nLayers: nL,
    xs,
    ys,
    dir: dirArr,
    valid,
    blockWire,
    blockEdge,
    blockVia,
    nearAlong,
    wireHalf: Int32Array.from(layers.map((l) => l.width / 2)),
    padAlongHalf: Int32Array.from(layers.map((l) => l.padAlong / 2)),
    padAcrossHalf: Int32Array.from(layers.map((l) => l.padAcross / 2)),
    space: Int32Array.from(layers.map((l) => l.spacing)),
    pitch: Int32Array.from(layers.map((l) => l.pitch)),
    minArea: Float64Array.from(layers.map((l) => l.minArea)),
    layerCost: Float64Array.from(layers.map(costOf)),
    antennaMax: Float64Array.from(layers.map((l) => l.antennaMaxNm)),
    cutHalf: Int32Array.from(cuts.map((c) => c.size / 2)),
    cutSpace: Int32Array.from(cuts.map((c) => c.spacing)),
    viaCost: 3 * Math.min(...layers.map((l) => l.pitch)),
    nNets,
    route: routeFlag,
    groupStart,
    nodeStart,
    groupNodes: Int32Array.from(flatGroups),
    corridor,
    netOrder: Int32Array.from(order),
    maxIterations: opts.maxIterations ?? 40,
    presentFactor: 0.5,
    presentGrowth: 1.6,
    historyFactor: 1,
    minAreaPatch: opts.minAreaPatch === false ? 0 : 1,
  };
}

/** A net's kernel edges as DEF-style wire segments: consecutive edges on one track joined. */
function edgesToSegments(lat: Lattice, layers: RouterLayer[], es: number[]): PnrRouteSegment[] {
  const { xs, ys, nx, plane } = lat;
  const xyOf = (v: number) => ({ li: Math.floor(v / plane), x: xs[v % plane % nx], y: ys[Math.floor((v % plane) / nx)] });
  const segs: PnrRouteSegment[] = [];
  const byTrack = new Map<string, number[]>();
  for (const e of es) {
    const p = xyOf(e);
    const key = layers[p.li].direction === "H" ? `${p.li}|${p.y}` : `${p.li}|${p.x}`;
    (byTrack.get(key) ?? byTrack.set(key, []).get(key)!).push(e);
  }
  for (const key of [...byTrack.keys()].sort((a, b) => {
    const [la, ca] = a.split("|").map(Number), [lb, cb] = b.split("|").map(Number);
    return la - lb || ca - cb;
  })) {
    const list = byTrack.get(key)!.sort((a, b) => a - b);
    const li = Math.floor(list[0] / plane);
    const l = layers[li];
    const stepN = l.direction === "H" ? 1 : nx;
    let start = list[0], prev = list[0];
    const flush = (a: number, b: number) => {
      const p = xyOf(a), q = xyOf(b + stepN);
      segs.push({ layer: l.layer, x1: p.x, y1: p.y, x2: q.x, y2: q.y, width: l.width });
    };
    for (let k = 1; k < list.length; k++) {
      if (list[k] === prev + stepN) {
        prev = list[k];
        continue;
      }
      flush(start, prev);
      start = prev = list[k];
    }
    flush(start, prev);
  }
  return segs;
}

/** The kernel's result as geometry per routed net (frozen nets as they were), with what failed and why. */
function routedGeometry(st: RouteSetup, lat: Lattice, tg: TerminalGroups, out: RouteGridKernelOutput, toRoute: Set<string>, frozen: RoutedNetGeometry[]): { nets: RoutedNetGeometry[]; routedNets: string[]; patches: number; breaks: number } {
  const { netIndex, layers, cuts } = st;
  const { xs, ys, nx, plane } = lat;
  const { routeFlag, failures, pinsOut } = tg;
  const nets: RoutedNetGeometry[] = [...frozen.map((g) => g)];
  const routedNets: string[] = [];
  let patches = 0, breaks = 0;
  const xyOf = (v: number) => ({ li: Math.floor(v / plane), x: xs[v % plane % nx], y: ys[Math.floor((v % plane) / nx)] });
  for (const name of [...toRoute].sort(cmp)) {
    const id = netIndex(name);
    if (!routeFlag[id]) continue;
    routedNets.push(name);
    const st = out.status[id];
    const pn = out.problemNode[id];
    const where = pn >= 0 ? (() => {
      const p = xyOf(pn);
      return ` near (${(p.x / 1000).toFixed(3)}, ${(p.y / 1000).toFixed(3)}) µm on ${layers[p.li].layer}`;
    })() : "";
    if (st === 1) {
      failures.push({ net: name, reason: `A terminal of ${name} cannot be reached${where}: every path is blocked by obstructions or other nets' vias.`, fix: "Lower the utilization or enlarge the outline, raise maxRouteLayer, or move the pin constraint; then route again." });
      continue;
    }
    if (st === 2) failures.push({ net: name, reason: `${name} still shorts or crowds another net${where} after ${out.iterations} iterations.`, fix: "Lower the utilization (or maxBinDensity), raise maxRouteLayer or maxIterations, then route again." });
    if (st === 5) failures.push({ net: name, reason: `${name} leaves a notch against its own metal${where}: no other path was found.`, fix: "Lower the utilization so the net finds another path, or move the pin constraint, then route again." });
    if (st === 3) failures.push({ net: name, reason: `An island of ${name}${where} stays below the layer's minimum area: no free track room to lengthen it.`, fix: "Lower the utilization so the router finds room, or route again with more iterations." });
    const segs = edgesToSegments(lat, layers, Array.from(out.edges.subarray(out.edgeStart[id], out.edgeStart[id + 1])));
    const vias: RouterVia[] = Array.from(out.vias.subarray(out.viaStart[id], out.viaStart[id + 1])).map((v) => {
      const p = xyOf(v);
      const c = cuts[p.li];
      return { cut: c.cut, lower: c.lower, upper: c.upper, x: p.x, y: p.y };
    });
    vias.sort((a, b) => a.x - b.x || a.y - b.y || metalIndex(a.lower) - metalIndex(b.lower));
    patches += out.patched[id];
    breaks += out.antennaBreaks[id];
    nets.push({ net: name, segments: segs, vias, pins: pinsOut.get(name) ?? [], minAreaPatches: out.patched[id], antennaBreaks: out.antennaBreaks[id] });
  }
  return { nets, routedNets, patches, breaks };
}

/**
 * Routes the placed design: every signal net with two or more terminals (pin landings chosen by
 * `selectRowPinPatterns`, I/O pins, a clock net's FIXED trunks), on the package's routing layers
 * from `firstRouteLayer` up to the floorplan's `maxRouteLayer`. Global routing gives each net a
 * corridor; the kernel routes inside it (the whole grid when it must) with negotiated congestion
 * until no short or spacing conflict is left. With `onlyNets`, every other net of `previous`
 * stays as it was (byte for byte) and is an obstruction; a frozen net that now clashes with a new
 * cell's landing is routed again too (`unfrozen`). Nets that cannot be routed come back in
 * `unrouted` with why and what to do.
 */
export function routeDesign(design: PnrDesign, context: PnrContext, opts: RouteOptions = {}): RouteResult {
  const st = routeSetup(design, context, opts);
  const { layers, cuts, nL, fp, warnings, droppedFixed } = st;
  const { previous, routable, toRoute } = selectNets(st);
  const lat = buildLattice(st);
  const { unfrozen, frozen } = freezeNets(st, toRoute, routable, previous);
  const masks = rasterise(st, lat);
  const tg = terminalGroups(st, lat, routable, toRoute);
  const { nNets, groups, failures } = tg;
  const { xs, ys, nx, ny, N, dirArr, valid } = lat;

  // ---- level 1 ----
  const gcell = Math.max(masks.maxPitch * 4, Math.round((opts.gcellUm ?? (4 * fp.rowHeight) / 1000) * 1000));
  const termStart = new Int32Array(nNets + 1);
  const termNodes: number[] = [];
  for (let n = 0; n < nNets; n++) {
    for (const g of groups[n]) termNodes.push(g[0]);
    termStart[n + 1] = termNodes.length;
  }
  const global = globalRouteCorridors({ nx, ny, nLayers: nL, xs, ys, dir: dirArr, valid, blockEdge: masks.blockEdge, gcell, x0: xs[0], y0: ys[0], nNets, route: tg.routeFlag, termStart, termNodes: Int32Array.from(termNodes) });

  // ---- level 2 ----
  // vias of frozen nets and fixed wires also claim their cut spacing for the new ones: they are
  // obstructions on the cut layers already (rasterised above).
  const out = runDetailedRouteKernel(kernelInputOf(st, lat, masks, tg, global.corridor, kernelNetOrder(st, lat, tg, toRoute)));

  // ---- back to geometry ----
  const { nets, routedNets, patches, breaks } = routedGeometry(st, lat, tg, out, toRoute, frozen);
  nets.sort((a, b) => cmp(a.net, b.net));
  failures.sort((a, b) => cmp(a.net, b.net));
  let capacityH = 0, capacityV = 0;
  for (const c of global.capH) capacityH += c;
  for (const c of global.capV) capacityV += c;
  const result: RouteResult = {
    design: design.name,
    layers,
    cuts,
    nets,
    routedNets,
    unfrozen: unfrozen.sort(cmp),
    droppedFixedRoutes: droppedFixed,
    unrouted: failures,
    complete: failures.length === 0,
    iterations: out.iterations,
    global: { gcellNm: gcell, gx: global.gx, gy: global.gy, overflow: global.overflow, capacityH, capacityV },
    stats: { nodes: N, nets: routedNets.length, expansions: out.expansions, minAreaPatches: patches, antennaBreaks: breaks },
    warnings,
  };
  for (const v of routeAntennaViolations(result))
    warnings.push(
      `Net ${v.net} keeps a ${v.lengthUm} µm run on ${v.layer} at (${(v.x / 1000).toFixed(3)}, ${(v.y / 1000).toFixed(3)}) µm, over the antenna limit; ` +
        `give it a diode (the ECO loop adds one when the antenna check flags it) or route with a higher maxRouteLayer.`,
    );
  return result;
}

/**
 * Same-layer runs of each routed net longer than the antenna limit (`RouterLayer.antennaMaxNm`):
 * what the router could not break. Each is the net, its layer and the run's length in µm.
 */
export function routeAntennaViolations(route: RouteResult): { net: string; layer: LayerName; lengthUm: number; x: number; y: number }[] {
  const out: { net: string; layer: LayerName; lengthUm: number; x: number; y: number }[] = [];
  for (const n of route.nets) {
    for (const l of route.layers) {
      if (!(l.antennaMaxNm > 0)) continue;
      // join the net's collinear segments on this layer into runs
      const segs = n.segments.filter((s) => s.layer === l.layer).map((s) => ({ ...s })).sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1);
      const runs: PnrRouteSegment[] = [];
      for (const s of segs) {
        const last = runs[runs.length - 1];
        const h = l.direction === "H";
        if (last && (h ? last.y1 === s.y1 && s.x1 <= last.x2 : last.x1 === s.x1 && s.y1 <= last.y2)) {
          if (h) last.x2 = Math.max(last.x2, s.x2);
          else last.y2 = Math.max(last.y2, s.y2);
        } else runs.push(s);
      }
      for (const r of runs) {
        const len = Math.abs(r.x2 - r.x1) + Math.abs(r.y2 - r.y1);
        if (len > l.antennaMaxNm) out.push({ net: n.net, layer: l.layer, lengthUm: len / 1000, x: r.x1, y: r.y1 });
      }
    }
  }
  return out;
}

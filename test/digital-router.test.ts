// The foundry digital flow's router and hardener (core/digital-router.ts and its submodules,
// core/digital-harden.ts):
// the typed-buffer kernel on its own, the global router's corridors, detailed routing of a placed
// multi-row sequential block (DRC-clean, no shorts, FIXED clock trunks, straps and maxRouteLayer
// honoured), incremental routing, antenna hops, port diodes, the bounded ECO loop, and the whole
// chain from Yosys JSON to a macro. The library is synthetic, on SKY130's real rules.

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { adderJson, CFG, LIB_TT, placedAdder, randomDesign, setup, TIMING } from "./digital-fixture.ts";
import {
  checkPlacementLegal,
  insertFillersAndDecaps,
  repairPreRoute,
  synthesizeClockTree,
  type PnrContext,
  type PnrDesign,
} from "../core/digital-pnr.ts";
import {
  fixedRoutePieces,
  globalRouteCorridors,
  routeAntennaViolations,
  routeDesign,
  routedNetShapes,
  routerStack,
  runDetailedRouteKernel,
  type RouteGridKernelInput,
  type RouteResult,
  type RouterCut,
  type RouterLayer,
  type RouterVia,
} from "../core/digital-router.ts";
import {
  buildHardenedLayout,
  extractRoutedNetRcs,
  hardenDigitalBlock,
  insertPortAntennaDiodes,
  runBoundedEcoLoop,
  timeRoutedDesign,
} from "../core/digital-harden.ts";
import { runDrc } from "../core/layout-drc.ts";
import { flattenLayout } from "../core/layout-spatial.ts";
import { LAYER, METAL_STACK, type LayerName } from "../core/layout-types.ts";
import type { LayoutCell } from "../core/layout-types.ts";
import { validateGds, readGds } from "../core/gds.ts";
import { parseLef } from "../core/macro-char.ts";
import { computeMacroContentHash, evaluateMacroSyncState, importHardenedMacro, parseCdlSubckts } from "../core/digital-macro.ts";
import { buildSignoffJob } from "../core/signoff.ts";
import type { Circuit } from "../core/netlist.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const b64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const emptyCircuit = (name: string): Circuit => ({ format: "latchworks.circuit/0", name, ground: "0", instances: [], analyses: [] }) as unknown as Circuit;

// ---------- helpers ----------

/** The placed, clock-treed, repaired and filled adder (shift register + registered adder). */
let flowCache: { design: PnrDesign; ctx: PnrContext } | null = null;
function placedFlow(): { design: PnrDesign; ctx: PnrContext } {
  if (flowCache) return flowCache;
  const { ctx } = setup();
  const { design } = placedAdder();
  const cts = synthesizeClockTree(design, ctx, { maxFanout: 4, timing: TIMING });
  const rep = repairPreRoute(cts.design, ctx, { timing: TIMING });
  flowCache = { design: insertFillersAndDecaps(rep.design, ctx), ctx };
  return flowCache;
}

let routeCache: RouteResult | null = null;
function routedFlow(): { design: PnrDesign; ctx: PnrContext; route: RouteResult } {
  const f = placedFlow();
  routeCache ??= routeDesign(f.design, f.ctx);
  return { ...f, route: routeCache };
}

/** Different nets whose metal or cuts overlap or touch, on the flattened layout. */
function shorts(layout: LayoutCell): string[] {
  const flat = flattenLayout(layout);
  const out: string[] = [];
  const byLayer = new Map<LayerName, typeof flat.shapes>();
  for (const s of flat.shapes) {
    if (!s.net || s.role === "keepout" || s.role === "cell") continue;
    const kind = LAYER[s.layer]?.kind;
    if (kind !== "metal" && kind !== "cut") continue;
    (byLayer.get(s.layer) ?? byLayer.set(s.layer, []).get(s.layer)!).push(s);
  }
  for (const [layer, list] of byLayer) {
    list.sort((a, b) => a.x1 - b.x1);
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length && list[j].x1 <= list[i].x2; j++) {
        const a = list[i], b = list[j];
        if (a.net === b.net || b.y1 > a.y2 || a.y1 > b.y2) continue;
        out.push(`${layer}: ${a.net} touches ${b.net} at (${b.x1}, ${b.y1})`);
      }
  }
  return out;
}

/** Every routed net's metal joins all of its pins (union-find over the router's own geometry). */
function assertNetsConnected(route: RouteResult) {
  for (const n of route.nets) {
    const pts = new Map<string, string>();
    const find = (k: string): string => {
      while (pts.get(k) !== k) k = pts.get(k)!;
      return k;
    };
    const add = (k: string) => (pts.has(k) ? k : (pts.set(k, k), k));
    const union = (a: string, b: string) => pts.set(find(add(a)), find(add(b)));
    // points along each segment at every coordinate any vertex uses on that track
    const verts: [LayerName, number, number][] = [];
    for (const s of n.segments) verts.push([s.layer, s.x1, s.y1], [s.layer, s.x2, s.y2]);
    for (const v of n.vias) verts.push([v.lower, v.x, v.y], [v.upper, v.x, v.y]);
    for (const p of n.pins) verts.push([p.layer, p.x, p.y]);
    const on = (s: (typeof n.segments)[number], l: LayerName, x: number, y: number) =>
      s.layer === l && x >= Math.min(s.x1, s.x2) && x <= Math.max(s.x1, s.x2) && y >= Math.min(s.y1, s.y2) && y <= Math.max(s.y1, s.y2);
    for (const s of n.segments) {
      const k0 = `${s.layer},${s.x1},${s.y1}`;
      add(k0);
      for (const [l, x, y] of verts) if (on(s, l, x, y)) union(k0, `${l},${x},${y}`);
    }
    for (const v of n.vias) union(`${v.lower},${v.x},${v.y}`, `${v.upper},${v.x},${v.y}`);
    // a pin joins whatever wiring crosses its landing
    for (const p of n.pins) {
      add(`${p.layer},${p.x},${p.y}`);
      for (const s of n.segments)
        if (s.layer === p.layer && Math.max(Math.min(s.x1, s.x2), p.box.x1) <= Math.min(Math.max(s.x1, s.x2), p.box.x2) && Math.max(Math.min(s.y1, s.y2), p.box.y1) <= Math.min(Math.max(s.y1, s.y2), p.box.y2))
          union(`${p.layer},${p.x},${p.y}`, `${s.layer},${s.x1},${s.y1}`);
      for (const v of n.vias) for (const l of [v.lower, v.upper]) if (l === p.layer && v.x >= p.box.x1 && v.x <= p.box.x2 && v.y >= p.box.y1 && v.y <= p.box.y2) union(`${p.layer},${p.x},${p.y}`, `${l},${v.x},${v.y}`);
    }
    return { n, find, add };
  }
}

// ---------- the kernel ----------

/** A 2-layer 12 x 10 grid (H below, V above), two nets around a wall, a third boxed in. */
function kernelInput(): RouteGridKernelInput {
  const nx = 12, ny = 10, nL = 2, plane = nx * ny, N = plane * nL;
  const xs = Int32Array.from({ length: nx }, (_, i) => 200 + i * 400);
  const ys = Int32Array.from({ length: ny }, (_, i) => 200 + i * 400);
  const valid = new Uint8Array(N).fill(1);
  const blockWire = new Int32Array(N).fill(-1), blockEdge = new Int32Array(N).fill(-1), blockVia = new Int32Array(N).fill(-1);
  // a wall on the lower layer at ix 6, rows 0..7
  for (let iy = 0; iy < 8; iy++) blockWire[iy * nx + 6] = -2;
  // net 2's terminal at (11, 9) on layer 0 boxed in on both layers
  for (const [ix, iy] of [[10, 9], [11, 8], [10, 8]]) {
    blockWire[iy * nx + ix] = -2;
    blockWire[plane + iy * nx + ix] = -2;
  }
  blockVia[9 * nx + 11] = -2;
  const node = (l: number, ix: number, iy: number) => l * plane + iy * nx + ix;
  // groups: net 0 (1,1) -> (10,1); net 1 (1,3) -> (10,3) -> (5,8); net 2 (0,9) -> (11,9)
  const groups = [[[node(0, 1, 1)], [node(0, 10, 1)]], [[node(0, 1, 3)], [node(0, 10, 3)], [node(0, 5, 8)]], [[node(0, 0, 9)], [node(0, 11, 9)]]];
  const groupStart = new Int32Array(4), nodeStart: number[] = [0], flat: number[] = [];
  groups.forEach((gs, n) => {
    groupStart[n + 1] = groupStart[n] + gs.length;
    for (const g of gs) {
      flat.push(...g);
      nodeStart.push(flat.length);
    }
  });
  return {
    nx, ny, nLayers: nL, xs, ys, dir: Uint8Array.from([0, 1]), valid, blockWire, blockEdge, blockVia,
    wireHalf: Int32Array.from([50, 50]), padAlongHalf: Int32Array.from([80, 80]), padAcrossHalf: Int32Array.from([60, 60]),
    space: Int32Array.from([100, 100]), pitch: Int32Array.from([400, 400]), minArea: Float64Array.from([0, 0]),
    layerCost: Float64Array.from([1, 1]), antennaMax: Float64Array.from([0, 0]), cutHalf: Int32Array.from([40]), cutSpace: Int32Array.from([100]),
    viaCost: 800, nNets: 3, route: Uint8Array.from([1, 1, 1]), groupStart, nodeStart: Int32Array.from(nodeStart), groupNodes: Int32Array.from(flat),
    corridor: Int32Array.from([0, 0, nx - 1, ny - 1, 0, 0, nx - 1, ny - 1, 0, 0, nx - 1, ny - 1]), netOrder: Int32Array.from([0, 1, 2]),
    maxIterations: 20, presentFactor: 0.5, presentGrowth: 1.6, historyFactor: 1, minAreaPatch: 0,
  };
}

test("the kernel routes on flat typed buffers: trees around a wall, no shared node, an unreachable terminal flagged, byte-identical runs", () => {
  const a = runDetailedRouteKernel(kernelInput());
  const b = runDetailedRouteKernel(kernelInput());
  for (const k of ["status", "edgeStart", "edges", "viaStart", "vias", "nodeStart", "nodes", "antennaBreaks", "patched", "problemNode", "history"] as const) {
    assert.ok(a[k] instanceof Int32Array || a[k] instanceof Uint8Array || a[k] instanceof Float64Array, `${k} is a typed array`);
    assert.deepEqual(Array.from(a[k]), Array.from(b[k]), `${k} identical across runs`);
  }
  assert.equal(a.expansions, b.expansions);
  assert.deepEqual(Array.from(a.status), [0, 0, 1], "nets 0 and 1 routed; net 2's terminal is boxed in");
  assert.ok(a.problemNode[2] >= 0);
  // the two routed nets share no node, and neither crosses the wall on the lower layer
  const nodesOf = (n: number) => Array.from(a.nodes.subarray(a.nodeStart[n], a.nodeStart[n + 1]));
  const n0 = new Set(nodesOf(0)), n1 = nodesOf(1);
  assert.ok(n1.every((v) => !n0.has(v)));
  const inp = kernelInput();
  for (const v of [...n0, ...n1]) assert.notEqual(inp.blockWire[v], -2, `node ${v} is not blocked`);
  // vias go up over the wall: each routed net uses the upper layer
  assert.ok(a.viaStart[1] > a.viaStart[0] && a.viaStart[2] > a.viaStart[1]);
  // every terminal is on its net's tree
  for (const n of [0, 1]) for (let g = inp.groupStart[n]; g < inp.groupStart[n + 1]; g++) assert.ok(nodesOf(n).includes(inp.groupNodes[inp.nodeStart[g]]), `net ${n} group ${g}`);
});

test("the kernel breaks a same-layer run above the antenna limit with a hop on the next layer", () => {
  const inp = kernelInput();
  inp.route = Uint8Array.from([1, 0, 0]);
  inp.netOrder = Int32Array.from([0]);
  const free = runDetailedRouteKernel({ ...inp, blockWire: new Int32Array(inp.blockWire.length).fill(-1) });
  assert.equal(free.status[0], 0);
  assert.equal(free.viaStart[1] - free.viaStart[0], 0, "without a limit the straight run stays on one layer");
  const lim = runDetailedRouteKernel({ ...inp, blockWire: new Int32Array(inp.blockWire.length).fill(-1), antennaMax: Float64Array.from([1500, 0]) });
  assert.equal(lim.status[0], 0);
  assert.ok(lim.antennaBreaks[0] >= 1);
  assert.ok(lim.viaStart[1] - lim.viaStart[0] >= 2, "a hop up and back down");
});

test("the kernel's minimum-area patch lengthens a run backwards when the forward side is blocked, adding the node it starts from", () => {
  // one net from (10,1) to (10,3) on the lower layer: a vertical run on the upper layer between
  // them, walled in above and at its sides, so only the node below (10,0) can lengthen it
  const inp = kernelInput();
  const nx = inp.nx, plane = nx * inp.ny;
  const node = (l: number, ix: number, iy: number) => l * plane + iy * nx + ix;
  const blockWire = new Int32Array(inp.blockWire.length).fill(-1);
  for (let iy = 4; iy < inp.ny; iy++) for (const ix of [9, 10, 11]) blockWire[plane + iy * nx + ix] = -2;
  for (let iy = 0; iy < 4; iy++) for (const ix of [9, 11]) blockWire[plane + iy * nx + ix] = -2;
  const one = {
    ...inp, blockWire, blockVia: new Int32Array(inp.blockVia.length).fill(-1), nNets: 1, route: Uint8Array.from([1]), netOrder: Int32Array.from([0]),
    groupStart: Int32Array.from([0, 2]), nodeStart: Int32Array.from([0, 1, 2]), groupNodes: Int32Array.from([node(0, 10, 1), node(0, 10, 3)]),
    corridor: Int32Array.from([0, 0, nx - 1, inp.ny - 1]), minAreaPatch: 1,
  };
  const r = runDetailedRouteKernel({ ...one, minArea: Float64Array.from([0, 130000]) });
  assert.equal(r.status[0], 0);
  assert.equal(r.patched[0], 1, "one step back is enough, and the loop stops there");
  const nodes = Array.from(r.nodes.subarray(r.nodeStart[0], r.nodeStart[1]));
  assert.ok(nodes.includes(node(1, 10, 0)), "the lengthened run's new first node is on the net");
  const edges = Array.from(r.edges.subarray(r.edgeStart[0], r.edgeStart[1]));
  assert.equal(new Set(edges).size, edges.length, "no edge twice");
  const plain = runDetailedRouteKernel({ ...one, minArea: Float64Array.from([0, 0]) });
  assert.equal(plain.patched[0], 0);
  assert.ok(!Array.from(plain.nodes).includes(node(1, 10, 0)));
});

test("globalRouteCorridors: capacity from the free tracks, a corridor around every net's terminals", () => {
  const inp = kernelInput();
  const g = globalRouteCorridors({
    nx: inp.nx, ny: inp.ny, nLayers: 2, xs: inp.xs, ys: inp.ys, dir: inp.dir, valid: inp.valid, blockEdge: inp.blockEdge, gcell: 1600, x0: 200, y0: 200,
    nNets: 3, route: inp.route, termStart: Int32Array.from([0, 2, 5, 7]), termNodes: inp.groupNodes,
  });
  assert.equal(g.gx, 3);
  assert.equal(g.gy, 3);
  assert.ok(g.capH.every((c) => c > 0) && g.capV.every((c) => c > 0));
  assert.equal(g.overflow, 0);
  const plane = inp.nx * inp.ny;
  for (let n = 0; n < 3; n++)
    for (let k = inp.groupStart[n]; k < inp.groupStart[n + 1]; k++) {
      const v = inp.groupNodes[inp.nodeStart[k]] % plane, ix = v % inp.nx, iy = Math.floor(v / inp.nx);
      const c = g.corridor.subarray(4 * n, 4 * n + 4);
      assert.ok(ix >= c[0] && ix <= c[2] && iy >= c[1] && iy <= c[3], `net ${n} terminal inside its corridor`);
    }
});

// ---------- the design ----------

test("routeDesign: every net of the placed sequential block routed DRC-clean with no shorts, FIXED trunks, straps and maxRouteLayer honoured", () => {
  const { design, ctx, route } = routedFlow();
  assert.deepEqual(route.unrouted, []);
  assert.ok(route.complete);
  // FIXED clock trunks: the clock tree keeps them clear of the straps, the power via stacks and each
  // other, so the router keeps every one of them as drawn
  assert.deepEqual(route.droppedFixedRoutes, []);
  assert.ok(!route.warnings.some((w) => w.includes("fixed wiring")), route.warnings.join(" "));
  assert.ok(!design.warnings.some((w) => w.includes("fixed wiring")), design.warnings.join(" "));
  const kept = design.fixedRoutes;
  assert.ok(kept.length >= 4, `${kept.length} trunks kept`);
  assert.ok(route.routedNets.length >= 50, `${route.routedNets.length} nets`);
  // the layers: from the first routing layer to the floorplan's highest, never the pin-access layer
  const top = METAL_STACK.indexOf(design.floorplan.maxRouteLayer);
  assert.deepEqual(route.layers.map((l) => l.layer), ["MET2", "MET3", "MET4", "MET5"]);
  for (const n of route.nets) {
    for (const s of n.segments) {
      assert.ok(METAL_STACK.indexOf(s.layer) <= top && s.layer !== CFG.pinAccessLayer, `${n.net} on ${s.layer}`);
      assert.ok(s.x1 === s.x2 || s.y1 === s.y2, "every segment follows a track");
    }
    for (const v of n.vias) assert.ok(METAL_STACK.indexOf(v.upper) <= top);
  }
  // every pin of every net is on its net's metal
  for (const n of route.nets) {
    const c = assertNetsConnected({ ...route, nets: [n] })!;
    const roots = new Set(n.pins.map((p) => c.find(c.add(`${p.layer},${p.x},${p.y}`))));
    const fixed = design.fixedRoutes.some((f) => f.net === n.net);
    assert.ok(roots.size === 1 || fixed, `${n.net}: its pins are joined (${roots.size} pieces)`);
  }
  // the clock nets reach their FIXED trunks; the trunks are drawn as they were
  const clockNets = design.clockTree!.nets;
  assert.ok(clockNets.length >= 5);
  for (const net of clockNets) if (design.fixedRoutes.some((f) => f.net === net)) assert.ok(route.routedNets.includes(net), `${net} joined to its trunk`);
  // the layout: DRC-clean (spacing to the straps and rails included) and no two nets touching
  const layout = buildHardenedLayout(design, ctx, route);
  const drc = runDrc(layout);
  assert.deepEqual(drc.map((v) => `${v.rule} ${v.layer} ${JSON.stringify(v.bbox)}: ${v.message}`), []);
  assert.deepEqual(shorts(layout), []);
  for (const f of kept)
    for (const seg of f.segments) {
      const h = seg.width / 2;
      assert.ok(layout.shapes.some((x) => x.net === f.net && x.layer === seg.layer && x.x1 === Math.min(seg.x1, seg.x2) - h && x.y1 === Math.min(seg.y1, seg.y2) - h && x.x2 === Math.max(seg.x1, seg.x2) + h && x.y2 === Math.max(seg.y1, seg.y2) + h), `${f.net}'s trunk drawn as fixed`);
    }
  // straps are on the layout as drawn by the power grid, with nothing of another net on them
  const straps = layout.shapes.filter((s) => s.role === "strap");
  assert.equal(straps.length, design.powerGrid!.straps.length);
  // the same inputs route to the same bytes
  assert.equal(JSON.stringify(routeDesign(design, ctx)), JSON.stringify(route));
});

test("routeDesign on a random 300-cell block at 50 % utilization: complete and DRC-clean", () => {
  const { ctx } = setup();
  const r = hardenDigitalBlock({ netlist: randomDesign(40, 260, 7), context: ctx, timing: { ...TIMING, sdc: String(TIMING.sdc).replace("-period 10", "-period 40") }, floorplan: { utilization: 0.5 }, m1aMode: true });
  const route = routeDesign(r.design, ctx);
  assert.deepEqual(route.unrouted, []);
  const layout = buildHardenedLayout(r.design, ctx, route);
  assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
  assert.deepEqual(shorts(layout), []);
});

test("routeDesign honours a lower maxRouteLayer: nothing above it", () => {
  const { ctx } = setup();
  const r = hardenDigitalBlock({ netlist: adderJson(), context: ctx, timing: TIMING, floorplan: { widthUm: 75, heightUm: 35, maxRouteLayer: "MET4", powerStrapLayers: ["MET4"] }, clock: { maxFanout: 4 }, m1aMode: true });
  const route = routeDesign(r.design, ctx);
  assert.ok(route.complete, route.unrouted.map((u) => u.reason).join(" "));
  assert.deepEqual(route.layers.map((l) => l.layer), ["MET2", "MET3", "MET4"]);
  for (const n of route.nets) for (const s of n.segments) assert.ok(METAL_STACK.indexOf(s.layer) <= METAL_STACK.indexOf("MET4"));
  assert.throws(() => routerStack(ctx.pdk, "MET1"), /below the first routing layer/);
});

test("routeDesign with onlyNets reroutes a subset and leaves every other net byte-identical", () => {
  const { design, ctx, route } = routedFlow();
  const pick = route.routedNets.filter((n) => !design.clockTree!.nets.includes(n)).slice(3, 6);
  const again = routeDesign(design, ctx, { onlyNets: pick, previous: route });
  assert.ok(again.complete);
  assert.deepEqual(again.routedNets, [...pick].sort());
  assert.deepEqual(again.unfrozen, []);
  const before = new Map(route.nets.map((n) => [n.net, JSON.stringify(n)]));
  for (const n of again.nets) if (!pick.includes(n.net)) assert.equal(JSON.stringify(n), before.get(n.net), `${n.net} untouched`);
  assert.equal(again.nets.length, route.nets.length);
  const layout = buildHardenedLayout(design, ctx, again);
  assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
  assert.deepEqual(shorts(layout), []);
  assert.throws(() => routeDesign(design, ctx, { onlyNets: pick }), /pass that routing as previous/);
});

test("antenna prevention: a run longer than the limit is broken with a hop on the next metal, and stays DRC-clean", () => {
  const { design, ctx, route } = routedFlow();
  const limitUm = 12;
  const longRuns = routeAntennaViolations({ ...route, layers: route.layers.map((l) => ({ ...l, antennaMaxNm: limitUm * 1000 })) });
  assert.ok(longRuns.length > 0, "without the limit some runs are longer than 12 µm");
  const lim = routeDesign(design, ctx, { antenna: { maxLayerLengthUm: limitUm } });
  assert.ok(lim.complete, lim.unrouted.map((u) => u.reason).join(" "));
  assert.ok(lim.stats.antennaBreaks > 0, "hops inserted");
  assert.deepEqual(routeAntennaViolations(lim), []);
  assert.ok(lim.layers.every((l) => l.antennaMaxNm === limitUm * 1000));
  const layout = buildHardenedLayout(design, ctx, lim);
  assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
  assert.deepEqual(shorts(layout), []);
  // the default limit comes from the package's antenna ratio
  const def = routerStack(ctx.pdk, "MET5").layers;
  assert.ok(def.every((l) => l.antennaMaxNm > 0));
  assert.ok(routerStack(ctx.pdk, "MET5", { antenna: false }).layers.every((l) => l.antennaMaxNm === 0));
});

test("routedNetShapes fills the gap between a net's two landings face to face on neighbouring tracks (two pins of one cell on one net)", () => {
  // SKY130-like Metal2 (horizontal) and Metal3: landings 320 x 260 nm on a 340 nm pitch leave 80 nm, under the 140 nm spacing.
  const layer = (l: "MET2" | "MET3", direction: "H" | "V") => ({ layer: l, direction, pitch: 340, offset: 170, width: 140, spacing: 140, padAlong: 320, padAcross: 260, minArea: 0, antennaMaxNm: 0 });
  const layers = [layer("MET2", "H"), layer("MET3", "V")] as RouterLayer[];
  const cuts = [{ cut: "VIA2", lower: "MET2", upper: "MET3", size: 150, spacing: 170 }] as RouterCut[];
  const via = (y: number) => ({ cut: "VIA2", lower: "MET2", upper: "MET3", x: 5000, y }) as RouterVia;
  // A one-pitch jog: up to Metal3 on one track, down on the next.
  const jog = routedNetShapes({ segments: [{ layer: "MET3", x1: 5000, y1: 3570, x2: 5000, y2: 3910, width: 140 }], vias: [via(3570), via(3910)] }, layers, cuts);
  const m2 = jog.filter((s) => s.layer === "MET2").map((s) => s.box);
  assert.deepEqual(m2, [{ x1: 4840, y1: 3440, x2: 5160, y2: 3700 }, { x1: 4840, y1: 3780, x2: 5160, y2: 4040 }, { x1: 4840, y1: 3700, x2: 5160, y2: 3780 }]);
  // Two tracks apart, the landings are far enough: nothing is added.
  const far = routedNetShapes({ segments: [], vias: [via(3570), via(4250)] }, layers, cuts);
  assert.equal(far.filter((s) => s.layer === "MET2").length, 2);
});

test("insertPortAntennaDiodes: one diode per signal input beside its pin, legal, routed with its net", () => {
  const { ctx } = setup();
  const { design } = placedFlow();
  const r = insertPortAntennaDiodes(design, ctx);
  const inputs = design.netlist.ports.filter((p) => p.direction === "input" && p.use !== "power" && p.use !== "ground");
  assert.equal(r.diodes.length, inputs.length);
  assert.deepEqual(r.problems, []);
  for (const p of inputs) {
    const d = r.design.instances.find((i) => i.source === "antenna" && i.pins?.DIODE === (p.net ?? p.name));
    assert.ok(d, `a diode on ${p.name}`);
    assert.equal(d.cell, "syn_diode_1");
    const io = design.floorplan.pins.find((q) => q.name === p.name)!;
    assert.ok(Math.abs(d.x - io.x) + Math.abs(d.y - io.y) < 30000, `${p.name}'s diode is near its pin`);
  }
  assert.deepEqual(checkPlacementLegal(r.design, ctx), []);
  assert.equal(r.design.netlist.instances.length, design.netlist.instances.length, "the timing netlist is unchanged");
  // the diode's pin is a terminal of its net
  const route = routeDesign(r.design, ctx);
  assert.ok(route.complete);
  const din = route.nets.find((n) => n.net === "din")!;
  assert.ok(din.pins.some((p) => /^ANTENNA_din/.test(p.node)));
  // off, or a package without a diode cell: nothing
  assert.deepEqual(insertPortAntennaDiodes(design, ctx, { enabled: false }).diodes, []);
  const noDiode: PnrContext = { ...ctx, lib: { ...ctx.lib, config: { ...ctx.lib.config, antennaDiodeCell: undefined } } };
  assert.deepEqual(insertPortAntennaDiodes(design, noDiode).diodes, []);
});

test("extractRoutedNetRcs: an RC tree per net from the driver over the routed wires and vias, every sink on it", () => {
  const { design, ctx, route } = routedFlow();
  const rcs = extractRoutedNetRcs(design, ctx, route);
  assert.ok(rcs.length >= 50);
  for (const rc of rcs) {
    const nodes = new Set(rc.segments!.flatMap((s) => [s.from, s.to]));
    const tos = rc.segments!.map((s) => s.to);
    assert.equal(new Set(tos).size, tos.length, `${rc.net}: a tree (each node reached once)`);
    for (const s of rc.segments!) assert.ok(s.res >= 0);
    const named = [...nodes].filter((n) => !n.includes("~"));
    assert.ok(named.length >= 2, `${rc.net} reaches its pins`);
  }
  // longer wiring, more C: the sum over the nets is in the range of the placement estimate
  const total = rcs.reduce((a, rc) => a + Object.values(rc.caps ?? {}).reduce((x, c) => x + c, 0), 0);
  assert.ok(total > 0.01 && total < 1, `total wire C ${total} pF`);
  const t = timeRoutedDesign(design, ctx, route, TIMING);
  assert.equal(t.sta.corners.length, 3);
  assert.ok(t.sta.clean, `${t.sta.errors.join(" ")} ${t.sta.rangeViolations.length} range`);
});

// ---------- ECO ----------

test("runBoundedEcoLoop fixes an injected hold violation in at most three passes, rerouting only the touched nets", () => {
  const { design, ctx, route } = routedFlow();
  const timing = { ...TIMING, clockArrivals: { "sreg2/CLK": 0.6 } };
  const eco = runBoundedEcoLoop(design, ctx, route, { timing });
  assert.ok(eco.passes[0].hold.includes("sreg2/D"), `starts with a hold violation: ${JSON.stringify(eco.passes[0])}`);
  assert.ok(eco.clean, eco.stopped?.reason);
  assert.ok(eco.passes.length >= 2 && eco.passes.length <= 4, `${eco.passes.length} passes`);
  for (let i = 1; i < eco.passes.length; i++) assert.ok(eco.passes[i].violations < eco.passes[i - 1].violations, "each pass strictly better");
  const inserted = eco.passes.flatMap((p) => p.inserted);
  assert.ok(inserted.length >= 1 && inserted.every((n) => eco.design.netlist.instances.find((i) => i.name === n)!.cell === "syn_dly_1"));
  for (const c of eco.sta.corners) assert.ok(c.checks.hold.paths.find((p) => p.endpoint === "sreg2/D")!.slack >= 0, c.corner);
  // only the touched nets were routed again; the rest keep their wires
  const rerouted = new Set(eco.passes.flatMap((p) => p.rerouted));
  assert.ok(rerouted.size > 0 && rerouted.size < 10, `rerouted ${[...rerouted].join(", ")}`);
  const before = new Map(route.nets.map((n) => [n.net, JSON.stringify(n)]));
  for (const n of eco.route.nets) if (!rerouted.has(n.net)) assert.equal(JSON.stringify(n), before.get(n.net), `${n.net} untouched`);
  assert.deepEqual(checkPlacementLegal(eco.design, ctx), []);
  const layout = buildHardenedLayout(eco.design, ctx, eco.route);
  assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
  assert.deepEqual(shorts(layout), []);
});

test("runBoundedEcoLoop stops with what to do when a pass cannot reduce the violations, or when the ECO is off", () => {
  const { design, ctx, route } = routedFlow();
  const timing = { ...TIMING, clockArrivals: { "sreg2/CLK": 20, "sreg1/CLK": 20 } };
  const stuck = runBoundedEcoLoop(design, ctx, route, { timing, maxDelayCellsPerEndpoint: 1 });
  assert.equal(stuck.clean, false);
  assert.ok(stuck.stopped);
  assert.match(stuck.stopped.reason, /not fewer than|left after/);
  assert.ok(stuck.stopped.fix.length > 20);
  assert.ok(stuck.passes.length <= 4);
  assert.equal(stuck.design, design, "the loop stops on the better design: the one before the useless pass");
  const off = runBoundedEcoLoop(design, ctx, route, { timing: { ...TIMING, clockArrivals: { "sreg2/CLK": 0.6 } }, enableEco: false });
  assert.equal(off.clean, false);
  assert.equal(off.passes.length, 1);
  assert.match(off.stopped!.reason, /ECO is turned off/);
  assert.match(off.stopped!.fix, /enableEco/);
});

// ---------- the whole chain ----------

test("hardenDigitalBlock: Yosys JSON to a macro with GDS, LEF, CDL, Liberty, SPEF and a manifest, equivalent and sign-off clean", () => {
  const { ctx, lef, pdk } = setup();
  const opts = { netlist: adderJson(), context: ctx, timing: TIMING, floorplan: { widthUm: 75, heightUm: 35, pins: [{ name: "clk", side: "S" as const, offsetUm: 30 }] }, clock: { maxFanout: 4 }, cellLef: lef, liberty: LIB_TT, toolchain: { appVersion: "test" } };
  const r = hardenDigitalBlock(opts);
  assert.ok(r.ok, JSON.stringify(r.error));
  const m = r.macro!;
  assert.deepEqual(r.steps.map((s) => s.step), ["netlist", "floorplan", "placement", "clock tree", "repair", "port diodes", "routing", "eco", "equivalence", "macro"]);
  // equivalence and 3-corner sign-off timing
  assert.ok(r.equivalence!.equivalent, r.equivalence!.errors.join("\n"));
  // the SDF of the routed wiring beside the SPEF
  assert.ok(r.sdf?.startsWith('(DELAYFILE\n  (SDFVERSION "3.0")\n  (DESIGN "adder")'), r.warnings.join(" "));
  assert.match(r.sdf!, /\(IOPATH \(posedge CLK\) Q \(/);
  assert.ok(r.design.instances.filter((i) => i.source === "antenna").length >= 10, "port diodes in, the logic still equivalent");
  assert.equal(r.sta.mode, "signoff");
  assert.equal(r.sta.corners.length, 3);
  assert.ok(r.sta.clean, `${r.sta.errors.join(" ")}`);
  // the layout: DRC-clean, no shorts, every standard cell a foundry cell kept for hierarchical LVS
  assert.deepEqual(runDrc(m.layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
  assert.deepEqual(shorts(m.layout), []);
  assert.ok(Object.values(m.layout.library!).every((c) => c.hierarchicalLvs && c.foundry?.hierarchicalLvs));
  // GDS
  const v = validateGds(m.files.gds);
  assert.ok(v.ok, v.error);
  const gds = readGds(m.files.gds);
  const used = [...new Set(r.design.instances.map((i) => i.cell))].sort();
  for (const c of used) assert.ok(gds.cells.some((x) => x.name === c), `${c} is a structure`);
  assert.ok(gds.cells.some((x) => x.name === "adder"));
  // LEF: the block, its ports with antenna areas, supply and ground, the halo noted
  const lm = parseLef(m.files.lef).find((x) => x.name === "adder")!;
  assert.equal(lm.cellClass, "BLOCK");
  assert.deepEqual([lm.size.width, lm.size.height], [75, 35]);
  const portNames = r.pre.ports.filter((p) => p.use !== "power" && p.use !== "ground").map((p) => p.name).sort();
  assert.deepEqual(lm.pins.map((p) => p.name).sort(), [...portNames, "VGND", "VPWR"].sort());
  assert.equal(lm.pins.find((p) => p.name === "clk")!.use, "CLOCK");
  assert.match(m.files.lef, /PIN a\[0\]\n {4}DIRECTION INPUT ;\n {4}USE SIGNAL ;\n {4}ANTENNAGATEAREA 0\.252 ;\n {4}ANTENNADIFFAREA 0\.4347 ;/);
  assert.match(m.files.lef, /# N-well halo 1 um/);
  const pa = m.manifest.ports.find((p) => p.name === "a[0]")!;
  assert.equal(pa.antennaGateArea, 0.252);
  assert.equal(pa.antennaDiffArea, 0.4347);
  assert.equal(m.manifest.nwellHaloUm, 1);
  // CDL
  const top = parseCdlSubckts(m.files.cdl).find((s) => s.name === "adder")!;
  assert.ok(top.pins.includes("VPWR") && top.pins.includes("VGND"));
  assert.equal(top.instances.length, r.design.instances.length);
  // Liberty and SPEF
  assert.match(m.files.lib, /cell \(adder\)/);
  assert.match(m.files.lib, /pin \(clk\) \{ direction : input; capacitance : [0-9.e-]+; clock : true; \}/);
  assert.match(m.spef, /\*D_NET/);
  assert.ok((m.spef.match(/^\*D_NET \*\d+ /gm) ?? []).length >= 50, "a D_NET per routed net");
  assert.match(m.spef, /^\*1 clk$/m);
  // the sign-off job keeps every standard cell whole
  const job = buildSignoffJob("lvs-netgen", { pdk, layout: m.layout, circuit: emptyCircuit("adder") });
  assert.deepEqual([...(job.hierarchical ?? [])].sort(), used);
  const jg = readGds(b64(job.files.find((f) => f.name.endsWith(".gds"))!.base64!));
  for (const c of used) assert.ok(jg.cells.some((x) => x.name === c), `${c} kept in the job's GDS`);
  // the manifest: content hash, toolchain, and a peer with the same bytes is ready
  assert.equal(m.manifest.contentHash, computeMacroContentHash(m.files));
  assert.equal(m.manifest.origin, "hardened");
  assert.equal(m.manifest.toolchain.cellLibraryHash, ctx.lib.cellLibraryHash);
  assert.equal(m.manifest.toolchain.pinAccessTableHash, ctx.pinAccess!.hash);
  assert.equal(evaluateMacroSyncState(m.manifest, { localContentHash: computeMacroContentHash(m.files), localToolchain: m.manifest.toolchain }).state, "ready");
  // what another tool would import from the same files agrees
  const imp = importHardenedMacro({ cellName: "adder", pdkId: pdk.id, ...m.files, parentGroundNet: "VGND" });
  assert.ok(imp.ok, imp.ok ? "" : `${imp.error} ${imp.fix}`);
  // the same inputs give the same macro
  assert.equal(hardenDigitalBlock(opts).macro!.manifest.contentHash, m.manifest.contentHash);
});

test("hardenDigitalBlock: m1aMode stops before routing, and a failed step says what to do", () => {
  const { ctx } = setup();
  const m1a = hardenDigitalBlock({ netlist: adderJson(), context: ctx, timing: TIMING, floorplan: { widthUm: 75, heightUm: 35 }, m1aMode: true });
  assert.ok(m1a.ok);
  assert.equal(m1a.route, undefined);
  assert.equal(m1a.macro, undefined);
  assert.equal(m1a.steps[m1a.steps.length - 1].step, "repair");
  const late = hardenDigitalBlock({ netlist: adderJson(), context: ctx, timing: { ...TIMING, clockArrivals: { "sreg2/CLK": 0.6 } }, floorplan: { widthUm: 75, heightUm: 35 }, enableEco: false, repair: { repairHold: false } });
  assert.equal(late.ok, false);
  assert.equal(late.error!.step, "eco");
  assert.match(late.error!.fix, /enableEco/);
});

test("fixed wiring splits into the pieces that touch: two clock edges leaving a driver on different layers are two terminals", () => {
  const h = (x1: number, x2: number, y: number, layer: "MET2" | "MET3") => ({ net: "clk", layer, x1, y1: y, x2, y2: y, width: 140 });
  const v = (x: number, y1: number, y2: number, layer: "MET2" | "MET3") => ({ net: "clk", layer, x1: x, y1, x2: x, y2, width: 140 });
  // both edges leave the driver at (1000, -3000): A on MET3 up to a via at its corner, B on MET2 with no via under the start
  const segs = [v(1000, -3000, 5000, "MET3"), h(1000, 9000, 5000, "MET2"), h(1000, 6000, -3000, "MET2"), h(0, 400, 9000, "MET2"), h(300, 900, 9000, "MET2")];
  const corner = { lower: "MET2" as const, upper: "MET3" as const, x: 1000, y: 5000 };
  const p = fixedRoutePieces(segs, [corner]);
  assert.equal(p[0], p[1], "the via at the corner joins edge A");
  assert.notEqual(p[2], p[0], "edge B shares the start point on another layer, without a via");
  assert.equal(p[3], p[4], "overlapping MET2 on one layer is one piece");
  assert.equal(new Set(p).size, 3);
  // a via under edge B's start joins it too
  assert.equal(new Set(fixedRoutePieces(segs.slice(0, 3), [corner, { lower: "MET2", upper: "MET3", x: 1000, y: -3000 }])).size, 1);
});

// ---------- purity ----------

// The router's entry and its submodules, each importing only router modules before it (acyclic).
const ROUTER_MODULES = [
  "core/digital-router-types.ts",
  "core/digital-router-kernel-grid.ts",
  "core/digital-router-kernel-runs.ts",
  "core/digital-router-kernel.ts",
  "core/digital-router-global.ts",
  "core/digital-router-design.ts",
  "core/digital-router.ts",
];

for (const [k, file] of ROUTER_MODULES.entries())
  test(`${file} is small, acyclic and free of type escapes`, () => {
    const src = readFileSync(join(root, file), "utf8");
    for (const m of src.matchAll(/from\s+"\.\/(digital-router[a-z-]*\.ts)"/g)) assert.ok(ROUTER_MODULES.slice(0, k).includes(`core/${m[1]}`), `${file} imports ${m[1]}`);
    assert.doesNotMatch(src, /as any|@ts-ignore|@ts-expect-error/);
    assert.ok(src.split("\n").length <= 720, `${file} has ${src.split("\n").length} lines; split it along a seam`);
  });

test("core/digital-router.ts holds no code of its own: it re-exports its submodules", () => {
  const src = readFileSync(join(root, "core/digital-router.ts"), "utf8");
  const code = src.split(/\r?\n/).filter((l) => !l.startsWith("//") && l.trim() !== "");
  for (const l of code) assert.match(l, /^(export \{|\s+(type )?\w+,?$|\} from "\.\/digital-[a-z-]+\.ts";|export \{ .* \} from "\.\/digital-[a-z-]+\.ts";)/, l);
});

for (const file of [...ROUTER_MODULES, "core/digital-harden.ts"])
  test(`${file} is pure and deterministic: no Node, no PDK names, allowlisted Math only, no clocks or random numbers`, () => {
    const src = readFileSync(join(root, file), "utf8");
    const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(imports.length > 0);
    for (const i of imports) assert.ok(/^\.\/[a-z0-9-]+\.ts$/.test(i), `import ${i}`);
    assert.ok(!/from "node:|import\("|require\(|process\.|globalThis|window\.|document\./.test(src));
    assert.ok(!/sky130|gf180|sg13|\bihp\b|skywater|globalfoundries|tsmc|freepdk|asap7/i.test(src), "no PDK names");
    assert.ok(!/\bDate\b|performance\.|Math\.random|crypto\.|localeCompare|Math\[/.test(src), "no clocks, random numbers or locale");
    const allowed = new Set(["sqrt", "abs", "floor", "ceil", "round", "trunc", "min", "max", "imul", "sign"]);
    const used = new Set([...src.matchAll(/Math\.(\w+)/g)].map((m) => m[1]));
    for (const m of used) assert.ok(allowed.has(m), `Math.${m} is not allowlisted`);
  });

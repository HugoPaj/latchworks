// Unit tests for design-rule-driven routing (core/layout-router.ts, core/layout-via-stack.ts) on
// every PDK package: multi-cut via arrays on wide wires, DRD spacing halos and snap-to-minimum,
// the A* assisted router (around obstacles, DRC- and LVS-clean), differential pairs, symmetric
// (mirrored) routes, buses and shields. Everything must stay clean in the built-in DRC with the
// PDK's own rules. No simulator needed.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  addRouteSegment,
  addShielding,
  applyRouteSegments,
  assistRoute,
  boxGap,
  computeRatsnest,
  deriveRules,
  drdSnapAndHalos,
  extractLayout,
  generateLayoutFromCell,
  LAYER,
  mirrorRouteSegments,
  offsetPolyline,
  partnerNetOf,
  partnerNets,
  pushViaStack,
  routeBus,
  routeDiffPair,
  routeWidthOn,
  routingStack,
  runDrc,
  sameNetBridges,
  runLvs,
  spacingBetween,
  symmetryAxisOf,
  wireParasitics,
  type LayerName,
  type LayoutCell,
  type LayoutRect,
} from "../core/layout.ts";
import { addRectangle, gridNm } from "../core/layout-edit.ts";
import { routeOpenNets } from "../core/layout-compose.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import type { Project } from "../core/model/types.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));

function inverter(pdk: Pdk, route = true) {
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  return { circuit, layout: generateLayoutFromCell(circuit, { pdk }, { name: "inv", route }) };
}

const drcOf = (l: LayoutCell) => runDrc(l).map((v) => `${v.rule} ${v.layer}: ${v.message}`);
/** A spot well clear of the generated cell, on the grid. */
const away = (l: LayoutCell, k = 1) => {
  const g = gridNm(l);
  return { x: Math.round((l.bbox.x2 + 60 * l.lambda * k) / g) * g, y: Math.round((l.bbox.y2 + 60 * l.lambda) / g) * g };
};
const cutsOf = (l: LayoutCell, layer: LayerName, before: LayoutCell) => {
  const old = new Set(before.shapes.map((s) => s.id));
  return l.shapes.filter((s) => s.layer === layer && !old.has(s.id));
};
/** Are two points on one extracted net (on the given layers)? */
function connected(l: LayoutCell, a: { x: number; y: number; layer: LayerName }, b: { x: number; y: number; layer: LayerName }) {
  const ex = extractLayout(l);
  const at = (p: typeof a) => ex.pieces.find((q) => q.layer === p.layer && p.x >= q.box.x1 && p.x <= q.box.x2 && p.y >= q.box.y1 && p.y <= q.box.y2)?.net;
  const na = at(a), nb = at(b);
  return !!na && na === nb;
}

test("offset polylines keep square corners at the offset distance", () => {
  const L = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }];
  // left of travel: up (for the eastward run), then left of the northward run
  assert.deepEqual(offsetPolyline(L, 10), [{ x: 0, y: 10 }, { x: 90, y: 10 }, { x: 90, y: 100 }]);
  assert.deepEqual(offsetPolyline(L, -10), [{ x: 0, y: -10 }, { x: 110, y: -10 }, { x: 110, y: 100 }]);
  assert.throws(() => offsetPolyline([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 50, y: 0 }], 10), /turns back/);
});

test("wire parasitics scale with length and width", () => {
  const a = wireParasitics({ MET1: { sheetRes: 0.1, areaCap: 30, fringeCap: 40 } }, "MET1", 100_000, 1000);
  assert.ok(Math.abs(a.r - 10) < 1e-9, "100 squares of 0.1 ohm/sq");
  assert.ok(Math.abs(a.c - (30 * 100 + 40 * 200) / 1000) < 1e-9);
  const b = wireParasitics(undefined, "MET1", 100_000, 2000);
  assert.ok(b.r > 0 && b.c > 0, "generic layer values without a table");
});

test("no new routing module names a PDK", () => {
  for (const f of ["core/layout-router.ts", "core/layout-via-stack.ts", "core/layout-route.ts", "core/layout-edit.ts", "core/layout-extract.ts", "core/layout-hierarchy.ts"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /sky130|gf180|ihp|sg13|skywater|globalfoundries/i, `${f} names a PDK`);
  }
  for (const f of ["app/src/screens/layout-webgl.ts", "app/src/screens/layout-draw.ts", "app/src/screens/layout-view.ts", "app/src/screens/LayoutCanvas.tsx", "app/src/screens/LayoutPanels.tsx", "app/src/model/layout-store.ts"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /sky130|gf180|ihp|sg13/i, `${f} names a PDK`);
  }
});

for (const pdk of PDKS) {
  test(`[${pdk.id}] wide wires get DRC-clean N x M via arrays`, () => {
    const { layout: base } = inverter(pdk);
    assert.deepEqual(drcOf(base), []);
    const g = gridNm(base);
    const stack = routingStack(base);
    assert.ok(stack.length >= 4, "the package defines at least four metals");
    for (const [lo, hi] of [["MET1", "MET2"], ["MET2", "MET3"], ["MET1", "MET3"]] as [LayerName, LayerName][]) {
      const cut = lo === "MET1" ? "VIA1" : "VIA2";
      const size = base.rules.cutSize![cut]!;
      const pitch = size + Math.ceil(base.rules.minSpacing[cut]! / g) * g;
      // wide enough for three cuts across with any enclosure the package asks for
      const width = Math.ceil((3 * pitch + 4 * base.lambda) / g) * g;
      const p = away(base, 2);
      const l = addRouteSegment(base, { net: "wide", layer: hi, points: [p, { x: p.x + 40 * base.lambda, y: p.y }], width, startLayer: lo, gridUm: g / 1000 });
      const cuts = cutsOf(l, cut, base);
      assert.ok(cuts.length >= 4, `${lo}-${hi}: an array of ${cut} cuts (got ${cuts.length})`);
      for (const c of cuts) assert.equal(c.x2 - c.x1, size), assert.equal(c.y2 - c.y1, size);
      assert.deepEqual(drcOf(l), [], `${lo} to ${hi} on a ${width} nm wire is clean`);
      assert.ok(connected(l, { x: p.x, y: p.y, layer: lo }, { x: p.x + 40 * base.lambda, y: p.y, layer: hi }), "the array joins both layers");
    }
    // a narrow wire keeps a single cut per level
    const p = away(base, 3);
    const one = addRouteSegment(base, { net: "n", layer: "MET2", points: [p, { x: p.x + 30 * base.lambda, y: p.y }], startLayer: "MET1", gridUm: g / 1000 });
    assert.equal(cutsOf(one, "VIA1", base).length, 1);
    // pushViaStack on its own: an array on every level up to metal 4, exact cuts
    const added: LayoutRect[] = [];
    pushViaStack(added, p.x, p.y, "MET1", "MET4", "x", base.rules, g, { width: 4000 });
    for (const cut of ["VIA1", "VIA2", "VIA3"] as LayerName[]) assert.ok(added.filter((s) => s.layer === cut).length >= 4, `${cut}: an array`);
    const placed = { ...base, shapes: [...base.shapes, ...added] };
    assert.deepEqual(drcOf(placed), [], "a 4 µm stack up to metal 4 is clean");
  });

  test(`[${pdk.id}] DRD halos and snap to the minimum spacing`, () => {
    const { layout: base } = inverter(pdk);
    const g = gridNm(base);
    const s2 = base.rules.minSpacing.MET2!;
    const p = away(base);
    const wall = addRectangle(base, "MET2", { x1: p.x, y1: p.y, x2: p.x + 20 * base.lambda, y2: p.y + 20 * base.lambda }, { net: "other" });
    const l = wall.layout;
    const w = routeWidthOn(l, "MET2");
    // a box a little too close on the right: snapped out to exactly the spacing
    const near = { x1: p.x + 20 * base.lambda + s2 - 2 * g, y1: p.y + 2 * base.lambda, x2: p.x + 20 * base.lambda + s2 - 2 * g + w, y2: p.y + 2 * base.lambda + w };
    const r = drdSnapAndHalos(l, near, "MET2", "mine");
    assert.ok(r.halos.some((h) => h.shape === wall.added[0]), "the other net's halo is shown");
    assert.ok(r.snapped, "snapped");
    assert.equal(r.violations.length, 0, "clear after the snap");
    // the minimum spacing, or the wide-wire spacing the package gives next to a wall this wide
    const sw = spacingBetween(l.rules, "MET2", l.shapes.find((s) => s.id === wall.added[0])!, near);
    assert.equal(boxGap(r.box, l.shapes.find((s) => s.id === wall.added[0])!), Math.max(s2, sw), "exactly at the spacing");
    const drawn = addRectangle(l, "MET2", r.box, { net: "mine" });
    assert.deepEqual(drcOf(drawn.layout), [], "drawing the snapped box is clean");
    // the same net has no halo: touching it connects
    const same = drdSnapAndHalos(l, near, "MET2", "other");
    assert.equal(same.halos.length, 0);
    assert.equal(same.snapped, false);
    // far away: nothing to snap to
    const far = drdSnapAndHalos(l, { x1: p.x + 100 * base.lambda, y1: p.y, x2: p.x + 100 * base.lambda + w, y2: p.y + w }, "MET2", "mine");
    assert.equal(far.snapped, false);
    assert.equal(far.violations.length, 0);
    // a clear box within the snap distance is pulled in to exactly the spacing (the magnet)
    const loose = { ...near, x1: near.x1 + 4 * g, x2: near.x2 + 4 * g };
    const m = drdSnapAndHalos(l, loose, "MET2", "mine", { snapNm: 10 * g });
    assert.equal(boxGap(m.box, l.shapes.find((s) => s.id === wall.added[0])!), Math.max(s2, sw));
  });

  test(`[${pdk.id}] the assisted router goes around other nets and stays DRC clean`, () => {
    const { layout: base } = inverter(pdk);
    const g = gridNm(base);
    const lam = base.lambda;
    const p = away(base, 2);
    // A wall of another net on metal 1 to metal 3 between the ends, with a way round above it.
    let l = base;
    for (const layer of ["MET1", "MET2", "MET3"] as LayerName[]) l = addRectangle(l, layer, { x1: p.x + 30 * lam, y1: p.y - 40 * lam, x2: p.x + 34 * lam, y2: p.y + 40 * lam }, { net: "blocker" }).layout;
    const from = { x: p.x, y: p.y }, to = { x: p.x + 64 * lam, y: p.y };
    const r = assistRoute(l, { net: "sig", from, to, startLayer: "MET2", endLayer: "MET2" });
    assert.ok(r.ok, r.message);
    assert.ok(r.segments.length >= 1 && r.lengthNm > to.x - from.x, "a detour longer than the straight line");
    const routed = applyRouteSegments(l, r.segments);
    assert.deepEqual(drcOf(routed), [], "routed around the wall cleanly");
    assert.ok(connected(routed, { ...from, layer: "MET2" }, { ...to, layer: "MET2" }), "both ends on one net");
    const ex = extractLayout(routed);
    const blocker = ex.pieces.find((q) => q.shape === l.shapes.find((s) => s.net === "blocker")!.id)!.net;
    const sig = ex.pieces.find((q) => q.layer === "MET2" && from.x >= q.box.x1 && from.x <= q.box.x2 && from.y >= q.box.y1 && from.y <= q.box.y2)!.net;
    assert.notEqual(blocker, sig, "no short to the wall");
    // a wide route: multi-cut vias where it changes layer
    const wide = assistRoute(l, { net: "sigw", from: { x: p.x, y: p.y + 80 * lam }, to: { x: p.x + 64 * lam, y: p.y - 80 * lam }, startLayer: "MET1", endLayer: "MET3", width: 3 * routeWidthOn(l, "MET2") });
    assert.ok(wide.ok, wide.message);
    assert.deepEqual(drcOf(applyRouteSegments(l, wide.segments)), [], "wide route is clean");
    // fully boxed in: a clear diagnostic instead of a bad route
    let boxed = base;
    for (const layer of routingStack(base).slice(0, 3)) boxed = addRectangle(boxed, layer, { x1: p.x + 30 * lam, y1: p.y - 400 * lam, x2: p.x + 34 * lam, y2: p.y + 400 * lam }, { net: "blocker" }).layout;
    const blocked = assistRoute(boxed, { net: "sig", from, to, startLayer: "MET2", endLayer: "MET2", allowedLayers: routingStack(base).slice(0, 3), maxNodes: 20000 });
    assert.equal(blocked.ok, false);
    assert.match(blocked.message, /No DRC-clean route|too far/);
    void g;
  });

  test(`[${pdk.id}] the assisted router goes round a wall taller than its window, within the detour bound, and says so`, () => {
    const { layout: base } = inverter(pdk);
    const lam = base.lambda;
    const p = away(base, 2);
    const layers = routingStack(base).slice(0, 3);
    // A wall of another net on every layer the router may use, 300 λ tall, between ends 64 λ apart:
    // the window around the ends (8 pitches past them) does not reach its ends.
    let l = base;
    for (const layer of layers) l = addRectangle(l, layer, { x1: p.x + 30 * lam, y1: p.y - 150 * lam, x2: p.x + 34 * lam, y2: p.y + 150 * lam }, { net: "blocker" }).layout;
    const from = { x: p.x, y: p.y }, to = { x: p.x + 64 * lam, y: p.y };
    const opts = { net: "sig", from, to, startLayer: "MET2" as LayerName, endLayer: "MET2" as LayerName, allowedLayers: layers };
    // Kept to the window around the ends, as before: no way.
    const kept = assistRoute(l, { ...opts, maxDetour: 0 });
    assert.equal(kept.ok, false);
    assert.match(kept.message, /other nets block every way/);
    assert.equal(kept.detourNm, undefined);
    assert.equal(kept.onlyRound, true, "only a way round could make it");
    // By default it goes round, and says by how much.
    const r = assistRoute(l, opts);
    assert.ok(r.ok, r.message);
    assert.ok(r.detourNm !== undefined && r.detourNm >= 300 * lam && r.lengthNm === 64 * lam + r.detourNm, JSON.stringify({ detour: r.detourNm, length: r.lengthNm }));
    assert.match(r.message, /It goes round what blocks the direct way, .* longer than the .* between its ends; move the blocks so its ends face each other to shorten it\.$/);
    // A caller that already found the window blocked goes round straight away, to the same route.
    assert.deepEqual(assistRoute(l, { ...opts, goRound: true }), r);
    const routed = applyRouteSegments(l, r.segments);
    assert.deepEqual(drcOf(routed), [], "routed round the wall cleanly");
    assert.ok(connected(routed, { ...from, layer: "MET2" }, { ...to, layer: "MET2" }), "both ends on one net");
    // A bound shorter than the way round: refused, saying the bound and what to do.
    const short = assistRoute(l, { ...opts, maxDetour: 200 * lam });
    assert.equal(short.ok, false);
    assert.match(short.message, /no way round is within .* longer than the .* between its ends.*\. Place the blocks so its ends face each other with nothing between them, allow more metal layers, or route it by hand\.$/);
    // An end closed in on every layer: no way round helps, so it says so without searching wider.
    let boxed = base;
    const c = to, R = 20 * lam, T = 4 * lam;
    for (const layer of layers)
      for (const b of [
        { x1: c.x - R, y1: c.y - R, x2: c.x + R, y2: c.y - R + T },
        { x1: c.x - R, y1: c.y + R - T, x2: c.x + R, y2: c.y + R },
        { x1: c.x - R, y1: c.y - R, x2: c.x - R + T, y2: c.y + R },
        { x1: c.x + R - T, y1: c.y - R, x2: c.x + R, y2: c.y + R },
      ])
        boxed = addRectangle(boxed, layer, b, { net: "blocker" }).layout;
    const closed = assistRoute(boxed, opts);
    assert.equal(closed.ok, false);
    assert.match(closed.message, /other nets close round one of its ends on every one of them\./);
    assert.equal(closed.onlyRound, undefined);
    // A route the window already holds is the same as before, with no detour.
    let low = base;
    for (const layer of layers) low = addRectangle(low, layer, { x1: p.x + 30 * lam, y1: p.y - 40 * lam, x2: p.x + 34 * lam, y2: p.y + 40 * lam }, { net: "blocker" }).layout;
    const a = assistRoute(low, opts), b = assistRoute(low, { ...opts, maxDetour: 0 });
    assert.ok(a.ok && a.detourNm === undefined, a.message);
    assert.deepEqual(a, b);
  });

  test(`[${pdk.id}] routing open nets draws every direct route before a detour can take its room`, () => {
    const rules = deriveRules(pdk);
    const empty: LayoutCell = { name: "t", pdk: pdk.id, lambda: rules.lambda, shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], refs: [], library: {}, notes: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 }, rules };
    const only = { startLayer: "MET2" as LayerName, endLayer: "MET2" as LayerName, allowedLayers: ["MET2" as LayerName] };
    const P = assistRoute(empty, { net: "x", from: { x: 0, y: 0 }, to: { x: 10_000, y: 0 }, ...only }).pitch;
    const g = rules.grid ?? 5;
    const t = Math.ceil((rules.minWidth.MET2 ?? 200) / g) * g; // thin strips: never wide metal
    const w = Math.ceil(Math.max(t, Math.sqrt(rules.minArea.MET2 ?? 0)) / 2 / g) * g;
    const pad = (net: string, x: number, y: number): LayoutRect => ({ id: `${net}${x}`, layer: "MET2", x1: x * P - w, y1: y * P - w, x2: x * P + w, y2: y * P + w, net });
    // On metal 2 alone: b (16 pitches) is blocked by a wall reaching 20 pitches up and has to go
    // over it; a (76 pitches, so tried after b) runs straight through the one-track gap between
    // the wall's top and a ceiling, the same gap b's way round needs.
    const l: LayoutCell = {
      ...empty,
      shapes: [
        pad("b", 0, 0),
        pad("b", 16, 0),
        { id: "wall", layer: "MET2", x1: 8 * P, y1: -200 * P, x2: 8 * P + t, y2: 20 * P, net: "wall" },
        { id: "ceiling", layer: "MET2", x1: -100 * P, y1: 22 * P, x2: 116 * P, y2: 22 * P + t, net: "ceiling" },
        pad("a", -30, 21),
        pad("a", 46, 21),
      ],
      bbox: { x1: -100 * P, y1: -200 * P, x2: 116 * P, y2: 22 * P + t },
    };
    // Alone, b goes over the wall through the gap, and a has no way past it then.
    const b = assistRoute(l, { net: "b", from: { x: 0, y: 0 }, to: { x: 16 * P, y: 0 }, ...only });
    assert.ok(b.ok && b.detourNm !== undefined, b.message);
    assert.equal(assistRoute(applyRouteSegments(l, b.segments), { net: "a", from: { x: -30 * P, y: 21 * P }, to: { x: 46 * P, y: 21 * P }, ...only }).ok, false);
    // Routed together, a is drawn first (direct), and b is left open with why.
    const r = routeOpenNets(l, { layers: ["MET2"] });
    assert.deepEqual(r.routed.map((x) => x.net), ["a"]);
    assert.equal(r.routed[0].detourNm, undefined);
    assert.deepEqual(r.failed.map((f) => f.net), ["b"]);
    assert.match(r.failed[0].why, /no way round is within/);
    assert.deepEqual(drcOf(r.layout), []);
  });

  test(`[${pdk.id}] a long route to a gate climbs above the metal the antenna rule flags, except near its ends`, () => {
    const { layout: base } = inverter(pdk);
    const ex = extractLayout(base);
    const m1 = base.shapes.find((s) => s.layer === "MET1" && ex.netOfShape.get(s.id) === "in")!;
    const g = gridNm(base);
    const at = (v: number) => Math.round(v / g) * g;
    const from = { x: at((m1.x1 + m1.x2) / 2), y: at((m1.y1 + m1.y2) / 2) };
    // The input's gate 400 µm from a foundry cell's pin on the same net (the cell protects it):
    // a straight run on the low metals would reach the gate long before that pin joins it.
    const to = { x: from.x + 400_000, y: at(base.bbox.y2 + 20_000) };
    const l: LayoutCell = { ...base, shapes: [...base.shapes, { id: "far", layer: "MET2", x1: to.x - 500, y1: to.y - 500, x2: to.x + 500, y2: to.y + 500, net: "in", role: "pin" }] };
    const r = assistRoute(l, { net: "in", from, to, startLayer: "MET1", endLayer: "MET2" });
    assert.ok(r.ok, r.message);
    const routed = applyRouteSegments(l, r.segments);
    assert.deepEqual(drcOf(routed), [], r.message);
    if (/for the antenna rule at the gate\.$/.test(r.message)) {
      // The low metal is only near the ends: everything long is a metal up.
      const flagged = new Set<LayerName>(["MET1"]);
      for (const s of routed.shapes.filter((q) => q.role === "route" && q.net === "in" && flagged.has(q.layer) && !base.shapes.some((b) => b.id === q.id)))
        assert.ok(Math.max(s.x2 - s.x1, s.y2 - s.y1) <= 4 * r.pitch + 2 * routeWidthOn(l, s.layer), `${s.id} on ${s.layer} is ${s.x2 - s.x1} × ${s.y2 - s.y1}`);
    }
  });

  test(`[${pdk.id}] the assisted router finishes an unrouted inverter: DRC and LVS clean`, () => {
    const { circuit, layout: base } = inverter(pdk, false);
    let l = base;
    const layerAt = (lay: LayoutCell, pt: { x: number; y: number }): LayerName => lay.terminals.find((t) => t.x === pt.x && t.y === pt.y)?.layer ?? "MET2";
    for (let i = 0; i < 10; i++) {
      const rn = computeRatsnest(l);
      if (!rn.length) break;
      const line = rn[0];
      const r = assistRoute(l, { net: line.net, from: line.from, to: line.to, startLayer: layerAt(l, line.from), endLayer: layerAt(l, line.to) });
      assert.ok(r.ok, `${line.net}: ${r.message}`);
      l = applyRouteSegments(l, r.segments);
    }
    assert.equal(computeRatsnest(l).length, 0, "every net connected");
    assert.deepEqual(drcOf(l), []);
    const lvs = runLvs(circuit, l, { pdk });
    assert.ok(lvs.clean, lvs.summary);
  });

  test(`[${pdk.id}] differential pairs, buses, mirrored routes and shields are DRC clean`, () => {
    const { layout: base } = inverter(pdk);
    const lam = base.lambda;
    const p = away(base, 2);
    const centre = [p, { x: p.x + 60 * lam, y: p.y }, { x: p.x + 60 * lam, y: p.y + 50 * lam }, { x: p.x + 120 * lam, y: p.y + 50 * lam }];

    // differential pair: coupled tracks, same vias on both, a balanced length after a left and a right turn
    const dp = routeDiffPair(base, { netA: "inp", netB: "inn", points: centre, layer: "MET2", startLayer: "MET1", endLayer: "MET3" });
    assert.equal(dp.segments.length, 2);
    assert.equal(dp.viasA, dp.viasB, "via parity");
    assert.equal(dp.viasA, 2);
    assert.equal(dp.mismatchNm, 0, "left and right turns balance");
    const w2 = routeWidthOn(base, "MET2");
    assert.ok(dp.pitch - w2 >= base.rules.minSpacing.MET2!, "tracks at least the spacing apart");
    let l = applyRouteSegments(base, dp.segments);
    assert.deepEqual(drcOf(l), [], "diff pair is clean");
    assert.throws(() => routeDiffPair(base, { netA: "a", netB: "a", points: centre, layer: "MET2" }), /two different nets/);

    // bus: four nets on metal 3, ends dropping to metal 2
    const q = { x: p.x, y: p.y + 150 * lam };
    const bus = routeBus(l, { nets: ["d0", "d1", "d2", "d3"], points: [q, { x: q.x + 80 * lam, y: q.y }, { x: q.x + 80 * lam, y: q.y + 60 * lam }], layer: "MET3", startLayer: "MET2" });
    assert.equal(bus.segments.length, 4);
    l = applyRouteSegments(l, bus.segments);
    assert.deepEqual(drcOf(l), [], "bus is clean");

    // symmetric: a route and its mirror image across a vertical axis, on the partner net
    const r0 = { x: p.x, y: p.y + 300 * lam };
    const seg = [{ net: "outp", layer: "MET2" as LayerName, points: [r0, { x: r0.x + 20 * lam, y: r0.y }, { x: r0.x + 20 * lam, y: r0.y + 20 * lam }], startLayer: "MET1" as LayerName }];
    const axis = { axis: "vertical" as const, at: r0.x + 50 * lam };
    const mir = mirrorRouteSegments(seg, axis, { outp: "outn" });
    assert.equal(mir[0].net, "outn");
    assert.deepEqual(mir[0].points.map((pt) => pt.x), seg[0].points.map((pt) => 2 * axis.at - pt.x));
    l = applyRouteSegments(l, [...seg, ...mir]);
    assert.deepEqual(drcOf(l), [], "mirrored routes are clean");

    // shield: side wires at exactly the spacing, cut short beside another net; coaxial plate and ties
    const t0 = { x: p.x, y: p.y + 420 * lam };
    l = addRouteSegment(l, { net: "clk", layer: "MET2", points: [t0, { x: t0.x + 80 * lam, y: t0.y }] });
    l = addRectangle(l, "MET2", { x1: t0.x + 30 * lam, y1: t0.y + 6 * lam, x2: t0.x + 36 * lam, y2: t0.y + 30 * lam }, { net: "victim" }).layout;
    const sh = addShielding(l, { net: "clk", shieldNet: "gnd" });
    assert.ok(sh.rails >= 2, sh.message);
    assert.deepEqual(drcOf(sh.layout), [], "shielded wire is clean");
    const wire = l.shapes.find((s) => s.net === "clk" && s.role === "route")!;
    const rails = sh.layout.shapes.filter((s) => sh.added.includes(s.id) && s.layer === "MET2");
    assert.ok(rails.some((s) => Math.abs(boxGap(s, wire) - base.rules.minSpacing.MET2!) < gridNm(base)), "a rail at the minimum spacing");
    const victim = l.shapes.find((s) => s.net === "victim")!;
    for (const s of rails) assert.ok(boxGap(s, victim) >= base.rules.minSpacing.MET2!, "the rail stops short of the other net");
    const coax = addShielding(l, { net: "clk", shieldNet: "gnd", coaxial: true });
    assert.deepEqual(drcOf(coax.layout), [], "coaxial shield is clean");
    assert.ok(coax.layout.shapes.some((s) => coax.added.includes(s.id) && s.layer === "MET3"), "a plate on the metal above");
    assert.throws(() => addShielding(l, { net: "clk", shieldNet: "clk" }), /cannot shield itself/);
    assert.throws(() => addShielding(l, { net: "nothing", shieldNet: "gnd" }), /no routed wires/);
  });

  test(`[${pdk.id}] symmetry constraints give the axis and the partner nets`, () => {
    const { layout: base } = inverter(pdk);
    const [a, b] = base.devices;
    const c = { id: "s1", kind: "symmetry" as const, axis: "vertical" as const, pairs: [[a.id, b.id]] as [string, string][] };
    const ax = symmetryAxisOf(base, c);
    const mid = ((a.bbox.x1 + a.bbox.x2) / 2 + (b.bbox.x1 + b.bbox.x2) / 2) / 2;
    assert.ok(Math.abs(ax.at - mid) <= gridNm(base), "axis between the pair");
    assert.equal((2 * ax.at) % gridNm(base), 0, "mirrored points land on the grid");
    const withNets = { ...base, layoutConstraints: [{ id: "n1", kind: "net" as const, net: "inp", role: "diff-pair" as const, partnerNet: "inn" }] };
    assert.equal(partnerNetOf(withNets, "inp"), "inn");
    assert.equal(partnerNetOf(withNets, "inn"), "inp");
    const pn = partnerNets(base, c);
    // the inverter's pair share gate and drain nets; their sources (and bodies) differ: vdd and ground
    for (const [k, v] of Object.entries(pn)) assert.equal(pn[v], k, "both ways");
    void LAYER;
  });
}

test("a notch fill is the notch's own box: a wide, short gap does not grow into the next net's wire", () => {
  // A PWM DAC beside its hardened macro: a 20 nm notch between two 1.15 µm-wide ground wires was
  // filled with a 1.15 × 2.16 µm square across the supply's wire 0.3 µm above, shorting it to ground.
  const pdk = loadPdk("sky130");
  const rules = deriveRules(pdk);
  const g = rules.grid ?? 5;
  const base: LayoutCell = { name: "t", pdk: pdk.id, lambda: rules.lambda, shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], refs: [], library: {}, notes: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 }, rules };
  const shapes: LayoutRect[] = [
    { id: "lo", layer: "MET2", x1: 0, y1: 0, x2: 1150, y2: 360, net: "0", role: "route" },
    { id: "hi", layer: "MET2", x1: 0, y1: 380, x2: 1150, y2: 740, net: "0", role: "route" },
    { id: "vdd", layer: "MET2", x1: 0, y1: 1030, x2: 360, y2: 3000, net: "vdd", role: "route" },
  ];
  const l = { ...base, shapes };
  const notch = { rule: "notch", layer: "MET2" as LayerName, bbox: { x1: 0, y1: 360, x2: 1150, y2: 380 }, shapes: ["lo", "hi"], message: "", fix: "", severity: "error" } as unknown as Parameters<typeof sameNetBridges>[2][number];
  const fill = sameNetBridges(l, [], [notch], "0", g);
  assert.equal(fill.length, 1);
  const drawn = applyRouteSegments(l, fill).shapes.filter((s) => !shapes.some((o) => o.id === s.id));
  const minW = rules.minWidth.MET2 ?? 0;
  const grow = Math.ceil(Math.max(0, minW - 20) / 2 / g) * g;
  assert.deepEqual(drawn.map((s) => [s.x1, s.y1, s.x2, s.y2]), [[0, 360 - grow, 1150, 380 + grow]]);
  // A fill that would land on another net's metal is not drawn at all.
  const crowded = { ...base, shapes: [...shapes, { id: "x", layer: "MET2" as LayerName, x1: 1100, y1: 300, x2: 1500, y2: 1000, net: "x", role: "route" as const }] };
  assert.deepEqual(sameNetBridges(crowded, [], [notch], "0", g), []);
  // A square notch is drawn one grid step longer; another net just past the square, where that
  // step lands, refuses the fill too.
  const sq = { ...notch, bbox: { x1: 0, y1: 360, x2: minW, y2: 380 } };
  assert.equal(20 + 2 * grow, minW, "the grown notch is minW square on SKY130's metal 2");
  const next = { ...base, shapes: [...shapes.slice(0, 2), { id: "x", layer: "MET2" as LayerName, x1: minW + g, y1: 0, x2: minW + 400, y2: 740, net: "x", role: "route" as const }] };
  assert.deepEqual(sameNetBridges(next, [], [sq], "0", g), []);
  assert.equal(sameNetBridges({ ...next, shapes: next.shapes.map((s) => (s.id === "x" ? { ...s, x1: minW + 3 * g } : s)) }, [], [sq], "0", g).length, 1);
});

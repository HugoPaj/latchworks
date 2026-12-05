// Unit tests for the layout editing operations (core/layout-edit.ts) on every PDK package:
// rectangles, cut fills, rectilinear polygons, paths, via stacks, stretch, align, distribute
// and array. Everything must land on the grid, keep cuts at their exact size, and stay clean
// in the built-in DRC with the PDK's own rules. No simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { addRouteSegment, bboxOf, computeRatsnest, flipLayoutInstance, generateLayoutFromCell, LAYER, rotateLayoutInstance, routeOpenNets, runDrc, runLvs, type Box, type LayerName, type LayoutCell } from "../core/layout.ts";
import { channelGeometry } from "../core/layout-generate.ts";
import type { Circuit } from "../core/netlist.ts";
import {
  addBodyTaps,
  addPath,
  addPolygon,
  addRectangle,
  addTap,
  alignItems,
  arrayItems,
  decomposeRectilinear,
  defaultArrayPitch,
  distributeItems,
  gridNm,
  itemBox,
  manhattanize,
  nearestEdge,
  placeVia,
  selectionItems,
  shapesInside,
  stretchShapes,
  translateItems,
  type LayoutItem,
} from "../core/layout-edit.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import type { Project } from "../core/model/types.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));

function inverter(pdk: Pdk) {
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  const layout = generateLayoutFromCell(circuit, { pdk }, { name: "inv", route: true });
  return { circuit, layout };
}

/** A spot well clear of the generated cell. */
const away = (l: LayoutCell, k = 1) => ({ x: l.bbox.x2 + 40 * l.lambda * k, y: l.bbox.y2 + 40 * l.lambda });
const onGrid = (l: LayoutCell, ids: string[]) => {
  const g = gridNm(l);
  for (const s of l.shapes.filter((s) => ids.includes(s.id))) for (const v of [s.x1, s.y1, s.x2, s.y2]) assert.equal(v % g, 0, `${s.layer} ${s.id} off the ${g} nm grid`);
};
const drcOf = (l: LayoutCell) => runDrc(l).map((v) => `${v.rule} ${v.layer}: ${v.message}`);
const area = (b: Box) => (b.x2 - b.x1) * (b.y2 - b.y1);

test("polygon decomposition covers exactly the polygon", () => {
  // an L: 0..100 x 0..20 plus 0..20 x 20..100
  const L = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 20 }, { x: 20, y: 20 }, { x: 20, y: 100 }, { x: 0, y: 100 }];
  const boxes = decomposeRectilinear(L);
  assert.ok(boxes.some((b) => b.x1 === 0 && b.x2 === 100 && b.y1 === 0 && b.y2 === 20), "full-width bottom strip");
  assert.ok(boxes.some((b) => b.x1 === 0 && b.x2 === 20 && b.y1 === 0 && b.y2 === 100), "full-height left strip");
  // every box lies inside the L, and every point of the L is in a box
  const inL = (x: number, y: number) => (x >= 0 && x <= 100 && y >= 0 && y <= 20) || (x >= 0 && x <= 20 && y >= 0 && y <= 100);
  for (const b of boxes) assert.ok(inL(b.x1, b.y1) && inL(b.x2, b.y2) && inL(b.x1, b.y2) && inL(b.x2, b.y1));
  for (let x = 1; x < 100; x += 7) for (let y = 1; y < 100; y += 7) if (inL(x, y)) assert.ok(boxes.some((b) => x >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2), `${x},${y} covered`);
  // a diagonal click becomes an L; a U shape has a hole that stays empty
  assert.deepEqual(manhattanize([{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }]), [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }]);
  const U = decomposeRectilinear([{ x: 0, y: 0 }, { x: 60, y: 0 }, { x: 60, y: 60 }, { x: 40, y: 60 }, { x: 40, y: 20 }, { x: 20, y: 20 }, { x: 20, y: 60 }, { x: 0, y: 60 }]);
  assert.ok(!U.some((b) => b.x1 < 30 && b.x2 > 30 && b.y2 > 30), "the notch of the U stays empty");
  assert.equal(decomposeRectilinear([{ x: 0, y: 0 }, { x: 10, y: 0 }]).length, 0);
});

test("nearest edge picks the edge under the cursor", () => {
  const b = { x1: 0, y1: 0, x2: 100, y2: 50 };
  assert.equal(nearestEdge(b, { x: 99, y: 25 }, 5), "right");
  assert.equal(nearestEdge(b, { x: 50, y: 52 }, 5), "top");
  assert.equal(nearestEdge(b, { x: 50, y: 25 }, 5), null);
});

for (const pdk of PDKS) {
  test(`${pdk.id}: drawing, vias, stretch, align, distribute and array stay on grid and DRC clean`, () => {
    const { circuit, layout: base } = inverter(pdk);
    assert.equal(base.rules.source, "pdk");
    assert.deepEqual(drcOf(base), [], "generated inverter is clean");
    const lam = base.lambda;
    const g = gridNm(base);

    // a metal rectangle, off grid on purpose
    const p = away(base);
    let r = addRectangle(base, "MET2", { x1: p.x + 3, y1: p.y + 1, x2: p.x + 30 * lam + 2, y2: p.y + 30 * lam - 1 });
    onGrid(r.layout, r.added);
    assert.deepEqual(drcOf(r.layout), []);

    // a rectangle on a cut layer becomes exact-size cuts at the cut spacing
    for (const cut of ["VIA1", "VIA2"] as LayerName[]) {
      const exact = base.rules.cutSize![cut]!;
      const q = away(base, 2);
      const c = addRectangle(base, cut, { x1: q.x, y1: q.y, x2: q.x + 4 * exact + 3 * (base.rules.minSpacing[cut] ?? exact), y2: q.y + exact });
      const cuts = c.layout.shapes.filter((s) => c.added.includes(s.id));
      assert.ok(cuts.length >= 3, `${cut}: several cuts`);
      for (const s of cuts) assert.equal(s.x2 - s.x1, exact), assert.equal(s.y2 - s.y1, exact);
      assert.ok(!drcOf(c.layout).some((v) => v.startsWith(`spacing ${cut}`) || v.startsWith(`width ${cut}`)), `${cut}: cuts are spaced and sized`);
    }

    // an L-shaped polygon on metal 3 whose arms are at the minimum width
    const w3 = Math.ceil((base.rules.minWidth.MET3 ?? 3 * lam) / g) * g;
    const q = away(base, 3);
    const Lpts = [{ x: q.x, y: q.y }, { x: q.x + 60 * lam, y: q.y }, { x: q.x + 60 * lam, y: q.y + w3 }, { x: q.x + w3, y: q.y + w3 }, { x: q.x + w3, y: q.y + 60 * lam }, { x: q.x, y: q.y + 60 * lam }];
    r = addPolygon(base, "MET3", Lpts);
    onGrid(r.layout, r.added);
    assert.ok(r.added.length >= 2);
    assert.deepEqual(drcOf(r.layout), [], "L polygon at min width is clean");
    assert.throws(() => addPolygon(base, "VIA1", Lpts), /fixed size/);

    // a path with a bend at the default width on metal 1 and metal 2
    for (const layer of ["MET1", "MET2"] as LayerName[]) {
      const s = away(base, 4);
      r = addPath(base, layer, [s, { x: s.x + 40 * lam, y: s.y }, { x: s.x + 40 * lam, y: s.y + 40 * lam }]);
      onGrid(r.layout, r.added);
      assert.equal(r.added.length, 2);
      assert.deepEqual(drcOf(r.layout), [], `${layer} path is clean`);
    }
    assert.throws(() => addPath(base, "MET1", [p, p]), /two different points/);

    // a via stack between any two of poly, metal 1, metal 2 and metal 3
    const stack: LayerName[] = ["POLY", "MET1", "MET2", "MET3"];
    for (let i = 0; i < stack.length; i++)
      for (let j = i + 1; j < stack.length; j++) {
        const v = placeVia(base, { x: away(base, 5).x + 1, y: away(base).y + 2 }, stack[i], stack[j], { net: "vx" });
        onGrid(v.layout, v.added);
        const cuts = v.layout.shapes.filter((s) => v.added.includes(s.id) && LAYER[s.layer].kind === "cut");
        assert.equal(cuts.length, j - i, `${stack[i]}-${stack[j]}: one cut per level`);
        for (const c of cuts) assert.equal(c.x2 - c.x1, base.rules.cutSize![c.layer], `${c.layer} exact size`);
        assert.deepEqual(drcOf(v.layout), [], `${stack[i]} to ${stack[j]} via is clean`);
      }
    assert.throws(() => placeVia(base, p, "MET1", "MET1"), /not joined/);

    // array: a metal 1 to metal 2 via, 2 rows x 3 columns at the default pitch, stays clean
    const v = placeVia(base, away(base, 6), "MET1", "MET2");
    const items = selectionItems(v.layout, v.added);
    assert.equal(items.length, v.added.length, "drawn shapes are their own items");
    const pitch = defaultArrayPitch(v.layout, items);
    const arr = arrayItems(v.layout, items, 2, 3, pitch.x, pitch.y);
    assert.equal(arr.added.length, v.added.length * 5);
    onGrid(arr.layout, arr.added);
    assert.deepEqual(drcOf(arr.layout), [], "via array is clean");
    assert.throws(() => arrayItems(v.layout, items, 1, 1, pitch.x, pitch.y), /two copies/);
    // an instance in the selection is not copied, and the caller is told
    const withInst = arrayItems(v.layout, [...items, { kind: "instance", id: base.devices[0].id }], 1, 2, pitch.x, pitch.y);
    assert.deepEqual(withInst.skippedInstances, [base.devices[0].id]);

    // stretch: a drawn rectangle's right edge moves on the grid; cuts keep their size
    const rect = addRectangle(base, "MET2", { x1: p.x, y1: p.y, x2: p.x + 20 * lam, y2: p.y + 20 * lam });
    const st = stretchShapes(rect.layout, rect.added, "right", 10 * lam + 2);
    const after = st.layout.shapes.find((s) => s.id === rect.added[0])!;
    assert.equal(after.x2, p.x + 20 * lam + Math.round((10 * lam + 2) / g) * g);
    onGrid(st.layout, rect.added);
    const cutId = v.layout.shapes.find((s) => v.added.includes(s.id) && LAYER[s.layer].kind === "cut")!.id;
    assert.deepEqual(stretchShapes(v.layout, [cutId], "top", 50).skipped, [cutId]);

    // align and distribute: drawn rectangles line up, gaps become equal, all on grid
    let d = base;
    const made: string[] = [];
    for (const [k, dy] of [[0, 0], [1, 7 * lam], [3, 3 * lam]] as [number, number][]) {
      const x = p.x + k * 30 * lam + (k === 3 ? 5 * lam : 0);
      const rr = addRectangle(d, "MET2", { x1: x, y1: p.y + dy, x2: x + 15 * lam, y2: p.y + dy + 15 * lam });
      d = rr.layout;
      made.push(...rr.added);
    }
    const its: LayoutItem[] = made.map((id) => ({ kind: "shape", id }));
    const al = alignItems(d, its, "bottom");
    assert.equal(new Set(al.shapes.filter((s) => made.includes(s.id)).map((s) => s.y1)).size, 1, "bottoms aligned");
    const di = distributeItems(al, its, "x");
    const xs = di.shapes.filter((s) => made.includes(s.id)).sort((a, b) => a.x1 - b.x1);
    assert.ok(Math.abs((xs[1].x1 - xs[0].x2) - (xs[2].x1 - xs[1].x2)) <= g, "equal gaps");
    onGrid(di, made);
    assert.throws(() => distributeItems(d, its.slice(0, 2), "x"), /at least three/);
    assert.throws(() => alignItems(d, its.slice(0, 1), "left"), /at least two/);

    // instances: area-selecting a device selects the device; aligning two devices moves whole devices
    const [m1, m2] = base.devices;
    const sel = selectionItems(base, shapesInside(base, m1.bbox));
    assert.deepEqual(sel, [{ kind: "instance", id: m1.id }]);
    const both = selectionItems(base, [], [m1.id, m2.id]);
    const left = alignItems(base, both, "left");
    const b1 = itemBox(left, both[0])!, b2 = itemBox(left, both[1])!;
    assert.equal(b1.x1, b2.x1, "devices left-aligned");
    // moving every item together keeps the layout identical apart from position: LVS still matches
    const moved = translateItems(base, [...both, ...selectionItems(base, base.shapes.filter((s) => s.role === "route" || s.role === "via").map((s) => s.id))], 7 * lam + 1, -3 * lam);
    assert.ok(runLvs(circuit, moved, { pdk }).clean, "translated cell still matches the schematic");
    assert.equal(area(moved.bbox), area(base.bbox));
  });
}

// A transistor with a terminal on its rail (and its body tie there too) is wired to its tie by
// the router. Turning or mirroring it in place must take that wiring along: before, the tie's
// wire stayed behind, cut the rail in two (LVS) and left a notch or a short (DRC).
for (const pdk of PDKS) {
  test(`[${pdk.id}] a transistor with a pin on its rail turns and mirrors in place with its tie`, () => {
    const cases: string[] = [];
    for (const kind of ["nmos", "pmos"] as const) {
      const dev = pdk.devices.find((d) => d.id === pdk.defaultDevices[kind])!;
      const pin = (role: string) => dev.pins.find((p) => p.role === role)!.name;
      const rail = kind === "nmos" ? "0" : "vdd";
      for (const tied of ["source", "drain", "gate"]) {
        const conn: Record<string, string> = { [pin("drain")]: "d", [pin("gate")]: "g", [pin("source")]: "s", [pin("bulk")]: rail };
        conn[pin(tied)] = rail;
        const circuit = { format: "latchworks.circuit/0", name: "m", ground: "0", globals: ["vdd"], instances: [{ id: "M1", device: dev.id, conn, params: { w: 2 } }], analyses: [] } as unknown as Circuit;
        const base = generateLayoutFromCell(circuit, { pdk });
        assert.deepEqual(runDrc(base), [], `${kind}, ${tied} on ${rail}: as generated`);
        assert.ok(runLvs(circuit, base, { pdk }).clean, `${kind}, ${tied} on ${rail}: as generated`);
        assert.ok(base.shapes.some((s) => s.role === "route" && s.net === rail), "the tie is wired by the router");
        const edits: [string, LayoutCell][] = [
          ["turned once", rotateLayoutInstance(base, "M1", { turns: 1 })],
          ["turned twice", rotateLayoutInstance(base, "M1", { turns: 2 })],
          ["turned three times", rotateLayoutInstance(base, "M1", { turns: 3 })],
          ["mirrored left-right", flipLayoutInstance(base, "M1", "x")],
          ["mirrored top-bottom", flipLayoutInstance(base, "M1", "y")],
        ];
        for (const [what, l] of edits) {
          const where = `${kind}, ${tied} on ${rail}, ${what}`;
          assert.deepEqual(runDrc(l).map((v) => v.message), [], where);
          const lvs = runLvs(circuit, l, { pdk });
          assert.ok(lvs.clean, `${where}: ${lvs.summary}`);
          cases.push(where);
        }
      }
    }
    assert.equal(cases.length, 30);
  });

  test(`[${pdk.id}] channel base leaves full MET3 spacing above device terminals during interactive routing`, () => {
    const { layout: base } = inverter(pdk);
    const ch = channelGeometry(base.rules);
    assert.ok(ch.base >= ch.trackW / 2 + (base.rules.minSpacing.MET3 ?? 0), `base ${ch.base} < trackW/2 + minSpacing.MET3`);
    const t = base.terminals[0]!;
    const g = gridNm(base);
    for (const dx of [0, g, -g]) {
      const routed = addRouteSegment(base, {
        points: [{ x: t.x, y: t.y }, { x: t.x + dx, y: t.y - 25 * base.lambda }],
        layer: "MET3",
        startLayer: t.layer,
        net: t.net,
        gridUm: base.gridUm,
      });
      assert.deepEqual(drcOf(routed), [], `dx=${dx}`);
    }
  });
}

for (const pdk of PDKS) {
  test(`${pdk.id}: Generate without body ties draws the transistors bare, and says what is left to draw`, () => {
    const { circuit } = inverter(pdk);
    const bare = generateLayoutFromCell(circuit, { pdk }, { name: "inv", bodyTies: false });
    assert.equal(bare.shapes.filter((s) => s.role === "tap").length, 0, "no tap is drawn");
    assert.ok(bare.notes.some((n) => n.startsWith("Body ties are off")), "a note says the taps are left to draw");
    // Nothing breaks but what the missing taps break: the tap distance, and the bulks left open.
    assert.deepEqual([...new Set(runDrc(bare).map((v) => v.rule))], ["tap-distance"]);
    const lvs = runLvs(circuit, bare, { pdk });
    assert.equal(lvs.matchedDevices.length, 2, lvs.summary);
    assert.ok(!lvs.clean, "the open bulks fail LVS");
    // Unrouted too: the transistors alone, for placing and routing by hand.
    const loose = generateLayoutFromCell(circuit, { pdk }, { name: "inv", bodyTies: false, route: false });
    assert.equal(loose.shapes.filter((s) => s.role === "tap" || s.layer === "MET3").length, 0);
    // Guard rings, when asked, still bias the body: the cell is clean.
    const ringed = generateLayoutFromCell(circuit, { pdk }, { name: "inv", bodyTies: false, guardRings: true });
    assert.deepEqual(drcOf(ringed), []);
    assert.ok(runLvs(circuit, ringed, { pdk }).clean);
    assert.ok(!ringed.notes.some((n) => n.startsWith("Body ties are off")));
  });
}

// Tap tools: a hand-placed tap (or a row) on any PDK, a well tap that brings its own N-well, and
// Add body taps on a transistors-only layout, which the open-net router then wires clean.
for (const pdk of PDKS) {
  test(`${pdk.id}: taps by hand and Add body taps tie a bare layout's bodies, DRC- and LVS-clean once routed`, () => {
    const { circuit } = inverter(pdk);
    const bare = generateLayoutFromCell(circuit, { pdk }, { name: "inv", bodyTies: false });
    const lam = bare.lambda;
    const spot = away(bare);
    const otherRules = (l: LayoutCell) => drcOf(l).filter((m) => !m.startsWith("tap-distance"));

    // One substrate tap, out in the open: the kind and net follow from where it is.
    const one = addTap(bare, { at: { x: spot.x + 1, y: spot.y + 2 } });
    assert.equal(one.kind, "substrate");
    assert.equal(one.net, "0", "the NMOS bulk");
    assert.ok(!one.wellAdded);
    onGrid(one.layout, one.added);
    assert.deepEqual(otherRules(one.layout), []);
    assert.ok(computeRatsnest(one.layout).some((r) => r.net === "0" && (r.to.x === spot.x || r.from.x === spot.x)), "the ratsnest joins the tap to its net");

    // A row: contacts along it, horizontal and vertical.
    const row = addTap(bare, { at: spot, to: { x: spot.x + 60 * lam, y: spot.y + 3 * lam } });
    assert.ok(row.layout.shapes.filter((s) => row.added.includes(s.id) && s.layer === "CONT").length >= 5);
    const rb = bboxOf(row.layout.shapes.filter((s) => row.added.includes(s.id) && s.layer === "DIFF"));
    assert.ok(rb.x2 - rb.x1 > rb.y2 - rb.y1, "a horizontal row");
    assert.deepEqual(otherRules(row.layout), []);
    const col = addTap(bare, { at: spot, to: { x: spot.x, y: spot.y - 60 * lam } });
    const cb = bboxOf(col.layout.shapes.filter((s) => col.added.includes(s.id) && s.layer === "DIFF"));
    assert.ok(cb.y2 - cb.y1 > cb.x2 - cb.x1, "a vertical row");
    assert.deepEqual(otherRules(col.layout), []);

    // A well tap outside every well brings its own, on the PMOS bulk.
    const wt = addTap(bare, { at: spot, kind: "well" });
    assert.equal(wt.kind, "well");
    assert.equal(wt.net, "vdd");
    assert.ok(wt.wellAdded);
    assert.ok(wt.layout.shapes.some((s) => wt.added.includes(s.id) && s.layer === "NWELL"));
    assert.deepEqual(otherRules(wt.layout), []);

    // Errors say what to do.
    const well = bare.shapes.find((s) => s.layer === "NWELL")!;
    assert.throws(() => addTap(bare, { at: { x: (well.x1 + well.x2) / 2, y: (well.y1 + well.y2) / 2 }, kind: "substrate" }), /outside every N-well.*Place it outside the well/);
    const dev = bare.shapes.find((s) => s.layer === "DIFF" && s.device === "M2")!;
    assert.throws(() => addTap(bare, { at: { x: (dev.x1 + dev.x2) / 2, y: (dev.y1 + dev.y2) / 2 } }), /would land on .*Place it in a free spot/);
    const noDevices = { ...bare, devices: [] };
    assert.throws(() => addTap(noDevices, { at: spot }), /Give the tap a net/);

    // Add body taps, then route the open nets: clean.
    const tapped = addBodyTaps(bare);
    assert.deepEqual(tapped.skipped, []);
    assert.deepEqual(tapped.placed.map((p) => [p.device, p.kind, p.net]).sort(), [["M1", "well", "vdd"], ["M2", "substrate", "0"]]);
    assert.deepEqual(drcOf(tapped.layout), [], "no tap-distance left and nothing new");
    assert.ok(!runLvs(circuit, tapped.layout, { pdk }).clean, "unwired, the bulks are still open");
    const routed = routeOpenNets(tapped.layout);
    assert.deepEqual(routed.failed, []);
    assert.deepEqual(drcOf(routed.layout), []);
    const lvs = runLvs(circuit, routed.layout, { pdk });
    assert.ok(lvs.clean, lvs.summary);
    // Nothing left to do on a second run.
    const again = addBodyTaps(routed.layout);
    assert.equal(again.placed.length, 0);
    assert.equal(again.layout, routed.layout);
  });
}

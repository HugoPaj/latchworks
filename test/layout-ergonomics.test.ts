// Unit tests for the layout editor's ergonomics on every PDK package: copy, paste and duplicate,
// merge and chop, pins and labels, Mark Net (connectivity through vias and placed cells, with
// opens and shorts), and the edit-in-place view of a placed cell's surroundings. Pure core
// functions (core/layout-edit.ts, core/layout-extract.ts, core/layout-hierarchy.ts). No
// simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { generateLayoutFromCell, markNet, refPoint, runDrc, runLvs, type Box, type LayoutCell, type RefRotation } from "../core/layout.ts";
import { unionArea } from "../core/layout-spatial.ts";
import {
  addLabel,
  addPin,
  addRectangle,
  chopShapes,
  copyShapes,
  defaultDuplicateOffset,
  deleteLabel,
  deletePin,
  duplicateItems,
  gridNm,
  mergeShapes,
  pasteShapes,
  pinOrLabelAt,
  unionRects,
  updateLabel,
  updatePin,
} from "../core/layout-edit.ts";
import { placeSubcell, placementContext, refInversePoint } from "../core/layout-hierarchy.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import type { Project } from "../core/model/types.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));

function inverter(pdk: Pdk, name = "inv") {
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  return { circuit, layout: generateLayoutFromCell(circuit, { pdk }, { name, route: true }) };
}

const drcOf = (l: LayoutCell) => runDrc(l).map((v) => `${v.rule} ${v.layer}: ${v.message}`);
const away = (l: LayoutCell, k = 1) => {
  const g = gridNm(l);
  return { x: Math.round((l.bbox.x2 + 40 * l.lambda * k) / g) * g, y: Math.round((l.bbox.y2 + 40 * l.lambda) / g) * g };
};
const disjoint = (bs: Box[]) => bs.every((a, i) => bs.every((b, j) => i === j || a.x2 <= b.x1 || b.x2 <= a.x1 || a.y2 <= b.y1 || b.y2 <= a.y1));

test("union of rectangles: disjoint pieces covering exactly the union", () => {
  const rects = [{ x1: 0, y1: 0, x2: 100, y2: 20 }, { x1: 80, y1: 0, x2: 100, y2: 100 }, { x1: 50, y1: 10, x2: 90, y2: 30 }];
  const out = unionRects(rects);
  assert.ok(disjoint(out), "no overlaps");
  assert.equal(unionArea(out), unionArea(rects));
  assert.deepEqual(unionRects([{ x1: 0, y1: 0, x2: 10, y2: 10 }, { x1: 10, y1: 0, x2: 20, y2: 10 }]), [{ x1: 0, y1: 0, x2: 20, y2: 10 }], "touching boxes become one");
});

test("the inverse placement undoes every rotation and mirror", () => {
  for (const rot of [0, 90, 180, 270] as RefRotation[])
    for (const mirror of [false, true]) {
      const ref = { x: 1230, y: -470, rot, mirror };
      for (const [x, y] of [[0, 0], [15, 40], [-300, 25]]) {
        const p = refPoint(ref, x, y);
        assert.deepEqual(refInversePoint(ref, p.x, p.y), { x, y }, `rot ${rot}${mirror ? " mirrored" : ""}`);
      }
    }
});

for (const pdk of PDKS) {
  test(`[${pdk.id}] copy, paste and duplicate stay on the grid and DRC clean`, () => {
    const { layout: base } = inverter(pdk);
    const lam = base.lambda;
    const p = away(base);
    const r = addRectangle(base, "MET2", { x1: p.x, y1: p.y, x2: p.x + 20 * lam, y2: p.y + 6 * lam }, { net: "n1" });
    const l0 = { ...r.layout, labels: [...r.layout.labels, { text: "n1", layer: "MET2" as const, x: p.x + 2 * lam, y: p.y + 2 * lam }] };
    const clip = copyShapes(l0, r.added);
    assert.equal(clip.shapes.length, 1);
    assert.equal(clip.labels.length, 1, "the label on the shape is copied with it");
    const pasted = pasteShapes(l0, clip, { x: p.x + 3, y: p.y + 40 * lam + 1 });
    assert.equal(pasted.added.length, 1);
    const s = pasted.layout.shapes.find((x) => x.id === pasted.added[0])!;
    assert.equal(s.x1 % gridNm(base), 0);
    assert.equal(s.net, "n1");
    assert.equal(pasted.layout.labels.length, l0.labels.length + 1);
    assert.deepEqual(drcOf(pasted.layout), []);
    const off = defaultDuplicateOffset(l0, r.added);
    assert.ok(off.dx >= 20 * lam + base.rules.minSpacing.MET2!);
    const dup = duplicateItems(l0, r.added, off.dx, off.dy);
    assert.equal(dup.added.length, 1);
    assert.deepEqual(drcOf(dup.layout), [], "duplicate is spaced legally");
    // a device's own shapes are not copied
    const devShape = base.shapes.find((x) => x.device)!;
    assert.throws(() => copyShapes(base, [devShape.id]), /drawn shapes/);
    assert.throws(() => pasteShapes({ ...base, pdk: "other" }, clip, p), /same PDK/);
  });

  test(`[${pdk.id}] merge and chop`, () => {
    const { layout: base } = inverter(pdk);
    const lam = base.lambda;
    const g = gridNm(base);
    const p = away(base, 2);
    let l = base;
    const ids: string[] = [];
    for (const b of [{ x1: p.x, y1: p.y, x2: p.x + 30 * lam, y2: p.y + 6 * lam }, { x1: p.x + 24 * lam, y1: p.y, x2: p.x + 30 * lam, y2: p.y + 30 * lam }, { x1: p.x + 10 * lam, y1: p.y + 3 * lam, x2: p.x + 26 * lam, y2: p.y + 9 * lam }]) {
      const r = addRectangle(l, "MET2", b, { net: "m" });
      l = r.layout;
      ids.push(...r.added);
    }
    const before = unionArea(l.shapes.filter((s) => ids.includes(s.id)));
    const m = mergeShapes(l, ids);
    assert.equal(m.merged, 3);
    const out = m.layout.shapes.filter((s) => m.added.includes(s.id));
    assert.ok(disjoint(out), "merged pieces do not overlap");
    assert.equal(unionArea(out), before, "same area as the union");
    for (const s of out) assert.equal(s.net, "m"), assert.equal(s.x1 % g, 0);
    assert.ok(!m.layout.shapes.some((s) => ids.includes(s.id)), "the originals are gone");
    assert.deepEqual(drcOf(m.layout), []);
    // different nets are not merged
    const other = addRectangle(l, "MET2", { x1: p.x + 28 * lam, y1: p.y + 28 * lam, x2: p.x + 40 * lam, y2: p.y + 34 * lam }, { net: "q" });
    assert.throws(() => mergeShapes(other.layout, [...ids, ...other.added]), /short/);
    assert.throws(() => mergeShapes(l, ids.slice(0, 1)), /at least two/);

    // chop: a box through the middle of a wire leaves two pieces either side
    const w = addRectangle(base, "MET1", { x1: p.x, y1: p.y + 60 * lam, x2: p.x + 60 * lam, y2: p.y + 66 * lam }, { net: "c" });
    const ch = chopShapes(w.layout, w.added, { x1: p.x + 20 * lam, y1: p.y + 50 * lam, x2: p.x + 30 * lam, y2: p.y + 80 * lam });
    assert.equal(ch.chopped, 1);
    assert.equal(ch.added.length, 2);
    const pieces = ch.layout.shapes.filter((s) => ch.added.includes(s.id)).sort((a, b) => a.x1 - b.x1);
    assert.equal(pieces[0].x2, p.x + 20 * lam);
    assert.equal(pieces[1].x1, p.x + 30 * lam);
    assert.deepEqual(drcOf(ch.layout), []);
    assert.throws(() => chopShapes(w.layout, w.added, { x1: p.x - 100 * lam, y1: p.y, x2: p.x - 90 * lam, y2: p.y + 10 * lam }), /crosses none/);
  });

  test(`[${pdk.id}] pins and labels: add, edit, delete`, () => {
    const { circuit, layout: base } = inverter(pdk);
    const lam = base.lambda;
    const p = away(base, 3);
    const r = addRectangle(base, "MET2", { x1: p.x, y1: p.y, x2: p.x + 10 * lam, y2: p.y + 10 * lam });
    let l = addPin(r.layout, { name: "en", layer: "MET2", x1: p.x + 1, y1: p.y + 1, x2: p.x + 5 * lam, y2: p.y + 5 * lam });
    const i = l.pins.findIndex((q) => q.name === "en");
    assert.ok(i >= 0);
    assert.equal(l.pins[i].net, "en");
    assert.equal(l.pins[i].x1 % gridNm(base), 0, "on the grid");
    assert.ok(l.ports.includes("en"), "a new pin adds its port");
    l = updatePin(l, i, { name: "enable" });
    assert.equal(l.pins[i].name, "enable");
    assert.equal(l.pins[i].net, "enable", "the net follows the name when it was the name");
    assert.ok(l.ports.includes("enable") && !l.ports.includes("en"));
    assert.deepEqual(pinOrLabelAt(l, { x: p.x + 2 * lam, y: p.y + 2 * lam }, lam), { kind: "pin", index: i });
    l = deletePin(l, i);
    assert.ok(!l.pins.some((q) => q.name === "enable") && !l.ports.includes("enable"));
    assert.throws(() => addPin(l, { name: "1bad", layer: "MET2", x1: p.x, y1: p.y, x2: p.x + 100, y2: p.y + 100 }), /not a pin name/);
    // Ground's pin is called 0, as the schematic and the generator call it.
    const g = addPin(l, { name: "0", layer: "MET2", x1: p.x, y1: p.y, x2: p.x + 5 * lam, y2: p.y + 5 * lam });
    assert.equal(g.pins.length, l.pins.length + 1);
    assert.deepEqual([g.pins.at(-1)!.name, g.pins.at(-1)!.net], ["0", "0"]);
    assert.ok(g.ports.includes("0"));
    assert.throws(() => addPin(l, { name: "00", layer: "MET2", x1: p.x, y1: p.y, x2: p.x + 100, y2: p.y + 100 }), /not a pin name/);
    assert.throws(() => addPin(l, { name: "ok", layer: "NIMP", x1: p.x, y1: p.y, x2: p.x + 100, y2: p.y + 100 }), /conducting layer/);
    // labels
    const n = l.labels.length;
    l = addLabel(l, { text: "tap", layer: "MET2", x: p.x + 3 * lam + 2, y: p.y + 3 * lam });
    assert.equal(l.labels.length, n + 1);
    assert.equal(l.labels[n].x % gridNm(base), 0);
    l = updateLabel(l, n, { text: "tap2" });
    assert.equal(l.labels[n].text, "tap2");
    assert.equal(markNet(l, "tap2")?.pieces.some((q) => q.shape === r.added[0]), true, "the label names the shape under it");
    l = deleteLabel(l, n);
    assert.equal(l.labels.length, n);
    assert.throws(() => addLabel(l, { text: "has space", layer: "MET2", x: p.x, y: p.y }), /no spaces/);
    assert.throws(() => updateLabel(l, 999, { text: "x" }), /no longer/);
    // the generated cell's own pins are untouched by all this: LVS still matches
    assert.ok(runLvs(circuit, l, { pdk }).clean);
  });

  test(`[${pdk.id}] Mark Net traces through vias and placed cells, and shows opens and shorts`, () => {
    const { layout: base } = inverter(pdk);
    const out = markNet(base, "out")!;
    assert.equal(out.net, "out");
    assert.equal(out.open, false);
    assert.deepEqual(out.shortedWith, []);
    for (const layer of ["MET1", "MET2", "MET3"]) assert.ok(out.layers.includes(layer as never), `out runs on ${layer}`);
    assert.ok(out.pieces.some((q) => q.layer === "VIA1") && out.pieces.some((q) => q.layer === "VIA2"), "through the vias");
    // by point: the topmost conductor there
    const wire = base.shapes.find((s) => s.net === "out" && s.role === "route" && s.layer === "MET3")!;
    const at = markNet(base, { x: (wire.x1 + wire.x2) / 2, y: (wire.y1 + wire.y2) / 2 })!;
    assert.equal(at.net, "out");
    assert.equal(markNet(base, { x: base.bbox.x2 + 1e6, y: 0 }), null);

    // open: chop the metal 3 route through its middle
    const horiz = wire.x2 - wire.x1 > wire.y2 - wire.y1;
    const mid = horiz ? (wire.x1 + wire.x2) / 2 : (wire.y1 + wire.y2) / 2;
    const span = 4 * base.lambda;
    const box = horiz ? { x1: mid - span, y1: wire.y1 - span, x2: mid + span, y2: wire.y2 + span } : { x1: wire.x1 - span, y1: mid - span, x2: wire.x2 + span, y2: mid + span };
    const cut = chopShapes(base, [wire.id], box).layout;
    const open = markNet(cut, "out")!;
    assert.equal(open.open, true, "two islands of out");
    assert.equal(open.islands.length, 2);
    assert.ok(open.pieces.some((q) => q.island === 1));

    // short: a metal 2 bridge from the in label to the out label
    const li = base.labels.find((t) => t.text === "in")!, lo = base.labels.find((t) => t.text === "out")!;
    const w = base.rules.minWidth.MET2! * 2;
    const bridge = addRectangle(base, "MET2", { x1: Math.min(li.x, lo.x) - w, y1: li.y - w / 2, x2: Math.max(li.x, lo.x) + w, y2: li.y + w / 2 });
    const bridged = li.y === lo.y ? bridge.layout : addRectangle(bridge.layout, "MET2", { x1: lo.x - w / 2, y1: Math.min(li.y, lo.y) - w / 2, x2: lo.x + w / 2, y2: Math.max(li.y, lo.y) + w / 2 }).layout;
    const shorted = markNet(bridged, "out")!;
    assert.ok(shorted.shortedWith.includes("in") || markNet(bridged, "in")!.shortedWith.includes("out"), "in and out are shorted");

    // hierarchy: an inverter placed in a parent; its pieces are found through the placement
    const child = inverter(pdk, "invc").layout;
    const parent = placeSubcell(base, child, { x: base.bbox.x2 + 20 * base.lambda, y: base.bbox.y1 }).layout;
    const ref = parent.refs![0];
    const cw = child.shapes.find((s) => s.net === "out" && s.role === "route" && s.layer === "MET3")!;
    const pt = refPoint(ref, (cw.x1 + cw.x2) / 2, (cw.y1 + cw.y2) / 2);
    const inChild = markNet(parent, pt)!;
    assert.ok(inChild.pieces.some((q) => q.shape.startsWith(`${ref.id}/`)), "pieces inside the placed cell");
    assert.ok(inChild.pieces.some((q) => q.layer === "VIA1"), "and its vias");

    // edit in place: the parent's surroundings, seen from inside the placement
    const ctx = placementContext(parent, ref.id)!;
    assert.ok(ctx.shapes.length >= base.shapes.length - 1, "the parent's own shapes are shown");
    assert.ok(!ctx.shapes.some((s) => s.id.startsWith(`${ref.id}/`)), "not the placement's own");
    const own = base.shapes.find((s) => s.layer === "MET1")!;
    const seen = ctx.shapes.find((s) => s.id === own.id)!;
    const back = refInversePoint(ref, own.x1, own.y1);
    assert.equal(Math.min(seen.x1, seen.x2), Math.min(back.x, refInversePoint(ref, own.x2, own.y2).x));
    assert.equal(placementContext(parent, "nope"), null);
  });
}

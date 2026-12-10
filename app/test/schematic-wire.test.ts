// Drawing a wire: the draft, Backspace, the bend, snapping, finishing in one step, press-drag-
// release and the warning when two named nets would be joined.
//   node --test test/schematic-wire.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import { snap } from "../../core/model/types.ts";
import { addWires } from "../../core/model/edit.ts";
import {
  addWaypoint,
  draftHead,
  draftSegments,
  endWire,
  finalSegments,
  flipElbow,
  netAtPoint,
  netShort,
  onSegment,
  popWaypoint,
  pressReleaseCommits,
  previewSegments,
  resolveWireSnap,
  route,
  shortPill,
  startDraft,
  wireClick,
} from "../src/canvas/schematic-wire.ts";
import { pillText } from "../src/canvas/schematic-hover.ts";

test("route: a straight leg, an L either way, nothing for no move", () => {
  assert.deepEqual(route(0, 0, 50, 0, false), [{ x1: 0, y1: 0, x2: 50, y2: 0 }]);
  assert.deepEqual(route(0, 0, 50, 30, false), [
    { x1: 0, y1: 0, x2: 50, y2: 0 },
    { x1: 50, y1: 0, x2: 50, y2: 30 },
  ]);
  assert.deepEqual(route(0, 0, 50, 30, true), [
    { x1: 0, y1: 0, x2: 0, y2: 30 },
    { x1: 0, y1: 30, x2: 50, y2: 30 },
  ]);
  assert.deepEqual(route(10, 10, 10, 10, true), []);
});

test("corners are kept in the draft; the bend alternates after an L and not after a straight leg", () => {
  let d = startDraft({ x: 0, y: 0 }, false);
  assert.deepEqual(draftHead(d), { x: 0, y: 0 });
  d = addWaypoint(d, { x: 50, y: 30 });
  assert.equal(d.steps.length, 1);
  assert.equal(draftSegments(d).length, 2);
  assert.equal(d.vertFirst, true);
  d = addWaypoint(d, { x: 100, y: 30 });
  assert.equal(d.vertFirst, true);
  assert.deepEqual(draftHead(d), { x: 100, y: 30 });
  assert.equal(draftSegments(d).length, 3);
  // A click on the last point adds nothing.
  assert.equal(addWaypoint(d, { x: 100, y: 30 }), d);
});

test("the rubber band runs from the last corner with the current bend", () => {
  const d = addWaypoint(startDraft({ x: 0, y: 0 }, false), { x: 40, y: 0 });
  assert.deepEqual(previewSegments(d, { x: 80, y: 40 }), [
    { x1: 40, y1: 0, x2: 80, y2: 0 },
    { x1: 80, y1: 0, x2: 80, y2: 40 },
  ]);
  assert.deepEqual(previewSegments(flipElbow(d), { x: 80, y: 40 }), [
    { x1: 40, y1: 0, x2: 40, y2: 40 },
    { x1: 40, y1: 40, x2: 80, y2: 40 },
  ]);
});

test("Tab flips the bend both ways", () => {
  const d = startDraft({ x: 0, y: 0 }, false);
  assert.equal(flipElbow(d).vertFirst, true);
  assert.equal(flipElbow(flipElbow(d)).vertFirst, false);
  assert.equal(d.vertFirst, false, "the draft itself is not changed");
});

test("Backspace takes the last click back with the bend it had, then leaves at the start", () => {
  const d0 = startDraft({ x: 0, y: 0 }, false);
  const d1 = addWaypoint(d0, { x: 50, y: 30 });
  const d2 = addWaypoint(flipElbow(d1), { x: 100, y: 60 });
  const b1 = popWaypoint(d2)!;
  assert.deepEqual(draftHead(b1), { x: 50, y: 30 });
  assert.equal(b1.vertFirst, false, "the bend flipped before the click comes back");
  assert.deepEqual(draftSegments(b1), draftSegments(d1));
  const b0 = popWaypoint(b1)!;
  assert.deepEqual(draftHead(b0), { x: 0, y: 0 });
  assert.equal(b0.vertFirst, false);
  assert.equal(draftSegments(b0).length, 0);
  assert.equal(popWaypoint(b0), null);
});

test("finishing: the placed corners and the last leg, or nothing when nothing was placed", () => {
  const d = addWaypoint(startDraft({ x: 0, y: 0 }, false), { x: 50, y: 0 });
  assert.deepEqual(finalSegments(d), [{ x1: 0, y1: 0, x2: 50, y2: 0 }]);
  assert.deepEqual(finalSegments(d, { x: 50, y: 40 }), [
    { x1: 0, y1: 0, x2: 50, y2: 0 },
    { x1: 50, y1: 0, x2: 50, y2: 40 },
  ]);
  assert.deepEqual(endWire(d), { kind: "commit", segs: [{ x1: 0, y1: 0, x2: 50, y2: 0 }] });
  assert.deepEqual(endWire(startDraft({ x: 0, y: 0 }, false)), { kind: "exit" });
});

test("a click: on the grid adds a corner; on a pin or wire, or the last point, finishes", () => {
  const d = startDraft({ x: 0, y: 0 }, false);
  const grid = wireClick(d, { x: 40, y: 20, to: "grid" });
  assert.equal(grid.kind, "continue");
  const d1 = grid.kind === "continue" ? grid.draft : d;
  const onPin = wireClick(d1, { x: 80, y: 20, to: "pin" });
  assert.equal(onPin.kind, "commit");
  assert.equal(onPin.kind === "commit" && onPin.segs.length, 3);
  const onWire = wireClick(d1, { x: 40, y: 60, to: "wire" });
  assert.deepEqual(onWire.kind === "commit" && onWire.segs.at(-1), { x1: 40, y1: 20, x2: 40, y2: 60 });
  // Clicking the last corner again (a double-click) writes what was placed.
  const again = wireClick(d1, { x: 40, y: 20, to: "grid" });
  assert.equal(again.kind, "commit");
  assert.equal(again.kind === "commit" && again.segs.length, 2);
  // At the start with nothing placed: just stop.
  assert.deepEqual(wireClick(d, { x: 0, y: 0, to: "pin" }), { kind: "exit" });
});

test("the whole wire is one edit: every segment goes into the cell in one addWires", () => {
  const cell = { id: "c", name: "c", parts: [], wires: [], sim: {} } as never;
  let d = startDraft({ x: 0, y: 0 }, false);
  d = addWaypoint(d, { x: 50, y: 30 });
  d = addWaypoint(d, { x: 100, y: 0 });
  const r = endWire(d, { x: 100, y: 50 });
  assert.equal(r.kind, "commit");
  const after = addWires(cell, r.kind === "commit" ? r.segs : []) as unknown as { wires: unknown[] };
  assert.ok(after.wires.length >= 4);
});

test("snapping: a pin first, then a wire (exactly on it, even off the grid), then the grid", () => {
  const wires = [{ id: "w1", x1: 0, y1: 0, x2: 100, y2: 0 }];
  assert.deepEqual(resolveWireSnap({ x: 33, y: 3 }, { x: 35, y: 4 }, wires, 7, snap), { x: 35, y: 4, to: "pin" });
  const onWire = resolveWireSnap({ x: 33, y: 4 }, null, wires, 7, snap);
  assert.equal(onWire.to, "wire");
  assert.equal(onWire.y, 0);
  assert.ok(onSegment(onWire, wires[0]));
  assert.deepEqual(resolveWireSnap({ x: 33, y: 40 }, null, wires, 7, snap), { x: snap(33), y: snap(40), to: "grid" });
  // Zoomed far out: a wide radius still lands on the wire itself, not a grid point beside it.
  const far = resolveWireSnap({ x: 47, y: 13 }, null, [{ id: "w2", x1: 0, y1: 3, x2: 100, y2: 3 }], 20, snap);
  assert.deepEqual({ x: far.x, y: far.y, to: far.to }, { x: snap(47), y: 3, to: "wire" });
  // A grid point that falls on a wire beyond the radius still counts as that wire.
  const vert = [{ id: "v", x1: 20, y1: -100, x2: 20, y2: 100 }];
  assert.equal(resolveWireSnap({ x: 24, y: 50 }, null, vert, 1, snap).to, "wire");
});

test("press-drag-release finishes only when dragged onto a pin or wire away from the start", () => {
  const start = { x: 0, y: 0 };
  assert.equal(pressReleaseCommits({ moved: true, target: { x: 60, y: 20, to: "pin" }, start }), true);
  assert.equal(pressReleaseCommits({ moved: true, target: { x: 60, y: 20, to: "wire" }, start }), true);
  assert.equal(pressReleaseCommits({ moved: false, target: { x: 60, y: 20, to: "pin" }, start }), false);
  assert.equal(pressReleaseCommits({ moved: true, target: { x: 60, y: 20, to: "grid" }, start }), false);
  assert.equal(pressReleaseCommits({ moved: true, target: { x: 0, y: 0, to: "pin" }, start }), false);
});

const vin = { name: "vin", named: true, isGround: false };
const vdd = { name: "vdd", named: true, isGround: false };
const gnd = { name: "0", named: true, isGround: true };
const anon = { name: "net3", named: false, isGround: false };

test("the net at a point: a pin's first, then a wire through it", () => {
  const wires = [{ id: "w1", x1: 0, y1: 0, x2: 100, y2: 0 }];
  const byWire = new Map([["w1", vdd]]);
  assert.equal(netAtPoint({ x: 0, y: 0 }, [{ x: 0, y: 0, net: vin }], wires, byWire), vin);
  assert.equal(netAtPoint({ x: 50, y: 0 }, [], wires, byWire), vdd);
  assert.equal(netAtPoint({ x: 50, y: 10 }, [], wires, byWire), undefined);
});

test("a short is two named nets (or ground) with different names", () => {
  assert.deepEqual(netShort(vin, vdd), { from: "VIN", to: "VDD" });
  assert.deepEqual(netShort(vdd, gnd), { from: "VDD", to: "ground" });
  assert.equal(netShort(vin, vin), null);
  assert.equal(netShort(vin, anon), null);
  assert.equal(netShort(anon, vdd), null);
  assert.equal(netShort(undefined, vdd), null);
  const pill = shortPill({ from: "VIN", to: "VDD" });
  assert.equal(pillText(pill), "Shorting VIN → VDD");
  assert.equal(pill.segments[0].tone, "error");
});

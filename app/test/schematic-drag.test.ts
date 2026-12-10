// The schematic's drag gestures: a lone wire slides across its line, Alt+click plots while
// Alt+drag rips off, and a wire's end is grabbed and snapped.
//   node --test test/schematic-drag.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import { snap } from "../../core/model/types.ts";
import { altPress, dragDelta, dragRelease, hitWireEnd, slideAxis, snapWireEnd } from "../src/canvas/schematic-drag.ts";

const horiz = { x1: 0, y1: 0, x2: 100, y2: 0 };
const vert = { x1: 0, y1: 0, x2: 0, y2: 100 };
const base = { rawDx: 37, rawDy: 23, parts: 0, free: false, detach: false, snap };

test("a lone horizontal wire slides up and down only, a vertical one sideways only", () => {
  assert.deepEqual(dragDelta({ ...base, wires: [horiz] }), { dx: 0, dy: 20 });
  assert.deepEqual(dragDelta({ ...base, wires: [vert] }), { dx: 40, dy: 0 });
  assert.equal(slideAxis({ parts: 0, wires: [horiz], free: false, detach: false }), "y");
  assert.equal(slideAxis({ parts: 0, wires: [vert], free: false, detach: false }), "x");
});

test("Shift, Alt+drag, parts or several wires move freely", () => {
  const free = { dx: 40, dy: 20 };
  assert.deepEqual(dragDelta({ ...base, wires: [horiz], free: true }), free);
  assert.deepEqual(dragDelta({ ...base, wires: [horiz], detach: true }), free);
  assert.deepEqual(dragDelta({ ...base, wires: [horiz], parts: 1 }), free);
  assert.deepEqual(dragDelta({ ...base, wires: [horiz, vert] }), free);
  assert.deepEqual(dragDelta({ ...base, wires: [{ x1: 0, y1: 0, x2: 30, y2: 40 }] }), free);
});

test("Alt on a pin or wire plots on a click and rips off on a drag; on a part's body it rips off", () => {
  assert.equal(altPress({ pin: true, wire: false, part: true }).kind, "plot-or-detach");
  assert.equal(altPress({ pin: false, wire: true, part: false }).kind, "plot-or-detach");
  assert.equal(altPress({ pin: false, wire: false, part: true }).kind, "detach");
  assert.equal(altPress({ pin: false, wire: false, part: false }).kind, "none");
  assert.equal(dragRelease({ moved: false, deferredPlot: true }), "quick-plot");
  assert.equal(dragRelease({ moved: true, deferredPlot: true }), "move");
  assert.equal(dragRelease({ moved: true, deferredPlot: false }), "move");
  assert.equal(dragRelease({ moved: false, deferredPlot: false }), "none");
});

test("a wire end is grabbed within seven screen pixels, a selected wire's first", () => {
  const wires = [
    { id: "a", x1: 0, y1: 0, x2: 100, y2: 0 },
    { id: "b", x1: 100, y1: 0, x2: 100, y2: 80 },
  ];
  assert.deepEqual(hitWireEnd(wires, { x: 3, y: 2 }, 1), { wire: "a", end: "start", x: 0, y: 0 });
  assert.equal(hitWireEnd(wires, { x: 50, y: 0 }, 1), null);
  assert.equal(hitWireEnd(wires, { x: 9, y: 0 }, 1), null);
  assert.ok(hitWireEnd(wires, { x: 9, y: 0 }, 0.5));
  assert.equal(hitWireEnd(wires, { x: 100, y: 0 }, 1)?.wire, "a");
  assert.deepEqual(hitWireEnd(wires, { x: 100, y: 0 }, 1, new Set(["b"])), { wire: "b", end: "start", x: 100, y: 0 });
});

test("a dragged end snaps to a pin, else onto a wire, else the grid", () => {
  const wires = [
    { id: "self", x1: 0, y1: 0, x2: 50, y2: 0 },
    { id: "v", x1: 200, y1: -100, x2: 200, y2: 100 },
  ];
  assert.deepEqual(snapWireEnd({ x: 196, y: 33 }, [], wires, 6, snap), { x: 200, y: 30, to: "wire" });
  assert.deepEqual(snapWireEnd({ x: 196, y: 33 }, [{ x: 197, y: 35 }], wires, 6, snap), { x: 197, y: 35, to: "pin" });
  assert.deepEqual(snapWireEnd({ x: 123, y: 47 }, [], wires, 6, snap), { x: 120, y: 50, to: "grid" });
  // Past a wire's end it lands on that end.
  assert.deepEqual(snapWireEnd({ x: 203, y: 104 }, [], wires, 6, snap), { x: 200, y: 100, to: "wire" });
  // The dragged wire itself is never a target.
  assert.deepEqual(snapWireEnd({ x: 24, y: 2 }, [], wires, 6, snap, "self"), { x: 20, y: 0, to: "grid" });
});

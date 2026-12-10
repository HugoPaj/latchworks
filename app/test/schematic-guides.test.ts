// Placing and dragging feedback (alignment guides, connection rings), the wheel and trackpad, and
// the arrow-key nudge.
//   node --test test/schematic-guides.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import { alignmentGuides, nudgeDelta, snapRings, wheelAction } from "../src/canvas/schematic-guides.ts";

test("one guide per axis, to the nearest still pin in line; a pin on a pin is no guide", () => {
  const g = alignmentGuides([{ x: 0, y: -30 }, { x: 0, y: 30 }], [{ x: 200, y: -30 }, { x: 80, y: -30 }, { x: 0, y: 300 }, { x: 0, y: 100 }, { x: 55, y: 7 }]);
  assert.deepEqual(g.h, { y: -30, x1: 0, x2: 80 });
  assert.deepEqual(g.v, { x: 0, y1: 30, y2: 100 });
  const none = alignmentGuides([{ x: 0, y: 0 }], [{ x: 0, y: 0 }, { x: 13, y: 17 }]);
  assert.deepEqual(none, { h: null, v: null });
});

test("rings mark pins landing on a still pin or anywhere on a still wire, once each", () => {
  const rings = snapRings(
    [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 99, y: 99 }, { x: 0, y: 0 }],
    [{ x: 0, y: 0 }],
    [{ x1: 20, y1: 0, x2: 100, y2: 0 }],
  );
  assert.deepEqual(rings, [{ x: 0, y: 0 }, { x: 50, y: 0 }]);
  assert.deepEqual(snapRings([{ x: 5, y: 5 }], [], [{ x1: 0, y1: 0, x2: 0, y2: 10 }]), []);
});

const wheel = (o: Partial<Parameters<typeof wheelAction>[0]>) => ({ deltaX: 0, deltaY: 0, ctrlKey: false, metaKey: false, shiftKey: false, ...o });

test("wheel: plain wheel and pinch zoom, a trackpad pans both ways, Shift+wheel pans sideways", () => {
  const z = wheelAction(wheel({ deltaY: 120 }), 2);
  assert.equal(z.kind, "zoom");
  assert.ok(z.kind === "zoom" && z.factor < 1, "scrolling down zooms out");
  const zin = wheelAction(wheel({ deltaY: -120 }), 2);
  assert.ok(zin.kind === "zoom" && zin.factor > 1);
  // A pinch arrives as Ctrl+wheel with small steps; it still zooms noticeably.
  const pinch = wheelAction(wheel({ deltaY: -4, ctrlKey: true }), 2);
  assert.ok(pinch.kind === "zoom" && pinch.factor > 1.03);
  assert.equal(wheelAction(wheel({ deltaY: 120, metaKey: true, deltaX: 30 }), 2).kind, "zoom", "Cmd+scroll zooms even with a sideways part");
  assert.deepEqual(wheelAction(wheel({ deltaX: 20, deltaY: 10 }), 2), { kind: "pan", dx: 10, dy: 5 });
  assert.deepEqual(wheelAction(wheel({ deltaY: 40, shiftKey: true }), 2), { kind: "pan", dx: 20, dy: 0 });
});

test("arrow keys nudge by a grid step, four with Shift; other keys do nothing", () => {
  assert.deepEqual(nudgeDelta("ArrowUp", false), { x: 0, y: -10 });
  assert.deepEqual(nudgeDelta("ArrowDown", false), { x: 0, y: 10 });
  assert.deepEqual(nudgeDelta("ArrowLeft", true), { x: -40, y: 0 });
  assert.deepEqual(nudgeDelta("ArrowRight", true), { x: 40, y: 0 });
  assert.equal(nudgeDelta("a", false), null);
});

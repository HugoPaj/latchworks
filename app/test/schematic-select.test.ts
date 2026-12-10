// The schematic's Select gestures: click intents, which pins start a wire, whole-net selection and
// the window / crossing marquee.
//   node --test test/schematic-select.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import type { PartKind } from "../../core/model/types.ts";
import {
  isBodyPinPart,
  marqueeKind,
  marqueePicksBox,
  marqueePicksWire,
  marqueeRect,
  marqueeSelect,
  namesNet,
  netSelection,
  rectContains,
  rectsIntersect,
  segmentIntersectsRect,
  selectClickIntent,
  selectStartsWire,
  type ClickHit,
  type ClickMods,
} from "../src/canvas/schematic-select.ts";

const none: ClickMods = { shift: false, alt: false, ctrl: false };
const miss: ClickHit = { pin: false, wirePin: false, part: null, wire: false };
const devicePin: ClickHit = { pin: true, wirePin: true, part: "device", wire: false };
const labelBody: ClickHit = { pin: true, wirePin: false, part: "label", wire: false };
const onWire: ClickHit = { ...miss, wire: true };

test("body-pin symbols are picked up, not wired from, in Select", () => {
  for (const k of ["label", "gnd", "vdd", "noconn"] as PartKind[]) {
    assert.equal(isBodyPinPart(k), true, k);
    assert.equal(selectStartsWire(k), false, k);
    assert.equal(namesNet(k), true, k);
  }
  for (const k of ["device", "res", "cap", "vsource", "block", "pin"] as PartKind[]) assert.equal(selectStartsWire(k), true, k);
  assert.equal(namesNet("pin"), true);
  assert.equal(namesNet("res"), false);
});

test("plain clicks: a device pin starts a wire, a label is selected, empty sheet box-selects", () => {
  assert.equal(selectClickIntent(none, devicePin), "start-wire");
  assert.equal(selectClickIntent(none, labelBody), "select");
  assert.equal(selectClickIntent(none, { ...miss, part: "gnd", pin: true }), "select");
  assert.equal(selectClickIntent(none, onWire), "select");
  assert.equal(selectClickIntent(none, miss), "box");
});

test("Shift toggles parts and wires, never plots or wires", () => {
  const shift = { ...none, shift: true };
  assert.equal(selectClickIntent(shift, onWire), "toggle");
  assert.equal(selectClickIntent(shift, { ...miss, part: "res" }), "toggle");
  assert.equal(selectClickIntent(shift, labelBody), "toggle");
  // A device pin on its part's body: the part is toggled, no wire starts.
  assert.equal(selectClickIntent(shift, devicePin), "toggle");
  assert.equal(selectClickIntent(shift, miss), "box");
});

test("Alt plots a pin or wire; Alt+Shift zooms to a box", () => {
  const alt = { ...none, alt: true };
  assert.equal(selectClickIntent(alt, devicePin), "quick-plot");
  assert.equal(selectClickIntent(alt, onWire), "quick-plot");
  assert.equal(selectClickIntent(alt, labelBody), "quick-plot");
  assert.equal(selectClickIntent(alt, { ...miss, part: "res" }), "select");
  assert.equal(selectClickIntent(alt, miss), "box");
  assert.equal(selectClickIntent({ ...alt, shift: true }, onWire), "zoom-box");
  assert.equal(selectClickIntent({ ...alt, shift: true }, miss), "zoom-box");
});

test("Ctrl selects the net of a wire, pin, label or port", () => {
  const ctrl = { ...none, ctrl: true };
  assert.equal(selectClickIntent(ctrl, onWire), "select-net");
  assert.equal(selectClickIntent(ctrl, devicePin), "select-net");
  assert.equal(selectClickIntent(ctrl, labelBody), "select-net");
  assert.equal(selectClickIntent(ctrl, { ...miss, part: "pin" }), "select-net");
  assert.equal(selectClickIntent({ ...ctrl, shift: true }, onWire), "select-net");
  // A device body is not a net: an ordinary select.
  assert.equal(selectClickIntent(ctrl, { ...miss, part: "res" }), "select");
  assert.equal(selectClickIntent(ctrl, miss), "box");
  // Ctrl+Alt is a plot, not a net selection.
  assert.equal(selectClickIntent({ ...ctrl, alt: true }, onWire), "quick-plot");
});

test("netSelection replaces, adds, or takes the net off", () => {
  const cur = { parts: ["p1"], wires: ["w1", "w9"] };
  assert.deepEqual(netSelection(cur, ["w1", "w2"], false), { parts: [], wires: ["w1", "w2"] });
  assert.deepEqual(netSelection(cur, ["w1", "w2"], true), { parts: ["p1"], wires: ["w1", "w9", "w2"] });
  assert.deepEqual(netSelection({ parts: ["p1"], wires: ["w1", "w2", "w9"] }, ["w1", "w2"], true), { parts: ["p1"], wires: ["w9"] });
  assert.deepEqual(netSelection(cur, [], true), { parts: ["p1"], wires: ["w1", "w9"] });
});

test("marquee direction picks window or crossing", () => {
  assert.equal(marqueeKind(0, 10), "window");
  assert.equal(marqueeKind(10, 10), "window");
  assert.equal(marqueeKind(10, 0), "crossing");
  assert.deepEqual(marqueeRect(10, 20, 0, 5), { x1: 0, y1: 5, x2: 10, y2: 20 });
});

test("rectangles: containment and intersection", () => {
  const r = { x1: 0, y1: 0, x2: 10, y2: 10 };
  assert.equal(rectContains(r, { x1: 1, y1: 1, x2: 10, y2: 9 }), true);
  assert.equal(rectContains(r, { x1: 1, y1: 1, x2: 11, y2: 9 }), false);
  assert.equal(rectsIntersect(r, { x1: 10, y1: 10, x2: 20, y2: 20 }), true);
  assert.equal(rectsIntersect(r, { x1: 11, y1: 0, x2: 20, y2: 5 }), false);
  assert.equal(marqueePicksBox(r, { x1: 5, y1: 5, x2: 15, y2: 15 }, "window"), false);
  assert.equal(marqueePicksBox(r, { x1: 5, y1: 5, x2: 15, y2: 15 }, "crossing"), true);
});

test("segment against a rectangle, diagonal wires included", () => {
  const r = { x1: 0, y1: 0, x2: 10, y2: 10 };
  // Through the middle, both ends outside.
  assert.equal(segmentIntersectsRect(-5, 5, 15, 5, r), true);
  assert.equal(segmentIntersectsRect(5, -5, 5, 15, r), true);
  // One end inside.
  assert.equal(segmentIntersectsRect(5, 5, 50, 50, r), true);
  // Touching an edge or a corner counts.
  assert.equal(segmentIntersectsRect(10, -5, 10, 15, r), true);
  assert.equal(segmentIntersectsRect(15, 5, 10, 10, r), true);
  // A diagonal whose bounding box overlaps the rectangle but which passes beside it.
  assert.equal(segmentIntersectsRect(8, 30, 30, 8, r), false);
  assert.equal(segmentIntersectsRect(-1, 12, 12, -1, r), true);
  // Parallel and beside it.
  assert.equal(segmentIntersectsRect(-5, 11, 15, 11, r), false);
  assert.equal(segmentIntersectsRect(11, -5, 11, 15, r), false);
  // A point wire.
  assert.equal(segmentIntersectsRect(5, 5, 5, 5, r), true);
  assert.equal(segmentIntersectsRect(20, 5, 20, 5, r), false);
});

test("marquee wires: both ends inside for window, any part for crossing", () => {
  const r = { x1: 0, y1: 0, x2: 10, y2: 10 };
  const through = { x1: -5, y1: 5, x2: 15, y2: 5 };
  const within = { x1: 2, y1: 2, x2: 8, y2: 2 };
  assert.equal(marqueePicksWire(r, within, "window"), true);
  assert.equal(marqueePicksWire(r, through, "window"), false);
  assert.equal(marqueePicksWire(r, through, "crossing"), true);
  assert.equal(marqueePicksWire(r, { x1: 8, y1: 30, x2: 30, y2: 8 }, "crossing"), false);
});

test("marqueeSelect: the drag's direction decides what it picks", () => {
  const parts = [
    { id: "in", box: { x1: 2, y1: 2, x2: 8, y2: 8 } },
    { id: "half", box: { x1: 8, y1: 2, x2: 14, y2: 8 } },
    { id: "out", box: { x1: 20, y1: 20, x2: 30, y2: 30 } },
  ];
  const wires = [
    { id: "w-in", x1: 1, y1: 1, x2: 9, y2: 1 },
    { id: "w-cross", x1: 5, y1: -5, x2: 5, y2: 15 },
    { id: "w-diag-miss", x1: 8, y1: 30, x2: 30, y2: 8 },
  ];
  const box = (p: (typeof parts)[number]) => p.box;
  const lr = marqueeSelect(0, 0, 10, 10, parts, box, wires);
  assert.equal(lr.kind, "window");
  assert.deepEqual(lr.parts, ["in"]);
  assert.deepEqual(lr.wires, ["w-in"]);
  const rl = marqueeSelect(10, 10, 0, 0, parts, box, wires);
  assert.equal(rl.kind, "crossing");
  assert.deepEqual(rl.parts, ["in", "half"]);
  assert.deepEqual(rl.wires, ["w-in", "w-cross"]);
});

test("Ctrl+drag copies a device's body, never a pin or a part that names a net", async () => {
  const { ctrlDragDuplicates } = await import("../src/canvas/schematic-select.ts");
  const ctrl = { ctrl: true, shift: false, alt: false };
  assert.equal(ctrlDragDuplicates(ctrl, { pin: false, part: "device" }), true);
  assert.equal(ctrlDragDuplicates(ctrl, { pin: false, part: "res" }), true);
  assert.equal(ctrlDragDuplicates(ctrl, { pin: true, part: "device" }), false, "Ctrl+click a pin selects its net");
  for (const kind of ["label", "pin", "gnd", "vdd", "noconn"] as const) assert.equal(ctrlDragDuplicates(ctrl, { pin: false, part: kind }), false, kind);
  assert.equal(ctrlDragDuplicates({ ...ctrl, alt: true }, { pin: false, part: "device" }), false, "Alt+drag detaches instead");
  assert.equal(ctrlDragDuplicates({ ...ctrl, shift: true }, { pin: false, part: "device" }), false);
  assert.equal(ctrlDragDuplicates({ ...ctrl, ctrl: false }, { pin: false, part: "device" }), false);
  assert.equal(ctrlDragDuplicates(ctrl, { pin: false, part: null }), false);
});

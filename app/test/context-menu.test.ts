// The context menus' pure parts: the item list (dividers tidied), where a menu and a submenu go so
// they stay on screen, the keyboard's moves, and the waveform legend's quick measurements and
// "Own lane".
//   node --test test/context-menu.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import { edgeIndex, isMenuKey, letterIndex, placeMenu, placeSubmenu, stepIndex, tidyItems, type MenuItem } from "../src/ui/context-menu-logic.ts";
import { quickMeasure } from "../src/ui/wave-measure.ts";
import { splitOwnLanes, type Curve, type Lane } from "../src/ui/waveview.ts";

const D: MenuItem = { type: "divider" };

test("tidyItems drops falsy entries and leading, trailing and doubled dividers, in submenus too", () => {
  const items = tidyItems([D, { label: "A" }, false, D, null, D, "", { label: "B", submenu: [D, { label: "C" }, D] }, D, 0, undefined]);
  assert.deepEqual(items, [{ label: "A" }, D, { label: "B", submenu: [{ label: "C" }] }]);
});

test("a menu opens at the pointer, flips up or left at the edge, and never leaves the screen", () => {
  const view = { w: 1000, h: 800 };
  assert.deepEqual(placeMenu(100, 100, { w: 200, h: 300 }, view), { left: 100, top: 100 });
  assert.deepEqual(placeMenu(900, 700, { w: 200, h: 300 }, view), { left: 700, top: 400 }, "flipped to the left of and above the pointer");
  assert.deepEqual(placeMenu(150, 700, { w: 200, h: 900 }, view), { left: 150, top: 6 }, "too tall: pinned to the top margin");
  assert.deepEqual(placeMenu(100, 100, { w: 1200, h: 100 }, view), { left: 6, top: 100 }, "too wide: pinned to the left margin");
});

test("a submenu opens to the right of its item, to the left when there is no room, kept on screen vertically", () => {
  const view = { w: 1000, h: 800 };
  assert.deepEqual(placeSubmenu({ left: 100, right: 300, top: 50 }, { w: 200, h: 100 }, view), { left: 298, top: 45 });
  assert.deepEqual(placeSubmenu({ left: 700, right: 900, top: 50 }, { w: 200, h: 100 }, view), { left: 502, top: 45 });
  assert.deepEqual(placeSubmenu({ left: 100, right: 300, top: 760 }, { w: 200, h: 100 }, view), { left: 298, top: 694 });
});

test("the arrow keys skip dividers and wrap; Home, End and letters jump", () => {
  const items: MenuItem[] = [{ label: "Cut" }, D, { label: "Copy" }, { label: "Paste" }, D];
  assert.equal(stepIndex(items, -1, 1), 0);
  assert.equal(stepIndex(items, 0, 1), 2, "the divider is skipped");
  assert.equal(stepIndex(items, 3, 1), 0, "wraps past the trailing divider");
  assert.equal(stepIndex(items, 0, -1), 3);
  assert.equal(stepIndex([D], -1, 1), -1, "nothing to focus");
  assert.equal(edgeIndex(items, "first"), 0);
  assert.equal(edgeIndex(items, "last"), 3);
  assert.equal(letterIndex(items, 0, "c"), 2, "the next item starting with C");
  assert.equal(letterIndex(items, 2, "C"), 0, "and round again");
  assert.equal(letterIndex(items, 0, "z"), -1);
  assert.equal(isMenuKey({ key: "ContextMenu", shiftKey: false }), true);
  assert.equal(isMenuKey({ key: "F10", shiftKey: true }), true);
  assert.equal(isMenuKey({ key: "F10", shiftKey: false }), false);
});

/** A 1 V, 10 MHz square wave with 10 ns edges, sampled every ns for 500 ns. */
function square() {
  const n = 501;
  const t = new Float64Array(n);
  const v = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    t[i] = i * 1e-9;
    const p = i % 100;
    v[i] = p < 10 ? p / 10 : p < 50 ? 1 : p < 60 ? 1 - (p - 50) / 10 : 0;
  }
  return { t, v };
}

test("quick measurements read min, max, pk-pk, average, RMS, edges and frequency over the span", () => {
  const { t, v } = square();
  const m = (what: Parameters<typeof quickMeasure>[0], from = 0, to = 500e-9) => quickMeasure(what, "out", t, v, "V", from, to, true);
  assert.equal(m("min").value, 0);
  assert.equal(m("max").value, 1);
  assert.equal(m("pkpk").value, 1);
  assert.ok(Math.abs(m("avg").value! - 0.5) < 0.01);
  assert.ok(Math.abs(m("rms").value! - Math.sqrt(0.4 + 2 * 0.1 / 3)) < 0.01);
  assert.ok(Math.abs(m("rise").value! - 8e-9) < 1e-12, "10 % to 90 % of a 10 ns ramp");
  assert.ok(Math.abs(m("fall").value! - 8e-9) < 1e-12);
  assert.ok(Math.abs(m("freq").value! - 10e6) < 1, "10 MHz");
  assert.match(m("freq").text, /^Frequency of out: 10(\.0+)? ?MHz$/);
  // A span with one rising edge only: no frequency, and a reason with what to do.
  const short = m("freq", 0, 60e-9);
  assert.equal(short.value, null);
  assert.match(short.text, /Widen the view/);
});

test("overshoot is the percentage past the final value, and time measures need a time axis", () => {
  const t = Float64Array.from([0, 1, 2, 3, 4, 5]);
  const v = Float64Array.from([0, 0.5, 1.2, 0.95, 1.02, 1]);
  const o = quickMeasure("overshoot", "out", t, v, "V", 0, 5, true);
  assert.ok(Math.abs(o.value! - 20) < 1e-9);
  assert.equal(o.unit, "%");
  const ac = quickMeasure("rise", "gain", t, v, "dB", 0, 5, false);
  assert.equal(ac.value, null);
  assert.match(ac.text, /Run a transient analysis/);
});

function curve(signal: number, family = 0, label = `S${signal}`): Curve {
  const a = new Float64Array(2);
  return { key: `${signal}|${family}`, signal, family, label, familyLabel: "", unit: "V", role: "value", x: a, y: a, rx: a, ry: a };
}

test("Own lane moves a signal out of its shared lane into a lane of its own after it", () => {
  const lanes: Lane[] = [
    { title: "", unit: "V", log: false, curves: [curve(0), curve(1, 0, "OUT"), curve(1, 1, "OUT"), curve(2)] },
    { title: "", unit: "A", log: false, curves: [curve(3)] },
  ];
  const out = splitOwnLanes(lanes, (c) => c.signal === 1);
  assert.deepEqual(out.map((l) => [l.title, l.unit, l.curves.map((c) => c.key)]), [
    ["", "V", ["0|0", "2|0"]],
    ["OUT", "V", ["1|0", "1|1"]],
    ["", "A", ["3|0"]],
  ]);
  assert.equal(out[2], lanes[1], "an untouched lane is kept as it was");
});

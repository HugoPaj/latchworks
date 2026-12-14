// Logic and bus lanes of the result viewer: which lanes the digital signals take
// (src/ui/wave-digital-lanes.ts), the edits the menus make, and where each lane is drawn
// (src/ui/wave-digital-draw.ts `laneLayout`).

import { test } from "node:test";
import assert from "node:assert/strict";
import { groupAsBus, moveBit, NO_DIGITAL, setLogic, setLogicLevels, supplyOf, ungroupBus, updateBus, withDigitalLanes, type WaveDigital } from "../src/ui/wave-digital-lanes.ts";
import { DIGITAL_H, laneLayout } from "../src/ui/wave-digital-draw.ts";
import type { Curve, Lane } from "../src/ui/waveview.ts";
import type { ResultSet } from "../src/model/results.ts";

const t = Float64Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8]);
/** A curve of variable `v` from 0 / 1 levels (1.8 V high). */
function curve(v: string, signal: number, bits: number[], family = 0): Curve {
  const y = Float64Array.from(bits.map((b) => b * 1.8));
  return { key: `${v}|${family}`, signal, family, label: v.replace(/^v\((.*)\)$/, "$1").toUpperCase(), familyLabel: "", unit: "V", role: "value", x: t, y, rx: t, ry: y };
}
const vars = ["v(out)", "v(d_1)", "v(d_0)", "v(clk)"];
const curves = [
  curve("v(out)", 0, [0, 0, 1, 1, 1, 1, 0, 0, 0]),
  curve("v(d_1)", 1, [0, 0, 0, 0, 1, 1, 1, 1, 1]),
  curve("v(d_0)", 2, [0, 0, 1, 1, 0, 0, 1, 1, 1]),
  curve("v(clk)", 3, [0, 1, 0, 1, 0, 1, 0, 1, 0]),
];
const varOf = (c: Curve) => vars[c.signal];
const stacked: Lane[] = curves.map((c) => ({ title: c.label, unit: "V", log: false, curves: [c] }));
const overlay: Lane[] = [{ title: "", unit: "V", log: false, curves }];
const label = (v: string) => v.replace(/^v\((.*)\)$/, "$1").toUpperCase();

test("nothing digital leaves the lanes as they are", () => {
  assert.equal(withDigitalLanes(stacked, NO_DIGITAL, varOf, null), stacked);
});

test("stacked: a bus takes its first bit's place, a logic signal its own", () => {
  let d: WaveDigital = groupAsBus(NO_DIGITAL, ["v(d_0)", "v(d_1)"], label).digital;
  d = setLogic(d, "v(clk)", true);
  const lanes = withDigitalLanes(stacked, d, varOf, Float64Array.from([1.8]));
  assert.deepEqual(lanes.map((l) => l.digital?.kind ?? "analog"), ["analog", "bus", "logic"]);
  const bus = lanes[1].digital!;
  assert.equal(bus.name, "D[1:0]");
  assert.deepEqual(bus.bits, ["v(d_1)", "v(d_0)"], "MSB first, from the names");
  assert.equal(bus.from, "supply");
  assert.equal(bus.threshold, 0.9);
  assert.deepEqual(bus.bus!.filter((s) => s.code !== null).map((s) => s.value), ["0", "1", "2", "3"]);
  assert.equal(lanes[1].curves.length, 0, "a digital lane has no curves of its own");
  assert.equal(lanes[2].digital!.name, "CLK");
});

test("overlay: the digital lanes follow the lane they shared; the rest stays", () => {
  const d = groupAsBus(NO_DIGITAL, ["v(d_1)", "v(d_0)"], label).digital;
  const lanes = withDigitalLanes(overlay, d, varOf, null);
  assert.equal(lanes.length, 2);
  assert.deepEqual(lanes[0].curves.map(varOf), ["v(out)", "v(clk)"]);
  assert.equal(lanes[1].digital!.kind, "bus");
  assert.equal(lanes[1].digital!.from, "trace");
});

test("a bit not in the result is X; a bus with none is left out", () => {
  const d = groupAsBus(NO_DIGITAL, ["v(d_1)", "v(d_9)"], label).digital;
  const lanes = withDigitalLanes(stacked, d, varOf, null);
  const bus = lanes.find((l) => l.digital)!.digital!;
  assert.deepEqual(bus.curves.map((c) => (c ? varOf(c) : null)), [null, "v(d_1)"]);
  assert.ok(bus.bus!.every((s) => s.value === "X"));
  const none = groupAsBus(NO_DIGITAL, ["v(q_1)", "v(q_0)"], label).digital;
  assert.equal(withDigitalLanes(stacked, none, varOf, null).length, 4);
});

test("several runs: the lane reads the first and says so", () => {
  const two: Lane[] = [{ title: "CLK", unit: "V", log: false, curves: [curve("v(clk)", 3, [1, 1, 1, 1, 1, 1, 1, 1, 1], 1), curves[3]] }];
  const lanes = withDigitalLanes(two, setLogic(NO_DIGITAL, "v(clk)", true), varOf, null);
  assert.equal(lanes.length, 1);
  assert.equal(lanes[0].digital!.firstRunOnly, true);
  assert.equal(lanes[0].digital!.logic[0][0].level, 0, "run 0, not run 1");
});

test("a threshold set by hand wins over the supply", () => {
  const d = setLogicLevels(setLogic(NO_DIGITAL, "v(clk)", true), "v(clk)", { threshold: 1.5, hysteresis: 0 });
  const lane = withDigitalLanes(stacked, d, varOf, Float64Array.from([1.8])).find((l) => l.digital)!.digital!;
  assert.equal(lane.threshold, 1.5);
  assert.equal(lane.hysteresis, 0);
  assert.equal(lane.from, "set");
  // Back to the default.
  const back = setLogicLevels(d, "v(clk)", { threshold: undefined });
  assert.deepEqual(back.logic["v(clk)"], { hysteresis: 0 });
});

test("edits: grouping takes bits from other buses and logic, ungroup, rename, radix, bit order", () => {
  let d = setLogic(NO_DIGITAL, "v(d_0)", true);
  const first = groupAsBus(d, ["v(d_0)", "v(d_1)"], label);
  d = first.digital;
  assert.deepEqual(d.logic, {});
  const second = groupAsBus(d, ["v(d_1)", "v(clk)"], label);
  assert.deepEqual(second.digital.buses.map((b) => b.bits), [["v(d_0)"], ["v(d_1)", "v(clk)"]]);
  d = updateBus(first.digital, first.bus.id, { name: "code", radix: "signed", bits: moveBit(first.bus.bits, 0, 1) });
  assert.deepEqual(d.buses[0], { ...first.bus, name: "code", radix: "signed", bits: ["v(d_0)", "v(d_1)"] });
  assert.deepEqual(ungroupBus(d, first.bus.id).buses, []);
  // Turning logic off for a bit takes it out of its bus; a bus left empty goes.
  assert.deepEqual(setLogic(groupAsBus(NO_DIGITAL, ["v(d_0)"], label).digital, "v(d_0)", false), { logic: {}, buses: [] });
  assert.deepEqual(moveBit(["a", "b"], 1, 1), ["a", "b"], "nothing past the end");
});

test("supplyOf: the run's V(VDD), pending while a large result has not sent it", () => {
  const fam = (columns: [string, Float64Array][], pending?: string[]) => ({ families: [{ columns: new Map(columns.map(([k, re]) => [k, { re }])), pending }] }) as unknown as ResultSet;
  assert.deepEqual(supplyOf(fam([["v(vdd)", Float64Array.from([1.8])]])), Float64Array.from([1.8]));
  assert.equal(supplyOf(fam([], ["v(vdd)"])), "pending");
  assert.equal(supplyOf(fam([])), null);
  assert.equal(supplyOf(null), null);
});

test("laneLayout: digital rows are short, analog lanes share the rest", () => {
  const a = {};
  const dg = { digital: {} as never };
  const mixed = laneLayout([a, dg, dg, a], 400);
  assert.equal(mixed.height[1], DIGITAL_H);
  assert.equal(mixed.height[2], DIGITAL_H);
  assert.equal(mixed.top[2] - (mixed.top[1] + DIGITAL_H), 4, "rows sit close together");
  assert.equal(mixed.height[0], mixed.analogH);
  const end = mixed.top[3] + mixed.height[3];
  assert.ok(Math.abs(end - 400) < 1e-9, "the lanes fill the plot");
  // Many rows in a short plot: digital rows give way so analog lanes keep 40 %.
  const crowded = laneLayout([a, ...Array.from({ length: 30 }, () => dg)], 300);
  assert.ok(crowded.analogH > 0.3 * 300 - 30 * 4);
  // Only digital rows: they keep their height from the top.
  const only = laneLayout([dg, dg], 400);
  assert.equal(only.top[0], 0);
  assert.ok(only.height[0] <= DIGITAL_H + 4);
  // No lanes: one empty analog lane.
  assert.deepEqual(laneLayout([], 200), { top: [0], height: [200], analogH: 200 });
});

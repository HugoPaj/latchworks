// Digital views of analog waveforms (core/wave-digital.ts): logic levels with a hysteresis band,
// bus decoding in every radix, bit order from names, and the default threshold.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  busAt,
  busDigits,
  busName,
  busSiblings,
  decodeBus,
  defaultLogicLevels,
  formatBusValue,
  levelOf,
  logicAt,
  orderBusBits,
  parseBusBit,
  toLogic,
  type LogicSegment,
} from "../core/wave-digital.ts";

const close = (a: number, b: number, eps = 1e-12) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

/** A clean square of 0 / 1.8 V edges, each edge taking `edge` seconds. */
function square(levels: number[], period: number, edge: number, vdd = 1.8): { t: number[]; v: number[] } {
  const t: number[] = [0];
  const v: number[] = [levels[0] * vdd];
  for (let k = 1; k < levels.length; k++) {
    t.push(k * period, k * period + edge);
    v.push(levels[k - 1] * vdd, levels[k] * vdd);
  }
  t.push(levels.length * period);
  v.push(levels[levels.length - 1] * vdd);
  return { t, v };
}

test("levelOf: above, below and inside the band", () => {
  assert.equal(levelOf(1.2, 0.9, 0.2), 1);
  assert.equal(levelOf(0.95, 0.9, 0.2), "X");
  assert.equal(levelOf(0.79, 0.9, 0.2), 0);
  assert.equal(levelOf(0.8, 0.9, 0.2), "X", "the band's edge is inside it");
  assert.equal(levelOf(0.9, 0.9, 0), "X", "with no band only the threshold is X");
  assert.equal(levelOf(0.91, 0.9, 0), 1);
});

test("toLogic: an edge through the band is X for the time it spends inside it", () => {
  // 0 V at 0, rising linearly to 1.8 V at 1 ns, held to 2 ns.
  const segs = toLogic([0, 1e-9, 2e-9], [0, 1.8, 1.8], 0.9, 0.18);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs.map((s) => s.level), [0, "X", 1]);
  close(segs[0].t0, 0);
  close(segs[0].t1, 0.45e-9, 1e-21);
  close(segs[1].t1, 0.55e-9, 1e-21);
  close(segs[2].t1, 2e-9);
  // Segments abut.
  for (let i = 1; i < segs.length; i++) assert.equal(segs[i].t0, segs[i - 1].t1);
});

test("toLogic: no hysteresis gives clean edges at the crossing", () => {
  const segs = toLogic([0, 1, 2, 3], [0, 2, 2, 0], 1, 0);
  assert.deepEqual(segs.map((s) => s.level), [0, 1, 0]);
  close(segs[0].t1, 0.5);
  close(segs[1].t1, 2.5);
});

test("toLogic: a falling edge, a sample held in the band, and NaN", () => {
  const segs = toLogic([0, 1, 2, 3, 4, 5], [1.8, 0.9, 0.9, 0, NaN, 0], 0.9, 0.18);
  assert.deepEqual(segs.map((s) => s.level), [1, "X", 0, "X"]);
  close(segs[0].t1, 0.9); // 1.8 V falls through 0.99 V at 0.9
  close(segs[1].t1, 2.1); // 0.9 V falls through 0.81 V at 2.1
  // The NaN sample is X until the next sample.
  assert.deepEqual([segs[3].t0, segs[3].t1], [4, 5]);
});

test("toLogic: a flat trace is one segment; a single sample is an instant", () => {
  assert.deepEqual(toLogic([0, 5], [1.8, 1.8], 0.9, 0.1), [{ t0: 0, t1: 5, level: 1 }]);
  assert.deepEqual(toLogic([3], [0], 0.9), [{ t0: 3, t1: 3, level: 0 }]);
  assert.deepEqual(toLogic([], [], 0.9), []);
});

test("toLogic: a glitch that never leaves the band stays X, one that reaches across is a pulse", () => {
  const inBand = toLogic([0, 1, 2], [0, 0.95, 0], 0.9, 0.2);
  assert.deepEqual(inBand.map((s) => s.level), [0, "X", 0]);
  const across = toLogic([0, 1, 2], [0, 1.8, 0], 0.9, 0.2);
  assert.deepEqual(across.map((s) => s.level), [0, "X", 1, "X", 0]);
});

test("logicAt reads the level at a time, the later segment at a shared edge", () => {
  const segs: LogicSegment[] = [{ t0: 0, t1: 1, level: 0 }, { t0: 1, t1: 2, level: 1 }];
  assert.equal(logicAt(segs, 0.5), 0);
  assert.equal(logicAt(segs, 1), 1);
  assert.equal(logicAt(segs, 2), 1);
  assert.equal(logicAt(segs, 2.5), null);
  assert.equal(logicAt(segs, -1), null);
});

test("formatBusValue: every radix, padded to the width", () => {
  assert.equal(formatBusValue(0x3fn, 8, "hex"), "3F");
  assert.equal(formatBusValue(0x3n, 8, "hex"), "03");
  assert.equal(formatBusValue(0x3n, 8, "hex", true), "0x03");
  assert.equal(formatBusValue(5n, 4, "binary"), "0101");
  assert.equal(formatBusValue(5n, 4, "binary", true), "0b0101");
  assert.equal(formatBusValue(255n, 8, "unsigned"), "255");
  assert.equal(formatBusValue(255n, 8, "signed"), "-1");
  assert.equal(formatBusValue(128n, 8, "signed"), "-128");
  assert.equal(formatBusValue(127n, 8, "signed"), "127");
  assert.equal(formatBusValue(null, 8, "hex"), "X");
  // Wider than a double holds exactly.
  assert.equal(formatBusValue((1n << 64n) - 1n, 64, "hex"), "FFFFFFFFFFFFFFFF");
  assert.equal(formatBusValue((1n << 64n) - 1n, 64, "signed"), "-1");
  assert.equal(busDigits(8, "hex"), 2);
  assert.equal(busDigits(8, "unsigned"), 3);
  assert.equal(busDigits(8, "signed"), 4);
  assert.equal(busDigits(3, "binary"), 3);
});

test("decodeBus: a 3-bit counter's values, MSB first, X mid-transition", () => {
  const counts = [0, 1, 2, 3, 4, 5, 6, 7];
  const period = 10e-9;
  const edge = 1e-9;
  const bitTrace = (b: number) => square(counts.map((n) => (n >> b) & 1), period, edge);
  const bits = [2, 1, 0].map((b) => {
    const { t, v } = bitTrace(b);
    return toLogic(t, v, 0.9, 0.18);
  });
  const segs = decodeBus(bits, "unsigned");
  const solid = segs.filter((s) => s.code !== null);
  assert.deepEqual(solid.map((s) => s.value), ["0", "1", "2", "3", "4", "5", "6", "7"]);
  // Each change passes through X while an edge is inside the band.
  assert.ok(segs.some((s) => s.value === "X"));
  assert.equal(busAt(segs, 25e-9)?.value, "2");
  assert.equal(busAt(segs, 30.5e-9)?.value, "X");
  // Contiguous and in order.
  for (let i = 1; i < segs.length; i++) assert.equal(segs[i].t0, segs[i - 1].t1);
  // Hex and signed of the same bits.
  assert.deepEqual(decodeBus(bits, "signed").filter((s) => s.code !== null).map((s) => s.value), ["0", "1", "2", "3", "-4", "-3", "-2", "-1"]);
  assert.deepEqual(decodeBus(bits, "binary").filter((s) => s.code !== null).map((s) => s.value)[5], "101");
});

test("decodeBus: neighbouring equal values merge, a bit with no samples is X", () => {
  const a: LogicSegment[] = [{ t0: 0, t1: 1, level: 1 }, { t0: 1, t1: 2, level: 1 }];
  const b: LogicSegment[] = [{ t0: 0, t1: 0.5, level: 0 }, { t0: 0.5, t1: 2, level: 0 }];
  assert.deepEqual(decodeBus([a, b], "hex").map((s) => [s.t0, s.t1, s.value]), [[0, 2, "2"]]);
  const short: LogicSegment[] = [{ t0: 0, t1: 1, level: 1 }];
  assert.deepEqual(decodeBus([a, short], "binary").map((s) => [s.t0, s.t1, s.value]), [[0, 1, "11"], [1, 2, "X"]]);
  assert.deepEqual(decodeBus([], "hex"), []);
});

test("parseBusBit reads the netlister's and the drawing's index forms", () => {
  assert.deepEqual(parseBusBit("d[3]"), { base: "d", index: 3 });
  assert.deepEqual(parseBusBit("d<12>"), { base: "d", index: 12 });
  assert.deepEqual(parseBusBit("v(d_3)"), { base: "d", index: 3 });
  assert.deepEqual(parseBusBit("v(x1.dac_10)"), { base: "x1.dac", index: 10 });
  assert.deepEqual(parseBusBit("D_0"), { base: "D", index: 0 });
  assert.deepEqual(parseBusBit("q7"), { base: "q", index: 7 });
  assert.equal(parseBusBit("vdd"), null);
  assert.equal(parseBusBit("v(out)"), null);
  assert.equal(parseBusBit("_3"), null);
});

test("orderBusBits: MSB first, one base kept together, unindexed names last", () => {
  assert.deepEqual(orderBusBits(["v(d_0)", "v(d_2)", "v(d_1)", "v(d_3)"]), ["v(d_3)", "v(d_2)", "v(d_1)", "v(d_0)"]);
  assert.deepEqual(orderBusBits(["d[1]", "en", "d[10]", "d[2]"]), ["d[10]", "d[2]", "d[1]", "en"]);
  assert.deepEqual(orderBusBits(["a_0", "b_1", "a_1", "b_0"]), ["a_1", "a_0", "b_1", "b_0"]);
});

test("busSiblings finds the other bits of a bus among the result's variables", () => {
  const vars = ["v(d_0)", "v(out)", "v(d_2)", "v(D_1)", "v(dout_0)", "v(vdd)"];
  assert.deepEqual(busSiblings("v(d_1)", vars), ["v(d_2)", "v(D_1)", "v(d_0)"]);
  assert.deepEqual(busSiblings("v(out)", vars), []);
});

test("busName names a run of bits, gaps and mixed bases", () => {
  assert.equal(busName(["D_3", "D_2", "D_1", "D_0"]), "D[3:0]");
  assert.equal(busName(["v(d_0)", "v(d_1)"]), "d[0:1]");
  assert.equal(busName(["d[3]", "d[1]", "d[0]"]), "d[3,1,0]");
  assert.equal(busName(["v(a)", "v(b)", "v(c)"]), "a…(3)");
  assert.equal(busName([]), "bus");
});

test("defaultLogicLevels: the supply's midpoint when known, else the traces' own", () => {
  const ramp = Float64Array.from([0, 0.9, 1.8, 1.8]);
  assert.deepEqual(defaultLogicLevels(ramp, [[0, 1]]), { threshold: 0.9, hysteresis: 0.18, from: "supply" });
  const own = defaultLogicLevels(null, [[0.2, 1.2], [0.4, 3.2]]);
  assert.equal(own.from, "trace");
  close(own.threshold, 1.7);
  close(own.hysteresis, 0.3);
  assert.equal(defaultLogicLevels(Float64Array.from([0, 0]), [[0, 3.3]]).threshold, 1.65, "a supply that never rises is not used");
  assert.deepEqual(defaultLogicLevels(null, []), { threshold: 0, hysteresis: 0, from: "trace" });
});

test("toLogic reads a descending sweep the same as the ascending one", () => {
  const up = toLogic([0, 0.6, 1.2, 1.8], [0, 0, 1.8, 1.8], 0.9, 0.1);
  const down = toLogic([1.8, 1.2, 0.6, 0], [1.8, 1.8, 0, 0], 0.9, 0.1);
  assert.deepEqual(down, up);
  assert.ok(down.length > 1 && down.every((s) => s.t1 >= s.t0));
});

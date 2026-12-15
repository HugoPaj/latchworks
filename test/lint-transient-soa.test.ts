// The analog lint's transient SOA grading: how long a peak stays over the rating decides between a
// brief overshoot (info) and a stress (warning), a peak past the error margin counts however brief,
// and a uic run's start is a stretch of time (1 % of the run), not a count of samples.

import assert from "node:assert/strict";
import { test } from "node:test";
import { runAnalogLint } from "../core/analog-lint.ts";
import type { Circuit } from "../core/netlist.ts";
import { loadPdk } from "../core/pdk-node.ts";

const pdk = loadPdk("sky130");
const nmos = pdk.defaultDevices.nmos!;
const rating = pdk.devices.find((d) => d.id === nmos)!.ratings.vdsMax!;

const circuit = (uic: boolean): Circuit => ({
  format: "latchworks.circuit/0",
  name: "t",
  ground: "0",
  globals: [],
  instances: [{ id: "MN", device: nmos, conn: { d: "d", g: "g", s: "0", b: "0" }, params: { w: 1, l: 0.15 } }],
  analyses: [{ type: "tran", stop: 1e-7, step: 1e-10, uic }],
});

/** The drain at 1 V, at `v` over samples [from, to). */
const lintVds = (time: Float64Array, v: number, from: number, to: number, uic = false) =>
  runAnalogLint({
    circuit: circuit(uic),
    pdk,
    transient: { time, nets: { d: Float64Array.from(time, (_, i) => (i >= from && i < to ? v : 1)), g: Float64Array.from(time, () => 0.9) } },
  }).findings.find((f) => f.rule === "soa-tran-vds");

test("a peak just over the rating for a moment is a brief overshoot; held, it is a warning", () => {
  const time = Float64Array.from({ length: 1001 }, (_, i) => i * 1e-10);
  const over = rating * 1.03;
  const brief = lintVds(time, over, 500, 503);
  assert.equal(brief?.severity, "info", brief?.message);
  assert.match(brief?.message ?? "", /a brief overshoot/);
  assert.match(brief?.message ?? "", /0\.\d+ % of the run/);
  const held = lintVds(time, over, 300, 400);
  assert.equal(held?.severity, "warning", held?.message);
  assert.match(held?.message ?? "", /for 10(\.\d+)? ns in all \(10 % of the run\)/);
  assert.doesNotMatch(held?.message ?? "", /brief/);
  // Past the error margin, however brief.
  assert.equal(lintVds(time, rating * 1.2, 500, 501)?.severity, "error");
  // Under the rating: nothing.
  assert.equal(lintVds(time, rating * 0.98, 300, 400), undefined);
});

test("a uic run's start is its first 1 % of time, however finely the simulator stepped there", () => {
  // 200 samples a picosecond apart, then 100 ps steps to 80 ns: the first 0.8 ns is the start.
  const time = Float64Array.from({ length: 1000 }, (_, i) => (i < 200 ? i * 1e-12 : 199e-12 + (i - 199) * 1e-10));
  const early = lintVds(time, rating * 1.3, 100, 101, true);
  assert.equal(early?.severity, "warning", "a peak in the start is the start, not the circuit");
  assert.match(early?.fix ?? "", /skips the DC operating point/);
  const late = lintVds(time, rating * 1.3, 600, 601, true);
  assert.equal(late?.severity, "error");
  assert.doesNotMatch(late?.fix ?? "", /skips the DC operating point/);
  // A spike at the start's last sample, then a 5 ns step: the step is not counted towards a later
  // brief peak's duration (it lies before the run the peak is judged against).
  const coarse = Float64Array.from({ length: 950 }, (_, i) => (i < 200 ? i * 1e-12 : 5e-9 + (i - 200) * 1e-10));
  const both = Float64Array.from(coarse, (_, i) => (i === 199 || i === 600 ? rating * 1.03 : 1));
  const spiked = runAnalogLint({ circuit: circuit(true), pdk, transient: { time: coarse, nets: { d: both, g: Float64Array.from(coarse, () => 0.9) } } }).findings.find((f) => f.rule === "soa-tran-vds");
  assert.equal(spiked?.severity, "info", spiked?.message);
  assert.doesNotMatch(spiked?.fix ?? "", /skips the DC operating point/);
  // Without uic the start is the circuit's like any other time.
  assert.equal(lintVds(time, rating * 1.3, 100, 101, false)?.severity, "error");
});

test("a unity-gain buffer's mismatched pair is flagged; a mirror's diode beside a device on its node is no pair", () => {
  const lint = (instances: Circuit["instances"]) => runAnalogLint({ circuit: { format: "latchworks.circuit/0", name: "t", ground: "0", globals: ["vdd"], instances, analyses: [{ type: "op" }] }, pdk }).findings.filter((f) => f.rule === "diffpair-size");
  const n = (id: string, d: string, g: string, s: string, w = 4) => ({ id, device: nmos, conn: { d, g, s, b: "0" }, params: { w, l: 0.5 } });
  // M2 has its gate on the output it drives: the buffer's inverting input.
  assert.equal(lint([n("M1", "x", "inp", "tail"), n("M2", "out", "out", "tail", 8), n("M5", "tail", "nb", "0")]).length, 1);
  assert.equal(lint([n("M1", "x", "inp", "tail"), n("M2", "out", "out", "tail"), n("M5", "tail", "nb", "0")]).length, 0);
  // MA is a mirror's diode (MB copies it on the same source): MA is no half of a pair with MC.
  const mirror = lint([n("MA", "a", "a", "s"), n("MB", "b", "a", "s"), n("MC", "c", "d", "s", 8)]);
  assert.ok(mirror.every((f) => !f.devices?.includes("MA")), JSON.stringify(mirror.map((f) => f.devices)));
  // The buffer's output also driving another NMOS's gate (on ground) leaves M2 half of the pair.
  assert.equal(lint([n("M1", "x", "inp", "tail"), n("M2", "out", "out", "tail", 8), n("M5", "tail", "nb", "0"), n("MB", "y", "out", "0")]).length, 1);
  // Two bias diodes stacked from one node are no pair.
  assert.equal(lint([n("MA", "a", "a", "s"), n("MC", "c", "c", "s", 8), n("MT", "s", "nb", "0")]).length, 0);
});

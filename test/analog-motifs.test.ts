// The motif detector on hand-written device lists: what a circuit is built of, without the motifs a
// naive reading adds (an NMOS with the opposite PMOS of a latch as a pair of its own, a tank called
// feedback) or misses (a unity-gain buffer's pair, a loop through a probe, Miller compensation with
// its nulling resistor).

import assert from "node:assert/strict";
import { test } from "node:test";
import { detectAnalogMotifs, type DigestDevice } from "../core/agent-motifs.ts";

const keys = (devices: DigestDevice[]) => detectAnalogMotifs(devices).map((m) => `${m.type}:${m.devices.join(",")}`);
const mos = (name: string, kind: "nmos" | "pmos", d: string, g: string, s: string): DigestDevice => ({ name, kind, pins: { d, g, s, b: kind === "nmos" ? "0" : "vdd" }, params: { w: 4, l: 0.5 } });

test("two cross-coupled inverters are an NMOS pair and a PMOS pair, not four pairs", () => {
  const latch = [mos("MN1", "nmos", "q", "qb", "0"), mos("MN2", "nmos", "qb", "q", "0"), mos("MP1", "pmos", "q", "qb", "vdd"), mos("MP2", "pmos", "qb", "q", "vdd")];
  const k = keys(latch);
  assert.deepEqual(k.filter((x) => x.startsWith("cross_coupled")).sort(), ["cross_coupled:MN1,MN2", "cross_coupled:MP1,MP2"]);
  assert.ok(k.includes("cmos_inverter:MN1,MP1") && k.includes("cmos_inverter:MN2,MP2"), k.join(" "));
  assert.ok(!k.some((x) => x.startsWith("feedback")), `the latch's loop is its pairs: ${k.join(" ")}`);
  // An NMOS-PMOS pair alone is still one.
  assert.deepEqual(keys([mos("MN", "nmos", "a", "b", "0"), mos("MP", "pmos", "b", "a", "vdd")]).filter((x) => x.startsWith("cross_coupled")), ["cross_coupled:MN,MP"]);
});

test("a capacitor across a cross-coupled pair is its tank, not feedback; across a stage it is", () => {
  const vco = [mos("M1", "nmos", "outp", "outn", "tail"), mos("M2", "nmos", "outn", "outp", "tail"), { name: "CT", kind: "cap", pins: { p: "outp", n: "outn" } }];
  assert.ok(!keys(vco).some((x) => x.startsWith("feedback")), keys(vco).join(" "));
  const stage = [mos("M1", "nmos", "out", "in", "0"), { name: "CF", kind: "cap", pins: { p: "out", n: "in" } }];
  assert.ok(keys(stage).includes("feedback:CF"));
});

test("a Miller capacitor with its nulling resistor in series is one compensation branch", () => {
  const two = [mos("M7", "pmos", "out", "o1", "vdd"), { name: "CC", kind: "cap", pins: { p: "o1", n: "cz" } }, { name: "RZ", kind: "res", pins: { p: "cz", n: "out" } }];
  const m = detectAnalogMotifs(two).find((x) => x.type === "feedback");
  assert.deepEqual(m?.devices, ["CC", "RZ"]);
  assert.match(m?.note ?? "", /CC \+ RZ feeds out back to o1 \(Miller compensation/);
  // A package resistor's substrate pin is no end of the branch.
  const pdkRz = [two[0], two[1], { name: "RZ", kind: "resistor", pins: { plus: "cz", minus: "out", substrate: "0" } }];
  assert.deepEqual(detectAnalogMotifs(pdkRz).find((x) => x.type === "feedback")?.devices, ["CC", "RZ"]);
  // IHP's varactor by its pin names: gates g1, g2; well w and substrate bn are no ends.
  const vk = [mos("M1", "nmos", "out", "in", "0"), { name: "CV1", kind: "capacitor", pins: { g1: "in", g2: "mid", w: "vtune", bn: "0" } }, { name: "R1", kind: "res", pins: { p: "mid", n: "out" } }];
  assert.deepEqual(detectAnalogMotifs(vk).find((x) => x.type === "feedback")?.devices, ["CV1", "R1"]);
  // A junction other devices use too is no series branch.
  assert.ok(!keys([...two, mos("MX", "nmos", "cz", "b", "0")]).some((x) => x.startsWith("feedback")));
});

test("a loop-gain probe is a wire: the divider feeds the output back through it", () => {
  const ldo: DigestDevice[] = [
    { name: "U1", kind: "opamp", pins: { inp: "fb", inn: "ref", out: "g" } },
    mos("MP", "pmos", "vout", "g", "vdd"),
    { name: "IP1", kind: "iprobe", pins: { p: "vout", n: "n5" } },
    { name: "R1", kind: "res", pins: { p: "n5", n: "fb" } },
    { name: "R2", kind: "res", pins: { p: "fb", n: "0" } },
  ];
  const m = detectAnalogMotifs(ldo).find((x) => x.type === "feedback");
  assert.deepEqual(m?.devices, ["R1"]);
  assert.deepEqual(m?.nets, ["vout", "fb"]);
});

test("a unity-gain buffer's pair is a pair; a mirror's diode is not half of one", () => {
  const buffer = [
    mos("M1", "nmos", "x", "inp", "tail"),
    mos("M2", "nmos", "out", "out", "tail"),
    mos("M3", "pmos", "x", "x", "vdd"),
    mos("M4", "pmos", "out", "x", "vdd"),
    mos("M5", "nmos", "tail", "nb", "0"),
    mos("M6", "nmos", "nb", "nb", "0"),
  ];
  const k = keys(buffer);
  assert.ok(k.includes("diff_pair:M1,M2,M5"), k.join(" "));
  assert.ok(!k.includes("diode_connected:M2"), `M2 is the pair's inverting half: ${k.join(" ")}`);
  assert.ok(k.includes("current_mirror:M3,M4") && k.includes("current_mirror:M6,M5"), k.join(" "));
  // Two diodes of one mirror on a shared node are not a pair.
  const stacked = [mos("MA", "nmos", "a", "a", "s"), mos("MB", "nmos", "b", "a", "s"), mos("MC", "nmos", "c", "d", "s")];
  assert.ok(!keys(stacked).some((x) => x.startsWith("diff_pair:MA")), keys(stacked).join(" "));
});

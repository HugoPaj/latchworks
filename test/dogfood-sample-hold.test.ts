// Fixes from taking a CMOS sample-and-hold (a transmission gate, half-size dummy switches, a MIM
// hold capacitor) on IHP SG13G2 through MCP, layout, every sign-off deck and Magic's extraction:
// the lint read the switch and its dummy, which share the hold node, as a differential pair, and
// sensitivity ranked a dummy switch and the clock inverter's PMOS (one size, one clock) as one knob.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject } from "../core/agent-ops.ts";
import { runAnalogLint } from "../core/analog-lint.ts";
import type { Project } from "../core/model/types.ts";
import type { Circuit } from "../core/netlist.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { defaultSensitivityTargets } from "../tools/mcp-tools-sim.ts";

const pdk = loadPdk("ihp-sg13g2");

const circuit = (extra: Circuit["instances"] = []): Circuit => ({
  format: "latchworks.circuit/0",
  name: "sh",
  ground: "0",
  globals: ["vdd"],
  instances: [
    { id: "V1", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 1.2 },
    { id: "VCLK", source: "voltage", conn: { p: "clk", n: "0" }, pulse: { v1: 0, v2: 1.2, delay: 5e-8, rise: 1e-10, fall: 1e-10, width: 4.5e-8, period: 1e-7 } },
    { id: "MN1", device: "sg13_lv_nmos", conn: { d: "in", g: "clk", s: "hold", b: "0" }, params: { w: 2, l: 0.13 } },
    { id: "MN2", device: "sg13_lv_nmos", conn: { d: "hold", g: "clkb", s: "hold", b: "0" }, params: { w: 1, l: 0.13 } },
    ...extra,
  ],
  analyses: [{ type: "tran", stop: 2e-7, step: 1e-10 }],
});

test("a switch and its dummy on the hold node are not a differential pair; two unequal input devices on a tail still are", () => {
  const time = Float64Array.from({ length: 200 }, (_, i) => i * 1e-9);
  const clk = Float64Array.from(time, (t) => (Math.floor((t - 5e-8) / 1e-7) >= 0 && (t - 5e-8) % 1e-7 < 4.5e-8 ? 1.2 : 0));
  const transient = { time, nets: { clk, clkb: Float64Array.from(clk, (v) => 1.2 - v), in: Float64Array.from(time, () => 0.6), hold: Float64Array.from(time, () => 0.6), vdd: Float64Array.from(time, () => 1.2) } };
  const sh = runAnalogLint({ circuit: circuit(), pdk, transient });
  assert.equal(sh.findings.find((f) => f.rule === "diffpair-size"), undefined, JSON.stringify(sh.findings.map((f) => f.message)));
  // An OTA's input pair on a biased tail, one device twice the other: still flagged.
  const ota = runAnalogLint({
    circuit: circuit([
      { id: "M1", device: "sg13_lv_nmos", conn: { d: "o1", g: "inp", s: "tail", b: "0" }, params: { w: 2, l: 0.5 } },
      { id: "M2", device: "sg13_lv_nmos", conn: { d: "o2", g: "inn", s: "tail", b: "0" }, params: { w: 4, l: 0.5 } },
    ]),
    pdk,
    transient,
  });
  assert.equal(ota.findings.find((f) => f.rule === "diffpair-size")?.devices?.join(), "M1,M2");
});

test("sensitivity keeps a dummy switch apart from a transistor of its size on the same clock; two dummies are one knob", () => {
  const empty: Project = { format: "latchworks.project/0", name: "sh", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const r = patchProject(empty, "top", [
    { op: "add_device", name: "MN1", device: "sg13_lv_nmos", params: { w: 2, l: 0.13 }, connections: { d: "in", g: "clk", s: "hold", b: "0" } },
    { op: "add_device", name: "MP2", device: "sg13_lv_pmos", params: { w: 2, l: 0.13 }, connections: { d: "hold", g: "clk", s: "hold", b: "vdd" } },
    { op: "add_device", name: "MPI", device: "sg13_lv_pmos", params: { w: 2, l: 0.13 }, connections: { d: "clkb", g: "clk", s: "vdd", b: "vdd" } },
    { op: "add_device", name: "MNI", device: "sg13_lv_nmos", params: { w: 1, l: 0.13 }, connections: { d: "clkb", g: "clk", s: "0", b: "0" } },
    // The other side's dummy of a differential S/H: the two dummies are matched.
    { op: "add_device", name: "MP3", device: "sg13_lv_pmos", params: { w: 2, l: 0.13 }, connections: { d: "holdn", g: "clk", s: "holdn", b: "vdd" } },
    { op: "add_part", kind: "pin", name: "hold", props: { dir: "out" } },
    { op: "add_part", kind: "pin", name: "holdn", props: { dir: "out" } },
    { op: "add_part", kind: "pin", name: "in", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "clk", props: { dir: "in" } },
  ], pdk, { allowErrors: true });
  const { targets } = defaultSensitivityTargets(r.cell, { pdk, project: r.project });
  assert.ok(!targets.some((t) => /MP2\+MPI|MPI\+MP2/.test(t)), targets.join(" "));
  assert.ok(targets.some((t) => /^MP2\+MP3\.w$/.test(t)), targets.join(" "));
  assert.ok(targets.includes("MPI.w"), targets.join(" "));
});

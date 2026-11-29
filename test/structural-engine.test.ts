// Native ngspice 47 end-to-end verification of Section 2 (Virtuoso Schematic XL Parity):
// 1. Design variables (.param), parameter expressions, parameterized blocks, and sweeping a variable
// 2. Explicit power & ground pins for multi-domain (AVDD/DVDD/AVSS) isolated blocks
// 3. Buses & iterated instances (Xinv<3:0> on in[3:0] -> out[3:0] with bit taps)
// 4. Multi-view cells (switching a block between schematic, behavioral Verilog, and extracted PEX SPICE)
// 5. Hierarchical internal net probing (probeNets: ["x1.mid"]) & external .subckt library import
// 6. Xschem export -> import -> real ngspice simulation round-trip

import assert from "node:assert/strict";
import { test } from "node:test";
import { crossings } from "../core/measure.ts";
import { buildNetlist } from "../core/netlist.ts";
import { runNetlist } from "../core/ngspice.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { parseSpiceSubckts } from "../core/subckt.ts";
import { toCircuit } from "../app/src/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { planRuns } from "../app/src/model/run.ts";
import { defaultSim, uid, type Cell, type Project } from "../app/src/model/types.ts";
import { exportXschem, importXschem } from "../app/src/model/xschem.ts";

const pdkId = listPdkIds()[0];
const pdk = loadPdk(pdkId);
const vdd = pdk.supplies[pdk.defaultSupply].nominal;
const corner = pdk.simulator.ngspice.defaultCorner;

function opVoltage(netlist: string, node: string): number {
  const plot = runNetlist(netlist, pdk).plots[0];
  const idx = plot.variables.findIndex((v) => v.name.toLowerCase() === `v(${node.toLowerCase()})`);
  assert.ok(idx >= 0, `node v(${node}) saved (have: ${plot.variables.map((v) => v.name).join(", ")})`);
  return plot.data[idx][0];
}

// ---------- 1. Design variables, parameterized blocks & variable sweeps ----------

test("design variables, parameterized block overrides, and var: sweeps simulate accurately in ngspice", () => {
  // Parameterized resistive divider block: Vout = Vin * r_bot / (r_top + r_bot)
  const divCell: Cell = {
    id: "c_div",
    name: "vdiv",
    params: { r_top: "1k", r_bot: "1k" },
    parts: [
      { id: "p_in", kind: "pin", dir: "in", name: "in", x: 0, y: 0, rot: 0, flip: false },
      { id: "p_out", kind: "pin", dir: "out", name: "out", x: 100, y: 60, rot: 0, flip: false },
      { id: "p_rt", kind: "res", name: "R1", value: 1000, valueExpr: "r_top * k_scale", x: 100, y: 30, rot: 0, flip: false },
      { id: "p_rb", kind: "res", name: "R2", value: 1000, valueExpr: "r_bot", x: 100, y: 90, rot: 0, flip: false },
      { id: "p_g", kind: "gnd", name: "", x: 100, y: 120, rot: 0, flip: false },
    ],
    wires: [
      { id: "w1", x1: 0, y1: 0, x2: 100, y2: 0 },
    ],
    sim: defaultSim(),
  };
  // Top bench places two instances of vdiv with DIFFERENT r_bot overrides:
  //   X1: r_bot = 1k, r_top = 1k * k_scale -> with k_scale=1: V(o1) = 1.0 V; with k_scale=3: V(o1) = 0.5 V
  //   X2: r_bot = 3k, r_top = 1k * k_scale -> with k_scale=1: V(o2) = 1.5 V; with k_scale=3: V(o2) = 1.0 V
  const top: Cell = {
    id: "c_top",
    name: "top",
    parts: [
      { id: "vs", kind: "vsource", name: "V1", wave: { type: "dc", v: 2.0 }, x: 0, y: 100, rot: 0, flip: false },
      { id: "g1", kind: "gnd", name: "", x: 0, y: 130, rot: 0, flip: false },
      { id: "li", kind: "label", name: "vin", x: 0, y: 70, rot: 0, flip: false },
      { id: "x1", kind: "block", cell: "c_div", name: "X1", blockParams: { r_bot: "1k" }, x: 200, y: 100, rot: 0, flip: false },
      { id: "lx1i", kind: "label", name: "vin", x: 140, y: 100, rot: 0, flip: false },
      { id: "lx1o", kind: "label", name: "o1", x: 260, y: 100, rot: 0, flip: false },
      { id: "x2", kind: "block", cell: "c_div", name: "X2", blockParams: { r_bot: "3k" }, x: 200, y: 240, rot: 0, flip: false },
      { id: "lx2i", kind: "label", name: "vin", x: 140, y: 240, rot: 0, flip: false },
      { id: "lx2o", kind: "label", name: "o2", x: 260, y: 240, rot: 0, flip: false },
    ],
    wires: [],
    sim: { tran: false, stop: 1e-9, step: 1e-10, op: true, sweep: { on: true, target: "var:k_scale", start: 1, stop: 3, count: 2, scale: "lin" } },
  };
  const project: Project = {
    format: "latchworks.project/0",
    name: "param_test",
    pdk: { id: pdk.id, version: pdk.version },
    corner,
    params: { k_scale: "1" },
    cells: [divCell, top],
  };

  const plan = planRuns(top, { pdk, project }, { corner });
  assert.equal(plan.runs.length, 2);
  // Step 0: k_scale = 1 -> o1 = 1.0 V, o2 = 1.5 V
  assert.ok(Math.abs(opVoltage(plan.runs[0].netlist, "o1") - 1.0) < 1e-4);
  assert.ok(Math.abs(opVoltage(plan.runs[0].netlist, "o2") - 1.5) < 1e-4);
  // Step 1: k_scale = 3 -> o1 = 0.5 V, o2 = 1.0 V
  assert.ok(Math.abs(opVoltage(plan.runs[1].netlist, "o1") - 0.5) < 1e-4);
  assert.ok(Math.abs(opVoltage(plan.runs[1].netlist, "o2") - 1.0) < 1e-4);
});

// ---------- 2. Explicit power & ground pins (multi-domain isolated rails) ----------

test("explicit power and ground pins isolate separate AVDD/DVDD/AVSS supply domains in ngspice", () => {
  // Reusable CMOS inverter block with EXPLICIT power (vp) and ground (vn) pins!
  const inv: Cell = {
    id: "c_inv_iso",
    name: "inv_iso",
    parts: [
      { id: "mp", kind: "device", device: pdk.defaultDevices.pmos, name: "MP1", x: 100, y: 100, rot: 0, flip: false },
      { id: "mn", kind: "device", device: pdk.defaultDevices.nmos, name: "MN1", x: 100, y: 200, rot: 0, flip: false },
      { id: "pin_in", kind: "pin", dir: "in", name: "a", x: 40, y: 150, rot: 0, flip: false },
      { id: "pin_out", kind: "pin", dir: "out", name: "y", x: 160, y: 150, rot: 0, flip: false },
      { id: "pin_vp", kind: "pin", dir: "power", name: "vp", x: 100, y: 40, rot: 0, flip: false },
      { id: "pin_vn", kind: "pin", dir: "ground", name: "vn", x: 100, y: 260, rot: 0, flip: false },
    ],
    wires: [
      { id: "w1", x1: 100, y1: 40, x2: 100, y2: 70 },
      { id: "w2", x1: 120, y1: 100, x2: 120, y2: 40 },
      { id: "w3", x1: 120, y1: 40, x2: 100, y2: 40 },
      { id: "w4", x1: 100, y1: 130, x2: 100, y2: 170 },
      { id: "w5", x1: 100, y1: 150, x2: 160, y2: 150 },
      { id: "w6", x1: 100, y1: 230, x2: 100, y2: 260 },
      { id: "w7", x1: 120, y1: 200, x2: 120, y2: 260 },
      { id: "w8", x1: 120, y1: 260, x2: 100, y2: 260 },
      { id: "w9", x1: 70, y1: 100, x2: 70, y2: 200 },
      { id: "w10", x1: 40, y1: 150, x2: 70, y2: 150 },
    ],
    sim: defaultSim(),
  };

  // Top sheet instantiates inv_iso TWICE:
  //   X1 powered by AVDD = vdd and elevated AVSS = 0.2 V, input = AVSS (LOW) -> out1 = AVDD (vdd)
  //   X2 powered by DVDD = 0.7 * vdd and GND = 0 V, input = 0 V (LOW) -> out2 = DVDD (0.7 * vdd)
  //   X3 powered by AVDD = vdd and AVSS = 0.2 V, input = AVDD (HIGH) -> out3 = AVSS (0.2 V)!
  const avdd = vdd;
  const dvdd = Number((vdd * 0.7).toFixed(2));
  const avss = 0.2;
  const top: Cell = {
    id: "c_top_iso",
    name: "multi_domain",
    parts: [
      { id: "v_a", kind: "vsource", name: "VAVDD", wave: { type: "dc", v: avdd }, x: 0, y: 100, rot: 0, flip: false },
      { id: "ga", kind: "gnd", name: "", x: 0, y: 130, rot: 0, flip: false },
      { id: "la", kind: "label", name: "avdd", x: 0, y: 70, rot: 0, flip: false },

      { id: "v_d", kind: "vsource", name: "VDVDD", wave: { type: "dc", v: dvdd }, x: 60, y: 100, rot: 0, flip: false },
      { id: "gd", kind: "gnd", name: "", x: 60, y: 130, rot: 0, flip: false },
      { id: "ld", kind: "label", name: "dvdd", x: 60, y: 70, rot: 0, flip: false },

      { id: "v_s", kind: "vsource", name: "VAVSS", wave: { type: "dc", v: avss }, x: 120, y: 100, rot: 0, flip: false },
      { id: "gs", kind: "gnd", name: "", x: 120, y: 130, rot: 0, flip: false },
      { id: "ls", kind: "label", name: "avss", x: 120, y: 70, rot: 0, flip: false },

      // X1: input=avss, vp=avdd, vn=avss -> out1 = avdd
      { id: "x1", kind: "block", cell: "c_inv_iso", name: "X1", x: 300, y: 100, rot: 0, flip: false },
      { id: "x1a", kind: "label", name: "avss", x: 240, y: 100, rot: 0, flip: false },
      { id: "x1y", kind: "label", name: "out1", x: 360, y: 100, rot: 0, flip: false },
      { id: "x1p", kind: "label", name: "avdd", x: 300, y: 60, rot: 0, flip: false },
      { id: "x1n", kind: "label", name: "avss", x: 300, y: 140, rot: 0, flip: false },

      // X2: input=0, vp=dvdd, vn=0 -> out2 = dvdd
      { id: "x2", kind: "block", cell: "c_inv_iso", name: "X2", x: 500, y: 100, rot: 0, flip: false },
      { id: "x2a", kind: "gnd", name: "", x: 440, y: 100, rot: 0, flip: false },
      { id: "x2y", kind: "label", name: "out2", x: 560, y: 100, rot: 0, flip: false },
      { id: "x2p", kind: "label", name: "dvdd", x: 500, y: 60, rot: 0, flip: false },
      { id: "x2n", kind: "gnd", name: "", x: 500, y: 140, rot: 0, flip: false },

      // X3: input=avdd, vp=avdd, vn=avss -> out3 = avss (0.2 V, NOT 0 V!)
      { id: "x3", kind: "block", cell: "c_inv_iso", name: "X3", x: 700, y: 100, rot: 0, flip: false },
      { id: "x3a", kind: "label", name: "avdd", x: 640, y: 100, rot: 0, flip: false },
      { id: "x3y", kind: "label", name: "out3", x: 760, y: 100, rot: 0, flip: false },
      { id: "x3p", kind: "label", name: "avdd", x: 700, y: 60, rot: 0, flip: false },
      { id: "x3n", kind: "label", name: "avss", x: 700, y: 140, rot: 0, flip: false },
    ],
    wires: [],
    sim: { tran: false, stop: 1e-9, step: 1e-10, op: true },
  };
  const project: Project = { format: "latchworks.project/0", name: "iso", pdk: { id: pdk.id, version: pdk.version }, corner, cells: [inv, top] };
  const net = buildNetlist(toCircuit(top, { pdk, project }).circuit, pdk, { corner });
  assert.ok(Math.abs(opVoltage(net, "out1") - avdd) < 0.02, `out1=${opVoltage(net, "out1")} vs ${avdd}`);
  assert.ok(Math.abs(opVoltage(net, "out2") - dvdd) < 0.02, `out2=${opVoltage(net, "out2")} vs ${dvdd}`);
  assert.ok(Math.abs(opVoltage(net, "out3") - avss) < 0.02, `out3=${opVoltage(net, "out3")} vs ${avss}`);
});

// ---------- 3. Buses & Iterated Instances (Xinv<3:0>) ----------

test("4-bit iterated inverter array Xinv<3:0> on buses in[3:0] -> out[3:0] simulates in ngspice", () => {
  const inv: Cell = {
    id: "c_inv",
    name: "inv1",
    parts: [
      { id: "mp", kind: "device", device: pdk.defaultDevices.pmos, name: "MP1", x: 100, y: 100, rot: 0, flip: false },
      { id: "mn", kind: "device", device: pdk.defaultDevices.nmos, name: "MN1", x: 100, y: 200, rot: 0, flip: false },
      { id: "vd", kind: "vdd", supply: pdk.defaultSupply, name: "", x: 100, y: 40, rot: 0, flip: false },
      { id: "gn", kind: "gnd", name: "", x: 100, y: 260, rot: 0, flip: false },
      { id: "pa", kind: "pin", dir: "in", name: "a", x: 40, y: 150, rot: 0, flip: false },
      { id: "py", kind: "pin", dir: "out", name: "y", x: 160, y: 150, rot: 0, flip: false },
    ],
    wires: [
      { id: "w1", x1: 100, y1: 40, x2: 100, y2: 70 },
      { id: "w2", x1: 120, y1: 100, x2: 120, y2: 40 },
      { id: "w3", x1: 120, y1: 40, x2: 100, y2: 40 },
      { id: "w4", x1: 100, y1: 130, x2: 100, y2: 170 },
      { id: "w5", x1: 100, y1: 150, x2: 160, y2: 150 },
      { id: "w6", x1: 100, y1: 230, x2: 100, y2: 260 },
      { id: "w7", x1: 120, y1: 200, x2: 120, y2: 260 },
      { id: "w8", x1: 120, y1: 260, x2: 100, y2: 260 },
      { id: "w9", x1: 70, y1: 100, x2: 70, y2: 200 },
      { id: "w10", x1: 40, y1: 150, x2: 70, y2: 150 },
    ],
    sim: defaultSim(),
  };
  // Drive bit taps in[3]=vdd, in[2]=0, in[1]=vdd, in[0]=0 into iterated block Xinv<3:0> -> out[3:0]
  const top: Cell = {
    id: "c_bus_top",
    name: "bus_top",
    parts: [
      { id: "v3", kind: "vsource", name: "V3", wave: { type: "dc", v: vdd }, x: 0, y: 100, rot: 0, flip: false },
      { id: "g3", kind: "gnd", name: "", x: 0, y: 130, rot: 0, flip: false },
      { id: "l3", kind: "label", name: "in[3]", x: 0, y: 70, rot: 0, flip: false },

      { id: "v2", kind: "vsource", name: "V2", wave: { type: "dc", v: 0 }, x: 50, y: 100, rot: 0, flip: false },
      { id: "g2", kind: "gnd", name: "", x: 50, y: 130, rot: 0, flip: false },
      { id: "l2", kind: "label", name: "in[2]", x: 50, y: 70, rot: 0, flip: false },

      { id: "v1", kind: "vsource", name: "V1", wave: { type: "dc", v: vdd }, x: 100, y: 100, rot: 0, flip: false },
      { id: "g1", kind: "gnd", name: "", x: 100, y: 130, rot: 0, flip: false },
      { id: "l1", kind: "label", name: "in[1]", x: 100, y: 70, rot: 0, flip: false },

      { id: "v0", kind: "vsource", name: "V0", wave: { type: "dc", v: 0 }, x: 150, y: 100, rot: 0, flip: false },
      { id: "g0", kind: "gnd", name: "", x: 150, y: 130, rot: 0, flip: false },
      { id: "l0", kind: "label", name: "in[0]", x: 150, y: 70, rot: 0, flip: false },

      { id: "xb", kind: "block", cell: "c_inv", name: "Xinv<3:0>", x: 300, y: 100, rot: 0, flip: false },
      { id: "bi", kind: "label", name: "in[3:0]", x: 240, y: 100, rot: 0, flip: false },
      { id: "bo", kind: "label", name: "out[3:0]", x: 360, y: 100, rot: 0, flip: false },
    ],
    wires: [],
    sim: { tran: false, stop: 1e-9, step: 1e-10, op: true },
  };
  const project: Project = { format: "latchworks.project/0", name: "bus", pdk: { id: pdk.id, version: pdk.version }, corner, cells: [inv, top] };
  const net = buildNetlist(toCircuit(top, { pdk, project }).circuit, pdk, { corner });
  assert.ok(opVoltage(net, "out_3") < 0.05, "out[3] = LOW");
  assert.ok(opVoltage(net, "out_2") > 0.95 * vdd, "out[2] = HIGH");
  assert.ok(opVoltage(net, "out_1") < 0.05, "out[1] = LOW");
  assert.ok(opVoltage(net, "out_0") > 0.95 * vdd, "out[0] = HIGH");
});

// ---------- 4. Multi-view cells (Schematic vs. Behavioral Verilog vs. Extracted PEX SPICE) ----------

test("multi-view block switches seamlessly between schematic, behavioral Verilog, and extracted PEX SPICE in ngspice", () => {
  const inv: Cell = {
    id: "c_mv_inv",
    name: "mv_inv",
    parts: [
      { id: "mp", kind: "device", device: pdk.defaultDevices.pmos, name: "MP1", x: 100, y: 100, rot: 0, flip: false },
      { id: "mn", kind: "device", device: pdk.defaultDevices.nmos, name: "MN1", x: 100, y: 200, rot: 0, flip: false },
      { id: "vd", kind: "vdd", supply: pdk.defaultSupply, name: "", x: 100, y: 40, rot: 0, flip: false },
      { id: "gn", kind: "gnd", name: "", x: 100, y: 260, rot: 0, flip: false },
      { id: "pa", kind: "pin", dir: "in", name: "a", x: 40, y: 150, rot: 0, flip: false },
      { id: "py", kind: "pin", dir: "out", name: "y", x: 160, y: 150, rot: 0, flip: false },
    ],
    wires: [
      { id: "w1", x1: 100, y1: 40, x2: 100, y2: 70 },
      { id: "w2", x1: 120, y1: 100, x2: 120, y2: 40 },
      { id: "w3", x1: 120, y1: 40, x2: 100, y2: 40 },
      { id: "w4", x1: 100, y1: 130, x2: 100, y2: 170 },
      { id: "w5", x1: 100, y1: 150, x2: 160, y2: 150 },
      { id: "w6", x1: 100, y1: 230, x2: 100, y2: 260 },
      { id: "w7", x1: 120, y1: 200, x2: 120, y2: 260 },
      { id: "w8", x1: 120, y1: 260, x2: 100, y2: 260 },
      { id: "w9", x1: 70, y1: 100, x2: 70, y2: 200 },
      { id: "w10", x1: 40, y1: 150, x2: 70, y2: 150 },
    ],
    sim: defaultSim(),
    views: [
      { id: "v_beh", name: "behavioral", kind: "behavioral", code: "module mv_inv(input a, output y); assign y = ~a; endmodule" },
      {
        id: "v_pex",
        name: "extracted",
        kind: "extracted",
        // Post-layout PEX view with heavy RC delay (R=10k, C=50f -> tau = 500 ps)
        code: `.subckt mv_inv_pex a y\nB1 _raw 0 V = ${vdd} * (v(a) < ${vdd / 2} ? 1 : 0)\nRpar _raw y 10k\nCpar y 0 50f\n.ends mv_inv_pex`,
      },
    ],
  };

  const runWithView = (view?: string) => {
    const bench: Cell = {
      id: "c_mv_bench",
      name: "mv_bench",
      parts: [
        { id: "v1", kind: "vsource", name: "V1", wave: { type: "pulse", v1: 0, v2: vdd, delay: 1e-9, rise: 20e-12, fall: 20e-12, width: 3e-9, period: 8e-9 }, x: 0, y: 100, rot: 0, flip: false },
        { id: "g1", kind: "gnd", name: "", x: 0, y: 130, rot: 0, flip: false },
        { id: "l1", kind: "label", name: "in", x: 0, y: 70, rot: 0, flip: false },
        { id: "x1", kind: "block", cell: "c_mv_inv", name: "X1", ...(view ? { view } : {}), x: 200, y: 100, rot: 0, flip: false },
        { id: "li", kind: "label", name: "in", x: 140, y: 100, rot: 0, flip: false },
        { id: "lo", kind: "label", name: "out", x: 260, y: 100, rot: 0, flip: false },
      ],
      wires: [],
      sim: { tran: true, stop: 4e-9, step: 10e-12, op: false },
    };
    const project: Project = { format: "latchworks.project/0", name: "mv", pdk: { id: pdk.id, version: pdk.version }, corner, cells: [inv, bench] };
    const net = buildNetlist(toCircuit(bench, { pdk, project }).circuit, pdk, { corner });
    const plot = runNetlist(net, pdk).plots[0];
    const t = plot.data[0];
    const vin = plot.data[plot.variables.findIndex((v) => v.name === "v(in)")];
    const vout = plot.data[plot.variables.findIndex((v) => v.name === "v(out)")];
    const tin = crossings(t, vin, vdd / 2).find((c) => c.direction === "rise")!.time;
    const tout = crossings(t, vout, vdd / 2).find((c) => c.direction === "fall")!.time;
    return tout - tin;
  };

  const dSch = runWithView(undefined);
  const dBeh = runWithView("v_beh");
  const dPex = runWithView("v_pex");
  assert.ok(dSch > 0 && dSch < 200e-12, `schematic tpHL=${dSch}`);
  assert.ok(dBeh > 0 && dBeh < 100e-12, `behavioral tpHL=${dBeh}`);
  assert.ok(dPex > 250e-12 && dPex > dSch * 2, `extracted PEX view should be slower: PEX=${dPex} vs Sch=${dSch}`);
});

// ---------- 5. Hierarchical probing (probeNets) & external .subckt library ----------

test("hierarchical probeNets saves internal block node v(xx1.mid) and external .subckt simulates in ngspice", () => {
  // 2-stage resistive ladder block with truly internal node "mid" (not exposed as a port!):
  //   a --(R1=1k)-- mid --(R2=1k)-- y --(R3=2k)-- gnd
  //   With V(a) = 4 V: total R = 4k, I = 1 mA -> V(mid) = 3.0 V, V(y) = 2.0 V!
  const sub: Cell = {
    id: "c_stage",
    name: "two_stage",
    parts: [
      { id: "r1", kind: "res", name: "R1", value: 1000, x: 100, y: 100, rot: 0, flip: false },
      { id: "r2", kind: "res", name: "R2", value: 1000, x: 100, y: 180, rot: 0, flip: false },
      { id: "r3", kind: "res", name: "R3", value: 2000, x: 100, y: 260, rot: 0, flip: false },
      { id: "pa", kind: "pin", dir: "in", name: "a", x: 100, y: 70, rot: 0, flip: false },
      { id: "lm", kind: "label", name: "mid", x: 100, y: 140, rot: 0, flip: false },
      { id: "py", kind: "pin", dir: "out", name: "y", x: 160, y: 220, rot: 0, flip: false },
      { id: "g", kind: "gnd", name: "", x: 100, y: 290, rot: 0, flip: false },
    ],
    wires: [
      { id: "w1", x1: 100, y1: 130, x2: 100, y2: 150 },
      { id: "w2", x1: 100, y1: 210, x2: 100, y2: 230 },
      { id: "w3", x1: 100, y1: 220, x2: 160, y2: 220 },
    ],
    sim: defaultSim(),
  };

  // External imported SPICE .subckt with parameter override!
  const [parsedLib] = parseSpiceSubckts(`.subckt ext_atten in out params: r1=1k r2=1k\nRa in out {r1}\nRb out 0 {r2}\n.ends ext_atten`);
  const libId = uid("lib");

  const top: Cell = {
    id: "c_hier_top",
    name: "hier_top",
    parts: [
      { id: "v1", kind: "vsource", name: "V1", wave: { type: "dc", v: 4.0 }, x: 0, y: 100, rot: 0, flip: false },
      { id: "g1", kind: "gnd", name: "", x: 0, y: 130, rot: 0, flip: false },
      { id: "l1", kind: "label", name: "in", x: 0, y: 70, rot: 0, flip: false },
      { id: "x1", kind: "block", cell: "c_stage", name: "X1", x: 200, y: 100, rot: 0, flip: false },
      { id: "li", kind: "label", name: "in", x: 140, y: 100, rot: 0, flip: false },
      { id: "nc", kind: "noconn", name: "", x: 260, y: 100, rot: 0, flip: false },
      { id: "xext", kind: "extsubckt", subcktId: libId, name: "XEXT", blockParams: { r1: "1k", r2: "3k" }, x: 200, y: 240, rot: 0, flip: false },
      { id: "lei", kind: "label", name: "in", x: 140, y: 240, rot: 0, flip: false },
      { id: "leo", kind: "label", name: "ext_out", x: 260, y: 240, rot: 0, flip: false },
    ],
    wires: [],
    sim: { tran: false, stop: 1e-9, step: 1e-10, op: true, probeNets: ["xx1.mid"] },
  };
  const project: Project = {
    format: "latchworks.project/0",
    name: "hier",
    pdk: { id: pdk.id, version: pdk.version },
    corner,
    libraries: [{ id: libId, name: parsedLib.name, ports: parsedLib.ports, params: parsedLib.params, raw: parsedLib.raw }],
    cells: [sub, top],
  };

  const net = buildNetlist(toCircuit(top, { pdk, project }).circuit, pdk, { corner, save: "nets" });
  assert.ok(net.includes("v(xx1.mid)"), "probeNets emits selective hierarchical .save");
  assert.ok(Math.abs(opVoltage(net, "xx1.mid") - 3.0) < 1e-4, "internal hierarchical node v(xx1.mid) = 3.0 V");
  assert.ok(Math.abs(opVoltage(net, "ext_out") - 3.0) < 1e-4, "external .subckt with r1=1k r2=3k on 4V gives 3.0 V");
});

// ---------- 6. Xschem Export -> Import -> Real ngspice Simulation Round-Trip ----------

test("xschem exported inverter imports back and simulates identically in ngspice", () => {
  const orig = inverterCell(pdk);
  const proj: Project = { format: "latchworks.project/0", name: "xs_rt", pdk: { id: pdk.id, version: pdk.version }, corner, cells: [orig] };
  const files = exportXschem(orig, { pdk, project: proj });
  const { cells } = importXschem(files, pdk);
  assert.equal(cells.length, 1);
  const imp = cells[0];
  const impProj: Project = { ...proj, cells: [imp] };
  const net = buildNetlist(toCircuit(imp, { pdk, project: impProj }).circuit, pdk, { corner });
  const plot = runNetlist(net, pdk).plots[0];
  const vin = plot.data[plot.variables.findIndex((v) => v.name === "v(in)")];
  const vout = plot.data[plot.variables.findIndex((v) => v.name === "v(out)")];
  assert.ok(vin && vout, "imported inverter produces v(in) and v(out)");
  // Check inversion at high and low input states
  let sawHighInLowOut = false;
  let sawLowInHighOut = false;
  for (let i = 0; i < vin.length; i++) {
    if (vin[i] > 0.9 * vdd && vout[i] < 0.1 * vdd) sawHighInLowOut = true;
    if (vin[i] < 0.1 * vdd && vout[i] > 0.9 * vdd) sawLowInHighOut = true;
  }
  assert.ok(sawHighInLowOut && sawLowInHighOut, "imported xschem inverter cleanly inverts in ngspice");
});

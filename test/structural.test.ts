// Unit tests for Section 2 (Virtuoso Schematic XL Parity):
// buses & iterated instances, external .subckt parser, design variables & expressions,
// custom symbols & multi-view persistence, explicit power/ground pins & noconn checks,
// and xschem .sch/.sym import.

import assert from "node:assert/strict";
import { test } from "node:test";
import { expandBusExpr, isBusName, parseIteratedName, sliceBusForInstance, spiceNetName } from "../core/bus.ts";
import { evalExpr } from "../core/expr.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { evalParamExpr, parseSpiceSubckts, resolveDesignVars } from "../core/subckt.ts";
import { runChecks } from "../core/model/checks.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import { fromFiles, toFiles } from "../app/src/model/files.ts";
import { arrangeSymbol, blockLayout, buildSymbolPreset, cellPorts, pinLeadEnd, pinSideOf, presetSides, type PinSide, type Port } from "../core/model/symbols.ts";
import { defaultSim, type Cell, type Project } from "../core/model/types.ts";
import { exportXschem, importXschem } from "../core/model/xschem.ts";

const pdk = loadPdk("sky130");

test("bus algebra expands ranges, strides, concatenations, replications, and iterated names", () => {
  assert.deepEqual(expandBusExpr("DATA[3:0]"), ["data[3]", "data[2]", "data[1]", "data[0]"]);
  assert.deepEqual(expandBusExpr("bus<0:2>"), ["bus[0]", "bus[1]", "bus[2]"]);
  assert.deepEqual(expandBusExpr("even[6:0:2]"), ["even[6]", "even[4]", "even[2]", "even[0]"]);
  assert.deepEqual(expandBusExpr("A[1:0],B[0:1],EN"), ["a[1]", "a[0]", "b[0]", "b[1]", "en"]);
  assert.deepEqual(expandBusExpr("3*VDD"), ["vdd", "vdd", "vdd"]);
  assert.deepEqual(expandBusExpr("2*(a,b)"), ["a", "b", "a", "b"]);
  assert.equal(isBusName("data[3:0]"), true);
  assert.equal(isBusName("data[2]"), false);
  assert.equal(spiceNetName("data[3]"), "data_3");
  assert.equal(spiceNetName("0"), "0");

  const it = parseIteratedName("Xbuf<3:0>");
  assert.equal(it.base, "Xbuf");
  assert.deepEqual(it.indices, [3, 2, 1, 0]);
  assert.equal(it.count, 4);

  assert.deepEqual(sliceBusForInstance("data[3:0]", 4, 1), ["data[3]", "data[2]", "data[1]", "data[0]"]);
  assert.deepEqual(sliceBusForInstance("vdd", 4, 1), ["vdd", "vdd", "vdd", "vdd"]);
  assert.throws(() => sliceBusForInstance("data[2:0]", 4, 1), /width mismatch/i);
});

test("parseSpiceSubckts handles continuations, params:, comments, and multiple subcircuits", () => {
  const spice = `
* Standard cell library
.subckt inv_x1 a y
+ vdd vss params: wn=0.5 wp=1.0
M1 y a vss vss nfet w=wn
M2 y a vdd vdd pfet w=wp
.ends inv_x1

.subckt buf_x1 a y vdd vss ; inline comment
X1 a m vdd vss inv_x1
X2 m y vdd vss inv_x1
.ends
  `;
  const list = parseSpiceSubckts(spice);
  assert.equal(list.length, 2);
  assert.equal(list[0].name, "inv_x1");
  assert.deepEqual(list[0].ports, ["a", "y", "vdd", "vss"]);
  assert.deepEqual(list[0].params, { wn: "0.5", wp: "1.0" });
  assert.equal(list[1].name, "buf_x1");
  assert.deepEqual(list[1].ports, ["a", "y", "vdd", "vss"]);
});

test("resolveDesignVars evaluates dependent expressions with SI suffixes out of order", () => {
  const { values, errors } = resolveDesignVars(
    { wp: "2 * wn", wn: "0.5", cload: "100f", rbias: "2.5k" },
    evalExpr,
  );
  assert.deepEqual(errors, {});
  assert.equal(values.wn, 0.5);
  assert.equal(values.wp, 1.0);
  assert.ok(Math.abs(values.cload - 100e-15) < 1e-24);
  assert.equal(values.rbias, 2500);
  assert.ok(Math.abs(evalParamExpr("wp + 0.25", values, evalExpr) - 1.25) < 1e-12);

  const bad = resolveDesignVars({ a: "b + 1", b: "a + 1" }, evalExpr);
  assert.ok("a" in bad.errors && "b" in bad.errors);
});

test("custom symbols, multi-view cells, project params, and libraries round-trip through project files", () => {
  const cell: Cell = {
    id: "c_amp",
    name: "ota",
    parts: [
      { id: "p1", kind: "pin", dir: "in", name: "inp", x: 0, y: 0, rot: 0, flip: false },
      { id: "p2", kind: "pin", dir: "in", name: "inn", x: 0, y: 20, rot: 0, flip: false },
      { id: "p3", kind: "pin", dir: "out", name: "out", x: 100, y: 10, rot: 0, flip: false },
      { id: "p4", kind: "pin", dir: "power", name: "avdd", x: 50, y: -40, rot: 0, flip: false },
      { id: "p5", kind: "pin", dir: "ground", name: "avss", x: 50, y: 60, rot: 0, flip: false },
    ],
    wires: [],
    sim: defaultSim(),
    params: { w_in: "2", l_in: "0.5" },
    views: [
      { id: "v_pex", name: "extracted", kind: "extracted", code: ".subckt ota_pex inp inn out avdd avss\nR1 inp out 1k\n.ends" },
    ],
  };
  const ports = cellPorts(cell);
  assert.deepEqual(ports.map((p) => `${p.dir}:${p.name}`), ["in:inp", "in:inn", "out:out", "power:avdd", "ground:avss"]);
  const sym = buildSymbolPreset("opamp", ports);
  cell.symbol = sym;
  const lay = blockLayout(cell);
  assert.equal(lay.custom, true);
  assert.equal(lay.pins.length, 5);

  const proj: Project = {
    format: "latchworks.project/0",
    name: "sec2",
    pdk: { id: pdk.id, version: pdk.version },
    corner: pdk.simulator.ngspice.defaultCorner,
    params: { wn: "0.5", wp: "2*wn" },
    libraries: [{ id: "lib1", name: "my_cell", ports: ["a", "y"], raw: ".subckt my_cell a y\nR1 a y 1k\n.ends" }],
    cells: [cell],
  };
  const restored = fromFiles(toFiles(proj));
  assert.deepEqual(restored.params, proj.params);
  assert.deepEqual(restored.libraries, proj.libraries);
  assert.deepEqual(restored.cells[0].params, cell.params);
  assert.deepEqual(restored.cells[0].symbol, cell.symbol);
  assert.deepEqual(restored.cells[0].views, cell.views);
});

test("explicit power/ground pins stay local ports and noconn suppresses unconnected-pin errors", () => {
  const cell: Cell = {
    id: "c_iso",
    name: "iso_res",
    parts: [
      { id: "p_r", kind: "res", name: "R1", value: 1000, x: 100, y: 100, rot: 0, flip: false },
      { id: "p_vdd", kind: "pin", dir: "power", name: "avdd", x: 100, y: 70, rot: 0, flip: false },
      { id: "p_vss", kind: "pin", dir: "ground", name: "avss", x: 100, y: 130, rot: 0, flip: false },
      // Second resistor with one end explicitly marked no-connect
      { id: "p_r2", kind: "res", name: "R2", value: 1000, x: 200, y: 100, rot: 0, flip: false },
      { id: "p_l", kind: "label", name: "avdd", x: 200, y: 70, rot: 0, flip: false },
      { id: "p_nc", kind: "noconn", name: "", x: 200, y: 130, rot: 0, flip: false },
    ],
    wires: [],
    sim: defaultSim(),
  };
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: "tt", cells: [cell] };
  const issues = runChecks(cell, { pdk, project });
  const errors = issues.filter((i) => i.severity === "error");
  assert.deepEqual(errors, [], `expected 0 errors (got: ${errors.map((e) => e.title).join("; ")})`);
  const { circuit } = toCircuit(cell, { pdk, project });
  assert.equal(circuit.globals?.length ?? 0, 0, "explicit power/ground pins do not register global supplies");
});

test("importXschem round-trips exported hierarchical schematics and imports drawn xschem wires", () => {
  const nand = nand2Cell(pdk);
  const bench = nand2BenchCell(nand);
  const proj: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: "tt", cells: [nand, bench] };
  const exported = exportXschem(bench, { pdk, project: proj });
  const imported = importXschem(exported, pdk);
  assert.equal(imported.cells.length, 2);
  const impNand = imported.cells.find((c) => c.name === "nand2")!;
  const impBench = imported.cells.find((c) => c.name === "bench")!;
  assert.ok(impNand && impBench);
  assert.equal(impNand.parts.filter((p) => p.kind === "device").length, 4);
  assert.equal(impNand.parts.filter((p) => p.kind === "pin").length, 3);
  assert.equal(impBench.parts.filter((p) => p.kind === "block").length, 1);

  // Also test importing hand-drawn xschem with N wires, iopin, noconn, and .param
  const handSch = `v {xschem version=3.4.5 file_version=1.2}
G {}
K {}
V {}
S {}
E {}
N 100 100 200 100 {lab=mid}
C {devices/iopin.sym} 100 100 0 0 {name=p1 lab=bus[3:0]}
C {devices/noconn.sym} 200 100 0 0 {name=nc1}
C {devices/code_shown.sym} 0 0 0 0 {name=S1 value=".param wn=0.5 wp=1.0\\n.tran 10p 5n\\n.op"}
`;
  const hand = importXschem({ "hand.sch": handSch }, pdk);
  assert.equal(hand.cells.length, 1);
  const hc = hand.cells[0];
  assert.equal(hc.wires.length, 1);
  assert.equal(hc.parts.find((p) => p.kind === "pin")?.dir, "inout");
  assert.equal(hc.parts.find((p) => p.kind === "pin")?.name, "bus[3:0]");
  assert.equal(hc.parts.filter((p) => p.kind === "noconn").length, 1);
  assert.deepEqual(hc.params, { wn: "0.5", wp: "1.0" });
  assert.equal(hc.sim.op, true);
  assert.equal(hc.sim.stop, 5e-9);
});

test("preset symbols grow with their pins, and every lead runs straight to the outline without crossing another", () => {
  // A cell whose ports come from layout pins: seven inouts on the right, a supply and a ground.
  const ports: Port[] = [
    ...["n1", "n2", "n4", "n5", "n6", "n7", "out"].map((name) => ({ name, dir: "inout" as const })),
    { name: "vdd", dir: "power" },
    { name: "0", dir: "ground" },
  ];
  for (const preset of ["rect", "opamp", "buffer", "inverter", "mux", "circle"] as const) {
    const sym = buildSymbolPreset(preset, ports);
    const leads = sym.pins.map((p) => ({ p, side: pinSideOf(p, sym.halfW, sym.halfH) as PinSide, end: pinLeadEnd(p, sym.halfW, sym.halfH, sym.shapes) }));
    for (const { p, side, end } of leads) {
      // Straight: a side pin's lead is horizontal, a top or bottom pin's vertical.
      if (side === "left" || side === "right") assert.equal(end.y, p.y, `${preset} ${p.name}`);
      else assert.equal(end.x, p.x, `${preset} ${p.name}`);
      // It meets the drawn outline, not a corner of the bounding box out in the open.
      assert.ok(Math.abs(end.x) <= sym.halfW + 15 && Math.abs(end.y) <= sym.halfH, `${preset} ${p.name} ends at ${end.x},${end.y}`);
    }
    // No vertical lead crosses a horizontal one.
    for (const v of leads.filter((l) => l.side === "top" || l.side === "bottom")) {
      for (const h of leads.filter((l) => l.side === "left" || l.side === "right")) {
        const [x0, x1] = [Math.min(h.p.x, h.end.x), Math.max(h.p.x, h.end.x)];
        const [y0, y1] = [Math.min(v.p.y, v.end.y), Math.max(v.p.y, v.end.y)];
        assert.ok(!(v.p.x >= x0 && v.p.x <= x1 && h.p.y >= y0 && h.p.y <= y1), `${preset}: ${v.p.name} crosses ${h.p.name}`);
      }
    }
  }
  // A plain op-amp keeps its supply pins centred.
  const op = buildSymbolPreset("opamp", [{ name: "inp", dir: "in" }, { name: "inn", dir: "in" }, { name: "out", dir: "out" }, { name: "vdd", dir: "power" }, { name: "vss", dir: "ground" }]);
  assert.deepEqual(op.pins.filter((p) => p.name === "vdd" || p.name === "vss").map((p) => p.x), [0, 0]);
  // "+" and "−" mark inp and inn, even beside a third input, and nothing marks inputs that are not a pair.
  const marks = (ports: Port[]) => buildSymbolPreset("opamp", ports).shapes.flatMap((sh) => (sh.type === "text" ? [`${sh.text}@${sh.y}`] : []));
  const withBias = buildSymbolPreset("opamp", [{ name: "inp", dir: "in" }, { name: "inn", dir: "in" }, { name: "ibias", dir: "in" }]);
  const y = (name: string) => withBias.pins.find((p) => p.name === name)!.y;
  assert.deepEqual(marks([{ name: "inp", dir: "in" }, { name: "inn", dir: "in" }, { name: "ibias", dir: "in" }]), [`+@${y("inp")}`, `−@${y("inn")}`]);
  assert.deepEqual(marks(["d0", "d1", "d2", "d3"].map((name) => ({ name, dir: "in" as const }))), []);
  assert.deepEqual(marks(ports), []);
  // An inverter's bubble only where an output meets the apex.
  const bubble = (outs: number) => buildSymbolPreset("inverter", [{ name: "a", dir: "in" }, ...Array.from({ length: outs }, (_, i) => ({ name: `y${i}`, dir: "out" as const }))]).shapes.some((sh) => sh.type === "circle");
  assert.equal(bubble(1), true);
  assert.equal(bubble(2), false);
});

test("ports without a direction take a side by name, the rest split evenly, and a MUX takes its selects on the bottom", () => {
  const io = (...names: string[]): Port[] => names.map((name) => ({ name, dir: "inout" }));
  const names = (ps: Port[]) => ps.map((p) => p.name);
  // Layout pins carry no direction: inp/inn read as inputs and out as an output.
  assert.deepEqual(names(presetSides(io("inp", "inn", "out")).left), ["inp", "inn"]);
  assert.deepEqual(names(presetSides(io("inp", "inn", "out")).right), ["out"]);
  // Nameless nets split so both sides come out even, each side in listing order.
  const miller = presetSides(io("n1", "n2", "n5", "n6", "n7", "out"));
  assert.deepEqual([names(miller.left), names(miller.right)], [["n1", "n2", "n5"], ["n6", "n7", "out"]]);
  // A port with a direction of its own keeps it, whatever its name.
  assert.deepEqual(names(presetSides([{ name: "out_ref", dir: "in" }, { name: "y", dir: "out" }]).left), ["out_ref"]);
  // The arrangements follow the same sides.
  const std = arrangeSymbol([...io("n1", "n2", "n5", "n6", "n7", "out"), { name: "vdd", dir: "power" }], "standard");
  assert.deepEqual(std.pins.filter((p) => p.x < 0).map((p) => p.name), ["n1", "n2", "n5"]);

  const mux = buildSymbolPreset("mux", [
    ...["d0", "d1", "d2", "d3", "s0", "s1"].map((name) => ({ name, dir: "in" as const })),
    { name: "y", dir: "out" },
    { name: "vss", dir: "ground" },
  ]);
  const side = (name: string) => pinSideOf(mux.pins.find((p) => p.name === name)!, mux.halfW, mux.halfH);
  assert.deepEqual(["d0", "d3", "s0", "s1", "vss", "y"].map(side), ["left", "left", "bottom", "bottom", "bottom", "right"]);
  // Selects alone (no data inputs besides them) stay on the left.
  const onlySel = buildSymbolPreset("mux", [{ name: "s0", dir: "in" }, { name: "y", dir: "out" }]);
  assert.equal(pinSideOf(onlySel.pins[0], onlySel.halfW, onlySel.halfH), "left");
});

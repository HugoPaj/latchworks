// The editor's model, end to end and without a window: example drawings -> live checks ->
// netlist -> native ngspice, on every PDK package. Also hierarchy, saving and xschem export.

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildNetlist } from "../core/netlist.ts";
import { runNetlist } from "../core/ngspice.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { trace } from "../core/rawfile.ts";
import { valueAt } from "../core/measure.ts";
import { runChecks } from "../core/model/checks.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Pdk, PdkDevice } from "../core/pdk.ts";
import { addPart, copySelection, paste, removeSelection, updatePart } from "../core/model/edit.ts";
import { emptyCell, inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import { fromFiles, toFiles } from "../app/src/model/files.ts";
import { partPins, type Env } from "../core/model/symbols.ts";
import type { Cell, Part, Project, Wave } from "../core/model/types.ts";
import { exportXschem, xschemAnalyses, xschemSkipped } from "../core/model/xschem.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();
const ns = 1e-9;

function projectOf(id: string, cells: Cell[]): { env: Env; project: Project } {
  const pdk = loadPdk(id);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells };
  return { env: { pdk, project }, project };
}

function run(cell: Cell, env: Env) {
  const issues = runChecks(cell, env);
  assert.deepEqual(issues.map((i) => `${i.severity}: ${i.title}`), [], "a correct drawing has no issues");

  const netlist = buildNetlist(toCircuit(cell, env).circuit, env.pdk);
  const pdk = loadPdk(env.pdk.id);
  const plot = runNetlist(netlist, pdk).plots.find((p) => p.variables[0].name === "time")!;
  const t = trace(plot, "time");
  return { netlist, at: (net: string, when: number) => valueAt(t, trace(plot, `v(${net})`), when) };
}

for (const id of ids) {
  test(`inverter drawing simulates on ${id}`, () => {
    const { env } = projectOf(id, [inverterCell(loadPdk(id))]);
    const vdd = env.pdk.supplies[env.pdk.defaultSupply].nominal;
    const r = run(env.project.cells[0], env);
    assert.ok(Math.abs(r.at("in", 2.5 * ns) - vdd) < 0.01 * vdd, "input is high at 2.5 ns");
    assert.ok(r.at("out", 2.5 * ns) < 0.02 * vdd, "output is low while the input is high");
    assert.ok(r.at("out", 7.5 * ns) > 0.98 * vdd, "output is high while the input is low");
  });

  test(`NAND2 used as a block simulates on ${id}`, () => {
    const nand = nand2Cell(loadPdk(id));
    const bench = nand2BenchCell(nand);
    const { env } = projectOf(id, [nand, bench]);
    const vdd = env.pdk.supplies[env.pdk.defaultSupply].nominal;
    const gate = runChecks(nand, env);
    assert.deepEqual(gate.filter((i) => i.severity === "error").map((i) => i.title), []);
    assert.deepEqual(gate.filter((i) => i.stopsSimulation).map((i) => i.title), ["Input A has no source yet", "Input B has no source yet"]);
    const r = run(bench, env);
    assert.match(r.netlist, /\.subckt cell_nand2 a b y/);
    assert.match(r.netlist, /^XX1 a b y cell_nand2$/m);
    // a, b = 11, 01, 10, 00 in successive 5 ns windows.
    const y = [2.5, 7.5, 12.5, 17.5].map((t) => r.at("y", t * ns));
    assert.ok(y[0] < 0.02 * vdd, `y is low when both inputs are high (${y[0]})`);
    for (const v of y.slice(1)) assert.ok(v > 0.98 * vdd, `y is high otherwise (${v})`);
  });
}

test("DC operating point gives one resting voltage per net", () => {
  for (const id of ids) {
    const cell = inverterCell(loadPdk(id));
    const { env } = projectOf(id, [{ ...cell, sim: { ...cell.sim, tran: false, op: true } }]);
    const netlist = buildNetlist(toCircuit(env.project.cells[0], env).circuit, env.pdk);
    assert.match(netlist, /^\.op$/m);
    assert.doesNotMatch(netlist, /^\.tran/m);
    const plots = runNetlist(netlist, loadPdk(id)).plots;
    assert.equal(plots.length, 1);
    assert.equal(plots[0].points, 1);
    // The pulse source rests at 0 V, so the inverter output rests at the supply.
    const vdd = env.pdk.supplies[env.pdk.defaultSupply].nominal;
    assert.ok(Math.abs(trace(plots[0], "v(out)")[0] - vdd) < 0.01 * vdd, `${id}: out rests at VDD`);
    assert.ok(Math.abs(trace(plots[0], "v(in)")[0]) < 0.01 * vdd, `${id}: in rests at 0`);
  }
});

test("checks explain what is wrong and how to fix it", () => {
  const pdk = loadPdk("sky130");
  const good = inverterCell(pdk);
  const check = (cell: Cell) => runChecks(cell, projectOf("sky130", [cell]).env);
  const ids = (cell: Cell) => check(cell).map((i) => i.id.replace(/-p[a-z0-9]+/g, "").replace(/-w[a-z0-9]+.*/, ""));

  const noGround = removeSelection(good, good.parts.filter((p) => p.kind === "gnd").map((p) => p.id), []);
  assert.ok(ids(noGround).includes("no-ground"));

  // Cut the PMOS bulk wire: floating bulk.
  const bulkWire = good.wires.find((w) => w.x1 === 220 && w.y1 === 100)!;
  const floating = check(removeSelection(good, [], [bulkWire.id]));
  const float = floating.find((i) => i.id.startsWith("float-") && i.id.endsWith("-b"));
  assert.ok(float, "floating bulk is reported");
  assert.match(float.title, /bulk/i);
  assert.ok(float.fix.length > 10);

  // Raise the pulse above what the transistors survive: over-voltage.
  const source = good.parts.find((p) => p.kind === "vsource")!;
  const hot = updatePart(good, source.id, { wave: { type: "pulse", v1: 0, v2: 5, delay: 0, rise: 1e-10, fall: 1e-10, width: 5e-9, period: 1e-8 } });
  assert.ok(check(hot).some((i) => i.id.startsWith("overv-")), "over-voltage is reported");

  // Width below the PDK minimum.
  const mos = good.parts.find((p) => p.kind === "device")!;
  const thin = updatePart(good, mos.id, { params: { w: 0.01 } });
  assert.ok(check(thin).some((i) => i.id.startsWith("param-")), "parameter limit is reported");

  // Two pins with one name.
  const nand = nand2Cell(pdk);
  const y = nand.parts.find((p) => p.kind === "pin" && p.name === "y")!;
  assert.ok(check(updatePart(nand, y.id, { name: "a" })).some((i) => i.id.startsWith("dup-") || i.id.startsWith("clash-")), "duplicate pin name is reported");

  // An output pin connected to nothing.
  const open = removeSelection(nand, [], nand.wires.filter((w) => w.x2 === 400 || w.x1 === 400).map((w) => w.id));
  assert.ok(check(open).some((i) => i.id.startsWith("pin-open-") || i.id.startsWith("out-undriven-")), "unconnected output is reported");
});

test("projects save as readable JSON and load back unchanged", () => {
  const nand = nand2Cell(loadPdk("gf180mcu"));
  const { project } = projectOf("gf180mcu", [nand, nand2BenchCell(nand)]);
  const files = toFiles(project);
  assert.deepEqual(Object.keys(files).sort(), ["cells/bench.cell.json", "cells/nand2.cell.json", "project.json"]);
  const index = JSON.parse(files["project.json"]);
  assert.equal(index.pdk.id, "gf180mcu");
  assert.equal(index.pdk.version, loadPdk("gf180mcu").version);
  assert.deepEqual(fromFiles(files), project);
});

test("xschem export uses each PDK's own symbols", () => {
  for (const id of ids) {
    const pdk = loadPdk(id);
    const nand = nand2Cell(pdk);
    const bench = nand2BenchCell(nand);
    const { env } = projectOf(id, [nand, bench]);
    const files = exportXschem(bench, env);
    assert.deepEqual(Object.keys(files).sort(), ["bench.sch", "bench.sym", "nand2.sch", "nand2.sym"]);
    for (const dev of [pdk.defaultDevices.nmos, pdk.defaultDevices.pmos]) {
      assert.ok(files["nand2.sch"].includes(pdk.xschem!.devices[dev].symbol), `${id}: ${dev} symbol`);
    }
    assert.match(files["bench.sch"], /C \{nand2\.sym\}/);
    assert.match(files["nand2.sym"], /name=a dir=in/);
    assert.match(files["nand2.sch"], /^v \{xschem version=/);
  }
});

// ---------- the full device and source set ----------
//
// Each circuit is built the way a drawing is: parts are placed, and every pin gets a ground
// symbol, a supply symbol or a net label. It must pass the live checks and then simulate.

type Net = string; // "0" = ground, "vdd" / "vdd:<supply>" = a supply symbol, anything else = a label
interface Placed {
  proto: Omit<Part, "id" | "name" | "x" | "y" | "rot" | "flip"> & { name?: string };
  nets: Record<string, Net>;
}

function drawing(env: Env, name: string, placed: Placed[], sim: Partial<Cell["sim"]> = {}): Cell {
  let cell: Cell = { ...emptyCell(name), sim: { ...emptyCell(name).sim, ...sim } };
  placed.forEach((item, i) => {
    const r = addPart(cell, { rot: 0, flip: false, x: i * 200, y: 0, ...item.proto });
    cell = r.cell;
    const pins = partPins(r.part, env);
    assert.deepEqual(Object.keys(item.nets).sort(), pins.map((p) => p.name).sort(), `${name}: every pin of ${r.part.name} is given a net`);
    for (const pin of pins) {
      const net = item.nets[pin.name];
      if (net === "0") cell = addPart(cell, { kind: "gnd", rot: 0, flip: false, x: pin.x, y: pin.y }).cell;
      else if (net.startsWith("vdd")) cell = addPart(cell, { kind: "vdd", supply: net.split(":")[1] ?? env.pdk.defaultSupply, rot: 0, flip: false, x: pin.x, y: pin.y }).cell;
      else cell = addPart(cell, { kind: "label", name: net, rot: 0, flip: false, x: pin.x, y: pin.y }).cell;
    }
  });
  return cell;
}

function simulateDrawing(cell: Cell, env: Env) {
  // These drawings measure a part on the bench, so their ideal loads are expected to have no layout.
  const issues = runChecks(cell, env).filter((i) => i.id !== "no-layout");
  assert.deepEqual(issues.map((i) => `${i.severity}: ${i.title}`), [], `${env.pdk.id}/${cell.name}: the drawing has no issues`);
  const netlist = buildNetlist(toCircuit(cell, env).circuit, env.pdk);
  const plots = runNetlist(netlist, loadPdk(env.pdk.id)).plots;
  const tran = plots.find((p) => p.variables[0].name === "time");
  const op = plots.find((p) => p.variables[0].name !== "time");
  return {
    netlist,
    op: (net: string) => trace(op!, `v(${net})`)[0],
    at: (net: string, when: number) => valueAt(trace(tran!, "time"), trace(tran!, `v(${net})`), when),
  };
}

const opOnly = { tran: false, op: true };
const pinNames = (dev: PdkDevice) => Object.fromEntries(dev.pins.map((p) => [p.role, p.name])) as Record<string, string>;
const first = (pdk: Pdk, kind: PdkDevice["kind"], skip: string[] = []) => pdk.devices.find((d) => d.kind === kind && !skip.includes(d.id));
const supplyNet = (pdk: Pdk, key: string) => (key === pdk.defaultSupply ? "vdd" : `vdd:${key}`);
const step = (period = 20 * ns): Wave => ({ type: "pulse", v1: 0, v2: { supply: "default" }, delay: 1 * ns, rise: 0.1 * ns, fall: 0.1 * ns, width: period / 2, period });

for (const id of ids) {
  const setup = () => {
    const { env } = projectOf(id, []);
    return { env, pdk: env.pdk, vdd: env.pdk.supplies[env.pdk.defaultSupply].nominal };
  };

  test(`every other transistor flavour conducts on ${id}`, () => {
    const { env, pdk } = setup();
    const others = pdk.devices.filter((d) => (d.kind === "nmos" || d.kind === "pmos") && !Object.values(pdk.defaultDevices).includes(d.id));
    assert.ok(others.length >= 2, `${id} offers more than the two default transistors`);
    for (const dev of others) {
      const pin = pinNames(dev);
      const v = pdk.supplies[dev.supply].nominal;
      const rail = supplyNet(pdk, dev.supply);
      const n = dev.kind === "nmos";
      // Switched fully on, with a 100 kohm load to the other rail: the drain is pulled almost all the way.
      const cell = drawing(env, `on_${dev.id}`, [
        { proto: { kind: "device", device: dev.id }, nets: { [pin.drain]: "x", [pin.gate]: n ? rail : "0", [pin.source]: n ? "0" : rail, [pin.bulk]: n ? "0" : rail } },
        { proto: { kind: "res", value: 100e3 }, nets: { p: n ? rail : "x", n: n ? "x" : "0" } },
      ], opOnly);
      const x = simulateDrawing(cell, env).op("x");
      assert.ok(n ? x < 0.3 * v : x > 0.7 * v, `${id}/${dev.id}: drain at ${x} V of ${v} V`);
    }
  });

  test(`a PDK resistor against an ideal one divides the supply on ${id}`, () => {
    const { env, pdk, vdd } = setup();
    for (const dev of pdk.devices.filter((d) => d.kind === "resistor")) {
      const pin = pinNames(dev);
      const nets: Record<string, Net> = { [pin.plus]: "vdd", [pin.minus]: "mid" };
      // The well under a p-type diffusion resistor is tied high, everything else low.
      if (pin.substrate) nets[pin.substrate] = /well under it; connect it to the supply/.test(dev.description) ? "vdd" : "0";
      const cell = drawing(env, `div_${dev.id}`, [{ proto: { kind: "device", device: dev.id, name: "R?" }, nets }, { proto: { kind: "res", value: 1e3 }, nets: { p: "mid", n: "0" } }], opOnly);
      const r = simulateDrawing(cell, env);
      assert.match(r.netlist, /^RR2 mid 0 1000$/m);
      const mid = r.op("mid");
      const ohms = (1e3 * (vdd - mid)) / mid;
      assert.ok(mid > 0.001 * vdd && mid < 0.999 * vdd && ohms > 5 && ohms < 1e6, `${id}/${dev.id}: ${ohms} ohm (mid at ${mid} V)`);
    }
  });

  test(`a PDK capacitor slows an RC step on ${id}`, () => {
    const { env, pdk, vdd } = setup();
    const dev = first(pdk, "capacitor")!;
    const pin = pinNames(dev);
    const nets: Record<string, Net> = { [pin.plus]: "out", [pin.minus]: "0" };
    if (pin.substrate) nets[pin.substrate] = "0";
    const cell = drawing(env, "rc", [
      { proto: { kind: "vsource", wave: step() }, nets: { p: "in", n: "0" } },
      { proto: { kind: "res", value: 10e3 }, nets: { p: "in", n: "out" } },
      { proto: { kind: "device", device: dev.id, name: "C?" }, nets },
    ]);
    const r = simulateDrawing(cell, env);
    assert.ok(r.at("in", 1.3 * ns) > 0.99 * vdd, "the input has stepped");
    const early = r.at("out", 1.3 * ns);
    assert.ok(early > 0.02 * vdd && early < 0.7 * vdd, `${id}/${dev.id}: the output lags the input (${early} V at 1.3 ns)`);
    assert.ok(r.at("out", 10 * ns) > 0.95 * vdd, "and then settles");
  });

  test(`diodes and bipolar transistors conduct on ${id}`, () => {
    const { env, pdk, vdd } = setup();
    for (const dev of pdk.devices.filter((d) => d.kind === "diode")) {
      const pin = pinNames(dev);
      const cell = drawing(env, `fwd_${dev.id}`, [
        { proto: { kind: "isource", wave: { type: "dc", v: 1e-6 } }, nets: { p: "vdd", n: "a" } },
        // A three-terminal (ESD) diode's third pin goes to ground for this forward test.
        { proto: { kind: "device", device: dev.id, name: "D?" }, nets: { [pin.anode]: "a", [pin.cathode]: "0", ...(pin.substrate ? { [pin.substrate]: "0" } : {}) } },
      ], opOnly);
      const r = simulateDrawing(cell, env);
      assert.match(r.netlist, /^II1 vdd a dc 0\.000001$/m);
      const a = r.op("a");
      assert.ok(a > 0.1 && a < 1.2, `${id}/${dev.id}: ${a} V forward at 1 uA`);
    }
    for (const dev of pdk.devices.filter((d) => d.kind === "pnp")) {
      const pin = pinNames(dev);
      // Diode-connected, as in a bandgap reference.
      const cell = drawing(env, `veb_${dev.id}`, [
        { proto: { kind: "isource", wave: { type: "dc", v: 10e-6 } }, nets: { p: "vdd", n: "e" } },
        { proto: { kind: "device", device: dev.id, name: "Q?" }, nets: { [pin.emitter]: "e", [pin.base]: "0", [pin.collector]: "0" } },
      ], opOnly);
      const e = simulateDrawing(cell, env).op("e");
      assert.ok(e > 0.4 && e < 1, `${id}/${dev.id}: emitter-base ${e} V at 10 uA`);
    }
    for (const dev of pdk.devices.filter((d) => d.kind === "npn")) {
      const pin = pinNames(dev);
      const nets: Record<string, Net> = { [pin.collector]: "c", [pin.base]: "b", [pin.emitter]: "0" };
      if (pin.substrate) nets[pin.substrate] = "0";
      // 1 uA into the base and a 20 kohm collector load: any useful current gain pulls the collector down.
      const cell = drawing(env, `gain_${dev.id}`, [
        { proto: { kind: "isource", wave: { type: "dc", v: 1e-6 } }, nets: { p: "vdd", n: "b" } },
        { proto: { kind: "res", value: 20e3 }, nets: { p: "vdd", n: "c" } },
        { proto: { kind: "device", device: dev.id, name: "Q?" }, nets },
      ], opOnly);
      const r = simulateDrawing(cell, env);
      const gain = (vdd - r.op("c")) / 20e3 / 1e-6;
      assert.ok(r.op("b") > 0.4 && r.op("b") < 1.1 && gain > 5, `${id}/${dev.id}: base at ${r.op("b")} V, current gain about ${gain}`);
    }
  });

  test(`sine, piecewise-linear and current sources and ideal parts simulate on ${id}`, () => {
    const { env, vdd } = setup();
    const half = vdd / 2;
    const cell = drawing(env, "sources", [
      // 100 MHz sine around mid-supply: period 10 ns.
      { proto: { kind: "vsource", wave: { type: "sine", offset: half, amplitude: half / 2, freq: 100e6, delay: 0, damping: 0, phase: 0 }, ac: { mag: 1, phase: 0 } }, nets: { p: "s", n: "0" } },
      { proto: { kind: "res", value: 1e3 }, nets: { p: "s", n: "0" } },
      { proto: { kind: "vsource", wave: { type: "pwl", points: [[0, 0], [2 * ns, 0], [4 * ns, vdd], [8 * ns, vdd], [10 * ns, half]] } }, nets: { p: "w", n: "0" } },
      { proto: { kind: "res", value: 1e3 }, nets: { p: "w", n: "0" } },
      // 100 uA pulsed into 1 kohm: 0.1 V.
      { proto: { kind: "isource", wave: { type: "pulse", v1: 0, v2: 100e-6, delay: 1 * ns, rise: 0.1 * ns, fall: 0.1 * ns, width: 10 * ns, period: 20 * ns } }, nets: { p: "0", n: "i" } },
      { proto: { kind: "res", value: 1e3 }, nets: { p: "i", n: "0" } },
      // A step through 1 uH into 1 kohm (time constant 1 ns), and through 1 kohm into 1 pF.
      { proto: { kind: "vsource", wave: step() }, nets: { p: "in", n: "0" } },
      { proto: { kind: "ind", value: 1e-6 }, nets: { p: "in", n: "lr" } },
      { proto: { kind: "res", value: 1e3 }, nets: { p: "lr", n: "0" } },
      { proto: { kind: "res", value: 1e3 }, nets: { p: "in", n: "rc" } },
      { proto: { kind: "cap", value: 1e-12 }, nets: { p: "rc", n: "0" } },
    ], { stop: 20 * ns, step: 10e-12 });
    const r = simulateDrawing(cell, env);
    assert.match(r.netlist, /^VV1 s 0 ac 1 0 sin\(/m);
    assert.match(r.netlist, /^LL1 in lr 0\.000001$/m);
    const near = (got: number, want: number, tol: number, what: string) => assert.ok(Math.abs(got - want) < tol, `${id}: ${what} is ${got}, expected ${want}`);
    near(r.at("s", 2.5 * ns), half * 1.5, 0.01 * vdd, "sine peak");
    near(r.at("s", 7.5 * ns), half * 0.5, 0.01 * vdd, "sine trough");
    near(r.at("s", 10 * ns), half, 0.01 * vdd, "sine after one period");
    near(r.at("w", 1 * ns), 0, 0.01 * vdd, "pwl before the ramp");
    near(r.at("w", 3 * ns), half, 0.01 * vdd, "pwl half way up the ramp");
    near(r.at("w", 6 * ns), vdd, 0.01 * vdd, "pwl plateau");
    near(r.at("w", 15 * ns), half, 0.01 * vdd, "pwl holds its last value");
    near(r.at("i", 0.5 * ns), 0, 1e-3, "current source before the pulse");
    near(r.at("i", 5 * ns), 0.1, 1e-3, "100 uA into 1 kohm");
    // One time constant after the step (which is centred on 1.05 ns): 63 %.
    near(r.at("lr", 2.05 * ns), 0.632 * vdd, 0.04 * vdd, "inductor after one time constant");
    near(r.at("rc", 2.05 * ns), 0.632 * vdd, 0.04 * vdd, "capacitor after one time constant");
    near(r.at("lr", 9 * ns), vdd, 0.01 * vdd, "inductor settled");
  });
}

test("checks cover the new parts: bad values, sizes without a model, over-voltage", () => {
  const { env } = projectOf("sky130", []);
  const titles = (cell: Cell) => runChecks(cell, env).filter((i) => i.id !== "no-layout").map((i) => i.title);
  const res = (params?: Record<string, number>, top = "vdd") =>
    drawing(env, "c", [{ proto: { kind: "device", device: "res_xhigh_po", name: "R?", params }, nets: { p: top, n: "mid", b: "0" } }, { proto: { kind: "res", value: 1e3 }, nets: { p: "mid", n: "0" } }]);
  assert.deepEqual(titles(res()), []);
  assert.ok(titles(res({ w: 1 })).some((t) => /Width of R1 is 1 um/.test(t)), "a width without a model is reported");
  const fix = runChecks(res({ w: 1 }), env).find((i) => i.id.startsWith("param-"))!.fix;
  assert.match(fix, /only modelled at 0\.35, 0\.69, 1\.41, 2\.85, 5\.73 um/);

  // An unconnected end is named by what it is.
  const wired = drawing(env, "c", [{ proto: { kind: "device", device: "pnp_05v5_W3p40L3p40", name: "Q?" }, nets: { e: "e", b: "0", c: "0" } }]);
  const open = removeSelection(wired, wired.parts.filter((p) => p.kind === "label").map((p) => p.id), []);
  assert.ok(titles(open).includes("The emitter of Q1 is not connected"), titles(open).join("; "));
  // A pin on a wire that leads nowhere is wired, to nothing else: the fix says how to probe it.
  const q1 = open.parts.find((p) => p.kind === "device")!;
  const e = partPins(q1, env).find((p) => p.name === "e")!;
  const stub = { ...open, wires: [...open.wires, { id: "w_stub", x1: e.x, y1: e.y, x2: e.x + 40, y2: e.y }] };
  const wiredNowhere = runChecks(stub, env).find((i) => i.id === `float-${q1.id}-e`)!;
  assert.equal(wiredNowhere.title, "The emitter of Q1 is wired to nothing else");
  assert.match(wiredNowhere.fix, /name the wire with a label \(press L\) to probe it/);

  // A 1.8 V varactor on the 3.3 V supply.
  const hot = drawing(env, "c", [{ proto: { kind: "device", device: "cap_var_lvt", name: "C?" }, nets: { p: "vdd:io", n: "0", b: "0" } }, { proto: { kind: "res", value: 1e3 }, nets: { p: "vdd:io", n: "0" } }]);
  assert.ok(titles(hot).some((t) => /C1 is rated for 1\.95 V but VDD_IO reaches 3\.3 V/.test(t)), titles(hot).join("; "));

  const src = (wave: Wave) => drawing(env, "c", [{ proto: { kind: "vsource", wave }, nets: { p: "a", n: "0" } }, { proto: { kind: "res", value: 0 }, nets: { p: "a", n: "0" } }]);
  const bad = titles(src({ type: "pwl", points: [[0, 0], [2e-9, 1], [1e-9, 0]] }));
  assert.ok(bad.includes("The points of V1 are not in time order") && bad.includes("The value of R1 is 0"), bad.join("; "));
  assert.ok(titles(src({ type: "sine", offset: 0, amplitude: 1, freq: 0, delay: 0, damping: 0, phase: 0 })).includes("The frequency of V1 is 0 Hz"));
  // A net that only reaches a gate and a capacitor has nothing to set its voltage.
  const gateOnly = drawing(env, "c", [
    { proto: { kind: "device", device: "nfet_01v8" }, nets: { d: "vdd", g: "x", s: "0", b: "0" } },
    { proto: { kind: "cap", value: 1e-12 }, nets: { p: "x", n: "0" } },
  ]);
  assert.ok(runChecks(gateOnly, env).some((i) => i.id === "undriven-x"));
});

test("new parts get names by kind and keep them when copied", () => {
  const { env } = projectOf("sky130", []);
  const cell = drawing(env, "n", [
    { proto: { kind: "res", value: 1 }, nets: { p: "a", n: "0" } },
    { proto: { kind: "cap", value: 1 }, nets: { p: "a", n: "0" } },
    { proto: { kind: "ind", value: 1 }, nets: { p: "a", n: "0" } },
    { proto: { kind: "isource", wave: { type: "dc", v: 1 } }, nets: { p: "a", n: "0" } },
    { proto: { kind: "device", device: "pnp_05v5_W3p40L3p40", name: "Q?" }, nets: { e: "a", b: "0", c: "0" } },
    { proto: { kind: "device", device: "diode_pw2nd_05v5", name: "D?" }, nets: { a: "0", k: "a" } },
  ]);
  const named = cell.parts.filter((p) => !["gnd", "label"].includes(p.kind));
  assert.deepEqual(named.map((p) => p.name), ["R1", "C1", "L1", "I1", "Q1", "D1"]);
  const pasted = paste(cell, copySelection(cell, named.map((p) => p.id), []), 0, 200);
  assert.deepEqual(pasted.cell.parts.filter((p) => pasted.parts.includes(p.id)).map((p) => p.name), ["R2", "C2", "L2", "I2", "Q2", "D2"]);
});

test("xschem export leaves out a sweep the run would refuse, and says so", () => {
  const { env } = projectOf("sky130", [inverterCell(loadPdk("sky130"))]);
  const cell = env.project.cells[0];
  const base = { on: true, target: "temp", start: 0, stop: 100, count: 3, scale: "lin" as const };
  for (const [sweep, why] of [
    [{ ...base, count: 1e9 }, /2 to 500 values/],
    [{ ...base, start: Number.NaN }, /2 to 500 values/],
    [{ ...base, start: -10, stop: 10, scale: "log" as const }, /above zero/],
  ] as const) {
    const { lines, notExported } = xschemAnalyses({ ...cell, sim: { ...cell.sim, sweep } }, env);
    assert.ok(!lines.some((l) => l.startsWith("foreach")), `${JSON.stringify(sweep)}: no foreach is written`);
    assert.ok(notExported.some((n) => why.test(n)), `${JSON.stringify(sweep)}: said: ${notExported.join("; ")}`);
  }
  const ok = xschemAnalyses({ ...cell, sim: { ...cell.sim, sweep: { ...base, start: 1, stop: 100, scale: "log" as const } } }, env);
  assert.match(ok.lines.find((l) => l.startsWith("foreach"))!, /^foreach latchworks_value 1 10 100$/);
});

test("xschem export places resistors, capacitors, bipolars and the ideal parts", () => {
  for (const id of ids) {
    const { env } = projectOf(id, []);
    const pdk = env.pdk;
    const mapped = (kind: PdkDevice["kind"]) => pdk.devices.find((d) => d.kind === kind && pdk.xschem?.devices[d.id]);
    const res = mapped("resistor")!;
    const pnp = mapped("pnp")!;
    const rp = pinNames(res);
    const qp = pinNames(pnp);
    const rnets: Record<string, Net> = { [rp.plus]: "vdd", [rp.minus]: "mid" };
    if (rp.substrate) rnets[rp.substrate] = "0";
    const cell = drawing(env, "x", [
      { proto: { kind: "device", device: res.id, name: "R?" }, nets: rnets },
      { proto: { kind: "device", device: pnp.id, name: "Q?" }, nets: { [qp.emitter]: "mid", [qp.base]: "0", [qp.collector]: "0" } },
      { proto: { kind: "cap", value: 2e-12 }, nets: { p: "mid", n: "0" } },
      { proto: { kind: "isource", wave: { type: "sine", offset: 1e-6, amplitude: 1e-6, freq: 1e6, delay: 0, damping: 0, phase: 0 }, ac: { mag: 1, phase: 0 } }, nets: { p: "vdd", n: "mid" } },
    ]);
    const sch = exportXschem(cell, { ...env, project: { ...env.project, cells: [cell] } })["x.sch"];
    assert.ok(sch.includes(`C {${pdk.xschem!.devices[res.id].symbol}}`), `${id}: resistor symbol`);
    assert.ok(sch.includes(`C {${pdk.xschem!.devices[pnp.id].symbol}}`), `${id}: PNP symbol`);
    assert.match(sch, /C \{devices\/capa\.sym\} .* \{name=C1 value=2e-12 m=1\}/);
    assert.match(sch, /C \{devices\/isource\.sym\} .* \{name=I1 value="ac 1 0 sin\(0\.000001 0\.000001 1000000 0 0 0\)"\}/);
    // IHP's resistor symbol has no body pin: the substrate net is written as an attribute.
    if (id === "ihp-sg13g2") assert.match(sch, /body=GND/);
    assert.deepEqual(xschemSkipped(cell, env), []);
  }
});

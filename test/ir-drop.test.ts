// Static IR drop: the mesh solver against hand-worked resistor networks (a strip fed at one
// end, a load spread along it, vias in parallel, two pins), and the check on the generated
// starter layouts of every PDK (an inverter, and a test bench whose NAND2 is a placed
// sub-cell): drops found on the rails, larger for more current, the limit and its fix, and
// what it says when it cannot check. No simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { runAnalogLint } from "../core/analog-lint.ts";
import { irDrop, solveDrop, supplyVoltages, type IrDropMeshInput } from "../core/ir-drop.ts";
import { flatDeviceInstances, generateLayoutFromCell } from "../core/layout.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

const close = (a: number, b: number, rel = 1e-6) => assert.ok(Math.abs(a - b) <= rel * Math.abs(b) + 1e-15, `${a} vs ${b}`);
const tech = { layers: { MET1: { sheetRes: 0.1 }, MET2: { sheetRes: 0.1 }, VIA1: { cutRes: 10 } } };

test("a strip fed at one end and loaded at the other drops I·R over the squares between", () => {
  // 100 µm × 1 µm of 0.1 Ω/sq: 100 segments; pin at the first, 1 mA out of the last.
  const input: IrDropMeshInput = {
    pieces: [{ shape: "s", layer: "MET1", box: { x1: 0, y1: 0, x2: 100_000, y2: 1000 } }],
    cuts: [],
    holds: [{ layer: "MET1", x: 100, y: 500 }],
    loads: [{ device: "M1", role: "source", box: { x1: 99_000, y1: 0, x2: 100_000, y2: 1000 }, current: 1e-3 }],
    tech,
  };
  const r = solveDrop(input);
  assert.equal(r.nodes, 100);
  // 99 squares between the two segment centres.
  close(r.worstDrop, 1e-3 * 0.1 * 99);
  assert.equal(r.terminals[0].device, "M1");
  close(r.terminals[0].drop, r.worstDrop);
  // Twice the current, twice the drop; a strip twice as wide, half.
  close(solveDrop({ ...input, loads: [{ ...input.loads[0], current: 2e-3 }] }).worstDrop, 2 * r.worstDrop);
  const wide = solveDrop({ ...input, pieces: [{ shape: "s", layer: "MET1", box: { x1: 0, y1: 0, x2: 100_000, y2: 2000 } }], loads: [{ ...input.loads[0], box: { x1: 98_000, y1: 0, x2: 100_000, y2: 2000 } }] });
  close(wide.worstDrop, 1e-3 * 0.1 * 49);
});

test("a load spread along the strip drops r·i·N(N−1)/2 at the far end", () => {
  const N = 50, I = 5e-3;
  const r = solveDrop({
    pieces: [{ shape: "s", layer: "MET1", box: { x1: 0, y1: 0, x2: N * 1000, y2: 1000 } }],
    cuts: [],
    holds: [{ layer: "MET1", x: 500, y: 500 }],
    loads: [{ device: "R", role: "plus", box: { x1: 0, y1: 0, x2: N * 1000, y2: 1000 }, current: I }],
    tech,
  });
  close(r.worstDrop, 0.1 * (I / N) * ((N * (N - 1)) / 2));
  assert.deepEqual(r.worstAt, { shape: "s", x: N * 1000 - 500, y: 500 });
});

test("vias in parallel: two halve the drop through one", () => {
  // Metal 1 runs on past the via landing to the load, which only it reaches.
  const m1 = { shape: "a", layer: "MET1" as const, box: { x1: 0, y1: 0, x2: 3000, y2: 1000 } };
  const m2 = { shape: "b", layer: "MET2" as const, box: { x1: 0, y1: 0, x2: 1000, y2: 1000 } };
  const base = { pieces: [m1, m2], holds: [{ layer: "MET2" as const, x: 500, y: 500 }], loads: [{ device: "M1", role: "drain", box: { x1: 2000, y1: 0, x2: 3000, y2: 1000 }, current: 1e-3 }], tech: { layers: { MET1: { sheetRes: 0 }, MET2: { sheetRes: 0 }, VIA1: { cutRes: 10 } } } };
  const one = solveDrop({ ...base, cuts: [{ layer: "VIA1", box: { x1: 400, y1: 400, x2: 600, y2: 600 } }] });
  const two = solveDrop({ ...base, cuts: [{ layer: "VIA1", box: { x1: 100, y1: 400, x2: 300, y2: 600 } }, { layer: "VIA1", box: { x1: 700, y1: 400, x2: 900, y2: 600 } }] });
  close(one.worstDrop, 10e-3, 1e-3);
  close(two.worstDrop, 5e-3, 1e-3);
});

test("a second pin at the far end of the strip cuts the worst drop to about a quarter", () => {
  const strip = { shape: "s", layer: "MET1" as const, box: { x1: 0, y1: 0, x2: 100_000, y2: 1000 } };
  const loads = [{ device: "R", role: "plus", box: strip.box, current: 1e-3 }];
  const one = solveDrop({ pieces: [strip], cuts: [], holds: [{ layer: "MET1", x: 500, y: 500 }], loads, tech });
  const two = solveDrop({ pieces: [strip], cuts: [], holds: [{ layer: "MET1", x: 500, y: 500 }, { layer: "MET1", x: 99_500, y: 500 }], loads, tech });
  assert.equal(two.entries.length, 2);
  // Uniform load: I·R/2 from one end, I·R/8 in the middle from both.
  close(two.worstDrop / one.worstDrop, 0.25, 0.03);
});

test("supply voltages come from the DC sources, or from supply-named ports at the PDK's nominal", () => {
  const pdk = loadPdk(listPdkIds()[0]);
  assert.deepEqual(
    supplyVoltages({ format: "latchworks.circuit/0", name: "c", ground: "0", analyses: [], instances: [{ id: "V1", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 1.2 }, { id: "V2", source: "voltage", conn: { p: "0", n: "vneg" }, dc: 0.5 }, { id: "V3", source: "voltage", conn: { p: "in", n: "0" }, dc: 0, pulse: { v1: 0, v2: 1, delay: 0, rise: 1e-9, fall: 1e-9, width: 1e-6, period: 2e-6 } }] }, pdk),
    { vdd: 1.2, vneg: -0.5 },
  );
  assert.deepEqual(supplyVoltages({ format: "latchworks.circuit/0", name: "c", ground: "0", analyses: [], instances: [], ports: ["in", "out", "vdd", "AVDD"] }, pdk), { vdd: pdk.supplies[pdk.defaultSupply].nominal, AVDD: pdk.supplies[pdk.defaultSupply].nominal });
});

const project = (pdk: Pdk, cells: Project["cells"]): Project => ({ format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells });

for (const id of listPdkIds()) {
  const pdk = loadPdk(id);
  test(`[${id}] the generated inverter: drops on vdd and ground at the transistors' sources, growing with the current`, () => {
    const circuit = toCircuit(inverterCell(pdk), { pdk, project: project(pdk, []) }).circuit;
    const layout = generateLayoutFromCell(circuit, { pdk });
    const at = (i: number) => irDrop(circuit, layout, { pdk }, { deviceCurrents: Object.fromEntries(flatDeviceInstances(circuit).map((d) => [d.id, i])) });
    const r = at(100e-6);
    assert.deepEqual(r.nets.map((n) => n.net).sort(), ["0", "vdd"].sort(), r.summary);
    assert.ok(r.ok, r.summary);
    for (const n of r.nets) {
      assert.ok(n.worstDrop > 0 && n.worstDrop < n.limit, n.message);
      close(n.current, 100e-6);
      assert.equal(n.terminals[0].role, "source", `${n.net}: the current leaves through a source`);
      assert.ok(n.entries.length >= 1);
      assert.ok(Object.values(n.shapes).some((v) => v === n.worstDrop));
    }
    assert.equal(r.nets.find((n) => n.net === "vdd")!.supply, pdk.supplies[pdk.defaultSupply].nominal);
    const big = at(1e-3);
    for (const n of big.nets) close(n.worstDrop, 10 * r.nets.find((m) => m.net === n.net)!.worstDrop, 1e-4);
    // A tight limit fails with the fix.
    const tight = irDrop(circuit, layout, { pdk }, { deviceCurrents: { M1: 1e-4, M2: 1e-4 }, limitV: 1e-9 });
    assert.equal(tight.ok, false);
    assert.match(tight.summary, /over the limit.*Widen the .* metal/);
    // No currents, no check, and it says what to run.
    const none = irDrop(circuit, layout, { pdk }, { deviceCurrents: {} });
    assert.equal(none.ok, false);
    assert.match(none.summary, /No supply net could be checked.*Run a simulation/);
    assert.deepEqual(irDrop(circuit, layout, { pdk }, { deviceCurrents: { M1: 1e-4, M9: 1e-4 } }).unplaced, ["M9"]);
  });

  test(`[${id}] through a placed sub-cell: the NAND2's transistors load the bench's ground as X1/M…`, () => {
    const nand = nand2Cell(pdk);
    const bench = nand2BenchCell(nand);
    const circuit = toCircuit(bench, { pdk, project: project(pdk, [nand, bench]) }).circuit;
    const layout = generateLayoutFromCell(circuit, { pdk }, { ports: ["y"] });
    assert.equal(layout.refs?.length, 1);
    const devs = flatDeviceInstances(circuit).map((d) => d.id);
    const r = irDrop(circuit, layout, { pdk }, { deviceCurrents: Object.fromEntries(devs.map((d) => [d, 50e-6])), nets: ["0"] });
    assert.equal(r.nets.length, 1, r.summary);
    assert.ok(r.nets[0].terminals.every((t) => t.device.startsWith("X1/")), JSON.stringify(r.nets[0].terminals));
    assert.ok(r.nets[0].worstDrop > 0);
    assert.deepEqual(r.unplaced, []);
  });
}

test("the analog lint runs the IR-drop check with the operating-point currents and reports an over-limit rail", () => {
  const pdk = loadPdk(listPdkIds()[0]);
  const circuit = toCircuit(inverterCell(pdk), { pdk, project: project(pdk, []) }).circuit;
  const layout = generateLayoutFromCell(circuit, { pdk });
  const op = flatDeviceInstances(circuit).map((d) => ({ path: d.id, kind: "nmos" as const, values: [["id", 2e-4]] as [string, number][] }));
  const fine = runAnalogLint({ circuit, pdk, op, layout });
  assert.ok(fine.irDrop, "the report carries the IR drop");
  assert.equal(fine.irDrop!.nets.length, 2);
  assert.equal(fine.findings.filter((f) => f.category === "ir").length, 0, fine.irDrop!.summary);
  const tight = runAnalogLint({ circuit, pdk, op, layout, options: { irDropFraction: 1e-6 } });
  const f = tight.findings.filter((x) => x.rule === "ir-drop");
  assert.equal(f.length, 2);
  assert.equal(f[0].severity, "error");
  assert.match(f[0].message, /Static IR drop on .* with 0\.2 mA drawn/);
  assert.match(f[0].fix, /Widen/);
  assert.equal(tight.summary.byCategory.ir, 2);
  assert.equal(runAnalogLint({ circuit, pdk, op }).irDrop, undefined, "no layout, no IR drop");
});

test("signed device currents cancel or reverse instead of being forced positive", () => {
  const pdk = loadPdk(listPdkIds()[0]);
  const circuit = toCircuit(inverterCell(pdk), { pdk, project: project(pdk, []) }).circuit;
  const layout = generateLayoutFromCell(circuit, { pdk });
  // Equal and opposite currents on the two transistors cancel out at their shared supply?
  // Each transistor loads its own source rail (PMOS on vdd, NMOS on 0); negative current preserves sign.
  const negDevs = Object.fromEntries(flatDeviceInstances(circuit).map((d) => [d.id, -1e-4]));
  const posDevs = Object.fromEntries(flatDeviceInstances(circuit).map((d) => [d.id, 1e-4]));
  const neg = irDrop(circuit, layout, { pdk }, { deviceCurrents: negDevs });
  const pos = irDrop(circuit, layout, { pdk }, { deviceCurrents: posDevs });
  assert.equal(neg.nets.find((n) => n.net === "vdd")!.current, -1e-4);
  close(neg.nets.find((n) => n.net === "vdd")!.worstDrop, pos.nets.find((n) => n.net === "vdd")!.worstDrop);

  // Two opposing loads at the same point on a rail cancel cleanly in solveDrop and irDrop.
  const cancelled = solveDrop({
    pieces: [{ shape: "s", layer: "MET1", box: { x1: 0, y1: 0, x2: 20_000, y2: 1000 } }],
    cuts: [],
    holds: [{ layer: "MET1", x: 500, y: 500 }],
    loads: [
      { device: "A", role: "drain", box: { x1: 19_000, y1: 0, x2: 20_000, y2: 1000 }, current: 1e-3 },
      { device: "B", role: "drain", box: { x1: 19_000, y1: 0, x2: 20_000, y2: 1000 }, current: -1e-3 },
    ],
    tech,
  });
  close(cancelled.worstDrop, 0);
});

test("vias connect all overlapping lower and upper segments and report CG non-convergence", () => {
  // Two non-overlapping lower segments (DIFF and POLY) bridged only via CONT -> MET1.
  const r = solveDrop({
    pieces: [
      { shape: "d", layer: "DIFF", box: { x1: 0, y1: 0, x2: 1000, y2: 1000 } },
      { shape: "p", layer: "POLY", box: { x1: 0, y1: 0, x2: 1000, y2: 1000 } },
      { shape: "m", layer: "MET1", box: { x1: 0, y1: 0, x2: 1000, y2: 1000 } },
    ],
    cuts: [{ layer: "CONT", box: { x1: 400, y1: 400, x2: 600, y2: 600 } }],
    holds: [{ layer: "MET1", x: 500, y: 500 }],
    loads: [
      { device: "D1", role: "drain", box: { x1: 0, y1: 0, x2: 1000, y2: 1000 }, current: 1e-3 },
    ],
    tech: { layers: { DIFF: { sheetRes: 0 }, POLY: { sheetRes: 0 }, MET1: { sheetRes: 0 }, CONT: { cutRes: 10 } } },
  });
  assert.equal(r.converged, true);
  assert.ok(r.worstDrop > 0, "CONT reached both DIFF and POLY");

  // CG non-convergence when maxIter is exhausted before tolerance.
  const unconverged = solveDrop({
    pieces: [{ shape: "s", layer: "MET1", box: { x1: 0, y1: 0, x2: 50_000, y2: 1000 } }],
    cuts: [],
    holds: [{ layer: "MET1", x: 500, y: 500 }],
    loads: [{ device: "M1", role: "source", box: { x1: 49_000, y1: 0, x2: 50_000, y2: 1000 }, current: 1e-3 }],
    tech,
    maxIter: 2,
  });
  assert.equal(unconverged.converged, false);
  assert.match(unconverged.warning ?? "", /did not converge/);
});

test("a terminal beside the channel takes its load within its own width of the edge, along the channel's span only", () => {
  // Channel 1 µm wide (x 0–1 µm), 4 µm tall. Left: a wide source piece (3 × 4 µm). Right: a 0.4 µm
  // strip of drain running 10 µm away from the channel, and a piece above the channel's span.
  const ch = { x1: 0, y1: 0, x2: 1000, y2: 4000 };
  const input: IrDropMeshInput = {
    pieces: [
      { shape: "wide", layer: "DIFF", box: { x1: -3000, y1: 0, x2: 0, y2: 4000 } },
      { shape: "strip", layer: "DIFF", box: { x1: 1000, y1: 1800, x2: 11000, y2: 2200 } },
      { shape: "met", layer: "MET1", box: { x1: -3000, y1: -500, x2: 11000, y2: 0 } },
    ],
    cuts: [],
    holds: [{ layer: "MET1", x: -3000, y: -250 }],
    loads: [{ device: "M1", role: "drain", box: ch, channels: [ch], current: 1e-3 }],
    tech: { layers: { MET1: { sheetRes: 0.1 }, DIFF: { sheetRes: 100 } } },
    branches: true,
  };
  const m = solveDrop(input).mesh!;
  const loaded = Array.from({ length: m.nodes }, (_, k) => k).filter((k) => m.load[k] > 0);
  assert.ok(loaded.length > 0);
  for (const k of loaded) {
    assert.ok(m.x[k] >= -3000 && m.x[k] <= 1000 + 400, `load at x ${m.x[k]} is past the strip's own width from the edge`);
    assert.ok(m.y[k] >= 0 && m.y[k] <= 4000, `load at y ${m.y[k]} is outside the channel's span`);
  }
  assert.ok(loaded.some((k) => m.x[k] > 1000), "the strip beside the channel takes some");
});

test("each finger carries its share of the current, however finely its diffusion is meshed", () => {
  // Two fingers: a narrow source on the left of the first (many nodes), a wide one on the right of the second (few).
  const g1 = { x1: 500, y1: 0, x2: 1000, y2: 4000 }, g2 = { x1: 2000, y1: 0, x2: 2500, y2: 4000 };
  const input: IrDropMeshInput = {
    pieces: [
      { shape: "s0", layer: "DIFF", box: { x1: 0, y1: 0, x2: 500, y2: 4000 } },
      { shape: "s1", layer: "DIFF", box: { x1: 2500, y1: 0, x2: 6500, y2: 4000 } },
      { shape: "met", layer: "MET1", box: { x1: 0, y1: -500, x2: 6500, y2: 0 } },
    ],
    cuts: [],
    holds: [{ layer: "MET1", x: 0, y: -250 }],
    loads: [{ device: "M1", role: "source", box: { x1: 500, y1: 0, x2: 2500, y2: 4000 }, channels: [g1, g2], current: 1e-3 }],
    tech: { layers: { MET1: { sheetRes: 0.1 }, DIFF: { sheetRes: 100 } } },
    branches: true,
  };
  const m = solveDrop(input).mesh!;
  const on = (x1: number, x2: number) => Array.from({ length: m.nodes }, (_, k) => k).filter((k) => m.x[k] >= x1 && m.x[k] <= x2).reduce((a, k) => a + m.load[k], 0);
  close(on(0, 500), 0.5e-3, 1e-9);
  close(on(2500, 6500), 0.5e-3, 1e-9);
});

// Electromigration and the IR-drop mesh's branch currents: Kirchhoff's current law at every
// node, the current density of a strip against hand-worked values, via clusters sharing the
// current per cut, the limits' source (the package's or the generic fallback) and the check
// on the generated inverter of every PDK. No simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { GENERIC_EM_LIMITS, emCheck, emFromIrDrop, emLimits } from "../core/em-check.ts";
import { solveDrop, type IrDropMeshInput, type IrDropReport } from "../core/ir-drop.ts";
import { flatDeviceInstances, generateLayoutFromCell } from "../core/layout.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { buildRcMesh, MESH_CUTS, MESH_LAYERS } from "../core/rc-mesh.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

const close = (a: number, b: number, rel = 1e-6) => assert.ok(Math.abs(a - b) <= rel * Math.abs(b) + 1e-15, `${a} vs ${b}`);
const project = (pdk: Pdk, cells: Project["cells"]): Project => ({ format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells });
const tech = { layers: { MET1: { sheetRes: 0.1 }, MET2: { sheetRes: 0.1 }, VIA1: { cutRes: 10 } } };

/** Checks Kirchhoff's current law on a solved mesh: each free node passes on what it draws, the holds supply it all. */
function assertKcl(sol: ReturnType<typeof solveDrop>, total: number) {
  const mesh = sol.mesh!;
  const net = new Float64Array(mesh.nodes);
  for (const b of mesh.branches) {
    net[b.a] += b.current;
    net[b.b] -= b.current;
  }
  const fixed = new Set(mesh.fixed);
  let supplied = 0;
  for (let k = 0; k < mesh.nodes; k++) {
    if (fixed.has(k)) supplied -= net[k];
    else assert.ok(Math.abs(net[k] - mesh.load[k]) <= 1e-8 * total, `node ${k}: ${net[k]} vs ${mesh.load[k]}`);
  }
  assert.ok(Math.abs(supplied - total) <= 1e-8 * total, `${supplied} supplied for ${total}`);
}

test("the mesh covers the whole routing stack, top metals and their vias included", () => {
  for (const l of ["MET4", "MET5", "TOPMETAL1", "TOPMETAL2"] as const) assert.ok(MESH_LAYERS.includes(l), l);
  assert.deepEqual(MESH_CUTS.VIA3, [["MET3"], "MET4"]);
  assert.deepEqual(MESH_CUTS.TOPVIA2, [["TOPMETAL1"], "TOPMETAL2"]);
  // A TOPMETAL2 strap reached through TOPVIA2 from TOPMETAL1.
  const mesh = buildRcMesh(
    [
      { shape: "t1", layer: "TOPMETAL1", box: { x1: 0, y1: 0, x2: 2000, y2: 2000 } },
      { shape: "t2", layer: "TOPMETAL2", box: { x1: 0, y1: 0, x2: 20_000, y2: 2000 } },
    ],
    [{ layer: "TOPVIA2", box: { x1: 500, y1: 500, x2: 1500, y2: 1500 } }],
    { layers: { TOPVIA2: { cutRes: 2 } } },
  );
  const cut = mesh.edges.filter((e) => e.kind === "cut");
  assert.equal(cut.length, 1);
  assert.equal(cut[0].r, 2);
  assert.equal(mesh.edges.filter((e) => e.kind === "wire" && e.shape === "t2").length, 9);
});

test("branch currents obey Kirchhoff's law and the holds supply the whole load", () => {
  const input: IrDropMeshInput = {
    pieces: [
      { shape: "a", layer: "MET1", box: { x1: 0, y1: 0, x2: 30_000, y2: 1000 } },
      { shape: "b", layer: "MET2", box: { x1: 0, y1: 0, x2: 1000, y2: 20_000 } },
      { shape: "c", layer: "MET1", box: { x1: 29_000, y1: 0, x2: 30_000, y2: 15_000 } },
    ],
    cuts: [{ layer: "VIA1", box: { x1: 400, y1: 400, x2: 600, y2: 600 } }],
    holds: [{ layer: "MET2", x: 500, y: 19_500 }],
    loads: [
      { device: "M1", role: "source", box: { x1: 29_000, y1: 14_000, x2: 30_000, y2: 15_000 }, current: 2e-3 },
      { device: "M2", role: "source", box: { x1: 10_000, y1: 0, x2: 11_000, y2: 1000 }, current: 1e-3 },
    ],
    tech,
    branches: true,
  };
  const sol = solveDrop(input);
  assert.ok(sol.mesh, "the mesh comes back with its branches");
  assertKcl(sol, 3e-3);
  // All 3 mA pass the single via.
  const via = sol.mesh!.branches.filter((b) => b.kind === "cut");
  close(via.reduce((a, b) => a + Math.abs(b.current), 0), 3e-3, 1e-6);
  // Without the option the result stays as it was.
  assert.equal(solveDrop({ ...input, branches: false }).mesh, undefined);
});

test("current density: a 1 µm strip carrying 1 mA runs at 1 mA/µm; twice as wide, half", () => {
  const strip = (w: number) =>
    solveDrop({
      pieces: [{ shape: "s", layer: "MET1", box: { x1: 0, y1: 0, x2: 50_000, y2: w } }],
      cuts: [],
      holds: [{ layer: "MET1", x: 100, y: w / 2 }],
      loads: [{ device: "M1", role: "source", box: { x1: 49_000, y1: 0, x2: 50_000, y2: w }, current: 1e-3 }],
      tech,
      branches: true,
    });
  const report = (sol: ReturnType<typeof strip>): IrDropReport => ({
    nets: [{ net: "vdd", supply: 1.8, current: 1e-3, worstDrop: sol.worstDrop, worstAt: sol.worstAt, limit: 1, ok: true, entries: sol.entries, terminals: sol.terminals, shapes: sol.shapes, resistance: 0, converged: true, message: "", mesh: sol.mesh }],
    ok: true,
    unplaced: [],
    skipped: [],
    summary: "",
  });
  const one = emFromIrDrop(report(strip(1000)), undefined);
  close(one.shapes.s.density, 1, 1e-6);
  assert.equal(one.shapes.s.limit, GENERIC_EM_LIMITS.MET1!.jmax);
  close(one.shapes.s.utilization, 1 / GENERIC_EM_LIMITS.MET1!.jmax!, 1e-6);
  assert.ok(one.generic, "no package: the limits are the generic ones, and the report says so");
  assert.match(one.source, /generic conservative limits/);
  assert.match(one.summary, /generic estimates/);
  const two = emFromIrDrop(report(strip(2000)), undefined);
  close(two.shapes.s.density, 0.5, 1e-6);
  // A tight limit fails it, with a width that fixes it.
  const tight = emFromIrDrop(report(strip(1000)), undefined, { limits: { MET1: { jmax: 0.25 } } });
  assert.equal(tight.ok, false);
  assert.equal(tight.violations[0].id, "s");
  close(tight.violations[0].utilization, 4, 1e-6);
  assert.match(tight.fix!, /Widen s on MET1 to at least 4 µm/);
  assert.equal(tight.worst!.kind, "wire");
});

test("a via array shares the current: per-cut current and the cuts needed", () => {
  const m1 = { shape: "a", layer: "MET1" as const, box: { x1: 0, y1: 0, x2: 10_000, y2: 2000 } };
  const m2 = { shape: "b", layer: "MET2" as const, box: { x1: 0, y1: 0, x2: 2000, y2: 2000 } };
  const cuts = [0, 1, 2, 3].map((i) => ({ layer: "VIA1" as const, shape: `v${i}`, box: { x1: 600 + (i % 2) * 400, y1: 600 + Math.floor(i / 2) * 400, x2: 800 + (i % 2) * 400, y2: 800 + Math.floor(i / 2) * 400 } }));
  const sol = solveDrop({ pieces: [m1, m2], cuts, holds: [{ layer: "MET2", x: 1000, y: 1000 }], loads: [{ device: "M1", role: "drain", box: { x1: 9000, y1: 0, x2: 10_000, y2: 2000 }, current: 0.4e-3 }], tech, branches: true });
  const rep = emFromIrDrop({ nets: [{ net: "vdd", supply: 1, current: 0.4e-3, worstDrop: 0, worstAt: { shape: "", x: 0, y: 0 }, limit: 1, ok: true, entries: [], terminals: [], shapes: {}, resistance: 0, converged: true, message: "", mesh: sol.mesh }], ok: true, unplaced: [], skipped: [], summary: "" }, undefined, { limits: { VIA1: { cutMax: 0.05 } } });
  assert.equal(rep.vias.length, 1, "four cuts closer than their size are one cluster");
  const v = rep.vias[0];
  assert.equal(v.cuts, 4);
  assert.deepEqual(v.shapes.sort(), ["v0", "v1", "v2", "v3"]);
  close(v.current, 0.4e-3, 1e-6);
  assert.ok(v.perCut >= 0.1 - 1e-9 && v.perCut < 0.2, `${v.perCut} mA in the busiest cut`);
  assert.equal(rep.ok, false);
  assert.equal(rep.violations[0].kind, "via");
  assert.match(rep.fix!, /Add cuts to the VIA1 cluster/);
});

test("the package's own limits are used where it declares them", () => {
  const pdk = loadPdk(listPdkIds()[0]);
  const withEm: Pdk = { ...pdk, layout: { ...pdk.layout!, em: { layers: { MET1: { jmax: 2.5 }, VIA1: { cutMax: 0.3 } }, temperature: 105, source: "test deck" } } };
  const l = emLimits(withEm);
  assert.equal(l.limits.MET1!.jmax, 2.5);
  assert.equal(l.from.MET1, "pdk");
  assert.equal(l.from.MET2, "generic");
  assert.match(l.source, /test deck at 105 °C/);
  assert.equal(emLimits(pdk).from.MET1, pdk.layout?.em ? "pdk" : "generic");
});

for (const id of listPdkIds()) {
  test(`[${id}] EM on the generated inverter's rails: hotspots found, larger for more current`, () => {
    const pdk = loadPdk(id);
    const circuit = toCircuit(inverterCell(pdk), { pdk, project: project(pdk, []) }).circuit;
    const layout = generateLayoutFromCell(circuit, { pdk });
    const at = (i: number) => emCheck(circuit, layout, { pdk }, { deviceCurrents: Object.fromEntries(flatDeviceInstances(circuit).map((d) => [d.id, i])) });
    const r = at(100e-6);
    assert.ok(r.ir.nets.length >= 2, r.ir.summary);
    assert.ok(r.ir.nets.every((n) => n.mesh), "the IR drop keeps its meshes for the check");
    assert.ok(r.worst && r.worst.utilization > 0, r.summary);
    assert.ok(Object.keys(r.shapes).length > 0);
    const big = at(1e-3);
    close(big.worst!.utilization, 10 * r.worst!.utilization, 1e-3);
    // Every rail's current passes through its own meshes (KCL across the whole net).
    for (const n of big.ir.nets) {
      const m = n.mesh!;
      const sum = new Float64Array(m.nodes);
      for (const b of m.branches) {
        sum[b.a] += b.current;
        sum[b.b] -= b.current;
      }
      const fixed = new Set(m.fixed);
      for (let k = 0; k < m.nodes; k++) if (!fixed.has(k)) assert.ok(Math.abs(sum[k] - m.load[k]) <= 1e-6 * Math.abs(n.current), `${n.net} node ${k}`);
    }
    const tight = emCheck(circuit, layout, { pdk }, { deviceCurrents: { M1: 1e-3, M2: 1e-3 }, limits: { MET1: { jmax: 1e-6 }, CONT: { cutMax: 1e-6 } } });
    assert.equal(tight.ok, false);
    assert.ok(tight.violations.length > 0 && tight.fix);
  });
}

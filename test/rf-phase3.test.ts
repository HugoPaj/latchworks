// RF phase 3: 45° polygon geometry, RF PCells (spiral and symmetric inductors, transformer
// baluns, CPW and microstrip lines, MOM capacitors, double gate contacts), the RF probe pad
// frame, the stackup, the RLCK extraction (simulated in ngspice when it is installed), the EM
// decks for openEMS, Palace and FastHenry, FastHenry's result as a SPICE model, and the CLI's
// `em` command.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  cpwLineCell,
  exportGds,
  exportOasis,
  extractLayout,
  flattenLayout,
  generateLayoutFromCell,
  gdsToLayout,
  isManhattan,
  momCapCell,
  octOutline,
  pointInPolygon,
  polygonSignedArea,
  rectilinearView,
  runDrc,
  runLvs,
  spiralInductorCell,
  transformerBalunCell,
  LAYER,
  type LayoutCell,
} from "../core/layout.ts";
import { cpwFillingFactor, lineEstimate } from "../core/layout-rf.ts";
import { placeSubcell, flipRef, rotateRef } from "../core/layout-hierarchy.ts";
import { addOctagonalPath, addPolygonShape, copyShapes, pasteShapes, translateItems } from "../core/layout-edit.ts";
import { importGds } from "../core/gds-import.ts";
import { addFill } from "../core/fill.ts";
import { generateRfProbeFrame, removeRfProbeFrame } from "../core/pad-ring.ts";
import { barSelfInductance, extractRfParasitics, parallelMutual, polygonCenterline, rfImpedanceSweep, rfNetworkImpedance } from "../core/pex-rf.ts";
import { buildEmJob, emTouchstoneToCellModel, parseFastHenryZ, zToS } from "../core/em-extract.ts";
import { skinDepth, skinFactor, slabSkinFactor, stackupOf } from "../core/rf-stackup.ts";
import { findNgspice, runNetlist } from "../core/ngspice.ts";
import { loadPdk, modelsDir } from "../core/pdk-node.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";

const PDKS = ["sky130", "gf180mcu", "ihp-sg13g2"] as const;
const temps: string[] = [];
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  temps.push(d);
  return d;
};

function inverter(id: string) {
  const pdk = loadPdk(id);
  const project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] as any[] } as any;
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  return { pdk, project, cell, circuit };
}

const drcCount = (l: LayoutCell) => runDrc(l).length;

// ---------- 45° geometry ----------

test("octOutline: a chamfered 45° wire has every vertex on the grid and exact 45° edges", () => {
  const ring = octOutline([[0, 0], [10000, 0], [15000, 5000], [15000, 20000]], 2000, { grid: 5 });
  assert.ok(!isManhattan(ring));
  for (const [x, y] of ring) assert.ok(x % 5 === 0 && y % 5 === 0, `off grid ${x},${y}`);
  for (let i = 0; i < ring.length; i++) {
    const [ax, ay] = ring[i], [bx, by] = ring[(i + 1) % ring.length];
    const dx = Math.abs(bx - ax), dy = Math.abs(by - ay);
    assert.ok(dx === 0 || dy === 0 || dx === dy, `edge ${i} is not octilinear`);
  }
  assert.ok(polygonSignedArea(ring) > 0, "counter-clockwise");
  const cl = polygonCenterline(ring)!;
  assert.ok(cl, "the centerline of a drawn strip is recovered");
  assert.equal(cl.pts.length, 4);
  for (const w of cl.widths) assert.ok(Math.abs(w - 2000) < 20, `width ${w}`);
});

test("polygons survive edit, copy/paste, instance transforms, flatten and GDS/OASIS round trips", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const base: LayoutCell = { ...spiralInductorCell(pdk, {}).layout };
  const poly = base.shapes.find((s) => s.points)!;
  assert.ok(poly, "the spiral is one 45° polygon");
  // Edit: add a polygon and a 45° path.
  let r = addPolygonShape(base, "MET3", [[0, 0], [10000, 0], [10000, 5000], [5000, 10000], [0, 10000]], { net: "x" });
  const added = r.layout.shapes.find((s) => s.id === r.added[0])!;
  assert.ok(added.points && added.points.length === 5);
  r = addOctagonalPath(r.layout, "MET3", [[0, 20000], [20000, 20000], [20000, 40000]], 2000, { net: "y", chamfer: true });
  const path = r.layout.shapes.find((s) => s.id === r.added[0])!;
  assert.ok(path.points && !isManhattan(path.points), "the chamfered path has 45° edges");
  // Move and copy/paste keep the outline.
  const moved = translateItems(r.layout, [{ kind: "shape", id: poly.id }], 1000, 2000).shapes.find((s) => s.id === poly.id)!;
  assert.deepEqual(moved.points![0], [poly.points![0][0] + 1000, poly.points![0][1] + 2000]);
  const pasted = pasteShapes(r.layout, copyShapes(r.layout, [poly.id]), { x: 500000, y: 0 });
  const copy = pasted.layout.shapes.find((s) => s.id === pasted.added[0])!;
  assert.ok(copy.points && copy.points.length === poly.points!.length);
  // Placed, turned and mirrored: the flattened outline goes through the same transform.
  const host: LayoutCell = { ...base, name: "host", shapes: [], pins: [], labels: [], devices: [], ports: [], refs: [], library: {} };
  let placed = placeSubcell(host, base, { x: 300000, y: 0 });
  placed = { ...placed, layout: rotateRef(placed.layout, placed.id) };
  placed = { ...placed, layout: flipRef(placed.layout, placed.id, "x") };
  const flat = flattenLayout(placed.layout);
  const fp = flat.shapes.find((s) => s.points)!;
  assert.equal(fp.points!.length, poly.points!.length);
  assert.ok(Math.abs(Math.abs(polygonSignedArea(fp.points!)) - Math.abs(polygonSignedArea(poly.points!))) < 1, "area kept");
  for (const [x, y] of fp.points!) assert.ok(x >= fp.x1 && x <= fp.x2 && y >= fp.y1 && y <= fp.y2, "box follows the points");
  // The rectilinear view gives DRC and extraction inscribed slabs.
  const view = rectilinearView(flattenLayout(base));
  const slabs = view.shapes.filter((s) => s.id.startsWith(poly.id + "~"));
  assert.ok(slabs.length > 10);
  for (const s of slabs) assert.ok(pointInPolygon((s.x1 + s.x2) / 2, (s.y1 + s.y2) / 2, poly.points!), "slab inside the polygon");
  // GDSII and OASIS keep the polygon with its 45° edges.
  for (const bytes of [exportGds(base, { pdk }), exportOasis(base, { pdk })]) {
    const back = gdsToLayout(bytes, pdk);
    const bp = back.shapes.find((s) => s.points && !isManhattan(s.points));
    assert.ok(bp, "a slanted polygon comes back");
    assert.ok(Math.abs(Math.abs(polygonSignedArea(bp!.points!)) - Math.abs(polygonSignedArea(poly.points!))) < 1);
  }
  const imp = importGds(exportGds(base, { pdk }), pdk);
  assert.ok(imp.slanted >= 1);
  assert.ok(imp.layout.shapes.some((s) => s.points && !isManhattan(s.points)), "import keeps the 45° polygon");
});

// ---------- RF PCells ----------

for (const id of PDKS) {
  test(`RF PCells on ${id}: built-in DRC clean, ports, keep-out and estimates`, () => {
    const pdk = loadPdk(id);
    const cells: [string, { layout: LayoutCell; estimate: Record<string, number> }][] = [
      ["spiral", spiralInductorCell(pdk, { turns: 3, pgs: true, guardRing: true }) as any],
      ["symmetric", spiralInductorCell(pdk, { topology: "symmetric", turns: 2 }) as any],
      ["interleaved", transformerBalunCell(pdk, {}) as any],
      ["stacked", transformerBalunCell(pdk, { topology: "stacked", innerDiameterUm: 120 }) as any],
      ["cpw", cpwLineCell(pdk, { viaFence: true, bend: true }) as any],
      ["microstrip", cpwLineCell(pdk, { kind: "microstrip" }) as any],
      ["mom", momCapCell(pdk, {}) as any],
    ];
    for (const [what, r] of cells) {
      const drc = runDrc(r.layout);
      assert.equal(drc.length, 0, `${what}: ${drc.slice(0, 3).map((v) => v.message).join("; ")}`);
      assert.ok(r.layout.pins.length >= 2, `${what} has pins`);
      for (const p of r.layout.ports) assert.ok(r.layout.pins.some((q) => q.name === p), `${what} port ${p} has a pin`);
      for (const v of Object.values(r.estimate)) assert.ok(Number.isFinite(v), `${what} estimate is finite`);
      extractLayout(r.layout);
    }
    const sp = cells[0][1];
    assert.ok(sp.layout.shapes.some((s) => s.role === "keepout" && s.layer === "GUARD"), "the inductor has a keep-out");
    assert.ok(sp.estimate.lNh > 0.3 && sp.estimate.lNh < 20);
    assert.ok(cells[2][1].estimate.kEst > 0.3 && cells[2][1].estimate.kEst < 1);
    assert.ok(cells[4][1].estimate.z0Ohm > 20 && cells[4][1].estimate.z0Ohm < 150);
    assert.ok(cells[6][1].estimate.cFf > 0);
  });
}

test("fill keeps out of an inductor's keep-out on every layer", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const ind = spiralInductorCell(pdk, {}).layout;
  const ko = ind.shapes.find((s) => s.role === "keepout")!;
  const area = { x1: ko.x1 - 150000, y1: ko.y1 - 150000, x2: ko.x2 + 150000, y2: ko.y2 + 150000 };
  const r = addFill(ind, pdk, { area });
  const fills = r.layout.shapes.filter((s) => s.role === "fill");
  assert.ok(fills.length > 0, "fill outside the keep-out");
  for (const f of fills) assert.ok(f.x2 <= ko.x1 || f.x1 >= ko.x2 || f.y2 <= ko.y1 || f.y1 >= ko.y2, `fill ${f.layer} inside the keep-out`);
});

test("double gate contacts on RF transistors stay DRC and LVS clean", () => {
  for (const id of PDKS) {
    const { pdk, circuit } = inverter(id);
    const l = generateLayoutFromCell(circuit, { pdk }, { route: true, doubleGateContact: true });
    assert.ok(l.devices.some((d) => d.doubleGateContact), `${id}: a device has its gate contacted at both ends`);
    assert.equal(drcCount(l), 0, `${id} DRC`);
    const lvs = runLvs(circuit, l, { pdk });
    assert.ok(lvs.clean, `${id} LVS: ${lvs.summary}`);
  }
});

// ---------- probe frame ----------

for (const id of PDKS) {
  test(`RF probe frame (GSG and GSGSG) on ${id}: DRC and LVS clean, removable`, () => {
    const { pdk, circuit } = inverter(id);
    const core = generateLayoutFromCell(circuit, { pdk }, { name: "inv", route: true, portsOnTop: true });
    for (const pattern of ["GSG", "GSGSG"] as const) {
      const r = generateRfProbeFrame(core, pdk, { pattern, dc: { N: ["vdd"] } });
      const info = r.layout.rfProbe!;
      assert.equal(info.pattern, pattern);
      assert.equal(info.pads.filter((p) => p.kind !== "DC").length, pattern === "GSG" ? 6 : 10);
      assert.ok(info.pads.some((p) => p.kind === "S" && p.net === "in") && info.pads.some((p) => p.kind === "S" && p.net === "out"));
      // A signal pad on a gate-only input is a real process antenna (the pad's metal, no
      // diffusion on the net): the built-in DRC reports exactly that and nothing else.
      const drc = runDrc(r.layout);
      assert.deepEqual(drc.filter((v) => v.rule !== "antenna").map((v) => v.message), [], `${pattern} DRC`);
      assert.ok(drc.some((v) => v.rule === "antenna" && /net in /.test(v.message)), `${pattern}: the gate-only input pad is an antenna`);
      const lvs = runLvs(circuit, r.layout, { pdk });
      assert.ok(lvs.clean, `${pattern} LVS: ${lvs.summary}`);
      assert.ok(r.layout.shapes.some((s) => s.points && !isManhattan(s.points)), "45° tapers");
      const back = removeRfProbeFrame(r.layout);
      assert.equal(back.rfProbe, undefined);
      assert.equal(back.name, core.name);
    }
    assert.throws(() => generateRfProbeFrame(core, pdk, { signals: { W: ["nope"] } }), /Pick one of its ports/);
  });
}

// ---------- stackup and RLCK extraction ----------

test("every package declares a stackup with its metals", () => {
  for (const id of PDKS) {
    const pdk = loadPdk(id);
    const s = stackupOf(pdk);
    assert.equal(s.generic, false, `${id} has layout.stackup`);
    assert.ok(s.substrate.thicknessUm > 0 && s.substrate.er > 10 && s.oxideEr > 3);
    const zs = Object.values(s.layers).map((l) => l.zUm);
    assert.ok(zs.length >= 4);
    assert.deepEqual([...zs].sort((a, b) => a - b), zs, `${id} metals bottom up`);
  }
  // Skin effect: no change at DC, grows with frequency.
  assert.equal(skinFactor(0, 3e7, 3e-6), 1);
  assert.ok(skinFactor(1e10, 3e7, 3e-6) > skinFactor(1e9, 3e7, 3e-6));
});

test("Grover formulas: bar self inductance and the mutual inductance of parallel filaments", () => {
  // 1 mm bar, 10 µm × 1 µm: about 1.3 nH (Grover).
  const l = barSelfInductance(1e-3, 10e-6, 1e-6);
  assert.ok(l > 1.1e-9 && l < 1.5e-9, `${l}`);
  // Equal parallel filaments: M = μ0 l/2π [ln(l/d + √(1+(l/d)²)) − √(1+(d/l)²) + d/l].
  const L = 1e-3, d = 20e-6;
  const ref = ((4e-7 * Math.PI * L) / (2 * Math.PI)) * (Math.log(L / d + Math.sqrt(1 + (L / d) ** 2)) - Math.sqrt(1 + (d / L) ** 2) + d / L);
  assert.ok(Math.abs(parallelMutual(0, L, 0, L, d) - ref) / ref < 1e-9);
});

test("RLCK extraction: inductance near the Mohan estimate, a transformer's coupling, a centre tap", () => {
  for (const id of PDKS) {
    const pdk = loadPdk(id);
    const sp = spiralInductorCell(pdk, {});
    const x = extractRfParasitics(sp.layout, pdk, { fGhz: 5 });
    assert.equal(x.branches.length, 1);
    const b = x.branches[0];
    assert.ok(Math.abs(b.lNh - sp.estimate.lNh) / sp.estimate.lNh < 0.25, `${id}: ${b.lNh} vs ${sp.estimate.lNh}`);
    assert.ok(b.rOhm > b.rDcOhm * 0.999, "skin effect raises R");
    assert.ok(b.cFf > 0 && b.q > 1);
    assert.match(x.subckt, /^\.subckt \w+ p n$/m);
    const tr = transformerBalunCell(pdk, {});
    const xt = extractRfParasitics(tr.layout, pdk);
    assert.equal(xt.branches.length, 2);
    assert.equal(xt.couplings.length, 1);
    assert.ok(Math.abs(xt.couplings[0].k) > 0.4 && Math.abs(xt.couplings[0].k) < 0.95, `${id} k ${xt.couplings[0].k}`);
    assert.match(xt.subckt, /^K1 LB1 LB2 /m);
    const sym = extractRfParasitics(spiralInductorCell(pdk, { topology: "symmetric" }).layout, pdk);
    assert.deepEqual([...sym.ports].sort(), ["ct", "n", "p"]);
    assert.ok(sym.branches.some((q) => q.to === "ct"), "the centre tap is a branch off the coil");
  }
});

/**
 * The least space between parallel 45° edges of a layer's polygons with no metal between them,
 * nm. The built-in DRC leaves out two runs of one polygon (a spiral's neighbouring turns), which a
 * foundry deck checks.
 */
function min45Space(l: LayoutCell, layer: string): number {
  const shapes = l.shapes.filter((s) => s.layer === layer);
  const metal = (p: [number, number]) => shapes.some((s) => (s.points ? pointInPolygon(p[0], p[1], s.points) : p[0] > s.x1 && p[0] < s.x2 && p[1] > s.y1 && p[1] < s.y2));
  const edges: [[number, number], [number, number]][] = [];
  for (const s of shapes) {
    const q = s.points;
    if (!q) continue;
    for (let i = 0; i < q.length; i++) {
      const a = q[i], b = q[(i + 1) % q.length];
      if (a[0] !== b[0] && Math.abs(b[0] - a[0]) === Math.abs(b[1] - a[1])) edges.push([a, b]);
    }
  }
  let min = Infinity;
  for (let i = 0; i < edges.length; i++) {
    const [a, b] = edges[i];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]), tx = (b[0] - a[0]) / len, ty = (b[1] - a[1]) / len;
    for (let j = i + 1; j < edges.length; j++) {
      const [c, d] = edges[j];
      if (Math.abs(tx * (d[1] - c[1]) - ty * (d[0] - c[0])) > 1e-6) continue;
      const t = (p: [number, number]) => (p[0] - a[0]) * tx + (p[1] - a[1]) * ty;
      const lo = Math.max(0, Math.min(t(c), t(d))), hi = Math.min(len, Math.max(t(c), t(d)));
      const off = (c[0] - a[0]) * -ty + (c[1] - a[1]) * tx;
      if (hi - lo < 10 || Math.abs(off) < 1) continue;
      const m = (lo + hi) / 2;
      if (!metal([a[0] + tx * m - (ty * off) / 2, a[1] + ty * m + (tx * off) / 2])) min = Math.min(min, Math.abs(off));
    }
  }
  return min;
}

/** The coil's ports as the extraction's branches join them (a junction `x_j` counts as its pin x). */
const branchPins = (b: { from: string; to: string }) => [b.from, b.to].map((n) => n.replace(/_j$/, ""));

for (const id of PDKS) {
  test(`symmetric spiral on ${id}: the extraction follows the winding from p to n, the centre tap off its middle; DRC clean`, () => {
    const pdk = loadPdk(id);
    for (const turns of [3, 4]) {
      const sp = spiralInductorCell(pdk, { turns, topology: "symmetric" });
      const what = `${id} ${turns} turns`;
      const drc = runDrc(sp.layout);
      assert.equal(drc.length, 0, `${what}: ${drc.slice(0, 3).map((v) => v.message).join("; ")}`);
      for (const layer of new Set(sp.layout.shapes.filter((s) => s.points).map((s) => s.layer))) {
        assert.ok(min45Space(sp.layout, layer) >= (sp.layout.rules.minSpacing[layer] ?? 0), `${what}: 45° space on ${layer} ${min45Space(sp.layout, layer)} nm`);
      }
      const x = extractRfParasitics(sp.layout, pdk, { fGhz: 1 });
      // Two halves of the coil meet at a junction on it, and a short stub runs out to ct.
      const halves = x.branches.filter((b) => !branchPins(b).every((n) => n === "ct"));
      const stub = x.branches.filter((b) => branchPins(b).every((n) => n === "ct"));
      assert.equal(halves.length, 2, `${what}: ${x.branches.map((b) => `${b.from}-${b.to}`).join(", ")}`);
      assert.equal(stub.length, 1, `${what}: one stub to the centre tap`);
      assert.deepEqual(halves.flatMap(branchPins).sort(), ["ct", "ct", "n", "p"]);
      const coil = halves.reduce((a, b) => a + b.lengthUm, 0);
      // The estimate's length is the top metal's centerline; the path adds the short crossings under it.
      assert.ok(Math.abs(coil / sp.estimate.lengthUm - 1) < 0.1, `${what}: path ${coil.toFixed(0)} µm, winding ${sp.estimate.lengthUm} µm`);
      for (const h of halves) assert.ok(h.lengthUm > 0.4 * coil, `${what}: ${h.from}-${h.to} is ${h.lengthUm.toFixed(0)} µm of ${coil.toFixed(0)} µm`);
      assert.ok(stub[0].lengthUm < 0.1 * coil, `${what}: the tap's stub is ${stub[0].lengthUm} µm`);
      // The halves are wound together: strongly, positively coupled.
      const c = x.couplings.find((q) => halves.some((h) => h.name === q.a) && halves.some((h) => h.name === q.b));
      assert.ok(c && c.k > 0.5, `${what}: k between the halves ${c?.k}`);
      // p to n: the estimate's L, and its R with the via cuts (one stack per crossing's end).
      const pn = rfImpedanceSweep(x.network, [1e8], "p", "n").points[0];
      assert.ok(Math.abs(pn.lNh / sp.estimate.lNh - 1) < 0.15, `${what}: L ${pn.lNh.toFixed(3)} nH, estimate ${sp.estimate.lNh} nH`);
      const via = halves.reduce((a, b) => a + b.viaOhm, 0);
      const rDc = halves.reduce((a, b) => a + b.rDcOhm, 0);
      assert.ok(Math.abs(rDc / sp.estimate.rDcOhm - 1) < 0.05, `${what}: R ${rDc.toFixed(3)} Ω, estimate ${sp.estimate.rDcOhm} Ω`);
      assert.ok(via < 0.25 * rDc, `${what}: vias ${via.toFixed(3)} Ω of ${rDc.toFixed(3)} Ω`);
      assert.ok(Math.abs(pn.rOhm / rDc - 1) < 0.03, `${what}: R(p, n) ${pn.rOhm.toFixed(3)} Ω at 100 MHz, branches ${rDc.toFixed(3)} Ω`);
    }
  });

  test(`transformer windings on ${id}: each extracted along its whole winding, taps on their own winding; DRC clean`, () => {
    const pdk = loadPdk(id);
    const cells = {
      interleaved: transformerBalunCell(pdk, {}),
      tapped: transformerBalunCell(pdk, { ctP: true, ctS: true }),
      stacked: transformerBalunCell(pdk, { topology: "stacked", innerDiameterUm: 120 }),
      // Defaults that once did not fit: the centre opens until the ports (stacked) or the windings (one turn) do.
      stackedDefault: transformerBalunCell(pdk, { topology: "stacked" }),
      oneTurn: transformerBalunCell(pdk, { turnsPrimary: 1 }),
    };
    assert.ok(cells.stackedDefault.estimate.outerDiameterUm > 0 && cells.stackedDefault.layout.notes?.some((n) => /Inner diameter .* the four ports fit/.test(n)), `${id}: ${cells.stackedDefault.layout.notes?.join(" ")}`);
    assert.throws(() => transformerBalunCell(pdk, { turnsPrimary: 1, innerDiameterUm: 40 }), /Make the in/, "a given inner diameter is drawn as asked or refused");
    for (const [what, r] of Object.entries(cells)) {
      const drc = runDrc(r.layout);
      assert.equal(drc.length, 0, `${id} ${what}: ${drc.slice(0, 3).map((v) => v.message).join("; ")}`);
      for (const layer of new Set(r.layout.shapes.filter((s) => s.points).map((s) => s.layer))) {
        assert.ok(min45Space(r.layout, layer) >= (r.layout.rules.minSpacing[layer] ?? 0), `${id} ${what}: 45° space on ${layer} ${min45Space(r.layout, layer)} nm`);
      }
    }
    for (const what of ["interleaved", "stacked", "stackedDefault", "oneTurn"] as const) {
      const r = cells[what];
      // At 10 MHz, the frequency the readout is extracted at (its skin ladder then carries no current crowding).
      const x = extractRfParasitics(r.layout, pdk, { fGhz: 0.01 });
      assert.equal(x.branches.length, 2, `${id} ${what}`);
      const [bp, bs] = ["p1", "s1"].map((p) => x.branches.find((b) => b.from === p || b.to === p)!);
      assert.deepEqual(branchPins(bp).sort(), ["p1", "p2"]);
      assert.deepEqual(branchPins(bs).sort(), ["s1", "s2"]);
      for (const [b, est] of [[bp, r.estimate.rpDcOhm], [bs, r.estimate.rsDcOhm]] as const) {
        assert.ok(Math.abs(b.rDcOhm / est - 1) < 0.01, `${id} ${what} ${b.from}-${b.to}: R ${b.rDcOhm.toFixed(3)} Ω with its vias, estimate ${est} Ω`);
      }
      // The readout is the drawn windings': each L with the other winding open, and |k| from the two in series.
      const lp = rfImpedanceSweep(x.network, [1e7], "p1", "p2").points[0].lNh, ls = rfImpedanceSweep(x.network, [1e7], "s1", "s2").points[0].lNh;
      assert.ok(Math.abs(r.estimate.lpNh / lp - 1) < 0.01 && Math.abs(r.estimate.lsNh / ls - 1) < 0.01, `${id} ${what}: L ${r.estimate.lpNh}/${r.estimate.lsNh} nH, drawn ${lp.toFixed(3)}/${ls.toFixed(3)} nH`);
      const kb = Math.abs(x.couplings.find((q) => [q.a, q.b].includes(bp.name) && [q.a, q.b].includes(bs.name))!.k);
      assert.ok(Math.abs(r.estimate.kEst - kb) < 0.05, `${id} ${what}: k ${r.estimate.kEst}, branches' ${kb.toFixed(3)}`);
    }
    // Centre taps: a stub off each winding's middle, never a path from one winding to the other.
    const plain = extractRfParasitics(cells.interleaved.layout, pdk);
    const xt = extractRfParasitics(cells.tapped.layout, pdk);
    const winding = (n: string) => (["p1", "p2", "ctp"].includes(n) ? "p" : "s");
    for (const b of xt.branches) {
      const [a, c] = branchPins(b);
      assert.equal(winding(a), winding(c), `${id}: branch ${b.from}-${b.to} joins the two windings`);
    }
    assert.equal(xt.branches.length, 6, xt.branches.map((b) => `${b.from}-${b.to}`).join(", "));
    for (const [p, n] of [["p1", "p2"], ["s1", "s2"]]) {
      const a = rfImpedanceSweep(plain.network, [1e8], p, n).points[0], b = rfImpedanceSweep(xt.network, [1e8], p, n).points[0];
      assert.ok(Math.abs(b.lNh / a.lNh - 1) < 0.03 && Math.abs(b.rOhm / a.rOhm - 1) < 0.03, `${id} ${p}-${n}: tapped ${b.lNh.toFixed(3)} nH ${b.rOhm.toFixed(3)} Ω, plain ${a.lNh.toFixed(3)} nH ${a.rOhm.toFixed(3)} Ω`);
    }
  });
}

const ngspice = (() => {
  try {
    const exe = findNgspice();
    return existsSync(exe) ? exe : null;
  } catch {
    return null;
  }
})();

const skipNgspiceFor = (id: string) => (!ngspice || !existsSync(modelsDir(loadPdk(id)))) && `ngspice or ${id} models are not installed (npm run setup)`;

test("the RLCK subcircuit simulates in ngspice and gives back its inductance", { skip: skipNgspiceFor("sky130") }, () => {
  const pdk = loadPdk("sky130");
  const tr = transformerBalunCell(pdk, {});
  const x = extractRfParasitics(tr.layout, pdk, { fGhz: 1 });
  const [b1] = x.branches;
  // Drive p1 with 1 A AC, p2 grounded, the secondary open: Im(V(p1)) / ω is the primary's L.
  const net = [
    "* rlck check",
    x.subckt,
    `X1 a 0 s1 s2 ${x.subcktName}`,
    "Rs1 s1 0 1e6",
    "Rs2 s2 0 1e6",
    "I1 0 a AC 1",
    ".ac lin 3 1e8 3e8 3e8",
    ".end",
  ].join("\n");
  assert.match(x.subckt, /\.subckt \w+ p1 p2 s1 s2/);
  const r = runNetlist(net, pdk);
  const plot = r.plots[0];
  const vi = plot.variables.findIndex((v) => v.name.toLowerCase() === "v(a)");
  assert.ok(vi >= 0, plot.variables.map((v) => v.name).join(","));
  const f = plot.data[0][0];
  const im = plot.imag![vi][0];
  const lSim = im / (2 * Math.PI * f);
  assert.ok(Math.abs(lSim * 1e9 - b1.lNh) / b1.lNh < 0.05, `${lSim * 1e9} nH vs ${b1.lNh} nH`);
});

// ---------- EM decks ----------

test("buildEmJob writes openEMS, Palace and FastHenry decks", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const sp = spiralInductorCell(pdk, {}).layout;
  const oe = buildEmJob(sp, pdk, { solver: "openems", fStartGhz: 1, fStopGhz: 10 });
  const py = oe.files.find((f) => f.name.endsWith("_openems.py"))!.content;
  assert.match(py, /from CSXCAD import ContinuousStructure/);
  assert.match(py, /AddLinPoly/);
  assert.match(py, /AddLumpedPort/);
  // No on-chip ground: one port across the coil.
  assert.deepEqual(oe.ports.map((p) => [p.plus, p.minus]), [["p", "n"]]);
  assert.equal(oe.output, "e1_port_ut1");
  assert.ok(oe.files.some((f) => f.name === `${sp.name}_p1.xml`), "openEMS reads its XML directly");
  const pal = buildEmJob(sp, pdk, { solver: "palace" });
  const cfg = JSON.parse(pal.files.find((f) => f.name === "config.json")!.content);
  assert.equal(cfg.Problem.Type, "Driven");
  assert.equal(cfg.Boundaries.LumpedPort.length, 1);
  assert.equal(cfg.Solver.Driven.MaxFreq, 20);
  const geo = JSON.parse(pal.files.find((f) => f.name === "geometry.json")!.content);
  assert.ok(geo.solids.length > 3 && geo.solids.some((s: { points: number[][] }) => s.points.length > 4));
  assert.ok(pal.files.some((f) => f.name === "mesh.py"));
  const fh = buildEmJob(sp, pdk, { solver: "fasthenry" });
  const inp = fh.files.find((f) => f.name.endsWith(".inp"))!.content;
  assert.match(inp, /^\.units um$/m);
  assert.match(inp, /^\.external N\d+ N\d+ P1$/m);
  assert.match(inp, /^\.freq fmin=100000000 fmax=20000000000 ndec=[\d.]+$/m);
  assert.ok((inp.match(/^E\d+ /gm) ?? []).length > 10);
  assert.deepEqual(fh.command, ["fasthenry", `${sp.name}.inp`]);
  // The Python decks are valid Python (when python3 is here).
  const py3 = spawnSync("python3", ["--version"], { encoding: "utf8" });
  if (py3.status === 0) {
    const d = tmp("latchworks-em-py-");
    const files = [...oe.files, ...pal.files].filter((f) => f.name.endsWith(".py"));
    for (const f of files) writeFileSync(join(d, f.name), f.content);
    const r = spawnSync("python3", ["-c", "import ast,sys; [ast.parse(open(p).read()) for p in sys.argv[1:]]", ...files.map((f) => join(d, f.name))], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  }
  assert.throws(() => buildEmJob(sp, pdk, { solver: "openems", fStartGhz: 5, fStopGhz: 1 }), /must go up/);
  assert.throws(() => buildEmJob(sp, pdk, { solver: "openems", ports: [{ name: "P1", plus: "zz", minus: "ground" }] }), /has no pin "zz"/);
});

test("parseFastHenryZ → Touchstone → cell model", () => {
  // A 2-port of two coupled 1 nH coils with 2 Ω each (M = 0.5 nH).
  let txt = "Row 1: P1\nRow 2: P2\n";
  const freqs = [1e8, 1e9, 2e9, 5e9, 1e10];
  for (const f of freqs) {
    const w = 2 * Math.PI * f;
    txt += `Impedance matrix for frequency = ${f} 2 x 2\n    2 +${w * 1e-9}j   0.05 +${w * 0.5e-9}j\n    0.05 +${w * 0.5e-9}j   2 +${w * 1e-9}j\n`;
  }
  const ts = parseFastHenryZ(txt, 50);
  assert.equal(ts.ports, 2);
  assert.equal(ts.parameter, "S");
  assert.deepEqual(ts.freq, freqs);
  // S of a 1×1 Z: (Z − 50)/(Z + 50).
  const s1 = zToS([[{ re: 50, im: 0 }]], 50)[0][0];
  assert.ok(Math.abs(s1.re) < 1e-12 && Math.abs(s1.im) < 1e-12);
  // Reciprocal and passive.
  for (const m of ts.matrix) {
    assert.ok(Math.abs(m[0][1].re - m[1][0].re) < 1e-12);
    for (const row of m) for (const c of row) assert.ok(Math.hypot(c.re, c.im) <= 1 + 1e-9);
  }
  const model = emTouchstoneToCellModel(ts, "xfmr");
  assert.equal(model.subcktName, "xfmr_em");
  assert.match(model.subckt, /\.subckt xfmr_em p1 p2/);
  assert.equal(model.part.kind, "sparam");
  assert.equal(model.part.ports, 2);
  assert.match(model.touchstone, /^# GHZ S RI R 50/m);
  assert.throws(() => parseFastHenryZ("nothing here"), /No impedance matrix/);
});

// ---------- CLI ----------

test("cli em: the RLCK model and an openEMS deck of a saved inductor layout", async () => {
  const pdk = loadPdk("ihp-sg13g2");
  const dir = tmp("latchworks-em-cli-");
  const { cell } = inverter("ihp-sg13g2");
  const ind = spiralInductorCell(pdk, {}).layout;
  writeProjectDir(dir, { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [{ ...cell, name: "ind", layout: { ...ind, name: "ind" } }] } as any);
  const out = join(dir, "out");
  const rlc = await runCli(["em", dir, "--solver", "rlc", "--fstart", "1", "--fstop", "10", "--out", out, "--json"]);
  assert.equal(rlc.code, 0, rlc.stderr);
  const j = JSON.parse(rlc.stdout);
  assert.equal(j.ok, true);
  assert.equal(j.branches.length, 1);
  assert.ok(j.branches[0].lNh > 0.5);
  assert.ok(existsSync(join(out, "ind_rlck.sp")));
  assert.match(readFileSync(join(out, "ind_rlck.sp"), "utf8"), /^\.subckt ind p n$/m);
  const oe = await runCli(["em", dir, "--solver", "openems", "--out", join(out, "oe")]);
  assert.equal(oe.code, 0, oe.stderr);
  assert.match(oe.stdout, /openEMS \(FDTD\) deck for ind/);
  assert.ok(existsSync(join(out, "oe", "ind_openems.py")));
  assert.ok(existsSync(join(out, "oe", "README.txt")));
  const bad = await runCli(["em", dir, "--solver", "hfss"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /--solver takes rlc/);
});

// ---------- RF physics: substrate, inter-turn capacitance, eddy loops, shields, lines ----------

/** A copy of a package with another substrate resistivity (0: no resistivity given, the oxide ends on ideal ground). */
function withSubstrate(id: string, resistivityOhmCm: number) {
  const pdk = loadPdk(id);
  const layout = structuredClone(pdk.layout!);
  layout.stackup = { ...layout.stackup!, substrate: { ...layout.stackup!.substrate, resistivityOhmCm } };
  return { ...pdk, layout };
}

test("skin effect of a rectangular conductor: the exact slab factor, and the 2-D cross-section against FastHenry", () => {
  const sigma = 3e7;
  const delta = skinDepth(1e10, sigma);
  // x = t/2δ = 1: x·(sinh 2x + sin 2x)/(cosh 2x − cos 2x) = 1.0857.
  assert.ok(Math.abs(slabSkinFactor(1e10, sigma, 2 * delta) - 1.08572) < 1e-4, String(slabSkinFactor(1e10, sigma, 2 * delta)));
  assert.equal(slabSkinFactor(0, sigma, 3e-6), 1);
  // Many skin depths thick: t/2δ.
  assert.ok(Math.abs(slabSkinFactor(1e10, sigma, 40 * delta) / 20 - 1) < 1e-3);
  // An isolated strip crowds its current to the edges, so it loses more than a slab of its thickness.
  // FastHenry 3.0.1 (15 × 11 graded filaments, σ = 3.03e7 S/m, 4.87 GHz) on a straight strip 3 µm thick:
  for (const [wUm, tUm, fh] of [[3, 3, 1.0608], [6, 3, 1.2113], [20, 3, 1.5903], [1, 0.5, 1.0002]]) {
    const k = skinFactor(4.87e9, 3.03e7, tUm * 1e-6, wUm * 1e-6);
    assert.ok(Math.abs(k / fh - 1) < 0.03, `${wUm} × ${tUm} µm: ${k} vs FastHenry ${fh}`);
  }
  assert.ok(skinFactor(4.87e9, 3.03e7, 3e-6, 20e-6) > slabSkinFactor(4.87e9, 3.03e7, 3e-6));
  // Many skin depths across: more than the perimeter shell 2δ(w + t) gives, by the edges' crowding.
  const shell = (6e-6 * 3e-6) / (2 * skinDepth(1e11, sigma) * 9e-6);
  const deep = skinFactor(1e11, sigma, 3e-6, 6e-6);
  assert.ok(deep > shell && deep < 1.6 * shell, `${deep} vs shell ${shell}`);
  assert.equal(skinFactor(0, sigma, 3e-6, 6e-6), 1);
  let prev = 1;
  for (const f of [1e8, 1e9, 5e9, 2e10, 1e11]) {
    const k = skinFactor(f, sigma, 3e-6, 6e-6);
    assert.ok(k >= prev, `${f}: ${k}`);
    prev = k;
  }
});

test("RF PEX: oxide in series with the silicon (R_sub ∥ C_sub), inter-turn and underpass capacitance, a SPICE model that matches its network", () => {
  for (const id of PDKS) {
    const pdk = loadPdk(id);
    const x = extractRfParasitics(spiralInductorCell(pdk, {}).layout, pdk, { fGhz: 5 });
    const [b] = x.branches;
    assert.ok(b.cFf > 10 && b.cSubFf > 0 && Number.isFinite(b.rSubOhm) && b.rSubOhm > 10, `${id}: Cox ${b.cFf} fF, Csub ${b.cSubFf} fF, Rsub ${b.rSubOhm} Ω`);
    // The silicon's relaxation time ε_si·ε0·ρ is the material's, whatever the geometry.
    const st = stackupOf(pdk);
    const tau = 8.8541878128e-12 * st.substrate.er * (st.substrate.resistivityOhmCm / 100);
    assert.ok(Math.abs((b.rSubOhm * b.cSubFf * 1e-15) / tau - 1) < 1e-6);
    assert.match(x.subckt, /^COX_p p p_sub /m);
    assert.match(x.subckt, /^RSUB_p p_sub 0 /m);
    assert.match(x.subckt, /^CSUB_p p_sub 0 /m);
    // Neighbouring turns and the underpass crossing them, lumped across the coil by their energy.
    assert.ok(x.lateralCFf > 5 && x.overlapCFf > 0.1, `${id}: lateral ${x.lateralCFf} fF, overlap ${x.overlapCFf} fF`);
    const cpn = x.network.caps.find((c) => [c.a, c.b].sort().join() === "n,p");
    assert.ok(cpn && cpn.c > 0 && cpn.c * 1e15 < x.lateralCFf + x.overlapCFf, `${id}: ${JSON.stringify(x.network.caps)}`);
    assert.match(x.subckt, /^CC1 (p n|n p) /m);
  }
  // No substrate resistivity in the stackup: the oxide ends on ideal ground, and the report says so.
  const ideal = withSubstrate("sky130", 0);
  const xi = extractRfParasitics(spiralInductorCell(ideal, {}).layout, ideal);
  assert.equal(xi.branches[0].cSubFf, 0);
  assert.equal(xi.branches[0].rSubOhm, Infinity);
  assert.match(xi.subckt, /^C_p p 0 /m);
  assert.doesNotMatch(xi.subckt, /RSUB_/);
  assert.ok(xi.notes.some((n) => /no substrate resistivity/.test(n)));
});

test("RF PEX: Q peaks and rolls off towards the self-resonance, and lossy silicon takes it down", () => {
  const freqs = Array.from({ length: 120 }, (_, i) => 0.5e9 * (i + 1));
  const sweep = (pdk: ReturnType<typeof loadPdk>) => rfImpedanceSweep(extractRfParasitics(spiralInductorCell(pdk, {}).layout, pdk, { fGhz: 5 }).network, freqs, "p", "n");
  const lossy = sweep(loadPdk("ihp-sg13g2"));
  assert.ok(lossy.srfGhz && lossy.srfGhz > 15 && lossy.srfGhz < 60, `SRF ${lossy.srfGhz}`);
  assert.ok(lossy.peakQGhz < 0.6 * lossy.srfGhz!, `peak at ${lossy.peakQGhz} GHz, SRF ${lossy.srfGhz}`);
  const near = lossy.points.find((p) => p.fGhz >= 0.85 * lossy.srfGhz!)!;
  assert.ok(near.q < lossy.peakQ / 2, `Q ${near.q} near the resonance against ${lossy.peakQ} at the peak`);
  for (let i = 1; i < lossy.points.length && lossy.points[i].fGhz < lossy.peakQGhz; i++) assert.ok(lossy.points[i].q > lossy.points[i - 1].q * 0.999, "Q rises up to its peak");
  // Lossy silicon against an ideal ground under the oxide and against nearly insulating silicon.
  const ideal = sweep(withSubstrate("ihp-sg13g2", 0));
  const insulating = sweep(withSubstrate("ihp-sg13g2", 1e7));
  assert.ok(lossy.peakQ < 0.9 * ideal.peakQ && lossy.peakQ < 0.9 * insulating.peakQ, `peak Q ${lossy.peakQ} (20 Ω·cm), ${ideal.peakQ} (ideal ground), ${insulating.peakQ} (insulating)`);
});

test("the RLCK subcircuit with its substrate network simulates in ngspice as its own network computes", { skip: skipNgspiceFor("ihp-sg13g2") }, () => {
  const pdk = loadPdk("ihp-sg13g2");
  const x = extractRfParasitics(spiralInductorCell(pdk, { guardRing: true }).layout, pdk, { fGhz: 5 });
  assert.match(x.subckt, /^LG1 G1_m 0 /m);
  const net = ["* rlck substrate check", x.subckt, `X1 a 0 ${x.subcktName}`, "I1 0 a AC 1", ".ac lin 3 2e9 1e10", ".end"].join("\n");
  const r = runNetlist(net, pdk);
  const plot = r.plots[0];
  const vi = plot.variables.findIndex((v) => v.name.toLowerCase() === "v(a)");
  assert.ok(vi >= 0 && plot.imag);
  for (let k = 0; k < plot.data[0].length; k++) {
    const f = plot.data[0][k];
    const z = rfNetworkImpedance(x.network, f, "p", "n");
    const re = plot.data[vi][k], im = plot.imag![vi][k];
    assert.ok(Math.hypot(re - z.re, im - z.im) / Math.hypot(z.re, z.im) < 0.01, `${f / 1e9} GHz: ngspice ${re}+j${im}, network ${z.re}+j${z.im}`);
  }
});

test("RF PEX: a guard ring is a shorted turn (its eddy current lowers L and Q, coupled as Neumann's integral says); a patterned shield screens the silicon", () => {
  for (const id of PDKS) {
    const pdk = loadPdk(id);
    const bare = extractRfParasitics(spiralInductorCell(pdk, {}).layout, pdk, { fGhz: 5 });
    const ring = extractRfParasitics(spiralInductorCell(pdk, { guardRing: true }).layout, pdk, { fGhz: 5 });
    assert.equal(bare.loops.length, 0);
    assert.equal(ring.loops.length, 1, `${id}: the ring is found as a closed loop`);
    const g = ring.loops[0];
    assert.equal(g.net, "gnd");
    assert.ok(g.lNh > 0.3 && g.lNh < 2 && g.rOhm > 0, JSON.stringify({ ...g, segs: g.segs.length }));
    const k = ring.couplings.find((c) => c.b === g.name)!;
    assert.ok(k && Math.abs(k.k) > 0.1 && Math.abs(k.k) < 0.5, `${id}: k ${k?.k}`);
    // Against a brute-force Neumann double sum over the two centerlines.
    let m = 0;
    for (const a of ring.paths[0].segs) for (const o of g.segs) m += neumann(a, o);
    assert.ok(Math.abs(Math.abs(k.mNh) / (Math.abs(m) * 1e9) - 1) < 0.02, `${id}: M ${k.mNh} nH, Neumann ${m * 1e9} nH`);
    const [b] = ring.branches;
    assert.ok(b.lEffNh < b.lNh && b.rEffOhm >= b.rOhm && b.qEff <= b.q, `${id}: ${JSON.stringify(b)}`);
    assert.match(ring.subckt, new RegExp(`^K\\d+ LB1 L${g.name} `, "m"));
    // The shield: part of the coil couples to it instead of the silicon.
    const pgs = extractRfParasitics(spiralInductorCell(pdk, { pgs: true }).layout, pdk, { fGhz: 5 });
    const [p] = pgs.branches;
    assert.ok(p.cShieldFf > 1 && p.cFf < bare.branches[0].cFf && p.rSubOhm > bare.branches[0].rSubOhm, `${id}: ${JSON.stringify(p)}`);
    assert.equal(pgs.loops.length, 0, "a patterned shield has no closed loop around the coil");
  }
});

/** Neumann's mutual inductance of two centerline segments (nm), by a plain midpoint sum (H). */
function neumann(a: { sx: number; sy: number; ex: number; ey: number; zUm: number; tUm: number }, b: typeof a): number {
  const N = 160;
  const la = Math.hypot(a.ex - a.sx, a.ey - a.sy), lb = Math.hypot(b.ex - b.sx, b.ey - b.sy);
  if (!la || !lb) return 0;
  const cos = ((a.ex - a.sx) * (b.ex - b.sx) + (a.ey - a.sy) * (b.ey - b.sy)) / (la * lb);
  if (Math.abs(cos) < 1e-9) return 0;
  const dz = (a.zUm + a.tUm / 2 - b.zUm - b.tUm / 2) * 1000;
  let s = 0;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    const ta = (i + 0.5) / N, tb = (j + 0.5) / N;
    s += 1 / Math.max(500, Math.hypot(a.sx + ta * (a.ex - a.sx) - b.sx - tb * (b.ex - b.sx), a.sy + ta * (a.ey - a.sy) - b.sy - tb * (b.ey - b.sy), dz));
  }
  return 1e-7 * cos * s * (la / N) * (lb / N) * 1e-9;
}

test("spiral inductor: a shield and a guard ring together are one grounded conductor (tied, DRC clean)", () => {
  for (const id of PDKS) {
    const pdk = loadPdk(id);
    const { layout, estimate } = spiralInductorCell(pdk, { pgs: true, guardRing: true });
    assert.equal(runDrc(layout).length, 0, id);
    const ex = extractLayout(layout, pdk);
    // A 45° shape is extracted as its slabs (`<id>~k`).
    const netOf = (id: string) => ex.netOfShape.get(id) ?? ex.netOfShape.get(`${id}~0`);
    const shieldNets = new Set(layout.shapes.filter((s) => s.role === "user" && s.net === "gnd").map((s) => netOf(s.id)));
    const ringNets = new Set(layout.shapes.filter((s) => s.role === "guard" && LAYER[s.layer]?.kind === "metal").map((s) => netOf(s.id)));
    assert.equal(shieldNets.size, 1, `${id}: the shield is one piece`);
    assert.deepEqual([...ringNets], [...shieldNets], `${id}: the ring is on the shield's net`);
    assert.ok(!shieldNets.has(undefined), `${id}: every shield shape is extracted`);
    assert.equal(ex.opens.length, 0, `${id}: ${JSON.stringify(ex.opens)}`);
    assert.ok(!ex.shorts.some((s) => s.labels.includes("gnd")), `${id}: ${JSON.stringify(ex.shorts)}`);
    assert.ok(layout.notes?.some((n) => /tied to the guard ring/.test(n)));
    assert.equal(layout.pins.filter((p) => p.net === "gnd").length, 1, "one ground pin");
    assert.ok(Number.isFinite(estimate.qEst));
  }
});

test("spiral estimate: Q with the substrate, the shield and the capacitance across the coil, peaking below its self-resonance", () => {
  for (const id of PDKS) {
    const pdk = loadPdk(id);
    const e = spiralInductorCell(pdk, { freqGhz: 5 }).estimate;
    // The conductor alone at 5 GHz: ωL/R(f) is above what the coil keeps with its shunts.
    const st = stackupOf(pdk);
    assert.ok(e.cParallelFf > 1 && e.cOxFf > 10, JSON.stringify(e));
    assert.ok(e.qPeakGhz < e.srfGhz && e.qPeak >= e.qEst - 1e-9, JSON.stringify(e));
    // The plain LC with the oxide's half at the port, and nothing else, resonates higher than with the parallel capacitance added.
    const lc = (c: number) => 1 / (2 * Math.PI * Math.sqrt(e.lNh * 1e-9 * c)) / 1e9;
    assert.ok(e.srfGhz < lc(e.cParallelFf * 1e-15), `${id}: SRF ${e.srfGhz} vs ${lc(e.cParallelFf * 1e-15)}`);
    // Ideal ground under the oxide: no silicon loss, higher Q.
    const ideal = spiralInductorCell(withSubstrate(id, 0), { freqGhz: 5 }).estimate;
    assert.ok(ideal.qPeak > e.qPeak, `${id}: ${ideal.qPeak} (ideal ground) vs ${e.qPeak}`);
    // A patterned shield on lossy silicon raises the peak Q.
    const pgs = spiralInductorCell(pdk, { pgs: true, freqGhz: 5 }).estimate;
    assert.ok(pgs.qPeak > e.qPeak, `${id}: with a shield ${pgs.qPeak}, without ${e.qPeak} (${st.substrate.resistivityOhmCm} Ω·cm)`);
  }
});

test("CPW: the effective permittivity rises as the oxide over the silicon thins, and conductive silicon adds loss", () => {
  const base = { kind: "cpw" as const, w: 10, gap: 6, h: 5, er: 4, lengthUm: 200, rsOhmSq: 0.01, sigma: 3e7, t: 3e-6, fGhz: 10, groundW: 20, subEr: 11.9, subThicknessUm: 250, subSigma: 10 };
  const eps = [1000, 50, 10, 5, 2, 0.5].map((h) => lineEstimate({ ...base, hOxUm: h }).epsEff);
  for (let i = 1; i < eps.length; i++) assert.ok(eps[i] > eps[i - 1], eps.join(", "));
  assert.ok(Math.abs(eps[0] - (4 + 1) / 2) < 0.02, "thick oxide: (ε_ox + 1)/2");
  assert.ok(eps[eps.length - 1] > 5.5 && eps[eps.length - 1] < (11.9 + 1) / 2 + 1e-9, "thin oxide: towards (ε_si + 1)/2");
  assert.ok(Math.abs(cpwFillingFactor(10, 6, 1e6) - 0.5) < 1e-3);
  const lossy = lineEstimate({ ...base, hOxUm: 5 }), lossless = lineEstimate({ ...base, hOxUm: 5, subSigma: 0 });
  assert.ok(lossy.substrateLossDbPerMm > 0.1 && lossless.substrateLossDbPerMm === 0 && lossy.lossDbPerMm > lossless.lossDbPerMm);
  // Without the substrate fields the oxide is a half space, as before.
  assert.equal(lineEstimate(base).epsEff, 2.5);
  for (const id of PDKS) {
    const pdk = loadPdk(id);
    const e = cpwLineCell(pdk, {}).estimate;
    assert.ok(e.epsEff > (stackupOf(pdk).oxideEr + 1) / 2, `${id}: ε_eff ${e.epsEff}`);
    assert.ok(e.substrateLossDbPerMm > 0 && e.lossDbPerMm > e.substrateLossDbPerMm, JSON.stringify(e));
    assert.equal(cpwLineCell(pdk, { kind: "microstrip" }).estimate.substrateLossDbPerMm, 0, "the plane screens the silicon");
  }
});

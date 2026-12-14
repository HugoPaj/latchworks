// Analog modgens, floorplans and layout constraints on every PDK package: 2D common-centroid
// quads, ratioed current mirrors (1D and 2D), folded transistors, matched resistor and MIM
// capacitor arrays, serpentine resistors, the two-row and symmetric floorplans, pins on chosen
// edges, and checking a layout against its constraints. Every layout must be clean in the
// built-in DRC with the package's own rules and in LVS against its circuit. No simulator needed.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  checkLayoutConstraints,
  deviceCentroid,
  extractLayout,
  floorplanOf,
  freeConstraintId,
  generateLayoutFromCell,
  modgenOrder,
  modgenRows,
  regenerateDevice,
  removeConstraint,
  runDrc,
  runLvs,
  setDeviceOverride,
  upsertConstraint,
  validateConstraints,
  type GenerateOptions,
  type LayoutCell,
  type LayoutConstraint,
} from "../core/layout.ts";
import { capArrayCentroids, capArrayOrder, capArrayShape } from "../core/layout-cap-array.ts";
import type { Circuit } from "../core/netlist.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { templateProject } from "../core/model/templates.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { extractParasiticSubckt, netParasitics } from "../core/pex.ts";
import { circuitOf, mos, ota, passives, twoTerminal } from "./layout-fixtures.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));

function clean(pdk: Pdk, circuit: Circuit, opts: GenerateOptions, what: string): LayoutCell {
  const layout = generateLayoutFromCell(circuit, { pdk }, opts);
  const drc = runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`);
  assert.deepEqual(drc, [], `${what}: DRC clean`);
  const lvs = runLvs(circuit, layout, { pdk });
  assert.equal(lvs.verdict, "clean", `${what}: ${lvs.summary} ${JSON.stringify(lvs.netMismatches)}`);
  return layout;
}

const group = (id: string, devices: string[], pattern: "common-centroid-1d" | "common-centroid-2d" | "interdigitated", extra: Partial<LayoutConstraint> = {}): LayoutConstraint => ({ id, kind: "matched-group", devices, pattern, ...extra }) as LayoutConstraint;

test("modgen orders: common centroid mirrors, interdigitation spreads, 2D rows mirror each other", () => {
  assert.deepEqual(modgenOrder([2, 2], "common-centroid"), [0, 1, 1, 0]);
  assert.deepEqual(modgenOrder([1, 2], "common-centroid"), [1, 0, 1], "a 1:2 mirror: the odd unit in the middle");
  assert.deepEqual(modgenOrder([4, 4], "common-centroid"), [0, 0, 1, 1, 1, 1, 0, 0], "fingers in twos share their diffusion");
  assert.deepEqual(modgenOrder([2, 2], "interdigitated", false), [0, 1, 0, 1]);
  const centroid = (order: number[], k: number) => { const xs = order.flatMap((d, i) => (d === k ? [i] : [])); return xs.reduce((a, b) => a + b, 0) / xs.length; };
  for (const counts of [[2, 2], [2, 4], [1, 3], [3, 3], [2, 6]]) {
    const o = modgenOrder(counts, "common-centroid");
    assert.equal(o.length, counts.reduce((a, b) => a + b, 0));
    if (counts.filter((c) => c % 2).length <= 1) for (const k of counts.keys()) assert.equal(centroid(o, k), (o.length - 1) / 2, `${counts}: device ${k} centred`);
  }
  const [r1, r2] = modgenRows([2, 2], "common-centroid-2d");
  assert.deepEqual(r2, [...r1].reverse(), "the second row is the first mirrored");
  assert.throws(() => modgenRows([1, 2], "common-centroid-2d"), /even/);
});

test("capacitor arrays: the shape fills exactly, every unit is placed, centroids sit on the middle", () => {
  assert.deepEqual(capArrayShape(32), { rows: 4, cols: 8 });
  assert.deepEqual(capArrayShape(16), { rows: 4, cols: 4 });
  assert.deepEqual(capArrayShape(9), { rows: 3, cols: 3 });
  assert.ok(capArrayShape(64).rows <= 8, "at most eight rows");
  // A binary-weighted 5-bit DAC: 16, 8, 4, 2, 1 and the dummy LSB.
  const counts = [16, 8, 4, 2, 1, 1];
  const g = capArrayOrder(counts, 4, 8);
  const placed = counts.map((_, i) => g.cells.flat().filter((k) => k === i).length);
  assert.deepEqual(placed, counts, "every unit placed once");
  const cen = capArrayCentroids(g, counts.length);
  for (const i of [0, 1, 2, 3]) assert.deepEqual([Math.abs(cen[i].x), Math.abs(cen[i].y)], [0, 0], `C${i} on the middle`);
  // The two odd units stand point-symmetric about the middle.
  assert.deepEqual([cen[4].x, cen[4].y], [-cen[5].x, -cen[5].y]);
  // An odd total puts the odd unit in the middle place.
  const g3 = capArrayOrder([4, 4, 1], 3, 3);
  assert.equal(g3.cells[1][1], 2);
  for (const c of capArrayCentroids(g3, 3)) assert.deepEqual([Math.abs(c.x), Math.abs(c.y)], [0, 0]);
  assert.throws(() => capArrayOrder([8, 8], 3, 3), /do not fit/);
  assert.throws(() => capArrayOrder([0, 2], 2, 2), /at least one unit/);
});

for (const pdk of PDKS) {
  const { res, cap } = passives(pdk);

  if (cap && pdk.layout?.devices?.[cap.id]?.mim)
    test(`[${pdk.id}] a binary-weighted MIM DAC as a 2D common-centroid array`, () => {
      const ms = [16, 8, 4, 2, 1, 1];
      const ids = ms.map((_, i) => `C${i}`);
      const c = circuitOf(pdk, "cdac", ms.map((m, i) => twoTerminal(cap, ids[i], "top", `b${i}`, "0", 5, 5, m)), ["top", ...ms.map((_, i) => `b${i}`)]);
      const layout = clean(pdk, c, { layoutConstraints: [group("MG1", ids, "common-centroid-2d")] }, "2D MIM array");
      assert.ok((layout.notes ?? []).some((n) => /MG1: .* in a 4 × 8 common-centroid array of 32 units/.test(n)), (layout.notes ?? []).join("\n"));
      const problems = checkLayoutConstraints(layout);
      assert.deepEqual(problems.map((p) => p.severity), ["warning"], JSON.stringify(problems));
      assert.match(problems[0].message, /C4, C5 have an odd number of units/);
      // Capacitors of two top nets fall back to one row, with the reason.
      const split = circuitOf(pdk, "cc", [twoTerminal(cap, "C1", "a", "c", "0", 5, 5, 2), twoTerminal(cap, "C2", "b", "d", "0", 5, 5, 2)]);
      const one = clean(pdk, split, { layoutConstraints: [group("MG1", ["C1", "C2"], "common-centroid-2d")] }, "MIM pair on two top nets");
      assert.ok((one.notes ?? []).some((n) => /top plates are on .*1D common centroid/.test(n)), (one.notes ?? []).join("\n"));
    });

  test(`[${pdk.id}] 2D common-centroid modgens of a diff pair and of a guarded PMOS mirror with dummies`, () => {
    const cons = [group("MG1", ["M1", "M2"], "common-centroid-2d"), group("MG2", ["M3", "M4"], "common-centroid-2d", { guardRing: true, dummies: true })];
    const layout = clean(pdk, ota(pdk), { layoutConstraints: cons }, "OTA with 2D modgens");
    assert.deepEqual(layout.notes, []);
    assert.deepEqual(checkLayoutConstraints(layout), [], "the centroids coincide, the ring and dummies are drawn");
    const m1 = layout.devices.find((d) => d.id === "M1")!, m3 = layout.devices.find((d) => d.id === "M3")!;
    assert.equal(m1.modgen, "MG1");
    assert.ok(m3.guardRing && m3.dummies);
    // Two rows of gates: each device has fingers in both.
    const rows = (id: string) => new Set(layout.shapes.filter((s) => s.device === id && s.role === "gate").map((s) => s.y1));
    assert.ok(rows("M1").size >= 2 && rows("M2").size >= 2, "fingers of each device in two rows");
    // Extraction sees one device per instance with all its fingers.
    const ex = extractLayout(layout, pdk);
    assert.equal(ex.devices.find((d) => d.id === "M1")!.fingers, 2);
  });

  test(`[${pdk.id}] ratioed current mirrors: 1:2 in one row and 2:4 in two rows`, () => {
    const mirror = (a: number, b: number) => circuitOf(pdk, "mirror", [mos(pdk, "MA", "nmos", { d: "a", g: "a", s: "0", b: "0" }, a, undefined, a), mos(pdk, "MB", "nmos", { d: "b", g: "a", s: "0", b: "0" }, b, undefined, b)]);
    for (const [a, b, pattern] of [[1, 2, "common-centroid-1d"], [2, 4, "common-centroid-2d"], [2, 2, "interdigitated"]] as const) {
      const layout = clean(pdk, mirror(a, b), { layoutConstraints: [group("MG1", ["MA", "MB"], pattern)] }, `${a}:${b} ${pattern}`);
      assert.deepEqual(layout.notes, [], `${a}:${b} ${pattern} is drawn as one modgen`);
      assert.deepEqual(checkLayoutConstraints(layout), []);
      if (pattern !== "interdigitated") {
        const ca = deviceCentroid(layout, "MA")!, cb = deviceCentroid(layout, "MB")!;
        assert.ok(Math.abs(ca.x - cb.x) <= 2 * layout.lambda && Math.abs(ca.y - cb.y) <= 2 * layout.lambda, `${a}:${b}: one centroid`);
      }
    }
    // A group the strip cannot hold falls back to separate devices, and says why.
    const odd = generateLayoutFromCell(mirror(1, 2), { pdk }, { layoutConstraints: [group("MG1", ["MA", "MB"], "common-centroid-2d")] });
    assert.match(odd.notes.join(" "), /MG1: .*even/);
  });

  test(`[${pdk.id}] a transistor folded into rows keeps its fingers`, () => {
    const c = circuitOf(pdk, "fold", [mos(pdk, "MP", "pmos", { d: "o", g: "i", s: "vdd", b: "vdd" }, 6, undefined, 6)]);
    const layout = clean(pdk, c, { layoutConstraints: [{ id: "D1", kind: "device", device: "MP", folds: 3 }] }, "PMOS in three rows");
    assert.equal(layout.devices[0].folds, 3);
    assert.equal(new Set(layout.shapes.filter((s) => s.role === "gate").map((s) => s.y1)).size, 3);
    assert.deepEqual(checkLayoutConstraints(layout), []);
  });

  test(`[${pdk.id}] matched resistors and MIM capacitors, and a serpentine resistor`, () => {
    const rr = circuitOf(pdk, "rr", [twoTerminal(res, "R1", "a", "c", "0", 1, 4, 2), twoTerminal(res, "R2", "b", "c", "0", 1, 4, 2)]);
    for (const pattern of ["common-centroid-1d", "interdigitated"] as const) {
      const layout = clean(pdk, rr, { layoutConstraints: [group("MG1", ["R1", "R2"], pattern, { dummies: true })] }, `resistors ${pattern}`);
      assert.deepEqual(checkLayoutConstraints(layout), [], `resistors ${pattern} match`);
      assert.ok(layout.shapes.some((s) => s.role === "dummy"), "dummy resistors at the ends");
    }
    for (const legs of [2, 3, 4]) {
      const c = circuitOf(pdk, "serp", [twoTerminal(res, "R1", "a", "c", "0", 1, 12)]);
      const layout = clean(pdk, c, { layoutConstraints: [{ id: "D1", kind: "device", device: "R1", folds: legs }] }, `serpentine of ${legs} legs`);
      assert.equal(layout.shapes.filter((s) => s.layer === "RES").length, legs);
      const r = extractLayout(layout, pdk).devices.find((d) => d.id === "R1")!;
      assert.ok(Math.abs(r.l - 12) < 0.05, `the legs add up to the body's length (${r.l})`);
    }
    if (cap) {
      const cc = circuitOf(pdk, "cc", [twoTerminal(cap, "C1", "a", "c", "0", 5, 5, 2), twoTerminal(cap, "C2", "b", "c", "0", 5, 5, 2)]);
      for (const pattern of ["common-centroid-1d", "interdigitated"] as const) {
        const layout = clean(pdk, cc, { layoutConstraints: [group("MG1", ["C1", "C2"], pattern)] }, `MIM ${pattern}`);
        assert.deepEqual(checkLayoutConstraints(layout), [], `MIM ${pattern} match`);
      }
    }
  });

  test(`[${pdk.id}] floorplans: two rows with the channel between, symmetric pairs, pins on edges`, () => {
    const row = clean(pdk, ota(pdk), { matchPairs: false }, "one row");
    const two = clean(pdk, ota(pdk), { matchPairs: false, floorplan: "2d-rows" }, "two rows");
    const w = (l: LayoutCell) => l.bbox.x2 - l.bbox.x1;
    assert.ok(w(two) < w(row), "two rows are narrower than one");
    const pm = two.devices.filter((d) => d.kind === "pmos"), nm = two.devices.filter((d) => d.kind === "nmos");
    assert.ok(Math.min(...pm.map((d) => d.bbox.y1)) > Math.max(...nm.map((d) => d.bbox.y2)), "PMOS above NMOS");
    assert.ok(two.shapes.some((s) => s.layer === "NWELL" && !s.device), "neighbouring wells merged");

    const sym: LayoutConstraint = { id: "S1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"], ["M3", "M4"]], selfSymmetric: ["M5"] };
    const s = clean(pdk, ota(pdk), { matchPairs: false, floorplan: "symmetric", layoutConstraints: [sym] }, "symmetric");
    assert.deepEqual(checkLayoutConstraints(s), [], "pairs mirror about one axis, M5 on it");
    assert.equal(s.devices.find((d) => d.id === "M2")!.orientation, "MY", "the right-hand device is mirrored");
    // The same constraint on the plain row is broken, and the check says so.
    assert.ok(checkLayoutConstraints(row, [sym]).some((f) => f.severity === "error"));

    const edged = clean(pdk, ota(pdk), { pinEdges: { inp: "W", inn: "E", out: "N" } }, "pins on edges");
    const pin = (n: string) => edged.pins.find((p) => p.net === n)!;
    assert.equal(pin("inp").x1, edged.bbox.x1 + 2 * edged.lambda, "inp on the west edge");
    assert.equal(pin("inn").x2, edged.bbox.x2 - 2 * edged.lambda, "inn on the east edge");
    assert.ok(pin("out").y2 >= Math.max(...edged.pins.filter((p) => p.net !== "out").map((p) => p.y2)), "out on the north edge");
  });
}

test("symmetric floorplan: a StrongARM's mirrored nets get mirrored tracks, so each pair's parasitics match", () => {
  // In one row the clock's track ran beside one output only (3.5 fF against 0.7 fF on SKY130),
  // which alone gave the comparator a 90 mV offset after layout. Mirrored nets now share a track
  // or cross over at the axis, so each net of a pair sees the same wiring around it.
  const sym: LayoutConstraint = { id: "S1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"], ["M3", "M4"], ["M5", "M6"], ["M7", "M8"], ["M9", "M10"]], selfSymmetric: ["M0"] };
  for (const pdk of PDKS) {
    const project = templateProject("strongarm", pdk);
    const cell = project.cells[0];
    const { circuit } = toCircuit(cell, { pdk, project });
    const layout = clean(pdk, circuit, { name: cell.name, floorplan: "symmetric", layoutConstraints: [sym] }, `${pdk.id} StrongARM symmetric`);
    assert.ok(layout.shapes.some((s) => s.layer === "MET4" && (s.net === "outp" || s.net === "outn")), `${pdk.id}: the outputs cross over at the axis`);
    const P = netParasitics(extractParasiticSubckt(circuit, layout, { pdk }));
    const near = (a: number, b: number, rel: number, abs: number) => Math.abs(a - b) <= abs + rel * Math.max(a, b);
    for (const [a, b] of [["inp", "inn"], ["outp", "outn"], ["n1", "n2"]]) {
      const x = P.get(a)!, y = P.get(b)!;
      assert.ok(near(x.r, y.r, 0.02, 1), `${pdk.id} ${a}/${b}: R ${x.r} vs ${y.r} Ω`);
      assert.ok(near(x.c + x.cc, y.c + y.cc, 0.03, 0), `${pdk.id} ${a}/${b}: C ${x.c + x.cc} vs ${y.c + y.cc} F`);
      for (const n of ["clk", "vdd", "0", "n3"]) {
        const cx = x.couplings.find((k) => k.net === n)?.c ?? 0, cy = y.couplings.find((k) => k.net === n)?.c ?? 0;
        assert.ok(near(cx, cy, 0.1, 0.05e-15), `${pdk.id} ${a}/${b} to ${n}: ${cx} vs ${cy} F`);
      }
    }
    assert.ok(!layout.notes.some((n) => n.startsWith("Symmetry:")), `${pdk.id}: ${layout.notes.filter((n) => n.startsWith("Symmetry:")).join(" ")}`);
    // The same constraint on the plain row is not drawn mirrored, and the generator says so.
    const row = generateLayoutFromCell(circuit, { pdk }, { name: cell.name, floorplan: "row", layoutConstraints: [sym] });
    assert.ok(row.notes.some((n) => n.startsWith("S1: this floorplan does not mirror")), `${pdk.id}: the row says to choose the symmetric floorplan`);
    // With no floorplan chosen, a vertical symmetry constraint makes it symmetric.
    assert.equal(floorplanOf({ layoutConstraints: [sym] }), "symmetric");
    assert.equal(floorplanOf({ layoutConstraints: [{ ...sym, axis: "horizontal" } as LayoutConstraint] }), "row");
    const auto = generateLayoutFromCell(circuit, { pdk }, { name: cell.name, layoutConstraints: [sym] });
    assert.deepEqual(auto.shapes.filter((s) => s.layer === "MET4").length, layout.shapes.filter((s) => s.layer === "MET4").length, `${pdk.id}: the default is the symmetric floorplan`);
  }
});

test("symmetric floorplan: a matched pair of the symmetry is split about the axis (ABBA | BAAB), so it is common-centroid and mirrored at once", () => {
  // Three modgens (input pair, latch, loads) side by side gave 53 mV of offset after layout on
  // SKY130: only one can sit on the axis, so the nets between them were not mirrored. Split in
  // halves either side of the axis, each device's fingers centre on it and every pair mirrors.
  const sym: LayoutConstraint = { id: "S1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"], ["M3", "M4"], ["M5", "M6"], ["M7", "M8"], ["M9", "M10"]], selfSymmetric: ["M0"] };
  const groups = [group("MG1", ["M1", "M2"], "common-centroid-1d", { dummies: true }), group("MG2", ["M3", "M4"], "common-centroid-1d", { dummies: true }), group("MG3", ["M5", "M6"], "common-centroid-1d", { dummies: true })];
  for (const pdk of PDKS) {
    const project = templateProject("strongarm", pdk);
    const cell = project.cells[0];
    const { circuit } = toCircuit(cell, { pdk, project });
    const layout = clean(pdk, circuit, { name: cell.name, layoutConstraints: [...groups, sym] }, `${pdk.id} StrongARM split modgens`);
    assert.deepEqual(checkLayoutConstraints(layout).filter((f) => f.severity === "error").map((f) => f.message), [], `${pdk.id}: constraints hold`);
    assert.ok(!layout.notes.some((n) => n.startsWith("Symmetry:") || n.startsWith("MG") || n.startsWith("S1")), `${pdk.id}: ${layout.notes.join(" ")}`);
    // Two rows about one axis: the PMOS loads over the channel, the latch and input pair under it.
    const box = (id: string) => layout.devices.find((d) => d.id === id)!.bbox;
    assert.ok(box("M5").y1 > box("M1").y2 && box("M9").y1 > box("M3").y2, `${pdk.id}: PMOS over NMOS`);
    assert.ok(layout.bbox.x2 - layout.bbox.x1 < 3 * (layout.bbox.y2 - layout.bbox.y1) + 40000, `${pdk.id}: not one long row (${layout.bbox.x2 - layout.bbox.x1} × ${layout.bbox.y2 - layout.bbox.y1} nm)`);
    // Each device's gate fingers, by x: the axis is halfway between M9 and M10.
    const fingers = (id: string) => layout.shapes.filter((s) => s.layer === "POLY" && s.device === id && s.role !== "dummy" && s.y2 - s.y1 > s.x2 - s.x1).map((s) => (s.x1 + s.x2) / 2).sort((a, b) => a - b);
    const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
    const axis = (mean(fingers("M9")) + mean(fingers("M10"))) / 2;
    for (const [a, b] of [["M1", "M2"], ["M3", "M4"], ["M5", "M6"]]) {
      const fa = fingers(a), fb = fingers(b);
      assert.ok(fa.length >= 4 && fa.length === fb.length, `${pdk.id} ${a}: ${fa.length} fingers`);
      assert.ok(fa.some((x) => x < axis) && fa.some((x) => x > axis), `${pdk.id} ${a}: fingers either side of the axis`);
      assert.ok(Math.abs(mean(fa) - axis) <= 10 && Math.abs(mean(fb) - axis) <= 10, `${pdk.id} ${a}/${b}: centroids ${mean(fa)}, ${mean(fb)} on the axis ${axis}`);
      // Mirror images with the devices swapped.
      assert.deepEqual(fa.map((x) => Math.round(2 * axis - x)).sort((p, q) => p - q), fb.map(Math.round), `${pdk.id} ${a} mirrors onto ${b}`);
    }
    const P = netParasitics(extractParasiticSubckt(circuit, layout, { pdk }));
    const near = (a: number, b: number, rel: number, abs: number) => Math.abs(a - b) <= abs + rel * Math.max(a, b);
    for (const [a, b] of [["inp", "inn"], ["outp", "outn"], ["n1", "n2"]]) {
      const x = P.get(a)!, y = P.get(b)!;
      // The crossover is the one thing drawn differently (a metal-4 jumper and its via 3s against a
      // metal-3 jog); the jog's net hops through two via 3s of its own where it fits, so the pair
      // stays inside the parasitic mismatch check's 5 % (it was 9 % on IHP without the hop).
      assert.ok(near(x.r, y.r, 0.05, 1), `${pdk.id} ${a}/${b}: R ${x.r} vs ${y.r} Ω`);
      assert.ok(near(x.c + x.cc, y.c + y.cc, 0.03, 0), `${pdk.id} ${a}/${b}: C ${x.c + x.cc} vs ${y.c + y.cc} F`);
      for (const n of ["clk", "vdd", "0", "n3"]) {
        const cx = x.couplings.find((k) => k.net === n)?.c ?? 0, cy = y.couplings.find((k) => k.net === n)?.c ?? 0;
        assert.ok(near(cx, cy, 0.1, 0.05e-15), `${pdk.id} ${a}/${b} to ${n}: ${cx} vs ${cy} F`);
      }
    }
  }
});

test("symmetric floorplan: a 2D common-centroid pair splits too (each half's fingers halved until it draws), and an update in place leaves the halves to a regeneration", () => {
  const sym: LayoutConstraint = { id: "S1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"], ["M3", "M4"], ["M5", "M6"], ["M7", "M8"], ["M9", "M10"]], selfSymmetric: ["M0"] };
  const groups = [group("MG1", ["M1", "M2"], "common-centroid-2d"), group("MG2", ["M3", "M4"], "common-centroid-2d"), group("MG3", ["M5", "M6"], "common-centroid-2d")];
  const pdk = loadPdk("sky130");
  const project = templateProject("strongarm", pdk);
  const cell = project.cells[0];
  const { circuit } = toCircuit(cell, { pdk, project });
  const opts = { name: cell.name, layoutConstraints: [...groups, sym] };
  const layout = clean(pdk, circuit, opts, "StrongARM 2D split modgens");
  assert.ok(!layout.notes.some((n) => n.startsWith("MG")), layout.notes.join(" "));
  for (const id of ["M1", "M2", "M3", "M4", "M5", "M6"]) assert.equal(layout.devices.find((d) => d.id === id)!.split, true, `${id} split`);
  // The record's finger count is what is drawn.
  const drawn = layout.shapes.filter((s) => s.layer === "POLY" && s.device === "M1" && s.role !== "dummy" && s.y2 - s.y1 > s.x2 - s.x1).length;
  assert.equal(layout.devices.find((d) => d.id === "M1")!.fingers, drawn);
  const r = regenerateDevice(circuit, layout, { pdk }, "M1", opts);
  assert.equal(runLvs(circuit, r.layout, { pdk }).clean, true, "LVS stays clean");
  assert.deepEqual(r.summary.relocated, []);
  assert.ok(r.summary.notes.some((n) => /M1 and M2: drawn as halves/.test(n)), r.summary.notes.join(" "));
});

test("symmetric floorplan: two crossing pairs stacked in the channel both cross over, their jumpers kept apart", () => {
  for (const pdk of PDKS) {
    const circuit = circuitOf(pdk, "xx2", [
      mos(pdk, "M1", "nmos", { d: "a", g: "b", s: "0", b: "0" }, 2, undefined, 2),
      mos(pdk, "M2", "nmos", { d: "b", g: "a", s: "0", b: "0" }, 2, undefined, 2),
      mos(pdk, "M3", "nmos", { d: "c", g: "e", s: "a", b: "0" }, 2, undefined, 2),
      mos(pdk, "M4", "nmos", { d: "e", g: "c", s: "b", b: "0" }, 2, undefined, 2),
      mos(pdk, "M5", "nmos", { d: "c", g: "a", s: "0", b: "0" }, 2, undefined, 2),
      mos(pdk, "M6", "nmos", { d: "e", g: "b", s: "0", b: "0" }, 2, undefined, 2),
      mos(pdk, "M7", "nmos", { d: "t", g: "clk", s: "0", b: "0" }, 2, undefined, 2),
    ], ["a", "b", "c", "e", "clk", "0"]);
    const sym: LayoutConstraint = { id: "S1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"], ["M3", "M4"], ["M5", "M6"]], selfSymmetric: ["M7"] };
    const layout = clean(pdk, circuit, { name: "xx2", floorplan: "symmetric", layoutConstraints: [sym] }, `${pdk.id} two crossing pairs`);
    // Each crossover puts metal 4 on its pair: one net's jumper, and the other's matching hop where it fits.
    const jumpers = new Set(layout.shapes.filter((s) => s.layer === "MET4").map((s) => s.net));
    const why = `${pdk.id}: both pairs cross over (${[...jumpers]}; ${layout.notes.filter((n) => n.startsWith("Symmetry:")).join(" ")})`;
    assert.ok([["a", "b"], ["c", "e"]].every(([x, y]) => jumpers.has(x) || jumpers.has(y)) && [...jumpers].every((n) => "abce".includes(n!)), why);
    assert.ok(!layout.notes.some((n) => /could not cross over/.test(n)), why);
  }
});

test("constraint list editing and validation", () => {
  const pdk = PDKS[0];
  const c = ota(pdk);
  let list: LayoutConstraint[] = [];
  list = upsertConstraint(list, group(freeConstraintId(list, "matched-group"), ["M1", "M2"], "common-centroid-2d"));
  assert.equal(list[0].id, "MG1");
  list = upsertConstraint(list, group(freeConstraintId(list, "matched-group"), ["M2", "M5"], "interdigitated"));
  assert.equal(list.length, 1, "M2 moves to the new group; the old one, left with one device, goes");
  list = setDeviceOverride(list, "M3", { guardRing: true });
  list = setDeviceOverride(list, "M3", { folds: 2 });
  assert.deepEqual(list.filter((x) => x.kind === "device").map((x) => x.kind === "device" && [x.device, x.guardRing, x.folds]), [["M3", true, 2]]);
  list = setDeviceOverride(list, "M3", { guardRing: undefined, folds: 1 });
  assert.ok(!list.some((x) => x.kind === "device"), "an empty override is removed");
  list = upsertConstraint(list, { id: "N1", kind: "net", net: "out", role: "diff-pair" });
  list = upsertConstraint(list, { id: "S1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M9"]] });
  const found = validateConstraints(list, c).map((f) => f.message).join(" | ");
  assert.match(found, /M9 is not in the schematic/);
  assert.match(found, /without its partner/);
  assert.deepEqual(removeConstraint(list, "S1").map((x) => x.id), list.filter((x) => x.id !== "S1").map((x) => x.id));
});

test("net constraints: minimum width, shields and pair lengths are checked", () => {
  const pdk = PDKS[0];
  const layout = generateLayoutFromCell(ota(pdk), { pdk }, {});
  const wide = checkLayoutConstraints(layout, [{ id: "N1", kind: "net", net: "out", minWidthNm: 10 * layout.lambda }]);
  assert.match(wide[0].message, /narrower than/);
  assert.deepEqual(checkLayoutConstraints(layout, [{ id: "N1", kind: "net", net: "out", minWidthNm: layout.lambda }]), []);
  const shield = checkLayoutConstraints(layout, [{ id: "N2", kind: "net", net: "x", role: "shielded", shieldNet: "nothing" }]);
  assert.match(shield[0].message, /no nothing shield/);
  const pair = checkLayoutConstraints(layout, [{ id: "N3", kind: "net", net: "inp", role: "diff-pair", partnerNet: "out" }]);
  assert.ok(pair.length <= 1);
});

test("the modgen, constraint and ECO modules name no PDK", () => {
  for (const f of ["layout-modgen.ts", "layout-constraints.ts", "layout-eco.ts", "layout-generate.ts", "layout-cap-array.ts"]) {
    const src = readFileSync(new URL(`../core/${f}`, import.meta.url), "utf8").toLowerCase();
    for (const id of PDKS.map((p) => p.id.toLowerCase())) assert.ok(!src.includes(id), `${f} mentions ${id}`);
    for (const word of ["sky130", "gf180", "sg13", "nfet_", "pfet_"]) assert.ok(!src.includes(word), `${f} mentions ${word}`);
  }
});

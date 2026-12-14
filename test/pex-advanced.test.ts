// Sign-off-grade extraction: the whole routing stack (metal 4 to the top metals), overlap
// capacitance between layers (with the shielded area taken off the ground capacitance), the
// distributed RC network and its reduction against hand-worked values, layout-dependent
// effects (SA/SB/SD and well proximity) measured on drawn geometry and written only where a
// model takes them, the Magic foundry-extraction job and its netlist read back, the
// hierarchy's view configuration, and pre vs post-layout across corners. No simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { extractLayout, generateLayoutFromCell, type LayoutCell } from "../core/layout.ts";
import { buildNetlist } from "../core/netlist.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { backAnnotate, extractParasiticSubckt, netParasitics, pexOnlyNets, type ParasiticTech } from "../core/pex.ts";
import { distributedNet } from "../core/pex-distributed.ts";
import { applyLdeToLine, bsim4InvSa, extractLde, ldeParamsOf, ldeValues, lengthSuffix, wpeIntegrals, wpeOfGates } from "../core/pex-lde.ts";
import { disjointPieces, edgeFringe, overlapCapacitance, overlapDensity, overWells, sidewallCoupling, subtractBoxes, unshieldedRun } from "../core/pex-overlap.ts";
import { computeFastNetParasitics, couplingKey, updateFastNetParasitics } from "../core/pex-budget.ts";
import { comparePrePostCorners } from "../core/pex-corners.ts";
import { foundryCellLayout } from "../core/foundry-cells.ts";
import { buildMagicPexJob, magicPexAvailable, magicPexUnextracted, MAGIC_PEX_CAP_OUT, MAGIC_PEX_OUT, readMagicPexNetlist, readMagicPexRun, readSignoffRun, SIGNOFF_PEX_VIEW, signoffChecks } from "../core/signoff.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { provideStandIns } from "./fixtures/foundry-standin.ts";
import { applyViewConfig, blockViewRows, describeViewConfig, SIGNOFF_PEX_VIEW_ID } from "../core/model/view-config.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

const close = (a: number, b: number, rel = 1e-6) => assert.ok(Math.abs(a - b) <= rel * Math.abs(b) + 1e-21, `${a} vs ${b}`);
const project = (pdk: Pdk, cells: Project["cells"]): Project => ({ format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells });
const inverter = (pdk: Pdk) => {
  const circuit = toCircuit(inverterCell(pdk), { pdk, project: project(pdk, []) }).circuit;
  return { circuit, layout: generateLayoutFromCell(circuit, { pdk }) };
};

// ---------- the whole stack ----------

test("extraction covers metal 4, metal 5 and the top metals, with overlap between layers", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const { circuit, layout } = inverter(pdk);
  const y = layout.bbox.y2 + 20_000;
  const strip = (id: string, layer: LayoutCell["shapes"][number]["layer"], net: string, b: { x1: number; y1: number; x2: number; y2: number }) => ({ id, layer, net, role: "user" as const, ...b });
  const shapes = [
    strip("m4", "MET4", "aux4", { x1: 0, y1: y, x2: 40_000, y2: y + 1000 }),
    strip("m5", "MET5", "aux5", { x1: 10_000, y1: y - 5000, x2: 12_000, y2: y + 5000 }),
    strip("t1", "TOPMETAL1", "auxt1", { x1: 20_000, y1: y - 5000, x2: 23_000, y2: y + 5000 }),
    strip("t2", "TOPMETAL2", "auxt2", { x1: 0, y1: y + 2000, x2: 40_000, y2: y + 6000 }),
  ];
  const pin = (net: string, layer: LayoutCell["shapes"][number]["layer"], x: number, yy: number) => ({ name: net, net, layer, x1: x - 100, y1: yy - 100, x2: x + 100, y2: yy + 100 });
  const big: LayoutCell = {
    ...layout,
    shapes: [...layout.shapes, ...shapes],
    pins: [...layout.pins, pin("aux4", "MET4", 500, y + 500), pin("aux5", "MET5", 11_000, y - 4500), pin("auxt1", "TOPMETAL1", 21_500, y - 4500), pin("auxt2", "TOPMETAL2", 500, y + 4000)],
    bbox: { ...layout.bbox, y2: y + 6000, x2: Math.max(layout.bbox.x2, 40_000) },
  };
  const tech: ParasiticTech = { layers: { MET4: { sheetRes: 0.05, areaCap: 10, fringeCap: 0 }, MET5: { sheetRes: 0.04, areaCap: 8, fringeCap: 0 }, TOPMETAL1: { sheetRes: 0.02, areaCap: 5, fringeCap: 0 }, TOPMETAL2: { sheetRes: 0.01, areaCap: 4, fringeCap: 0 } } };
  const pex = extractParasiticSubckt(circuit, big, { pdk }, { tech });
  const net = (n: string) => pex.nets.find((x) => x.net === n)!;
  for (const n of ["aux4", "aux5", "auxt1", "auxt2"]) assert.ok(net(n), `${n} is extracted`);
  close(net("aux4").r, 0.05 * 40, 1e-9);
  close(net("aux5").r, 0.04 * 5, 1e-9);
  close(net("auxt1").r, (0.02 * 10) / 3, 1e-9);
  close(net("auxt2").r, 0.01 * 10, 1e-9);
  // MET5 over MET4: 2 µm × 1 µm at 1/(1/8 − 1/10) = 40 aF/µm².
  close(overlapDensity(tech, "MET5", "MET4"), 40, 1e-12);
  const c45 = pex.coupling.find((k) => [k.a, k.b].sort().join() === "aux4,aux5")!;
  close(c45.c, 80e-18, 1e-9);
  assert.ok(pex.overlap!.some((o) => [o.a, o.b].sort().join() === "aux4,aux5"));
  // TOPMETAL2 over TOPMETAL1: 3 µm × 3 µm.
  close(pex.coupling.find((k) => [k.a, k.b].sort().join() === "auxt1,auxt2")!.c, 9 * (1 / (1 / 4 - 1 / 5)) * 1e-18, 1e-9);
  // MET5 under TOPMETAL2 is two layers apart, with no TOPMETAL1 between them there: they
  // couple directly (2 µm × 3 µm at 1/(1/4 − 1/8) = 8 aF/µm²), unless the reach is one layer.
  close(pex.coupling.find((k) => [k.a, k.b].sort().join() === "aux5,auxt2")!.c, 6 * 8e-18, 1e-9);
  const near = extractParasiticSubckt(circuit, big, { pdk }, { tech, overlap: 1 });
  assert.equal(near.coupling.some((k) => [k.a, k.b].sort().join() === "aux5,auxt2"), false);
  // The upper wire's plate over the lower one is shielded from the substrate: 2 µm² × 8 aF less.
  const none = extractParasiticSubckt(circuit, big, { pdk }, { tech, overlap: false });
  close(none.nets.find((x) => x.net === "aux5")!.c - net("aux5").c, 2 * 8e-18, 1e-6);
  assert.equal(none.coupling.some((k) => [k.a, k.b].sort().join() === "aux4,aux5"), false);
  assert.match(pex.spice, /overlap between layers counted/);
});

test("a net's overlapping pieces on one layer are cut apart, their seams measured", () => {
  // A via pad standing out above and below a wire of its net: the later pad keeps what the wire
  // does not cover, two boxes, each meeting the wire along the pad's width.
  const cut = disjointPieces([
    { id: "wire", layer: "MET1", box: { x1: 0, y1: 0, x2: 10_000, y2: 1000 }, net: "n" },
    { id: "pad", layer: "MET1", box: { x1: 4000, y1: -500, x2: 6000, y2: 1500 }, net: "n" },
    { id: "other", layer: "MET1", box: { x1: 10_000, y1: 0, x2: 12_000, y2: 1000 }, net: "m" },
    { id: "via", layer: "VIA1", box: { x1: 4500, y1: 0, x2: 5500, y2: 1000 }, net: "n" },
  ]);
  const n = cut.filter((p) => p.layer === "MET1" && p.net === "n");
  assert.deepEqual(n.map((p) => p.of), ["wire", "pad", "pad"]);
  const area = n.reduce((a, p) => a + (p.box.x2 - p.box.x1) * (p.box.y2 - p.box.y1), 0);
  assert.equal(area, 10_000 * 1000 + 2 * 2000 * 500, "the union's area, once");
  // Outline less seams is the union's outline: the wire's 22 µm and the pad's two 0.5 µm sides above and below.
  const outline = n.reduce((a, p) => a + 2 * (p.box.x2 - p.box.x1 + p.box.y2 - p.box.y1) - p.seam, 0);
  assert.equal(outline, 22_000 + 4 * 500);
  // Another net's metal against it, and other layers, are no seam.
  assert.deepEqual(cut.filter((p) => p.net !== "n" || p.layer !== "MET1").map((p) => [p.id, p.seam]), [["other", 0], ["via", 0]]);
});

test("overlap of a wire over its own net couples nothing but still shields", () => {
  const r = overlapCapacitance(
    [
      { id: "a", layer: "MET1", box: { x1: 0, y1: 0, x2: 10_000, y2: 1000 }, net: "n" },
      { id: "b", layer: "MET2", box: { x1: 0, y1: 0, x2: 1000, y2: 10_000 }, net: "n" },
      { id: "c", layer: "POLY", box: { x1: 0, y1: 0, x2: 1000, y2: 1000 }, net: "m" },
    ],
    undefined,
  );
  assert.equal(r.pairs.size, 1, "only MET1 over POLY couples (different nets)");
  close(r.shielded.get("b")!, 1, 1e-12);
  close(r.shielded.get("a")!, 1, 1e-12);
  assert.ok([...r.pairs.keys()][0].includes("m"));
});

test("overlap reaches across the stack: metal 3 over metal 1 couples where no metal 2 lies between", () => {
  const tech: ParasiticTech = { layers: { MET1: { areaCap: 40 }, MET2: { areaCap: 20 }, MET3: { areaCap: 10 } } };
  const m1 = { id: "m1", layer: "MET1" as const, box: { x1: 0, y1: 0, x2: 10_000, y2: 2000 }, net: "low" };
  const m3 = { id: "m3", layer: "MET3" as const, box: { x1: 0, y1: 0, x2: 10_000, y2: 2000 }, net: "high" };
  const d31 = overlapDensity(tech, "MET3", "MET1");
  close(d31, 1 / (1 / 10 - 1 / 40), 1e-12);
  // No metal 2: 20 µm² of direct metal 3 to metal 1, and metal 3's plate shielded from the substrate.
  const open = overlapCapacitance([m1, m3], tech);
  close(open.pairs.get("high\u0000low")!, 20 * d31, 1e-12);
  close(open.shielded.get("m3")!, 20, 1e-12);
  // One layer of reach only (the old default) misses it, and leaves the plate on the substrate.
  assert.equal(overlapCapacitance([m1, m3], tech, { levels: 1 }).pairs.size, 0);
  assert.equal(overlapCapacitance([m1, m3], tech, { levels: 1 }).shielded.get("m3"), undefined);
  // A metal 2 shield over all of it: no direct coupling, metal 3 to metal 2 and metal 2 to metal 1 instead.
  const m2 = { id: "m2", layer: "MET2" as const, box: { x1: -1000, y1: -1000, x2: 11_000, y2: 3000 }, net: "shield" };
  const shielded = overlapCapacitance([m1, m2, m3], tech);
  assert.equal(shielded.pairs.get("high\u0000low"), undefined);
  close(shielded.pairs.get("high\u0000shield")!, 20 * overlapDensity(tech, "MET3", "MET2"), 1e-12);
  close(shielded.pairs.get("low\u0000shield")!, 20 * overlapDensity(tech, "MET2", "MET1"), 1e-12);
  assert.ok(shielded.overlaps.every((o) => !(o.upper === "m3" && o.lower === "m1")));
  // Half covered: half the direct coupling is left, the rest goes through the shield.
  const half = { ...m2, box: { x1: -1000, y1: -1000, x2: 5000, y2: 3000 } };
  const partial = overlapCapacitance([m1, half, m3], tech);
  close(partial.pairs.get("high\u0000low")!, 10 * d31, 1e-12);
  close(partial.pairs.get("high\u0000shield")!, 10 * overlapDensity(tech, "MET3", "MET2"), 1e-12);
  close(partial.shielded.get("m3")!, 20, 1e-12);
  // The shield on the same net as one side still takes the field (and couples nothing itself).
  const ownNet = overlapCapacitance([m1, { ...m2, net: "low" }, m3], tech);
  assert.deepEqual([...ownNet.pairs.keys()], ["high\u0000low"]);
  close(ownNet.pairs.get("high\u0000low")!, 20 * overlapDensity(tech, "MET3", "MET2"), 1e-12);
});

test("rectangle subtraction and the open run between two wires", () => {
  const box = { x1: 0, y1: 0, x2: 10, y2: 10 };
  const area = (bs: { x1: number; y1: number; x2: number; y2: number }[]) => bs.reduce((a, b) => a + (b.x2 - b.x1) * (b.y2 - b.y1), 0);
  assert.equal(area(subtractBoxes(box, [{ x1: 2, y1: 2, x2: 4, y2: 4 }])), 96);
  assert.equal(area(subtractBoxes(box, [{ x1: -5, y1: -5, x2: 20, y2: 20 }])), 0);
  assert.equal(area(subtractBoxes(box, [{ x1: 0, y1: 0, x2: 5, y2: 10 }, { x1: 3, y1: 0, x2: 8, y2: 10 }])), 20);
  const a = { x1: 0, y1: 0, x2: 100, y2: 10 }, b = { x1: 20, y1: 40, x2: 140, y2: 50 };
  assert.deepEqual(unshieldedRun(a, b, []), { gap: 30, run: 80, open: 80, horizontal: true, intervals: [[20, 100]] });
  // A wire in the gap over [50, 70] interrupts the run; one beside the gap does not.
  const r = unshieldedRun(a, b, [{ x1: 50, y1: 15, x2: 70, y2: 25 }, { x1: 0, y1: 60, x2: 200, y2: 70 }])!;
  assert.equal(r.open, 60);
  assert.deepEqual(r.intervals, [[20, 50], [70, 100]]);
  assert.equal(unshieldedRun(a, { x1: 120, y1: 40, x2: 140, y2: 50 }, []), null, "corner to corner: no facing run");
});

test("side-by-side coupling: a wire of the same layer between two others shields them", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const { circuit, layout } = inverter(pdk);
  const sMin = layout.rules.minSpacing.MET4!;
  const y = layout.bbox.y2 + 20_000;
  const w = 1000;
  const strip = (id: string, net: string, x1: number, y1: number, x2: number, y2: number) => ({ id, layer: "MET4" as const, net, role: "user" as const, x1, y1, x2, y2 });
  const pin = (net: string, x: number, yy: number) => ({ name: net, net, layer: "MET4" as const, x1: x - 100, y1: yy - 100, x2: x + 100, y2: yy + 100 });
  // Aggressor and victim 3 spacings apart (inside the coupling range), the shield in the middle.
  const yv = y + w + 3 * sMin;
  const build = (shieldTo: number | null): LayoutCell => ({
    ...layout,
    shapes: [
      ...layout.shapes,
      strip("aggr", "aggr", 0, y, 40_000, y + w),
      strip("vict", "vict", 0, yv, 40_000, yv + w),
      ...(shieldTo !== null ? [strip("shield", "shield", 0, y + w + sMin, shieldTo, y + w + 2 * sMin)] : []),
    ],
    pins: [...layout.pins, pin("aggr", 500, y + 500), pin("vict", 500, yv + 500), ...(shieldTo !== null ? [pin("shield", 500, y + w + 1.5 * sMin)] : [])],
    bbox: { ...layout.bbox, y2: yv + w, x2: Math.max(layout.bbox.x2, 40_000) },
  });
  const tech: ParasiticTech = { layers: { MET4: { couplingCap: 60, fringeCap: 0, areaCap: 10 } } };
  const cc = (lay: LayoutCell) => extractParasiticSubckt(circuit, lay, { pdk }, { tech }).coupling.find((k) => [k.a, k.b].sort().join() === "aggr,vict")?.c ?? 0;
  const bare = cc(build(null));
  close(bare, 60 * 40 * (1 / 3) * 1e-18, 1e-9);
  assert.equal(cc(build(40_000)), 0, "a full-length shield leaves no direct coupling");
  close(cc(build(10_000)), (bare * 3) / 4, 1e-9);
  // The shield itself couples to both, at one spacing.
  const shielded = extractParasiticSubckt(circuit, build(40_000), { pdk }, { tech });
  close(shielded.coupling.find((k) => [k.a, k.b].sort().join() === "aggr,shield")!.c, 60 * 40 * 1e-18, 1e-9);
  // The fast snapshot agrees, and moving the shield away brings the coupling back without
  // either of the two nets being edited (the update recomputes the shield's neighbours).
  const fastTech = { ...pdk.layout?.parasitics, ...tech } as ParasiticTech;
  const full = computeFastNetParasitics(build(10_000), fastTech, { env: { pdk } });
  close(full.coupling[couplingKey("aggr", "vict")], (bare * 3) / 4, 1e-9);
  const moved = build(10_000);
  moved.shapes = moved.shapes.map((s) => (s.id === "shield" ? { ...s, x1: 60_000, x2: 70_000 } : s));
  const inc = updateFastNetParasitics(full, moved, [], fastTech, { env: { pdk } });
  assert.equal(inc.mode, "incremental", inc.fallback);
  close(inc.coupling[couplingKey("aggr", "vict")], bare, 1e-9);
  assert.deepEqual(inc.coupling, computeFastNetParasitics(moved, fastTech, { env: { pdk } }).coupling);
});

test("diffusion pad junction capacitance goes to the device's body, not ground", () => {
  const pdk = loadPdk("sky130");
  const { circuit, layout } = inverter(pdk);
  const ex = extractLayout(layout);
  // A pad drawn over the PMOS drain, reaching out of it: its extra area is a junction to the n-well (vdd).
  const drain = ex.pieces.find((p) => p.layer === "DIFF" && p.channel && p.net === "out" && ex.devices.some((d) => d.kind === "pmos" && d.bbox.x1 <= p.box.x2 && p.box.x1 <= d.bbox.x2 && d.bbox.y1 <= p.box.y2 && p.box.y1 <= d.bbox.y2))!;
  const pad = { id: "pad", layer: "DIFF" as const, role: "user" as const, x1: drain.box.x1, y1: drain.box.y1 - 2000, x2: drain.box.x2, y2: drain.box.y1 + 200 };
  const lay: LayoutCell = { ...layout, shapes: [...layout.shapes, pad] };
  const want = ((drain.box.x2 - drain.box.x1) * 2000 * (pdk.layout?.parasitics?.junctionCap ?? 0)) / 1e6;
  assert.ok(want > 0);
  for (const mode of ["lumped", "distributed"] as const) {
    const pex = extractParasiticSubckt(circuit, lay, { pdk }, { ports: ["in", "out"], mode });
    const toBody = pex.subckt.instances.filter((i) => "passive" in i && i.passive === "c" && i.id.startsWith("pexb"));
    assert.equal(toBody.length, 1, mode);
    const c = toBody[0] as { conn: Record<string, string>; value: number };
    assert.equal(c.conn.n, "vdd", mode);
    close(c.value, want * 1e-18, 1e-9);
    // Still counted in the net's capacitance.
    const base = extractParasiticSubckt(circuit, layout, { pdk }, { ports: ["in", "out"], mode });
    close(pex.nets.find((n) => n.net === "out")!.c - base.nets.find((n) => n.net === "out")!.c, want * 1e-18, 1e-6);
  }
});

// ---------- distributed RC ----------

test("distributed: a 100 µm strip reduces to the exact series resistance, capacitance conserved", () => {
  const spec = {
    net: "a",
    portName: "a",
    nodePrefix: "a_d",
    pieces: [{ id: "p", shape: "s", layer: "MET1" as const, box: { x1: 0, y1: 0, x2: 100_000, y2: 1000 } }],
    cuts: [],
    pins: [{ x: 500, y: 500, layer: "MET1" as const }],
    terminals: [{ name: "a_M1_gate", box: { x1: 99_000, y1: 0, x2: 100_000, y2: 1000 } }],
    pieceCap: new Map([["p", 1000]]),
    tech: { layers: { MET1: { sheetRes: 0.1 } } },
  };
  const r = distributedNet(spec);
  assert.equal(r.meshNodes, 16);
  assert.equal(r.nodes, 2, "the chain between port and terminal is eliminated");
  assert.equal(r.resistors.length, 1);
  close(r.resistors[0].r, 15 * 0.1 * 6.25, 1e-9);
  close(r.caps.reduce((a, c) => a + c.aF, 0), 1000, 1e-9);
  assert.equal(r.alias.get("a_M1_gate"), "a_M1_gate");
  // Finer mesh: 99 squares between the end nodes (each segment's 0.1 Ω kept).
  close(distributedNet({ ...spec, maxSegments: 100, minR: 0.01 }).resistors[0].r, 9.9, 1e-9);
  // No reduction: every segment stays.
  const raw = distributedNet({ ...spec, reduce: false });
  assert.equal(raw.nodes, 16);
  assert.equal(raw.resistors.length, 15);
  // A middle tap stays as a node; the strip splits there.
  const tapped = distributedNet({ ...spec, terminals: [...spec.terminals, { name: "a_M2_gate", box: { x1: 49_000, y1: 0, x2: 51_000, y2: 1000 } }] });
  assert.equal(tapped.nodes, 3);
  close(tapped.resistors.reduce((a, x) => a + x.r, 0), 15 * 0.625, 1e-9);
  // Tiny resistances are merged away: the whole strip becomes one node.
  const merged = distributedNet({ ...spec, minR: 10 });
  assert.equal(merged.nodes, 1);
  assert.equal(merged.alias.get("a_M1_gate"), "a");
});

test("distributed: a finely meshed low-resistance wire keeps its whole resistance", () => {
  // 17 nodes, 16 segments of 0.25 Ω each: every one below minR (0.5 Ω), 4 Ω end to end.
  const spec = {
    net: "a",
    portName: "a",
    nodePrefix: "a_d",
    pieces: [{ id: "p", shape: "s", layer: "MET1" as const, box: { x1: 0, y1: 0, x2: 100_000, y2: 1000 } }],
    cuts: [],
    pins: [{ x: 500, y: 500, layer: "MET1" as const }],
    terminals: [{ name: "a_M1_gate", box: { x1: 99_000, y1: 0, x2: 100_000, y2: 1000 } }],
    pieceCap: new Map([["p", 1000]]),
    tech: { layers: { MET1: { sheetRes: (0.25 * 17) / 100 } } },
    maxSegments: 17,
  };
  const raw = distributedNet({ ...spec, reduce: false });
  assert.equal(raw.resistors.length, 16);
  for (const r of raw.resistors) close(r.r, 0.25, 1e-9);
  const r = distributedNet(spec);
  assert.equal(r.nodes, 2);
  assert.equal(r.resistors.length, 1);
  close(r.resistors[0].r, 4, 1e-9);
  close(r.caps.reduce((a, c) => a + c.aF, 0), 1000, 1e-9);
  // A tap at every node: the taps may slide onto a neighbour, but the chain keeps its resistance
  // (at most minR lost at each end, where a stub is folded onto the port or the last tap).
  const taps = Array.from({ length: 15 }, (_, k) => {
    const x = ((k + 1.5) * 100_000) / 17;
    return { name: `t${k}`, box: { x1: x - 100, y1: 0, x2: x + 100, y2: 1000 } };
  });
  const tapped = distributedNet({ ...spec, terminals: [...spec.terminals, ...taps] });
  const total = tapped.resistors.reduce((a, x) => a + x.r, 0);
  assert.equal(tapped.resistors.length, tapped.nodes - 1, "still a chain");
  assert.ok(total >= 4 - 2 * 0.5 && total <= 4 + 1e-9, `${total} Ω`);
  assert.ok(tapped.nodes < 17, "and smaller than the mesh");
  // Every tap still lands on a node of the chain.
  for (const t of taps) assert.ok(tapped.alias.get(t.name));
  close(tapped.caps.reduce((a, c) => a + c.aF, 0), 1000, 1e-9);
  // A resolution coarser than the whole wire folds it into one node.
  assert.equal(distributedNet({ ...spec, minR: 5 }).nodes, 1);
});

test("distributed: a transistor's fingers are in parallel at its terminal", () => {
  // Two diffusion fingers of one source, each contacted up to a metal strip fed in its middle.
  const finger = (x: number) => ({ x1: x, y1: 0, x2: x + 500, y2: 500 });
  const spec = {
    net: "s",
    portName: "s",
    nodePrefix: "s_d",
    pieces: [
      { id: "m", shape: "m", layer: "MET1" as const, box: { x1: 0, y1: 0, x2: 10_000, y2: 500 } },
      { id: "d1", shape: "d1", layer: "DIFF" as const, box: finger(0) },
      { id: "d2", shape: "d2", layer: "DIFF" as const, box: finger(9500) },
    ],
    cuts: [0, 9500].map((x) => ({ layer: "CONT" as const, box: { x1: x + 150, y1: 150, x2: x + 350, y2: 350 } })),
    pins: [{ x: 5000, y: 250, layer: "MET1" as const }],
    terminals: [{ name: "s_M1_source", box: { x1: 0, y1: 0, x2: 10_000, y2: 500 }, at: "diffusion" as const }],
    pieceCap: new Map<string, number>(),
    tech: { layers: { MET1: { sheetRes: 1 }, CONT: { cutRes: 100 } } },
    // An odd number of segments puts the port's node in the middle, so both fingers are alike.
    maxSegments: 15,
  };
  const r = (s: typeof spec) => {
    const net = distributedNet(s);
    assert.equal(net.resistors.length, 1, JSON.stringify(net.resistors));
    return net.resistors[0].r;
  };
  const one = r({ ...spec, terminals: [{ ...spec.terminals[0], box: finger(0) }] });
  assert.ok(one > 100, `${one} Ω through one contact`);
  close(r(spec), one / 2, 1e-9);
  // Without saying where it meets the net, the terminal lands on one finger only.
  close(r({ ...spec, terminals: [{ name: "s_M1_source", box: spec.terminals[0].box }] }), one, 1e-9);
});

test("distributed: a diode-connected transistor's drain stays on its diffusion, its gate on its poly", () => {
  // Drain diffusion and gate poly of one net, joined above by a metal strip through two contacts.
  const gate = { x1: 600, y1: 0, x2: 800, y2: 2000 };
  const spec = {
    net: "d",
    portName: "d",
    nodePrefix: "d_d",
    pieces: [
      { id: "diff", shape: "diff", layer: "DIFF" as const, box: { x1: 0, y1: 0, x2: 500, y2: 2000 } },
      { id: "poly", shape: "poly", layer: "POLY" as const, box: { x1: 600, y1: -500, x2: 800, y2: 3000 } },
      { id: "m", shape: "m", layer: "MET1" as const, box: { x1: 0, y1: 2600, x2: 800, y2: 3000 } },
      { id: "mv", shape: "mv", layer: "MET1" as const, box: { x1: 0, y1: 1700, x2: 500, y2: 3000 } },
    ],
    cuts: [
      { layer: "CONT" as const, box: { x1: 150, y1: 1750, x2: 350, y2: 1950 } },
      { layer: "CONT" as const, box: { x1: 620, y1: 2700, x2: 780, y2: 2900 } },
    ],
    pins: [{ x: 250, y: 2800, layer: "MET1" as const }],
    terminals: [
      { name: "d_M1_drain", box: { x1: 0, y1: 0, x2: 1400, y2: 2000 }, at: "diffusion" as const },
      { name: "d_M1_gate", box: { x1: 0, y1: 0, x2: 1400, y2: 2000 }, at: "gate" as const, gates: [gate] },
    ],
    pieceCap: new Map<string, number>(),
    tech: { layers: { MET1: { sheetRes: 0.1 }, POLY: { sheetRes: 50 }, CONT: { cutRes: 100 } } },
  };
  const net = distributedNet(spec);
  const drain = net.alias.get("d_M1_drain"), g = net.alias.get("d_M1_gate");
  assert.ok(drain && g && drain !== g, `drain ${drain}, gate ${g}`);
  // The contact and the poly run lie between the gate and the port; one contact, the drain's.
  const path = (a: string) => net.resistors.filter((x) => x.a === a || x.b === a).reduce((s, x) => s + x.r, 0);
  assert.ok(path(drain!) >= 100 && path(drain!) < 110, `drain ${path(drain!)} Ω`);
  assert.ok(path(g!) > 100 + 50 * 2, `gate ${path(g!)} Ω`);
});

for (const id of listPdkIds()) {
  test(`[${id}] distributed extraction is a valid, connected netlist with the lumped totals`, () => {
    const pdk = loadPdk(id);
    const { circuit, layout } = inverter(pdk);
    const ports = ["in", "out"];
    const lumped = extractParasiticSubckt(circuit, layout, { pdk }, { ports });
    const dist = extractParasiticSubckt(circuit, layout, { pdk }, { ports, mode: "distributed" });
    assert.equal(dist.mode, "distributed");
    assert.ok(dist.network!.length >= 4);
    assert.ok(dist.network!.every((n) => n.nodes <= n.meshNodes));
    close(dist.stats.totalC, lumped.stats.totalC, 1e-3);
    assert.deepEqual(dist.nets.map((n) => [n.net, n.r]), lumped.nets.map((n) => [n.net, n.r]), "per-net figures are the same in both modes");
    assert.match(dist.spice, /\* Model: distributed RC along the wiring/);
    // Every node reaches a port or ground through resistors and devices.
    const parent = new Map<string, string>();
    const find = (a: string): string => (parent.get(a) ?? a) === a ? a : find(parent.get(a)!);
    const join = (a: string, b: string) => parent.set(find(a), find(b));
    const nodes = new Set<string>();
    for (const i of dist.subckt.instances) {
      const conn = Object.values((i as { conn: Record<string, string> }).conn);
      conn.forEach((n) => nodes.add(n));
      if ("passive" in i && i.passive === "c") continue;
      for (const n of conn.slice(1)) join(conn[0], n);
    }
    for (const n of nodes) assert.ok([...dist.ports, "0"].some((p) => find(p) === find(n)), `${n} floats`);
    for (const i of dist.subckt.instances) if ("passive" in i) assert.ok(dist.owners[i.id]?.length, i.id);
    // It back-annotates and netlists like the lumped one, and the per-net view still works.
    const post = backAnnotate(circuit, dist);
    assert.match(buildNetlist(post, pdk), new RegExp(`^\\.subckt ${dist.name} in out`, "m"));
    assert.ok(netParasitics(dist).get("out"));
    assert.ok(pexOnlyNets(dist, pdk, ["out"]).stats.capacitors > 0);
  });
}

// ---------- layout-dependent effects ----------

/** A two-finger NMOS in one diffusion, its outer source/drain joined in metal 1. */
function twoFinger(base: LayoutCell, well?: { x1: number; y1: number; x2: number; y2: number }): LayoutCell {
  const r = (id: string, layer: LayoutCell["shapes"][number]["layer"], x1: number, y1: number, x2: number, y2: number) => ({ id, layer, x1, y1, x2, y2 });
  return {
    ...base,
    shapes: [
      r("d", "DIFF", 0, 0, 3000, 1000),
      r("g1", "POLY", 1000, -200, 1150, 1200),
      r("g2", "POLY", 1850, -200, 2000, 1200),
      r("gb", "POLY", 1000, 1200, 2000, 1400),
      r("c1", "CONT", 200, 400, 400, 600),
      r("c2", "CONT", 2600, 400, 2800, 600),
      r("m", "MET1", 100, 300, 2900, 700),
      r("c3", "CONT", 1400, 400, 1600, 600),
      r("m2", "MET1", 1350, 350, 1650, 650),
      ...(well ? [r("w", "NWELL", well.x1, well.y1, well.x2, well.y2)] : []),
    ].map((s) => ({ ...s, role: "user" as const })),
    labels: [],
    pins: [],
    devices: [],
    terminals: [],
    refs: undefined,
    library: undefined,
    bbox: { x1: -500, y1: -500, x2: 9000, y2: 2000 },
  };
}

test("SA, SB and SD are measured from each gate finger to the edges of its diffusion", () => {
  const pdk = loadPdk("sky130");
  const { layout } = inverter(pdk);
  const lay = twoFinger(layout);
  const ex = extractLayout(lay);
  const mos = ex.devices.filter((d) => d.kind === "nmos");
  assert.equal(mos.length, 1, JSON.stringify(ex.devices));
  assert.equal(mos[0].fingers, 2);
  const [l] = extractLde(lay, ex);
  assert.equal(l.fingers, 2);
  assert.equal(l.axis, "x");
  assert.equal(l.sharedDiffusion, true);
  close(l.sa, 1.0);
  close(l.sb, 1.0);
  close(l.sd, 0.7);
  close(l.l, 0.15);
  // BSIM4 effective SA over the fingers: 1/mean(1/(sa_i + L/2)) − L/2, finger 2 sits 1.85 µm from the left edge.
  close(l.saEff, 1 / ((1 / (1 + 0.075) + 1 / (1.85 + 0.075)) / 2) - 0.075, 1e-5);
  assert.equal(l.wellEdge, undefined, "no well near");
  assert.equal(l.sca, 0);
  // The drawn diffusion, 1 µm wide: the two outer regions (1 µm each) and the shared one between the fingers (0.7 µm).
  close(l.as, 2.0);
  close(l.ps, 8.0);
  close(l.ad, 0.7);
  close(l.pd, 3.4);
});

test("a diffusion shared by two transistors in series counts half to each", () => {
  const pdk = loadPdk("sky130");
  const { layout } = inverter(pdk);
  // The same strip with the two gates apart (no poly between them, no metal joining the ends): two devices.
  const two = twoFinger(layout);
  const lay = { ...two, shapes: two.shapes.filter((x) => x.id !== "gb" && x.id !== "m") };
  const ex = extractLayout(lay);
  const lde = extractLde(lay, ex).sort((a, b) => a.sa - b.sa);
  assert.equal(lde.length, 2, JSON.stringify(ex.devices.map((d) => d.id)));
  const [a, b] = lde;
  // Each: its own 1 µm outer region whole, the 0.7 µm one between the gates half.
  close(a.as + a.ad, 1.0 + 0.35);
  close(b.as + b.ad, 1.0 + 0.35);
  close(a.ps + a.pd, 4.0 + 1.7);
  close(b.ps + b.pd, 4.0 + 1.7);
});

test("well proximity: the distance to an N-well edge and its SCA/SCB/SCC integrals", () => {
  const pdk = loadPdk("sky130");
  const { layout } = inverter(pdk);
  // A well 2 µm to the right of the second finger (fingers x 1.0–1.15 and 1.85–2.0 µm, 1 µm wide).
  const lay = twoFinger(layout, { x1: 4000, y1: -3000, x2: 8000, y2: 4000 });
  const [l] = extractLde(lay, extractLayout(lay));
  assert.equal(l.inWell, false);
  close(l.wellEdge!, 2.0);
  // Each finger faces the edge across its own length (0.15 µm), not its width, nor the box over
  // both fingers with the diffusion between them.
  const a = wpeIntegrals(2.85, 0.15), b = wpeIntegrals(2.0, 0.15);
  close(l.sca, Math.round(((a.sca + b.sca) / 2) * 1e6) / 1e6, 1e-9);
  close(l.scb, Math.round(((a.scb + b.scb) / 2) * 1e6) / 1e6, 1e-9);
  // Closed form for SCA: SCref²/D·(1/SC − 1/(SC+D)).
  const i = wpeIntegrals(2.0, 1.0);
  close(i.sca, 1 / 2 - 1 / 3, 1e-12);
  assert.ok(i.scb > 0 && i.scc > 0 && i.scc < i.scb);
  // Nearer, stronger.
  assert.ok(wpeIntegrals(0.5, 1).sca > i.sca);
});

/** (1/(W·L)) ∬ f(distance to the edge) over a gate, by midpoint quadrature (µm). */
function wpeQuadrature(depth: number, sc: number, n = 4000) {
  const f = { a: (x: number) => 1 / (x * x), b: (x: number) => x * Math.exp(-10 * x), c: (x: number) => x * Math.exp(-20 * x) };
  const out = { sca: 0, scb: 0, scc: 0 };
  for (let k = 0; k < n; k++) {
    const x = sc + ((k + 0.5) / n) * depth;
    out.sca += f.a(x) / n;
    out.scb += f.b(x) / n;
    out.scc += f.c(x) / n;
  }
  return out;
}

test("WPE: an edge parallel to the poly is integrated across L, so a wide gate keeps its SCA", () => {
  // Vertical poly, L = 0.15 µm along x; a well edge 1 µm to the right, tall enough to face it all.
  const well = { x1: 1150 + 1000, y1: -20000, x2: 9000, y2: 40000 };
  const narrow = wpeOfGates([{ x1: 1000, y1: 0, x2: 1150, y2: 1000 }], [well]);
  const wide = wpeOfGates([{ x1: 1000, y1: 0, x2: 1150, y2: 20000 }], [well]);
  const q = wpeQuadrature(0.15, 1.0);
  for (const r of [narrow, wide]) {
    close(r.sca, q.sca, 1e-6);
    close(r.scb, q.scb, 1e-6);
    close(r.scc, q.scc, 1e-6);
    close(r.wellEdge!, 1.0);
  }
  // Not the 1/W the side length gave: 20× wider, the same SCA.
  close(wide.sca, narrow.sca, 1e-12);
  // An edge across the poly (above the gate) is integrated across W, and there SCA does fall with W.
  const above = { x1: -20000, y1: 0, x2: 20000, y2: 9000 };
  const up = (w: number) => wpeOfGates([{ x1: 1000, y1: -w - 1000, x2: 1150, y2: -1000 }], [above]);
  close(up(1000).sca, wpeQuadrature(1.0, 1.0).sca, 1e-6);
  close(up(20000).sca, wpeQuadrature(20, 1.0).sca, 1e-5);
  assert.ok(up(20000).sca < up(1000).sca / 10);
});

test("WPE: an edge facing part of a gate side counts for that part; fingers average by area", () => {
  const gate = { x1: 0, y1: 0, x2: 500, y2: 4000 };
  // A well to the right facing only the top quarter of the 4 µm side.
  const part = wpeOfGates([gate], [{ x1: 1500, y1: 3000, x2: 9000, y2: 9000 }]);
  const full = wpeIntegrals(1.0, 0.5);
  close(part.sca, full.sca / 4, 1e-9);
  // (Its x span starts past the gate's, so the top side faces nothing.)
  // Two fingers at different distances: the area-weighted mean of each alone.
  const well = { x1: 3000, y1: -9000, x2: 9000, y2: 9000 };
  const f1 = { x1: 0, y1: 0, x2: 200, y2: 1000 }, f2 = { x1: 1000, y1: 0, x2: 1200, y2: 1000 };
  const both = wpeOfGates([f1, f2], [well]);
  const one = wpeOfGates([f1], [well]), two = wpeOfGates([f2], [well]);
  close(both.sca, (one.sca + two.sca) / 2, 1e-12);
  close(both.wellEdge!, 1.8);
  // A box over both fingers would have been 1.2 µm deep at 1.8 µm: a different (wrong) number.
  assert.ok(Math.abs(both.sca - wpeIntegrals(1.8, 1.2).sca) > 0.01);
});

test("WPE: a PMOS sees the edges of the well it sits in, an NMOS the edges of the wells beside it", () => {
  const gate = { x1: 0, y1: 0, x2: 150, y2: 1000 };
  // PMOS: the well drawn as two abutting shapes; their shared edge is not a well edge.
  const pw = wpeOfGates([gate], [{ x1: -2000, y1: -3000, x2: 75, y2: 4000 }, { x1: 75, y1: -3000, x2: 1150, y2: 4000 }]);
  const want = [wpeIntegrals(2.0, 0.15), wpeIntegrals(1.0, 0.15), wpeIntegrals(3.0, 1.0), wpeIntegrals(3.0, 1.0)];
  close(pw.sca, want.reduce((a, w) => a + w.sca, 0), 1e-9);
  close(pw.wellEdge!, 1.0);
  // NMOS outside: only the facing edge of the well on its left counts, not its far side.
  const nm = wpeOfGates([gate], [{ x1: -4000, y1: -3000, x2: -1500, y2: 4000 }]);
  close(nm.sca, wpeIntegrals(1.5, 0.15).sca, 1e-9);
  // No well within 10 µm: nothing.
  assert.deepEqual(wpeOfGates([gate], [{ x1: 20000, y1: 0, x2: 30000, y2: 1000 }]), { sca: 0, scb: 0, scc: 0 });
});

test("LOD: the written SA/SB/SD give BSIM4's own multi-finger average the measured value", () => {
  const dev = { spice: "X{name} d g s b nch L={l} W={w} nf={nf} sa=0 sb=0 sd=0" };
  const base = { device: "M1", kind: "nmos" as const, axis: "x" as const, inWell: false, sca: 0, scb: 0, scc: 0, l: 0.15 };
  // Two fingers in one diffusion: written as measured, and BSIM4's sum is the per-finger mean.
  const shared = { ...base, fingers: 2, sharedDiffusion: true, sa: 1, sb: 1, sd: 0.7, saEff: 1 / ((1 / 1.075 + 1 / 1.925) / 2) - 0.075, sbEff: 1 / ((1 / 1.075 + 1 / 1.925) / 2) - 0.075 };
  assert.deepEqual(ldeValues(dev, shared, 2), { sa: 1, sb: 1, sd: 0.7 });
  close(bsim4InvSa(1, 0.7, 0.15, 2), 1 / (shared.saEff + 0.075), 1e-9);
  // Four fingers each in its own diffusion, 0.5 µm to each edge: SD is 0 and SA is chosen so
  // that BSIM4's sum over 4 fingers spaced L apart still averages 1/(0.5 + L/2).
  const apart = { ...base, fingers: 4, sharedDiffusion: false, sa: 0.5, sb: 0.5, sd: 0, saEff: 0.5, sbEff: 0.5 };
  const v = ldeValues(dev, apart, 4);
  assert.equal(v.sd, 0);
  close(bsim4InvSa(v.sa, 0, 0.15, 4), 1 / (0.5 + 0.075), 1e-5);
  close(bsim4InvSa(v.sb, 0, 0.15, 4), 1 / (0.5 + 0.075), 1e-5);
  assert.ok(v.sa < 0.5, "the first finger is set closer to the edge than any finger is, as the others sit further in");
  // Written as one finger: the effective value itself.
  close(ldeValues(dev, apart, 1).sa, 0.5, 1e-5);
  // Shared, but split into parallel copies of fewer fingers: refitted to the measured average.
  const split = ldeValues(dev, shared, 1);
  close(split.sa, shared.saEff, 1e-5);
  assert.equal(split.sd, 0);
});

for (const id of listPdkIds()) {
  test(`[${id}] LDE values are written only where the device's own template passes them`, () => {
    const pdk = loadPdk(id);
    const { circuit, layout } = inverter(pdk);
    const pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports: ["in", "out"] });
    assert.equal(pex.lde!.length, 2, "both transistors measured");
    for (const l of pex.lde!) {
      assert.ok(l.sa > 0 && l.sb > 0, JSON.stringify(l));
      const dev = pdk.devices.find((d) => d.id === pdk.defaultDevices[l.kind])!;
      const takes = ldeParamsOf(dev);
      assert.deepEqual(Object.keys(l.written).sort(), takes.filter((k) => ["sa", "sb", "sd", "ad", "as", "pd", "ps"].includes(k)).sort());
      // The drawn diffusion of one finger: W × the length to the diffusion's edge, the perimeter all round.
      const w = l.ps / 2 - l.sa;
      assert.ok(w > 0, JSON.stringify(l));
      close(l.as, w * l.sa, 1e-6);
      close(l.ad, (l.pd / 2 - l.sb) * l.sb, 1e-6);
      close(l.pd / 2 - l.sb, w, 1e-6);
    }
    const lines = pex.spice.split("\n").filter((l) => /^X/i.test(l) && /(nmos|pmos|fet)/i.test(l));
    assert.equal(lines.length, 2);
    for (const line of lines) {
      const dev = pdk.devices.find((d) => line.includes(d.spice.split(/\s+/).find((w, k) => k > 0 && !w.startsWith("{"))!))!;
      const takes = ldeParamsOf(dev);
      for (const k of ["sa", "sb", "sd", "sca", "scb", "scc"]) assert.equal(new RegExp(`\\s${k}=`, "i").test(line), takes.includes(k as never), `${k} on ${line}`);
      if (takes.includes("sa")) assert.match(line, new RegExp(`\\ssa=[0-9.]+${lengthSuffix(dev)}(\\s|$)`), "a measured value in the template's unit");
      // Areas in the square of the template's length unit (µm² is "p" where lengths are "u").
      if (takes.includes("ad")) assert.match(line, new RegExp(`\\sad=[0-9.]+${lengthSuffix(dev) === "u" ? "p" : ""}\\s`), line);
    }
    // Turned off: the template's own values stay.
    const off = extractParasiticSubckt(circuit, layout, { pdk }, { ports: ["in", "out"], includeLde: false });
    assert.equal(off.ldeParams, undefined);
    for (const line of off.spice.split("\n").filter((l) => /\ssa=/i.test(l))) assert.match(line, /\ssa=0(\s|$)/);
    // pexOnlyNets keeps the values.
    if (pex.ldeParams) assert.equal(pexOnlyNets(pex, pdk, ["out"]).spice.split("\n").filter((l) => /\ssa=0\.\d/.test(l)).length, lines.length);
  });
}

test("LDE tokens: replaced in place, lengths in the template's unit, the WPE integrals without one", () => {
  assert.equal(applyLdeToLine("XM1 d g s b nch L=0.15 W=1 sa=0 sb=0 sd=0 m=1", { sa: 0.54, sb: 0.6, sd: 0 }, ""), "XM1 d g s b nch L=0.15 W=1 sa=0.54 sb=0.6 sd=0 m=1");
  assert.equal(applyLdeToLine("XM1 d g s b nch L=0.15u sa=0 sca=0", { sa: 0.5, sca: 1.25 }, "u"), "XM1 d g s b nch L=0.15u sa=0.5u sca=1.25");
  assert.equal(lengthSuffix({ spice: "X{name} a b c d n L={l}u W={w}u" }), "u");
  assert.equal(lengthSuffix({ spice: "X{name} a b c d n L={l} W={w}" }), "");
  assert.deepEqual(ldeParamsOf({ spice: "X{name} a n L={l} W={w} m={m}" }), []);
});

// ---------- Magic foundry extraction ----------

const MAGIC_NETLIST = `* NGSPICE file created from inverter.ext - technology: sky130A

.subckt inverter in out vdd vss
X0 out in vdd vdd sky130_fd_pr__pfet_01v8 ad=0.58 pd=4.58 as=0.58 ps=4.58 w=2 l=0.15
X1 out in vss vss sky130_fd_pr__nfet_01v8 ad=0.29 pd=2.58 as=0.29 ps=2.58 w=1 l=0.15
R0 out out.n1 12.5
C0 in out 0.21f
C1 out vdd 0.18f
C2 in vss 0.75f
C3 out.n1 0 1.2f
.ends
.end
`;

test("the Magic extraction job runs the package's start-up file and keeps every R and C", () => {
  for (const id of listPdkIds()) {
    const pdk = loadPdk(id);
    const { layout } = inverter(pdk);
    if (!magicPexAvailable(pdk)) {
      assert.throws(() => buildMagicPexJob({ pdk, layout }), /declares no Magic start-up file.*built-in extraction/);
      continue;
    }
    const job = buildMagicPexJob({ pdk, layout });
    assert.equal(job.check, "pex-magic");
    assert.deepEqual(job.outputs, [MAGIC_PEX_OUT, MAGIC_PEX_CAP_OUT]);
    // Capacitance first, then with wire resistance (Magic's resistance pass can crash on its own).
    assert.deepEqual(job.steps.map((s) => s.tool), ["magic", "magic"]);
    assert.deepEqual(job.steps[0].args.slice(0, 4), ["-dnull", "-noconsole", "-rcfile", `{tech}/${pdk.layout!.signoff!.magic!.file}`]);
    const script = job.files.find((f) => f.name === "pex.tcl")!.text!;
    for (const line of ["extract all", "ext2spice lvs", "ext2spice cthresh 0", "ext2spice rthresh 0", `ext2spice -o ${MAGIC_PEX_OUT}`]) assert.ok(script.includes(line), line);
    assert.ok(job.files.some((f) => f.name.endsWith(".gds") && f.base64));
    // Not one of the rule-deck checks "run every check" starts.
    assert.equal(signoffChecks(pdk).some((c) => c.check === ("pex-magic" as never)), false);
  }
  assert.ok(listPdkIds().some((id) => magicPexAvailable(loadPdk(id))), "at least one package runs it");
});

test("Magic's extraction renames a foundry device cell before it extracts, and refuses one it leaves a terminal of open", () => {
  const ihp = loadPdk("ihp-sg13g2");
  provideStandIns([ihp]);
  const box = { x1: -20_000, y1: -20_000, x2: 20_000, y2: 20_000 };
  const placed = (id: string): LayoutCell => {
    const lib = foundryCellLayout(ihp, id);
    return { ...lib, name: "top", foundry: undefined, shapes: [{ id: "b", layer: "BOUNDARY", ...box, role: "cell" }], pins: [], ports: [], refs: [{ id: "Q1", cell: lib.name, x: 0, y: 0, rot: 0 }], library: { [lib.name]: lib }, bbox: box };
  };
  // A PNP Magic extracts whole: its cell gets another name, so its subcircuit is not the model's.
  const pnp = buildMagicPexJob({ pdk: ihp, layout: placed("pnpMPA") });
  assert.match(pnp.files.find((f) => f.name === "pex.tcl")!.text!, /^cellname rename pnpMPA pnpMPA_foundry$/m);
  assert.deepEqual(magicPexUnextracted(ihp, placed("pnpMPA")), []);
  // The npn13G2, which the package boxes for Netgen because Magic leaves its emitter open: refused, with what to do.
  assert.deepEqual(magicPexUnextracted(ihp, placed("npn13G2")), ["npn13G2"]);
  assert.throws(() => buildMagicPexJob({ pdk: ihp, layout: placed("npn13G2") }), /leaves a terminal of npn13G2 unconnected.*leave out --pex/);
});

test("Magic's netlist is read back as a subcircuit to simulate, renamed, with its models listed", () => {
  const pdk = loadPdk("sky130");
  const pex = readMagicPexNetlist(MAGIC_NETLIST, "inverter", pdk)!;
  assert.equal(pex.name, "inverter_signoff_pex");
  assert.deepEqual(pex.ports, ["in", "out", "vdd", "vss"]);
  assert.match(pex.spice, /^\.subckt inverter_signoff_pex in out vdd vss$/m);
  assert.doesNotMatch(pex.spice, /^\.end\s*$/m);
  assert.deepEqual(pex.devices.sort(), ["nfet_01v8", "pfet_01v8"]);
  assert.match(pex.spice, /^\* latchworks-devices: /m);
  assert.equal(pex.stats.devices, 2);
  assert.equal(pex.stats.resistors, 1);
  assert.equal(pex.stats.capacitors, 4);
  assert.equal(pex.stats.couplingCaps, 2);
  assert.equal(readMagicPexNetlist("* nothing\n", "inverter", pdk), null);
  // Read through the run: ran, a summary with the counts, and the view to adopt.
  const { layout } = inverter(pdk);
  const job = buildMagicPexJob({ pdk, layout });
  const ran = { tool: "magic", code: 0, stdout: "", stderr: "" };
  const ok = readMagicPexRun(job, { steps: [ran, ran], outputs: { [MAGIC_PEX_OUT]: MAGIC_NETLIST, [MAGIC_PEX_CAP_OUT]: MAGIC_NETLIST } }, pdk, "inverter");
  assert.equal(ok.report.status, "ran");
  assert.match(ok.report.summary, /2 devices, 1 resistors, 4 capacitors \(2 coupling\)/);
  assert.match(ok.report.note!, /Extracted \(sign-off\)/);
  assert.equal(ok.pex!.name, "inverter_signoff_pex");
  assert.equal(SIGNOFF_PEX_VIEW, SIGNOFF_PEX_VIEW_ID, "the app stores it where the view switcher finds it");
  // Missing Magic, or no netlist: a report that says what to do, nothing to adopt.
  const missing = readMagicPexRun(job, { steps: [{ tool: "magic", code: null, stdout: "", stderr: "", missing: true }], outputs: {} }, pdk, "inverter");
  assert.equal(missing.report.status, "missing");
  assert.equal(missing.pex, null);
  assert.ok(missing.report.fix);
  const empty = readSignoffRun(job, { steps: [ran, ran], outputs: { [MAGIC_PEX_OUT]: "" } });
  assert.equal(empty.status, "failed");
  assert.match(empty.summary, /wrote no extracted netlist/);
});

test("Magic's own subcircuits (standard cells placed in the cell) are renamed under the extraction's, so none meets the schematic's", () => {
  // The schematic netlist defines the library's sky130_fd_sc_hd__inv_1 too (its own port order):
  // ngspice keeps the first of two definitions, so Magic's would be dropped.
  const pdk = loadPdk("sky130");
  const text = `* NGSPICE file created from top.ext
.subckt sky130_fd_sc_hd__inv_1 VGND VPWR A Y VPB VNB
X0 Y A VGND VNB sky130_fd_pr__nfet_01v8 w=0.65 l=0.15
X1 Y A VPWR VPB sky130_fd_pr__pfet_01v8 w=1 l=0.15
.ends sky130_fd_sc_hd__inv_1

.subckt top in out vdd vss
Xsky130_fd_sc_hd__inv_1_0 vss vdd in out vdd vss sky130_fd_sc_hd__inv_1
X2 out vss vss vss sky130_fd_pr__nfet_01v8 w=1 l=0.15
C0 in out 0.2f
.ends top
.end
`;
  const pex = readMagicPexNetlist(text, "top", pdk)!;
  assert.match(pex.spice, /^\.subckt top_signoff_pex__sky130_fd_sc_hd__inv_1 VGND VPWR A Y VPB VNB$/m);
  assert.match(pex.spice, /^\.ends top_signoff_pex__sky130_fd_sc_hd__inv_1$/m);
  assert.match(pex.spice, /^Xsky130_fd_sc_hd__inv_1_0 vss vdd in out vdd vss top_signoff_pex__sky130_fd_sc_hd__inv_1$/m);
  assert.match(pex.spice, /^\.subckt top_signoff_pex in out vdd vss$/m);
  // The package's device models keep their names.
  assert.match(pex.spice, /^X2 out vss vss vss sky130_fd_pr__nfet_01v8 w=1 l=0.15$/m);
  assert.match(pex.spice, /^X0 Y A VGND VNB sky130_fd_pr__nfet_01v8 w=0.65 l=0.15$/m);
  assert.doesNotMatch(pex.spice, /^\.subckt sky130_fd_sc_hd__inv_1\b/m);
});

// ---------- the view configuration ----------

test("view configuration: per-instance and per-cell views, netlisted without touching the schematic", () => {
  const pdk = loadPdk(listPdkIds()[0]);
  const nand = { ...nand2Cell(pdk), views: [{ id: "extracted", name: "Extracted (PEX)", kind: "extracted" as const, code: ".subckt nand2_pex a b y\nR1 a y 1k\n.ends nand2_pex\n", subckt: "nand2_pex" }] };
  const bench = nand2BenchCell(nand);
  const proj = project(pdk, [nand, bench]);
  const rows = blockViewRows(bench, proj);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].choice, "schematic");
  assert.deepEqual(rows[0].available, ["schematic", "extracted-builtin"]);
  const inst = rows[0].instance;
  const applied = applyViewConfig(bench, proj, { [`inst:${inst}`]: "extracted-builtin" });
  assert.equal(applied.cell.parts.find((p) => p.name === inst)!.view, "extracted");
  assert.equal(bench.parts.find((p) => p.name === inst)!.view, undefined, "the schematic is left as drawn");
  const { circuit } = toCircuit(applied.cell, { pdk, project: applied.project });
  assert.ok((circuit.rawSubckts ?? []).some((s) => s.includes(".subckt nand2_pex")), "the extracted view is netlisted");
  assert.equal(blockViewRows(applied.cell, applied.project)[0].choice, "extracted-builtin");
  assert.equal(blockViewRows(bench, proj, { [`inst:${inst}`]: "extracted-builtin" })[0].from, "instance");
  // A view the cell does not have is reported and the instance keeps its own.
  const miss = applyViewConfig(bench, proj, { [`cell:${nand.id}`]: "extracted-signoff" });
  assert.deepEqual(miss.missing.map((m) => m.choice), ["extracted-signoff"]);
  assert.equal(miss.cell.parts.find((p) => p.name === inst)!.view, undefined);
  // Per cell, and the instance's own entry wins over it.
  const withSignoff = { ...nand, views: [...nand.views, { id: SIGNOFF_PEX_VIEW_ID, name: "Extracted (sign-off)", kind: "extracted" as const, code: ".subckt nand2_signoff_pex a b y\n.ends\n" }] };
  const proj2 = project(pdk, [withSignoff, bench]);
  const both = applyViewConfig(bench, proj2, { [`cell:${nand.id}`]: "extracted-signoff", [`inst:${inst}`]: "schematic" });
  assert.equal(both.cell.parts.find((p) => p.name === inst)!.view, undefined);
  const byCell = applyViewConfig(bench, proj2, { [`cell:${nand.id}`]: "extracted-signoff" });
  assert.equal(byCell.cell.parts.find((p) => p.name === inst)!.view, SIGNOFF_PEX_VIEW_ID);
  assert.match(describeViewConfig(blockViewRows(byCell.cell, byCell.project)), /1 extracted \(foundry pex\)/);
});

// ---------- pre vs post across corners ----------

test("pre vs post across corners: each measurement's worst corner and the overall worst", () => {
  const r = comparePrePostCorners([
    { corner: "tt", label: "Typical", pre: { gain: 40, delay: 1e-9, power: 1e-3 }, post: { gain: 38, delay: 1.2e-9, power: 1e-3 } },
    { corner: "ss", label: "Slow", pre: { gain: 36, delay: 2e-9, power: 0.8e-3 }, post: { gain: 35.5, delay: 2.8e-9, power: 0.7e-3 } },
    { corner: "ff", pre: { gain: 42, delay: 0.7e-9, power: 1.3e-3 }, post: { gain: 42.1, delay: 0.75e-9, power: 1.3e-3 } },
  ]);
  assert.equal(r.corners.length, 3);
  const m = (n: string) => r.measurements.find((x) => x.name === n)!;
  assert.equal(m("delay").worstCorner, "ss");
  close(m("delay").worstPct, 40, 1e-9);
  assert.deepEqual(m("delay").worseIn, ["tt", "ss", "ff"]);
  assert.equal(m("gain").worstCorner, "tt");
  close(m("gain").worstPct, 5, 1e-9);
  assert.deepEqual(m("gain").worseIn, ["tt", "ss"], "gain is higher-better: ff improves");
  assert.deepEqual(m("power").worseIn, [], "power drops at ss: not worse");
  close(m("power").maxAbsPct, 12.5, 1e-9);
  assert.deepEqual(r.worst, { name: "delay", corner: "ss", pct: m("delay").worstPct });
  assert.equal(r.measurements[0].name, "delay", "worst first");
  assert.match(r.summary, /Over 3 corners, 2 of 3 measurements degrade.*delay at Slow \(40\.0 %\)/);
  assert.match(comparePrePostCorners([]).summary, /Nothing to compare/);
});

// ---------- side overlap, fringe shielding, sidewall offset and well plates ----------

test("overWells subtracts overlapping N-well regions so wire area and edge are never double-counted", () => {
  const wire = { x1: 0, y1: 0, x2: 10_000, y2: 2000 }; // 20 µm², perimeter 24 µm
  const wells = [
    { id: "w1", net: "vdd", box: { x1: -1000, y1: -1000, x2: 6000, y2: 3000 } },
    { id: "w2", net: "vdd", box: { x1: 4000, y1: -1000, x2: 11_000, y2: 3000 } },
  ];
  const got = overWells(wire, wells);
  assert.equal(got.length, 2);
  close(got.reduce((a, w) => a + w.areaUm2, 0), 20, 1e-9);
  close(got.reduce((a, w) => a + w.edgeUm, 0), 24, 1e-9);
  // A completely redundant second well adds nothing.
  const dup = overWells(wire, [wells[0], { id: "w3", net: "vdd", box: { x1: 0, y1: 0, x2: 6000, y2: 2000 } }]);
  assert.equal(dup.length, 1);
  close(dup[0].areaUm2, 12, 1e-9);
});

test("edgeFringe couples an edge to plates below, shields substrate fringe, and honours intermediate-layer and same-layer shields", () => {
  const tech: ParasiticTech = {
    layers: {
      MET1: { areaCap: 40, fringeCap: 30 },
      MET2: { areaCap: 25, fringeCap: 35 },
      MET3: { areaCap: 15, fringeCap: 30 },
    },
    overlapCap: { "MET3/MET1": 25, "MET3/MET2": 50, "MET2/MET1": 50 },
    sideOverlapCap: { "MET3/MET1": 40, "MET3/MET2": 50 },
    fringeHalo: 4,
  };
  const m3 = { id: "m3", layer: "MET3" as const, net: "a", box: { x1: 0, y1: 0, x2: 10_000, y2: 1000 } };
  const m1 = { id: "m1", layer: "MET1" as const, net: "b", box: { x1: 0, y1: 1500, x2: 10_000, y2: 3500 } };
  const unshielded = edgeFringe([m3, m1], tech);
  const cAB = unshielded.pairs.get("a\u0000b") ?? 0;
  assert.ok(cAB > 0, "MET3 edge couples to MET1 plate within fringeHalo");
  assert.ok((unshielded.substrate.get("m3") ?? 0) > 0, "MET1 below shields part of MET3's substrate fringe");
  // A MET2 shield covering the whole corridor between MET3 and MET1 blocks the direct MET3/MET1 coupling.
  const shield = { id: "m2", layer: "MET2" as const, net: "vdd", box: { x1: 0, y1: 1000, x2: 10_000, y2: 4000 } };
  const shielded = edgeFringe([m3, m1, shield], tech);
  assert.equal(shielded.pairs.get("a\u0000b") ?? 0, 0, "intermediate MET2 shields MET3 from MET1");
  assert.ok((shielded.pairs.get("a\u0000vdd") ?? 0) > 0, "MET3 couples to the MET2 shield instead");
  // A same-layer neighbour right against MET3's north edge turns it into an interior boundary (no coupling across it).
  const abut = { id: "m3b", layer: "MET3" as const, net: "a", box: { x1: 0, y1: 1000, x2: 10_000, y2: 2000 } };
  const abutted = edgeFringe([m3, m1, abut], tech, { sources: [m3] });
  assert.equal(abutted.pairs.get("a\u0000b") ?? 0, 0, "an abutting same-layer piece removes the edge");
  // sidewallCoupling scales as (smin + offset) / (gap + offset) and equals couplingCap * open at smin.
  close(sidewallCoupling(100, 0.2, 300, 300, 5000), 500, 1e-9);
  close(sidewallCoupling(100, 0.2, 300, 800, 5000), 500 * (500 / 1000), 1e-9);
  close(sidewallCoupling(100, undefined, 300, 600, 5000), 250, 1e-9);
});

// Chip finishing without the tools: MIM capacitors drawn as the foundry's device, the built-in
// layer density estimate, dummy fill (DRC- and LVS-neutral, written on the fill masks), and the
// antenna and density sign-off jobs read from captured tool output (test/fixtures/signoff).

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readGds, writeGds } from "../core/gds.ts";
import { foundryCellLayout, provideFoundryGds } from "../core/foundry-cells.ts";
import { densityReport, densityView, unionArea, windowsOver } from "../core/density.ts";
import { addFill, removeFill } from "../core/fill.ts";
import { exportGds, extractLayout, generateLayoutFromCell, runDrc, runLvs, type LayoutCell } from "../core/layout.ts";
import { derivedMaskShapes } from "../core/layout-gds.ts";
import type { Circuit } from "../core/netlist.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { buildSignoffJob, readSignoffRun, signoffChecks, type SignoffRun } from "../core/signoff.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Project } from "../core/model/types.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";
import { createMcpServer, handleJsonRpc } from "../tools/mcp-server.ts";

const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

const fixture = (name: string) => readFileSync(new URL(`./fixtures/signoff/${name}`, import.meta.url), "utf8");

function inverter(pdk: Pdk): { circuit: Circuit; layout: LayoutCell } {
  const cell = inverterCell(pdk);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  return { circuit, layout: generateLayoutFromCell(circuit, { pdk }) };
}

const die = (l: LayoutCell, side = 120_000) => {
  const cx = Math.round((l.bbox.x1 + l.bbox.x2) / 2000) * 1000, cy = Math.round((l.bbox.y1 + l.bbox.y2) / 2000) * 1000;
  return { x1: cx - side / 2, y1: cy - side / 2, x2: cx + side / 2, y2: cy + side / 2 };
};

const MIMS: [string, string, string, string][] = [
  ["sky130", "cap_mim_m3_1", "MET4", "MET5"],
  ["gf180mcu", "cap_mim_2f0_m4m5_noshield", "MET4", "MET5"],
  ["ihp-sg13g2", "cap_cmim", "MET5", "TOPMETAL1"],
];

for (const [id, dev, bottom, top] of MIMS) {
  test(`[${id}] ${dev}: plates on the foundry's layers, cuts on the top plate, built-in DRC and LVS clean, signed off`, () => {
    const pdk = loadPdk(id);
    assert.equal(pdk.layout?.devices?.[dev]?.signoff, true);
    const circuit = { format: "latchworks.circuit/0", name: "c", ground: "0", analyses: [], instances: [{ id: "C1", device: dev, conn: { [pdk.devices.find((d) => d.id === dev)!.pins[0].name]: "a", [pdk.devices.find((d) => d.id === dev)!.pins[1].name]: "b" }, params: { w: 6, l: 8, m: 2 } }] } as unknown as Circuit;
    const layout = generateLayoutFromCell(circuit, { pdk });
    assert.deepEqual(runDrc(layout), []);
    const lvs = runLvs(circuit, layout, { pdk });
    assert.equal(lvs.clean, true, lvs.summary);
    const plates = layout.shapes.filter((s) => s.layer === "MIM");
    assert.equal(plates.length, 2, "m=2 draws two capacitors");
    assert.ok(layout.shapes.some((s) => s.layer === bottom && s.role === "plate"));
    assert.ok(layout.shapes.some((s) => s.layer === top && s.role === "plate"));
    // the plate is exported on the foundry's top-plate mask
    const mim = pdk.layout!.layers.MIM.gds;
    const gds = readGds(exportGds(layout, { pdk }));
    assert.ok(gds.cells.some((c) => (c.boxes ?? []).some((b) => b.layer === mim[0] && b.datatype === mim[1])));
    // the two plates stay two nets in the extraction (the cuts on the plate do not reach the bottom plate),
    // and the two parallel capacitors combine into one device of m = 2 at the drawn size
    const caps = extractLayout(layout, pdk).devices.filter((d) => d.kind === "capacitor");
    assert.equal(caps.length, 1);
    assert.equal(caps[0].m, 2);
    assert.deepEqual([caps[0].w, caps[0].l], [6, 8]);
    assert.deepEqual([caps[0].terms.plus, caps[0].terms.minus], ["a", "b"]);
  });
}

test("[ihp-sg13g2] a binary-weighted MIM DAC in a row keeps each neighbour's top metal at its spacing", () => {
  // A capacitor DAC migrated from SKY130 (5.77 × 5.78 µm units, m 1 to 8, each bottom plate switched by an
  // inverter): the units' well and marker gaps left neighbouring TopMetal1 straps closer than their spacing.
  const pdk = loadPdk("ihp-sg13g2");
  const { nmos, pmos } = pdk.defaultDevices;
  const mos = (id: string, device: string, d: string, g: string, s: string, w: number) => ({ id, device, conn: { d, g, s, b: s }, params: { l: 0.13, w, ng: 1, m: 1 } });
  const cap = (id: string, n: string, m: number) => ({ id, device: "cap_cmim", conn: { p: "out", n }, params: { m, w: 5.77, l: 5.78 } });
  const instances = [0, 1, 2, 3].flatMap((i) => [mos(`MP${i}`, pmos, `bot${i}`, `nb${i}`, "vdd", 1.73), mos(`MN${i}`, nmos, `bot${i}`, `nb${i}`, "0", 0.87), cap(`C${i}`, `bot${i}`, 2 ** i)]);
  instances.push(cap("CT", "0", 1), mos("MR", nmos, "out", "rst", "0", 0.87));
  const circuit = { format: "latchworks.circuit/0", name: "dac", ground: "0", globals: ["vdd"], analyses: [], instances } as unknown as Circuit;
  const layout = generateLayoutFromCell(circuit, { pdk });
  assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}`), []);
  const lvs = runLvs(circuit, layout, { pdk });
  assert.equal(lvs.clean, true, lvs.summary);
});

test("density: unionArea against a raster on hostile boxes, and in O(n log n) on a chip's worth of them", () => {
  // Seeded boxes on a 24 × 24 grid: nested, duplicated, touching, zero width or height, inverted, outside the clip.
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
  for (let trial = 0; trial < 300; trial++) {
    const boxes = Array.from({ length: rnd(12) }, () => {
      const x1 = rnd(30) - 3, y1 = rnd(30) - 3;
      return { x1, y1, x2: x1 + rnd(14) - 2, y2: y1 + rnd(14) - 2 };
    });
    if (trial % 5 === 0 && boxes.length) boxes.push({ ...boxes[0] });
    const clip = { x1: rnd(6), y1: rnd(6), x2: 18 + rnd(6), y2: 18 + rnd(6) };
    let raster = 0;
    for (let x = clip.x1; x < clip.x2; x++)
      for (let y = clip.y1; y < clip.y2; y++) if (boxes.some((b) => b.x1 <= x && x + 1 <= b.x2 && b.y1 <= y && y + 1 <= b.y2)) raster++;
    assert.equal(unionArea(boxes, clip), raster, JSON.stringify({ boxes, clip }));
  }
  assert.equal(unionArea([], { x1: 0, y1: 0, x2: 10, y2: 10 }), 0);
  assert.equal(unionArea([{ x1: 0, y1: 0, x2: 10, y2: 10 }], { x1: 20, y1: 20, x2: 30, y2: 30 }), 0);
  // A pad ring's worth of boxes on one layer (the old sweep filtered every box at every x: minutes here).
  const many = Array.from({ length: 200_000 }, (_, i) => ({ x1: (i % 500) * 1000, y1: Math.floor(i / 500) * 1000, x2: (i % 500) * 1000 + 700, y2: Math.floor(i / 500) * 1000 + 600 }));
  const t0 = performance.now();
  assert.equal(unionArea(many, { x1: 0, y1: 0, x2: 500_000, y2: 400_000 }), 200_000 * 700 * 600);
  assert.ok(performance.now() - t0 < 5000, `${(performance.now() - t0).toFixed(0)} ms`);
});

test("density: union area, the cell as the window when it is smaller, and a fix in every finding", () => {
  assert.equal(unionArea([{ x1: 0, y1: 0, x2: 10, y2: 10 }, { x1: 5, y1: 5, x2: 15, y2: 15 }], { x1: 0, y1: 0, x2: 100, y2: 100 }), 175);
  assert.equal(unionArea([{ x1: -5, y1: -5, x2: 5, y2: 5 }], { x1: 0, y1: 0, x2: 10, y2: 10 }), 25);
  const pdk = loadPdk("ihp-sg13g2");
  const { layout } = inverter(pdk);
  const r = densityReport(layout, pdk);
  assert.ok(r.layers.length >= 7);
  assert.ok(r.layers.every((l) => l.windows === 1 && l.global >= 0 && l.global <= 1));
  const sparse = r.findings.find((f) => f.layer === "TOPMETAL1");
  assert.ok(sparse && sparse.bound === "min" && sparse.limit === 0.25);
  assert.match(sparse.message, /Top Metal 1 \(TopMetal1\) covers 0\.0% of the cell; the foundry needs at least 25\.0% \(TM1\.c\)/);
  assert.ok(r.findings.every((f) => /Fill|fill/.test(f.fix) && /check the density again/.test(f.fix)));
  // a package without limits says how to add them
  assert.match(densityReport(layout, loadPdk("sky130")).summary, /gives no density limits; add a "density" section/);
});

test("density: windows step across a die larger than the window, each one checked", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const { layout } = inverter(pdk);
  const big = { ...pdk, layout: { ...pdk.layout!, density: { MET1: { min: 0.35, window: 50_000, step: 25_000, rule: "M1.j" } } } } as Pdk;
  const r = densityReport(layout, big, { area: die(layout) });
  assert.equal(r.layers[0].windows, 16, "120 µm in 50 µm windows stepped by 25 µm: 4 × 4");
  assert.ok(r.findings.length === 16 && r.findings.every((f) => /window at/.test(f.message)));
});

for (const id of ["ihp-sg13g2", "gf180mcu"]) {
  test(`[${id}] fill: every layer into its limits, nothing drawn moves, DRC and LVS unchanged, fill on the foundry's fill masks`, () => {
    const pdk = loadPdk(id);
    const { circuit, layout } = inverter(pdk);
    const r = addFill(layout, pdk, { area: die(layout) });
    assert.ok(r.before.findings.length > 0);
    assert.deepEqual(r.after.findings.map((f) => f.message), []);
    assert.deepEqual(r.notes, []);
    assert.match(r.summary, /every layer within its density limits/);
    const drawn = (l: LayoutCell) => l.shapes.filter((s) => s.role !== "fill" && s.layer !== "BOUNDARY").map((s) => s.id).sort();
    assert.deepEqual(drawn(r.layout), drawn(layout), "fill adds, it never moves or removes a drawn shape");
    assert.deepEqual(runDrc(r.layout), []);
    assert.equal(runLvs(circuit, r.layout, { pdk }).clean, true);
    // extraction leaves the fill out: the same nets as before
    assert.deepEqual(extractLayout(r.layout, pdk).nets.map((n) => n.name).sort(), extractLayout(layout, pdk).nets.map((n) => n.name).sort());
    const gds = readGds(exportGds(r.layout, { pdk }));
    for (const [layer, rule] of Object.entries(pdk.layout!.density!)) {
      if (!r.added[layer as keyof typeof r.added]) continue;
      const [g, d] = rule.fill!.gds;
      assert.ok(gds.cells[0].boxes!.some((b) => b.layer === g && b.datatype === d), `${layer} fill on ${g}/${d}`);
    }
    // filling again replaces the fill; removing it gives the drawn layout back
    assert.equal(addFill(r.layout, pdk).layout.shapes.filter((s) => s.role === "fill").length, r.layout.shapes.filter((s) => s.role === "fill").length);
    assert.equal(removeFill(r.layout).shapes.filter((s) => s.role === "fill").length, 0);
  });
}

test("[gf180mcu] fill keeps the package's clearance from the resistor marker (DPF.8: poly fill 19.7 µm, DCF.8a: active fill 3.5 µm)", () => {
  // Poly fill kept only 5 µm from drawn poly, so KLayout flagged DPF.8 beside every poly resistor of a
  // filled GF180MCU chip: RES_MK is a mask the package writes around the body, not a drawn layer.
  const pdk = loadPdk("gf180mcu");
  // Also DPF.6 from Dualgate, LVPWELL and DNWELL (test/fill-rules-engine.test.ts reads them from the deck).
  assert.deepEqual(pdk.layout!.density!.POLY.fill!.keepoutMasks, { RES_MK: 19700, DNWELL: 2000, Dualgate: 1000, LVPWELL: 1000 });
  const circuit = { format: "latchworks.circuit/0", name: "r", ground: "0", analyses: [], instances: [{ id: "R1", device: "ppolyf_u_1k", conn: { p: "a", n: "b", b: "0" }, params: { w: 1, l: 5 } }] } as unknown as Circuit;
  const layout = generateLayoutFromCell(circuit, { pdk });
  const r = addFill(layout, pdk, { area: die(layout) });
  const marks = derivedMaskShapes(r.layout, pdk.layout!).filter((m) => m.name === "RES_MK").map((m) => m.box);
  assert.ok(marks.length, "the resistor carries RES_MK");
  const gap = (a: { x1: number; y1: number; x2: number; y2: number }, b: typeof a) => Math.hypot(Math.max(0, a.x1 - b.x2, b.x1 - a.x2), Math.max(0, a.y1 - b.y2, b.y1 - a.y2));
  for (const [layer, least] of [["POLY", 19700], ["DIFF", 3500]] as const) {
    const fill = r.layout.shapes.filter((s) => s.role === "fill" && s.layer === layer);
    assert.ok(fill.length, `${layer} is filled`);
    const nearest = Math.min(...fill.flatMap((f) => marks.map((m) => gap(f, m))));
    assert.ok(nearest >= least, `${layer} fill ${nearest} nm from RES_MK, at least ${least}`);
  }
});

test("[ihp-sg13g2] fill keeps clear of the masks the package writes round its resistors and varactor (GFil.d, GFil.e, AFil.d)", () => {
  // Poly fill kept 1.1 µm only from drawn Activ, Cont, pSD and NWell, so KLayout flagged GFil.d beside
  // an rhigh resistor of a filled chip: its SalBlock and the pSD round it are masks the package writes.
  const pdk = loadPdk("ihp-sg13g2");
  assert.deepEqual(pdk.layout!.density!.POLY.fill!.keepoutMasks, { SalBlock: 1100, pSD: 1100, nBuLay: 1100 });
  assert.deepEqual(pdk.layout!.density!.DIFF.fill!.keepoutMasks, { nBuLay: 1000 });
  const gap = (a: { x1: number; y1: number; x2: number; y2: number }, b: typeof a) => Math.hypot(Math.max(0, a.x1 - b.x2, b.x1 - a.x2), Math.max(0, a.y1 - b.y2, b.y1 - a.y2));
  const cases: [string, Record<string, string>, Record<string, number>, [string, string, number][]][] = [
    ["rhigh", { p: "a", n: "b", b: "0" }, { w: 1.41, l: 15.9 }, [["POLY", "SalBlock", 1100], ["POLY", "pSD", 1100]]],
    ["rppd", { p: "a", n: "b", b: "0" }, { w: 1, l: 8 }, [["POLY", "SalBlock", 1100], ["POLY", "pSD", 1100]]],
    ["sg13_hv_svaricap", Object.fromEntries(Object.keys(pdk.devices.find((d) => d.id === "sg13_hv_svaricap")!.pins).map((p, i) => [p, `n${i}`])), {}, [["POLY", "nBuLay", 1100], ["DIFF", "nBuLay", 1000]]],
  ];
  for (const [device, conn, params, checks] of cases) {
    const circuit = { format: "latchworks.circuit/0", name: "r", ground: "0", analyses: [], instances: [{ id: "X1", device, conn, params }] } as unknown as Circuit;
    const layout = generateLayoutFromCell(circuit, { pdk });
    // The fill grid is centred on the die: step the die across one fill pitch so the squares meet the
    // masks at every phase, as they do on a chip (an rhigh core in a pad ring, 0.945 µm from its pSD).
    const nearest = new Map<string, number>();
    for (let k = 0; k < 10; k++) {
      const area = die(layout), d = k * 500;
      const r = addFill(layout, pdk, { area: { x1: area.x1 + d, y1: area.y1 + d, x2: area.x2 + d, y2: area.y2 + d } });
      const masks = derivedMaskShapes(r.layout, pdk.layout!);
      for (const [layer, mask] of checks) {
        const marks = masks.filter((m) => m.name === mask).map((m) => m.box);
        assert.ok(marks.length, `${device} carries ${mask}`);
        const fill = r.layout.shapes.filter((s) => s.role === "fill" && s.layer === layer);
        assert.ok(fill.length, `${device}: ${layer} is filled`);
        const key = `${layer}/${mask}`;
        nearest.set(key, Math.min(nearest.get(key) ?? Infinity, ...fill.flatMap((f) => marks.map((m) => gap(f, m)))));
      }
    }
    for (const [layer, mask, least] of checks) assert.ok(nearest.get(`${layer}/${mask}`)! >= least, `${device}: ${layer} fill ${nearest.get(`${layer}/${mask}`)} nm from ${mask}, at least ${least}`);
  }
});

test("density: a rule without a window is global; the package's global limits are checked over the whole die", () => {
  const area = { x1: 0, y1: 0, x2: 2_000_000, y2: 2_000_000 };
  assert.deepEqual(windowsOver(area, undefined), [area]);
  assert.equal(windowsOver(area, 800_000, 400_000).length, 16);
  const pdk = loadPdk("ihp-sg13g2");
  const { layout } = inverter(pdk);
  const r = densityReport(layout, pdk, { area });
  // Activ has the deck's 800 µm windows (AFil.g); GatPoly and the metals are global only (GFil.g, M1.j, Mn.j, TMn.c)
  assert.equal(r.layers.find((l) => l.layer === "DIFF")!.windows, 16);
  for (const l of r.layers.filter((l) => l.layer !== "DIFF")) assert.equal(l.windows, 1, l.layer);
});

// A pad-ring filler as the foundry draws it: Metal 1 over its left half, nothing on Metal 2. Its
// stand-in keep-out covers both layers whole; density and fill go by the real metal.
function fillerChip(pdk: Pdk): LayoutCell {
  const decl = pdk.layout!.cells!.io_fill20;
  provideFoundryGds(pdk.id, decl.file, writeGds({ name: "standin", userUnit: 0.001, dbUnit: 1e-9, cells: [{ name: decl.structure, boxes: [{ layer: 8, datatype: 0, x1: 0, y1: 0, x2: 10_000, y2: 180_000 }] }] }));
  const lib = foundryCellLayout(pdk, "io_fill20");
  const area = { x1: -20_000, y1: -10_000, x2: 40_000, y2: 190_000 };
  return { ...lib, name: "top", foundry: undefined, shapes: [{ id: "b", layer: "BOUNDARY", ...area, role: "cell" }], pins: [], ports: [], refs: [{ id: "F1", cell: lib.name, x: 0, y: 0, rot: 0 }], library: { [lib.name]: lib }, bbox: area };
}

test("density and fill see a placed foundry cell's real geometry, not its keep-out; fill enters its empty metal and DRC accepts it", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const chip = fillerChip(pdk);
  const view = densityView(chip, pdk);
  assert.ok(!view.shapes.some((s) => s.role === "keepout"), "the keep-out boxes are no mask");
  assert.equal(unionArea(view.shapes.filter((s) => s.layer === "MET1"), chip.bbox), 10_000 * 180_000);
  assert.equal(unionArea(view.shapes.filter((s) => s.layer === "MET3"), chip.bbox), 0, "nothing of the filler on Metal 3, whatever its keep-out says");
  const met1 = densityReport(chip, pdk).layers.find((l) => l.layer === "MET1")!;
  assert.ok(Math.abs(met1.global - (10_000 * 180_000) / (60_000 * 200_000)) < 1e-9);
  const r = addFill(chip, pdk, { layers: ["MET1", "MET2"] });
  const fill = (l: string) => r.layout.shapes.filter((s) => s.role === "fill" && s.layer === l);
  const inFiller = (s: { x1: number; x2: number }) => s.x1 < 20_000 && s.x2 > 0;
  // Metal 2: the filler has none, so fill goes inside its box; Metal 1: only clear of its real metal (500 nm keep-out)
  assert.ok(fill("MET2").some(inFiller), "Metal 2 fill inside the filler");
  assert.ok(fill("MET1").some(inFiller), "Metal 1 fill in the filler's empty right half");
  const clear = (s: { x1: number; y1: number; x2: number; y2: number }) => s.x1 >= 10_500 || s.x2 <= -500 || s.y1 >= 180_500 || s.y2 <= -500;
  assert.ok(fill("MET1").every(clear), "Metal 1 fill keeps clear of the filler's own Metal 1");
  // the built-in DRC checks the keep-out against drawn wiring only: fill carries no net
  assert.deepEqual(runDrc(r.layout).filter((v) => v.rule === "keepout"), []);
  const wire = { ...chip, shapes: [...chip.shapes, { id: "w", layer: "MET3" as const, x1: 5_000, y1: 50_000, x2: 15_000, y2: 51_000, net: "a" }] };
  assert.ok(runDrc(wire).some((v) => v.rule === "keepout"), "a wire through the cell is still flagged");
});

test("dummy fill a foundry cell already holds counts as its layer's metal for density, as the decks count filler layers", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const decl = pdk.layout!.cells!.io_fill20;
  const [fl, fd] = pdk.layout!.density!.MET2!.fill!.gds;
  provideFoundryGds(pdk.id, decl.file, writeGds({ name: "standin", userUnit: 0.001, dbUnit: 1e-9, cells: [{ name: decl.structure, boxes: [{ layer: 8, datatype: 0, x1: 0, y1: 0, x2: 10_000, y2: 180_000 }, { layer: fl, datatype: fd, x1: 12_000, y1: 0, x2: 18_000, y2: 90_000 }] }] }));
  try {
    const lib = foundryCellLayout(pdk, "io_fill20");
    const area = { x1: -20_000, y1: -10_000, x2: 40_000, y2: 190_000 };
    const chip: LayoutCell = { ...lib, name: "top", foundry: undefined, shapes: [{ id: "b", layer: "BOUNDARY", ...area, role: "cell" }], pins: [], ports: [], refs: [{ id: "F1", cell: lib.name, x: 0, y: 0, rot: 0 }], library: { [lib.name]: lib }, bbox: area };
    const view = densityView(chip, pdk);
    assert.equal(unionArea(view.shapes.filter((s) => s.layer === "MET2"), chip.bbox), 6_000 * 90_000, "the cell's Metal 2 filler is Metal 2");
    assert.deepEqual(densityReport(chip, pdk).unread, []);
  } finally {
    fillerChip(pdk);
  }
});

test("fill keeps the package's clearance from a placed foundry device cell (IHP's bipolar: 1 µm on Metal 1, 4.9 µm on TopMetal1)", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const npn = foundryCellLayout(pdk, "npn13G2");
  const area = { x1: -30_000, y1: -30_000, x2: 30_000, y2: 30_000 };
  const chip: LayoutCell = { ...npn, name: "top", foundry: undefined, shapes: [{ id: "b", layer: "BOUNDARY", ...area, role: "cell" }], pins: [], ports: [], refs: [{ id: "Q1", cell: npn.name, x: 0, y: 0, rot: 0 }], library: { [npn.name]: npn }, bbox: area };
  const [x1, y1, x2, y2] = pdk.layout!.cells!.npn13G2.bbox;
  const r = addFill(chip, pdk, { layers: ["MET1", "TOPMETAL1"] });
  const gap = (s: { x1: number; y1: number; x2: number; y2: number }) => Math.max(x1 - s.x2, s.x1 - x2, y1 - s.y2, s.y1 - y2);
  for (const [layer, rule] of [["MET1", "MET1"], ["TOPMETAL1", "TOPMETAL1"]] as const) {
    const keep = pdk.layout!.density![rule]!.fill!.deviceCellKeepout!;
    const fill = r.layout.shapes.filter((s) => s.role === "fill" && s.layer === layer);
    assert.ok(fill.length > 0, `${layer} filled`);
    assert.ok(fill.every((s) => gap(s) >= keep), `${layer} fill at least ${keep} nm from the transistor`);
    assert.ok(fill.some((s) => gap(s) < keep + 6_000), `${layer} fill comes close to that clearance`);
  }
  assert.equal(pdk.layout!.density!.TOPMETAL1!.fill!.deviceCellKeepout, 4900);
});

test("fill: a package without fill says what to add; a die too crowded to fill says what to do", () => {
  const sky = loadPdk("sky130");
  const { layout } = inverter(sky);
  assert.match(addFill(layout, sky).summary, /describes no dummy fill; add "fill"/);
  const ihp = loadPdk("ihp-sg13g2");
  const inv = inverter(ihp).layout;
  const r = addFill(inv, ihp, { layers: ["TOPMETAL1"] });
  assert.ok(r.notes.some((n) => /Top Metal 1: fill reaches .* short of 25% .*Make the chip area larger/.test(n)), r.notes.join("\n"));
});

test("antenna and density sign-off: offered per package, jobs on the foundry's own decks, results read from captured output", () => {
  const kinds = (id: string) => signoffChecks(loadPdk(id)).filter((c) => c.kind === "antenna" || c.kind === "density").map((c) => c.check);
  assert.deepEqual(kinds("sky130"), ["antenna-magic"]);
  assert.deepEqual(kinds("gf180mcu"), ["antenna-klayout", "density-klayout"]);
  assert.deepEqual(kinds("ihp-sg13g2"), ["antenna-klayout", "density-klayout"]);
  const ihp = loadPdk("ihp-sg13g2");
  const { circuit, layout } = inverter(ihp);
  const density = buildSignoffJob("density-klayout", { pdk: ihp, layout });
  assert.ok(density.steps[0].args.includes("{tech}/klayout/drc/rule_decks/density.drc"));
  const gf = loadPdk("gf180mcu");
  const gfDensity = buildSignoffJob("density-klayout", { pdk: gf, layout: inverter(gf).layout });
  assert.ok(gfDensity.steps[0].args.includes("decks=density"));
  const ran = (outputs: Record<string, string>, tool: "klayout" | "magic" = "klayout"): SignoffRun => ({ steps: [{ tool, code: 0, stdout: "", stderr: "" }], outputs });
  const d = readSignoffRun(density, ran({ "drc.lyrdb": fixture("klayout-density.lyrdb") }));
  assert.equal(d.status, "ran");
  assert.equal(d.clean, false);
  assert.ok(d.findings.some((f) => f.rule === "TM1.c" && /Min\. global TopMetal1 density/.test(f.message)));
  assert.ok(d.findings.every((f) => /too sparse|too dense/.test(f.fix) && /run the check again/.test(f.fix)));
  const antenna = buildSignoffJob("antenna-klayout", { pdk: ihp, layout, circuit });
  const a = readSignoffRun(antenna, ran({ "drc.lyrdb": fixture("klayout-antenna.lyrdb") }));
  assert.equal(a.clean, false);
  assert.ok(a.findings.some((f) => /^Ant\./.test(f.rule)));
  assert.ok(a.findings.every((f) => /antenna diode/.test(f.fix)));
  assert.equal(readSignoffRun(antenna, ran({ "drc.lyrdb": fixture("klayout-clean.lyrdb") })).clean, true);
  const sky = loadPdk("sky130");
  const magic = buildSignoffJob("antenna-magic", { pdk: sky, layout: inverter(sky).layout });
  assert.ok(magic.files.some((f) => f.name === "antenna.tcl" && /feedback clear\nantennacheck/.test(f.text ?? "")), "extraction feedback is cleared before the antenna check, so only its marks are read");
  const m = readSignoffRun(magic, ran({ "antenna.txt": fixture("magic-antenna.txt") }, "magic"));
  assert.equal(m.clean, false);
  assert.ok(m.findings.length > 0 && m.findings.every((f) => f.bbox && /antenna ratio/.test(f.message)));
  assert.ok(m.findings.some((f) => f.bbox!.x2 - f.bbox!.x1 > 300_000), "the long wire is marked");
  assert.equal(readSignoffRun(magic, ran({ "antenna.txt": "done\n" }, "magic")).clean, true);
  assert.equal(readSignoffRun(magic, ran({ "antenna.txt": "" }, "magic")).status, "failed", "a run that did not finish is never clean");
});

test("CLI: density reports each layer against its limits, --fill brings a die into them and writes the filled GDS", async () => {
  const pdk = loadPdk("ihp-sg13g2");
  const dir = mkdtempSync(join(tmpdir(), "latchworks-density-"));
  temps.push(dir);
  const cell = inverterCell(pdk);
  writeProjectDir(dir, { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] });
  const bare = await runCli(["density", dir, "--die", "120", "--json"]);
  assert.equal(bare.code, 1, bare.stderr);
  const b = JSON.parse(bare.stdout);
  assert.equal(b.ok, false);
  assert.ok(b.cells[0].findings.length > 0 && b.cells[0].findings.every((f: { fix: string }) => f.fix.length > 0));
  // Without a die the inverter is a block: its findings are the chip's to meet, said in a note, and do not fail.
  const block = await runCli(["density", dir, "--json"]);
  assert.equal(block.code, 0, block.stdout + block.stderr);
  const bl = JSON.parse(block.stdout);
  assert.ok(bl.ok && bl.cells[0].findings.length > 0);
  assert.match(bl.cells[0].note, /is a block, not the whole die: the density limits are the chip's/);
  const out = join(dir, "out");
  const filled = await runCli(["density", dir, "--die", "120", "--fill", "--out", out]);
  assert.equal(filled.code, 0, filled.stdout + filled.stderr);
  assert.match(filled.stdout, /every layer within its density limits/);
  assert.ok(existsSync(join(out, `${cell.name}-filled.gds`)));
  // --save keeps the filled layout as the cell's: density then reads it as is, and export writes its fill
  const noFill = await runCli(["density", dir, "--save"]);
  assert.equal(noFill.code, 2);
  assert.match(noFill.stderr, /--save keeps the filled layout: add --fill/);
  const saved = await runCli(["density", dir, "--die", "120", "--fill", "--save", "--json"]);
  assert.equal(saved.code, 0, saved.stdout + saved.stderr);
  assert.equal(JSON.parse(saved.stdout).cells[0].saved, true);
  const again = JSON.parse((await runCli(["density", dir, "--json"])).stdout);
  assert.equal(again.ok, true, "the saved layout, fill and die included, is within the limits");
  assert.deepEqual(again.cells[0].findings, []);
  assert.equal((again.cells[0].area.x2 - again.cells[0].area.x1) / 1000, 120);
  const gdsOut = join(dir, "gds");
  assert.equal((await runCli(["export", dir, "--format", "gds", "--out", gdsOut])).code, 0);
  const fillMask = pdk.layout!.density!.MET1.fill!.gds;
  assert.ok(readGds(readFileSync(join(gdsOut, `${cell.name}.gds`))).cells.some((c) => (c.boxes ?? []).some((b) => b.layer === fillMask[0] && b.datatype === fillMask[1])), "the export writes the saved fill");
  const bad = await runCli(["density", dir, "--die", "wide"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /--die takes the die's side in µm/);
  const noCheck = await runCli(["signoff", dir, "--check", "antenna-magic"]);
  assert.equal(noCheck.code, 2);
  assert.match(noCheck.stderr, /antenna-klayout, density-klayout/);
});

test("MCP: check_density and add_fill work on the session layout and keep DRC and LVS clean", async () => {
  const pdk = loadPdk("ihp-sg13g2");
  const cell = inverterCell(pdk);
  const server = await createMcpServer({ project: { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] }, log: () => {} });
  let id = 1;
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } })) as { result?: { structuredContent?: any; isError?: boolean } };
    assert.ok(r.result && !r.result.isError, JSON.stringify(r));
    return r.result.structuredContent;
  };
  const block = await call("check_density", {});
  assert.ok(block.findings.length > 0);
  assert.match(block.note, /is a block, not the whole die/);
  const before = await call("check_density", { dieUm: 120 });
  assert.equal(before.note, undefined, "a die given is held to the limits");
  assert.ok(before.findings.length > 0 && before.findings.every((f: { fix: string }) => /check the density again/.test(f.fix)));
  const filled = await call("add_fill", { dieUm: 120 });
  assert.match(filled.summary, /every layer within its density limits/);
  assert.equal(filled.drc.violations, 0);
  assert.equal(filled.lvs.clean, true);
  const after = await call("check_density", {});
  assert.deepEqual(after.findings, [], "the session layout keeps the fill and the die");
  const removed = await call("add_fill", { remove: true });
  assert.ok(removed.removed > 0 && removed.findings.length > 0);
});

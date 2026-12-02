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
  type LayoutCell,
} from "../core/layout.ts";
import { placeSubcell, flipRef, rotateRef } from "../core/layout-hierarchy.ts";
import { addOctagonalPath, addPolygonShape, copyShapes, pasteShapes, translateItems } from "../core/layout-edit.ts";
import { importGds } from "../core/gds-import.ts";
import { addFill } from "../core/fill.ts";
import { generateRfProbeFrame, removeRfProbeFrame } from "../core/pad-ring.ts";
import { barSelfInductance, extractRfParasitics, parallelMutual, polygonCenterline } from "../core/pex-rf.ts";
import { buildEmJob, emTouchstoneToCellModel, parseFastHenryZ, zToS } from "../core/em-extract.ts";
import { skinFactor, stackupOf } from "../core/rf-stackup.ts";
import { findNgspice, runNetlist } from "../core/ngspice.ts";
import { loadPdk } from "../core/pdk-node.ts";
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
      assert.equal(drcCount(r.layout), 0, `${pattern} DRC`);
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

const ngspice = (() => {
  try {
    const exe = findNgspice();
    return existsSync(exe) ? exe : null;
  } catch {
    return null;
  }
})();

test("the RLCK subcircuit simulates in ngspice and gives back its inductance", { skip: ngspice ? false : "ngspice is not installed (npm run setup)" }, () => {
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
  assert.equal(oe.ports.length, 2);
  assert.equal(oe.output, "e1_port_ut1");
  assert.ok(oe.files.some((f) => f.name === `${sp.name}_p1.xml`), "openEMS reads its XML directly");
  const pal = buildEmJob(sp, pdk, { solver: "palace" });
  const cfg = JSON.parse(pal.files.find((f) => f.name === "config.json")!.content);
  assert.equal(cfg.Problem.Type, "Driven");
  assert.equal(cfg.Boundaries.LumpedPort.length, 2);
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

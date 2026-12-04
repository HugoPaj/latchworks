import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkLayoutConstraints,
  deviceCentroid,
  generateLayoutFromCell,
  runDrc,
  runLvs,
  type LayoutCell,
  type LayoutConstraint,
} from "../core/layout.ts";
import { extractParasiticSubckt } from "../core/pex.ts";
import { renderCorrelationMarkdown } from "../core/correlation.ts";
import { buildSignoffJob, readSignoffRun } from "../core/signoff.ts";
import { klayoutLvsUnexplainedNets } from "../core/signoff-read.ts";
import type { Circuit } from "../core/netlist.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { circuitOf, mos } from "./layout-fixtures.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));

// ---------- 1. Built-in LVS: multiset terminal matching ----------

test("built-in LVS catches shorted-vs-open and open-vs-shorted symmetric terminals on MOSFET and resistor", () => {
  const pdk = loadPdk("sky130");
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!;
  const res = pdk.devices.find((d) => d.kind === "resistor" && d.pins.length === 3) ?? pdk.devices.find((d) => d.kind === "resistor")!;

  const mosCirc = (dNet: string, sNet: string): Circuit => ({
    format: "latchworks.circuit/0",
    name: "mos_sd",
    ground: "0",
    instances: [{ id: "M1", device: nmos.id, conn: { d: dNet, g: "g1", s: sNet, b: "0" }, params: { w: 1, l: 0.15, nf: 1, m: 1 } }],
    analyses: [],
  });
  const openMosLay = generateLayoutFromCell(mosCirc("a", "b"), { pdk });
  const shortMosLay = generateLayoutFromCell(mosCirc("a", "a"), { pdk });

  assert.equal(runLvs(mosCirc("a", "b"), openMosLay, { pdk }).clean, true, "open-open matches");
  assert.equal(runLvs(mosCirc("b", "a"), openMosLay, { pdk }).clean, true, "valid S/D swap matches");
  assert.equal(runLvs(mosCirc("a", "a"), shortMosLay, { pdk }).clean, true, "short-short matches");

  const shortVsOpenMos = runLvs(mosCirc("a", "a"), openMosLay, { pdk });
  assert.equal(shortVsOpenMos.clean, false, "shorted schematic vs open layout MOS must fail");
  assert.ok(shortVsOpenMos.netMismatches.some((m) => m.kind === "terminal" && m.device === "M1"));

  const openVsShortMos = runLvs(mosCirc("a", "b"), shortMosLay, { pdk });
  assert.equal(openVsShortMos.clean, false, "open schematic vs shorted layout MOS must fail");
  assert.ok(openVsShortMos.netMismatches.some((m) => m.kind === "terminal" && m.device === "M1"));

  const rPins = res.pins;
  const resCirc = (pNet: string, mNet: string): Circuit => {
    const conn: Record<string, string> = {};
    for (const p of rPins) conn[p.name] = p.role === "plus" ? pNet : p.role === "minus" ? mNet : "0";
    return {
      format: "latchworks.circuit/0",
      name: "res_pm",
      ground: "0",
      instances: [{ id: "R1", device: res.id, conn, params: { w: res.params.w?.default ?? 1, l: res.params.l?.default ?? 2, m: 1 } }],
      analyses: [],
    };
  };
  const openResLay = generateLayoutFromCell(resCirc("a", "b"), { pdk });
  const shortResLay = generateLayoutFromCell(resCirc("a", "a"), { pdk });

  assert.equal(runLvs(resCirc("b", "a"), openResLay, { pdk }).clean, true, "valid +/- swap matches");
  const shortVsOpenRes = runLvs(resCirc("a", "a"), openResLay, { pdk });
  assert.equal(shortVsOpenRes.clean, false, "shorted schematic vs open layout resistor must fail");
  assert.ok(shortVsOpenRes.netMismatches.some((m) => m.kind === "terminal" && m.device === "R1"));

  const openVsShortRes = runLvs(resCirc("a", "b"), shortResLay, { pdk });
  assert.equal(openVsShortRes.clean, false, "open schematic vs shorted layout resistor must fail");
  assert.ok(openVsShortRes.netMismatches.some((m) => m.kind === "terminal" && m.device === "R1"));
});

// ---------- 2. Sign-off: KLayout unexplained nets & withUncompared ----------

test("klayoutLvsUnexplainedNets detects unpaired/mismatched nets on matched devices", () => {
  const db = [
    "#%lvsdb-klayout",
    "J(",
    " W(top)",
    " U(0.001)",
    " X(top",
    "  D(1 D$nmos",
    "   Y(0 0)",
    "   T(S 1)",
    "   T(G 2)",
    "   T(D 3)",
    "   T(B 1)",
    "  )",
    "  D(2 D$ptap1",
    "   Y(100 100)",
    "   T(TIE 1)",
    "   T(WELL 4)",
    "  )",
    " )",
    ")",
    "H(",
    " X(TOP",
    "  D(1 D$nmos",
    "   T(S 1)",
    "   T(G 2)",
    "   T(D 3)",
    "   T(B 1)",
    "  )",
    "  D(2 D$ptap1",
    "   T(TIE 1)",
    "   T(WELL 4)",
    "  )",
    " )",
    ")",
    "Z(",
    " X(top TOP X",
    "  Z(",
    "   N(1 1 0)",
    "   N(4 4 0)",
    "   N(2 2 1)",
    "   N(3 3 1)",
    "   D(1 1 1)",
    "   D(2 2 W)",
    "  )",
    " )",
    ")",
  ].join("\n");
  assert.equal(klayoutLvsUnexplainedNets(db), 0, "matched/paired nets alone are explained");
  assert.equal(klayoutLvsUnexplainedNets(db.replace("N(2 2 1)", "N(2 () 0)")), 1, "unpaired layout net is unexplained");
  assert.equal(klayoutLvsUnexplainedNets(db.replace("N(2 2 1)", "N(() 2 0)")), 1, "unpaired schematic net is unexplained");
  assert.equal(klayoutLvsUnexplainedNets(db.replace("N(2 2 1)", "N(() 2 0)"), 1), 0, "allowed schematic-only net count is tolerated");
  assert.equal(klayoutLvsUnexplainedNets(db.replace("D(1 1 1)", "P(0 1 0)\n   D(1 1 1)")), 1, "mismatched pin is unexplained");
});

test("withUncompared rejects empty Netgen run when layout.spice has no uncompared device or has unexpected devices/ports", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const v = pdk.devices.find((d) => d.id === "sg13_hv_svaricap")!;
  const circ: Circuit = {
    format: "latchworks.circuit/0",
    name: "var",
    ground: "0",
    ports: ["a", "b"],
    instances: [{ id: "C1", device: v.id, conn: { G1: "a", G2: "b", B: "0" }, params: { w: v.params.w.default, l: v.params.l.default, nx: 2 } }],
    analyses: [],
  };
  const layout = generateLayoutFromCell(circ, { pdk });
  const job = buildSignoffJob("lvs-netgen", { pdk, layout, circuit: circ });
  const lvsOut = "Final result: Subcircuit var has no elements and/or nodes. Not checked.\n";
  const run = (spice: string) =>
    readSignoffRun(job, {
      steps: job.steps.map((s) => ({ tool: s.tool, code: 0, stdout: "", stderr: "" })),
      outputs: { "lvs.txt": lvsOut, "layout.spice": spice },
    });

  const valid = run(".subckt var a b 0\nN0 a b 0 sg13_hv_svaricap\n.ends\n");
  assert.equal(valid.clean, true);
  assert.match(valid.summary, /not compared by this check\)\.$/);

  const emptyLay = run(".subckt var a b 0\n.ends\n");
  assert.equal(emptyLay.clean, false, "empty layout with no N-line must not pass");

  const extraDev = run(".subckt var a b 0\nN0 a b 0 sg13_hv_svaricap\nM1 a b 0 0 sg13_hv_nmos\n.ends\n");
  assert.equal(extraDev.clean, false, "unexpected device in layout.spice must not pass");

  const shortedPort = run(".subckt var\nN0 a a 0 sg13_hv_svaricap\n.ends\n");
  assert.equal(shortedPort.clean, false, "shorted/missing subcircuit port must not pass");
});

// ---------- 3. Common-centroid Modgen on odd finger counts ----------

for (const pdk of PDKS) {
  test(`[${pdk.id}] 1D common-centroid modgen maintains centroid symmetry, DRC, and LVS for 1:1, 3:3, 5:5, 2:2, 4:4`, () => {
    for (const nf of [1, 3, 5, 2, 4]) {
      const c = circuitOf(pdk, `cc_${nf}`, [
        mos(pdk, "MA", "nmos", { d: "a", g: "in", s: "0", b: "0" }, nf, undefined, nf),
        mos(pdk, "MB", "nmos", { d: "b", g: "in", s: "0", b: "0" }, nf, undefined, nf),
      ]);
      const cons: LayoutConstraint[] = [{ id: "MG1", kind: "matched-group", devices: ["MA", "MB"], pattern: "common-centroid-1d" }];
      const layout = generateLayoutFromCell(c, { pdk }, { layoutConstraints: cons });
      assert.deepEqual(checkLayoutConstraints(layout), [], `nf=${nf}: zero constraint errors`);
      const ca = deviceCentroid(layout, "MA")!, cb = deviceCentroid(layout, "MB")!;
      assert.ok(Math.hypot(ca.x - cb.x, ca.y - cb.y) <= 2 * layout.lambda, `nf=${nf}: centroids coincide`);
      assert.deepEqual(runDrc(layout), [], `nf=${nf}: DRC clean`);
      const lvs = runLvs(c, layout, { pdk });
      assert.equal(lvs.clean, true, `nf=${nf}: LVS clean (${lvs.summary})`);
    }
  });
}

test("a 1D common-centroid pair of single fingers at the device's minimum width is not split into narrower fingers", () => {
  const pdk = loadPdk("sky130");
  const nmos = pdk.devices.find((d) => d.id === pdk.defaultDevices.nmos)!;
  const wMin = nmos.params.w!.min!;
  const pair = (w: number): Circuit => ({
    format: "latchworks.circuit/0",
    name: "pair",
    ground: "0",
    instances: ["MA", "MB"].map((id, i) => ({ id, device: nmos.id, conn: { d: i ? "b" : "a", g: "in", s: "0", b: "0" }, params: { w, l: nmos.params.l!.default, nf: 1, m: 1 } })),
    analyses: [],
  } as Circuit);
  const cons: LayoutConstraint[] = [{ id: "MG1", kind: "matched-group", devices: ["MA", "MB"], pattern: "common-centroid-1d" }];
  const gates = (c: Circuit) => {
    const layout = generateLayoutFromCell(c, { pdk }, { layoutConstraints: cons });
    assert.deepEqual(runDrc(layout), [], "DRC clean");
    assert.equal(runLvs(c, layout, { pdk }).clean, true, "LVS clean");
    return layout;
  };
  // At the minimum width a half finger would be a transistor the process does not have: the pair is drawn one by one.
  const narrow = gates(pair(wMin));
  assert.ok(narrow.notes?.some((n) => /MG1: .*needs even finger counts or wider fingers/.test(n)), `the generator says why: ${narrow.notes?.join(" | ")}`);
  // At twice that, each device becomes two fingers of the minimum width around one centre.
  const wide = gates(pair(2 * wMin));
  assert.ok(!wide.notes?.some((n) => /MG1: /.test(n)), `no note: ${wide.notes?.join(" | ")}`);
});

// ---------- 4. Built-in DRC tap-distance: implant, connectivity, non-MOS ----------

test("built-in DRC tap-distance rejects wrong implant, floating orphan taps, and untapped non-MOS diffusion", () => {
  const pdk = loadPdk("sky130");
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!;
  const pmos = pdk.devices.find((d) => d.kind === "pmos")!;
  const circ: Circuit = {
    format: "latchworks.circuit/0",
    name: "inv",
    ground: "0",
    globals: ["vdd"],
    instances: [
      { id: "M1", device: nmos.id, conn: { d: "out", g: "in", s: "0", b: "0" }, params: { w: 1, l: 0.15, nf: 1, m: 1 } },
      { id: "M2", device: pmos.id, conn: { d: "out", g: "in", s: "vdd", b: "vdd" }, params: { w: 2, l: 0.15, nf: 1, m: 1 } },
    ],
    analyses: [],
  };
  const base = generateLayoutFromCell(circ, { pdk });
  assert.deepEqual(runDrc(base), [], "baseline inverter is DRC clean");

  // Wrong implant on substrate tap: replace PIMP over substrate tap with NIMP
  const subTapDiff = base.shapes.find((s) => s.layer === "DIFF" && (s.role === "tap" || s.role === "guard") && s.net === "0")!;
  const wrongSubImplant: LayoutCell = {
    ...base,
    shapes: base.shapes.map((s) =>
      s.layer === "PIMP" && s.x1 <= subTapDiff.x1 && s.x2 >= subTapDiff.x2 && s.y1 <= subTapDiff.y1 && s.y2 >= subTapDiff.y2
        ? { ...s, layer: "NIMP" as const }
        : s
    ),
  };
  assert.ok(runDrc(wrongSubImplant).some((v) => v.rule === "tap-distance"), "wrong implant on substrate tap fails tap-distance");

  // Wrong implant on N-well tap: replace NIMP over N-well tap with PIMP
  const wellTapDiff = base.shapes.find((s) => s.layer === "DIFF" && (s.role === "tap" || s.role === "guard") && s.net === "vdd")!;
  const wrongWellImplant: LayoutCell = {
    ...base,
    shapes: base.shapes.map((s) =>
      s.layer === "NIMP" && s.x1 <= wellTapDiff.x1 && s.x2 >= wellTapDiff.x2 && s.y1 <= wellTapDiff.y1 && s.y2 >= wellTapDiff.y2
        ? { ...s, layer: "PIMP" as const }
        : s
    ),
  };
  assert.ok(runDrc(wrongWellImplant).some((v) => v.rule === "tap-distance"), "wrong implant on N-well tap fails tap-distance");

  // Floating orphan tap (even WITH its own isolated MET1 cap over its CONT!): must fail tap-distance
  const floatingCap: LayoutCell = {
    ...base,
    shapes: [
      ...base.shapes.filter((s) => !(
        (s.layer === "MET1" || s.layer === "VIA1") &&
        s.x1 <= subTapDiff.x2 + 200 && s.x2 >= subTapDiff.x1 - 200 &&
        s.y1 <= subTapDiff.y2 + 200 && s.y2 >= subTapDiff.y1 - 200
      )),
      { id: "orphan_m1", layer: "MET1", x1: subTapDiff.x1, y1: subTapDiff.y1, x2: subTapDiff.x2, y2: subTapDiff.y2 },
    ],
    pins: base.pins.filter((p) => !(p.layer === "MET1" && p.x1 <= subTapDiff.x2 && p.x2 >= subTapDiff.x1 && p.y1 <= subTapDiff.y2 && p.y2 >= subTapDiff.y1)),
    labels: base.labels.filter((l) => !(l.layer === "MET1" && l.x >= subTapDiff.x1 && l.x <= subTapDiff.x2 && l.y >= subTapDiff.y1 && l.y <= subTapDiff.y2)),
  };
  assert.ok(runDrc(floatingCap).some((v) => v.rule === "tap-distance"), "floating tap with an isolated MET1 cap fails tap-distance");

  // Non-MOS diffusion (diffusion resistor): removing its tap triggers tap-distance
  const diffRes = pdk.devices.find((d) => d.kind === "resistor" && pdk.layout?.devices?.[d.id]?.resistor === "diff");
  if (diffRes) {
    const rc: Circuit = {
      format: "latchworks.circuit/0",
      name: "r",
      ground: "0",
      instances: [{ id: "R1", device: diffRes.id, conn: Object.fromEntries(diffRes.pins.map((p) => [p.name, p.role === "plus" ? "a" : p.role === "minus" ? "b" : "0"])), params: { w: diffRes.params.w.default, l: diffRes.params.l.default, m: 1 } }],
      analyses: [],
    };
    const rl = generateLayoutFromCell(rc, { pdk });
    assert.deepEqual(runDrc(rl), [], "generated diff resistor is DRC clean");
    const rlNoTap: LayoutCell = { ...rl, shapes: rl.shapes.filter((s) => s.role !== "tap") };
    assert.ok(runDrc(rlNoTap).some((v) => v.rule === "tap-distance"), "untapped diff resistor fails tap-distance");
  }
});

// ---------- 5. PEX: parallel resistance, wMax split, correlation note ----------

test("lumped PEX combines parallel metal straps and redundant via clusters in parallel", () => {
  const pdk = loadPdk("sky130");
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!;
  const circ: Circuit = {
    format: "latchworks.circuit/0",
    name: "par",
    ground: "0",
    instances: [{ id: "M1", device: nmos.id, conn: { d: "out", g: "in", s: "0", b: "0" }, params: { w: 1, l: 0.15, nf: 1, m: 1 } }],
    analyses: [],
  };
  const base = generateLayoutFromCell(circ, { pdk });
  const y0 = base.bbox.y2 + 5000;
  const tech = { layers: { MET3: { sheetRes: 0.1 }, MET4: { sheetRes: 0.1 }, VIA3: { cutRes: 10 } } };
  const pin = (net: string, x: number, y: number) => ({ name: net, net, layer: "MET3" as const, x1: x - 200, y1: y - 200, x2: x + 200, y2: y + 200 });
  const label = (net: string, x: number, y: number) => ({ text: net, layer: "MET3" as const, x, y });

  // Single 20um x 1um MET3 strap between two anchors at x=0 and x=20000
  const single: LayoutCell = {
    ...base,
    shapes: [...base.shapes, { id: "s1", layer: "MET3", x1: 0, y1: y0, x2: 20_000, y2: y0 + 1000, net: "par" }],
    pins: [...base.pins, pin("par", 500, y0 + 500)],
    labels: [...base.labels, label("par", 19_500, y0 + 500)],
    bbox: { ...base.bbox, x2: Math.max(base.bbox.x2, 20_000), y2: y0 + 6000 },
  };
  // Two parallel 20um x 1um MET3 straps joined at both ends by MET3 pads
  const parallel: LayoutCell = {
    ...single,
    shapes: [
      ...single.shapes,
      { id: "s2", layer: "MET3", x1: 0, y1: y0 + 3000, x2: 20_000, y2: y0 + 4000, net: "par" },
      { id: "j1", layer: "MET3", x1: 0, y1: y0, x2: 1000, y2: y0 + 4000, net: "par" },
      { id: "j2", layer: "MET3", x1: 19_000, y1: y0, x2: 20_000, y2: y0 + 4000, net: "par" },
    ],
  };
  const rSingle = extractParasiticSubckt(circ, single, { pdk }, { tech }).nets.find((n) => n.net === "par")!.r;
  const rParallel = extractParasiticSubckt(circ, parallel, { pdk }, { tech }).nets.find((n) => n.net === "par")!.r;
  assert.ok(rParallel < rSingle * 0.7, `parallel strap resistance (${rParallel}) must be significantly lower than single strap (${rSingle})`);

  // Single via vs two separated redundant vias between MET3 and MET4
  const oneVia: LayoutCell = {
    ...base,
    shapes: [
      ...base.shapes,
      { id: "m3", layer: "MET3", x1: 0, y1: y0, x2: 10_000, y2: y0 + 1000, net: "v" },
      { id: "m4", layer: "MET4", x1: 0, y1: y0, x2: 10_000, y2: y0 + 1000, net: "v" },
      { id: "v1", layer: "VIA3", x1: 1000, y1: y0 + 200, x2: 1400, y2: y0 + 600, net: "v" },
    ],
    pins: [...base.pins, pin("v", 500, y0 + 500)],
    labels: [...base.labels, { text: "v", layer: "MET4", x: 9500, y: y0 + 500 }],
    bbox: { ...base.bbox, x2: Math.max(base.bbox.x2, 10_000), y2: y0 + 2000 },
  };
  const twoVias: LayoutCell = {
    ...oneVia,
    shapes: [...oneVia.shapes, { id: "v2", layer: "VIA3", x1: 8000, y1: y0 + 200, x2: 8400, y2: y0 + 600, net: "v" }],
  };
  const rOneVia = extractParasiticSubckt(circ, oneVia, { pdk }, { tech }).nets.find((n) => n.net === "v")!.r;
  const rTwoVias = extractParasiticSubckt(circ, twoVias, { pdk }, { tech }).nets.find((n) => n.net === "v")!.r;
  assert.ok(rTwoVias < rOneVia, `redundant via (${rTwoVias}) must reduce resistance vs single via (${rOneVia})`);
});

test("PEX splits single-finger transistor wider than wMax into m parallel copies within wMax", () => {
  const pdk = loadPdk("sky130");
  const baseDev = pdk.devices.find((d) => d.kind === "nmos")!;
  const cappedPdk = {
    ...pdk,
    devices: pdk.devices.map((d) => (d.id === baseDev.id ? { ...d, params: { ...d.params, w: { ...d.params.w, max: 10 } } } : d)),
  };
  const circ: Circuit = {
    format: "latchworks.circuit/0",
    name: "wide1",
    ground: "0",
    instances: [{ id: "M1", device: baseDev.id, conn: { d: "out", g: "in", s: "0", b: "0" }, params: { w: 25, l: 0.15, nf: 1, m: 1 } }],
    analyses: [],
  };
  const layout = generateLayoutFromCell(circ, { pdk: cappedPdk });
  const pex = extractParasiticSubckt(circ, layout, { pdk: cappedPdk });
  assert.match(pex.spice, /\bW=8\.3333\b/i, "w=25 split into 3 copies of 8.3333 <= wMax=10");
  assert.match(pex.spice, /\bm=3\b/, "m=3 parallel copies emitted");
});

test("correlation markdown documents PEX wire resistance and coupling-C caveats", () => {
  const md = renderCorrelationMarkdown({ date: "2026-12-04", tolerance: { lo: 0.5, hi: 2 }, pdks: [], tools: [], missing: [], rows: [] });
  assert.match(md, /Wire resistance.*not correlated/i);
});

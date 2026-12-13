// Unit tests for Section 3 (closing the loop to silicon): GDSII stream I/O, PCell layout
// generation from schematics on every PDK, DRC, LVS, parasitic extraction, the digital
// RTL-to-GDS flow and the tapeout precheck. No simulator needed.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromGdsReal, readGds, toGdsReal, validateGds, writeGds, type GdsLibrary } from "../core/gds.ts";
import { bboxOf, computeFlightlines, deriveRules, derivedMaskShapes, exportGds, extractLayout, gdsToLayout, generateLayoutFromCell, layoutToGds, maskLayer, runDrc, runLvs, tapDistanceFor, type LayoutCell, type LayoutRect } from "../core/layout.ts";
import type { Circuit } from "../core/netlist.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk, PdkDevice } from "../core/pdk.ts";
import { comparePrePost, extractParasiticSubckt, parsePexStats, parseSpiceNumber, pexDevices } from "../core/pex.ts";
import { runDigitalFlow, runTapeoutPrecheck, SHUTTLE_TEMPLATES, synthesize } from "../core/digital-flow.ts";
import { chooseEngines, detectPhysicalTools, PHYSICAL_TOOLS } from "../core/physical-tools.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";
import { provideStandIns } from "./fixtures/foundry-standin.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));
// The foundry cells' GDS as stand-ins: this suite runs without an installed PDK.
provideStandIns(PDKS);

// ---------- helpers ----------

const pin = (d: PdkDevice, role: string) => d.pins.find((p) => p.role === role)!.name;
const fingerKey = (d: PdkDevice) => ["nf", "ng"].find((k) => k in d.params);
const byKind = (pdk: Pdk, kind: string) => pdk.devices.find((d) => d.id === pdk.defaultDevices[kind]) ?? pdk.devices.find((d) => d.kind === kind)!;

function mos(id: string, d: PdkDevice, D: string, G: string, S: string, B: string, params: Record<string, number> = {}) {
  return { id, device: d.id, conn: { [pin(d, "drain")]: D, [pin(d, "gate")]: G, [pin(d, "source")]: S, [pin(d, "bulk")]: B }, params };
}

function inverterCircuit(pdk: Pdk): Circuit {
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  return toCircuit(cell, { pdk, project }).circuit;
}

/** A 5-transistor OTA plus one of every passive / bipolar kind. */
function otaCircuit(pdk: Pdk, nf = 2): Circuit {
  const n = byKind(pdk, "nmos"), p = byKind(pdk, "pmos");
  const fk = (d: PdkDevice) => (fingerKey(d) ? { [fingerKey(d)!]: nf } : {});
  const conn = (d: PdkDevice, nets: string[]) => Object.fromEntries(d.pins.map((x, i) => [x.name, nets[i] ?? "0"]));
  const r = byKind(pdk, "resistor"), c = byKind(pdk, "capacitor"), di = byKind(pdk, "diode"), q = byKind(pdk, "npn");
  return {
    format: "latchworks.circuit/0",
    name: "ota",
    ground: "0",
    instances: [
      mos("M1", n, "x", "inp", "tail", "0", { w: 2, ...fk(n) }),
      mos("M2", n, "out", "inn", "tail", "0", { w: 2, ...fk(n) }),
      mos("M3", p, "x", "x", "vdd", "vdd", { w: 4, ...fk(p) }),
      mos("M4", p, "out", "x", "vdd", "vdd", { w: 4, ...fk(p) }),
      mos("M5", n, "tail", "bias", "0", "0", { w: 2, ...fk(n) }),
      { id: "R1", device: r.id, conn: conn(r, ["out", "fb", "0"]) },
      { id: "C1", device: c.id, conn: conn(c, ["fb", "0", "0"]) },
      { id: "D1", device: di.id, conn: conn(di, ["0", "bias"]) },
      { id: "Q1", device: q.id, conn: conn(q, ["vdd", "bias", "0", "0"]) },
      { id: "V1", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 1.8 },
    ],
    analyses: [],
  };
}

const withShapes = (l: LayoutCell, shapes: LayoutRect[]): LayoutCell => ({ ...l, shapes });

// ---------- GDSII ----------

test("GDSII excess-64 reals round-trip IEEE doubles exactly where representable", () => {
  for (const v of [1, -1, 0.5, 0.001, 1e-9, 1e-3, 123456.75, -3.25, 1e10, 0.1, 2 ** -40]) {
    const back = fromGdsReal(toGdsReal(v));
    assert.ok(Math.abs(back - v) <= Math.abs(v) * 1e-15, `${v} -> ${back}`);
  }
  assert.deepEqual([...toGdsReal(0)], [0, 0, 0, 0, 0, 0, 0, 0]);
  // 1.0 is 0x41 0x10 0 0 0 0 0 0 in excess-64
  assert.deepEqual([...toGdsReal(1)], [0x41, 0x10, 0, 0, 0, 0, 0, 0]);
  // 1e-9 (the classic 1 nm database unit) from the GDSII spec examples
  assert.deepEqual([...toGdsReal(1e-9)], [0x39, 0x44, 0xb8, 0x2f, 0xa0, 0x9b, 0x5a, 0x54]);
});

test("GDSII writer and reader round-trip cells, boundaries, paths, texts and references", () => {
  const lib: GdsLibrary = {
    name: "testlib",
    userUnit: 0.001,
    dbUnit: 1e-9,
    modified: new Date(2026, 10, 29, 12, 30, 15),
    cells: [
      {
        name: "leaf",
        boxes: [{ layer: 7, datatype: 0, x1: -150, y1: 20, x2: 450, y2: 1020 }],
        polygons: [{ layer: 3, datatype: 2, points: [[0, 0], [1000, 0], [1000, 500], [500, 800], [0, 500]] }],
        paths: [{ layer: 9, datatype: 0, width: 230, pathtype: 2, points: [[0, 0], [5000, 0], [5000, -3000]] }],
        texts: [{ layer: 7, texttype: 5, x: 100, y: 200, text: "vdd" }],
      },
      { name: "top", refs: [{ cell: "leaf", x: 10000, y: -5000 }, { cell: "leaf", x: 0, y: 0, angle: 90, reflect: true, mag: 2 }] },
    ],
  };
  const bytes = writeGds(lib);
  // HEADER record: length 6, type 0x00, int16, version 600
  assert.deepEqual([...bytes.slice(0, 6)], [0x00, 0x06, 0x00, 0x02, 0x02, 0x58]);
  // ENDLIB at the end
  assert.deepEqual([...bytes.slice(-4)], [0x00, 0x04, 0x04, 0x00]);
  assert.equal(bytes.length % 2, 0);
  const back = readGds(bytes);
  assert.equal(back.name, "testlib");
  assert.equal(back.userUnit, 0.001);
  assert.equal(back.dbUnit, 1e-9);
  assert.equal(back.modified?.getFullYear(), 2026);
  assert.deepEqual(back.cells.map((c) => c.name), ["leaf", "top"]);
  const leaf = back.cells[0];
  assert.deepEqual(leaf.boxes, [{ layer: 7, datatype: 0, x1: -150, y1: 20, x2: 450, y2: 1020 }]);
  assert.deepEqual(leaf.polygons, [{ layer: 3, datatype: 2, points: [[0, 0], [1000, 0], [1000, 500], [500, 800], [0, 500]] }]);
  assert.deepEqual(leaf.paths, [{ layer: 9, datatype: 0, width: 230, pathtype: 2, points: [[0, 0], [5000, 0], [5000, -3000]] }]);
  assert.deepEqual(leaf.texts, [{ layer: 7, texttype: 5, x: 100, y: 200, text: "vdd" }]);
  assert.deepEqual(back.cells[1].refs, [{ cell: "leaf", x: 10000, y: -5000 }, { cell: "leaf", x: 0, y: 0, angle: 90, mag: 2, reflect: true }]);
  assert.equal(validateGds(bytes).ok, true);
  assert.equal(validateGds(bytes.slice(0, bytes.length - 4)).ok, false, "truncated stream is invalid");
  assert.throws(() => readGds(new Uint8Array([0, 4, 0x05, 0])), /HEADER|ENDLIB/);
});

// ---------- PCell generation, DRC and LVS ----------

for (const pdk of PDKS) {
  test(`[${pdk.id}] inverter from the schematic: DRC clean, LVS clean, GDS round trip`, () => {
    const circuit = inverterCircuit(pdk);
    const lay = generateLayoutFromCell(circuit, { pdk });
    assert.equal(lay.devices.length, 2);
    assert.ok(lay.notes.some((n) => n.startsWith("V1")), "ideal sources are listed as not laid out");
    assert.deepEqual(runDrc(lay), []);
    const lvs = runLvs(circuit, lay, { pdk });
    assert.equal(lvs.clean, true, lvs.summary);
    assert.equal(lvs.matchedDevices.length, 2);
    // nwell around the PMOS, implants of both types, labels on every net
    assert.ok(lay.shapes.some((s) => s.layer === "NWELL"));
    assert.ok(lay.shapes.some((s) => s.layer === "NIMP") && lay.shapes.some((s) => s.layer === "PIMP"));
    assert.deepEqual(new Set(lay.labels.map((l) => l.text)), new Set(["in", "out", "vdd", "0"]));
    // binary GDS out and back in: same geometry, still LVS clean
    const bytes = exportGds(lay, { pdk });
    const lib = readGds(bytes);
    assert.equal(lib.cells[0].name, "inverter");
    // every drawn shape that has a mask layer in this PDK is written, and read back onto its layout layer
    const masked = lay.shapes.filter((s) => maskLayer(pdk, s.layer, s.role));
    assert.ok(lib.cells[0].boxes!.length >= masked.length);
    const back = gdsToLayout(bytes, pdk);
    assert.equal(back.shapes.length, masked.length);
    // without a PDK the generic layer numbers are written, one box per shape and pin
    assert.equal(readGds(exportGds(lay)).cells[0].boxes!.length, lay.shapes.length + lay.pins.length);
    const first = lay.shapes.find((s) => s.layer === "POLY")!;
    assert.ok(back.shapes.some((s) => s.layer === "POLY" && s.x1 === first.x1 && s.y1 === first.y1 && s.x2 === first.x2 && s.y2 === first.y2), "exact coordinates survive");
    assert.equal(runLvs(circuit, back, { pdk }).clean, true, "LVS is purely geometric (no generator tags needed)");
  });

  test(`[${pdk.id}] multi-finger devices, dummies, guard rings, and every passive kind`, () => {
    for (const nf of [1, 3, 4]) {
      const circuit = otaCircuit(pdk, nf);
      const lay = generateLayoutFromCell(circuit, { pdk }, { addDummies: true, guardRings: true });
      assert.deepEqual(runDrc(lay).map((v) => v.message), [], `nf=${nf}`);
      const lvs = runLvs(circuit, lay, { pdk });
      assert.equal(lvs.clean, true, `nf=${nf}: ${lvs.summary}`);
      const ex = lvs.extraction;
      const m1 = ex.devices.find((d) => d.tag === "M1")!;
      assert.equal(m1.fingers, nf, "extracted finger count");
      assert.ok(Math.abs(m1.w - 2) < 0.02, `extracted W ${m1.w}`);
      for (const k of ["resistor", "capacitor", "diode", "npn"]) assert.ok(ex.devices.some((d) => d.kind === k), `${k} extracted`);
      const r1 = ex.devices.find((d) => d.kind === "resistor")!;
      const rDev = byKind(pdk, "resistor");
      assert.ok(Math.abs(r1.l - rDev.params.l.default) < 0.01, "resistor body length");
      // two dummy fingers per MOS strip, each a real transistor with gate, source, drain and bulk
      // on the strip's bulk (so the foundry decks see it tied off), and one guard ring per strip
      const dummies = ex.devices.filter((d) => d.dummy);
      assert.equal(dummies.reduce((n, d) => n + (d.fingers ?? 1), 0), 2 * 5, "dummy fingers");
      for (const d of dummies) assert.ok(d.g === d.s && d.s === d.d && d.d === d.b, `dummy ${d.tag} tied off: ${d.g} ${d.s} ${d.d} ${d.b}`);
      assert.equal(lvs.dummies?.layout, 2 * 5, "LVS leaves the dummies out");
      assert.equal(lay.shapes.filter((s) => s.layer === "GUARD").length, 5);
      assert.ok(lay.devices.every((d) => d.kind === "nmos" || d.kind === "pmos" ? d.guardRing && d.dummies : true));
    }
  });

  test(`[${pdk.id}] matched pairs: common-centroid and interdigitated finger orders`, () => {
    const circuit = otaCircuit(pdk, 2);
    const cc = generateLayoutFromCell(circuit, { pdk }, { matchPairs: true });
    assert.deepEqual(runDrc(cc), []);
    assert.equal(runLvs(circuit, cc, { pdk }).clean, true);
    const pairOf = (id: string) => cc.devices.find((d) => d.id === id)!.matchedWith;
    assert.equal(pairOf("M1"), "M2", "differential pair sharing the tail");
    assert.equal(pairOf("M3"), "M4", "current mirror sharing gate and source");
    assert.equal(pairOf("M5"), undefined);
    const order = (lay: LayoutCell, a: string, b: string) => lay.shapes.filter((s) => s.role === "gate" && (s.device === a || s.device === b)).sort((x, y) => x.x1 - y.x1).map((s) => (s.device === a ? "A" : "B")).join("");
    assert.equal(order(cc, "M1", "M2"), "ABBA", "common centroid");
    const id = generateLayoutFromCell(otaCircuit(pdk, 4), { pdk }, { matchPairs: "interdigitated" });
    assert.equal(order(id, "M1", "M2"), "AABBAABB", "interdigitated in pairs of fingers");
    assert.deepEqual(runDrc(id), []);
    assert.equal(runLvs(otaCircuit(pdk, 4), id, { pdk }).clean, true);
    const cc4 = generateLayoutFromCell(otaCircuit(pdk, 4), { pdk }, { matchPairs: "common-centroid", guardRings: true, addDummies: true });
    assert.equal(order(cc4, "M3", "M4"), "AABBBBAA");
    assert.deepEqual(runDrc(cc4), []);
    assert.equal(runLvs(otaCircuit(pdk, 4), cc4, { pdk }).clean, true);
  });

  test(`[${pdk.id}] every resistor and diode marked sign-off clean: laid out clean, with each mask layer its package asks for`, () => {
    const marked = pdk.devices.filter((d) => d.kind !== "nmos" && d.kind !== "pmos" && pdk.layout?.devices?.[d.id]?.signoff);
    for (const d of marked) {
      const rec = pdk.layout!.devices![d.id];
      for (const m of [1, 2]) {
        const conn: Record<string, string> = {};
        const ends = ["a", "b"];
        for (const p of d.pins) conn[p.name] = p.role === "substrate" || (rec.junction?.other === "substrate" && p.role !== rec.junction.terminal) ? "0" : ends.shift() ?? "0";
        const circuit: Circuit = { format: "latchworks.circuit/0", name: "one", ground: "0", instances: [{ id: "X1", device: d.id, conn, params: { m } }], analyses: [] };
        const lay = generateLayoutFromCell(circuit, { pdk });
        assert.deepEqual(runDrc(lay).map((v) => v.message), [], `${d.id} m=${m}`);
        const lvs = runLvs(circuit, lay, { pdk });
        assert.equal(lvs.clean, true, `${d.id} m=${m}: ${lvs.summary}`);
        const extra = derivedMaskShapes(lay, pdk.layout!);
        for (const l of rec.layers ?? []) assert.ok(extra.some((x) => x.name === l.name && x.layer === l.gds[0] && x.datatype === l.gds[1]), `${d.id}: ${l.name} drawn`);
        if (rec.junction?.other === "well") {
          const well = lay.shapes.filter((s) => s.layer === "NWELL");
          assert.ok(lay.shapes.filter((s) => s.layer === "DIFF").every((s) => well.some((w) => w.x1 <= s.x1 && w.y1 <= s.y1 && w.x2 >= s.x2 && w.y2 >= s.y2)), `${d.id}: the well holds the junction and its tie`);
        }
      }
    }
  });
}

test("a resistor's blocks: a salicide block overhangs the poly sideways only, an implant covers body and heads, contacts keep their distance", () => {
  const pdk = PDKS.find((p) => p.id === "gf180mcu");
  if (!pdk) return;
  const d = pdk.devices.find((x) => x.id === "npolyf_u")!;
  const rec = pdk.layout!.devices!.npolyf_u;
  const circuit: Circuit = { format: "latchworks.circuit/0", name: "r", ground: "0", instances: [{ id: "R1", device: d.id, conn: { p: "a", n: "b", b: "0" }, params: { w: 1, l: 10 } }], analyses: [] };
  const lay = generateLayoutFromCell(circuit, { pdk });
  const body = lay.shapes.find((s) => s.role === "body")!;
  const heads = lay.shapes.filter((s) => s.role === "head" && s.layer === "POLY");
  const extra = derivedMaskShapes(lay, pdk.layout!);
  const sab = extra.find((x) => x.name === "SAB")!.box, mk = extra.find((x) => x.name === "RES_MK")!.box, np = extra.find((x) => x.name === "Nplus")!.box;
  const across = rec.layers!.find((l) => l.name === "SAB")!.across!;
  assert.deepEqual([sab.x1, sab.x2], [body.x1, body.x2], "the block ends where the body ends");
  assert.deepEqual([mk.x1, mk.x2], [body.x1, body.x2], "the marker coincides with the block along the length");
  assert.deepEqual([sab.y1, sab.y2], [body.y1 - across, body.y2 + across], "it overhangs the poly sideways");
  for (const h of heads) assert.ok(np.x1 <= h.x1 && np.x2 >= h.x2, "the implant covers the contacted heads");
  const tie = lay.shapes.find((s) => s.layer === "DIFF" && s.role === "tap")!;
  assert.ok(np.x2 <= tie.x1 || np.x1 >= tie.x2, "the n+ implant stays off the p+ substrate tie");
  for (const c of lay.shapes.filter((s) => s.layer === "CONT" && s.net !== "0")) {
    const gap = Math.max(sab.x1 - c.x2, c.x1 - sab.x2);
    assert.ok(gap >= rec.contactGap!, `contact ${gap} nm from the block (at least ${rec.contactGap})`);
  }
});

test("design rules come from each PDK package; a package without them gets scalable rules", () => {
  for (const pdk of PDKS) {
    const r = deriveRules(pdk);
    const L = pdk.layout!;
    assert.equal(r.source, "pdk");
    assert.equal(r.lambda, L.unit);
    assert.equal(r.minWidth.POLY, L.rules.width.POLY);
    assert.equal(r.minSpacing.MET1, L.rules.spacing.MET1);
    // the narrowest gate the rules allow is the shortest transistor of the PDK
    const lmin = Math.min(...pdk.devices.filter((d) => d.kind === "nmos" || d.kind === "pmos").map((d) => (d.params.l.min ?? d.params.l.default) * 1000));
    assert.ok(r.minWidth.POLY! <= lmin + 1e-6, `${pdk.id}: poly ${r.minWidth.POLY} for Lmin ${lmin}`);
    // every cut has an exact size, and the routing unit leaves room for it
    for (const cut of ["CONT", "VIA1", "VIA2"] as const) assert.ok(r.cutSize![cut]! <= 2 * r.lambda, `${pdk.id} ${cut}`);
    // without the section: lambda rules from the shortest gate
    const s = deriveRules({ ...pdk, layout: undefined });
    assert.equal(s.source, "scalable");
    assert.ok(2 * s.lambda <= lmin && 2 * s.lambda > lmin - 10, `${pdk.id}: lambda ${s.lambda} for Lmin ${lmin}`);
    assert.equal(s.minWidth.POLY, 2 * s.lambda);
  }
});

test("DRC catches width, spacing, enclosure and area violations with a plain-language fix", () => {
  const pdk = PDKS[0];
  const lay = generateLayoutFromCell(inverterCircuit(pdk), { pdk });
  const lam = lay.lambda;
  const y = lay.bbox.y2 + 100 * lam;
  const bad = withShapes(lay, [
    ...lay.shapes,
    { id: "thin", layer: "MET1", x1: 0, y1: y, x2: lam, y2: y + 40 * lam, net: "a" },
    { id: "near1", layer: "MET2", x1: 20 * lam, y1: y, x2: 24 * lam, y2: y + 40 * lam, net: "b" },
    { id: "near2", layer: "MET2", x1: 25 * lam, y1: y, x2: 29 * lam, y2: y + 40 * lam, net: "c" },
    { id: "same1", layer: "MET2", x1: 40 * lam, y1: y, x2: 44 * lam, y2: y + 40 * lam, net: "d" },
    { id: "same2", layer: "MET2", x1: 45 * lam, y1: y, x2: 49 * lam, y2: y + 40 * lam, net: "d" },
    { id: "bare", layer: "CONT", x1: 60 * lam, y1: y, x2: 62 * lam, y2: y + 2 * lam },
    { id: "speck", layer: "MET3", x1: 80 * lam, y1: y, x2: 82 * lam, y2: y + 2 * lam, net: "e" },
  ]);
  const v = runDrc(bad);
  const find = (rule: string, id: string) => v.find((x) => x.rule === rule && x.shapes.includes(id));
  assert.ok(find("width", "thin"), "too narrow");
  const sp = find("spacing", "near1")!;
  assert.ok(sp && sp.shapes.includes("near2") && sp.value === lam && sp.required === lay.rules.minSpacing.MET2);
  assert.match(sp.message, /nets b and c/);
  assert.match(sp.fix, /Move them apart/);
  assert.ok(!v.some((x) => x.rule === "spacing" && x.shapes.includes("same1")), "same net is not a spacing error");
  assert.equal(v.filter((x) => x.rule === "enclosure" && x.shapes.includes("bare")).length, 2, "contact needs metal 1 and diffusion/poly");
  assert.ok(find("area", "speck"), "minimum area");
  assert.deepEqual(v.find((x) => x.shapes.includes("thin"))!.bbox, { x1: 0, y1: y, x2: lam, y2: y + 40 * lam });
  // incremental: only the edited region
  const inc = runDrc(bad, bad.rules, { region: { x1: 0, y1: y, x2: lam, y2: y + 40 * lam } });
  assert.ok(inc.some((x) => x.shapes.includes("thin")) && !inc.some((x) => x.shapes.includes("speck")));
  // PMOS diffusion outside its n-well
  const noWell = withShapes(lay, lay.shapes.filter((s) => s.layer !== "NWELL"));
  assert.ok(runDrc(noWell).some((x) => x.rule === "enclosure" && /N-well/.test(x.message)));
});

test("LVS catches missing, resized, shorted and unrouted devices", () => {
  const pdk = PDKS[0];
  const circuit = inverterCircuit(pdk);
  const lay = generateLayoutFromCell(circuit, { pdk });
  const nmosId = lay.devices.find((d) => d.kind === "nmos")!.id;
  // missing: delete the NMOS gate
  const missing = runLvs(circuit, withShapes(lay, lay.shapes.filter((s) => !(s.device === nmosId && s.role === "gate"))), { pdk });
  assert.equal(missing.clean, false);
  assert.deepEqual(missing.missingInLayout.map((d) => d.id), [nmosId]);
  // resized: longer gate
  const resized = runLvs(circuit, withShapes(lay, lay.shapes.map((s) => (s.device === nmosId && s.role === "gate" ? { ...s, x2: s.x2 + lay.lambda } : s))), { pdk });
  assert.equal(resized.clean, false);
  assert.equal(resized.paramMismatches.length, 1);
  assert.equal(resized.paramMismatches[0].param, "l");
  assert.ok(resized.paramMismatches[0].layoutValue > resized.paramMismatches[0].schematicValue);
  // wider device
  const wide = runLvs(circuit, withShapes(lay, lay.shapes.map((s) => (s.device === nmosId && (s.role === "channel" || s.role === "sd") ? { ...s, y2: s.y2 + 4 * lay.lambda } : s.device === nmosId && s.role === "gate" ? { ...s, y2: s.y2 + 4 * lay.lambda } : s))), { pdk });
  assert.ok(wide.paramMismatches.some((p) => p.param === "w"), wide.summary);
  // short: bridge the in and out tracks
  const a = lay.shapes.find((s) => s.layer === "MET3" && s.net === "out")!, b = lay.shapes.find((s) => s.layer === "MET3" && s.net === "in")!;
  const shorted = runLvs(circuit, withShapes(lay, [...lay.shapes, { id: "bridge", layer: "MET3", x1: Math.max(a.x1, b.x1), y1: Math.min(a.y1, b.y1), x2: Math.max(a.x1, b.x1) + 4 * lay.lambda, y2: Math.max(a.y2, b.y2) }]), { pdk });
  assert.equal(shorted.clean, false);
  assert.ok(shorted.netMismatches.some((n) => n.kind === "short" && n.nets.includes("in") && n.nets.includes("out")));
  // unrouted: opens, and flightlines show them
  const open = generateLayoutFromCell(circuit, { pdk }, { route: false });
  const lvsOpen = runLvs(circuit, open, { pdk });
  assert.equal(lvsOpen.clean, false);
  assert.ok(lvsOpen.netMismatches.some((n) => n.kind === "open" && n.nets[0] === "out"));
  const fl = computeFlightlines(open);
  assert.ok(fl.length >= 4, `flightlines: ${fl.length}`);
  assert.ok(fl.every((f) => ["in", "out", "vdd", "0"].includes(f.net)));
  assert.equal(computeFlightlines(lay).length, 0, "routed layout has no flightlines");
});

test("extraction tracks every shape's net and cross-probes back to schematic devices", () => {
  const pdk = PDKS[0];
  const circuit = otaCircuit(pdk, 2);
  const lay = generateLayoutFromCell(circuit, { pdk }, { matchPairs: true });
  const ex = extractLayout(lay);
  for (const s of lay.shapes) if (s.net && ex.netOfShape.has(s.id) && s.layer.startsWith("MET")) assert.equal(ex.netOfShape.get(s.id), s.net, `${s.id} ${s.layer}`);
  assert.deepEqual(new Set(ex.devices.filter((d) => d.tag).map((d) => d.tag)), new Set(["M1", "M2", "M3", "M4", "M5", "R1", "C1", "D1", "Q1"]));
  const gds = layoutToGds(lay);
  assert.equal(gds.dbUnit, 1e-9);
  // Placed structures (here the foundry's bipolar) come first; the top cell is written last.
  assert.ok(gds.cells[gds.cells.length - 1].texts!.length >= 9);
});

// ---------- PEX ----------

test("parasitic extraction emits a runnable subcircuit with wire R, ground C and coupling C", () => {
  for (const pdk of PDKS) {
    const circuit = inverterCircuit(pdk);
    const lay = generateLayoutFromCell(circuit, { pdk });
    const pex = extractParasiticSubckt(circuit, lay, { pdk }, { ports: ["in", "out"] });
    assert.match(pex.spice, /^\.subckt inverter_pex in out$/m);
    assert.match(pex.spice, /^\.ends inverter_pex$/m);
    assert.equal(pex.subckt.ports.join(","), "in,out");
    assert.ok(pex.stats.resistors >= 6 && pex.stats.capacitors >= 6, JSON.stringify(pex.stats));
    assert.ok(pex.stats.totalR > 1 && pex.stats.totalR < 1e5);
    assert.ok(pex.stats.totalC > 1e-16 && pex.stats.totalC < 1e-12, `total C ${pex.stats.totalC}`);
    assert.ok(pex.stats.couplingCaps > 0 && pex.stats.couplingCaps === pex.coupling.filter((k) => k.a !== "0" && k.b !== "0").length, `${pex.stats.couplingCaps} vs ${JSON.stringify(pex.coupling)}`);
    assert.equal(pex.stats.devices, 2);
    const outNet = pex.nets.find((n) => n.net === "out")!;
    assert.ok(outNet.c > 0 && outNet.r > 0 && outNet.terminals === 2);
    assert.deepEqual(new Set(pexDevices(pex.spice)), new Set(circuit.instances.filter((i) => "device" in i).map((i) => (i as { device: string }).device)));
    // round trip through the generic PEX reader
    const again = parsePexStats(pex.spice);
    assert.equal(again.resistors, pex.stats.resistors);
    assert.equal(again.capacitors, pex.stats.capacitors);
  }
});

test("PEX statistics of an imported Magic / KLayout style netlist", () => {
  const spice = `* extracted by magic
.subckt inv A Y VPWR VGND
X0 Y A VGND VGND sky_like_nfet w=1 l=0.15
X1 Y A VPWR VPWR sky_like_pfet w=2 l=0.15
R0 A A.n1 12.5
R1 Y Y.n2 r=0.25k
C0 A VGND 1.5f
C1 Y VGND 2.25fF
C2 A Y 0.3f
C3 Y.n2 A.n1 100a
+
.ends`;
  const s = parsePexStats(spice);
  assert.equal(s.resistors, 2);
  assert.equal(s.totalR, 262.5);
  assert.equal(s.capacitors, 4);
  assert.ok(Math.abs(s.totalC - 4.15e-15) < 1e-21);
  assert.equal(s.groundCaps, 2);
  assert.equal(s.couplingCaps, 2);
  assert.deepEqual(s.coupledNets, [["A", "Y"]]);
  assert.equal(s.devices, 2);
  assert.deepEqual(s.subckts, ["inv"]);
  assert.equal(parseSpiceNumber("1.5meg"), 1.5e6);
  assert.equal(parseSpiceNumber("4e-15"), 4e-15);
});

test("pre- vs post-layout comparison: exact deltas and % degradation", () => {
  const c = comparePrePost({ tpd: 10e-12, gain: 40, power: { value: 1e-3, unit: "W" } }, { tpd: 12.5e-12, gain: 38, power: 1e-3 });
  const tpd = c.rows.find((r) => r.name === "tpd")!;
  assert.ok(Math.abs(tpd.delta - 2.5e-12) < 1e-24);
  assert.ok(Math.abs(tpd.pct - 25) < 1e-9);
  assert.equal(tpd.worse, true);
  const gain = c.rows.find((r) => r.name === "gain")!;
  assert.equal(gain.pct, -5);
  assert.equal(gain.worse, true, "lower gain is worse");
  assert.equal(c.rows.find((r) => r.name === "power")!.worse, false);
  assert.equal(c.worst, "tpd");
  assert.ok(Math.abs(c.worstPct - 25) < 1e-9);
  assert.match(c.summary, /2 of 3 measurements degrade/);

  // With the specs' directions and limits given, a read-out with neither is not judged, but one
  // that moves by more than half its value (a comparator output that no longer goes low) is named.
  const j = comparePrePost({ delay: 80e-12, outn_low: -0.034, vcm: 0.9 }, { delay: 84e-12, outn_low: 1.29, vcm: 0.91 }, { higherIsBetter: { delay: false }, limits: { delay: { max: 150e-12 } } });
  const low = j.rows.find((r) => r.name === "outn_low")!;
  assert.equal(low.unjudged, true);
  assert.equal(low.worse, false);
  assert.equal(j.worst, "delay");
  assert.match(j.summary, /outn_low, which has no limits, moved \+3894 %: check it, and give it limits to judge it\./);
  assert.ok(!/vcm/.test(j.summary), "a small move is not named");
  const fromZero = comparePrePost({ x: 0 }, { x: 1 }, { higherIsBetter: {}, limits: {} });
  assert.match(fromZero.summary, /No measurement degrades after layout \(1 compared\)\. x, which has no limits, moved from zero/);
});

// ---------- digital flow and tapeout precheck ----------

test("RTL synthesis maps operators onto standard cells", () => {
  const nl = synthesize(`module ops(input [3:0] a, input [3:0] b, input s, output [3:0] y, output eq, output lt, output [3:0] p, output n);
    assign y = s ? a + b : ~(a & b);
    assign eq = a == b;
    assign lt = a < b;
    assign p = a * b;
    assign n = ~(a[0] | b[0]);
  endmodule`);
  const types = new Set(nl.gates.map((g) => g.type));
  for (const t of ["MUX2", "NAND2", "XNOR2", "AND2", "HA", "FA", "NOR2"]) assert.ok(types.has(t), `uses ${t}`);
  assert.deepEqual(nl.ports.map((p) => p.name), ["a", "b", "s", "y", "eq", "lt", "p", "n"]);
  // every output bit is driven
  const driven = new Set(nl.gates.flatMap((g) => ["Y", "S", "CO", "Q"].map((p) => g.pins[p]).filter(Boolean)));
  for (const p of nl.ports.filter((p) => p.dir === "out")) for (const b of p.bits) assert.ok(driven.has(b), `${b} driven`);
  const seq = synthesize(`module c(input clk, input rst_n, output [3:0] q); reg [3:0] r; always @(posedge clk or negedge rst_n) if (!rst_n) r <= 4'd5; else r <= r + 4'd1; assign q = r; endmodule`);
  assert.equal(seq.gates.filter((g) => g.type === "DFFR").length, 2, "reset-to-0 bits");
  assert.equal(seq.gates.filter((g) => g.type === "DFFS").length, 2, "reset-to-1 bits (5 = 0101)");
});

for (const pdk of PDKS) {
  test(`[${pdk.id}] RTL -> GDS: placed, routed, DRC clean, connected, valid GDSII`, () => {
    const tt = SHUTTLE_TEMPLATES.find((t) => t.id === "tinytapeout")!;
    const r = runDigitalFlow(tt.exampleVerilog, pdk, { template: tt });
    assert.equal(r.module, "tt_um_accumulator");
    assert.ok(r.stats.cellCount > 20);
    assert.equal(r.stats.byType.DFFR, 8);
    assert.ok(r.stats.byType.FA >= 6);
    assert.deepEqual(r.drc.map((v) => v.message), []);
    assert.deepEqual(r.connectivity, { clean: true, opens: [], shorts: [] });
    assert.equal(validateGds(r.gds).ok, true);
    assert.ok(r.stats.criticalPathPs > 0 && Number.isFinite(r.stats.fmaxMHz));
    assert.ok(r.stats.power.totalUw > 0);
    assert.ok(r.stats.dieArea > r.stats.cellArea);
    // every Tiny Tapeout pin is on the layout
    for (const p of ["ui_in[0]", "ui_in[7]", "uo_out[3]", "uio_oe[7]", "clk", "rst_n", "ena"]) assert.ok(r.layout.pins.some((x) => x.name === p), p);
    const pc = runTapeoutPrecheck({ template: tt, layout: r.layout, gds: r.gds, drc: r.drc, lvs: r.connectivity, designPorts: r.netlist.ports.flatMap((p) => p.bits) });
    const status = Object.fromEntries(pc.items.map((i) => [i.id, i.status]));
    assert.equal(status.drc, "pass");
    assert.equal(status.lvs, "pass");
    assert.equal(status.pins, "pass");
    assert.equal(status.power, "pass");
    assert.equal(status.gds, "pass");
    assert.equal(status.name, "pass");
    const w = (r.layout.bbox.x2 - r.layout.bbox.x1) / 1000, h = (r.layout.bbox.y2 - r.layout.bbox.y1) / 1000;
    assert.equal(status.area, (w <= tt.dieWidth && h <= tt.dieHeight) || (h <= tt.dieWidth && w <= tt.dieHeight) ? "pass" : "fail");
    // Abstract standard cells are never ready for a shuttle, however clean they are.
    assert.ok(r.layout.abstract, "the flow marks its cells abstract");
    assert.equal(status.abstract, "fail");
    assert.equal(pc.pass, false);
  });
}

test("tapeout precheck fails on area, missing pins, missing power, DRC and broken GDS", () => {
  const pdk = PDKS[0];
  const caravel = SHUTTLE_TEMPLATES.find((t) => t.id === "caravel")!;
  const r = runDigitalFlow(caravel.exampleVerilog, pdk, { template: caravel });
  const ok = runTapeoutPrecheck({ template: caravel, layout: r.layout, gds: r.gds, lvs: r.connectivity, designPorts: r.netlist.ports.flatMap((p) => p.bits) });
  assert.equal(ok.pass, false, "abstract cells");
  assert.deepEqual(ok.items.filter((i) => i.status === "fail").map((i) => i.id), ["abstract"], ok.summary);
  // The same layout with real cells passes on the built-in checks, and says the foundry decks are still to run.
  const real = { ...r.layout, abstract: undefined };
  const builtIn = runTapeoutPrecheck({ template: caravel, layout: real, gds: r.gds, lvs: r.connectivity, designPorts: r.netlist.ports.flatMap((p) => p.bits) });
  assert.equal(builtIn.pass, true, builtIn.summary);
  assert.equal(builtIn.items.find((i) => i.id === "signoff")!.status, "warn");
  assert.match(builtIn.summary, /built-in checks.*foundry/);
  const decks = (clean: boolean) => [
    { check: "drc-magic" as const, status: "ran" as const, clean, summary: clean ? "clean" : "3 findings" },
    { check: "lvs-netgen" as const, status: "ran" as const, clean: true, summary: "match" },
  ];
  const signed = runTapeoutPrecheck({ template: caravel, layout: real, gds: r.gds, lvs: r.connectivity, designPorts: r.netlist.ports.flatMap((p) => p.bits), signoff: decks(true) });
  assert.equal(signed.items.find((i) => i.id === "signoff")!.status, "pass");
  assert.match(signed.summary, /foundry's decks included/);
  const dirty = runTapeoutPrecheck({ template: caravel, layout: real, gds: r.gds, lvs: r.connectivity, designPorts: r.netlist.ports.flatMap((p) => p.bits), signoff: decks(false) });
  assert.equal(dirty.pass, false);
  assert.match(dirty.items.find((i) => i.id === "signoff")!.detail, /drc-magic: not clean/);
  const drcOnly = runTapeoutPrecheck({ template: caravel, layout: real, gds: r.gds, lvs: r.connectivity, signoff: decks(true).slice(0, 1) });
  assert.match(drcOnly.items.find((i) => i.id === "signoff")!.detail, /no foundry LVS/);
  const tiny = { ...caravel, id: "tiny", dieWidth: 5, dieHeight: 5 };
  assert.equal(runTapeoutPrecheck({ template: tiny, layout: r.layout }).items.find((i) => i.id === "area")!.status, "fail");
  // a die of less area than the budget but longer than its side: fails, saying which and what to do
  const long = runTapeoutPrecheck({ template: { ...caravel, dieWidth: 1000, dieHeight: 1000 }, layout: { ...r.layout, bbox: { x1: 0, y1: 0, x2: 1_170_000, y2: 770_000 } } }).items.find((i) => i.id === "area")!;
  assert.equal(long.status, "fail");
  assert.match(long.detail, /^1170\.0 × 770\.0 µm does not fit in .*'s 1000 × 1000 µm\. Make the layout smaller \(a chip: spread its pads over all four sides/);
  const tt = SHUTTLE_TEMPLATES.find((t) => t.id === "tinytapeout")!;
  const wrongIface = runTapeoutPrecheck({ template: tt, layout: r.layout, gds: r.gds });
  assert.equal(wrongIface.items.find((i) => i.id === "pins")!.status, "fail", "counter4 lacks ui_in / uo_out");
  assert.equal(wrongIface.items.find((i) => i.id === "power")!.status, "fail", "rails are vccd1/vssd1, not VPWR/VGND");
  assert.equal(wrongIface.items.find((i) => i.id === "name")!.status, "warn");
  const drcBad = runTapeoutPrecheck({ template: caravel, layout: { ...r.layout, shapes: [...r.layout.shapes, { id: "x", layer: "MET1", x1: 0, y1: -9000, x2: 10, y2: -8000 }] } });
  assert.equal(drcBad.items.find((i) => i.id === "drc")!.status, "fail");
  const gdsBad = runTapeoutPrecheck({ template: caravel, layout: r.layout, gds: r.gds.slice(0, 100) });
  assert.equal(gdsBad.items.find((i) => i.id === "gds")!.status, "fail");
  // Analog layout (devices.length > 0) or requireLvs: true cannot skip LVS.
  const analog = generateLayoutFromCell(inverterCircuit(pdk), { pdk }, { ports: ["in", "out", "vdd", "0"] });
  const noLvsAnalog = runTapeoutPrecheck({ template: caravel, pdk, layout: analog });
  assert.equal(noLvsAnalog.pass, false);
  assert.equal(noLvsAnalog.items.find((i) => i.id === "lvs")!.status, "fail");
  assert.equal(runTapeoutPrecheck({ template: caravel, layout: r.layout, requireLvs: true }).items.find((i) => i.id === "lvs")!.status, "fail");
  // Unproven placeholder devices fail precheck with their names.
  // Every shipped device is signed off, so a copy of the package takes one back.
  const unprovenDev = pdk.devices.find((d) => d.id !== pdk.defaultDevices.nmos && d.id !== pdk.defaultDevices.pmos && pdk.layout?.devices?.[d.id])!;
  const unproven = { ...pdk, layout: { ...pdk.layout!, devices: { ...pdk.layout!.devices, [unprovenDev.id]: { ...pdk.layout!.devices![unprovenDev.id], signoff: false, signoffExcept: undefined, signoffNote: "Magic DRC flags it (a stand-in reason for this test). Draw it by hand." } } } };
  const withPlaceholder = { ...analog, devices: [...analog.devices, { ...analog.devices[0], id: "X9", device: unprovenDev.id }] };
  const devCheck = runTapeoutPrecheck({ template: caravel, pdk: unproven, layout: withPlaceholder, lvs: runLvs(inverterCircuit(pdk), analog, { pdk }) });
  assert.equal(devCheck.pass, false);
  const devItem = devCheck.items.find((i) => i.id === "devices")!;
  assert.equal(devItem.status, "fail");
  assert.ok(devItem.detail.includes(unprovenDev.label ?? unprovenDev.id), devItem.detail);
  assert.equal(SHUTTLE_TEMPLATES.length, 4);
});

// ---------- native tools bridge and PDK-agnostic core ----------

test("native tool detection never fails and falls back to built-in engines", () => {
  // Nothing on PATH and no bundled sign-off tools.
  const saved = process.env.LATCHWORKS_SIGNOFF_TOOLS;
  process.env.LATCHWORKS_SIGNOFF_TOOLS = "";
  const tools = detectPhysicalTools({ path: "", timeoutMs: 1000 });
  if (saved === undefined) delete process.env.LATCHWORKS_SIGNOFF_TOOLS;
  else process.env.LATCHWORKS_SIGNOFF_TOOLS = saved;
  assert.deepEqual(Object.keys(tools).sort(), [...PHYSICAL_TOOLS].sort());
  for (const t of Object.values(tools)) {
    assert.equal(t.available, false);
    assert.equal(t.path, null);
  }
  const plan = chooseEngines(tools, { preferNative: true });
  assert.deepEqual([plan.drc, plan.lvs, plan.pex, plan.synthesis, plan.placeRoute], ["builtin", "builtin", "builtin", "builtin", "builtin"]);
  const fake = { ...tools, netgen: { ...tools.netgen, available: true, path: "/opt/netgen", version: "1.5" } };
  assert.equal(chooseEngines(fake, { preferNative: true }).lvs, "netgen");
  assert.equal(chooseEngines(fake).lvs, "builtin", "built-in unless native is asked for");
});

test("layout, GDS, PEX and tool bridge stay PDK-agnostic", () => {
  for (const f of ["gds.ts", "layout.ts", "layout-pcell.ts", "layout-mos.ts", "layout-passives.ts", "layout-foundry-place.ts", "layout-via-stack.ts", "layout-generate.ts", "layout-supply-pins.ts", "layout-instance.ts", "layout-route.ts", "pex.ts", "physical-tools.ts", "tapeout.ts", "ir-drop.ts", "oasis.ts"]) {
    const src = readFileSync(new URL(`../core/${f}`, import.meta.url), "utf8").toLowerCase();
    for (const id of PDKS.map((p) => p.id.toLowerCase())) assert.ok(!src.includes(id), `${f} mentions ${id}`);
    for (const word of ["sky130", "gf180", "sg13", "nfet_", "pfet_"]) assert.ok(!src.includes(word), `${f} mentions ${word}`);
  }
});

// ---------- latch-up: tap distance ----------

/** One wide transistor: `nf` fingers of 2 µm each. */
function wideCircuit(pdk: Pdk, kind: "nmos" | "pmos", nf: number): Circuit {
  const d = byKind(pdk, kind);
  const fk = fingerKey(d);
  const bulk = kind === "pmos" ? "vdd" : "0";
  return {
    format: "latchworks.circuit/0",
    name: "wide",
    ground: "0",
    instances: [mos("M1", d, "out", "in", bulk, bulk, { w: 2 * nf, ...(fk ? { [fk]: nf } : {}) })],
    analyses: [],
  };
}

test("every PDK package gives the latch-up tap distance for well and substrate ties", () => {
  for (const pdk of PDKS) {
    const rules = deriveRules(pdk);
    for (const tie of ["well", "substrate"] as const) {
      const r = tapDistanceFor(rules, tie);
      assert.ok(r && r.value >= 10_000 && r.value <= 30_000, `${pdk.id}: a ${tie} tap distance`);
      assert.match(r!.note, /\(([A-Z]+\.[0-9a-z.]+|DF\.1[34]_LV)\)$/, `${pdk.id}: the rule names the foundry rule`);
    }
  }
  // A device with its own rule (GF180MCU's 5 V / 6 V devices) gets it; the others get the general one.
  const gf = deriveRules(loadPdk("gf180mcu"));
  assert.equal(tapDistanceFor(gf, "well", "pfet_06v0")?.value, 15_000);
  assert.equal(tapDistanceFor(gf, "well", "pfet_03v3")?.value, 20_000);
});

test("the built-in DRC flags transistor diffusion out of a tie's reach, with a fix", () => {
  for (const pdk of PDKS) {
    for (const kind of ["pmos", "nmos"] as const) {
      const layout = generateLayoutFromCell(wideCircuit(pdk, kind, 40), { pdk });
      assert.deepEqual(runDrc(layout).map((v) => v.message), [], `${pdk.id} ${kind}: the generated 40-finger device is clean`);
      // Remove every tie but the one at the far right end: the left end is now out of reach.
      const ties = layout.shapes.filter((s) => s.layer === "DIFF" && s.role === "tap");
      const end = ties.reduce((a, b) => (b.x2 - b.x1 < a.x2 - a.x1 ? b : a));
      const cut = layout.shapes.filter((s) => s.layer === "DIFF" && s.role === "tap" && s !== end);
      const without = withShapes(layout, layout.shapes.filter((s) => !cut.includes(s) && !(s.layer === "CONT" && cut.some((t) => s.x1 >= t.x1 && s.x2 <= t.x2 && s.y1 >= t.y1 && s.y2 <= t.y2))));
      const v = runDrc(without).filter((x) => x.rule === "tap-distance");
      assert.equal(v.length, 1, `${pdk.id} ${kind}: one finding for the strip`);
      const rule = tapDistanceFor(layout.rules, kind === "pmos" ? "well" : "substrate")!;
      assert.ok(v[0].value > rule.value && v[0].required === rule.value);
      assert.ok(v[0].message.startsWith(rule.note) && /reaches .* µm from the nearest (N-well|substrate) tap/.test(v[0].message), v[0].message);
      assert.match(v[0].fix, /^Add a (N-well|substrate) tap within .* µm of this diffusion/);
      assert.ok(v[0].bbox.x1 < end.x1, "the finding marks the far end");
      // No tie at all: said plainly.
      const none = withShapes(layout, without.shapes.filter((s) => s !== end));
      assert.match(runDrc(none).find((x) => x.rule === "tap-distance")!.message, /has no (N-well|substrate) tap/);
    }
  }
});

test("a wide device gets a row of ties along it, joined to its bulk; a short one keeps its single tie", () => {
  for (const pdk of PDKS) {
    for (const kind of ["pmos", "nmos"] as const) {
      const wide = generateLayoutFromCell(wideCircuit(pdk, kind, 40), { pdk });
      const ties = wide.shapes.filter((s) => s.layer === "DIFF" && s.role === "tap");
      const channel = bboxOf(wide.shapes.filter((s) => s.layer === "DIFF" && (s.role === "channel" || s.role === "sd")));
      const row = ties.find((t) => t.x1 <= channel.x1 && t.x2 >= channel.x2);
      assert.ok(row, `${pdk.id} ${kind}: a tie row spans the whole strip`);
      assert.ok(row!.y2 < channel.y1, "under the transistor");
      assert.equal(row!.net, kind === "pmos" ? "vdd" : "0", "on the bulk net");
      const cuts = wide.shapes.filter((s) => s.layer === "CONT" && s.x1 >= row!.x1 && s.x2 <= row!.x2 && s.y1 >= row!.y1 && s.y2 <= row!.y2);
      assert.ok(cuts.length > 20, "contacted along its length");
      if (kind === "pmos") {
        const well = wide.shapes.find((s) => s.layer === "NWELL")!;
        assert.ok(row!.x1 >= well.x1 && row!.x2 <= well.x2 && row!.y1 >= well.y1, "the N-well holds the row");
      }
      // Built-in LVS sees one device with its bulk joined.
      assert.ok(runLvs(wideCircuit(pdk, kind, 40), wide, { pdk }).clean, `${pdk.id} ${kind}: LVS clean`);
      const short = generateLayoutFromCell(wideCircuit(pdk, kind, 2), { pdk });
      assert.equal(short.shapes.filter((s) => s.layer === "DIFF" && s.role === "tap").length, 1, `${pdk.id} ${kind}: two fingers need one tie`);
    }
  }
});

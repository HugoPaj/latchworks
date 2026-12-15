// Physical design blind spots: tied-off dummy fingers and source/drain sharing in a MOS strip,
// rule-driven and double guard rings, dummy resistors like their neighbours, the bulk of a MOS left
// unconnected, the metal-3 channel from the rules; the built-in DRC's foundry-pin exemption,
// notches inside one piece of metal, corner-to-corner spacing, spacing between layers, spacing to
// wide wires and the process antenna; extraction of vias under a MIM capacitor, the body under a
// passive, bent gates, and transistors in parallel; dummies in the foundry LVS job; dummy fill
// inside the density limits per window. No simulator or sign-off tool needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractLayout,
  generateLayoutFromCell,
  runDrc,
  runLvs,
  type LayoutCell,
  type LayoutRect,
} from "../core/layout.ts";
import { channelGeometry } from "../core/layout-generate.ts";
import { mosSpec, mosStrip } from "../core/layout-mos.ts";
import { deriveRules, LAYER, type DrcRules } from "../core/layout-types.ts";
import { addFill } from "../core/fill.ts";
import { densityReport } from "../core/density.ts";
import { buildSignoffJob } from "../core/signoff.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { findDevice, type Pdk } from "../core/pdk.ts";
import { circuitOf, mos, ota, passives, twoTerminal } from "./layout-fixtures.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));
const pdkOf = (id: string) => PDKS.find((p) => p.id === id)!;

const drcOf = (l: LayoutCell) => runDrc(l).map((v) => `${v.rule} ${v.layer}: ${v.message}`);

/** A bare layout cell holding these shapes, with the package's rules. */
function cellOf(pdk: Pdk, shapes: LayoutRect[], labels: LayoutCell["labels"] = []): LayoutCell {
  const rules = deriveRules(pdk);
  return { name: "t", pdk: pdk.id, lambda: rules.lambda, shapes, labels, pins: [], devices: [], terminals: [], ports: [], bbox: { x1: -1e6, y1: -1e6, x2: 1e6, y2: 1e6 }, rules, notes: [] };
}

let sid = 0;
const R = (layer: LayoutRect["layer"], x1: number, y1: number, x2: number, y2: number, extra: Partial<LayoutRect> = {}): LayoutRect => ({ id: `t${++sid}`, layer, x1, y1, x2, y2, ...extra });

// ---------- MOS strips ----------

for (const pdk of PDKS) {
  test(`[${pdk.id}] a series stack shares its middle diffusion: the strip looks one finger ahead`, () => {
    const rules = deriveRules(pdk);
    const a = mos(pdk, "M1", "nmos", { d: "out", g: "a", s: "n1", b: "0" });
    const b = mos(pdk, "M2", "nmos", { d: "n1", g: "b", s: "0", b: "0" });
    const specs = [a, b].map((i) => mosSpec(pdk, i, findDevice(pdk, i.device), rules));
    const u = mosStrip(rules, specs, [0, 1], { dummies: false, guard: false });
    const channels = u.shapes.filter((s) => s.layer === "DIFF" && s.role !== "tap" && s.role !== "guard");
    assert.equal(channels.length, 1, "one diffusion island: M1's source is M2's drain");
    const c = circuitOf(pdk, "stack", [a, b], ["out", "a", "b", "0"]);
    const l = generateLayoutFromCell(c, { pdk }, {});
    assert.deepEqual(drcOf(l), []);
    assert.equal(runLvs(c, l, { pdk }).verdict, "clean");
  });

  test(`[${pdk.id}] a many-fingered source is strapped on metal 2 with a via at every finger; one finger leaves metal 2 free`, () => {
    const rules = deriveRules(pdk);
    const strap = (nf: number) => {
      const m = mos(pdk, "M1", "nmos", { d: "out", g: "in", s: "0", b: "0" }, 2 * nf, undefined, nf);
      const u = mosStrip(rules, [mosSpec(pdk, m, findDevice(pdk, m.device), rules)], Array(nf).fill(0), { dummies: false, guard: false });
      const rail = u.shapes.filter((s) => s.layer === "MET2" && s.role === "rail" && s.net === "0");
      // The source rail's row (the tie's own riser stands above the diffusion).
      const riser = u.shapes.find((s) => s.layer === "VIA1" && s.net === "0" && s.x1 < 0)!;
      const vias = u.shapes.filter((s) => s.layer === "VIA1" && s.net === "0" && s.y1 === riser.y1);
      return { rail, vias };
    };
    // Eight fingers: five source regions, each with its via onto the strap, plus the riser's own.
    const eight = strap(8);
    assert.equal(eight.rail.length, 1);
    assert.equal(eight.vias.length, 5 + 1);
    for (const v of eight.vias) assert.ok(v.x1 >= eight.rail[0].x1 && v.x2 <= eight.rail[0].x2 && v.y1 >= eight.rail[0].y1 && v.y2 <= eight.rail[0].y2, "each via under the strap");
    const one = strap(1);
    assert.equal(one.rail.length, 0);
    assert.equal(one.vias.length, 1, "the riser's via only");
    const c = circuitOf(pdk, "wide", [mos(pdk, "M1", "nmos", { d: "out", g: "in", s: "0", b: "0" }, 16, undefined, 8)], ["out", "in", "0"]);
    const l = generateLayoutFromCell(c, { pdk }, {});
    assert.deepEqual(drcOf(l), []);
    assert.equal(runLvs(c, l, { pdk }).verdict, "clean");
  });

  test(`[${pdk.id}] dummy fingers are real transistors tied off on the bulk, and LVS leaves them out`, () => {
    const c = ota(pdk);
    const l = generateLayoutFromCell(c, { pdk }, { addDummies: true });
    assert.deepEqual(drcOf(l), []);
    const ex = extractLayout(l, pdk);
    const dummies = ex.devices.filter((d) => d.dummy);
    assert.ok(dummies.length > 0, "dummies extract as transistors");
    for (const d of dummies) assert.ok(d.terms.gate === d.terms.source && d.terms.source === d.terms.drain && d.terms.drain === d.terms.bulk, `${d.id}: ${JSON.stringify(d.terms)}`);
    const lvs = runLvs(c, l, { pdk });
    assert.equal(lvs.verdict, "clean", lvs.summary);
    assert.ok(lvs.dummies.layout > 0 && /dummy fingers/.test(lvs.summary), lvs.summary);
    // A dummy whose gate lost its tie is no longer shorted: LVS sees an extra device.
    const dummyPoly = l.shapes.filter((s) => s.role === "dummy" && s.layer === "POLY");
    const cut = l.shapes.find((s) => s.layer === "CONT" && dummyPoly.some((p) => s.x1 >= p.x1 && s.x2 <= p.x2 && s.y1 >= p.y1 && s.y2 <= p.y2))!;
    assert.ok(cut, "the dummy gate has a contact");
    const broken = runLvs(c, { ...l, shapes: l.shapes.filter((s) => s !== cut) }, { pdk });
    assert.notEqual(broken.verdict, "clean");
    // The foundry LVS job adds the layout's dummies to the schematic it compares.
    const lvsCheck = pdk.layout?.signoff?.netgen ? "lvs-netgen" : "lvs-klayout";
    const job = buildSignoffJob(lvsCheck, { pdk, layout: l, circuit: c });
    assert.ok((job.dummyDevices ?? 0) > 0, "the job knows the dummies");
    assert.ok(job.files.some((f) => (f.text ?? "").includes("LWDUMMY")), "the schematic netlist holds them");
  });

  test(`[${pdk.id}] guard rings come from the rules; a double ring adds the opposite well ring on the right net`, () => {
    const c = ota(pdk);
    const single = generateLayoutFromCell(c, { pdk }, { guardRings: true });
    const double = generateLayoutFromCell(c, { pdk }, { guardRings: "double", addDummies: true });
    for (const l of [single, double]) {
      assert.deepEqual(drcOf(l), []);
      assert.equal(runLvs(c, l, { pdk }).verdict, "clean");
    }
    const rules = single.rules;
    for (const g of single.shapes.filter((s) => s.role === "guard" && s.layer === "DIFF")) assert.ok(Math.min(g.x2 - g.x1, g.y2 - g.y1) >= (rules.minWidth.DIFF ?? 0), "the ring is at least the diffusion's minimum width");
    const guardNets = (l: LayoutCell) => new Set(l.shapes.filter((s) => s.role === "guard" && s.layer === "DIFF").map((s) => s.net));
    assert.ok(guardNets(double).size > guardNets(single).size || double.shapes.filter((s) => s.role === "guard").length > single.shapes.filter((s) => s.role === "guard").length, "the double ring adds rings");
    // NMOS get an N-well ring on the supply around their substrate ring.
    assert.ok(double.shapes.some((s) => s.role === "guard" && s.layer === "NWELL" && s.net === "vdd") || double.shapes.some((s) => s.role === "guard" && s.layer === "DIFF" && s.net === "vdd"), "an outer ring on the supply");
  });

  test(`[${pdk.id}] a PMOS with its bulk left open sits in a well on its source, and the layout says so`, () => {
    const p = mos(pdk, "MP", "pmos", { d: "o", g: "i", s: "vdd", b: "" });
    const spec = mosSpec(pdk, p, findDevice(pdk, p.device), deriveRules(pdk));
    assert.equal(spec.b, "vdd");
    assert.equal(spec.bulkDefaulted, true);
    const n = mos(pdk, "MN", "nmos", { d: "o", g: "i", s: "x", b: "" });
    assert.equal(mosSpec(pdk, n, findDevice(pdk, n.device), deriveRules(pdk), "gnd").b, "gnd", "an NMOS body is the circuit's ground");
    const l = generateLayoutFromCell(circuitOf(pdk, "p", [p], ["o", "i", "vdd"]), { pdk }, {});
    assert.ok(l.notes.some((s) => /MP: its bulk pin is not connected/.test(s)), l.notes.join(" | "));
  });

  test(`[${pdk.id}] the metal-3 channel's tracks come from the rules`, () => {
    const rules = deriveRules(pdk);
    const g = channelGeometry(rules);
    assert.ok(g.trackW >= (rules.minWidth.MET3 ?? 0), "a track is at least metal 3's width");
    assert.ok(g.pitch - g.trackW >= (rules.minSpacing.MET3 ?? 0), "tracks are spaced at least metal 3's spacing");
    assert.equal(g.trackW % (rules.grid ?? 5), 0);
  });

  test(`[${pdk.id}] dummy resistors match their neighbours`, () => {
    const { res } = passives(pdk);
    const p = res.params;
    const c = circuitOf(pdk, "rr", [twoTerminal(res, "R1", "a", "b", "0", p.w.default, p.l.default), twoTerminal(res, "R2", "c", "b", "0", p.w.default, p.l.default)], ["a", "b", "c", "0"]);
    const l = generateLayoutFromCell(c, { pdk }, { layoutConstraints: [{ id: "G1", kind: "matched-group", devices: ["R1", "R2"], pattern: "common-centroid-1d", dummies: true }] });
    assert.deepEqual(drcOf(l), []);
    assert.equal(runLvs(c, l, { pdk }).verdict, "clean");
    const realPoly = l.shapes.filter((s) => s.layer === "POLY" && s.device === "R1");
    const dummyPoly = l.shapes.filter((s) => s.layer === "POLY" && s.role === "dummy");
    assert.ok(dummyPoly.length >= 2, "a dummy on each side");
    const widths = (ss: LayoutRect[]) => new Set(ss.map((s) => Math.min(s.x2 - s.x1, s.y2 - s.y1)));
    for (const w of widths(dummyPoly)) assert.ok(widths(realPoly).has(w), `dummy poly ${w} nm wide like the resistor's`);
    for (const d of dummyPoly) assert.equal(d.net, undefined, "a dummy carries no net");
  });
}

test("a matched group keeps its centroid: the look-ahead stays out of modgen strips", () => {
  const pdk = pdkOf("sky130");
  const c = circuitOf(pdk, "mirror", [mos(pdk, "MA", "nmos", { d: "a", g: "a", s: "0", b: "0" }, 1, undefined, 1), mos(pdk, "MB", "nmos", { d: "b", g: "a", s: "0", b: "0" }, 2, undefined, 2)]);
  const l = generateLayoutFromCell(c, { pdk }, { layoutConstraints: [{ id: "MG1", kind: "matched-group", devices: ["MA", "MB"], pattern: "common-centroid-1d" }] });
  const gx = (id: string) => l.shapes.filter((s) => s.layer === "POLY" && s.role === "gate" && s.device === id).map((s) => (s.x1 + s.x2) / 2);
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  assert.equal(mean(gx("MA")), mean(gx("MB")));
});

// ---------- DRC ----------

test("DRC: a pin is exempt only as a foundry cell's metal under its keep-out", () => {
  const pdk = pdkOf("sky130");
  const w = deriveRules(pdk).minWidth.MET2!;
  const s = deriveRules(pdk).minSpacing.MET2!;
  const keep = R("MET2", 0, 0, 5000, 5000, { id: "PAD/ko", role: "keepout" });
  const foundryPin = R("MET2", 1000, 1000, 1000 + w / 2, 3000, { id: "PAD/a", role: "pin", net: "a" });
  const loosePin = R("MET2", 20000, 0, 20000 + w / 2, 2000, { id: "X/b", role: "pin", net: "b" });
  const near = R("MET2", 5000 + 10, 1000, 5000 + 10 + w, 3000, { net: "c" });
  const v = runDrc(cellOf(pdk, [keep, foundryPin, loosePin, near]));
  assert.ok(!v.some((x) => x.shapes.includes("PAD/a") && x.rule === "width"), "the foundry's own metal is not checked for width");
  assert.ok(v.some((x) => x.shapes.includes("X/b") && x.rule === "width"), "a pin outside any keep-out is checked like any shape");
  // our metal right beside the keep-out, closer than the spacing to the foundry pin's edge? it is 4 µm away: clean
  assert.ok(!v.some((x) => x.shapes.includes("PAD/a") && x.rule === "spacing"));
  const tooClose = R("MET2", 1000 + w / 2 + s / 2, 1000, 1000 + w / 2 + s / 2 + w, 3000, { net: "c" });
  const v2 = runDrc(cellOf(pdk, [keep, foundryPin, { ...tooClose, x1: 5000 - 1, x2: 5000 + w }]));
  assert.ok(v2.some((x) => x.rule === "keepout"), "inside the keep-out: the keep-out check reports it");
});

test("DRC: width is the merged metal's: a short stub on a wide rail is part of it, a narrow wire alone is not", () => {
  const pdk = pdkOf("gf180mcu");
  const min = deriveRules(pdk).minWidth.MET1!;
  // a standard cell's pin stub (0.34 x 0.175 µm, as in a foundry LEF), shorter than the rule, standing on the 600 nm rail it abuts
  const rail = R("MET1", 0, -300, 5000, 300, { net: "VSS" });
  const stub = R("MET1", 1000, 300, 1340, 475, { net: "VSS" });
  assert.deepEqual(runDrc(cellOf(pdk, [rail, stub])).filter((v) => v.rule === "width").map((v) => v.message), []);
  // the same stub alone, and a narrow wire running off the rail, are too narrow
  assert.ok(runDrc(cellOf(pdk, [stub])).some((v) => v.rule === "width" && v.shapes.includes(stub.id)));
  const wire = R("MET1", 2000, 300, 2000 + min - 40, 3000, { net: "VSS" });
  assert.ok(runDrc(cellOf(pdk, [rail, wire])).some((v) => v.rule === "width" && v.shapes.includes(wire.id)), "a long narrow wire off a rail");
});

test("DRC: a notch inside one piece of metal and same-net shapes corner to corner are flagged", () => {
  const pdk = pdkOf("sky130");
  const rules = deriveRules(pdk);
  const sp = rules.minSpacing.MET3!;
  const gap = sp - 40;
  // A U: two prongs on one base, closer than the spacing.
  const base = R("MET3", 0, 0, 10000, 1000, { net: "q" });
  const p1 = R("MET3", 0, 1000, 1000, 5000, { net: "q" });
  const p2 = R("MET3", 1000 + gap, 1000, 3000, 5000, { net: "q" });
  const v = runDrc(cellOf(pdk, [base, p1, p2]));
  assert.ok(v.some((x) => x.rule === "notch" && x.shapes.includes(p1.id) && x.shapes.includes(p2.id)), v.map((x) => x.message).join(" | "));
  // The same U with the slit filled is clean.
  assert.deepEqual(runDrc(cellOf(pdk, [base, p1, p2, R("MET3", 500, 1000, 1500 + gap, 5000, { net: "q" })])).map((x) => x.message), []);
  // Two pieces of one net touching corner to corner diagonally: spacing, measured as the diagonal.
  const c1 = R("MET3", 20000, 20000, 21000, 21000, { net: "z" });
  const c2 = R("MET3", 21000 + 50, 21000 + 50, 22000, 22000, { net: "z" });
  const d = runDrc(cellOf(pdk, [c1, c2])).find((x) => x.shapes.includes(c1.id) && x.shapes.includes(c2.id));
  assert.ok(d && d.rule === "spacing", "corner to corner");
  assert.equal(d!.value, Math.round(Math.hypot(50, 50)));
});

for (const pdk of PDKS) {
  test(`[${pdk.id}] DRC: spacing between layers and to wide wires, from the package's rules`, () => {
    const rules = deriveRules(pdk);
    assert.ok(rules.layerSpacing?.length && rules.wideSpacing?.length && rules.antenna?.length, "the package declares them");
    const ps = rules.layerSpacing!.find((r) => r.a === "POLY" && r.b === "DIFF" && !r.aOn)!;
    const diff = R("DIFF", 0, 0, 2000, 2000);
    const poly = R("POLY", 2000 + ps.value - 10, 0, 2000 + ps.value - 10 + 500, 600);
    const v = runDrc(cellOf(pdk, [diff, poly]));
    assert.ok(v.some((x) => x.rule === "layer-spacing" && x.message.startsWith(ps.note)), v.map((x) => x.message).join(" | "));
    assert.ok(!runDrc(cellOf(pdk, [diff, { ...poly, x1: 2000 + ps.value, x2: 2000 + ps.value + 500 }])).some((x) => x.rule === "layer-spacing"), "at the rule: clean");
    // N-well to N+ diffusion outside it
    const nw = rules.layerSpacing!.find((r) => r.a === "NWELL" && r.bType === "n");
    if (nw) {
      const well = R("NWELL", 10000, 0, 14000, 4000);
      const nd = R("DIFF", 14000 + nw.value - 20, 0, 14000 + nw.value - 20 + 1000, 1000);
      assert.ok(runDrc(cellOf(pdk, [well, nd])).some((x) => x.rule === "layer-spacing" && x.message.startsWith(nw.note)));
    }
    // A rule on a shape over another (a MIM capacitor's bottom plate: SKY130's capm.11, GF180MCU's
    // MIMTM.1): unrelated metal nearer than the rule is flagged, at the rule it is not.
    for (const on of rules.layerSpacing!.filter((r) => r.aOn && LAYER[r.b].kind === "metal")) {
      const a = R(on.a, 20000, 20000, 30000, 30000, { net: "p" });
      const under = R(on.aOn!, 20000, 20000, 30000, 30000, { net: "p" });
      const b = R(on.b, 30000 + on.value - 20, 20000, 30000 + on.value - 20 + 1000, 30000, { net: "q" });
      const ov = runDrc(cellOf(pdk, [a, under, b]));
      assert.ok(ov.some((x) => x.rule === "layer-spacing" && x.message.startsWith(on.note)), `${on.note}: ${ov.map((x) => x.message).join(" | ")}`);
      const far = { ...b, x1: 30000 + on.value, x2: 30000 + on.value + 1000 };
      assert.ok(!runDrc(cellOf(pdk, [a, under, far])).some((x) => x.rule === "layer-spacing" && x.message.startsWith(on.note)), `${on.note}: at the rule, clean`);
    }
    // Each rule: a wire wider than its threshold both ways needs its spacing (where the two run side
    // by side longer than the rule's run length, when it has one); one under it (and the piece
    // beside it, kept under every threshold) keeps the normal spacing.
    for (const wide of rules.wideSpacing!) {
      const run = wide.runLength ? wide.runLength + 200 : Math.min(1000, wide.width);
      const big = R(wide.layer, 0, 10000, wide.width + 1000, 10000 + Math.max(wide.width + 1000, run + 200));
      const w = Math.min(1000, wide.width);
      const small = R(wide.layer, wide.width + 1000 + wide.value - 20, 10000, wide.width + 1000 + wide.value - 20 + w, 10000 + run);
      const wv = runDrc(cellOf(pdk, [big, small]));
      assert.ok(wv.some((x) => x.rule === "wide-spacing" && x.message.startsWith(wide.note)), `${wide.note}: ${wv.map((x) => x.message).join(" | ")}`);
      if (wide.runLength) {
        const short = runDrc(cellOf(pdk, [big, { ...small, y2: small.y1 + wide.runLength }]));
        assert.ok(!short.some((x) => x.rule === "wide-spacing" && x.message.startsWith(wide.note)), `${wide.note}: a run of ${wide.runLength} nm or less keeps the normal spacing`);
      }
      const narrow = { ...big, x2: big.x1 + wide.width - 100 };
      const near = runDrc(cellOf(pdk, [narrow, { ...small, x1: narrow.x2 + wide.value - 20, x2: narrow.x2 + wide.value - 20 + w }]));
      assert.ok(!near.some((x) => x.rule === "wide-spacing" && x.message.startsWith(wide.note)), `${wide.note}: a narrow wire keeps the normal spacing`);
    }
  });

  test(`[${pdk.id}] DRC: a long wire on a gate-only net is a process antenna; on a net with a drain it is not`, () => {
    const l = generateLayoutFromCell(ota(pdk), { pdk }, {});
    assert.ok(!runDrc(l).some((v) => v.rule === "antenna"), "the generated layout has no antenna");
    const rules = l.rules;
    const at = (net: string) => l.shapes.find((s) => s.layer === "MET1" && s.net === net)!;
    const long = (net: string, um: number) => {
      const g = at(net);
      return { ...l, shapes: [...l.shapes, R("MET1", g.x1, g.y1, g.x1 + um * 1000, g.y1 + rules.minWidth.MET1!, { net })] };
    };
    const gateOnly = runDrc(long("inp", 3000)).filter((v) => v.rule === "antenna");
    assert.ok(gateOnly.length >= 1 && /net inp/.test(gateOnly[0].message), gateOnly.map((v) => v.message).join(" | "));
    assert.ok(gateOnly[0].value > gateOnly[0].required);
    assert.ok(!runDrc(long("out", 3000)).some((v) => v.rule === "antenna"), "the output net reaches a drain: protected");
  });
}

test("DRC: the antenna sidewall ratio uses the outline length times the thickness", () => {
  const pdk = pdkOf("sky130");
  const rules: DrcRules = { ...deriveRules(pdk), antenna: [{ layer: "MET2", ratio: 10, mode: "sidewall", thickness: 1000, note: "test" }] };
  // A 1 × 1 µm gate (poly over diffusion), its poly reaching a contact, metal 1 and a via up to a 100 × 1 µm metal 2.
  const sh = [
    R("DIFF", 0, 0, 1000, 1000),
    R("POLY", 0, -500, 1000, 3000),
    R("CONT", 300, 2300, 500, 2500),
    R("MET1", 200, 2200, 600, 2600),
    R("VIA1", 300, 2300, 500, 2500),
    R("MET2", 200, 2200, 100200, 3200),
  ];
  const v = runDrc(cellOf(pdk, sh), rules).filter((x) => x.rule === "antenna");
  assert.equal(v.length, 1);
  // outline 2 × (100 + 1) µm × 1 µm thick over 1 µm² of gate
  assert.equal(v[0].value, 202);
});

// ---------- extraction ----------

test("extraction: a via under a MIM capacitor joins its metals; only the MIM's own via lands on the top plate", () => {
  for (const pdk of PDKS) {
    const { cap } = passives(pdk);
    const mim = cap && pdk.layout?.devices?.[cap.id]?.mim;
    if (!mim) continue;
    const plate = R("MIM", 0, 0, 10000, 10000, { device: "C1" });
    const lower = [R("MET1", 1000, 1000, 2000, 2000, { net: "a" }), R("VIA1", 1300, 1300, 1300 + (pdk.layout?.rules.cut?.VIA1 ?? 200), 1300 + (pdk.layout?.rules.cut?.VIA1 ?? 200)), R("MET2", 1000, 1000, 2000, 2000)];
    const ex = extractLayout(cellOf(pdk, [plate, ...lower], [{ text: "a", layer: "MET1", x: 1500, y: 1500 }, { text: "b", layer: "MET2", x: 1500, y: 1500 }]), pdk);
    assert.ok(ex.shorts.some((s) => s.labels.includes("a") && s.labels.includes("b")), `${pdk.id}: VIA1 under the MIM joins metal 1 and metal 2`);
  }
});

test("extraction: a resistor or bipolar in an N-well has the well as its body", () => {
  const pdk = pdkOf("sky130");
  const { res } = passives(pdk);
  const c = circuitOf(pdk, "r", [twoTerminal(res, "R1", "a", "b", "0", res.params.w.default, res.params.l.default)], ["a", "b", "0"]);
  const l = generateLayoutFromCell(c, { pdk }, {});
  const body = l.shapes.find((s) => s.layer === "POLY" && s.device === "R1")!;
  assert.notEqual(extractLayout(l, pdk).devices.find((d) => d.kind === "resistor")!.terms.substrate, "nw", "on the substrate");
  const well = R("NWELL", body.x1 - 2000, body.y1 - 2000, body.x2 + 2000, body.y2 + 2000);
  const ex = extractLayout({ ...l, shapes: [...l.shapes, well], labels: [...l.labels, { text: "nw", layer: "NWELL", x: well.x1 + 100, y: well.y1 + 100 }] }, pdk);
  assert.equal(ex.devices.find((d) => d.kind === "resistor")!.terms.substrate, "nw");
});

test("extraction: an L-shaped gate splits its diffusion and is one transistor of the bent width", () => {
  const pdk = pdkOf("sky130");
  const L = 150;
  const shapes = [
    R("DIFF", 0, 0, 2000, 2000),
    R("NIMP", -500, -500, 2500, 2500),
    // the vertical arm from inside the diffusion out past its top, the horizontal arm out past its left
    R("POLY", 800, 800, 800 + L, 2400),
    R("POLY", -400, 800, 800 + L, 800 + L),
  ];
  const ex = extractLayout(cellOf(pdk, shapes), pdk);
  const t = ex.devices.filter((d) => d.kind === "nmos");
  assert.equal(t.length, 1, JSON.stringify(ex.devices));
  assert.equal(t[0].l, L / 1000);
  assert.ok(Math.abs(t[0].w - 2) < 0.01, `W ${t[0].w}`);
  assert.notEqual(t[0].terms.source, t[0].terms.drain, "the gate separates its source from its drain");
  // a straight gate still extracts as before
  const straight = extractLayout(cellOf(pdk, [R("DIFF", 0, 0, 2000, 1000), R("NIMP", -500, -500, 2500, 1500), R("POLY", 900, -300, 900 + L, 1300)]), pdk).devices;
  assert.equal(straight.length, 1);
  assert.equal(straight[0].w, 1);
});

test("LVS: transistors in parallel match one transistor of their summed width and fingers", () => {
  for (const pdk of PDKS) {
    const c = circuitOf(pdk, "par", [mos(pdk, "M1", "nmos", { d: "o", g: "i", s: "0", b: "0" }, 2, undefined, 1), mos(pdk, "M2", "nmos", { d: "o", g: "i", s: "0", b: "0" }, 2, undefined, 1)], ["o", "i", "0"]);
    const l = generateLayoutFromCell(c, { pdk }, {});
    assert.equal(runLvs(c, l, { pdk }).verdict, "clean");
    // The same layout read back without device tags (an imported GDS): one device of two fingers.
    const untagged = { ...l, shapes: l.shapes.map(({ device: _d, ...s }) => s), devices: [] };
    const ex = extractLayout(untagged, pdk);
    assert.equal(ex.devices.filter((d) => d.kind === "nmos").length, 1, `${pdk.id}: merged into one`);
    const lvs = runLvs(c, untagged, { pdk });
    assert.equal(lvs.verdict, "clean", `${pdk.id}: ${lvs.summary}`);
    assert.deepEqual(lvs.matchedDevices.map((m) => m.schematic).sort(), ["M1", "M2"]);
  }
});

// ---------- fill ----------

test("fill keeps every window inside close density limits", () => {
  const ihp = pdkOf("ihp-sg13g2");
  const density = { ...ihp.layout!.density!, MET2: { ...ihp.layout!.density!.MET2!, min: 0.35, max: 0.38 } };
  const pdk: Pdk = { ...ihp, layout: { ...ihp.layout!, density } };
  const core = generateLayoutFromCell(ota(pdk), { pdk }, {});
  const area = { x1: core.bbox.x1 - 150000, y1: core.bbox.y1 - 150000, x2: core.bbox.x2 + 150000, y2: core.bbox.y2 + 150000 };
  const r = addFill(core, pdk, { layers: ["MET2"], area });
  const m2 = densityReport(r.layout, pdk).layers.find((x) => x.layer === "MET2")!;
  assert.ok(m2.global >= 0.35 && m2.global <= 0.38, `MET2 at ${m2.global}`);
  assert.ok(m2.high <= 0.38 + 1e-9, `no window over the maximum (${m2.high})`);
});

// ---------- pins on their metal ----------

test("a pin must lie on its layer's metal, in the cell and in every cell it places", async () => {
  const { placeSubcell } = await import("../core/layout-hierarchy.ts");
  const pdk = pdkOf("ihp-sg13g2");
  // A 0.39 µm wire with a 0.4 µm pin on it: 5 nm of pin on each side has no metal under it.
  const wire = R("MET2", 0, 0, 390, 4000, { net: "a" });
  const child: LayoutCell = { ...cellOf(pdk, [wire]), name: "blk", bbox: { x1: 0, y1: 0, x2: 390, y2: 4000 }, ports: ["a"], pins: [{ name: "a", net: "a", layer: "MET2", x1: -5, y1: 3600, x2: 395, y2: 4000 }] };
  const own = runDrc(child).filter((v) => v.rule === "pin");
  assert.equal(own.length, 1, drcOf(child).join("\n"));
  assert.match(own[0].message, /Pin a has metal 2 pin area with no metal 2 under it/);
  assert.match(own[0].fix, /Shrink pin a/);
  assert.deepEqual(runDrc({ ...child, pins: [{ ...child.pins[0], x1: 0, x2: 390 }] }).filter((v) => v.rule === "pin"), [], "a pin on its wire passes");
  // Placed in a parent, whose flattened view (what the decks get) keeps the pin as a label only.
  const parent = placeSubcell({ ...cellOf(pdk, []), name: "top", bbox: { x1: 0, y1: 0, x2: 10000, y2: 10000 } }, child, { x: 2000, y: 2000 }).layout;
  const placed = runDrc(parent).filter((v) => v.rule === "pin");
  assert.equal(placed.length, 1);
  assert.match(placed[0].message, /Pin \w+\/a /);
});

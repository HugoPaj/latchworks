// Live spec risk (core/pex-budget.ts): the fast per-net parasitics and their incremental
// dirty-net update against the full extraction on every PDK package, the calibration's
// sensitivities and budgets and the linear predictor against analytic spec models whose
// derivatives are known exactly, the differential-pair and symmetry mismatch check, and the
// supply IR-drop badge. No simulator needed: `measure` reads the back-annotated netlist.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { addRouteSegment, generateLayoutFromCell, type LayerName, type LayoutCell, type LayoutConstraint } from "../core/layout.ts";
import type { Circuit } from "../core/netlist.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { backAnnotatePorts, extractParasiticSubckt, parseSpiceNumber, scaleNetParasitics, type ParasiticTech } from "../core/pex.ts";
import {
  calibrateParasiticBudget,
  calibrationValid,
  checkParasiticMismatch,
  classifySpec,
  computeFastNetParasitics,
  couplingKey,
  estimateSupplyRisk,
  matchedNetPairs,
  netBudgets,
  predictSpecRisk,
  reanchorCalibration,
  specsHashOf,
  updateFastNetParasitics,
  type FastPexSnapshot,
  type SpecDef,
} from "../core/pex-budget.ts";
import { ota } from "./layout-fixtures.ts";
import { fmt } from "../core/expr.ts";

const close = (a: number, b: number, rel = 1e-9, abs = 1e-21) => assert.ok(Math.abs(a - b) <= rel * Math.abs(b) + abs, `${a} vs ${b}`);
const techOf = (pdk: Pdk) => pdk.layout?.parasitics as ParasiticTech | undefined;

function sameSnapshot(a: FastPexSnapshot, b: FastPexSnapshot, what: string) {
  assert.deepEqual(Object.keys(a.nets).sort(), Object.keys(b.nets).sort(), `${what}: nets`);
  for (const [n, v] of Object.entries(b.nets)) {
    close(a.nets[n].r, v.r, 1e-9, 1e-9);
    close(a.nets[n].c, v.c);
    close(a.nets[n].cc, v.cc);
  }
  assert.deepEqual(Object.keys(a.coupling).sort(), Object.keys(b.coupling).sort(), `${what}: coupled pairs`);
  for (const [k, v] of Object.entries(b.coupling)) close(a.coupling[k], v);
}

/** The OTA with a long wire added on `net`: up from one of its terminals through a via stack to metal 4, then out past the cell. */
function withWire(layout: LayoutCell, net: string, lengthNm: number, layer: LayerName = "MET4", above = 3000): LayoutCell {
  const t = layout.terminals.find((x) => x.net === net);
  assert.ok(t, `a terminal on ${net}`);
  const top = layout.bbox.y2 + above;
  return addRouteSegment(layout, { net, layer, startLayer: t.layer, points: [{ x: t.x, y: t.y }, { x: t.x, y: top }, { x: t.x + lengthNm, y: top }] });
}

for (const id of listPdkIds()) {
  const pdk = loadPdk(id);
  const circuit = ota(pdk);
  const layout = generateLayoutFromCell(circuit, { pdk });
  const tech = techOf(pdk);

  test(`${id}: the fast snapshot matches the full extraction's nets and couplings`, () => {
    const pex = extractParasiticSubckt(circuit, layout, { pdk });
    const snap = computeFastNetParasitics(layout, tech, { env: { pdk } });
    assert.equal(snap.mode, "full");
    for (const n of pex.nets) {
      const f = snap.nets[n.net];
      if (!f) {
        assert.equal(n.r, 0, `${n.net} has no wiring`);
        continue;
      }
      close(f.r, n.r, 1e-9, 1e-9);
      close(f.c, n.c);
    }
    const want: Record<string, number> = {};
    for (const k of pex.coupling) want[couplingKey(k.a, k.b)] = (want[couplingKey(k.a, k.b)] ?? 0) + k.c;
    assert.deepEqual(Object.keys(snap.coupling).sort(), Object.keys(want).sort());
    for (const [k, v] of Object.entries(want)) close(snap.coupling[k], v);
  });

  test(`${id}: the dirty-net update matches a full recomputation, in milliseconds`, () => {
    const base = computeFastNetParasitics(layout, tech, { env: { pdk } });
    // Long enough that its far end lies beyond the reach of the package's fringe halo.
    const edited = withWire(layout, "out", layout.bbox.x2 - layout.bbox.x1 + 40_000);
    const inc = updateFastNetParasitics(base, edited, [], tech, { env: { pdk } });
    assert.equal(inc.mode, "incremental", inc.fallback);
    assert.ok(inc.recomputed.includes("out"));
    const full = computeFastNetParasitics(edited, tech, { env: { pdk } });
    sameSnapshot(inc, full, "added wire");
    assert.ok(inc.nets.out.c > base.nets.out.c);
    assert.ok(inc.nets.out.r <= base.nets.out.r + 1e-9, "a dangling stub adds capacitance without increasing end-to-end resistance");

    // Moved: the same shapes shifted along x.
    const added = new Set(edited.shapes.filter((s) => !layout.shapes.some((o) => o.id === s.id)).map((s) => s.id));
    const moved: LayoutCell = { ...edited, shapes: edited.shapes.map((s) => (added.has(s.id) && s.layer === "MET4" && s.x2 - s.x1 > 10_000 ? { ...s, x2: s.x2 - 15_000 } : s)) };
    const shortened = updateFastNetParasitics(inc, moved, [], tech, { env: { pdk } });
    sameSnapshot(shortened, computeFastNetParasitics(moved, tech, { env: { pdk } }), "shortened wire");
    // Out past the cell, only the wire's own net is recomputed.
    assert.deepEqual(shortened.recomputed, ["out"]);

    // Removed again: back to the original.
    const back = updateFastNetParasitics(inc, layout, [], tech, { env: { pdk } });
    assert.equal(back.mode, "incremental", back.fallback);
    sameSnapshot(back, base, "removed wire");

    // Speed: the median of a few updates of a fresh edit.
    const times: number[] = [];
    for (let i = 0; i < 7; i++) {
      const e = withWire(layout, "out", 20_000 + 1000 * i);
      const t0 = performance.now();
      updateFastNetParasitics(base, e, [], tech, { env: { pdk } });
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    assert.ok(times[3] < 60, `incremental update took ${times[3].toFixed(1)} ms`);
  });

  test(`${id}: an edit to a device falls back to a full computation`, () => {
    const base = computeFastNetParasitics(layout, tech, { env: { pdk } });
    const diff = layout.shapes.find((s) => s.layer === "DIFF")!;
    const edited = { ...layout, shapes: layout.shapes.map((s) => (s === diff ? { ...s, x2: s.x2 + 100 } : s)) };
    const r = updateFastNetParasitics(base, edited, [], tech, { env: { pdk } });
    assert.equal(r.mode, "full");
    assert.match(r.fallback ?? "", /Diffusion/);
  });

  test(`${id}: an unbalanced differential pair is caught from the snapshot, a balanced one passes`, () => {
    const constraints: LayoutConstraint[] = [{ id: "dp", kind: "net", net: "inp", role: "diff-pair", partnerNet: "inn" }];
    const base = computeFastNetParasitics(layout, tech, { env: { pdk } });
    // Each wire heads away from the other's terminal, so the two never touch.
    const tx = (n: string) => layout.terminals.find((t) => t.net === n)!.x;
    const dir = (n: string) => (tx(n) >= tx(n === "inp" ? "inn" : "inp") ? 1 : -1);
    const both = withWire(withWire(layout, "inp", dir("inp") * 60_000, "MET4"), "inn", dir("inn") * 60_000, "MET4");
    const one = withWire(layout, "inp", dir("inp") * 60_000, "MET4");
    const lopsided = updateFastNetParasitics(base, one, [], tech, { env: { pdk } });
    const before = checkParasiticMismatch(constraints, base, { capPct: 1, resPct: 1 }).pairs[0];
    const r = checkParasiticMismatch(constraints, lopsided);
    assert.equal(r.pairs.length, 1);
    assert.equal(r.alerts.length, 1, r.pairs[0].message);
    assert.match(r.alerts[0].message, /ΔC/);
    assert.ok(r.alerts[0].fix);
    assert.ok(r.pairs[0].dC > before.dC + 1e-15, `${r.pairs[0].dC} vs ${before.dC}`);
    // The two wires alike: what is left is the generator's own asymmetry.
    const even = computeFastNetParasitics(both, tech, { env: { pdk } });
    const e = checkParasiticMismatch(constraints, even).pairs[0];
    assert.ok(Math.abs(e.dC - before.dC) < (r.pairs[0].dC - before.dC) / 2, `${e.dC} vs ${before.dC} and ${r.pairs[0].dC}`);
  });
}

// ---------- calibration and prediction against analytic models ----------

/** Capacitors and resistors of the back-annotated extraction: its subcircuit, or its netlist text. */
function parasiticsOf(c: Circuit) {
  const caps: { a: string; b: string; v: number }[] = [], res: { a: string; b: string; v: number }[] = [];
  const sub = c.subcircuits?.find((x) => /_pex$/i.test(x.name));
  if (sub) {
    // As the netlister writes them (`fmt`), so the values match the text's.
    for (const i of sub.instances) if ("passive" in i && /^pex/i.test(i.id)) (i.passive === "c" ? caps : res).push({ a: i.conn.p, b: i.conn.n, v: parseSpiceNumber(fmt(i.value))! });
    return { caps, res };
  }
  const text = c.rawSubckts?.[c.rawSubckts.length - 1] ?? "";
  for (const line of text.split("\n")) {
    const t = line.trim().split(/\s+/);
    if (!/^[cr]pex/i.test(t[0] ?? "")) continue;
    const v = parseSpiceNumber(t[3]);
    if (v === null) continue;
    (t[0][0].toLowerCase() === "c" ? caps : res).push({ a: t[1], b: t[2], v });
  }
  return { caps, res };
}
const onNet = (node: string, net: string) => node === net || node.startsWith(`${net}_`);

/** PM falls 0.4° per fF on `out` to ground (exact), GBW = gm / 2π(CL + C_out), delay grows 1 ps per Ω on `x`. */
const PM0 = 70, A = 0.4e15, CL = 200e-15, GM = 1e-3;
function model(c: Circuit) {
  const { caps, res } = parasiticsOf(c);
  const cOut = caps.filter((k) => (onNet(k.a, "out") && k.b === "0") || (onNet(k.b, "out") && k.a === "0")).reduce((s, k) => s + k.v, 0);
  const rX = res.filter((k) => onNet(k.a, "x") && onNet(k.b, "x")).reduce((s, k) => s + k.v, 0);
  return { PM: PM0 - A * cOut, GBW: GM / (2 * Math.PI * (CL + cOut)), delay: 50e-12 + 1e-12 * rX };
}

test("calibration recovers exact sensitivities and budgets; the predictor classifies and warns", async () => {
  const pdk = loadPdk(listPdkIds()[0]);
  const circuit = ota(pdk);
  const layout = generateLayoutFromCell(circuit, { pdk });
  const tech = techOf(pdk);
  const pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports: backAnnotatePorts(circuit) });
  const fast = computeFastNetParasitics(layout, tech, { env: { pdk } });
  const truth0 = model({ ...circuit, rawSubckts: [pex.spice] });
  const specs: SpecDef[] = [
    { name: "PM", min: truth0.PM - 10, unit: "°" },
    { name: "GBW", min: truth0.GBW * 0.5, unit: "Hz" },
    { name: "delay", max: 2 * truth0.delay, unit: "s" },
  ];
  let runs = 0;
  const cal = await calibrateParasiticBudget({
    circuit,
    pex,
    pdk,
    specs,
    fast,
    criticalNets: ["out", "x"],
    measure: async (c) => {
      runs++;
      return model(c);
    },
  });
  assert.equal(runs, cal.simulations);
  assert.equal(cal.specsHash, specsHashOf(specs));
  assert.ok(calibrationValid(cal, cal.schematicHash, specs));
  assert.ok(!calibrationValid(cal, cal.schematicHash, [{ ...specs[0], min: 1 }]));
  assert.deepEqual(cal.nets.slice(0, 2).map((n) => n.net).sort(), ["out", "x"], "constrained nets come first");
  close(cal.baseMetrics.PM, truth0.PM, 1e-9, 1e-9);

  const out = cal.nets.find((n) => n.net === "out")!;
  const x = cal.nets.find((n) => n.net === "x")!;
  close(out.dM_dC.PM, -A, 1e-6);
  close(x.dM_dR.delay ?? 0, 1e-12, 1e-4);
  assert.ok(Math.abs(x.dM_dC.PM ?? 0) < 1e-6, "x's capacitance leaves PM alone");
  // Budget: 10° of PM margin at 0.4°/fF is 25 fF on out.
  close(out.capBudgetF!, 10 / A, 1e-6);
  assert.equal(out.limitingSpec, "PM");
  close(x.resBudgetOhm!, truth0.delay / 1e-12, 1e-4);
  assert.equal(x.limitingSpecR, "delay");

  // No change: every spec at its base, ok.
  const r0 = predictSpecRisk(cal, fast);
  for (const s of r0.specs) close(s.predicted, cal.baseMetrics[s.name], 1e-9, 1e-12);
  assert.equal(r0.status, "ok", JSON.stringify(r0.specs.map((s) => [s.name, s.predicted, s.status, s.marginPct])));
  // The linear predictor takes well under a millisecond here; the budget leaves room for a busy CI runner.
  assert.ok(r0.computedMs < 50, `the prediction took ${r0.computedMs.toFixed(1)} ms`);

  // A wire being drawn on out: half the budget is tight (5° of a 60° limit < 15 %), more than all of it fails.
  const tight = predictSpecRisk(cal, fast, { preview: { net: "out", deltaC_F: 0.5 * out.capBudgetF! } });
  const pmT = tight.specs.find((s) => s.name === "PM")!;
  assert.equal(pmT.status, "tight");
  close(pmT.predicted, truth0.PM - 5, 1e-6);
  assert.match(tight.previewWarning ?? "", /^out: \+12\.5 fF → est\. PM .*° → .*° \(\d+% margin left\)$/);
  const risk = predictSpecRisk(cal, fast, { preview: { net: "out", deltaC_F: 1.2 * out.capBudgetF! } });
  assert.equal(risk.status, "risk");
  assert.equal(risk.worst?.name, "PM");
  assert.match(risk.previewWarning ?? "", /est\. PM .* \(below .*°\)/);
  assert.equal(risk.worst?.topDrivers[0].net, "out");
  // GBW is not linear in C: the estimate stays within a few per cent of the model.
  const gbwTruth = GM / (2 * Math.PI * (CL + (pex.nets.find((n) => n.net === "out")!.c) + 1.2 * out.capBudgetF!));
  close(risk.specs.find((s) => s.name === "GBW")!.predicted, gbwTruth, 0.03);

  // A real edit: a long wire on out, through the fast update, against the model on a fresh extraction.
  const t = layout.terminals.find((q) => q.net === "out")!;
  const edited = addRouteSegment(layout, { net: "out", layer: "MET4", startLayer: t.layer, points: [{ x: t.x, y: t.y }, { x: t.x, y: layout.bbox.y2 + 3000 }, { x: t.x + 60_000, y: layout.bbox.y2 + 3000 }] });
  const snap = updateFastNetParasitics(fast, edited, [], tech, { env: { pdk } });
  const truth1 = model({ ...circuit, rawSubckts: [extractParasiticSubckt(circuit, edited, { pdk }, { ports: backAnnotatePorts(circuit) }).spice] });
  const r1 = predictSpecRisk(cal, snap);
  close(r1.specs.find((s) => s.name === "PM")!.predicted, truth1.PM, 1e-6);
  close(r1.specs.find((s) => s.name === "delay")!.predicted, truth1.delay, 1e-6);
  const rows = netBudgets(cal, r1, snap);
  const outRow = rows.find((r) => r.net === "out")!;
  assert.ok(outRow.deltaC > 0);
  close(outRow.capBudgetF!, Math.max(0, (r1.specs.find((s) => s.name === "PM")!.predicted - specs[0].min!) / A), 1e-6);

  // Verified by SPICE: re-anchored on the measured values and the snapshot now.
  const re = reanchorCalibration(cal, truth1, snap);
  const r2 = predictSpecRisk(re, snap);
  for (const s of r2.specs) close(s.predicted, (truth1 as Record<string, number>)[s.name], 1e-9, 1e-15);
});

test("scaleNetParasitics changes only the net it is given", () => {
  const pdk = loadPdk(listPdkIds()[0]);
  const circuit = ota(pdk);
  const layout = generateLayoutFromCell(circuit, { pdk });
  const pex = extractParasiticSubckt(circuit, layout, { pdk });
  const base = model({ ...circuit, rawSubckts: [pex.spice] });
  const c = model({ ...circuit, rawSubckts: [scaleNetParasitics(pex, pdk, { net: "out", addC: 5e-15 }).spice] });
  close(c.PM, base.PM - A * 5e-15, 1e-6);
  close(c.delay, base.delay, 1e-12);
  const r = model({ ...circuit, rawSubckts: [scaleNetParasitics(pex, pdk, { net: "x", scaleR: 3 }).spice] });
  assert.ok(r.delay > base.delay);
  close(r.PM, base.PM, 1e-12);
  const k = scaleNetParasitics(pex, pdk, { net: "out", couple: { net: "x", c: 2e-15 } });
  assert.match(k.spice, /cpexsensk out x 2e-15|cpexsensk out x 2f/i);
});

test("classification: ok, tight within 15 % of the scale, risk past a limit", () => {
  assert.equal(classifySpec({ name: "PM", min: 60 }, 70).status, "ok");
  assert.equal(classifySpec({ name: "PM", min: 60 }, 65).status, "tight");
  assert.equal(classifySpec({ name: "PM", min: 60 }, 59).status, "risk");
  assert.equal(classifySpec({ name: "v", min: 0, max: 1 }, 0.9).status, "tight");
  assert.equal(classifySpec({ name: "v", min: 0, max: 1 }, 0.5).status, "ok");
  assert.equal(classifySpec({ name: "v" }, 5).margin, null);
});

// ---------- mismatch without simulation ----------

test("diff-pair and symmetry mismatch: flagged when unbalanced, quiet when matched, and the drag preview warns", () => {
  const snap = (cInn: number, rInn: number): Pick<FastPexSnapshot, "nets"> => ({
    nets: { inp: { r: 50, c: 10e-15, cc: 1e-15 }, inn: { r: rInn, c: cInn, cc: 1e-15 }, x: { r: 20, c: 5e-15, cc: 0 }, out: { r: 20, c: 9e-15, cc: 0 }, tail: { r: 5, c: 3e-15, cc: 0 } },
  });
  const dp: LayoutConstraint[] = [{ id: "dp", kind: "net", net: "inp", role: "diff-pair", partnerNet: "inn" }];
  assert.equal(checkParasiticMismatch(dp, snap(10.2e-15, 50.5)).alerts.length, 0);
  const bad = checkParasiticMismatch(dp, snap(13e-15, 50));
  assert.equal(bad.alerts.length, 1);
  assert.ok(bad.alerts[0].capFlagged && !bad.alerts[0].resFlagged);
  const badR = checkParasiticMismatch(dp, snap(10e-15, 60));
  assert.ok(badR.alerts[0].resFlagged);
  // Small in absolute terms: below 0.5 fF is never flagged, however large the share.
  assert.equal(checkParasiticMismatch(dp, { nets: { inp: { r: 0, c: 0.2e-15, cc: 0 }, inn: { r: 0, c: 0.5e-15, cc: 0 } } }).alerts.length, 0);
  // The wire being drawn on inp unbalances the pair.
  const pv = checkParasiticMismatch(dp, snap(10e-15, 50), { preview: { net: "inp", deltaC_F: 2.4e-15 } });
  assert.match(pv.previewWarning ?? "", /^ΔC 2\.4 fF vs inn/);

  // Symmetric devices: their own (unshared) nets are paired; the shared tail is not.
  const layout = { devices: [
    { id: "M1", kind: "nmos", device: "n", w: 1, l: 1, fingers: 1, m: 1, nets: { d: "x", g: "inp", s: "tail", b: "0" }, bbox: { x1: 0, y1: 0, x2: 1, y2: 1 } },
    { id: "M2", kind: "nmos", device: "n", w: 1, l: 1, fingers: 1, m: 1, nets: { d: "out", g: "inn", s: "tail", b: "0" }, bbox: { x1: 0, y1: 0, x2: 1, y2: 1 } },
  ] } as Pick<LayoutCell, "devices">;
  const sym: LayoutConstraint[] = [{ id: "s", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"]] }];
  const pairs = matchedNetPairs(sym, layout);
  assert.deepEqual(pairs.map((p) => [p.a, p.b]).sort(), [["inp", "inn"], ["x", "out"]].sort());
  const s = checkParasiticMismatch(sym, snap(10e-15, 50), { layout });
  assert.equal(s.alerts.length, 1);
  assert.equal(s.alerts[0].a, "x");
  assert.equal(s.alerts[0].source, "symmetry");

  // A placed block's pairs under the parent's names (pins through the placement's nets, inner
  // nets as flattened), and a clock wire by one side only flagged though the totals match.
  const dev = (id: string, nets: Record<string, string>) => ({ id, kind: "nmos" as const, device: "n", w: 1, l: 1, fingers: 1, m: 1, nets, bbox: { x1: 0, y1: 0, x2: 1, y2: 1 } });
  const child = {
    name: "cmp", ports: ["outn", "outp", "clk"], layoutConstraints: [{ id: "s", kind: "symmetry", axis: "vertical", pairs: [["M3", "M4"], ["M1", "M2"]], selfSymmetric: [] }],
    devices: [dev("M3", { d: "outn", g: "clk", s: "n1", b: "0" }), dev("M4", { d: "outp", g: "clk", s: "n2", b: "0" }), dev("M1", { d: "n1", g: "a", s: "0", b: "0" }), dev("M2", { d: "n2", g: "b", s: "0", b: "0" })],
  } as unknown as LayoutCell;
  const parent = { devices: [], refs: [{ id: "XC", cell: "cmp", x: 0, y: 0, rot: 0, nets: { outn: "on", outp: "op", clk: "ck" } }], library: { cmp: child } } as unknown as Pick<LayoutCell, "devices" | "refs" | "library">;
  const bp = matchedNetPairs(undefined, parent);
  assert.deepEqual(bp.map((p) => [p.a, p.b, p.source, p.block]), [["on", "op", "block", "XC"], ["XC/n1", "XC/n2", "block", "XC"], ["XC/a", "XC/b", "block", "XC"]]);
  const even = { nets: { on: { r: 10, c: 20e-15, cc: 2e-15 }, op: { r: 10, c: 20e-15, cc: 2e-15 } } };
  assert.equal(checkParasiticMismatch(undefined, { ...even, coupling: { "ck|on": 0.6e-15, "ck|op": 0.6e-15 } }, { layout: parent }).alerts.length, 0);
  const kick = checkParasiticMismatch(undefined, { ...even, coupling: { "ck|on": 1e-15, "ck|op": 0.6e-15 } }, { layout: parent }).alerts;
  assert.equal(kick.length, 1);
  assert.ok(kick[0].couplingFlagged && !kick[0].capFlagged);
  assert.match(kick[0].message, /on couples 1 fF to ck, op 0.6 fF to ck/);
  assert.match(kick[0].fix ?? "", /no other net routed over XC/);
  // A supply passed as `exclude` is not compared (its share is in the totals).
  assert.equal(checkParasiticMismatch(undefined, { ...even, coupling: { "ck|on": 1e-15, "ck|op": 0.6e-15 } }, { layout: parent, exclude: ["ck"] }).alerts.length, 0);
});

// ---------- supply risk ----------

test("supply risk: worst IR drop and EM from cached currents, none without them", () => {
  const pdk = loadPdk(listPdkIds()[0]);
  const circuit: Circuit = { ...ota(pdk), instances: [...ota(pdk).instances, { id: "VDD", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 1.8 }] };
  const layout = generateLayoutFromCell(ota(pdk), { pdk });
  assert.equal(estimateSupplyRisk(circuit, layout, { pdk }, null), null);
  const r = estimateSupplyRisk(circuit, layout, { pdk }, { M1: 50e-6, M2: 50e-6, M3: 50e-6, M4: 50e-6, M5: 100e-6 });
  assert.ok(r);
  assert.ok(["ok", "tight", "risk"].includes(r.status));
  assert.ok(r.worstIr || r.worstEm, r.message);
  assert.match(r.label, /IR|EM/);
  const heavy = estimateSupplyRisk(circuit, layout, { pdk }, { M1: 0.5, M2: 0.5, M3: 0.5, M4: 0.5, M5: 1 });
  assert.equal(heavy?.status, "risk", heavy?.message);
});

test("core/pex-budget.ts names no PDK", () => {
  const src = readFileSync(new URL("../core/pex-budget.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /sky130|gf180|sg13g2|ihp|gpdk|tsmc/i);
});

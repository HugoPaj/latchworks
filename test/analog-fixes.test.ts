import assert from "node:assert/strict";
import { test } from "node:test";
import { runAnalogLint } from "../core/analog-lint.ts";
import { bode, stbMeasures } from "../core/measure.ts";
import { buildNetlist, withValue, type Circuit } from "../core/netlist.ts";
import { opPlan, readOp } from "../core/oppoint.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { runChecks } from "../core/model/checks.ts";
import type { Cell } from "../core/model/types.ts";
import type { LayoutCell } from "../core/layout.ts";

function makeFreqSweep(from: number, to: number, perDecade: number, fn: (w: number) => [number, number]) {
  const decades = Math.log10(to / from);
  const steps = Math.round(decades * perDecade);
  const freq: number[] = [];
  const re: number[] = [];
  const im: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const f = from * 10 ** (i / perDecade);
    const [r, j] = fn(2 * Math.PI * f);
    freq.push(f);
    re.push(r);
    im.push(j);
  }
  return { freq, ...bode(re, im) };
}

test("stbMeasures: DC positive feedback is unstable (negative phase and gain margins)", () => {
  const fp = 1e3;
  const wp = 2 * Math.PI * fp;
  // T(s) = -100 / (1 + s/wp) -> phase starts near +180° (+179.94°)
  const rPos = makeFreqSweep(1, 1e8, 100, (w) => {
    const d = 1 + (w / wp) ** 2;
    return [-100 / d, (100 * (w / wp)) / d];
  });
  const mPos = stbMeasures(rPos.freq, rPos.db, rPos.phase)!;
  assert.ok(mPos.lowGain > 39);
  assert.ok(mPos.phaseMargin !== null && mPos.phaseMargin < 0, `expected negative PM, got ${mPos.phaseMargin}`);
  assert.ok(mPos.gainMargin !== null && mPos.gainMargin < 0, `expected negative GM, got ${mPos.gainMargin}`);

  // Also test the -180° branch: T(s) = -100 / (1 + s/wp) with tiny negative imaginary perturbation at low f
  const rNeg = makeFreqSweep(1, 1e8, 100, (w) => {
    const d = 1 + (w / wp) ** 2;
    return [-100 / d, (-100 * (w / wp)) / d];
  });
  const mNeg = stbMeasures(rNeg.freq, rNeg.db, rNeg.phase)!;
  assert.ok(mNeg.phaseMargin !== null && mNeg.phaseMargin <= 0, `expected non-positive PM on -180° branch, got ${mNeg.phaseMargin}`);
  assert.ok(mNeg.gainMargin !== null && mNeg.gainMargin < 0, `expected negative GM on -180° branch, got ${mNeg.gainMargin}`);
});

test("stbMeasures: AC-coupled negative feedback loop has no spurious midband 180° crossing", () => {
  const whp = 2 * Math.PI * 10;
  const wp = 2 * Math.PI * 1e4;
  // Two AC-coupling high-pass stages + dominant pole: phase starts near +180° at DC, passes 0° at midband, -90° at UGF.
  const r = makeFreqSweep(0.1, 1e8, 100, (w) => {
    // T(jw) = 100 * (jw/whp)^2 / ((1 + jw/whp)^2 * (1 + jw/wp))
    const numR = -100 * (w / whp) ** 2;
    const hR = 1 - (w / whp) ** 2;
    const hI = (2 * w) / whp;
    const pR = 1;
    const pI = w / wp;
    const dR = hR * pR - hI * pI;
    const dI = hR * pI + hI * pR;
    const d2 = dR * dR + dI * dI;
    return [(numR * dR) / d2, (-numR * dI) / d2];
  });
  const m = stbMeasures(r.freq, r.db, r.phase)!;
  assert.equal(m.phaseCrossFreq, null, "no spurious 180° crossing at midband");
  assert.equal(m.gainMargin, null);
  assert.ok(m.unityFreq !== null && m.unityFreq > 1e5);
  assert.ok(m.phaseMargin !== null && m.phaseMargin > 80 && m.phaseMargin < 100, `expected ~90° PM, got ${m.phaseMargin}`);

  // Same AC-coupled loop started where gain is already > 0 dB and phase[0] is between +90° and +150° (~+117° at 6 Hz):
  const rMid = makeFreqSweep(6, 1e8, 100, (w) => {
    const numR = -100 * (w / whp) ** 2;
    const hR = 1 - (w / whp) ** 2;
    const hI = (2 * w) / whp;
    const pR = 1;
    const pI = w / wp;
    const dR = hR * pR - hI * pI;
    const dI = hR * pI + hI * pR;
    const d2 = dR * dR + dI * dI;
    return [(numR * dR) / d2, (-numR * dI) / d2];
  });
  assert.ok(rMid.db[0] > 0 && rMid.phase[0] > 90 && rMid.phase[0] < 150, `precondition: db[0]=${rMid.db[0]}, phase[0]=${rMid.phase[0]}`);
  const mMid = stbMeasures(rMid.freq, rMid.db, rMid.phase)!;
  assert.equal(mMid.phaseCrossFreq, null, "AC-coupled loop with lowGain > 0 and phase[0] in (90°, 150°) must not wrap to -360°");
  assert.ok(mMid.phaseMargin !== null && mMid.phaseMargin > 80 && mMid.phaseMargin < 100, `expected ~90° PM, got ${mMid.phaseMargin}`);
});

test("hierarchical opPlan + readOp reads PDK resistor currents inside blocks across all 3 PDKs", () => {
  const cases: [string, string][] = [
    ["sky130", "res_high_po"],
    ["gf180mcu", "ppolyf_u"],
    ["ihp-sg13g2", "rsil"],
  ];
  for (const [pdkId, devId] of cases) {
    const pdk = loadPdk(pdkId);
    const circuit: Circuit = {
      format: "latchworks.circuit/0",
      name: "hier_res",
      ground: "0",
      subcircuits: [{
        name: "blk",
        ports: ["a", "b"],
        instances: [{ id: "R1", device: devId, conn: { p: "a", n: "b", b: "0", bn: "0" }, params: { m: 2 } }],
      }],
      instances: [
        { id: "V1", source: "voltage", conn: { p: "in", n: "0" }, dc: 1 },
        { id: "B1", block: "blk", nets: ["in", "0"] },
      ],
      analyses: [{ type: "op" }],
    };
    const plan = opPlan(circuit, pdk);
    const r1 = plan.entries.find((e) => e.path === "B1/R1")!;
    assert.ok(r1, `${pdkId}: B1/R1 in opPlan`);
    const keys = r1.values.map(([k]) => k);
    assert.deepEqual(keys, ["v", "i", "p", "r"], `${pdkId}: B1/R1 has v, i, p, r`);
    const vecName = r1.vars.i_p;
    assert.ok(vecName && vecName.startsWith("@"), `${pdkId}: hierarchical vector ${vecName}`);
    const vals = readOp([r1], (v) => {
      if (v === "v(in)") return 1;
      if (v === vecName) return pdkId === "ihp-sg13g2" ? -5e-4 : 1e-3;
      return undefined;
    });
    assert.equal(vals.length, 1);
    const map = Object.fromEntries(vals[0].values);
    assert.ok(Math.abs(map.i - 1e-3) < 1e-12, `${pdkId}: expected i=1mA, got ${map.i}`);
    assert.ok(Math.abs(map.r - 1000) < 1e-9, `${pdkId}: expected r=1k, got ${map.r}`);
  }
});

test("analog-lint: KCL signal-net current, BJT terminal currents, and resistor substrate exclusion for EM", () => {
  const pdk = loadPdk("sky130");
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!.id;
  const npn = pdk.devices.find((d) => d.kind === "npn")!.id;
  const res = "res_high_po";
  // Four 1 mA branches (M1..M4) feeding signal net "sum" against a 4 mA load (M5):
  // sum(|i_k|)/2 = (1+1+1+1+4)/2 = 4 mA (whereas max_i is 4 mA; with two 2 mA loads M5,M6, max_i is 2 mA while KCL sum/2 = 4 mA!).
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: "em_kcl_bjt",
    ground: "0",
    instances: [
      { id: "V1", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 1.8 },
      { id: "M1", device: nmos, conn: { d: "sum", g: "bias", s: "0", b: "0" } },
      { id: "M2", device: nmos, conn: { d: "sum", g: "bias", s: "0", b: "0" } },
      { id: "M3", device: nmos, conn: { d: "sum", g: "bias", s: "0", b: "0" } },
      { id: "M4", device: nmos, conn: { d: "sum", g: "bias", s: "0", b: "0" } },
      { id: "M5", device: nmos, conn: { d: "vdd", g: "bias", s: "sum", b: "0" } },
      { id: "M6", device: nmos, conn: { d: "vdd", g: "bias", s: "sum", b: "0" } },
      { id: "Q1", device: npn, conn: { c: "vdd", b: "base", e: "0", s: "0" } },
      { id: "R1", device: res, conn: { p: "vdd", n: "0", b: "rsub" } },
    ],
    analyses: [{ type: "op" }],
  };
  const layout: LayoutCell = {
    name: "em_kcl_bjt",
    pdk: pdk.id,
    lambda: 90,
    shapes: [
      // SKY130 MET1 limit is 0.25 mA/µm -> 10 µm carries 2.5 mA (would pass old max_i=2 mA, must FAIL at KCL sum/2 = 4 mA).
      { id: "s_sum", layer: "MET1", x1: 0, y1: 0, x2: 20000, y2: 10000, net: "sum" },
      // 0.3 µm wide (limit 0.075 mA) -> passes at Ib=50 µA, would fail if Ic=5 mA leaked to base.
      { id: "s_base", layer: "MET1", x1: 0, y1: 20000, x2: 10000, y2: 20300, net: "base" },
      // 0.3 µm wide on resistor substrate net -> must NOT inherit R1's 5 mA body current.
      { id: "s_rsub", layer: "MET1", x1: 0, y1: 25000, x2: 10000, y2: 25300, net: "rsub" },
    ],
    labels: [],
    pins: [],
    devices: [],
    terminals: [],
    ports: [],
    bbox: { x1: 0, y1: 0, x2: 20000, y2: 26000 },
    notes: [],
  };
  const r = runAnalogLint({
    circuit,
    pdk,
    op: [
      { path: "M1", kind: "nmos", values: [["id", 1e-3]] },
      { path: "M2", kind: "nmos", values: [["id", 1e-3]] },
      { path: "M3", kind: "nmos", values: [["id", 1e-3]] },
      { path: "M4", kind: "nmos", values: [["id", 1e-3]] },
      { path: "M5", kind: "nmos", values: [["id", 2e-3]] },
      { path: "M6", kind: "nmos", values: [["id", 2e-3]] },
      { path: "Q1", kind: "npn", values: [["ic", 5e-3], ["ib", 5e-5]] },
      { path: "R1", kind: "resistor", values: [["i", 5e-3]] },
    ],
    layout,
    // At 110 °C, where the generic li1 limit is 0.25 mA/µm (the package's own limits hold at 90 °C).
    options: { temperature: 110 },
  });
  const sumEm = r.findings.find((f) => f.rule === "em-width" && f.net === "sum");
  assert.ok(sumEm, "signal net sum must flag EM at KCL sum/2 = 4 mA (above 2.5 mA width limit, even though max_i = 2 mA)");
  const baseEm = r.findings.find((f) => f.rule === "em-width" && f.net === "base");
  assert.equal(baseEm, undefined, "BJT base carries Ib (50 µA), not Ic (5 mA)");
  const rsubEm = r.findings.find((f) => f.rule === "em-width" && f.net === "rsub");
  assert.equal(rsubEm, undefined, "resistor substrate pin must not inherit resistor body current");
});

test("SOA lint: |VDB|, |VSB|, forward-biased bulk, and rf-floating-dc with grounded bulk", () => {
  const pdk = loadPdk("sky130");
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!.id;
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: "soa_bulk",
    ground: "0",
    instances: [
      { id: "V1", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 1.8 },
      { id: "M1", device: nmos, conn: { d: "d", g: "g", s: "s", b: "b" } },
      { id: "C1", passive: "c", conn: { p: "in", n: "d" }, value: 1e-12 },
    ],
    analyses: [{ type: "op" }],
  };
  // DC: Vb = 0, Vd = 2.5 (|VDB| > 1.95), Vs = -0.7 (Vb - Vs = +0.7 V forward bias!)
  const r = runAnalogLint({
    circuit,
    pdk,
    netVoltages: { vdd: 1.8, g: 1.0, d: 2.5, s: -0.7, b: 0, in: 0 },
    transient: {
      time: [0, 1e-9],
      nets: { vdd: [1.8, 1.8], g: [1.0, 1.0], d: [2.5, 2.5], s: [-0.7, -0.7], b: [0, 0], in: [0, 0] },
    },
  });
  const rules = r.findings.map((f) => f.rule);
  assert.ok(rules.includes("soa-dc-vdb"), `expected soa-dc-vdb in ${rules.join(", ")}`);
  assert.ok(rules.includes("soa-dc-bulk-fwd"), `expected soa-dc-bulk-fwd in ${rules.join(", ")}`);
  assert.ok(rules.includes("soa-tran-vdb"), `expected soa-tran-vdb in ${rules.join(", ")}`);
  assert.ok(rules.includes("soa-tran-bulk-fwd"), `expected soa-tran-bulk-fwd in ${rules.join(", ")}`);

  // rf-floating-dc: M1 has AC-coupled drain "d" and grounded bulk "0" (and floating source "s").
  const rfCircuit: Circuit = {
    format: "latchworks.circuit/0",
    name: "rf_bulk",
    ground: "0",
    instances: [
      { id: "V1", source: "voltage", conn: { p: "g", n: "0" }, dc: 0.8 },
      { id: "M1", device: nmos, conn: { d: "d", g: "g", s: "s", b: "0" } },
      { id: "C1", passive: "c", conn: { p: "d", n: "out" }, value: 1e-12 },
      { id: "R1", passive: "r", conn: { p: "out", n: "0" }, value: 50 },
    ],
    analyses: [{ type: "op" }],
  };
  const rfLint = runAnalogLint({ circuit: rfCircuit, pdk });
  assert.ok(rfLint.findings.some((f) => f.rule === "rf-floating-dc"), "bulk must not mask floating drain/source");
});

test("saveLines includes internal block nets in save: 'nets' transient mode", () => {
  const pdk = loadPdk("sky130");
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!.id;
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: "hier_tran",
    ground: "0",
    subcircuits: [{
      name: "blk",
      ports: ["in", "out"],
      instances: [
        { id: "R1", passive: "r", conn: { p: "in", n: "mid" }, value: 1e3 },
        { id: "M1", device: nmos, conn: { d: "out", g: "mid", s: "0", b: "0" } },
      ],
    }],
    instances: [
      { id: "V1", source: "voltage", conn: { p: "in", n: "0" }, dc: 1.0 },
      { id: "B1", block: "blk", nets: ["in", "out"] },
    ],
    analyses: [{ type: "tran", stop: 1e-9, step: 1e-11 }],
  };
  const nl = buildNetlist(circuit, pdk, { save: "nets" });
  assert.match(nl, /^\.save .*v\(xb1\.mid\)/m);
});

test("withValue updates iterated instances (M1<3:0>.w), checks.ts handles iterated inductors, and opampLines handles asymmetric rails", () => {
  const pdk = loadPdk("sky130");
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!.id;
  const circ: Circuit = {
    format: "latchworks.circuit/0",
    name: "iter_sweep",
    ground: "0",
    params: { w_bias: 1 },
    instances: [
      { id: "M1_3", device: nmos, conn: { d: "d", g: "g", s: "0", b: "0" }, params: { w: 1 } },
      { id: "M1_2", device: nmos, conn: { d: "d", g: "g", s: "0", b: "0" }, params: { w: 1 } },
      { id: "M1_1", device: nmos, conn: { d: "d", g: "g", s: "0", b: "0" }, params: { w: 1 } },
      { id: "M1_0", device: nmos, conn: { d: "d", g: "g", s: "0", b: "0" }, params: { w: 1 } },
      { id: "OA1", opamp: true, conn: { inp: "inp", inn: "inn", out: "out" }, gain: 1e5, gbw: 1e7, vhigh: 1.8, vlow: 0 },
    ],
    analyses: [{ type: "op" }],
  };
  const swept = withValue(circ, "M1<3:0>.w", 4);
  for (const id of ["M1_3", "M1_2", "M1_1", "M1_0"]) {
    const inst = swept.instances.find((i) => i.id === id) as { params?: Record<string, number> };
    assert.equal(inst.params?.w, 4, `${id}.w updated to 4`);
  }
  const paramSwept = withValue(circ, "var:w_bias", 2.5);
  assert.equal(paramSwept.params?.w_bias, 2.5);

  const nl = buildNetlist(circ, pdk);
  assert.match(nl, /BOA1_out out 0 V = 0\.9 \+ 0\.9 \* tanh\(v\(_oa_oa1\) \/ 0\.9\)/);
  assert.doesNotMatch(nl, /tanh\(\(v\(_oa_oa1\) - 0\.9\)/);

  // Iterated inductors in checks.ts
  const cell: Cell = {
    name: "ind_check",
    parts: [
      { id: "p1", kind: "ind", name: "L1<1:0>", x: 0, y: 0, value: 1e-9 },
      { id: "p2", kind: "mutual", name: "K1", x: 100, y: 0, l1: "L1_1", l2: "L1_0", k: 0.8 },
    ],
    wires: [],
    labels: [],
  };
  const issues = runChecks(cell, { pdk, project: { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, cells: [cell] } });
  assert.ok(!issues.some((i) => i.id.startsWith("mutual-ref")), `unexpected mutual-ref error: ${JSON.stringify(issues)}`);
});

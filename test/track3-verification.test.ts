// Track 3: analog verification — optimizer, sensitivity / tornado, per-device noise
// attribution and the SOA / analog linter. Pure: no simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { runAnalogLint, lintInputFromPlots, vectorToNet, emLimitsFor, emCutLimitsFor } from "../core/analog-lint.ts";
import { emDerating } from "../core/em-check.ts";
import { deriveRules, type LayoutCell } from "../core/layout.ts";
import type { Circuit, Instance } from "../core/netlist.ts";
import {
  compositeCost,
  decodeParam,
  encodeParam,
  latinHypercube,
  minimizeUnit,
  mulberry32,
  optimizeCircuit,
  specMargins,
  worstCaseMetrics,
  type OptMethod,
  type OptParam,
} from "../core/optimizer.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { findDevice } from "../core/pdk.ts";
import {
  buildNoiseBreakdownNetlist,
  buildTornadoRows,
  estimateDeviceNoise,
  flattenCircuit,
  noiseElementToPath,
  avtSources,
  estimateAvt,
  mismatchDevices,
  parseDeviceNoise,
  runMismatchContribution,
  runSensitivity,
  withBetaShift,
  withVthShift,
} from "../core/sensitivity.ts";
import { buildNetlist } from "../core/netlist.ts";

const sky = loadPdk("sky130");
const near = (a: number, b: number, tol: number, what: string) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b} (±${tol})`);

// ---------- optimizer ----------

test("parameter encoding: linear, log and grid quantization round-trip inside the bounds", () => {
  const lin: OptParam = { name: "x", min: -2, max: 6, initial: 0 };
  assert.equal(encodeParam(lin, -2), 0);
  assert.equal(encodeParam(lin, 6), 1);
  assert.equal(decodeParam(lin, 0.25), 0);
  const log: OptParam = { name: "w", min: 0.1, max: 100, initial: 1, scale: "log" };
  near(encodeParam(log, 1), 1 / 3, 1e-12, "log midpoint decade");
  near(decodeParam(log, 2 / 3), 10, 1e-9, "log decode");
  const grid: OptParam = { name: "w", min: 0.42, max: 10, initial: 1, step: 0.005 };
  for (const u of [0, 0.1234, 0.5, 0.9999, 1]) {
    const v = decodeParam(grid, u);
    near((v - 0.42) / 0.005, Math.round((v - 0.42) / 0.005), 1e-6, "on grid");
    assert.ok(v >= 0.42 && v <= 10);
  }
  assert.equal(decodeParam(lin, -5), -2, "clamped below");
  assert.equal(decodeParam(lin, 7), 6, "clamped above");
});

test("seeded Latin hypercube: deterministic, one sample per stratum on every axis", () => {
  const a = latinHypercube(8, 3, mulberry32(42));
  const b = latinHypercube(8, 3, mulberry32(42));
  assert.deepEqual(a, b);
  for (let d = 0; d < 3; d++) {
    const strata = a.map((s) => Math.floor(s[d] * 8)).sort((x, y) => x - y);
    assert.deepEqual(strata, [0, 1, 2, 3, 4, 5, 6, 7]);
  }
});

for (const method of ["nelder-mead", "powell", "hybrid"] as OptMethod[]) {
  test(`${method}: minimizes the Rosenbrock valley in the unit cube`, async () => {
    // x, y in [-2, 2]: u -> 4u - 2. Minimum at (1, 1) <=> u = (0.75, 0.75).
    const f = async (u: number[]) => {
      const x = 4 * u[0] - 2;
      const y = 4 * u[1] - 2;
      return (1 - x) ** 2 + 100 * (y - x * x) ** 2;
    };
    const r = await minimizeUnit(f, [0.2, 0.8], { method, maxEvals: 3000, tol: 1e-10, seed: 3 });
    near(4 * r.x[0] - 2, 1, 0.05, `${method} x`);
    near(4 * r.x[1] - 2, 1, 0.1, `${method} y`);
    assert.ok(r.f < 1e-2, `${method} f = ${r.f}`);
  });

  test(`${method}: constrained sizing drives the spec feasible, then optimizes the objective`, async () => {
    // Minimize power = (x-1)² + (y-2)² subject to sum = x + y <= 2: optimum on the
    // constraint at (0.5, 1.5) with power 0.5; the start (1.8, 1.8) violates it.
    const params: OptParam[] = [
      { name: "x", min: -2, max: 3, initial: 1.8 },
      { name: "y", min: -2, max: 3, initial: 1.8 },
    ];
    const r = await optimizeCircuit(
      params,
      [{ name: "sum", max: 2 }],
      { kind: "min-value", targetMetric: "power" },
      ({ x, y }) => ({ power: (x - 1) ** 2 + (y - 2) ** 2, sum: x + y }),
      { method, maxEvals: 600, tol: 1e-9, seed: 7 },
    );
    assert.equal(r.initial.feasible, false, "the start breaks the spec");
    assert.ok(r.best.feasible, `${method}: ${r.message}`);
    near(r.best.values.x, 0.5, 0.05, `${method} x`);
    near(r.best.values.y, 1.5, 0.05, `${method} y`);
    near(r.best.objective!, 0.5, 0.02, `${method} power`);
    assert.ok(r.best.metrics.sum! <= 2 + 1e-9);
    // The best point only improves: once feasible it stays feasible, then its cost only drops.
    const feasibleSince = r.history.findIndex((h) => h.feasible);
    assert.ok(feasibleSince >= 0);
    for (let i = feasibleSince + 1; i < r.history.length; i++) assert.ok(r.history[i].bestCost <= r.history[i - 1].bestCost + 1e-12);
  });
}

test("max-margin objective centres a metric in its window; log + step parameters stay on grid", async () => {
  const params: OptParam[] = [{ name: "r", min: 1, max: 1000, initial: 900, scale: "log", step: 1 }];
  const seen: number[] = [];
  const r = await optimizeCircuit(
    params,
    [{ name: "v", min: 1, max: 3 }],
    { kind: "max-margin" },
    ({ r }) => {
      seen.push(r);
      return { v: Math.log10(r) }; // v in [0, 3]; best margin at v = 2 -> r = 100
    },
    { method: "hybrid", maxEvals: 150 },
  );
  for (const v of seen) assert.equal(v, Math.round(v), "integer grid");
  near(r.best.values.r, 100, 6, "centred");
  near(r.best.worstMargin, 1, 0.03, "full margin");
  assert.ok(r.best.feasible);
});

test("shouldStop ends the search early and keeps the best point; failures count as infeasible", async () => {
  let n = 0;
  const r = await optimizeCircuit(
    [{ name: "a", min: 0, max: 1, initial: 0.5 }],
    [{ name: "m", min: 0.9 }],
    { kind: "feasibility" },
    ({ a }) => {
      n++;
      if (a < 0.2) throw new Error("did not converge");
      return { m: a };
    },
    { method: "nelder-mead", maxEvals: 100, shouldStop: () => n >= 5 },
  );
  assert.ok(r.stopped);
  assert.equal(r.evaluations, 5);
  assert.ok(r.history.every((h) => h.eval >= 1));
  const failed = await optimizeCircuit([{ name: "a", min: 0, max: 1, initial: 0.1 }], [{ name: "m", min: 0.9 }], { kind: "feasibility" }, () => ({ metrics: {}, ok: false, error: "boom" }), { maxEvals: 4, method: "powell" });
  assert.equal(failed.best.feasible, false);
  assert.equal(failed.best.error, "boom");
});

test("margins, composite cost and worst case across corners", () => {
  const m = specMargins({ gain: 45, bw: null }, [{ name: "gain", min: 40 }, { name: "bw", min: 1e6 }]);
  near(m[0].margin, 0.125, 1e-12, "gain margin");
  assert.equal(m[1].pass, false);
  const c1 = compositeCost({ p: 1, g: 50 }, [{ name: "g", min: 40 }], { kind: "min-value", targetMetric: "p" });
  const c2 = compositeCost({ p: 0.5, g: 30 }, [{ name: "g", min: 40 }], { kind: "min-value", targetMetric: "p" });
  assert.ok(c1.feasible && !c2.feasible);
  assert.ok(c1.cost < c2.cost, "feasibility first");
  const w = worstCaseMetrics([{ g: 50, p: 1 }, { g: 42, p: 2 }, { g: 47, p: 1.5 }], [{ name: "g", min: 40 }], { kind: "min-value", targetMetric: "p" });
  assert.deepEqual(w, { g: 42, p: 2 });
});

// ---------- sensitivity ----------

test("sensitivity: central differences are exact on quadratics and the tornado is ordered by swing", async () => {
  const evaluate = ({ a, b, c }: Record<string, number>) => ({ m: a * a * b + 0.01 * c, lin: 3 * a });
  const r = await runSensitivity(
    [
      { name: "a", nominal: 2 },
      { name: "b", nominal: 5 },
      { name: "c", nominal: 1 },
    ],
    evaluate,
    { deltaPct: 5 },
  );
  assert.equal(r.evaluations, 7);
  const ea = r.entries.m.find((e) => e.param === "a")!;
  near(ea.derivative!, 2 * 2 * 5, 1e-9, "dm/da exact");
  near(ea.normalizedSensitivity!, (20 * 2) / 20.01, 1e-9, "m ∝ a² -> 2 (c adds 0.01)");
  const eb = r.entries.m.find((e) => e.param === "b")!;
  near(eb.normalizedSensitivity!, (4 * 5) / 20.01, 1e-9, "m ∝ b -> 1");
  near(ea.lowParam, 1.9, 1e-12, "-5 %");
  near(ea.highParam, 2.1, 1e-12, "+5 %");
  const rows = buildTornadoRows(r, "m");
  assert.deepEqual(rows.map((x) => x.param), ["a", "b", "c"]);
  assert.equal(rows[0].relative, 1);
  assert.ok(rows[0].lowDelta! < 0 && rows[0].highDelta! > 0);
  near(r.entries.lin[0].normalizedSensitivity!, 1, 1e-12, "linear metric");
});

// ---------- per-device noise ----------

/** Fake integrated-noise plot in ngspice's two naming styles (BSIM dot style, OSDI/R underscore style). */
function fakeNoisePlots(): { name: string; variables: { name: string }[]; data: Float64Array[] }[] {
  const integ: [string, number][] = [
    ["v(onoise_total.m.xm1.msky130_fd_pr__nfet_01v8.id)", 3e-4],
    ["v(onoise_total.m.xm1.msky130_fd_pr__nfet_01v8.1overf)", 4e-4],
    ["v(onoise_total.m.xm1.msky130_fd_pr__nfet_01v8.rd)", 0],
    ["v(onoise_total.m.xm1.msky130_fd_pr__nfet_01v8)", 5e-4],
    ["v(onoise_total_n.xm2.nsg13_lv_nmos_idid)", 1e-4],
    ["v(onoise_total_n.xm2.nsg13_lv_nmos_flicker)", 2e-4],
    ["v(onoise_total_n.xm2.nsg13_lv_nmos)", Math.sqrt(5e-8)],
    ["v(onoise_total_rrl_thermal)", 2e-4],
    ["v(onoise_total_rrl_1overf)", 0],
    ["v(onoise_total_rrl)", 2e-4],
    ["v(inoise_total_rrl)", 2e-5],
    ["v(onoise_total)", Math.sqrt(25e-8 + 5e-8 + 4e-8)],
    ["v(inoise_total)", 1e-5],
  ];
  return [{ name: "Integrated Noise", variables: integ.map(([n]) => ({ name: n })), data: integ.map(([, v]) => Float64Array.of(v)) }];
}

test("ngspice per-device noise is attributed per device, thermal vs flicker, summing to 100 %", () => {
  const circuit: Circuit = {
    format: "t",
    name: "t",
    ground: "0",
    instances: [
      { id: "M1", device: "nmos", conn: { d: "out", g: "in", s: "0", b: "0" } },
      { id: "M2", device: "nmos", conn: { d: "out", g: "in", s: "0", b: "0" } },
      { id: "RL", passive: "r", conn: { p: "vdd", n: "out" }, value: 1e4 },
    ],
    analyses: [],
  };
  const rep = parseDeviceNoise(fakeNoisePlots(), { circuit, pdk: sky })!;
  assert.equal(rep.source, "ngspice");
  assert.deepEqual(rep.devices.map((d) => d.device), ["M1", "M2", "RL"]);
  const m1 = rep.devices[0];
  near(m1.thermalV2, 9e-8, 1e-20, "M1 thermal");
  near(m1.flickerV2, 16e-8, 1e-20, "M1 flicker");
  assert.equal(m1.kind, "nmos");
  assert.equal(rep.devices[2].kind, "resistor");
  near(rep.devices[2].inputV2!, 4e-10, 1e-22, "input-referred");
  near(rep.devices.reduce((a, d) => a + d.sharePct, 0), 100, 1e-9, "shares");
  near(rep.totalV2, 34e-8, 1e-18, "simulator total");
  near(rep.inputReferredRms!, 1e-5, 1e-15, "input total");
  assert.equal(noiseElementToPath("m.xb1.xm3.msky130_fd_pr__pfet_01v8", ["B1/M3"]), "B1/M3");
  assert.equal(noiseElementToPath("rr5"), "R5");
});

test("analytical noise fallback: 4kTγgm, 4kT/R and Kf/(CoxWLf) sum to 100 % with physically sane shares", () => {
  const circuit: Circuit = {
    format: "t",
    name: "t",
    ground: "0",
    instances: [
      { id: "M1", device: "nmos", conn: { d: "out", g: "in", s: "0", b: "0" }, params: { w: 10, l: 1 } },
      { id: "M2", device: "pmos", conn: { d: "out", g: "vb", s: "vdd", b: "vdd" }, params: { w: 2, l: 1 } },
      { id: "RL", passive: "r", conn: { p: "vdd", n: "out" }, value: 1e6 },
    ],
    analyses: [],
  };
  const op = [
    { path: "M1", kind: "nmos" as const, values: [["gm", 1e-3], ["gds", 1e-5], ["id", 1e-4]] as [string, number][] },
    { path: "M2", kind: "pmos" as const, values: [["gm", 2e-4], ["gds", 1e-5], ["id", 1e-4]] as [string, number][] },
  ];
  const wide = estimateDeviceNoise({ circuit, pdk: sky, op, band: [1e3, 1e9] });
  near(wide.devices.reduce((a, d) => a + d.sharePct, 0), 100, 1e-9, "shares");
  assert.equal(wide.devices[0].device, "M1", "largest gm dominates the white band");
  assert.ok(wide.devices[0].thermalV2 > wide.devices[0].flickerV2, "thermal dominates up to 1 GHz");
  const rl = wide.devices.find((d) => d.device === "RL")!;
  // 4kT/R vs 4kT·(2/3)·gm: ratio 1/(R·(2/3)·gm) = 1.5e-3.
  near(rl.thermalV2 / wide.devices[0].thermalV2, 1 / (1e6 * (2 / 3) * 1e-3), 1e-9, "resistor vs MOS thermal");
  const low = estimateDeviceNoise({ circuit, pdk: sky, op, band: [1, 100] });
  assert.ok(low.devices.find((d) => d.device === "M2")!.flickerV2 > low.devices.find((d) => d.device === "M2")!.thermalV2, "1/f dominates at low frequency");
});

test("noise breakdown netlist asks ngspice for per-generator summaries", () => {
  const circuit: Circuit = {
    format: "t",
    name: "t",
    ground: "0",
    instances: [
      { id: "VIN", source: "voltage", conn: { p: "in", n: "0" }, dc: 0.8, ac: { mag: 1 } },
      { id: "M1", device: "nmos", conn: { d: "out", g: "in", s: "0", b: "0" } },
      { id: "RL", passive: "r", conn: { p: "in", n: "out" }, value: 1e4 },
    ],
    analyses: [],
  };
  const nl = buildNoiseBreakdownNetlist(circuit, sky, { output: "out", input: "VIN", band: [10, 1e6], points: 10 });
  assert.match(nl, /^\.noise v\(out\) VVIN dec 10 10 1e6 1$|^\.noise v\(out\) VVIN dec 10 10 1000000 1$/m);
  assert.match(nl, /^\.op$/m);
});

// ---------- analog lint ----------

const v = (id: string, p: string, dc: number): Instance => ({ id, source: "voltage", conn: { p, n: "0" }, dc });
const nmos = (id: string, d: string, g: string, s: string, b = "0", params?: Record<string, number>, device = "nfet_01v8"): Instance => ({ id, device, conn: { d, g, s, b }, ...(params ? { params } : {}) });
const pmos = (id: string, d: string, g: string, s: string, b = "vdd", params?: Record<string, number>, device = "pfet_01v8"): Instance => ({ id, device, conn: { d, g, s, b }, ...(params ? { params } : {}) });
const circ = (instances: Instance[]): Circuit => ({ format: "t", name: "t", ground: "0", instances, analyses: [] });
const rules = (r: ReturnType<typeof runAnalogLint>) => r.findings.map((f) => `${f.severity}:${f.rule}:${f.device ?? f.net}`);

test("lint SOA (DC): gate-oxide overstress is an error above 1.1×, a warning above 1.0× the rating", () => {
  const c = circ([v("VDD", "vdd", 1.8), v("VG", "g", 2.5), v("VD", "d", 2.0), nmos("M1", "d", "g", "0"), nmos("M2", "vdd", "vdd", "0"), nmos("M3", "d2", "vdd", "0")]);
  const r = runAnalogLint({ circuit: c, pdk: sky, netVoltages: { vdd: 1.8, g: 2.5, d: 2.0, d2: 0.1 } });
  const ids = rules(r);
  assert.ok(ids.includes("error:soa-dc-vgs:M1"), ids.join(", ")); // 2.5 > 1.1 × 1.95
  assert.ok(ids.includes("error:soa-dc-vgb:M1"));
  assert.ok(ids.includes("warning:soa-dc-vds:M1"), ids.join(", ")); // 1.95 < 2.0 < 2.145
  assert.ok(!ids.some((x) => x.endsWith(":M2") || x.endsWith(":M3")), "1.8 V is inside the rating");
  const f = r.findings.find((x) => x.rule === "soa-dc-vgs")!;
  assert.equal(f.limit, 1.95);
  assert.equal(f.category, "soa");
  assert.ok(r.checked.dc);
  // The same overstress on a thick-oxide I/O device is fine: limits come from the device.
  const io = circ([v("VG", "g", 2.5), v("VD", "d", 2.0), nmos("M1", "d", "g", "0", "0", { w: 1, l: 0.5 }, "nfet_g5v0d10v5")]);
  assert.equal(runAnalogLint({ circuit: io, pdk: sky, netVoltages: { g: 2.5, d: 2.0 } }).findings.filter((x) => x.category === "soa").length, 0);
});

test("lint SOA (transient): a ringing overshoot past the rating is caught with its time", () => {
  const time = Float64Array.from({ length: 101 }, (_, i) => i * 1e-11);
  const gate = Float64Array.from(time, (t, i) => (i === 50 ? 2.3 : i > 50 ? 1.8 : 0));
  const c = circ([v("VDD", "vdd", 1.8), { id: "VIN", source: "voltage", conn: { p: "g", n: "0" }, pulse: { v1: 0, v2: 1.8, delay: 0, rise: 1e-12, fall: 1e-12, width: 1e-9, period: 2e-9 } }, nmos("M1", "out", "g", "0"), pmos("M2", "out", "g", "vdd")]);
  const out = Float64Array.from(gate, (g) => (g > 0.9 ? 0 : 1.8));
  const r = runAnalogLint({ circuit: c, pdk: sky, transient: { time, nets: { g: gate, out, vdd: new Float64Array(101).fill(1.8) } } });
  const f = r.findings.find((x) => x.rule === "soa-tran-vgs" && x.device === "M1");
  assert.ok(f, rules(r).join(", "));
  assert.equal(f!.severity, "error");
  near(f!.value!, 2.3, 1e-12, "peak");
  assert.match(f!.message, /5e-10 s/);
  assert.ok(r.checked.transient);
});

test("lint matching: mirror with mixed L / flavour and a mismatched differential pair", () => {
  const c = circ([
    v("VDD", "vdd", 1.8),
    v("VINP", "inp", 0.9),
    v("VINN", "inn", 0.9),
    { id: "IB", source: "current", conn: { p: "vdd", n: "bias" }, dc: 1e-5 },
    nmos("M1", "bias", "bias", "0", "0", { w: 2, l: 0.5 }),
    nmos("M2", "tail", "bias", "0", "0", { w: 2, l: 1 }),
    nmos("M3", "o1", "inp", "tail", "0", { w: 4, l: 0.5 }),
    nmos("M4", "o2", "inn", "tail", "0", { w: 5, l: 0.5 }),
    pmos("M5", "o1", "o1", "vdd", "vdd", { w: 1, l: 0.5 }),
    pmos("M6", "o2", "o1", "vdd", "vdd", { w: 30, l: 0.5 }, "pfet_01v8_lvt"),
  ]);
  const r = runAnalogLint({ circuit: c, pdk: sky });
  const ids = rules(r);
  assert.ok(ids.includes("warning:mirror-l:M1"), ids.join(", "));
  assert.ok(ids.includes("warning:diffpair-size:M3"), ids.join(", "));
  assert.ok(ids.includes("warning:mirror-flavour:M5"), ids.join(", "));
  assert.ok(ids.includes("warning:mirror-ratio:M5"), ids.join(", "));
  const fixed = circ([
    v("VDD", "vdd", 1.8),
    v("VINP", "inp", 0.9),
    v("VINN", "inn", 0.9),
    { id: "IB", source: "current", conn: { p: "vdd", n: "bias" }, dc: 1e-5 },
    nmos("M1", "bias", "bias", "0", "0", { w: 2, l: 1 }),
    nmos("M2", "tail", "bias", "0", "0", { w: 4, l: 1, nf: 2 }),
    nmos("M3", "o1", "inp", "tail", "0", { w: 4, l: 0.5 }),
    nmos("M4", "o2", "inn", "tail", "0", { w: 4, l: 0.5 }),
    pmos("M5", "o1", "o1", "vdd", "vdd", { w: 1, l: 0.5 }),
    pmos("M6", "o2", "o1", "vdd", "vdd", { w: 1, l: 0.5 }),
  ]);
  assert.equal(runAnalogLint({ circuit: fixed, pdk: sky }).findings.filter((x) => x.category === "matching").length, 0);
});

test("lint bulk ties and floating gates", () => {
  const c = circ([
    v("VDD", "vdd", 1.8),
    v("VIN", "in", 0.9),
    nmos("M1", "out", "in", "0", "mid"),
    pmos("M2", "out", "in", "vdd", "0"),
    pmos("M3", "x", "in", "x", "x"),
    nmos("M4", "out", "float", "0", "0"),
    { id: "C1", passive: "c", conn: { p: "float", n: "0" }, value: 1e-12 },
  ]);
  const r = runAnalogLint({ circuit: c, pdk: sky });
  const ids = rules(r);
  assert.ok(ids.includes("warning:bulk-nmos:M1"), ids.join(", "));
  assert.ok(ids.includes("warning:bulk-pmos:M2"), ids.join(", "));
  assert.ok(ids.includes("info:bulk-pmos-source:M3"), ids.join(", "));
  assert.ok(ids.includes("error:floating-gate:M4"), ids.join(", "));
  assert.ok(!ids.includes("error:floating-gate:M1"), "driven by VIN");
  assert.equal(r.findings.find((f) => f.rule === "floating-gate")!.category, "bias");
  // A port of a cell counts as driven.
  assert.ok(!rules(runAnalogLint({ circuit: c, pdk: sky, options: { ports: ["float"] } })).includes("error:floating-gate:M4"));
});

test("lint startup: a beta-multiplier loop without a startup path is flagged; adding one clears it", () => {
  const core: Instance[] = [
    v("VDD", "vdd", 1.8),
    nmos("M1", "gn", "gn", "0", "0", { w: 2, l: 1 }),
    nmos("M2", "gp", "gn", "s2", "0", { w: 8, l: 1 }),
    { id: "RS", passive: "r", conn: { p: "s2", n: "0" }, value: 1e4 },
    pmos("M3", "gn", "gp", "vdd", "vdd", { w: 4, l: 1 }),
    pmos("M4", "gp", "gp", "vdd", "vdd", { w: 4, l: 1 }),
  ];
  const r = runAnalogLint({ circuit: circ(core), pdk: sky });
  const st = r.findings.find((f) => f.rule === "startup");
  assert.ok(st, rules(r).join(", "));
  assert.equal(st!.severity, "warning");
  assert.deepEqual([...st!.devices!].sort(), ["M1", "M2", "M3", "M4"]);
  const withStartup = [...core, nmos("MS", "gp", "en", "0", "0"), v("VEN", "en", 0.5)];
  assert.equal(runAnalogLint({ circuit: circ(withStartup), pdk: sky }).findings.filter((f) => f.rule === "startup").length, 0);
  // A plain mirror (no loop) is not a startup risk.
  const mirror = circ([v("VDD", "vdd", 1.8), { id: "IB", source: "current", conn: { p: "vdd", n: "b" }, dc: 1e-5 }, nmos("M1", "b", "b", "0"), nmos("M2", "o", "b", "0"), v("VO", "o", 0.9)]);
  assert.equal(runAnalogLint({ circuit: mirror, pdk: sky }).findings.filter((f) => f.rule === "startup").length, 0);
});

function fakeLayout(widthNm: number, layer: "MET1" | "MET3" = "MET1"): LayoutCell {
  const rules = deriveRules(sky);
  return {
    name: "t",
    pdk: "sky130",
    lambda: rules.lambda,
    shapes: [
      { id: "r1", layer, x1: 0, y1: 0, x2: 20000, y2: widthNm, net: "out", role: "route" },
      { id: "r2", layer: "MET1", x1: 0, y1: 5000, x2: 20000, y2: 8000, net: "vdd", role: "rail" },
    ],
    labels: [],
    pins: [],
    devices: [],
    terminals: [],
    ports: [],
    bbox: { x1: 0, y1: 0, x2: 20000, y2: 8000 },
    rules,
    notes: [],
  };
}

test("lint EM: an under-sized metal trace on a current-carrying net is an error; a wide one passes", () => {
  const c = circ([v("VDD", "vdd", 1.8), v("VIN", "in", 1.8), nmos("M1", "out", "in", "0", "0", { w: 100, l: 0.15 }), { id: "RL", passive: "r", conn: { p: "vdd", n: "out" }, value: 1e3 }]);
  const op = [{ path: "M1", kind: "nmos" as const, values: [["id", 1.2e-3]] as [string, number][] }];
  // Without a package: the base limits scaled by the feature size, on every metal.
  const lim = emLimitsFor(fakeLayout(200));
  near(lim.MET1!, 1.0, 1e-12, "sky130 λ = 75 nm keeps the 1 mA/µm M1 default");
  near(lim.MET3!, 2.0, 1e-12, "M3 2 mA/µm");
  for (const l of ["MET4", "MET5", "TOPMETAL1", "TOPMETAL2"] as const) assert.ok(lim[l]! >= 2, `${l} has a limit`);
  // With the package: its own limits (sky130's tech LEF at 90 °C: met1, SKY130's MET2, 2.8 mA/µm),
  // and for the layers it gives none, the generic ones from each metal's stackup thickness moved
  // from 110 °C to the package's 90 °C (sky130's MET1 is the 0.1 µm local interconnect).
  const pk = emLimitsFor(fakeLayout(200), undefined, { pdk: sky });
  near(pk.MET1!, 0.25 * emDerating(90), 1e-12, "0.1 µm li × 2.5 mA/µm², at 90 °C");
  near(pk.MET2!, 2.8, 1e-9, "met1's DCCURRENTDENSITY");
  near(emLimitsFor(fakeLayout(200), undefined, { pdk: sky, temperature: 110 }).MET1!, 0.25, 1e-12, "the generic li1 limit at its own 110 °C");
  assert.ok(pk.TOPMETAL1! > pk.MET4! && pk.MET4! > pk.MET2!, "thicker metal carries more");
  const cuts = emCutLimitsFor(sky);
  for (const l of ["CONT", "VIA1", "VIA2", "VIA3", "VIA4", "TOPVIA1"] as const) assert.ok(cuts[l]! > 0, `${l} has a per-cut limit`);
  // Hotter wires carry less (Black's equation, Ea 0.9 eV, n = 2), colder ones more.
  const hot = emLimitsFor(fakeLayout(200), undefined, { pdk: sky, temperature: 125 });
  const cold = emLimitsFor(fakeLayout(200), undefined, { pdk: sky, temperature: 85 });
  near(hot.MET2! / pk.MET2!, emDerating(125, 90), 1e-12, "derated from the package's 90 °C to 125 °C");
  assert.ok(hot.MET2! < pk.MET2! && cold.MET2! > pk.MET2!);
  near(emDerating(110), 1, 1e-12, "no derating at the reference");
  near(emDerating(125), Math.exp((0.9 / (2 * 8.617333262e-5)) * (1 / 398.15 - 1 / 383.15)), 1e-12, "Black's equation");

  // At 110 °C, where the li1 limit is the generic 0.25 mA/µm.
  const bad = runAnalogLint({ circuit: c, pdk: sky, op, layout: fakeLayout(200), options: { temperature: 110 } });
  const f = bad.findings.find((x) => x.rule === "em-width" && x.net === "out");
  assert.ok(f, rules(bad).join(", "));
  assert.equal(f!.severity, "error");
  near(f!.limit!, 0.05e-3, 1e-12, "0.2 µm × 0.25 mA/µm");
  assert.match(f!.fix, /at least 6 µm/);
  // The gate net carries no DC current.
  assert.ok(!bad.findings.some((x) => x.category === "em" && x.net === "in"), "no EM finding on the gate net");
  const ok = runAnalogLint({ circuit: c, pdk: sky, op, layout: fakeLayout(8000) });
  assert.equal(ok.findings.filter((x) => x.category === "em").length, 0);
  // Explicit net currents and layer limits override the derived ones.
  const thick = runAnalogLint({ circuit: c, pdk: sky, netCurrents: { out: 1.2e-3 }, layout: fakeLayout(2000, "MET3") });
  assert.equal(thick.findings.filter((x) => x.category === "em").length, 0, "2 µm of 0.36 µm metal carries 1.8 mA");
  assert.ok(thick.checked.layout);
  const over = runAnalogLint({ circuit: c, pdk: sky, netCurrents: { out: 1.2e-3 }, layout: fakeLayout(1000, "MET3"), options: { emLimits: { MET3: 2 } } });
  assert.equal(over.findings.filter((x) => x.category === "em").length, 0, "an override of 2 mA/µm");
});

test("lint EM: a single via carrying a large current is an error, an array of cuts passes", () => {
  const c = circ([v("VDD", "vdd", 1.8), v("VIN", "in", 1.8), nmos("M1", "out", "in", "0", "0", { w: 100, l: 0.15 }), { id: "RL", passive: "r", conn: { p: "vdd", n: "out" }, value: 1e3 }]);
  const op = [{ path: "M1", kind: "nmos" as const, values: [["id", 1.2e-3]] as [string, number][] }];
  const withCuts = (n: number): LayoutCell => {
    const l = fakeLayout(8000);
    const cuts = Array.from({ length: n }, (_, k) => ({ id: `v${k}`, layer: "VIA2" as const, x1: k * 400, y1: 0, x2: k * 400 + 150, y2: 150, net: "out", role: "via" as const }));
    return { ...l, shapes: [...l.shapes, ...cuts] };
  };
  const one = runAnalogLint({ circuit: c, pdk: sky, op, layout: withCuts(1) });
  const f = one.findings.find((x) => x.rule === "em-cut" && x.net === "out");
  assert.ok(f, rules(one).join(", "));
  assert.equal(f!.severity, "error");
  const need = Math.ceil((1.2 * 1.25) / emCutLimitsFor(sky).VIA2!);
  assert.match(f!.fix, new RegExp(`at least ${need} `));
  const many = runAnalogLint({ circuit: c, pdk: sky, op, layout: withCuts(need) });
  assert.ok(!many.findings.some((x) => x.rule === "em-cut"), rules(many).join(", "));
});

test("lint EM: a clocked circuit that draws nothing at DC is told its switching current is not checked", () => {
  const clocked = circ([
    v("VDD", "vdd", 1.8),
    { id: "VCLK", source: "voltage", conn: { p: "clk", n: "0" }, pulse: { v1: 0, v2: 1.8, delay: 0, rise: 1e-10, fall: 1e-10, width: 5e-9, period: 1e-8 } },
    nmos("M1", "out", "clk", "0", "0"),
    pmos("M2", "out", "clk", "vdd", "vdd"),
  ]);
  const op = [{ path: "M1", kind: "nmos" as const, values: [["id", 1e-12]] as [string, number][] }, { path: "M2", kind: "pmos" as const, values: [["id", 1e-12]] as [string, number][] }];
  const r = runAnalogLint({ circuit: clocked, pdk: sky, op, layout: fakeLayout(8000) });
  const note = r.findings.find((x) => x.rule === "em-dc-basis");
  assert.ok(note, rules(r).join(", "));
  assert.equal(note!.severity, "info");
  assert.match(note!.message, /VCLK/);
  // A DC-biased circuit gets no such note.
  const dc = circ([v("VDD", "vdd", 1.8), v("VIN", "in", 1.8), nmos("M1", "out", "in", "0", "0"), { id: "RL", passive: "r", conn: { p: "vdd", n: "out" }, value: 1e3 }]);
  assert.ok(!runAnalogLint({ circuit: dc, pdk: sky, op: [{ path: "M1", kind: "nmos", values: [["id", 1e-3]] }], layout: fakeLayout(8000) }).findings.some((x) => x.rule === "em-dc-basis"));
});

test("lint input from plots: op net voltages, device op and transient waveforms; hierarchy is flattened", () => {
  assert.equal(vectorToNet("v(xb1.n3)"), "b1/n3");
  assert.equal(vectorToNet("v(out)"), "out");
  assert.equal(vectorToNet("v(m.xm1.msky130#body)"), null);
  const c = circ([v("VDD", "vdd", 1.8), v("VIN", "in", 2.4), nmos("M1", "out", "in", "0")]);
  const plots = [
    { name: "Operating Point", variables: [{ name: "v(vdd)" }, { name: "v(in)" }, { name: "v(out)" }], data: [Float64Array.of(1.8), Float64Array.of(2.4), Float64Array.of(0.1)] },
    { name: "Transient Analysis", variables: [{ name: "time" }, { name: "v(in)" }], data: [Float64Array.of(0, 1e-9), Float64Array.of(0, 2.4)] },
  ];
  const input = lintInputFromPlots(c, sky, plots);
  assert.equal(input.netVoltages!.in, 2.4);
  assert.equal(input.transient!.nets.in.length, 2);
  const r = runAnalogLint({ circuit: c, pdk: sky, ...input });
  assert.ok(rules(r).includes("error:soa-dc-vgs:M1"));
  assert.ok(rules(r).includes("error:soa-tran-vgs:M1"));
  const flat = flattenCircuit({ ...c, subcircuits: [{ name: "inv", ports: ["a", "y"], instances: [nmos("MN", "y", "a", "0")] }], instances: [...c.instances, { id: "B1", block: "inv", nets: ["in", "z"] }] });
  assert.ok(flat.some((f) => f.path === "B1/MN" && f.nets.d === "z" && f.nets.g === "in"));
});

// ---------- mismatch contributions ----------

test("mismatch contributions: Pelgrom σ per transistor, a gate source shifts Vth, shares add up to the whole", async () => {
  const mos = (id: string, device: string, d: string, g: string, s2: string, b: string, w: number, l: number, m = 1): Instance => ({ id, device, conn: { d, g, s: s2, b }, params: { w, l, m } });
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: "pair",
    ground: "0",
    instances: [
      mos("M1", "nfet_01v8", "x", "inp", "tail", "0", 4, 1),
      mos("M2", "nfet_01v8", "out", "inn", "tail", "0", 1, 0.5, 2),
      mos("M3", "pfet_01v8", "x", "x", "vdd", "vdd", 2, 2),
      { id: "R1", device: "res_generic_po", conn: { p: "out", n: "0" }, params: { w: 1, l: 10 } },
      { id: "B1", block: "buf", nets: ["out", "y"] },
    ],
    subcircuits: [{ name: "buf", ports: ["a", "y"], instances: [mos("M9", "nfet_01v8", "y", "a", "0", "0", 1, 1)] }],
    analyses: [{ type: "op" }],
  };
  const { devices, skipped } = mismatchDevices(circuit, sky);
  assert.deepEqual(devices.map((d) => d.id), ["M1", "M2", "M3", "B1/M9"], "traverses top-level and hierarchical subcircuit transistors");
  assert.deepEqual(skipped, [], "all PDK transistors in subcircuits are covered");
  // The package's AVt, measured from the foundry's mismatch models (tools/measure-avt.ts).
  const avt = findDevice(sky, "nfet_01v8").mismatch!.avt;
  assert.ok(avt > 3 && avt < 12, `an AVt of a few mV·µm for a 1.8 V device (${avt})`);
  near(devices[0].sigmaVth, (avt * 1e-3) / Math.sqrt(4), 1e-12, "σ = AVt/√(WL)");
  near(devices[1].sigmaVth, (avt * 1e-3) / Math.sqrt(1), 1e-12, "the multiplier counts as area");
  assert.equal(devices[0].avtSource, "package");
  assert.match(devices[0].avtMeasured ?? "", /Monte Carlo .* mismatch models/);
  assert.match(avtSources(devices)[0].text, /^nfet_01v8 [\d.]+ mV·µm \(measured from the PDK's mismatch models\)$/);
  const given = mismatchDevices(circuit, sky, { nmos: 5 }).devices;
  assert.equal(given[0].avt, 5);
  assert.equal(given[0].avtSource, "given");
  assert.equal(given[0].avtMeasured, undefined);
  assert.equal(given[2].avtSource, "package", "the override was for n-channel devices only");
  // Without a measured value (a device whose models carry no mismatch): the oxide estimate, labelled.
  const bare = { ...sky, devices: sky.devices.map((d) => ({ ...d, mismatch: undefined })) };
  const est = mismatchDevices(circuit, bare).devices;
  const guess = estimateAvt(1.95);
  assert.ok(guess > 2 && guess < 6, `an estimate of a few mV·µm for a 1.8 V device (${guess})`);
  assert.equal(est[0].avt, guess);
  assert.equal(est[0].avtSource, "estimate");
  assert.match(avtSources(est)[0].text, /estimated from the oxide: no measured value for this device, so confirm with Monte Carlo/);

  // A higher Vth on M1 is a lower gate voltage on it; on the p-channel M3 a higher one.
  const shifted = withVthShift(circuit, sky, { M1: 0.01, M3: 0.02 });
  const v1 = shifted.instances.find((i) => i.id === "VTH_M1") as { conn: { p: string; n: string }; dc: number };
  const m1 = shifted.instances.find((i) => i.id === "M1") as { conn: Record<string, string> };
  assert.equal(v1.conn.n, "inp");
  assert.equal(m1.conn.g, v1.conn.p, "the gate hangs off the shift source");
  assert.equal(v1.dc, -0.01);
  assert.equal((shifted.instances.find((i) => i.id === "VTH_M3") as { dc: number }).dc, 0.02);
  assert.ok(/^VVTH_M1 /m.test(buildNetlist(shifted, sky, {})), "it netlists as a voltage source");
  assert.equal(circuit.instances.length, 5, "the drawn circuit is left alone");

  // A linear stand-in for the simulator: the offset moves 1 V per volt of M1's gate, 2 per volt of M2's.
  const gateShift = (c: Circuit, id: string) => ((c.instances.find((i) => i.id === `VTH_${id}`) as { dc?: number } | undefined)?.dc ?? 0);
  const res = await runMismatchContribution(circuit, sky, (c) => ({ offset: gateShift(c, "M1") - 2 * gateShift(c, "M2") + 0 * gateShift(c, "M3"), gain: 100 }));
  assert.equal(res.evaluations, 9, "nominal plus ±σ for each of four transistors (including hierarchical B1/M9)");
  const rows = res.contributions.offset;
  near(rows.find((r) => r.id === "M1")!.sigma!, devices[0].sigmaVth, 1e-12, "M1: 1 × σVth");
  near(rows.find((r) => r.id === "M2")!.sigma!, 2 * devices[1].sigmaVth, 1e-12, "M2: 2 × σVth");
  assert.equal(rows.find((r) => r.id === "M3")!.share, 0);
  near(rows.reduce((a, r) => a + r.share, 0), 1, 1e-12, "the shares add up to the whole");
  near(res.total.offset!, Math.hypot(devices[0].sigmaVth, 2 * devices[1].sigmaVth), 1e-12, "root-sum-square total");
  assert.equal(rows[0].id, "M2", "largest first");
  assert.equal(res.total.gain, 0, "a metric mismatch does not move has no spread");

  // Hierarchical shift specializes only the target block instance, leaving siblings untouched.
  const twoBlocks: Circuit = {
    ...circuit,
    instances: [...circuit.instances, { id: "B2", block: "buf", nets: ["out", "y2"] }],
  };
  const hierShifted = withVthShift(twoBlocks, sky, { "B1/M9": 0.01 });
  const b1 = hierShifted.instances.find((i) => i.id === "B1") as { block: string };
  const b2 = hierShifted.instances.find((i) => i.id === "B2") as { block: string };
  assert.notEqual(b1.block, b2.block, "B1 gets its own specialized subcircuit while B2 keeps buf");
  const sub1 = hierShifted.subcircuits!.find((s) => s.name === b1.block)!;
  assert.ok(sub1.instances.some((i) => i.id === "VTH_B1_M9"));

  // A_beta support: withBetaShift emits a CCCS drain-current perturbation and combines with Vth variance.
  const betaShifted = withBetaShift(circuit, sky, { M1: 0.02 });
  assert.ok(betaShifted.instances.some((i) => i.id === "FBETA_M1" && "controlled" in i && i.gain === 0.02));
  assert.match(buildNetlist(betaShifted, sky, {}), /^FFBETA_M1 /m);
  const betaGain = (c: Circuit, id: string) => {
    const f = c.instances.find((i) => i.id === `FBETA_${id}`) as { gain?: number } | undefined;
    return f?.gain ?? 0;
  };
  const combined = await runMismatchContribution(
    circuit,
    sky,
    (c) => ({ offset: gateShift(c, "M1") + 0.5 * betaGain(c, "M1") }),
    { abeta: { nmos: 2 }, only: ["M1"] },
  );
  assert.equal(combined.evaluations, 5, "nominal + ±Vth + ±beta for M1");
  const m1c = combined.contributions.offset[0];
  const expectedBetaSigma = 0.5 * (0.02 / Math.sqrt(4));
  near(m1c.vthSigma!, devices[0].sigmaVth, 1e-12, "Vth component");
  near(m1c.betaSigma!, expectedBetaSigma, 1e-12, "beta component");
  near(m1c.sigma!, Math.hypot(devices[0].sigmaVth, expectedBetaSigma), 1e-12, "RSS combination of AVt and Abeta");

  // Evaluation errors are recorded in result.errors rather than silently swallowed.
  const seenErrors: string[] = [];
  const errSens = await runSensitivity(
    [{ name: "x", nominal: 1 }],
    ({ x }) => {
      if (x > 1) throw new Error("convergence failed");
      return { m: x };
    },
    { onError: (e) => seenErrors.push(e.message) },
  );
  assert.equal(errSens.errors.length, 1);
  assert.equal(errSens.errors[0].param, "x");
  assert.match(errSens.errors[0].message, /convergence failed/);
  assert.deepEqual(seenErrors, ["convergence failed"]);
});

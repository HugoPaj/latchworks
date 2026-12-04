import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk, listPdkIds } from "../core/pdk-node.ts";
import { cpwLineCell, lineEstimate, momCapCell, transformerBalunCell } from "../core/layout-rf.ts";
import { evalRationalFit, maxSingularValue, synthesizeTouchstoneSubckt, type TouchstoneData } from "../core/touchstone.ts";
import { buildSkinLadder, enforcePositiveDefiniteCouplings, extractRfParasitics, rfNetworkImpedance } from "../core/pex-rf.ts";
import { spiralInductorCell } from "../core/layout-rf.ts";
import { buildEmJob } from "../core/em-extract.ts";
import { stackLayer, stackupOf } from "../core/rf-stackup.ts";
import { matchTrajectory } from "../core/rf-match.ts";
import { bjtBaseResistance, injectPhaseNoise, mosGateResistance, voltageNoiseDensity, whiteDensity } from "../core/device-noise.ts";
import { buildNetlist, type Circuit } from "../core/netlist.ts";
import { runDrc, type LayoutCell } from "../core/layout.ts";

// ---------- 1. Microstrip return-path loss, MOM vertical C, transformer kEst, stub trajectory ----------

test("microstrip lineEstimate uses bottom ground plane sheet resistance, conductivity, and current crowding", () => {
  for (const id of listPdkIds()) {
    const pdk = loadPdk(id);
    const ms = cpwLineCell(pdk, { kind: "microstrip", widthUm: 10, lengthUm: 200, freqGhz: 10 });
    assert.deepEqual(runDrc(ms.layout), [], `${id}: microstrip DRC clean`);
    // Compare against the old bug (using top metal properties for return plane).
    const topLoss = lineEstimate({
      kind: "microstrip",
      w: 10,
      gap: 6,
      h: 4,
      er: 4.1,
      lengthUm: 200,
      rsOhmSq: 0.015,
      sigma: 3.5e7,
      t: 2e-6,
      fGhz: 10,
      groundW: 70,
    });
    const realLoss = lineEstimate({
      kind: "microstrip",
      w: 10,
      gap: 6,
      h: 4,
      er: 4.1,
      lengthUm: 200,
      rsOhmSq: 0.015,
      sigma: 3.5e7,
      t: 2e-6,
      retRsOhmSq: 0.12,
      retSigma: 2.5e7,
      retT: 0.4e-6,
      fGhz: 10,
      groundW: 70,
    });
    assert.ok(realLoss.lossDbPerMm > topLoss.lossDbPerMm * 2.5, `${id}: thin lower ground plane significantly raises microstrip loss (${realLoss.lossDbPerMm} vs ${topLoss.lossDbPerMm})`);
  }
});

test("MOM capacitor includes vertical inter-layer capacitance and stays DRC clean across PDKs", () => {
  for (const id of listPdkIds()) {
    const pdk = loadPdk(id);
    const oneLayer = momCapCell(pdk, { fingers: 10, lengthUm: 20, widthUm: 0.4, spacingUm: 0.4, layers: ["MET2"] });
    const threeLayers = momCapCell(pdk, { fingers: 10, lengthUm: 20, widthUm: 0.4, spacingUm: 0.4, layers: ["MET2", "MET3", "MET4"] });
    assert.deepEqual(runDrc(threeLayers.layout), [], `${id}: checkerboard MOM DRC clean`);
    // Three stacked layers at identical pitch must exceed 3× a single layer because of vertical inter-layer plate capacitance.
    assert.ok(
      threeLayers.estimate.cFf > oneLayer.estimate.cFf * 3.1,
      `${id}: 3-layer MOM (${threeLayers.estimate.cFf} fF) must include vertical C above 3×1-layer (${(oneLayer.estimate.cFf * 3).toFixed(2)} fF)`,
    );
  }
});

test("transformer kEst responds to spacing, topology/stackup, and turn-ratio asymmetry", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const tight = transformerBalunCell(pdk, { topology: "interleaved", spacingUm: 2, turnsPrimary: 2, turnsSecondary: 2, innerDiameterUm: 200 });
  const loose = transformerBalunCell(pdk, { topology: "interleaved", spacingUm: 8, turnsPrimary: 2, turnsSecondary: 2, innerDiameterUm: 200 });
  assert.ok(tight.estimate.kEst > loose.estimate.kEst, `tighter turn spacing must increase kEst (${tight.estimate.kEst} vs ${loose.estimate.kEst})`);
  const sym = transformerBalunCell(pdk, { topology: "stacked", turnsPrimary: 2, turnsSecondary: 2, innerDiameterUm: 120 });
  const asym = transformerBalunCell(pdk, { topology: "stacked", turnsPrimary: 3, turnsSecondary: 1, innerDiameterUm: 120 });
  assert.ok(sym.estimate.kEst > asym.estimate.kEst, `symmetric turns must couple better than 3:1 (${sym.estimate.kEst} vs ${asym.estimate.kEst})`);
});

test("matchTrajectory produces finite Smith coordinates for 0° short and 90° open stubs", () => {
  for (const el of [
    { kind: "stub-short" as const, z0: 50, thetaDeg: 0 },
    { kind: "stub-open" as const, z0: 50, thetaDeg: 90 },
  ]) {
    const tr = matchTrajectory({ re: 75, im: 25 }, [el], 5e9, 50, 24);
    assert.equal(tr.steps.length, 1);
    for (const z of tr.steps[0].z) {
      assert.ok(Number.isFinite(z.re) && Number.isFinite(z.im), `finite Z for ${el.kind} ${el.thetaDeg}°: ${JSON.stringify(z)}`);
    }
    for (const g of tr.steps[0].gamma) {
      assert.ok(Number.isFinite(g.re) && Number.isFinite(g.im), `finite Gamma for ${el.kind} ${el.thetaDeg}°: ${JSON.stringify(g)}`);
    }
    // End of a shorted/90°-open shunt stub is a short circuit (Gamma = -1).
    assert.ok(Math.abs(tr.end.re + 1) < 1e-6 && Math.abs(tr.end.im) < 1e-6, `expected short circuit at end, got ${JSON.stringify(tr.end)}`);
  }
});

// ---------- 2. Touchstone localized passivity enforcement ----------

test("synthesizeTouchstoneSubckt enforces passivity locally without corrupting DC passband S21", () => {
  // Causal passive 2-port: lowpass H(s) = 0.98/(1 + s/w_lp) + resonant bandpass peak near 5 GHz.
  // The sharp 5 GHz resonance overshoots ||S||_2 > 1 in the raw fit while DC is strictly passive.
  const freq = [1e6, 5e6, 2e7, 1e8, 5e8, 1e9, 2e9, 3e9, 4e9, 4.7e9, 4.9e9, 5.0e9, 5.1e9, 5.3e9, 6e9, 8e9, 10e9];
  const wlp = 2 * Math.PI * 15e9;
  const w0 = 2 * Math.PI * 5e9;
  const alpha = 0.03 * w0;
  const ts: TouchstoneData = {
    ports: 2,
    parameter: "S",
    format: "RI",
    z0: 50,
    freq,
    matrix: freq.map((f) => {
      const w = 2 * Math.PI * f;
      const d1 = 1 + (w / wlp) ** 2;
      const lp = { re: 0.98 / d1, im: (-0.98 * (w / wlp)) / d1 };
      const dr = alpha * alpha + w0 * w0 - w * w, di = 2 * alpha * w;
      const d2 = dr * dr + di * di;
      const bp = { re: (0.12 * 2 * alpha * w * di) / d2, im: (0.12 * 2 * alpha * w * dr) / d2 };
      let re = lp.re + bp.re, im = lp.im + bp.im;
      const m = Math.hypot(re, im);
      if (m > 0.995) { re *= 0.995 / m; im *= 0.995 / m; }
      const s21 = { re, im };
      const z = { re: 0, im: 0 };
      return [
        [z, s21],
        [s21, z],
      ];
    }),
    comments: [],
  };
  const synth = synthesizeTouchstoneSubckt(ts, "lpf_res");
  assert.equal(synth.passive, true, `expected passive fit, got maxSigma=${synth.maxSigma}`);
  assert.ok(synth.maxSigma <= 1 + 1e-4, `maxSigma=${synth.maxSigma} must be <= 1`);
  assert.ok(synth.warnings.some((w) => /perturbed locally/i.test(w)), `expected localized passivity warning, got ${JSON.stringify(synth.warnings)}`);
  // Verify DC S21 is preserved near 0.98 (not uniformly attenuated across the band).
  const s21Dc = evalRationalFit(synth.fits![1][0]!, 0);
  assert.ok(Math.abs(s21Dc.re - 0.98) < 0.005, `DC S21 should stay near 0.98, got ${s21Dc.re}`);
  // Also check inter-sample frequency right around 5 GHz stays passive.
  for (const fCheck of [4.95e9, 5.05e9, 5.0e9]) {
    const ev = (i: number, j: number) => (synth.fits![i][j] ? evalRationalFit(synth.fits![i][j]!, fCheck) : { re: 0, im: 0 });
    const mat = [
      [ev(0, 0), ev(0, 1)],
      [ev(1, 0), ev(1, 1)],
    ];
    assert.ok(maxSingularValue(mat) <= 1 + 2e-4, `inter-sample passivity at ${fCheck}: ||S||=${maxSingularValue(mat)}`);
  }
});

// ---------- 3. RF PEX Foster skin-effect ladder & positive-definite K-matrix ----------

test("RF PEX emits Foster RL skin-effect ladder matching Rdc at DC, R(f0) at f0, and growing above f0", () => {
  const lad = buildSkinLadder(2.0, 5.0, 2e-9, 10e9);
  assert.equal(lad.sections.length, 2);
  const net = { inductors: [{ name: "B1", a: "p", b: "n", rOhm: 5.0, lH: 2e-9, skin: lad }], mutuals: [], shunts: [], caps: [] };
  const zDc = rfNetworkImpedance(net, 1e3, "p", "n"); // near DC (1 kHz)
  const zF0 = rfNetworkImpedance(net, 10e9, "p", "n");
  const zHi = rfNetworkImpedance(net, 30e9, "p", "n");
  assert.ok(Math.abs(zDc.re - 2.0) < 1e-4, `near-DC R must match R_dc=2.0, got ${zDc.re}`);
  assert.ok(Math.abs(zF0.re - 5.0) < 1e-4, `R(10 GHz) must match 5.0, got ${zF0.re}`);
  assert.ok(zHi.re > zF0.re * 1.25, `R(30 GHz)=${zHi.re} must continue growing above R(10 GHz)=${zF0.re}`);
  const lAtF0 = zF0.im / (2 * Math.PI * 10e9);
  assert.ok(Math.abs(lAtF0 - 2e-9) / 2e-9 < 1e-4, `L(10 GHz) must match 2 nH, got ${lAtF0 * 1e9} nH`);

  // Verify real spiral extraction emits the Foster ladder in SPICE when skin effect is significant (20 GHz).
  const pdk = loadPdk("ihp-sg13g2");
  const sp = spiralInductorCell(pdk, { turns: 3, widthUm: 10 });
  const ex = extractRfParasitics(sp.layout, pdk, { fGhz: 20 });
  assert.ok(ex.branches[0].rOhm > ex.branches[0].rDcOhm * 1.05, "skin effect active at 20 GHz");
  assert.match(ex.subckt, /^RB1_dc /m, "emits DC resistor");
  assert.match(ex.subckt, /^RB1_sk1 /m, "emits Foster skin-effect section 1");
  assert.match(ex.subckt, /^LB1_sk1 /m, "emits Foster skin-effect inductor 1");
});

test("enforcePositiveDefiniteCouplings fixes non-PD mutual inductance matrices", () => {
  // 3 mutually coupled inductors with k12=0.8, k23=0.8, k13=-0.8 has eigenvalue 1 - 1.6 = -0.6 (non-PD!).
  const res = enforcePositiveDefiniteCouplings(
    ["B1", "B2", "B3"],
    [
      { a: "B1", b: "B2", mNh: 0.8, k: 0.8 },
      { a: "B2", b: "B3", mNh: 0.8, k: 0.8 },
      { a: "B1", b: "B3", mNh: -0.8, k: -0.8 },
    ],
  );
  assert.equal(res.shrunk, true);
  assert.ok(res.minEigenvalue < 0);
  // Re-checking the repaired couplings must now be strictly positive-definite!
  const recheck = enforcePositiveDefiniteCouplings(["B1", "B2", "B3"], res.couplings);
  assert.equal(recheck.shrunk, false);
  assert.ok(recheck.minEigenvalue >= 9e-4, `repaired min eigenvalue ${recheck.minEigenvalue} must be > 0`);
});

// ---------- 4. EM solver: openEMS skin-depth thickness mesh & narrow differential ports ----------

test("openEMS deck subdivides thick metal layers across z for skin depth and uses narrow L-shaped differential ports", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const sp = spiralInductorCell(pdk, { turns: 2, widthUm: 8 });
  const job = buildEmJob(sp.layout, pdk, { solver: "openems", fStartGhz: 1, fStopGhz: 20 });
  const xml = job.files.find((f) => f.name.endsWith("_p1.xml"))!.content;
  const zLine = /<ZLines[^>]*>([^<]+)<\/ZLines>/.exec(xml)?.[1] ?? "";
  const zs = zLine.split(",").map(Number);
  // Top metal on IHP SG13G2 is 3 µm thick (skin depth at 20 GHz ~ 0.65 µm < 3 µm): must have interior z lines!
  const topSol = sp.layout.shapes.find((s) => s.layer === "TOPMETAL2");
  assert.ok(topSol, "IHP spiral uses TOPMETAL2");
  const topZ = stackLayer(pdk, "TOPMETAL2", stackupOf(pdk));
  const interior = zs.filter((z) => z > topZ.zUm + 0.05 && z < topZ.zUm + topZ.thicknessUm - 0.05);
  assert.ok(interior.length >= 2, `expected >= 2 interior z-mesh lines inside 3 µm TOPMETAL2, got ${JSON.stringify(interior)}`);

  // Non-axis-aligned differential port must NOT span a wide 2D (ax..bx, ay..by) rectangle.
  const layout: LayoutCell = {
    ...sp.layout,
    pins: [
      { name: "p", net: "p", layer: "TOPMETAL2", x1: 0, y1: 0, x2: 4000, y2: 4000 },
      { name: "n", net: "n", layer: "TOPMETAL2", x1: 40_000, y1: 30_000, x2: 44_000, y2: 34_000 },
    ],
    ports: ["p", "n"],
  };
  const diffJob = buildEmJob(layout, pdk, {
    solver: "openems",
    fStartGhz: 1,
    fStopGhz: 10,
    ports: [{ name: "P1", plus: "p", minus: "n", z0: 100 }],
  });
  const py = diffJob.files.find((f) => f.name.endsWith("_openems.py"))!.content;
  const portMatch = /start=\[([^\]]+)\],\s*stop=\[([^\]]+)\]/.exec(py)!;
  const start = portMatch[1].split(",").map(Number);
  const stop = portMatch[2].split(",").map(Number);
  // Transverse width along Y must stay narrow (~4 µm = pin width), NOT 34 µm!
  assert.ok(Math.abs(stop[1] - start[1]) <= 6, `differential port Y-width should be narrow (<= 6 µm), got ${Math.abs(stop[1] - start[1])} µm`);
  assert.match(py, /BRIDGES = \[\n\s+\(\[/, "offset differential port emits a narrow PEC bridge");
});

// ---------- 5. Phase noise: MOS Rg + induced gate noise and BJT Rb thermal noise ----------

test("injectPhaseNoise injects MOSFET Rg thermal + induced gate noise and BJT Rb thermal noise", () => {
  const pdk = loadPdk("sky130");
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!;
  const npn = pdk.devices.find((d) => d.kind === "npn")!;
  const circ: Circuit = {
    format: "latchworks.circuit/0",
    name: "pn_rgrb",
    ground: "0",
    instances: [
      { id: "M1", device: nmos.id, conn: { d: "out", g: "in", s: "0", b: "0" }, params: { w: 10, l: 0.15, nf: 2, m: 1 } },
      { id: "Q1", device: npn.id, conn: Object.fromEntries(npn.pins.map((p) => [p.name, p.role === "collector" ? "out" : p.role === "base" ? "bias" : "0"])) },
    ],
    analyses: [{ type: "tran", step: 1e-11, stop: 1e-7 }],
  };
  const { circuit: noisy, injection } = injectPhaseNoise(circ, pdk, { fmax: 1e10, scale: 5, celsius: 27, stop: 1e-7 });
  assert.equal(injection.gateBase, 2, "both MOS Rg and BJT Rb noise injected");
  const nl = buildNetlist(noisy, pdk);

  const rg = mosGateResistance(pdk, nmos, circ.instances[0] as any);
  assert.ok(rg > 0);
  const mRg = /^Vpnrg_M1 in png_M1 dc 0 trnoise\(([^ ]+) ([^ ]+) 0 0\)/m.exec(nl)!;
  assert.ok(mRg, "MOS gate resistance thermal noise source emitted");
  const wantVg2 = (5 * voltageNoiseDensity(rg, 27)) ** 2;
  assert.ok(Math.abs(whiteDensity(Number(mRg[1]), Number(mRg[2])) - wantVg2) / wantVg2 < 1e-3, "Vpnrg PSD = 4kT·Rg·scale²");
  assert.match(nl, /^Bpnig_M1 in 0 I = /m, "MOS induced gate current noise emitted");

  const rb = bjtBaseResistance(npn, circ.instances[1] as any);
  assert.ok(rb > 0);
  const mRb = /^Vpnrb_Q1 pnib_Q1 pnibr_Q1 dc 0 trnoise\(([^ ]+) ([^ ]+) 0 0\)/m.exec(nl)!;
  assert.ok(mRb, "BJT base resistance thermal noise source emitted");
  const wantVb2 = (5 * voltageNoiseDensity(rb, 27)) ** 2;
  assert.ok(Math.abs(whiteDensity(Number(mRb[1]), Number(mRb[2])) - wantVb2) / wantVb2 < 1e-3, "Vpnrb PSD = 4kT·Rb·scale²");
});

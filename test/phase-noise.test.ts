// Phase noise from transient noise, without a simulator: what the run injects (every resistor,
// ideal or the package's, at any depth, and every transistor's thermal / shot and 1/f noise,
// core/device-noise.ts), the trnoise arithmetic, the measured noise in the packages
// (core/noise-measure.ts), and the band-pass phase extraction that keeps additive noise from
// folding onto the offsets (core/rf-phase-noise.ts). The same on real ngspice is in
// test/phase-noise-engine.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { buildNetlist, type Circuit } from "../core/netlist.ts";
import { ekvShape, ELECTRON, flickerDensity, genericMosNoise, injectPhaseNoise, mosNoise, pdkResistance, resistorNoiseDensity, trnoiseFromDensity, whiteDensity } from "../core/device-noise.ts";
import { copySpectra, coxFromGateCaps, fitSpectrum, mosLengths, noiseFromPoints, resistanceFit } from "../core/noise-measure.ts";
import { transientPhaseNoise } from "../core/rf-phase-noise.ts";
import { writeNoise } from "../tools/measure-noise.ts";
import { gaussian } from "./rf-cells.ts";

const close = (a: number, b: number, tol: number, what: string) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b} (±${tol})`);
const db = (x: number) => 10 * Math.log10(x);
const pdks = ["sky130", "gf180mcu", "ihp-sg13g2"].map((id) => loadPdk(id));

test("trnoise settings give the asked white and 1/f densities (ngspice's own formulas)", () => {
  const t = trnoiseFromDensity(2e-12, 5e9, { k: 3e-20, alpha: 0.9 });
  close(t.step, 1e-10, 1e-22, "step = 1/(2·fmax)");
  close(whiteDensity(t.rms, t.step), 4e-24, 1e-30, "white density");
  close(flickerDensity(t.amp!, t.step, t.alpha!, 1e4), 3e-20 / 1e4 ** 0.9, 1e-30, "1/f density at 10 kHz");
  // At α = 1 the 1/f density does not depend on the step: NAMP²/(π·f).
  close(flickerDensity(1, 1e-9, 1, 1e6), 1 / (Math.PI * 1e6), 1e-18, "1/(π f)");
  close(flickerDensity(1, 1e-12, 1, 1e6), 1 / (Math.PI * 1e6), 1e-18, "1/(π f), another step");
  assert.throws(() => trnoiseFromDensity(1e-12, 1e9, { k: 1, alpha: 2 }), /exponent/);
});

test("every transistor and resistor of every package carries measured noise", () => {
  for (const pdk of pdks) {
    for (const dev of pdk.devices) {
      if (!["nmos", "pmos", "npn", "pnp", "resistor"].includes(dev.kind)) continue;
      const n = dev.noise;
      assert.ok(n, `${pdk.id} ${dev.id} has no noise: run node tools/measure-noise.ts ${pdk.id} --write`);
      assert.match(n.measured, /^ngspice .* models at 27 °C/);
      if (dev.kind === "nmos" || dev.kind === "pmos") {
        assert.equal(n.kind, "mos");
        // The oxide capacitance the induced gate noise uses: from the models, 1.5 to 15 fF/µm² (thick to thin oxide).
        const cox = (n as { cox?: number }).cox;
        assert.ok(cox !== undefined && cox > 1.5e-15 && cox < 15e-15, `${pdk.id} ${dev.id} oxide capacitance ${cox}: run node tools/measure-noise.ts ${pdk.id} --write`);
        // 4kT·γ·gm with gm below its weak-inversion bound Id/UT and γ from ⅓ to 3: S_id within [0.001·2q·Id, 12·q·Id] (series resistance lowers it in wide devices at high current).
        // At the default size, from 10 nA to 100 µA per square.
        const w = dev.params.w.default, l = dev.params.l.default;
        for (const id of [1e-8, 1e-6, 1e-4].map((j) => (j * w) / l)) {
          const s = mosNoise(n as Extract<typeof n, { kind: "mos" }>, w, l, 1, id).thermal;
          assert.ok(s > 0.001 * 2 * ELECTRON * id && s < 12 * ELECTRON * id, `${pdk.id} ${dev.id}: S_id ${s} at ${id} A`);
        }
      } else if (dev.kind === "resistor") {
        assert.equal(n.kind, "resistor");
        const p = dev.params;
        const r = pdkResistance(n as Extract<typeof n, { kind: "resistor" }>, p.w.default, p.l.default, 1);
        assert.ok(r > 1 && r < 1e7, `${pdk.id} ${dev.id}: R ${r}`);
      } else assert.equal(n.kind, "bjt");
    }
  }
});

test("the MOS noise tables: read log-log between currents and lengths, scaled by width, extended below the lowest current", () => {
  const n = { kind: "mos" as const, ef: 1, celsius: 27, measured: "t", lengths: [
    { l: 0.2, j: [1e-8, 1e-6, 1e-4], th: [1e-27, 1e-25, 1e-23], fl: [1e-24, 1e-20, 1e-16] },
    { l: 2, j: [1e-8, 1e-6, 1e-4], th: [4e-27, 4e-25, 4e-23], fl: [4e-24, 4e-20, 4e-16] },
  ] };
  // On a point, per µm of width.
  close(mosNoise(n, 3, 0.2, 1, 3e-6).thermal, 3e-25, 1e-36, "on a point, W = 3");
  close(mosNoise(n, 1, 0.2, 2, 2e-6).thermal, 2e-25, 1e-36, "m = 2 is twice the width");
  // Log-log between currents and between lengths (√(0.2·2) = 0.632 µm is halfway in ln L).
  close(mosNoise(n, 1, 0.2, 1, 1e-7).thermal, 1e-26, 1e-36, "between currents");
  close(mosNoise(n, 1, Math.sqrt(0.4), 1, 1e-6).thermal, 2e-25, 1e-36, "halfway in ln L");
  close(mosNoise(n, 1, 0.1, 1, 1e-6).thermal, 1e-25, 1e-36, "below the shortest length: the shortest");
  // Below the lowest current: thermal ∝ j (shot noise), 1/f ∝ j² (gm²); above: the last slope.
  close(mosNoise(n, 1, 0.2, 1, 1e-10).thermal, 1e-29, 1e-40, "thermal ∝ j below");
  close(mosNoise(n, 1, 0.2, 1, 1e-10).flicker1Hz, 1e-28, 1e-39, "1/f ∝ j² below");
  close(mosNoise(n, 1, 0.2, 1, 1e-3).flicker1Hz, 1e-14, 1e-25, "the last slope above");
  close(mosNoise(n, 1, 0.2, 1, 1e-6, 127).thermal / mosNoise(n, 1, 0.2, 1, 1e-6, 27).thermal, 400.15 / 300.15, 1e-9, "thermal ∝ T");
  // The generic estimate: 2q·Id in weak inversion, ∝ √Id in strong, no 1/f.
  const g = genericMosNoise(1);
  close(mosNoise(g, 10, 1, 1, 1e-9).thermal, 2 * ELECTRON * 1e-9, 0.01 * 2 * ELECTRON * 1e-9, "2q·Id in weak inversion");
  close(mosNoise(g, 1, 1, 1, 4e-3).thermal / mosNoise(g, 1, 1, 1, 1e-3).thermal, 2, 0.06, "×2 for ×4 current in strong inversion");
  assert.equal(mosNoise(g, 1, 1, 1, 1e-4).flicker1Hz, 0);
  close(ekvShape(1e-12, 1e-6), 1e-12, 1e-15, "g → j in weak inversion");
});

test("a MOSFET is measured at five lengths within its limits and offered values", () => {
  const nmos = pdks[0].devices.find((d) => d.kind === "nmos")!;
  const ls = mosLengths(nmos);
  assert.equal(ls[0], nmos.params.l.default);
  assert.equal(ls.length, 5);
  assert.ok(ls.every((l, i) => i === 0 || l > ls[i - 1]) && ls[4] <= Math.max(10, nmos.params.l.default));
  const fixed = { ...nmos, params: { ...nmos.params, l: { ...nmos.params.l, choices: [0.5, 1] } } };
  assert.deepEqual(mosLengths(fixed), [0.5, 1]);
});

test("phase-noise injection: resistors and transistors at the top level and inside blocks, each with its own sources", () => {
  const pdk = pdks[0];
  const nmos = pdk.devices.find((d) => d.kind === "nmos" && d.noise?.kind === "mos" && d.noise.ef !== undefined)!;
  const npn = pdk.devices.find((d) => d.kind === "npn")!;
  const res = pdk.devices.find((d) => d.kind === "resistor" && d.noise)!;
  const pin = (dev: typeof nmos, role: string) => dev.pins.find((p) => p.role === role)!.name;
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: "t",
    ground: "0",
    subcircuits: [{
      name: "cell_blk",
      ports: ["a", "b"],
      instances: [
        { id: "R1", passive: "r", conn: { p: "a", n: "b" }, value: 2e3 },
        { id: "M1", device: nmos.id, conn: { [pin(nmos, "drain")]: "a", [pin(nmos, "gate")]: "a", [pin(nmos, "source")]: "b", [pin(nmos, "bulk")]: "b" }, params: { w: 2, l: 0.5 } },
        { id: "RP", device: res.id, conn: Object.fromEntries(res.pins.map((p) => [p.name, p.role === "plus" ? "a" : "b"])) },
      ],
    }],
    instances: [
      { id: "R1", passive: "r", conn: { p: "out", n: "0" }, value: 1e3 },
      { id: "X1", block: "cell_blk", nets: ["out", "0"] },
      { id: "X2", block: "cell_blk", nets: ["out", "0"] },
      { id: "Q1", device: npn.id, conn: Object.fromEntries(npn.pins.map((p) => [p.name, p.role === "collector" ? "out" : p.role === "base" ? "bias" : "0"])) },
      { id: "VB", source: "voltage", conn: { p: "bias", n: "0" }, dc: 0.7 },
    ],
    analyses: [{ type: "tran", step: 1e-11, stop: 1e-7 }],
  };
  const { circuit: noisy, injection } = injectPhaseNoise(circuit, pdk, { fmax: 1e10, scale: 10, celsius: 27, stop: 1e-7 });
  assert.equal(injection.resistors, 2, "the top-level resistor and the one in the block definition");
  assert.equal(injection.pdkResistors, 1);
  assert.equal(injection.mos, 1);
  assert.equal(injection.bjt, 1);
  assert.equal(injection.flicker, npn.noise?.kind === "bjt" && npn.noise.flicker ? 2 : 1);
  assert.deepEqual(injection.assumed, []);
  const net = buildNetlist(noisy, pdk, { corner: pdk.simulator.ngspice.defaultCorner });
  const sub = net.slice(net.indexOf(".subckt cell_blk"), net.indexOf(".ends", net.indexOf(".subckt cell_blk")));
  // Inside the block: the resistors' noise, the transistor's drain moved behind its 0 V sense and gate behind Rg thermal noise, the B-source between drain and source.
  assert.match(sub, /^Gpn_R1 a b pnu_R1 0 1$/m);
  assert.match(sub, /^Vpnu_R1 pnu_R1 0 dc 0 trnoise\(/m);
  assert.match(sub, /^Gpn_RP a b pnu_RP 0 1$/m);
  // Every noise is a voltage source's: ngspice stalls when current sources carry trnoise too.
  assert.doesNotMatch(net, /^I\S* .*trnoise/im);
  assert.match(sub, /^XM1 pnd_M1 png_M1 b b /m);
  assert.match(sub, /^Vpns_M1 a pnd_M1 dc 0$/m);
  assert.match(sub, /^Vpnrg_M1 a png_M1 dc 0 trnoise\(/m);
  assert.match(sub, /^Bpnig_M1 a b I = /m);
  assert.match(sub, /^Vpnw_M1 pnw_M1 0 dc 0 trnoise\(1 5e-11 0 0\)$/m);
  assert.match(sub, new RegExp(`^Vpnf_M1 pnf_M1 0 dc 0 trnoise\\(0 [^ ]+ ${(nmos.noise as { ef: number }).ef} 1\\)$`, "m"));
  // Unit noise times exp(½·ln S) read by pwl() over ln(|Id|/(W·m)).
  assert.match(sub, /^Bpn_M1 a b I = 10\*\(v\(pnw_M1\)\*exp\(pwl\(ln\(sqrt\(i\(Vpns_M1\)\*i\(Vpns_M1\)\+[^)]+\)\*0\.5\),.*\)\)\+v\(pnf_M1\)\*exp\(pwl\(/m);
  // The top level: its own resistor, the bipolar's collector and base sensed, Rb thermal noise, shot noise on both.
  const top = net.slice(net.lastIndexOf(".ends"));
  assert.match(top, /^Gpn_R1 out 0 pnu_R1 0 1$/m);
  assert.match(top, /^Vpnsc_Q1 out pnic_Q1 dc 0$/m);
  assert.match(top, /^Vpnsb_Q1 bias pnib_Q1 dc 0$/m);
  assert.match(top, /^Vpnrb_Q1 pnib_Q1 pnibr_Q1 dc 0 trnoise\(/m);
  assert.match(top, /^Bpnc_Q1 out 0 I = /m);
  assert.match(top, /^Bpnb_Q1 bias 0 I = /m);
  // The resistor's density: 4kT/R, times the scale, in rms over the band.
  const m = /^Vpnu_R1 pnu_R1 0 dc 0 trnoise\(([^ ]+) ([^ ]+) 0 0\)/m.exec(top)!;
  close(whiteDensity(Number(m[1]), Number(m[2])), (10 * resistorNoiseDensity(1e3)) ** 2, 1e-3 * (10 * resistorNoiseDensity(1e3)) ** 2, "4kT/R × scale²");
  // The PDK resistor's density comes from its measured resistance.
  const rp = /^Vpnu_RP pnu_RP 0 dc 0 trnoise\(([^ ]+) ([^ ]+) 0 0\)/m.exec(sub)!;
  const r = pdkResistance(res.noise as Extract<typeof res.noise, { kind: "resistor" }>, res.params.w.default, res.params.l.default, 1);
  close(whiteDensity(Number(rp[1]), Number(rp[2])), (10 * resistorNoiseDensity(r)) ** 2, 1e-3 * (10 * resistorNoiseDensity(r)) ** 2, "4kT/R of the package resistor");
  // The 1/f sources' sample count is bounded.
  assert.ok(injection.flickerFmaxHz! <= 1e10);
  // Off: resistors only.
  const quiet = injectPhaseNoise(circuit, pdk, { fmax: 1e10, scale: 1, celsius: 27, stop: 1e-7, devices: false }).injection;
  assert.deepEqual([quiet.resistors, quiet.pdkResistors, quiet.mos, quiet.bjt, quiet.flicker], [2, 1, 0, 0, 0]);
  const noFlicker = injectPhaseNoise(circuit, pdk, { fmax: 1e10, scale: 1, celsius: 27, stop: 1e-7, flicker: false }).injection;
  assert.equal(noFlicker.flicker, 0);
});

test("a transistor without measured noise gets the generic estimate and the result says so", () => {
  const pdk = structuredClone(pdks[0]);
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!;
  delete nmos.noise;
  const circuit: Circuit = { format: "latchworks.circuit/0", name: "t", ground: "0", instances: [{ id: "M1", device: nmos.id, conn: { d: "a", g: "a", s: "0", b: "0" } }], analyses: [] };
  const { injection } = injectPhaseNoise(circuit, pdk, { fmax: 1e10, scale: 1, celsius: 27, stop: 1e-7 });
  assert.equal(injection.mos, 1);
  assert.equal(injection.flicker, 0);
  assert.match(injection.assumed.join(" "), new RegExp(`${nmos.id}: no measured noise.*measure-noise`));
});

test("the oxide capacitance is the slope of Cgg against length, and a package without one is said to be assumed", () => {
  // Cgg = Cox·W·L plus 3 fF of overlap: the slope leaves the overlap out; one length alone cannot.
  const cgg = (l: number) => 8e-15 * 2 * l + 3e-15;
  assert.equal(coxFromGateCaps(2, [{ l: 0.5, cgg: cgg(0.5) }, { l: 2, cgg: cgg(2) }, { l: 5, cgg: -cgg(5) }]), 8e-15);
  assert.ok(coxFromGateCaps(2, [{ l: 0.5, cgg: cgg(0.5) }])! > 8e-15);
  assert.equal(coxFromGateCaps(2, [{ l: 1, cgg: NaN }]), null);
  const pdk = structuredClone(pdks[0]);
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!;
  const circuit: Circuit = { format: "latchworks.circuit/0", name: "t", ground: "0", instances: [{ id: "M1", device: nmos.id, conn: { d: "a", g: "a", s: "0", b: "0" } }], analyses: [] };
  const o = { fmax: 1e10, scale: 1, celsius: 27, stop: 1e-7 };
  const withCox = injectPhaseNoise(circuit, pdk, o);
  assert.deepEqual(withCox.injection.assumed, []);
  const gateNoise = (c: Circuit) => (c.instances.find((i) => i.id === "pnig_M1") as { expr: string }).expr;
  // Half the capacitance: the induced gate current (∝ Cgs) falls by ln 2 in every table entry.
  const stored = (nmos.noise as { cox: number }).cox;
  (nmos.noise as { cox?: number }).cox = stored / 2;
  assert.notEqual(gateNoise(injectPhaseNoise(circuit, pdk, o).circuit), gateNoise(withCox.circuit));
  delete (nmos.noise as { cox?: number }).cox;
  assert.match(injectPhaseNoise(circuit, pdk, o).injection.assumed.join(" "), new RegExp(`${nmos.id}: induced gate noise with an assumed oxide capacitance of 10 fF/µm².*measure-noise`));
});

test("noise fits: a spectrum's white and 1/f parts, a resistor's sheet and end resistance, a bipolar's base 1/f", () => {
  const f = Array.from({ length: 19 }, (_, i) => 10 ** (i / 2));
  const s = f.map((x) => 3e-24 + 2e-17 / x ** 0.85);
  const fit = fitSpectrum(f, s);
  close(fit.e, 0.85, 0.011, "exponent");
  close(fit.sw, 3e-24, 3e-26, "white");
  close(fit.k, 2e-17, 4e-19, "1/f");
  const sizes = [{ w: 0.5, l: 5 }, { w: 0.5, l: 20 }, { w: 2, l: 5 }, { w: 2, l: 20 }];
  const r = resistanceFit(sizes, sizes.map((z) => (300 * z.l + 50) / (z.w - 0.04)));
  close(r.rsh, 300, 0.5, "rsh");
  close(r.rc, 50, 1, "rc");
  close(r.dw, 0.04, 0.002, "dw");
  // Bipolar base 1/f: kf·Ib^af read back.
  const npn = pdks[0].devices.find((d) => d.kind === "npn")!;
  const pts = [1e-8, 1e-7, 1e-6, 1e-5].map((ib) => ({ control: 0.7, current: ib, collector: 100 * ib, sw: 2 * ELECTRON * ib, k: 1e-12 * ib ** 1.6, e: 1 }));
  const bjt = noiseFromPoints(npn, pts, "test").noise as { flicker: { kf: number; af: number } };
  close(bjt.flicker.af, 1.6, 1e-6, "af");
  close(Math.log10(bjt.flicker.kf), -12, 1e-6, "kf");
});

test("copySpectra sums each copy's own sources and leaves out those rising with frequency", () => {
  const f = [1, 1e3, 1e6, 1e9];
  const plot = {
    variables: [{ name: "frequency" }, { name: "onoise.m.xpnq0.mx.id" }, { name: "onoise.m.xpnq0.mx.rbpd" }, { name: "onoise.m.xpnq0.mx" }, { name: "onoise_q.xpnq1.qx_ib" }, { name: "onoise_q.xpnq1.qx" }, { name: "onoise_spectrum" }],
    data: [f, [2e-12, 2e-12, 2e-12, 2e-12], [1e-15, 1e-15, 1e-14, 1e-12], [3e-12, 3e-12, 3e-12, 3e-12], [1e-13, 1e-13, 1e-13, 1e-13], [9, 9, 9, 9], [5, 5, 5, 5]],
  };
  const { s } = copySpectra(plot, 2);
  close(s[0][0], 4e-24, 1e-36, "copy 0: the channel only (body resistor rises, totals are not leaves)");
  close(s[1][0], 1e-26, 1e-38, "copy 1: bipolar names with underscores");
});

test("measure-noise writes one line per device, after the mismatch line, and replaces it on a rerun", () => {
  const text = `{\n  "devices": [\n    {\n      "id": "n1",\n      "kind": "nmos",\n      "mismatch": {"avt":5},\n      "label": "N"\n    },\n    {\n      "id": "r1",\n      "kind": "resistor",\n      "label": "R"\n    }\n  ]\n}\n`;
  const noise = { kind: "resistor" as const, resistance: { rsh: 1, rc: 2, dw: 0 }, celsius: 27, measured: "x" };
  const once = writeNoise(text, { pdk: "p", results: [{ device: "r1", noise, points: [], quality: "", stored: null }, { device: "n1", noise: genericMosNoise(1), points: [], quality: "", stored: null }], errors: [] });
  const twice = writeNoise(once, { pdk: "p", results: [{ device: "r1", noise: { ...noise, measured: "y" }, points: [], quality: "", stored: null }], errors: [] });
  const parsed = JSON.parse(twice);
  assert.equal(parsed.devices[1].noise.measured, "y");
  assert.equal(parsed.devices[0].mismatch.avt, 5);
  assert.equal(parsed.devices[0].noise.kind, "mos");
  assert.match(once, /"mismatch": \{"avt":5\},\n {6}"noise": /);
  assert.equal(twice.match(/"noise"/g)!.length, 2);
});

test("band-pass phase extraction: additive wideband noise no longer folds onto the offsets", () => {
  // A 1 GHz carrier whose phase is a random walk (L = D/(2πΔf)²) under white additive noise
  // up to 100·f0. Read raw, the crossings fold all of it below f0/2: a floor about
  // 10·log10(fs/f0) dB above the true additive phase noise.
  const g = gaussian(11);
  const f0 = 1e9, per = 200, cycles = 5000, D = 1e3, A = 0.8, sigma = 1.41e-3 * A;
  const dt = 1 / (f0 * per);
  const n = per * cycles;
  const time = new Float64Array(n);
  const wave = new Float64Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    time[i] = i * dt;
    wave[i] = A * Math.sin(2 * Math.PI * f0 * time[i] + ph) + sigma * g();
    ph += Math.sqrt(D * dt) * g();
  }
  const offsets = [1e7, 1e8, 3e8];
  const theory = (o: number) => db(D / (2 * Math.PI * o) ** 2);
  // The additive noise's own phase noise (half its density over the carrier power): what an analyser shows.
  const additive = db((sigma * sigma * 2 * dt) / (2 * A * A / 2) / 2);
  const both = (o: number) => db(10 ** (theory(o) / 10) + 10 ** (additive / 10));
  const bp = transientPhaseNoise(time, wave, { from: 0, offsets });
  assert.equal(bp.extraction.method, "bandpass");
  for (const a of bp.at) close(a.dbcHz, both(a.offset), 1.5, `band-pass L(${a.offset})`);
  const raw = transientPhaseNoise(time, wave, { from: 0, offsets, filter: false });
  assert.equal(raw.extraction.method, "crossings");
  assert.match(raw.warnings.join(" "), /fold/);
  const at3 = raw.at.find((a) => a.offset === 3e8)!.dbcHz;
  assert.ok(at3 > theory(3e8) + 5, `the raw crossings show the folded floor: ${at3} vs ${theory(3e8)}`);
  // Jitter is read from the crossings either way (what an oscilloscope reads).
  assert.equal(bp.jitter.periodRms, raw.jitter.periodRms);
});

test("the result says what was modelled, and warns when the noise bandwidth is below 2·f0", () => {
  const f0 = 1e8, per = 50, cycles = 2000;
  const time = Float64Array.from({ length: per * cycles }, (_, i) => i / (f0 * per));
  const g = gaussian(5);
  let ph = 0;
  const wave = Float64Array.from(time, (t) => {
    ph += 1e-4 * g();
    return Math.sin(2 * Math.PI * f0 * t + ph);
  });
  const injection = { resistors: 0, pdkResistors: 0, mos: 4, bjt: 0, flicker: 4, fmaxHz: 1.5e8, flickerFmaxHz: 1e6, extraDensity: null, scale: 1, assumed: [], skipped: [] };
  const r = transientPhaseNoise(time, wave, { from: 0, injection });
  assert.equal(r.injection?.mos, 4);
  assert.match(r.warnings.join(" "), /below twice the oscillation frequency/);
  assert.match(r.warnings.join(" "), /1\/f sources stop at/);
  const none = transientPhaseNoise(time, wave, { from: 0, injection: { ...injection, mos: 0, flicker: 0, fmaxHz: 1e10, flickerFmaxHz: null } });
  assert.match(none.warnings.join(" "), /Nothing in the circuit had noise/);
});

test("a package spiral inductor's loss is noise: its model as a block, 4kT/R across each of its resistors, its couplings kept", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const coil = { id: "LT", device: "inductor3", conn: { la: "p", lb: "n", lc: "vdd", sub: "0" }, params: { w: 6, s: 2.1, d: 150, nr: 4 } };
  const circuit: Circuit = {
    name: "tank",
    subcircuits: [{ name: "cell_half", ports: ["a"], instances: [{ id: "L2", device: "inductor2", conn: { la: "a", lb: "0", sub: "0" } }] }],
    instances: [coil, { id: "X1", block: "cell_half", nets: ["p"] }, { id: "X2", block: "cell_half", nets: ["n"] }, { id: "VDD", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 1.2 }],
    analyses: [{ type: "tran", step: 1e-12, stop: 1e-8 }],
  };
  const { circuit: noisy, injection } = injectPhaseNoise(circuit, pdk, { fmax: 1e11, scale: 1, celsius: 27, stop: 1e-8 });
  assert.deepEqual([injection.inductors, injection.resistors, injection.pdkResistors], [2, 0, 0], "the coil at the top and the one in the block's definition, not their resistors one by one");
  assert.deepEqual(injection.skipped, []);
  const net = buildNetlist(noisy, pdk, { corner: pdk.simulator.ngspice.defaultCorner });
  const head = /^\.subckt (lw_inductor3_\S+_pn) p n ct sub$/m.exec(net);
  assert.ok(head, net.slice(0, 2000));
  const sub = net.slice(head.index, net.indexOf(".ends", head.index));
  const rs = sub.split("\n").filter((l) => /^R/.test(l));
  assert.ok(rs.length > 4);
  for (const r of rs) {
    const [name, a, b] = r.split(/\s+/);
    assert.match(sub, new RegExp(`^Gpn_${name.slice(1)} ${a} ${b} pnu_${name.slice(1)} 0 1$`, "m"), `noise across ${name}`);
  }
  assert.match(sub, /^K1 LB1 LB2 /m);
  assert.match(net, new RegExp(`^XLT p n vdd 0 ${head[1]}$`, "m"));
  // One definition per size, however many placements.
  assert.equal(net.match(/^\.subckt lw_inductor2_\S+_pn /gm)?.length, 1);
});

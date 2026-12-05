// Unit tests for Track 4 (tapeout and ecosystem integration): Touchstone .sNp I/O and the
// synthesized S-parameter SPICE model, LEF 5.8 abstracts, Liberty NLDM libraries, the
// dependency-free ZIP / SHA-256 helpers and the one-click shuttle tapeout bundle.
// No simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { readGds, validateGds } from "../core/gds.ts";
import { generateLayoutFromCell, runLvs, type LayoutCell } from "../core/layout.ts";
import { characterizeLibertyAnalytical, generateLef, generateLiberty, lefLayerName, lookupTable, parseLef, parseLiberty, type LibertyLibrary } from "../core/macro-char.ts";
import type { Circuit } from "../core/netlist.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk, PdkDevice } from "../core/pdk.ts";
import { buildTapeoutBundle, cellPinDirections, crc32, packZip, resolveShuttle, sha256Hex, unpackZip } from "../core/tapeout.ts";
import {
  checkTouchstonePassivity,
  evalRationalFit,
  fitRational,
  formatTouchstone,
  maxSingularValue,
  parseTouchstone,
  rfResultToTouchstone,
  summarizeRf,
  synthesizeTouchstoneSubckt,
  touchstoneToRfResult,
  touchstoneToSpiceSubckt,
  type RfResult,
} from "../core/touchstone.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));
const close = (a: number, b: number, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));

// ---------- Touchstone ----------

const S2P_V1_MA = `! Example 2-port (v1.1, MA, MHz)
# MHZ S MA R 50
100 0.5 -30 2.0 120 0.05 60 0.6 -45
200 0.45 -50 1.8 100 0.06 55 0.55 -60
! noise parameters
100 1.2 0.3 45 0.4
200 1.4 0.28 60 0.38
`;

test("Touchstone v1.1 2-port MA/MHz: S11 S21 S12 S22 order, units, comments and noise data", () => {
  const ts = parseTouchstone(S2P_V1_MA);
  assert.equal(ts.version, "1.1");
  assert.equal(ts.ports, 2);
  assert.equal(ts.z0, 50);
  assert.deepEqual(ts.freq, [100e6, 200e6]);
  const m = ts.matrix[0];
  const mag = (c: { re: number; im: number }) => Math.hypot(c.re, c.im);
  const ang = (c: { re: number; im: number }) => (Math.atan2(c.im, c.re) * 180) / Math.PI;
  assert.ok(close(mag(m[0][0]), 0.5) && close(ang(m[0][0]), -30));
  assert.ok(close(mag(m[1][0]), 2.0) && close(ang(m[1][0]), 120), "second pair is S21");
  assert.ok(close(mag(m[0][1]), 0.05) && close(ang(m[0][1]), 60), "third pair is S12");
  assert.ok(close(mag(m[1][1]), 0.6));
  assert.equal(ts.noise?.length, 2);
  assert.ok(close(ts.noise![1].freq, 200e6) && close(ts.noise![1].nfminDb, 1.4) && close(mag(ts.noise![1].gammaOpt), 0.28));
  assert.ok(ts.comments.includes("Example 2-port (v1.1, MA, MHz)"));
});

test("Touchstone RI / MA / DB and HZ / MHZ / GHZ formats round-trip to the same numbers", () => {
  const ts = parseTouchstone(S2P_V1_MA);
  for (const format of ["RI", "MA", "DB"] as const) {
    for (const freqUnit of ["HZ", "MHZ", "GHZ"] as const) {
      for (const version of ["1.1", "2.0"] as const) {
        const text = formatTouchstone(ts, { format, freqUnit, version });
        assert.match(text, new RegExp(`# ${freqUnit} S ${format} R 50`));
        const back = parseTouchstone(text);
        assert.equal(back.version, version);
        assert.equal(back.ports, 2);
        back.freq.forEach((f, k) => assert.ok(close(f, ts.freq[k]), `${format}/${freqUnit}: f`));
        for (let k = 0; k < 2; k++)
          for (let i = 0; i < 2; i++)
            for (let j = 0; j < 2; j++) {
              assert.ok(close(back.matrix[k][i][j].re, ts.matrix[k][i][j].re, 1e-9), `${format}/${freqUnit}/${version} S${i + 1}${j + 1} re`);
              assert.ok(close(back.matrix[k][i][j].im, ts.matrix[k][i][j].im, 1e-9), `${format}/${freqUnit}/${version} S${i + 1}${j + 1} im`);
            }
        assert.equal(back.noise?.length, 2, `${format}/${freqUnit}/${version}: noise kept`);
      }
    }
  }
});

test("Touchstone v2.0 keywords: [Two-Port Data Order] 12_21 vs 21_12, [Reference], [Matrix Format] Lower", () => {
  const v2 = `[Version] 2.0
# GHZ S RI R 50
[Number of Ports] 2
[Two-Port Data Order] 12_21
[Number of Frequencies] 1
[Reference] 50 75
[Network Data]
1.5 0.1 0.0 0.2 0.0 0.3 0.0 0.4 0.0
[End]
`;
  const a = parseTouchstone(v2);
  assert.equal(a.version, "2.0");
  assert.deepEqual(a.z0s, [50, 75]);
  assert.equal(a.freq[0], 1.5e9);
  assert.equal(a.matrix[0][0][1].re, 0.2, "12_21: second pair is S12");
  assert.equal(a.matrix[0][1][0].re, 0.3);
  const b = parseTouchstone(v2.replace("12_21", "21_12"));
  assert.equal(b.matrix[0][1][0].re, 0.2, "21_12: second pair is S21");
  const lower = parseTouchstone(`[Version] 2.0
# HZ S RI R 50
[Number of Ports] 3
[Matrix Format] Lower
[Network Data]
1e9 0.1 0 0.2 0 0.3 0 0.4 0 0.5 0 0.6 0
[End]
`);
  assert.equal(lower.ports, 3);
  assert.equal(lower.matrix[0][0][1].re, 0.2);
  assert.equal(lower.matrix[0][1][0].re, 0.2, "lower triangle mirrored");
  assert.equal(lower.matrix[0][2][2].re, 0.6);
});

test("Touchstone .s1p and 4-port row-major multi-line records", () => {
  const s1 = parseTouchstone("# GHZ S DB R 50\n1 -20 90\n2 -10 -90\n");
  assert.equal(s1.ports, 1);
  assert.ok(close(Math.hypot(s1.matrix[0][0][0].re, s1.matrix[0][0][0].im), 0.1));
  assert.ok(close(s1.matrix[1][0][0].im, -Math.pow(10, -10 / 20)));
  // 4-port: 4 pairs per line, row-major.
  const vals = Array.from({ length: 16 }, (_, q) => `${(q + 1) / 100} 0`);
  const rows = [0, 1, 2, 3].map((i) => vals.slice(4 * i, 4 * i + 4).join(" "));
  const s4 = parseTouchstone(`# HZ S RI R 50\n1e9 ${rows[0]}\n${rows[1]}\n${rows[2]}\n${rows[3]}\n`, 4);
  assert.equal(s4.ports, 4);
  assert.ok(close(s4.matrix[0][0][1].re, 0.02) && close(s4.matrix[0][1][0].re, 0.05) && close(s4.matrix[0][3][3].re, 0.16));
  const again = parseTouchstone(formatTouchstone(s4), 4);
  assert.deepEqual(again.matrix, s4.matrix);
  assert.throws(() => parseTouchstone("# GHZ S RI R 50\n1 0 0 0\n"), /ports|divide/);
});

/** Ideal 6 dB matched pi attenuator in 50 ohm: S11 = S22 = 0, S21 = S12 = 0.5. */
function attenuator(n = 5): RfResult {
  const freq = Float64Array.from({ length: n }, (_, k) => 1e8 * Math.pow(10, k / 2));
  const c = (re: number, im = 0) => ({ re: new Float64Array(n).fill(re), im: new Float64Array(n).fill(im) });
  return { freq, ports: 2, z0: 50, s: [[c(0.01, 0.02), c(0.5)], [c(0.5), c(0.02, -0.01)]] };
}

test("rfResultToTouchstone <-> touchstoneToRfResult round-trip computes Smith Z, VSWR, return loss, K and mu", () => {
  const rf = attenuator();
  const text = rfResultToTouchstone(rf);
  assert.match(text, /^! Written by Latchworks/m);
  const back = touchstoneToRfResult(parseTouchstone(text));
  assert.equal(back.ports, 2);
  for (let k = 0; k < rf.freq.length; k++) {
    assert.ok(close(back.freq[k], rf.freq[k], 1e-12));
    for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) assert.ok(close(back.s[i][j].re[k], rf.s[i][j].re[k], 1e-11) && close(back.s[i][j].im[k], rf.s[i][j].im[k], 1e-11));
  }
  const m = back.metrics!;
  // Z = 50 (1 + G) / (1 - G) with G = 0.01 + 0.02j.
  const g = { re: 0.01, im: 0.02 };
  const d = (1 - g.re) ** 2 + g.im ** 2;
  assert.ok(close(m.zIn[0].re[0], (50 * (1 - g.re * g.re - g.im * g.im)) / d, 1e-9));
  assert.ok(close(m.returnLossDb[0][0], -20 * Math.log10(Math.hypot(0.01, 0.02)), 1e-9));
  assert.ok(m.vswr[0][0] > 1 && m.vswr[0][0] < 1.1);
  assert.ok(m.twoPort!.k[0] > 1 && m.twoPort!.mu[0] > 1, "attenuator is unconditionally stable");
  const s = summarizeRf(back);
  assert.ok(close(s.s21DbAt!.fmin, 20 * Math.log10(0.5), 1e-9));
  assert.ok(s.minK! > 1);
});

test("rational fit and touchstoneToSpiceSubckt synthesize a valid ngspice subcircuit", () => {
  // Single-pole low-pass S21 = 0.8 / (1 + j f / 1 GHz).
  const freq = Array.from({ length: 31 }, (_, k) => 1e7 * Math.pow(10, k / 10));
  const h = (f: number) => {
    const den = 1 + (f / 1e9) ** 2;
    return { re: 0.8 / den, im: (-0.8 * (f / 1e9)) / den };
  };
  const fit = fitRational(freq, freq.map(h));
  assert.ok(fit.maxError < 2e-3, `fit error ${fit.maxError}`);
  const mid = evalRationalFit(fit, 1e9);
  assert.ok(Math.abs(mid.re - 0.4) < 3e-3 && Math.abs(mid.im + 0.4) < 3e-3);

  const ts = parseTouchstone(rfResultToTouchstone(attenuator()));
  const sub = touchstoneToSpiceSubckt(ts, "atten 6dB");
  assert.match(sub, /^\.subckt atten_6dB p1 p2$/m);
  assert.match(sub, /^\.ends atten_6dB$/m);
  assert.match(sub, /^Vs1 p1 q1 0$/m);
  assert.match(sub, /^Bu2 u2 0 V = V\(p2\) \+ 50 \* I\(Vs2\)$/m);
  assert.match(sub, /^Bn1 n1 0 V = /m);
  // Every element line names a known element type.
  const body = sub.split("\n").filter((l) => l && !l.startsWith("*") && !l.startsWith("."));
  for (const l of body) assert.match(l, /^[VRBGC]\S* /, l);
});

test("resonant complex-conjugate pole fit and Touchstone passivity verification/clamping", () => {
  // High-Q resonant bandpass transfer S21(s) = (2*zeta*wn*s) / (s^2 + 2*zeta*wn*s + wn^2), f0 = 2 GHz, Q = 10 (zeta = 0.05).
  const f0 = 2e9;
  const wn = 2 * Math.PI * f0;
  const zeta = 0.05;
  const freq = Array.from({ length: 41 }, (_, k) => 0.5e9 + (k * 3e9) / 40);
  const bp = (f: number) => {
    const w = 2 * Math.PI * f;
    const dr = wn * wn - w * w;
    const di = 2 * zeta * wn * w;
    const d2 = dr * dr + di * di;
    // (j * 2*zeta*wn*w) * (dr - j*di) / d2 = (2*zeta*wn*w*di + j*2*zeta*wn*w*dr) / d2
    return { re: (2 * zeta * wn * w * di) / d2, im: (2 * zeta * wn * w * dr) / d2 };
  };
  const fit = fitRational(freq, freq.map(bp));
  assert.ok((fit.complexPoles?.length ?? 0) >= 1, "resonant data uses complex-conjugate pole pairs");
  assert.ok(fit.maxError < 0.02, `resonant fit maxError ${fit.maxError}`);
  const atRes = evalRationalFit(fit, f0);
  assert.ok(Math.abs(atRes.re - 1) < 0.02 && Math.abs(atRes.im) < 0.02);

  // Build passive resonant 2-port (S21=S12=bp, S11=S22=0 -> ||S||_2 <= 1) and synthesize SPICE subckt.
  const passiveTs = {
    version: "1.1" as const,
    ports: 2,
    parameter: "S" as const,
    z0: 50,
    freq,
    matrix: freq.map((f) => {
      const s21 = bp(f);
      return [
        [{ re: 0, im: 0 }, s21],
        [s21, { re: 0, im: 0 }],
      ];
    }),
    comments: [],
  };
  assert.equal(checkTouchstonePassivity(passiveTs).passive, true);
  const synth = synthesizeTouchstoneSubckt(passiveTs, "res_bpf");
  assert.equal(synth.passive, true);
  assert.ok(synth.maxSigma <= 1 + 1e-4);
  const body = synth.subckt.split("\n").filter((l) => l && !l.startsWith("*") && !l.startsWith("."));
  for (const l of body) assert.match(l, /^[VRBGC]\S* /, l);

  // Active non-passive 2-port (|S21| = 2.0 > 1): reported as passive: false with warning.
  const activeTs = {
    ...passiveTs,
    freq: [1e9, 2e9, 3e9],
    matrix: [1e9, 2e9, 3e9].map(() => [
      [{ re: 0, im: 0 }, { re: 0.05, im: 0 }],
      [{ re: 2.0, im: 0 }, { re: 0, im: 0 }],
    ]),
  };
  assert.ok(maxSingularValue(activeTs.matrix[0]) > 1.99);
  const activeCheck = checkTouchstonePassivity(activeTs);
  assert.equal(activeCheck.passive, false);
  const activeSynth = synthesizeTouchstoneSubckt(activeTs, "lna_active");
  assert.equal(activeSynth.passive, false);
  assert.ok(activeSynth.warnings.some((w) => /non-passive/i.test(w)));
});

// ---------- LEF ----------

const pin = (d: PdkDevice, role: string) => d.pins.find((p) => p.role === role)!.name;

function inverter(pdk: Pdk, name = "inv"): Circuit {
  const dn = pdk.devices.find((d) => d.id === pdk.defaultDevices.nmos)!;
  const dp = pdk.devices.find((d) => d.id === pdk.defaultDevices.pmos)!;
  const mos = (id: string, d: PdkDevice, D: string, G: string, S: string) => ({ id, device: d.id, conn: { [pin(d, "drain")]: D, [pin(d, "gate")]: G, [pin(d, "source")]: S, [pin(d, "bulk")]: S } });
  return { format: "latchworks.circuit/0", name, ground: "0", instances: [mos("MP", dp, "out", "in", "vdd"), mos("MN", dn, "out", "in", "0")], analyses: [] };
}

for (const pdk of PDKS) {
  test(`[${pdk.id}] generateLef <-> parseLef: size, pins, directions, PDK metal layers and OBS`, () => {
    const layout = generateLayoutFromCell(inverter(pdk), { pdk }, { ports: ["in", "out", "vdd", "0"] });
    const lef = generateLef(layout, { pinDirections: { out: "OUTPUT" } });
    assert.match(lef, /^VERSION 5\.8 ;$/m);
    assert.match(lef, /DATABASE MICRONS 1000 ;/);
    const [m] = parseLef(lef);
    assert.equal(m.name, "inv");
    assert.equal(m.cellClass, "CORE");
    const w = (layout.bbox.x2 - layout.bbox.x1) / 1000, h = (layout.bbox.y2 - layout.bbox.y1) / 1000;
    assert.ok(Math.abs(m.size.width - w) < 1e-3 && Math.abs(m.size.height - h) < 1e-3, `size ${m.size.width} x ${m.size.height}`);
    assert.deepEqual(m.symmetry, ["X", "Y"]);
    const byName = Object.fromEntries(m.pins.map((p) => [p.name, p]));
    assert.deepEqual(Object.keys(byName).sort(), ["0", "in", "out", "vdd"]);
    assert.equal(byName.in.direction, "INPUT");
    assert.equal(byName.out.direction, "OUTPUT");
    assert.equal(byName.vdd.use, "POWER");
    assert.equal(byName["0"].use, "GROUND");
    const met2 = lefLayerName(pdk.id, "MET2");
    assert.ok(byName.in.ports.length > 0 && byName.in.ports.every((r) => r.layer === met2), `pins on ${met2}`);
    for (const p of m.pins) for (const r of p.ports) assert.ok(r.x1 >= 0 && r.y1 >= 0 && r.x2 <= m.size.width + 1e-6 && r.y2 <= m.size.height + 1e-6, "pin inside the macro");
    assert.ok(m.obs.length > 0, "metal obstructions present");
    const metals = new Set(["MET1", "MET2", "MET3"].map((l) => lefLayerName(pdk.id, l as "MET1")));
    assert.ok(m.obs.every((r) => metals.has(r.layer)), "OBS only on routing metals");
    // Round trip of the parsed macro through formatLef keeps everything.
    assert.deepEqual(parseLef(generateLef(layout, { pinDirections: { out: "OUTPUT" } })), [m]);
  });
}

// ---------- Liberty ----------

for (const pdk of PDKS) {
  test(`[${pdk.id}] characterizeLibertyAnalytical + generateLiberty <-> parseLiberty round-trip`, () => {
    const layout = generateLayoutFromCell(inverter(pdk), { pdk }, { ports: ["in", "out", "vdd", "0"] });
    const lib = characterizeLibertyAnalytical({ pdk, layout, cellName: "inv" });
    const cell = lib.cells[0];
    assert.equal(cell.name, "inv");
    assert.ok(cell.area > 0 && cell.leakagePower > 0);
    const out = cell.pins.find((p) => p.direction === "output")!;
    assert.equal(out.name, "out");
    assert.equal(out.function, "!in");
    const t = out.timing[0];
    assert.equal(t.relatedPin, "in");
    assert.equal(t.timingSense, "negative_unate");
    assert.deepEqual(t.cellRise.index1, [0.05, 0.2]);
    assert.deepEqual(t.cellRise.index2, [0.005, 0.025, 0.1]);
    for (const row of t.cellRise.values) for (let j = 1; j < row.length; j++) assert.ok(row[j] > row[j - 1], "delay grows with load");
    assert.ok(t.cellFall.values[1][0] > t.cellFall.values[0][0], "delay grows with slew");

    const text = generateLiberty(lib);
    assert.match(text, /lu_table_template \(delay_template\)/);
    assert.match(text, /variable_1 : input_net_transition;/);
    assert.match(text, /cell_leakage_power :/);
    assert.match(text, /internal_power \(\)/);
    const back = parseLiberty(text);
    assert.equal(back.name, lib.name);
    assert.equal(back.nomVoltage, pdk.supplies[pdk.defaultSupply].nominal);
    assert.equal(back.timeUnit, "1ns");
    assert.deepEqual(back.capacitiveLoadUnit, [1, "pf"]);
    assert.equal(back.cells[0].area, cell.area);
    assert.equal(back.cells[0].leakagePower, cell.leakagePower);
    assert.deepEqual(back.cells[0].pgPins, cell.pgPins);
    const bp = back.cells[0].pins;
    assert.deepEqual(bp.map((p) => [p.name, p.direction]), cell.pins.map((p) => [p.name, p.direction]));
    assert.equal(bp[0].capacitance, cell.pins[0].capacitance);
    const bt = bp[1].timing[0];
    for (const k of ["cellRise", "cellFall", "riseTransition", "fallTransition"] as const) assert.deepEqual(bt[k], t[k], k);
    assert.deepEqual(bp[1].internalPower[0].risePower, out.internalPower[0].risePower);
    // A second write of the parsed library is identical (stable round-trip).
    assert.equal(generateLiberty({ ...back, comment: lib.comment } as LibertyLibrary), text);
    assert.ok(close(lookupTable(t.cellRise, 0.05, 0.025), t.cellRise.values[0][1]));
  });
}

test("parseLiberty reads hand-written Liberty with comments, line continuations and multiple cells", () => {
  const text = `/* a library */
library (demo) {
  time_unit : "1ns" ; capacitive_load_unit (1, ff);
  nom_voltage : 1.8;
  lu_table_template (t2x2) { variable_1 : input_net_transition; variable_2 : total_output_net_capacitance; index_1 ("0.1, 0.5"); index_2 ("1, 10"); }
  cell (buf) { area : 3.5; pin (A) { direction : input; capacitance : 0.002; }
    pin (Y) { direction : output; function : "A";
      timing () { related_pin : "A"; timing_sense : positive_unate;
        cell_rise (t2x2) { values ("0.1, 0.2", \\
                                   "0.3, 0.4"); }
      } } }
  cell (inv2) { area : 2; }
}`;
  const lib = parseLiberty(text);
  assert.equal(lib.name, "demo");
  assert.deepEqual(lib.capacitiveLoadUnit, [1, "ff"]);
  assert.equal(lib.cells.length, 2);
  const t = lib.cells[0].pins[1].timing[0];
  assert.equal(t.timingSense, "positive_unate");
  assert.deepEqual(t.cellRise, { index1: [0.1, 0.5], index2: [1, 10], values: [[0.1, 0.2], [0.3, 0.4]] });
});

// ---------- ZIP and SHA-256 ----------

test("sha256Hex matches the FIPS 180-2 test vectors", () => {
  const e = new TextEncoder();
  assert.equal(sha256Hex(e.encode("")), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256Hex(e.encode("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256Hex(e.encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")), "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
  assert.equal(sha256Hex(new Uint8Array(1_000_000).fill(0x61)), "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
  assert.equal(crc32(e.encode("123456789")), 0xcbf43926);
});

test("packZip <-> unpackZip keeps text (UTF-8 names) and binary bytes exactly", () => {
  const bin = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 131 + 7) & 0xff);
  const files = { "a.txt": "hello\nworld\n", "dir/µ-ohm.md": "Ω µ ✓", "bin/data.bin": bin, "empty.txt": "" };
  const zip = packZip(files);
  assert.equal(new DataView(zip.buffer).getUint32(0, true), 0x04034b50);
  const back = unpackZip(zip);
  assert.deepEqual(Object.keys(back), Object.keys(files));
  const d = new TextDecoder();
  assert.equal(d.decode(back["a.txt"]), files["a.txt"]);
  assert.equal(d.decode(back["dir/µ-ohm.md"]), files["dir/µ-ohm.md"]);
  assert.deepEqual(back["bin/data.bin"], bin);
  assert.equal(back["empty.txt"].length, 0);
  assert.deepEqual(packZip(files), zip, "deterministic bytes");
  const bad = zip.slice();
  bad[40] ^= 0xff;
  assert.throws(() => unpackZip(bad), /CRC/);
});

// ---------- tapeout bundle ----------

function bundleLayout(pdk: Pdk): { circuit: Circuit; layout: LayoutCell } {
  const circuit = inverter(pdk, "tt_um_inv");
  const layout = generateLayoutFromCell(circuit, { pdk }, { ports: ["in", "out", "vdd", "0"], name: "tt_um_inv" });
  return { circuit, layout };
}

test("resolveShuttle accepts template ids, aliases, and PDK shuttle metadata", () => {
  assert.equal(resolveShuttle("tiny-tapeout").id, "tinytapeout");
  assert.equal(resolveShuttle("chipfoundry").id, "caravel");
  assert.equal(resolveShuttle("ihp-mpw").id, "ihp-mpw");
  for (const pdk of PDKS) assert.ok(resolveShuttle(pdk.id, pdk).id.length > 0, `resolves ${pdk.id}`);
  assert.throws(() => resolveShuttle("nope"), /Unknown shuttle/);
});

for (const pdk of PDKS) {
  test(`[${pdk.id}] buildTapeoutBundle: GDS, LEF, LIB, SPICE, CACE, RF, datasheet, manifest hashes and precheck`, () => {
    const { circuit, layout } = bundleLayout(pdk);
    const lvs = runLvs(circuit, layout, { pdk });
    // Caravel's harness supplies the pad ring and seal ring, so the bare core can pass its precheck.
    const res = buildTapeoutBundle({
      shuttle: "caravel",
      pdk,
      layout,
      circuit,
      lvs,
      powerNets: ["vdd", "0"],
      caceYaml: "name: tt_um_inv\ncace_format: 5.2\n",
      pexSpice: ".subckt tt_um_inv in out vdd\n.ends\n",
      rf: attenuator(),
      specs: [{ name: "Delay", unit: "ns", max: 1, typ: 0.05, worst: 0.07, cpk: 2.1, status: "pass" }],
      project: "demo",
      timestamp: "2026-11-29T12:00:00.000Z",
    });
    const paths = Object.keys(res.files);
    for (const p of ["gds/tt_um_inv.gds", "lef/tt_um_inv.lef", "lib/tt_um_inv.lib", "spice/tt_um_inv.spice", "spice/tt_um_inv_pex.spice", "cace/cace.yaml", "rf/tt_um_inv.s2p", "docs/datasheet.html", "docs/report.md", "manifest.json"]) {
      assert.ok(paths.includes(p), `${p} in bundle (have ${paths.join(", ")})`);
    }
    // Contents are readable in their formats.
    assert.ok(validateGds(res.files["gds/tt_um_inv.gds"]).ok);
    assert.equal(readGds(res.files["gds/tt_um_inv.gds"]).cells[0].name, "tt_um_inv");
    const d = new TextDecoder();
    assert.equal(parseLef(d.decode(res.files["lef/tt_um_inv.lef"]))[0].name, "tt_um_inv");
    assert.equal(parseLiberty(d.decode(res.files["lib/tt_um_inv.lib"])).cells[0].name, "tt_um_inv");
    const spice = d.decode(res.files["spice/tt_um_inv.spice"]);
    assert.match(spice, /^\.subckt tt_um_inv in out vdd 0$/m);
    assert.match(spice, /^\.ends tt_um_inv$/m);
    assert.equal(touchstoneToRfResult(parseTouchstone(d.decode(res.files["rf/tt_um_inv.s2p"]))).ports, 2);
    // Precheck: DRC/LVS clean, power present, area fits the slot.
    assert.equal(res.precheck.pass, true, res.precheck.summary);
    assert.equal(res.manifest.precheck.pass, true);
    // On IHP's MPW the designer draws the rings: the same core fails exactly the pad ring and seal ring items.
    const mpw = buildTapeoutBundle({ shuttle: "ihp-mpw", pdk, layout, circuit, lvs, powerNets: ["vdd", "0"], include: { lef: false, lib: false, docs: false } });
    assert.equal(mpw.precheck.pass, false);
    assert.deepEqual(mpw.precheck.items.filter((i) => i.status === "fail").map((i) => i.id).sort(), ["padring", "sealring"], mpw.precheck.summary);
    assert.equal(mpw.manifest.precheck.pass, false);
    // Manifest hashes and sizes match the files.
    assert.equal(res.manifest.shuttle.id, "caravel");
    assert.equal(res.manifest.pdk.id, pdk.id);
    assert.equal(res.manifest.libertySource, "analytical");
    assert.match(res.markdownReport, /analytical \(not SPICE-characterized\)/);
    assert.match(res.htmlDatasheet, /Analytical estimate \(not SPICE-characterized\)/);
    assert.equal(res.manifest.timestamp, "2026-11-29T12:00:00.000Z");
    for (const f of res.manifest.files) {
      assert.equal(f.bytes, res.files[f.path].length, f.path);
      assert.equal(f.sha256, sha256Hex(res.files[f.path]), f.path);
    }
    assert.ok(!res.manifest.files.some((f) => f.path === "manifest.json"));
    assert.deepEqual(JSON.parse(d.decode(res.files["manifest.json"])), res.manifest);
    // The ZIP holds exactly the files.
    const unz = unpackZip(res.zipBytes);
    assert.deepEqual(Object.keys(unz).sort(), paths.sort());
    for (const p of paths) assert.deepEqual(unz[p], res.files[p]);
    // Datasheet: self-contained, lists the pins, checks, specs and hashes.
    assert.match(res.htmlDatasheet, /^<!doctype html>/);
    assert.doesNotMatch(res.htmlDatasheet, /<script|<link /);
    for (const s of ["Precheck", "Pins", "Specifications", "Artifacts", "Rollett K", res.manifest.files.find((f) => f.path === "gds/tt_um_inv.gds")!.sha256]) assert.ok(res.htmlDatasheet.includes(s), s);
    assert.match(res.markdownReport, /^# Tapeout datasheet: tt_um_inv/);
    assert.match(res.markdownReport, /\| Delay \(ns\) \| — \| 0\.05 \| 1 \| 0\.07 \| 2\.1 \| PASS \|/);
    assert.match(res.zipName, new RegExp(`tt_um_inv_caravel_${pdk.id}_tapeout\\.zip`));
  });
}

test("buildTapeoutBundle honours deselected deliverables and reports Tiny Tapeout interface failures", () => {
  const pdk = PDKS[0];
  const { layout } = bundleLayout(pdk);
  const res = buildTapeoutBundle({ shuttle: "tiny-tapeout", pdk, layout, include: { lef: false, lib: false, docs: false } });
  const paths = Object.keys(res.files);
  assert.ok(paths.includes("gds/tt_um_inv.gds") && paths.includes("manifest.json"));
  assert.ok(!paths.some((p) => p.startsWith("lef/") || p.startsWith("lib/") || p.startsWith("docs/")));
  assert.equal(res.precheck.pass, false);
  const pins = res.precheck.items.find((i) => i.id === "pins")!;
  assert.equal(pins.status, "fail");
  assert.match(pins.detail, /ui_in\[0\]/);
  assert.equal(res.precheck.items.find((i) => i.id === "name")!.status, "pass");
  // Passing a SPICE-characterized Liberty records libertySource = "spice".
  const lvs = runLvs(bundleLayout(pdk).circuit, layout, { pdk });
  const spiceLib = { ...characterizeLibertyAnalytical({ pdk, layout, cellName: "tt_um_inv" }), characterization: "ngspice" as const, comment: "ngspice NLDM" };
  const withSpiceLib = buildTapeoutBundle({ shuttle: "caravel", pdk, layout, lvs, powerNets: ["vdd", "0"], liberty: spiceLib });
  assert.equal(withSpiceLib.manifest.libertySource, "spice");
  assert.equal(withSpiceLib.precheck.pass, true, withSpiceLib.precheck.summary);
});

test("cli export: the LEF and the datasheet give each pin the direction its schematic pin has, whatever its name", async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runCli, writeProjectDir } = await import("../tools/cli.ts");
  const { inverterCell } = await import("../app/src/model/examples.ts");
  const pdk = loadPdk("ihp-sg13g2");
  // "aout" does not look like an output by its name (the guess said INPUT).
  const cell = inverterCell(pdk);
  cell.parts = cell.parts.map((p) => (p.kind === "pin" && p.name === "out" ? { ...p, name: "aout" } : p));
  assert.deepEqual(cellPinDirections(cell).aout, "OUTPUT");
  const dir = mkdtempSync(join(tmpdir(), "lw-pindir-"));
  try {
    writeProjectDir(dir, { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] });
    const out = join(dir, "out");
    const r = await runCli(["export", dir, "--format", "tapeout", "--unpack", "--out", out, "--top", "inv"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const pins = parseLef(readFileSync(join(out, "lef/inv.lef"), "utf8"))[0].pins;
    assert.equal(pins.find((p) => p.name === "aout")?.direction, "OUTPUT");
    assert.equal(pins.find((p) => p.name === "in")?.direction, "INPUT");
    assert.match(readFileSync(join(out, "docs/report.md"), "utf8"), /^\| aout \| OUTPUT \| SIGNAL \|/m);
    const lef = await runCli(["export", dir, "--format", "lef", "--out", join(dir, "lef")]);
    assert.equal(lef.code, 0, lef.stdout + lef.stderr);
    assert.equal(parseLef(readFileSync(join(dir, "lef", `${cell.name}.lef`), "utf8"))[0].pins.find((p) => p.name === "aout")?.direction, "OUTPUT");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

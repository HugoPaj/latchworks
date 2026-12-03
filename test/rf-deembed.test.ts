// De-embedding (open-short, cascade, TRL) and two-port noise parameters in core/rf.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { abcdToS2, cascadeAbcd2, deembedCascade, deembedOpenShort, deembedOpenShortY, deembedTrl, noiseFigureDb, sToAbcd2, sToY2, trlCalibrate, twoPortNoiseParams, yToS2, type Complex, type Matrix2 } from "../core/rf.ts";

const c = (re: number, im = 0): Complex => ({ re, im });
const Z0 = 50;
const f = 5e9;
const w = 2 * Math.PI * f;

const series = (z: Complex): Matrix2 => [[c(1), z], [c(0), c(1)]];
const shunt = (y: Complex): Matrix2 => [[c(1), c(0)], [y, c(1)]];
const chain = (...ms: Matrix2[]) => ms.reduce((a, b) => cascadeAbcd2(a, b));
const line = (z: number, theta: number, alpha = 0): Matrix2 => {
  // cosh/sinh of γl = α + jθ.
  const ch = c(Math.cosh(alpha) * Math.cos(theta), Math.sinh(alpha) * Math.sin(theta));
  const sh = c(Math.sinh(alpha) * Math.cos(theta), Math.cosh(alpha) * Math.sin(theta));
  return [[ch, c(sh.re * z, sh.im * z)], [c(sh.re / z, sh.im / z), ch]];
};
// A transistor-like DUT: a π of Y's with transconductance (not reciprocal).
const dutY: Matrix2 = [[c(2e-3, w * 30e-15), c(0, -w * 8e-15)], [c(40e-3, -w * 8e-15), c(1e-3, w * 20e-15)]];

function close(a: Matrix2, b: Matrix2, tol = 1e-9, what = "") {
  for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) {
    const d = Math.hypot(a[i][j].re - b[i][j].re, a[i][j].im - b[i][j].im);
    assert.ok(d < tol, `${what} S${i + 1}${j + 1}: ${JSON.stringify(a[i][j])} vs ${JSON.stringify(b[i][j])}`);
  }
}

test("open-short de-embedding recovers the DUT under pad parasitics", () => {
  // Pads: shunt Y on each side (open), then series Z in each feed (short), as the classic model.
  const yp1 = c(1e-4, w * 60e-15), yp2 = c(1.2e-4, w * 55e-15);
  const zs1 = c(3, w * 120e-12), zs2 = c(2.5, w * 100e-12);
  const yShuntBox = (inner: Matrix2): Matrix2 => [[cadd(inner[0][0], yp1), inner[0][1]], [inner[1][0], cadd(inner[1][1], yp2)]];
  // Measured: the pads' shunt Y in parallel with (series feeds + DUT).
  const dutZ = inv(dutY);
  const fedZ: Matrix2 = [[cadd(dutZ[0][0], zs1), dutZ[0][1]], [dutZ[1][0], cadd(dutZ[1][1], zs2)]];
  const yMeas = yShuntBox(inv(fedZ));
  const yOpen = yShuntBox([[c(0), c(0)], [c(0), c(0)]]);
  // The short dummy: feeds shorted to ground at the DUT plane, so each port sees Y_pad + 1/Z_feed.
  const yShortTrue: Matrix2 = [[cadd(yp1, inv1(zs1)), c(0)], [c(0), cadd(yp2, inv1(zs2))]];
  close(deembedOpenShortY(yMeas, yOpen, yShortTrue), dutY, 1e-12, "Y");
  // The same through S-parameters.
  const s = deembedOpenShort(yToS2(yMeas, Z0), yToS2(yOpen, Z0), yToS2(yShortTrue, Z0), Z0);
  close(sToY2(s, Z0), dutY, 1e-10, "S→Y");
});

test("cascade de-embedding removes known fixtures on both sides", () => {
  const left = chain(series(c(1.5, w * 0.2e-9)), shunt(c(0, w * 40e-15)), line(Z0, 0.3, 0.01));
  const right = chain(line(Z0, 0.5, 0.02), shunt(c(0, w * 25e-15)), series(c(2, w * 0.1e-9)));
  const dut = yToS2(dutY, Z0);
  const meas = abcdToS2(chain(left, sToAbcd2(dut, Z0), right), Z0);
  close(deembedCascade(meas, abcdToS2(left, Z0), abcdToS2(right, Z0), Z0), dut, 1e-9, "both");
  const oneSide = abcdToS2(chain(left, sToAbcd2(dut, Z0)), Z0);
  close(deembedCascade(oneSide, abcdToS2(left, Z0), null, Z0), dut, 1e-9, "left only");
});

test("TRL calibration finds the error boxes from thru, reflect and line", () => {
  const X = chain(series(c(4, w * 0.3e-9)), shunt(c(2e-4, w * 70e-15)), line(42, 0.4, 0.03));
  const Y = chain(line(58, 0.25, 0.02), shunt(c(1e-4, w * 50e-15)), series(c(3, w * 0.25e-9)));
  const L = line(Z0, (95 * Math.PI) / 180, 0.05);
  const thru = abcdToS2(chain(X, Y), Z0);
  const lineMeas = abcdToS2(chain(X, L, Y), Z0);
  // Reflect: an open with a little fringing capacitance.
  const zr = cinv(c(0, w * 5e-15));
  const zin = (m: Matrix2, z: Complex) => cdivx(cadd(cmulx(m[0][0], z), m[0][1]), cadd(cmulx(m[1][0], z), m[1][1]));
  const zin2 = (m: Matrix2, z: Complex) => cdivx(cadd(cmulx(m[1][1], z), m[0][1]), cadd(cmulx(m[1][0], z), m[0][0]));
  const g = (z: Complex) => cdivx(cadd(z, c(-Z0)), cadd(z, c(Z0)));
  const cal = trlCalibrate({ thru, line: lineMeas, reflect: [g(zin(X, zr)), g(zin2(Y, zr))], reflectGuess: 1 }, Z0);
  assert.ok(cal, "calibrates");
  const dut = yToS2(dutY, Z0);
  const meas = abcdToS2(chain(X, sToAbcd2(dut, Z0), Y), Z0);
  close(deembedTrl(meas, cal!, Z0), dut, 1e-7, "TRL");
  // The line's transmission and the reflect come back too.
  const gl = Math.exp(-0.05);
  assert.ok(Math.abs(cal!.lineTransmission.re - gl * Math.cos((95 * Math.PI) / 180)) < 1e-9);
  assert.ok(Math.abs(cal!.lineTransmission.im + gl * Math.sin((95 * Math.PI) / 180)) < 1e-9);
  const gTrue = g(zr);
  assert.ok(Math.hypot(cal!.reflectGamma.re - gTrue.re, cal!.reflectGamma.im - gTrue.im) < 1e-9);
  // A line as long as the thru determines nothing.
  assert.equal(trlCalibrate({ thru, line: thru, reflect: [c(1), c(1)] }, Z0), null);
});

test("two-port noise parameters: NF from a Z0 source and at Γopt", () => {
  const gOpt = c(0.4, 0.3);
  const p = twoPortNoiseParams(1.2, gOpt, 20, Z0);
  // At the optimum the noise figure is NFmin.
  assert.ok(Math.abs(noiseFigureDb(1.2, gOpt, 20, gOpt, Z0) - 1.2) < 1e-12);
  // From a Z0 source: F = Fmin + 4·rn·|Γopt|²/|1+Γopt|².
  const fExp = 10 ** 0.12 + (4 * (20 / 50) * (0.16 + 0.09)) / ((1.4) ** 2 + 0.09);
  assert.ok(Math.abs(p.nf50Db - 10 * Math.log10(fExp)) < 1e-12);
  assert.ok(p.nf50Db > p.nfMinDb);
  assert.equal(p.rn, 0.4);
  // Zopt = Z0 (1 + Γ) / (1 − Γ).
  const z = cdivx(c(1.4 * 50, 0.3 * 50), c(0.6, -0.3));
  assert.ok(Math.abs(p.zOpt.re - z.re) < 1e-9 && Math.abs(p.zOpt.im - z.im) < 1e-9);
});

function cadd(a: Complex, b: Complex): Complex { return { re: a.re + b.re, im: a.im + b.im }; }
function cmulx(a: Complex, b: Complex): Complex { return { re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re }; }
function cdivx(a: Complex, b: Complex): Complex { const d = b.re * b.re + b.im * b.im; return { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d }; }
function cinv(a: Complex): Complex { return cdivx(c(1), a); }
function inv1(a: Complex): Complex { return cinv(a); }
function inv(m: Matrix2): Matrix2 {
  const det = cadd(cmulx(m[0][0], m[1][1]), cmulx(c(-1), cmulx(m[0][1], m[1][0])));
  return [[cdivx(m[1][1], det), cdivx(cmulx(c(-1), m[0][1]), det)], [cdivx(cmulx(c(-1), m[1][0]), det), cdivx(m[0][0], det)]];
}

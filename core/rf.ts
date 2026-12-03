// RF / S-parameter calculations: Rollett stability factor K, Edwards-Sinsky mu,
// maximum available / stable gain (Gmax / MSG), VSWR, return loss, and Smith-chart impedance.
// Pure: runs in the UI and in Node.

export interface Complex {
  re: number;
  im: number;
}

const cAbs = (a: Complex) => Math.hypot(a.re, a.im);
const cAbs2 = (a: Complex) => a.re * a.re + a.im * a.im;
const cSub = (a: Complex, b: Complex): Complex => ({ re: a.re - b.re, im: a.im - b.im });
const cAdd = (a: Complex, b: Complex): Complex => ({ re: a.re + b.re, im: a.im + b.im });
const cMul = (a: Complex, b: Complex): Complex => ({ re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re });
const cConj = (a: Complex): Complex => ({ re: a.re, im: -a.im });
const cDiv = (a: Complex, b: Complex): Complex => {
  const d = cAbs2(b);
  if (d === 0) return { re: NaN, im: NaN };
  return { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d };
};

/** Reflection coefficient Gamma -> normalized impedance z = (1 + Gamma) / (1 - Gamma). */
export function gammaToNormalizedZ(re: number, im: number): Complex {
  return cDiv({ re: 1 + re, im }, { re: 1 - re, im: -im });
}

/** Reflection coefficient Gamma -> impedance Z = z0 * (1 + Gamma) / (1 - Gamma). */
export function gammaToZ(re: number, im: number, z0 = 50): Complex {
  const z = gammaToNormalizedZ(re, im);
  return { re: z.re * z0, im: z.im * z0 };
}

/** Return loss in dB: -20*log10(|S_ii|). Positive for a passive matched load. */
export function returnLossDb(re: number, im: number): number {
  return -20 * Math.log10(Math.max(Math.hypot(re, im), 1e-300));
}

/** Voltage standing wave ratio: (1 + |Gamma|) / (1 - |Gamma|). */
export function vswr(re: number, im: number): number {
  const m = Math.hypot(re, im);
  return m >= 1 ? Infinity : (1 + m) / (1 - m);
}

export interface TwoPortMetrics {
  /** Rollett stability factor K (> 1 with |Delta| < 1 means unconditionally stable). */
  k: Float64Array;
  /** Edwards-Sinsky stability factor mu (> 1 alone is necessary and sufficient for unconditional stability). */
  mu: Float64Array;
  /** Maximum available gain (MAG, when K >= 1 and |Delta| < 1) or maximum stable gain (MSG) in dB. */
  gmaxDb: Float64Array;
  /** Mason's unilateral power gain U in dB (invariant under lossless reciprocal embedding). */
  uDb: Float64Array;
  /** True at frequencies where K >= 1 and |Delta| < 1 (unconditionally stable, MAG applies). */
  unconditionallyStable: boolean[];
  /** Magnitude of determinant |S11*S22 - S12*S21|. */
  deltaMag: Float64Array;
}

export interface ComplexSeries {
  re: ArrayLike<number>;
  im: ArrayLike<number>;
}

/** Computes Mason's unilateral gain U (linear and dB) at one frequency from 2-port S-parameters. */
export function masonGainPoint(s11: Complex, s12: Complex, s21: Complex, s22: Complex): { u: number; uDb: number } {
  const det = cSub(cMul(s11, s22), cMul(s12, s21));
  const num = cAbs2(cSub(s21, s12));
  const cross = cMul(s21, cConj(s12));
  const den = 1 - cAbs2(s11) - cAbs2(s22) + cAbs2(det) - 2 * cross.re;
  if (!(den > 1e-30) || !(num >= 0)) return { u: NaN, uDb: NaN };
  const u = num / den;
  return { u, uDb: 10 * Math.log10(Math.max(u, 1e-300)) };
}

/** Computes Mason's unilateral gain U (linear and dB) across a frequency series. */
export function masonGain(s11: ComplexSeries, s12: ComplexSeries, s21: ComplexSeries, s22: ComplexSeries): { u: Float64Array; uDb: Float64Array } {
  const n = Math.min(s11.re.length, s12.re.length, s21.re.length, s22.re.length);
  const u = new Float64Array(n);
  const uDb = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const res = masonGainPoint(
      { re: s11.re[i], im: s11.im[i] },
      { re: s12.re[i], im: s12.im[i] },
      { re: s21.re[i], im: s21.im[i] },
      { re: s22.re[i], im: s22.im[i] },
    );
    u[i] = res.u;
    uDb[i] = res.uDb;
  }
  return { u, uDb };
}

/** Computes 2-port stability (K, mu), Mason's U, and maximum gain (MAG/MSG in dB) from S11, S12, S21, S22. */
export function twoPortMetrics(s11: ComplexSeries, s12: ComplexSeries, s21: ComplexSeries, s22: ComplexSeries): TwoPortMetrics {
  const n = Math.min(s11.re.length, s12.re.length, s21.re.length, s22.re.length);
  const k = new Float64Array(n);
  const mu = new Float64Array(n);
  const gmaxDb = new Float64Array(n);
  const uDb = new Float64Array(n);
  const deltaMag = new Float64Array(n);
  const unconditionallyStable: boolean[] = new Array(n);

  for (let i = 0; i < n; i++) {
    const a11: Complex = { re: s11.re[i], im: s11.im[i] };
    const a12: Complex = { re: s12.re[i], im: s12.im[i] };
    const a21: Complex = { re: s21.re[i], im: s21.im[i] };
    const a22: Complex = { re: s22.re[i], im: s22.im[i] };

    const det = cSub(cMul(a11, a22), cMul(a12, a21));
    const dMag = cAbs(det);
    deltaMag[i] = dMag;

    const m11_2 = cAbs2(a11);
    const m22_2 = cAbs2(a22);
    const m12 = cAbs(a12);
    const m21 = cAbs(a21);
    const prod = m12 * m21;

    const kv = prod > 1e-30 ? (1 - m11_2 - m22_2 + dMag * dMag) / (2 * prod) : Infinity;
    k[i] = kv;

    const muDen = cAbs(cSub(a22, cMul(det, cConj(a11)))) + prod;
    mu[i] = muDen > 1e-30 ? (1 - m11_2) / muDen : Infinity;

    const stable = kv >= 1 && dMag < 1;
    unconditionallyStable[i] = stable;

    if (m12 > 1e-30 && m21 > 1e-30) {
      const ratio = m21 / m12;
      const g = stable ? ratio * (kv - Math.sqrt(Math.max(0, kv * kv - 1))) : ratio;
      gmaxDb[i] = 10 * Math.log10(Math.max(g, 1e-300));
    } else if (m21 > 1e-30 && m11_2 < 1 && m22_2 < 1) {
      // Unilateral (S12 = 0): the maximum unilateral transducer gain |S21|² / ((1 − |S11|²)(1 − |S22|²)).
      gmaxDb[i] = 10 * Math.log10(Math.max((m21 * m21) / ((1 - m11_2) * (1 - m22_2)), 1e-300));
    } else {
      gmaxDb[i] = NaN;
    }
    uDb[i] = masonGainPoint(a11, a12, a21, a22).uDb;
  }
  return { k, mu, gmaxDb, uDb, unconditionallyStable, deltaMag };
}

/** Normalized impedance z = r + jx -> reflection coefficient Gamma = (z - 1) / (z + 1). */
export function normalizedZToGamma(r: number, x: number): Complex {
  return cDiv({ re: r - 1, im: x }, { re: r + 1, im: x });
}

/** Circle of constant normalized resistance r on the unit Smith chart: center (r/(r+1), 0), radius 1/(r+1). */
export function smithResistanceCircle(r: number): { cx: number; cy: number; radius: number } {
  return { cx: r / (r + 1), cy: 0, radius: 1 / (r + 1) };
}

/** Circle of constant normalized reactance x != 0 on the unit Smith chart: center (1, 1/x), radius 1/|x|. */
export function smithReactanceCircle(x: number): { cx: number; cy: number; radius: number } {
  return { cx: 1, cy: 1 / x, radius: 1 / Math.abs(x) };
}

// ---------- 2-port network parameter conversions (S <-> Y / Z / ABCD) ----------

export type Matrix2 = [[Complex, Complex], [Complex, Complex]];

const C1: Complex = { re: 1, im: 0 };
const cScale = (a: Complex, s: number): Complex => ({ re: a.re * s, im: a.im * s });

/** Converts 2-port S-parameters (referenced to `z0`) to Z-parameters (ohms). */
export function sToZ2(s: Matrix2, z0 = 50): Matrix2 {
  const [[s11, s12], [s21, s22]] = s;
  const oneMinus11 = cSub(C1, s11);
  const oneMinus22 = cSub(C1, s22);
  const onePlus11 = cAdd(C1, s11);
  const onePlus22 = cAdd(C1, s22);
  const s12s21 = cMul(s12, s21);
  const den = cSub(cMul(oneMinus11, oneMinus22), s12s21);
  return [
    [cScale(cDiv(cAdd(cMul(onePlus11, oneMinus22), s12s21), den), z0), cScale(cDiv(cScale(s12, 2), den), z0)],
    [cScale(cDiv(cScale(s21, 2), den), z0), cScale(cDiv(cAdd(cMul(oneMinus11, onePlus22), s12s21), den), z0)],
  ];
}

/** Converts 2-port Z-parameters (ohms) to S-parameters (referenced to `z0`). */
export function zToS2(z: Matrix2, z0 = 50): Matrix2 {
  const [[z11, z12], [z21, z22]] = z;
  const z0c: Complex = { re: z0, im: 0 };
  const z11p = cAdd(z11, z0c);
  const z11m = cSub(z11, z0c);
  const z22p = cAdd(z22, z0c);
  const z22m = cSub(z22, z0c);
  const z12z21 = cMul(z12, z21);
  const den = cSub(cMul(z11p, z22p), z12z21);
  return [
    [cDiv(cSub(cMul(z11m, z22p), z12z21), den), cDiv(cScale(z12, 2 * z0), den)],
    [cDiv(cScale(z21, 2 * z0), den), cDiv(cSub(cMul(z11p, z22m), z12z21), den)],
  ];
}

/** Converts 2-port S-parameters (referenced to `z0`) to Y-parameters (siemens). */
export function sToY2(s: Matrix2, z0 = 50): Matrix2 {
  const [[s11, s12], [s21, s22]] = s;
  const y0 = 1 / z0;
  const oneMinus11 = cSub(C1, s11);
  const oneMinus22 = cSub(C1, s22);
  const onePlus11 = cAdd(C1, s11);
  const onePlus22 = cAdd(C1, s22);
  const s12s21 = cMul(s12, s21);
  const den = cSub(cMul(onePlus11, onePlus22), s12s21);
  return [
    [cScale(cDiv(cAdd(cMul(oneMinus11, onePlus22), s12s21), den), y0), cScale(cDiv(cScale(s12, -2), den), y0)],
    [cScale(cDiv(cScale(s21, -2), den), y0), cScale(cDiv(cAdd(cMul(onePlus11, oneMinus22), s12s21), den), y0)],
  ];
}

/** Converts 2-port Y-parameters (siemens) to S-parameters (referenced to `z0`). */
export function yToS2(y: Matrix2, z0 = 50): Matrix2 {
  const [[y11, y12], [y21, y22]] = y;
  const y0: Complex = { re: 1 / z0, im: 0 };
  const y0p11 = cAdd(y0, y11);
  const y0m11 = cSub(y0, y11);
  const y0p22 = cAdd(y0, y22);
  const y0m22 = cSub(y0, y22);
  const y12y21 = cMul(y12, y21);
  const den = cSub(cMul(y0p11, y0p22), y12y21);
  return [
    [cDiv(cAdd(cMul(y0m11, y0p22), y12y21), den), cDiv(cScale(y12, -2 / z0), den)],
    [cDiv(cScale(y21, -2 / z0), den), cDiv(cAdd(cMul(y0p11, y0m22), y12y21), den)],
  ];
}

/** Converts 2-port S-parameters (referenced to `z0`) to ABCD chain matrix `[[A, B], [C, D]]`. */
export function sToAbcd2(s: Matrix2, z0 = 50): Matrix2 {
  const [[s11, s12], [s21, s22]] = s;
  const oneMinus11 = cSub(C1, s11);
  const oneMinus22 = cSub(C1, s22);
  const onePlus11 = cAdd(C1, s11);
  const onePlus22 = cAdd(C1, s22);
  const s12s21 = cMul(s12, s21);
  const den = cScale(s21, 2);
  return [
    [cDiv(cAdd(cMul(onePlus11, oneMinus22), s12s21), den), cScale(cDiv(cSub(cMul(onePlus11, onePlus22), s12s21), den), z0)],
    [cScale(cDiv(cSub(cMul(oneMinus11, oneMinus22), s12s21), den), 1 / z0), cDiv(cAdd(cMul(oneMinus11, onePlus22), s12s21), den)],
  ];
}

/** Converts 2-port ABCD chain matrix `[[A, B], [C, D]]` to S-parameters (referenced to `z0`). */
export function abcdToS2(abcd: Matrix2, z0 = 50): Matrix2 {
  const [[a, b], [c, d]] = abcd;
  const bz0 = cScale(b, 1 / z0);
  const cz0 = cScale(c, z0);
  const den = cAdd(cAdd(a, bz0), cAdd(cz0, d));
  const det = cSub(cMul(a, d), cMul(b, c));
  return [
    [cDiv(cSub(cAdd(a, bz0), cAdd(cz0, d)), den), cDiv(cScale(det, 2), den)],
    [cDiv({ re: 2, im: 0 }, den), cDiv(cAdd(cSub(bz0, a), cSub(d, cz0)), den)],
  ];
}

/** Inverts a 2x2 complex matrix (shared by Y<->Z conversions). */
function inv2(m: Matrix2): Matrix2 {
  const [[a, b], [c, d]] = m;
  const det = cSub(cMul(a, d), cMul(b, c));
  return [
    [cDiv(d, det), cDiv(cScale(b, -1), det)],
    [cDiv(cScale(c, -1), det), cDiv(a, det)],
  ];
}

export const yToZ2 = (y: Matrix2): Matrix2 => inv2(y);
export const zToY2 = (z: Matrix2): Matrix2 => inv2(z);

/** Converts 2-port ABCD matrix to Z-parameters. */
export function abcdToZ2(abcd: Matrix2): Matrix2 {
  const [[a, b], [c, d]] = abcd;
  const det = cSub(cMul(a, d), cMul(b, c));
  return [
    [cDiv(a, c), cDiv(det, c)],
    [cDiv(C1, c), cDiv(d, c)],
  ];
}

/** Converts 2-port Z-parameters to ABCD chain matrix. */
export function zToAbcd2(z: Matrix2): Matrix2 {
  const [[z11, z12], [z21, z22]] = z;
  const det = cSub(cMul(z11, z22), cMul(z12, z21));
  return [
    [cDiv(z11, z21), cDiv(det, z21)],
    [cDiv(C1, z21), cDiv(z22, z21)],
  ];
}

/** Cascades two 2-port ABCD matrices (`A_total = A * B`). */
export function cascadeAbcd2(a: Matrix2, b: Matrix2): Matrix2 {
  return [
    [cAdd(cMul(a[0][0], b[0][0]), cMul(a[0][1], b[1][0])), cAdd(cMul(a[0][0], b[0][1]), cMul(a[0][1], b[1][1]))],
    [cAdd(cMul(a[1][0], b[0][0]), cMul(a[1][1], b[1][0])), cAdd(cMul(a[1][0], b[0][1]), cMul(a[1][1], b[1][1]))],
  ];
}

// ---------- de-embedding ----------

const sub2 = (a: Matrix2, b: Matrix2): Matrix2 => [
  [cSub(a[0][0], b[0][0]), cSub(a[0][1], b[0][1])],
  [cSub(a[1][0], b[1][0]), cSub(a[1][1], b[1][1])],
];

/** The inverse of a 2x2 complex matrix (a chain matrix, Y or Z). */
export const invert2 = (m: Matrix2): Matrix2 => inv2(m);

/**
 * Open-short de-embedding of the pads and their feed lines, on Y-parameters:
 * Y_DUT = ((Y_meas − Y_open)⁻¹ − (Y_short − Y_open)⁻¹)⁻¹. The open dummy holds the pads' shunt
 * parasitics, the short dummy their series ones as well.
 */
export function deembedOpenShortY(yMeas: Matrix2, yOpen: Matrix2, yShort: Matrix2): Matrix2 {
  return inv2(sub2(inv2(sub2(yMeas, yOpen)), inv2(sub2(yShort, yOpen))));
}

/** Open-short de-embedding on S-parameters referred to `z0` (each converted to Y and back). */
export function deembedOpenShort(sMeas: Matrix2, sOpen: Matrix2, sShort: Matrix2, z0 = 50): Matrix2 {
  return yToS2(deembedOpenShortY(sToY2(sMeas, z0), sToY2(sOpen, z0), sToY2(sShort, z0)), z0);
}

/**
 * Removes known fixtures on either side of a DUT by chain (ABCD) matrices:
 * ABCD_DUT = ABCD_left⁻¹ · ABCD_meas · ABCD_right⁻¹. `sLeft` runs from port 1 to the DUT,
 * `sRight` from the DUT to port 2; leave one out when there is a fixture on one side only.
 */
export function deembedCascade(sMeas: Matrix2, sLeft: Matrix2 | null, sRight: Matrix2 | null, z0 = 50): Matrix2 {
  let m = sToAbcd2(sMeas, z0);
  if (sLeft) m = cascadeAbcd2(inv2(sToAbcd2(sLeft, z0)), m);
  if (sRight) m = cascadeAbcd2(m, inv2(sToAbcd2(sRight, z0)));
  return abcdToS2(m, z0);
}

/** The roots of a·w² + b·w + c = 0 over the complex numbers (one root when a vanishes). */
function quadraticRoots(a: Complex, b: Complex, c: Complex): Complex[] {
  if (cAbs(a) < 1e-300) return cAbs(b) < 1e-300 ? [] : [cDiv(cScale(c, -1), b)];
  const disc = cSub(cMul(b, b), cScale(cMul(a, c), 4));
  const r = Math.sqrt(cAbs(disc));
  const th = Math.atan2(disc.im, disc.re) / 2;
  const sq = { re: r * Math.cos(th), im: r * Math.sin(th) };
  // The numerically stable form: q = −(b + sign·√disc) / 2, roots q/a and c/q.
  const sign = b.re * sq.re + b.im * sq.im >= 0 ? 1 : -1;
  const q = cScale(cAdd(b, cScale(sq, sign)), -0.5);
  return cAbs(q) < 1e-300 ? [cScale(cDiv(b, a), -0.5)] : [cDiv(q, a), cDiv(c, q)];
}

/** The eigenvalues and eigenvectors (as [x, 1] ratios, or [1, 0]) of a 2x2 complex matrix. */
function eigen2(m: Matrix2): { value: Complex; ratio: Complex | null }[] {
  const [[a, b], [c, d]] = m;
  const tr = cAdd(a, d);
  const det = cSub(cMul(a, d), cMul(b, c));
  return quadraticRoots(C1, cScale(tr, -1), det).map((value) => {
    // (M − λ)v = 0: v = [b, λ − a] or [λ − d, c]; the ratio v0 / v1.
    const v0 = cAbs(b) >= cAbs(c) ? b : cSub(value, d);
    const v1 = cAbs(b) >= cAbs(c) ? cSub(value, a) : c;
    return { value, ratio: cAbs(v1) < 1e-300 ? null : cDiv(v0, v1) };
  });
}

export interface TrlStandards {
  /** The thru (zero length: the two reference planes meet), measured S. */
  thru: Matrix2;
  /** The line: a matched line of the reference impedance, longer than the thru, measured S. */
  line: Matrix2;
  /** The same reflect on port 1 and on port 2, measured Γ (S11 and S22 of the reflect measurement). */
  reflect: [Complex, Complex];
  /** What the reflect roughly is: +1 for an open, −1 for a short (picks the root). */
  reflectGuess?: number;
}

export interface TrlCalibration {
  /** Chain matrix of the error box from port 1 to the DUT, up to a scale that cancels. */
  left: Matrix2;
  /** Chain matrix of the error box from the DUT to port 2 (left⁻¹ · thru), same scale. */
  right: Matrix2;
  /** e^(−γl) of the line found from the measurements. */
  lineTransmission: Complex;
  /** The reflect's Γ at the reference plane. */
  reflectGamma: Complex;
}

/**
 * Thru-Reflect-Line calibration (Engen and Hoer) from the three measured standards, on chain
 * matrices: line · thru⁻¹ = X · L · X⁻¹, whose eigenvectors fix the left error box X up to one
 * unknown, which the reflect (the same one-port on both sides) sets. The reference impedance is
 * the line's, taken as `z0`. The line's eigenvalue e^(−γl) is the one inside the unit circle,
 * or with a phase lag for a lossless line: the line should differ from the thru by 20° to 160°.
 * Null when the standards do not determine the error boxes (a line as long as the thru, or a
 * half wavelength longer).
 */
export function trlCalibrate(std: TrlStandards, z0 = 50): TrlCalibration | null {
  const mT = sToAbcd2(std.thru, z0);
  const mL = sToAbcd2(std.line, z0);
  const n = cascadeAbcd2(mL, inv2(mT));
  const eig = eigen2(n);
  if (eig.length !== 2 || !eig[0].ratio || !eig[1].ratio) return null;
  // e^(+γl) belongs to the eigenvector X·[Z, 1], e^(−γl) to X·[−Z, 1].
  const lagFirst = (e: { value: Complex }) => {
    const m = cAbs(e.value);
    return Math.abs(m - 1) > 1e-6 ? m : 1 + (e.value.im < 0 ? -1e-3 : 1e-3);
  };
  const [minus, plus] = lagFirst(eig[0]) <= lagFirst(eig[1]) ? [eig[0], eig[1]] : [eig[1], eig[0]];
  if (cAbs(cSub(minus.value, plus.value)) < 1e-9 * Math.max(1, cAbs(plus.value))) return null;
  const r1 = plus.ratio!;
  const r2 = minus.ratio!;
  const Z = z0;
  // X up to scale, with one unknown w: X(w) = [[(r1 − r2·w) / 2Z, (r1 + r2·w) / 2], [(1 − w) / 2Z, (1 + w) / 2]].
  const xOf = (w: Complex): Matrix2 => [
    [cScale(cSub(r1, cMul(r2, w)), 1 / (2 * Z)), cScale(cAdd(r1, cMul(r2, w)), 0.5)],
    [cScale(cSub(C1, w), 1 / (2 * Z)), cScale(cAdd(C1, w), 0.5)],
  ];
  // Projective reflect impedances Zm = v / i with v = Z·(1 + Γ), i = 1 − Γ, so an ideal open
  // (Γ = +1, i = 0) stays finite instead of dividing by zero.
  const v1 = cScale(cAdd(C1, std.reflect[0]), Z), i1 = cSub(C1, std.reflect[0]);
  const v2 = cScale(cAdd(C1, std.reflect[1]), Z), i2 = cSub(C1, std.reflect[1]);
  // The reflect's impedance seen through X from port 1, as num / den (both linear in w).
  const zr = (x: Matrix2) => ({ num: cSub(cMul(i1, x[0][1]), cMul(v1, x[1][1])), den: cSub(cMul(v1, x[1][0]), cMul(i1, x[0][0])) });
  // The right error box ∝ adj(X) · thru (the scale cancels in the impedances).
  const adj = (x: Matrix2): Matrix2 => [[x[1][1], cScale(x[0][1], -1)], [cScale(x[1][0], -1), x[0][0]]];
  const f = (w: Complex): Complex => {
    const x = xOf(w);
    const { num, den } = zr(x);
    const y = cascadeAbcd2(adj(x), mT);
    // Port 2 looks back through the right box: Zin2 = (D·Zr + B) / (C·Zr + A).
    return cSub(cMul(v2, cAdd(cMul(y[1][0], num), cMul(y[0][0], den))), cMul(i2, cAdd(cMul(y[1][1], num), cMul(y[0][1], den))));
  };
  const c0 = f({ re: 0, im: 0 });
  const fp = f(C1);
  const fm = f({ re: -1, im: 0 });
  const qa = cSub(cScale(cAdd(fp, fm), 0.5), c0);
  const qb = cScale(cSub(fp, fm), 0.5);
  const guess = std.reflectGuess ?? 1;
  let best: TrlCalibration | null = null;
  let bestDist = Infinity;
  for (const w of quadraticRoots(qa, qb, c0)) {
    const x = xOf(w);
    const { num, den } = zr(x);
    const zDen = cScale(den, Z);
    const gDen = cAdd(num, zDen);
    if (cAbs(gDen) < 1e-300) continue;
    const g = cDiv(cSub(num, zDen), gDen);
    const dist = Math.hypot(g.re - guess, g.im);
    const ix = inv2(x);
    if (!ix.flat().every((v) => Number.isFinite(v.re) && Number.isFinite(v.im))) continue;
    if (dist < bestDist) {
      bestDist = dist;
      best = { left: x, right: cascadeAbcd2(ix, mT), lineTransmission: minus.value, reflectGamma: g };
    }
  }
  return best;
}

/** The DUT's S-parameters from a measurement and a TRL calibration of the same frequency. */
export function deembedTrl(sMeas: Matrix2, cal: TrlCalibration, z0 = 50): Matrix2 {
  return abcdToS2(cascadeAbcd2(cascadeAbcd2(inv2(cal.left), sToAbcd2(sMeas, z0)), inv2(cal.right)), z0);
}

// ---------- two-port noise parameters ----------

/**
 * Noise figure (dB) with a source of reflection `gammaS`, from the noise parameters:
 * F = Fmin + 4·rn·|Γs − Γopt|² / ((1 − |Γs|²)·|1 + Γopt|²), rn = Rn / Z0.
 */
export function noiseFigureDb(nfMinDb: number, gammaOpt: Complex, rnOhm: number, gammaS: Complex = { re: 0, im: 0 }, z0 = 50): number {
  const fMin = 10 ** (nfMinDb / 10);
  const rn = rnOhm / z0;
  const den = (1 - cAbs2(gammaS)) * cAbs2(cAdd(C1, gammaOpt));
  if (!(den > 0)) return Infinity;
  return 10 * Math.log10(fMin + (4 * rn * cAbs2(cSub(gammaS, gammaOpt))) / den);
}

export interface NoiseParams {
  nfMinDb: number;
  gammaOpt: Complex;
  /** Optimum source impedance (Ω). */
  zOpt: Complex;
  /** Equivalent noise resistance (Ω) and normalised to Z0. */
  rnOhm: number;
  rn: number;
  /** Noise figure with a Z0 source (Γs = 0), dB. */
  nf50Db: number;
}

/**
 * The noise parameters at one frequency as ngspice's .sp writes them (NFmin in dB, Γopt as
 * `sopt`, Rn in ohms), with Zopt and the noise figure from a Z0 source.
 */
export function twoPortNoiseParams(nfMinDb: number, gammaOpt: Complex, rnOhm: number, z0 = 50): NoiseParams {
  return {
    nfMinDb,
    gammaOpt,
    zOpt: gammaToZ(gammaOpt.re, gammaOpt.im, z0),
    rnOhm,
    rn: rnOhm / z0,
    nf50Db: noiseFigureDb(nfMinDb, gammaOpt, rnOhm, { re: 0, im: 0 }, z0),
  };
}

// ---------- mixed-mode differential S-parameters ----------

export interface MixedModeTwoPort {
  sdd: Matrix2;
  scc: Matrix2;
  sdc: Matrix2;
  scd: Matrix2;
}

const mmTerm = (s: Complex[][], p: number, q: number, r: number, t: number, sign2: number, sign3: number, sign4: number): Complex => ({
  re: 0.5 * (s[p][r].re + sign2 * s[p][t].re + sign3 * s[q][r].re + sign4 * s[q][t].re),
  im: 0.5 * (s[p][r].im + sign2 * s[p][t].im + sign3 * s[q][r].im + sign4 * s[q][t].im),
});

/**
 * Converts a 4-port (or >= 4-port) single-ended S-matrix into mixed-mode differential/common
 * 2-port S-matrices (`Sdd`, `Scc`, `Sdc`, `Scd`). `diffPort1` and `diffPort2` are 0-based
 * `[plus, minus]` port indices (default `[0, 1]` and `[2, 3]`).
 */
export function mixedModeSParams(s: Complex[][], diffPort1: [number, number] = [0, 1], diffPort2: [number, number] = [2, 3]): MixedModeTwoPort {
  const pairs = [diffPort1, diffPort2];
  const block = (s2: number, s3: number, s4: number): Matrix2 => [
    [mmTerm(s, pairs[0][0], pairs[0][1], pairs[0][0], pairs[0][1], s2, s3, s4), mmTerm(s, pairs[0][0], pairs[0][1], pairs[1][0], pairs[1][1], s2, s3, s4)],
    [mmTerm(s, pairs[1][0], pairs[1][1], pairs[0][0], pairs[0][1], s2, s3, s4), mmTerm(s, pairs[1][0], pairs[1][1], pairs[1][0], pairs[1][1], s2, s3, s4)],
  ];
  return {
    sdd: block(-1, -1, 1),
    scc: block(1, 1, 1),
    sdc: block(1, -1, -1),
    scd: block(-1, 1, -1),
  };
}

/** Converts a 2-port single-ended S-matrix `(p+, p-)` into 1-port differential/common-mode terms. */
export function mixedModeOnePort(s: Matrix2): { sdd: Complex; scc: Complex; sdc: Complex; scd: Complex } {
  return {
    sdd: mmTerm(s, 0, 1, 0, 1, -1, -1, 1),
    scc: mmTerm(s, 0, 1, 0, 1, 1, 1, 1),
    sdc: mmTerm(s, 0, 1, 0, 1, 1, -1, -1),
    scd: mmTerm(s, 0, 1, 0, 1, -1, 1, -1),
  };
}

/** Differential-to-common-mode rejection ratio in dB: `20·log10(|Sdd21| / |Scd21|)`. */
export function mixedModeCmrrDb(mm: MixedModeTwoPort): number {
  return 20 * Math.log10(cAbs(mm.sdd[1][0]) / Math.max(cAbs(mm.scd[1][0]), 1e-300));
}

// ---------- stability & noise circles ----------

export interface StabilityCircle {
  cx: number;
  cy: number;
  radius: number;
  /** True when the stable Gamma region is inside the circle (|S_other| < 1 when origin is inside). */
  insideStable: boolean;
}

function stabilityCircleCore(sSelf: Complex, sOther: Complex, s12: Complex, s21: Complex): StabilityCircle {
  const det = cSub(cMul(sSelf, sOther), cMul(s12, s21));
  const denom = cAbs2(sSelf) - cAbs2(det);
  if (Math.abs(denom) <= 1e-30) return { cx: NaN, cy: NaN, radius: Infinity, insideStable: cAbs2(sOther) < 1 };
  const center = cScale(cConj(cSub(sSelf, cMul(det, cConj(sOther)))), 1 / denom);
  return {
    cx: center.re,
    cy: center.im,
    radius: Math.abs(cAbs(cMul(s12, s21)) / denom),
    insideStable: denom < 0,
  };
}

/** Output (load) stability circle in the Gamma_L plane (`|Gamma_in| = 1`). */
export function loadStabilityCircle(s11: Complex, s12: Complex, s21: Complex, s22: Complex): StabilityCircle {
  return stabilityCircleCore(s22, s11, s12, s21);
}

/** Input (source) stability circle in the Gamma_S plane (`|Gamma_out| = 1`). */
export function sourceStabilityCircle(s11: Complex, s12: Complex, s21: Complex, s22: Complex): StabilityCircle {
  return stabilityCircleCore(s11, s22, s12, s21);
}

export interface NoiseCircle {
  cx: number;
  cy: number;
  radius: number;
  nfDb: number;
  nfMinDb: number;
}

/**
 * Constant-noise-figure circle in the Gamma_S plane for target `nfDb >= nfMinDb`,
 * given `gammaOpt` and normalized noise resistance `rn = Rn / Z0`.
 */
export function noiseCircle(nfMinDb: number, gammaOpt: Complex, rn: number, nfDb: number): NoiseCircle {
  const fMin = Math.pow(10, nfMinDb / 10);
  const f = Math.max(fMin, Math.pow(10, nfDb / 10));
  if (!(rn > 0)) return { cx: gammaOpt.re, cy: gammaOpt.im, radius: 0, nfDb, nfMinDb };
  const onePlusOpt = cAbs2(cAdd(C1, gammaOpt));
  const N = ((f - fMin) / (4 * rn)) * onePlusOpt;
  const cx = gammaOpt.re / (1 + N);
  const cy = gammaOpt.im / (1 + N);
  const radSq = Math.max(0, N * (N + 1 - cAbs2(gammaOpt)));
  return { cx, cy, radius: Math.sqrt(radSq) / (1 + N), nfDb, nfMinDb };
}

// ---------- h21 / fT / fmax ----------

/** Short-circuit current gain h21 from 2-port S-parameters: -2·S21 / ((1 - S11)(1 + S22) + S12·S21). */
export function h21FromS(s11: Complex, s12: Complex, s21: Complex, s22: Complex): Complex {
  const den = cAdd(cMul(cSub(C1, s11), cAdd(C1, s22)), cMul(s12, s21));
  return cDiv(cScale(s21, -2), den);
}

/** |h21| in dB across a frequency series. */
export function h21Db(s11: ComplexSeries, s12: ComplexSeries, s21: ComplexSeries, s22: ComplexSeries): Float64Array {
  const n = Math.min(s11.re.length, s12.re.length, s21.re.length, s22.re.length);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const h = h21FromS({ re: s11.re[i], im: s11.im[i] }, { re: s12.re[i], im: s12.im[i] }, { re: s21.re[i], im: s21.im[i] }, { re: s22.re[i], im: s22.im[i] });
    out[i] = 20 * Math.log10(Math.max(cAbs(h), 1e-300));
  }
  return out;
}

/**
 * First frequency where `db` falls through 0 dB (from above), interpolated linearly in
 * log-frequency (gain rolls off in dB per decade). Null when it never crosses in the sweep.
 */
export function zeroDbCrossing(freq: ArrayLike<number>, db: ArrayLike<number>): number | null {
  for (let i = 1; i < Math.min(freq.length, db.length); i++) {
    const a = db[i - 1];
    const b = db[i];
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if (a > 0 && b <= 0) {
      const t = a / (a - b);
      const f0 = freq[i - 1];
      const f1 = freq[i];
      if (f0 > 0 && f1 > 0) return Math.pow(10, Math.log10(f0) + t * (Math.log10(f1) - Math.log10(f0)));
      return f0 + t * (f1 - f0);
    }
  }
  return null;
}

/** Transition frequency fT (Hz) where |h21| = 1, from 2-port S-parameters; null when |h21| never falls through 0 dB. */
export function transitionFrequency(freq: ArrayLike<number>, s11: ComplexSeries, s12: ComplexSeries, s21: ComplexSeries, s22: ComplexSeries): number | null {
  return zeroDbCrossing(freq, h21Db(s11, s12, s21, s22));
}

/** Maximum oscillation frequency fmax (Hz) where Mason's U falls through 0 dB; null when it never does in the sweep. */
export function maxOscillationFrequency(freq: ArrayLike<number>, s11: ComplexSeries, s12: ComplexSeries, s21: ComplexSeries, s22: ComplexSeries): number | null {
  return zeroDbCrossing(freq, masonGain(s11, s12, s21, s22).uDb);
}

// ---------- passive characterization (inductors, capacitors, transformers) ----------

/** 1-port input impedance Z = z0 · (1 + S11) / (1 - S11). */
export function oneportZ(s11: Complex, z0 = 50): Complex {
  return gammaToZ(s11.re, s11.im, z0);
}

/** 1-port input admittance Y = (1 - S11) / (z0 · (1 + S11)). */
export function oneportY(s11: Complex, z0 = 50): Complex {
  return cScale(cDiv(cSub(C1, s11), cAdd(C1, s11)), 1 / z0);
}

export interface PassiveMetrics {
  /** Input impedance the metrics are computed from (ohm). */
  zRe: Float64Array;
  zIm: Float64Array;
  /** Effective inductance Im(Z) / (2πf) in henry (negative where the part is capacitive). */
  lEff: Float64Array;
  /** Effective capacitance -1 / (2πf · Im(Z)) in farad (negative where the part is inductive). */
  cEff: Float64Array;
  /** Quality factor |Im(Z) / Re(Z)|. */
  q: Float64Array;
  /** Peak Q and where it occurs. */
  qPeak: number | null;
  qPeakFreq: number | null;
  /** Self-resonant frequency: the first frequency where Im(Z) changes sign; null when it does not within the sweep. */
  srf: number | null;
}

/** L_eff, C_eff, Q and SRF of a passive from its input impedance across frequency. */
export function passiveMetricsFromZ(freq: ArrayLike<number>, zRe: ArrayLike<number>, zIm: ArrayLike<number>): PassiveMetrics {
  const n = Math.min(freq.length, zRe.length, zIm.length);
  const out: PassiveMetrics = {
    zRe: Float64Array.from({ length: n }, (_, i) => zRe[i]),
    zIm: Float64Array.from({ length: n }, (_, i) => zIm[i]),
    lEff: new Float64Array(n),
    cEff: new Float64Array(n),
    q: new Float64Array(n),
    qPeak: null,
    qPeakFreq: null,
    srf: null,
  };
  for (let i = 0; i < n; i++) {
    const w = 2 * Math.PI * freq[i];
    const x = zIm[i];
    const r = zRe[i];
    out.lEff[i] = w > 0 ? x / w : NaN;
    out.cEff[i] = w > 0 && x !== 0 ? -1 / (w * x) : NaN;
    out.q[i] = r !== 0 ? Math.abs(x / r) : Infinity;
    if (Number.isFinite(out.q[i]) && (out.qPeak === null || out.q[i] > out.qPeak)) {
      out.qPeak = out.q[i];
      out.qPeakFreq = freq[i];
    }
    if (out.srf === null && i > 0) {
      const a = zIm[i - 1];
      if (Number.isFinite(a) && Number.isFinite(x) && a !== 0 && Math.sign(a) !== Math.sign(x)) {
        const t = a / (a - x);
        const f0 = freq[i - 1];
        const f1 = freq[i];
        out.srf = f0 > 0 && f1 > 0 ? Math.pow(10, Math.log10(f0) + t * (Math.log10(f1) - Math.log10(f0))) : f0 + t * (f1 - f0);
      }
    }
  }
  return out;
}

/** Passive metrics of a 1-port from its S11 (Z = z0·(1+S11)/(1-S11)). */
export function oneportPassiveMetrics(freq: ArrayLike<number>, s11: ComplexSeries, z0 = 50): PassiveMetrics {
  const n = Math.min(freq.length, s11.re.length);
  const zRe = new Float64Array(n);
  const zIm = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const z = oneportZ({ re: s11.re[i], im: s11.im[i] }, z0);
    zRe[i] = z.re;
    zIm[i] = z.im;
  }
  return passiveMetricsFromZ(freq, zRe, zIm);
}

/**
 * Passive metrics of a 2-port measured with port 2 grounded (the usual way to characterize a
 * spiral inductor): Z_in = 1 / Y11, so Q = -Im(Y11) / Re(Y11) and L_eff = Im(1/Y11) / ω.
 */
export function twoPortGroundedPassiveMetrics(freq: ArrayLike<number>, s11: ComplexSeries, s12: ComplexSeries, s21: ComplexSeries, s22: ComplexSeries, z0 = 50): PassiveMetrics {
  const n = Math.min(freq.length, s11.re.length, s12.re.length, s21.re.length, s22.re.length);
  const zRe = new Float64Array(n);
  const zIm = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const y = sToY2(
      [
        [{ re: s11.re[i], im: s11.im[i] }, { re: s12.re[i], im: s12.im[i] }],
        [{ re: s21.re[i], im: s21.im[i] }, { re: s22.re[i], im: s22.im[i] }],
      ],
      z0,
    );
    const z = cDiv(C1, y[0][0]);
    zRe[i] = z.re;
    zIm[i] = z.im;
  }
  return passiveMetricsFromZ(freq, zRe, zIm);
}

/** Z (or Y) parameter matrices of a 2-port S-parameter series, as per-element complex series. */
export function twoPortNetworkSeries(kind: "z" | "y", s11: ComplexSeries, s12: ComplexSeries, s21: ComplexSeries, s22: ComplexSeries, z0 = 50): { re: Float64Array; im: Float64Array }[][] {
  const n = Math.min(s11.re.length, s12.re.length, s21.re.length, s22.re.length);
  const out = [0, 1].map(() => [0, 1].map(() => ({ re: new Float64Array(n), im: new Float64Array(n) })));
  for (let i = 0; i < n; i++) {
    const s: Matrix2 = [
      [{ re: s11.re[i], im: s11.im[i] }, { re: s12.re[i], im: s12.im[i] }],
      [{ re: s21.re[i], im: s21.im[i] }, { re: s22.re[i], im: s22.im[i] }],
    ];
    const m = kind === "z" ? sToZ2(s, z0) : sToY2(s, z0);
    for (let r = 0; r < 2; r++)
      for (let c = 0; c < 2; c++) {
        out[r][c].re[i] = m[r][c].re;
        out[r][c].im[i] = m[r][c].im;
      }
  }
  return out;
}

// ---------- RF power ----------

/**
 * Open-circuit (Thevenin) peak voltage of a source of impedance `z0` that delivers `dbm` of
 * available power into a matched load: V_pk = sqrt(8 · z0 · P_avail).
 */
export function dbmToPeakVoltage(dbm: number, z0 = 50): number {
  return Math.sqrt(8 * z0 * Math.pow(10, (dbm - 30) / 10));
}

/** Available power in dBm of a source of impedance `z0` with open-circuit peak voltage `vpk`. */
export function peakVoltageToDbm(vpk: number, z0 = 50): number {
  return 10 * Math.log10(Math.max((vpk * vpk) / (8 * z0), 1e-300)) + 30;
}

export { cAdd, cSub, cMul, cDiv, cAbs, cConj };

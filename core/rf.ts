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

export { cAdd, cSub, cMul, cDiv, cAbs, cConj };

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
  /** True at frequencies where K >= 1 and |Delta| < 1 (unconditionally stable, MAG applies). */
  unconditionallyStable: boolean[];
  /** Magnitude of determinant |S11*S22 - S12*S21|. */
  deltaMag: Float64Array;
}

export interface ComplexSeries {
  re: ArrayLike<number>;
  im: ArrayLike<number>;
}

/** Computes 2-port stability (K, mu) and maximum gain (MAG/MSG in dB) from S11, S12, S21, S22. */
export function twoPortMetrics(s11: ComplexSeries, s12: ComplexSeries, s21: ComplexSeries, s22: ComplexSeries): TwoPortMetrics {
  const n = Math.min(s11.re.length, s12.re.length, s21.re.length, s22.re.length);
  const k = new Float64Array(n);
  const mu = new Float64Array(n);
  const gmaxDb = new Float64Array(n);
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
  }
  return { k, mu, gmaxDb, unconditionallyStable, deltaMag };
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

export { cAdd, cSub, cMul, cDiv, cAbs };

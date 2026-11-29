// Loop stability analysis (Tian-Middlebrook bidirectional method).
// Pure: runs in the UI and in Node.
//
// An `iprobe` sits in series between node `p` (a) and node `n` (b).
// During normal analyses it is a 0 V short. During stability analysis we run two AC passes
// at the exact same DC operating point with all other AC stimuli zeroed:
//   Pass 1 (voltage injection): V_inj a b dc 0 ac 1,   I_inj = 0   -> v1 = V(b), i1 = I(V_inj)
//   Pass 2 (current injection): V_inj a b dc 0 ac 0,   I_inj 0 b dc 0 ac 1 -> v2 = V(b), i2 = I(V_inj)
// Let det = v1*i2 - v2*i1 and S = -(2*det + v1 + i2).
// The exact bidirectional loop gain (return ratio, positive at DC for negative feedback) is:
//   T = S / (1 - S)
// This formula is invariant under probe reversal (swapping p and n) and accounts for both
// forward and reverse transmission through the loop.

export interface Complex {
  re: number;
  im: number;
}

const add = (a: Complex, b: Complex): Complex => ({ re: a.re + b.re, im: a.im + b.im });
const sub = (a: Complex, b: Complex): Complex => ({ re: a.re - b.re, im: a.im - b.im });
const mul = (a: Complex, b: Complex): Complex => ({ re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re });
const div = (a: Complex, b: Complex): Complex => {
  const d = b.re * b.re + b.im * b.im;
  if (d === 0) return { re: NaN, im: NaN };
  return { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d };
};
const scale = (a: Complex, k: number): Complex => ({ re: a.re * k, im: a.im * k });

export interface TianPass {
  /** Voltage at the probe's injection node (b). */
  vbRe: ArrayLike<number>;
  vbIm: ArrayLike<number>;
  /** Current through the series voltage source V_inj from a to b. */
  ivRe: ArrayLike<number>;
  ivIm: ArrayLike<number>;
}

/** Exact Tian-Middlebrook loop gain T(jw) at every frequency point. */
export function tianLoopGain(pass1: TianPass, pass2: TianPass): { re: Float64Array; im: Float64Array } {
  const n = Math.min(pass1.vbRe.length, pass1.ivRe.length, pass2.vbRe.length, pass2.ivRe.length);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const one: Complex = { re: 1, im: 0 };
  for (let k = 0; k < n; k++) {
    const v1: Complex = { re: pass1.vbRe[k], im: pass1.vbIm[k] };
    const i1: Complex = { re: pass1.ivRe[k], im: pass1.ivIm[k] };
    const v2: Complex = { re: pass2.vbRe[k], im: pass2.vbIm[k] };
    const i2: Complex = { re: pass2.ivRe[k], im: pass2.ivIm[k] };
    const det = sub(mul(v1, i2), mul(v2, i1));
    const s = scale(add(add(scale(det, 2), v1), i2), -1);
    const t = div(s, sub(one, s));
    re[k] = t.re;
    im[k] = t.im;
  }
  return { re, im };
}

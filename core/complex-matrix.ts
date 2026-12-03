// Small dense complex linear algebra for the RF and EM network code (core/pex-rf.ts,
// core/em-extract.ts, core/em-job.ts): add, multiply, invert, solve. Pure.

import type { Complex } from "./rf.ts";

export const cx = (re: number, im = 0): Complex => ({ re, im });
export const cadd = (a: Complex, b: Complex): Complex => ({ re: a.re + b.re, im: a.im + b.im });
export const csub = (a: Complex, b: Complex): Complex => ({ re: a.re - b.re, im: a.im - b.im });
export const cmul = (a: Complex, b: Complex): Complex => ({ re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re });
export const cdiv = (a: Complex, b: Complex): Complex => {
  const d = b.re * b.re + b.im * b.im;
  return { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d };
};
export const cinv = (a: Complex): Complex => cdiv(cx(1), a);
export const cabs = (a: Complex): number => Math.hypot(a.re, a.im);

/** Product of two complex matrices. */
export function cmatmul(a: Complex[][], b: Complex[][]): Complex[][] {
  return a.map((row) => b[0].map((_, j) => row.reduce((s, x, k) => cadd(s, cmul(x, b[k][j])), cx(0))));
}

/** Inverse of a complex matrix (Gauss–Jordan with partial pivoting). */
export function invertComplex(m: Complex[][]): Complex[][] {
  const n = m.length;
  const a = m.map((row, i) => [...row.map((c) => ({ ...c })), ...Array.from({ length: n }, (_, j) => ({ re: i === j ? 1 : 0, im: 0 }))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (cabs(a[r][c]) > cabs(a[p][c])) p = r;
    if (cabs(a[p][c]) < 1e-300) throw new Error("The impedance matrix is singular: two ports short each other. Check the ports' pins.");
    [a[c], a[p]] = [a[p], a[c]];
    const piv = a[c][c];
    for (let j = 0; j < 2 * n; j++) a[c][j] = cdiv(a[c][j], piv);
    for (let r = 0; r < n; r++) if (r !== c) {
      const f = a[r][c];
      if (f.re === 0 && f.im === 0) continue;
      for (let j = 0; j < 2 * n; j++) a[r][j] = csub(a[r][j], cmul(f, a[c][j]));
    }
  }
  return a.map((row) => row.slice(n));
}

/** Solves A·x = b (Gaussian elimination with partial pivoting). */
export function solveComplex(m: Complex[][], b: Complex[]): Complex[] {
  const n = m.length;
  const a = m.map((row, i) => [...row.map((c) => ({ ...c })), { ...b[i] }]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (cabs(a[r][c]) > cabs(a[p][c])) p = r;
    if (cabs(a[p][c]) < 1e-300) throw new Error("The network is singular: a node floats with nothing to ground. Check the ports' pins.");
    [a[c], a[p]] = [a[p], a[c]];
    for (let r = c + 1; r < n; r++) {
      const f = cdiv(a[r][c], a[c][c]);
      if (f.re === 0 && f.im === 0) continue;
      for (let j = c; j <= n; j++) a[r][j] = csub(a[r][j], cmul(f, a[c][j]));
    }
  }
  const x: Complex[] = new Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let s = a[r][n];
    for (let j = r + 1; j < n; j++) s = csub(s, cmul(a[r][j], x[j]));
    x[r] = cdiv(s, a[r][r]);
  }
  return x;
}

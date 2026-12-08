// Small pure helpers shared by the foundry digital flow's modules (standard cells, STA, place and
// route, router, hardening, co-simulation): one copy of each, so every module sorts, rounds and
// walks the metal stack the same way.
//
// Pure: no Node or DOM imports, no PDK names. Deterministic: plain IEEE-754 arithmetic only.

import { CUT_LINKS, METAL_STACK, type DrcRules, type LayerName } from "./layout-types.ts";

/** Code-unit order: the same on every computer (no locale). */
export const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Rounded to 1e-6. */
export const r6 = (v: number) => Math.round(v * 1e6) / 1e6;

/** Rounded to 1e-9. */
export const r9 = (v: number) => Math.round(v * 1e9) / 1e9;

/** A metal's position in the stack (-1 for anything else). */
export const metalIndex = (l: LayerName) => METAL_STACK.indexOf(l);

/** The cut layers from `lower` up to `upper` (two metals of the stack, in either order). */
export function cutsBetween(lower: LayerName, upper: LayerName): { cut: LayerName; lower: LayerName; upper: LayerName }[] {
  const a = metalIndex(lower), b = metalIndex(upper);
  const out: { cut: LayerName; lower: LayerName; upper: LayerName }[] = [];
  for (let i = Math.min(a, b); i < Math.max(a, b); i++) {
    const lo = METAL_STACK[i], hi = METAL_STACK[i + 1];
    const link = CUT_LINKS.find(([, ls]) => ls[0] === lo && ls[1] === hi);
    if (link) out.push({ cut: link[0], lower: lo, upper: hi });
  }
  return out;
}

/** The largest enclosure of `cut` by `outer` the rules ask for (sides or ends; device- or tap-only rules left out). */
export function enclosure(rules: DrcRules, cut: LayerName, outer: LayerName): number {
  let v = 0;
  for (const r of rules.minEnclosure) if (r.inner === cut && r.outer.includes(outer) && !r.only && (!r.where || r.where === outer)) v = Math.max(v, r.value, r.ends ?? 0);
  return v;
}

const LN2 = 0.6931471805599453;

/** Deterministic natural logarithm: range reduction to [1, 2) and the atanh series (plain IEEE-754 arithmetic, the same digits on every engine). */
export function detLn(x: number): number {
  if (!(x > 0)) return NaN;
  let k = 0;
  let m = x;
  while (m >= 2) { m *= 0.5; k++; }
  while (m < 1) { m *= 2; k--; }
  const y = (m - 1) / (m + 1);
  const y2 = y * y;
  let term = y, sum = y;
  for (let n = 3; n <= 31; n += 2) {
    term *= y2;
    sum += term / n;
  }
  return k * LN2 + 2 * sum;
}

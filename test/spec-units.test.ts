// Spec units from the waveform evaluator's own unit algebra (inferBinaryUnit in core/wavemath.ts),
// checked as rules and as properties over random expressions: wrapping an expression in brackets,
// a sign, a plain scale factor or a sum with itself never changes its unit; a factor of a thousand
// takes it away (a conversion, mV); two units summed give none. Spec unit inference was fixed one
// shape at a time in three dogfood rounds (sums, means, a leading sign); this holds every shape.

import assert from "node:assert/strict";
import { test } from "node:test";
import { expressionSignalUnit as unit } from "../app/src/model/specs.ts";

test("rules: one unit kept through sums, means and signs; products and ratios named; mixes have none", () => {
  const cases: [string, string][] = [
    ["=v(a)", "V"],
    ["=v(a)-v(b)", "V"],
    ["=-(v(a)+v(b))/2", "V"],
    ["=0.5*(i(VL)+i(VM))", "A"],
    ["=2*v(a)", "V"],
    ["=1000*v(a)", ""],
    // A sign carries the factor with it: both terms are -1000 V, so the sum over 1000 is in V.
    ["=(-(1000*v(a)) + (-1000*v(b)))/1000", "V"],
    ["=(-1000*v(a) + 1000*v(b))/1000", "V"],
    ["=(-(1000*v(a)) + 1000*v(b))/1000", "V"],
    ["=v(a)/1e3", ""],
    ["=v(a)+i(VL)", ""],
    ["=v(a)*i(VL)", "W"],
    ["=v(a)/i(VL)", "Ω"],
    ["=v(a)/v(b)", ""],
    ["=db20(v(a))", "dB"],
    ["=2*pi*v(a)", "V"],
    ["=", ""],
    ["=v(a", ""],
    // Factors in any order: their product decides (1000/1000 is no conversion; 10*10 is one).
    ["=1000*v(a)/1000", "V"],
    ["=10*10*v(a)", ""],
    ["=10*(10*v(a))", ""],
    ["=abs(-2)*v(a)", "V"],
    ["=max(v(a), 0)", "V"],
    ["=min(v(a), v(b))/2", "V"],
    ["=max(v(a), i(VL))", ""],
    ["=I(VL)*2", "A"],
    ["=zre_1_1*2", "Ω"],
    ["=nf+1", "dB"],
  ];
  for (const [e, u] of cases) assert.equal(unit(e), u, e);
});

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("properties over random expressions", () => {
  const r = rng(42);
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
  const gen = (depth: number): string => {
    if (depth <= 0 || r() < 0.3) return pick(["v(a)", "v(b)", "v(out)", "i(VL)", "i(VDD)", "2", "0.5"]);
    const a = gen(depth - 1);
    const b = gen(depth - 1);
    return pick([`${a}+${b}`, `${a}-${b}`, `(${a})*${b}`, `(${a})/(${b})`, `(${a})`, `-(${a})`, `abs(${a})`]);
  };
  let checked = 0;
  for (let k = 0; k < 400; k++) {
    const e = gen(4);
    const u = unit(`=${e}`);
    const same = [`(${e})`, `+(${e})`, `-(${e})`, `2*(${e})`, `(${e})/2`, `(${e})+(${e})`, `0.5*((${e})-(${e}))`];
    for (const f of same) assert.equal(unit(`=${f}`), u, `${f} vs ${e}`);
    if (u) {
      assert.equal(unit(`=1000*(${e})`), "", `1000*(${e})`);
      assert.equal(unit(`=(${e})/1e3`), "", `(${e})/1e3`);
      const other = u === "V" ? "i(VL)" : "v(a)";
      if (u === "V" || u === "A") assert.equal(unit(`=(${e})+${other}`), "", `(${e})+${other}`);
      checked++;
    }
  }
  assert.ok(checked > 100, `only ${checked} expressions had a unit`);
});

test("a chain of factors gives the unit of their product, in any order and grouping", () => {
  const r = rng(7);
  const factors = [0.5, 2, 3, 10, 0.1, 1000, 1e-3, 50, 0.02];
  for (let k = 0; k < 300; k++) {
    const n = 1 + Math.floor(r() * 4);
    const fs = Array.from({ length: n }, () => factors[Math.floor(r() * factors.length)]);
    const ops = fs.map(() => (r() < 0.5 ? "*" : "/"));
    const product = fs.reduce((p, f, i) => (ops[i] === "*" ? p * f : p / f), 1);
    // A product on the bound itself (0.01, 100) rounds either way: not a question of order.
    if ([0.01, 100].some((b) => Math.abs(Math.abs(product) / b - 1) < 1e-9)) continue;
    const want = Math.abs(product) > 0.01 && Math.abs(product) < 100 ? "V" : "";
    // Left to right, and nested right to left: the same unit.
    const flat = `v(a)${fs.map((f, i) => `${ops[i]}${f}`).join("")}`;
    let nested = "v(a)";
    for (let i = fs.length - 1; i >= 0; i--) nested = ops[i] === "*" ? `${fs[i]}*(${nested})` : `(${nested})/${fs[i]}`;
    assert.equal(unit(`=${flat}`), want, flat);
    assert.equal(unit(`=${nested}`), want, nested);
  }
});

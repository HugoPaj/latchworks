// Layout speed guard. A generated inverter chain at 600 and 2 000 transistors (3.4 times the
// shapes): moving one device, extraction, the built-in DRC and the PEX extraction must stay
// within generous absolute budgets, and grow with the layout, not with its square (before this
// guard, 3.4 times the shapes cost 11 to 12 times as long, and the PEX of the larger chain
// overflowed the call stack). Budgets are many times what a desktop machine needs
// (`node test/layout-scale.test.ts` prints the real numbers), so this only fails when
// something has become slow in kind, not in degree. No simulator needed; it is in
// `npm run test:engine` for its running time (about 15 s).

import assert from "node:assert/strict";
import { test } from "node:test";
import { extractLayout, generateLayoutFromCell, moveLayoutInstance, runDrc, type LayoutCell } from "../core/layout.ts";
import { extractParasiticSubckt } from "../core/pex.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { inverterChain } from "../tools/scale-circuits.ts";

const pdk = loadPdk("sky130");

function chain(stages: number) {
  const c = inverterChain(stages);
  c.instances = c.instances.filter((i) => "device" in i && i.device);
  return { circuit: c, layout: generateLayoutFromCell(c, { pdk }, { route: true, name: "chain" }) };
}

/** The fastest of `n` runs (ms), so a GC pause or a busy runner does not read as a change in complexity. */
function best(n: number, f: () => unknown): number {
  let ms = Infinity;
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    f();
    ms = Math.min(ms, performance.now() - t);
  }
  return ms;
}

const ops: Record<string, (l: LayoutCell) => unknown> = {
  "move one device": (l) => moveLayoutInstance(l, l.devices[0].id, 1000, 0, { gridUm: 0.005 }),
  extraction: (l) => extractLayout(l),
  "built-in DRC": (l) => runDrc(l),
};

/** Milliseconds allowed at 2 000 transistors (about 94 000 shapes); measured values are 80 to 1 300 ms. */
const BUDGET: Record<string, number> = { "move one device": 1500, extraction: 5000, "built-in DRC": 15000 };

test("layout editing, extraction and DRC grow with the layout, not with its square", () => {
  const small = chain(300).layout;
  const large = chain(1000).layout;
  const ratio = large.shapes.length / small.shapes.length;
  assert.ok(ratio > 3 && ratio < 4, `the chains differ ${ratio.toFixed(2)} times in shapes`);
  for (const [name, f] of Object.entries(ops)) {
    const a = best(3, () => f(small));
    const b = best(3, () => f(large));
    console.log(`${name}: ${a.toFixed(0)} ms at ${small.shapes.length} shapes, ${b.toFixed(0)} ms at ${large.shapes.length}`);
    assert.ok(b <= BUDGET[name], `${name}: ${b.toFixed(0)} ms is over the ${BUDGET[name]} ms budget at ${large.shapes.length} shapes`);
    // 3.4 times the shapes may cost at most 8 times as long (it was 11 to 12; linear is 3.4), plus a floor for timer noise.
    assert.ok(b <= Math.max(8 * a, 60), `${name}: ${a.toFixed(0)} ms at ${small.shapes.length} shapes but ${b.toFixed(0)} ms at ${large.shapes.length}`);
  }
});

test("the PEX extraction of a 2 000-transistor chain finishes (it overflowed the call stack before)", () => {
  const { circuit, layout } = chain(1000);
  const t = performance.now();
  const pex = extractParasiticSubckt(circuit, layout, { pdk }, { name: "chain_pex" });
  const ms = performance.now() - t;
  console.log(`PEX: ${ms.toFixed(0)} ms at ${layout.shapes.length} shapes`);
  assert.match(pex.spice, /\.subckt chain_pex/i);
  assert.ok(ms <= 90_000, `PEX: ${ms.toFixed(0)} ms is over the 90 s budget`);
});

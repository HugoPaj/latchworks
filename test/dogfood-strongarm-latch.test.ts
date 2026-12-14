// Dogfood round: an IHP SG13G2 StrongARM comparator with inverters and a NOR latch, placed as
// blocks under one cell. What it turned up in the tool: a delay that answered a later clock edge
// with no word of it, a child's diff-pair rule hiding its mirrored outputs from the parent's
// balance check, a narrow row placed flush left under a wide one, and the symmetric channel's two
// twisted tracks side by side, coupling the outputs more than they need.

import assert from "node:assert/strict";
import { test } from "node:test";
import { measureAll, summarise, type RunResult } from "../app/src/model/specs.ts";
import { worstOfRuns } from "../tools/mcp-tools-sim.ts";
import type { ResultSet } from "../app/src/model/results.ts";
import type { Measurement } from "../core/model/types.ts";
import { deriveRules, generateLayoutFromCell, type LayoutCell } from "../core/layout.ts";
import { composeBlockRows } from "../core/layout-compose.ts";
import { matchedNetPairs } from "../core/pex-budget.ts";
import { extractParasiticSubckt } from "../core/pex.ts";
import { templateProject } from "../core/model/templates.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";

const um = (v: number) => Math.round(v * 1000);

/**
 * A transient result over 7 ns: the clock rises at 1, 3 and 5 ns and falls at 2, 4 and 6 ns; q
 * starts past mid-swing, falls at 1.2 ns and rises at `qRise` (3.2 ns by default).
 */
function latchRun(qRise = 3.2e-9): ResultSet {
  const n = 1401, x = new Float64Array(n), clk = new Float64Array(n), q = new Float64Array(n);
  const ramp = (t: number, at: number, from: number, to: number) => (t <= at ? from : t >= at + 0.05e-9 ? to : from + ((to - from) * (t - at)) / 0.05e-9);
  for (let i = 0; i < n; i++) {
    const t = (i * 7e-9) / (n - 1);
    x[i] = t;
    const ph = t % 2e-9;
    clk[i] = ph < 1e-9 ? ramp(ph, 1e-9 - 0.05e-9, 0, 0) : ramp(ph, 1e-9, 0, 1.2) * (ph < 1.95e-9 ? 1 : 1 - (ph - 1.95e-9) / 0.05e-9);
    q[i] = t < qRise ? ramp(t, 1.2e-9, 0.8, 0) : ramp(t, qRise, 0, 1.2);
  }
  return { kind: "tran", x: { name: "time", unit: "s", log: false }, familyName: null, variables: ["v(clk)", "v(q)"], families: [{ label: "", value: null, x, columns: new Map([["v(clk)", { re: clk }], ["v(q)", { re: q }]]) }] };
}

test("a delay that only comes after a later reference edge is given with a note naming the edge to measure from", () => {
  const sets = [latchRun()];
  const first: Measurement = { id: "d1", name: "q delay", analysis: "tran", kind: "delay", reference: "clk", refEdge: "rise", signal: "q", edge: "rise" };
  const second: Measurement = { ...first, id: "d2", nth: 2 };
  const got = measureAll([first, second], { sets, op: null, sources: {} });
  assert.ok(Number.isFinite(got.d1.value), JSON.stringify(got.d1));
  assert.match(got.d1.note ?? "", /came only after 1 more CLK↑ edge.*Measure from edge 2 instead \(nth 2\)/);
  assert.ok(Math.abs(got.d2.value! - 0.2e-9) < 0.03e-9, `from the second edge: ${got.d2.value}`);
  assert.equal(got.d2.note, undefined);
});

test("the delay note counts the edges from the one asked for: a later nth, either edge, and inside a window", () => {
  const sets = [latchRun(5.2e-9)];
  const base: Measurement = { id: "d", name: "q delay", analysis: "tran", kind: "delay", reference: "clk", refEdge: "rise", signal: "q", edge: "rise" };
  const got = measureAll([
    { ...base, id: "n1" },
    { ...base, id: "n2", nth: 2 },
    { ...base, id: "n3", nth: 3 },
    { ...base, id: "either", refEdge: "either" },
    { ...base, id: "window", from: 2.5e-9 },
  ], { sets, op: null, sources: {} });
  assert.match(got.n1.note ?? "", /came only after 2 more CLK↑ edges.*\(nth 3\)/);
  assert.match(got.n2.note ?? "", /came only after 1 more CLK↑ edge,.*\(nth 3\)/);
  assert.equal(got.n3.note, undefined);
  assert.ok(Math.abs(got.n3.value! - 0.2e-9) < 0.03e-9, `${got.n3.value}`);
  // Either edge: the clock's 1, 2, 3, 4 and 5 ns edges, so the 5th answers.
  assert.match(got.either.note ?? "", /4 more CLK edges.*\(nth 5\)/);
  // From 2.5 ns the first rising edge is at 3 ns, the 2nd at 5 ns.
  assert.match(got.window.note ?? "", /1 more CLK↑ edge,.*\(nth 2\)/);
});

test("a delay's caveat reaches the matrix: the worst run's, else the first run's that has one", () => {
  const meas = (v: number, note?: string) => ({ values: { d: v }, why: {}, notes: note ? { d: note } : {} });
  const free: Measurement = { id: "d", name: "d", analysis: "tran", kind: "delay", reference: "clk", signal: "q" };
  // Without limits the first run's value is kept; the second run's caveat is still given.
  assert.deepEqual(worstOfRuns([free], [{ label: "tt", meas: meas(1e-9) }, { label: "ss", meas: meas(3e-9, "late") }]).notes, { d: "ss: late" });
  // A run with no label gives the caveat alone.
  assert.deepEqual(worstOfRuns([{ ...free, max: 2e-9 }], [{ label: "", meas: meas(3e-9, "late") }]).notes, { d: "late" });
  const run = (key: string, v: number, note?: string): RunResult => ({ key, label: key.toUpperCase(), corner: key, temperature: 27, supply: "nom", supplyVolts: 1.2, nominal: key === "tt", status: "ok", values: { d: v }, ...(note ? { notes: { d: note } } : {}) });
  const runs = [run("tt", 1e-9), run("ff", 0.8e-9, "early"), run("ss", 3e-9, "late")];
  assert.deepEqual(summarise([{ ...free, max: 2e-9 }], runs).rows[0].note, { label: "SS", text: "late" });
  assert.deepEqual(summarise([free], runs).rows[0].note, { label: "FF", text: "early" });
});

test("a placed block's mirrored outputs stay a pair for the parent behind the block's own diff-pair rule", () => {
  const dev = (id: string, d: string, g: string) => ({ id, device: "nmos", nets: { d, g, s: "tail", b: "0" } }) as unknown as LayoutCell["devices"][number];
  const child = {
    devices: [dev("M1", "outn", "inp"), dev("M2", "outp", "inn")],
    layoutConstraints: [
      { id: "NET1", kind: "net", net: "outp", role: "diff-pair", partnerNet: "outn" },
      { id: "SYM1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"]] },
    ],
  } as unknown as LayoutCell;
  const parent = { devices: [], refs: [{ id: "XSA", cell: "sa", nets: { outp: "op", outn: "on", inp: "vp", inn: "vn" } }], library: { sa: child } } as unknown as LayoutCell;
  const pairs = matchedNetPairs([], parent).filter((p) => p.source === "block").map((p) => [p.a, p.b].sort().join("/"));
  assert.ok(pairs.includes("on/op"), JSON.stringify(pairs));
  assert.ok(pairs.includes("vn/vp"), JSON.stringify(pairs));
});

test("the composer centres a narrow row under a wider one", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const rules = deriveRules(pdk);
  const cell = (name: string, w: number): LayoutCell => ({ name, pdk: pdk.id, lambda: rules.lambda, shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], refs: [], library: {}, notes: [], bbox: { x1: 0, y1: 0, x2: w, y2: um(5) }, rules });
  const top = { ...cell("top", 0) };
  const r = composeBlockRows(top, [{ id: "N", child: cell("n", um(20)), nets: {} }, { id: "A", child: cell("a", um(60)), nets: {} }, { id: "B", child: cell("b", um(60)), nets: {} }], { rows: [["N"], ["A", "B"]] });
  const ref = (id: string) => r.layout.refs!.find((x) => x.id === id)!;
  const centre = (id: string, w: number) => ref(id).x + w / 2;
  const wide = (ref("A").x + ref("B").x + um(60)) / 2;
  assert.ok(Math.abs(centre("N", um(20)) - wide) <= rules.grid * 2, JSON.stringify({ n: ref("N").x, a: ref("A").x, b: ref("B").x }));
  // A width that leaves an odd number of grid steps either side stays on the grid.
  const odd = composeBlockRows(top, [{ id: "N", child: cell("n", um(20) + rules.grid), nets: {} }, { id: "A", child: cell("a", um(60)), nets: {} }], { rows: [["N"], ["A"]] });
  for (const p of odd.layout.refs!) assert.equal(p.x % rules.grid, 0, `${p.id} at ${p.x}`);
});

for (const id of listPdkIds()) {
  test(`${id}: a symmetric StrongARM's twisted outputs run a track apart, so they couple little`, () => {
    const pdk = loadPdk(id);
    const project = templateProject("strongarm", pdk);
    const cell = project.cells[0];
    const { circuit } = toCircuit(cell, { pdk, project });
    const sym = { id: "S1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"], ["M3", "M4"], ["M5", "M6"], ["M7", "M8"], ["M9", "M10"]], selfSymmetric: ["M0"] } as const;
    const layout = generateLayoutFromCell(circuit, { pdk }, { name: cell.name, floorplan: "symmetric", layoutConstraints: [sym as never] });
    assert.ok(!layout.notes.some((n) => /could not cross over|side by side/.test(n)), layout.notes.join("\n"));
    const sub = extractParasiticSubckt(circuit, layout, { pdk, mode: "lumped" } as never) as unknown as { coupling: { a: string; b: string; c: number }[] };
    const c = sub.coupling.filter((k) => [k.a, k.b].sort().join("/") === "outn/outp").reduce((s, k) => s + k.c, 0);
    // Side by side the twisted tracks coupled 2.7–3.9 fF; a free track between them, 1.4–1.8 fF.
    assert.ok(c > 0 && c < 2.2e-15, `outp–outn ${(c * 1e15).toFixed(2)} fF`);
  });
}

// Parasitic back-annotation without a simulator: per-net R and C (and coupling) from an
// extraction, the post-layout circuit (the extraction in place of the laid-out devices and
// blocks, the test bench kept), one net's parasitics alone, and the ranking loop with a
// stand-in measurement. test/back-annotation-engine.test.ts runs it through ngspice.

import assert from "node:assert/strict";
import { test } from "node:test";
import { generateLayoutFromCell } from "../core/layout.ts";
import { buildNetlist } from "../core/netlist.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { backAnnotate, backAnnotatePorts, extractParasiticSubckt, netParasitics, parsePexStats, pexOnlyNets, rankParasiticNets } from "../core/pex.ts";
import type { Pdk } from "../core/pdk.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

const project = (pdk: Pdk, cells: Project["cells"]): Project => ({ format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells });

for (const id of listPdkIds()) {
  const pdk = loadPdk(id);
  const circuit = toCircuit(inverterCell(pdk), { pdk, project: project(pdk, []) }).circuit;
  const layout = generateLayoutFromCell(circuit, { pdk });
  const pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports: layout.ports.filter((p) => p !== "0") });

  test(`[${id}] per-net parasitics: R, C and the couplings, the same pair seen from both nets`, () => {
    const per = netParasitics(pex);
    for (const n of ["in", "out", "vdd"]) {
      const e = per.get(n)!;
      assert.ok(e, n);
      assert.ok(e.r > 0 && e.c > 0, `${n}: ${e.r} Ω, ${e.c} F`);
      assert.ok(e.couplings.length > 0);
      assert.ok(Math.abs(e.cc - e.couplings.reduce((a, k) => a + k.c, 0)) < 1e-24);
      for (const k of e.couplings) assert.ok(per.get(k.net.toLowerCase())!.couplings.some((x) => x.net === n && x.c === k.c), `${n} ↔ ${k.net}`);
    }
    // Every parasitic element has its net(s).
    for (const i of pex.subckt.instances) if ("passive" in i) assert.ok(pex.owners[i.id]?.length, i.id);
  });

  test(`[${id}] the post-layout circuit: the extraction replaces the transistors, the sources stay`, () => {
    const post = backAnnotate(circuit, pex);
    assert.equal(post.instances.filter((i) => "device" in i).length, 0);
    assert.deepEqual(post.instances.filter((i) => "source" in i).map((i) => i.id), circuit.instances.filter((i) => "source" in i).map((i) => i.id));
    const x = post.instances.find((i) => i.id === "PEX") as { block: string; nets: string[] };
    assert.equal(x.block, pex.name);
    assert.deepEqual(x.nets, pex.ports);
    const net = buildNetlist(post, pdk, { corner: pdk.simulator.ngspice.defaultCorner });
    assert.match(net, new RegExp(`^\\.subckt ${pex.name} `, "m"));
    assert.match(net, new RegExp(`^XPEX in vdd out ${pex.name}$`, "m"));
    assert.throws(() => backAnnotate(circuit, { ...pex, ports: [...pex.ports, "nowhere"] }), /port nowhere that the schematic does not have.*run LVS/);
  });

  test(`[${id}] one net's parasitics alone: its R and C kept, the rest shorted and left out`, () => {
    const only = pexOnlyNets(pex, pdk, ["out"]);
    const rs = (p: typeof pex) => p.subckt.instances.filter((i) => "passive" in i && i.passive === "r") as { id: string; value: number }[];
    assert.equal(rs(only).length, rs(pex).length, "every node is still joined");
    for (const r of rs(only)) assert.equal(r.value === 1e-3, !pex.owners[r.id].includes("out"), r.id);
    const cs = only.subckt.instances.filter((i) => "passive" in i && i.passive === "c");
    assert.ok(cs.length > 0 && cs.every((c) => pex.owners[c.id].includes("out")));
    assert.ok(parsePexStats(only.spice).totalC < pex.stats.totalC);
    assert.equal(only.subckt.instances.filter((i) => "device" in i).length, 2, "the devices stay");
  });

  test(`[${id}] ranking: each net measured with its parasitics alone, the largest change first`, async () => {
    const seen: number[] = [];
    // Stand-in measurement: the total capacitance in the back-annotated netlist.
    const measure = async (c: typeof circuit) => {
      const raw = (c.rawSubckts ?? []).join("\n");
      const v = raw ? parsePexStats(raw).totalC : 1e-15;
      seen.push(v);
      return { cap: 1e-15 + v, missing: null };
    };
    const { pre, rows } = await rankParasiticNets({ circuit, pex, pdk, measure, limit: 3 });
    assert.equal(seen.length, 4, "the schematic and three nets");
    assert.deepEqual(Object.keys(pre), ["cap"], "a spec that did not measure is left out");
    assert.equal(rows.length, 3);
    for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].worstPct >= rows[i].worstPct);
    assert.equal(rows[0].worstSpec, "cap");
    let n = 0;
    const stopped = await rankParasiticNets({ circuit, pex, pdk, measure, cancelled: () => ++n > 1 });
    assert.equal(stopped.rows.length, 1, "stops when cancelled");

    let inFlight = 0;
    let maxInFlight = 0;
    const asyncMeasure = async (c: typeof circuit) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      const raw = (c.rawSubckts ?? []).join("\n");
      const v = raw ? parsePexStats(raw).totalC : 1e-15;
      return { cap: 1e-15 + v };
    };
    const par = await rankParasiticNets({ circuit, pex, pdk, measure: asyncMeasure, limit: 3, concurrency: 3 });
    assert.ok(maxInFlight > 1, `expected concurrent net simulations, got maxInFlight=${maxInFlight}`);
    assert.deepEqual(par.rows.map((r) => r.net), rows.map((r) => r.net), "deterministic order matches sequential");
  });
}

test("a test bench with its NAND2 as a placed sub-cell: the block is replaced too", () => {
  const pdk = loadPdk(listPdkIds()[0]);
  const nand = nand2Cell(pdk);
  const bench = nand2BenchCell(nand);
  const circuit = toCircuit(bench, { pdk, project: project(pdk, [nand, bench]) }).circuit;
  const layout = generateLayoutFromCell(circuit, { pdk }, { ports: ["y"] });
  const pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports: ["a", "b", "y"] });
  assert.equal(pex.subckt.instances.filter((i) => "device" in i).length, 4, "the block's transistors are in the extraction");
  const post = backAnnotate(circuit, pex);
  assert.equal(post.instances.filter((i) => "block" in i && i.block !== pex.name).length, 0, "X1 is gone");
  assert.equal(post.instances.filter((i) => "source" in i).length, circuit.instances.filter((i) => "source" in i).length, "the sources stay");
  assert.match(buildNetlist(post, pdk), /^XPEX a b y /m);
});

test("the extraction must bring out every net the test bench drives: the ports are found, a missing one is refused", () => {
  const pdk = loadPdk(listPdkIds()[0]);
  const circuit = toCircuit(inverterCell(pdk), { pdk, project: project(pdk, []) }).circuit;
  // The input source drives "in"; the cell's only pin is "out"; vdd is global.
  assert.deepEqual(backAnnotatePorts(circuit).sort(), ["in", "out"]);
  const layout = generateLayoutFromCell(circuit, { pdk });
  const short = extractParasiticSubckt(circuit, layout, { pdk }, { ports: ["out"] });
  assert.throws(() => backAnnotate(circuit, short), /does not bring out in, which the rest of the circuit drives/);
  const full = extractParasiticSubckt(circuit, layout, { pdk }, { ports: backAnnotatePorts(circuit) });
  assert.doesNotThrow(() => backAnnotate(circuit, full));
});

test("a loop probe is a wire in the layout: the post-layout circuit joins its nets, drops the probe and its loop-gain analysis", () => {
  const pdk = loadPdk(listPdkIds()[0]);
  const base = toCircuit(inverterCell(pdk), { pdk, project: project(pdk, []) }).circuit;
  // The inverter's output reaches a load through a probe; a loop-gain analysis breaks it there.
  const circuit = {
    ...base,
    instances: base.instances.map((i) => ("device" in i ? { ...i, conn: Object.fromEntries(Object.entries(i.conn).map(([k, v]) => [k, v === "out" ? "core" : v])) } : i)).concat([{ id: "IP", probe: true, conn: { p: "core", n: "out" } } as never]),
    analyses: [...base.analyses, { type: "stb", probe: "IP", sweep: "dec", points: 10, start: 1, stop: 1e9 } as never],
  } as typeof base;
  assert.ok(!backAnnotatePorts(circuit).includes("core"), "the probe's inner net is not a port of its own");
  const layout = generateLayoutFromCell(circuit, { pdk });
  const pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports: backAnnotatePorts(circuit) });
  const post = backAnnotate(circuit, pex);
  assert.ok(!post.instances.some((i) => i.id === "IP"), "the probe, now on one net, is gone (a shorted source stops ngspice)");
  assert.ok(!post.analyses.some((a) => a.type === "stb"), "no loop left to break");
  assert.doesNotMatch(buildNetlist(post, pdk), /^VIP /im);
});

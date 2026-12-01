// Parasitic back-annotation through ngspice on every PDK: the generated inverter's extraction
// replaces its transistors, the switching delay grows over the schematic's, and ranking the
// nets by their parasitics alone puts a measurable delay on the output net.

import assert from "node:assert/strict";
import { test } from "node:test";
import { generateLayoutFromCell } from "../core/layout.ts";
import { runNetlist } from "../core/ngspice.ts";
import type { Circuit } from "../core/netlist.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { backAnnotate, backAnnotatePorts, extractParasiticSubckt, rankParasiticNets } from "../core/pex.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { planRuns } from "../app/src/model/run.ts";
import type { Env } from "../core/model/symbols.ts";
import type { Cell, Project } from "../core/model/types.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();

/** Falling-output delay (s): from the input's rise through half the supply to the output's fall through it. */
function delay(cell: Cell, env: Env, vdd: number, transform?: (c: Circuit) => Circuit): { delay: number; netlist: string } {
  const plan = planRuns(cell, env, { corner: env.project.corner, ...(transform ? { transform } : {}) });
  const run = runNetlist(plan.runs[0].netlist, loadPdk(env.pdk.id));
  const tran = run.plots.find((p) => /transient/i.test(p.name))!;
  const col = (n: string) => tran.data[tran.variables.findIndex((v) => v.name.toLowerCase() === n)];
  const t = col("time"), vin = col("v(in)"), vout = col("v(out)");
  const cross = (v: ArrayLike<number>, rising: boolean, after: number) => {
    for (let i = 1; i < t.length; i++) {
      if (t[i] <= after) continue;
      const a = v[i - 1] - vdd / 2, b = v[i] - vdd / 2;
      if (rising ? a < 0 && b >= 0 : a > 0 && b <= 0) return t[i - 1] + ((t[i] - t[i - 1]) * a) / (a - b);
    }
    return NaN;
  };
  const tin = cross(vin, true, 0);
  return { delay: cross(vout, false, tin) - tin, netlist: plan.runs[0].netlist };
}

for (const id of ids) {
  test(`[${id}] the inverter with its extracted layout switches slower than the schematic; the output net's parasitics are the ones that matter`, { timeout: 600_000 }, async () => {
    const pdk = loadPdk(id);
    const vdd = pdk.supplies[pdk.defaultSupply].nominal;
    const base = inverterCell(pdk);
    const cell: Cell = { ...base, sim: { ...base.sim, tran: true, stop: 4e-9, step: 2e-12, op: false } };
    const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
    const env: Env = { pdk, project };
    const circuit = toCircuit(cell, env).circuit;
    const layout = generateLayoutFromCell(circuit, { pdk });
    const pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports: backAnnotatePorts(circuit) });
    const pre = delay(cell, env, vdd);
    const post = delay(cell, env, vdd, (c) => backAnnotate(c, pex));
    assert.match(post.netlist, /^XPEX /m, "the extraction is instantiated");
    assert.doesNotMatch(pre.netlist, /XPEX/);
    assert.ok(pre.delay > 0 && post.delay > pre.delay, `delay ${pre.delay * 1e12} ps before, ${post.delay * 1e12} ps after`);

    const { pre: m0, rows } = await rankParasiticNets({ circuit, pex, pdk, measure: async (c) => ({ delay: delay(cell, env, vdd, () => c).delay }) });
    assert.ok(Math.abs(m0.delay - pre.delay) < 1e-15, "the schematic is measured first");
    const out = rows.find((r) => r.net === "out")!;
    assert.ok(out, rows.map((r) => r.net).join(", "));
    assert.ok(out.worstPct > 0 && out.worstSpec === "delay", JSON.stringify(out));
    assert.ok(out.values.delay > pre.delay && out.values.delay <= post.delay * 1.05, `out alone: ${out.values.delay * 1e12} ps`);
    for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].worstPct >= rows[i].worstPct, "worst first");
  });
}

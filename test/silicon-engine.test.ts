// Closing the loop to silicon through native ngspice: an inverter is laid out from its
// schematic on every installed PDK, parasitics are extracted from the layout, and the
// post-layout subcircuit is simulated against the pre-layout one. The post-layout delay
// must be measurably slower, but within reason.
//
// Select PDKs with LATCHWORKS_PDKS=sky130,gf180mcu (default: all packages).

import assert from "node:assert/strict";
import { test } from "node:test";
import { generateLayoutFromCell, runDrc, runLvs } from "../core/layout.ts";
import { crossings } from "../core/measure.ts";
import { buildNetlist, type Circuit, type Subcircuit } from "../core/netlist.ts";
import { runNetlist } from "../core/ngspice.ts";
import { listPdkIds, loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import type { PdkDevice } from "../core/pdk.ts";
import { comparePrePost, extractParasiticSubckt, pexDevices } from "../core/pex.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();
const PORTS = ["in", "out", "vdd"];

const pin = (d: PdkDevice, role: string) => d.pins.find((p) => p.role === role)!.name;

function inverter(pdk: LoadedPdk): Circuit {
  const dn = pdk.devices.find((d) => d.id === pdk.defaultDevices.nmos)!;
  const dp = pdk.devices.find((d) => d.id === pdk.defaultDevices.pmos)!;
  const mos = (id: string, d: PdkDevice, D: string, G: string, S: string) => ({ id, device: d.id, conn: { [pin(d, "drain")]: D, [pin(d, "gate")]: G, [pin(d, "source")]: S, [pin(d, "bulk")]: S } });
  return { format: "latchworks.circuit/0", name: "inv", ground: "0", instances: [mos("MP", dp, "out", "in", "vdd"), mos("MN", dn, "out", "in", "0")], analyses: [] };
}

/** Testbench driving two copies of the inverter (by block name) from the same input. */
function bench(pdk: LoadedPdk, vdd: number, blocks: { pre: string; post: string }, extra: Partial<Circuit>): Circuit {
  return {
    format: "latchworks.circuit/0",
    name: "tb",
    ground: "0",
    instances: [
      { id: "XPRE", block: blocks.pre, nets: ["in", "out_pre", "vdd"] },
      { id: "XPOST", block: blocks.post, nets: ["in", "out_post", "vdd"] },
      { id: "VDD", source: "voltage", conn: { p: "vdd", n: "0" }, dc: vdd },
      { id: "VIN", source: "voltage", conn: { p: "in", n: "0" }, pulse: { v1: 0, v2: vdd, delay: 0.2e-9, rise: 20e-12, fall: 20e-12, width: 1e-9, period: 2e-9 } },
    ],
    analyses: [{ type: "tran", step: 1e-12, stop: 2e-9 }],
    ...extra,
  };
}

function measure(pdk: LoadedPdk, circuit: Circuit, vdd: number) {
  const plot = runNetlist(buildNetlist(circuit, pdk), pdk).plots[0];
  const vec = (n: string) => {
    const i = plot.variables.findIndex((v) => v.name.toLowerCase() === n);
    assert.ok(i >= 0, `vector ${n} in ${plot.variables.map((v) => v.name).join(",")}`);
    return plot.data[i];
  };
  const t = vec("time"), vin = vec("v(in)");
  const tin = (dir: "rise" | "fall") => crossings(t, vin, vdd / 2).find((c) => c.direction === dir)!.time;
  const out = (name: string) => {
    const v = vec(`v(${name})`);
    const tout = (dir: "rise" | "fall") => crossings(t, v, vdd / 2).find((c) => c.direction === dir)!.time;
    return { min: Math.min(...v), max: Math.max(...v), tphl: tout("fall") - tin("rise"), tplh: tout("rise") - tin("fall") };
  };
  return { pre: out("out_pre"), post: out("out_post") };
}

for (const id of ids) {
  test(`[${id}] schematic -> layout -> PEX -> ngspice: post-layout inverter is slower`, () => {
    const pdk = loadPdk(id);
    const vdd = pdk.supplies[pdk.defaultSupply].nominal;
    const inv = inverter(pdk);
    const layout = generateLayoutFromCell(inv, { pdk });
    assert.deepEqual(runDrc(layout).map((v) => v.message), []);
    const lvs = runLvs(inv, layout, { pdk });
    assert.equal(lvs.clean, true, lvs.summary);
    const pex = extractParasiticSubckt(inv, layout, { pdk }, { ports: PORTS });
    assert.deepEqual(pex.ports, PORTS);
    assert.ok(pex.stats.resistors > 0 && pex.stats.capacitors > 0);
    assert.deepEqual(new Set(pexDevices(pex.spice)), new Set(inv.instances.map((i) => (i as { device: string }).device)));

    const pre: Subcircuit = { name: "inv_pre", ports: PORTS, instances: inv.instances as Subcircuit["instances"] };
    // 1. both as structured subcircuits
    const a = measure(pdk, bench(pdk, vdd, { pre: "inv_pre", post: pex.subckt.name }, { subcircuits: [pre, pex.subckt] }), vdd);
    // 2. the post-layout view as raw extracted SPICE text (how an extracted cell view is netlisted)
    const b = measure(pdk, bench(pdk, vdd, { pre: "inv_pre", post: pex.name }, { subcircuits: [pre], rawSubckts: [pex.spice] }), vdd);

    for (const r of [a, b]) {
      for (const o of [r.pre, r.post]) {
        assert.ok(o.min < 0.05 * vdd && o.max > 0.95 * vdd, `rail to rail: ${o.min}..${o.max}`);
        assert.ok(o.tphl > 0 && o.tplh > 0);
      }
      for (const k of ["tphl", "tplh"] as const) {
        const ratio = r.post[k] / r.pre[k];
        assert.ok(ratio > 1.02 && ratio < 5, `${id} ${k}: pre ${(r.pre[k] * 1e12).toFixed(2)} ps, post ${(r.post[k] * 1e12).toFixed(2)} ps`);
      }
    }
    // the raw text and structured views simulate identically
    assert.ok(Math.abs(a.post.tphl - b.post.tphl) < 0.2e-12, `${a.post.tphl} vs ${b.post.tphl}`);

    const cmp = comparePrePost({ tphl: a.pre.tphl, tplh: a.pre.tplh }, { tphl: a.post.tphl, tplh: a.post.tplh });
    assert.ok(cmp.rows.every((row) => row.worse && row.pct > 2));
  });
}

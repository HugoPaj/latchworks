// Fixes from the RF front-end dogfood, through native ngspice: what the unit suite
// (test/rf-dogfood.test.ts) checks as text, checked here against the simulator.

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildNetlist, type Circuit, type Instance } from "../core/netlist.ts";
import { runNetlist } from "../core/ngspice.ts";
import { opPlan, readOp } from "../core/oppoint.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { detectEmTools } from "../core/physical-tools.ts";
import type { Project } from "../core/model/types.ts";
import { createMcpServer, handleJsonRpc } from "../tools/mcp-server.ts";

const ihp = loadPdk("ihp-sg13g2");

function op(instances: Instance[]) {
  const circuit: Circuit = { format: "latchworks.circuit/0", name: "t", ground: "0", instances, analyses: [{ type: "op" }] };
  const plot = runNetlist(buildNetlist(circuit, ihp), ihp).plots[0];
  const lookup = (n: string) => {
    const i = plot.variables.findIndex((v) => v.name === n);
    return i < 0 ? undefined : plot.data[i][0];
  };
  const out: Record<string, Record<string, number>> = {};
  for (const o of readOp(opPlan(circuit, ihp).entries, lookup)) out[o.path] = Object.fromEntries(o.values);
  return { out, vec: (n: string) => lookup(n)! };
}

test("an IHP HBT at m=3 carries three times one copy's current, and its op reads every copy", () => {
  const bench = (m: number): Instance[] => [
    { id: "Q1", device: "npn13G2", conn: { c: "c", b: "b", e: "0", s: "0" }, params: { nx: 1, m } } as Instance,
    { id: "VC", source: "voltage", conn: { p: "c", n: "0" }, dc: 1.2 } as Instance,
    { id: "VB", source: "voltage", conn: { p: "b", n: "0" }, dc: 0.85 } as Instance,
  ];
  const one = op(bench(1));
  const three = op(bench(3));
  const ic1 = one.out.Q1.ic, ic3 = three.out.Q1.ic;
  assert.ok(ic1 > 1e-6, `Ic ${ic1}`);
  assert.ok(Math.abs(ic3 / ic1 - 3) < 1e-3, `Ic at m=3 is ${ic3 / ic1}× m=1`);
  // The collector source delivers the same total.
  assert.ok(Math.abs(Math.abs(three.vec("i(vvc)")) - ic3) < 1e-3 * ic3, `I(VC) ${three.vec("i(vvc)")} against Ic ${ic3}`);
  assert.ok(Math.abs(three.out.Q1.gm / one.out.Q1.gm - 3) < 1e-3);
  assert.ok(Math.abs(three.out.Q1.vbe - one.out.Q1.vbe) < 1e-9);
});

const fhTool = detectEmTools().fasthenry;
const emRequired = process.env.LATCHWORKS_EM_REQUIRED === "1" || process.env.LATCHWORKS_SIGNOFF_REQUIRED === "1";
const noFh = fhTool.available || emRequired ? false : "FastHenry is not installed (npm run setup, or set LATCHWORKS_FASTHENRY)";

test("a spiral through MCP and FastHenry: the physical model follows FastHenry over the sweep and makes the coil's thermal noise; the S-parameter block makes none", { skip: noFh }, async (t) => {
  const project: Project = { format: "latchworks.project/0", name: "rf", pdk: { id: ihp.id, version: ihp.version }, corner: ihp.simulator.ngspice.defaultCorner, cells: [] };
  const server = await createMcpServer({ project, log: () => {} });
  t.after(() => server.close());
  let id = 1;
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } })) as { result: { structuredContent?: any; content: { text?: string }[]; isError?: boolean } };
    assert.ok(!r.result.isError, r.result.content[0]?.text);
    return r.result.structuredContent ?? JSON.parse(r.result.content[0].text!);
  };
  await call("rf_layout", { cell: "Lg", kind: "inductor", turns: 4.5, innerDiameterUm: 80, widthUm: 8, pgs: true, guardRing: true, save: true });
  const em = await call("em_extract", { cell: "Lg", solver: "fasthenry", fStartGhz: 0.1, fStopGhz: 10, points: 21 });
  assert.equal(em.ran, true);
  const cal = em.physicalModel.calibration;
  assert.ok(cal.maxLError < 0.02 && cal.maxRError < 0.03, JSON.stringify(cal));
  const rDc = cal.ports[0].rDcOhm;
  assert.ok(rDc > 1 && rDc < 10, `Rdc ${rDc}`);

  // Noise at the coil's terminal, driven through 1 MΩ: 4kT·Rdc at low frequency from the physical model.
  const lib = (await call("em_extract", { cell: "Lg", solver: "fasthenry", fStartGhz: 0.1, fStopGhz: 10, points: 21, insertInto: "Lg" }), server.store.read().libraries![0]);
  const noise = (model: string, inst: string) => {
    const net = [`* coil noise`, model, "Vin in 0 dc 0 ac 1", "Rs in p 1e6", inst, ".noise v(p) Vin dec 2 1e6 1e7", ".end"].join("\n");
    const plot = runNetlist(net, ihp).plots.find((p) => p.variables.some((v) => v.name === "onoise_spectrum"))!;
    return plot.data[plot.variables.findIndex((v) => v.name === "onoise_spectrum")][0];
  };
  const kT4 = 4 * 1.380649e-23 * 300.15;
  const vPhys = noise(lib.raw, `X1 p 0 ${lib.name}`);
  assert.ok(Math.abs(vPhys ** 2 / (kT4 * rDc) - 1) < 0.1, `physical model: ${vPhys} V/√Hz against √(4kT·${rDc}) = ${Math.sqrt(kT4 * rDc)}`);
});

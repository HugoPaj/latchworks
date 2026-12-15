// The LC VCO of test/dogfood-ihp-lc-vco.test.ts on ngspice: an oscillator on a drawn spiral's RLCK
// model (as em_extract inserts it) gives the phase noise of the coil's own loss, kT·Re(Y)/(C²·A²·Δω²),
// where before the model was left noiseless; and the cross-coupled VCO through the MCP tools warns
// when its .ic kicks the tank past the supplies, and oscillates without the warning from an .ic
// beside its operating point. Skipped without ngspice or IHP's models.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { findNgspice, runNetlist } from "../core/ngspice.ts";
import { modelsDir, loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import { buildNetlist, type Circuit } from "../core/netlist.ts";
import { spiralInductorCell } from "../core/layout-rf.ts";
import { extractRfParasitics } from "../core/pex-rf.ts";
import { lcTankPhaseNoise } from "../core/rf-phase-noise.ts";
import { planRuns } from "../app/src/model/run.ts";
import { runPlannedHeadless } from "../tools/cli.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";
import { drawCell } from "./rf-cells.ts";

const pdk = loadPdk("ihp-sg13g2");
let skip: string | false = false;
try {
  findNgspice();
  if (!existsSync(modelsDir(pdk as LoadedPdk)) && !existsSync(join((pdk as LoadedPdk).dataDir, "models"))) skip = "IHP SG13G2 models are not installed (npm run setup)";
} catch {
  skip = "ngspice is not installed";
}

test("an oscillator on a drawn coil's RLCK model: the model's own loss gives kT·Re(Y)/(C²·A²·Δω²)", { skip, timeout: 300_000 }, async (t) => {
  const { layout } = spiralInductorCell(pdk, { topology: "single", turns: 3, innerDiameterUm: 100, widthUm: 8, spacingUm: 2 });
  const model = extractRfParasitics({ ...layout, name: "coil" }, pdk, { fGhz: 3 });
  const [pa, pb] = model.ports;
  // The coil's admittance from an AC run of its model; the tank resonates where C cancels its susceptance.
  const c = 2.5e-12;
  const ac: Circuit = {
    name: "coil", rawSubckts: [model.subckt],
    instances: [{ id: "X1", block: model.subcktName, nets: model.ports.map((p) => (p === pa ? "a" : "0")) }, { id: "IA", source: "current", conn: { p: "0", n: "a" }, dc: 0, ac: { mag: 1 } }],
    analyses: [{ type: "ac", scale: "lin", points: 2001, start: 1e9, stop: 6e9 }],
  } as never;
  const plot = runNetlist(buildNetlist(ac, pdk, { corner: pdk.simulator.ngspice.defaultCorner }), pdk).plots[0];
  const col = (re: RegExp) => plot.variables.findIndex((v) => re.test(v.name));
  const fi = col(/^freq/i), ai = col(/^v\(a\)$/i);
  const f = [...plot.data[fi]];
  const y = f.map((_, i) => { const re = plot.data[ai][i], im = plot.imag![ai][i], m = re * re + im * im; return { g: re / m, b: -im / m }; });
  const k = y.findIndex((v, i) => i > 0 && y[i - 1].b + 2 * Math.PI * f[i - 1] * c < 0 && v.b + 2 * Math.PI * f[i] * c >= 0);
  assert.ok(k > 0, "the coil resonates with C between 1 and 6 GHz");
  const f0 = f[k], g = y[k].g;
  // A noiseless cubic negative conductance half again the coil's loss: the coil is the only noise.
  const amplitude = 0.5, g1 = 1.5 * g, g3 = ((4 / 3) * (g1 - g)) / (amplitude * amplitude);
  const sim = { tran: true, stop: 1.05e-6, step: 4e-12, op: false, uic: true, ic: [{ net: "out", value: 0.4 }], options: { maxStep: 4e-12 }, pnoise: { on: true, output: "out", settle: 5e-8, scale: 10, offsets: [2e7, 5e7, 1e8] } };
  const { cell, env } = drawCell(pdk, "coilvdp", sim as never, [
    { proto: { kind: "ind", name: "L1", value: 1e-9 }, nets: { p: "out", n: "0" } },
    { proto: { kind: "cap", name: "C1", value: c }, nets: { p: "out", n: "0" } },
    { proto: { kind: "bsource", name: "B1", behavKind: "current", expr: `-${g1}*V(out)+${g3}*V(out)^3` } as never, nets: { p: "out", n: "0" } },
  ]);
  // The ideal inductor stands in for the model's block, written as text as em_extract inserts it.
  const transform = (x: Circuit): Circuit => ({
    ...x,
    rawSubckts: [...(x.rawSubckts ?? []), model.subckt],
    instances: x.instances.map((i) => ("passive" in i && i.id === "L1" ? { id: "X1", block: model.subcktName, nets: model.ports.map((p) => (p === pa ? i.conn.p : i.conn.n)) } : i)),
  });
  const plan = planRuns(cell, env, { corner: pdk.simulator.ngspice.defaultCorner, transform });
  const inj = plan.runs[0].pnoise!.injection!;
  assert.deepEqual([inj.inductors, inj.resistors, inj.skipped], [1, 0, []]);
  const out = await runPlannedHeadless(plan.runs[0], pdk as LoadedPdk);
  const pn = out.phaseNoise;
  assert.ok(pn, `${out.warnings.join("; ")}${out.log}`);
  assert.ok(Math.abs(pn.fOsc / f0 - 1) < 0.02, `oscillates at ${pn.fOsc} Hz, the tank resonates at ${f0} Hz`);
  const err = pn.at.map((a) => a.dbcHz - lcTankPhaseNoise(1 / g, c, pn.amplitude, a.offset));
  t.diagnostic(`${pb ? `${pa}–${pb}` : pa}: f0 ${(f0 / 1e9).toFixed(3)} GHz, Rp ${(1 / g).toFixed(1)} Ω, A ${pn.amplitude.toFixed(3)} V: L − theory ${err.map((e) => e.toFixed(2)).join(", ")} dB at ${pn.at.map((a) => a.offset).join(", ")} Hz`);
  const mean = err.reduce((sum, e) => sum + e, 0) / err.length;
  assert.ok(Math.abs(mean) < 2.5, `L(Δf) − theory ${err.map((e) => e.toFixed(2)).join(", ")} dB`);
});

let nextId = 1;
async function call(server: McpServer, name: string, args: Record<string, unknown>) {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage)) as { result: { isError?: boolean; content: { text?: string }[]; structuredContent?: Record<string, any> } };
  assert.ok(!r.result.isError, r.result.content.map((x) => x.text).join("\n"));
  return r.result.structuredContent!;
}

test("the VCO through the MCP tools: an .ic that kicks the tank says so; one beside the operating point oscillates", { skip, timeout: 300_000 }, async () => {
  const project = { format: "latchworks.project/0", name: "vco", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const server = await createMcpServer({ project: project as never, appLink: false, log: () => {} });
  await call(server, "rf_layout", { cell: "coil", kind: "inductor", turns: 2, innerDiameterUm: 120, widthUm: 8, spacingUm: 2, topology: "symmetric", guardRing: true, freqGhz: 5, nets: { p: "p", n: "n", ct: "ct", gnd: "gnd" }, save: true });
  await call(server, "patch_schematic", { cell: "vco", ops: [
    { op: "add_part", kind: "pin", name: "outp", props: { dir: "out" } },
    { op: "add_part", kind: "pin", name: "outn", props: { dir: "out" } },
    { op: "add_device", name: "M1", device: "nmos", params: { w: 10, l: 0.13, ng: 4 }, connections: { d: "outp", g: "outn", s: "tail", b: "0" } },
    { op: "add_device", name: "M2", device: "nmos", params: { w: 10, l: 0.13, ng: 4 }, connections: { d: "outn", g: "outp", s: "tail", b: "0" } },
    { op: "add_device", name: "M3", device: "nmos", params: { w: 10, l: 0.5, ng: 2, m: 2 }, connections: { d: "tail", g: "vb", s: "0", b: "0" } },
    { op: "add_device", name: "C1", device: "capacitor", value: "400f", connections: { p: "outp", n: "outn" } },
    { op: "add_part", kind: "vsource", name: "VB", props: { dc: 0.9, offChip: true }, connections: { p: "vb", n: "0" } },
  ] });
  await call(server, "em_extract", { cell: "coil", solver: "rlc", fGhz: 8, insertInto: "vco", connections: { p: "outp", n: "outn", ct: "vdd", gnd: "0" } });
  await call(server, "set_specs", { cell: "vco", upsert: [{ name: "f_osc", analysis: "tran", kind: "freq", signal: "outp", min: 4e9, max: 12e9 }, { name: "Swing", analysis: "tran", kind: "pkpk", signal: "outp", min: 0.5 }] });
  const sim = async (ic: [number, number]) => {
    await call(server, "set_analyses", { cell: "vco", op: true, tran: { stop: 20e-9, step: 2e-12 }, ic: [{ net: "outp", value: ic[0] }, { net: "outn", value: ic[1] }] });
    return call(server, "run_sim", { cell: "vco", signals: ["outp"] });
  };
  const kicked = await sim([0.9, 0.7]);
  assert.ok((kicked.warnings as string[]).some((w) => /^The transient starts from \.ic values far from the operating point \(outp 900 mV against 1\.2 V/.test(w)), JSON.stringify(kicked.warnings));
  const started = await sim([1.25, 1.15]);
  assert.ok(!(started.warnings as string[] ?? []).some((w) => /\.ic/.test(w)), JSON.stringify(started.warnings));
  for (const m of started.measurements as { name: string; pass: boolean }[]) assert.equal(m.pass, true, JSON.stringify(m));
});

// The current-mirror OTA of test/dogfood-sky130-mirror-ota.test.ts through ngspice, as an agent
// drives it: gm/ID sizes a mirror's copy from its diode's finger at exactly twice its width; the
// loop wired to the non-inverting input says it has latched, and the sensitivity run leaves the
// specs with no value out of its tornado, saying why; wired the right way round it meets its specs
// (a "supply" current among them) and loses a little bandwidth after layout.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";
import { mirrorOtaOps, otaProject } from "./dogfood-sky130-mirror-ota-fixture.ts";

const pdk = loadPdk("sky130");
let nextId = 1;
const call = async (server: McpServer, name: string, args: Record<string, unknown>) => {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage)) as { result: { isError?: boolean; content: { text?: string }[]; structuredContent?: Record<string, any> } };
  assert.ok(!r.result.isError, r.result.content.map((c) => c.text).join("\n"));
  return r.result.structuredContent!;
};
type Measured = { name: string; value: number | null; pass?: boolean; why?: string; note?: string };
const SPECS = [
  { name: "Loop gain", analysis: "stb", kind: "gain", min: 40 },
  { name: "UGF", analysis: "stb", kind: "ugf", min: 5e6 },
  { name: "Phase margin", analysis: "stb", kind: "pm", min: 60 },
  { name: "Supply current", analysis: "op", kind: "current", signal: "supply", max: 200e-6 },
];
async function ota(wrong: boolean) {
  const server = await createMcpServer({ project: otaProject(pdk, mirrorOtaOps(pdk, { wrong })), appLink: false, log: () => {} });
  await call(server, "set_analyses", { cell: "ota", op: true, stb: { probe: "IP1" }, ac: { on: false }, tran: { on: false } });
  await call(server, "set_specs", { cell: "ota", upsert: SPECS });
  return server;
}

test("gm/ID sizes a mirror's copy from its diode's finger: twice the current, twice the fingers", async () => {
  const server = await createMcpServer({ project: otaProject(pdk), appLink: false, log: () => {} });
  const diode = (await call(server, "size_with_gmid", { device: "pmos", gmId: 10, id: 10e-6, l: 1 })).sizing;
  const copy = (await call(server, "size_with_gmid", { device: "pmos", gmId: 10, id: 20e-6, l: 1, wFinger: diode.wFinger_um })).sizing;
  assert.equal(copy.wFinger_um, diode.wFinger_um);
  assert.equal(copy.fingers, 2 * diode.fingers);
  assert.ok(Math.abs(copy.id_A / 20e-6 - 1) < 0.05, `${copy.id_A}`);
});

test("the loop on the non-inverting input says it has latched; the tornado leaves out specs with no value", { timeout: 120_000 }, async () => {
  const server = await ota(true);
  const sim = await call(server, "run_sim", { cell: "ota" });
  const m = Object.fromEntries((sim.measurements as Measured[]).map((x) => [x.name, x]));
  assert.ok(m["Loop gain"].value! < 0, JSON.stringify(m["Loop gain"]));
  assert.match(m["Loop gain"].note ?? "", /latched at a rail.*inverting input/);
  assert.match(m.UGF.why ?? "", /latched at a rail/);
  assert.ok(m["Supply current"].value! > 0, JSON.stringify(m["Supply current"]));
  const sens = (await call(server, "analyze_sensitivity_and_noise", { cell: "ota", params: ["M1+M2.w", "M3.l"] })).sensitivity;
  assert.deepEqual(Object.keys(sens.notMeasured).sort(), ["Phase margin", "UGF"]);
  assert.match(sens.notMeasured.UGF, /latched at a rail/);
  assert.deepEqual(Object.keys(sens.tornado).sort(), ["Loop gain", "Supply current"]);
});

test("wired the right way round it meets its specs, and loses a little bandwidth after layout", { timeout: 300_000 }, async () => {
  const server = await ota(false);
  const sim = await call(server, "run_sim", { cell: "ota" });
  for (const x of sim.measurements as Measured[]) assert.equal(x.pass, true, JSON.stringify(x));
  const lint = await call(server, "run_analog_lint", { cell: "ota" });
  assert.deepEqual((lint.findings as { severity: string; message: string }[]).filter((f) => f.severity !== "info"), []);
  // The copies share their diodes' finger: no finger-width finding.
  assert.ok(!(lint.findings as { rule: string }[]).some((f) => f.rule === "mirror-finger"), JSON.stringify(lint.findings));
  const lay = await call(server, "generate_and_verify_layout", { cell: "ota", matchPairs: "common-centroid", simulate: true });
  assert.equal(lay.lvs.clean, true);
  const ugf = (lay.prePost.rows as { name: string; pct: number; passPost: boolean }[]).find((r) => r.name === "UGF")!;
  assert.ok(ugf.pct < 0 && ugf.pct > -20 && ugf.passPost, JSON.stringify(ugf));
  // run_sim after layout simulates the same extraction of the session's layout: the same figures.
  const after = await call(server, "run_sim", { cell: "ota", postLayout: true });
  assert.equal(after.postLayout.layout, "session");
  assert.equal(after.postLayout.extraction, "distributed");
  assert.match(after.postLayout.text, /session's layout \(not saved\)/);
  const postUgf = (after.measurements as Measured[]).find((x) => x.name === "UGF")!.value!;
  assert.ok(Math.abs(postUgf / (ugf as unknown as { post: number }).post - 1) < 1e-3, `${postUgf} vs ${JSON.stringify(ugf)}`);
  assert.equal(after.op, undefined, "no devices' table after layout");
  // The lint reads the schematic's devices: it simulates again rather than read the post-layout plots.
  const relint = await call(server, "run_analog_lint", { cell: "ota" });
  assert.deepEqual((relint.findings as { severity: string }[]).filter((f) => f.severity !== "info"), []);
  const lumped = await call(server, "run_sim", { cell: "ota", postLayout: true, pexMode: "lumped" });
  assert.equal(lumped.postLayout.extraction, "lumped");
});

// The SKY130 current reference of test/dogfood-beta-multiplier.test.ts through ngspice and Magic:
// powered up by the supply ramp with its load source rising too, it reaches its operating point
// and the lint finds nothing to warn about; laid out with its mirrors matched (NMOS dummy fingers,
// every terminal on ground), Magic's extraction keeps the wire resistance (skipped without Magic
// unless LATCHWORKS_SIGNOFF_REQUIRED=1).

import assert from "node:assert/strict";
import { test } from "node:test";
import { extractLayout, generateLayoutFromCell } from "../core/layout.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { loadPdk, techDir } from "../core/pdk-node.ts";
import { detectTool, runSignoffJob } from "../core/physical-tools.ts";
import { buildMagicPexJob, readMagicPexRun, signoffCellName } from "../core/signoff.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";
import { betaMultiplierProject, MATCHED } from "./dogfood-beta-multiplier-fixture.ts";

const pdk = loadPdk("sky130");
let nextId = 1;
const call = async (server: McpServer, name: string, args: Record<string, unknown>) => {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage)) as { result: { isError?: boolean; content: { text?: string }[]; structuredContent?: Record<string, any> } };
  assert.ok(!r.result.isError, r.result.content.map((c) => c.text).join("\n"));
  return r.result.structuredContent!;
};

test("the reference powers up with its load source on the ramp, and the lint has nothing to warn about", async () => {
  const server = await createMcpServer({ project: betaMultiplierProject(), log: () => {} });
  await call(server, "set_analyses", { cell: "top", op: true, tran: { stop: 2e-5, step: 1e-8, rampSupplies: 5e-6 } });
  await call(server, "set_specs", { cell: "top", upsert: [
    { name: "Iout", analysis: "op", kind: "op", signal: "i(VL)", min: 5e-6, max: 15e-6 },
    { name: "Powered up", analysis: "tran", kind: "value", at: 2e-5, signal: "i(VL)" },
  ] });
  const sim = await call(server, "run_sim", { cell: "top" });
  const value = (name: string) => (sim.measurements as { name: string; value: number | null }[]).find((m) => m.name === name)?.value ?? null;
  assert.ok(value("Iout")! > 5e-6 && value("Iout")! < 15e-6, `${value("Iout")}`);
  assert.ok(Math.abs(value("Powered up")! - value("Iout")!) < 0.01 * value("Iout")!, `${value("Powered up")} vs ${value("Iout")}`);
  const lint = await call(server, "run_analog_lint", { cell: "top" });
  assert.deepEqual((lint.findings as { severity: string }[]).filter((f) => f.severity !== "info"), [], JSON.stringify(lint.findings));
});

test("Magic's extraction keeps the wire resistance of a layout with NMOS dummy fingers", { timeout: 300_000 }, (t) => {
  if (!detectTool("magic").available && process.env.LATCHWORKS_SIGNOFF_REQUIRED !== "1") return t.skip("Magic is not installed");
  const project = betaMultiplierProject();
  const cell = { ...project.cells[0], layoutConstraints: MATCHED };
  const layout = generateLayoutFromCell(toCircuit(cell, { pdk, project }).circuit, { pdk }, { layoutConstraints: MATCHED });
  const dummies = extractLayout(layout, pdk).devices.filter((d) => d.dummy && d.kind === "nmos");
  assert.ok(dummies.length > 0 && dummies.every((d) => new Set(Object.values(d.terms)).size === 1), "NMOS dummy fingers with every terminal on one net");
  const job = buildMagicPexJob({ pdk, layout });
  const run = runSignoffJob(job, { techDir: techDir(pdk), cache: false });
  const { report, pex } = readMagicPexRun(job, run, pdk, signoffCellName(layout));
  assert.deepEqual(run.steps.map((s) => s.code), [0, 0], report.summary);
  assert.doesNotMatch(report.note ?? "", /crashed/);
  assert.ok((pex?.spice.match(/^R/gm) ?? []).length > 20, pex?.spice.slice(0, 2000));
});

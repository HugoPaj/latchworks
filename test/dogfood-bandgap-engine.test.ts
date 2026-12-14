// The GF180MCU bandgap of test/dogfood-bandgap.test.ts through ngspice: powered up by the supply
// ramp it reaches its reference while the operating point and the temperature sweep keep the
// supply; without its start-up device the same ramp leaves it dead, and the lint says why.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";
import { bandgapProject } from "./dogfood-bandgap-fixture.ts";

let nextId = 1;
const call = async (server: McpServer, name: string, args: Record<string, unknown>) => {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage)) as { result: { isError?: boolean; content: { text?: string }[]; structuredContent?: Record<string, any> } };
  assert.ok(!r.result.isError, r.result.content.map((c) => c.text).join("\n"));
  return r.result.structuredContent!;
};

async function powerUp(withStartup: boolean) {
  const project = bandgapProject(withStartup ? [] : [{ op: "remove_part", name: "MS1" }]);
  const server = await createMcpServer({ project, log: () => {} });
  await call(server, "set_analyses", { cell: "top", op: true, tran: { stop: 3e-5, step: 1e-8, rampSupplies: 5e-6 }, dc: { source: "temp", start: -40, stop: 125, step: 5 } });
  await call(server, "set_specs", { cell: "top", upsert: [
    { name: "Vref", analysis: "op", kind: "op", signal: "vref" },
    { name: "Powered up", analysis: "tran", kind: "value", at: 3e-5, signal: "vref" },
    { name: "Drift", analysis: "dc", kind: "pkpk", signal: "vref" },
    { name: "Current", analysis: "op", kind: "current", signal: "core" },
  ] });
  const sim = await call(server, "run_sim", { cell: "top" });
  const lint = await call(server, "run_analog_lint", { cell: "top" });
  const value = (name: string) => (sim.measurements as { name: string; value: number | null }[]).find((m) => m.name === name)?.value ?? null;
  return { value, lint: lint.findings as { severity: string; rule: string; device?: string }[] };
}

test("the bandgap powers up on a supply ramp; its operating point and temperature sweep keep the supply", async () => {
  const { value, lint } = await powerUp(true);
  assert.ok(Math.abs(value("Vref")! - 1.215) < 0.03, `${value("Vref")}`);
  assert.ok(Math.abs(value("Powered up")! - value("Vref")!) < 2e-3, `${value("Powered up")} vs ${value("Vref")}`);
  assert.ok(value("Drift")! < 0.03, `${value("Drift")}`);
  assert.ok(value("Current")! > 5e-6 && value("Current")! < 5e-5, `${value("Current")}`);
  assert.deepEqual(lint.filter((f) => f.severity !== "info"), [], JSON.stringify(lint));
});

test("without its start-up device the same ramp leaves it dead, and the lint says so", async () => {
  const { value, lint } = await powerUp(false);
  assert.ok(value("Powered up")! < 0.5, `${value("Powered up")}`);
  assert.ok(lint.some((f) => f.rule === "startup"), JSON.stringify(lint));
});

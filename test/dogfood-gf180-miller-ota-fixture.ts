// The two-stage Miller OTA of test/dogfood-gf180-miller-ota.test.ts on GF180MCU: an NMOS pair on a
// PMOS mirror, a PMOS second stage, a 1 pF MIM Miller capacitor with a 5 kΩ nulling resistor (both
// added by value), a 20 µA reference, its loop closed through the probe IP1 at unity gain, and the
// stability specs it should meet (its phase margin, 53°, misses 55° as drawn).

import assert from "node:assert/strict";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";
import type { Pdk } from "../core/pdk.ts";

export const millerOtaOps = () => {
  const dev = (name: string, device: "nmos" | "pmos", params: Record<string, number>, d: string, g: string, s: string) => ({ op: "add_device", name, device, params, connections: { d, g, s, b: device === "nmos" ? "0" : "vdd" } });
  return [
    { op: "add_part", kind: "pin", name: "inp", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "inn", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
    dev("M1", "nmos", { w: 10, l: 1 }, "x1", "inp", "tail"),
    dev("M2", "nmos", { w: 10, l: 1 }, "x2", "inn", "tail"),
    dev("M3", "pmos", { w: 10, l: 1 }, "x1", "x1", "vdd"),
    dev("M4", "pmos", { w: 10, l: 1 }, "x2", "x1", "vdd"),
    dev("M5", "nmos", { w: 5, l: 1 }, "tail", "nb", "0"),
    dev("M8", "nmos", { w: 5, l: 1 }, "nb", "nb", "0"),
    dev("M6", "pmos", { w: 40, l: 1, nf: 4 }, "out", "x2", "vdd"),
    dev("M7", "nmos", { w: 10, l: 1, nf: 2 }, "out", "nb", "0"),
    { op: "add_device", name: "CC", device: "capacitor", value: "1p", connections: { p: "x2", n: "mid" } },
    { op: "add_device", name: "RZ", device: "resistor", value: "5k", connections: { p: "mid", n: "out" } },
    { op: "add_part", kind: "isource", name: "IB", props: { dc: 20e-6 }, connections: { p: "vdd", n: "nb" } },
    { op: "add_part", kind: "vsource", name: "VCM", props: { dc: 1.65, ac: 1 }, connections: { p: "inn", n: "0" } },
    { op: "add_part", kind: "iprobe", name: "IP1", connections: { p: "out", n: "inp" } },
    { op: "add_part", kind: "cap", name: "CL", props: { value: 2e-12, offChip: true }, connections: { p: "out", n: "0" } },
  ];
};

export const millerOtaSpecs = [
  { name: "Loop gain", analysis: "stb", kind: "gain", min: 60 },
  { name: "UGF", analysis: "stb", kind: "ugf", min: 5e6 },
  { name: "Phase margin", analysis: "stb", kind: "pm", min: 55 },
  { name: "Supply current", analysis: "op", kind: "current", signal: "supply", max: 200e-6 },
];

let nextId = 1;
/** One MCP tool call; `fail` expects the tool to refuse and returns its text (`null`: either, its text). */
export async function call(server: McpServer, name: string, args: Record<string, unknown>, fail: boolean | null = false): Promise<Record<string, any>> {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage)) as { result: { isError?: boolean; content: { text?: string }[]; structuredContent?: Record<string, any> } };
  const text = r.result.content.map((x) => x.text).join("\n");
  if (fail === null) return { text };
  assert.equal(!!r.result.isError, fail, text);
  return fail ? { text } : r.result.structuredContent!;
}

/** An in-memory MCP server with the OTA as cell "ota", its stability analysis and specs. */
export async function millerOtaServer(pdk: Pdk): Promise<McpServer> {
  const project = { format: "latchworks.project/0", name: "miller", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const server = await createMcpServer({ project: project as never, appLink: false, log: () => {} });
  await call(server, "patch_schematic", { cell: "ota", ops: millerOtaOps() });
  await call(server, "set_analyses", { cell: "ota", op: true, stb: { probe: "IP1" }, ac: { on: false }, tran: { on: false } });
  await call(server, "set_specs", { cell: "ota", upsert: millerOtaSpecs });
  return server;
}

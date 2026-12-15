// Fixes from taking a self-biased PNP bandgap with a start-up circuit on GF180MCU through MCP:
// a power-up test needed uic (whose start is not physical: the supply too starts at 0 V) or a
// hand-drawn PWL supply (which took the operating point and DC sweep down to 0 V and stopped the
// lint seeing the supply as a rail), the start-up switch was flagged out of saturation, and specs
// of an unknown kind were stored and only failed at the run.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject } from "../core/agent-ops.ts";
import { runAnalogLint } from "../core/analog-lint.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { buildNetlist, type Circuit } from "../core/netlist.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { measurementProblem, sourceId } from "../app/src/model/specs.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";
import { bandgapProject } from "./dogfood-bandgap-fixture.ts";

const pdk = loadPdk("gf180mcu");

let nextId = 1;
const call = async (server: McpServer, name: string, args: Record<string, unknown>) => {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage)) as { result: { isError?: boolean; content: { text?: string }[]; structuredContent?: Record<string, unknown> } };
  return r.result;
};
const text = (r: { content: { text?: string }[] }) => r.content.map((c) => c.text ?? "").join("\n");

test("a supply ramp powers the transient up from 0 V while the operating point and DC sweep keep the supply", async () => {
  const server = await createMcpServer({ project: bandgapProject(), log: () => {} });
  const on = await call(server, "set_analyses", { cell: "top", op: true, tran: { stop: 3e-5, step: 1e-8, rampSupplies: 5e-6 } });
  assert.ok(!on.isError, text(on));
  assert.equal((on.structuredContent!.sim as { rampSupplies?: number }).rampSupplies, 5e-6);
  const project = bandgapProject();
  const cell = { ...project.cells[0], sim: { ...project.cells[0].sim, tran: true, stop: 3e-5, step: 1e-8, op: true, rampSupplies: 5e-6 } };
  const netlist = buildNetlist(toCircuit(cell, { pdk, project }).circuit, pdk);
  assert.match(netlist, /^Vsupply_core vdd 0 dc 3\.3 pwl\(0 0 0\.000005 3\.3\)$/m);
  // Off when the transient is off, or set to 0.
  const noTran = buildNetlist(toCircuit({ ...cell, sim: { ...cell.sim, tran: false } }, { pdk, project }).circuit, pdk);
  assert.match(noTran, /^Vsupply_core vdd 0 dc 3\.3$/m);
  const off = await call(server, "set_analyses", { cell: "top", tran: { rampSupplies: 0 } });
  assert.equal((off.structuredContent!.sim as { rampSupplies?: number }).rampSupplies, undefined);
  const bad = await call(server, "set_analyses", { cell: "top", tran: { rampSupplies: -1 } });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /rise time in seconds/);
});

const lintCircuit = (extra: Circuit["instances"], analyses: Circuit["analyses"] = [{ type: "op" }, { type: "tran", stop: 1e-6, step: 1e-9 }]): Circuit => ({
  format: "latchworks.circuit/0",
  name: "t",
  ground: "0",
  globals: ["vdd"],
  instances: [
    ...extra,
    // Two PMOS on the supply, one of them a mirror's output: no differential pair.
    { id: "MP1", device: "pfet_03v3", conn: { d: "a", g: "a", s: "vdd", b: "vdd" }, params: { w: 4, l: 2 } },
    { id: "MP2", device: "pfet_03v3", conn: { d: "b", g: "a", s: "vdd", b: "vdd" }, params: { w: 4, l: 2 } },
    { id: "MN1", device: "nfet_03v3", conn: { d: "b", g: "x", s: "0", b: "0" }, params: { w: 1, l: 1 } },
  ],
  analyses,
});

test("a supply ramped by hand is still the supply rail to the lint", () => {
  const ramp = { id: "VDD", source: "voltage" as const, conn: { p: "vdd", n: "0" }, pwl: [[0, 0], [5e-6, 3.3]] as [number, number][] };
  const r = runAnalogLint({ circuit: lintCircuit([ramp]), pdk });
  assert.equal(r.findings.find((f) => f.rule === "diffpair-size"), undefined, JSON.stringify(r.findings.map((f) => f.message)));
  assert.equal(r.findings.find((f) => f.rule === "bulk-pmos-source"), undefined, JSON.stringify(r.findings.map((f) => f.message)));
});

test("an overstress at the first steps of a uic run is a warning that says so; one later stays an error", () => {
  const time = Float64Array.from({ length: 50 }, (_, i) => i * 1e-9);
  const spike = (at: number) => Float64Array.from(time, (_, i) => (i === at ? 4.2 : 1.0));
  const run = (uic: boolean, at: number) =>
    runAnalogLint({
      circuit: lintCircuit([{ id: "V1", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 3.3 }], [{ type: "tran", stop: 5e-8, step: 1e-9, ...(uic ? { uic: true } : {}) }]),
      pdk,
      transient: { time, nets: { a: Float64Array.from(time, () => 2.1), b: spike(at), x: Float64Array.from(time, () => 0.8), vdd: Float64Array.from(time, () => 3.3) } },
    }).findings.find((f) => f.rule === "soa-tran-vds" && f.device === "MN1");
  const start = run(true, 0);
  assert.equal(start?.severity, "warning");
  assert.match(start?.fix ?? "", /skips the DC operating point.*Supply ramp/);
  assert.equal(run(true, 30)?.severity, "error");
  assert.equal(run(false, 0)?.severity, "error");
  // The start spike does not hide a real overstress later in the same uic run.
  const both = runAnalogLint({
    circuit: lintCircuit([{ id: "V1", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 3.3 }], [{ type: "tran", stop: 5e-8, step: 1e-9, uic: true }]),
    pdk,
    transient: { time, nets: { a: Float64Array.from(time, () => 2.1), b: Float64Array.from(time, (_, i) => (i === 0 ? 6 : i === 30 ? 4.2 : 1.0)), x: Float64Array.from(time, () => 0.8), vdd: Float64Array.from(time, () => 3.3) } },
  }).findings.find((f) => f.rule === "soa-tran-vds" && f.device === "MN1");
  assert.equal(both?.severity, "error");
  assert.ok(Math.abs((both?.value ?? 0) - 4.2) < 1e-9, String(both?.value));
  assert.doesNotMatch(both?.fix ?? "", /skips the DC operating point/);
  // Nor a later warning-level forward bias of a bulk junction.
  const fwd = runAnalogLint({
    circuit: lintCircuit([{ id: "V1", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 3.3 }], [{ type: "tran", stop: 5e-8, step: 1e-9, uic: true }]),
    pdk,
    transient: { time, nets: { a: Float64Array.from(time, () => 2.1), b: Float64Array.from(time, (_, i) => (i === 0 ? -0.8 : i === 30 ? -0.5 : 1.0)), x: Float64Array.from(time, () => 0.8), vdd: Float64Array.from(time, () => 3.3) } },
  }).findings.find((f) => f.rule === "soa-tran-bulk-fwd" && f.device === "MN1");
  assert.equal(fwd?.severity, "warning");
  assert.ok(Math.abs((fwd?.value ?? 0) - 0.5) < 1e-9, String(fwd?.value));
  assert.doesNotMatch(fwd?.fix ?? "", /skips the DC operating point/);
});

test("the substrate junction's start peak in a uic run says so too", () => {
  const ihp = loadPdk("ihp-sg13g2");
  const time = Float64Array.from({ length: 50 }, (_, i) => i * 1e-9);
  const run = (at: number) =>
    runAnalogLint({
      circuit: { format: "latchworks.circuit/0", name: "t", ground: "0", globals: [], instances: [{ id: "Q2", device: "npn13G2", conn: { c: "out", b: "vcas", e: "x", s: "0" }, params: { nx: 1 } }], analyses: [{ type: "tran", stop: 5e-8, step: 1e-9, uic: true }] },
      pdk: ihp,
      transient: { time, nets: { out: Float64Array.from(time, (_, i) => (i === at ? 4.5 : 1.5)), vcas: Float64Array.from(time, () => 1.2), x: Float64Array.from(time, () => 0.4) } },
    }).findings.find((f) => f.rule === "soa-tran-vsub");
  assert.equal(run(0)?.severity, "warning");
  assert.match(run(0)?.fix ?? "", /skips the DC operating point/);
  assert.equal(run(30)?.severity, "error");
});

test("transient noise on a ramped supply is refused with what to do", () => {
  assert.throws(
    () => buildNetlist({ format: "latchworks.circuit/0", name: "t", ground: "0", globals: [], instances: [{ id: "supply_core", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 3.3, ramp: 5e-6, trnoise: { rms: 1e-3, step: 1e-9 } }], analyses: [{ type: "tran", stop: 1e-5, step: 1e-9 }] }, pdk),
    /cannot ride on a supply that ramps up.*Supply ramp/,
  );
});

test("a power-up does not make every device a switch: swings count once the supplies are up", () => {
  const time = Float64Array.from({ length: 200 }, (_, i) => i * 1e-8);
  const up = (v: number) => Float64Array.from(time, (t) => v * Math.min(1, t / 5e-7));
  const op = [{ path: "MN1", kind: "nmos" as const, values: [["vgs", 0.8], ["vth", 0.6], ["vds", 0.05], ["vdsat", 0.2], ["id", 1e-5]] as [string, number][] }];
  for (const supply of [
    { id: "supply_core", source: "voltage" as const, conn: { p: "vdd", n: "0" }, dc: 3.3, ramp: 5e-7 },
    { id: "VDD", source: "voltage" as const, conn: { p: "vdd", n: "0" }, pwl: [[0, 0], [5e-7, 3.3]] as [number, number][] },
  ]) {
    // Every net rises with the supply; MN1's drain and gate overshoot on the way up, then settle
    // with MN1, on a bias, in triode.
    const bump = (peak: number, end: number) => Float64Array.from(time, (t) => (t < 2.5e-7 ? (peak * t) / 2.5e-7 : t < 5e-7 ? peak - ((peak - end) * (t - 2.5e-7)) / 2.5e-7 : end));
    const r = runAnalogLint({ circuit: lintCircuit([supply]), pdk, op, transient: { time, nets: { vdd: up(3.3), a: up(2.1), b: bump(3.2, 0.05), x: bump(2.9, 0.8) } } });
    assert.equal(r.findings.find((f) => f.rule === "saturation" && f.device === "MN1")?.severity, "warning", `${supply.id}: ${JSON.stringify(r.findings.map((f) => f.message))}`);
  }
});

test("the start-up's switch is not flagged out of saturation, and the loop names only its own devices", () => {
  const circuit = toCircuit(bandgapProject().cells[0], { pdk, project: bandgapProject() }).circuit;
  const op = [
    { path: "MS2", kind: "nmos" as const, values: [["vgs", 1.78], ["vth", 0.68], ["vds", 0.006], ["vdsat", 0.85], ["id", 1.8e-6]] as [string, number][] },
    { path: "MN2", kind: "nmos" as const, values: [["vgs", 1.08], ["vth", 0.91], ["vds", 0.05], ["vdsat", 0.18], ["id", 5e-6]] as [string, number][] },
  ];
  const r = runAnalogLint({ circuit, pdk, op });
  const ms2 = r.findings.find((f) => f.rule === "saturation" && f.device === "MS2");
  assert.equal(ms2?.severity, "info");
  assert.match(ms2?.message ?? "", /start-up device's gate/);
  // A loop device in triode is still a warning.
  assert.equal(r.findings.find((f) => f.rule === "saturation" && f.device === "MN2")?.severity, "warning");
  assert.equal(r.findings.find((f) => f.rule === "startup"), undefined);
  // Without MS1 the loop has no start-up: the warning names MP1, MP2, MN1, MN2, not the sensing MS2.
  const dead = patchProject(bandgapProject(), "top", [{ op: "remove_part", name: "MS1" }], pdk);
  const lint = runAnalogLint({ circuit: toCircuit(dead.cell, { pdk, project: dead.project }).circuit, pdk });
  const w = lint.findings.find((f) => f.rule === "startup");
  assert.deepEqual([...(w?.devices ?? [])].sort(), ["MN1", "MN2", "MP1", "MP2"]);
});

test("a spec of an unknown kind, or read from an analysis that does not give it, is refused with what to use", async () => {
  assert.match(measurementProblem({ kind: "pp", analysis: "dc" }) ?? "", /Use kind "pkpk"/);
  assert.match(measurementProblem({ kind: "final", analysis: "tran" }) ?? "", /kind "value" with at/);
  assert.match(measurementProblem({ kind: "value", analysis: "op" }) ?? "", /use kind "op"/);
  assert.match(measurementProblem({ kind: "zzz", analysis: "tran" }) ?? "", /The kinds are: min, max/);
  // A net's voltage, by the analysis: its resting value at the operating point, a value at a time otherwise.
  assert.match(measurementProblem({ kind: "voltage", analysis: "op" }) ?? "", /Use kind "op" \(Resting value\)\./);
  assert.match(measurementProblem({ kind: "Voltage", analysis: "tran" }) ?? "", /kind "value" with at/);
  assert.match(measurementProblem({ kind: "v", analysis: "dc" }) ?? "", /kind "value" with at set to the sweep point\./);
  assert.match(measurementProblem({ kind: "voltage", analysis: "ac" }) ?? "", /The kinds are: min, max/);
  assert.equal(measurementProblem({ kind: "pkpk", analysis: "dc" }), null);
  // Names that are an object's own properties in JavaScript are not kinds or analyses.
  assert.match(measurementProblem({ kind: "constructor", analysis: "tran" }) ?? "", /no measurement kind "constructor"/);
  assert.match(measurementProblem({ kind: "op", analysis: "toString" }) ?? "", /no analysis "toString"/);
  const server = await createMcpServer({ project: bandgapProject(), log: () => {} });
  const bad = await call(server, "set_specs", { cell: "top", upsert: [{ name: "Vref", analysis: "op", kind: "op", signal: "vref" }, { name: "Drift", analysis: "dc", kind: "pp", signal: "vref" }] });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /Spec "Drift".*"pkpk".*Nothing was changed/);
  const list = await call(server, "set_specs", { cell: "top", upsert: [] });
  assert.deepEqual(list.structuredContent!.specs, [], "the good spec of the refused call was not kept either");
});

test("a spec names the supply by its key", () => {
  const sources = { supply_core: { p: "vdd", n: "0" }, v1: { p: "in", n: "0" } };
  assert.equal(sourceId(sources, "core"), "supply_core");
  assert.equal(sourceId(sources, "core supply"), "supply_core");
  assert.equal(sourceId(sources, "vdd"), "supply_core");
  assert.equal(sourceId(sources, "V1"), "v1");
});

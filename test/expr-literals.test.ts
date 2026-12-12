// Design-variable expressions and the numbers stored beside them: a DC source level written as
// an expression ("vcm"), and every stored number (a device size, a passive value, a DC level)
// kept equal to what its expression gives, in memory, in the saved file and on load.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { runChecks } from "../core/model/checks.ts";
import { cellWithEvaluatedLiterals, withEvaluatedLiterals } from "../core/model/expr-literals.ts";
import { sideLabels } from "../core/model/symbols.ts";
import { migrateProjectPdk } from "../core/pdk-migrate.ts";
import type { Part, Project } from "../core/model/types.ts";
import { fromFiles, toFiles } from "../app/src/model/files.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";

const pdk = loadPdk("sky130");
const empty = (params?: Record<string, string>): Project => ({ format: "latchworks.project/0", name: "el", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [], ...(params ? { params } : {}) });

const AMP: PatchOp[] = [
  { op: "add_device", name: "MN", device: "nmos", params: { w: "win", l: 0.5 }, connections: { d: "out", g: "in", s: "0" } },
  { op: "add_part", kind: "res", name: "RL", props: { value: "rload" }, connections: { p: "vdd", n: "out" } },
  { op: "add_part", kind: "vsource", name: "VIN", props: { dc: "vcm" }, connections: { p: "in", n: "gnd" } },
];

function amp(): Project {
  const r = patchProject(empty({ win: "2", rload: "10k", vcm: "0.9" }), "amp", AMP, pdk, { createIfMissing: true });
  assert.equal(r.ok, true, r.errors.join("; "));
  return r.project;
}

const part = (p: Project, name: string): Part => p.cells[0].parts.find((x) => x.name === name)!;
const sourceDc = (p: Project, name: string) => {
  const inst = toCircuit(p.cells[0], { pdk, project: p }).circuit.instances.find((i) => i.id === name) as { dc?: unknown };
  return inst.dc;
};

test("a DC source level can be a design-variable expression; the netlist follows the variable", () => {
  const p = amp();
  const vin = part(p, "VIN");
  assert.equal(vin.dcExpr, "vcm");
  assert.deepEqual(vin.wave, { type: "dc", v: 0.9 });
  assert.equal(sourceDc(p, "VIN"), 0.9);
  const moved = patchProject(p, "amp", [{ op: "set_vars", vars: { vcm: "1.1" } }], pdk);
  assert.equal(moved.ok, true, moved.errors.join("; "));
  assert.equal(sourceDc(moved.project, "VIN"), 1.1);
  // Braces (the SPICE way) and arithmetic work too.
  const halved = patchProject(moved.project, "amp", [{ op: "set_params", name: "VIN", params: { dc: "{vcm/2}" } }], pdk);
  assert.equal(halved.ok, true, halved.errors.join("; "));
  assert.equal(sourceDc(halved.project, "VIN"), 0.55);
  assert.equal(sideLabels(part(halved.project, "VIN"), { pdk, project: halved.project })?.sub, "{vcm/2}");
});

test("a number or another waveform replaces the DC expression; an unknown variable is refused", () => {
  const p = amp();
  const num = patchProject(p, "amp", [{ op: "set_params", name: "VIN", params: { dc: 1.2 } }], pdk);
  assert.equal(num.ok, true);
  assert.equal(part(num.project, "VIN").dcExpr, undefined);
  assert.equal(sourceDc(num.project, "VIN"), 1.2);
  const pulse = patchProject(p, "amp", [{ op: "set_params", name: "VIN", params: { pulse: { v1: 0, v2: 1.8, period: 1e-8 } } }], pdk);
  assert.equal(pulse.ok, true);
  assert.equal(part(pulse.project, "VIN").dcExpr, undefined);
  const bad = patchProject(p, "amp", [{ op: "set_params", name: "VIN", params: { dc: "vcmm" } }], pdk);
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(" "), /VIN DC expression "vcmm"/);
  // A word that is neither a number, a supply nor an expression stays an error with what to write.
  const word = patchProject(p, "amp", [{ op: "set_params", name: "VIN", params: { dc: "1.1 volts?" } }], pdk);
  assert.equal(word.ok, false);
  assert.match(word.errors.join(" "), /expression of design variables/);
});

test("the number beside every expression follows its variables, and stays the same object when it already does", () => {
  const p = amp();
  assert.equal(part(p, "MN").params?.w, 2);
  assert.equal(part(p, "RL").value, 10e3);
  assert.equal(withEvaluatedLiterals(p), p, "nothing to update: the same project");
  const changed = withEvaluatedLiterals({ ...p, params: { win: "2.5*2", rload: "20k", vcm: "0.1+0.2" } });
  assert.equal(part(changed, "MN").params?.w, 5);
  assert.equal(part(changed, "MN").params?.l, 0.5, "a size without an expression is left as it is");
  assert.equal(part(changed, "RL").value, 20e3);
  assert.deepEqual(part(changed, "VIN").wave, { type: "dc", v: 0.3 }, "12 significant digits: 0.1 + 0.2 is 0.3");
  // A cell's own variable wins over the project's; an expression that cannot be evaluated is left alone.
  const own = cellWithEvaluatedLiterals({ ...p.cells[0], params: { win: "7" } }, { ...p.params, rload: "nope" });
  assert.equal(own.parts.find((x) => x.name === "MN")!.params?.w, 7);
  assert.equal(own.parts.find((x) => x.name === "RL")!.value, 10e3);
});

test("the checks see the evaluated numbers of a draft whose variables changed", () => {
  const p = amp();
  // A stale stored level (as an older file would carry) does not hide what the expression gives.
  const stale: Project = { ...p, params: { ...p.params, vcm: "9" } };
  assert.deepEqual(part(stale, "VIN").wave, { type: "dc", v: 0.9 }, "the stored number is the old one");
  const titles = runChecks(stale.cells[0], { pdk, project: stale }).map((i) => i.title);
  assert.ok(titles.includes("MN is rated for 1.95 V but IN reaches 9 V"), titles.join("\n"));
  assert.ok(!runChecks(p.cells[0], { pdk, project: p }).some((i) => /rated for/.test(i.title)));
});

test("the saved file carries the evaluated numbers, and a file with stale ones is corrected on load", () => {
  const p = amp();
  const edited: Project = { ...p, params: { ...p.params, win: "4" } };
  const files = toFiles(edited);
  const saved = JSON.parse(files[Object.keys(files).find((f) => f.startsWith("cells/"))!]);
  const mn = saved.parts.find((x: Part) => x.name === "MN");
  assert.equal(mn.params.w, 4);
  assert.deepEqual(mn.paramExprs, { w: "win" });
  // An older file: the expression says win (4) but the stored number is 1.82.
  const cellFile = Object.keys(files).find((f) => f.startsWith("cells/"))!;
  const old = JSON.parse(files[cellFile]);
  old.parts = old.parts.map((x: Part) => (x.name === "MN" ? { ...x, params: { ...x.params, w: 1.82 } } : x));
  const loaded = fromFiles({ ...files, [cellFile]: JSON.stringify(old) });
  assert.equal(part(loaded, "MN").params?.w, 4);
});

test("migrating keeps a DC expression and says its variables need scaling", () => {
  const p = amp();
  const r = migrateProjectPdk(p, pdk, loadPdk("ihp-sg13g2"));
  const vin = r.project.cells[0].parts.find((x) => x.name === "VIN")!;
  assert.equal(vin.dcExpr, "vcm");
  assert.ok(r.warnings.some((w) => /VIN: the DC expression "vcm" was kept/.test(w)), r.warnings.join("\n"));
});

let nextId = 1;
async function callTool(server: McpServer, name: string, args: Record<string, unknown>) {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } })) as JsonRpcMessage & { result?: any };
  assert.ok(r.result, JSON.stringify(r.error));
  return r.result as { content: { type: string; text?: string }[]; structuredContent?: any; isError?: boolean };
}

test("MCP: a variable change updates the stored sizes, and the optimizer's source number replaces a DC expression", async () => {
  const server = await createMcpServer({ project: amp(), log: () => {} });
  const vars = await callTool(server, "patch_schematic", { cell: "amp", ops: [{ op: "set_vars", vars: { win: "3", vcm: "0.8" } }] });
  assert.ok(!vars.isError, vars.content[0].text);
  const stored = server.store.read();
  assert.equal(part(stored, "MN").params?.w, 3);
  assert.deepEqual(part(stored, "VIN").wave, { type: "dc", v: 0.8 });
  await callTool(server, "set_specs", { cell: "amp", upsert: [{ name: "vout", analysis: "op", kind: "op", signal: "out", min: 0.2 }] });
  await callTool(server, "set_analyses", { cell: "amp", op: true });
  const opt = await callTool(server, "optimize_circuit", { cell: "amp", params: [{ target: "VIN.dc", min: 0.6, max: 1 }], maxEvals: 4 });
  assert.ok(!opt.isError, opt.content[0].text);
  const after = part(server.store.read(), "VIN");
  assert.equal(after.dcExpr, undefined);
  assert.equal(after.wave?.type, "dc");
});

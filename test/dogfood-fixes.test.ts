// Fixes from taking a 5T OTA on SKY130 through MCP, CLI, layout, sign-off, the Tiny Tapeout
// harness and the tapeout bundle: optimizer targets that tune nothing, sizes off the package's
// step, a hand-drawn supply source beside the netlister's, simulator errors that lost their log,
// strict MCP arguments, and the messages that pointed at the wrong next step.

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { offParamStep, snapToParamStep } from "../core/device-offer.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { runAnalogLint } from "../core/analog-lint.ts";
import type { Circuit } from "../core/netlist.ts";
import { checkLayoutConstraints, generateLayoutFromCell, LAYER, layerLabel } from "../core/layout.ts";
import { describeLayoutDigest, unmatchedMotifs } from "../core/layout-digest.ts";
import { runTapeoutPrecheck } from "../core/digital-flow.ts";
import { designVarReferences, toCircuit } from "../core/model/circuit.ts";
import { runChecks } from "../core/model/checks.ts";
import { resolvedPartParams, sideLabels } from "../core/model/symbols.ts";
import type { Project } from "../core/model/types.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";
import { TOOL_SCHEMAS, unknownArgKeys } from "../tools/mcp-schemas.ts";
import { describeSimFailure, simFailureText, simLogExcerpt } from "../tools/sim-failure.ts";
import { SimulationError } from "../core/ngspice.ts";

const pdk = loadPdk("sky130");
const empty = (): Project => ({ format: "latchworks.project/0", name: "df", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });

const AMP: PatchOp[] = [
  { op: "add_device", name: "MN", device: "nmos", params: { w: "win", l: 0.5 }, connections: { d: "out", g: "in", s: "0" } },
  { op: "add_device", name: "MP", device: "pmos", params: { w: 2, l: 0.5 }, connections: { d: "out", g: "out", s: "vdd" } },
  { op: "add_part", kind: "vsource", name: "VIN", props: { dc: 0.9 }, connections: { p: "in", n: "gnd" } },
  { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
];

function amp(): Project {
  const r = patchProject({ ...empty(), params: { win: "2", unused: "3" } }, "amp", AMP, pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  return r.project;
}

let nextId = 1;
async function callTool(server: McpServer, name: string, args: Record<string, unknown>) {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } })) as JsonRpcMessage & { result?: any };
  assert.ok(r.result, JSON.stringify(r.error));
  return r.result as { content: { type: string; text?: string }[]; structuredContent?: any; isError?: boolean };
}

test("a design variable's readers are found; one nothing reads has none", () => {
  const project = amp();
  const cell = project.cells[0];
  assert.deepEqual(designVarReferences(cell, { pdk, project }, "win"), ["MN.w"]);
  assert.deepEqual(designVarReferences(cell, { pdk, project }, "unused"), []);
  const viaVar = { ...project, params: { ...project.params, wide: "2*unused" } };
  assert.deepEqual(designVarReferences(cell, { pdk, project: viaVar }, "unused"), ["var wide"]);
});

test("optimize_circuit refuses a var: target nothing reads, and a variable or part that does not exist", async () => {
  const server = await createMcpServer({ project: amp(), log: () => {} });
  await callTool(server, "set_specs", { cell: "amp", upsert: [{ name: "vout", analysis: "op", kind: "op", signal: "out", min: 0.5 }] });
  const unused = await callTool(server, "optimize_circuit", { cell: "amp", params: [{ target: "var:unused", min: 1, max: 10 }], maxEvals: 2 });
  assert.equal(unused.isError, true);
  assert.match(unused.content[0].text!, /no device, value or setting of amp uses the variable "unused".*set_params/);
  const missing = await callTool(server, "optimize_circuit", { cell: "amp", params: [{ target: "var:nope", min: 1, max: 10 }], maxEvals: 2 });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text!, /no design variable "nope" \(it has win, unused\)/);
  const noPart = await callTool(server, "optimize_circuit", { cell: "amp", params: [{ target: "MX.w", min: 1, max: 10 }], maxEvals: 2 });
  assert.equal(noPart.isError, true);
  assert.match(noPart.content[0].text!, /no part "MX"/);
});

test("sizes land on the package's step: snapped in the netlist, warned in checks, snapped by patches", () => {
  const def = pdk.devices.find((d) => d.id === pdk.defaultDevices.nmos)!.params.l;
  assert.equal(def.step, 0.01);
  assert.equal(snapToParamStep(def, 0.6427614681489595), 0.64);
  assert.equal(offParamStep(def, 0.64), null);
  assert.equal(offParamStep(def, 0.6427614681489595), 0.64);
  assert.equal(snapToParamStep(def, 0.001), def.min, "kept inside the limits");
  // A variable-driven length off the step: simulated and laid out at 0.64, and the check says so.
  const project = { ...amp(), params: { win: "2", unused: "3", lin: "0.6427614681489595" } };
  let r = patchProject(project, "amp", [{ op: "set_params", name: "MN", params: { l: "lin" } }], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const circuit = toCircuit(r.cell, { pdk, project: r.project }).circuit;
  const mn = circuit.instances.find((i) => i.id === "MN") as { params: Record<string, number> };
  assert.equal(mn.params.l, 0.64);
  const warn = runChecks(r.cell, { pdk, project: r.project }).find((i) => i.id.startsWith("step-"));
  assert.ok(warn && warn.severity === "warning", "an off-step size is a check warning");
  assert.match(warn!.fix, /use 0\.64 um\. Set MN\.l \(or the variables in "lin"\) to 0\.64/);
  // A literal size set by an agent is put on the step, with a warning that says so.
  r = patchProject(project, "amp", [{ op: "set_params", name: "MP", params: { l: 0.6427614681489595 } }], pdk);
  assert.equal(r.cell.parts.find((p) => p.name === "MP")!.params!.l, 0.64);
  assert.ok(r.warnings.some((w) => /off the 0\.01 um step.*set to 0\.64/.test(w)), r.warnings.join("; "));
});

test("a voltage source of the cell's own on the supply net replaces the netlister's, and the checks say so", () => {
  const r = patchProject(empty(), "amp", [...AMP.map((o) => (o.op === "add_device" && o.name === "MN" ? { ...o, params: { w: 2, l: 0.5 } } : o)), { op: "add_part", kind: "vsource", name: "VDD", props: { dc: 1.8 }, connections: { p: "vdd", n: "gnd" } }], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const env = { pdk, project: r.project };
  const circuit = toCircuit(r.cell, env).circuit;
  const onVdd = circuit.instances.filter((i) => "source" in i && i.source === "voltage" && (i.conn.p === "vdd" || i.conn.n === "vdd"));
  assert.deepEqual(onVdd.map((i) => i.id), ["VDD"], "one source on vdd: the cell's own");
  const issues = runChecks(r.cell, env);
  assert.deepEqual(issues.filter((i) => i.severity === "error"), []);
  const w = issues.find((i) => i.id.startsWith("vsupply-"));
  assert.ok(w, "the checks name the source that drives the supply");
  assert.match(w!.title, /VDD drives the vdd supply net itself/);
  assert.match(w!.fix, /Delete VDD/);
  // Without it, the netlister drives vdd itself.
  const plain = toCircuit(amp().cells[0], { pdk, project: amp() }).circuit;
  assert.ok(plain.instances.some((i) => i.id.startsWith("supply_")));
});

test("a failed simulation keeps ngspice's error lines, the likely cause and what to do", () => {
  // ngspice 47's log for two sources fighting over one net (captured).
  const log = ["Circuit: * c", "", "Doing analysis at TEMP = 27.000000 and TNOM = 27.000000", "", "Warning: singular matrix:  check node vv1#branch", "", "Note: Starting dynamic gmin stepping", "Warning: Dynamic gmin stepping failed", "Error: Transient op failed, timestep too small", "", "Error: The operating point could not be simulated successfully.", "ngspice-47 done"].join("\n");
  const f = describeSimFailure(new SimulationError("ngspice failed (exit code 1)", log, "* netlist"));
  assert.ok(f);
  assert.match(f.reason, /voltage cannot be determined/);
  assert.match(f.fix, /two voltage sources fighting.*describe_circuit.*latchworks check/);
  assert.ok(f.log.includes("Warning: singular matrix:  check node vv1#branch"), f.log.join("\n"));
  assert.ok(!f.log.some((l) => /^Circuit:|TNOM/.test(l)), "only the lines that name a problem");
  assert.match(simFailureText(f), /^ngspice failed \(exit code 1\): The circuit has a node.*\nSimulator log:\n {2}\| Warning: singular matrix/s);
  // A log with no error line gives its tail; an error with no log is not a simulator failure.
  assert.deepEqual(simLogExcerpt("a\nb\nc", 2), ["b", "c"]);
  assert.equal(describeSimFailure(new Error("plain")), null);
});

test("a device sized by a variable shows the value it simulates with, not a stale literal", () => {
  const project = amp();
  const cell = { ...project.cells[0], params: { win: "20" } };
  const mn = cell.parts.find((p) => p.name === "MN")!;
  const stale = { ...mn, params: { ...mn.params, w: 1.82 } };
  const withStale = { ...project, cells: [{ ...cell, parts: cell.parts.map((p) => (p === mn ? stale : p)) }] };
  const env = { pdk, project: withStale };
  assert.equal(resolvedPartParams(withStale.cells[0].parts.find((p) => p.name === "MN")!, env)!.w, 20);
  const side = sideLabels(withStale.cells[0].parts.find((p) => p.name === "MN")!, env)!;
  assert.match(side.sub, /^20\//, side.sub);
});

test("MCP tools refuse argument keys their schema does not declare, naming the near miss", async () => {
  const server = await createMcpServer({ project: amp(), log: () => {} });
  const before = JSON.stringify(server.store.read());
  const specs = await callTool(server, "set_specs", { cell: "amp", specs: [{ name: "vout", analysis: "op", kind: "op", signal: "out", min: 0.5 }] });
  assert.equal(specs.isError, true);
  assert.match(specs.content[0].text!, /set_specs.*\bspecs\b.*upsert/);
  const ac = await callTool(server, "set_analyses", { cell: "amp", ac: { fstart: 1, stop: 1e9 } });
  assert.equal(ac.isError, true);
  assert.match(ac.content[0].text!, /ac\.fstart \(did you mean ac\.\w+/);
  const nested = await callTool(server, "set_specs", { cell: "amp", upsert: [{ name: "vout", analysis: "op", kind: "op", signal: "out", measure: "x", min: 0.5 }] });
  assert.equal(nested.isError, true);
  assert.match(nested.content[0].text!, /upsert\[0\]\.measure/);
  assert.equal(JSON.stringify(server.store.read()), before, "a refused call changes nothing");
  const ok = await callTool(server, "set_specs", { cell: "amp", upsert: [{ name: "vout", analysis: "op", kind: "op", signal: "out", min: 0.5 }] });
  assert.equal(ok.isError, false);
  // Every schema is strict where it lists properties.
  const tools = ((await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/list" })) as any).result.tools as { name: string; inputSchema: Record<string, unknown> }[];
  for (const t of tools) assert.equal(t.inputSchema.additionalProperties, false, t.name);
});

test("strict MCP arguments: device params and part props stay open (PDK-specific keys), patch_layout takes xUm/yUm", () => {
  const ps = TOOL_SCHEMAS.patch_schematic.inputSchema;
  const args = {
    cell: "amp",
    ops: [
      { op: "add_device", name: "Q1", device: "npn13G2", params: { nx: 1, m: 2 } },
      { op: "add_part", name: "P1", kind: "port", props: { portNum: 1, z0: 50, powerDbm: -10 } },
    ],
  };
  assert.deepEqual(unknownArgKeys(ps, args, ""), []);
  const pl = TOOL_SCHEMAS.patch_layout.inputSchema;
  assert.deepEqual(unknownArgKeys(pl, { cell: "amp", ops: [{ op: "add_tap", xUm: 1, yUm: 2 }] }, "").length, 0);
  // Still strict around them.
  assert.equal(unknownArgKeys(ps, { cell: "amp", ops: [{ op: "add_device", parms: {} }] }, "").length, 1);
});

test("analog lint: a tail transistor in triode is a warning, a thin saturation margin a note, a switch only a note", () => {
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!.id;
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: "ota",
    ground: "0",
    instances: [
      { id: "V1", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 1.8 },
      { id: "VB", source: "voltage", conn: { p: "nb", n: "0" }, dc: 0.9 },
      { id: "M5", device: nmos, conn: { d: "tail", g: "nb", s: "0", b: "0" } },
      { id: "M1", device: nmos, conn: { d: "x", g: "inp", s: "tail", b: "0" } },
      { id: "MS", device: nmos, conn: { d: "y", g: "vdd", s: "0", b: "0" } },
    ],
    analyses: [{ type: "op" }],
  };
  const r = runAnalogLint({
    circuit,
    pdk,
    op: [
      { path: "M5", kind: "nmos", values: [["vgs", 0.9], ["vth", 0.5], ["vds", 0.1], ["vdsat", 0.3], ["id", 1e-4]] },
      { path: "M1", kind: "nmos", values: [["vgs", 0.8], ["vth", 0.5], ["vds", 0.23], ["vdsat", 0.2], ["id", 5e-5]] },
      { path: "MS", kind: "nmos", values: [["vgs", 1.8], ["vth", 0.5], ["vds", 0.01], ["vdsat", 1], ["id", 1e-6]] },
    ],
  });
  const tail = r.findings.find((f) => f.rule === "saturation" && f.device === "M5");
  assert.ok(tail && tail.severity === "warning", JSON.stringify(r.findings));
  assert.match(tail!.message, /M5 is in triode/);
  assert.ok(tail!.fix.length > 20);
  const thin = r.findings.find((f) => f.rule === "headroom" && f.device === "M1");
  assert.equal(thin?.severity, "info");
  assert.equal(r.findings.find((f) => f.device === "MS" && f.rule === "saturation")?.severity, "info", "a gate on a rail in triode is a switch");
});

test("SPICE brace syntax for a variable is read; a source level naming an undefined variable is refused", () => {
  const project = amp();
  const r = patchProject(project, "amp", [{ op: "set_params", name: "MN", params: { w: "{win}" } }], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const mn = toCircuit(r.cell, { pdk, project: r.project }).circuit.instances.find((i) => i.id === "MN") as { params: Record<string, number> };
  assert.equal(mn.params.w, 2);
  assert.deepEqual(runChecks(r.cell, { pdk, project: r.project }).filter((i) => i.id.startsWith("paramexpr-")), []);
  const bad = patchProject(project, "amp", [{ op: "set_params", name: "VIN", params: { dc: "vbias" } }], pdk);
  assert.equal(bad.ok, false);
  // Source levels take design-variable expressions (test/expr-literals.test.ts); this one names no variable that exists.
  assert.match(bad.errors.join(" "), /VIN DC expression "vbias"/);
});

test("experiment compare lists the design variables that differ", async () => {
  const server = await createMcpServer({ project: amp(), log: () => {} });
  await callTool(server, "experiment", { action: "fork", name: "wider" });
  await callTool(server, "patch_schematic", { cell: "amp", experiment: "wider", ops: [{ op: "set_vars", vars: { win: "4" } }] });
  const cmp = await callTool(server, "experiment", { action: "compare", name: "wider", cell: "amp", simulate: false });
  assert.equal(cmp.isError, false, cmp.content[0].text);
  assert.deepEqual(cmp.structuredContent.variables, [{ name: "win", a: "2", b: "4" }]);
});

test("the tapeout precheck says how to give it the foundry decks' results from MCP too", () => {
  const p = amp();
  const circuit = toCircuit(p.cells[0], { pdk, project: p }).circuit;
  const layout = generateLayoutFromCell(circuit, { pdk });
  const r = runTapeoutPrecheck({ template: "tinytapeout", layout, pdk });
  assert.match(r.items.find((i) => i.id === "signoff")!.detail, /build_tapeout_bundle with signoff=true/);
});

test("the layout digest asks for a matched group on an unmatched differential pair and mirror", () => {
  const r = patchProject(empty(), "ota", [
    { op: "add_device", name: "M1", device: "nmos", params: { w: 2, l: 0.5 }, connections: { d: "x", g: "inp", s: "tail" } },
    { op: "add_device", name: "M2", device: "nmos", params: { w: 2, l: 0.5 }, connections: { d: "out", g: "inn", s: "tail" } },
    { op: "add_device", name: "M3", device: "pmos", params: { w: 4, l: 0.5 }, connections: { d: "x", g: "x", s: "vdd" } },
    { op: "add_device", name: "M4", device: "pmos", params: { w: 4, l: 0.5 }, connections: { d: "out", g: "x", s: "vdd" } },
    { op: "add_device", name: "M5", device: "nmos", params: { w: 2, l: 1 }, connections: { d: "tail", g: "nb", s: "0" } },
  ], pdk, { allowErrors: true });
  assert.equal(r.ok, true, r.errors.join("; "));
  const circuit = toCircuit(r.cell, { pdk, project: r.project }).circuit;
  const got = unmatchedMotifs(circuit, pdk, []);
  assert.deepEqual(got.map((m) => [m.devices.join(), m.pattern]).sort(), [["M1,M2", "common-centroid-1d"], ["M3,M4", "interdigitated"]]);
  assert.deepEqual(unmatchedMotifs(circuit, pdk, [{ id: "MG1", kind: "matched-group", devices: ["M1", "M2"], pattern: "common-centroid-1d" }, { id: "MG2", kind: "matched-group", devices: ["M3", "M4"], pattern: "interdigitated" }] as never), []);
  const digest = describeLayoutDigest(circuit, generateLayoutFromCell(circuit, { pdk }), { pdk });
  assert.ok(digest.next.some((n) => /differential pair M1, M2 are not matched.*matched-group/.test(n)), digest.next.join("\n"));
});

test("a matched group whose widths per finger differ is told to make them equal, not to regenerate", () => {
  const r = patchProject(empty(), "mir", [
    { op: "add_device", name: "M3", device: "pmos", params: { w: 4, l: 0.5, nf: 2 }, connections: { d: "x", g: "x", s: "vdd" } },
    { op: "add_device", name: "M4", device: "pmos", params: { w: 3, l: 0.5, nf: 2 }, connections: { d: "out", g: "x", s: "vdd" } },
  ], pdk, { allowErrors: true });
  assert.equal(r.ok, true, r.errors.join("; "));
  const circuit = toCircuit(r.cell, { pdk, project: r.project }).circuit;
  const cons = [{ id: "MG1", kind: "matched-group", devices: ["M3", "M4"], pattern: "interdigitated" }] as never;
  const layout = generateLayoutFromCell(circuit, { pdk }, { layoutConstraints: cons });
  const f = checkLayoutConstraints(layout, cons).find((x) => x.constraint === "MG1" && x.severity === "error");
  assert.ok(f, JSON.stringify(checkLayoutConstraints(layout, cons)));
  assert.match(f!.fix, /widths per finger \(2 and 1\.5 µm\): set W \/ nf equal/);
});

test("a core pin the harness cannot reach: the fix names pinEdges", () => {
  // The message is built from the net and the side.
  const src = readFileSync(new URL("../core/harness.ts", import.meta.url), "utf8");
  assert.match(src, /pinEdges \{"\$\{net\}": "\$\{[^}]+\}"\} in generate_and_verify_layout/);
});

test("layers are named the way the package names them too", () => {
  assert.equal(layerLabel("MET5", pdk), `${LAYER.MET5.label} (met4)`);
  assert.equal(layerLabel("MET5"), LAYER.MET5.label);
});

test("a block's net is shown by its instance path, not the netlister's name", async () => {
  const { variableLabel } = await import("../app/src/model/results.ts");
  assert.equal(variableLabel("v(xx1.n1)"), "X1/N1", "not XX1.N1");
  assert.equal(variableLabel("v(xx1.xm2.mid)"), "X1/M2/MID");
  assert.equal(variableLabel("v(out)"), "OUT");
  assert.equal(variableLabel("v(xin)"), "XIN", "a top-level net starting with x stays");
  assert.equal(variableLabel("i(vv1)"), "I(V1)");
});

test("a block's bus bit is found as the RTL names it (dac[0]) and as the netlist does (dac_0)", () => {
  const pin = (name: string): PatchOp => ({ op: "add_part", kind: "pin", name, props: { dir: "in" }, connections: { p: name } });
  let r = patchProject(empty(), "sub", [pin("dac_0"), pin("q[1]"), pin("en")], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  r = patchProject(r.project, "top", [{ op: "add_part", kind: "block", name: "X1", props: { cell: "sub" }, connections: { "dac[0]": "b0", q_1: "b1", en: "e" } }], pdk, { allowErrors: true });
  assert.equal(r.ok, true, r.errors.join("; "));
  const x1 = toCircuit(r.cell, { pdk, project: r.project }).circuit.instances.find((i) => i.id === "X1");
  assert.deepEqual(x1 && "nets" in x1 ? x1.nets : null, ["b0", "b1", "e"]);
  const bad = patchProject(r.project, "top", [{ op: "add_part", kind: "block", name: "X2", props: { cell: "sub" }, connections: { "dac[5]": "z" } }], pdk, { allowErrors: true });
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(" "), /X2 has no pin "dac\[5\]"/);
});

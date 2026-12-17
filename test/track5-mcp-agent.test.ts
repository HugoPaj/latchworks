// Track 5A without a simulator: semantic schematic patches, the circuit digest and its analog
// motif detector, the headless SVG renderers, the experiment sandbox, and the MCP JSON-RPC
// protocol of tools/mcp-server.ts driven in-process (and over in-memory stdio streams).

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { describeCircuit, detectAnalogMotifs, ExperimentManager, formatDigestText, parseQuantity, patchProject, patchSchematic, type PatchOp } from "../core/agent-ops.ts";
import { renderLayoutSvg, renderPlotSvg, renderSchematicSvg } from "../core/agent-svg.ts";
import { generateLayoutFromCell, runDrc } from "../core/layout.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { signoffChecks } from "../core/signoff.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { connectivity } from "../core/model/connectivity.ts";
import { runChecks } from "../core/model/checks.ts";
import { STARTER_TEMPLATES } from "../core/model/templates.ts";
import type { Env } from "../core/model/symbols.ts";
import type { Cell, Project } from "../core/model/types.ts";
import { createMcpServer, handleJsonRpc, parseSessionLink, reviewing, serveStdio, TOOL_NAMES, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";

const pdk = loadPdk("sky130");
const empty = (): Project => ({ format: "latchworks.project/0", name: "t5", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });

const INVERTER: PatchOp[] = [
  { op: "add_device", name: "MN", device: "nmos", params: { w: 1, l: 0.15 }, connections: { d: "out", g: "in", s: "0" } },
  { op: "add_device", name: "MP", device: "pmos", params: { w: 2, l: 0.15 }, connections: { d: "out", g: "in", s: "vdd" } },
  { op: "add_part", kind: "vsource", name: "VIN", props: { dc: 0.9 }, connections: { p: "in", n: "gnd" } },
  { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
];

function inverterProject() {
  const r = patchProject(empty(), "inv", INVERTER, pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  return r.project;
}

/** pin -> net of the named parts. */
function nets(cell: Cell, project: Project): Record<string, string> {
  const env: Env = { pdk, project };
  const conn = connectivity(cell, env);
  const out: Record<string, string> = {};
  for (const p of cell.parts) {
    if (!["device", "vsource", "isource", "res", "cap"].includes(p.kind)) continue;
    for (const [k, net] of conn.byPin) if (k.startsWith(`${p.id}.`)) out[`${p.name}.${k.slice(p.id.length + 1)}`] = net.name;
  }
  return out;
}

test("parseQuantity reads SI suffixes", () => {
  assert.equal(parseQuantity("10k"), 1e4);
  assert.equal(parseQuantity("2.2u"), 2.2e-6);
  assert.equal(parseQuantity("1meg"), 1e6);
  assert.equal(parseQuantity("5pF"), 5e-12);
  assert.equal(parseQuantity(3), 3);
  assert.equal(parseQuantity("w*2"), null);
});

test("patchSchematic adds devices by pin→net map with real connectivity and no check issues", () => {
  const project = inverterProject();
  const cell = project.cells[0];
  const n = nets(cell, project);
  assert.equal(n["MN.d"], "out");
  assert.equal(n["MP.d"], "out");
  assert.equal(n["MN.g"], "in");
  assert.equal(n["MP.g"], "in");
  assert.equal(n["MN.s"], "0");
  assert.equal(n["MN.b"], "0", "NMOS body tied to ground automatically");
  assert.equal(n["MP.s"], "vdd");
  assert.equal(n["MP.b"], "vdd", "PMOS body tied to the supply automatically");
  assert.equal(n["VIN.p"], "in");
  assert.equal(n["VIN.n"], "0");
  assert.deepEqual(runChecks(cell, { pdk, project }).filter((i) => i.severity === "error"), []);
  // Parts do not overlap: every device sits on its own spot.
  const spots = new Set(cell.parts.filter((p) => p.kind === "device" || p.kind === "vsource").map((p) => `${p.x},${p.y}`));
  assert.equal(spots.size, 3);
  // The netlist really has the inverter.
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  const mn = circuit.instances.find((i) => i.id === "MN") as { conn: Record<string, string> };
  assert.deepEqual({ d: mn.conn.d, g: mn.conn.g }, { d: "out", g: "in" });
});

test("connect moves pins onto a net, set_params / set_vars update values, remove_part cleans up", () => {
  let project = inverterProject();
  const r1 = patchProject(project, "inv", [
    { op: "add_part", kind: "res", name: "RL", props: { value: "10k" }, connections: { p: "vdd", n: "x" } },
    { op: "connect", net: "out", pins: ["RL.n"] },
    { op: "set_params", name: "MN", params: { w: 4, l: "lmin" } },
    { op: "set_params", name: "VIN", params: { dc: 0.5, ac: 1 } },
    { op: "set_vars", vars: { lmin: "0.15" } },
    { op: "set_vars", vars: { vbias: "0.7" }, scope: "project" },
  ], pdk);
  assert.equal(r1.ok, true, r1.errors.join("; "));
  project = r1.project;
  const cell = project.cells[0];
  assert.equal(nets(cell, project)["RL.n"], "out", "the stub label was retargeted");
  assert.equal(nets(cell, project)["RL.p"], "vdd");
  const mn = cell.parts.find((p) => p.name === "MN")!;
  assert.equal(mn.params!.w, 4);
  assert.equal(mn.paramExprs!.l, "lmin");
  const vin = cell.parts.find((p) => p.name === "VIN")!;
  assert.deepEqual(vin.wave, { type: "dc", v: 0.5 });
  assert.deepEqual(vin.ac, { mag: 1, phase: 0 });
  assert.equal(cell.params!.lmin, "0.15");
  assert.equal(project.params!.vbias, "0.7");
  assert.equal(cell.parts.find((p) => p.name === "RL")!.value, 1e4);
  assert.ok(r1.touched.parts.length >= 3);

  const before = cell.parts.length;
  const r2 = patchProject(project, "inv", [{ op: "remove_part", name: "RL" }], pdk);
  assert.equal(r2.ok, true, r2.errors.join("; "));
  const after = r2.project.cells[0];
  assert.ok(!after.parts.some((p) => p.name === "RL"));
  assert.ok(after.parts.length <= before - 2, "the resistor's stub labels went with it");
  assert.equal(connectivity(after, { pdk, project: r2.project }).dangling.length, 0, "no dangling stubs left");

  const r3 = patchProject(r2.project, "inv", [{ op: "rename_net", from: "out", to: "vout" }], pdk);
  assert.equal(r3.ok, true, r3.errors.join("; "));
  assert.equal(nets(r3.project.cells[0], r3.project)["MN.d"], "vout");
});

test("atomic rollback: a patch adding check errors or failing ops leaves the cell untouched", () => {
  const project = inverterProject();
  const cell = project.cells[0];
  const env: Env = { pdk, project };
  const floating = patchSchematic(cell, [{ op: "add_device", device: "nmos", connections: { g: "in" } }], env);
  assert.equal(floating.ok, false);
  assert.equal(floating.cell, cell, "the original object comes back");
  assert.ok(floating.newIssues.some((i) => /drain/.test(i.title)), JSON.stringify(floating.newIssues));
  assert.match(floating.errors[0], /Nothing was changed/);

  const bad = patchSchematic(cell, [{ op: "add_part", kind: "res", name: "R9", connections: { p: "out", n: "0" } }, { op: "set_params", name: "NOPE", params: { w: 1 } }], env);
  assert.equal(bad.ok, false);
  assert.equal(bad.cell, cell);
  assert.match(bad.errors[0], /No part named "NOPE"/);

  const pin = patchSchematic(cell, [{ op: "connect", net: "x", pins: ["MN.zz"] }], env);
  assert.equal(pin.ok, false);
  assert.match(pin.errors[0], /has no pin "zz"/);

  // allowErrors keeps a deliberately unfinished edit.
  const kept = patchSchematic(cell, [{ op: "add_device", device: "nmos", connections: { g: "in" } }], env, { allowErrors: true });
  assert.notEqual(kept.cell, cell);
  assert.equal(kept.cell.parts.filter((p) => p.kind === "device").length, 3);
});

test("insert_template creates a new cell or replaces the current one", () => {
  const project = inverterProject();
  const r = patchProject(project, "inv", [{ op: "insert_template", templateId: "miller_opamp", cellName: "ota" }], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const ota = r.project.cells.find((c) => c.name === "ota")!;
  assert.ok(ota && ota.parts.some((p) => p.kind === "device"));
  assert.equal(r.project.cells.length, 2);
  const rep = patchProject(r.project, "ota", [{ op: "insert_template", templateId: "ldo", mode: "replace" }], pdk);
  assert.equal(rep.ok, true, rep.errors.join("; "));
  const ldo = rep.project.cells.find((c) => c.name === "ota")!;
  assert.equal(ldo.id, ota.id, "same cell, new contents");
  const bad = patchProject(project, "inv", [{ op: "insert_template", templateId: "warp_drive" }], pdk);
  assert.equal(bad.ok, false);
  assert.match(bad.errors[0], new RegExp(STARTER_TEMPLATES[0].id));
});

test("describeCircuit digest and motif detector: inverter, current mirror, differential pair, feedback", () => {
  const project = inverterProject();
  const d = describeCircuit(project, project.cells[0], { pdk, project });
  assert.equal(d.devices.length, 3);
  assert.ok(d.motifs.some((m) => m.type === "cmos_inverter" && m.devices.includes("MN") && m.devices.includes("MP")));
  const text = formatDigestText(d);
  assert.match(text, /MN nfet_01v8 w=1 l=0.15/);
  assert.match(text, /cmos_inverter/);
  assert.ok(text.length < 4000, `compact (${text.length} chars)`);

  // A 5-transistor OTA: NMOS diff pair, PMOS mirror load, NMOS tail mirror.
  const ota = patchProject(empty(), "ota", [
    { op: "add_device", name: "M1", device: "nmos", params: { w: 4, l: 0.5 }, connections: { d: "x", g: "inp", s: "tail" } },
    { op: "add_device", name: "M2", device: "nmos", params: { w: 4, l: 0.5 }, connections: { d: "out", g: "inn", s: "tail" } },
    { op: "add_device", name: "M3", device: "pmos", params: { w: 8, l: 0.5 }, connections: { d: "x", g: "x", s: "vdd" } },
    { op: "add_device", name: "M4", device: "pmos", params: { w: 8, l: 0.5 }, connections: { d: "out", g: "x", s: "vdd" } },
    { op: "add_device", name: "M5", device: "nmos", params: { w: 2, l: 1 }, connections: { d: "tail", g: "nb", s: "0" } },
    { op: "add_device", name: "M6", device: "nmos", params: { w: 2, l: 1 }, connections: { d: "nb", g: "nb", s: "0" } },
    { op: "add_part", kind: "isource", name: "IB", props: { dc: "20u" }, connections: { p: "vdd", n: "nb" } },
    { op: "add_part", kind: "vsource", name: "VP", props: { dc: 0.9 }, connections: { p: "inp", n: "0" } },
    { op: "add_part", kind: "cap", name: "CF", props: { value: "1p" }, connections: { p: "out", n: "inn" } },
    { op: "add_part", kind: "res", name: "RF", props: { value: "100k" }, connections: { p: "out", n: "inn" } },
  ], pdk);
  assert.equal(ota.ok, true, ota.errors.join("; ") + JSON.stringify(ota.newIssues));
  const od = describeCircuit(ota.project, ota.project.cells[0], { pdk, project: ota.project });
  const types = od.motifs.map((m) => m.type);
  const mirror = od.motifs.find((m) => m.type === "current_mirror" && m.devices[0] === "M3");
  assert.ok(mirror && mirror.devices.includes("M4"), JSON.stringify(od.motifs));
  assert.ok(od.motifs.some((m) => m.type === "current_mirror" && m.devices[0] === "M6" && m.devices.includes("M5")), "tail mirror");
  const pair = od.motifs.find((m) => m.type === "diff_pair");
  assert.ok(pair && pair.devices.slice(0, 2).sort().join() === "M1,M2" && pair.devices.includes("M5"), JSON.stringify(pair));
  assert.ok(od.motifs.some((m) => m.type === "feedback" && m.devices.includes("RF")), types.join());
  assert.ok(!types.includes("cmos_inverter"));
  assert.ok(!types.includes("cascode"), `the tail under the pair is not two cascodes: ${JSON.stringify(od.motifs.filter((m) => m.type === "cascode"))}`);

  // The detector also works on a hand-written device list.
  const latch = detectAnalogMotifs([
    { name: "MA", kind: "nmos", pins: { d: "q", g: "qb", s: "0" } },
    { name: "MB", kind: "nmos", pins: { d: "qb", g: "q", s: "0" } },
  ]);
  assert.ok(latch.some((m) => m.type === "cross_coupled"));
  const cascode = detectAnalogMotifs([
    { name: "MI", kind: "nmos", pins: { d: "mid", g: "in", s: "0" } },
    { name: "MC", kind: "nmos", pins: { d: "out", g: "vb", s: "mid" } },
  ]);
  assert.ok(cascode.some((m) => m.type === "cascode" && m.devices.join() === "MI,MC"));
});

test("headless SVG renderers: schematic, plot and layout", () => {
  const project = inverterProject();
  const cell = project.cells[0];
  const env: Env = { pdk, project };
  const op = [{ path: "MN", kind: "nmos" as const, values: [["id", 2e-5], ["vgs", 0.9]] as [string, number][], region: "saturation" as const }];
  const svg = renderSchematicSvg(cell, env, { op, highlightDevices: ["MP"], lint: { findings: [{ id: "x", severity: "error", category: "soa", rule: "soa-dc-vgs", device: "MP", message: "m", fix: "f" }], summary: { errors: 1, warnings: 0, infos: 0, total: 1, byCategory: { soa: 1, matching: 0, bulk: 0, bias: 0, em: 0, ir: 0, rf: 0 } }, checked: { devices: 2, dc: true, transient: false, layout: false } } });
  assert.match(svg, /^<svg [^>]*viewBox=/);
  assert.match(svg, /<\/svg>$/);
  for (const name of ["MN", "MP", "VIN", "out", "1/0.15", "2/0.15"]) assert.ok(svg.includes(`>${name}<`), name);
  assert.match(svg, /sat 20µA/, "OP badge");
  assert.match(svg, /stroke-dasharray="5 3"/, "SOA ring");
  assert.ok((svg.match(/<line /g) ?? []).length > 10);

  const t = Float64Array.from({ length: 200 }, (_, i) => i * 1e-10);
  const plotSvg = renderPlotSvg(
    [
      { name: "Operating Point", vars: [{ name: "v(out)" }], data: [Float64Array.of(1)] },
      { name: "Transient Analysis", vars: [{ name: "time", type: "time" }, { name: "v(in)", type: "voltage" }, { name: "v(out)", type: "voltage" }], data: [t, t.map((x) => (x > 1e-8 ? 1.8 : 0)), t.map((x) => (x > 1e-8 ? 0 : 1.8))] },
    ],
    { signals: ["in", "out", "nope"], title: "inverter step" },
  );
  assert.match(plotSvg, /inverter step/);
  assert.equal((plotSvg.match(/<polyline /g) ?? []).length, 2);
  assert.match(plotSvg, />v\(out\)</);
  assert.match(plotSvg, /Time \(s\)/);
  assert.match(plotSvg, /not in results: nope/);
  const f = Float64Array.from({ length: 50 }, (_, i) => 10 ** (i / 7));
  const bodeSvg = renderPlotSvg({ name: "AC Analysis", vars: [{ name: "frequency", type: "frequency" }, { name: "v(out)" }], data: [f, f.map((x) => 100 / (1 + x / 1e3))], imag: [new Float64Array(50), f.map((x) => -(100 * x) / 1e3 / (1 + (x / 1e3) ** 2))] }, { phase: true });
  assert.match(bodeSvg, /Magnitude \(dB\)/);
  assert.match(bodeSvg, /Phase \(°\)/);
  assert.match(bodeSvg, /1kHz/);

  const layout = generateLayoutFromCell(toCircuit(cell, env).circuit, { pdk }, { name: "inv" });
  const lsvg = renderLayoutSvg(layout, { drc: runDrc(layout) });
  assert.match(lsvg, /^<svg /);
  for (const layer of ["DIFF", "POLY", "MET1"]) assert.ok(lsvg.includes(`data-layer="${layer}"`), layer);
  assert.match(lsvg, />MN</);
  assert.match(lsvg, /0 DRC/);
});

test("ExperimentManager: fork → edit → compare → promote", () => {
  const live = inverterProject();
  const em = new ExperimentManager((id) => loadPdk(id));
  em.fork("wide", live, "wider PMOS");
  assert.throws(() => em.fork("wide", live), /already exists/);
  const edited = patchProject(em.get("wide").project, "inv", [{ op: "set_params", name: "MP", params: { w: 3.5 } }], pdk);
  em.update("wide", edited.project);
  assert.equal(live.cells[0].parts.find((p) => p.name === "MP")!.params!.w, 2, "live untouched");
  // Spec limits make the comparison rank the two versions.
  const withSpec = { ...live, cells: [{ ...live.cells[0], specs: { measurements: [{ id: "m1", name: "vout", analysis: "op" as const, kind: "op", signal: "out", min: 0.85, max: 0.95 }], matrix: {} } }] };
  em.update("wide", { ...edited.project, cells: [{ ...edited.project.cells[0], specs: withSpec.cells[0].specs }] });
  const c = em.compare(withSpec, "wide", "inv", { vout: 0.42 }, { vout: 0.9 });
  assert.equal(c.diff.identical, false);
  assert.ok(c.diff.parts.some((p) => p.name === "MP" && p.fields.some((f) => /params\.w: 2 → 3\.5/.test(f))), JSON.stringify(c.diff));
  assert.equal(c.metrics[0].passA, false);
  assert.equal(c.metrics[0].passB, true);
  assert.deepEqual(c.score, { base: 0, experiment: 1, total: 1 });
  assert.match(c.verdict, /better/);
  assert.equal(em.list().length, 1);
  const promoted = em.promote("wide");
  assert.equal(promoted.cells[0].parts.find((p) => p.name === "MP")!.params!.w, 3.5);
  assert.equal(em.drop("wide"), true);
  assert.throws(() => em.get("wide"), /No experiment/);
});

// ---------- MCP protocol ----------

let nextId = 1;
async function rpc(server: McpServer, method: string, params?: unknown) {
  return (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method, ...(params !== undefined ? { params } : {}) })) as JsonRpcMessage & { result?: any };
}
async function callTool(server: McpServer, name: string, args: Record<string, unknown>) {
  const r = await rpc(server, "tools/call", { name, arguments: args });
  assert.ok(r.result, JSON.stringify(r.error));
  return r.result as { content: { type: string; text?: string }[]; structuredContent?: any; isError?: boolean };
}

test("MCP in-process: initialize, tools, resources, prompts and errors", async () => {
  const server = await createMcpServer({ project: inverterProject(), log: () => {} });
  const init = await rpc(server, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "latchworks");
  assert.ok(init.result.capabilities.tools && init.result.capabilities.resources && init.result.capabilities.prompts);
  assert.equal(await handleJsonRpc(server, { jsonrpc: "2.0", method: "notifications/initialized" }), null, "notifications get no answer");
  assert.deepEqual((await rpc(server, "ping")).result, {});
  const old = await rpc(server, "initialize", { protocolVersion: "1999-01-01" });
  assert.equal(old.result.protocolVersion, "2025-06-18", "falls back to the newest version");

  const tools = (await rpc(server, "tools/list")).result.tools as { name: string; description: string; inputSchema: Record<string, unknown> }[];
  const names = tools.map((t) => t.name);
  for (const n of ["list_pdks", "get_pdk_devices", "describe_circuit", "render_view_svg", "patch_schematic", "set_analyses", "set_specs", "run_sim", "run_specs_matrix", "size_with_gmid", "optimize_circuit", "analyze_sensitivity_and_noise", "run_analog_lint", "generate_and_verify_layout", "rank_parasitic_nets", "edit_layout", "check_density", "add_fill", "run_digital_flow", "build_tapeout_bundle", "export_design", "migrate_pdk", "experiment", "diff_versions", "review_comments", "pad_ring", "harness", "get_layout_constraints", "set_layout_constraints", "patch_layout", "inspect_layout_digest", "layout_experiment", "rf_layout", "em_extract", "signoff_macro", "import_gds", "signoff", "import_xschem", "pin_versions", "pcells", "plugins"]) assert.ok(names.includes(n), n);
  assert.equal(names.length, 43);
  assert.deepEqual(TOOL_NAMES, names);
  const checkStrictSchema = (node: Record<string, unknown>, path: string) => {
    assert.equal(typeof node.type, "string", `${path} must have a single string type`);
    assert.ok(!Array.isArray(node.type), `${path} must not use an array type`);
    if (node.properties && typeof node.properties === "object") {
      for (const [k, v] of Object.entries(node.properties as Record<string, Record<string, unknown>>)) {
        checkStrictSchema(v, `${path}.${k}`);
      }
    }
    if (node.items && typeof node.items === "object") {
      checkStrictSchema(node.items as Record<string, unknown>, `${path}[]`);
    }
    if (node.additionalProperties && typeof node.additionalProperties === "object") {
      checkStrictSchema(node.additionalProperties as Record<string, unknown>, `${path}.*`);
    }
  };
  for (const t of tools) {
    assert.equal(t.inputSchema.type, "object", t.name);
    assert.ok(t.description.length > 40, t.name);
    checkStrictSchema(t.inputSchema, t.name);
  }

  // Tools that need no simulator.
  const pdks = await callTool(server, "list_pdks", {});
  assert.ok(pdks.structuredContent.pdks.some((p: { id: string }) => p.id === "sky130"));
  const devs = await callTool(server, "get_pdk_devices", { kind: "nmos" });
  assert.ok(devs.structuredContent.devices.every((d: { kind: string }) => d.kind === "nmos"));
  const none = await callTool(server, "get_pdk_devices", { kind: "mos" });
  assert.equal(none.isError, true, "a kind the package lacks is not an empty list");
  assert.match(none.content[0].text!, /no device of kind "mos": give one of .*nmos.*pmos/);
  const digest = await callTool(server, "describe_circuit", { cell: "inv" });
  assert.match(digest.content[0].text!, /cmos_inverter/);
  const patch = await callTool(server, "patch_schematic", { cell: "inv", ops: [{ op: "add_part", kind: "cap", name: "CL", props: { value: "10f" }, connections: { p: "out", n: "0" } }] });
  assert.equal(patch.structuredContent.ok, true);
  assert.ok(server.store.read().cells[0].parts.some((p) => p.name === "CL"));
  const rejected = await callTool(server, "patch_schematic", { cell: "inv", ops: [{ op: "add_device", device: "nmos", connections: { g: "in" } }] });
  assert.equal(rejected.structuredContent.ok, false);
  assert.equal(server.store.read().cells[0].parts.filter((p) => p.kind === "device").length, 2, "rejected patch not saved");
  const an = await callTool(server, "set_analyses", { cell: "inv", tran: { stop: "20n" }, ac: { input: "VIN", start: 1, stop: "1g" } });
  assert.deepEqual(an.structuredContent.enabled.sort(), ["ac", "tran"]);
  assert.equal(server.store.read().cells[0].sim.stop, 2e-8);
  const advAn = await callTool(server, "set_analyses", {
    cell: "inv",
    hb: { f1: "1g", f2: "1.01g", harmonics: 5 },
    pz: { input: "in", output: "out", transfer: "vol" },
    tranNoise: { source: "VIN", density: "10n", fmax: "100meg" },
  });
  assert.ok(advAn.structuredContent.enabled.includes("hb"));
  assert.ok(advAn.structuredContent.enabled.includes("pz"));
  const advSim = server.store.read().cells[0].sim;
  assert.deepEqual(advSim.hb, { on: true, f1: 1e9, f2: 1.01e9, harmonics: 5 });
  assert.deepEqual(advSim.pz, { on: true, input: "in", output: "out", transfer: "vol" });
  assert.deepEqual(advSim.tranNoise, { on: true, source: "VIN", density: 1e-8, fmax: 1e8 });
  const specs = await callTool(server, "set_specs", { cell: "inv", upsert: [{ name: "vout", analysis: "op", kind: "op", signal: "out", min: 0.8 }] });
  assert.equal(specs.structuredContent.specs[0].min, 0.8);
  const svg = await callTool(server, "render_view_svg", { view: "schematic", cell: "inv", as: "both" });
  assert.match(svg.content[0].text!, /^<svg /);
  assert.equal(svg.content[1].type, "image");
  const fork = await callTool(server, "experiment", { action: "fork", name: "try1" });
  assert.equal(fork.structuredContent.forked, "try1");
  await callTool(server, "patch_schematic", { cell: "inv", experiment: "try1", ops: [{ op: "set_params", name: "MP", params: { w: 5 } }] });
  const diff = await callTool(server, "diff_versions", { cellA: "inv", experimentB: "try1" });
  assert.ok(diff.structuredContent.parts.some((p: { name: string }) => p.name === "MP"));
  const cmp = await callTool(server, "experiment", { action: "compare", name: "try1", cell: "inv", simulate: false });
  assert.match(cmp.structuredContent.diff.summary, /1 part changed/);
  const mig = await callTool(server, "migrate_pdk", { to: "gf180mcu" });
  assert.match(mig.structuredContent.result, /dry run/);
  assert.equal(server.store.read().pdk.id, "sky130");

  // Review comments: an agent reads what people pinned and answers in the thread.
  const added = await callTool(server, "review_comments", { action: "add", cell: "inv", part: "MP", text: "Is MP wide enough?" });
  const cid = added.structuredContent.added.id;
  assert.match(added.structuredContent.added.on, /^MP in inv$/);
  await callTool(server, "review_comments", { action: "reply", id: cid, text: "Widened to 5 µm in try1." });
  await callTool(server, "review_comments", { action: "add", cell: "inv", net: "OUT", text: "Load?" });
  let listed = await callTool(server, "review_comments", { action: "list", cell: "inv" });
  assert.equal(listed.structuredContent.count, 2);
  assert.equal(listed.structuredContent.threads[0].replies.length, 1);
  await callTool(server, "review_comments", { action: "resolve", id: cid });
  listed = await callTool(server, "review_comments", { action: "list" });
  assert.equal(listed.structuredContent.count, 1, "resolved threads are left out unless all=true");
  assert.equal((await callTool(server, "review_comments", { action: "add", cell: "inv", part: "nope", text: "x" })).isError, true);
  assert.equal(server.store.read().comments?.length, 3);

  // Tool errors are results with isError; unknown tools and methods are protocol errors.
  const err = await callTool(server, "describe_circuit", { cell: "nope" });
  assert.equal(err.isError, true);
  assert.match(err.content[0].text!, /No cell called "nope"/);
  const noPlot = await callTool(server, "render_view_svg", { view: "plot", cell: "inv" });
  assert.equal(noPlot.isError, true);
  assert.match(noPlot.content[0].text!, /run_sim first/);
  const unknown = await rpc(server, "tools/call", { name: "launch_rockets", arguments: {} });
  assert.equal(unknown.error?.code, -32602);
  assert.equal((await rpc(server, "no/such/method")).error?.code, -32601);
  const invalid = (await handleJsonRpc(server, { jsonrpc: "1.0" } as unknown as JsonRpcMessage)) as JsonRpcMessage;
  assert.equal(invalid.error?.code, -32600);
  const batch = (await handleJsonRpc(server, [{ jsonrpc: "2.0", id: "a", method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }])) as JsonRpcMessage[];
  assert.equal(batch.length, 1);
  assert.equal(batch[0].id, "a");

  // Resources.
  const res = (await rpc(server, "resources/list")).result.resources as { uri: string }[];
  const uris = res.map((r) => r.uri);
  for (const u of ["latchworks://project/digest", "latchworks://pdks", "latchworks://cell/inv/netlist"]) assert.ok(uris.includes(u), u);
  const dig = (await rpc(server, "resources/read", { uri: "latchworks://project/digest" })).result.contents[0];
  assert.equal(dig.mimeType, "text/markdown");
  assert.match(dig.text, /# inv/);
  const net = (await rpc(server, "resources/read", { uri: "latchworks://cell/inv/netlist" })).result.contents[0];
  assert.match(net.text, /xMN|XMN|mn/i);
  assert.match(net.text, /\.end/i);
  const pk = JSON.parse((await rpc(server, "resources/read", { uri: "latchworks://pdks" })).result.contents[0].text);
  assert.ok(pk.pdks.length >= 3);
  assert.equal((await rpc(server, "resources/read", { uri: "latchworks://nope" })).error?.code, -32002);

  // Prompts.
  const prompts = (await rpc(server, "prompts/list")).result.prompts as { name: string }[];
  assert.deepEqual(prompts.map((p) => p.name), ["design-from-spec", "debug-failing-spec", "tapeout-readiness-review", "layout-analog-block"]);
  const got = (await rpc(server, "prompts/get", { name: "design-from-spec", arguments: { spec: "OTA, 60 dB, 2 pF" } })).result;
  assert.equal(got.messages[0].role, "user");
  assert.match(got.messages[0].content.text, /OTA, 60 dB, 2 pF/);
  assert.match(got.messages[0].content.text, /size_with_gmid/);
  assert.equal((await rpc(server, "prompts/get", { name: "design-from-spec", arguments: {} })).error?.code, -32602);
  await server.close();
});

test("MCP stdio transport: newline-delimited and Content-Length framing", async () => {
  const server = await createMcpServer({ project: inverterProject(), log: () => {} });
  const input = new PassThrough();
  const output = new PassThrough();
  let out = "";
  output.on("data", (d) => (out += d));
  const done = serveStdio(server, input, output);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  input.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body.slice(0, 20)}`);
  input.write(body.slice(20));
  const body2 = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "prompts/list" });
  input.write(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n`);
  input.write(`Content-Length: ${Buffer.byteLength(body2)}\r\n\r\n${body2}`);
  input.write("{not json}\n");
  input.end();
  await done;
  const first = out.indexOf("\n");
  assert.deepEqual(JSON.parse(out.slice(0, first)), { jsonrpc: "2.0", id: 1, result: {} });
  const m = /Content-Length: (\d+)\r\n\r\n/.exec(out.slice(first + 1))!;
  assert.ok(m, out.slice(0, 200));
  const start = first + 1 + m.index + m[0].length;
  const body2Start = Buffer.byteLength(out.slice(0, start));
  const framed = JSON.parse(Buffer.from(out).subarray(body2Start, body2Start + Number(m[1])).toString());
  assert.equal(framed.id, 2);
  assert.equal(framed.result.tools.length, 43);
  const afterFramed = Buffer.from(out).subarray(body2Start + Number(m[1])).toString();
  const m2 = /Content-Length: (\d+)\r\n\r\n/.exec(afterFramed)!;
  assert.ok(m2, afterFramed);
  const start2 = m2.index + m2[0].length;
  const framed2 = JSON.parse(Buffer.from(afterFramed).subarray(Buffer.byteLength(afterFramed.slice(0, start2)), Buffer.byteLength(afterFramed.slice(0, start2)) + Number(m2[1])).toString());
  assert.equal(framed2.id, 3);
  assert.equal(framed2.result.prompts.length, 4);
  assert.match(out, /"code":-32700/);
  await server.close();
});

test("MCP export_design and build_tapeout_bundle outDir containment", async () => {
  const root = mkdtempSync(join(tmpdir(), "latchworks-mcp-export-"));
  const outDir = join(root, "out");
  const outsideDir = join(root, "outside");
  try {
    const server = await createMcpServer({ project: inverterProject(), outDir, log: () => {} });
    const spice = await callTool(server, "export_design", { cell: "inv", format: "spice" });
    assert.equal(spice.isError, false);
    assert.match(spice.structuredContent.files["inv.spice"], /\.end/i);

    const xschem = await callTool(server, "export_design", { cell: "inv", format: "xschem" });
    assert.equal(xschem.isError, false);
    assert.ok(Object.keys(xschem.structuredContent.files).some((k) => k.endsWith(".sch")));

    const gds = await callTool(server, "export_design", { cell: "inv", format: "gds" });
    assert.equal(gds.isError, false);
    assert.ok(gds.structuredContent.written.some((p: string) => p.endsWith("inv.gds") && existsSync(p)));

    const oas = await callTool(server, "export_design", { cell: "inv", format: "oasis" });
    assert.equal(oas.isError, false);
    assert.ok(oas.structuredContent.written.some((p: string) => p.endsWith("inv.oas") && existsSync(p)));
    assert.ok(readFileSync(oas.structuredContent.written[0]).subarray(0, 13).toString("ascii").startsWith("%SEMI-OASIS"));

    const escapedRel = await callTool(server, "build_tapeout_bundle", { cell: "inv", outDir: "../../outside" });
    assert.equal(escapedRel.isError, true);
    assert.match(escapedRel.content[0].text!, /must stay inside/);

    const escapedAbs = await callTool(server, "build_tapeout_bundle", { cell: "inv", outDir: outsideDir });
    assert.equal(escapedAbs.isError, true);
    assert.match(escapedAbs.content[0].text!, /must stay inside/);

    await server.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("session links parse like the app's Share dialog", () => {
  assert.deepEqual(parseSessionLink("ws://127.0.0.1:5245#room_1234.abcdefghijklmnop"), { relay: "ws://127.0.0.1:5245", room: "room_1234", key: "abcdefghijklmnop" });
  assert.equal(parseSessionLink("http://x#a.b"), null);
});

// ---------- minimal diffs ----------

test("patch_schematic set_params leaves every wire and other part exactly as it was", async () => {
  const { createTemplateCell } = await import("../core/model/templates.ts");
  const cell = createTemplateCell("miller_opamp", pdk, "miller_opamp");
  // Hand-drawn wires: one drawn right-to-left, and a straight run split in two segments.
  const w0 = cell.wires[0];
  const messy: Cell = {
    ...cell,
    wires: [{ ...w0, x1: w0.x2, y1: w0.y2, x2: w0.x1, y2: w0.y1 }, ...cell.wires.slice(1), { id: "wsplitA", x1: 2000, y1: 2000, x2: 2040, y2: 2000 }, { id: "wsplitB", x1: 2040, y1: 2000, x2: 2080, y2: 2000 }],
  };
  const project: Project = { ...empty(), cells: [messy] };
  const cap = messy.parts.find((p) => p.kind === "cap")!;
  const r = patchProject(project, "miller_opamp", [{ op: "set_params", name: cap.name, params: { value: "2p" } }], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  assert.deepEqual(r.cell.wires, messy.wires, "wires are untouched, in order and direction");
  for (const p of r.cell.parts) if (p.id !== cap.id) assert.deepEqual(p, messy.parts.find((q) => q.id === p.id));
  assert.equal(r.cell.parts.find((p) => p.id === cap.id)!.value, 2e-12);

  // A patch that draws keeps the unrelated wires verbatim too; "all" still tidies the sheet.
  const add = patchProject(project, "miller_opamp", [{ op: "add_part", kind: "res", name: "RX", props: { value: "1k" }, connections: { p: "rx_a", n: "0" } }], pdk);
  assert.equal(add.ok, true, add.errors.join("; "));
  for (const w of messy.wires) assert.deepEqual(add.cell.wires.find((x) => x.id === w.id), w, `wire ${w.id} untouched`);
  const all = patchProject(project, "miller_opamp", [{ op: "set_params", name: cap.name, params: { value: "2p" } }], pdk, { beautify: "all" });
  assert.ok(!all.cell.wires.some((w) => w.id === "wsplitB"), "beautify: all merges the split run");
});

test("an agent is told its edits are proposals while the app reviews them", () => {
  const live = (states: [number, Record<string, unknown>][]) => ({ awareness: { getStates: () => new Map(states) }, doc: { clientID: 7 } }) as unknown as Parameters<typeof reviewing>[0];
  assert.equal(reviewing(live([[1, { name: "Me" }], [7, { review: true }]])), false, "its own state does not count");
  assert.equal(reviewing(live([[1, { name: "Me", review: true }]])), true);
});

test("MCP pad_ring: plan, generate (session and saved), tapeout uses the chip, remove; a PDK without pads says what to do", async () => {
  const gf = loadPdk("gf180mcu");
  const none = patchProject({ format: "latchworks.project/0", name: "t5", pdk: { id: gf.id, version: gf.version }, corner: gf.simulator.ngspice.defaultCorner, cells: [] }, "inv", INVERTER.map((o) => (o.op === "add_device" ? { ...o, params: { w: o.params!.w, l: 0.6 } } : o)), gf);
  assert.equal(none.ok, true, none.errors.join("; "));
  const refused = await callTool(await createMcpServer({ project: none.project, log: () => {} }), "pad_ring", { op: "plan" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text!, /declares no pad library.*shuttle that supplies the pad ring/s);

  // A library whose pads carry their own bond pad, with no seal ring in the package (SKY130).
  const sky = await createMcpServer({ project: inverterProject(), log: () => {} });
  const skyPlan = (await callTool(sky, "pad_ring", { op: "plan" })).structuredContent;
  assert.equal(skyPlan.library, pdk.layout!.padRing!.library);
  for (const k of pdk.layout!.padRing!.required!) assert.ok(skyPlan.suggested.some((p: { kind: string }) => p.kind === k), k);
  const skyGen = (await callTool(sky, "pad_ring", { op: "generate" })).structuredContent;
  assert.equal(skyGen.drc.violations, 0, JSON.stringify(skyGen.drc));
  assert.equal(skyGen.lvs.clean, true, skyGen.lvs.summary);
  assert.equal(skyGen.sealRing, false);
  assert.ok(skyGen.notes.some((n: string) => /^No seal ring/.test(n)), skyGen.notes.join("\n"));
  assert.ok(skyGen.pads.some((p: { net: string }) => p.net === "out_pad"), JSON.stringify(skyGen.pads));

  const ihp = loadPdk("ihp-sg13g2");
  const base: Project = { format: "latchworks.project/0", name: "t5", pdk: { id: ihp.id, version: ihp.version }, corner: ihp.simulator.ngspice.defaultCorner, cells: [] };
  const r = patchProject(base, "inv", INVERTER.map((o) => (o.op === "add_device" ? { ...o, params: { w: o.params!.w, l: 0.13 } } : o)), ihp);
  assert.equal(r.ok, true, r.errors.join("; "));
  const server = await createMcpServer({ project: r.project, log: () => {} });
  const plan = (await callTool(server, "pad_ring", { op: "plan" })).structuredContent;
  assert.equal(plan.library, "sg13g2_io");
  assert.ok(plan.kinds.some((k: { id: string }) => k.id === "analog"));
  assert.ok(plan.suggested.some((p: { net?: string }) => p.net === "in"), JSON.stringify(plan.suggested));
  const gen = (await callTool(server, "pad_ring", { op: "generate" })).structuredContent;
  assert.equal(gen.drc.violations, 0, JSON.stringify(gen.drc));
  assert.equal(gen.lvs.clean, true, gen.lvs.summary);
  assert.equal(gen.sealRing, true);
  assert.equal(gen.saved, false);
  assert.ok(gen.pads.some((p: { net: string }) => p.net === "out"));
  assert.equal(server.store.read().cells[0].layout?.chip, undefined, "not saved without save=true");
  const bad = await callTool(server, "pad_ring", { op: "generate", pads: [{ side: "S", kind: "analog", net: "in" }] });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text!, /needs at least one/);
  // One side given is a square die; a side of 0 or past a reticle is refused, never dropped for the smallest die.
  const square = (await callTool(server, "pad_ring", { op: "generate", dieWidthUm: 1100 })).structuredContent;
  assert.deepEqual(square.dieUm, [1100, 1100]);
  for (const die of [{ dieWidthUm: 0 }, { dieWidthUm: 1000, dieHeightUm: 0 }, { dieHeightUm: 40_000 }]) {
    const refusedDie = await callTool(server, "pad_ring", { op: "generate", ...die });
    assert.equal(refusedDie.isError, true, JSON.stringify(die));
    assert.match(refusedDie.content[0].text!, /not one a chip can have: give each side above 0 and at most 30000 µm/, JSON.stringify(die));
  }
  const saved = (await callTool(server, "pad_ring", { op: "generate", save: true, dieWidthUm: 1000, dieHeightUm: 900 })).structuredContent;
  assert.deepEqual(saved.dieUm, [1000, 900]);
  assert.ok(server.store.read().cells[0].layout?.chip, "saved as the cell's layout");
  const removed = (await callTool(server, "pad_ring", { op: "remove", save: true })).structuredContent;
  assert.equal(removed.removed, true);
  assert.equal(server.store.read().cells[0].layout?.chip, undefined, "the core is the cell's layout again");
  const again = await callTool(server, "pad_ring", { op: "remove" });
  assert.equal(again.isError, true);
  assert.match(again.content[0].text!, /no pad ring to remove/);
});

test("MCP harness: plan, place (session and saved), bad pins refused, remove; a package without one says what to do", async () => {
  const server = await createMcpServer({ project: inverterProject(), log: () => {} });
  const plan = (await callTool(server, "harness", { op: "plan" })).structuredContent;
  assert.deepEqual(plan.harnesses.map((h: { id: string }) => h.id), ["tt-analog-1x2", "caravel-analog"]);
  assert.ok(plan.harnesses[0].shuttles.includes("tinytapeout"));
  assert.equal(plan.suggested.harness, "tt-analog-1x2", "the first harness unless one is named");
  // Caravel's analog area: its supplies are pins of the frame, suggested and wired like the signals.
  const caravel = (await callTool(server, "harness", { op: "plan", harness: "caravel-analog" })).structuredContent;
  assert.equal(caravel.suggested.harness, "caravel-analog");
  assert.deepEqual(Object.keys(caravel.suggested.pins), ["gpio_analog[0]", "gpio_analog[1]"]);
  assert.deepEqual(Object.values(caravel.suggested.pins).sort(), ["in", "out"]);
  assert.deepEqual(caravel.suggested.power, { vccd1: "vdd", vssd1: "0" });
  const inArea = (await callTool(server, "harness", { op: "place", harness: "caravel-analog", pins: { "gpio_analog[1]": "out" } })).structuredContent;
  assert.equal(inArea.layout, "user_analog_project_wrapper");
  assert.deepEqual(inArea.power, { vccd1: "vdd", vssd1: "0" });
  assert.equal(inArea.drc.violations, 0, JSON.stringify(inArea.drc));
  assert.equal(inArea.lvs.clean, true, inArea.lvs.summary);
  assert.ok(inArea.notes.some((n: string) => /wired to the frame's vccd1 pin/.test(n)));
  assert.deepEqual(Object.values(plan.suggested.pins).sort(), ["in", "out"]);
  const placed = (await callTool(server, "harness", { op: "place" })).structuredContent;
  assert.equal(placed.drc.violations, 0, JSON.stringify(placed.drc));
  assert.equal(placed.lvs.clean, true, placed.lvs.summary);
  assert.equal(placed.saved, false);
  assert.equal(server.store.read().cells[0].layout, undefined, "not saved without save=true");
  const pin = Object.keys(plan.suggested.pins)[0];
  const chosen = (await callTool(server, "harness", { op: "place", pins: { [pin]: "out" }, save: true })).structuredContent;
  assert.deepEqual(chosen.pins, { [pin]: "out" });
  assert.equal(server.store.read().cells[0].layout?.harness?.connections[pin], "out");
  const bad = await callTool(server, "harness", { op: "place", pins: { nope: "in" } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text!, /has no pin "nope"/);
  const removed = (await callTool(server, "harness", { op: "remove", save: true })).structuredContent;
  assert.equal(removed.removed, true);
  assert.equal(server.store.read().cells[0].layout?.harness, undefined);
  const again = await callTool(server, "harness", { op: "remove" });
  assert.equal(again.isError, true);
  assert.match(again.content[0].text!, /not placed in a harness/);

  const ihp = loadPdk("ihp-sg13g2");
  const base: Project = { format: "latchworks.project/0", name: "t5", pdk: { id: ihp.id, version: ihp.version }, corner: ihp.simulator.ngspice.defaultCorner, cells: [] };
  const r = patchProject(base, "inv", INVERTER.map((o) => (o.op === "add_device" ? { ...o, params: { w: o.params!.w, l: 0.13 } } : o)), ihp);
  const none = await callTool(await createMcpServer({ project: r.project, log: () => {} }), "harness", { op: "plan" });
  assert.equal(none.isError, true);
  assert.match(none.content[0].text!, /declares no shuttle harness/);
});

test("MCP layout tools: save=true persists cell.layout and a fresh server falls back to saved cell.layout", async () => {
  const s1 = await createMcpServer({ project: inverterProject(), log: () => {} });
  // Default (save omitted): stays in-memory only.
  const genMem = (await callTool(s1, "generate_and_verify_layout", { pex: false })).structuredContent;
  assert.equal(genMem.saved, false);
  assert.equal(s1.store.read().cells[0].layout, undefined);

  // save=true persists to cell.layout.
  const genSaved = (await callTool(s1, "generate_and_verify_layout", { pex: false, save: true })).structuredContent;
  assert.equal(genSaved.saved, true);
  assert.ok(s1.store.read().cells[0].layout, "layout persisted to cell.layout");

  // A fresh server with empty rt.layout can edit_layout, add_fill, and check_density on the saved cell.layout.
  const devId = s1.store.read().cells[0].layout!.devices[0].id;
  const s2 = await createMcpServer({ project: s1.store.read(), log: () => {} });
  const movedRes = await callTool(s2, "edit_layout", { op: "move", device: devId, dx: 0.5, dy: 0, save: true });
  assert.ok(!movedRes.isError, movedRes.content[0].text);
  const moved = movedRes.structuredContent;
  assert.equal(moved.saved, true);
  assert.ok(s2.store.read().cells[0].layout);

  const filledRes = await callTool(s2, "add_fill", { dieUm: 100, save: true });
  assert.ok(!filledRes.isError, filledRes.content[0].text);
  const filled = filledRes.structuredContent;
  assert.equal(filled.saved, true);
  assert.equal(typeof filled.added, "object");

  const s3 = await createMcpServer({ project: s2.store.read(), log: () => {} });
  const dens = (await callTool(s3, "check_density", {})).structuredContent;
  assert.ok(Array.isArray(dens.layers));
  assert.equal(dens.areaUm.length, 4);
});

test("signoff: the decks on the cell's layout as it stands, refused with what to do on a bad check, die or timeout", async () => {
  const server = await createMcpServer({ project: inverterProject(), log: () => {} });
  const refused = async (args: Record<string, unknown>, re: RegExp) => {
    const r = await callTool(server, "signoff", { cell: "inv", ...args });
    assert.equal(r.isError, true, JSON.stringify(r.structuredContent));
    assert.match(r.content[0].text!, re);
  };
  await refused({ checks: "drc-nonsense" }, /no "drc-nonsense" check.*drc-magic/);
  await refused({ timeoutMinutes: 0 }, /timeoutMinutes is the minutes each deck may run/);
  await refused({ dieUm: 1e6 }, /30 mm|30000|reticle/i);
  // The decks' programs hidden: each deck says what to install, and the built-in checks still run.
  const saved = { tools: process.env.LATCHWORKS_SIGNOFF_TOOLS, path: process.env.PATH, cache: process.env.LATCHWORKS_SIGNOFF_CACHE, magic: process.env.LATCHWORKS_MAGIC, klayout: process.env.LATCHWORKS_KLAYOUT, netgen: process.env.LATCHWORKS_NETGEN };
  process.env.LATCHWORKS_SIGNOFF_TOOLS = "";
  process.env.LATCHWORKS_SIGNOFF_CACHE = "0";
  process.env.PATH = "/nonexistent";
  for (const k of ["LATCHWORKS_MAGIC", "LATCHWORKS_KLAYOUT", "LATCHWORKS_NETGEN"]) delete process.env[k];
  try {
    const r = (await callTool(server, "signoff", { cell: "inv", checks: "drc-klayout,lvs-netgen" })).structuredContent;
    assert.equal(r.layout, "generated");
    assert.deepEqual(r.decks.map((d: { check: string }) => d.check), ["drc-klayout", "lvs-netgen"]);
    assert.ok(r.decks.every((d: { status: string; fix?: string }) => d.status === "missing" && d.fix), JSON.stringify(r.decks));
    assert.equal(r.clean, false);
    assert.equal(r.builtin.drc.violations, 0);
    assert.equal(r.builtin.lvs.clean, true);
    // The generated layout became the session's: a second call reports it as such, and density runs on a die.
    const die = (await callTool(server, "signoff", { cell: "inv", dieUm: 100 })).structuredContent;
    assert.equal(die.layout, "session");
    assert.deepEqual(die.dieUm, [100, 100]);
    const checksOf = (x: { decks: { check: string }[] }) => x.decks.map((d) => d.check);
    assert.deepEqual(checksOf(die), signoffChecks(pdk).map((c) => c.check), "on a die, every deck, density among them");
    const block = (await callTool(server, "signoff", { cell: "inv" })).structuredContent;
    assert.deepEqual(checksOf(block), signoffChecks(pdk).filter((c) => c.kind !== "density").map((c) => c.check), "a block alone is not held to the chip's density");
    // A run of some decks adds to what the others found on the same layout (the tapeout precheck reads them all).
    await callTool(server, "signoff", { cell: "inv", checks: "drc-klayout" });
    assert.deepEqual(server.runtime.get("live:inv")!.signoff!.runs.map((r) => r.check).sort(), signoffChecks(pdk).filter((c) => c.kind !== "density").map((c) => c.check).sort());
    // An enum in another case is read as the schema's own value (the tool compares with ===).
    const upper = await callTool(server, "harness", { cell: "inv", op: "PLAN" });
    assert.ok(!upper.isError && upper.structuredContent.harnesses, upper.content[0].text);
  } finally {
    for (const [k, v] of [["LATCHWORKS_SIGNOFF_TOOLS", saved.tools], ["PATH", saved.path], ["LATCHWORKS_SIGNOFF_CACHE", saved.cache], ["LATCHWORKS_MAGIC", saved.magic], ["LATCHWORKS_KLAYOUT", saved.klayout], ["LATCHWORKS_NETGEN", saved.netgen]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

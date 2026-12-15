// Dogfood round: a SKY130 bootstrapped sample-and-hold (a boosted NMOS switch onto a MIM hold
// capacitor, the boost capacitor's plate a PMOS well of its own) through MCP, specs over PVT and
// Monte Carlo, layout, every sign-off deck and both extractions. What it turned up in the tool:
// the checks told the switch's PMOS to tie its well to VDD (which would forward-bias it once the
// plate rises above the supply), and the lint warned on a well on the device's own drain while a
// well on its own source was fine; the lint took the switch's gate a supply above the substrate
// for gate-oxide stress while the channel was on and screens it; MCP tools crashed or dropped an
// argument given as one item where a list was asked (set_specs upsert, ic, add_fill layers),
// get_pdk_devices returned nothing for a kind the package lacks, and removing a spec that did not
// exist read as done; the SVG an agent sees wrote device names over the bulk pins' net tags, and
// a supply symbol or pin wired to its own net got a second tag; a spec on v(a)-v(b) had no unit;
// and the sensitivity sweep simulated the nominal again for a step its bound held there.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { runAnalogLint } from "../core/analog-lint.ts";
import { renderSchematicSvg } from "../core/agent-svg.ts";
import { labelInputs, overlap, placeLabels } from "../core/model/label-place.ts";
import { runChecks } from "../core/model/checks.ts";
import { partBox } from "../core/model/symbols.ts";
import type { Project } from "../core/model/types.ts";
import type { Circuit } from "../core/netlist.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { runSensitivity } from "../core/sensitivity.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";
import { badShapeArgs, TOOL_SCHEMAS, wrapLoneItems } from "../tools/mcp-schemas.ts";
import { expressionSignalUnit, unitOf } from "../app/src/model/specs.ts";

const pdk = loadPdk("sky130");
const env = (project: Project) => ({ pdk, project });
const empty = (): Project => ({ format: "latchworks.project/0", name: "bs", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });

// The bootstrapped switch as the round built it (tracking while clk is high).
const SWITCH: PatchOp[] = [
  { op: "add_part", kind: "vdd", name: "VDD", props: { value: "vdd" }, connections: { p: "vdd" } },
  { op: "add_device", name: "Ms", device: "nmos", params: { w: 4, l: 0.15 }, connections: { d: "vin", g: "gate", s: "out", b: "0" } },
  { op: "add_device", name: "CH", device: "capacitor", value: "1p", connections: { p: "out", n: "0" } },
  { op: "add_device", name: "Cb", device: "capacitor", value: "300f", connections: { p: "cbp", n: "cbn" } },
  { op: "add_device", name: "M1", device: "pmos", params: { w: 2, l: 0.15 }, connections: { d: "cbp", g: "gate", s: "vdd", b: "cbp" } },
  { op: "add_device", name: "M2", device: "nmos", params: { w: 2, l: 0.15 }, connections: { d: "cbn", g: "clkb", s: "0", b: "0" } },
  { op: "add_device", name: "M3", device: "nmos", params: { w: 2, l: 0.15 }, connections: { d: "cbn", g: "gate", s: "vin", b: "0" } },
  { op: "add_device", name: "M4", device: "pmos", params: { w: 2, l: 0.15 }, connections: { d: "gate", g: "mgg", s: "cbp", b: "cbp" } },
  { op: "add_device", name: "M5", device: "nmos", params: { w: 1, l: 0.15 }, connections: { d: "mgg", g: "gate", s: "cbn", b: "0" } },
  { op: "add_device", name: "M6", device: "nmos", params: { w: 1, l: 0.15 }, connections: { d: "mgg", g: "clk", s: "cbn", b: "0" } },
  { op: "add_device", name: "M7", device: "pmos", params: { w: 1, l: 0.15 }, connections: { d: "mgg", g: "clk", s: "vdd", b: "vdd" } },
  { op: "add_device", name: "M8", device: "nmos", params: { w: 2, l: 0.15 }, connections: { d: "gx", g: "clkb", s: "0", b: "0" } },
  { op: "add_device", name: "M9", device: "nmos", params: { w: 2, l: 0.15 }, connections: { d: "gate", g: "vdd", s: "gx", b: "0" } },
  { op: "add_part", kind: "vsource", name: "VIN", props: { sine: { offset: 0.9, amplitude: 0.5, freq: 1.1e6 } }, connections: { p: "vin", n: "0" } },
  { op: "add_part", kind: "vsource", name: "VCLK", props: { pulse: { v1: 0, v2: 1.8, delay: 0, rise: 1e-9, fall: 1e-9, width: 4.8e-8, period: 1e-7 } }, connections: { p: "clk", n: "0" } },
  { op: "add_part", kind: "vsource", name: "VCLKB", props: { pulse: { v1: 1.8, v2: 0, delay: 0, rise: 1e-9, fall: 1e-9, width: 4.8e-8, period: 1e-7 } }, connections: { p: "clkb", n: "0" } },
  { op: "add_part", kind: "pin", name: "out", props: { dir: "out" }, connections: { p: "out" } },
];
const built = () => {
  const r = patchProject(empty(), "top", SWITCH, pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  return r.project;
};

test("a PMOS whose well is its own source or drain on an inner node (a boosted plate) is no check warning; a well on another net still is", () => {
  const project = built();
  const bulk = runChecks(project.cells[0], env(project)).filter((i) => i.id.startsWith("bulk-"));
  assert.deepEqual(bulk, [], JSON.stringify(bulk.map((i) => i.title)));
  const other = patchProject(project, "top", [{ op: "add_device", name: "MX", device: "pmos", params: { w: 1, l: 0.15 }, connections: { d: "mgg", g: "clk", s: "vdd", b: "cbn" } }], pdk);
  const warn = runChecks(other.project.cells[0], env(other.project)).find((i) => i.id.startsWith("bulk-"));
  assert.match(warn?.title ?? "", /The bulk of MX is on CBN, not on the supply/);
  // A well on ground is no well of its own, even with the drain there too.
  const grounded = patchProject(project, "top", [{ op: "add_device", name: "MG", device: "pmos", params: { w: 1, l: 0.15 }, connections: { d: "0", g: "vin", s: "mgg", b: "0" } }], pdk);
  const onGround = runChecks(grounded.project.cells[0], env(grounded.project)).find((i) => i.id.startsWith("bulk-"));
  assert.match(onGround?.title ?? "", /The bulk of MG is on ground, not on the supply/);
});

test("the lint takes a PMOS well on its own drain as on its own source", () => {
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: "bs",
    ground: "0",
    instances: [
      { id: "M1", device: "pfet_01v8", conn: { d: "cbp", g: "gate", s: "vdd", b: "cbp" }, params: { w: 2, l: 0.15 } },
      { id: "VDD", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 1.8 },
    ],
    analyses: [{ type: "op" }],
  };
  const f = runAnalogLint({ circuit, pdk }).findings.filter((x) => x.category === "bulk");
  assert.deepEqual(f.map((x) => [x.severity, x.rule]), [["info", "bulk-pmos-source"]]);
  assert.match(f[0].message, /tied to its own drain/);
  const grounded = { ...circuit, instances: [{ id: "M1", device: "pfet_01v8", conn: { d: "0", g: "gate", s: "out", b: "0" }, params: { w: 2, l: 0.15 } }, circuit.instances[1]] };
  const g = runAnalogLint({ circuit: grounded, pdk }).findings.filter((x) => x.category === "bulk");
  assert.deepEqual(g.map((x) => [x.severity, x.rule]), [["warning", "bulk-pmos"]]);
});

test("gate oxide to the bulk counts only while the channel is off: the inversion layer screens it", () => {
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: "bs",
    ground: "0",
    instances: [
      { id: "Ms", device: "nfet_01v8", conn: { d: "vin", g: "gate", s: "out", b: "0" }, params: { w: 4, l: 0.15 } },
      { id: "VDD", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 1.8 },
    ],
    analyses: [{ type: "tran", stop: 1e-8, step: 1e-10 }],
  };
  const n = 100;
  const time = Float64Array.from({ length: n }, (_, i) => i * 1e-10);
  const op = [{ path: "Ms", kind: "nmos" as const, values: [["vgs", 1.8], ["vth", 0.73], ["vds", 0], ["vdsat", 0.4], ["id", 1e-6]] as [string, number][] }];
  const vgb = (gate: number, channel: number, ops = op) => {
    const nets = { gate: new Float64Array(n).fill(gate), vin: new Float64Array(n).fill(channel), out: new Float64Array(n).fill(channel), vdd: new Float64Array(n).fill(1.8) };
    return runAnalogLint({ circuit, pdk, op: ops, transient: { time, nets } }).findings.find((f) => f.rule === "soa-tran-vgb");
  };
  // Boosted a supply above an input at 1.5 V: on, the oxide sees VGS = 1.8 V.
  assert.equal(vgb(3.3, 1.5), undefined);
  // Off (VGS 0.1 V) at the same height above the substrate: the oxide sees VGB.
  assert.equal(vgb(2.6, 2.5)?.severity, "error");
  // With no threshold to tell on from off, every instant counts.
  assert.equal(vgb(3.3, 1.5, [])?.severity, "error");
});

async function call(server: McpServer, name: string, args: Record<string, unknown>) {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage)) as { result: { content: { text?: string }[]; structuredContent?: any; isError?: boolean } };
  return { ...r.result, text: r.result.content.map((c) => c.text ?? "").join(" ") };
}

test("MCP: one item where a list is asked is that list; anything else is refused with the shape, nothing changed", async () => {
  const server = await createMcpServer({ project: built(), log: () => {} });
  const spec = { name: "boost", analysis: "tran", kind: "min", signal: "=v(gate)-v(vin)", min: 1.4 };
  const one = await call(server, "set_specs", { cell: "top", upsert: spec });
  assert.notEqual(one.isError, true, one.text);
  assert.deepEqual(one.structuredContent.specs.map((s: { name: string }) => s.name), ["boost"]);
  const typo = await call(server, "set_specs", { cell: "top", remove: "bost" });
  assert.equal(typo.isError, true);
  assert.match(typo.text, /No spec called "bost" on top: its specs are boost\. Nothing was changed\./);
  const gone = await call(server, "set_specs", { cell: "top", remove: "boost" });
  assert.deepEqual(gone.structuredContent.specs, []);
  // A map is not the list of {net, value} the schema gives: refused, not a crash.
  const ic = await call(server, "set_analyses", { cell: "top", ic: { out: 0.9 } });
  assert.equal(ic.isError, true);
  assert.match(ic.text, /ic = an object \(give a list of \{net, value\}\)/);
  assert.equal(server.store.read().cells[0].sim.ic, undefined);
  const ok = await call(server, "set_analyses", { cell: "top", ic: { net: "out", value: 0.9 } });
  assert.deepEqual(ok.structuredContent.sim.ic, [{ net: "out", value: 0.9 }]);
  // A list of names given an object was dropped and the tool went on as if none were given.
  const fill = await call(server, "add_fill", { cell: "top", layers: { x: 1 } });
  assert.equal(fill.isError, true);
  assert.match(fill.text, /layers = an object \(give a list of strings\)/);
  const flag = await call(server, "add_fill", { cell: "top", layers: true });
  assert.match(flag.text, /layers = a boolean \(give a list of strings\)/);
  // A lone number is a list of one; a box or band is never made from one number, nor read as another length.
  const temps = await call(server, "set_specs", { cell: "top", matrix: { temperatures: 27 } });
  assert.deepEqual(temps.structuredContent.matrix.temperatures, [27], temps.text);
  const band = await call(server, "analyze_sensitivity_and_noise", { cell: "top", noise: { output: "out", input: "VIN", band: { f1: 10, f2: 1e6 } } });
  assert.match(band.text, /noise\.band = an object \(give a list of numbers\)/);
  const crop = await call(server, "render_view_svg", { cell: "top", view: "layout", viewportUm: [0, 0, 10] });
  assert.match(crop.text, /viewportUm = 3 items \(give 4\)/);
  // One row or pair given flat is that one row or pair, not one row per name.
  const rows = TOOL_SCHEMAS.generate_and_verify_layout.inputSchema.properties as Record<string, Record<string, unknown>>;
  assert.deepEqual(wrapLoneItems(rows.blockRows, ["X1", "X2"]), [["X1", "X2"]]);
  assert.deepEqual(wrapLoneItems(rows.blockRows, [["X1"], ["X2"]]), [["X1"], ["X2"]]);
  // A box the layout tools read as {x1, y1, x2, y2} passes as one.
  const patch = TOOL_SCHEMAS.patch_layout.inputSchema;
  assert.deepEqual(badShapeArgs(patch, { cell: "top", ops: [{ op: "add_rect", layer: "MET1", bboxUm: { x1: 0, y1: 0, x2: 1, y2: 1 } }] }), []);
  const kind = await call(server, "get_pdk_devices", { kind: "mos" });
  assert.match(kind.text, /SKY130 has no device of kind "mos": give one of .*nmos.*pmos.*, or leave kind out/);
});

test("a supply symbol or pin wired to the net it names gets no second tag", () => {
  const cell = built().cells[0];
  const stub = (kind: string, name: string) => {
    const p = cell.parts.find((x) => x.kind === kind && x.name === name)!;
    return cell.wires.some((w) => (w.x1 === p.x && w.y1 === p.y) || (w.x2 === p.x && w.y2 === p.y));
  };
  assert.equal(stub("vdd", "VDD"), false, "no stub and second supply symbol from the supply symbol");
  assert.equal(stub("pin", "out"), false, "no stub and label from the pin called out");
  // The default supply by another of its names.
  const alias = patchProject(empty(), "top", [{ op: "add_part", kind: "vdd", name: "VA", connections: { p: "avdd" } }], pdk);
  assert.equal(alias.ok, true, alias.errors.join("; "));
  assert.deepEqual(alias.project.cells[0].wires, [], "no stub and second symbol for avdd");
});

test("names and sizes in the SVG an agent sees stay clear of the bulk pins' net tags, as on the canvas", () => {
  const project = built();
  const cell = project.cells[0];
  const measure = (text: string, small: boolean) => text.length * (small ? 9 : 10) * 0.56;
  const { items, others } = labelInputs(cell.parts, env(project), (p) => partBox(p, env(project)), measure);
  const places = placeLabels(items, others, cell.wires, measure);
  for (const it of items) {
    const at = places.get(it.part)!;
    const hit = others.find((o) => overlap(at.box, o));
    assert.equal(hit, undefined, `${it.part.name} at ${JSON.stringify(at.box)} covers ${JSON.stringify(hit)}`);
  }
  const svg = renderSchematicSvg(cell, env(project));
  for (const name of ["Ms", "M1", "M4", "CH"]) assert.match(svg, new RegExp(`>${name}</text>`));
});

test("a spec on a sum or difference of node voltages is in volts; of currents in amperes", () => {
  assert.equal(expressionSignalUnit("=v(gate)-v(vin)"), "V");
  assert.equal(expressionSignalUnit("= -v(x1.d[0])+v(b)"), "V");
  assert.equal(expressionSignalUnit("=i(VL)-i(vdd)"), "A");
  for (const s of ["=v(a)/v(b)", "=1000*v(a)", "=v(a)-i(b)"]) assert.equal(expressionSignalUnit(s), "", s);
  // Scaled by a plain factor (a mean, a half) it is still a voltage.
  assert.equal(expressionSignalUnit("=2*v(a)"), "V");
  assert.equal(unitOf({ id: "m", name: "boost", analysis: "tran", kind: "min", signal: "=v(gate)-v(vin)" }), "V");
  assert.equal(unitOf({ id: "m", name: "boost", analysis: "tran", kind: "min", signal: "=v(gate)-v(vin)", unit: "mV" }), "mV", "a unit given is kept");
});

test("sensitivity: a step its bound holds at the nominal value is the nominal run, not run again", async () => {
  let runs = 0;
  const r = await runSensitivity([{ name: "l", nominal: 0.15, min: 0.15 }, { name: "w", nominal: 2 }], (v) => {
    runs++;
    return { y: v.l * 10 + v.w };
  });
  assert.equal(runs, 4, "the nominal, l's high step and w's two");
  assert.equal(r.evaluations, 4);
  const l = r.entries.y.find((e) => e.param === "l")!;
  assert.equal(l.lowMetric, l.nominalMetric);
  assert.ok(Math.abs(l.normalizedSensitivity! - 1.5 / 3.5) < 1e-9, String(l.normalizedSensitivity));
});

test("an optimizer pressed against a bound says it settled short of its budget, not that it used it up", async () => {
  const { optimizeCircuit } = await import("../core/optimizer.ts");
  let sims = 0;
  const r = await optimizeCircuit([{ name: "w", min: 1, max: 12, initial: 4 }], [], { kind: "max-value", targetMetric: "y" }, (v) => {
    sims++;
    return { y: -1 / v.w };
  }, { maxEvals: 12, seed: 1 });
  assert.equal(r.best.values.w, 12);
  assert.equal(r.evaluations, sims);
  assert.ok(sims < 12 && !r.converged, `${sims} simulations, converged ${r.converged}`);
  assert.match(r.message, new RegExp(`^Settled after ${sims} simulations of 12 allowed: its last steps came back to points already simulated\\.`));
});

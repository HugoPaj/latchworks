// Fixes from taking a SKY130 bandgap reference (a PNP core, a four-output PMOS mirror, an LVT
// input pair, a Miller MIM capacitor and a 110 kΩ poly resistor) through MCP, layout, the foundry
// decks, Magic's extraction, Caravel's analog harness and the tapeout bundle: testbenches edited by
// name, supplies named as drawn, device swaps, a package resistor split into segments, modgens of
// any drain count and whole width ratios, alike diffusion islands written with their LDE, long
// resistors stood upright, the MIM capacitor's clearance, Magic's capacitance-only fallback and the
// harness frame's pin directions in the LEF.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { passiveDensity } from "../core/device-offer.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Project } from "../core/model/types.ts";
import { addRectangle } from "../core/layout-edit.ts";
import { checkLayoutConstraints, diffLayoutAgainstSource, extractLayout, generateLayoutFromCell, runDrc, runLvs, type LayoutConstraint } from "../core/layout.ts";
import { extractParasiticSubckt } from "../core/pex.ts";
import { evalWaveExpr } from "../core/wavemath.ts";
import { buildMagicPexJob, MAGIC_PEX_CAP_OUT, MAGIC_PEX_OUT, readMagicPexRun, readSignoffRun } from "../core/signoff.ts";
import { placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { buildTapeoutBundle } from "../core/tapeout.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage } from "../tools/mcp-server.ts";

const pdk = loadPdk("sky130");
const empty = (): Project => ({ format: "latchworks.project/0", name: "df", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });

function cellOf(name: string, ops: PatchOp[]) {
  const r = patchProject(empty(), name, ops, pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const cell = r.project.cells.find((c) => c.name === name)!;
  return { r, project: r.project, cell, circuit: toCircuit(cell, { pdk, project: r.project }).circuit };
}

const BANDGAP: PatchOp[] = [
  { op: "add_device", name: "Q1", device: "pnp_05v5_W3p40L3p40", params: { m: 1 }, connections: { e: "va", b: "0", c: "0" } },
  { op: "add_device", name: "Q2", device: "pnp_05v5_W3p40L3p40", params: { m: 8 }, connections: { e: "vq2", b: "0", c: "0" } },
  { op: "add_device", name: "Q3", device: "pnp_05v5_W3p40L3p40", params: { m: 1 }, connections: { e: "vq3", b: "0", c: "0" } },
  { op: "add_device", name: "R1", device: "res_high_po", value: "11k", connections: { p: "vb", n: "vq2", b: "0" } },
  { op: "add_device", name: "R2", device: "res_high_po", value: "110k", connections: { p: "vref", n: "vq3", b: "0" } },
  { op: "add_device", name: "M1", device: "pfet_01v8", params: { w: 4, l: 2 }, connections: { d: "va", g: "pg", s: "vdd", b: "vdd" } },
  { op: "add_device", name: "M2", device: "pfet_01v8", params: { w: 4, l: 2 }, connections: { d: "vb", g: "pg", s: "vdd", b: "vdd" } },
  { op: "add_device", name: "M3", device: "pfet_01v8", params: { w: 4, l: 2 }, connections: { d: "vref", g: "pg", s: "vdd", b: "vdd" } },
  { op: "add_device", name: "MT", device: "pfet_01v8", params: { w: 8, l: 2 }, connections: { d: "tail", g: "pg", s: "vdd", b: "vdd" } },
  { op: "add_device", name: "MA", device: "pfet_01v8_lvt", params: { w: 20, l: 2 }, connections: { d: "nd", g: "vb", s: "tail", b: "vdd" } },
  { op: "add_device", name: "MB", device: "pfet_01v8_lvt", params: { w: 20, l: 2 }, connections: { d: "pg", g: "va", s: "tail", b: "vdd" } },
  { op: "add_device", name: "MC", device: "nfet_01v8", params: { w: 8, l: 4 }, connections: { d: "nd", g: "nd", s: "0", b: "0" } },
  { op: "add_device", name: "MD", device: "nfet_01v8", params: { w: 8, l: 4 }, connections: { d: "pg", g: "nd", s: "0", b: "0" } },
  { op: "add_device", name: "CC", device: "cap_mim_m3_1", value: "2p", connections: { p: "vdd", n: "pg" } },
  { op: "add_part", kind: "pin", name: "vref", props: { dir: "out" } },
];

const CONSTRAINTS = [
  { id: "PMIR", kind: "matched-group", devices: ["M1", "M2", "M3", "MT"], pattern: "interdigitated", dummies: true },
  { id: "PAIR", kind: "matched-group", devices: ["MA", "MB"], pattern: "common-centroid-1d", dummies: true },
  { id: "LOAD", kind: "matched-group", devices: ["MC", "MD"], pattern: "interdigitated", dummies: true },
] as LayoutConstraint[];

test("realize sizes a package resistor again: split into segments in series under sizing.maxL, on the same nets", () => {
  const { r, cell } = cellOf("bgr", [...BANDGAP, { op: "realize", name: "R2", sizing: { maxL: 60 } } as PatchOp]);
  const segs = cell.parts.filter((p) => p.kind === "device" && /^R2(_\d+)?$/.test(p.name ?? ""));
  assert.ok(segs.length > 1, "split into several segments");
  for (const s of segs) assert.ok(Number(s.params!.l) <= 60, `${s.name} at most 60 µm long`);
  assert.match(r.applied.join("\n"), /realized R2 \(res_high_po 110 kΩ\) as R2, R2_2.* in series: 110 kΩ/);
  // Asked to resize past one device's reach, set_params says how to split it.
  const long = patchProject(r.project, "bgr", [{ op: "set_params", name: "R1", params: { value: "2Meg" } }], pdk);
  assert.equal(long.ok, false);
  assert.match(long.errors.join("\n"), /Use realize \{name: "R1", value: "2Meg"\} to split it into segments/);
  // "2M" is SPICE's 2 milli: refused as out of reach (it used to size to the shortest resistor), saying so.
  const milli = patchProject(r.project, "bgr", [{ op: "set_params", name: "R1", params: { value: "2M" } }], pdk);
  assert.equal(milli.ok, false);
  assert.match(milli.errors.join("\n"), /cannot reach 2 mΩ at w 1\.41 µm with m 1: the closest is .*Give a wider w or a larger m.*"2M" is 2 mΩ: M and m mean milli, as in SPICE\. Write "2Meg" for mega\./);
  // realize holds w and m from the part: the refusal says how to change them.
  const held = patchProject(r.project, "bgr", [{ op: "realize", name: "R1", value: "1" } as PatchOp], pdk);
  assert.equal(held.ok, false);
  assert.match(held.errors.join("\n"), /cannot reach 1 Ω.*Give a wider w.*\(w and m kept from R1: give sizing \{w: …, m: …\} to change them\.\)/);
});

test("set_params swaps a device for one of the same kind and pins, and refuses another kind", () => {
  const { project } = cellOf("bgr", BANDGAP);
  const lvt = patchProject(project, "bgr", [{ op: "set_params", name: "M1", params: { device: "pfet_01v8_lvt" } }], pdk);
  assert.equal(lvt.ok, true, lvt.errors.join("; "));
  const m1 = lvt.project.cells[0].parts.find((p) => p.name === "M1")!;
  assert.equal(m1.device, "pfet_01v8_lvt");
  assert.equal(m1.params!.w, 4, "the sizes are kept");
  const res = patchProject(project, "bgr", [{ op: "set_params", name: "M1", params: { device: "res_high_po" } }], pdk);
  assert.equal(res.ok, false);
  assert.match(res.errors.join("\n"), /M1 is a .*; res_high_po is a resistor\. Swap to a .* with the same pins, or remove M1/);
  // A PMOS for an NMOS is another kind too.
  const nmos = patchProject(project, "bgr", [{ op: "set_params", name: "M1", params: { device: "nfet_01v8" } }], pdk);
  assert.equal(nmos.ok, false);
  assert.match(nmos.errors.join("\n"), /M1 is a pmos \(pfet_01v8\); nfet_01v8 is a nmos\. Swap to a pmos/);
});

test("the bandgap's layout: a four-output mirror modgen, a 1:2 whole ratio, alike islands with equal LDE, upright resistors, DRC- and LVS-clean", () => {
  const { circuit } = cellOf("bgr", [...BANDGAP, { op: "realize", name: "R2", sizing: { maxL: 60 } } as PatchOp]);
  const layout = generateLayoutFromCell(circuit, { pdk }, { layoutConstraints: CONSTRAINTS });
  assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
  const lvs = runLvs(circuit, layout, { pdk });
  assert.equal(lvs.verdict, "clean", lvs.summary);
  const ex = extractLayout(layout, { pdk });
  const fingers = (id: string) => ex.devices.find((d) => d.id === id)!.fingers;
  // MT (w 8) beside three w 4 mirrors: drawn as twice the fingers of the same width.
  assert.equal(fingers("MT"), 2 * fingers("M1"));
  // The pair's fingers in islands of two alike fingers: written as copies with the same SA and SB.
  const pex = extractParasiticSubckt(circuit, layout, { pdk }).spice;
  const line = (n: string) => pex.split("\n").find((l) => new RegExp(`^X${n} `).test(l))!;
  const param = (l: string, k: string) => new RegExp(`\\b${k}=([\\d.e+-]+)`).exec(l)?.[1];
  for (const k of ["W", "nf", "m", "sa", "sb"]) assert.equal(param(line("MA"), k), param(line("MB"), k), `MA and MB ${k}`);
  assert.equal(Number(param(line("MA"), "m")) * Number(param(line("MA"), "W")), 20, "W per copy times copies is the device's W");
  // Long poly resistors stand upright, so they do not stretch the row.
  const body = layout.shapes.filter((s) => s.layer === "POLY" && s.device === "R2").sort((a, b) => b.y2 - b.y1 - (a.y2 - a.y1))[0];
  assert.ok(body.y2 - body.y1 > 20 * (body.x2 - body.x1), "R2's body runs up and down");
  assert.ok(layout.bbox.x2 - layout.bbox.x1 < 400_000, `the row stays narrow: ${(layout.bbox.x2 - layout.bbox.x1) / 1000} µm`);
  // More fingers of the same total W is how the modgen draws them, not a schematic change.
  const eco = diffLayoutAgainstSource(circuit, layout, { pdk });
  assert.equal(eco.inSync, true, eco.summary);
});

test("modgens the fingers cannot be halved for: drawn as they are, and a 2D whole ratio says what it needs", () => {
  // Two minimum-width single fingers, interdigitated: still one modgen with its dummies.
  const { circuit } = cellOf("pair", [
    { op: "add_device", name: "MA", device: "nfet_01v8", params: { w: 0.42, l: 1 }, connections: { d: "a", g: "g", s: "0", b: "0" } },
    { op: "add_device", name: "MB", device: "nfet_01v8", params: { w: 0.42, l: 1 }, connections: { d: "b", g: "g", s: "0", b: "0" } },
    { op: "add_part", kind: "vsource", name: "VG", props: { dc: 0.9 }, connections: { p: "g", n: "0" } },
    { op: "add_part", kind: "pin", name: "a", props: { dir: "out" } },
    { op: "add_part", kind: "pin", name: "b", props: { dir: "out" } },
  ]);
  const group = [{ id: "G", kind: "matched-group", devices: ["MA", "MB"], pattern: "interdigitated", dummies: true }] as LayoutConstraint[];
  const layout = generateLayoutFromCell(circuit, { pdk }, { layoutConstraints: group });
  assert.deepEqual(runDrc(layout).map((v) => v.message), []);
  assert.equal(runLvs(circuit, layout, { pdk }).verdict, "clean");
  assert.ok(layout.devices.find((d) => d.id === "MA")!.modgen, "one modgen");
  assert.match(checkLayoutConstraints(layout, group).map((f) => f.fix).join("\n"), /One finger each cannot interleave.*give each device two or more fingers \(nf\)/);
  // 1:2 by width in a 2D array: as fingers of the narrow width the counts are 1:2, not both even.
  const { circuit: r12 } = cellOf("r12", [
    { op: "add_device", name: "MA", device: "nfet_01v8", params: { w: 2, l: 1 }, connections: { d: "a", g: "g", s: "0", b: "0" } },
    { op: "add_device", name: "MB", device: "nfet_01v8", params: { w: 4, l: 1 }, connections: { d: "b", g: "g", s: "0", b: "0" } },
    { op: "add_part", kind: "vsource", name: "VG", props: { dc: 0.9 }, connections: { p: "g", n: "0" } },
    { op: "add_part", kind: "pin", name: "a", props: { dir: "out" } },
    { op: "add_part", kind: "pin", name: "b", props: { dir: "out" } },
  ]);
  const cc2 = [{ id: "G", kind: "matched-group", devices: ["MA", "MB"], pattern: "common-centroid-2d" }] as LayoutConstraint[];
  const L2 = generateLayoutFromCell(r12, { pdk }, { layoutConstraints: cc2 });
  const text = checkLayoutConstraints(L2, cc2).map((f) => `${f.message} ${f.fix}`).join("\n");
  assert.match(text, /counts \(1:2\) are not all even, as a 2D array needs: double each device's nf/);
});

test("the MIM capacitor keeps its clearance to unrelated metal under it, but not to its own plate and vias", () => {
  const { circuit } = cellOf("cap", [
    { op: "add_device", name: "CC", device: "cap_mim_m3_1", value: "2p", connections: { p: "a", n: "b" } },
    { op: "add_part", kind: "pin", name: "a", props: { dir: "inout" } },
    { op: "add_part", kind: "pin", name: "b", props: { dir: "inout" } },
  ]);
  const layout = generateLayoutFromCell(circuit, { pdk });
  assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), [], "generated clean");
  const mim = layout.shapes.find((s) => s.layer === "MIM")!;
  const plate = layout.shapes.filter((s) => s.layer === "MET4" && s.role === "plate").reduce((x, s) => Math.max(x, s.x2), -Infinity);
  // Unrelated metal 3 between the plate's spacing and the capacitor's clearance.
  const x1 = Math.max(plate + 600, mim.x2 + 800);
  const near = addRectangle(layout, "MET4", { x1, y1: mim.y1, x2: x1 + 1000, y2: mim.y1 + 3000 }, { net: "other" }).layout;
  const found = runDrc(near).filter((v) => v.rule === "layer-spacing");
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.match(found[0].message, /MIM/);
});

test("Magic's extraction runs capacitance first and falls back to it when the resistance pass crashes", () => {
  const p: Project = { ...empty(), cells: [inverterCell(pdk)] };
  const circuit = toCircuit(p.cells[0], { pdk, project: p }).circuit;
  const layout = generateLayoutFromCell(circuit, { pdk });
  const job = buildMagicPexJob({ pdk, layout });
  assert.deepEqual(job.steps.map((s) => s.tool), ["magic", "magic"]);
  assert.deepEqual(job.outputs, [MAGIC_PEX_OUT, MAGIC_PEX_CAP_OUT]);
  assert.match(job.files.find((f) => f.name === "pex-c.tcl")!.text!, new RegExp(`ext2spice -o ${MAGIC_PEX_CAP_OUT.replace(".", "\\.")}`));
  const top = layout.name;
  const net = `.subckt ${top} in out vdd vss\nX0 out in vdd vdd sky130_fd_pr__pfet_01v8 w=2 l=0.15\nX1 out in vss vss sky130_fd_pr__nfet_01v8 w=1 l=0.15\nC0 in out 0.21f\nC1 out vss 0.5f\n.ends\n`;
  const ok = { tool: "magic", code: 0, stdout: "", stderr: "" };
  const crash = { tool: "magic", code: null, stdout: "", stderr: "Segmentation fault" };
  const run = { steps: [ok, crash], outputs: { [MAGIC_PEX_CAP_OUT]: net } };
  const read = readMagicPexRun(job, run, pdk, top);
  assert.equal(read.report.status, "ran");
  assert.ok(read.pex, "the capacitance netlist is adopted");
  assert.match(read.report.summary, /no wire resistance/);
  assert.match(read.report.note!, /resistance extraction crashed.*built-in extraction/);
  // The step itself reads as a crash of the tool, not a finding.
  assert.match(readSignoffRun(job, run).fix!, /crashed on this layout \(a fault in the tool, not a finding\)/);
  // Cancelled or timed out: nothing adopted.
  assert.equal(readMagicPexRun(job, { ...run, cancelled: true }, pdk, top).pex, null);
  assert.equal(readMagicPexRun(job, { steps: [ok, { ...crash, timedOutMin: 5 }], outputs: run.outputs }, pdk, top).pex, null);
});

test("a core in Caravel's analog area: the tapeout LEF gives the frame's pin directions and supplies", () => {
  const p: Project = { ...empty(), cells: [inverterCell(pdk)] };
  const circuit = toCircuit(p.cells[0], { pdk, project: p }).circuit;
  const core = generateLayoutFromCell(circuit, { pdk });
  const s = suggestHarnessConnections(core, pdk, "caravel-analog");
  const L = placeInHarness(core, pdk, { harness: "caravel-analog", ...s }).layout;
  const bundle = buildTapeoutBundle({ layout: L, pdk, shuttle: "caravel", circuit, project: "t" });
  const key = Object.keys(bundle.files).find((k) => k.endsWith(".lef"))!;
  const lef = new TextDecoder().decode(bundle.files[key] as Uint8Array);
  const pin = (name: string) => new RegExp(`PIN ${name.replace(/[[\]]/g, "\\$&")}\\n\\s+DIRECTION (\\S+) ;(?:\\n\\s+USE (\\S+) ;)?`).exec(lef)?.slice(1, 3);
  assert.deepEqual(pin("gpio_analog[0]"), ["INOUT", "SIGNAL"], "the analog pins are inout, as the template has them");
  assert.deepEqual(pin("io_in[0]"), ["INPUT", "SIGNAL"]);
  assert.deepEqual(pin("io_out[0]"), ["OUTPUT", "SIGNAL"]);
  assert.deepEqual(pin("vccd1"), ["INOUT", "POWER"]);
  assert.deepEqual(pin("vssd1"), ["INOUT", "GROUND"]);
});

test("MCP: analyses and specs on a named testbench, sources named as drawn, the working testbench kept", async () => {
  const { project } = cellOf("bgr", [...BANDGAP, { op: "add_part", kind: "vsource", name: "VIN", props: { dc: 0.9 }, connections: { p: "x", n: "0" } }]);
  const server = await createMcpServer({ project, appLink: false, log: () => {} } as never);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage)) as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: any } };
    return r.result;
  };
  const dc = await call("set_analyses", { cell: "bgr", dc: { source: "vdd", start: 0, stop: 1.8, step: 0.05 } });
  assert.ok(!dc.isError, dc.content[0].text);
  assert.equal(dc.structuredContent.sim.dc.source, "supply_core", "the supply by its net");
  const tb = await call("set_analyses", { cell: "bgr", testbench: "startup", tran: { stop: 1e-5, step: 1e-8 } });
  assert.ok(!tb.isError, tb.content[0].text);
  assert.equal(tb.structuredContent.testbench, "startup");
  assert.equal(tb.structuredContent.testbenches.length, 2);
  const spec = await call("set_specs", { cell: "bgr", testbench: "startup", upsert: [{ name: "vfinal", analysis: "tran", kind: "value", at: 1e-5, signal: "vref" }] });
  assert.ok(!spec.isError, spec.content[0].text);
  // Without a name: still the testbench that was being worked on before, with its own specs.
  const back = await call("set_specs", { cell: "bgr", upsert: [] });
  assert.notEqual(back.structuredContent.testbench, "startup");
  assert.deepEqual(back.structuredContent.specs, []);
  const missing = await call("run_sim", { cell: "bgr", testbench: "nope" });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /No testbench "nope" on bgr\. Available: .*startup/);
});

test("messages: an unknown wave function lists the ones there are, and a negative dw reads as a plus", () => {
  assert.throws(() => evalWaveExpr("settle(v(a))", [0, 1], () => ({ re: [0, 1] }) as never), /Unknown function "settle"\. Functions: .*deriv/);
  for (const d of pdk.devices.filter((x) => x.kind === "resistor")) {
    const text = passiveDensity(pdk, d.id)?.text ?? "";
    assert.doesNotMatch(text, /− -/, `${d.id}: ${text}`);
  }
});

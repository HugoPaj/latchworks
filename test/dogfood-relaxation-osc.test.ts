// Fixes from taking a Schmitt-trigger RC relaxation oscillator on SKY130 through MCP, the
// checks, the lint, layout, post-layout simulation and Magic's extraction: a Schmitt trigger's
// feedback pair read as a differential pair, a power pin named like the supply leaving a cell
// unpowered without a word, frequency and duty measured on a flat trace, no way to kick an
// oscillator from MCP, switching devices flagged as out of saturation, `.ic` lost after layout,
// a MIM capacitor's own plates counted again as wiring, and Magic's resistance pass leaving every
// substrate terminal on a node called "error".

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { detectAnalogMotifs } from "../core/agent-motifs.ts";
import { runAnalogLint } from "../core/analog-lint.ts";
import { extractLayout, generateLayoutFromCell } from "../core/layout.ts";
import { unmatchedMotifs } from "../core/layout-digest.ts";
import { delays, stats, swings } from "../core/measure.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { runChecks, undrivenInputsNote } from "../core/model/checks.ts";
import type { Project } from "../core/model/types.ts";
import type { Circuit } from "../core/netlist.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { backAnnotate, backAnnotatePorts, extractParasiticSubckt } from "../core/pex.ts";
import { computeFastNetParasitics, couplingKey } from "../core/pex-budget.ts";
import { overlapCapacitance, edgeFringe, disjointPieces } from "../core/pex-overlap.ts";
import { withLostTerminals } from "../core/signoff-pex.ts";
import { slewRate, settlingTime, overshoot } from "../core/specmath.ts";
import { contextOf, measureAll } from "../app/src/model/specs.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";

const pdk = loadPdk("sky130");
const empty = (): Project => ({ format: "latchworks.project/0", name: "osc", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });

/** The Schmitt trigger (MP1–MP3, MN1–MN3), its buffer and the RC from its output back to its input. */
const OSC: PatchOp[] = [
  { op: "add_device", name: "MP1", device: "pfet_01v8_lvt", params: { w: 1, l: 2 }, connections: { d: "p1", g: "in", s: "vdd", b: "vdd" } },
  { op: "add_device", name: "MP2", device: "pfet_01v8_lvt", params: { w: 3, l: 0.35 }, connections: { d: "y", g: "in", s: "p1", b: "vdd" } },
  { op: "add_device", name: "MP3", device: "pfet_01v8_lvt", params: { w: 3, l: 0.35 }, connections: { d: "0", g: "y", s: "p1", b: "vdd" } },
  { op: "add_device", name: "MN1", device: "nfet_01v8_lvt", params: { w: 0.5, l: 2 }, connections: { d: "n1", g: "in", s: "0", b: "0" } },
  { op: "add_device", name: "MN2", device: "nfet_01v8_lvt", params: { w: 1, l: 0.15 }, connections: { d: "y", g: "in", s: "n1", b: "0" } },
  { op: "add_device", name: "MN3", device: "nfet_01v8_lvt", params: { w: 1, l: 0.15 }, connections: { d: "vdd", g: "y", s: "n1", b: "0" } },
  { op: "add_device", name: "MP4", device: "pfet_01v8", params: { w: 2, l: 0.15 }, connections: { d: "out", g: "y", s: "vdd", b: "vdd" } },
  { op: "add_device", name: "MN4", device: "nfet_01v8", params: { w: 1, l: 0.15 }, connections: { d: "out", g: "y", s: "0", b: "0" } },
  { op: "add_device", name: "R1", device: "res_xhigh_po", value: "200k", connections: { p: "y", n: "in", b: "0" } },
  { op: "add_device", name: "C1", device: "cap_mim_m3_1", value: "1p", connections: { p: "in", n: "0" } },
  { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
];

function osc(extra: PatchOp[] = []): { project: Project; circuit: Circuit } {
  const r = patchProject(empty(), "top", [...OSC, ...extra], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  return { project: r.project, circuit: toCircuit(r.cell, { pdk, project: r.project }).circuit };
}

let nextId = 1;
async function callTool(server: McpServer, name: string, args: Record<string, unknown>) {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } })) as JsonRpcMessage & { result?: any };
  assert.ok(r.result, JSON.stringify(r.error));
  return r.result as { content: { type: string; text?: string }[]; structuredContent?: any; isError?: boolean };
}
const text = (r: { content: { text?: string }[] }) => r.content.map((c) => c.text ?? "").join("\n");

test("a Schmitt trigger's feedback pair is not a differential pair; a latch's cross-coupled pair is matched", () => {
  const { circuit } = osc();
  const devices = circuit.instances.flatMap((i) => ("device" in i && /fet/.test(i.device) ? [{ name: i.id, kind: /pfet/.test(i.device) ? "pmos" : "nmos", pins: { d: i.conn.d, g: i.conn.g, s: i.conn.s, b: i.conn.b } }] : []));
  const pairs = detectAnalogMotifs(devices, { ground: ["0"], supplies: ["vdd"] }).filter((m) => m.type === "diff_pair");
  assert.deepEqual(pairs.filter((m) => m.devices.some((d) => ["MP3", "MN3"].includes(d))), [], JSON.stringify(pairs));
  // A latch: two NMOS each driving the other's gate, on a shared tail.
  const latch = patchProject(empty(), "latch", [
    { op: "add_device", name: "M1", device: "nfet_01v8", params: { w: 1, l: 0.15 }, connections: { d: "a", g: "b", s: "t", b: "0" } },
    { op: "add_device", name: "M2", device: "nfet_01v8", params: { w: 1, l: 0.15 }, connections: { d: "b", g: "a", s: "t", b: "0" } },
    { op: "add_device", name: "M3", device: "nfet_01v8", params: { w: 1, l: 0.15 }, connections: { d: "t", g: "clk", s: "0", b: "0" } },
  ], pdk, { allowErrors: true });
  assert.equal(latch.ok, true, latch.errors.join("; "));
  const lc = toCircuit(latch.cell, { pdk, project: latch.project }).circuit;
  const suggested = unmatchedMotifs(lc, pdk, []);
  assert.ok(suggested.some((s) => s.what === "The cross-coupled pair" && s.devices.includes("M1") && s.devices.includes("M2")), JSON.stringify(suggested));
});

test("a power pin named like the supply, with no source, is a warning that says how to simulate the cell alone", () => {
  const { project } = osc([{ op: "add_part", kind: "pin", name: "vdd", props: { dir: "power" } }]);
  const cell = project.cells[0];
  const issues = runChecks(cell, { pdk, project });
  const w = issues.find((i) => i.id === "undriven-vdd");
  assert.ok(w && w.severity === "warning", JSON.stringify(issues.map((i) => i.id)));
  assert.match(w!.fix ?? "", /voltage source|delete the power pin/);
  assert.match(undrivenInputsNote(cell, { pdk, project }) ?? "", /vdd/i);
  // Without the pin the supply symbols drive it: nothing to say.
  const plain = osc().project;
  assert.equal(runChecks(plain.cells[0], { pdk, project: plain }).find((i) => i.id === "undriven-vdd"), undefined);
});

test("a flat trace has no frequency, duty, delay, slew, settling or overshoot, and says it stays put", () => {
  const t = Float64Array.from({ length: 1000 }, (_, i) => i * 1e-9);
  const flat = Float64Array.from(t, (_, i) => 0.9 + 1e-9 * Math.sin(i));
  assert.equal(swings(0.9, 0.9 + 1e-9), false);
  assert.equal(swings(0, 1.8), true);
  const st = stats(t, flat);
  assert.ok(st && st.period === null && st.duty === null && st.rise === null, JSON.stringify(st));
  assert.deepEqual(delays(t, flat, flat), []);
  assert.equal(slewRate(t, flat), null);
  assert.equal(settlingTime(t, flat, 0.01), null);
  assert.equal(overshoot(t, flat), null);
  const plots = [{ name: "Transient", type: "tran", vars: [{ name: "time", type: "time" }, { name: "v(out)", type: "voltage" }], data: [t, flat] }];
  const got = measureAll([{ id: "f", name: "Frequency", analysis: "tran", kind: "freq", signal: "out" }], contextOf(plots as never, { tran: true, stop: 1e-6, step: 1e-9 } as never, {}));
  assert.equal(got.f.value, null);
  assert.match(got.f.why ?? "", /stays at .* kick/);
});

test("set_analyses sets and clears .ic and .nodeset, and refuses a net the cell does not have", async () => {
  const server = await createMcpServer({ project: osc().project, log: () => {} });
  const ok = await callTool(server, "set_analyses", { cell: "top", tran: { stop: 1e-6, step: 1e-9 }, ic: [{ net: "in", value: 0 }], nodeset: [{ net: "y", value: 1.8 }] });
  assert.ok(!ok.isError, text(ok));
  assert.deepEqual(ok.structuredContent.sim.ic, [{ net: "in", value: 0 }]);
  assert.deepEqual(ok.structuredContent.sim.nodeset, [{ net: "y", value: 1.8 }]);
  const bad = await callTool(server, "set_analyses", { cell: "top", ic: [{ net: "nowhere", value: 0 }] });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /ic\[0\]: no net called "nowhere"/);
  const cleared = await callTool(server, "set_analyses", { cell: "top", ic: [] });
  assert.ok(!cleared.isError, text(cleared));
  assert.ok(!cleared.structuredContent.sim.ic?.length, JSON.stringify(cleared.structuredContent.sim));
  assert.deepEqual(cleared.structuredContent.sim.nodeset, [{ net: "y", value: 1.8 }], "a list left out is kept");
  // null for the list, or for an item of it, is refused with what to give (it once threw a TypeError).
  for (const ic of [null, [null]]) {
    const r = await callTool(server, "set_analyses", { cell: "top", ic });
    assert.equal(r.isError, true, JSON.stringify(ic));
    assert.doesNotMatch(text(r), /TypeError|internal error/, text(r));
  }
});

test("unknown arguments are listed once with the known ones, and set_params swaps a device given beside its params", async () => {
  const server = await createMcpServer({ project: osc().project, log: () => {} });
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: "set_analyses", arguments: { cell: "top", foo: 1, barbaz: 2 } } })) as JsonRpcMessage & { error?: { message: string } };
  const msg = r.error?.message ?? JSON.stringify(r);
  assert.match(msg, /the arguments/);
  assert.equal(msg.match(/known:/g)?.length, 1, msg);
  const swap = patchProject(osc().project, "top", [{ op: "set_params", name: "MN4", device: "nfet_01v8_lvt", params: { w: 2 } }], pdk);
  assert.equal(swap.ok, true, swap.errors.join("; "));
  const mn4 = swap.cell.parts.find((p) => p.name === "MN4") as { device?: string; params?: Record<string, unknown> };
  assert.equal(mn4.device, "nfet_01v8_lvt");
  assert.equal(mn4.params?.w, 2);
});

test("a switching transistor is not flagged out of saturation; a driven circuit's biased one still is", () => {
  const nmos = "nfet_01v8";
  const base = (sources: Circuit["instances"]): Circuit => ({
    format: "latchworks.circuit/0",
    name: "sw",
    ground: "0",
    instances: [
      { id: "V1", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 1.8 },
      ...sources,
      // MB: its gate follows the slow RC input, its drain swings rail to rail (a Schmitt trigger's current limiter).
      { id: "MB", device: nmos, conn: { d: "x", g: "nb", s: "0", b: "0" } },
    ],
    analyses: [{ type: "op" }, { type: "tran", stop: 1e-6, step: 1e-9 }],
  });
  const op = [{ path: "MB", kind: "nmos" as const, values: [["vgs", 0.9], ["vth", 0.5], ["vds", 0.1], ["vdsat", 0.3], ["id", 1e-5]] as [string, number][] }];
  const time = Float64Array.from({ length: 100 }, (_, i) => i * 1e-8);
  const x = Float64Array.from(time, (_, i) => (i % 20 < 10 ? 0 : 1.8));
  const transient = { time, nets: { x, nb: Float64Array.from(time, (_, i) => 0.6 + 0.03 * (i % 20 < 10 ? i % 20 : 20 - (i % 20))), vdd: Float64Array.from(time, () => 1.8) } };
  const free = runAnalogLint({ circuit: base([{ id: "VB", source: "voltage", conn: { p: "nb", n: "0" }, dc: 0.9 }]), pdk, op, transient });
  assert.equal(free.findings.find((f) => f.rule === "saturation" && f.device === "MB"), undefined, JSON.stringify(free.findings));
  // A current source on a fixed bias in the same oscillator is still held to saturation.
  const fixed = runAnalogLint({ circuit: base([{ id: "VB", source: "voltage", conn: { p: "nb", n: "0" }, dc: 0.9 }]), pdk, op, transient: { ...transient, nets: { ...transient.nets, nb: Float64Array.from(time, () => 0.9) } } });
  assert.equal(fixed.findings.find((f) => f.rule === "saturation" && f.device === "MB")?.severity, "warning", JSON.stringify(fixed.findings));
  const driven = runAnalogLint({ circuit: base([{ id: "VB", source: "voltage", conn: { p: "nb", n: "0" }, dc: 0.9, pulse: { v1: 0, v2: 1.8, delay: 0, rise: 1e-9, fall: 1e-9, width: 1e-7, period: 2e-7 } } as never]), pdk, op, transient });
  assert.equal(driven.findings.find((f) => f.rule === "saturation" && f.device === "MB")?.severity, "warning", JSON.stringify(driven.findings));
});

test("a net an extraction keeps inside is brought out as a port, so .ic, specs and plots on it still work", () => {
  const { circuit: c0 } = osc();
  const circuit: Circuit = { ...c0, ic: [{ net: "in", value: 0 }], nodeset: [{ net: "y", value: 1.8 }] };
  assert.ok(backAnnotatePorts(circuit).includes("in"));
  const needed = backAnnotatePorts(circuit, { start: false });
  assert.ok(!needed.includes("in"), needed.join(","));
  // An extraction (as Magic's) with only the cell's pins, its header continued on a + line.
  const spice = `.subckt top_pex ${needed.join(" ")}\n+ 0\nR1 y in 200k\nC1 in 0 1p\nR2 y\n+ out 1\n.ends top_pex\n`;
  const back = backAnnotate(circuit, { name: "top_pex", ports: [...needed, "0"], spice, macros: [], cells: [] });
  assert.deepEqual(back.ic, [{ net: "in", value: 0 }]);
  assert.deepEqual(back.nodeset, [{ net: "y", value: 1.8 }]);
  const pexInst = back.instances.find((i) => i.id === "PEX") as { nets: string[] };
  const header = back.rawSubckts!.at(-1)!.split("\n")[0].split(/\s+/).slice(2);
  assert.equal(header.length, pexInst.nets.length, `${header} vs ${pexInst.nets}`);
  for (const n of ["in", "y"]) assert.equal(pexInst.nets[header.indexOf(n)], n);
  // Magic's resistance pass splits y into y.t0, y.n1, …: the most-connected node stands for it.
  const split = `.subckt top_pex ${needed.join(" ")} 0\nR1 y.t0 y.n1 2\nR2 y.n1 y.t1 3\nR3 y.n1 y.t2 1\nX0 in y.t0 0 res l=10\n.ends top_pex\n`;
  const sb = backAnnotate(circuit, { name: "top_pex", ports: [...needed, "0"], spice: split, macros: [], cells: [] });
  const sh = sb.rawSubckts!.at(-1)!.split("\n")[0].split(/\s+/).slice(2);
  assert.equal((sb.instances.find((i) => i.id === "PEX") as { nets: string[] }).nets[sh.indexOf("y.n1")], "y");
  // A value or a model name is no node: a schematic net named like one is not brought out.
  const named: Circuit = { ...circuit, instances: [...circuit.instances, { id: "MX", device: "nfet_01v8", conn: { d: "res", g: "res", s: "0", b: "0" } } as never] };
  const nb = backAnnotate(named, { name: "top_pex", ports: [...needed, "0"], spice: `.subckt top_pex ${needed.join(" ")} 0\nX0 in y 0 res l=10\n.ends top_pex\n`, macros: [], cells: [] });
  assert.ok(!(nb.instances.find((i) => i.id === "PEX") as { nets: string[] }).nets.includes("res"));
  // One that brings the nets out already is left as it is.
  const outSpice = `.subckt top_pex ${[...needed, "in", "y"].join(" ")} 0\nC1 in 0 1p\n.ends top_pex\n`;
  const out = backAnnotate(circuit, { name: "top_pex", ports: [...needed, "in", "y", "0"], spice: outSpice, macros: [], cells: [] });
  assert.equal(out.rawSubckts!.at(-1), outSpice);
});

test("a MIM capacitor's plates are the device's capacitance, not the wiring's", () => {
  const r = patchProject(empty(), "cap", [
    { op: "add_device", name: "C1", device: "cap_mim_m3_1", value: "1p", connections: { p: "a", n: "0" } },
    { op: "add_part", kind: "pin", name: "a", props: { dir: "in" } },
  ], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const circuit = toCircuit(r.cell, { pdk, project: r.project }).circuit;
  const layout = generateLayoutFromCell(circuit, { pdk });
  const ex = extractLayout(layout, { pdk });
  assert.equal(ex.dielectrics?.length, 1);
  assert.equal(ex.dielectrics![0].below, "MET4");
  const tech = pdk.layout!.parasitics as never;
  const wires = disjointPieces(ex.pieces.filter((p) => p.layer.startsWith("MET")));
  const key = ["0", "a"].sort().join("\u0000");
  const without = overlapCapacitance(wires, tech).pairs.get(key) ?? 0;
  const withD = overlapCapacitance(wires, tech, { dielectrics: ex.dielectrics }).pairs.get(key) ?? 0;
  // The strap over the 22 µm plate would be ~40 fF; only what lies outside the body is left.
  assert.ok(without > 20e-15, `${without}`);
  assert.ok(withD < 0.1 * without, `${withD} vs ${without}`);
  const fWith = edgeFringe(wires, tech, { dielectrics: ex.dielectrics }).pairs.get(key) ?? 0;
  const fWithout = edgeFringe(wires, tech).pairs.get(key) ?? 0;
  assert.ok(fWith <= fWithout, `${fWith} vs ${fWithout}`);
  // The full extraction and the live budget agree.
  const pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports: ["a"] });
  const fast = computeFastNetParasitics(layout, pdk.layout!.parasitics as never, { env: { pdk } });
  const total = (pex.nets.find((n) => n.net === "a")?.c ?? 0) + (pex.coupling.find((c) => [c.a, c.b].sort().join() === "0,a")?.c ?? 0);
  assert.ok(total < 15e-15, `${total}`);
  const fastC = (fast.nets.a?.c ?? 0) + (fast.coupling[couplingKey("a", "0")] ?? 0);
  assert.ok(Math.abs(fastC - total) <= 0.02 * total + 1e-17, `${fastC} vs ${total}`);
});

test("Magic's resistance pass's lost substrate terminals are taken from its capacitance-only netlist", () => {
  const full = [".subckt top out vdd 0", "X0 in y.t0 error sky130_fd_pr__res_xhigh_po_1p41 l=141.49", "X3 out y.t4 0.t2 error sky130_fd_pr__nfet_01v8 w=1 l=0.15", "X4 0.t2 y.t3 p1.t2 vdd.t4 sky130_fd_pr__pfet_01v8 w=3 l=0.35", "R0 y.t0 y 12", ".ends"].join("\n");
  const cap = [".subckt top out vdd 0", "X0 in y 0 sky130_fd_pr__res_xhigh_po_1p41 l=141.49", "X3 out y 0 0 sky130_fd_pr__nfet_01v8 w=1 l=0.15", "X4 0 y p1 vdd sky130_fd_pr__pfet_01v8 w=3 l=0.35", ".ends"].join("\n");
  const { text: fixed, lost } = withLostTerminals(full, cap);
  assert.deepEqual(lost, []);
  assert.doesNotMatch(fixed, /\berror\b/);
  assert.match(fixed, /^X0 in y\.t0 0 sky130/m);
  assert.match(fixed, /^X3 out y\.t4 0\.t2 0 sky130/m);
  assert.match(fixed, /^X4 0\.t2 y\.t3 p1\.t2 vdd\.t4/m, "a line without error is kept as written");
  assert.deepEqual(withLostTerminals(full, ".subckt top out vdd 0\n.ends").lost, ["X0", "X3"]);
  assert.equal(withLostTerminals(cap, "").text, cap);
  // A comment that says "error" is not a device; two subcircuits' X0 are two devices.
  const two = ["* no error here", ".subckt a p 0", "X0 p error nfet w=1", ".ends", ".subckt b q 0", "X0 q q error pfet w=2", ".ends"].join("\n");
  const twoCap = [".subckt a p 0", "X0 p 0 nfet w=1", ".ends", ".subckt b q 0", "X0 q q vdd pfet w=2", ".ends"].join("\n");
  const got = withLostTerminals(two, twoCap);
  assert.deepEqual(got.lost, []);
  assert.match(got.text, /^\* no error here$/m);
  assert.match(got.text, /^X0 p 0 nfet/m);
  assert.match(got.text, /^X0 q q vdd pfet/m);
  // Lost in both passes: said, never taken as a node.
  assert.deepEqual(withLostTerminals(two, two).lost, ["X0", "X0"]);
});

test("review fixes: a power pin warns once, VACASK keeps .ic at the top, a continued line's nodes are found", async () => {
  // A power pin on a net nothing drives: one warning, the power pin's, without "delete the power pin" when no supply symbol uses it.
  const { project } = osc([{ op: "add_part", kind: "pin", name: "vbias", props: { dir: "power" } }, { op: "add_device", name: "MN9", device: "nfet_01v8", params: { w: 1, l: 0.15 }, connections: { d: "y", g: "vbias", s: "0", b: "0" } }]);
  const issues = runChecks(project.cells[0], { pdk, project }).filter((i) => i.id === "undriven-vbias");
  assert.equal(issues.length, 1, JSON.stringify(issues));
  assert.doesNotMatch(issues[0].fix ?? "", /delete the power pin/);
  const { adaptForVacask } = await import("../core/simulators.ts");
  const v = adaptForVacask("* t\n.subckt blk a\nR1 a 0 1k\n.ic v(a)=1\n.ends\nX1 n blk\n.ic v(n)=0.5\nV1 n 0 1\n.tran 1n 10n\n.end\n");
  assert.ok(v.warnings.some((w) => /top level only/.test(w) && /blk/.test(w)), JSON.stringify(v.warnings));
  assert.match(v.netlist, /n/);
  assert.doesNotMatch(v.netlist, /v\(a\)|\ba=1\b/);
  // A Magic extraction writing a device over two lines: the net on the + line is found inside it.
  const { circuit: c0 } = osc();
  const circuit: Circuit = { ...c0, ic: [{ net: "in", value: 0 }] };
  const needed = backAnnotatePorts(circuit, { start: false });
  const spice = `.subckt top_pex ${needed.join(" ")} 0\nX0 y\n+ in 0 res w=1\n.ends top_pex\n`;
  const back = backAnnotate(circuit, { name: "top_pex", ports: [...needed, "0"], spice, macros: [], cells: [] });
  assert.ok((back.instances.find((i) => i.id === "PEX") as { nets: string[] }).nets.includes("in"));
  assert.ok(back.rawSubckts!.at(-1)!.split("\n")[0].split(/\s+/).includes("in"));
});

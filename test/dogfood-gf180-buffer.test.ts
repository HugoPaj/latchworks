// Fixes from taking a two-stage buffer on GF180MCU through MCP and the CLI to Tiny Tapeout's own
// precheck: a native-NMOS Miller capacitor (its marker's ring and per-island box, a tie that keeps
// the implant spacing), unit spacing past export-time markers, routes that end on a block's metal 1,
// LVS options one run cannot mix, spec checks after layout against the limits, and the tools'
// messages (hierarchical layout SVGs, the precheck's findings, MOS capacitors among the motifs).

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { fitsLvsOptions, lvsOptionClash } from "../core/device-offer.ts";
import { runChecks } from "../core/model/checks.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Project } from "../core/model/types.ts";
import { detectAnalogMotifs } from "../core/agent-motifs.ts";
import { comparePrePost, specLimits } from "../core/pex.ts";
import { computeRatsnest, extractLayout, generateLayoutFromCell, runDrc, runLvs, type LayoutCell } from "../core/layout.ts";
import { derivedMaskShapes } from "../core/layout-gds.ts";
import { routeOpenNets } from "../core/layout-compose.ts";
import { addRectangle } from "../core/layout-edit.ts";
import { placeSubcell } from "../core/layout-hierarchy.ts";
import { renderLayoutSvg } from "../core/agent-svg.ts";
import { parseLyrdb } from "../tools/tt-precheck.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage } from "../tools/mcp-server.ts";

const pdk = loadPdk("gf180mcu");
const empty = (): Project => ({ format: "latchworks.project/0", name: "df", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });

function cellOf(name: string, ops: PatchOp[]) {
  const r = patchProject(empty(), name, ops, pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const cell = r.project.cells.find((c) => c.name === name)!;
  return { project: r.project, cell, circuit: toCircuit(cell, { pdk, project: r.project }).circuit };
}

const NATIVE_CAP: PatchOp[] = [
  { op: "add_device", name: "CC", device: "nfet_06v0_nvt", params: { w: 20, l: 4, nf: 2 }, connections: { d: "out", g: "z", s: "out", b: "0" } },
  { op: "add_part", kind: "pin", name: "out", props: { dir: "inout" } },
  { op: "add_part", kind: "pin", name: "z", props: { dir: "inout" } },
];

const inside = (a: { x1: number; y1: number; x2: number; y2: number }, b: { x1: number; y1: number; x2: number; y2: number }) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;

test("a native NMOS keeps its tie outside its NAT box: a ring per finger, the box per diffusion island", () => {
  const { circuit } = cellOf("cap", NATIVE_CAP);
  const layout = generateLayoutFromCell(circuit, { pdk }, { name: "cap" });
  assert.deepEqual(runDrc(layout).map((v) => `${v.rule}: ${v.message}`), []);
  assert.equal(runLvs(circuit, layout, { pdk }).clean, true);
  const nat = derivedMaskShapes(layout, pdk.layout!).filter((m) => m.name === "NAT");
  const channel = layout.shapes.filter((s) => s.layer === "DIFF" && s.device === "CC" && s.role !== "tap" && s.role !== "guard");
  const ties = layout.shapes.filter((s) => s.layer === "DIFF" && (s.role === "tap" || s.role === "guard"));
  assert.equal(nat.length, 2, "one NAT box per finger's island");
  assert.ok(ties.length > 0);
  // NAT.2: unrelated diffusion (the ring) at least 0.3 µm outside the box; NAT.6: one potential under it.
  for (const box of nat) for (const t of ties) assert.ok(!inside(box.box, { x1: t.x1 - 300, y1: t.y1 - 300, x2: t.x2 + 300, y2: t.y2 + 300 }), `tie ${t.id} within 0.3 µm of a NAT box`);
  for (const c of channel) assert.ok(nat.some((b) => b.box.x1 <= c.x1 - 2000 && b.box.x2 >= c.x2 + 2000), "NAT.1: 2 µm over the diffusion");
});

test("a strip with no drain bus keeps its tie's implant outside its own", () => {
  const { circuit } = cellOf("mcap", [{ op: "add_device", name: "MC", device: "nfet_03v3", params: { w: 4, l: 2 }, connections: { d: "a", g: "b", s: "a", b: "0" } }, { op: "add_part", kind: "pin", name: "a", props: { dir: "inout" } }, { op: "add_part", kind: "pin", name: "b", props: { dir: "inout" } }]);
  const layout = generateLayoutFromCell(circuit, { pdk }, { name: "mcap" });
  const nimp = layout.shapes.filter((s) => s.layer === "NIMP");
  const pimp = layout.shapes.filter((s) => s.layer === "PIMP");
  for (const p of pimp) for (const n of nimp) assert.ok(!(p.x1 < n.x2 && n.x1 < p.x2 && p.y1 < n.y2 && n.y1 < p.y2), "the tie's P+ implant overlaps the strip's N+ implant");
  assert.deepEqual(runDrc(layout).map((v) => v.rule), []);
});

test("a unit drawing a marker its neighbour lacks is placed past the marker's grow and spacing", () => {
  const { circuit } = cellOf("mix", [
    ...NATIVE_CAP,
    { op: "add_device", name: "R1", device: "ppolyf_u_2k", params: { w: 1, l: 4 }, connections: { p: "out", n: "z", b: "0" } },
  ]);
  const layout = generateLayoutFromCell(circuit, { pdk }, { name: "mix" });
  const dualgate = derivedMaskShapes(layout, pdk.layout!).filter((m) => m.name === "Dualgate");
  const rPoly = layout.shapes.filter((s) => s.layer === "POLY" && s.device === "R1");
  assert.ok(rPoly.length && dualgate.length);
  // DV.8 / PL.9: the 3.3 V resistor's poly stays clear of the 6 V device's Dualgate (its 0.44 µm spacing).
  for (const d of dualgate) for (const p of rPoly) assert.ok(!inside(d.box, { x1: p.x1 - 440, y1: p.y1 - 440, x2: p.x2 + 440, y2: p.y2 + 440 }), "resistor poly inside or beside the Dualgate");
});

test("the ratsnest names each end's layer, and routing reaches an end on metal 1 with vias", () => {
  const { circuit } = cellOf("cap", NATIVE_CAP);
  let layout: LayoutCell = generateLayoutFromCell(circuit, { pdk }, { name: "cap" });
  const x = layout.bbox.x2 + 20_000, y = layout.bbox.y2 + 10_000;
  layout = addRectangle(layout, "MET1", { x1: x, y1: y, x2: x + 2000, y2: y + 560 }, { net: "q" }).layout;
  layout = addRectangle(layout, "MET1", { x1: x + 20_000, y1: y + 15_000, x2: x + 22_000, y2: y + 15_560 }, { net: "q" }).layout;
  const open = computeRatsnest(layout).filter((r) => r.net === "q");
  assert.equal(open.length, 1);
  assert.equal(open[0].fromLayer, "MET1");
  assert.equal(open[0].toLayer, "MET1");
  const r = routeOpenNets(layout, { nets: ["q"] });
  assert.deepEqual(r.failed, []);
  assert.equal(computeRatsnest(r.layout).filter((l) => l.net === "q").length, 0, "the route joins both metal-1 pieces");
  assert.ok(r.layout.shapes.some((s) => s.layer === "VIA1" && s.net === "q"), "dropped to metal 1 through via 1");
});

test("a route that leaves its net open is reported, not passed over", () => {
  const { circuit } = cellOf("cap", NATIVE_CAP);
  let layout: LayoutCell = generateLayoutFromCell(circuit, { pdk }, { name: "cap" });
  const x = layout.bbox.x2 + 20_000, y = layout.bbox.y2 + 10_000;
  // Two pieces of q on poly: no metal route can reach them, so q stays open.
  layout = addRectangle(layout, "POLY", { x1: x, y1: y, x2: x + 2000, y2: y + 560 }, { net: "q" }).layout;
  layout = addRectangle(layout, "MET2", { x1: x + 20_000, y1: y, x2: x + 22_000, y2: y + 560 }, { net: "q" }).layout;
  const r = routeOpenNets(layout, { nets: ["q"] });
  if (computeRatsnest(r.layout).some((l) => l.net === "q")) assert.ok(r.failed.some((f) => f.net === "q"), "an open net must be listed as failed");
});

test("a layout SVG of a cell of blocks draws the blocks' shapes and devices", () => {
  const { circuit } = cellOf("cap", NATIVE_CAP);
  const child = generateLayoutFromCell(circuit, { pdk }, { name: "cap" });
  const parent: LayoutCell = { ...child, name: "top", shapes: [], devices: [], pins: [], labels: [], terminals: [], refs: [], library: {} };
  const placed = placeSubcell(parent, child, { x: 0, y: 0 }, { id: "X1" }).layout;
  const svg = renderLayoutSvg(placed);
  assert.match(svg, /data-layer="DIFF"/);
  assert.match(svg, /X1\/CC/);
});

test("LVS options one deck run cannot mix are a check warning, and the sizer picks the one in use", () => {
  const clash = lvsOptionClash(pdk, [{ name: "R1", device: "ppolyf_u_1k" }, { name: "R2", device: "ppolyf_u_2k" }]);
  assert.ok(clash, "two poly resistor options in one run");
  const taken = { ...pdk.layout!.devices!.ppolyf_u_2k.lvsVariables };
  assert.equal(fitsLvsOptions(pdk, "ppolyf_u_1k", taken), false);
  assert.equal(fitsLvsOptions(pdk, "ppolyf_u_2k", taken), true);
  const { project, cell } = cellOf("rr", [
    { op: "add_device", name: "R1", device: "ppolyf_u_1k", params: { w: 1, l: 4 }, connections: { p: "a", n: "b", b: "0" } },
    { op: "add_device", name: "R2", device: "ppolyf_u_2k", params: { w: 1, l: 4 }, connections: { p: "b", n: "0", b: "0" } },
  ]);
  const issue = runChecks(cell, { pdk, project }).find((i) => i.id === "lvs-option");
  assert.ok(issue, "lvs-option warning");
  assert.equal(issue!.severity, "warning");
  // Sized to a value: the package's choice alone, then beside a resistor whose option it must share.
  const R3: PatchOp = { op: "add_device", name: "R3", device: "resistor", value: "300", connections: { p: "a", n: "0", b: "0" } };
  const alone = patchProject(empty(), "s", [R3], pdk);
  assert.equal(alone.ok, true, alone.errors.join("; "));
  const free = alone.project.cells[0].parts.find((p) => p.name === "R3")!.device!;
  const other = free === "ppolyf_u_2k" ? "ppolyf_u_1k" : "ppolyf_u_2k";
  const beside = patchProject(empty(), "s", [{ op: "add_device", name: "R2", device: other, params: { w: 1, l: 4 }, connections: { p: "b", n: "0", b: "0" } }, R3], pdk);
  assert.equal(beside.ok, true, beside.errors.join("; "));
  const dev = beside.project.cells[0].parts.find((p) => p.name === "R3")!.device!;
  assert.equal(fitsLvsOptions(pdk, dev, { ...pdk.layout!.devices![other].lvsVariables }), true, `${dev} beside ${other}`);
});

test("set_params with a value resizes a package resistor in place", () => {
  const { project } = cellOf("r", [{ op: "add_device", name: "RB", device: "ppolyf_u_2k", params: { w: 1, l: 4 }, connections: { p: "a", n: "0", b: "0" } }]);
  const r = patchProject(project, "r", [{ op: "set_params", name: "RB", value: "11k" }], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  assert.match(r.applied.join("\n"), /resized RB .*11k|resized RB/);
  const rb = r.project.cells.find((c) => c.name === "r")!.parts.find((p) => p.name === "RB")!;
  assert.equal(rb.params?.w, 1, "keeps its width");
  assert.notEqual(rb.params?.l, 4);
  assert.equal(patchProject(project, "r", [{ op: "set_params", name: "RB" }], pdk).ok, false, "an empty set_params says what is missing");
});

test("a MOS capacitor is its own motif, not a cascode", () => {
  const motifs = detectAnalogMotifs([
    { name: "M7", kind: "nmos", device: "n", pins: { d: "out", g: "nb", s: "0", b: "0" } },
    { name: "CC", kind: "nmos", device: "n", pins: { d: "out", g: "z", s: "out", b: "0" } },
  ] as never);
  assert.ok(motifs.some((m) => m.type === "mos_capacitor" && m.devices[0] === "CC"));
  assert.ok(!motifs.some((m) => m.type === "cascode"));
});

test("after layout a spec that stops passing is the worst change, and a two-sided one is judged by its window", () => {
  const specs = [
    { name: "Offset", analysis: "tran", kind: "expr", min: -0.008, max: 0.008 },
    { name: "PM", analysis: "stb", kind: "pm", min: 60 },
  ] as never;
  const limits = specLimits(specs);
  const r = comparePrePost({ Offset: 0.006, PM: 70 }, { Offset: 0.009, PM: 69.9 }, { limits });
  const off = r.rows.find((x) => x.name === "Offset")!;
  assert.equal(off.worse, true);
  assert.equal(off.passPost, false);
  assert.match(r.summary, /Offset fails after layout/);
  // Moving towards the window's middle is better even though the number changed.
  const better = comparePrePost({ Offset: 0.006 }, { Offset: 0.001 }, { limits }).rows[0];
  assert.equal(better.worse, false);
});

test("the precheck's KLayout report is counted by rule with its description", () => {
  const xml = `<?xml version="1.0"?><report-database><categories><category><name>NAT.6</name><description>NAT.6 : Two COMPs &amp; one NAT</description><categories></categories></category></categories>
<items><item><tags/><category>'NAT.6'</category><cell>ota</cell></item><item><tags/><category>'NAT.6'</category><cell>ota</cell></item><item><tags></tags><category>'V1.1'</category></item></items></report-database>`;
  assert.deepEqual(parseLyrdb(xml, "drc.xml"), [
    { report: "drc.xml", rule: "NAT.6", count: 2, description: "NAT.6 : Two COMPs & one NAT" },
    { report: "drc.xml", rule: "V1.1", count: 1, description: "" },
  ]);
});

test("MCP refuses an enum value its schema does not offer, naming the choices", async () => {
  const server = await createMcpServer({ pdk: "gf180mcu", appLink: false, log: () => {} } as never);
  const call = (name: string, args: Record<string, unknown>) => handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage) as Promise<{ result: { isError?: boolean; content: { text: string }[] } }>;
  const r = await call("run_specs_matrix", { cell: "x", matrix: { supplies: [3] } });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /matrix\.supplies\[0\] = 3 \(one of min, nom, max\)/);
  const s = await call("run_sim", { cell: "x", supply: "low" });
  assert.equal(s.result.isError, true);
  assert.match(s.result.content[0].text, /supply = "low" \(one of min, nom, max\)/);
});

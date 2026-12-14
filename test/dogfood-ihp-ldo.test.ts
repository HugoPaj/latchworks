// Fixes from taking a low-dropout regulator on IHP SG13G2 from the LDO template through MCP and
// the CLI to a pad-ringed chip: patches that join the nets describe_circuit shows by their
// automatic names and that move pins between nets, supply specs named as the results name them,
// one value per sweep run, modgen dummies that keep names of their own after extraction, LVS
// dummies within a device's width limit, a mirror of one unit among four, wide nets measured as
// drawn metal, MIM capacitors under Magic's rules, edge pins of widened nets and a pad for every
// port in the ring's first plan.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { runChecks } from "../core/model/checks.ts";
import { connectivity } from "../core/model/connectivity.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Cell, Project } from "../core/model/types.ts";
import { describeCircuit, formatDigestText } from "../core/agent-motifs.ts";
import { comparePrePost, extractParasiticSubckt, specDirections, specLimits } from "../core/pex.ts";
import { extractLayout, generateLayoutFromCell, runDrc, runLvs, type LayoutCell } from "../core/layout.ts";
import { modgenOrder } from "../core/layout-modgen.ts";
import { checkLayoutConstraints } from "../core/layout-constraints.ts";
import { layoutDummyDevices, markerExemptAreas } from "../core/signoff-job.ts";
import { suggestPads } from "../core/pad-ring.ts";
import { renderLayoutSvg } from "../core/agent-svg.ts";
import { contextOf, measureAll, sourceId, sourcesOf } from "../app/src/model/specs.ts";

const pdk = loadPdk("ihp-sg13g2");
const empty = (): Project => ({ format: "latchworks.project/0", name: "ldo", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });
const env = (project: Project) => ({ pdk, project });

function cellOf(name: string, ops: PatchOp[], project = empty()) {
  const r = patchProject(project, name, ops, pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const cell = r.project.cells.find((c) => c.name === name)!;
  return { project: r.project, cell, circuit: toCircuit(cell, env(r.project)).circuit };
}

const netOf = (cell: Cell, project: Project, part: string, pin: string) => {
  const p = cell.parts.find((x) => x.name === part)!;
  return connectivity(cell, env(project)).byPin.get(`${p.id}.${pin}`)!.name;
};

test("a patch that wires to an automatic net name is refused; rename_net names that net in place", () => {
  // The template's op-amp drives the pass device's gate on a net with no name (n1, ...).
  const t = cellOf("ldo", [{ op: "insert_template", templateId: "ldo", cellName: "ldo", mode: "new_cell" }]);
  const gate = netOf(t.cell, t.project, "MP", "g");
  assert.match(gate, /^n\d+$/, "the gate net has an automatic name");
  const md: PatchOp = { op: "add_device", name: "MD", device: "nmos", params: { w: 2, l: 1 }, connections: { d: gate, g: "0", s: "0", b: "0" } };
  const refused = patchProject(t.project, "ldo", [md], pdk);
  assert.equal(refused.ok, false);
  assert.match(refused.errors[0], new RegExp(`${gate} is the automatic name of the net on .*MP\\.g.*rename_net`));
  const r = patchProject(t.project, "ldo", [{ op: "rename_net", from: gate, to: "gate" }, { ...md, connections: { d: "gate", g: "0", s: "0", b: "0" } } as PatchOp], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const cell = r.project.cells.find((c) => c.name === "ldo")!;
  assert.equal(netOf(cell, r.project, "MP", "g"), "gate");
  assert.equal(netOf(cell, r.project, "MD", "d"), "gate");
  assert.equal(netOf(cell, r.project, "U1", "out"), "gate");
});

test("connect moves a pin off the named net it is on, leaving the rest of that net whole", () => {
  const { project } = cellOf("amp", [
    { op: "add_device", name: "MP", device: "pmos", params: { w: 2, l: 0.5 }, connections: { d: "out", g: "in", s: "vdd", b: "vdd" } },
    { op: "add_device", name: "MN", device: "nmos", params: { w: 1, l: 0.5 }, connections: { d: "out", g: "in", s: "0", b: "0" } },
    { op: "add_device", name: "ML", device: "pmos", params: { w: 2, l: 0.5 }, connections: { d: "out2", g: "in", s: "vdd", b: "vdd" } },
    { op: "add_part", kind: "pin", name: "in", props: { dir: "in" } },
  ]);
  const r = patchProject(project, "amp", [
    { op: "connect", net: "vin", pins: ["MP.s", "MP.b"] },
    { op: "add_part", kind: "vsource", name: "VIN", props: { dc: "core" }, connections: { p: "vin", n: "0" } },
  ], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const cell = r.project.cells.find((c) => c.name === "amp")!;
  assert.equal(netOf(cell, r.project, "MP", "s"), "vin");
  assert.equal(netOf(cell, r.project, "MP", "b"), "vin");
  assert.equal(netOf(cell, r.project, "VIN", "p"), "vin");
  assert.equal(netOf(cell, r.project, "ML", "s"), "vdd", "the other device stays on the supply");
  const issues = runChecks(cell, env(r.project));
  assert.ok(!issues.some((i) => i.id.startsWith("clash-")), "no net carries two names");
  // A PMOS whose bulk is on a rail its own voltage source drives is on a supply.
  assert.ok(!issues.some((i) => i.id.startsWith("bulk-")), issues.map((i) => i.title).join("; "));
  assert.ok(r.warnings.some((w) => w === "MP.s moved from net vdd to vin."));
});

test("realize in series segments does not report the new parts' pins as moved", () => {
  const { project } = cellOf("r", [
    { op: "add_part", kind: "res", name: "R1", props: { value: "10Meg" }, connections: { p: "a", n: "b" } },
    { op: "add_part", kind: "pin", name: "a" },
    { op: "add_part", kind: "pin", name: "b" },
  ]);
  const r = patchProject(project, "r", [{ op: "realize", name: "R1" }], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  assert.ok(r.sized[0].segments > 1, "drawn in segments");
  assert.ok(!r.warnings.some((w) => /moved from net/.test(w)), r.warnings.join("; "));
});

test("realize on a package device sizes it again to the value given, and with nothing given says what to give", () => {
  const { project } = cellOf("r", [{ op: "add_device", name: "R1", device: "rhigh", value: "100k", connections: { p: "a", n: "0" } }]);
  const r = patchProject(project, "r", [{ op: "realize", name: "R1", value: "200k" }], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  assert.ok(Math.abs(r.sized[0].achieved / 200e3 - 1) < 0.02, `${r.sized[0].achieved}`);
  const none = patchProject(project, "r", [{ op: "realize", name: "R1" }], pdk);
  assert.equal(none.ok, false);
  assert.match(none.errors[0], /give value, device or sizing.*maxL/);
});

test("a current spec takes a supply as the results name it, or by its net", () => {
  const { cell, project } = cellOf("s", [{ op: "add_device", name: "M1", device: "nmos", params: { w: 1, l: 0.5 }, connections: { d: "vdd", g: "vdd", s: "0", b: "0" } }]);
  const sources = sourcesOf(cell, env(project));
  for (const name of ["supply_core", "core supply", "CORE supply", "I(core supply)", "vdd"]) assert.equal(sourceId(sources, name), "supply_core", name);
  assert.equal(sourceId(sources, "nothing"), null);
  const plots = [{ name: "Operating Point", type: "op", vars: [{ name: "v(vdd)", type: "voltage" }, { name: "i(vsupply_core)", type: "current" }], data: [new Float64Array([1.2]), new Float64Array([-1e-4])] }];
  const m = { id: "m1", name: "Supply current", analysis: "op" as const, kind: "current", signal: "core supply" };
  const got = measureAll([m], contextOf(plots as never, { ...cell.sim, op: true }, sources));
  assert.equal(got.m1.value, 1e-4);
  const bad = measureAll([{ ...m, signal: "VX" }], contextOf(plots as never, { ...cell.sim, op: true }, sources));
  assert.match(bad.m1.why!, /Choose one of "core" \(the core supply\)/);
});

test("describe_circuit shows where a spec is read: its point and window", () => {
  const { cell, project } = cellOf("d", [{ op: "add_device", name: "M1", device: "nmos", params: { w: 1, l: 0.5 }, connections: { d: "out", g: "vdd", s: "0", b: "0" } }]);
  const specs = { measurements: [
    { id: "a", name: "Vout no load", analysis: "dc" as const, kind: "value", signal: "out", at: 0 },
    { id: "b", name: "Undershoot", analysis: "tran" as const, kind: "min", signal: "out", from: 9e-6, to: 24e-6, min: 0.8 },
  ] };
  const c2 = { ...cell, specs };
  const text = formatDigestText(describeCircuit({ ...project, cells: [c2] }, c2, env(project)));
  assert.match(text, /Vout no load: value\(out\) at 0 \[dc\]/);
  assert.match(text, /Undershoot: min\(out\) from 9µ to 24µ \[tran\] ≥ 800m/);
});

test("an interdigitated mirror of one unit and four puts the one among the four", () => {
  assert.deepEqual(modgenOrder([1, 4], "interdigitated"), [1, 1, 0, 1, 1]);
  assert.deepEqual(modgenOrder([2, 2], "interdigitated", false), [0, 1, 0, 1]);
  assert.deepEqual(modgenOrder([4, 8], "interdigitated"), [1, 1, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1]);
});

// An LDO's error amplifier: an NMOS pair and a PMOS mirror as modgens with dummies, a 1:4 bias
// mirror, and wide supply nets.
const AMP: PatchOp[] = [
  { op: "add_device", name: "MB", device: "nmos", params: { w: 2, l: 2 }, connections: { d: "nb", g: "nb", s: "0", b: "0" } },
  { op: "add_device", name: "MT", device: "nmos", params: { w: 2, l: 2, m: 4 }, connections: { d: "nt", g: "nb", s: "0", b: "0" } },
  { op: "add_device", name: "M1", device: "nmos", params: { w: 4, l: 2, m: 2 }, connections: { d: "na", g: "fb", s: "nt", b: "0" } },
  { op: "add_device", name: "M2", device: "nmos", params: { w: 4, l: 2, m: 2 }, connections: { d: "gate", g: "vref", s: "nt", b: "0" } },
  { op: "add_device", name: "M3", device: "pmos", params: { w: 10, l: 1, m: 2 }, connections: { d: "na", g: "na", s: "vin", b: "vin" } },
  { op: "add_device", name: "M4", device: "pmos", params: { w: 10, l: 1, m: 2 }, connections: { d: "gate", g: "na", s: "vin", b: "vin" } },
  ...["nb", "fb", "vref", "gate", "vin"].map((n): PatchOp => ({ op: "add_part", kind: "pin", name: n, props: { dir: n === "vin" ? "power" : "inout" } })),
];
const CONSTRAINTS = [
  { id: "MG1", kind: "matched-group" as const, devices: ["M1", "M2"], pattern: "common-centroid-1d" as const, dummies: true },
  { id: "MG2", kind: "matched-group" as const, devices: ["M3", "M4"], pattern: "interdigitated" as const, dummies: true },
  { id: "MG3", kind: "matched-group" as const, devices: ["MB", "MT"], pattern: "interdigitated" as const },
  { id: "NET1", kind: "net" as const, net: "vin", role: "supply" as const, minWidthNm: 2000 },
];

let amp: { layout: LayoutCell; circuit: ReturnType<typeof cellOf>["circuit"] } | undefined;
const ampLayout = (pinEdges?: Record<string, "N" | "S" | "E" | "W">) => {
  if (amp && !pinEdges) return amp;
  const { circuit } = cellOf("amp", AMP);
  const layout = generateLayoutFromCell(circuit, { pdk }, { name: "amp", floorplan: "2d-rows", layoutConstraints: CONSTRAINTS, ...(pinEdges ? { pinEdges } : {}) });
  if (!pinEdges) amp = { layout, circuit };
  return { layout, circuit };
};

test("modgen dummies keep names of their own after extraction, and post-layout they keep their own model", () => {
  const { layout, circuit } = ampLayout();
  assert.deepEqual(runDrc(layout).map((v) => v.message), []);
  assert.equal(runLvs(circuit, layout, { pdk }).clean, true);
  assert.deepEqual(checkLayoutConstraints(layout).map((f) => f.message), []);
  const ex = extractLayout(layout, pdk);
  const ids = ex.devices.map((d) => d.id);
  assert.equal(new Set(ids).size, ids.length, `extracted ids repeat: ${ids.join(", ")}`);
  const dummies = ex.devices.filter((d) => d.dummy);
  assert.ok(dummies.some((d) => d.kind === "pmos") && dummies.some((d) => d.kind === "nmos"));
  for (const d of dummies) assert.ok(!circuit.instances.some((i) => i.id === d.id), `dummy ${d.id} takes a schematic name`);
  const pex = extractParasiticSubckt(circuit, layout, { pdk });
  const lines = pex.spice.split("\n").filter((l) => /^X/.test(l));
  const names = lines.map((l) => l.split(/\s+/)[0]);
  assert.equal(new Set(names).size, names.length, `instance names repeat: ${names.join(", ")}`);
  for (const l of lines.filter((x) => x.includes("vin_") && /_x\d+ /.test(x))) assert.match(l, /sg13_lv_pmos/, "a PMOS dummy keeps the PMOS model");
});

test("an LVS dummy wider than the device allows is written as copies within its limit", () => {
  const { layout, circuit } = ampLayout();
  const wMax = pdk.devices.find((d) => d.id === "sg13_lv_pmos")!.params.w.max!;
  const dummies = layoutDummyDevices(circuit, layout, pdk);
  assert.ok(dummies.length > 0);
  for (const d of dummies) assert.ok((d.params!.w as number) <= wMax + 1e-9, `${d.id} w=${d.params!.w}`);
  const ids = dummies.map((d) => d.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("a net width rule is met by overlapping strips that together are as wide", () => {
  const { layout } = ampLayout();
  const strip = (x1: number, x2: number) => ({ id: `w${x1}`, layer: "MET4" as const, x1, y1: 0, x2, y2: 8000, net: "vin", role: "route" as const });
  const constraint = [{ id: "NET1", kind: "net" as const, net: "vin", role: "supply" as const, minWidthNm: 2000 }];
  const two = { ...layout, shapes: [...layout.shapes, strip(100000, 101820), strip(100800, 102620)] };
  assert.deepEqual(checkLayoutConstraints(two, constraint), []);
  const one = { ...layout, shapes: [...layout.shapes, strip(100000, 101820)] };
  assert.match(checkLayoutConstraints(one, constraint)[0].message, /narrowest 1\.820 µm/);
});

test("an edge pin's track reaches a column its width rule widened past the cell's edge", () => {
  const { layout, circuit } = ampLayout({ vin: "W", nb: "W", vref: "W", fb: "W", gate: "E" });
  assert.deepEqual(runDrc(layout).map((v) => v.message), []);
  assert.equal(runLvs(circuit, layout, { pdk }).clean, true);
  for (const net of ["vin", "nb", "vref", "fb"]) {
    const pin = layout.pins.find((p) => p.net === net)!;
    assert.ok(pin.x1 <= layout.bbox.x1 + 2000, `${net} pin at the west edge`);
  }
});

test("the notes for an N or S pin the generator cannot draw say to ask for E or W", () => {
  const { layout } = ampLayout({ nb: "S" });
  assert.ok(layout.notes.some((n) => /^nb: .*Ask for E or W/.test(n)), layout.notes.join("\n"));
});

test("the ring's first plan pads every signal port, also one whose pin is boxed in", () => {
  const { layout } = ampLayout();
  const pads = suggestPads(layout, pdk, { supply: "vin", ground: "0" });
  for (const net of ["nb", "fb", "vref", "gate"]) assert.ok(pads.some((p) => p.net === net), `${net} has a pad`);
});

test("Magic's slit rule does not count on a MIM capacitor, and Via4 keeps clear of the MIM", () => {
  const { circuit } = cellOf("cap", [{ op: "add_device", name: "CC", device: "cap_cmim", params: { w: 42, l: 42 }, connections: { p: "a", n: "b" } }, { op: "add_part", kind: "pin", name: "a" }, { op: "add_part", kind: "pin", name: "b" }]);
  const layout = generateLayoutFromCell(circuit, { pdk }, { name: "cap", layoutConstraints: [{ id: "N1", kind: "net", net: "b", role: "supply", minWidthNm: 2000 }] });
  assert.deepEqual(runDrc(layout).map((v) => v.message), []);
  const mim = layout.shapes.find((s) => s.layer === "MIM")!;
  for (const v of layout.shapes.filter((s) => s.layer === "VIA4")) {
    const dx = Math.max(mim.x1 - v.x2, v.x1 - mim.x2, 0), dy = Math.max(mim.y1 - v.y2, v.y1 - mim.y2, 0);
    assert.ok(Math.hypot(dx, dy) >= 810, `via 4 ${v.id} is ${Math.hypot(dx, dy)} nm from the MIM`);
  }
  const areas = markerExemptAreas(pdk, layout, "drc-magic");
  assert.equal(areas.length, 1);
  assert.deepEqual(areas[0].rules, ["Slt.c"]);
  assert.deepEqual(areas[0].box, { x1: mim.x1, y1: mim.y1, x2: mim.x2, y2: mim.y2 });
});

test("after layout a spec with no limits and no direction is not judged", () => {
  const specs = [{ name: "Vout no load", kind: "value" }, { name: "Loop gain", kind: "gain", min: 40 }];
  const c = comparePrePost({ "Vout no load": 0.9075, "Loop gain": 63.44 }, { "Vout no load": 0.9077, "Loop gain": 63.4 }, { higherIsBetter: specDirections(specs), limits: specLimits(specs) });
  assert.equal(c.rows.find((r) => r.name === "Vout no load")!.worse, false);
  assert.equal(c.rows.find((r) => r.name === "Loop gain")!.worse, true);
  // Given directions alone (no limits), a window spec is still judged by its kind's default.
  const offset = [{ name: "Offset", kind: "value", min: -5e-3, max: 5e-3 }];
  const d = comparePrePost({ Offset: 1e-3 }, { Offset: 9e-3 }, { higherIsBetter: specDirections(offset) });
  assert.equal(d.rows[0].worse, true);
  assert.equal(comparePrePost({ Offset: 1e-3 }, { Offset: 9e-3 }, { higherIsBetter: specDirections(offset), limits: specLimits(offset) }).rows[0].passPost, false);
});

test("a layout SVG keeps its layer legend in a band above the drawing", () => {
  const { layout } = ampLayout();
  const svg = renderLayoutSvg(layout);
  const [vx, vy] = /viewBox="(-?[\d.]+) (-?[\d.]+)/.exec(svg)!.slice(1).map(Number);
  void vx;
  const legendY = Math.max(...[...svg.matchAll(/<g transform="translate\([-\d.]+,(-?[\d.]+)\)"><g><rect/g)].map((m) => Number(m[1])));
  // Layout y is flipped about the padded box: the drawing's top edge is at fy(bbox.y2).
  const pad = Math.max(layout.bbox.x2 - layout.bbox.x1, layout.bbox.y2 - layout.bbox.y1) * 0.06;
  const drawTop = layout.bbox.y1 - pad + (layout.bbox.y2 - layout.bbox.y1 + 2 * pad) - (layout.bbox.y2 - (layout.bbox.y1 - pad));
  assert.ok(vy < layout.bbox.y1 - pad, "the view starts above the padded drawing");
  assert.ok(legendY < drawTop, "the legend sits above the drawing's top edge");
});

test("a swept run reports each spec's worst run, and the runs' plots stay apart", async () => {
  const { runGroups, worstOfRuns } = await import("../tools/mcp-tools-sim.ts");
  const plot = (index: number, label: string) => ({ name: "DC", type: "dc", vars: [], data: [], run: { index, label } });
  const groups = runGroups([plot(0, "iload = 100 µA"), plot(1, "iload = 5 mA"), plot(0, "iload = 100 µA")] as never);
  assert.deepEqual(groups.map((g) => [g.label, g.plots.length]), [["iload = 100 µA", 2], ["iload = 5 mA", 1]]);
  // A two-level sweep's run label already names both values.
  const two = runGroups([{ ...plot(0, "1 V, 27"), run: { index: 0, label: "1 V, 27", outer: { label: "27" } } }] as never);
  assert.equal(two[0].label, "1 V, 27");
  const ms = [
    { id: "a", name: "Vout", analysis: "dc" as const, kind: "value", min: 0.873, max: 0.927 },
    { id: "b", name: "PM", analysis: "ac" as const, kind: "phase_margin", min: 45 },
    { id: "c", name: "Iq", analysis: "op" as const, kind: "current" },
  ];
  const runs = [
    { label: "100 µA", meas: { values: { Vout: 0.9, PM: 52, Iq: 20e-6 }, why: {} } },
    { label: "5 mA", meas: { values: { Vout: 0.93, PM: 61, Iq: 18e-6 }, why: {} } },
    { label: "10 mA", meas: { values: { Vout: 0.88, PM: null, Iq: 19e-6 }, why: { PM: "no crossing" } } },
  ];
  const w = worstOfRuns(ms, runs as never);
  assert.equal(w.values.Vout, 0.93);
  assert.equal(w.worstRun.Vout, "5 mA");
  assert.equal(w.values.PM, null, "a run with no value is the worst");
  assert.equal(w.why.PM, "10 mA: no crossing");
  assert.equal(w.values.Iq, 20e-6, "without limits, the first run's value");
  assert.equal(w.worstRun.Iq, undefined);
});

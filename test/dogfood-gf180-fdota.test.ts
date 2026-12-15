// Fixes from taking a GF180MCU fully differential folded-cascode OTA with continuous-time CMFB
// through MCP, specs on differential expressions, PVT and Monte Carlo, a 2D-rows layout with
// modgens, KLayout's decks, a closed-loop testbench placing the OTA as a block, post-layout
// simulation, Tiny Tapeout's analog tile and the tapeout bundle: matched pairs ranked as one
// sensitivity knob, SPICE's pulse names, specs left measuring a removed net, operating-point and
// wave expressions inside measurements, modgens over devices on different sources, the
// generator's own reason as a constraint's fix, pre/post deltas against a spec's window, a block
// without its cell's own test loads, the harness slot in the tapeout report, the LDE's finger
// spacing in a 2D modgen, and arguments given in the wrong shape refused.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { describeCircuit, formatDigestText } from "../core/agent-motifs.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Cell, Project } from "../core/model/types.ts";
import { checkLayoutConstraints, extractLayout, generateLayoutFromCell, runDrc, runLvs, type LayoutConstraint } from "../core/layout.ts";
import { extractLde } from "../core/pex-lde.ts";
import { backAnnotate, backAnnotatePorts, comparePrePost, extractParasiticSubckt, rankParasiticNets, specScales } from "../core/pex.ts";
import { placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { buildTapeoutBundle } from "../core/tapeout.ts";
import { contextOf, measureAll } from "../app/src/model/specs.ts";
import type { Measurement } from "../app/src/model/specs.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { defaultSensitivityTargets, deviceParamTargets, expandTarget } from "../tools/mcp-tools-sim.ts";
import { badShapeArgs } from "../tools/mcp-schemas.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage } from "../tools/mcp-server.ts";

const pdk = loadPdk("gf180mcu");
const empty = (): Project => ({ format: "latchworks.project/0", name: "df", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });

function cellOf(name: string, ops: PatchOp[], base: Project = empty()) {
  const r = patchProject(base, name, ops, pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const cell = r.project.cells.find((c) => c.name === name)!;
  return { r, project: r.project, cell, circuit: toCircuit(cell, { pdk, project: r.project }).circuit };
}

const n = (name: string, d: string, g: string, s: string, w = 4, l = 1, nf = 2): PatchOp => ({ op: "add_device", name, device: "nfet_03v3", params: { w, l, nf }, connections: { d, g, s, b: "0" } });
const p = (name: string, d: string, g: string, s: string, w = 8, l = 1, nf = 2): PatchOp => ({ op: "add_device", name, device: "pfet_03v3", params: { w, l, nf }, connections: { d, g, s, b: "vdd" } });

// A differential pair on a tail, a PMOS mirror load and a lone bias device.
const PAIR_AMP: PatchOp[] = [
  n("M1", "on", "inp", "tail"),
  n("M2", "op", "inn", "tail"),
  n("MT", "tail", "vb", "0", 8),
  p("M3", "on", "on", "vdd"),
  p("M4", "op", "on", "vdd"),
  { op: "add_device", name: "R1", device: "ppolyf_u", params: { w: 1, l: 10 }, connections: { p: "op", n: "x", b: "0" } },
  { op: "add_device", name: "R2", device: "ppolyf_u", params: { w: 1, l: 10 }, connections: { p: "on", n: "x", b: "0" } },
  { op: "add_part", kind: "pin", name: "op", props: { dir: "out" } },
  { op: "add_part", kind: "pin", name: "on", props: { dir: "out" } },
  { op: "add_part", kind: "pin", name: "inp", props: { dir: "in" } },
  { op: "add_part", kind: "pin", name: "inn", props: { dir: "in" } },
  { op: "add_part", kind: "pin", name: "vb", props: { dir: "in" } },
];

test("sensitivity without params: every transistor and passive, a matched pair as one knob, and M1+M2.w expands to both", () => {
  const { project, cell } = cellOf("amp", PAIR_AMP);
  const { targets, left } = defaultSensitivityTargets(cell, { pdk, project });
  assert.deepEqual(left, []);
  // Pairs first, both W and L; the package resistor pair by its length; the tail alone, last.
  assert.deepEqual(targets.slice(0, 4).sort(), ["M1+M2.l", "M1+M2.w", "M3+M4.l", "M3+M4.w"]);
  assert.ok(targets.includes("R1+R2.l"), targets.join(", "));
  assert.deepEqual(targets.slice(-2), ["MT.w", "MT.l"]);
  assert.equal(defaultSensitivityTargets(cell, { pdk, project }, 3).left.length, targets.length - 3);
  assert.deepEqual(expandTarget("M1+M2.w"), ["M1.w", "M2.w"]);
  assert.deepEqual(expandTarget("MT.l"), ["MT.l"]);
  assert.deepEqual(expandTarget("var:a+b"), ["var:a+b"]);
  // A name without a block path is in the first one's block.
  assert.deepEqual(expandTarget("XA/M1+M2.w"), ["XA/M1.w", "XA/M2.w"]);
  // One knob over a 1:4 mirror moves both by one factor, each on the package's step.
  const { project: mp, cell: mirror } = cellOf("mir", [
    p("MA", "a", "a", "vdd", 2, 1, 1),
    p("MB", "b", "a", "vdd", 8, 1, 4),
    n("MN", "a", "vb", "0"),
    { op: "add_part", kind: "pin", name: "vb", props: { dir: "in" } },
    ...["a", "b"].map((x): PatchOp => ({ op: "add_part", kind: "pin", name: x, props: { dir: "out" } })),
  ]);
  const moved = deviceParamTargets(mirror, { pdk, project: mp }, { k: 2.1 }, [{ name: "k", target: "MA+MB.w" }]).cell;
  const w = (id: string) => (moved.parts.find((x) => x.name === id) as { params: Record<string, number> }).params.w;
  assert.equal(w("MA"), 2.1);
  assert.equal(w("MB"), 8.4);
});

test("sensitivity defaults: an arrayed part is one knob by its name, and two sinks on ground are not a pair", () => {
  const { project, cell } = cellOf("arr", [
    n("MB<1:0>", "o", "vb", "0"),
    n("MS1", "a", "g1", "0"),
    n("MS2", "b", "g2", "0"),
    ...["o", "a", "b"].map((x): PatchOp => ({ op: "add_part", kind: "pin", name: x, props: { dir: "out" } })),
    ...["vb", "g1", "g2"].map((x): PatchOp => ({ op: "add_part", kind: "pin", name: x, props: { dir: "in" } })),
  ]);
  const { targets } = defaultSensitivityTargets(cell, { pdk, project });
  assert.deepEqual([...targets].sort(), ["MB<1:0>.l", "MB<1:0>.w", "MS1.l", "MS1.w", "MS2.l", "MS2.w"]);
});

test("a pulse takes SPICE's field names, and an unknown field is refused naming the ones there are", () => {
  const { cell } = cellOf("src", [{ op: "add_part", kind: "vsource", name: "VS", props: { pulse: { v1: 0, v2: 1, td: 1e-9, tr: 1e-10, tf: 2e-10, pw: 5e-9, per: 20e-9 } }, connections: { p: "a", n: "0" } }]);
  const wave = cell.parts.find((x) => x.name === "VS")!.wave as Record<string, unknown>;
  assert.deepEqual([wave.delay, wave.rise, wave.fall, wave.width, wave.period], [1e-9, 1e-10, 2e-10, 5e-9, 20e-9]);
  const bad = patchProject(empty(), "src", [{ op: "add_part", kind: "vsource", name: "VS", props: { pulse: { v1: 0, v2: 1, foo: 1 } }, connections: { p: "a", n: "0" } }], pdk);
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(" "), /pulse has no field "foo": give v1, v2, delay, rise, fall, width, period \(or SPICE's td, tr, tf, pw, per\)/);
  const twice = patchProject(empty(), "src", [{ op: "add_part", kind: "vsource", name: "VS", props: { pulse: { width: 1e-9, pw: 2e-9 } }, connections: { p: "a", n: "0" } }], pdk);
  assert.match(twice.errors.join(" "), /gives width twice/);
});

test("an AC source's phase shows in the digest, and a patch that removes a measured net warns about the spec", () => {
  const { project, cell } = cellOf("drv", [
    { op: "add_part", kind: "vsource", name: "VP", props: { dc: 1, ac: { mag: 0.5, phase: 0 } }, connections: { p: "inp", n: "0" } },
    { op: "add_part", kind: "vsource", name: "VN", props: { dc: 1, ac: { mag: 0.5, phase: 180 } }, connections: { p: "inn", n: "0" } },
    { op: "add_part", kind: "res", name: "RL", props: { value: "1k" }, connections: { p: "inn", n: "cm" } },
    { op: "add_part", kind: "res", name: "RR", props: { value: "1k" }, connections: { p: "inp", n: "cm" } },
  ]);
  const text = formatDigestText(describeCircuit(project, cell, { pdk, project }));
  assert.match(text, /ac 0\.5 ∠180°/);
  const specd: Cell = { ...cell, specs: { measurements: [{ id: "s1", name: "vcm", analysis: "op", kind: "op", signal: "=(v(inp)+v(cm))/2" }] } } as Cell;
  const r = patchProject({ ...project, cells: [specd] }, "drv", [{ op: "remove_part", name: "RL" }, { op: "remove_part", name: "RR" }], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  assert.ok(r.warnings.some((w) => /^Spec vcm measures net cm, which this patch removed: point it at another net with set_specs, or remove the spec\.$/.test(w)), r.warnings.join("\n"));
});

test("measurements: an expression on the operating point, and at()/vmax() of a wave expression", () => {
  const op = { name: "Operating Point", vars: [{ name: "v(outp)", type: "voltage" }, { name: "v(outn)", type: "voltage" }], points: 1, data: [Float64Array.of(1.7), Float64Array.of(1.5)] };
  const t = Float64Array.from({ length: 101 }, (_, i) => i * 1e-9);
  const tr = { name: "Transient Analysis", vars: [{ name: "time", type: "time" }, { name: "v(op)", type: "voltage" }, { name: "v(on)", type: "voltage" }], points: 101, data: [t, t.map((x) => 1 + x * 1e7), t.map((x) => 1 - x * 1e7)] };
  const ctx = contextOf([op, tr] as never, { op: true, tran: { on: true, stop: 1e-7, step: 1e-9 } } as never, {});
  const ms = [
    { id: "a", name: "vcm", analysis: "op", kind: "op", signal: "=(v(outp)+v(outn))/2" },
    { id: "b", name: "vd", analysis: "tran", kind: "expr", expr: "at(v(op)-v(on), 50n)" },
    { id: "c", name: "pk", analysis: "tran", kind: "expr", expr: "vmax(v(op) - v(on)) / 2" },
    { id: "d", name: "bad", analysis: "op", kind: "op", signal: "nope" },
    { id: "e", name: "badat", analysis: "tran", kind: "expr", expr: "at(v(op)-v(on), soon)" },
  ] as Measurement[];
  const got = measureAll(ms, ctx);
  assert.ok(Math.abs(got.a.value! - 1.6) < 1e-12);
  assert.ok(Math.abs(got.b.value! - 1) < 1e-9);
  assert.ok(Math.abs(got.c.value! - 1) < 1e-9);
  assert.match(got.d.why!, /is not in the results: measure a net or source the circuit has\./);
  assert.match(got.e.why!, /soon .* is neither a number nor a spec/);
});

test("a modgen over devices on different sources (a folded cascode's pair): interdigitated, DRC- and LVS-clean", () => {
  const { circuit } = cellOf("cas", [
    n("M7", "outn", "vbn", "n1", 8, 1, 4),
    n("M8", "outp", "vbn", "n2", 8, 1, 4),
    { op: "add_part", kind: "pin", name: "outp", props: { dir: "out" } },
    { op: "add_part", kind: "pin", name: "outn", props: { dir: "out" } },
    { op: "add_part", kind: "pin", name: "n1", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "n2", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "vbn", props: { dir: "in" } },
  ]);
  const cons = [{ id: "NCAS", kind: "matched-group", devices: ["M7", "M8"], pattern: "interdigitated", dummies: true }] as LayoutConstraint[];
  const layout = generateLayoutFromCell(circuit, { pdk }, { layoutConstraints: cons });
  assert.ok(!(layout.notes ?? []).some((x) => x.startsWith("NCAS: ")), (layout.notes ?? []).join("\n"));
  assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
  const lvs = runLvs(circuit, layout, { pdk });
  assert.equal(lvs.verdict, "clean", lvs.summary);
  assert.deepEqual(checkLayoutConstraints(layout, cons).filter((f) => f.severity === "error").map((f) => f.message), []);
});

test("a matched group the generator draws one by one: the finding's fix is the generator's reason, not 'Regenerate'", () => {
  // Three gate nets cannot share one strip (it carries two).
  const { circuit } = cellOf("odd", [
    n("MA", "a", "g1", "0"),
    n("MB", "b", "g2", "0"),
    n("MC", "c", "g3", "0"),
    ...["a", "b", "c"].map((x): PatchOp => ({ op: "add_part", kind: "pin", name: x, props: { dir: "out" } })),
    ...["g1", "g2", "g3"].map((x): PatchOp => ({ op: "add_part", kind: "pin", name: x, props: { dir: "in" } })),
  ]);
  const cons = [{ id: "G", kind: "matched-group", devices: ["MA", "MB", "MC"], pattern: "interdigitated", dummies: true }] as LayoutConstraint[];
  const layout = generateLayoutFromCell(circuit, { pdk }, { layoutConstraints: cons });
  const note = (layout.notes ?? []).find((x) => x.startsWith("G: "));
  assert.ok(note, (layout.notes ?? []).join("\n"));
  const findings = checkLayoutConstraints(layout, cons).filter((f) => f.constraint === "G");
  assert.ok(findings.length, "the group is flagged");
  for (const f of findings) {
    assert.doesNotMatch(f.fix ?? "", /^Regenerate/, f.fix);
    assert.match(f.fix ?? "", /^The generator could not draw G as one modgen: /);
  }
});

test("pre/post and parasitic ranking measure a two-sided spec against half its window, not a value near zero", () => {
  assert.deepEqual(specScales([{ name: "vos", min: -1e-3, max: 1e-3 }, { name: "gain", min: 60 }, { name: "x", min: 1, max: 1 }]), { vos: 1e-3 });
  const cmp = comparePrePost({ vos: 1e-6, gain: 80 }, { vos: 3e-6, gain: 76 }, { limits: { vos: { min: -1e-3, max: 1e-3 }, gain: { min: 60 } }, higherIsBetter: { gain: true } });
  const row = (k: string) => cmp.rows.find((r) => r.name === k)!;
  assert.ok(Math.abs(row("vos").pct - 0.2) < 1e-9, `vos moved 2 µV of a ±1 mV window: ${row("vos").pct} %`);
  assert.ok(Math.abs(row("gain").pct + 5) < 1e-9);
});

test("parasitic ranking: a net that moves an offset by 4 µV ranks against the ±1 mV window, not the 1 µV offset", async () => {
  const { circuit } = cellOf("cs", [n("M1", "out", "in", "0"), p("M2", "out", "vb", "vdd"), ...["in", "vb"].map((x): PatchOp => ({ op: "add_part", kind: "pin", name: x, props: { dir: "in" } })), { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } }]);
  const layout = generateLayoutFromCell(circuit, { pdk });
  const pex = extractParasiticSubckt(circuit, layout, { pdk });
  // Before layout and with the laid-out devices alone 1 µV; with any one net's parasitics 5 µV.
  const caps = (c: typeof circuit) => (c.subcircuits ?? []).flatMap((x) => x.instances).filter((i) => "passive" in i && i.passive === "c").length;
  const measure = async (c: typeof circuit) => ({ vos: c.instances.some((i) => i.id === "PEX") && caps(c) ? 5e-6 : 1e-6 });
  const raw = await rankParasiticNets({ circuit, pex, pdk, measure, limit: 2, higherIsBetter: { vos: false } });
  const scaled = await rankParasiticNets({ circuit, pex, pdk, measure, limit: 2, higherIsBetter: { vos: false }, scales: specScales([{ name: "vos", min: -1e-3, max: 1e-3 }]) });
  assert.ok(raw.rows.length && raw.rows.every((r) => Math.abs(r.worstPct - 4) < 1e-9), JSON.stringify(raw.rows.map((r) => r.worstPct)));
  assert.ok(scaled.rows.every((r) => Math.abs(r.worstPct - 0.004) < 1e-9), JSON.stringify(scaled.rows.map((r) => r.worstPct)));
});

test("after layout, a block keeps its cell's ideal loads on its ports and rails, as before layout", () => {
  const { project } = cellOf("ota", [
    n("M1", "out", "in", "0"),
    p("M2", "out", "vb", "vdd"),
    { op: "add_part", kind: "cap", name: "CL", props: { value: "1p" }, connections: { p: "out", n: "0" } },
    { op: "add_part", kind: "res", name: "RF", props: { value: "100k" }, connections: { p: "in", n: "out" } },
    { op: "add_part", kind: "res", name: "RS", props: { value: "1k" }, connections: { p: "out", n: "x" } },
    { op: "add_part", kind: "cap", name: "CS", props: { value: "2p" }, connections: { p: "x", n: "0" } },
    { op: "add_part", kind: "pin", name: "in", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
    { op: "add_part", kind: "pin", name: "vb", props: { dir: "in" } },
  ]);
  const { circuit } = cellOf("tb", [
    { op: "add_part", kind: "block", name: "X1", props: { cell: "ota" }, connections: { in: "a", out: "b", vb: "0" } },
    { op: "add_part", kind: "vsource", name: "VA", props: { dc: 1 }, connections: { p: "a", n: "0" } },
  ], project);
  // Before layout the block is its whole schematic, loads and feedback included.
  const sub = circuit.subcircuits!.find((s) => /ota/i.test(s.name))!;
  assert.deepEqual(sub.instances.map((i) => i.id).sort(), ["CL", "CS", "M1", "M2", "RF", "RS"]);
  // The block's output reaches nothing else in the testbench, yet its loads need it brought out.
  const ports = backAnnotatePorts(circuit);
  assert.deepEqual([...ports].sort(), ["a", "b"]);
  // After: the extraction stands for the layout, which holds only the transistors; the ideal parts come back on the parent's nets.
  const post = backAnnotate(circuit, { name: "tb_pex", ports, spice: `.subckt tb_pex ${ports.join(" ")}\n.ends tb_pex` });
  const kept = post.instances.filter((i) => i.id.startsWith("X1_")) as { id: string; conn: Record<string, string> }[];
  assert.deepEqual(kept.map((i) => [i.id, i.conn.p, i.conn.n]).sort(), [["X1_CL", "b", "0"], ["X1_CS", "X1_x", "0"], ["X1_RF", "a", "b"], ["X1_RS", "b", "X1_x"]]);
  assert.ok(!post.instances.some((i) => i.id === "X1"), "the block itself is the extraction now");
});

test("a testbench around a block whose saved layout has its pins on the W and E edges: composed and routed, DRC- and LVS-clean", () => {
  const { project } = cellOf("amp", [
    n("M1", "out", "in", "0", 4, 1, 2),
    p("M2", "out", "vb", "vdd", 8, 1, 2),
    ...["in", "vb"].map((x): PatchOp => ({ op: "add_part", kind: "pin", name: x, props: { dir: "in" } })),
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
  ]);
  const amp = project.cells.find((c) => c.name === "amp")!;
  const ampLayout = generateLayoutFromCell(toCircuit(amp, { pdk, project }).circuit, { pdk }, { pinEdges: { in: "W", vb: "W", out: "E" } });
  const top = Math.max(...ampLayout.pins.map((q) => q.y2));
  assert.ok(ampLayout.pins.some((q) => q.y2 !== top), "the block's pins are on its sides");
  const { circuit } = cellOf("tb", [
    { op: "add_part", kind: "block", name: "X1", props: { cell: "amp" }, connections: { in: "a", out: "b", vb: "c" } },
    { op: "add_part", kind: "vsource", name: "VA", props: { dc: 1 }, connections: { p: "a", n: "0" } },
    { op: "add_part", kind: "vsource", name: "VC", props: { dc: 2 }, connections: { p: "c", n: "0" } },
  ], project);
  const sub = circuit.subcircuits!.find((x) => /amp/i.test(x.name))!;
  const L = generateLayoutFromCell(circuit, { pdk }, { blockLayouts: { [sub.name]: { ...ampLayout, name: sub.name } } });
  assert.deepEqual(runDrc(L).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
  const lvs = runLvs(circuit, L, { pdk });
  assert.equal(lvs.verdict, "clean", lvs.summary);
  // Every port its own pin, not all on one spot.
  const spots = new Set(L.pins.map((q) => `${q.x1},${q.y1}`));
  assert.equal(spots.size, L.pins.length, JSON.stringify(L.pins.map((q) => [q.name, q.x1, q.y1])));
  // With a transistor of the cell's own beside it: the transistor becomes a block of its own, and the composer places both.
  const mixed = cellOf("tb2", [
    { op: "add_part", kind: "block", name: "X1", props: { cell: "amp" }, connections: { in: "a", out: "b", vb: "c" } },
    n("MX", "b", "c", "0"),
    { op: "add_part", kind: "pin", name: "b", props: { dir: "out" } },
    ...["a", "c"].map((x): PatchOp => ({ op: "add_part", kind: "pin", name: x, props: { dir: "in" } })),
  ], project).circuit;
  const M = generateLayoutFromCell(mixed, { pdk }, { blockLayouts: { [sub.name]: { ...ampLayout, name: sub.name } } });
  assert.ok((M.notes ?? []).some((x) => /^MX: laid out as the block XDEV .* beside X1/.test(x)), (M.notes ?? []).join("\n"));
  assert.ok(!(M.notes ?? []).some((x) => x.startsWith("Rows:")), (M.notes ?? []).join("\n"));
  assert.deepEqual(runDrc(M).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
  const lvs2 = runLvs(mixed, M, { pdk });
  assert.equal(lvs2.verdict, "clean", lvs2.summary);
});

test("a core in Tiny Tapeout's analog tile: the tapeout report's slot is the tile and the core's share of it", () => {
  const proj: Project = { ...empty(), cells: [inverterCell(pdk)] };
  const circuit = toCircuit(proj.cells[0], { pdk, project: proj }).circuit;
  const core = generateLayoutFromCell(circuit, { pdk });
  const harness = Object.keys(pdk.layout!.harnesses!)[0];
  const s = suggestHarnessConnections(core, pdk, harness);
  const L = placeInHarness(core, pdk, { harness, ...s }).layout;
  const bundle = buildTapeoutBundle({ layout: L, pdk, shuttle: "tiny-tapeout", circuit, project: "t" });
  const die = pdk.layout!.harnesses![harness].die;
  assert.equal(bundle.manifest.shuttle.dieWidth, (die[2] - die[0]) / 1000);
  assert.equal(bundle.manifest.shuttle.harness, pdk.layout!.harnesses![harness].label);
  assert.doesNotMatch(bundle.manifest.shuttle.name, /tile/, "the shuttle's own name, the harness apart");
  // The core's share of the tile, not the tile's own outline over itself.
  const coreArea = ((core.bbox.x2 - core.bbox.x1) / 1000) * ((core.bbox.y2 - core.bbox.y1) / 1000);
  const tile = ((die[2] - die[0]) / 1000) * ((die[3] - die[1]) / 1000);
  assert.ok(Math.abs(bundle.manifest.dieArea.utilization - coreArea / tile) < 0.02 * (coreArea / tile), `${bundle.manifest.dieArea.utilization} against ${coreArea / tile}`);
  // The area line gives the core's own size, so its share of the tile adds up.
  assert.ok(Math.abs(bundle.manifest.dieArea.width - (core.bbox.x2 - core.bbox.x1) / 1000) < 1, `${bundle.manifest.dieArea.width}`);
  assert.match(bundle.markdownReport, /\| Core area \| /);
  // Another shuttle than the harness's: its own slot.
  const other = buildTapeoutBundle({ layout: L, pdk, shuttle: "waferspace", circuit, project: "t" });
  assert.equal(other.manifest.shuttle.harness, undefined);
});

test("LDE: the fingers of a 2D modgen's two rows are not each other's neighbours", () => {
  const { circuit } = cellOf("pair", [
    n("M1", "on", "inp", "tail", 16, 1, 4),
    n("M2", "op", "inn", "tail", 16, 1, 4),
    { op: "add_part", kind: "pin", name: "op", props: { dir: "out" } },
    { op: "add_part", kind: "pin", name: "on", props: { dir: "out" } },
    { op: "add_part", kind: "pin", name: "inp", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "inn", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "tail", props: { dir: "in" } },
  ]);
  const sdOf = (pattern: string) => {
    const cons = [{ id: "PAIR", kind: "matched-group", devices: ["M1", "M2"], pattern, dummies: true }] as LayoutConstraint[];
    const layout = generateLayoutFromCell(circuit, { pdk }, { layoutConstraints: cons });
    const lde = extractLde(layout, extractLayout(layout, { pdk }));
    for (const d of lde) assert.ok(d.sd >= 0, `${pattern} ${d.device}: sd ${d.sd}`);
    return Object.fromEntries(lde.filter((d) => d.device === "M1" || d.device === "M2").map((d) => [d.device, d.sd]));
  };
  const two = sdOf("common-centroid-2d"), one = sdOf("common-centroid-1d");
  // The spacing between a device's neighbouring fingers in its own row: the same as in one row.
  assert.ok(two.M1 > 0 && two.M2 > 0, JSON.stringify(two));
  assert.deepEqual(two, one);
});

test("MCP: an argument in the wrong shape is refused before the tool runs, saying the shape", async () => {
  assert.deepEqual(badShapeArgs({ type: "string" }, ["drc-klayout"], "check"), ["check = a list (give one string)"]);
  assert.equal(badShapeArgs({ type: "string" }, "drc-klayout,lvs-klayout").length, 0);
  assert.deepEqual(badShapeArgs({ type: "object", properties: { a: { type: "number" } } }, { a: [1, 2] }), ["a = a list (give one number)"]);
  // An object where one value is asked for is the tool's to read: an AC source's {mag, phase}, a set_analyses {on: false}.
  assert.deepEqual(badShapeArgs({ type: "object", properties: { ac: { type: "number" } } }, { ac: { mag: 1, phase: 180 } }), []);
  assert.deepEqual(badShapeArgs({ type: "array", items: { type: "string" } }, ["x", ["y"]], "nets"), ["nets[1] = a list (give one string)"]);
  // A point as [x, y] where the schema has {x, y}: the tool reads both.
  assert.deepEqual(badShapeArgs({ type: "object", properties: { x: { type: "number" } } }, [1, 2]), []);
  const { project } = cellOf("inv", PAIR_AMP);
  const server = await createMcpServer({ project, appLink: false, log: () => {} } as never);
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "harness", arguments: { op: "place", cell: "inv", check: ["drc-klayout", "lvs-klayout"] } } } as JsonRpcMessage)) as { result?: { isError?: boolean; content: { text: string }[] }; error?: { message: string } };
  const text = r.error?.message ?? r.result!.content[0].text;
  assert.ok(r.error || r.result!.isError, text);
  assert.match(text, /check = a list \(give one string\)/);
  assert.match(text, /Nothing was changed/);
  const unknown = (await handleJsonRpc(server, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "harness", arguments: { op: "place", cell: "inv", check: "drc-klayout, nope" } } } as JsonRpcMessage)) as { result?: { isError?: boolean; content: { text: string }[] }; error?: { message: string } };
  assert.match(unknown.error?.message ?? unknown.result!.content[0].text, /has no "nope" check\. Its checks: /);
});

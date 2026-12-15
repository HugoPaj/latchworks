// Fixes from taking an IHP SG13G2 3-bit R-2R DAC (rppd resistors in one common-centroid group,
// with dummies) through MCP, the PVT and mismatch runs, layout, a pad ring, every foundry deck,
// the tapeout bundle and a post-layout run:
// - its 77 µm resistors were drawn straight in a row, an 801 × 5 µm strip, and the pad ring round
//   it a 1432 × 644 µm die the shuttle refuses; the precheck said to spread the pads, which cannot
//   help: the generator now says to fold them, and the precheck names the core when no pad plan fits;
// - regenerating a chip's layout dropped its pad ring without a word: the new core goes back in it
//   (with a pad moved to the side its pin now faces, when the new core brings the pin out elsewhere);
// - the layout constraints of a chip were checked on the ring, so every device was "not in the layout";
// - a core that uses no supply (a resistor ladder) could not have a pad ring at all;
// - an interdigitated group of one-unit passives gave no reason why it was drawn one by one;
// - a constraint check on a layout older than its schematic did not say so;
// - simulating an empty cell failed with "Bad raw file header";
// - `tolerance` for a settling spec's `at` was taken for `to`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject } from "../core/agent-ops.ts";
import { layoutCore, layoutCoreOrSelf, residePads, rewrapCore } from "../core/chip-rewrap.ts";
import { harnessesOf, placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { runTapeoutPrecheck } from "../core/digital-flow.ts";
import { checkLayoutConstraints, generateLayoutFromCell, runDrc, runLvs } from "../core/layout.ts";
import { oneUnitFix, type LayoutConstraint } from "../core/layout-constraints.ts";
import { layoutCircuit } from "../core/model/circuit.ts";
import type { Project } from "../core/model/types.ts";
import type { Circuit } from "../core/netlist.ts";
import { chipCore, chipPadRequests, generatePadRing, suggestPads } from "../core/pad-ring.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";
import { TOOL_SCHEMAS, unknownArgKeys } from "../tools/mcp-schemas.ts";
import { planRuns } from "../app/src/model/run.ts";

const ihp = loadPdk("ihp-sg13g2");

const R = (id: string, p: string, n: string, m = 1) => ({ id, device: "rppd", conn: { p, n, b: "0" }, params: { w: 1, l: 77.1, m } });
const dac: Circuit = {
  format: "latchworks.circuit/0",
  name: "dac",
  ground: "0",
  globals: [],
  ports: ["b0", "b1", "b2", "out"],
  instances: [R("RT", "n0", "0"), R("R0", "b0", "n0"), R("R1", "b1", "n1"), R("R2", "b2", "out"), R("RS1", "n0", "n1", 2), R("RS2", "n1", "out", 2)],
  analyses: [],
};
const ids = dac.instances.map((i) => i.id);
const MG: LayoutConstraint = { id: "MG1", kind: "matched-group", devices: ids, pattern: "common-centroid-1d", dummies: true };
const folded: LayoutConstraint[] = [MG, ...ids.map((d, i): LayoutConstraint => ({ id: `DEV${i + 1}`, kind: "device", device: d, folds: 4 }))];
const strip = generateLayoutFromCell(dac, { pdk: ihp }, { ports: dac.ports, layoutConstraints: [MG] });
const square = generateLayoutFromCell(dac, { pdk: ihp }, { ports: dac.ports, layoutConstraints: folded });
const size = (l: { bbox: { x1: number; y1: number; x2: number; y2: number } }) => [(l.bbox.x2 - l.bbox.x1) / 1000, (l.bbox.y2 - l.bbox.y1) / 1000];

test("long resistors drawn straight into a strip: the generator says to fold them, and folded the block is squarer, clean", () => {
  const [w, h] = size(strip);
  assert.ok(w > 6 * h, `the case this covers: a strip, ${w} × ${h} µm`);
  assert.ok(strip.notes.some((n) => /drawn straight \(up to 77\.1 µm long\).*strip\. Fold them.*folds 4 on each \(legs of about 19\.3 µm\)/.test(n)), strip.notes.join("\n"));
  const [fw, fh] = size(square);
  assert.ok(fw < 3 * fh && fw * fh < w * h * 2, `${fw} × ${fh} µm`);
  assert.ok(!square.notes.some((n) => n.includes("drawn straight")), square.notes.join("\n"));
  assert.deepEqual(runDrc(square).map((v) => `${v.rule}: ${v.message}`), []);
  assert.ok(runLvs(dac, square, { pdk: ihp }).clean);
  // Short resistors of many units in a row make a long box too, but folding a 5 µm unit is no help: no note.
  const short: Circuit = { ...dac, instances: dac.instances.map((i) => ({ ...i, params: { w: 1, l: 5, m: 8 } })) };
  const row = generateLayoutFromCell(short, { pdk: ihp }, { ports: dac.ports, layoutConstraints: [MG] });
  const [rw, rh] = size(row);
  assert.ok(rw > 6 * rh, `the case this covers: a long row, ${rw} × ${rh} µm`);
  assert.ok(!row.notes.some((n) => n.includes("drawn straight")), row.notes.join("\n"));
});

test("a core with no supply gets a pad ring, its supply pad powering the ring alone; a core on a supply with no pin is still refused", () => {
  const ring = generatePadRing(strip, ihp, { pads: suggestPads(strip, ihp) });
  assert.ok(ring.notes.some((n) => /^The core uses no supply, so the Core supply \(vdd\) pad on the \w+ \(\w+\) side powers the ring's vdd rail only/.test(n)), ring.notes.join("\n"));
  assert.ok(runLvs(dac, ring.layout, { pdk: ihp }).clean);
  // A PMOS on vdd whose layout has lost its vdd pin: tying the ring's supply pad would leave it out.
  const inv: Circuit = { format: "latchworks.circuit/0", name: "inv", ground: "0", globals: ["vdd"], ports: ["a", "y"], instances: [{ id: "MP", device: "sg13_lv_pmos", conn: { d: "y", g: "a", s: "vdd", b: "vdd" }, params: { w: 2, l: 0.13, ng: 1, m: 1 } }, { id: "MN", device: "sg13_lv_nmos", conn: { d: "y", g: "a", s: "0", b: "0" }, params: { w: 1, l: 0.13, ng: 1, m: 1 } }], analyses: [] };
  const core = generateLayoutFromCell(inv, { pdk: ihp }, { ports: inv.ports });
  const pads = suggestPads(core, ihp);
  const pinless = { ...core, pins: core.pins.filter((p) => p.net !== "vdd"), ports: core.ports.filter((p) => p !== "vdd") };
  assert.throws(() => generatePadRing(pinless, ihp, { pads }), /ties the core's supply, but the core has no supply port/);
  // Transistors on a supply named otherwise (vbat), with no pin for it: refused all the same, not left untied.
  const bat: Circuit = { ...inv, globals: ["vbat"], instances: inv.instances.map((i) => ({ ...i, conn: Object.fromEntries(Object.entries((i as { conn: Record<string, string> }).conn).map(([k, v]) => [k, v === "vdd" ? "vbat" : v])) })) as Circuit["instances"] };
  const batCore = generateLayoutFromCell(bat, { pdk: ihp }, { ports: bat.ports });
  const noBat = { ...batCore, pins: batCore.pins.filter((p) => p.net !== "vbat"), ports: batCore.ports.filter((p) => p !== "vbat") };
  assert.throws(() => generatePadRing(noBat, ihp, { pads }), /ties the core's supply, but the core has no supply port/);
});

test("a regenerated core goes back in its harness, wired as before; one-unit wording names parallel units for anything but a resistor", () => {
  const gf = loadPdk("gf180mcu");
  const inv: Circuit = { format: "latchworks.circuit/0", name: "inv", ground: "0", globals: ["vdd"], ports: ["a", "y"], instances: [{ id: "MP", device: "pfet_03v3", conn: { d: "y", g: "a", s: "vdd", b: "vdd" }, params: { w: 4, l: 0.5, nf: 1, m: 1 } }, { id: "MN", device: "nfet_03v3", conn: { d: "y", g: "a", s: "0", b: "0" }, params: { w: 2, l: 0.5, nf: 1, m: 1 } }], analyses: [] };
  const core = generateLayoutFromCell(inv, { pdk: gf }, { ports: inv.ports });
  const [info] = harnessesOf(gf);
  const placed = placeInHarness(core, gf, { harness: info.id, ...suggestHarnessConnections(core, gf, info.id) }).layout;
  const wider = generateLayoutFromCell({ ...inv, instances: inv.instances.map((i) => ({ ...i, params: { ...(i as { params: Record<string, number> }).params, w: 8 } })) as Circuit["instances"] }, { pdk: gf }, { ports: inv.ports });
  const r = rewrapCore(placed, wider, gf)!;
  assert.equal(r.wrapped, true, r.note);
  assert.match(r.note, /placed there again, wired as before/);
  assert.deepEqual(r.layout.harness!.connections, placed.harness!.connections);
  assert.equal(layoutCore(r.layout), wider);
  assert.ok(runLvs({ ...inv, instances: inv.instances.map((i) => ({ ...i, params: { ...(i as { params: Record<string, number> }).params, w: 8 } })) as Circuit["instances"] }, r.layout, { pdk: gf }).clean);
  // A broken wrapper says what to do instead of being checked as an empty cell.
  const broken = { ...placed, refs: [] };
  assert.throws(() => layoutCore(broken), /lost its core placement .* Generate the harness placement again/);
  assert.equal(layoutCoreOrSelf(broken), broken);
  assert.match(oneUnitFix("npn"), /two or more equal units in parallel \(m\)/);
  assert.match(oneUnitFix("resistor"), /in series or parallel/);
});

test("a chip whose core is too long for the shuttle: the precheck names the core, not the pads; a regenerated core goes back in the same ring", () => {
  const ring = generatePadRing(strip, ihp, { pads: suggestPads(strip, ihp) });
  const area = (l: typeof ring.layout) => runTapeoutPrecheck({ template: "ihp-mpw", layout: l, pdk: ihp, drc: [], gds: new Uint8Array(0) }).items.find((i) => i.id === "area")!;
  const before = area(ring.layout);
  assert.equal(before.status, "fail");
  assert.match(before.detail, /Its core is 801\.2 × 4\.7 µm: with the ring round it the die is at least \d+ × \d+ µm before any pad, so no pad plan fits\. Make the core smaller or squarer \(fold long resistors/);
  // The folded core, regenerated, goes back in the chip's ring with the same pads.
  const r = rewrapCore(ring.layout, square, ihp)!;
  assert.equal(r.wrapped, true, r.note);
  assert.match(r.note, /^The cell's layout was a chip: the new core is in the same pad ring \(8 pads, as before\)/);
  assert.deepEqual(r.layout.chip!.pads.map((p) => `${p.side}:${p.kind}`), ring.layout.chip!.pads.map((p) => `${p.side}:${p.kind}`));
  assert.equal(layoutCore(r.layout), chipCore(r.layout));
  assert.ok(runLvs(dac, r.layout, { pdk: ihp }).clean);
  // (The ring itself is DRC-clean in test/pad-ring.test.ts.)
  // Spread round the die instead, it fits; a die too big only for its pads would say to spread them.
  const spread = generatePadRing(square, ihp, { pads: suggestPads(square, ihp) });
  assert.equal(area(spread.layout).status, "pass", area(spread.layout).detail);
  // A new core the old ring cannot take (a pad's net is no longer a pin) stands alone, with why.
  const lost = generateLayoutFromCell(dac, { pdk: ihp }, { ports: ["b0", "b1", "out"], layoutConstraints: folded });
  const alone = rewrapCore(ring.layout, lost, ihp)!;
  assert.equal(alone.wrapped, false);
  assert.equal(alone.layout, lost);
  assert.match(alone.note, /its pad ring does not fit the new core .* Generate the pad ring again \(pad_ring\)/);
  // Not a chip, nothing to put back.
  assert.equal(rewrapCore(square, strip, ihp), undefined);
  assert.equal(layoutCore(square), square);
});

test("re-siding the pads: a supply pad stays on its side, a pad of the user's own kind follows its net, the planner's order is kept", () => {
  const pads = [
    { side: "S", kind: "vdd" },
    { side: "N", kind: "vdd" },
    { side: "N", kind: "io_in", net: "en" },
    { side: "S", kind: "analog", net: "a" },
    { side: "S", kind: "analog", net: "b" },
  ] as const;
  // The plan lists the two supply pads the other way round, puts en (as an analog pad) south and
  // swaps a and b along the south side.
  const planned = [
    { side: "N", kind: "vdd" },
    { side: "S", kind: "analog", net: "b" },
    { side: "S", kind: "analog", net: "a" },
    { side: "S", kind: "analog", net: "en" },
    { side: "S", kind: "vdd" },
  ] as const;
  const r = residePads([...pads], [...planned]);
  assert.deepEqual(r.pads.map((p) => `${p.side}:${p.kind}:${p.net ?? ""}`), ["N:vdd:", "S:analog:b", "S:analog:a", "S:io_in:en", "S:vdd:"]);
  assert.deepEqual(r.changed, ["the en pad (N to S)"]);
  // A supply pad that stays is not taken by an earlier one moving: one move, not two.
  const two = residePads([{ side: "N", kind: "vdd" }, { side: "S", kind: "vdd" }], [{ side: "E", kind: "vdd" }, { side: "N", kind: "vdd" }]);
  assert.deepEqual(two.changed, ["a vdd pad (S to E)"]);
  assert.deepEqual(two.pads.map((p) => p.side), ["E", "N"]);
});

test("a core regenerated on another floorplan, its output now on the other edge: the same pads, that one moved", () => {
  const ops = [
    ...["inp", "inn", "vb"].map((n) => ({ op: "add_part", kind: "pin", name: n, props: { dir: "in" }, connections: { p: n } })),
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" }, connections: { p: "out" } },
    { op: "add_device", name: "M1", device: "sg13_lv_nmos", params: { w: 2, l: 0.5 }, connections: { d: "x", g: "inp", s: "tail", b: "0" } },
    { op: "add_device", name: "M2", device: "sg13_lv_nmos", params: { w: 2, l: 0.5 }, connections: { d: "out", g: "inn", s: "tail", b: "0" } },
    { op: "add_device", name: "M3", device: "sg13_lv_pmos", params: { w: 4, l: 0.5 }, connections: { d: "x", g: "x", s: "vdd", b: "vdd" } },
    { op: "add_device", name: "M4", device: "sg13_lv_pmos", params: { w: 4, l: 0.5 }, connections: { d: "out", g: "x", s: "vdd", b: "vdd" } },
    { op: "add_device", name: "M5", device: "sg13_lv_nmos", params: { w: 4, l: 0.5 }, connections: { d: "tail", g: "vb", s: "0", b: "0" } },
  ];
  const made = patchProject({ format: "latchworks.project/0", name: "ota", pdk: { id: ihp.id, version: ihp.version }, corner: ihp.simulator.ngspice.defaultCorner, cells: [] }, "ota", ops as never, ihp);
  assert.equal(made.ok, true, made.errors.join("; "));
  const circuit = layoutCircuit(made.project.cells[0], { pdk: ihp, project: made.project }).circuit;
  const row = generateLayoutFromCell(circuit, { pdk: ihp }, { ports: circuit.ports, floorplan: "row" });
  const ring = generatePadRing(row, ihp, { pads: suggestPads(row, ihp) });
  const rows2 = generateLayoutFromCell(circuit, { pdk: ihp }, { ports: circuit.ports, floorplan: "2d-rows" });
  assert.throws(() => generatePadRing(rows2, ihp, { pads: chipPadRequests(ring.layout, ihp) }), /out pin can only be reached from the south/);
  const r = rewrapCore(ring.layout, rows2, ihp)!;
  assert.equal(r.wrapped, true, r.note);
  assert.match(r.note, /a ring of the same 8 pads .*the out pad \(N to S\).*each moved to the side its pin now faces/);
  assert.deepEqual(r.layout.chip!.pads.map((p) => p.kind).sort(), ring.layout.chip!.pads.map((p) => p.kind).sort());
  assert.equal(runDrc(r.layout).length, 0);
  assert.ok(runLvs(circuit, r.layout, { pdk: ihp }).clean);
});

test("an interdigitated group of one-unit passives says why it is drawn one by one, in the note and the check's fix", () => {
  const idg: LayoutConstraint = { id: "MG1", kind: "matched-group", devices: ["RT", "R0"], pattern: "interdigitated" };
  const l = generateLayoutFromCell(dac, { pdk: ihp }, { ports: dac.ports, layoutConstraints: [idg] });
  assert.ok(l.notes.some((n) => /^MG1: one unit each cannot interleave: make each resistor of two or more equal units in series or parallel.*Its devices are drawn one by one\.$/.test(n)), l.notes.join("\n"));
  const f = checkLayoutConstraints(l, [idg]);
  assert.ok(f.some((x) => /one unit each cannot interleave: make each resistor of two or more equal units/.test(x.fix ?? "")), JSON.stringify(f));
});

let nextId = 1;
const call = async (server: McpServer, name: string, args: Record<string, unknown>) => {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage)) as { result: { isError?: boolean; content: { text?: string }[]; structuredContent?: Record<string, unknown> } };
  if (!r.result) throw new Error(`${name}: ${JSON.stringify(r)}`);
  return r.result;
};
const text = (r: { content: { text?: string }[] }) => r.content.map((c) => c.text ?? "").join("\n");

const dacProject = (): Project => {
  const empty: Project = { format: "latchworks.project/0", name: "r2r", pdk: { id: ihp.id, version: ihp.version }, corner: ihp.simulator.ngspice.defaultCorner, cells: [] };
  const ops = [
    ...dac.instances.map((i) => ({ op: "add_device", name: i.id, device: "rppd", params: i.params, connections: i.conn })),
    ...dac.ports!.map((p) => ({ op: "add_part", kind: "pin", name: p, props: { dir: p === "out" ? "out" : "in" } })),
  ];
  return patchProject(empty, "dac", ops as never, ihp, { allowErrors: true }).project;
};

test("mcp: a chip's constraints are its core's, regenerating keeps the ring, and a schematic changed since says the findings are stale", async () => {
  const server = await createMcpServer({ project: dacProject(), log: () => {} });
  assert.ok(!(await call(server, "set_layout_constraints", { cell: "dac", action: "add", constraints: [MG] })).isError);
  assert.ok(!(await call(server, "generate_and_verify_layout", { cell: "dac", pex: false, save: true })).isError);
  const ring = await call(server, "pad_ring", { cell: "dac", op: "generate", save: true });
  assert.ok(!ring.isError, text(ring));
  // Checked on the core inside the ring: every device is there.
  const got = await call(server, "get_layout_constraints", { cell: "dac" });
  assert.doesNotMatch(text(got), /not in the layout/);
  assert.equal((got.structuredContent!.layout as { stale?: string }).stale, undefined);
  // Folded and regenerated, the core goes back in the ring.
  assert.ok(!(await call(server, "set_layout_constraints", { cell: "dac", action: "add", constraints: folded.slice(1) })).isError);
  const gen = await call(server, "generate_and_verify_layout", { cell: "dac", pex: false, save: true });
  const lay = gen.structuredContent!.layout as { placedIn?: string; widthUm: number };
  assert.match(lay.placedIn ?? "", /same pad ring/);
  assert.ok(lay.widthUm < 100, "the core's own size is reported");
  assert.equal((gen.structuredContent!.lvs as { clean: boolean }).clean, true);
  // The schematic changed since the layout: the constraint findings say they are of the layout as drawn.
  assert.ok(!(await call(server, "patch_schematic", { cell: "dac", ops: [{ op: "set_params", name: "R0", params: { l: 60 } }] })).isError);
  const stale = await call(server, "get_layout_constraints", { cell: "dac" });
  assert.match((stale.structuredContent!.layout as { stale?: string }).stale ?? "", /^The layout differs from the schematic \(.*\), so these findings are of the layout as drawn\./);
});

test("an empty cell is refused before the simulator runs, with what to do", () => {
  const empty: Project = { format: "latchworks.project/0", name: "e", pdk: { id: ihp.id, version: ihp.version }, corner: ihp.simulator.ngspice.defaultCorner, cells: [] };
  const { project, cell } = patchProject(empty, "top", [], ihp, { allowErrors: true });
  assert.throws(() => planRuns(cell, { pdk: ihp, project }, {}), /^Error: top has nothing to simulate: place devices, sources or blocks in it/);
});

test("a key named in a property's description points there; a two-letter name inside the key does not", () => {
  const schema = TOOL_SCHEMAS.set_specs.inputSchema;
  const [msg] = unknownArgKeys(schema, { cell: "top", upsert: [{ name: "s", kind: "settle", signal: "out", tolerance: 1 }] });
  assert.equal(msg, "upsert[0].tolerance (did you mean upsert[0].at?)");
  // Only a property of the value's type: a list of specs is not the test bench's name.
  assert.doesNotMatch(unknownArgKeys(schema, { cell: "top", specs: [] }).join("\n"), /did you mean/);
  // A near spelling still wins over a description.
  assert.match(unknownArgKeys(schema, { cell: "top", upsert: [{ name: "s", kind: "settle", signl: "out" }] })[0], /did you mean upsert\[0\]\.signal\?/);
});

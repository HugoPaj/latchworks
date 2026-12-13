// Layout hierarchy on every PDK package: blocks of a schematic become placed sub-cells, DRC,
// LVS and parasitic extraction see through them, placements move, rotate and mirror on the
// grid and stay clean, and GDS keeps one structure per cell with references (and reads back).
// No simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { chipScope } from "../core/chip-parts.ts";
import { readGds } from "../core/gds.ts";
import {
  computeRatsnest,
  exportGds,
  extractLayout,
  flatDeviceInstances,
  flattenLayout,
  gdsToLayout,
  generateLayoutFromCell,
  layoutToGds,
  refBounds,
  refPoint,
  routeOpenNets,
  runDrc,
  runLvs,
  type LayoutCell,
} from "../core/layout.ts";
import { alignItems, distributeItems, itemBox, type LayoutItem } from "../core/layout-edit.ts";
import { pinsOffTop } from "../core/layout-generate.ts";
import { arrayRef, defaultRefPitch, editRef, placementBeside, flipRef, freeRefId, hierarchyDepth, moveRef, placeSubcell, refAt, refsInside, removeRef, rotateRef, updateSubcell } from "../core/layout-hierarchy.ts";
import { extractParasiticSubckt } from "../core/pex.ts";
import type { Circuit } from "../core/netlist.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { createMcpServer, handleJsonRpc } from "../tools/mcp-server.ts";
import { readProjectDir, runCli, writeProjectDir } from "../tools/cli.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));

/** The starter NAND2 test bench (a NAND2 used as block X1), as a circuit. */
function bench(pdk: Pdk): Circuit {
  const nand = nand2Cell(pdk);
  const cell = nand2BenchCell(nand);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [nand, cell] };
  return toCircuit(cell, { pdk, project }).circuit;
}

/** Two NAND2 blocks in a chain driving an inverter made of the parent's own transistors. */
function chainOfBlocks(pdk: Pdk): Circuit {
  const b = bench(pdk);
  const inv = toCircuit(inverterCell(pdk), { pdk, project: { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: "tt", cells: [] } }).circuit;
  const own = inv.instances.filter((i) => "device" in i).map((i) => ({ ...i, conn: Object.fromEntries(Object.entries((i as { conn: Record<string, string> }).conn).map(([k, v]) => [k, v === "in" ? "y2" : v === "out" ? "z" : v])) }));
  const sub = b.subcircuits![0];
  return {
    ...b,
    name: "chain",
    ports: ["a", "b", "c", "z"],
    instances: [{ id: "X1", block: sub.name, nets: ["a", "b", "y1"] }, { id: "X2", block: sub.name, nets: ["y1", "c", "y2"] }, ...own] as Circuit["instances"],
  };
}

const sortedBoxes = (l: LayoutCell) => flattenLayout(l).shapes.filter((s) => s.layer !== "BOUNDARY").map((s) => `${s.layer}:${s.x1},${s.y1},${s.x2},${s.y2}`).sort();

for (const pdk of PDKS) {
  test(`[${pdk.id}] a block becomes a placed sub-cell; DRC, LVS and PEX see through it`, () => {
    const circuit = bench(pdk);
    const layout = generateLayoutFromCell(circuit, { pdk }, { ports: ["y"], name: "bench" });
    assert.equal(layout.refs?.length, 1);
    assert.equal(layout.refs![0].id, "X1");
    assert.equal(layout.devices.length, 0, "the parent itself has no devices: they are in the sub-cell");
    const child = layout.library![layout.refs![0].cell];
    assert.ok(child.devices.length === 4 && child.shapes.length > 20);
    assert.deepEqual(runDrc(layout), []);
    const lvs = runLvs(circuit, layout, { pdk });
    assert.equal(lvs.verdict, "clean", lvs.summary);
    assert.deepEqual(lvs.matchedDevices.map((m) => m.schematic).sort(), ["X1/M1", "X1/M2", "X1/M3", "X1/M4"]);
    // The block's private net keeps its own name under the instance.
    assert.ok(extractLayout(layout).nets.some((n) => n.name === "X1/n1"), "X1/n1 is a net of its own");
    const pex = extractParasiticSubckt(circuit, layout, { pdk });
    assert.ok(pex.stats.resistors > 0 && pex.stats.capacitors > 0);
    assert.match(pex.spice, /^XX1_M1 /m, "devices inside the block are extracted with their path");
    assert.match(pex.spice, /\* LVS clean/);

    // Breaking the sub-cell is seen in the parent: take M3's gate away.
    const broken = { ...child, shapes: child.shapes.filter((s) => !(s.layer === "POLY" && s.device === "M3")) };
    const parentBroken = updateSubcell(layout, broken);
    assert.notEqual(runLvs(circuit, parentBroken, { pdk }).verdict, "clean", "LVS sees a change inside the sub-cell");
  });

  test(`[${pdk.id}] two blocks and the parent's own transistors: clean, and each block's nets apart`, () => {
    const circuit = chainOfBlocks(pdk);
    const layout = generateLayoutFromCell(circuit, { pdk }, { ports: circuit.ports, name: "chain" });
    assert.deepEqual(layout.refs!.map((r) => r.id), ["X1", "X2"]);
    assert.equal(Object.keys(layout.library!).length, 1, "one definition placed twice");
    assert.equal(layout.devices.length, 2);
    assert.deepEqual(runDrc(layout), []);
    const lvs = runLvs(circuit, layout, { pdk });
    assert.equal(lvs.verdict, "clean", lvs.summary);
    assert.equal(lvs.counts.schematicDevices, 10);
    const nets = extractLayout(layout).nets.map((n) => n.name);
    for (const n of ["X1/n1", "X2/n1", "y1", "y2", "z"]) assert.ok(nets.includes(n), `${n} in ${nets.join(", ")}`);
    // For the foundry tools a net the parent names with its own pin is named once: the placed
    // cells' labels on it would be more ports of one name, which Magic renames apart (vdd_uq1).
    const flat = flattenLayout(layout, { internalLabels: false });
    for (const net of new Set(layout.pins.map((p) => p.net))) {
      const own = layout.labels.filter((l) => l.text === net).length;
      assert.equal(flat.labels.filter((l) => l.text === net).length, own, `${net}: only the parent's own labels`);
    }
    // Swapping which nets X2 joins is an LVS error.
    const swapped = editRef(layout, "X2", { nets: { ...layout.refs![1].nets!, a: "c", b: "y1" } });
    assert.equal(runLvs(circuit, swapped, { pdk }).verdict, "mismatch");
  });

  test(`[${pdk.id}] placements move, rotate and mirror on the grid and stay DRC clean`, () => {
    const circuit = bench(pdk);
    const child = generateLayoutFromCell({ ...circuit, ...{ name: "nand", instances: circuit.subcircuits![0].instances, ports: circuit.subcircuits![0].ports } }, { pdk }, { name: "nand" });
    const empty: LayoutCell = { ...child, name: "top", shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], notes: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 } };
    const grid = child.rules.grid ?? 5;
    let { layout, id } = placeSubcell(empty, child, { x: 1003, y: -7 });
    assert.equal(id, "I1");
    assert.equal(freeRefId(layout), "I2");
    const r0 = layout.refs![0];
    assert.equal(r0.x % grid, 0);
    assert.equal(r0.y % grid, 0);
    assert.deepEqual(r0.nets, Object.fromEntries(child.ports.map((p) => [p, p])), "ports join the parent's nets of the same name");
    const flatCount = sortedBoxes(child).length;
    assert.equal(sortedBoxes(layout).length, flatCount);
    assert.deepEqual(runDrc(layout), []);
    assert.equal(hierarchyDepth(layout), 1);

    // Every orientation: same shapes, on the grid, clean; the footprint keeps its size.
    const size = (l: LayoutCell) => { const b = refBounds(l, l.refs![0])!; return [b.x2 - b.x1, b.y2 - b.y1]; };
    const [w, h] = size(layout);
    const seen = new Set<string>();
    let cur = layout;
    for (let k = 0; k < 8; k++) {
      cur = k === 4 ? flipRef(cur, id, "x") : rotateRef(cur, id);
      const r = cur.refs![0];
      seen.add(`${r.rot}${r.mirror ? "m" : ""}`);
      assert.deepEqual(size(cur).sort(), [w, h].sort());
      const flat = flattenLayout(cur);
      assert.ok(flat.shapes.every((s) => s.x1 % grid === 0 && s.y1 % grid === 0 && s.x2 % grid === 0 && s.y2 % grid === 0), "on the grid");
      assert.deepEqual(runDrc(cur), [], `DRC clean at ${r.rot}°${r.mirror ? " mirrored" : ""}`);
    }
    assert.equal(seen.size, 8, "all eight orientations were visited");
    // Four turns and two flips bring it back where it was.
    let back = layout;
    for (let k = 0; k < 4; k++) back = rotateRef(back, id);
    back = flipRef(flipRef(back, id, "y"), id, "y");
    assert.deepEqual(back.refs![0], layout.refs![0]);
    // Rotating 90°: a point of the cell goes where the transform says.
    assert.deepEqual(refPoint({ x: 10, y: 20, rot: 90, mirror: true }, 1, 2), { x: 12, y: 21 });

    const moved = moveRef(layout, id, 12, 23);
    assert.equal(moved.refs![0].x - r0.x, Math.round(12 / grid) * grid);
    const b = refBounds(moved, moved.refs![0])!;
    assert.equal(refAt(moved, { x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2 })?.id, id);
    assert.deepEqual(refsInside(moved, { x1: b.x1 - 1, y1: b.y1 - 1, x2: b.x2 + 1, y2: b.y2 + 1 }), [id]);
    assert.ok(moved.bbox.x2 >= b.x2 && moved.bbox.y2 >= b.y2, "the parent's box holds the placement");
    const two = placeSubcell(moved, child, { x: b.x2 + 20 * child.lambda, y: b.y1 }).layout;
    assert.deepEqual(runDrc(two), []);
    assert.equal(Object.keys(removeRef(two, "I1").library!).length, 1);
    assert.equal(removeRef(removeRef(two, "I1"), "I2").library, undefined, "the library empties with the last placement");

    assert.throws(() => placeSubcell(child, child, { x: 0, y: 0 }), /inside itself/);
    assert.throws(() => placeSubcell(layout, child, { x: 0, y: 0 }, { id: "I1" }), /already has an instance called I1/);
    assert.throws(() => moveRef(layout, "nope", 1, 1), /no placed cell called nope/);
    assert.throws(() => placeSubcell(empty, { ...child, pdk: "other" }, { x: 0, y: 0 }), /drawn for other/);
  });

  test(`[${pdk.id}] a cell placed beside another (Insert, Cell) is DRC clean as it lands`, () => {
    const circuit = bench(pdk);
    const child = generateLayoutFromCell({ ...circuit, ...{ name: "nand", instances: circuit.subcircuits![0].instances, ports: circuit.subcircuits![0].ports } }, { pdk }, { name: "nand" });
    const empty: LayoutCell = { ...child, name: "top", shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], notes: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 } };
    const one = placeSubcell(empty, child, { x: 0, y: 0 }).layout;
    const two = placeSubcell(one, child, placementBeside(one, child, 10 * one.lambda)).layout;
    assert.equal(two.refs!.length, 2);
    assert.ok(two.refs![1].x > two.refs![0].x, "to the right");
    assert.deepEqual(runDrc(two), [], "the two placements keep every layer's spacing");
    // A device whose N-well needs more than the rule from any other well (a high-voltage PMOS).
    const pmos = child.devices.find((d) => child.shapes.some((s) => s.layer === "NWELL" && s.x1 < d.bbox.x2 && d.bbox.x1 < s.x2 && s.y1 < d.bbox.y2 && d.bbox.y1 < s.y2));
    if (pmos) {
      // As much as the cell's own wells allow, so the cell stays clean alone.
      const wells = child.shapes.filter((s) => s.layer === "NWELL");
      const inner = wells.flatMap((a) => wells.map((b) => (a === b ? Infinity : Math.max(b.x1 - a.x2, b.y1 - a.y2, 0) || Infinity)));
      const rules = { ...child.rules, deviceWellSpacing: { ...child.rules.deviceWellSpacing, [pmos.device]: Math.min(3000, ...inner) } };
      const hv: LayoutCell = { ...child, rules };
      const top = placeSubcell({ ...empty, rules }, hv, { x: 0, y: 0 }).layout;
      assert.deepEqual(runDrc(placeSubcell(top, hv, placementBeside(top, hv, 10 * top.lambda)).layout), [], "beside: the device's well spacing is kept");
      const pitch = defaultRefPitch(top, "I1");
      assert.deepEqual(runDrc(arrayRef(top, "I1", 2, 2, pitch.x, pitch.y).layout), [], "array: the device's well spacing is kept");
    }
  });

  test(`[${pdk.id}] a placement arrays into rows and columns, and placed cells align and distribute`, () => {
    const circuit = bench(pdk);
    const child = generateLayoutFromCell({ ...circuit, ...{ name: "nand", instances: circuit.subcircuits![0].instances, ports: circuit.subcircuits![0].ports } }, { pdk }, { name: "nand" });
    const empty: LayoutCell = { ...child, name: "top", shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], notes: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 } };
    const grid = child.rules.grid ?? 5;
    const one = placeSubcell(empty, child, { x: 0, y: 0 }).layout;
    const pitch = defaultRefPitch(one, "I1");
    const out = child.ports.find((p) => !/^(0|vdd|vss|gnd)/i.test(p)) ?? child.ports[0];
    const arr = arrayRef(one, "I1", 2, 3, pitch.x, pitch.y, { nets: { [out]: `${out}_{i}` } });
    assert.equal(arr.layout.refs!.length, 6);
    assert.deepEqual(arr.added, ["I1_0_1", "I1_0_2", "I1_1_0", "I1_1_1", "I1_1_2"]);
    assert.equal(Object.keys(arr.layout.library!).length, 1, "every copy places the one library cell");
    assert.deepEqual(arr.layout.refs!.map((r) => r.nets![out]), [0, 1, 2, 3, 4, 5].map((i) => `${out}_${i}`), "each copy's own net");
    for (const r of arr.layout.refs!) assert.ok(r.x % grid === 0 && r.y % grid === 0, "on the grid");
    assert.equal(arr.layout.refs![5].x - arr.layout.refs![0].x, 2 * pitch.x);
    assert.equal(arr.layout.refs![5].y - arr.layout.refs![0].y, pitch.y);
    assert.deepEqual(runDrc(arr.layout), [], "the default pitch keeps the copies clean");
    const flat = extractLayout(flattenLayout(arr.layout));
    assert.equal(flat.devices.length, 6 * extractLayout(flattenLayout(one)).devices.length, "the copies are real instances");
    for (let i = 0; i < 6; i++) assert.ok(flat.nets.some((n) => n.name === `${out}_${i}`), `net ${out}_${i} in ${flat.nets.map((n) => n.name).join(" ")}`);
    // The copies without their own nets join the original's.
    assert.deepEqual(arrayRef(one, "I1", 1, 2, pitch.x, pitch.y).layout.refs![1].nets, one.refs![0].nets);
    assert.throws(() => arrayRef(one, "I1", 1, 1, pitch.x, pitch.y), /at least two copies/);
    assert.throws(() => arrayRef(one, "I1", 1, 2, 100, pitch.y), /the copies would overlap/);
    assert.throws(() => arrayRef(arr.layout, "I1", 1, 2, 4 * pitch.x, pitch.y, { name: "I1_0_1" }), /already has an instance called I1_0_1/);
    assert.throws(() => arrayRef(one, "nope", 1, 2, pitch.x, pitch.y), /no placed cell called nope/);

    // Align and distribute move placed cells like any other item.
    let three = placeSubcell(one, child, { x: pitch.x + 137, y: 4 * grid * 7 }).layout;
    three = placeSubcell(three, child, { x: 4 * pitch.x, y: -3 * grid * 5 }).layout;
    const items: LayoutItem[] = three.refs!.map((r) => ({ kind: "ref", id: r.id }));
    const box = (l: LayoutCell, id: string) => itemBox(l, { kind: "ref", id })!;
    const aligned = alignItems(three, items, "bottom");
    assert.deepEqual(new Set(aligned.refs!.map((r) => box(aligned, r.id).y1)).size, 1, "bottoms on one line");
    assert.equal(box(aligned, "I1").y1, Math.min(...three.refs!.map((r) => box(three, r.id).y1)));
    const spread = distributeItems(aligned, items, "x");
    const [a, b2, c] = ["I1", "I2", "I3"].map((id) => box(spread, id));
    assert.ok(Math.abs(b2.x1 - a.x2 - (c.x1 - b2.x2)) <= grid, "equal gaps");
    assert.deepEqual([box(spread, "I1").x1, box(spread, "I3").x2], [box(aligned, "I1").x1, box(aligned, "I3").x2], "the outer two stay");
    assert.deepEqual(runDrc(spread), []);
    assert.ok(spread.bbox.x2 >= c.x2, "the parent's box follows");
  });

  test(`[${pdk.id}] GDS keeps the hierarchy: one structure per cell, references with their orientation, and reads back`, () => {
    const circuit = chainOfBlocks(pdk);
    let layout = generateLayoutFromCell(circuit, { pdk }, { ports: circuit.ports, name: "chain" });
    layout = flipRef(rotateRef(layout, "X2"), "X2", "y");
    const lib = layoutToGds(layout, { pdk });
    assert.deepEqual(lib.cells.map((c) => c.name), ["cell_nand2", "chain"], "children first");
    const top = lib.cells[1];
    assert.equal(top.refs?.length, 2);
    const x2 = layout.refs!.find((r) => r.id === "X2")!;
    assert.deepEqual(top.refs![1], { cell: "cell_nand2", x: x2.x, y: x2.y, ...(x2.rot ? { angle: x2.rot } : {}), ...(x2.mirror ? { reflect: true } : {}) });
    const bytes = exportGds(layout, { pdk });
    const read = readGds(bytes);
    assert.deepEqual(read.cells.map((c) => c.name), ["cell_nand2", "chain"]);
    assert.equal(read.cells[1].refs?.length, 2);
    const back = gdsToLayout(bytes, pdk);
    assert.equal(back.name, "chain");
    assert.deepEqual(back.refs!.map((r) => [r.x, r.y, r.rot, !!r.mirror]), layout.refs!.map((r) => [r.x, r.y, r.rot, !!r.mirror]));
    // The same geometry through the hierarchy, on every layer the PDK writes to GDS.
    const written = new Set(sortedBoxes(back).map((s) => s.split(":")[0]));
    assert.deepEqual(sortedBoxes(back), sortedBoxes(layout).filter((s) => written.has(s.split(":")[0])));
    // Flattened for the foundry decks: one structure, the same mask shapes.
    const flat = layoutToGds(layout, { pdk, flatten: true });
    assert.equal(flat.cells.length, 1);
    assert.equal(flat.cells[0].refs, undefined);
    const count = (c: { boxes?: unknown[] }[]) => c.reduce((a, x) => a + (x.boxes?.length ?? 0), 0);
    assert.ok(count(flat.cells) >= count(lib.cells), "every structure's shapes are copied into the flat cell");
  });
}

test("the schematic is compared through its blocks: devices X1/M1, private nets X1/n1, ports joined", () => {
  const pdk = PDKS[0];
  const circuit = chainOfBlocks(pdk);
  const flat = flatDeviceInstances(circuit);
  assert.equal(flat.length, 10);
  const m3 = flat.find((d) => d.id === "X2/M3")!;
  assert.ok(Object.values(m3.conn).includes("X2/n1"));
  assert.ok(Object.values(m3.conn).includes("y1"), "X2's input a is the parent's y1");
  // A block whose subcircuit the circuit defines is on the chip; an ideal part inside it is a chip part without layout.
  assert.deepEqual(chipScope(circuit).chip, []);
  const sub = circuit.subcircuits![0];
  const withR: Circuit = { ...circuit, subcircuits: [{ ...sub, instances: [...sub.instances, { id: "R9", passive: "r", conn: { p: "y", n: "n1" }, value: 1000 }] as typeof sub.instances }] };
  assert.deepEqual(chipScope(withR).chip.map((p) => p.id), ["X1/R9", "X2/R9"]);
  assert.match(chipScope(withR).chip[0].fix, /X1\/R9/);
});

// ---------- placing cells by hand: MCP patch_layout and the CLI ----------

/** Two cells, each an inverter of its own: `unit` to place, and `top` to place it in. */
function twoCells(pdk: Pdk): Project {
  const inv = (i: string, o: string): PatchOp[] => [
    { op: "add_device", name: "M1", device: "nmos", params: {}, connections: { d: o, g: i, s: "0", b: "0" } },
    { op: "add_device", name: "M2", device: "pmos", params: {}, connections: { d: o, g: i, s: "vdd", b: "vdd" } },
    { op: "add_part", kind: "pin", name: i, props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: o, props: { dir: "out" } },
  ];
  let project: Project = { format: "latchworks.project/0", name: "place", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  for (const [name, ops] of [["top", inv("a", "y")], ["unit", inv("in", "out")]] as const) {
    const r = patchProject(project, name, ops, pdk);
    assert.equal(r.ok, true, r.errors.join("; "));
    project = r.project;
  }
  return project;
}

for (const pdk of PDKS) {
  test(`[${pdk.id}] MCP patch_layout places, arrays, aligns, distributes and removes sub-cells`, async () => {
    const server = await createMcpServer({ project: twoCells(pdk), log: () => {} });
    let n = 1;
    const patch = async (ops: Record<string, unknown>[], extra: Record<string, unknown> = {}) => {
      const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: n++, method: "tools/call", params: { name: "patch_layout", arguments: { cell: "top", ops, allowLvsRegression: true, ...extra } } })) as { result?: { structuredContent?: any } };
      assert.ok(r.result?.structuredContent, JSON.stringify(r));
      return r.result.structuredContent;
    };
    const digest = async () => ((await handleJsonRpc(server, { jsonrpc: "2.0", id: n++, method: "tools/call", params: { name: "inspect_layout_digest", arguments: { cell: "top" } } })) as { result: { structuredContent: any } }).result.structuredContent;
    const made = (await handleJsonRpc(server, { jsonrpc: "2.0", id: n++, method: "tools/call", params: { name: "generate_and_verify_layout", arguments: { cell: "top" } } })) as { result?: { isError?: boolean } };
    assert.ok(made.result && !made.result.isError, JSON.stringify(made).slice(0, 400));
    const d0 = await digest();
    const x0 = d0.cell.widthUm + 20, pitch = 60;
    const placed = await patch([
      { op: "place_cell", cell: "unit", at: [x0, 0], id: "U1", placementNets: { in: "y", out: "z0" } },
      { op: "array_placement", ref: "U1", rows: 1, cols: 3, pitchUm: [pitch, 0], placementNets: { out: "z{i}" }, namePattern: "U{i}b" },
    ]);
    assert.equal(placed.committed, true, JSON.stringify(placed));
    assert.equal(placed.after.drc, 0, JSON.stringify(placed.drc));
    assert.deepEqual(placed.ops[1].added, ["U1b", "U2b"]);
    let d = await digest();
    assert.deepEqual(d.refs.map((r: { id: string }) => r.id), ["U1", "U1b", "U2b"]);
    assert.deepEqual(d.refs.map((r: { nets: Record<string, string> }) => r.nets.out), ["z0", "z1", "z2"]);
    assert.ok(d.refs.every((r: { cell: string; nets: Record<string, string> }) => r.cell === "unit" && r.nets.in === "y"));
    // Move one off the row and off the pitch, then bring the three back with align and distribute.
    const tidy = await patch([
      { op: "move", ref: "U1b", dx: -7, dy: 9 },
      { op: "align", items: ["U1", "U1b", "U2b"], mode: "bottom" },
      { op: "distribute", items: ["U1", "U1b", "U2b"], axis: "x" },
    ]);
    assert.equal(tidy.committed, true, JSON.stringify(tidy));
    d = await digest();
    const boxes = d.refs.map((r: { bboxUm: number[] | { x1: number; y1: number; x2: number; y2: number } }) => (Array.isArray(r.bboxUm) ? { x1: r.bboxUm[0], y1: r.bboxUm[1], x2: r.bboxUm[2], y2: r.bboxUm[3] } : r.bboxUm));
    assert.equal(new Set(boxes.map((b: { y1: number }) => b.y1)).size, 1, JSON.stringify(boxes));
    assert.ok(Math.abs(boxes[1].x1 - boxes[0].x2 - (boxes[2].x1 - boxes[1].x2)) < 0.011, JSON.stringify(boxes));
    // A failing op rolls the whole patch back and says what to do.
    const bad = await patch([{ op: "remove_placement", ref: "U1" }, { op: "place_cell", cell: "top", at: [0, 0] }]);
    assert.equal(bad.committed, false);
    assert.match(bad.error, /cannot be placed inside itself/);
    assert.equal((await digest()).refs.length, 3);
    assert.match((await patch([{ op: "array_placement", ref: "U1", rows: 2, cols: 1, pitchUm: [0, 0.1] }])).error, /the copies would overlap/);
    assert.match((await patch([{ op: "align", items: ["U1", "nope"], mode: "left" }])).error, /"nope" is not a device, placed sub-cell or shape/);
    const gone = await patch([{ op: "remove_placement", ref: "U1b" }, { op: "set_placement", ref: "U2b", newName: "U3", placementNets: { in: "y", out: "z9" } }]);
    assert.equal(gone.committed, true, JSON.stringify(gone));
    d = await digest();
    assert.deepEqual(d.refs.map((r: { id: string; nets: Record<string, string> }) => `${r.id}:${r.nets.out}`), ["U1:z0", "U3:z9"]);
  });

  test(`[${pdk.id}] CLI place: places a cell, arrays it, removes one and saves`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "lw-place-"));
    try {
      writeProjectDir(dir, twoCells(pdk));
      const run = async (...args: string[]) => { const r = await runCli(["place", dir, "--cell", "top", ...args, "--json"]); return { code: r.code, json: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr }; };
      const p = await run("--child", "unit", "--id", "U1", "--nets", "in=y,out=z0", "--save");
      assert.equal(p.code, 0, p.err);
      assert.deepEqual(p.json.added, ["U1"]);
      assert.equal(p.json.builtin.drc, 0);
      const saved = readProjectDir(dir).cells.find((c) => c.name === "top")!.layout!;
      assert.equal(saved.refs!.length, 1);
      assert.deepEqual(saved.refs![0].nets, { in: "y", out: "z0" });
      assert.ok(saved.devices.length > 0, "the cell's own devices are kept");
      const arr = await run("--id", "U1", "--array", "2x2", "--nets", "out=z{i}", "--save");
      assert.equal(arr.code, 0, arr.err);
      assert.equal(arr.json.placements.length, 4);
      assert.equal(arr.json.builtin.drc, 0);
      assert.deepEqual(arr.json.placements.map((x: { nets: Record<string, string> }) => x.nets.out), ["z0", "z1", "z2", "z3"]);
      const del = await run("--delete", "U1_1_1", "--save");
      assert.equal(del.code, 0, del.err);
      assert.equal(readProjectDir(dir).cells.find((c) => c.name === "top")!.layout!.refs!.length, 3);
      // Not saved without --save, and wrong input says what to do.
      await run("--delete", "U1");
      assert.equal(readProjectDir(dir).cells.find((c) => c.name === "top")!.layout!.refs!.length, 3);
      for (const [args, re] of [
        [["--child", "top"], /cannot be placed inside itself/],
        [["--child", "nope"], /No cell called "nope"/],
        [["--id", "U1", "--array", "4"], /rows x columns, like --array 2x4/],
        [["--delete", "U9"], /no placed cell called U9/],
        [[], /place needs one of --child/],
      ] as const) {
        const r = await run(...args);
        assert.equal(r.code, 2);
        assert.match(r.err, re);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("cli signoff checks a cell made only of placed blocks, and counts the devices inside them", async () => {
  const pdk = PDKS[0];
  const nand = nand2Cell(pdk);
  const bench = nand2BenchCell(nand);
  const dir = mkdtempSync(join(tmpdir(), "lw-signoff-blocks-"));
  try {
    writeProjectDir(dir, { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [nand, bench] });
    const r = await runCli(["signoff", dir, "--cell", bench.name, "--check", "drc-klayout", "--json"]);
    const json = JSON.parse(r.stdout);
    assert.equal(json.cells.length, 1, `the bench is checked, not skipped: ${r.stdout}${r.stderr}`);
    assert.equal(json.cells[0].devices, 4, "the NAND2's transistors, inside the placed block");
    assert.equal(json.cells[0].builtin.lvs, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Four NAND2 blocks in a chain and nothing else: a cell made only of blocks. */
function fourBlocks(pdk: Pdk): Circuit {
  const b = bench(pdk);
  const sub = b.subcircuits![0];
  return {
    ...b,
    name: "four",
    ports: ["a", "b", "y4"],
    instances: [
      { id: "X1", block: sub.name, nets: ["a", "b", "y1"] },
      { id: "X2", block: sub.name, nets: ["y1", "b", "y2"] },
      { id: "X3", block: sub.name, nets: ["y2", "b", "y3"] },
      { id: "X4", block: sub.name, nets: ["y3", "b", "y4"] },
    ] as Circuit["instances"],
  };
}

for (const pdk of PDKS) {
  test(`[${pdk.id}] a cell of blocks wraps into rows at maxWidth (or the rows given), routed and pinned: DRC and LVS clean`, () => {
    const circuit = fourBlocks(pdk);
    const row = generateLayoutFromCell(circuit, { pdk });
    const w = row.bbox.x2 - row.bbox.x1;
    const child = row.library![row.refs![0].cell];
    const cw = child.bbox.x2 - child.bbox.x1;
    // Two blocks per row.
    const wrapped = generateLayoutFromCell(circuit, { pdk }, { maxWidth: 2 * cw + 8000, ports: ["a", "b", "y4"] });
    assert.ok(wrapped.bbox.x2 - wrapped.bbox.x1 < w * 0.75, `${(wrapped.bbox.x2 - wrapped.bbox.x1) / 1000} µm wide against ${w / 1000} µm in one row`);
    assert.equal(new Set(wrapped.refs!.map((r) => r.y)).size, 2, "two rows");
    assert.deepEqual(runDrc(wrapped), []);
    const lvs = runLvs(circuit, wrapped, { pdk });
    assert.ok(lvs.clean, lvs.summary);
    for (const p of ["a", "b", "y4"]) assert.ok(wrapped.pins.some((q) => q.net === p), `pin ${p}`);
    assert.ok(wrapped.pins.find((q) => q.net === "y4")!.y2 <= wrapped.bbox.y1 + 3000, "a signal pin on the south edge");
    // Each pin lies on its own metal: a pin shape past its wire is a pin with no metal under it in
    // the GDS (IHP's KLayout deck flags it as Pin.f).
    for (const p of wrapped.pins) {
      const on = wrapped.shapes.some((s) => s.layer === p.layer && s.x1 <= p.x1 && s.x2 >= p.x2 && s.y1 <= p.y1 && s.y2 >= p.y2);
      assert.ok(on, `pin ${p.net} (${p.x1}..${p.x2}, ${p.y1}..${p.y2}) lies on drawn ${p.layer}`);
    }
    // Rows by name, top first.
    const named = generateLayoutFromCell(circuit, { pdk }, { blockRows: [["X4"], ["X1", "X2", "X3"]] });
    const y = (id: string) => named.refs!.find((r) => r.id === id)!.y;
    assert.ok(y("X4") > y("X1") && y("X1") === y("X3"));
    assert.ok(runLvs(circuit, named, { pdk }).clean);
    // A saved layout of the block is placed as it is.
    const saved = { ...child, name: "nand_saved" };
    const fromSaved = generateLayoutFromCell(circuit, { pdk }, { maxWidth: 2 * cw + 8000, blockLayouts: { [circuit.subcircuits![0].name]: saved } });
    assert.deepEqual([...new Set(fromSaved.refs!.map((r) => r.cell))], ["nand_saved"]);
    assert.ok(runLvs(circuit, fromSaved, { pdk }).clean);
  });

  test(`[${pdk.id}] a block's layout generated on its own (pins under its channel, a probed inner net, a modgen) composes DRC and LVS clean`, () => {
    const circuit = fourBlocks(pdk);
    const sub = circuit.subcircuits![0];
    const inner = { ...circuit, name: sub.name, instances: sub.instances, subcircuits: [], ports: [...sub.ports, "n1"] } as Circuit;
    // As the block's own cell lays it out: its pins on the south edge under its own channel, the
    // inner net n1 brought out (its test bench probed it), the PMOS pair as a modgen.
    const alone = generateLayoutFromCell(inner, { pdk }, { ports: inner.ports, layoutConstraints: [{ id: "MG1", kind: "matched-group", devices: ["M1", "M2"], pattern: "common-centroid-1d" }] });
    assert.ok(pinsOffTop(alone), "its metal rises above its pins: the parent's channel must not run over it");
    assert.ok(alone.devices.some((d) => d.modgen && d.fingers > 1));
    const L = generateLayoutFromCell(circuit, { pdk }, { blockLayouts: { [sub.name]: { ...alone, name: "nand_alone" } } });
    assert.deepEqual(runDrc(L), []);
    const lvs = runLvs(circuit, L, { pdk });
    assert.ok(lvs.clean, lvs.summary);
    assert.ok(L.refs!.every((r) => r.nets!.n1 === `${r.id}/n1`), "the block's extra pin stays the instance's own net");
    assert.deepEqual(flattenLayout(L, { internalLabels: false }).labels.filter((l) => l.text.includes("/")), [], "the foundry decks get no label on it");
  });

  test(`[${pdk.id}] route_open joins placed blocks: MCP patch_layout and cli route`, async () => {
    const circuit = fourBlocks(pdk);
    const row = generateLayoutFromCell(circuit, { pdk });
    // The blocks without their wiring: everything between them is open.
    const bare: LayoutCell = { ...row, shapes: row.shapes.filter((s) => s.layer === "BOUNDARY"), labels: [], pins: [] };
    assert.ok(computeRatsnest(bare).length > 0);
    const r = routeOpenNets(bare);
    assert.deepEqual(r.failed, []);
    assert.equal(computeRatsnest(r.layout).length, 0);
    assert.deepEqual(runDrc(r.layout), []);
    // Only some nets.
    const one = routeOpenNets(bare, { nets: ["y1"] });
    assert.ok(computeRatsnest(one.layout).every((x) => x.net !== "y1") && computeRatsnest(one.layout).some((x) => x.net === "y2"));

    // Through the command line: the NAND2 bench with its block placed bare by place.
    const dir = mkdtempSync(join(tmpdir(), "lw-route-"));
    try {
      const nand = nand2Cell(pdk);
      const top = nand2BenchCell(nand);
      const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [top, nand] };
      // The bench's layout before anything is placed: its pins only, away from where the block goes.
      const gen = generateLayoutFromCell(toCircuit(top, { pdk, project }).circuit, { pdk });
      const empty: LayoutCell = { ...gen, shapes: [], labels: [], pins: [], refs: [], library: {}, ports: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 } };
      writeProjectDir(dir, { ...project, cells: [{ ...top, layout: empty }, nand] });
      const placed = await runCli(["place", dir, "--cell", top.name, "--child", nand.name, "--id", "X1", "--save"]);
      assert.equal(placed.code, 0, placed.stderr);
      const routed = await runCli(["route", dir, "--cell", top.name, "--json", "--save"]);
      const j = JSON.parse(routed.stdout);
      assert.equal(routed.code, 0, routed.stdout + routed.stderr);
      assert.equal(j.open.length, 0);
      assert.equal(j.builtin.drc, 0);
      assert.equal(computeRatsnest(readProjectDir(dir).cells.find((c) => c.name === top.name)!.layout!).length, 0, "saved routed");
      const bad = await runCli(["route", dir, "--cell", top.name, "--layers", "NOPE"]);
      assert.equal(bad.code, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // MCP: patch_layout route_open on a cell whose layout has open connections.
    const mdir = mkdtempSync(join(tmpdir(), "lw-route-mcp-"));
    try {
      const nand = nand2Cell(pdk);
      const top = nand2BenchCell(nand);
      // The four blocks, unwired, as the cell's working layout.
      writeProjectDir(mdir, { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [{ ...top, layout: { ...bare, name: top.name } }, nand] });
      const server = await createMcpServer({ projectDir: mdir, log: () => {} });
      const res: any = await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "patch_layout", arguments: { cell: top.name, ops: [{ op: "route_open", nets: ["y1", "y2"] }], allowLvsRegression: true, allowDrcIncrease: true } } });
      const text = res.result.content.map((c: any) => c.text).join("\n");
      assert.ok(!res.result.isError, text);
      assert.match(text, /Routed \d+ open connection/);
    } finally {
      rmSync(mdir, { recursive: true, force: true });
    }
  });
}

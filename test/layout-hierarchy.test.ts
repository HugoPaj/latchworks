// Layout hierarchy on every PDK package: blocks of a schematic become placed sub-cells, DRC,
// LVS and parasitic extraction see through them, placements move, rotate and mirror on the
// grid and stay clean, and GDS keeps one structure per cell with references (and reads back).
// No simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { chipScope } from "../core/chip-parts.ts";
import { readGds } from "../core/gds.ts";
import {
  exportGds,
  extractLayout,
  flatDeviceInstances,
  flattenLayout,
  gdsToLayout,
  generateLayoutFromCell,
  layoutToGds,
  refBounds,
  refPoint,
  runDrc,
  runLvs,
  type LayoutCell,
} from "../core/layout.ts";
import { editRef, flipRef, freeRefId, hierarchyDepth, moveRef, placeSubcell, refAt, refsInside, removeRef, rotateRef, updateSubcell } from "../core/layout-hierarchy.ts";
import { extractParasiticSubckt } from "../core/pex.ts";
import type { Circuit } from "../core/netlist.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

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

// The schematic context menu's editing operations (core/model/edit-arrange.ts): align and
// distribute on the grid with wires following, replace a part without moving a wire, and make a
// block of a selection with the parent's connections kept.
//   node --test test/schematic-arrange.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { connectivity } from "../core/model/connectivity.ts";
import { alignParts, createBlockFromSelection, distributeParts, freeBlockName, replaceCandidates, replacePart } from "../core/model/edit-arrange.ts";
import { partBox, partPins, type Env } from "../core/model/symbols.ts";
import { cellPorts } from "../core/model/symbols.ts";
import { GRID, type Cell, type Part, type Project } from "../core/model/types.ts";

const pdk = loadPdk("sky130");
const part = (id: string, kind: Part["kind"], x: number, y: number, extra: Partial<Part> = {}): Part => ({ id, kind, x, y, rot: 0, flip: false, name: id.toUpperCase(), ...extra });

function project(cell: Cell): Project {
  return { format: "latchworks.project/0", name: "t", pdk: { id: pdk.manifest.id, version: pdk.manifest.version }, corner: "tt", cells: [cell] } as Project;
}
const envOf = (p: Project): Env => ({ pdk, project: p });

/** Nets of a cell as sets of "part.pin", for comparing connectivity across edits. */
function netSets(cell: Cell, env: Env, keep: (p: Part) => boolean): string[] {
  return connectivity(cell, env)
    .nets.map((n) => n.pins.filter((p) => keep(p.part)).map((p) => `${p.part.name}.${p.pin}`).sort().join(" "))
    .filter(Boolean)
    .sort();
}

test("align left puts every box's left edge on the leftmost one, on the grid, wires following", () => {
  const cell: Cell = {
    id: "c",
    name: "top",
    parts: [part("r1", "res", 0, 0, { value: 1e3 }), part("r2", "res", 130, 40, { value: 1e3 }), part("r3", "res", 70, 200, { value: 1e3 })],
    wires: [{ id: "w1", x1: 130, y1: 70, x2: 300, y2: 70 }],
    sim: { tran: false, op: true, stop: 1e-9, step: 1e-12 },
  };
  const env = envOf(project(cell));
  const out = alignParts(cell, env, ["r1", "r2", "r3"], "left");
  const lefts = out.parts.map((p) => partBox(p, env).x1);
  assert.equal(new Set(lefts).size, 1);
  for (const p of out.parts) assert.equal(p.x % GRID, 0);
  // r2's lower pin had a wire; it still ends on the pin.
  const r2 = out.parts.find((p) => p.id === "r2")!;
  const n = partPins(r2, env).find((p) => p.name === "n")!;
  assert.ok(out.wires.some((w) => (w.x1 === n.x && w.y1 === n.y) || (w.x2 === n.x && w.y2 === n.y)), "the wire follows the pin");
  // Align bottom, and fewer than two parts is no change.
  const bottom = alignParts(cell, env, ["r1", "r3"], "bottom");
  assert.equal(partBox(bottom.parts[0], env).y2, partBox(bottom.parts[2], env).y2);
  assert.equal(alignParts(cell, env, ["r1"], "left"), cell);
});

test("distribute spaces centres evenly between the outer two", () => {
  const cell: Cell = {
    id: "c",
    name: "top",
    parts: [part("a", "cap", 0, 0), part("b", "cap", 30, 0), part("c", "cap", 200, 0), part("d", "cap", 300, 0)],
    wires: [],
    sim: { tran: false, op: true, stop: 1e-9, step: 1e-12 },
  };
  const env = envOf(project(cell));
  const out = distributeParts(cell, env, ["a", "b", "c", "d"], "x");
  assert.deepEqual(out.parts.map((p) => p.x), [0, 100, 200, 300]);
  assert.equal(distributeParts(cell, env, ["a", "b"], "x"), cell, "two parts have nothing to distribute");
});

test("replace keeps place, turn and wires, and only offers parts that connect at the same points", () => {
  const nmos = pdk.defaultDevices.nmos;
  const cell: Cell = {
    id: "c",
    name: "top",
    parts: [part("m1", "device", 100, 100, { name: "M1", device: nmos, rot: 1, flip: true, params: { w: 2, l: 0.5 } }), part("r1", "res", 300, 0, { name: "R1", value: 5e3 })],
    wires: [{ id: "w", x1: 0, y1: 0, x2: 300, y2: -30 }],
    sim: { tran: false, op: true, stop: 1e-9, step: 1e-12 },
  };
  const env = envOf(project(cell));
  const forM = replaceCandidates(cell.parts[0], env);
  assert.ok(forM.length > 0, "another transistor fits");
  assert.ok(forM.every((c) => c.device !== nmos), "not itself");
  assert.equal(forM[0].kind, "device");
  const pmos = forM.find((c) => c.device === pdk.defaultDevices.pmos)!;
  assert.ok(pmos, "the PMOS connects where the NMOS does");
  const before = netSets(cell, env, () => true);
  const swapped = replacePart(cell, env, "m1", pmos);
  const m = swapped.parts[0];
  assert.equal(m.device, pdk.defaultDevices.pmos);
  assert.deepEqual([m.x, m.y, m.rot, m.flip, m.name], [100, 100, 1, true, "M1"]);
  assert.deepEqual(swapped.wires, cell.wires);
  assert.deepEqual(netSets(swapped, env, () => true), before);

  const forR = replaceCandidates(cell.parts[1], env);
  const cap = forR.find((c) => c.kind === "cap")!;
  assert.ok(cap, "an ideal capacitor has the resistor's two pins");
  const asCap = replacePart(cell, env, "r1", cap);
  assert.equal(asCap.parts[1].kind, "cap");
  assert.equal(asCap.parts[1].name, "C1");
  assert.equal(asCap.parts[1].value, 1e-12);
  assert.throws(() => replacePart(cell, env, "r1", { kind: "device", device: nmos, label: "NMOS" }), /cannot replace/);
  assert.deepEqual(replaceCandidates(part("v", "vsource", 0, 0), env), []);
});

test("create block: ports for the nets that leave, labels in the parent, connectivity kept", () => {
  // in ─ R1 ─ mid ─ R2 ─ out, C1 from mid to ground; R2 and C1 become the block.
  const cell: Cell = {
    id: "c",
    name: "top",
    parts: [
      part("pin_in", "pin", 0, -30, { name: "in", dir: "in" }),
      part("r1", "res", 100, 0, { name: "R1", value: 1e3 }),
      part("r2", "res", 200, 0, { name: "R2", value: 1e3 }),
      part("c1", "cap", 300, 60, { name: "C1", value: 1e-12 }),
      part("g", "gnd", 300, 90, { name: "" }),
      part("pin_out", "pin", 400, 30, { name: "out", dir: "out" }),
    ],
    wires: [
      { id: "w_in", x1: 0, y1: -30, x2: 100, y2: -30 },
      { id: "w_mid", x1: 100, y1: 30, x2: 200, y2: -30 },
      { id: "w_c", x1: 200, y1: 30, x2: 300, y2: 30 },
      { id: "w_out", x1: 300, y1: 30, x2: 400, y2: 30 },
    ],
    sim: { tran: false, op: true, stop: 1e-9, step: 1e-12 },
  };
  const p = project(cell);
  const env = envOf(p);
  assert.equal(freeBlockName(p), "block");
  const r = createBlockFromSelection(p, env, "c", ["r2", "c1", "g"], ["w_c"], "filter");
  const child = r.project.cells.find((c) => c.id === r.cellId)!;
  assert.equal(child.name, "filter");
  assert.deepEqual(child.parts.filter((x) => x.kind !== "pin" && x.kind !== "gnd").map((x) => x.name).sort(), ["C1", "R2"]);
  // Two nets leave: the one from R1 (unnamed) and "out". Ground stays global.
  assert.equal(cellPorts(child).length, 2);
  assert.ok(cellPorts(child).some((x) => x.name === "out"));
  const parent = r.project.cells.find((c) => c.id === "c")!;
  assert.ok(!parent.parts.some((x) => x.id === "r2" || x.id === "c1"));
  const inst = parent.parts.find((x) => x.id === r.instanceId)!;
  assert.equal(inst.kind, "block");
  assert.equal(inst.cell, r.cellId);
  assert.ok(!parent.wires.some((w) => w.id === "w_c"), "the internal wire moved into the block");

  // The block's pins land on the nets they replaced: R1.n with the block's first port, "out" with the other.
  const env2 = envOf(r.project);
  const conn = connectivity(parent, env2);
  const r1n = conn.byPin.get("r1.n")!;
  const outNet = conn.byName.get("out")!;
  const blockNets = partPins(inst, env2).map((bp) => conn.byPin.get(`${inst.id}.${bp.name}`)!);
  assert.ok(blockNets.includes(r1n), "R1's lower pin reaches the block");
  assert.ok(blockNets.includes(outNet), "the out pin reaches the block");
  assert.notEqual(r1n, outNet);

  assert.throws(() => createBlockFromSelection(p, env, "c", ["g"], [], "x"), /at least one component/);
  assert.throws(() => createBlockFromSelection(p, env, "c", ["r2"], [], "top"), /already a schematic/);
});

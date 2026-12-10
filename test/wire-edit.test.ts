// Editing wires: the cleanup pass, moving with T junctions and labels kept, dragging a wire's end,
// and wires that follow a rotated or mirrored part.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { connectivity } from "../core/model/connectivity.ts";
import { addWires, moveSelection, moveWireEndpoint, normalizeWires, splitWireUnderPart, transformSelection } from "../core/model/edit.ts";
import { onWire } from "../core/model/wire-edit.ts";
import type { Env } from "../core/model/symbols.ts";
import { defaultSim, type Cell, type Part, type Project, type Wire } from "../core/model/types.ts";

const pdk = loadPdk("sky130");

function cellOf(parts: Partial<Part>[], wires: [number, number, number, number][]): { cell: Cell; env: Env } {
  const cell: Cell = {
    id: "c",
    name: "c",
    parts: parts.map((p, i) => ({ id: p.id ?? `p${i}`, kind: "res", name: p.name ?? `R${i}`, x: 0, y: 0, rot: 0, flip: false, ...p }) as Part),
    wires: wires.map(([x1, y1, x2, y2], i) => ({ id: `w${i}`, x1, y1, x2, y2 })),
    sim: defaultSim(),
  } as Cell;
  const project = { format: "latchworks.project/0", name: "t", pdk: { id: "sky130", version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] } as Project;
  return { cell, env: { pdk, project } };
}

const w = (id: string, x1: number, y1: number, x2: number, y2: number): Wire => ({ id, x1, y1, x2, y2 });
const shape = (ws: readonly Wire[]) => ws.map((x) => [Math.min(x.x1, x.x2), Math.min(x.y1, x.y2), Math.max(x.x1, x.x2), Math.max(x.y1, x.y2)].join(",")).sort();
const orthogonal = (ws: readonly Wire[]) => ws.every((x) => x.x1 === x.x2 || x.y1 === x.y2);
/** True when (x1, y1) and (x2, y2) are on one net (through wires; pins join at their points). */
function joined(cell: Cell, env: Env, a: [number, number], b: [number, number]): boolean {
  const tag = (x: number, y: number) => ({ id: `probe${x}_${y}`, kind: "noconn", name: "", x, y, rot: 0, flip: false }) as Part;
  const probed = { ...cell, parts: [...cell.parts, tag(...a), tag(...b)] };
  const conn = connectivity(probed, env);
  return conn.byPin.get(`probe${a[0]}_${a[1]}.p`) === conn.byPin.get(`probe${b[0]}_${b[1]}.p`);
}

// ---------- normalizeWires ----------

test("normalizeWires drops zero-length wires and exact duplicates", () => {
  const out = normalizeWires([w("a", 0, 0, 100, 0), w("b", 50, 50, 50, 50), w("c", 100, 0, 0, 0)]);
  assert.deepEqual(shape(out), ["0,0,100,0"]);
  assert.equal(out[0].id, "a");
});

test("normalizeWires unions overlapping colinear wires and removes backtracks", () => {
  const out = normalizeWires([w("a", 0, 0, 100, 0), w("b", 60, 0, 160, 0)]);
  assert.deepEqual(shape(out), ["0,0,160,0"]);
  const back = normalizeWires([w("a", 0, 0, 100, 0), w("b", 100, 0, 40, 0)], { dirty: ["b"] });
  assert.deepEqual(shape(back), ["0,0,100,0"]);
  assert.equal(back[0].id, "a");
});

test("normalizeWires joins wires end to end only at a free point", () => {
  assert.deepEqual(shape(normalizeWires([w("a", 0, 0, 50, 0), w("b", 50, 0, 100, 0)])), ["0,0,100,0"]);
  // A tap at the meeting point (T junction) keeps them apart, and so does a pin.
  const tee = normalizeWires([w("a", 0, 0, 50, 0), w("b", 50, 0, 100, 0), w("c", 50, 0, 50, 40)]);
  assert.equal(tee.length, 3);
  const pinned = normalizeWires([w("a", 0, 0, 50, 0), w("b", 50, 0, 100, 0)], { keep: [{ x: 50, y: 0 }] });
  assert.equal(pinned.length, 2);
  // A wire passing through the point: the ends join it there, so merging would cut it off.
  const cross = normalizeWires([w("a", 0, 0, 50, 0), w("b", 50, 0, 100, 0), w("c", 50, -40, 50, 40)]);
  assert.equal(cross.length, 3);
});

test("normalizeWires leaves unchanged wires alone and keeps ids", () => {
  const ws = [w("a", 0, 0, 50, 0), w("b", 50, 0, 100, 0), w("c", 0, 10, 100, 10)];
  const out = normalizeWires(ws, { dirty: [] });
  assert.equal(out.length, 3);
  assert.ok(out.every((x, i) => x === ws[i]));
  const kept = normalizeWires([w("a", 0, 0, 50, 0), w("b", 50, 0, 100, 0)], { prefer: ["a"] });
  assert.equal(kept.length, 1);
  assert.equal(kept[0].id, "a");
});

test("addWires trims a segment drawn over a wire to the part that is new", () => {
  const { cell, env } = cellOf([], [[0, 0, 100, 0]]);
  const next = addWires(cell, [{ x1: 50, y1: 0, x2: 150, y2: 0 }], env);
  assert.deepEqual(shape(next.wires), ["0,0,150,0"]);
  assert.equal(next.wires[0].id, "w0");
  const covered = addWires(cell, [{ x1: 20, y1: 0, x2: 80, y2: 0 }]);
  assert.deepEqual(shape(covered.wires), ["0,0,100,0"]);
});

// ---------- moveSelection ----------

test("dragging a wire takes a wire tapping into its middle with it", () => {
  // Horizontal wire w0 from (0,0) to (200,0); w1 taps into it from below at x = 100.
  const { cell, env } = cellOf([], [[0, 0, 200, 0], [100, 100, 100, 0]]);
  const next = moveSelection(cell, env, [], ["w0"], 0, -40);
  assert.deepEqual(shape(next.wires), ["0,-40,200,-40", "100,-40,100,100"]);
  assert.ok(joined(next, env, [0, -40], [100, 100]));
});

test("a wire tapping into a trunk left in place slides along it and stays joined", () => {
  // Vertical trunk w0 x = 0 from y 0 to 200; branch w1 from (0,100) to (100,100).
  const { cell, env } = cellOf([], [[0, 0, 0, 200], [0, 100, 100, 100]]);
  const slid = moveSelection(cell, env, [], ["w1"], 0, 40);
  assert.deepEqual(shape(slid.wires), ["0,0,0,200", "0,140,100,140"]);
  assert.ok(joined(slid, env, [0, 0], [100, 140]));
  // Past the trunk's end the trunk grows to meet it.
  const past = moveSelection(cell, env, [], ["w1"], 0, 160);
  assert.deepEqual(shape(past.wires), ["0,0,0,260", "0,260,100,260"]);
  assert.ok(joined(past, env, [0, 0], [100, 260]));
  // Pulled off the trunk, a stub keeps it joined.
  const off = moveSelection(cell, env, [], ["w1"], 40, 0);
  assert.ok(orthogonal(off.wires));
  assert.ok(joined(off, env, [0, 0], [140, 100]));
  assert.deepEqual(shape(off.wires), ["0,0,0,200", "0,100,140,100"]);
});

test("a net label on a moved wire rides along", () => {
  const { cell, env } = cellOf([{ id: "L", kind: "label", name: "out", x: 60, y: 0 }], [[0, 0, 200, 0]]);
  const next = moveSelection(cell, env, [], ["w0"], 0, 30);
  const label = next.parts.find((p) => p.id === "L")!;
  assert.deepEqual([label.x, label.y], [60, 30]);
  assert.ok(next.wires.some((x) => onWire(x, 60, 30)));
});

test("a pin left in place on a moved wire keeps a stub to it", () => {
  // R0 rot 1 at (-30,0): pins at (0,0) and (-60,0). The wire starts on its p pin.
  const { cell, env } = cellOf([{ id: "R", rot: 1, x: -30, y: 0 }], [[0, 0, 200, 0]]);
  const next = moveSelection(cell, env, [], ["w0"], 0, 50);
  assert.ok(orthogonal(next.wires));
  assert.ok(joined(next, env, [0, 0], [200, 50]));
});

test("detach moves only the selection: nothing stretches, nothing rides along", () => {
  const { cell, env } = cellOf([{ id: "L", kind: "label", name: "n", x: 60, y: 0 }], [[0, 0, 200, 0], [100, 100, 100, 0]]);
  const next = moveSelection(cell, env, [], ["w0"], 0, -40, { detach: true });
  assert.deepEqual(shape(next.wires), ["0,-40,200,-40", "100,0,100,100"]);
  assert.deepEqual([next.parts[0].x, next.parts[0].y], [60, 0]);
  const part = cellOf([{ id: "R", x: 0, y: 0 }], [[0, 30, 0, 100]]);
  const moved = moveSelection(part.cell, part.env, ["R"], [], 50, 0, { detach: true });
  assert.deepEqual(shape(moved.wires), ["0,30,0,100"]);
});

test("moving a part rubber-bands its wires without leaving backtracks", () => {
  // R0 at (0,0): pins (0,-30) and (0,30); a wire from (0,30) down to (0,100).
  const { cell, env } = cellOf([{ id: "R" }], [[0, 30, 0, 100]]);
  const down = moveSelection(cell, env, ["R"], [], 0, 40);
  assert.deepEqual(shape(down.wires), ["0,70,0,100"]);
  const side = moveSelection(cell, env, ["R"], [], 40, 0);
  assert.ok(orthogonal(side.wires));
  assert.ok(joined(side, env, [40, 30], [0, 100]));
});

// ---------- moveWireEndpoint ----------

test("dragging a free end along the wire grows or shrinks it", () => {
  const { cell, env } = cellOf([], [[0, 0, 100, 0]]);
  assert.deepEqual(shape(moveWireEndpoint(cell, env, "w0", "end", 160, 0).wires), ["0,0,160,0"]);
  assert.deepEqual(shape(moveWireEndpoint(cell, env, "w0", "end", 40, 0).wires), ["0,0,40,0"]);
  assert.equal(moveWireEndpoint(cell, env, "w0", "end", 100, 0), cell);
  assert.equal(moveWireEndpoint(cell, env, "w0", "end", 160, 0).wires[0].id, "w0");
});

test("dragging a free end off the wire's line turns an L corner", () => {
  const { cell, env } = cellOf([], [[0, 0, 100, 0]]);
  const next = moveWireEndpoint(cell, env, "w0", "end", 140, 60);
  assert.deepEqual(shape(next.wires), ["0,0,140,0", "140,0,140,60"]);
  const start = moveWireEndpoint(cell, env, "w0", "start", -20, 30);
  assert.deepEqual(shape(start.wires), ["-20,0,-20,30", "-20,0,100,0"]);
});

test("dragging a corner slides both wires; a free far end goes along", () => {
  const { cell, env } = cellOf([], [[0, 0, 100, 0], [100, 0, 100, 60]]);
  const next = moveWireEndpoint(cell, env, "w0", "end", 120, 20);
  assert.deepEqual(shape(next.wires), ["0,20,120,20", "120,20,120,60"]);
  assert.deepEqual(next.wires.map((x) => x.id).sort(), ["w0", "w1"]);
});

test("dragging a corner whose far ends are held adds stubs, so nothing comes apart", () => {
  // Pins hold both far ends: R0 (rot 1) at (-30,0) has a pin at (0,0); R1 at (100,90) one at (100,60).
  const { cell, env } = cellOf([{ id: "A", rot: 1, x: -30, y: 0 }, { id: "B", x: 100, y: 90 }], [[0, 0, 100, 0], [100, 0, 100, 60]]);
  const next = moveWireEndpoint(cell, env, "w1", "start", 120, 20);
  assert.ok(orthogonal(next.wires));
  assert.ok(joined(next, env, [0, 0], [100, 60]));
  assert.deepEqual(shape(next.wires), ["0,0,0,20", "0,20,120,20", "100,60,120,60", "120,20,120,60"]);
});

test("on a pin, a dragged end leaves it alone; other wires stay put", () => {
  // R0 rot 1 at (130,0): pins at (160,0) and (100,0). w0 ends on (100,0); w1 leaves that pin downwards.
  const { cell, env } = cellOf([{ id: "R", rot: 1, x: 130, y: 0 }], [[0, 0, 100, 0], [100, 0, 100, 80]]);
  const next = moveWireEndpoint(cell, env, "w0", "end", 60, 0);
  assert.deepEqual(shape(next.wires), ["0,0,60,0", "100,0,100,80"]);
});

test("a dragged end snapped onto a wire joins it", () => {
  const { cell, env } = cellOf([], [[0, 0, 100, 0], [200, -50, 200, 50]]);
  const next = moveWireEndpoint(cell, env, "w0", "end", 200, 0);
  assert.ok(joined(next, env, [0, 0], [200, 50]));
});

// ---------- transformSelection ----------

test("rotating a part takes the wires on its pins along", () => {
  // R0 at (0,0) upright: pins (0,-30) and (0,30). Wires leave each pin sideways.
  const { cell, env } = cellOf([{ id: "R" }], [[0, -30, -100, -30], [0, 30, 100, 30]]);
  const plain = transformSelection(cell, ["R"], "rotate");
  assert.equal(plain.wires, cell.wires);
  const next = transformSelection(cell, ["R"], "rotate", env);
  assert.ok(orthogonal(next.wires));
  const conn = connectivity(next, env);
  const p = conn.byPin.get("R.p")!;
  const n = conn.byPin.get("R.n")!;
  assert.ok(p.wires.length > 0 && n.wires.length > 0);
  assert.notEqual(p, n);
  assert.ok(joined(next, env, [-100, -30], [30, 0]) || joined(next, env, [-100, -30], [-30, 0]));
});

test("mirroring a part takes its wires along; a pin held by another part is left", () => {
  // R0 rot 1 at (100,0): pins (130,0) p and (70,0) n. A wire from n to (0,0).
  const { cell, env } = cellOf([{ id: "R", rot: 1, x: 100, y: 0 }], [[70, 0, 0, 0], [130, 0, 130, 60]]);
  const next = transformSelection(cell, ["R"], "flip", env);
  const conn = connectivity(next, env);
  assert.ok(orthogonal(next.wires));
  assert.ok(conn.byPin.get("R.p")!.wires.length > 0);
  assert.ok(conn.byPin.get("R.n")!.wires.length > 0);
  assert.ok(joined(next, env, [0, 0], [70, 0]) || joined(next, env, [0, 0], [130, 0]));
});

// ---------- splitWireUnderPart ----------

const part = (p: Partial<Part>): Part => ({ id: "new", kind: "res", name: "Rn", x: 0, y: 0, rot: 0, flip: false, ...p }) as Part;

test("splitWireUnderPart cuts a vertical wire under a resistor so it sits in series", () => {
  const { cell, env } = cellOf([], [[0, -100, 0, 100]]);
  const r = part({ kind: "res", x: 0, y: 0 });
  const { cell: out, split } = splitWireUnderPart({ ...cell, parts: [r] }, env, r);
  assert.deepEqual(split, { p1: { x: 0, y: -30 }, p2: { x: 0, y: 30 } });
  assert.deepEqual(shape(out.wires), ["0,-100,0,-30", "0,30,0,100"].sort());
  // The two halves meet only through the resistor now: no longer one net.
  assert.ok(joined(cell, env, [0, -100], [0, 100]));
  assert.ok(!joined(out, env, [0, -100], [0, 100]));
});

test("splitWireUnderPart cuts a horizontal wire under a capacitor turned sideways and an iprobe", () => {
  const { cell, env } = cellOf([], [[-100, 0, 100, 0]]);
  const c = part({ kind: "cap", rot: 1 });
  const a = splitWireUnderPart(cell, env, c);
  assert.ok(a.split);
  assert.deepEqual(shape(a.cell.wires), ["-100,0,-30,0", "30,0,100,0"].sort());
  const ip = part({ kind: "iprobe", name: "IP1" });
  const b = splitWireUnderPart(cell, env, ip);
  assert.ok(b.split);
  assert.deepEqual(shape(b.cell.wires), ["-100,0,-30,0", "30,0,100,0"].sort());
});

test("splitWireUnderPart cuts a run of colinear wires and drops a wire that only joined the two pins", () => {
  const { cell, env } = cellOf([], [[0, -60, 0, -10], [0, -10, 0, 10], [0, 10, 0, 60]]);
  const r = part({});
  const out = splitWireUnderPart(cell, env, r);
  assert.ok(out.split);
  assert.deepEqual(shape(out.cell.wires), ["0,-60,0,-30", "0,30,0,60"].sort());
  const exact = cellOf([], [[0, -30, 0, 30]]);
  const gone = splitWireUnderPart(exact.cell, exact.env, r);
  assert.ok(gone.split);
  assert.equal(gone.cell.wires.length, 0);
});

test("splitWireUnderPart leaves a wire with a branch, a pin or a gap between the pins alone", () => {
  const r = part({});
  // A T: a wire ending in the middle of the stretch.
  const t = cellOf([], [[0, -100, 0, 100], [0, 0, 50, 0]]);
  const a = splitWireUnderPart(t.cell, t.env, r);
  assert.equal(a.split, null);
  assert.equal(a.cell, t.cell);
  // A net label on the stretch.
  const l = cellOf([{ id: "L", kind: "label", name: "mid", x: 0, y: 10 }], [[0, -100, 0, 100]]);
  assert.equal(splitWireUnderPart(l.cell, l.env, r).split, null);
  // A wire only crossing the stretch is not joined to it, so the cut goes ahead.
  const x = cellOf([], [[0, -100, 0, 100], [-50, 0, 50, 0]]);
  assert.ok(splitWireUnderPart(x.cell, x.env, r).split);
  // A gap: the wires do not reach across.
  const g = cellOf([], [[0, -100, 0, -10], [0, 10, 0, 100]]);
  assert.equal(splitWireUnderPart(g.cell, g.env, r).split, null);
  // Off the line, or across it.
  const off = cellOf([], [[10, -100, 10, 100]]);
  assert.equal(splitWireUnderPart(off.cell, off.env, r).split, null);
  const across = cellOf([], [[-100, 0, 100, 0]]);
  assert.equal(splitWireUnderPart(across.cell, across.env, r).split, null);
});

test("splitWireUnderPart never cuts for a transistor, a block, a label or a ground", () => {
  const { cell, env } = cellOf([], [[0, -100, 0, 100], [-100, 0, 100, 0]]);
  const nfet = pdk.devices.find((d) => d.kind === "nmos")!;
  for (const p of [part({ kind: "device", device: nfet.id }), part({ kind: "label", name: "n" }), part({ kind: "gnd", name: "" }), part({ kind: "block", cell: "c" })]) {
    const r = splitWireUnderPart(cell, env, p);
    assert.equal(r.split, null, p.kind);
    assert.equal(r.cell, cell);
  }
});

test("normalizeWires with dirty never merges a multi-hop chain across a 4-way crossing or T-junction outside the initial scope", () => {
  // w1 (dirty) joins w2 at (100,0); w2 meets w3 at (200,0) where vertical w4 crosses (200,-50)-(200,50).
  // Merging w2 and w3 across w4 would break the 4-way junction into an unconnected crossing.
  const wires = [
    { id: "w1", x1: 0, y1: 0, x2: 100, y2: 0 },
    { id: "w2", x1: 100, y1: 0, x2: 200, y2: 0 },
    { id: "w3", x1: 200, y1: 0, x2: 300, y2: 0 },
    { id: "w4", x1: 200, y1: -50, x2: 200, y2: 50 },
  ];
  const out = normalizeWires(wires, { dirty: ["w1"] });
  assert.deepEqual(shape(out), ["0,0,200,0", "200,-50,200,50", "200,0,300,0"].sort(), "w1+w2 merge, but (200,0) stays split for w4");

  // Same for a T-junction wire starting at (200,0) outside the initial dirty scope.
  const tWires = [
    { id: "w1", x1: 0, y1: 0, x2: 100, y2: 0 },
    { id: "w2", x1: 100, y1: 0, x2: 200, y2: 0 },
    { id: "w3", x1: 200, y1: 0, x2: 300, y2: 0 },
    { id: "w5", x1: 200, y1: 0, x2: 200, y2: 60 },
  ];
  const tOut = normalizeWires(tWires, { dirty: ["w1"] });
  assert.deepEqual(shape(tOut), ["0,0,200,0", "200,0,200,60", "200,0,300,0"].sort(), "T-junction at (200,0) stays preserved");
});

test("splitWireUnderPart respects eligible wire ids so stretched drag wires are not cut", () => {
  const { cell, env } = cellOf([], [[0, -100, 0, 100]]);
  const r = part({});
  const blocked = splitWireUnderPart(cell, env, r, new Set());
  assert.equal(blocked.split, null);
  assert.equal(blocked.cell, cell);
  const allowed = splitWireUnderPart(cell, env, r, new Set([cell.wires[0].id]));
  assert.ok(allowed.split);
  assert.deepEqual(shape(allowed.cell.wires), ["0,-100,0,-30", "0,30,0,100"].sort());
});

// OASIS export: the writer's records, a read back of every kind of element, the hierarchy of a
// generated layout on every PDK (it reads back into the same placements and shapes), and the
// messages for files it cannot take. KLayout reads the files in test/oasis-engine.test.ts.
// No simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import type { GdsLibrary } from "../core/gds.ts";
import { exportGds, exportOasis, flattenLayout, gdsToLayout, generateLayoutFromCell, layoutToGds, type LayoutCell } from "../core/layout.ts";
import { flipRef, rotateRef } from "../core/layout-hierarchy.ts";
import { isOasis, OasisError, pathOutline, readOasis, writeOasis } from "../core/oasis.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { sampleLibrary } from "./fixtures/oasis-sample.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

const norm = (lib: GdsLibrary) =>
  lib.cells.map((c) => ({
    name: c.name,
    boxes: (c.boxes ?? []).map((b) => ({ ...b, x1: Math.min(b.x1, b.x2), x2: Math.max(b.x1, b.x2), y1: Math.min(b.y1, b.y2), y2: Math.max(b.y1, b.y2) })),
    polygons: c.polygons ?? [],
    paths: (c.paths ?? []).map((p) => ({ ...p, pathtype: p.pathtype ?? 0 })),
    texts: (c.texts ?? []).map(({ mag: _m, ...t }) => t),
    refs: (c.refs ?? []).map((r) => ({ angle: 0, mag: 1, reflect: false, ...r })),
  }));

test("OASIS: magic, START with the grid, one CELL per structure, END of 256 bytes", () => {
  const bytes = writeOasis(sampleLibrary());
  assert.ok(isOasis(bytes));
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 13)), "%SEMI-OASIS\r\n");
  assert.equal(bytes[13], 1, "START");
  assert.deepEqual([...bytes.subarray(14, 18)], [3, 0x31, 0x2e, 0x30], "version 1.0");
  assert.deepEqual([...bytes.subarray(18, 21)], [0, 0xe8, 0x07], "1000 grid steps per micron");
  assert.equal(bytes[bytes.length - 256], 2, "the END record is the last 256 bytes");
  assert.equal(bytes[bytes.length - 1], 0, "no validation");
});

test("OASIS: every element reads back as written", () => {
  const lib = sampleLibrary();
  const back = readOasis(writeOasis(lib));
  assert.equal(back.dbUnit, 1e-9);
  assert.ok(Math.abs(back.userUnit - 0.001) < 1e-15);
  assert.deepEqual(norm(back), norm(lib));
});

test("OASIS: names and widths it cannot hold are refused with what to change", () => {
  const lib = sampleLibrary();
  assert.throws(() => writeOasis({ ...lib, cells: [{ ...lib.cells[0], name: "has space" }] }), (e: Error) => e instanceof OasisError && /rename "has space"/.test(e.message));
  assert.throws(() => writeOasis({ ...lib, cells: [{ name: "c", texts: [{ layer: 1, texttype: 0, x: 0, y: 0, text: "µ" }] }] }), /printable ASCII/);
});

test("OASIS: a path of odd width is written as the polygon it covers", () => {
  const lib = sampleLibrary();
  const odd = { ...lib, cells: [{ name: "c", paths: [{ layer: 1, datatype: 0, width: 15, points: [[0, 0], [100, 0], [100, 100]] as [number, number][] }, { layer: 2, datatype: 0, width: 15, pathtype: 2 as const, points: [[0, 0], [100, 0]] as [number, number][] }] }] };
  const back = readOasis(writeOasis(odd)).cells[0];
  assert.equal(back.paths?.length ?? 0, 0);
  assert.equal(back.polygons!.length, 2);
  const area = (pts: [number, number][]) => Math.abs(pts.reduce((a, p, i) => a + p[0] * pts[(i + 1) % pts.length][1] - pts[(i + 1) % pts.length][0] * p[1], 0)) / 2;
  // The bent path, 15 wide (7 on its left, 8 on its right), mitred at the bend: a 108 × 15 bar and
  // a 15 × 93 leg.
  const bent = back.polygons!.find((p) => p.layer === 1)!.points;
  assert.equal(area(bent), 108 * 15 + 15 * 93);
  // The flush ends: exactly 15 across, the extended one 15 longer.
  const ext = back.polygons!.find((p) => p.layer === 2)!.points;
  const ys = ext.map((p) => p[1]), xs = ext.map((p) => p[0]);
  assert.equal(Math.max(...ys) - Math.min(...ys), 15);
  assert.ok(Math.abs(Math.max(...xs) - Math.min(...xs) - 115) <= 1);
  assert.deepEqual(pathOutline([[0, 0], [100, 0]], 15, false), [[0, 7], [100, 7], [100, -8], [0, -8]]);
});

test("OASIS: CBLOCK decompression round-trips, and corrupt, cut-short or foreign files say what to do", () => {
  const lib = sampleLibrary();
  const ok = writeOasis(lib);
  assert.throws(() => readOasis(new TextEncoder().encode("HEADER")), /not an OASIS file/);
  assert.throws(() => readOasis(ok.subarray(0, 60)), /cut short/);

  // Compress the body between START and END into a CBLOCK (record 34, type 0 = RFC 1951 deflate).
  const u = (v: number) => {
    const out: number[] = [];
    do {
      let b = v & 0x7f;
      v = Math.floor(v / 128);
      if (v) b |= 0x80;
      out.push(b);
    } while (v);
    return out;
  };
  const startEnd = 13 + 1 + 4 + 3 + 13;
  const body = ok.subarray(startEnd, ok.length - 256);
  const comp = deflateRawSync(body);
  const cblock = new Uint8Array([...ok.subarray(0, startEnd), 34, 0, ...u(body.length), ...u(comp.length), ...comp, ...ok.subarray(ok.length - 256)]);
  assert.deepEqual(norm(readOasis(cblock)), norm(lib));

  // Also test dynamic Huffman CBLOCK on a larger generated PDK layout.
  const pdk = loadPdk(listPdkIds()[0]);
  const nand = nand2Cell(pdk);
  const bench = nand2BenchCell(nand);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [nand, bench] };
  const bigOas = exportOasis(generateLayoutFromCell(toCircuit(bench, { pdk, project }).circuit, { pdk }), { pdk });
  const bigBody = bigOas.subarray(startEnd, bigOas.length - 256);
  const bigComp = deflateRawSync(bigBody);
  const bigCblock = new Uint8Array([...bigOas.subarray(0, startEnd), 34, 0, ...u(bigBody.length), ...u(bigComp.length), ...bigComp, ...bigOas.subarray(bigOas.length - 256)]);
  assert.deepEqual(norm(readOasis(bigCblock)), norm(readOasis(bigOas)));

  // Truncated / corrupt / unsupported CBLOCK compression types reject cleanly.
  assert.throws(() => readOasis(new Uint8Array([...ok.subarray(0, startEnd), 34, 0, 0, 0])), /cut short/);
  assert.throws(() => readOasis(new Uint8Array([...ok.subarray(0, startEnd), 34, 1, 0, 0])), /Unsupported OASIS CBLOCK/);
  assert.throws(() => readOasis(new Uint8Array([...ok.subarray(0, startEnd), 34, 0, 4, 2, 0xff, 0xff])), /OASIS CBLOCK/);
});

test("OASIS: CTRAPEZOID records decode to exact polygon vertices", () => {
  const u = (v: number) => {
    const out: number[] = [];
    do {
      let b = v & 0x7f;
      v = Math.floor(v / 128);
      if (v) b |= 0x80;
      out.push(b);
    } while (v);
    return out;
  };
  const s = (v: number) => u(Math.abs(v) * 2 + (v < 0 ? 1 : 0));
  const str = (t: string) => [...u(t.length), ...new TextEncoder().encode(t)];
  const ctrap = (ct: number, w: number, h: number | null, x: number, y: number) => [
    26,
    0b1101_1011 | (h !== null ? 0b0010_0000 : 0),
    ...u(1), ...u(0), ...u(ct), ...u(w), ...(h !== null ? u(h) : []), ...s(x), ...s(y),
  ];
  const ctrap22 = [26, 0b1011_1011, ...u(1), ...u(0), ...u(22), ...u(60), ...s(0), ...s(0)];
  const file = new Uint8Array([
    ...new TextEncoder().encode("%SEMI-OASIS\r\n"),
    1, ...str("1.0"), 0, ...u(1000), 0, ...new Array(12).fill(0),
    14, ...str("traps"),
    ...ctrap(0, 100, 40, 10, 20),
    ...ctrap(4, 120, 30, 0, 0),
    ...ctrap(16, 50, null, 5, 5),
    ...ctrap(20, 80, null, 0, 0),
    ...ctrap22,
    2, ...u(252), ...new Array(252).fill(0), 0,
  ]);
  const lib = readOasis(file);
  const cell = lib.cells[0];
  assert.equal(cell.boxes?.length ?? 0, 0, "CTRAPEZOID is read as polygons, not boxes");
  assert.deepEqual(cell.polygons!.map((p) => p.points), [
    [[10, 20], [110, 20], [70, 60], [10, 60]],
    [[0, 0], [120, 0], [90, 30], [30, 30]],
    [[5, 5], [55, 5], [5, 55]],
    [[0, 0], [80, 0], [40, 40]],
    [[0, 0], [30, 30], [0, 60]],
  ]);
});

test("OASIS: a hand-made file with name tables, modal values, relative mode and repetitions", () => {
  // CELLNAME table after the cells (as many writers put it), a rectangle grid, a reused
  // rectangle size, relative coordinates and a placement by reference number.
  const u = (v: number) => {
    const out: number[] = [];
    do {
      let b = v & 0x7f;
      v = Math.floor(v / 128);
      if (v) b |= 0x80;
      out.push(b);
    } while (v);
    return out;
  };
  const s = (v: number) => u(Math.abs(v) * 2 + (v < 0 ? 1 : 0));
  const str = (t: string) => [...u(t.length), ...new TextEncoder().encode(t)];
  const body = [
    ...new TextEncoder().encode("%SEMI-OASIS\r\n"),
    1, ...str("1.0"), 0, ...u(1000), 0, ...new Array(12).fill(0),
    13, 0, // CELL by reference 0
    20, 0b0111_1111, ...u(1), ...u(0), ...u(100), ...u(50), ...s(0), ...s(0), 1, ...u(0), ...u(0), ...u(200), ...u(300), // 2x2 grid
    16, // relative from here
    20, 0b0001_1000, ...s(1000), ...s(-20), // same layer and size, moved
    13, 1,
    17, 0b1111_0000, ...u(0), ...s(10), ...s(20), // placement of cell 0
    16, 17, 0b0011_0011, ...s(5), ...s(5), // same cell, relative, R90 and mirrored
    3, ...str("leaf"), 3, ...str("top"),
    2, ...u(252), ...new Array(252).fill(0), 0,
  ];
  const lib = readOasis(new Uint8Array(body));
  assert.deepEqual(lib.cells.map((c) => c.name), ["leaf", "top"]);
  assert.deepEqual(lib.cells[0].boxes!.map((b) => [b.x1, b.y1, b.x2, b.y2]), [
    [0, 0, 100, 50], [200, 0, 300, 50], [0, 300, 100, 350], [200, 300, 300, 350], [1000, -20, 1100, 30],
  ]);
  assert.deepEqual(lib.cells[1].refs, [{ cell: "leaf", x: 10, y: 20 }, { cell: "leaf", x: 15, y: 25, angle: 90, reflect: true }]);
});

for (const id of listPdkIds()) {
  test(`[${id}] a generated layout with a turned, mirrored sub-cell: OASIS reads back to the same placements and shapes`, () => {
    const pdk = loadPdk(id);
    const nand = nand2Cell(pdk);
    const bench = nand2BenchCell(nand);
    const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [nand, bench] };
    const circuit = toCircuit(bench, { pdk, project }).circuit;
    let layout: LayoutCell = generateLayoutFromCell(circuit, { pdk }, { ports: ["y"], name: "bench" });
    layout = flipRef(rotateRef(layout, "X1"), "X1", "y");
    const oas = exportOasis(layout, { pdk });
    assert.deepEqual(norm(readOasis(oas)), norm(layoutToGds(layout, { pdk })), "the same library as the GDSII export");
    assert.ok(oas.length < exportGds(layout, { pdk }).length, "smaller than the GDSII");
    const back = gdsToLayout(oas, pdk);
    assert.deepEqual(back.refs!.map((r) => [r.x, r.y, r.rot, !!r.mirror]), layout.refs!.map((r) => [r.x, r.y, r.rot, !!r.mirror]));
    const boxes = (l: LayoutCell) => flattenLayout(l).shapes.filter((s) => s.layer !== "BOUNDARY").map((s) => `${s.layer}:${s.x1},${s.y1},${s.x2},${s.y2}`).sort();
    const written = new Set(boxes(back).map((s) => s.split(":")[0]));
    assert.deepEqual(boxes(back), boxes(layout).filter((s) => written.has(s.split(":")[0])));
  });
}

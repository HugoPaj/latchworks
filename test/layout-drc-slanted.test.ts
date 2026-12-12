// The built-in DRC on 45° polygons: a slanted wire is seen as the slabs inscribed in it
// (`rectilinearView`), which are narrower than the wire and step along its edge, so its width
// and notches are measured on its outline (perpendicular to a 45° edge) and its spacing between
// outlines. A wire of a legal width raises nothing; a narrow wire, a notched one and one too
// close to another shape still fail. Every package: the least width of its metal 3.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { runDrc, type LayoutCell } from "../core/layout.ts";
import { addOctagonalPath, addPolygonShape } from "../core/layout-edit.ts";
import { emptyCell } from "../core/tcl-magic.ts";
import { outlineDistance, outlineNotchGaps, outlineWidthGaps } from "../core/layout-drc-poly.ts";
import { octOutline } from "../core/layout-octo.ts";

const L = "MET3" as const;
const g = 5;
const even = (v: number) => Math.ceil(v / (2 * g)) * 2 * g;
// A zigzag: across, up at 45°, across, and a long 45° run.
const zig = (y = 0): [number, number][] => [[0, y], [20000, y], [40000, y + 20000], [60000, y + 20000], [90000, y + 50000]];

for (const id of ["sky130", "gf180mcu", "ihp-sg13g2"]) {
  const pdk = loadPdk(id);
  const base = emptyCell("slant", pdk);
  const min = base.rules.minWidth[L]!;
  const space = base.rules.minSpacing[L]!;

  test(`[${id}] a 45° wire at the least width raises no width or notch finding, and stays one piece`, () => {
    for (const w of [min, even(min * 1.25), even(min * 1.5), 2 * min]) {
      const { layout } = addOctagonalPath(base, L, zig(), w, { net: "a", chamfer: true });
      const found = runDrc(layout);
      assert.deepEqual(found.map((v) => `${v.rule} ${v.value}`), [], `w = ${w} nm`);
    }
  });

  test(`[${id}] a 45° wire narrower than the least width fails width, measured across the wire`, () => {
    const narrow = even(min * 0.8);
    const { layout } = addOctagonalPath(base, L, zig(), narrow, { net: "a", chamfer: true });
    const width = runDrc(layout).filter((v) => v.rule === "width");
    assert.ok(width.length > 0, "the narrow wire is flagged");
    // On the 45° run too, at the true width (not the slabs' narrower span).
    const diag = width.find((v) => v.bbox.x1 > 62000);
    assert.ok(diag, JSON.stringify(width.map((v) => v.bbox)));
    assert.ok(Math.abs(diag!.value - narrow) <= 2 * g, `measured ${diag!.value} for ${narrow}`);
    assert.ok(diag!.value < min);
  });

  test(`[${id}] a notch in a 45° polygon fails notch; one wide enough does not`, () => {
    // A slanted U: two 45° arms joined at one end, a slit between them.
    const arm = 2 * min;
    const shape = (slit: number): [number, number][] => {
      const a = Math.round((arm * Math.SQRT2) / g) * g, sl = Math.round((slit * Math.SQRT2) / g) * g;
      const X = 2 * a + sl, H = 30000, t = 2 * min;
      return [[0, 0], [X, 0], [X, t], [X + H, t + H], [a + sl + H, t + H], [a + sl, t], [a, t], [a + H, t + H], [H, t + H], [0, t]];
    };
    const tight = addPolygonShape(base, L, shape(even(space * 0.5)), { net: "a" }).layout;
    const t = runDrc(tight).filter((v) => v.rule === "notch");
    assert.ok(t.length > 0, "the narrow slit is flagged");
    assert.ok(t.every((v) => v.value < space));
    const open = addPolygonShape(base, L, shape(even(space * 1.2)), { net: "a" }).layout;
    assert.deepEqual(runDrc(open).filter((v) => v.rule === "notch" || v.rule === "width").map((v) => `${v.rule} ${v.value}`), []);
  });

  test(`[${id}] two 45° wires: spacing measured between their outlines`, () => {
    const w = 2 * min;
    // Two parallel 45° wires, a perpendicular gap apart.
    const pair = (gap: number): LayoutCell => {
      const off = Math.round(((w + gap) * Math.SQRT2) / g) * g; // horizontal offset of the second centreline
      let c = addOctagonalPath(base, L, [[0, 0], [40000, 40000]], w, { net: "a" }).layout;
      c = addOctagonalPath(c, L, [[off, 0], [off + 40000, 40000]], w, { net: "b" }).layout;
      return c;
    };
    const near = runDrc(pair(even(space * 0.7))).filter((v) => v.rule === "spacing");
    assert.equal(near.length, 1, JSON.stringify(near));
    assert.ok(near[0].value < space && near[0].value > space * 0.6, `${near[0].value}`);
    assert.deepEqual(runDrc(pair(even(space * 1.1))).map((v) => `${v.rule} ${v.value}`), []);
    // One gap short by less than a slab: the slabs alone would miss it; the outlines do not.
    const justUnder = runDrc(pair(space - 4 * g)).filter((v) => v.rule === "spacing");
    assert.equal(justUnder.length, 1);
  });
}

test("outline measurements: width perpendicular to a 45° edge, notch outside, distance between outlines", () => {
  const ring = octOutline([[0, 0], [10000, 10000]], 2000, { grid: g });
  assert.deepEqual(outlineWidthGaps(ring, 1990), []);
  const gaps = outlineWidthGaps(ring, 2100);
  assert.ok(gaps.length >= 1 && gaps.every((x) => Math.abs(x.d - 2000) < 10), JSON.stringify(gaps.map((x) => x.d)));
  assert.deepEqual(outlineNotchGaps(ring, 5000), []);
  const other = ring.map(([x, y]): [number, number] => [x + 4243, y]);
  const d = outlineDistance(ring, other);
  assert.ok(Math.abs(d.d - (4243 / Math.SQRT2 - 2000)) < 10, `${d.d}`);
  assert.equal(outlineDistance(ring, ring.map(([x, y]): [number, number] => [x + 100, y])).d, 0);
});

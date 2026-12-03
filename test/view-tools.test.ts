// Unit tests for the viewing and editing tools of the result viewer, the schematic and the
// layout: the value axis that follows the x window and zooms on its own (app/src/ui/wave-yrange.ts),
// zoom to a dragged box (app/src/canvas/zoom-box.ts, `zoomBoxView`), dragging the selected
// layout shapes, pins and labels on the grid (core/layout-edit.ts), and the schematic as an
// SVG file and a print page (app/src/model/schematic-export.ts). No simulator, no browser.

import assert from "node:assert/strict";
import { test } from "node:test";
import { panY, rangeIn, valueAtPixel, visibleYRange, zoomY } from "../app/src/ui/wave-yrange.ts";
import { boxFromCorners, schematicViewForBox } from "../app/src/canvas/zoom-box.ts";
import { fitView, zoomBoxView } from "../app/src/screens/layout-view.ts";
import { schematicPrintHtml, schematicSvgFile } from "../app/src/model/schematic-export.ts";
import { renderSchematicSvg } from "../core/agent-svg.ts";
import { generateLayoutFromCell, runDrc, runLvs, type LayoutCell } from "../core/layout.ts";
import { addLabel, addPin, addRectangle, gridNm, movePinOrLabel, movingShapeIds, selectionItems, translateItems } from "../core/layout-edit.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import type { Project } from "../core/model/types.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";

// ---------- value axis ----------

const line = (n: number, f: (i: number) => number) => ({ x: Float64Array.from({ length: n }, (_, i) => i), y: Float64Array.from({ length: n }, (_, i) => f(i)) });

test("rangeIn gives the same extremes as a plain scan, over any span of a long signal", () => {
  const n = 5000;
  const y = Float64Array.from({ length: n }, (_, i) => Math.sin(i * 0.013) * (1 + i / 1000) + (i === 3333 ? 40 : 0));
  for (const [a, b] of [[0, n - 1], [0, 10], [17, 4093], [1024, 2047], [3333, 3333], [4000, 4999], [5, 4]]) {
    let min = Infinity, max = -Infinity;
    for (let i = a; i <= b; i++) {
      min = Math.min(min, y[i]);
      max = Math.max(max, y[i]);
    }
    const r = rangeIn(y, a, b);
    assert.equal(r.min, min, `${a}..${b}`);
    assert.equal(r.max, max, `${a}..${b}`);
  }
});

test("the value axis follows the x window: a start-up step outside it is left out, the curve is interpolated at the edges", () => {
  // A 0 → 10 V step settling at 1 V with a 1 mV ripple: zoomed into the steady state the range is the ripple.
  const c = line(2000, (i) => (i < 10 ? 10 : 1 + 0.001 * Math.sin(i)));
  const whole = visibleYRange([c], 0, 1999);
  assert.equal(whole.max, 10);
  const steady = visibleYRange([c], 500, 1500);
  assert.ok(steady.min > 0.998 && steady.max < 1.002, `${steady.min}..${steady.max}`);
  // A ramp seen between two samples: the edges are interpolated, not the nearest points.
  const ramp = line(11, (i) => i * 10);
  const r = visibleYRange([ramp], 2.5, 3.5);
  assert.ok(Math.abs(r.min - 25) < 1e-9 && Math.abs(r.max - 35) < 1e-9, `${r.min}..${r.max}`);
  // A curve that does not reach the window adds nothing; several curves share one range.
  assert.deepEqual(visibleYRange([line(5, () => 3)], 10, 20), { min: Infinity, max: -Infinity });
  const both = visibleYRange([line(100, () => -2), line(100, (i) => i)], 10, 20);
  assert.deepEqual(both, { min: -2, max: 20 });
  // XY plots (x not monotonic) take every point.
  const xy = { x: Float64Array.from([5, 1, 9, 3]), y: Float64Array.from([1, -4, 7, 2]) };
  assert.deepEqual(visibleYRange([xy], 0, 0, true), { min: -4, max: 7 });
  // NaN samples are skipped.
  assert.deepEqual(visibleYRange([{ x: Float64Array.from([0, 1, 2]), y: Float64Array.from([NaN, 2, 3]) }], 0, 2), { min: 2, max: 3 });
});

test("the value axis zooms around the pointer and pans, and pixel heights map back to values", () => {
  const [a, b] = zoomY([0, 10], 5, 0.5);
  assert.deepEqual([a, b], [2.5, 7.5]);
  const [c, d] = zoomY([0, 10], 0, 2);
  assert.deepEqual([c, d], [0, 20]);
  // Zooming in without end never collapses the range to nothing.
  let r: [number, number] = [1, 2];
  for (let i = 0; i < 200; i++) r = zoomY(r, 1.5, 0.1);
  assert.ok(r[1] > r[0], `${r}`);
  assert.deepEqual(panY([0, 10], -3), [-3, 7]);
  // A lane from y = 100 to 300 px over [0, 10]: its top is 10, its bottom 0, its middle 5.
  assert.equal(valueAtPixel([0, 10], 100, 200, 100), 10);
  assert.equal(valueAtPixel([0, 10], 100, 200, 300), 0);
  assert.equal(valueAtPixel([0, 10], 100, 200, 200), 5);
});

// ---------- zoom to box ----------

test("schematic zoom to box: the dragged box fills the canvas, centred, within the zoom limits; a click is not a zoom", () => {
  const box = boxFromCorners({ x: 300, y: 200 }, { x: 100, y: 100 });
  assert.deepEqual(box, { x1: 100, y1: 100, x2: 300, y2: 200 });
  const v = schematicViewForBox(box, 1032, 532, { zoomNow: 1 })!;
  // Fit: min((1032-32)/200, (532-32)/100) = 5, so the box spans the width less the margins.
  assert.equal(v.zoom, 5);
  const centre = { x: v.x + 1032 / 2 / v.zoom, y: v.y + 532 / 2 / v.zoom };
  assert.deepEqual(centre, { x: 200, y: 150 });
  // A wide area clamps to the smallest zoom, a tiny one to the largest.
  assert.equal(schematicViewForBox({ x1: 0, y1: 0, x2: 1e6, y2: 10 }, 800, 600)!.zoom, 0.3);
  assert.equal(schematicViewForBox({ x1: 0, y1: 0, x2: 20, y2: 10 }, 800, 600, { zoomNow: 1 })!.zoom, 5);
  assert.equal(schematicViewForBox({ x1: 0, y1: 0, x2: 3, y2: 2 }, 800, 600, { zoomNow: 1 }), null);
  assert.equal(schematicViewForBox(box, 0, 600), null);
});

test("layout zoom to box fits the box like Fit, capped at the wheel's largest scale, and ignores a click", () => {
  const b = { x1: 1000, y1: 2000, x2: 11000, y2: 7000 };
  const now = { scale: 0.01, ox: 0, oy: 0 };
  assert.deepEqual(zoomBoxView(b, 800, 600, now), fitView(b, 800, 600));
  const tiny = zoomBoxView({ x1: 0, y1: 0, x2: 2, y2: 2 }, 800, 600, { scale: 10, ox: 0, oy: 0 })!;
  assert.equal(tiny.scale, 50);
  // The box's centre lands in the canvas's centre (screen y grows downwards).
  assert.equal(tiny.ox + 1 * tiny.scale, 400);
  assert.equal(tiny.oy - 1 * tiny.scale, 300);
  assert.equal(zoomBoxView({ x1: 0, y1: 0, x2: 100, y2: 100 }, 800, 600, { scale: 0.01, ox: 0, oy: 0 }), null);
});

// ---------- layout drag-move ----------

function inverter(pdk: Pdk) {
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  return { circuit, layout: generateLayoutFromCell(circuit, { pdk }, { name: "inv", route: true }) };
}

for (const id of listPdkIds()) {
  test(`[${id}] dragging selected shapes moves them, the pins and labels on them, snapped to the grid, without new DRC or LVS problems`, () => {
    const pdk = loadPdk(id);
    const { circuit, layout: base } = inverter(pdk);
    const lam = base.lambda;
    const g = gridNm(base);
    const at = { x: base.bbox.x2 + 60 * lam, y: base.bbox.y2 + 60 * lam };
    const a = addRectangle(base, "MET2", { x1: at.x, y1: at.y, x2: at.x + 30 * lam, y2: at.y + 30 * lam });
    const b = addRectangle(a.layout, "MET2", { x1: at.x + 80 * lam, y1: at.y, x2: at.x + 110 * lam, y2: at.y + 30 * lam });
    const ids = [...a.added, ...b.added];
    const r1 = b.layout.shapes.find((s) => s.id === a.added[0])!;
    let layout: LayoutCell = addLabel(b.layout, { text: "note", layer: "MET2", x: r1.x1 + g, y: r1.y1 + g });
    const drcBefore = runDrc(layout).length;
    const lvsBefore = runLvs(circuit, layout, { pdk }).clean;

    const items = selectionItems(layout, ids);
    assert.deepEqual(movingShapeIds(layout, items).sort(), [...ids].sort());
    // An off-grid drag lands on the grid; every selected shape moves by the same amount.
    const dx = 7 * lam + 3, dy = -5 * lam - 1;
    const moved = translateItems(layout, items, dx, dy);
    const sx = Math.round(dx / g) * g, sy = Math.round(dy / g) * g;
    for (const sid of ids) {
      const was = layout.shapes.find((s) => s.id === sid)!;
      const now = moved.shapes.find((s) => s.id === sid)!;
      assert.equal(now.x1 - was.x1, sx, sid);
      assert.equal(now.y1 - was.y1, sy, sid);
      assert.equal(now.x1 % g, 0);
      assert.equal(now.y2 % g, 0);
    }
    // The label on the moved shape went with it; the cell's other shapes stayed.
    assert.equal(moved.labels.at(-1)!.x, layout.labels.at(-1)!.x + sx);
    for (const s of layout.shapes.filter((s) => !ids.includes(s.id) && s.layer !== "BOUNDARY")) assert.deepEqual(moved.shapes.find((q) => q.id === s.id), s);
    assert.equal(runDrc(moved).length, drcBefore);
    assert.equal(runLvs(circuit, moved, { pdk }).clean, lvsBefore);
    // A drag shorter than half a grid step changes nothing.
    assert.equal(translateItems(layout, items, g / 3, -g / 3), layout);

    // Dragging a device takes its own wiring along: movingShapeIds lists them for the preview.
    const dev = layout.devices[0];
    const owned = movingShapeIds(layout, selectionItems(layout, [], [dev.id]));
    assert.ok(owned.length > 0);
    const shifted = translateItems(layout, selectionItems(layout, [], [dev.id]), 0, 40 * lam);
    for (const sid of owned) {
      const was = layout.shapes.find((s) => s.id === sid);
      const now = shifted.shapes.find((s) => s.id === sid);
      if (was && now) assert.equal(now.y1 - was.y1, Math.round((40 * lam) / g) * g, sid);
    }

    // A pin and a label drag on their own, snapped.
    const pinBox = { x1: r1.x1, y1: r1.y1, x2: r1.x1 + 4 * lam, y2: r1.y1 + 4 * lam };
    layout = addPin(layout, { name: "probe", layer: "MET2", ...pinBox });
    const pi = layout.pins.length - 1;
    const p2 = movePinOrLabel(layout, { kind: "pin", index: pi }, 3 * lam + 1, 2 * lam - 1);
    assert.equal(p2.pins[pi].x1 - layout.pins[pi].x1, Math.round((3 * lam + 1) / g) * g);
    assert.equal(p2.pins[pi].y2 - layout.pins[pi].y2, Math.round((2 * lam - 1) / g) * g);
    assert.equal(p2.pins[pi].name, "probe");
    const li = layout.labels.length - 1;
    const l2 = movePinOrLabel(layout, { kind: "label", index: li }, -g * 4, g * 2);
    assert.deepEqual([l2.labels[li].x, l2.labels[li].y], [layout.labels[li].x - 4 * g, layout.labels[li].y + 2 * g]);
    assert.equal(movePinOrLabel(layout, { kind: "label", index: li }, 0, 0), layout);
    assert.throws(() => movePinOrLabel(layout, { kind: "pin", index: 999 }, g, g), /no longer in the layout/);
  });
}

// ---------- schematic export ----------

function env(pdk: Pdk) {
  const cell = inverterCell(pdk);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  return { cell, env: { pdk, project } };
}

test("Export SVG writes a standalone SVG file of the schematic in light colours", () => {
  const { cell, env: e } = env(loadPdk(listPdkIds()[0]));
  const svg = schematicSvgFile(cell, e);
  assert.match(svg, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<svg /);
  assert.match(svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /<\/svg>\n$/);
  // Every part's name is in the drawing.
  for (const p of cell.parts.filter((p) => p.name && p.kind !== "wire")) assert.ok(svg.includes(`>${p.name}<`), p.name);
  // The print theme draws black on white, without the dot grid.
  const print = renderSchematicSvg(cell, e, { theme: "print" });
  assert.ok(print.includes("#ffffff") && print.includes("#000000"));
  assert.ok(!print.includes("#0f1115"));
  const dark = renderSchematicSvg(cell, e, { theme: "dark" });
  assert.notEqual(dark, print);
});

test("Print makes an A4 landscape page of the schematic with a title block, safe against markup in names", () => {
  const { cell, env: e } = env(loadPdk(listPdkIds()[0]));
  const html = schematicPrintHtml({ ...cell, name: "amp<1>&co" }, e, new Date("2026-03-04T12:00:00Z"));
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /@page \{ size: A4 landscape/);
  assert.match(html, /<title>amp&lt;1&gt;&amp;co schematic<\/title>/);
  assert.ok(html.includes("2026-03-04"));
  assert.ok(html.includes(e.pdk.manifest.name));
  assert.ok(!html.includes("amp<1>"));
  // The drawing scales to the sheet: no fixed size, kept in proportion.
  const svg = html.slice(html.indexOf("<svg"), html.indexOf("</svg>"));
  assert.match(svg, /preserveAspectRatio="xMidYMid meet"/);
  assert.doesNotMatch(svg.slice(0, svg.indexOf(">")), / width="/);
});

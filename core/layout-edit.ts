// Layout editing operations beyond move / rotate / flip / route: drawing rectangles, rectilinear
// polygons and paths on a layer, via stacks between any two conducting layers, stretching
// edges, aligning and distributing, and arraying a selection.
// Pure: every function takes a LayoutCell and returns a new one (or throws an Error whose
// message says what to do), so the app's undo history, the CLI and the tests share them.
// Shapes stay rectangles: a polygon is stored as the rectangles that cover it and a path as one
// rectangle per segment, which is how they are written to GDS and checked by DRC.

import {
  bboxOf,
  cutBox,
  instanceGroup,
  LAYER,
  layerIndexInStack,
  moveLayoutInstance,
  newShapeId,
  pushViaStack,
  withUpdatedBounds,
  type Box,
  type LayerName,
  type LayoutCell,
  type LayoutLabel,
  type LayoutPin,
  type LayoutRect,
} from "./layout.ts";
import { flattenLayout, refBounds } from "./layout-spatial.ts";
import { Builder, tieRow } from "./layout-pcell.ts";
import { runDrc } from "./layout-drc.ts";
import { clearanceOf, cutCountProblem, pointExtentProblem } from "./layout-types.ts";
import { boxOfPoints, isManhattan, manhattanize, decomposeRectilinear, overlaps, polygonSignedArea, subtract, touches, UnionFind, withMappedPoints, type PolyPoints, type Pt } from "./layout-spatial.ts";
import { octOutline } from "./layout-octo.ts";
import { rehookPlacement } from "./layout-macro.ts";

export type { Pt };

/** A thing the user can arrange: a drawn shape, a device instance (with its matched partner), or a placed sub-cell. */
export type LayoutItem = { kind: "shape"; id: string } | { kind: "instance"; id: string } | { kind: "ref"; id: string };

export interface EditResult {
  layout: LayoutCell;
  /** Ids of the shapes the edit created (to select them afterwards). */
  added: string[];
}

/** The manufacturing grid of the layout in nm (from the PDK package; 5 nm when it gives none). */
export const gridNm = (layout: LayoutCell): number => (layout.rules.grid && layout.rules.grid > 0 ? layout.rules.grid : 5);
const snapTo = (v: number, g: number) => Math.round(v / g) * g || 0;
const ceilTo = (v: number, g: number) => Math.ceil(v / g) * g || 0;
const um = (nm: number) => `${(nm / 1000).toFixed(3).replace(/\.?0+$/, "") || "0"} µm`;

function withNet(r: LayoutRect, net: string | undefined): LayoutRect {
  if (net) return { ...r, net };
  const { net: _drop, ...rest } = r;
  return rest;
}

/** The layers a via stack can join, bottom to top. */
export const VIA_LAYERS: LayerName[] = ["DIFF", "POLY", "MET1", "MET2", "MET3", "MET4", "MET5", "TOPMETAL1", "TOPMETAL2"];

// ---------- rectangles ----------

/**
 * Draws a rectangle on `layer`, snapped to the grid. On a cut layer whose cuts have an exact
 * size, the rectangle is filled with an array of exact cuts at the minimum cut spacing instead.
 */
export function addRectangle(layout: LayoutCell, layer: LayerName, box: Box, opts: { net?: string } = {}): EditResult {
  const g = gridNm(layout);
  const b: Box = { x1: snapTo(Math.min(box.x1, box.x2), g), y1: snapTo(Math.min(box.y1, box.y2), g), x2: snapTo(Math.max(box.x1, box.x2), g), y2: snapTo(Math.max(box.y1, box.y2), g) };
  if (layer === "BOUNDARY") throw new Error("The cell boundary is drawn automatically. Pick a mask layer in the Layers list and draw again.");
  const exact = layout.rules.cutSize?.[layer];
  let rects: LayoutRect[];
  if (LAYER[layer].kind === "cut" && exact) {
    rects = cutArray(layout, layer, b).map((c) => withNet({ id: newShapeId("u"), layer, ...c, role: "user" }, opts.net));
  } else {
    if (b.x2 <= b.x1 || b.y2 <= b.y1) throw new Error(`The rectangle is narrower than the ${um(g)} grid. Drag a larger area.`);
    rects = [withNet({ id: newShapeId("u"), layer, ...b, role: "user" }, opts.net)];
  }
  return { layout: withUpdatedBounds(layout, [...layout.shapes, ...rects]), added: rects.map((r) => r.id) };
}

/** Exact-size cuts filling `b` at the minimum cut spacing (at least one, centred). */
export function cutArray(layout: LayoutCell, layer: LayerName, b: Box): Box[] {
  const g = gridNm(layout);
  const size = layout.rules.cutSize?.[layer] ?? layout.rules.minWidth[layer] ?? 2 * layout.lambda;
  const space = ceilTo(layout.rules.minSpacing[layer] ?? size, g);
  const pitch = size + space;
  const nx = Math.max(1, Math.floor((b.x2 - b.x1 - size) / pitch) + 1);
  const ny = Math.max(1, Math.floor((b.y2 - b.y1 - size) / pitch) + 1);
  const many = cutCountProblem(nx, ny);
  if (many) throw new Error(many);
  const x0 = snapTo((b.x1 + b.x2) / 2 - ((nx - 1) * pitch + size) / 2, g);
  const y0 = snapTo((b.y1 + b.y2) / 2 - ((ny - 1) * pitch + size) / 2, g);
  const out: Box[] = [];
  for (let i = 0; i < nx; i++)
    for (let j = 0; j < ny; j++) {
      const x = x0 + i * pitch, y = y0 + j * pitch;
      out.push(cutBox(layout.rules, layer, { x1: x, y1: y, x2: x + size, y2: y + size }));
    }
  return out;
}

// ---------- polygons ----------

export { manhattanize, decomposeRectilinear };

/** Draws a rectilinear polygon (corner points, snapped to the grid) on `layer`, stored as rectangles. */
export function addPolygon(layout: LayoutCell, layer: LayerName, points: Pt[], opts: { net?: string } = {}): EditResult {
  const g = gridNm(layout);
  if (LAYER[layer].kind === "cut") throw new Error(`${LAYER[layer].label} cuts have a fixed size. Use the Via tool, or draw a rectangle on this layer to fill it with cuts.`);
  if (layer === "BOUNDARY") throw new Error("The cell boundary is drawn automatically. Pick a mask layer in the Layers list and draw again.");
  const boxes = decomposeRectilinear(points.map((p) => ({ x: snapTo(p.x, g), y: snapTo(p.y, g) })));
  if (!boxes.length) throw new Error("A polygon needs at least three corners that enclose an area. Click the corners, then press Enter or double-click to close it.");
  const rects = boxes.map((b) => withNet({ id: newShapeId("u"), layer, ...b, role: "user" }, opts.net));
  return { layout: withUpdatedBounds(layout, [...layout.shapes, ...rects]), added: rects.map((r) => r.id) };
}

/**
 * Draws a polygon of any angle (45° edges included) on `layer` as one shape with its true
 * vertices (`points`, snapped to the grid) and its exact bounding box. A polygon whose edges
 * are all horizontal or vertical is stored as rectangles instead (`addPolygon`), unless
 * `keepPoints` is set.
 */
export function addPolygonShape(layout: LayoutCell, layer: LayerName, points: Pt[] | PolyPoints, opts: { net?: string; role?: LayoutRect["role"]; keepPoints?: boolean } = {}): EditResult {
  const g = gridNm(layout);
  if (LAYER[layer].kind === "cut") throw new Error(`${LAYER[layer].label} cuts have a fixed size. Use the Via tool, or draw a rectangle on this layer to fill it with cuts.`);
  if (layer === "BOUNDARY") throw new Error("The cell boundary is drawn automatically. Pick a mask layer in the Layers list and draw again.");
  const raw: PolyPoints = points.map((p) => (Array.isArray(p) ? [p[0], p[1]] : [p.x, p.y]));
  const pts: PolyPoints = [];
  for (const [x, y] of raw) {
    const q: [number, number] = [snapTo(x, g), snapTo(y, g)];
    const last = pts[pts.length - 1];
    if (!last || last[0] !== q[0] || last[1] !== q[1]) pts.push(q);
  }
  while (pts.length > 1 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) pts.pop();
  if (pts.length < 3 || Math.abs(polygonSignedArea(pts)) < g * g) throw new Error("A polygon needs at least three corners that enclose an area. Click the corners, then press Enter or double-click to close it.");
  if (isManhattan(pts) && !opts.keepPoints) return addPolygon(layout, layer, pts.map(([x, y]) => ({ x, y })), { net: opts.net });
  const shape = withNet({ id: newShapeId("u"), layer, ...boxOfPoints(pts), points: pts, role: opts.role ?? "user" }, opts.net);
  return { layout: withUpdatedBounds(layout, [...layout.shapes, shape]), added: [shape.id] };
}

/**
 * Draws a wire `width` nm wide along `points` on `layer` with 45° mitered bends: every step is
 * made horizontal, vertical or 45° (a slanted step becomes a 45° run then a straight one), a
 * 90° corner is chamfered with a 45° run as long as the width unless `chamfer` is false, and
 * the wire is one polygon shape with its true vertices.
 */
export function addOctagonalPath(layout: LayoutCell, layer: LayerName, points: Pt[] | PolyPoints, width?: number, opts: { net?: string; chamfer?: boolean; role?: LayoutRect["role"] } = {}): EditResult {
  const g = gridNm(layout);
  if (LAYER[layer].kind === "cut") throw new Error(`${LAYER[layer].label} cuts have a fixed size. Use the Via tool to place them.`);
  if (layer === "BOUNDARY") throw new Error("The cell boundary is drawn automatically. Pick a mask layer in the Layers list and draw again.");
  const w = Math.max(2 * g, ceilTo(width ?? defaultPathWidth(layout, layer), 2 * g));
  let pts: [number, number][] = points.map((p) => (Array.isArray(p) ? [snapTo(p[0], g), snapTo(p[1], g)] : [snapTo(p.x, g), snapTo(p.y, g)]));
  if (opts.chamfer !== false) pts = chamferCorners(pts, w, g);
  const outline = octOutline(pts, w, { grid: g });
  const shape = withNet({ id: newShapeId("u"), layer, ...boxOfPoints(outline), points: outline, role: opts.role ?? "user" }, opts.net);
  return { layout: withUpdatedBounds(layout, [...layout.shapes, shape]), added: [shape.id] };
}

/** Each 90° corner of a rectilinear centerline cut by a 45° run `w` long (kept inside the shorter leg). */
function chamferCorners(pts: [number, number][], w: number, g: number): [number, number][] {
  const out: [number, number][] = [pts[0]];
  for (let i = 1; i + 1 < pts.length; i++) {
    const [ax, ay] = pts[i - 1], [bx, by] = pts[i], [cx, cy] = pts[i + 1];
    const d1 = [Math.sign(bx - ax), Math.sign(by - ay)], d2 = [Math.sign(cx - bx), Math.sign(cy - by)];
    const orth = (d1[0] === 0) !== (d1[1] === 0) && (d2[0] === 0) !== (d2[1] === 0) && d1[0] * d2[0] + d1[1] * d2[1] === 0;
    if (!orth) {
      out.push(pts[i]);
      continue;
    }
    const l1 = Math.abs(bx - ax) + Math.abs(by - ay), l2 = Math.abs(cx - bx) + Math.abs(cy - by);
    const c = Math.floor(Math.min(w / 2, l1 / 2, l2 / 2) / g) * g;
    if (c <= 0) {
      out.push(pts[i]);
      continue;
    }
    out.push([bx - d1[0] * c, by - d1[1] * c], [bx + d2[0] * c, by + d2[1] * c]);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

// ---------- paths ----------

/** The default path width on a layer: its minimum width, rounded up to the grid. */
export function defaultPathWidth(layout: LayoutCell, layer: LayerName): number {
  return ceilTo(layout.rules.minWidth[layer] ?? 3 * layout.lambda, gridNm(layout));
}

/**
 * Draws a path of `width` nm through `points` on `layer`: one rectangle per segment, each
 * extended by half the width at its ends so corners are filled. Diagonal steps become L-bends.
 */
export function addPath(layout: LayoutCell, layer: LayerName, points: Pt[], opts: { width?: number; net?: string } = {}): EditResult {
  const g = gridNm(layout);
  if (LAYER[layer].kind === "cut") throw new Error(`${LAYER[layer].label} cuts have a fixed size. Use the Via tool to place them.`);
  if (layer === "BOUNDARY") throw new Error("The cell boundary is drawn automatically. Pick a mask layer in the Layers list and draw again.");
  const w = Math.max(g, ceilTo(opts.width ?? defaultPathWidth(layout, layer), g));
  const lo = Math.floor(w / 2 / g) * g, hi = w - lo;
  const pts = points.map((p) => ({ x: snapTo(p.x, g), y: snapTo(p.y, g) }));
  const rects: LayoutRect[] = [];
  const seg = (a: Pt, b: Pt) => {
    if (a.x === b.x && a.y === b.y) return;
    if (a.x !== b.x && a.y !== b.y) {
      const elbow = { x: b.x, y: a.y };
      seg(a, elbow);
      seg(elbow, b);
      return;
    }
    rects.push(withNet({ id: newShapeId("u"), layer, x1: Math.min(a.x, b.x) - lo, y1: Math.min(a.y, b.y) - lo, x2: Math.max(a.x, b.x) + hi, y2: Math.max(a.y, b.y) + hi, role: "user" }, opts.net));
  };
  for (let i = 0; i + 1 < pts.length; i++) seg(pts[i], pts[i + 1]);
  if (!rects.length) throw new Error("A path needs two different points. Click where it starts, then each corner, and press Enter or double-click at the end.");
  return { layout: withUpdatedBounds(layout, [...layout.shapes, ...rects]), added: rects.map((r) => r.id) };
}

// ---------- vias ----------

/**
 * Places a via stack joining `from` and `to` (any two of diffusion, poly, metal 1-3) at a point:
 * exact-size cuts with the PDK's enclosure, end enclosure, width and area on every pad.
 */
export function placeVia(layout: LayoutCell, at: Pt, from: LayerName, to: LayerName, opts: { net?: string } = {}): EditResult {
  const g = gridNm(layout);
  const a = layerIndexInStack(from), b = layerIndexInStack(to);
  if (!VIA_LAYERS.includes(from) || !VIA_LAYERS.includes(to) || a < 0 || b < 0) throw new Error(`A via joins two of ${VIA_LAYERS.map((l) => LAYER[l].label).join(", ")}. Pick those layers in the Via options.`);
  if (a === b) throw new Error(`${LAYER[from].label} and ${LAYER[to].label} are not joined by a cut. Pick a lower and a higher layer in the Via options (for example ${LAYER.MET1.label} and ${LAYER.MET2.label}).`);
  const added: LayoutRect[] = [];
  pushViaStack(added, snapTo(at.x, g), snapTo(at.y, g), from, to, opts.net ?? "", layout.rules, g);
  const rects = added.map((r) => withNet(r, opts.net));
  return { layout: withUpdatedBounds(layout, [...layout.shapes, ...rects]), added: rects.map((r) => r.id) };
}

// ---------- selection ----------

const isOwnedByDevice = (s: LayoutRect) => s.role !== "route" && s.role !== "user" && s.role !== "cell";

/** The instances and free shapes a set of selected shapes stands for (a device's shapes stand for the device). */
export function selectionItems(layout: LayoutCell, shapeIds: string[], instanceIds: string[] = []): LayoutItem[] {
  const items: LayoutItem[] = [];
  const inst = new Set<string>();
  const addInst = (id: string) => {
    const d = layout.devices.find((x) => x.id === id);
    if (!d || inst.has(id) || (d.matchedWith && inst.has(d.matchedWith))) return;
    inst.add(id);
    items.push({ kind: "instance", id });
  };
  for (const id of instanceIds) addInst(id);
  for (const id of shapeIds) {
    const s = layout.shapes.find((x) => x.id === id);
    if (!s || s.layer === "BOUNDARY") continue;
    const owner = s.device ?? (isOwnedByDevice(s) ? layout.devices.find((d) => s.x1 >= d.bbox.x1 && s.x2 <= d.bbox.x2 && s.y1 >= d.bbox.y1 && s.y2 <= d.bbox.y2)?.id : undefined);
    if (owner) addInst(owner);
    else items.push({ kind: "shape", id });
  }
  return items;
}

/** The box an item occupies. */
export function itemBox(layout: LayoutCell, item: LayoutItem): Box | null {
  if (item.kind === "shape") {
    const s = layout.shapes.find((x) => x.id === item.id);
    return s ? { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 } : null;
  }
  if (item.kind === "ref") {
    const r = layout.refs?.find((x) => x.id === item.id);
    return r ? refBounds(layout, r) : null;
  }
  const grp = instanceGroup(layout, item.id);
  if (!grp) return null;
  return bboxOf(layout.devices.filter((d) => grp.ids.has(d.id)).map((d) => d.bbox));
}

/** Shapes and instances whose boxes lie entirely inside `area` (an area select). */
export function shapesInside(layout: LayoutCell, area: Box, visible?: Partial<Record<LayerName, boolean>>): string[] {
  return layout.shapes
    .filter((s) => s.layer !== "BOUNDARY" && (!visible || visible[s.layer] !== false) && s.x1 >= area.x1 && s.x2 <= area.x2 && s.y1 >= area.y1 && s.y2 <= area.y2)
    .map((s) => s.id);
}

/** Moves items by (dx, dy) nm on the grid. */
export function translateItems(layout: LayoutCell, items: LayoutItem[], dx: number, dy: number): LayoutCell {
  const g = gridNm(layout);
  const sdx = snapTo(dx, g), sdy = snapTo(dy, g);
  if (!sdx && !sdy) return layout;
  const seen = new Set<string>();
  items = items.filter((i) => {
    const k = `${i.kind}:${i.id}`;
    const partner = i.kind === "instance" ? layout.devices.find((d) => d.id === i.id)?.matchedWith : undefined;
    if (seen.has(k) || (partner && seen.has(`instance:${partner}`))) return false;
    seen.add(k);
    return true;
  });
  let next = layout;
  const shapeIds = new Set(items.filter((i) => i.kind === "shape").map((i) => i.id));
  if (shapeIds.size) {
    // labels and pins drawn on a moved shape go with it
    const moved = next.shapes.filter((s) => shapeIds.has(s.id));
    const on = (layer: LayerName, b: Box) => moved.some((s) => s.layer === layer && b.x1 >= s.x1 && b.x2 <= s.x2 && b.y1 >= s.y1 && b.y2 <= s.y2);
    const labels = next.labels.map((l) => (on(l.layer, { x1: l.x, y1: l.y, x2: l.x, y2: l.y }) ? { ...l, x: l.x + sdx, y: l.y + sdy } : l));
    const pins = next.pins.map((p) => (on(p.layer, p) ? { ...p, x1: p.x1 + sdx, x2: p.x2 + sdx, y1: p.y1 + sdy, y2: p.y2 + sdy } : p));
    next = withUpdatedBounds(next, next.shapes.map((s) => (shapeIds.has(s.id) ? withMappedPoints(s, { x1: s.x1 + sdx, x2: s.x2 + sdx, y1: s.y1 + sdy, y2: s.y2 + sdy }, (x, y) => ({ x: x + sdx, y: y + sdy })) : s)), { labels, pins });
  }
  for (const it of items) if (it.kind === "instance") next = moveLayoutInstance(next, it.id, sdx, sdy, { gridUm: g / 1000, skip: shapeIds });
  const refIds = new Set(items.filter((i) => i.kind === "ref").map((i) => i.id));
  if (refIds.size && next.refs?.some((r) => refIds.has(r.id))) {
    const before = next;
    next = withUpdatedBounds({ ...next, refs: next.refs.map((r) => (refIds.has(r.id) ? { ...r, x: r.x + sdx, y: r.y + sdy } : r)) }, next.shapes);
    // A macro's access wiring is drawn again where it now is.
    for (const id of refIds) next = rehookPlacement(before, next, id);
  }
  return next;
}

/**
 * The ids of the shapes that move with `items` (what a drag of the selection previews): the
 * selected free shapes, and every shape of each device instance (with its matched partner)
 * as `translateItems` / `moveLayoutInstance` move them.
 */
export function movingShapeIds(layout: LayoutCell, items: LayoutItem[]): string[] {
  const ids = new Set(items.filter((i) => i.kind === "shape").map((i) => i.id));
  for (const it of items) {
    if (it.kind !== "instance") continue;
    for (const s of instanceGroup(layout, it.id, ids)?.owned ?? []) ids.add(s);
  }
  return [...ids];
}

/** Moves one pin or label by (dx, dy) nm on the grid (a pin keeps its size). */
export function movePinOrLabel(layout: LayoutCell, which: { kind: "pin" | "label"; index: number }, dx: number, dy: number): LayoutCell {
  const g = gridNm(layout);
  const sdx = snapTo(dx, g), sdy = snapTo(dy, g);
  if (!sdx && !sdy) return layout;
  if (which.kind === "pin") {
    const p = layout.pins[which.index];
    if (!p) throw new Error("That pin is no longer in the layout. Select it again.");
    return updatePin(layout, which.index, { x1: p.x1 + sdx, x2: p.x2 + sdx, y1: p.y1 + sdy, y2: p.y2 + sdy });
  }
  const l = layout.labels[which.index];
  if (!l) throw new Error("That label is no longer in the layout. Select it again.");
  return updateLabel(layout, which.index, { x: l.x + sdx, y: l.y + sdy });
}

// ---------- stretch ----------

export type Edge = "left" | "right" | "bottom" | "top";

/** The edge of `b` nearest to a point, if it is within `reach` nm of it. */
export function nearestEdge(b: Box, p: Pt, reach: number): Edge | null {
  const within = p.x >= b.x1 - reach && p.x <= b.x2 + reach && p.y >= b.y1 - reach && p.y <= b.y2 + reach;
  if (!within) return null;
  const d: [Edge, number][] = [["left", Math.abs(p.x - b.x1)], ["right", Math.abs(p.x - b.x2)], ["bottom", Math.abs(p.y - b.y1)], ["top", Math.abs(p.y - b.y2)]];
  d.sort((a, b) => a[1] - b[1]);
  return d[0][1] <= reach ? d[0][0] : null;
}

/**
 * Moves one edge of each shape by `delta` nm (positive is right / up), on the grid. Cuts keep
 * their exact size and are skipped; so is a shape the move would turn inside out.
 */
export function stretchShapes(layout: LayoutCell, ids: string[], edge: Edge, delta: number): { layout: LayoutCell; stretched: string[]; skipped: string[] } {
  const g = gridNm(layout);
  const d = snapTo(delta, g);
  const want = new Set(ids);
  const stretched: string[] = [], skipped: string[] = [];
  if (!d) return { layout, stretched, skipped };
  const shapes = layout.shapes.map((s) => {
    if (!want.has(s.id) || s.layer === "BOUNDARY") return s;
    if ((LAYER[s.layer].kind === "cut" && layout.rules.cutSize?.[s.layer]) || s.points?.length) {
      skipped.push(s.id);
      return s;
    }
    const n = { ...s };
    if (edge === "left") n.x1 += d;
    else if (edge === "right") n.x2 += d;
    else if (edge === "bottom") n.y1 += d;
    else n.y2 += d;
    if (n.x2 - n.x1 < g || n.y2 - n.y1 < g) {
      skipped.push(s.id);
      return s;
    }
    stretched.push(s.id);
    return n;
  });
  if (!stretched.length) return { layout, stretched, skipped };
  return { layout: withUpdatedBounds(layout, shapes), stretched, skipped };
}

// ---------- align and distribute ----------

export type AlignMode = "left" | "right" | "top" | "bottom" | "hcenter" | "vcenter";

/** Aligns items (shapes, device instances, placed sub-cells) to the edge (or centre line) of the box around all of them. */
export function alignItems(layout: LayoutCell, items: LayoutItem[], mode: AlignMode): LayoutCell {
  const boxes = items.map((it) => ({ it, b: itemBox(layout, it) })).filter((x): x is { it: LayoutItem; b: Box } => !!x.b);
  if (boxes.length < 2) throw new Error("Select at least two shapes, instances or placed cells to align (drag a box around them, or Shift+click).");
  const all = bboxOf(boxes.map((x) => x.b));
  let next = layout;
  for (const { it, b } of boxes) {
    const dx = mode === "left" ? all.x1 - b.x1 : mode === "right" ? all.x2 - b.x2 : mode === "hcenter" ? (all.x1 + all.x2) / 2 - (b.x1 + b.x2) / 2 : 0;
    const dy = mode === "bottom" ? all.y1 - b.y1 : mode === "top" ? all.y2 - b.y2 : mode === "vcenter" ? (all.y1 + all.y2) / 2 - (b.y1 + b.y2) / 2 : 0;
    next = translateItems(next, [it], dx, dy);
  }
  return next;
}

/** Spreads items along x or y so the gaps between neighbours are equal; the outer two stay put. */
export function distributeItems(layout: LayoutCell, items: LayoutItem[], axis: "x" | "y"): LayoutCell {
  const boxes = items.map((it) => ({ it, b: itemBox(layout, it) })).filter((x): x is { it: LayoutItem; b: Box } => !!x.b);
  if (boxes.length < 3) throw new Error("Select at least three shapes, instances or placed cells to distribute (drag a box around them, or Shift+click).");
  const lo = (b: Box) => (axis === "x" ? b.x1 : b.y1), hi = (b: Box) => (axis === "x" ? b.x2 : b.y2);
  boxes.sort((a, b) => lo(a.b) + hi(a.b) - (lo(b.b) + hi(b.b)));
  const span = hi(boxes[boxes.length - 1].b) - lo(boxes[0].b);
  const sizes = boxes.reduce((a, x) => a + hi(x.b) - lo(x.b), 0);
  const gap = (span - sizes) / (boxes.length - 1);
  let next = layout;
  let at = hi(boxes[0].b) + gap;
  for (let i = 1; i < boxes.length - 1; i++) {
    const { it, b } = boxes[i];
    const d = at - lo(b);
    next = translateItems(next, [it], axis === "x" ? d : 0, axis === "y" ? d : 0);
    at += hi(b) - lo(b) + gap;
  }
  return next;
}

// ---------- array ----------

/** A pitch that keeps copies of the selection apart by each layer's minimum spacing. */
export function defaultArrayPitch(layout: LayoutCell, items: LayoutItem[]): { x: number; y: number } {
  const g = gridNm(layout);
  const shapes = layout.shapes.filter((s) => items.some((i) => i.kind === "shape" && i.id === s.id));
  if (!shapes.length) return { x: 10 * layout.lambda, y: 10 * layout.lambda };
  const b = bboxOf(shapes);
  const space = Math.max(0, ...shapes.map((s) => clearanceOf(layout.rules, s.layer, [s])));
  return { x: ceilTo(b.x2 - b.x1 + space, g), y: ceilTo(b.y2 - b.y1 + space, g) };
}

/**
 * Copies the selected shapes into `rows` x `cols` positions, `pitchX` / `pitchY` nm apart (the
 * original is the bottom-left one). Device instances are not copied: every device in the layout
 * stands for a device in the schematic, so more devices belong in the schematic (or in m / nf).
 */
export function arrayItems(layout: LayoutCell, items: LayoutItem[], rows: number, cols: number, pitchX: number, pitchY: number): EditResult & { skippedInstances: string[] } {
  const g = gridNm(layout);
  rows = Math.floor(rows);
  cols = Math.floor(cols);
  if (!(rows >= 1 && cols >= 1) || rows * cols < 2) throw new Error("An array needs at least two copies. Set rows and columns (for example 1 x 4).");
  if (rows * cols > 10000) throw new Error(`${rows} x ${cols} is more than 10 000 copies. Use fewer rows or columns.`);
  const px = snapTo(pitchX, g), py = snapTo(pitchY, g);
  const skippedInstances = items.filter((i) => i.kind === "instance").map((i) => i.id);
  const ids = new Set(items.filter((i) => i.kind === "shape").map((i) => i.id));
  const src = layout.shapes.filter((s) => ids.has(s.id));
  if (!src.length) throw new Error("Select drawn shapes (wires, vias, rectangles) to array. Device instances come from the schematic: raise their m or fingers there instead.");
  const b = bboxOf(src);
  if ((cols > 1 && Math.abs(px) < b.x2 - b.x1) || (rows > 1 && Math.abs(py) < b.y2 - b.y1)) {
    // overlapping copies are allowed (a wide strap), but a zero pitch is not
    if ((cols > 1 && !px) || (rows > 1 && !py)) throw new Error("The pitch is zero, so every copy would land on the original. Enter a pitch in µm.");
  }
  const copies: LayoutRect[] = [];
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      if (!r && !c) continue;
      for (const s of src) copies.push({ ...s, id: newShapeId("u"), x1: s.x1 + c * px, x2: s.x2 + c * px, y1: s.y1 + r * py, y2: s.y2 + r * py, role: s.role === "route" || s.role === "via" || s.role === "contact" ? s.role : "user" });
    }
  return { layout: withUpdatedBounds(layout, [...layout.shapes, ...copies]), added: copies.map((s) => s.id), skippedInstances };
}

// ---------- properties ----------

export interface ShapeProps {
  /** Edges in nm; snapped to the grid. */
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  layer?: LayerName;
  /** The net the shape is meant to carry; "" clears it. */
  net?: string;
}

/**
 * Sets one shape's edges, layer or net (the inspector), snapped to the grid. A cut of exact size
 * keeps its size (it may move), and a shape cannot be turned inside out or moved onto the
 * boundary layer.
 */
export function editShapeProps(layout: LayoutCell, id: string, props: ShapeProps): LayoutCell {
  const s = layout.shapes.find((x) => x.id === id);
  if (!s) throw new Error("That shape is no longer in the layout. Select it again.");
  const g = gridNm(layout);
  const layer = props.layer ?? s.layer;
  if (layer === "BOUNDARY" && s.layer !== "BOUNDARY") throw new Error("A shape cannot be moved onto the boundary layer. Draw the boundary with the Rectangle tool on it.");
  if (LAYER[layer].kind === "cut" && LAYER[s.layer].kind !== "cut") throw new Error(`Only a cut can be on ${layer}. Place a via stack with the Via tool instead.`);
  const n = { ...s, layer };
  for (const k of ["x1", "y1", "x2", "y2"] as const) if (props[k] !== undefined && Number.isFinite(props[k])) n[k] = snapTo(props[k]!, g);
  const exact = LAYER[layer].kind === "cut" ? layout.rules.cutSize?.[layer] : undefined;
  if (exact && (n.x2 - n.x1 !== s.x2 - s.x1 || n.y2 - n.y1 !== s.y2 - s.y1) && props.x2 === undefined && props.y2 === undefined) {
    n.x2 = n.x1 + (s.x2 - s.x1);
    n.y2 = n.y1 + (s.y2 - s.y1);
  }
  if (exact && (n.x2 - n.x1 !== exact || n.y2 - n.y1 !== exact)) throw new Error(`A ${layer} cut is exactly ${um(exact)} square. Move it by its lower-left corner, or draw a larger via with the Rectangle tool.`);
  if (n.x2 - n.x1 < g || n.y2 - n.y1 < g) throw new Error(`The shape would be ${um(n.x2 - n.x1)} × ${um(n.y2 - n.y1)}: give x2 above x1 and y2 above y1.`);
  if (s.points?.length) {
    // A polygon keeps its shape: its box can only move.
    if (n.x2 - n.x1 !== s.x2 - s.x1 || n.y2 - n.y1 !== s.y2 - s.y1) throw new Error("A 45° polygon keeps its shape: change x1 and y1 to move it, or delete it and draw it again at the new size.");
    const dx = n.x1 - s.x1, dy = n.y1 - s.y1;
    n.points = s.points.map(([x, y]) => [x + dx, y + dy]);
  }
  const next = props.net === undefined ? n : withNet(n, props.net.trim() || undefined);
  if (JSON.stringify(next) === JSON.stringify(s)) return layout;
  return withUpdatedBounds(layout, layout.shapes.map((x) => (x.id === id ? next : x)));
}

// ---------- copy, paste and duplicate ----------

/** Shapes (and the labels on them) copied from a layout, relative to the lower-left corner of their box. */
export interface LayoutClipboard {
  /** The PDK the shapes were drawn for (pasting into another one is refused). */
  pdk: string;
  shapes: Omit<LayoutRect, "id">[];
  labels: LayoutLabel[];
  /** Size of the copied box (nm). */
  w: number;
  h: number;
}

/** The free shapes (wires, vias, rectangles) among `ids`: a device's own shapes come from its PCell and are not copied. */
function freeShapes(layout: LayoutCell, ids: string[]): { shapes: LayoutRect[]; skipped: number } {
  const want = new Set(ids);
  const shapes: LayoutRect[] = [];
  let skipped = 0;
  for (const s of layout.shapes) {
    if (!want.has(s.id) || s.layer === "BOUNDARY") continue;
    if (s.device || (isOwnedByDevice(s) && layout.devices.some((d) => s.x1 >= d.bbox.x1 && s.x2 <= d.bbox.x2 && s.y1 >= d.bbox.y1 && s.y2 <= d.bbox.y2))) skipped++;
    else shapes.push(s);
  }
  return { shapes, skipped };
}

const labelOn = (shapes: LayoutRect[], l: LayoutLabel) => shapes.some((s) => s.layer === l.layer && l.x >= s.x1 && l.x <= s.x2 && l.y >= s.y1 && l.y <= s.y2);

/** Copies the selected free shapes and their labels (Ctrl+C). */
export function copyShapes(layout: LayoutCell, ids: string[]): LayoutClipboard {
  const { shapes } = freeShapes(layout, ids);
  if (!shapes.length) throw new Error("Select drawn shapes (wires, vias, rectangles) to copy. A device's own shapes come from the schematic: place another device there instead.");
  const b = bboxOf(shapes);
  return {
    pdk: layout.pdk,
    shapes: shapes.map(({ id: _id, ...s }) => ({ ...s, x1: s.x1 - b.x1, x2: s.x2 - b.x1, y1: s.y1 - b.y1, y2: s.y2 - b.y1, ...(s.points ? { points: s.points.map(([x, y]): [number, number] => [x - b.x1, y - b.y1]) } : {}), role: s.role === "route" || s.role === "via" || s.role === "contact" ? s.role : "user" })),
    labels: layout.labels.filter((l) => labelOn(shapes, l)).map((l) => ({ ...l, x: l.x - b.x1, y: l.y - b.y1 })),
    w: b.x2 - b.x1,
    h: b.y2 - b.y1,
  };
}

/** Pastes copied shapes with their lower-left corner at `at` (snapped to the grid), as new shapes (Ctrl+V). */
export function pasteShapes(layout: LayoutCell, clip: LayoutClipboard, at: Pt): EditResult {
  if (clip.pdk !== layout.pdk) throw new Error(`These shapes were copied from a ${clip.pdk} layout; this one is ${layout.pdk}. Copy shapes from a layout of the same PDK.`);
  if (!clip.shapes.length) throw new Error("Nothing to paste. Select shapes and copy them (Ctrl+C) first.");
  const g = gridNm(layout);
  const x = snapTo(at.x, g), y = snapTo(at.y, g);
  const added = clip.shapes.map((s) => ({ ...s, id: newShapeId("u"), x1: s.x1 + x, x2: s.x2 + x, y1: s.y1 + y, y2: s.y2 + y, ...(s.points ? { points: s.points.map(([px, py]): [number, number] => [px + x, py + y]) } : {}) }) as LayoutRect);
  const labels = [...layout.labels, ...clip.labels.map((l) => ({ ...l, x: l.x + x, y: l.y + y }))];
  return { layout: withUpdatedBounds(layout, [...layout.shapes, ...added], { labels }), added: added.map((s) => s.id) };
}

/** Duplicates the selected free shapes (and their labels) moved by (dx, dy) nm (Ctrl+D). */
export function duplicateItems(layout: LayoutCell, ids: string[], dx: number, dy: number): EditResult & { skipped: number } {
  const { shapes, skipped } = freeShapes(layout, ids);
  const clip = copyShapes(layout, ids);
  const b = bboxOf(shapes);
  return { ...pasteShapes(layout, clip, { x: b.x1 + dx, y: b.y1 + dy }), skipped };
}

/** The offset Ctrl+D uses: the selection's width plus the widest spacing of its layers, to the right. */
export function defaultDuplicateOffset(layout: LayoutCell, ids: string[]): { dx: number; dy: number } {
  const { shapes } = freeShapes(layout, ids);
  if (!shapes.length) return { dx: 10 * layout.lambda, dy: 0 };
  const b = bboxOf(shapes);
  const space = Math.max(0, ...shapes.map((s) => clearanceOf(layout.rules, s.layer, [s])));
  return { dx: ceilTo(b.x2 - b.x1 + space, gridNm(layout)), dy: 0 };
}

// ---------- merge and chop ----------

/**
 * The union of rectangles as non-overlapping rectangles: maximal horizontal strips per row of
 * the compressed grid, joined with the strip below when they span the same x range.
 */
export function unionRects(rects: Box[]): Box[] {
  if (!rects.length) return [];
  const xs = [...new Set(rects.flatMap((r) => [r.x1, r.x2]))].sort((a, b) => a - b);
  const ys = [...new Set(rects.flatMap((r) => [r.y1, r.y2]))].sort((a, b) => a - b);
  const out: Box[] = [];
  let open = new Map<string, Box>();
  for (let j = 0; j + 1 < ys.length; j++) {
    const yc = (ys[j] + ys[j + 1]) / 2;
    const strips: [number, number][] = [];
    let start = -1;
    for (let i = 0; i + 1 < xs.length; i++) {
      const xc = (xs[i] + xs[i + 1]) / 2;
      const filled = rects.some((r) => xc > r.x1 && xc < r.x2 && yc > r.y1 && yc < r.y2);
      if (filled && start < 0) start = i;
      if (!filled && start >= 0) {
        strips.push([xs[start], xs[i]]);
        start = -1;
      }
    }
    if (start >= 0) strips.push([xs[start], xs[xs.length - 1]]);
    const next = new Map<string, Box>();
    for (const [a, b] of strips) {
      const k = `${a},${b}`;
      const prev = open.get(k);
      if (prev && prev.y2 === ys[j]) {
        prev.y2 = ys[j + 1];
        next.set(k, prev);
        open.delete(k);
      } else next.set(k, { x1: a, y1: ys[j], x2: b, y2: ys[j + 1] });
    }
    for (const b of open.values()) out.push(b);
    open = next;
  }
  for (const b of open.values()) out.push(b);
  return out;
}

/**
 * Merges the selected free shapes that overlap or touch on the same layer into one region,
 * stored as non-overlapping rectangles on the grid. Their net is kept; shapes of different nets
 * are not merged (that would short them). Cuts keep their exact size and are left alone.
 */
export function mergeShapes(layout: LayoutCell, ids: string[]): EditResult & { merged: number } {
  const { shapes } = freeShapes(layout, ids);
  const cand = shapes.filter((s) => LAYER[s.layer].kind !== "cut" && !s.points?.length);
  if (cand.length < 2) throw new Error("Select at least two overlapping or touching shapes on the same layer to merge (cuts keep their exact size, 45° polygons their shape).");
  const uf = new UnionFind();
  const idx = cand.map(() => uf.make());
  for (let i = 0; i < cand.length; i++)
    for (let j = i + 1; j < cand.length; j++) if (cand[i].layer === cand[j].layer && (overlaps(cand[i], cand[j]) || touches(cand[i], cand[j]))) uf.union(idx[i], idx[j]);
  const groups = new Map<number, LayoutRect[]>();
  for (let i = 0; i < cand.length; i++) {
    const r = uf.find(idx[i]);
    (groups.get(r) ?? groups.set(r, []).get(r)!).push(cand[i]);
  }
  const remove = new Set<string>();
  const added: LayoutRect[] = [];
  let merged = 0;
  for (const grp of groups.values()) {
    if (grp.length < 2) continue;
    const nets = [...new Set(grp.map((s) => s.net).filter((n): n is string => !!n))];
    if (nets.length > 1) throw new Error(`Those shapes carry different nets (${nets.join(", ")}); merging them would short them. Select shapes of one net.`);
    const role = grp.some((s) => s.role === "route") ? "route" : "user";
    for (const s of grp) remove.add(s.id);
    for (const b of unionRects(grp)) added.push(withNet({ id: newShapeId("u"), layer: grp[0].layer, ...b, role }, nets[0]));
    merged += grp.length;
  }
  if (!merged) throw new Error("None of the selected shapes overlap or touch another on the same layer. Select shapes that overlap, then merge.");
  return { layout: withUpdatedBounds(layout, [...layout.shapes.filter((s) => !remove.has(s.id)), ...added]), added: added.map((s) => s.id), merged };
}

/**
 * Cuts a box out of the selected free shapes (chop): each one becomes the rectangles of what is
 * left, on the grid; one cut through the middle splits a wire in two. Cuts are left alone.
 */
export function chopShapes(layout: LayoutCell, ids: string[], box: Box): EditResult & { chopped: number } {
  const g = gridNm(layout);
  const b: Box = { x1: snapTo(Math.min(box.x1, box.x2), g), y1: snapTo(Math.min(box.y1, box.y2), g), x2: snapTo(Math.max(box.x1, box.x2), g), y2: snapTo(Math.max(box.y1, box.y2), g) };
  if (b.x2 <= b.x1 || b.y2 <= b.y1) throw new Error("Drag a chop box larger than the grid across the shapes to cut.");
  const { shapes } = freeShapes(layout, ids);
  const hit = shapes.filter((s) => LAYER[s.layer].kind !== "cut" && !s.points?.length && overlaps(s, b));
  if (!hit.length) throw new Error("The chop box crosses none of the selected shapes. Select the shapes to cut (cuts keep their exact size, 45° polygons their shape), then drag the box across them.");
  const remove = new Set(hit.map((s) => s.id));
  const added: LayoutRect[] = [];
  for (const s of hit)
    for (const p of subtract(s, b)) if (p.x2 - p.x1 >= g && p.y2 - p.y1 >= g) added.push({ ...s, id: newShapeId("u"), ...p });
  // A label inside the cut-away part of a chopped shape goes with it.
  const labels = layout.labels.filter((l) => !(l.x > b.x1 && l.x < b.x2 && l.y > b.y1 && l.y < b.y2 && labelOn(hit, l)));
  return { layout: withUpdatedBounds(layout, [...layout.shapes.filter((s) => !remove.has(s.id)), ...added], { labels }), added: added.map((s) => s.id), chopped: hit.length };
}

// ---------- pins and labels ----------

const PIN_NAME = /^[A-Za-z_][A-Za-z0-9_<>[\]:.!#$-]*$/;
const conductsOrMarks = (layer: LayerName) => LAYER[layer].kind === "metal" || LAYER[layer].kind === "poly" || LAYER[layer].kind === "diff";

function checkPin(layout: LayoutCell, p: LayoutPin): LayoutPin {
  const g = gridNm(layout);
  const name = p.name.trim();
  // "0" is ground's name, as the schematic, the generator and the netlist call it.
  if (!name || (name !== "0" && !PIN_NAME.test(name))) throw new Error(`"${p.name}" is not a pin name. Use letters, digits and _ (for example out or vdd), starting with a letter, or 0 for ground.`);
  if (!conductsOrMarks(p.layer)) throw new Error(`A pin sits on a conducting layer (metal, poly or diffusion), not ${LAYER[p.layer].label}. Pick a metal in the Layers list.`);
  const b = { x1: snapTo(Math.min(p.x1, p.x2), g), y1: snapTo(Math.min(p.y1, p.y2), g), x2: snapTo(Math.max(p.x1, p.x2), g), y2: snapTo(Math.max(p.y1, p.y2), g) };
  if (b.x2 - b.x1 < g || b.y2 - b.y1 < g) throw new Error("Drag a pin box larger than the grid, over the metal it names.");
  return { name, net: (p.net ?? "").trim() || name, layer: p.layer, ...b };
}

const portsWith = (layout: LayoutCell, pins: LayoutPin[]) => {
  const names = new Set(pins.map((p) => p.name));
  // A port stays while any pin names it; a new pin adds its port.
  const kept = layout.ports.filter((p) => names.has(p) || !layout.pins.some((q) => q.name === p));
  for (const p of pins) if (!kept.includes(p.name)) kept.push(p.name);
  return kept;
};

/** Adds a pin (a named box on a conducting layer; its net is the name unless given). */
export function addPin(layout: LayoutCell, pin: Omit<LayoutPin, "net"> & { net?: string }): LayoutCell {
  const p = checkPin(layout, { ...pin, net: pin.net ?? pin.name });
  if (layout.pins.some((q) => q.name === p.name && q.layer === p.layer && q.x1 === p.x1 && q.y1 === p.y1 && q.x2 === p.x2 && q.y2 === p.y2)) throw new Error(`There is already a pin ${p.name} there.`);
  const pins = [...layout.pins, p];
  return { ...layout, pins, ports: portsWith(layout, pins) };
}

/** Changes the pin at `index` (name, net, layer or box). */
export function updatePin(layout: LayoutCell, index: number, patch: Partial<LayoutPin>): LayoutCell {
  const cur = layout.pins[index];
  if (!cur) throw new Error("That pin is no longer in the layout. Select it again.");
  const nameChanged = patch.name !== undefined && patch.name.trim() !== cur.name;
  const p = checkPin(layout, { ...cur, ...patch, net: patch.net ?? (nameChanged && cur.net === cur.name ? patch.name! : cur.net) });
  const pins = layout.pins.map((q, i) => (i === index ? p : q));
  return { ...layout, pins, ports: portsWith(layout, pins) };
}

/** Removes the pin at `index` (its port goes too when no other pin names it). */
export function deletePin(layout: LayoutCell, index: number): LayoutCell {
  if (!layout.pins[index]) throw new Error("That pin is no longer in the layout. Select it again.");
  const pins = layout.pins.filter((_, i) => i !== index);
  return { ...layout, pins, ports: portsWith(layout, pins) };
}

function checkLabel(layout: LayoutCell, l: LayoutLabel): LayoutLabel {
  const g = gridNm(layout);
  const text = l.text.trim();
  if (!text) throw new Error("Type the label's text (the net name it gives the shape under it).");
  if (/\s/.test(text)) throw new Error(`A net label has no spaces ("${text}"). Use _ instead.`);
  if (!conductsOrMarks(l.layer)) throw new Error(`A label names the net of the shape under it, so it goes on a conducting layer, not ${LAYER[l.layer].label}.`);
  const far = pointExtentProblem("The label", l);
  if (far) throw new Error(far);
  return { text, layer: l.layer, x: snapTo(l.x, g), y: snapTo(l.y, g) };
}

/** Adds a net label at a point on a conducting layer. */
export function addLabel(layout: LayoutCell, label: LayoutLabel): LayoutCell {
  return { ...layout, labels: [...layout.labels, checkLabel(layout, label)] };
}

/** Changes the label at `index`. */
export function updateLabel(layout: LayoutCell, index: number, patch: Partial<LayoutLabel>): LayoutCell {
  const cur = layout.labels[index];
  if (!cur) throw new Error("That label is no longer in the layout. Select it again.");
  const next = checkLabel(layout, { ...cur, ...patch });
  return { ...layout, labels: layout.labels.map((l, i) => (i === index ? next : l)) };
}

/** Removes the label at `index`. */
export function deleteLabel(layout: LayoutCell, index: number): LayoutCell {
  if (!layout.labels[index]) throw new Error("That label is no longer in the layout. Select it again.");
  return { ...layout, labels: layout.labels.filter((_, i) => i !== index) };
}

/** The pin or label nearest to a point within `reach` nm (for the Pin/Label tool and the inspector). */
export function pinOrLabelAt(layout: LayoutCell, p: Pt, reach: number): { kind: "pin" | "label"; index: number } | null {
  let best: { kind: "pin" | "label"; index: number; d: number } | null = null;
  layout.pins.forEach((q, index) => {
    const d = Math.hypot(Math.max(0, q.x1 - p.x, p.x - q.x2), Math.max(0, q.y1 - p.y, p.y - q.y2));
    if (d <= reach && (!best || d < best.d)) best = { kind: "pin", index, d };
  });
  layout.labels.forEach((l, index) => {
    const d = Math.hypot(l.x - p.x, l.y - p.y);
    if (d <= reach && (!best || d < best.d)) best = { kind: "label", index, d };
  });
  return best ? { kind: (best as { kind: "pin" | "label" }).kind, index: (best as { index: number }).index } : null;
}

// ---------- taps ----------

export type TapKind = "substrate" | "well";

export interface TapOptions {
  /** Where the tap goes (nm); with `to`, one end of a tap row. */
  at: Pt;
  /** The other end of a tap row: horizontal or vertical, whichever is the longer way. */
  to?: Pt;
  /** Substrate (P+ outside any N-well) or N-well (N+ inside one): from where `at` lies when left out. */
  kind?: TapKind;
  /** The net: the well's (well tap) or the cell's NMOS bulk (substrate tap) when left out. */
  net?: string;
}

export interface TapResult extends EditResult {
  kind: TapKind;
  net: string;
  /** An N-well was drawn around (or out to) the tap. */
  wellAdded: boolean;
}

const MOS_BULK_PINS = ["b", "B", "bulk", "body", "sub", "SUB"];
/** A MOS device's bulk net (its `b`/`bulk`/`body` pin). */
function bulkNet(d: { nets: Record<string, string> }): string | undefined {
  for (const p of MOS_BULK_PINS) if (d.nets[p]) return d.nets[p];
  return undefined;
}
const insideBox = (inner: Box, outer: Box) => inner.x1 >= outer.x1 && inner.x2 <= outer.x2 && inner.y1 >= outer.y1 && inner.y2 <= outer.y2;
const growBox = (b: Box, d: number): Box => ({ x1: b.x1 - d, y1: b.y1 - d, x2: b.x2 + d, y2: b.y2 + d });
const centreIn = (b: Box, w: Box) => (b.x1 + b.x2) / 2 >= w.x1 && (b.x1 + b.x2) / 2 <= w.x2 && (b.y1 + b.y2) / 2 >= w.y1 && (b.y1 + b.y2) / 2 <= w.y2;

/** The enclosure of a tie's diffusion by the N-well (the rules' largest, at least λ). */
function wellEnclosure(layout: LayoutCell): number {
  let v = layout.lambda;
  for (const r of layout.rules.minEnclosure) if (r.inner === "DIFF" && r.outer.includes("NWELL") && (!r.only || r.only === "tap")) v = Math.max(v, r.value);
  return ceilTo(v, gridNm(layout));
}

/** A box grown to at least the layer's minimum width each way, about its centre, on the grid. */
function atLeastWidth(layout: LayoutCell, b: Box, layer: LayerName): Box {
  const g = gridNm(layout);
  const w = layout.rules.minWidth[layer] ?? 0;
  const fix = (lo: number, hi: number): [number, number] => {
    if (hi - lo >= w) return [lo, hi];
    const add = ceilTo((w - (hi - lo)) / 2, g);
    return [lo - add, hi + add];
  };
  const [x1, x2] = fix(b.x1, b.x2), [y1, y2] = fix(b.y1, b.y2);
  return { x1, y1, x2, y2 };
}

/** The tap's own shapes (diffusion, implant, contacts, metal 1, and a via 1 with a metal-2 pad to route from), not yet in the layout. */
function tapShapes(layout: LayoutCell, kind: TapKind, net: string, a: Pt, b?: Pt): LayoutRect[] {
  const g = gridNm(layout);
  const lam = layout.lambda;
  const implant: LayerName = kind === "well" ? "NIMP" : "PIMP";
  const B = new Builder(layout.rules);
  const ax = snapTo(a.x, g), ay = snapTo(a.y, g);
  const vertical = !!b && Math.abs(b.y - a.y) > Math.abs(b.x - a.x);
  const lo = b ? snapTo(Math.min(vertical ? a.y : a.x, vertical ? b.y : b.x), g) : 0;
  const hi = b ? snapTo(Math.max(vertical ? a.y : a.x, vertical ? b.y : b.x), g) : 0;
  if (!b || hi - lo < 4 * lam) {
    B.tap(ax, ay, implant, net, "tap", true);
    return B.shapes;
  }
  // A row is drawn left to right along y = across, then turned when it runs up.
  const across = vertical ? ax : ay;
  tieRow(B, lo, hi, across, implant, net);
  B.via1(snapTo((lo + hi) / 2, g), across, net);
  return vertical ? B.shapes.map((s) => ({ ...s, x1: s.y1, x2: s.y2, y1: s.x1, y2: s.x2 })) : B.shapes;
}

/** The N-well under a point (top-level and placed cells' wells), if any. */
function wellAt(flat: LayoutCell, p: Pt): LayoutRect | undefined {
  return flat.shapes.find((s) => s.layer === "NWELL" && p.x >= s.x1 && p.x <= s.x2 && p.y >= s.y1 && p.y <= s.y2);
}

/** The net a well tap in `well` defaults to: the well's own, else the bulk of the PMOS devices in it. */
function wellNet(layout: LayoutCell, well: Box & { net?: string }): string | undefined {
  if (well.net) return well.net;
  const count = new Map<string, number>();
  for (const d of layout.devices) if (d.kind === "pmos" && centreIn(d.bbox, well)) {
    const n = bulkNet(d);
    if (n) count.set(n, (count.get(n) ?? 0) + 1);
  }
  return [...count].sort((p, q) => q[1] - p[1])[0]?.[0];
}

/** The bulk most of the cell's NMOS (substrate tap) or PMOS (a well tap in a new well) devices use. */
function commonBulk(layout: LayoutCell, kind: "nmos" | "pmos"): string | undefined {
  const count = new Map<string, number>();
  for (const d of layout.devices) if (d.kind === kind) {
    const n = bulkNet(d);
    if (n) count.set(n, (count.get(n) ?? 0) + 1);
  }
  return [...count].sort((p, q) => q[1] - p[1])[0]?.[0];
}

/**
 * The N-well a well tap needs, or null when the wells it lies in already enclose it: the tap's
 * diffusion grown by the enclosure, at least the well's width, and stretched out to `toward`
 * (the well it extends) so the two are one well.
 */
function wellFor(layout: LayoutCell, flat: LayoutCell, shapes: LayoutRect[], net: string, toward?: Box): LayoutRect | null {
  const diff = bboxOf(shapes.filter((s) => s.layer === "DIFF"));
  let need = growBox(diff, wellEnclosure(layout));
  if (flat.shapes.some((s) => s.layer === "NWELL" && insideBox(need, s))) return null;
  if (toward) {
    const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
    const px1 = clamp(need.x1, toward.x1, toward.x2), px2 = clamp(need.x2, toward.x1, toward.x2);
    const py1 = clamp(need.y1, toward.y1, toward.y2), py2 = clamp(need.y2, toward.y1, toward.y2);
    need = { x1: Math.min(need.x1, px1), y1: Math.min(need.y1, py1), x2: Math.max(need.x2, px2), y2: Math.max(need.y2, py2) };
  }
  return { id: newShapeId("u"), layer: "NWELL", ...atLeastWidth(layout, need, "NWELL"), net, role: "well" };
}

/**
 * Places a substrate tap (P+ diffusion outside any N-well) or an N-well tap (N+ inside one) at
 * a point, snapped to the grid, or a row of them from `at` to `to` with contacts at the contact
 * pitch and one via 1 in its middle. The kind follows from whether the point lies in an N-well;
 * a well tap outside every well gets an N-well drawn around it. The net defaults to the well's
 * (well tap) or the bulk most of the cell's NMOS devices use (substrate tap). The tap is not
 * wired: its metal-2 pad is where the ratsnest (and `routeOpenNets`) joins it to its net.
 */
export function addTap(layout: LayoutCell, opts: TapOptions): TapResult {
  // A row is laid contact by contact from at to to: an end past any die would never finish.
  const far = pointExtentProblem("The tap", opts.at) ?? (opts.to ? pointExtentProblem("The tap row's end", opts.to) : null);
  if (far) throw new Error(far);
  const flat = flattenLayout(layout);
  const g = gridNm(layout);
  const at = { x: snapTo(opts.at.x, g), y: snapTo(opts.at.y, g) };
  const well = wellAt(flat, at);
  const kind: TapKind = opts.kind ?? (well ? "well" : "substrate");
  if (kind === "substrate" && well)
    throw new Error("A substrate tap goes outside every N-well, and this point is inside one. Place it outside the well, or place an N-well tap here.");
  const net = opts.net?.trim() || (kind === "well" ? (well ? wellNet(layout, well) : undefined) ?? commonBulk(layout, "pmos") : commonBulk(layout, "nmos"));
  if (!net)
    throw new Error(
      kind === "well"
        ? "No PMOS in this cell (or in this N-well) says which net the well is on. Give the tap a net (for example vdd)."
        : "No NMOS in this cell says which net the substrate is on. Give the tap a net (for example 0 or vss).",
    );
  const shapes = tapShapes(layout, kind, net, at, opts.to);
  // The tap's diffusion and metal must not land on other conductors: that would short them.
  const conductors = new Set<LayerName>(["DIFF", "POLY", "CONT", "MET1", "VIA1", "MET2"]);
  for (const t of shapes) {
    if (!conductors.has(t.layer)) continue;
    // Diffusion under poly would be a transistor's channel, under other diffusion a short.
    const hit = flat.shapes.find((s) => (s.layer === t.layer || (t.layer === "DIFF" && s.layer === "POLY")) && s.role !== "keepout" && overlaps(s, t) && (t.layer === "DIFF" || s.net !== net));
    if (hit)
      throw new Error(`The tap would land on ${LAYER[hit.layer].label}${hit.net ? ` of net ${hit.net}` : ""}${hit.device ? ` (${hit.device})` : ""}. Place it in a free spot, at least the diffusion spacing from other shapes.`);
  }
  if (kind === "substrate") {
    const diff = bboxOf(shapes.filter((s) => s.layer === "DIFF"));
    const w = flat.shapes.find((s) => s.layer === "NWELL" && overlaps(s, diff));
    if (w) throw new Error("A substrate tap goes outside every N-well, and this one overlaps a well. Move it clear of the well.");
  }
  const nw = kind === "well" ? wellFor(layout, flat, shapes, net, well) : null;
  const added = nw ? [nw, ...shapes] : shapes;
  return { layout: withUpdatedBounds(layout, [...layout.shapes, ...added]), added: added.map((s) => s.id), kind, net, wellAdded: !!nw };
}

export interface BodyTapsResult {
  layout: LayoutCell;
  /** The taps placed, one or more per device. */
  placed: { device: string; kind: TapKind; net: string; at: Pt; wellAdded: boolean; shapes: string[] }[];
  /** Devices left without a tap within reach, each with why and what to do. */
  skipped: { device: string; why: string }[];
}

const farArea = (vs: { bbox: Box }[]) => vs.reduce((a, v) => a + (v.bbox.x2 - v.bbox.x1) * (v.bbox.y2 - v.bbox.y1) + 1, 0);
const violationKey = (v: { rule: string; layer: string; bbox: Box }) => `${v.rule}|${v.layer}|${v.bbox.x1},${v.bbox.y1},${v.bbox.x2},${v.bbox.y2}`;

/**
 * Places a tap beside every MOS device whose body has no tie within the tap distance (the
 * built-in DRC's tap-distance rule): a substrate tap beside an NMOS, an N-well tap inside a
 * PMOS's well (the well stretched out to it when the tap sits beside it), each on the device's
 * bulk net, in a spot clear of other shapes by their spacing and checked with the built-in DRC
 * so it adds no violation. The taps are not wired: the ratsnest shows them, and `routeOpenNets`
 * or the assisted router joins them to their nets. `devices` limits it to those instances.
 */
export function addBodyTaps(layout: LayoutCell, opts: { devices?: string[] } = {}): BodyTapsResult {
  const placed: BodyTapsResult["placed"] = [];
  const skipped: BodyTapsResult["skipped"] = [];
  const g = gridNm(layout);
  const lam = layout.lambda;
  const want = opts.devices?.length ? new Set(opts.devices.map((d) => d.toLowerCase())) : null;
  const shapeDevice = new Map(layout.shapes.filter((s) => s.device).map((s) => [s.id, s.device!]));
  const needing = new Set<string>();
  for (const v of runDrc(layout)) if (v.rule === "tap-distance") for (const id of v.shapes ?? []) {
    const d = shapeDevice.get(id);
    if (d) needing.add(d);
  }
  const far = (L: LayoutCell, dev: { id: string; bbox: Box }) =>
    runDrc(L, L.rules, { region: dev.bbox }).filter((v) => v.rule === "tap-distance" && (v.shapes ?? []).some((id) => shapeDevice.get(id) === dev.id));
  for (const dev of layout.devices) {
    if (!needing.has(dev.id) || (want && !want.has(dev.id.toLowerCase()))) continue;
    if (dev.kind !== "nmos" && dev.kind !== "pmos") {
      skipped.push({ device: dev.id, why: `${dev.id} is a ${dev.kind}, not a transistor; Add body taps only ties MOS bodies. Place a tap beside it with the Tap tool.` });
      continue;
    }
    const net = bulkNet(dev);
    if (!net) {
      skipped.push({ device: dev.id, why: `${dev.id} has no bulk net in the layout. Update the layout from the schematic, or place a tap by hand with the Tap tool and give it a net.` });
      continue;
    }
    const kind: TapKind = dev.kind === "pmos" ? "well" : "substrate";
    let rest = far(layout, dev);
    for (let round = 0; rest.length && round < 8; round++) {
      const flat = flattenLayout(layout);
      const diffs = layout.shapes.filter((s) => s.device === dev.id && s.layer === "DIFF" && s.role !== "tap" && s.role !== "guard");
      const D = diffs.length ? bboxOf(diffs) : dev.bbox;
      const well = kind === "well" ? flat.shapes.find((s) => s.layer === "NWELL" && centreIn(D, s)) : undefined;
      const fb = bboxOf(rest.map((v) => v.bbox));
      const fx = snapTo((fb.x1 + fb.x2) / 2, g), fy = snapTo((fb.y1 + fb.y2) / 2, g);
      // Beside the far part of the diffusion: below, above, left, right, stepping out.
      const spots: Pt[] = [];
      for (let k = 0; k < 16; k++) {
        const o = 4 * lam + k * 2 * lam;
        spots.push({ x: fx, y: snapTo(D.y1 - o, g) }, { x: fx, y: snapTo(D.y2 + o, g) }, { x: snapTo(D.x1 - o, g), y: fy }, { x: snapTo(D.x2 + o, g), y: fy });
      }
      let done = false;
      for (const p of spots) {
        const shapes = tapShapes(layout, kind, net, p);
        const nw = kind === "well" ? wellFor(layout, flat, shapes, net, well) : null;
        // Same-layer clearance from everything drawn, before the slower DRC check.
        const blocked = shapes.some((t) => {
          if (LAYER[t.layer].kind === "implant") return false;
          const sp = Math.max(layout.rules.minSpacing[t.layer] ?? 2 * lam, t.layer === "DIFF" ? 3 * lam : 0);
          const gb = growBox(t, sp);
          return flat.shapes.some((s) => (s.layer === t.layer || (t.layer === "DIFF" && s.layer === "POLY")) && s.role !== "keepout" && overlaps(s, gb));
        });
        if (blocked) continue;
        if (kind === "substrate") {
          const diff = bboxOf(shapes.filter((s) => s.layer === "DIFF"));
          if (flat.shapes.some((s) => s.layer === "NWELL" && overlaps(s, diff))) continue;
        }
        const added = nw ? [nw, ...shapes] : shapes;
        const region = bboxOf(added);
        const before = new Set(runDrc(layout, layout.rules, { region }).filter((v) => v.rule !== "tap-distance").map(violationKey));
        const next = withUpdatedBounds(layout, [...layout.shapes, ...added]);
        if (runDrc(next, next.rules, { region }).some((v) => v.rule !== "tap-distance" && !before.has(violationKey(v)))) continue;
        const left = far(next, dev);
        // Kept only when it brings some of the far diffusion within reach.
        if (farArea(left) >= farArea(rest)) continue;
        layout = next;
        placed.push({ device: dev.id, kind, net, at: p, wellAdded: !!nw, shapes: added.map((s) => s.id) });
        rest = left;
        done = true;
        break;
      }
      if (!done) break;
    }
    if (rest.length)
      skipped.push({
        device: dev.id,
        why: `No free spot within reach of ${dev.id}'s diffusion for ${kind === "well" ? "an N-well" : "a substrate"} tap on ${net}. Move its neighbours apart (at least the diffusion spacing) and run Add body taps again, or place one by hand with the Tap tool.`,
      });
  }
  return { layout, placed, skipped };
}

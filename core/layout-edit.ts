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
  type LayoutRect,
} from "./layout.ts";

export interface Pt {
  x: number;
  y: number;
}

/** A thing the user can arrange: a drawn shape, or a device instance (with its matched partner). */
export type LayoutItem = { kind: "shape"; id: string } | { kind: "instance"; id: string };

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
export const VIA_LAYERS: LayerName[] = ["DIFF", "POLY", "MET1", "MET2", "MET3"];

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

/** Makes a closed point list rectilinear: a diagonal step becomes an L (horizontal first). */
export function manhattanize(points: Pt[]): Pt[] {
  const out: Pt[] = [];
  const push = (p: Pt) => {
    const last = out[out.length - 1];
    if (!last || last.x !== p.x || last.y !== p.y) out.push(p);
  };
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    push(a);
    if (a.x !== b.x && a.y !== b.y) push({ x: b.x, y: a.y });
  }
  // drop the closing duplicate and collinear middle points
  while (out.length > 1 && out[0].x === out[out.length - 1].x && out[0].y === out[out.length - 1].y) out.pop();
  const clean: Pt[] = [];
  for (let i = 0; i < out.length; i++) {
    const p = out[(i - 1 + out.length) % out.length], c = out[i], n = out[(i + 1) % out.length];
    if ((p.x === c.x && c.x === n.x) || (p.y === c.y && c.y === n.y)) continue;
    clean.push(c);
  }
  return clean;
}

/** Strips of a rectilinear polygon along one axis, merged across the other (even-odd fill). */
function strips(pts: Pt[], horizontal: boolean): Box[] {
  const P = horizontal ? pts : pts.map((p) => ({ x: p.y, y: p.x }));
  const edges: { x: number; y1: number; y2: number }[] = [];
  for (let i = 0; i < P.length; i++) {
    const a = P[i], b = P[(i + 1) % P.length];
    if (a.x === b.x && a.y !== b.y) edges.push({ x: a.x, y1: Math.min(a.y, b.y), y2: Math.max(a.y, b.y) });
  }
  const ys = [...new Set(P.map((p) => p.y))].sort((a, b) => a - b);
  const done: Box[] = [];
  let open = new Map<string, Box>();
  for (let k = 0; k + 1 < ys.length; k++) {
    const ya = ys[k], yb = ys[k + 1], ym = (ya + yb) / 2;
    const xs = edges.filter((e) => e.y1 < ym && e.y2 > ym).map((e) => e.x).sort((a, b) => a - b);
    const next = new Map<string, Box>();
    for (let i = 0; i + 1 < xs.length; i += 2) {
      if (xs[i + 1] <= xs[i]) continue;
      const key = `${xs[i]},${xs[i + 1]}`;
      const cur = open.get(key);
      if (cur && cur.y2 === ya) {
        cur.y2 = yb;
        next.set(key, cur);
        open.delete(key);
      } else next.set(key, { x1: xs[i], x2: xs[i + 1], y1: ya, y2: yb });
    }
    done.push(...open.values());
    open = next;
  }
  done.push(...open.values());
  return horizontal ? done : done.map((b) => ({ x1: b.y1, y1: b.x1, x2: b.y2, y2: b.x2 }));
}

/**
 * The rectangles covering a rectilinear polygon: its maximal horizontal strips and its maximal
 * vertical strips (overlapping), so that every part of the polygon lies in a rectangle as wide
 * as the polygon is there, and the width check sees the polygon's real widths.
 */
export function decomposeRectilinear(points: Pt[]): Box[] {
  const pts = manhattanize(points);
  if (pts.length < 4) return [];
  const seen = new Set<string>();
  const out: Box[] = [];
  for (const b of [...strips(pts, true), ...strips(pts, false)]) {
    const k = `${b.x1},${b.y1},${b.x2},${b.y2}`;
    if (seen.has(k) || b.x2 <= b.x1 || b.y2 <= b.y1) continue;
    seen.add(k);
    out.push(b);
  }
  // a strip fully inside another adds nothing
  return out.filter((b, i) => !out.some((o, j) => j !== i && o.x1 <= b.x1 && o.y1 <= b.y1 && o.x2 >= b.x2 && o.y2 >= b.y2 && (o.x2 - o.x1) * (o.y2 - o.y1) > (b.x2 - b.x1) * (b.y2 - b.y1)));
}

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
    next = withUpdatedBounds(next, next.shapes.map((s) => (shapeIds.has(s.id) ? { ...s, x1: s.x1 + sdx, x2: s.x2 + sdx, y1: s.y1 + sdy, y2: s.y2 + sdy } : s)), { labels, pins });
  }
  for (const it of items) if (it.kind === "instance") next = moveLayoutInstance(next, it.id, sdx, sdy, { gridUm: g / 1000 });
  return next;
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
    if (LAYER[s.layer].kind === "cut" && layout.rules.cutSize?.[s.layer]) {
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

/** Aligns items to the edge (or centre line) of the box around all of them. */
export function alignItems(layout: LayoutCell, items: LayoutItem[], mode: AlignMode): LayoutCell {
  const boxes = items.map((it) => ({ it, b: itemBox(layout, it) })).filter((x): x is { it: LayoutItem; b: Box } => !!x.b);
  if (boxes.length < 2) throw new Error("Select at least two shapes or instances to align (drag a box around them, or Shift+click).");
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
  if (boxes.length < 3) throw new Error("Select at least three shapes or instances to distribute (drag a box around them, or Shift+click).");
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
  const space = Math.max(0, ...shapes.map((s) => layout.rules.minSpacing[s.layer] ?? 0));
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

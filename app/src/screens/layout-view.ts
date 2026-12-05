// The layout canvas's model, without React or the DOM: the view transform (pan and zoom), the
// state of a drag and of a route in progress, Manhattan elbows, µm formatting, the hint each
// drawing tool shows, and which foundry-deck findings belong to the layout on screen.

import { LAYER, LAYERS, pointInPolygon, wireParasitics, type Box, type LayerDef, type LayerName, type LayoutCell, type LayoutRect, type RouteSegmentOptions, type WireTech } from "../../../core/layout.ts";
import type { SpatialIndex } from "../../../core/layout-spatial.ts";
import type { Edge } from "../../../core/layout-edit.ts";
import type { SignoffFinding } from "../../../core/signoff.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { deviceOrientationNote } from "../../../core/device-offer.ts";
import type { LayoutDrawOptions, LayoutPt, LayoutTool, SnapMode, useLayout } from "../model/layout-store.ts";
import type { Stipple } from "./layout-webgl.ts";

export interface View {
  /** Pixels per nm. */
  scale: number;
  /** Screen position of world (0, 0). */
  ox: number;
  oy: number;
}

export const toScreen = (v: View, x: number, y: number) => ({ x: x * v.scale + v.ox, y: v.oy - y * v.scale });
export const toWorld = (v: View, sx: number, sy: number) => ({ x: (sx - v.ox) / v.scale, y: (v.oy - sy) / v.scale });

export function fitView(b: Box, w: number, h: number): View {
  const bw = Math.max(1, b.x2 - b.x1), bh = Math.max(1, b.y2 - b.y1);
  const scale = Math.min((w - 40) / bw, (h - 40) / bh);
  const s = Number.isFinite(scale) && scale > 0 ? scale : 0.01;
  return { scale: s, ox: w / 2 - ((b.x1 + b.x2) / 2) * s, oy: h / 2 + ((b.y1 + b.y2) / 2) * s };
}

/**
 * The view that fits a box dragged with the zoom-box tool into a `w` x `h` canvas (as `fitView`,
 * at most 50 px per nm like the wheel). Null when the box is under `minPx` pixels across at the
 * current view (a click, not a drag).
 */
export function zoomBoxView(b: Box, w: number, h: number, current: View, minPx = 6): View | null {
  if (Math.max(b.x2 - b.x1, b.y2 - b.y1) * current.scale < minPx) return null;
  const v = fitView(b, w, h);
  if (v.scale <= 50) return v;
  const s = 50;
  return { scale: s, ox: w / 2 - ((b.x1 + b.x2) / 2) * s, oy: h / 2 + ((b.y1 + b.y2) / 2) * s };
}

export const fmtUm = (nm: number) => `${(nm / 1000).toFixed(3).replace(/\.?0+$/, "") || "0"} µm`;
export const fmtUmVal = (um: number) => `${um.toFixed(3).replace(/\.?0+$/, "") || "0"} µm`;

/** Manhattan L-elbow waypoints from `a` to `b`. */
export function manhattanPts(a: LayoutPt, b: LayoutPt, vertFirst: boolean): LayoutPt[] {
  if (a.x === b.x || a.y === b.y) return [a, b];
  const elbow = vertFirst ? { x: a.x, y: b.y } : { x: b.x, y: a.y };
  return [a, elbow, b];
}

export interface ActiveRoute {
  net: string;
  startLayer: LayerName;
  /** Committed runs on possibly different layers (with automatic vias at transitions). */
  runs: { layer: LayerName; points: LayoutPt[]; startLayer?: LayerName }[];
  /** Current layer being routed. */
  layer: LayerName;
  /** Vertices of the current layer run (at least 1). */
  points: LayoutPt[];
  vertFirst: boolean;
}

export type DragState =
  | { kind: "pan"; sx: number; sy: number; ov: View; right?: boolean; moved?: boolean }
  | { kind: "move"; instId: string; x0: number; y0: number; dx: number; dy: number; moved: boolean }
  | { kind: "moveRef"; ref: string; x0: number; y0: number; dx: number; dy: number; moved: boolean }
  /** Dragging the selection: `ghost` are the shapes drawn moved while dragging. */
  | { kind: "moveShapes"; ghost: string[]; x0: number; y0: number; dx: number; dy: number; moved: boolean }
  | { kind: "movePin"; pin: { kind: "pin" | "label"; index: number }; x0: number; y0: number; dx: number; dy: number; moved: boolean }
  | { kind: "rect"; x: number; y: number; cx: number; cy: number }
  | { kind: "ruler"; a: LayoutPt; b: LayoutPt }
  /** The Tap tool: a click places one tap at `a`, a drag a row from `a` along the longer way to `b`. */
  | { kind: "tap"; a: LayoutPt; b: LayoutPt; sx: number; sy: number }
  | { kind: "area"; a: LayoutPt; b: LayoutPt; add: boolean; sx: number; sy: number; moved: boolean }
  | { kind: "zoombox"; a: LayoutPt; b: LayoutPt }
  | { kind: "stretch"; ids: string[]; edge: Edge; x0: number; y0: number; d: number }
  | { kind: "chop" | "pinbox"; x: number; y: number; cx: number; cy: number };

/** What each drawing tool does, shown at the bottom of the canvas while it is active. */
export const TOOL_HINT: Partial<Record<LayoutTool, (layer: LayerName, d: LayoutDrawOptions) => string>> = {
  rect: (l) => LAYER[l].kind === "cut"
    ? `Rect (${LAYER[l].label}): drag area for cut array`
    : `Rect (${LAYER[l].label}): drag corner to corner`,
  polygon: (l) => `Polygon (${LAYER[l].label}): click corners · Enter or dbl-click closes · Backspace undoes`,
  path: (l, d) => `Path (${LAYER[l].label}, ${d.pathScale}× min W): click points · Enter or dbl-click ends`,
  via: (_l, d) => `Via (${LAYER[d.viaFrom].label} → ${LAYER[d.viaTo].label}): click to place stack`,
  tap: () => "Tap: click for one tap, drag for a row · substrate outside an N-well, well tap inside",
  stretch: () => "Stretch: drag an edge of selected shapes",
  chop: () => "Chop: drag box across selected shapes (Shift+M merges)",
  pin: (l) => `Pin (${LAYER[l].label}): drag pin box or click pin to select`,
  label: (l) => `Label (${LAYER[l].label}): click metal to place or select label`,
  marknet: () => "Mark Net: click shape to trace (Shift adds · Shift+N clears)",
  zoombox: () => "Zoom to box: drag a box to fill the view (Alt+Shift+drag with any tool) · F fits all",
};

/** The stipple a layer is drawn with, so stacked layers stay legible: by kind, and alternating by metal level. */
export function stippleFor(def: Pick<LayerDef, "name" | "kind">): Stipple {
  switch (def.kind) {
    case "well": return "sparseDots";
    case "implant": return "dots";
    case "diff": return "diagonal";
    case "poly": return "backDiagonal";
    case "cut": return "solid";
    case "marker": return "sparseDots";
    default: {
      const order: Stipple[] = ["diagonal", "backDiagonal", "cross", "horizontal", "vertical", "diagonal", "backDiagonal"];
      const metals: LayerName[] = ["MET1", "MET2", "MET3", "MET4", "MET5", "TOPMETAL1", "TOPMETAL2"];
      return order[Math.max(0, metals.indexOf(def.name))];
    }
  }
}

/** Where a click snaps to, and what it snapped to (the canvas draws a marker for it). */
export interface SnapTarget {
  x: number;
  y: number;
  kind: SnapMode;
}

/**
 * The snap point for a cursor at `w` (world nm): a terminal or pin centre, a shape corner, a
 * wire's centre line or a shape edge within `reach` nm, in that order, else the grid step.
 */
export function snapPoint(
  w: LayoutPt,
  opts: { modes: Record<SnapMode, boolean>; reach: number; step: number; shapes: LayoutRect[]; pins: LayoutPt[] },
): SnapTarget {
  const { modes, reach, step } = opts;
  const grid = { x: Math.round(w.x / step) * step || 0, y: Math.round(w.y / step) * step || 0, kind: "grid" as SnapMode };
  const near = (p: LayoutPt) => Math.hypot(p.x - w.x, p.y - w.y);
  let best: SnapTarget | null = null, bestD = Infinity;
  const offer = (p: LayoutPt, kind: SnapMode, d = near(p)) => {
    if (d <= reach && d < bestD) (best = { x: p.x, y: p.y, kind }), (bestD = d);
  };
  if (modes.pin) for (const p of opts.pins) offer(p, "pin");
  if (best) return best;
  if (modes.vertex)
    for (const s of opts.shapes) for (const p of [{ x: s.x1, y: s.y1 }, { x: s.x2, y: s.y1 }, { x: s.x1, y: s.y2 }, { x: s.x2, y: s.y2 }]) offer(p, "vertex");
  if (best) return best;
  if (modes.centerline)
    for (const s of opts.shapes) {
      const horiz = s.x2 - s.x1 >= s.y2 - s.y1;
      if (horiz && w.x >= s.x1 && w.x <= s.x2) offer({ x: grid.x, y: (s.y1 + s.y2) / 2 }, "centerline", Math.abs(w.y - (s.y1 + s.y2) / 2));
      if (!horiz && w.y >= s.y1 && w.y <= s.y2) offer({ x: (s.x1 + s.x2) / 2, y: grid.y }, "centerline", Math.abs(w.x - (s.x1 + s.x2) / 2));
    }
  if (best) return best;
  if (modes.edge)
    for (const s of opts.shapes) {
      if (w.y >= s.y1 && w.y <= s.y2) for (const x of [s.x1, s.x2]) offer({ x, y: grid.y }, "edge", Math.abs(w.x - x));
      if (w.x >= s.x1 && w.x <= s.x2) for (const y of [s.y1, s.y2]) offer({ x: grid.x, y }, "edge", Math.abs(w.y - y));
    }
  return best ?? grid;
}

/** The route segments a route in progress stands for (one per layer run, with a via where it changed layer). */
export function routeSegmentsOf(route: ActiveRoute): RouteSegmentOptions[] {
  const allRuns = [...route.runs, { layer: route.layer, points: route.points, startLayer: route.runs.length === 0 ? route.startLayer : route.runs[route.runs.length - 1].layer }];
  return allRuns
    .filter((r) => r.points.length >= 2 || (r.startLayer && r.startLayer !== r.layer))
    .map((r) => ({ net: route.net, layer: r.layer, points: r.points, ...(r.startLayer && r.startLayer !== r.layer ? { startLayer: r.startLayer } : {}) }));
}

/** The live routing HUD: Δx, Δy, length, width and the estimated R and C of the wire being drawn. */
export function hudLines(a: LayoutPt, b: LayoutPt, layer: LayerName, widthNm: number, tech: WireTech | undefined, totalNm?: number): string[] {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len = totalNm ?? Math.abs(dx) + Math.abs(dy);
  const { r, c } = wireParasitics(tech, layer, len, widthNm);
  const fmtR = r >= 1000 ? `${(r / 1000).toFixed(2)} kΩ` : `${r.toFixed(r < 10 ? 2 : 1)} Ω`;
  const fmtC = c >= 1000 ? `${(c / 1000).toFixed(2)} pF` : `${c.toFixed(c < 10 ? 2 : 1)} fF`;
  return [`Δx ${fmtUm(dx)}  Δy ${fmtUm(dy)}`, `L ${fmtUm(len)}  W ${fmtUm(widthNm)} · ${LAYER[layer].label}`, `R ≈ ${fmtR}  C ≈ ${fmtC}`];
}

export const LAYER_ORDER = new Map<LayerName, number>(LAYERS.map((l, i) => [l.name, i]));
export const ALL_LAYERS_VISIBLE = Object.fromEntries(LAYERS.map((l) => [l.name, l.name !== "BOUNDARY"])) as Record<LayerName, boolean>;

export type SignoffMap = ReturnType<typeof useLayout.getState>["signoff"];

/** Foundry-deck findings that belong to exactly this layout (not an older edit of it). */
export function freshFindings(signoff: SignoffMap, layout: LayoutCell | null): SignoffFinding[] {
  if (!layout) return [];
  return Object.values(signoff).flatMap((r) => (r && r.layout === layout ? r.report.findings : []));
}

/**
 * The orientation note of the selected device or placement (a foundry cell a deck reads by its
 * orientation may not be turned 90°), from the same words as the properties panel and the MCP
 * device list; null when nothing such is selected.
 */
export function selectedOrientationNote(pdk: Pdk | null, layout: LayoutCell | null, instance: string | null, ref: string | null): { id: string; note: string } | null {
  if (!pdk || !layout || (!instance && !ref)) return null;
  const r = (layout.refs ?? []).find((x) => (instance && x.device === instance) || (ref && x.id === ref));
  const device = r ? layout.library?.[r.cell]?.foundry?.device : undefined;
  const note = device ? deviceOrientationNote(pdk, device) : null;
  return r && note ? { id: r.device ?? r.id, note } : null;
}

/**
 * Spatial hit-test for own shapes at world point `(x, y)`: highest layer wins, then smallest area,
 * using per-layer SpatialIndex when built and exact point-in-polygon for 45° shapes.
 */
export function pickShapeAt(
  x: number,
  y: number,
  shapesByLayer: Map<LayerName, LayoutRect[]>,
  shapeIndexByLayer: Map<LayerName, SpatialIndex<LayoutRect>>,
  visible: Record<LayerName, boolean>,
  selectable: Partial<Record<LayerName, boolean>>,
): string | null {
  const pt = { x1: x, y1: y, x2: x, y2: y };
  for (let i = LAYERS.length - 1; i >= 0; i--) {
    const layer = LAYERS[i].name;
    if (layer === "BOUNDARY" || !visible[layer] || selectable[layer] === false) continue;
    const list = shapesByLayer.get(layer);
    if (!list?.length) continue;
    const ix = shapeIndexByLayer.get(layer);
    const candidates = ix ? ix.query(pt) : list;
    let best: { id: string; area: number } | null = null;
    for (const s of candidates) {
      if (s.id.includes("/")) continue;
      if (x < s.x1 || x > s.x2 || y < s.y1 || y > s.y2) continue;
      if (s.points && !pointInPolygon(x, y, s.points)) continue;
      const area = (s.x2 - s.x1) * (s.y2 - s.y1);
      if (!best || area < best.area) best = { id: s.id, area };
    }
    if (best) return best.id;
  }
  return null;
}

/**
 * Spatial hit-test for starting a route at `(x, y)` without running synchronous extraction:
 * checks `activeLayer` first, then conductive layers (metal/poly), resolving net from `netOfShape`.
 */
export function pickRouteTargetAt(
  x: number,
  y: number,
  activeLayer: LayerName,
  shapesByLayer: Map<LayerName, LayoutRect[]>,
  shapeIndexByLayer: Map<LayerName, SpatialIndex<LayoutRect>>,
  netOfShape: Map<string, string>,
): { layer: LayerName; net: string } | null {
  const pt = { x1: x, y1: y, x2: x, y2: y };
  const layers: LayerName[] = [activeLayer];
  for (let i = LAYERS.length - 1; i >= 0; i--) {
    const def = LAYERS[i];
    if (def.name !== activeLayer && (def.kind === "metal" || def.name === "POLY")) layers.push(def.name);
  }
  for (const layer of layers) {
    const list = shapesByLayer.get(layer);
    if (!list?.length) continue;
    const ix = shapeIndexByLayer.get(layer);
    const candidates = ix ? ix.query(pt) : list;
    for (const s of candidates) {
      if (x < s.x1 || x > s.x2 || y < s.y1 || y > s.y2) continue;
      if (s.points && !pointInPolygon(x, y, s.points)) continue;
      const net = netOfShape.get(s.id) ?? s.net ?? "";
      return { layer, net };
    }
  }
  return null;
}

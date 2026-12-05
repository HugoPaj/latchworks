// Routing edits: a Manhattan wire along points with via stacks at its ends, deleting one shape
// or a net's routing, and the ruler. Pure; nothing here names a specific PDK.

import { newShapeId, wideWireThreshold, type LayerName, type LayoutCell, type LayoutRect } from "./layout-types.ts";
import { inside } from "./layout-spatial.ts";
import { resolveGridNm, snapToGrid, withUpdatedBounds } from "./layout-instance.ts";
import { pushViaStack } from "./layout-via-stack.ts";

export interface RouteSegmentOptions {
  net: string;
  layer: LayerName;
  points: { x: number; y: number }[];
  /** Wire width in nm (defaults to a DRC-clean routing width on `layer`). */
  width?: number;
  /** If set and different from `layer`, automatically inserts a valid via stack at `points[0]`. */
  startLayer?: LayerName;
  /** If set and different from `layer`, automatically inserts a valid via stack at `points[last]`. */
  endLayer?: LayerName;
  gridUm?: number;
}

/** The routing width `addRouteSegment` draws on a layer when no width is given (nm, not grid-snapped). */
export function defaultRouteWidth(layout: Pick<LayoutCell, "lambda" | "rules">, layer: LayerName): number {
  const lam = layout.lambda;
  if (layer === "POLY") return Math.max(2 * lam, layout.rules.minWidth.POLY ?? 2 * lam);
  const min = layout.rules.minWidth[layer] ?? 3 * lam;
  // No wider than the narrowest wide-wire spacing threshold (a wire over it needs more than the
  // minimum spacing), so routes at the minimum spacing stay legal.
  const cap = wideWireThreshold(layout.rules, layer);
  return Math.max(min, cap !== undefined ? Math.min(4 * lam, cap) : 4 * lam);
}

/**
 * Adds Manhattan routed metal rectangles along `points` on `layer`, and automatically inserts
 * DRC-clean PDK via stacks (contact, vias, top vias) whenever `startLayer` or `endLayer` differs
 * from `layer`. With an explicit `width` wide enough for several cuts, each via is an N x M array.
 */
export function addRouteSegment(layout: LayoutCell, opts: RouteSegmentOptions): LayoutCell {
  if (!opts.points.length) return layout;
  const gridNm = resolveGridNm(opts.gridUm);
  const pts = opts.points.map((p) => ({ x: snapToGrid(p.x, gridNm), y: snapToGrid(p.y, gridNm) }));
  const defaultW = defaultRouteWidth(layout, opts.layer);
  const w = Math.max(gridNm, snapToGrid(opts.width ?? defaultW, gridNm));
  const lo = Math.floor(w / 2 / gridNm) * gridNm;
  const hi = w - lo;

  const added: LayoutRect[] = [];
  const addOrtho = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    if (a.x === b.x && a.y === b.y) return;
    if (a.y === b.y) {
      added.push({
        id: newShapeId("r"),
        layer: opts.layer,
        x1: Math.min(a.x, b.x) - lo,
        y1: a.y - lo,
        x2: Math.max(a.x, b.x) + hi,
        y2: a.y + hi,
        net: opts.net,
        role: "route",
      });
    } else if (a.x === b.x) {
      added.push({
        id: newShapeId("r"),
        layer: opts.layer,
        x1: a.x - lo,
        y1: Math.min(a.y, b.y) - lo,
        x2: a.x + hi,
        y2: Math.max(a.y, b.y) + hi,
        net: opts.net,
        role: "route",
      });
    } else {
      // Diagonal input: decompose into an orthogonal L-bend.
      const elbow = { x: b.x, y: a.y };
      addOrtho(a, elbow);
      addOrtho(elbow, b);
    }
  };

  for (let i = 0; i + 1 < pts.length; i++) addOrtho(pts[i], pts[i + 1]);
  // A wire of an explicit width gets vias as wide as it: an N x M cut array when more than one cut fits.
  const viaOpts = opts.width !== undefined ? { width: w } : {};
  if (opts.startLayer && opts.startLayer !== opts.layer) {
    pushViaStack(added, pts[0].x, pts[0].y, opts.startLayer, opts.layer, opts.net, layout.rules, gridNm, viaOpts);
  }
  if (opts.endLayer && opts.endLayer !== opts.layer) {
    const last = pts[pts.length - 1];
    pushViaStack(added, last.x, last.y, opts.layer, opts.endLayer, opts.net, layout.rules, gridNm, viaOpts);
  }
  if (!added.length) return layout;
  return withUpdatedBounds(layout, [...layout.shapes, ...added]);
}

/** Removes a single shape by index or id (preserves the cell BOUNDARY). */
export function deleteLayoutShape(layout: LayoutCell, shapeIndexOrId: number | string): LayoutCell {
  let idx = -1;
  if (typeof shapeIndexOrId === "number") {
    if (shapeIndexOrId >= 0 && shapeIndexOrId < layout.shapes.length) idx = shapeIndexOrId;
  } else {
    idx = layout.shapes.findIndex((s) => s.id === shapeIndexOrId);
  }
  if (idx < 0 || layout.shapes[idx].layer === "BOUNDARY") return layout;
  const shapes = layout.shapes.filter((_, i) => i !== idx);
  return withUpdatedBounds(layout, shapes);
}

/** Removes all routing and user-drawn wire/via shapes belonging to `net` without disturbing device PCells. */
export function deleteNetRoutes(layout: LayoutCell, net: string): LayoutCell {
  const isRouteShape = (s: LayoutRect) => {
    if (s.net !== net || s.device || s.layer === "BOUNDARY") return false;
    if (s.role === "route" || s.role === "user") return true;
    if (s.role === "via" || s.role === "contact") {
      return !layout.devices.some((d) => inside(s, d.bbox));
    }
    return false;
  };
  const shapes = layout.shapes.filter((s) => !isRouteShape(s));
  if (shapes.length === layout.shapes.length) return layout;
  return withUpdatedBounds(layout, shapes);
}

/** Measures the horizontal, vertical and Euclidean distance between two layout points (in µm). */
export function measureRuler(a: { x: number; y: number }, b: { x: number; y: number }): { dx: number; dy: number; dist: number } {
  const dx = Math.abs(b.x - a.x) / 1000;
  const dy = Math.abs(b.y - a.y) / 1000;
  return { dx, dy, dist: Math.hypot(dx, dy) };
}

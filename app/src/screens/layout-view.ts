// The layout canvas's model, without React or the DOM: the view transform (pan and zoom), the
// state of a drag and of a route in progress, Manhattan elbows, µm formatting, the hint each
// drawing tool shows, and which foundry-deck findings belong to the layout on screen.

import { LAYER, LAYERS, type Box, type LayerName, type LayoutCell } from "../../../core/layout.ts";
import type { Edge } from "../../../core/layout-edit.ts";
import type { SignoffFinding } from "../../../core/signoff.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { deviceOrientationNote } from "../../../core/device-offer.ts";
import type { LayoutDrawOptions, LayoutPt, LayoutTool, useLayout } from "../model/layout-store.ts";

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
  | { kind: "pan"; sx: number; sy: number; ov: View }
  | { kind: "move"; instId: string; x0: number; y0: number; dx: number; dy: number; moved: boolean }
  | { kind: "moveRef"; ref: string; x0: number; y0: number; dx: number; dy: number; moved: boolean }
  | { kind: "rect"; x: number; y: number; cx: number; cy: number }
  | { kind: "ruler"; a: LayoutPt; b: LayoutPt }
  | { kind: "area"; a: LayoutPt; b: LayoutPt; add: boolean; sx: number; sy: number; moved: boolean }
  | { kind: "stretch"; ids: string[]; edge: Edge; x0: number; y0: number; d: number };

/** What each drawing tool does, shown at the bottom of the canvas while it is active. */
export const TOOL_HINT: Partial<Record<LayoutTool, (layer: LayerName, d: LayoutDrawOptions) => string>> = {
  select: () => "Select: click a shape, device or placed cell (drag it to move; X descends into it) · drag on empty space to select an area (Shift adds) · middle or right drag pans",
  rect: (l) => LAYER[l].kind === "cut"
    ? `Rectangle on ${LAYER[l].label}: drag an area; it is filled with exact-size cuts at the minimum spacing`
    : `Rectangle on ${LAYER[l].label}: drag from corner to corner`,
  polygon: (l) => `Polygon on ${LAYER[l].label}: click the corners (each step horizontal or vertical) · Enter or double-click closes it · Backspace removes a corner · stored as the rectangles that cover it`,
  path: (l, d) => `Path on ${LAYER[l].label}, ${d.pathScale === 1 ? "minimum width" : `${d.pathScale} x minimum width`}: click the points · Enter or double-click ends it · one rectangle per segment`,
  via: (_l, d) => `Via: click to place a stack from ${LAYER[d.viaFrom].label} to ${LAYER[d.viaTo].label} (change it under Via & Path)`,
  stretch: () => "Stretch: drag an edge of a selected shape; every selected shape moves the same edge · cuts keep their exact size",
};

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

// Layout workspace: generate a layout from the open schematic, interactively move/rotate/flip
// instances, route multi-layer Manhattan metal with automatic PDK via stacks, inspect live
// ratsnest flylines and rulers, cross-probe with Schematic & Waveforms, and run DRC / LVS / PEX.

import { useEffect, useMemo, useRef, useState } from "react";
import {
  LAYER,
  LAYERS,
  layerTitle,
  lvsVerdictText,
  maskLayer,
  measureRuler,
  type Box,
  type DrcViolation,
  type LayerName,
  type LayoutCell,
  type LayoutDevice,
  type RouteSegmentOptions,
} from "../../../core/layout.ts";
import { nearestEdge, type Edge } from "../../../core/layout-edit.ts";
import { formatParasitic } from "../../../core/pex.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { SIGNOFF_TOOL_INFO, signoffChecks, signoffCoverageNote, type SignoffCheckInfo, type SignoffFinding } from "../../../core/signoff.ts";
import {
  clearHighlight,
  highlightDevice,
  highlightNet,
  highlightNetAndDevice,
  isDeviceHighlighted,
  isNetHighlighted,
  requestPlotSignal,
  toggleSplitLayout,
} from "../model/crossprobe.ts";
import { useCrossProbe } from "../model/use-crossprobe.ts";
import {
  canRedo,
  canUndo,
  currentLayout,
  layoutActions,
  layoutExtraction,
  useLayout,
  type LayoutDrawer,
  type LayoutDrawOptions,
  type LayoutPt,
  type LayoutTool,
} from "../model/layout-store.ts";
import { actions, derived, useApp } from "../store.ts";
import { Icon } from "../ui/Icon.tsx";
import "../ui/silicon.css";

// ---------- helpers ----------

interface View {
  /** Pixels per nm. */
  scale: number;
  /** Screen position of world (0, 0). */
  ox: number;
  oy: number;
}

const toScreen = (v: View, x: number, y: number) => ({ x: x * v.scale + v.ox, y: v.oy - y * v.scale });
const toWorld = (v: View, sx: number, sy: number) => ({ x: (sx - v.ox) / v.scale, y: (v.oy - sy) / v.scale });

function fitView(b: Box, w: number, h: number): View {
  const bw = Math.max(1, b.x2 - b.x1), bh = Math.max(1, b.y2 - b.y1);
  const scale = Math.min((w - 40) / bw, (h - 40) / bh);
  const s = Number.isFinite(scale) && scale > 0 ? scale : 0.01;
  return { scale: s, ox: w / 2 - ((b.x1 + b.x2) / 2) * s, oy: h / 2 + ((b.y1 + b.y2) / 2) * s };
}

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

const fmtUm = (nm: number) => `${(nm / 1000).toFixed(3).replace(/\.?0+$/, "") || "0"} µm`;
const fmtUmVal = (um: number) => `${um.toFixed(3).replace(/\.?0+$/, "") || "0"} µm`;

/** Manhattan L-elbow waypoints from `a` to `b`. */
function manhattanPts(a: LayoutPt, b: LayoutPt, vertFirst: boolean): LayoutPt[] {
  if (a.x === b.x || a.y === b.y) return [a, b];
  const elbow = vertFirst ? { x: a.x, y: b.y } : { x: b.x, y: a.y };
  return [a, elbow, b];
}

interface ActiveRoute {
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

type DragState =
  | { kind: "pan"; sx: number; sy: number; ov: View }
  | { kind: "move"; instId: string; x0: number; y0: number; dx: number; dy: number; moved: boolean }
  | { kind: "rect"; x: number; y: number; cx: number; cy: number }
  | { kind: "ruler"; a: LayoutPt; b: LayoutPt }
  | { kind: "area"; a: LayoutPt; b: LayoutPt; add: boolean; sx: number; sy: number; moved: boolean }
  | { kind: "stretch"; ids: string[]; edge: Edge; x0: number; y0: number; d: number };

export interface LayoutCanvasProps {
  layout: LayoutCell | null;
  /** Preview only: no editing, every layer drawn, no DRC markers. */
  readOnly?: boolean;
  /** External route session state shared with toolbar/shortcuts. */
  activeRoute?: ActiveRoute | null;
  setActiveRoute?: React.Dispatch<React.SetStateAction<ActiveRoute | null>>;
}

/** What each drawing tool does, shown at the bottom of the canvas while it is active. */
const TOOL_HINT: Partial<Record<LayoutTool, (layer: LayerName, d: LayoutDrawOptions) => string>> = {
  select: () => "Select: click a shape or device · drag on empty space to select an area (Shift adds) · middle or right drag pans",
  rect: (l) => LAYER[l].kind === "cut"
    ? `Rectangle on ${LAYER[l].label}: drag an area; it is filled with exact-size cuts at the minimum spacing`
    : `Rectangle on ${LAYER[l].label}: drag from corner to corner`,
  polygon: (l) => `Polygon on ${LAYER[l].label}: click the corners (each step horizontal or vertical) · Enter or double-click closes it · Backspace removes a corner · stored as the rectangles that cover it`,
  path: (l, d) => `Path on ${LAYER[l].label}, ${d.pathScale === 1 ? "minimum width" : `${d.pathScale} x minimum width`}: click the points · Enter or double-click ends it · one rectangle per segment`,
  via: (_l, d) => `Via: click to place a stack from ${LAYER[d.viaFrom].label} to ${LAYER[d.viaTo].label} (change it under Via & Path)`,
  stretch: () => "Stretch: drag an edge of a selected shape; every selected shape moves the same edge · cuts keep their exact size",
};

/** Canvas2D view of a layout: pan / zoom, GDS layers, ratsnest, rulers, DRC markers, interactive editing. */
export function LayoutCanvas({ layout, readOnly, activeRoute: extRoute, setActiveRoute: setExtRoute }: LayoutCanvasProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 600, h: 400 });
  const [view, setView] = useState<View | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [localRoute, setLocalRoute] = useState<ActiveRoute | null>(null);
  const activeRoute = extRoute !== undefined ? extRoute : localRoute;
  const setActiveRoute = setExtRoute ?? setLocalRoute;
  const [hover, setHover] = useState<{ sx: number; sy: number; text: string } | null>(null);
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const st = useLayout();
  const cp = useCrossProbe();
  const theme = useApp((s) => s.theme);
  const visible = readOnly ? (Object.fromEntries(LAYERS.map((l) => [l.name, l.name !== "BOUNDARY"])) as Record<LayerName, boolean>) : st.visible;
  const tool: LayoutTool = readOnly ? "select" : st.tool;
  const draft = st.draft;
  const drc = readOnly ? [] : st.drc;
  const foundry = useMemo(() => (readOnly ? [] : freshFindings(st.signoff, layout)), [readOnly, st.signoff, layout]);
  const ratsnest = useMemo(() => (layout && !readOnly && st.showRatsnest ? layoutExtraction(layout).ratsnest : []), [layout, readOnly, st.showRatsnest]);
  const netOfShape = useMemo(() => (layout ? layoutExtraction(layout).ex.netOfShape : new Map<string, string>()), [layout]);

  // Cancel in-progress route when leaving route mode
  useEffect(() => {
    if (tool !== "route" && activeRoute) setActiveRoute(null);
  }, [tool, activeRoute, setActiveRoute]);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: Math.max(50, el.clientWidth), h: Math.max(50, el.clientHeight) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // fit on new layout / zoom requests
  const zoomN = st.zoomRequest.n;
  const lastLayoutName = useRef<string | null>(null);
  useEffect(() => {
    if (!layout) return;
    if (!readOnly && st.zoomRequest.box) {
      const b = st.zoomRequest.box;
      const pad = Math.max(b.x2 - b.x1, b.y2 - b.y1, 20 * layout.lambda);
      setView(fitView({ x1: b.x1 - pad, y1: b.y1 - pad, x2: b.x2 + pad, y2: b.y2 + pad }, size.w, size.h));
    } else setView((autoView.current = fitView(layout.bbox, size.w, size.h)));
    lastLayoutName.current = layout.name;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoomN, readOnly ? layout : null]);
  // The view last set by fitting; while the user hasn't panned or zoomed, resizes refit it.
  const autoView = useRef<View | null>(null);
  useEffect(() => {
    if (layout && (!view || view === autoView.current || lastLayoutName.current !== layout.name)) {
      const v = fitView(layout.bbox, size.w, size.h);
      autoView.current = v;
      setView(v);
      lastLayoutName.current = layout.name;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, size.w, size.h]);

  // Clicks snap to twice the PDK's manufacturing grid; the edit itself lands on the grid.
  const snapStep = 2 * (layout?.rules.grid && layout.rules.grid > 0 ? layout.rules.grid : 5);
  const snapW = (v: number) => Math.round(v / snapStep) * snapStep;

  // Lets browser tests and scripts turn layout coordinates into screen positions.
  useEffect(() => {
    if (readOnly) return;
    const w = window as unknown as { latchworksLayoutView?: () => (View & { left: number; top: number }) | null };
    w.latchworksLayoutView = () => {
      const r = canvas.current?.getBoundingClientRect();
      return view && r ? { ...view, left: r.left, top: r.top } : null;
    };
  }, [view, readOnly]);

  // draw
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(size.w * dpr);
    c.height = Math.round(size.h * dpr);
    const g = c.getContext("2d");
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = cssVar("--sheet", "#fbfbfc");
    g.fillRect(0, 0, size.w, size.h);
    if (!layout || !view) return;

    // Grid: 10 nm, coarsened so lines stay at least 8 px apart
    let step = 10;
    for (let k = 0; step * view.scale < 8 && k < 40; k++) step = [10, 20, 50][(k + 1) % 3] * 10 ** Math.floor((k + 1) / 3);
    const tl = toWorld(view, 0, 0), br = toWorld(view, size.w, size.h);
    g.strokeStyle = cssVar("--grid", "#d5d8de");
    g.globalAlpha = 0.5;
    g.lineWidth = 1;
    g.beginPath();
    for (let x = Math.floor(tl.x / step) * step; x <= br.x; x += step) {
      const sx = Math.round(toScreen(view, x, 0).x) + 0.5;
      g.moveTo(sx, 0);
      g.lineTo(sx, size.h);
    }
    for (let y = Math.floor(br.y / step) * step; y <= tl.y; y += step) {
      const sy = Math.round(toScreen(view, 0, y).y) + 0.5;
      g.moveTo(0, sy);
      g.lineTo(size.w, sy);
    }
    g.stroke();
    g.globalAlpha = 1;

    const anyCpHighlight = !readOnly && (cp.highlightedDevices.size > 0 || cp.highlightedNets.size > 0 || !!st.highlightedNet || !!st.highlightedDevice);
    const isLitNet = (net: string | undefined) => {
      if (readOnly || !net) return false;
      return isNetHighlighted(cp, net) || (!!st.highlightedNet && st.highlightedNet.toLowerCase() === net.toLowerCase());
    };
    const isLitDev = (dev: string | undefined) => {
      if (readOnly || !dev) return false;
      return isDeviceHighlighted(cp, dev) || (!!st.highlightedDevice && st.highlightedDevice.toLowerCase() === dev.toLowerCase());
    };

    const sel = new Set(readOnly ? [] : st.selected);
    const moving = drag?.kind === "move" && drag.moved ? drag : null;
    const movingDev = moving ? layout.devices.find((d) => d.id === moving.instId) : null;
    const movingIds = new Set<string>(movingDev ? [movingDev.id, ...(movingDev.matchedWith ? [movingDev.matchedWith] : [])] : []);
    const isMovingShape = (s: LayoutCell["shapes"][number]) => {
      if (!movingDev || s.layer === "BOUNDARY") return false;
      if (s.device && movingIds.has(s.device)) return true;
      if (!s.device && s.role !== "route" && s.role !== "user" && s.role !== "cell") {
        return s.x1 >= movingDev.bbox.x1 && s.x2 <= movingDev.bbox.x2 && s.y1 >= movingDev.bbox.y1 && s.y2 <= movingDev.bbox.y2;
      }
      return false;
    };

    const inView = (b: Box) => b.x2 >= tl.x && b.x1 <= br.x && b.y2 >= br.y && b.y1 <= tl.y;
    const haloColor = theme === "dark" ? "#38bdf8" : "#2563eb";
    const litShapes: { a: { x: number; y: number }; w: number; h: number }[] = [];

    for (const def of LAYERS) {
      if (!visible[def.name]) continue;
      const shapes = layout.shapes.filter((s) => s.layer === def.name && (inView(s) || isMovingShape(s)));
      if (!shapes.length) continue;
      const marker = def.kind === "marker" || def.kind === "implant" || def.kind === "well";
      for (const s of shapes) {
        const ghost = isMovingShape(s);
        const ox = ghost && moving ? moving.dx : 0;
        const oy = ghost && moving ? moving.dy : 0;
        const a = toScreen(view, s.x1 + ox, s.y2 + oy);
        const w = (s.x2 - s.x1) * view.scale, h = (s.y2 - s.y1) * view.scale;
        const net = netOfShape.get(s.id) ?? s.net;
        const lit = isLitNet(net) || isLitDev(s.device);
        g.globalAlpha = ghost ? 0.65 : marker ? 0.12 : def.kind === "cut" ? 0.85 : lit ? 0.82 : anyCpHighlight ? 0.2 : 0.44;
        g.fillStyle = def.color;
        g.fillRect(a.x, a.y, w, h);
        g.globalAlpha = marker ? 0.5 : 0.95;
        g.strokeStyle = def.color;
        g.lineWidth = lit ? 2.2 : 1;
        if (marker) g.setLineDash([4, 3]);
        g.strokeRect(a.x + 0.5, a.y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
        g.setLineDash([]);
        if (lit && !marker && def.kind !== "cut") litShapes.push({ a, w, h });
        if (sel.has(s.id)) {
          g.globalAlpha = 1;
          g.strokeStyle = cssVar("--select", "#e0660b");
          g.lineWidth = 2;
          g.setLineDash([5, 3]);
          g.strokeRect(a.x - 1, a.y - 1, w + 2, h + 2);
          g.setLineDash([]);
        }
      }
    }
    g.globalAlpha = 1;

    // Bright cross-probe halo on highlighted net/device shapes
    if (litShapes.length) {
      g.save();
      g.strokeStyle = haloColor;
      g.shadowColor = haloColor;
      g.shadowBlur = 8;
      g.lineWidth = 2;
      for (const hs of litShapes) g.strokeRect(hs.a.x - 1, hs.a.y - 1, hs.w + 2, hs.h + 2);
      g.restore();
    }

    // Highlighted or selected device outlines
    if (!readOnly) {
      for (const d of layout.devices) {
        const hi = isLitDev(d.id);
        const selInst = st.selectedInstance === d.id;
        if (!hi && !selInst) continue;
        const isDragged = moving && movingIds.has(d.id);
        const ox = isDragged ? moving.dx : 0;
        const oy = isDragged ? moving.dy : 0;
        const a = toScreen(view, d.bbox.x1 + ox, d.bbox.y2 + oy);
        const w = (d.bbox.x2 - d.bbox.x1) * view.scale;
        const h = (d.bbox.y2 - d.bbox.y1) * view.scale;
        g.save();
        g.strokeStyle = hi ? haloColor : cssVar("--select", "#e0660b");
        if (hi) {
          g.shadowColor = haloColor;
          g.shadowBlur = 10;
        }
        g.lineWidth = hi ? 2.6 : 1.8;
        g.setLineDash(isDragged ? [4, 3] : [6, 4]);
        g.strokeRect(a.x - 3, a.y - 3, w + 6, h + 6);
        g.setLineDash([]);
        // Device reference badge
        g.shadowBlur = 0;
        g.font = "600 10px ui-sans-serif, system-ui, sans-serif";
        const tag = `${d.id} (${d.kind})`;
        const tw = g.measureText(tag).width + 8;
        g.fillStyle = hi ? haloColor : cssVar("--select", "#e0660b");
        g.beginPath();
        g.roundRect(a.x - 3, a.y - 19, tw, 15, 3);
        g.fill();
        g.fillStyle = "#ffffff";
        g.textAlign = "left";
        g.textBaseline = "middle";
        g.fillText(tag, a.x + 1, a.y - 11.5);
        g.restore();
      }
    }

    // Labels
    if (view.scale * layout.lambda > 0.9) {
      g.font = "11px ui-sans-serif, system-ui, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      for (const t of layout.labels) {
        if (!visible[t.layer]) continue;
        const p = toScreen(view, t.x, t.y);
        if (p.x < -50 || p.x > size.w + 50 || p.y < -20 || p.y > size.h + 20) continue;
        g.fillStyle = cssVar("--ink", "#1b1f27");
        g.globalAlpha = 0.85;
        g.fillText(t.text, p.x, p.y);
      }
      g.globalAlpha = 1;
    }

    // Ratsnest flylines (shifted live when dragging an instance!)
    if (ratsnest.length) {
      const shiftIfMoving = (pt: LayoutPt): LayoutPt => {
        if (!movingDev || !moving) return pt;
        if (pt.x >= movingDev.bbox.x1 && pt.x <= movingDev.bbox.x2 && pt.y >= movingDev.bbox.y1 && pt.y <= movingDev.bbox.y2) {
          return { x: pt.x + moving.dx, y: pt.y + moving.dy };
        }
        return pt;
      };
      g.save();
      const flyColor = theme === "dark" ? "#facc15" : "#d97706";
      for (const f of ratsnest) {
        const fp = shiftIfMoving(f.from);
        const tp = shiftIfMoving(f.to);
        const a = toScreen(view, fp.x, fp.y), b = toScreen(view, tp.x, tp.y);
        const lit = isLitNet(f.net);
        g.strokeStyle = lit ? haloColor : flyColor;
        g.lineWidth = lit ? 2.2 : 1.4;
        g.setLineDash([6, 4]);
        g.beginPath();
        g.moveTo(a.x, a.y);
        g.lineTo(b.x, b.y);
        g.stroke();
        g.setLineDash([]);
        // Endpoint diamonds
        g.fillStyle = lit ? haloColor : flyColor;
        for (const pt of [a, b]) {
          g.beginPath();
          g.moveTo(pt.x, pt.y - 3.5);
          g.lineTo(pt.x + 3.5, pt.y);
          g.lineTo(pt.x, pt.y + 3.5);
          g.lineTo(pt.x - 3.5, pt.y);
          g.closePath();
          g.fill();
        }
      }
      g.restore();
    }

    // Findings of the foundry decks (same marker, dashed)
    for (const v of foundry) {
      if (!v.bbox) continue;
      const a = toScreen(view, v.bbox.x1, v.bbox.y2);
      const w = Math.max(6, (v.bbox.x2 - v.bbox.x1) * view.scale), h = Math.max(6, (v.bbox.y2 - v.bbox.y1) * view.scale);
      g.strokeStyle = cssVar("--error", "#d1343f");
      g.lineWidth = st.hoverViolation === v.id ? 3 : 1.6;
      g.setLineDash([5, 3]);
      g.strokeRect(a.x - 2, a.y - 2, w + 4, h + 4);
      g.setLineDash([]);
    }

    // DRC markers
    for (const v of drc) {
      const a = toScreen(view, v.bbox.x1, v.bbox.y2);
      const w = Math.max(6, (v.bbox.x2 - v.bbox.x1) * view.scale), h = Math.max(6, (v.bbox.y2 - v.bbox.y1) * view.scale);
      const hot = st.hoverViolation === v.id;
      g.strokeStyle = cssVar("--error", "#d1343f");
      g.lineWidth = hot ? 3 : 1.6;
      g.strokeRect(a.x - 2, a.y - 2, w + 4, h + 4);
      g.beginPath();
      g.moveTo(a.x - 2, a.y - 2);
      g.lineTo(a.x + w + 2, a.y + h + 2);
      g.moveTo(a.x + w + 2, a.y - 2);
      g.lineTo(a.x - 2, a.y + h + 2);
      g.stroke();
    }

    // Interactive Route preview (committed runs + current L-shaped rubber-band)
    if (!readOnly && activeRoute) {
      const drawRun = (layer: LayerName, pts: LayoutPt[], dashed = false) => {
        if (pts.length < 2) return;
        const wPx = Math.max(3, (layout.rules.minWidth[layer] ?? 3 * layout.lambda) * view.scale);
        g.save();
        g.strokeStyle = LAYER[layer].color;
        g.lineWidth = wPx;
        g.lineCap = "square";
        g.lineJoin = "miter";
        g.globalAlpha = dashed ? 0.55 : 0.8;
        if (dashed) g.setLineDash([8, 4]);
        g.beginPath();
        pts.forEach((p, idx) => {
          const sp = toScreen(view, p.x, p.y);
          if (idx === 0) g.moveTo(sp.x, sp.y);
          else g.lineTo(sp.x, sp.y);
        });
        g.stroke();
        g.restore();
      };
      for (const run of activeRoute.runs) drawRun(run.layer, run.points, false);
      drawRun(activeRoute.layer, activeRoute.points, false);
      // Via transition markers between runs
      g.save();
      for (let i = 1; i < activeRoute.runs.length; i++) {
        const vp = toScreen(view, activeRoute.runs[i].points[0].x, activeRoute.runs[i].points[0].y);
        g.fillStyle = "#ffffff";
        g.strokeStyle = LAYER[activeRoute.runs[i].layer].color;
        g.lineWidth = 2;
        g.fillRect(vp.x - 5, vp.y - 5, 10, 10);
        g.strokeRect(vp.x - 5, vp.y - 5, 10, 10);
      }
      if (activeRoute.runs.length > 0 && activeRoute.points.length > 0) {
        const vp = toScreen(view, activeRoute.points[0].x, activeRoute.points[0].y);
        g.fillStyle = "#ffffff";
        g.strokeStyle = LAYER[activeRoute.layer].color;
        g.lineWidth = 2;
        g.fillRect(vp.x - 5, vp.y - 5, 10, 10);
        g.strokeRect(vp.x - 5, vp.y - 5, 10, 10);
      }
      g.restore();

      if (cursor) {
        const last = activeRoute.points[activeRoute.points.length - 1];
        const target = { x: snapW(cursor.x), y: snapW(cursor.y) };
        const rubber = manhattanPts(last, target, activeRoute.vertFirst);
        drawRun(activeRoute.layer, rubber, true);
      }
    }

    // Persistent rulers + active ruler preview
    const drawRuler = (aW: LayoutPt, bW: LayoutPt, live = false) => {
      const a = toScreen(view, aW.x, aW.y), b = toScreen(view, bW.x, bW.y);
      const { dx, dy, dist } = measureRuler(aW, bW);
      const col = cssVar("--accent", "#4f5bd5");
      g.save();
      // Orthogonal dx/dy guide legs
      g.strokeStyle = col;
      g.globalAlpha = 0.4;
      g.lineWidth = 1;
      g.setLineDash([3, 3]);
      g.beginPath();
      g.moveTo(a.x, a.y);
      g.lineTo(b.x, a.y);
      g.lineTo(b.x, b.y);
      g.stroke();
      g.setLineDash([]);
      // Direct measurement line
      g.globalAlpha = live ? 0.9 : 1;
      g.lineWidth = 1.8;
      g.beginPath();
      g.moveTo(a.x, a.y);
      g.lineTo(b.x, b.y);
      g.stroke();
      // Endpoint cross ticks
      for (const pt of [a, b]) {
        g.beginPath();
        g.moveTo(pt.x - 5, pt.y);
        g.lineTo(pt.x + 5, pt.y);
        g.moveTo(pt.x, pt.y - 5);
        g.lineTo(pt.x, pt.y + 5);
        g.stroke();
      }
      // Label pill
      const text = `${fmtUmVal(dist)}  (Δx ${fmtUmVal(dx)}, Δy ${fmtUmVal(dy)})`;
      g.font = "600 11px ui-sans-serif, system-ui, sans-serif";
      const tw = g.measureText(text).width + 12;
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2 - 14;
      g.fillStyle = cssVar("--panel", "#ffffff");
      g.strokeStyle = col;
      g.lineWidth = 1;
      g.beginPath();
      g.roundRect(mx - tw / 2, my - 9, tw, 18, 4);
      g.fill();
      g.stroke();
      g.fillStyle = cssVar("--ink", "#1b1f27");
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(text, mx, my);
      g.restore();
    };
    if (!readOnly) {
      for (const r of st.rulers) drawRuler(r.a, r.b, false);
      if (drag?.kind === "ruler") drawRuler(drag.a, drag.b, true);
    }

    // Area select preview
    if (drag?.kind === "area" && drag.moved) {
      const a = toScreen(view, drag.a.x, drag.a.y), b = toScreen(view, drag.b.x, drag.b.y);
      g.save();
      g.strokeStyle = cssVar("--select", "#e0660b");
      g.fillStyle = cssVar("--select", "#e0660b");
      g.globalAlpha = 0.08;
      g.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      g.globalAlpha = 1;
      g.lineWidth = 1;
      g.setLineDash([4, 3]);
      g.strokeRect(Math.min(a.x, b.x) + 0.5, Math.min(a.y, b.y) + 0.5, Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      g.restore();
    }

    // Stretch preview: the shapes with the dragged edge moved
    if (drag?.kind === "stretch" && drag.d) {
      g.save();
      g.setLineDash([5, 3]);
      g.lineWidth = 1.5;
      for (const s of layout.shapes) {
        if (!drag.ids.includes(s.id) || LAYER[s.layer].kind === "cut") continue;
        const b = { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 };
        if (drag.edge === "left") b.x1 += drag.d;
        else if (drag.edge === "right") b.x2 += drag.d;
        else if (drag.edge === "bottom") b.y1 += drag.d;
        else b.y2 += drag.d;
        const a = toScreen(view, Math.min(b.x1, b.x2), Math.max(b.y1, b.y2));
        g.strokeStyle = LAYER[s.layer].color;
        g.fillStyle = LAYER[s.layer].color;
        g.globalAlpha = 0.3;
        g.fillRect(a.x, a.y, Math.abs(b.x2 - b.x1) * view.scale, Math.abs(b.y2 - b.y1) * view.scale);
        g.globalAlpha = 1;
        g.strokeRect(a.x, a.y, Math.abs(b.x2 - b.x1) * view.scale, Math.abs(b.y2 - b.y1) * view.scale);
      }
      g.restore();
    }

    // Polygon / path being drawn, with a rubber band to the cursor
    if (!readOnly && draft.length && (tool === "polygon" || tool === "path")) {
      const pts = [...draft];
      if (cursor) {
        const last = pts[pts.length - 1];
        const c = { x: snapW(cursor.x), y: snapW(cursor.y) };
        pts.push(Math.abs(c.x - last.x) >= Math.abs(c.y - last.y) ? { x: c.x, y: last.y } : { x: last.x, y: c.y });
      }
      g.save();
      g.strokeStyle = LAYER[st.activeLayer].color;
      g.globalAlpha = 0.85;
      g.lineWidth = tool === "path" ? Math.max(2, (layout.rules.minWidth[st.activeLayer] ?? 3 * layout.lambda) * st.draw.pathScale * view.scale) : 2;
      g.lineCap = "square";
      g.beginPath();
      pts.forEach((p, i) => {
        const q = toScreen(view, p.x, p.y);
        if (i) g.lineTo(q.x, q.y);
        else g.moveTo(q.x, q.y);
      });
      g.stroke();
      if (tool === "polygon" && pts.length > 2) {
        const a = toScreen(view, pts[pts.length - 1].x, pts[pts.length - 1].y), b = toScreen(view, pts[0].x, pts[0].y);
        g.setLineDash([5, 4]);
        g.lineWidth = 1.5;
        g.beginPath();
        g.moveTo(a.x, a.y);
        g.lineTo(b.x, a.y);
        g.lineTo(b.x, b.y);
        g.stroke();
      }
      g.restore();
    }

    // Rect drag preview
    if (drag?.kind === "rect") {
      const a = toScreen(view, drag.x, drag.y), b = toScreen(view, drag.cx, drag.cy);
      g.strokeStyle = LAYER[st.activeLayer].color;
      g.fillStyle = LAYER[st.activeLayer].color;
      g.lineWidth = 1.5;
      g.globalAlpha = 0.35;
      g.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      g.globalAlpha = 1;
      g.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    }
  }, [
    layout,
    view,
    size,
    visible,
    st.highlightedNet,
    st.highlightedDevice,
    st.selected,
    st.selectedInstance,
    st.hoverViolation,
    st.activeLayer,
    st.rulers,
    st.draw.pathScale,
    draft,
    tool,
    cp,
    drc,
    foundry,
    ratsnest,
    drag,
    activeRoute,
    cursor,
    theme,
    readOnly,
    netOfShape,
  ]);

  const point = (e: React.MouseEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    return { sx: e.clientX - r.left, sy: e.clientY - r.top };
  };

  const hitShape = (x: number, y: number) => {
    if (!layout) return null;
    let best: { id: string; area: number; order: number } | null = null;
    const order = new Map(LAYERS.map((l, i) => [l.name, i]));
    for (const s of layout.shapes) {
      if (!visible[s.layer] || LAYER[s.layer].kind === "implant" || LAYER[s.layer].kind === "well" || s.layer === "BOUNDARY") continue;
      if (x < s.x1 || x > s.x2 || y < s.y1 || y > s.y2) continue;
      const area = (s.x2 - s.x1) * (s.y2 - s.y1);
      const o = order.get(s.layer) ?? 0;
      if (!best || o > best.order || (o === best.order && area < best.area)) best = { id: s.id, area, order: o };
    }
    return best?.id ?? null;
  };

  const hitDevice = (x: number, y: number): LayoutDevice | null => {
    if (!layout) return null;
    for (const d of layout.devices) {
      if (x >= d.bbox.x1 && x <= d.bbox.x2 && y >= d.bbox.y1 && y <= d.bbox.y2) return d;
    }
    return null;
  };

  const hitViolation = (x: number, y: number): DrcViolation | null => {
    if (!view) return null;
    const pad = 6 / view.scale;
    return drc.find((v) => x >= v.bbox.x1 - pad && x <= v.bbox.x2 + pad && y >= v.bbox.y1 - pad && y <= v.bbox.y2 + pad) ?? null;
  };

  const commitActiveRoute = (route: ActiveRoute | null) => {
    if (!route || !layout) return;
    const allRuns = [...route.runs, { layer: route.layer, points: route.points, startLayer: route.runs.length === 0 ? route.startLayer : route.runs[route.runs.length - 1].layer }];
    const segments: RouteSegmentOptions[] = [];
    for (let i = 0; i < allRuns.length; i++) {
      const r = allRuns[i];
      if (r.points.length < 2 && (!r.startLayer || r.startLayer === r.layer)) continue;
      segments.push({
        net: route.net,
        layer: r.layer,
        points: r.points,
        ...(r.startLayer && r.startLayer !== r.layer ? { startLayer: r.startLayer } : {}),
      });
    }
    if (segments.length) layoutActions.commitRoute(segments);
    setActiveRoute(null);
  };

  const onDown = (e: React.MouseEvent) => {
    if (!view) return;
    const { sx, sy } = point(e);
    const w = toWorld(view, sx, sy);
    const x = snapW(w.x), y = snapW(w.y);

    // Middle/right button always pans
    if (e.button === 1 || e.button === 2) {
      setDrag({ kind: "pan", sx, sy, ov: view });
      return;
    }
    if (readOnly) {
      setDrag({ kind: "pan", sx, sy, ov: view });
      return;
    }

    // Route tool: click-to-route Manhattan segments
    if (tool === "route" && layout) {
      if (!activeRoute) {
        const { ex } = layoutExtraction(layout);
        const hit = ex.pieces.find((p) => (p.layer === st.activeLayer || p.layer === "MET1" || p.layer === "MET2" || p.layer === "MET3" || p.layer === "POLY") && x >= p.box.x1 && x <= p.box.x2 && y >= p.box.y1 && y <= p.box.y2);
        const term = layout.terminals.find((t) => Math.hypot(t.x - x, t.y - y) <= 4 * layout.lambda);
        const net = term?.net ?? (hit && !/^net\d+$/.test(hit.net) ? hit.net : "");
        const startLayer = term?.layer ?? hit?.layer ?? st.activeLayer;
        setActiveRoute({
          net,
          startLayer,
          runs: [],
          layer: st.activeLayer,
          points: [{ x, y }],
          vertFirst: false,
        });
      } else {
        const last = activeRoute.points[activeRoute.points.length - 1];
        const seg = manhattanPts(last, { x, y }, activeRoute.vertFirst);
        const nextPts = [...activeRoute.points, ...seg.slice(1)];
        setActiveRoute({ ...activeRoute, points: nextPts });
      }
      return;
    }

    // Polygon and path tools: each click adds a corner
    if (tool === "polygon" || tool === "path") {
      layoutActions.addDraftPoint({ x, y });
      return;
    }

    // Via tool: one click places a stack
    if (tool === "via") {
      layoutActions.placeVia({ x, y });
      return;
    }

    // Stretch tool: grab the edge of a selected shape (or of the shape under the cursor)
    if (tool === "stretch" && layout) {
      const reach = 8 / view.scale;
      const pick = (ids: string[]) => {
        for (const s of layout.shapes) {
          if (!ids.includes(s.id) || !visible[s.layer]) continue;
          const edge = nearestEdge(s, w, reach);
          if (edge) return { s, edge };
        }
        return null;
      };
      const hitId = hitShape(w.x, w.y);
      const found = pick(st.selected) ?? (hitId ? pick([hitId]) : null);
      if (found) {
        const ids = st.selected.includes(found.s.id) ? st.selected : [found.s.id];
        if (ids !== st.selected) layoutActions.select(ids, null);
        setDrag({ kind: "stretch", ids, edge: found.edge, x0: x, y0: y, d: 0 });
      } else if (hitId) layoutActions.select([hitId], null);
      else layoutActions.select([], null);
      return;
    }

    // Ruler tool
    if (tool === "ruler") {
      setDrag({ kind: "ruler", a: { x, y }, b: { x, y } });
      return;
    }

    // Rect tool
    if (tool === "rect") {
      setDrag({ kind: "rect", x, y, cx: x, cy: y });
      return;
    }

    // Move tool: grab device instance and drag
    if (tool === "move") {
      const dev = hitDevice(w.x, w.y);
      if (dev) {
        layoutActions.select([], dev.id);
        setDrag({ kind: "move", instId: dev.id, x0: x, y0: y, dx: 0, dy: 0, moved: false });
      } else {
        setDrag({ kind: "pan", sx, sy, ov: view });
      }
      return;
    }

    // Select tool
    const shapeId = hitShape(w.x, w.y);
    const dev = hitDevice(w.x, w.y);
    if (!shapeId && !dev) {
      if (!e.shiftKey) {
        layoutActions.select([], null);
        clearHighlight();
      }
      // Dragging on empty space selects everything inside the box (middle or right button pans).
      setDrag({ kind: "area", a: { x: w.x, y: w.y }, b: { x: w.x, y: w.y }, add: e.shiftKey, sx, sy, moved: false });
      return;
    }

    // Alt+click or Shift+click on a net plots v(net) in Waveforms!
    if ((e.altKey || e.shiftKey) && shapeId && layout) {
      const shape = layout.shapes.find((s) => s.id === shapeId);
      const rawNet = netOfShape.get(shapeId) ?? shape?.net;
      if (rawNet && rawNet !== "0" && !/^net\d+$/.test(rawNet)) {
        highlightNet(rawNet);
        requestPlotSignal(`v(${rawNet})`);
        actions.toast(`Probing v(${rawNet}) in Waveforms`);
        return;
      }
    }

    if (shapeId) {
      layoutActions.select(e.shiftKey ? [...new Set([...st.selected, shapeId])] : [shapeId], dev?.id ?? undefined);
      const shape = layout?.shapes.find((s) => s.id === shapeId);
      const rawNet = netOfShape.get(shapeId) ?? shape?.net ?? null;
      const net = rawNet && !/^net\d+$/.test(rawNet) ? rawNet : shape?.net ?? null;
      if (net && (dev?.id || shape?.device)) highlightNetAndDevice(net, dev?.id ?? shape?.device ?? null);
      else if (dev?.id || shape?.device) highlightDevice(dev?.id ?? shape?.device ?? null);
      else if (net) highlightNet(net);
    } else if (dev) {
      layoutActions.select([], dev.id);
      highlightDevice(dev.id);
    }

    // Allow dragging an instance directly from Select mode as well
    if (dev) {
      setDrag({ kind: "move", instId: dev.id, x0: x, y0: y, dx: 0, dy: 0, moved: false });
    }
  };

  const onMove = (e: React.MouseEvent) => {
    if (!view) return;
    const { sx, sy } = point(e);
    const w = toWorld(view, sx, sy);
    setCursor({ x: w.x, y: w.y });
    if (drag?.kind === "pan") {
      setView({ ...drag.ov, ox: drag.ov.ox + (sx - drag.sx), oy: drag.ov.oy + (sy - drag.sy) });
      return;
    }
    if (drag?.kind === "move") {
      const dx = snapW(w.x) - drag.x0;
      const dy = snapW(w.y) - drag.y0;
      setDrag({ ...drag, dx, dy, moved: drag.moved || dx !== 0 || dy !== 0 });
      return;
    }
    if (drag?.kind === "rect") {
      setDrag({ ...drag, cx: snapW(w.x), cy: snapW(w.y) });
      return;
    }
    if (drag?.kind === "ruler") {
      setDrag({ ...drag, b: { x: snapW(w.x), y: snapW(w.y) } });
      return;
    }
    if (drag?.kind === "area") {
      setDrag({ ...drag, b: { x: w.x, y: w.y }, moved: drag.moved || Math.hypot(sx - drag.sx, sy - drag.sy) > 4 });
      return;
    }
    if (drag?.kind === "stretch") {
      setDrag({ ...drag, d: drag.edge === "left" || drag.edge === "right" ? snapW(w.x) - drag.x0 : snapW(w.y) - drag.y0 });
      return;
    }
    const v = hitViolation(w.x, w.y);
    if (v) {
      setHover({ sx, sy, text: `${v.message}\n${v.fix}` });
      layoutActions.hoverViolation(v.id);
    } else {
      if (hover) setHover(null);
      layoutActions.hoverViolation(null);
    }
  };

  const onUp = () => {
    if (!drag) return;
    if (drag.kind === "rect") layoutActions.addRect({ x1: drag.x, y1: drag.y, x2: drag.cx, y2: drag.cy });
    else if (drag.kind === "move" && drag.moved) layoutActions.moveInstance(drag.instId, drag.dx, drag.dy);
    else if (drag.kind === "ruler") layoutActions.addRuler(drag.a, drag.b);
    else if (drag.kind === "area" && drag.moved) layoutActions.selectArea({ x1: Math.min(drag.a.x, drag.b.x), y1: Math.min(drag.a.y, drag.b.y), x2: Math.max(drag.a.x, drag.b.x), y2: Math.max(drag.a.y, drag.b.y) }, drag.add);
    else if (drag.kind === "stretch" && drag.d) layoutActions.stretch(drag.ids, drag.edge, drag.d);
    setDrag(null);
  };

  const onDoubleClick = () => {
    if (tool === "route" && activeRoute) {
      commitActiveRoute(activeRoute);
    }
    if (tool === "polygon" || tool === "path") layoutActions.finishDraft();
  };

  const onWheel = (e: React.WheelEvent) => {
    if (!view) return;
    const { sx, sy } = point(e);
    const f = Math.exp(-e.deltaY * 0.0015);
    const w = toWorld(view, sx, sy);
    const scale = Math.min(50, Math.max(1e-5, view.scale * f));
    setView({ scale, ox: sx - w.x * scale, oy: sy + w.y * scale });
  };

  const cursorCss =
    drag?.kind === "pan"
      ? "grabbing"
      : drag?.kind === "stretch"
        ? drag.edge === "left" || drag.edge === "right" ? "ew-resize" : "ns-resize"
      : drag?.kind === "move"
        ? "move"
        : tool === "move"
          ? "grab"
          : tool === "select"
            ? "default"
            : "crosshair";

  return (
    <div className="si-canvas" ref={wrap} onContextMenu={(e) => e.preventDefault()}>
      <canvas
        ref={canvas}
        style={{ width: size.w, height: size.h, cursor: cursorCss }}
        onMouseDown={onDown}
        onMouseMove={onMove}
        onMouseUp={onUp}
        onDoubleClick={onDoubleClick}
        onMouseLeave={() => {
          setHover(null);
          setCursor(null);
        }}
        onWheel={onWheel}
        data-layout="canvas"
      />
      {!layout && <div className="si-empty">No layout yet.</div>}
      {hover && <div className="si-tip" style={{ left: hover.sx + 14, top: hover.sy + 14 }}>{hover.text}</div>}
      {!readOnly && tool === "route" && (
        <div className="si-route-hint">
          {activeRoute
            ? `Routing ${activeRoute.net || "net"} on ${activeRoute.layer} · Space flips elbow · 1/2/3 switches metal + via · Enter / dbl-click finishes · Esc cancels`
            : `Route (${st.activeLayer}): click to start · 1/2/3 switches MET1/MET2/MET3`}
        </div>
      )}
      {!readOnly && TOOL_HINT[tool] && <div className="si-route-hint" data-layout="tool-hint">{TOOL_HINT[tool]!(st.activeLayer, st.draw)}</div>}
      {cursor && layout && <div className="si-coords">{fmtUm(cursor.x)}, {fmtUm(cursor.y)}</div>}
    </div>
  );
}

// ---------- panels ----------

/** The PDK of the open project (stable while the project and PDK list do not change). */
function usePdk(): Pdk | null {
  return useApp((s) => derived(s)?.env.pdk ?? null);
}

type SignoffMap = ReturnType<typeof useLayout.getState>["signoff"];

/** Foundry-deck findings that belong to exactly this layout (not an older edit of it). */
function freshFindings(signoff: SignoffMap, layout: LayoutCell | null): SignoffFinding[] {
  if (!layout) return [];
  return Object.values(signoff).flatMap((r) => (r && r.layout === layout ? r.report.findings : []));
}

/** One line per sign-off check: its state, what to do next, and the tool's own output. */
function SignoffChecks({ layout, checks }: { layout: LayoutCell; checks: SignoffCheckInfo[] }) {
  const signoff = useLayout((s) => s.signoff);
  const busy = useLayout((s) => s.signoffBusy);
  const cellId = useApp((s) => s.cellId);
  return (
    <div className="si-signoff" data-layout="signoff">
      {checks.map((c) => {
        const r = signoff[c.check]?.cellId === cellId ? signoff[c.check] : undefined;
        const running = busy.includes(c.check);
        const stale = !!r && r.layout !== layout;
        const rep = r?.report;
        const state = running ? "Running…" : !rep ? "Not run" : stale ? "Out of date" : rep.status === "ran" ? (rep.clean ? "Clean" : `${rep.findings.length} ${c.kind === "lvs" ? "difference" : "violation"}${rep.findings.length === 1 ? "" : "s"}`) : rep.status === "missing" ? "Not installed" : "Stopped";
        const tone = running || !rep || stale ? "" : rep.status === "ran" && rep.clean ? "good" : "bad";
        return (
          <div key={c.check} className="si-signoff-row" data-check={c.check}>
            <div className="si-signoff-head">
              <span className="si-signoff-title">{c.title}</span>
              <span className={`si-badge ${tone}`}>{state}</span>
              <span className="spacer" />
              <button className="ghost small" disabled={running} onClick={() => void layoutActions.runSignoff(c.check)}>{rep ? "Run again" : "Run"}</button>
            </div>
            {!rep && !running && <div className="muted small">Runs the foundry's own {c.kind === "lvs" ? "extraction and comparison" : "rule deck"} with {c.tools.map((t) => SIGNOFF_TOOL_INFO[t].label).join(" and ")} on this computer.</div>}
            {stale && !running && <div className="muted small">The layout changed after this ran. Run it again to see the current result.</div>}
            {rep?.fix && !stale && <div className="small si-signoff-fix">{rep.fix}</div>}
            {rep && rep.log && (rep.status !== "ran" || !rep.clean) && <details className="si-details"><summary>Tool output</summary><pre className="si-pre">{rep.log.slice(-20000)}</pre></details>}
          </div>
        );
      })}
    </div>
  );
}

function LayerPalette() {
  const visible = useLayout((s) => s.visible);
  const active = useLayout((s) => s.activeLayer);
  const pdk = usePdk();
  // With a PDK layer map: the PDK's own layer name and mask numbers; a layer it has no mask for says so.
  const tip = (name: LayerName, label: string) => {
    if (!pdk?.layout) return `Draw on ${label} (generic GDS ${LAYER[name].gds.layer}/${LAYER[name].gds.datatype}; this PDK package has no layer map)`;
    const m = maskLayer(pdk, name);
    return m ? `Draw on ${label}: ${m.name}, GDS ${m.gds[0]}/${m.gds[1]}` : `${label} has no mask of its own in this PDK; it is not written to the GDS file`;
  };
  return (
    <div className="si-section">
      <div className="si-head">
        <span>Layers</span>
        <span className="spacer" />
        <button className="link small" onClick={() => layoutActions.setAllLayersVisible(true)}>All</button>
        <button className="link small" onClick={() => layoutActions.setAllLayersVisible(false)}>None</button>
      </div>
      <div className="si-layers" role="list">
        {LAYERS.map((l) => (
          <div key={l.name} className={`si-layer${active === l.name ? " on" : ""}${visible[l.name] ? "" : " hidden"}`} role="listitem">
            <button className="si-layer-pick" onClick={() => layoutActions.setActiveLayer(l.name)} title={tip(l.name, l.label)}>
              <i style={{ background: l.color }} />
              <span>{pdk ? layerTitle(pdk, l.name) : l.label}</span>
            </button>
            <button className="si-eye" aria-pressed={visible[l.name]} title={visible[l.name] ? `Hide ${l.label}` : `Show ${l.label}`} onClick={() => layoutActions.setLayerVisible(l.name, !visible[l.name])}>
              <Icon name={visible[l.name] ? "eye" : "eyeOff"} size={14} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

function DrcPanel({ layout }: { layout: LayoutCell }) {
  const drc = useLayout((s) => s.drc);
  const live = useLayout((s) => s.liveDrc);
  const hover = useLayout((s) => s.hoverViolation);
  const signoff = useLayout((s) => s.signoff);
  const busy = useLayout((s) => s.signoffBusy);
  const pdk = usePdk();
  const checks = useMemo(() => (pdk ? signoffChecks(pdk).filter((c) => c.kind === "drc") : []), [pdk]);
  const foundry = useMemo(() => freshFindings(signoff, layout).filter((v) => v.check !== "lvs-netgen"), [signoff, layout]);
  const coverage = useMemo(() => (pdk ? signoffCoverageNote(pdk, layout) : null), [pdk, layout]);
  // One list: the built-in engine's violations and the foundry decks', grouped by rule and source.
  const groups = useMemo(() => {
    const m = new Map<string, { id: string; message: string; fix: string; bbox?: Box }[]>();
    const add = (k: string, row: { id: string; message: string; fix: string; bbox?: Box }) => m.set(k, [...(m.get(k) ?? []), row]);
    for (const v of drc) add(`${v.rule} · ${pdk ? layerTitle(pdk, v.layer) : LAYER[v.layer].label} · built-in`, v);
    for (const v of foundry) add(`${v.rule} · ${SIGNOFF_TOOL_INFO[v.tool].label}`, v);
    return [...m.entries()];
  }, [drc, foundry, pdk]);
  const total = drc.length + foundry.length;
  const fromPackage = layout.rules.source === "pdk";
  return (
    <div className="si-panel" data-layout="drc">
      <div className="si-bar">
        <span className={`si-badge ${total ? "bad" : "good"}`}>{total ? `${total} violation${total > 1 ? "s" : ""}` : "DRC clean"}</span>
        <span className="spacer" />
        <label className="si-check inline"><input type="checkbox" checked={live} onChange={(e) => layoutActions.setLiveDrc(e.target.checked)} /> Live</label>
        <button className="ghost small" onClick={() => layoutActions.runDrcNow()}>Run DRC</button>
        {checks.length > 0 && <button className="primary small" data-layout="run-signoff-drc" disabled={busy.length > 0} onClick={() => void layoutActions.runSignoff("drc")}>{busy.length ? "Running…" : "Run foundry DRC"}</button>}
      </div>
      <p className="muted small">
        {fromPackage
          ? `Built-in check: the ${pdk?.manifest.name ?? "PDK"} package's width, spacing, enclosure and area rules, on a ${layout.rules.grid ?? 5} nm grid. It runs as you edit; the foundry decks below are the sign-off.`
          : `Built-in check with scalable rules (λ = ${layout.lambda} nm), because this PDK package has no layout section. Good for a first look, not for a foundry.`}
      </p>
      {coverage && <p className="small si-signoff-fix">{coverage}</p>}
      {checks.length > 0 && <SignoffChecks layout={layout} checks={checks} />}
      {!total && <p className="si-ok">Every shape meets the built-in width, spacing, enclosure and area rules{checks.some((c) => signoff[c.check]?.layout === layout && signoff[c.check]?.report.clean) ? ", and the foundry decks that ran found nothing" : ""}.</p>}
      {groups.map(([rule, list]) => (
        <div key={rule} className="si-group">
          <div className="si-group-head">{rule} <span className="muted">({list.length})</span></div>
          {list.slice(0, 200).map((v) => (
            <button key={v.id} className={`si-row${hover === v.id ? " hot" : ""}`} onMouseEnter={() => layoutActions.hoverViolation(v.id)} onMouseLeave={() => layoutActions.hoverViolation(null)} onClick={() => v.bbox && layoutActions.zoomTo(v.bbox)}>
              <span>{v.message}</span>
              <span className="muted small">{v.fix}</span>
            </button>
          ))}
          {list.length > 200 && <div className="muted small">Showing the first 200 of {list.length}. Fix these and run the check again to see the rest.</div>}
        </div>
      ))}
    </div>
  );
}

/** Sign-off LVS (Magic extraction compared by Netgen), under the built-in LVS result. */
function SignoffLvs({ layout }: { layout: LayoutCell }) {
  const signoff = useLayout((s) => s.signoff);
  const pdk = usePdk();
  const checks = useMemo(() => (pdk ? signoffChecks(pdk).filter((c) => c.kind === "lvs") : []), [pdk]);
  if (!checks.length) return pdk?.layout ? <p className="muted small">The {pdk.manifest.name} package has no sign-off LVS deck; the built-in LVS above is the only comparison.</p> : null;
  const findings = freshFindings(signoff, layout).filter((v) => v.check === "lvs-netgen");
  return (
    <div className="si-panel" data-layout="signoff-lvs">
      <div className="si-group-head">Sign-off LVS</div>
      <SignoffChecks layout={layout} checks={checks} />
      {findings.map((v) => (
        <div key={v.id} className="si-row">
          <span>{v.message}</span>
          <span className="muted small">{v.fix}</span>
        </div>
      ))}
    </div>
  );
}

function LvsPanel() {
  const lvs = useLayout((s) => s.lvs);
  const layout = useLayout(currentLayout);
  if (!lvs)
    return (
      <div className="si-panel" data-layout="lvs">
        <p className="muted">Compare the layout with the schematic: every device (type, W, L, fingers) and the net on every terminal.</p>
        <button className="primary small" onClick={() => layoutActions.runLvsNow()}>Run LVS</button>
      </div>
    );
  const status = (sch: string) => {
    if (lvs.paramMismatches.some((p) => p.schematic === sch)) return "param";
    if (lvs.netMismatches.some((n) => n.device === sch)) return "net";
    return "ok";
  };
  const devBox = (id: string) => lvs.extraction.devices.find((d) => d.id === id)?.bbox ?? layout?.devices.find((d) => d.id === id)?.bbox;
  return (
    <div className="si-panel" data-layout="lvs">
      <div className="si-bar">
        <span className={`si-badge ${lvsVerdictText(lvs).tone}`} data-lvs-verdict={lvs.verdict}>{lvsVerdictText(lvs).badge}</span>
        <span className="spacer" />
        <button className="ghost small" onClick={() => layoutActions.runLvsNow()}>Run again</button>
      </div>
      <p className="small">{lvs.summary}</p>
      <div className="si-cols">
        <div><b>{lvs.counts.schematicDevices}</b> <span className="muted">schematic devices</span></div>
        <div><b>{lvs.counts.layoutDevices}</b> <span className="muted">layout devices</span></div>
        <div><b>{lvs.counts.schematicNets}</b> <span className="muted">schematic nets</span></div>
        <div><b>{lvs.counts.layoutNets}</b> <span className="muted">layout nets</span></div>
      </div>
      <table className="si-table">
        <thead><tr><th>Schematic</th><th>Layout</th><th>Type</th><th>Status</th></tr></thead>
        <tbody>
          {lvs.matchedDevices.map((m) => {
            const s = status(m.schematic);
            return (
              <tr key={m.schematic} className={s === "ok" ? "" : "warn"} onClick={() => { layoutActions.probe(null, m.schematic); const b = devBox(m.layout); if (b) layoutActions.zoomTo(b); }}>
                <td>{m.schematic}</td><td>{m.layout}</td><td>{m.kind}</td>
                <td>{s === "ok" ? <span className="si-good">match</span> : s === "param" ? <span className="si-warn">size differs</span> : <span className="si-bad">wiring differs</span>}</td>
              </tr>
            );
          })}
          {lvs.missingInLayout.map((d) => <tr key={`m${d.id}`} className="bad" onClick={() => layoutActions.probe(null, d.id)}><td>{d.id}</td><td>—</td><td>{d.kind}</td><td><span className="si-bad">missing in layout</span></td></tr>)}
          {lvs.extraInLayout.map((d) => <tr key={`e${d.id}`} className="bad" onClick={() => { const b = devBox(d.id); if (b) layoutActions.zoomTo(b); }}><td>—</td><td>{d.id}</td><td>{d.kind}</td><td><span className="si-bad">extra in layout</span></td></tr>)}
          {lvs.unlaid.chip.map((p) => <tr key={`u${p.id}`} className="warn" data-lvs-unlaid={p.id}><td>{p.id}</td><td>—</td><td>{p.what}</td><td><span className="si-warn">no layout</span></td></tr>)}
        </tbody>
      </table>
      {lvs.unlaid.chip.length > 0 && (
        <div className="si-group" data-layout="lvs-unlaid">
          <div className="si-group-head">Inside the cell, with no layout</div>
          {lvs.unlaid.chip.map((p) => <div key={p.id} className="si-line"><b>{p.id}</b> ({p.what}): {p.fix}</div>)}
        </div>
      )}
      {lvs.unlaid.testbench.length > 0 && <p className="muted small">Testbench, not on the chip: {lvs.unlaid.testbench.map((p) => p.id).join(", ")}.</p>}
      {lvs.paramMismatches.length > 0 && (
        <div className="si-group">
          <div className="si-group-head">Parameter mismatches</div>
          {lvs.paramMismatches.map((p, i) => <div key={i} className="si-line">{p.schematic}.{p.param}: schematic {p.schematicValue}, layout {p.layoutValue}</div>)}
        </div>
      )}
      {lvs.netMismatches.length > 0 && (
        <div className="si-group">
          <div className="si-group-head">Nets</div>
          {lvs.netMismatches.map((n, i) => <button key={i} className="si-row" onClick={() => layoutActions.probe(n.nets[0] ?? null, n.device ?? null)}><span className={n.kind === "short" ? "si-bad" : "si-warn"}>{n.kind}</span> {n.message}</button>)}
        </div>
      )}
    </div>
  );
}

function PexPanel() {
  const pex = useLayout((s) => s.pex);
  const imported = useLayout((s) => s.pexImported);
  const cmp = useLayout((s) => s.prePost);
  const pre = useLayout((s) => s.preMetrics);
  const post = useLayout((s) => s.postMetrics);
  const nets = useMemo(() => (pex ? [...pex.nets].sort((a, b) => b.c - a.c) : []), [pex]);
  return (
    <div className="si-panel" data-layout="pex">
      <div className="si-bar">
        <button className="primary small" data-layout="extract" onClick={() => layoutActions.extractPexToCellView()}>Extract to “extracted” view</button>
        <button className="ghost small" onClick={() => void layoutActions.importPexSpice()}>Import PEX SPICE…</button>
      </div>
      <p className="muted small">Wire R from sheet resistance and cuts, C from area, fringe and coupling, plus extra junction area. Switch a block instance to the “Extracted (PEX)” view to simulate post-layout.</p>
      {pex && (
        <>
          <div className="si-cols">
            <div><b>{pex.stats.resistors}</b> <span className="muted">R · {formatParasitic(pex.stats.totalR, "Ω")}</span></div>
            <div><b>{pex.stats.capacitors}</b> <span className="muted">C · {formatParasitic(pex.stats.totalC, "F")}</span></div>
            <div><b>{pex.stats.couplingCaps}</b> <span className="muted">coupling · {formatParasitic(pex.stats.totalCouplingC, "F")}</span></div>
          </div>
          <table className="si-table">
            <thead><tr><th>Net</th><th className="num">R</th><th className="num">C to ground</th><th className="num">Pins</th></tr></thead>
            <tbody>
              {nets.map((n) => (
                <tr key={n.net} onClick={() => layoutActions.probe(n.net, null)}><td>{n.net}</td><td className="num">{formatParasitic(n.r, "Ω")}</td><td className="num">{formatParasitic(n.c, "F")}</td><td className="num">{n.terminals}</td></tr>
              ))}
            </tbody>
          </table>
          {pex.coupling.length > 0 && (
            <div className="si-group">
              <div className="si-group-head">Coupled nets</div>
              {[...pex.coupling].sort((a, b) => b.c - a.c).slice(0, 20).map((c, i) => <div key={i} className="si-line">{c.a} ↔ {c.b}: {formatParasitic(c.c, "F")}</div>)}
            </div>
          )}
          <details className="si-details"><summary>Post-layout netlist</summary><pre className="si-pre">{pex.spice}</pre></details>
        </>
      )}
      {imported && (
        <div className="si-group">
          <div className="si-group-head">Imported: {imported.name}</div>
          <div className="si-line">{imported.stats.resistors} resistors, {formatParasitic(imported.stats.totalR, "Ω")} total</div>
          <div className="si-line">{imported.stats.capacitors} capacitors, {formatParasitic(imported.stats.totalC, "F")} total ({imported.stats.couplingCaps} coupling)</div>
          <div className="si-line">{imported.stats.devices} devices; {imported.stats.coupledNets.length} coupled net pairs</div>
        </div>
      )}
      <div className="si-group">
        <div className="si-group-head">Pre- vs post-layout</div>
        <p className="muted small">Run the specs on the schematic view and capture them, then switch the block to the extracted view, run again and capture.</p>
        <div className="si-bar">
          <button className="ghost small" onClick={() => layoutActions.captureMetrics("pre")}>Capture pre-layout {pre ? `(${Object.keys(pre).length})` : ""}</button>
          <button className="ghost small" onClick={() => layoutActions.captureMetrics("post")}>Capture post-layout {post ? `(${Object.keys(post).length})` : ""}</button>
          {(pre || post) && <button className="link small" onClick={() => layoutActions.setMetrics(null, null)}>Clear</button>}
        </div>
        {cmp && (
          <>
            <p className="small">{cmp.summary}</p>
            <table className="si-table">
              <thead><tr><th>Measurement</th><th className="num">Pre</th><th className="num">Post</th><th className="num">Δ</th><th className="num">%</th></tr></thead>
              <tbody>
                {cmp.rows.map((r) => (
                  <tr key={r.name} className={r.worse ? "warn" : ""}><td>{r.name}</td><td className="num">{r.pre.toPrecision(4)}</td><td className="num">{r.post.toPrecision(4)}</td><td className="num">{r.delta.toPrecision(3)}</td><td className="num">{Number.isFinite(r.pct) ? `${r.pct >= 0 ? "+" : ""}${r.pct.toFixed(1)}` : "—"}</td></tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </div>
  );
}

function ExportPanel({ layout, onBack }: { layout: LayoutCell; onBack?: () => void }) {
  const pdk = usePdk();
  const signoff = useLayout((s) => s.signoff);
  const busy = useLayout((s) => s.signoffBusy);
  const checks = useMemo(() => (pdk ? signoffChecks(pdk) : []), [pdk]);
  const coverage = useMemo(() => (pdk ? signoffCoverageNote(pdk, layout) : null), [pdk, layout]);
  // What is written: each layout layer's mask in this PDK (by role: ties can have their own layer).
  const rows = useMemo(() => {
    const m = new Map<string, { layer: LayerName; name: string; gds: string; n: number; written: boolean }>();
    for (const s of layout.shapes) {
      const mask = pdk?.layout ? maskLayer(pdk, s.layer, s.role) : null;
      const row = pdk?.layout
        ? mask
          ? { name: mask.name, gds: `${mask.gds[0]}/${mask.gds[1]}`, written: true }
          : { name: "not a mask in this PDK", gds: "—", written: false }
        : { name: "generic", gds: `${LAYER[s.layer].gds.layer}/${LAYER[s.layer].gds.datatype}`, written: true };
      const k = `${s.layer}|${row.name}`;
      const cur = m.get(k);
      if (cur) cur.n++;
      else m.set(k, { layer: s.layer, ...row, n: 1 });
    }
    return [...m.values()];
  }, [layout, pdk]);
  const derivedLayers = pdk?.layout?.derived ?? [];
  const passed = checks.filter((c) => signoff[c.check]?.layout === layout && signoff[c.check]?.report.clean).length;
  const w = (layout.bbox.x2 - layout.bbox.x1) / 1000, h = (layout.bbox.y2 - layout.bbox.y1) / 1000;
  return (
    <div className="si-panel" data-layout="export">
      <button className="primary small" data-layout="export-gds" onClick={() => void layoutActions.downloadGds()}>Export GDSII (.gds)</button>
      <p className="small">{layout.name}: {w.toFixed(2)} × {h.toFixed(2)} µm, {layout.shapes.length} shapes, {layout.labels.length} labels, {layout.pins.length} pins. 1 nm database unit.</p>
      <table className="si-table" data-layout="layer-map">
        <thead><tr><th>Layer</th><th>Mask layer</th><th className="num">GDS</th><th className="num">Shapes</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.layer}|${r.name}`} className={r.written ? "" : "warn"}><td><i className="si-swatch" style={{ background: LAYER[r.layer].color }} /> {LAYER[r.layer].label}</td><td>{r.name}</td><td className="num">{r.gds}</td><td className="num">{r.n}</td></tr>
          ))}
          {derivedLayers.map((d) => <tr key={d.name}><td className="muted">derived</td><td>{d.name}</td><td className="num">{d.gds[0]}/{d.gds[1]}</td><td className="num">—</td></tr>)}
        </tbody>
      </table>
      <p className="muted small">
        {pdk?.layout
          ? `Written with the ${pdk.manifest.name} package's layer map: real mask layers and datatypes, pin and label purposes, and the layers the foundry derives (for example around poly contacts).`
          : `This PDK package has no layer map, so generic layer numbers are written. Add a "layout" section to its pdk.json before sending this file anywhere.`}
      </p>
      {coverage && <p className="small si-signoff-fix">{coverage}</p>}
      {checks.length > 0 && (
        <div className="si-group" data-layout="signoff-summary">
          <div className="si-group-head">Sign-off <span className="muted">({passed} of {checks.length} clean on this layout)</span></div>
          <div className="si-bar">
            <button className="ghost small" disabled={busy.length > 0} onClick={() => void layoutActions.runSignoff("all")}>{busy.length ? "Running…" : "Run every sign-off check"}</button>
          </div>
          <SignoffChecks layout={layout} checks={checks} />
        </div>
      )}
      {onBack && <button className="ghost small" onClick={onBack}>Back to schematic</button>}
    </div>
  );
}

const TOOLS: [LayoutTool, string, string][] = [
  ["select", "Select", "Select shapes/instances to cross-probe (V); Shift/Alt+click net to plot"],
  ["move", "Move", "Drag instances on grid with live ratsnest (M)"],
  ["route", "Route", "Click-to-route Manhattan metal with auto-vias (R)"],
  ["ruler", "Ruler", "Measure Δx, Δy and distance in µm (K)"],
  ["rect", "Rect", "Draw a rectangle on the active layer (B)"],
  ["path", "Path", "Draw a path on the active layer (P)"],
  ["via", "Via", "Place a via stack (O)"],
  ["stretch", "Stretch", "Stretch an edge of the selected shapes (S)"],
];

/** Rows, columns and pitch for arraying the selected shapes. */
function ArrayDialog() {
  const d = useLayout((s) => s.draw);
  const [rows, setRows] = useState(String(d.rows));
  const [cols, setCols] = useState(String(d.cols));
  const [px, setPx] = useState(String(d.pitchX / 1000));
  const [py, setPy] = useState(String(d.pitchY / 1000));
  const apply = () => layoutActions.arraySelection(Number(rows), Number(cols), Math.round(Number(px) * 1000), Math.round(Number(py) * 1000));
  return (
    <div className="si-dialog" data-layout="array-dialog" onKeyDown={(e) => e.key === "Enter" && apply()}>
      <div className="si-group-head">Array the selected shapes</div>
      <p className="muted small">Copies the selected wires, vias and rectangles; the original stays at the bottom left. The pitch starts at the selection's size plus the minimum spacing.</p>
      <div className="si-form">
        <label>Rows <input type="number" min={1} step={1} value={rows} onChange={(e) => setRows(e.target.value)} data-field="rows" /></label>
        <label>Columns <input type="number" min={1} step={1} value={cols} onChange={(e) => setCols(e.target.value)} data-field="cols" /></label>
        <label>Pitch X (µm) <input type="number" step={0.005} value={px} onChange={(e) => setPx(e.target.value)} data-field="pitch-x" /></label>
        <label>Pitch Y (µm) <input type="number" step={0.005} value={py} onChange={(e) => setPy(e.target.value)} data-field="pitch-y" /></label>
      </div>
      <div className="si-bar">
        <button className="primary small" data-layout="array-apply" onClick={apply}>Array</button>
        <button className="ghost small" onClick={() => layoutActions.setDraw({ arrayOpen: false })}>Cancel</button>
      </div>
    </div>
  );
}

const QUICK_LAYERS: [LayerName, string, string][] = [
  ["MET1", "M1", "Metal 1 (1)"],
  ["MET2", "M2", "Metal 2 (2)"],
  ["MET3", "M3", "Metal 3 (3)"],
];

const DRAWERS: [LayoutDrawer, string][] = [["drc", "DRC"], ["lvs", "LVS"], ["pex", "PEX"], ["export", "Export"]];

/** The layout workspace screen (supports full-screen and compact Split View). */
export function LayoutWorkspace({ onBack, compact }: { onBack?: () => void; compact?: boolean }) {
  const cellId = useApp((s) => s.cellId);
  const cellName = useApp((s) => s.project?.cells.find((c) => c.id === s.cellId)?.name ?? "");
  const layout = useLayout((s) => s.layouts[cellId] ?? null);
  const tool = useLayout((s) => s.tool);
  const activeLayer = useLayout((s) => s.activeLayer);
  const selectedInst = useLayout((s) => s.selectedInstance);
  const drawer = useLayout((s) => s.drawer);
  const drawerOpen = useLayout((s) => s.drawerOpen);
  const showRatsnest = useLayout((s) => s.showRatsnest);
  const rulers = useLayout((s) => s.rulers);
  const drcCount = useLayout((s) => s.drc.length);
  const lvs = useLayout((s) => s.lvs);
  const hiNet = useLayout((s) => s.highlightedNet);
  const hiDev = useLayout((s) => s.highlightedDevice);
  const undoOk = useLayout(canUndo);
  const redoOk = useLayout(canRedo);
  const error = useLayout((s) => s.error);
  const arrayOpen = useLayout((s) => s.draw.arrayOpen);
  const selection = useApp((s) => s.selection);
  const cp = useCrossProbe();

  const [activeRoute, setActiveRoute] = useState<ActiveRoute | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const ratsnestCount = useMemo(() => (layout ? layoutExtraction(layout).ratsnest.length : 0), [layout]);

  // Changing metal (keys 1–3 or the ribbon) carries a route in progress onto the new layer with a via.
  const switchRouteLayer = (nextLayer: LayerName) => layoutActions.setActiveLayer(nextLayer);
  useEffect(() => {
    setActiveRoute((cur) => {
      if (!cur || cur.layer === activeLayer) return cur;
      const lastPt = cur.points[cur.points.length - 1];
      const nextRuns = cur.points.length >= 2
        ? [...cur.runs, { layer: cur.layer, points: cur.points, startLayer: cur.runs.length === 0 ? cur.startLayer : cur.runs[cur.runs.length - 1].layer }]
        : cur.runs;
      return { ...cur, runs: nextRuns, layer: activeLayer, points: [lastPt] };
    });
  }, [activeLayer]);

  useEffect(() => layoutActions.syncFromSchematic(), [selection]);
  useEffect(() => {
    if (layout) layoutActions.runDrcNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cellId]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      // In split/compact mode only capture shortcuts when focus is inside the layout pane.
      if (compact && rootRef.current && !rootRef.current.contains(document.activeElement)) return;
      const low = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && low === "z") {
        e.preventDefault();
        if (e.shiftKey) layoutActions.redo();
        else layoutActions.undo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && low === "y") {
        e.preventDefault();
        layoutActions.redo();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (activeRoute) {
        if (e.code === "Space") {
          e.preventDefault();
          setActiveRoute((r) => (r ? { ...r, vertFirst: !r.vertFirst } : null));
          return;
        }
        if (e.key === "Enter") {
          e.preventDefault();
          const allRuns = [...activeRoute.runs, { layer: activeRoute.layer, points: activeRoute.points, startLayer: activeRoute.runs.length === 0 ? activeRoute.startLayer : activeRoute.runs[activeRoute.runs.length - 1].layer }];
          const segs: RouteSegmentOptions[] = allRuns
            .filter((r) => r.points.length >= 2 || (r.startLayer && r.startLayer !== r.layer))
            .map((r) => ({ net: activeRoute.net, layer: r.layer, points: r.points, ...(r.startLayer && r.startLayer !== r.layer ? { startLayer: r.startLayer } : {}) }));
          if (segs.length) layoutActions.commitRoute(segs);
          setActiveRoute(null);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setActiveRoute(null);
          return;
        }
      }

      // A polygon or path being drawn: Enter finishes, Backspace drops the last corner, Escape cancels.
      const draft = useLayout.getState().draft;
      if (draft.length) {
        if (e.key === "Enter") { e.preventDefault(); layoutActions.finishDraft(); return; }
        if (e.key === "Backspace") { e.preventDefault(); layoutActions.undoDraftPoint(); return; }
        if (e.key === "Escape") { e.preventDefault(); layoutActions.cancelDraft(); return; }
      }
      if (useLayout.getState().draw.arrayOpen && e.key === "Escape") { layoutActions.setDraw({ arrayOpen: false }); return; }

      if (e.key === "Delete" || e.key === "Backspace") layoutActions.deleteSelected();
      else if (e.key === "Escape") { layoutActions.setTool("select"); layoutActions.select([], null); clearHighlight(); }
      else if (low === "p" && e.shiftKey) layoutActions.setTool("polygon");
      else if (low === "p") layoutActions.setTool("path");
      else if (low === "b") layoutActions.setTool("rect");
      else if (low === "o") layoutActions.setTool("via");
      else if (low === "s") layoutActions.setTool("stretch");
      else if (low === "v") layoutActions.setTool("select");
      else if (low === "m") layoutActions.setTool("move");
      else if (low === "r") layoutActions.setTool("route");
      else if (low === "k") layoutActions.setTool("ruler");
      else if (e.key === "1") switchRouteLayer("MET1");
      else if (e.key === "2") switchRouteLayer("MET2");
      else if (e.key === "3") switchRouteLayer("MET3");
      else if (low === "t") layoutActions.rotateInstance();
      else if (low === "f") layoutActions.flipInstance(undefined, e.shiftKey ? "y" : "x");
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [activeRoute, compact]);

  const probeDevices = [...cp.highlightedDevices];
  const probeNets = [...cp.highlightedNets];
  const probeDevLabel = probeDevices[0] ?? hiDev;
  const probeNetLabel = probeNets[0] ?? hiNet;

  return (
    <div className={`silicon${compact ? " compact" : ""}`} ref={rootRef} tabIndex={0} data-layout="workspace">
      <div className="si-toolbar">
        <b className="si-title">Layout · {cellName}</b>
        {compact && (
          <>
        <div className="seg" role="group" aria-label="Layout tools">
          {TOOLS.map(([id, label, title]) => (
            <button key={id} className={tool === id ? "on" : ""} title={title} onClick={() => layoutActions.setTool(id)}>
              {label}
            </button>
          ))}
        </div>
        <div className="seg si-metal-seg" role="group" aria-label="Routing metal layer">
          {QUICK_LAYERS.map(([layer, label, title]) => (
            <button
              key={layer}
              className={activeLayer === layer ? "on" : ""}
              title={title}
              onClick={() => switchRouteLayer(layer)}
            >
              <i className="si-swatch-dot" style={{ background: LAYER[layer].color }} />
              {label}
            </button>
          ))}
        </div>
        <button className="ghost small" disabled={!selectedInst} onClick={() => layoutActions.rotateInstance()} title="Rotate selected instance 90° (T)">Rotate</button>
        <button className="ghost small" disabled={!selectedInst} onClick={() => layoutActions.flipInstance(undefined, "x")} title="Flip selected instance horizontally (F, Shift+F vertical)">Flip</button>
        <button className={`ghost small${showRatsnest ? " on" : ""}`} onClick={() => layoutActions.setShowRatsnest(!showRatsnest)} title="Show unrouted ratsnest flylines">
          Ratsnest{layout && ratsnestCount > 0 ? ` (${ratsnestCount})` : ""}
        </button>
        {rulers.length > 0 && (
          <button className="ghost small" onClick={() => layoutActions.clearRulers()} title="Clear all measurement rulers">
            Clear rulers ({rulers.length})
          </button>
        )}
        <button className="ghost small" onClick={() => layoutActions.zoomTo()} title="Zoom to fit">Fit</button>
        <button className="ghost small" disabled={!undoOk} onClick={() => layoutActions.undo()} title="Undo (Ctrl+Z)">Undo</button>
        <button className="ghost small" disabled={!redoOk} onClick={() => layoutActions.redo()} title="Redo (Ctrl+Shift+Z)">Redo</button>
          </>
        )}
        <span className="spacer" />
        {(probeNetLabel || probeDevLabel) && (
          <span className="si-probe">
            Probing {probeDevLabel ? <b>{probeDevLabel}</b> : null}
            {probeDevLabel && probeNetLabel ? " · " : ""}
            {probeNetLabel ? <>net <b>{probeNetLabel}</b></> : null}{" "}
            <button className="link small" onClick={() => { layoutActions.probe(null, null); clearHighlight(); }}>clear</button>
          </span>
        )}
        {compact ? (
          <button className="ghost small" disabled={!layout} onClick={() => { layoutActions.runDrcNow(); layoutActions.openDrawer("drc"); }}>
            DRC {layout ? (drcCount ? `(${drcCount})` : "✓") : ""}
          </button>
        ) : layout && (
          <span className="si-status">
            {drcCount ? `${drcCount} DRC ${drcCount === 1 ? "error" : "errors"}` : "DRC clean"}
            {lvs ? ` · ${lvsVerdictText(lvs).status}` : ""}
            {ratsnestCount > 0 ? ` · ${ratsnestCount} unrouted` : ""}
          </span>
        )}
        {compact && (
          <>
            <button className="ghost small" onClick={() => layoutActions.generateFromSchematic()} title="Regenerate layout from schematic">
              {layout ? "Regenerate" : "Generate"}
            </button>
            <button className="ghost small" onClick={() => toggleSplitLayout(false)} title="Close split layout view">×</button>
          </>
        )}
      </div>
      <div className="si-body">
        {!compact && (
          <aside className="si-left">
            <LayerPalette />
            {layout?.notes.length ? <div className="si-section"><div className="si-head"><span>Not laid out</span></div>{layout.notes.map((n, i) => <div key={i} className="muted small">{n}</div>)}</div> : null}
          </aside>
        )}
        <main className="si-main">
          {layout ? (
            <>
              <LayoutCanvas layout={layout} activeRoute={activeRoute} setActiveRoute={setActiveRoute} />
              {arrayOpen && <ArrayDialog />}
            </>
          ) : (
            <div className="si-empty-state">
              <p>No layout for <b>{cellName}</b> yet. Generate it from the schematic.</p>
              <button className="primary" data-layout="generate" onClick={() => layoutActions.generateFromSchematic()}>Generate layout</button>
              {error && <p className="si-bad small">{error}</p>}
            </div>
          )}
        </main>
        {!compact && layout && drawerOpen && (
          <aside className="si-right">
            <div className="seg si-tabs" role="tablist">
              {DRAWERS.map(([id, label]) => <button key={id} className={drawer === id ? "on" : ""} onClick={() => layoutActions.openDrawer(id)}>{label}</button>)}
              <button title="Hide panel" onClick={() => layoutActions.toggleDrawer()}>×</button>
            </div>
            {drawer === "drc" && <DrcPanel layout={layout} />}
            {drawer === "lvs" && <><LvsPanel /><SignoffLvs layout={layout} /></>}
            {drawer === "pex" && <PexPanel />}
            {drawer === "export" && <ExportPanel layout={layout} onBack={onBack} />}
          </aside>
        )}
        {!compact && layout && !drawerOpen && <button className="si-drawer-open ghost small" onClick={() => layoutActions.toggleDrawer()}>Checks</button>}
      </div>
    </div>
  );
}

export default LayoutWorkspace;

// Canvas drawing of a layout (LayoutCanvas.tsx): the grid, the shapes layer by layer with
// cross-probe highlights, device and placed-cell outlines, labels, ratsnest flylines, DRC and
// foundry-deck markers, and the previews of a route, ruler, area, stretch, polygon or rectangle
// being drawn. No React: the canvas calls `drawLayout` on every frame it needs.

import { LAYER, LAYERS, measureRuler, refBounds, type Box, type DrdHalo, type DrcViolation, type LayerDef, type LayerName, type LayoutCell, type MarkedNet } from "../../../core/layout.ts";
import { SpatialIndex } from "../../../core/layout-spatial.ts";
import type { SignoffFinding } from "../../../core/signoff.ts";
import { isDeviceHighlighted, isNetHighlighted, type CrossProbeState } from "../model/crossprobe.ts";
import type { layoutExtraction, LayoutPt, LayoutState, LayoutTool } from "../model/layout-store.ts";
import { fmtUmVal, manhattanPts, stippleFor, toScreen, toWorld, type ActiveRoute, type DragState, type SnapTarget, type View } from "./layout-view.ts";
import type { Stipple } from "./layout-webgl.ts";
import type { Overlay } from "./layout-overlay.ts";

/** The theme colours the layout is drawn in. */
export interface LayoutPalette {
  sheet: string;
  grid: string;
  select: string;
  accent: string;
  ink: string;
  panel: string;
  error: string;
}

/** Everything one frame of the layout canvas shows. */
export interface LayoutFrame {
  size: { w: number; h: number };
  palette: LayoutPalette;
  theme: "light" | "dark";
  layout: LayoutCell | null;
  view: View | null;
  readOnly: boolean | undefined;
  cp: CrossProbeState;
  highlightedNet: string | null;
  highlightedDevice: string | null;
  selected: string[];
  selectedInstance: string | null;
  selectedRef: string | null;
  /** Every placed sub-cell selected (a multiple selection); `selectedRef` alone when left out. */
  selectedRefs?: string[];
  drag: DragState | null;
  cursor: { x: number; y: number } | null;
  visible: Record<LayerName, boolean>;
  shapesByLayer: Map<LayerName, LayoutCell["shapes"]>;
  shapeIndexByLayer?: Map<LayerName, SpatialIndex<LayoutCell["shapes"][number]>>;
  netOfShape: Map<string, string>;
  ratsnest: ReturnType<typeof layoutExtraction>["ratsnest"];
  foundry: SignoffFinding[];
  drc: DrcViolation[];
  hoverViolation: string | null;
  activeRoute: ActiveRoute | null;
  rulers: LayoutState["rulers"];
  draft: LayoutPt[];
  tool: LayoutTool;
  activeLayer: LayerName;
  pathScale: number;
  snapW: (v: number) => number;
  /** IR-drop, EM or parasitic-impact heatmap painted over the shapes (layout-overlay.ts). */
  overlay?: Overlay | null;
  /** Edit in place: the parent's shapes around the placed cell being edited, by layer, drawn dimmed. */
  context?: Map<LayerName, LayoutCell["shapes"]> | null;
  /** Nets traced with Mark Net, each in its colour. */
  marked?: (MarkedNet & { color: string })[];
  /** Design-rule-driven halos of the other nets near the wire or box being drawn, and where it snapped. */
  halos?: { halos: DrdHalo[]; box: Box; clear: boolean } | null;
  /** The point the next click snaps to, with its kind (drawn as a marker). */
  snapTarget?: SnapTarget | null;
  /** The WebGL2 renderer below drew the mask shapes: this canvas is transparent and only adds the rest. */
  glShapes?: boolean;
  /** The pin or label selected with the Pin / Label tool. */
  selectedPin?: { kind: "pin" | "label"; index: number } | null;
}

type ScreenBox = { x1: number; y1: number; x2: number; y2: number };

/** Screen-space collision tracker so device badges, pin names and net labels never overlap. */
export class LabelPlacer {
  private cells = new Map<number, ScreenBox[]>();
  private readonly cellW = 64;
  private readonly cellH = 32;

  private keys(b: ScreenBox): number[] {
    const cx1 = Math.floor(b.x1 / this.cellW);
    const cx2 = Math.floor(b.x2 / this.cellW);
    const cy1 = Math.floor(b.y1 / this.cellH);
    const cy2 = Math.floor(b.y2 / this.cellH);
    const out: number[] = [];
    for (let cy = cy1; cy <= cy2; cy++) {
      for (let cx = cx1; cx <= cx2; cx++) out.push(cy * 100003 + cx);
    }
    return out;
  }

  collides(b: ScreenBox, padX = 4, padY = 2): boolean {
    const q: ScreenBox = { x1: b.x1 - padX, y1: b.y1 - padY, x2: b.x2 + padX, y2: b.y2 + padY };
    for (const k of this.keys(q)) {
      const list = this.cells.get(k);
      if (!list) continue;
      for (const o of list) {
        if (q.x1 < o.x2 && q.x2 > o.x1 && q.y1 < o.y2 && q.y2 > o.y1) return true;
      }
    }
    return false;
  }

  reserve(b: ScreenBox): void {
    for (const k of this.keys(b)) {
      let list = this.cells.get(k);
      if (!list) this.cells.set(k, (list = []));
      list.push(b);
    }
  }

  tryPlace(b: ScreenBox, padX = 4, padY = 2): boolean {
    if (this.collides(b, padX, padY)) return false;
    this.reserve(b);
    return true;
  }
}

// ---------- stipple patterns ----------

const patterns = new Map<string, CanvasPattern | null>();

/** A small repeating tile of a layer's stipple in its colour (background at 45 %, the pattern at full strength). */
function stipplePattern(g: CanvasRenderingContext2D, color: string, stipple: Stipple): CanvasPattern | string {
  if (stipple === "solid" || typeof document === "undefined") return color;
  const key = `${color}|${stipple}`;
  if (!patterns.has(key)) {
    let pat: CanvasPattern | null = null;
    try {
      const n = 8;
      const t = document.createElement("canvas");
      t.width = n;
      t.height = n;
      const c = t.getContext("2d");
      if (c) {
        c.fillStyle = color;
        c.globalAlpha = stipple === "sparseDots" ? 0.2 : stipple === "dots" ? 0.3 : 0.45;
        c.fillRect(0, 0, n, n);
        c.globalAlpha = 1;
        for (let y = 0; y < n; y++)
          for (let x = 0; x < n; x++) {
            const on =
              stipple === "diagonal" ? (x + y) % 8 < 2
              : stipple === "backDiagonal" ? (x - y + 16) % 8 < 2
              : stipple === "cross" ? (x + y) % 8 < 1.5 || (x - y + 16) % 8 < 1.5
              : stipple === "dots" ? x % 4 === 0 && y % 4 === 0
              : stipple === "sparseDots" ? x === 0 && y === 0
              : stipple === "horizontal" ? y % 6 < 1.5
              : stipple === "vertical" ? x % 6 < 1.5
              : true;
            if (on) c.fillRect(x, y, 1, 1);
          }
        pat = g.createPattern(t, "repeat");
      }
    } catch {
      pat = null;
    }
    patterns.set(key, pat);
  }
  return patterns.get(key) ?? color;
}

/** The fill a layer's ordinary shapes get: its stipple pattern. */
export function layerFill(g: CanvasRenderingContext2D, def: LayerDef): CanvasPattern | string {
  return stipplePattern(g, def.color, stippleFor(def));
}

/** Draws one frame of the layout onto `c`. */
export function drawLayout(c: HTMLCanvasElement, frame: LayoutFrame) {
  const { size, palette, theme, layout, view, readOnly, cp, highlightedNet, highlightedDevice, selected, selectedInstance, selectedRef, drag, cursor, visible, shapesByLayer, shapeIndexByLayer, netOfShape, ratsnest, foundry, drc, hoverViolation, activeRoute, rulers, draft, tool, activeLayer, pathScale, snapW } = frame;
  const dpr = c.ownerDocument?.defaultView?.devicePixelRatio || window.devicePixelRatio || 1;
  const targetW = Math.round(size.w * dpr);
  const targetH = Math.round(size.h * dpr);
  if (c.width !== targetW || c.height !== targetH) {
    c.width = targetW;
    c.height = targetH;
  }
  const g = c.getContext("2d");
  if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (frame.glShapes) g.clearRect(0, 0, size.w, size.h);
  else {
    g.fillStyle = palette.sheet;
    g.fillRect(0, 0, size.w, size.h);
  }
  if (!layout || !view) return;

  // Grid: 10 nm, coarsened so lines stay at least 8 px apart
  let step = 10;
  for (let k = 0; step * view.scale < 8 && k < 40; k++) step = [10, 20, 50][(k + 1) % 3] * 10 ** Math.floor((k + 1) / 3);
  const tl = toWorld(view, 0, 0), br = toWorld(view, size.w, size.h);
  g.strokeStyle = palette.grid;
  g.globalAlpha = frame.glShapes ? 0.3 : 0.5;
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

  const anyCpHighlight = !readOnly && (cp.highlightedDevices.size > 0 || cp.highlightedNets.size > 0 || !!highlightedNet || !!highlightedDevice);
  const isLitNet = (net: string | undefined) => {
    if (readOnly || !net) return false;
    return isNetHighlighted(cp, net) || (!!highlightedNet && highlightedNet.toLowerCase() === net.toLowerCase());
  };
  const isLitDev = (dev: string | undefined) => {
    if (readOnly || !dev) return false;
    return isDeviceHighlighted(cp, dev) || (!!highlightedDevice && highlightedDevice.toLowerCase() === dev.toLowerCase());
  };

  const sel = new Set(readOnly ? [] : selected);
  const moving = drag?.kind === "move" && drag.moved ? drag : null;
  const movingDev = moving ? layout.devices.find((d) => d.id === moving.instId) : null;
  const movingIds = new Set<string>(movingDev ? [movingDev.id, ...(movingDev.matchedWith ? [movingDev.matchedWith] : [])] : []);
  const movingSel = drag?.kind === "moveShapes" && drag.moved ? drag : null;
  const ghostIds = new Set(movingSel?.ghost ?? []);
  const isMovingShape = (s: LayoutCell["shapes"][number]) => {
    if (ghostIds.has(s.id)) return true;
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

  const movingRef = drag?.kind === "moveRef" && drag.moved ? drag : null;
  const ofMovingRef = (s: { id: string }) => !!movingRef && s.id.startsWith(`${movingRef.ref}/`);
  const dxMove = moving ? moving.dx : movingRef ? movingRef.dx : movingSel ? movingSel.dx : 0;
  const dyMove = moving ? moving.dy : movingRef ? movingRef.dy : movingSel ? movingSel.dy : 0;
  const queryBox: Box = moving || movingRef || movingSel
    ? { x1: Math.min(tl.x, tl.x - dxMove), y1: Math.min(br.y, br.y - dyMove), x2: Math.max(br.x, br.x - dxMove), y2: Math.max(tl.y, tl.y - dyMove) }
    : { x1: tl.x, y1: br.y, x2: br.x, y2: tl.y };

  // Edit in place: the parent around the placed cell, dimmed and in grey outline, below everything.
  if (frame.context?.size) {
    g.save();
    for (const def of LAYERS) {
      if (!visible[def.name]) continue;
      const list = frame.context.get(def.name);
      if (!list?.length) continue;
      const marker = def.kind === "marker" || def.kind === "implant" || def.kind === "well";
      g.fillStyle = def.color;
      g.globalAlpha = marker ? 0.04 : 0.12;
      g.beginPath();
      for (const s of list) {
        if (!inView(s)) continue;
        const a = toScreen(view, s.x1, s.y2);
        g.rect(a.x, a.y, (s.x2 - s.x1) * view.scale, (s.y2 - s.y1) * view.scale);
      }
      g.fill();
      g.strokeStyle = palette.ink;
      g.globalAlpha = 0.12;
      g.lineWidth = 1;
      g.stroke();
    }
    g.restore();
  }

  for (const def of LAYERS) {
    if (!visible[def.name]) continue;
    const layerShapes = shapesByLayer.get(def.name);
    if (!layerShapes?.length) continue;
    const index = shapeIndexByLayer?.get(def.name);
    let candidates = layerShapes;
    if (index) {
      const cols = Math.floor(queryBox.x2 / index.bin) - Math.floor(queryBox.x1 / index.bin) + 1;
      const rows = Math.floor(queryBox.y2 / index.bin) - Math.floor(queryBox.y1 / index.bin) + 1;
      // When zoomed out over a large die, iterating shapes directly is faster than querying tens of thousands of grid cells.
      if (cols * rows <= layerShapes.length / 2) candidates = index.query(queryBox);
    }
    if (!candidates.length) continue;

    const marker = def.kind === "marker" || def.kind === "implant" || def.kind === "well";
    const normalFillAlpha = marker ? 0.12 : def.kind === "cut" ? 0.85 : anyCpHighlight ? 0.2 : 0.44;
    const normalStrokeAlpha = marker ? 0.5 : 0.95;

    const special: { s: LayoutCell["shapes"][number]; a: { x: number; y: number }; w: number; h: number; ghost: boolean; lit: boolean }[] = [];
    const normalRects: { x: number; y: number; w: number; h: number; poly?: { x: number; y: number }[] }[] = [];

    for (const s of candidates) {
      const ghost = isMovingShape(s) || ofMovingRef(s);
      if (!ghost && !inView(s)) continue;
      const ox = ghost ? dxMove : 0;
      const oy = ghost ? dyMove : 0;
      const a = toScreen(view, s.x1 + ox, s.y2 + oy);
      const w = (s.x2 - s.x1) * view.scale, h = (s.y2 - s.y1) * view.scale;
      const net = netOfShape.get(s.id) ?? s.net;
      const lit = isLitNet(net) || isLitDev(s.device);
      if (ghost || lit || sel.has(s.id)) {
        special.push({ s, a, w, h, ghost, lit });
      } else if (!frame.glShapes || s.points) {
        // 45° polygons are drawn here also when WebGL draws the rectangles (it only draws boxes).
        normalRects.push({ x: a.x, y: a.y, w, h, ...(s.points ? { poly: s.points.map(([x, y]) => toScreen(view, x + ox, y + oy)) } : {}) });
      }
    }

    if (normalRects.length) {
      g.fillStyle = layerFill(g, def);
      g.globalAlpha = Math.min(1, normalFillAlpha * (def.kind === "cut" ? 1 : 1.6));
      g.beginPath();
      for (let i = 0; i < normalRects.length; i++) {
        const r = normalRects[i];
        if (r.poly) polyPath(g, r.poly);
        else g.rect(r.x, r.y, r.w, r.h);
      }
      g.fill();

      g.strokeStyle = def.color;
      g.globalAlpha = normalStrokeAlpha;
      g.lineWidth = 1;
      if (marker) g.setLineDash([4, 3]);
      g.beginPath();
      for (let i = 0; i < normalRects.length; i++) {
        const r = normalRects[i];
        if (r.poly) polyPath(g, r.poly);
        else g.rect(r.x + 0.5, r.y + 0.5, Math.max(0, r.w - 1), Math.max(0, r.h - 1));
      }
      g.stroke();
      if (marker) g.setLineDash([]);
    }

    for (const { s, a, w, h, ghost, lit } of special) {
      g.globalAlpha = ghost ? 0.65 : marker ? 0.12 : def.kind === "cut" ? 0.85 : lit ? 0.82 : anyCpHighlight ? 0.2 : 0.44;
      g.fillStyle = def.color;
      const poly = s.points ? s.points.map(([x, y]) => toScreen(view, x + (ghost ? dxMove : 0), y + (ghost ? dyMove : 0))) : null;
      if (poly) {
        g.beginPath();
        polyPath(g, poly);
        g.fill();
      } else g.fillRect(a.x, a.y, w, h);
      g.globalAlpha = marker ? 0.5 : 0.95;
      g.strokeStyle = def.color;
      g.lineWidth = lit ? 2.2 : 1;
      if (marker) g.setLineDash([4, 3]);
      if (poly) {
        g.beginPath();
        polyPath(g, poly);
        g.stroke();
      } else g.strokeRect(a.x + 0.5, a.y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
      if (marker) g.setLineDash([]);
      if (lit && !marker && def.kind !== "cut") litShapes.push({ a, w, h });
      if (sel.has(s.id)) {
        g.globalAlpha = 1;
        g.strokeStyle = palette.select;
        g.lineWidth = 2;
        g.setLineDash([5, 3]);
        g.strokeRect(a.x - 1, a.y - 1, w + 2, h + 2);
        g.setLineDash([]);
      }
    }
  }
  g.globalAlpha = 1;

  if (frame.overlay) drawHeatOverlay(g, view, frame.overlay, inView, palette);
  if (frame.marked?.length) drawMarkedNets(g, view, frame.marked, inView, palette, visible);

  // Bright cross-probe halo on highlighted net/device shapes (without expensive shadowBlur)
  if (litShapes.length) {
    g.save();
    g.strokeStyle = haloColor;
    g.globalAlpha = 0.28;
    g.lineWidth = 5;
    for (const hs of litShapes) g.strokeRect(hs.a.x - 1.5, hs.a.y - 1.5, hs.w + 3, hs.h + 3);
    g.globalAlpha = 1;
    g.lineWidth = 2;
    for (const hs of litShapes) g.strokeRect(hs.a.x - 1, hs.a.y - 1, hs.w + 2, hs.h + 2);
    g.restore();
  }

  const labelPlacer = new LabelPlacer();

  // Highlighted or selected device outlines
  if (!readOnly) {
    for (const d of layout.devices) {
      const hi = isLitDev(d.id);
      const selInst = selectedInstance === d.id;
      if (!hi && !selInst) continue;
      const isDragged = moving && movingIds.has(d.id);
      const ox = isDragged ? moving.dx : 0;
      const oy = isDragged ? moving.dy : 0;
      const a = toScreen(view, d.bbox.x1 + ox, d.bbox.y2 + oy);
      const w = (d.bbox.x2 - d.bbox.x1) * view.scale;
      const h = (d.bbox.y2 - d.bbox.y1) * view.scale;
      g.save();
      g.strokeStyle = hi ? haloColor : palette.select;
      g.lineWidth = hi ? 2.6 : 1.8;
      g.setLineDash(isDragged ? [4, 3] : [6, 4]);
      g.strokeRect(a.x - 3, a.y - 3, w + 6, h + 6);
      g.setLineDash([]);
      // Device reference badge
      g.font = "600 10px ui-sans-serif, system-ui, sans-serif";
      const tag = `${d.id} (${d.kind})`;
      const tw = g.measureText(tag).width + 8;
      g.fillStyle = hi ? haloColor : palette.select;
      g.beginPath();
      g.roundRect(a.x - 3, a.y - 19, tw, 15, 3);
      g.fill();
      g.fillStyle = "#ffffff";
      g.textAlign = "left";
      g.textBaseline = "middle";
      g.fillText(tag, a.x + 1, a.y - 11.5);
      labelPlacer.reserve({ x1: a.x - 3, y1: a.y - 19, x2: a.x - 3 + tw, y2: a.y - 4 });
      g.restore();
    }
  }

  // Placed sub-cells: outline and name (orange when selected)
  for (const r of layout.refs ?? []) {
    const b = refBounds(layout, r);
    if (!b) continue;
    const dragged = movingRef && movingRef.ref === r.id;
    const a = toScreen(view, b.x1 + (dragged ? movingRef.dx : 0), b.y2 + (dragged ? movingRef.dy : 0));
    const w = (b.x2 - b.x1) * view.scale, h = (b.y2 - b.y1) * view.scale;
    const isRefSel = !readOnly && (selectedRef === r.id || !!frame.selectedRefs?.includes(r.id));
    g.save();
    g.strokeStyle = isRefSel ? palette.select : palette.accent;
    g.lineWidth = isRefSel ? 2 : 1.2;
    g.setLineDash(isRefSel ? [6, 4] : [2, 3]);
    const fixed = layout.library?.[r.cell]?.foundry;
    if (fixed) {
      // A fixed foundry cell: shaded, since its geometry is the foundry's (descend to see it).
      g.fillStyle = g.strokeStyle;
      g.globalAlpha = 0.08;
      g.fillRect(a.x, a.y, w, h);
      g.globalAlpha = 1;
    }
    g.strokeRect(a.x, a.y, w, h);
    g.setLineDash([]);
    g.font = "600 11px ui-sans-serif, system-ui, sans-serif";
    g.fillStyle = g.strokeStyle;
    g.textAlign = "left";
    g.textBaseline = "top";
    const name = `${r.device ?? r.id} (${fixed ? `${fixed.label ?? r.cell}, foundry` : r.cell}${r.rot ? ` R${r.rot}` : ""}${r.mirror ? " M" : ""})`;
    // A name wider than its outline is cut to the instance alone, and left out when even that does not fit.
    const text = g.measureText(name).width + 6 <= w ? name : g.measureText(r.device ?? r.id).width + 6 <= w ? (r.device ?? r.id) : "";
    if (text) {
      g.fillText(text, a.x + 3, a.y + 3);
      labelPlacer.reserve({ x1: a.x + 3, y1: a.y + 3, x2: a.x + 3 + g.measureText(text).width, y2: a.y + 15 });
    }
    g.restore();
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
    g.strokeStyle = palette.error;
    g.lineWidth = hoverViolation === v.id ? 3 : 1.6;
    g.setLineDash([5, 3]);
    g.strokeRect(a.x - 2, a.y - 2, w + 4, h + 4);
    g.setLineDash([]);
  }

  // DRC markers
  for (const v of drc) {
    const a = toScreen(view, v.bbox.x1, v.bbox.y2);
    const w = Math.max(6, (v.bbox.x2 - v.bbox.x1) * view.scale), h = Math.max(6, (v.bbox.y2 - v.bbox.y1) * view.scale);
    const hot = hoverViolation === v.id;
    g.strokeStyle = palette.error;
    g.lineWidth = hot ? 3 : 1.6;
    g.strokeRect(a.x - 2, a.y - 2, w + 4, h + 4);
    g.beginPath();
    g.moveTo(a.x - 2, a.y - 2);
    g.lineTo(a.x + w + 2, a.y + h + 2);
    g.moveTo(a.x + w + 2, a.y - 2);
    g.lineTo(a.x - 2, a.y + h + 2);
    g.stroke();
  }

  // Pins: their boxes, dashed, with the name (the selected one in the selection colour).
  if (!readOnly && view.scale * layout.lambda > 0.5) {
    g.save();
    g.font = "600 10px ui-sans-serif, system-ui, sans-serif";
    g.textAlign = "left";
    g.textBaseline = "bottom";
    g.lineJoin = "round";
    // A pin or label being dragged is drawn where it would land.
    const pinDrag = drag?.kind === "movePin" && drag.moved ? drag : null;
    const pinTexts: { name: string; on: boolean; ax: number; ay: number; w: number; h: number }[] = [];
    layout.pins.forEach((p0, i) => {
      const off = pinDrag?.pin.kind === "pin" && pinDrag.pin.index === i;
      const p = off ? { ...p0, x1: p0.x1 + pinDrag!.dx, x2: p0.x2 + pinDrag!.dx, y1: p0.y1 + pinDrag!.dy, y2: p0.y2 + pinDrag!.dy } : p0;
      if (!visible[p.layer] || !inView(p)) return;
      const on = frame.selectedPin?.kind === "pin" && frame.selectedPin.index === i;
      const a = toScreen(view, p.x1, p.y2);
      const w = (p.x2 - p.x1) * view.scale, h = (p.y2 - p.y1) * view.scale;
      g.strokeStyle = on ? palette.select : LAYER[p.layer].color;
      g.lineWidth = on ? 2 : 1;
      g.setLineDash([3, 2]);
      g.strokeRect(a.x, a.y, w, h);
      g.setLineDash([]);
      pinTexts.push({ name: p.name, on, ax: a.x, ay: a.y, w, h });
    });
    // Selected pin claims its label slot first, then remaining pins try local non-overlapping slots.
    pinTexts.sort((a, b) => (a.on === b.on ? 0 : a.on ? -1 : 1));
    const pinH = 11;
    for (const pt of pinTexts) {
      const tw = g.measureText(pt.name).width;
      const candidates: { x: number; y: number; box: ScreenBox }[] = [
        { x: pt.ax + 2, y: pt.ay - 2, box: { x1: pt.ax + 2, y1: pt.ay - 2 - pinH, x2: pt.ax + 2 + tw, y2: pt.ay - 2 } },
        { x: pt.ax + 2, y: pt.ay + pt.h + pinH + 2, box: { x1: pt.ax + 2, y1: pt.ay + pt.h + 2, x2: pt.ax + 2 + tw, y2: pt.ay + pt.h + pinH + 2 } },
        { x: pt.ax + pt.w - tw, y: pt.ay - 2, box: { x1: pt.ax + pt.w - tw, y1: pt.ay - 2 - pinH, x2: pt.ax + pt.w, y2: pt.ay - 2 } },
        { x: pt.ax + 2, y: pt.ay - 2 - (pinH + 4), box: { x1: pt.ax + 2, y1: pt.ay - 2 - 2 * pinH - 4, x2: pt.ax + 2 + tw, y2: pt.ay - 2 - pinH - 4 } },
      ];
      let chosen: { x: number; y: number } | null = null;
      if (pt.on) {
        chosen = candidates[0];
        labelPlacer.reserve(candidates[0].box);
      } else {
        for (const c of candidates) {
          if (labelPlacer.tryPlace(c.box, 5, 2)) {
            chosen = c;
            break;
          }
        }
      }
      if (!chosen) continue;
      g.strokeStyle = palette.sheet;
      g.lineWidth = 3;
      g.strokeText(pt.name, chosen.x, chosen.y);
      g.fillStyle = pt.on ? palette.select : palette.ink;
      g.fillText(pt.name, chosen.x, chosen.y);
    }
    const sl = frame.selectedPin?.kind === "label" ? layout.labels[frame.selectedPin.index] : undefined;
    if (sl) {
      const lOff = pinDrag?.pin.kind === "label" && pinDrag.pin.index === frame.selectedPin!.index;
      const q = toScreen(view, sl.x + (lOff ? pinDrag!.dx : 0), sl.y + (lOff ? pinDrag!.dy : 0));
      g.strokeStyle = palette.select;
      g.lineWidth = 2;
      g.strokeRect(q.x - 6, q.y - 8, 12, 16);
    }
    g.restore();
  }

  // Labels (placed after device badges and pins; colliding labels stay hidden until zoomed in)
  if (view.scale * layout.lambda > 0.9) {
    g.save();
    g.font = "11px ui-sans-serif, system-ui, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.lineJoin = "round";
    const selLabelIdx = !readOnly && frame.selectedPin?.kind === "label" ? frame.selectedPin.index : -1;
    const pinDrag = drag?.kind === "movePin" && drag.moved ? drag : null;
    const drawLabel = (idx: number, force: boolean) => {
      const t = layout.labels[idx];
      if (!t || !visible[t.layer]) return;
      const dragged = force && pinDrag?.pin.kind === "label" && pinDrag.pin.index === idx;
      const p = toScreen(view, t.x + (dragged ? pinDrag!.dx : 0), t.y + (dragged ? pinDrag!.dy : 0));
      if (p.x < -50 || p.x > size.w + 50 || p.y < -20 || p.y > size.h + 20) return;
      const tw = g.measureText(t.text).width;
      const th = 11;
      const box: ScreenBox = { x1: p.x - tw / 2, y1: p.y - th / 2, x2: p.x + tw / 2, y2: p.y + th / 2 };
      if (force) labelPlacer.reserve(box);
      else if (!labelPlacer.tryPlace(box, 6, 3)) return;
      g.strokeStyle = palette.sheet;
      g.lineWidth = 3;
      g.globalAlpha = 0.9;
      g.strokeText(t.text, p.x, p.y);
      g.fillStyle = force ? palette.select : palette.ink;
      g.globalAlpha = force ? 1 : 0.85;
      g.fillText(t.text, p.x, p.y);
    };
    if (selLabelIdx >= 0) drawLabel(selLabelIdx, true);
    // Highlighted/probed net labels get priority over background labels.
    for (let i = 0; i < layout.labels.length; i++) {
      if (i !== selLabelIdx && isLitNet(layout.labels[i].text)) drawLabel(i, false);
    }
    for (let i = 0; i < layout.labels.length; i++) {
      if (i !== selLabelIdx && !isLitNet(layout.labels[i].text)) drawLabel(i, false);
    }
    g.restore();
  }

  // Design-rule-driven halos: the other nets' spacing keep-outs near what is being drawn.
  if (!readOnly && frame.halos) {
    g.save();
    for (const h of frame.halos.halos) {
      if (!inView(h.halo)) continue;
      const hit = !frame.halos.clear && h.halo.x1 < frame.halos.box.x2 && frame.halos.box.x1 < h.halo.x2 && h.halo.y1 < frame.halos.box.y2 && frame.halos.box.y1 < h.halo.y2;
      const a = toScreen(view, h.halo.x1, h.halo.y2);
      const w = (h.halo.x2 - h.halo.x1) * view.scale, hh = (h.halo.y2 - h.halo.y1) * view.scale;
      g.fillStyle = hit ? palette.error : LAYER[h.layer].color;
      g.globalAlpha = hit ? 0.16 : 0.07;
      g.fillRect(a.x, a.y, w, hh);
      g.globalAlpha = hit ? 0.9 : 0.55;
      g.strokeStyle = hit ? palette.error : LAYER[h.layer].color;
      g.lineWidth = 1;
      g.setLineDash([4, 3]);
      g.strokeRect(a.x + 0.5, a.y + 0.5, w, hh);
    }
    g.setLineDash([]);
    const b = frame.halos.box;
    const a = toScreen(view, b.x1, b.y2);
    g.globalAlpha = 0.9;
    g.strokeStyle = frame.halos.clear ? "#16a34a" : palette.error;
    g.lineWidth = 1.5;
    g.strokeRect(a.x, a.y, (b.x2 - b.x1) * view.scale, (b.y2 - b.y1) * view.scale);
    g.restore();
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
    const col = palette.accent;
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
    g.fillStyle = palette.panel;
    g.strokeStyle = col;
    g.lineWidth = 1;
    g.beginPath();
    g.roundRect(mx - tw / 2, my - 9, tw, 18, 4);
    g.fill();
    g.stroke();
    g.fillStyle = palette.ink;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(text, mx, my);
    g.restore();
  };
  if (!readOnly) {
    for (const r of rulers) drawRuler(r.a, r.b, false);
    if (drag?.kind === "ruler") drawRuler(drag.a, drag.b, true);
  }

  // Area select and zoom-box preview
  if ((drag?.kind === "area" && drag.moved) || drag?.kind === "zoombox") {
    const a = toScreen(view, drag.a.x, drag.a.y), b = toScreen(view, drag.b.x, drag.b.y);
    g.save();
    g.strokeStyle = palette.select;
    g.fillStyle = palette.select;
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
      const cPos = { x: snapW(cursor.x), y: snapW(cursor.y) };
      pts.push(Math.abs(cPos.x - last.x) >= Math.abs(cPos.y - last.y) ? { x: cPos.x, y: last.y } : { x: last.x, y: cPos.y });
    }
    g.save();
    g.strokeStyle = LAYER[activeLayer].color;
    g.globalAlpha = 0.85;
    g.lineWidth = tool === "path" ? Math.max(2, (layout.rules.minWidth[activeLayer] ?? 3 * layout.lambda) * pathScale * view.scale) : 2;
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

  // A tap row being dragged: its run, the longer way from where the drag started
  if (drag?.kind === "tap" && (drag.a.x !== drag.b.x || drag.a.y !== drag.b.y)) {
    const a = toScreen(view, drag.a.x, drag.a.y), b = toScreen(view, drag.b.x, drag.b.y);
    g.save();
    g.strokeStyle = palette.select;
    g.lineWidth = 6;
    g.globalAlpha = 0.35;
    g.lineCap = "round";
    g.beginPath();
    g.moveTo(a.x, a.y);
    g.lineTo(b.x, b.y);
    g.stroke();
    g.restore();
  }

  // Chop box and pin box being dragged
  if (drag?.kind === "chop" || drag?.kind === "pinbox") {
    const a = toScreen(view, drag.x, drag.y), b = toScreen(view, drag.cx, drag.cy);
    g.save();
    g.strokeStyle = drag.kind === "chop" ? palette.error : LAYER[activeLayer].color;
    g.lineWidth = 1.5;
    g.setLineDash(drag.kind === "chop" ? [6, 3] : [3, 2]);
    g.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    if (drag.kind === "chop") {
      g.globalAlpha = 0.1;
      g.fillStyle = palette.error;
      g.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    }
    g.restore();
  }

  // Snap marker: square on a corner, diamond on a pin, crosshair on a centre line, tick on an edge
  if (!readOnly && frame.snapTarget && frame.snapTarget.kind !== "grid") {
    const t = frame.snapTarget;
    const q = toScreen(view, t.x, t.y);
    g.save();
    g.strokeStyle = palette.select;
    g.lineWidth = 1.6;
    g.beginPath();
    if (t.kind === "vertex") g.rect(q.x - 5, q.y - 5, 10, 10);
    else if (t.kind === "pin") {
      g.moveTo(q.x, q.y - 6);
      g.lineTo(q.x + 6, q.y);
      g.lineTo(q.x, q.y + 6);
      g.lineTo(q.x - 6, q.y);
      g.closePath();
    } else if (t.kind === "centerline") {
      g.moveTo(q.x - 8, q.y);
      g.lineTo(q.x + 8, q.y);
      g.moveTo(q.x, q.y - 8);
      g.lineTo(q.x, q.y + 8);
      g.arc(q.x, q.y, 4, 0, Math.PI * 2);
    } else {
      g.moveTo(q.x - 5, q.y - 5);
      g.lineTo(q.x + 5, q.y + 5);
      g.moveTo(q.x + 5, q.y - 5);
      g.lineTo(q.x - 5, q.y + 5);
    }
    g.stroke();
    g.restore();
  }

  // Rect drag preview
  if (drag?.kind === "rect") {
    const a = toScreen(view, drag.x, drag.y), b = toScreen(view, drag.cx, drag.cy);
    g.strokeStyle = LAYER[activeLayer].color;
    g.fillStyle = LAYER[activeLayer].color;
    g.lineWidth = 1.5;
    g.globalAlpha = 0.35;
    g.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    g.globalAlpha = 1;
    g.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
  }
}

/** Paints a heatmap over the shapes: each entry filled with its colour, over-limit ones outlined, the worst place ringed. */
function drawHeatOverlay(g: CanvasRenderingContext2D, view: View, o: Overlay, inView: (b: Box) => boolean, palette: LayoutPalette) {
  g.save();
  // Coolest first, so the hottest shapes sit on top where they overlap.
  const list = o.entries.filter((e) => inView(e.box)).sort((a, b) => a.t - b.t);
  for (const e of list) {
    const a = toScreen(view, e.box.x1, e.box.y2);
    const w = Math.max(1, (e.box.x2 - e.box.x1) * view.scale), h = Math.max(1, (e.box.y2 - e.box.y1) * view.scale);
    g.globalAlpha = 0.72;
    g.fillStyle = e.color;
    g.fillRect(a.x, a.y, w, h);
    if (e.over) {
      g.globalAlpha = 1;
      g.strokeStyle = palette.error;
      g.lineWidth = 2;
      g.strokeRect(a.x - 1, a.y - 1, w + 2, h + 2);
    }
  }
  if (o.hotspot) {
    const p = toScreen(view, o.hotspot.x, o.hotspot.y);
    g.globalAlpha = 1;
    g.strokeStyle = palette.ink;
    g.lineWidth = 2;
    g.beginPath();
    g.arc(p.x, p.y, 9, 0, Math.PI * 2);
    g.stroke();
    g.beginPath();
    g.moveTo(p.x - 13, p.y);
    g.lineTo(p.x - 5, p.y);
    g.moveTo(p.x + 5, p.y);
    g.lineTo(p.x + 13, p.y);
    g.moveTo(p.x, p.y - 13);
    g.lineTo(p.x, p.y - 5);
    g.moveTo(p.x, p.y + 5);
    g.lineTo(p.x, p.y + 13);
    g.stroke();
  }
  g.restore();
}

/** Marked nets: every piece in the net's colour; the open parts of a net dashed and numbered, shorts named. */
function drawMarkedNets(g: CanvasRenderingContext2D, view: View, marked: (MarkedNet & { color: string })[], inView: (b: Box) => boolean, palette: LayoutPalette, visible: Record<LayerName, boolean>) {
  g.save();
  for (const m of marked) {
    for (const p of m.pieces) {
      if (!visible[p.layer] || !inView(p.box)) continue;
      const a = toScreen(view, p.box.x1, p.box.y2);
      const w = Math.max(1, (p.box.x2 - p.box.x1) * view.scale), h = Math.max(1, (p.box.y2 - p.box.y1) * view.scale);
      g.globalAlpha = LAYER[p.layer].kind === "cut" ? 0.9 : 0.42;
      g.fillStyle = m.color;
      g.fillRect(a.x, a.y, w, h);
      g.globalAlpha = 1;
      g.strokeStyle = p.island > 0 ? palette.error : m.color;
      g.lineWidth = p.island > 0 ? 2 : 1.4;
      if (p.island > 0) g.setLineDash([5, 3]);
      g.strokeRect(a.x, a.y, w, h);
      g.setLineDash([]);
    }
    // A badge per island: the net, and what is wrong with it
    g.font = "600 11px ui-sans-serif, system-ui, sans-serif";
    g.textAlign = "left";
    g.textBaseline = "middle";
    m.islands.forEach((isl, i) => {
      if (!inView(isl.bbox)) return;
      const a = toScreen(view, isl.bbox.x1, isl.bbox.y2);
      const text = `${m.net}${m.open ? ` · open ${i + 1}/${m.islands.length}` : ""}${i === 0 && m.shortedWith.length ? ` · shorted to ${m.shortedWith.join(", ")}` : ""}`;
      const tw = g.measureText(text).width + 10;
      g.globalAlpha = 0.95;
      g.fillStyle = m.open || m.shortedWith.length ? palette.error : m.color;
      g.beginPath();
      g.roundRect(a.x, a.y - 20, tw, 16, 3);
      g.fill();
      g.fillStyle = "#ffffff";
      g.fillText(text, a.x + 5, a.y - 12);
    });
  }
  g.restore();
}

/** Adds a closed polygon (screen points) to the current path. */
function polyPath(g: CanvasRenderingContext2D, pts: { x: number; y: number }[]) {
  if (!pts.length) return;
  g.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
  g.closePath();
}

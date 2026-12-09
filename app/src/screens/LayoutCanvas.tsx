// The layout canvas: a Canvas2D view of one layout with pan and zoom, and interactive editing
// (select, move, route, ruler, rectangle, polygon, path, via, stretch) through the layout store.
// Drawing is in layout-draw.ts; the view transform and drag state in layout-view.ts.

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { drdSnapAndHalos, flattenLayout, LAYER, LAYERS, routeWidthOn, shapeNets, wireParasitics, type DrcViolation, type Extraction, type LayerName, type LayoutCell, type LayoutDevice, type WireTech } from "../../../core/layout.ts";
import { grow, SpatialIndex } from "../../../core/layout-spatial.ts";
import { placementContext } from "../../../core/layout-hierarchy.ts";
import { movingShapeIds, nearestEdge, pinOrLabelAt, selectionItems } from "../../../core/layout-edit.ts";
import { refAt } from "../../../core/layout-hierarchy.ts";
import { clearHighlight, highlightDevice, highlightNet, highlightNetAndDevice } from "../model/crossprobe.ts";
import { useCrossProbe } from "../model/use-crossprobe.ts";
import { layerAndNetAt, layoutActions, layoutExtraction, layoutPointer, liveAnalysis, markedNets, requestAnalysis, selectedRefIds, useLayout, type LayoutDrawOptions, type LayoutTool } from "../model/layout-store.ts";
import { layoutXlActions } from "../model/layout-xl-store.ts";
import { usePanels } from "../ui/panels.ts";
import { actions, derived, useApp } from "../store.ts";
import { drawLayout, type LayoutFrame } from "./layout-draw.ts";
import { LayoutGl, type GlLayer } from "./layout-webgl.ts";
import { emOverlay, heatGradient, impactOverlay, irOverlay, overlayHit, type Overlay } from "./layout-overlay.ts";
import { pexTools, usePexTools, type OverlayMode } from "../model/pex-tools.ts";
import { previewWarnings } from "../model/pex-budget-store.ts";
import { splitWaived, useDrcWaivers } from "../model/drc-waivers-store.ts";
import { ContextMenu, isMenuKey } from "../ui/ContextMenu.tsx";
import { layoutMenuItems, type LayoutMenuTarget } from "./layout-menu.ts";
import { layoutViewKey, layoutViews, layoutZoomHandled, restoreLayoutView } from "../model/wave-view-store.ts";
import { ALL_LAYERS_VISIBLE, fitView, zoomBoxView, fmtUm, freshFindings, hudLines, manhattanPts, pickRouteTargetAt, pickShapeAt, routeSegmentsOf, snapPoint, stippleFor, toWorld, TOOL_HINT, type ActiveRoute, type DragState, type SnapTarget, type View } from "./layout-view.ts";

/** Above this many shapes the mask shapes are drawn with WebGL2 (when the browser has it). */
const GL_THRESHOLD = 20000;
/** Before the first extraction arrives: every shape keeps its own net. */
const NO_EXTRACTION = { netOfShape: new Map<string, string>() } as unknown as Extraction;
/** Tools whose clicks snap to the grid, corners, centre lines and pins. */
const SNAPPING: LayoutTool[] = ["route", "ruler", "rect", "polygon", "path", "via", "tap", "chop", "pin", "label"];

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

export interface LayoutCanvasProps {
  layout: LayoutCell | null;
  /** Preview only: no editing, every layer drawn, no DRC markers. */
  readOnly?: boolean;
  /** External route session state shared with toolbar/shortcuts. */
  activeRoute?: ActiveRoute | null;
  setActiveRoute?: React.Dispatch<React.SetStateAction<ActiveRoute | null>>;
  /** Optional status-bar coordinate span updated directly on pointer move. */
  coordsRef?: RefObject<HTMLSpanElement | null>;
}

export { resetLayoutViews } from "../model/wave-view-store.ts";

/** Canvas2D view of a layout: pan / zoom, GDS layers, ratsnest, rulers, DRC markers, interactive editing. */
export function LayoutCanvas({ layout, readOnly, activeRoute: extRoute, setActiveRoute: setExtRoute, coordsRef }: LayoutCanvasProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const glCanvas = useRef<HTMLCanvasElement>(null);
  const glRef = useRef<LayoutGl | null | undefined>(undefined);
  const glActive = useRef(false);
  const hudRef = useRef<HTMLDivElement>(null);
  const snapRef = useRef<SnapTarget | null>(null);
  const halosRef = useRef<LayoutFrame["halos"]>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 600, h: 400 });
  const viewRef = useRef<View | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const cursorRef = useRef<{ x: number; y: number } | null>(null);
  const hoverRef = useRef<{ sx: number; sy: number; text: string } | null>(null);
  const rafRef = useRef<number>(0);
  const drawRef = useRef<() => void>(() => {});
  const [localRoute, setLocalRoute] = useState<ActiveRoute | null>(null);
  const activeRoute = extRoute !== undefined ? extRoute : localRoute;
  const setActiveRoute = setExtRoute ?? setLocalRoute;
  /** The open context menu: where (viewport coordinates), the point in nm, and what was clicked. */
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; wx: number; wy: number; target: LayoutMenuTarget } | null>(null);
  const hints = usePanels((s) => s.hints);

  const storeVisible = useLayout((s) => s.visible);
  const storeTool = useLayout((s) => s.tool);
  const draft = useLayout((s) => s.draft);
  const storeDrc = useLayout((s) => s.drc);
  const showRatsnest = useLayout((s) => s.showRatsnest);
  const signoff = useLayout((s) => s.signoff);
  const zoomN = useLayout((s) => s.zoomRequest.n);
  const zoomBox = useLayout((s) => s.zoomRequest.box);
  const selected = useLayout((s) => s.selected);
  const selectedInstance = useLayout((s) => s.selectedInstance);
  const selectedRef = useLayout((s) => s.selectedRef);
  const selectedRefsKey = useLayout((s) => selectedRefIds(s).join("\n"));
  const selectedRefs = useMemo(() => (selectedRefsKey ? selectedRefsKey.split("\n") : []), [selectedRefsKey]);
  const highlightedNet = useLayout((s) => s.highlightedNet);
  const highlightedDevice = useLayout((s) => s.highlightedDevice);
  const hoverViolation = useLayout((s) => s.hoverViolation);
  const activeLayer = useLayout((s) => s.activeLayer);
  const rulers = useLayout((s) => s.rulers);
  const pathScale = useLayout((s) => s.draw.pathScale);
  const viaFrom = useLayout((s) => s.draw.viaFrom);
  const viaTo = useLayout((s) => s.draw.viaTo);
  const selectable = useLayout((s) => s.selectable);
  const routeMode = useLayout((s) => s.routeMode);
  const snapModes = useLayout((s) => s.snap);
  const drdOn = useLayout((s) => s.drd);
  const markedSel = useLayout((s) => s.marked);
  const selectedPin = useLayout((s) => s.selectedPin);
  const eip = useLayout((s) => s.eip);
  const renderer = useLayout((s) => s.renderer);
  const hierarchyStack = useApp((s) => s.hierarchyStack);
  const parentLayout = useLayout((s) => (hierarchyStack.length ? s.layouts[hierarchyStack[hierarchyStack.length - 1].cellId] ?? null : null));
  const tech = useApp((s) => (derived(s)?.env.pdk.layout?.parasitics as { layers?: WireTech } | undefined)?.layers);

  const cp = useCrossProbe();
  const theme = useApp((s) => s.theme);
  const visible = readOnly ? ALL_LAYERS_VISIBLE : storeVisible;
  const tool: LayoutTool = readOnly ? "select" : storeTool;
  // Waived findings are listed apart in Verify and not marked on the canvas.
  const waivers = useDrcWaivers();
  const drc = useMemo(() => (readOnly ? [] : splitWaived(storeDrc, waivers).active), [readOnly, storeDrc, waivers]);
  const foundry = useMemo(() => (readOnly ? [] : freshFindings(signoff, layout)), [readOnly, signoff, layout]);
  // Heatmap overlay (IR drop, EM, parasitic impact) of the cell shown.
  const overlayMode = usePexTools((s) => s.overlay);
  const heat = usePexTools((s) => s.heat);
  const pexRank = useLayout((s) => s.pexRank);
  const shownCell = useApp((s) => s.cellId);
  const overlay = useMemo<Overlay | null>(() => {
    if (readOnly || !layout || overlayMode === "none") return null;
    try {
      if (overlayMode === "ir" || overlayMode === "em") return heat && heat.cellId === shownCell ? (overlayMode === "ir" ? irOverlay(heat.ir, layout) : emOverlay(heat.em, layout)) : null;
      return pexRank && pexRank.cellId === shownCell && pexRank.rows.length ? impactOverlay(pexRank.rows, layout) : null;
    } catch {
      return null;
    }
  }, [readOnly, layout, overlayMode, heat, pexRank, shownCell]);
  // The editable canvas draws from the worker's extraction (`analysis`), the previous one until
  // the edited layout's arrives, so an edit never waits for it. A read-only view (Compare) shows
  // another layout and extracts it here.
  const analysis = useLayout((s) => (readOnly ? null : liveAnalysis(s)));
  useEffect(() => {
    if (!readOnly && layout) requestAnalysis();
  }, [readOnly, layout]);
  const ratsnest = useMemo(() => (layout && !readOnly && showRatsnest ? (analysis?.ratsnest ?? []) : []), [layout, readOnly, showRatsnest, analysis]);
  const netOfShape = useMemo(() => {
    if (!layout) return new Map<string, string>();
    if (!readOnly) return analysis?.ex.netOfShape ?? new Map<string, string>();
    return layoutExtraction(layout).ex.netOfShape;
  }, [layout, readOnly, analysis]);
  // Group own shapes and placed sub-cell shapes by layer once per layout change.
  const shapesByLayer = useMemo(() => {
    const map = new Map<LayerName, LayoutCell["shapes"]>();
    if (!layout) return map;
    const add = (s: LayoutCell["shapes"][number]) => {
      let list = map.get(s.layer);
      if (!list) {
        list = [];
        map.set(s.layer, list);
      }
      list.push(s);
    };
    for (const s of layout.shapes) add(s);
    if (layout.refs?.length) {
      for (const s of flattenLayout(layout).shapes) {
        // A foundry cell's keep-out is not drawn as mask; its outline is (below, with the placements).
        if (s.id.includes("/") && s.layer !== "BOUNDARY" && s.role !== "keepout") add(s);
      }
    }
    return map;
  }, [layout]);

  const shapeIndexByLayer = useMemo(() => {
    const map = new Map<LayerName, SpatialIndex<LayoutCell["shapes"][number]>>();
    const bin = Math.max(2000, (layout?.lambda || 50) * 40);
    for (const [layer, list] of shapesByLayer) {
      if (list.length > 200) map.set(layer, new SpatialIndex(list, bin));
    }
    return map;
  }, [shapesByLayer, layout?.lambda]);

  const deviceIndex = useMemo(() => {
    if (!layout || layout.devices.length <= 64) return null;
    const bin = Math.max(4000, (layout.lambda || 50) * 80);
    return new SpatialIndex(
      layout.devices.map((d) => ({ ...d.bbox, device: d })),
      bin,
    );
  }, [layout]);

  // Edit in place: the parent around the placed cell being edited, in this cell's coordinates.
  const context = useMemo(() => {
    if (readOnly || !eip || !parentLayout || !hierarchyStack.length || !layout) return null;
    const frame = hierarchyStack[hierarchyStack.length - 1];
    const ctx = placementContext(parentLayout, frame.instanceName);
    if (!ctx) return null;
    const map = new Map<LayerName, LayoutCell["shapes"]>();
    for (const s of ctx.shapes) (map.get(s.layer) ?? map.set(s.layer, []).get(s.layer)!).push(s);
    return map;
  }, [readOnly, eip, parentLayout, hierarchyStack, layout]);
  const marked = useMemo(() => (readOnly || !analysis ? [] : markedNets(analysis.layout, markedSel, analysis.ex)), [readOnly, analysis, markedSel]);
  // Net owners for the DRD halos, from the last extraction (a shape it has not seen yet keeps its own net).
  const drdNets = useMemo(() => (layout && !readOnly ? shapeNets(layout, analysis?.ex ?? NO_EXTRACTION) : null), [layout, readOnly, analysis]);
  const totalShapes = useMemo(() => [...shapesByLayer.values()].reduce((a, l) => a + l.length, 0), [shapesByLayer]);
  const useGl = !readOnly && renderer === "auto" && totalShapes >= GL_THRESHOLD;
  // The WebGL2 layers: each layer's rectangles, packed once per layout.
  const glLayers = useMemo<GlLayer[]>(() => {
    if (!useGl) return [];
    const out: GlLayer[] = [];
    for (const def of LAYERS) {
      // 45° polygons stay on the Canvas2D overlay (layout-draw.ts): WebGL draws boxes only.
      const list = shapesByLayer.get(def.name)?.filter((s) => !s.points);
      if (!list?.length) continue;
      const rects = new Float32Array(list.length * 4);
      let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
      list.forEach((s, i) => {
        rects[4 * i] = s.x1;
        rects[4 * i + 1] = s.y1;
        rects[4 * i + 2] = s.x2;
        rects[4 * i + 3] = s.y2;
        x1 = Math.min(x1, s.x1); y1 = Math.min(y1, s.y1); x2 = Math.max(x2, s.x2); y2 = Math.max(y2, s.y2);
      });
      const marker = def.kind === "marker" || def.kind === "implant" || def.kind === "well";
      out.push({ name: def.name, color: def.color, fillAlpha: marker ? 0.12 : def.kind === "cut" ? 0.85 : 0.5, strokeAlpha: marker ? 0.5 : 0.95, stipple: stippleFor(def), rects, bbox: { x1, y1, x2, y2 } });
    }
    return out;
  }, [useGl, shapesByLayer]);

  const palette = useMemo(() => ({
    sheet: cssVar("--sheet", "#fbfbfc"),
    grid: cssVar("--grid", "#d5d8de"),
    select: cssVar("--select", "#e0660b"),
    accent: cssVar("--accent", "#4f5bd5"),
    ink: cssVar("--ink", "#1b1f27"),
    panel: cssVar("--panel", "#ffffff"),
    error: cssVar("--error", "#d1343f"),
  }), [theme]);

  // The window the canvas is in: a popped-out layout draws on its own window's frames, so it keeps
  // drawing while the main window is minimised.
  const ownWin = useCallback((): Window => wrap.current?.ownerDocument.defaultView ?? window, []);
  const rafWin = useRef<Window>(window);
  const scheduleDraw = useCallback(() => {
    if (rafRef.current) return;
    rafWin.current = ownWin();
    rafRef.current = rafWin.current.requestAnimationFrame(() => {
      rafRef.current = 0;
      drawRef.current();
    });
  }, []);

  useEffect(() => () => {
    // Clear the id too: StrictMode runs this cleanup and mounts again, and a stale id would make
    // scheduleDraw think a frame is pending forever (the canvas would never draw).
    if (rafRef.current) rafWin.current.cancelAnimationFrame(rafRef.current);
    rafRef.current = 0;
  }, []);

  const syncDomOverlays = useCallback(() => {
    const tip = tipRef.current;
    const h = hoverRef.current;
    if (tip) {
      if (h) {
        tip.style.display = "";
        tip.style.left = `${h.sx + 14}px`;
        tip.style.top = `${h.sy + 14}px`;
        if (tip.textContent !== h.text) tip.textContent = h.text;
      } else {
        tip.style.display = "none";
      }
    }
    const coords = coordsRef?.current;
    const cur = cursorRef.current;
    if (coords) {
      coords.textContent = cur && layout ? `${fmtUm(cur.x)}, ${fmtUm(cur.y)}` : "";
    }
    const c = canvas.current;
    if (c) {
      const drag = dragRef.current;
      c.style.cursor =
        drag?.kind === "pan"
          ? "grabbing"
          : drag?.kind === "stretch"
            ? drag.edge === "left" || drag.edge === "right" ? "ew-resize" : "ns-resize"
            : drag?.kind === "move" || drag?.kind === "moveRef" || drag?.kind === "moveShapes" || drag?.kind === "movePin"
              ? "move"
              : tool === "move"
                ? "grab"
                : tool === "select"
                  ? "default"
                  : "crosshair";
    }
  }, [layout, tool, coordsRef]);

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

  // fit on new layout / zoom requests; a layout shown before gets its view back (pan and zoom are
  // kept per cell and layout while the app is open, so switching workspaces or the split keeps them).
  const lastLayoutName = useRef<string | null>(null);
  const autoView = useRef<View | null>(null);
  const viewKey = layout ? layoutViewKey(shownCell, layout.name, !!readOnly) : null;
  const lastViewKey = useRef<string | null>(null);
  // The bounding box of the layout last shown (cleanups run before this commit's effects, so it is the old one there).
  const shownBbox = useRef<LayoutCell["bbox"] | null>(null);
  useEffect(() => {
    shownBbox.current = layout?.bbox ?? null;
  }, [layout]);
  useEffect(() => {
    if (!viewKey) return;
    return () => {
      const v = viewRef.current;
      const bbox = shownBbox.current;
      if (v && bbox && useApp.getState().project) layoutViews.set(viewKey, { view: v, auto: v === autoView.current, bbox });
    };
  }, [viewKey]);
  useEffect(() => {
    if (!layout) return;
    const keyChanged = viewKey !== lastViewKey.current;
    const mode = readOnly ? "ro" : "rw";
    const zoomAsked = zoomN !== layoutZoomHandled[mode];
    lastViewKey.current = viewKey;
    layoutZoomHandled[mode] = zoomN;
    const saved = keyChanged && !zoomAsked && viewKey ? restoreLayoutView(layoutViews.get(viewKey), layout.bbox) : null;
    if (saved) {
      viewRef.current = saved.view;
      autoView.current = saved.auto ? saved.view : null;
    } else if (!readOnly && zoomBox && zoomAsked) {
      const b = zoomBox;
      const pad = Math.max(b.x2 - b.x1, b.y2 - b.y1, 20 * layout.lambda);
      viewRef.current = fitView({ x1: b.x1 - pad, y1: b.y1 - pad, x2: b.x2 + pad, y2: b.y2 + pad }, size.w, size.h);
    } else {
      const v = fitView(layout.bbox, size.w, size.h);
      autoView.current = v;
      viewRef.current = v;
    }
    lastLayoutName.current = layout.name;
    scheduleDraw();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoomN, readOnly ? layout : null, viewKey]);

  // The view last set by fitting; while the user hasn't panned or zoomed, resizes refit it.
  useEffect(() => {
    if (layout && (!viewRef.current || viewRef.current === autoView.current || lastLayoutName.current !== layout.name)) {
      const v = fitView(layout.bbox, size.w, size.h);
      autoView.current = v;
      viewRef.current = v;
      lastLayoutName.current = layout.name;
      scheduleDraw();
    }
  }, [layout, size.w, size.h, scheduleDraw]);

  // Clicks snap to twice the PDK's manufacturing grid; the edit itself lands on the grid.
  const snapStep = 2 * (layout?.rules.grid && layout.rules.grid > 0 ? layout.rules.grid : 5);
  const snapW = (v: number) => Math.round(v / snapStep) * snapStep;

  // Lets browser tests and scripts turn layout coordinates into screen positions.
  useEffect(() => {
    if (readOnly) return;
    const w = window as unknown as { latchworksLayoutView?: () => (View & { left: number; top: number }) | null };
    w.latchworksLayoutView = () => {
      const r = canvas.current?.getBoundingClientRect();
      const v = viewRef.current;
      return v && r ? { ...v, left: r.left, top: r.top } : null;
    };
    (window as unknown as { latchworksLayoutRenderer?: () => string }).latchworksLayoutRenderer = () => (glActive.current ? "webgl2" : "canvas2d");
  }, [readOnly]);

  useEffect(() => {
    const el = glCanvas.current;
    if (!useGl || !el) return;
    const onLost = (e: Event) => {
      e.preventDefault();
      glRef.current?.dispose();
      glRef.current = null;
      scheduleDraw();
    };
    const onRestored = () => {
      glRef.current = undefined;
      scheduleDraw();
    };
    el.addEventListener("webglcontextlost", onLost);
    el.addEventListener("webglcontextrestored", onRestored);
    return () => {
      el.removeEventListener("webglcontextlost", onLost);
      el.removeEventListener("webglcontextrestored", onRestored);
      glRef.current?.dispose();
      glRef.current = undefined;
    };
  }, [useGl, scheduleDraw]);

  /** Where a click of a drawing tool lands: the snap target under the cursor, or the grid. */
  const snapAt = (w: { x: number; y: number }): SnapTarget => {
    const view = viewRef.current;
    if (!layout || !view || !SNAPPING.includes(tool)) return { x: snapW(w.x), y: snapW(w.y), kind: "grid" };
    const reach = 8 / view.scale;
    const near = { x1: w.x - reach, y1: w.y - reach, x2: w.x + reach, y2: w.y + reach };
    const shapes: LayoutCell["shapes"] = [];
    if (snapModes.vertex || snapModes.edge || snapModes.centerline) {
      for (const [l, list] of shapesByLayer) {
        if (!visible[l] || LAYER[l].kind === "well" || LAYER[l].kind === "implant" || LAYER[l].kind === "marker") continue;
        const ix = shapeIndexByLayer.get(l);
        for (const sh of ix ? ix.query(near) : list) if (sh.x1 <= near.x2 && near.x1 <= sh.x2 && sh.y1 <= near.y2 && near.y1 <= sh.y2) shapes.push(sh);
      }
    }
    const pins = snapModes.pin ? [...layout.terminals.map((t) => ({ x: t.x, y: t.y })), ...layout.pins.map((p) => ({ x: Math.round((p.x1 + p.x2) / 2 / snapStep) * snapStep, y: Math.round((p.y1 + p.y2) / 2 / snapStep) * snapStep }))] : [];
    if (!snapModes.grid && !shapes.length && !pins.length) return { x: Math.round(w.x), y: Math.round(w.y), kind: "grid" };
    return snapPoint(w, { modes: snapModes, reach, step: snapModes.grid ? snapStep : 1, shapes, pins });
  };

  /** DRD: the other nets' halos around the wire from the route's last point to `to`, and the snap that clears them. */
  const routeHalos = (route: ActiveRoute, to: { x: number; y: number }) => {
    if (!layout || !drdNets || !drdOn) return null;
    const last = route.points[route.points.length - 1];
    const pts = manhattanPts(last, to, route.vertFirst);
    const seg = [pts[pts.length - 2], pts[pts.length - 1]];
    const w = routeWidthOn(layout, route.layer);
    const lo = Math.floor(w / 2 / snapStep) * snapStep, hi = w - lo;
    const box = { x1: Math.min(seg[0].x, seg[1].x) - lo, y1: Math.min(seg[0].y, seg[1].y) - lo, x2: Math.max(seg[0].x, seg[1].x) + hi, y2: Math.max(seg[0].y, seg[1].y) + hi };
    const ix = shapeIndexByLayer.get(route.layer);
    const reach = 4 * (layout.rules.minSpacing[route.layer] ?? layout.lambda * 3) + w;
    const candidates = ix ? ix.query(grow(box, reach)) : shapesByLayer.get(route.layer) ?? [];
    const r = drdSnapAndHalos(layout, box, route.layer, route.net || undefined, { nets: drdNets, candidates });
    return r;
  };

  // Imperative draw function, invoked on dependency updates and RAF pointer frames.
  drawRef.current = () => {
    const c = canvas.current;
    if (!c) return;
    // Mask shapes through WebGL2 below, when there are many of them and the browser has it.
    let gl = false;
    if (useGl && glCanvas.current && viewRef.current && layout) {
      if (glRef.current === undefined) glRef.current = LayoutGl.create(glCanvas.current);
      if (glRef.current) {
        try {
          glRef.current.upload(glLayers, glLayers, { x: layout.bbox.x1, y: layout.bbox.y1 });
          glRef.current.draw(viewRef.current, size, glCanvas.current.ownerDocument?.defaultView?.devicePixelRatio || window.devicePixelRatio || 1, palette.sheet, glLayers, (l) => !!visible[l]);
          gl = true;
        } catch {
          glRef.current.dispose();
          glRef.current = null;
        }
      }
    }
    glActive.current = gl;
    drawLayout(c, {
      glShapes: gl,
      context,
      marked,
      halos: halosRef.current,
      snapTarget: snapRef.current,
      selectedPin,
      size,
      palette,
      theme,
      layout,
      view: viewRef.current,
      readOnly,
      cp,
      highlightedNet,
      highlightedDevice,
      selected,
      selectedInstance,
      selectedRef,
      selectedRefs,
      drag: dragRef.current,
      cursor: cursorRef.current,
      visible,
      shapesByLayer,
      shapeIndexByLayer,
      netOfShape,
      ratsnest,
      foundry,
      drc,
      hoverViolation,
      activeRoute,
      rulers,
      draft,
      tool,
      activeLayer,
      pathScale,
      snapW,
      overlay,
    });
  };

  useEffect(() => {
    syncDomOverlays();
    scheduleDraw();
  }, [
    context,
    marked,
    selectedPin,
    glLayers,
    useGl,
    layout,
    size,
    visible,
    highlightedNet,
    highlightedDevice,
    selected,
    selectedInstance,
    selectedRef,
    selectedRefs,
    hoverViolation,
    activeLayer,
    rulers,
    pathScale,
    draft,
    tool,
    cp,
    drc,
    foundry,
    ratsnest,
    activeRoute,
    palette,
    readOnly,
    netOfShape,
    shapesByLayer,
    theme,
    overlay,
    syncDomOverlays,
    scheduleDraw,
  ]);

  const point = (e: React.MouseEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    return { sx: e.clientX - r.left, sy: e.clientY - r.top };
  };

  const hitShape = (x: number, y: number) => {
    if (!layout) return null;
    return pickShapeAt(x, y, shapesByLayer, shapeIndexByLayer, visible, selectable);
  };

  const hitDevice = (x: number, y: number): LayoutDevice | null => {
    if (!layout) return null;
    if (deviceIndex) {
      for (const entry of deviceIndex.query({ x1: x, y1: y, x2: x, y2: y })) {
        if (x >= entry.x1 && x <= entry.x2 && y >= entry.y1 && y <= entry.y2) return entry.device;
      }
      return null;
    }
    for (const d of layout.devices) {
      if (x >= d.bbox.x1 && x <= d.bbox.x2 && y >= d.bbox.y1 && y <= d.bbox.y2) return d;
    }
    return null;
  };

  const hitViolation = (x: number, y: number): DrcViolation | null => {
    const view = viewRef.current;
    if (!view) return null;
    const pad = 6 / view.scale;
    return drc.find((v) => x >= v.bbox.x1 - pad && x <= v.bbox.x2 + pad && y >= v.bbox.y1 - pad && y <= v.bbox.y2 + pad) ?? null;
  };

  /** What a right-click at `w` (nm) acts on; selects it the way a left click would, unless it is already selected. */
  const menuTargetAt = (w: { x: number; y: number }, scale: number): LayoutMenuTarget => {
    if (!layout) return { kind: "empty" };
    const net = (id: string | null | undefined) => (id ? netOfShape.get(id) ?? null : null);
    if (readOnly) {
      const shapeId = hitShape(w.x, w.y);
      return shapeId ? { kind: "shape", id: shapeId, layer: layout.shapes.find((x) => x.id === shapeId)?.layer ?? "MET1", net: net(shapeId) } : { kind: "empty" };
    }
    const v = hitViolation(w.x, w.y);
    if (v) return { kind: "drc", violation: v };
    const pin = pinOrLabelAt(layout, w, 6 / scale);
    if (pin) {
      layoutActions.selectPin(pin);
      return { kind: "pin", pin, net: (pin.kind === "pin" ? layout.pins[pin.index]?.net : layout.labels[pin.index]?.text) ?? null };
    }
    const shapeId = hitShape(w.x, w.y);
    const dev = hitDevice(w.x, w.y);
    const ref = !shapeId && !dev ? refAt(layout, w) : null;
    const inSelection = (shapeId && selected.includes(shapeId)) || (dev && selectedInstance === dev.id) || (ref && selectedRefs.includes(ref.id));
    const selCount = selected.length + selectedRefs.length + (selectedInstance && !selected.length ? 1 : 0);
    if (inSelection && selCount > 1) {
      const devs = new Set(selectionItems(layout, selected).filter((i) => i.kind === "instance").map((i) => i.id));
      // Several shapes of one device are that device.
      if (!(devs.size === 1 && !selectedRefs.length && selected.every((id) => layout.shapes.find((x) => x.id === id)?.device))) return { kind: "multi" };
    }
    if (ref) {
      if (selectedRef !== ref.id) layoutActions.selectRef(ref.id);
      return { kind: "ref", id: ref.id };
    }
    if (shapeId || dev) {
      if (!inSelection) layoutActions.select(shapeId ? [shapeId] : [], dev?.id ?? undefined);
      const shape = shapeId ? layout.shapes.find((x) => x.id === shapeId) : undefined;
      if (dev && (!shape || shape.device === dev.id)) return { kind: "device", id: dev.id, net: net(shapeId) };
      if (shape) return { kind: "shape", id: shape.id, layer: shape.layer, net: net(shape.id) };
    }
    return { kind: "empty" };
  };

  /** Shift+F10 or the Menu key: the menu of the selection, at the pointer when it is on the canvas. */
  const openMenuFromKeys = () => {
    const view = viewRef.current;
    const c = canvas.current;
    if (!view || !c || !layout) return;
    const r = c.getBoundingClientRect();
    const cur = cursorRef.current;
    const sx = cur ? cur.x * view.scale + view.ox : r.width / 2;
    const sy = cur ? view.oy - cur.y * view.scale : r.height / 2;
    const w = toWorld(view, sx, sy);
    const selCount = selected.length + selectedRefs.length;
    const shape = selected.length === 1 ? layout.shapes.find((x) => x.id === selected[0]) : undefined;
    const target: LayoutMenuTarget = readOnly
      ? { kind: "empty" }
      : selCount > 1
        ? { kind: "multi" }
        : selectedRef
          ? { kind: "ref", id: selectedRef }
          : selectedInstance
            ? { kind: "device", id: selectedInstance, net: null }
            : shape
              ? { kind: "shape", id: shape.id, layer: shape.layer, net: netOfShape.get(shape.id) ?? null }
              : selectedPin
                ? { kind: "pin", pin: selectedPin, net: null }
                : { kind: "empty" };
    setCtxMenu({ x: r.left + sx, y: r.top + sy, wx: w.x, wy: w.y, target });
  };
  const openMenuRef = useRef(openMenuFromKeys);
  openMenuRef.current = openMenuFromKeys;
  useEffect(() => {
    const win = ownWin();
    const onKey = (e: KeyboardEvent) => {
      if (!isMenuKey(e) || !wrap.current) return;
      const active = win.document.activeElement as HTMLElement | null;
      const typing = !!active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.tagName === "SELECT" || active.isContentEditable);
      const focusedHere = !!active && (wrap.current.contains(active) || !!wrap.current.closest('[data-layout="workspace"]')?.contains(active));
      if (typing || !(cursorRef.current || focusedHere)) return;
      e.preventDefault();
      openMenuRef.current();
    };
    win.addEventListener("keydown", onKey);
    return () => win.removeEventListener("keydown", onKey);
  }, [ownWin]);

  const commitActiveRoute = (route: ActiveRoute | null) => {
    if (!route || !layout) return;
    commitRouteInMode(route);
    halosRef.current = null;
    setActiveRoute(null);
  };

  const setDragState = (next: DragState | null) => {
    dragRef.current = next;
    syncDomOverlays();
    scheduleDraw();
  };

  /** Starts dragging the shapes `ids` (and the devices any of them stand for), drawn moved until released. */
  const startShapeDrag = (ids: string[], x: number, y: number) => {
    if (!layout || !ids.length) return;
    const ghost = movingShapeIds(layout, selectionItems(layout, ids));
    setDragState({ kind: "moveShapes", ghost, x0: x, y0: y, dx: 0, dy: 0, moved: false });
  };
  /** Starts dragging the selected pin or label when the pointer is on it. */
  const startPinDrag = (w: { x: number; y: number }, x: number, y: number): boolean => {
    const view = viewRef.current;
    if (!layout || !selectedPin || !view) return false;
    const hit = pinOrLabelAt(layout, w, 6 / view.scale);
    if (!hit || hit.kind !== selectedPin.kind || hit.index !== selectedPin.index) return false;
    setDragState({ kind: "movePin", pin: hit, x0: x, y0: y, dx: 0, dy: 0, moved: false });
    return true;
  };

  const onDown = (e: React.MouseEvent) => {
    if (ctxMenu) setCtxMenu(null);
    const view = viewRef.current;
    if (!view) return;
    const { sx, sy } = point(e);
    const w = toWorld(view, sx, sy);
    const sp = snapAt(w);
    const x = sp.x, y = sp.y;

    // Middle/right button pans (right click without drag opens context menu on mouseup)
    if (e.button === 1 || e.button === 2) {
      setDragState({ kind: "pan", sx, sy, ov: { ...view }, right: e.button === 2, moved: false });
      return;
    }
    // Zoom to box: the tool, or Alt+Shift+drag with any tool (read-only previews too).
    if (tool === "zoombox" || (e.altKey && e.shiftKey)) {
      setDragState({ kind: "zoombox", a: { x: w.x, y: w.y }, b: { x: w.x, y: w.y } });
      return;
    }
    if (readOnly) {
      setDragState({ kind: "pan", sx, sy, ov: { ...view } });
      return;
    }

    // Route tool: click-to-route Manhattan segments
    if (tool === "route" && layout) {
      // Shield: one click on a routed wire shields its net.
      if (routeMode === "shield") {
        layoutActions.shieldAt({ x: w.x, y: w.y });
        return;
      }
      if (!activeRoute) {
        const netMap = analysis?.ex.netOfShape ?? (totalShapes < 2000 ? layoutExtraction(layout).ex.netOfShape : netOfShape);
        const hit = pickRouteTargetAt(x, y, activeLayer, shapesByLayer, shapeIndexByLayer, netMap);
        const term = layout.terminals.find((t) => Math.hypot(t.x - x, t.y - y) <= 4 * layout.lambda);
        const net = term?.net ?? (hit?.net && !/^net\d+$/.test(hit.net) ? hit.net : "");
        const startLayer = term?.layer ?? hit?.layer ?? activeLayer;
        setActiveRoute({
          net,
          startLayer,
          runs: [],
          layer: activeLayer,
          points: [{ x, y }],
          vertFirst: false,
        });
      } else if (routeMode === "assisted") {
        // Assisted: the second click is the end; the A* router finds the way.
        layoutActions.assistedRoute(activeRoute.points[0], { x, y }, activeRoute.net || undefined);
        halosRef.current = null;
        setActiveRoute(null);
      } else {
        const last = activeRoute.points[activeRoute.points.length - 1];
        // DRD: a corner placed too close to another net moves out to exactly the minimum spacing.
        const d = drdOn ? routeHalos(activeRoute, { x, y }) : null;
        const tx = d?.snapped && !d.violations.length ? x + d.dx : x, ty = d?.snapped && !d.violations.length ? y + d.dy : y;
        const seg = manhattanPts(last, { x: tx, y: ty }, activeRoute.vertFirst);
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

    // Tap tool: a click places one tap, a drag a row
    if (tool === "tap") {
      setDragState({ kind: "tap", a: { x, y }, b: { x, y }, sx: e.clientX, sy: e.clientY });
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
      const found = pick(selected) ?? (hitId ? pick([hitId]) : null);
      if (found) {
        const ids = selected.includes(found.s.id) ? selected : [found.s.id];
        if (ids !== selected) layoutActions.select(ids, null);
        setDragState({ kind: "stretch", ids, edge: found.edge, x0: x, y0: y, d: 0 });
      } else if (hitId) layoutActions.select([hitId], null);
      else layoutActions.select([], null);
      return;
    }

    // Chop: drag a box across the selected shapes
    if (tool === "chop") {
      setDragState({ kind: "chop", x, y, cx: x, cy: y });
      return;
    }

    // Pin: drag a box (a click selects the pin or label there)
    if (tool === "pin") {
      setDragState({ kind: "pinbox", x, y, cx: x, cy: y });
      return;
    }

    // Label: a click places one (or selects the one there)
    if (tool === "label") {
      layoutActions.addLabelAt({ x, y });
      return;
    }

    // Mark Net: trace the net under the cursor (Shift adds another)
    if (tool === "marknet") {
      layoutActions.markNetAt({ x: w.x, y: w.y }, e.shiftKey);
      return;
    }

    // Ruler tool
    if (tool === "ruler") {
      setDragState({ kind: "ruler", a: { x, y }, b: { x, y } });
      return;
    }

    // Rect tool
    if (tool === "rect") {
      setDragState({ kind: "rect", x, y, cx: x, cy: y });
      return;
    }

    // Move tool: grab device instance and drag
    if (tool === "move") {
      if (startPinDrag(w, x, y)) return;
      const shapeId = hitShape(w.x, w.y);
      const dev = hitDevice(w.x, w.y);
      // A wire, via, rectangle or polygon of no device moves as a shape (with the rest of the selection when it is in it).
      if (shapeId && layout && (selectionItems(layout, [shapeId])[0]?.kind === "shape" || !dev)) {
        const ids = selected.includes(shapeId) ? selected : [shapeId];
        if (ids !== selected) layoutActions.select(ids, null);
        startShapeDrag(ids, x, y);
        return;
      }
      const ref = !dev && layout ? refAt(layout, w) : null;
      if (dev) {
        layoutActions.select([], dev.id);
        setDragState({ kind: "move", instId: dev.id, x0: x, y0: y, dx: 0, dy: 0, moved: false });
      } else if (ref) {
        layoutActions.selectRef(ref.id);
        setDragState({ kind: "moveRef", ref: ref.id, x0: x, y0: y, dx: 0, dy: 0, moved: false });
      } else {
        setDragState({ kind: "pan", sx, sy, ov: { ...view } });
      }
      return;
    }

    // Select tool
    if (!e.shiftKey && !e.altKey && startPinDrag(w, x, y)) return;
    const shapeId = hitShape(w.x, w.y);
    const dev = hitDevice(w.x, w.y);
    // A placed sub-cell is picked as a whole: select it and drag to move it.
    const ref = !shapeId && !dev && layout ? refAt(layout, w) : null;
    if (ref) {
      // Shift+click adds a placed cell to the selection (or takes it out), for align and distribute.
      if (e.shiftKey) {
        layoutActions.selectRef(ref.id, true);
        return;
      }
      layoutActions.selectRef(ref.id);
      setDragState({ kind: "moveRef", ref: ref.id, x0: x, y0: y, dx: 0, dy: 0, moved: false });
      return;
    }
    if (!shapeId && !dev) {
      if (!e.shiftKey) {
        layoutActions.select([], null);
        clearHighlight();
      }
      // Dragging on empty space selects everything inside the box (middle or right button pans).
      setDragState({ kind: "area", a: { x: w.x, y: w.y }, b: { x: w.x, y: w.y }, add: e.shiftKey, sx, sy, moved: false });
      return;
    }

    // Alt+click or Shift+click on a net plots v(net) in Waveforms!
    if ((e.altKey || e.shiftKey) && shapeId && layout) {
      const shape = layout.shapes.find((s) => s.id === shapeId);
      const rawNet = netOfShape.get(shapeId) ?? shape?.net;
      if (rawNet && rawNet !== "0" && !/^net\d+$/.test(rawNet)) {
        highlightNet(rawNet);
        actions.plotNet(rawNet);
        const stack = useApp.getState().hierarchyStack;
        if (!stack.length && !rawNet.includes("/")) actions.toast(`Probing v(${rawNet}) in Waveforms`);
        return;
      }
    }

    // A free shape (wire, via, rectangle, polygon) drags the selection it is in; a device's own shape drags the device.
    const freeShape = !!shapeId && !!layout && (selectionItems(layout, [shapeId])[0]?.kind === "shape" || !dev);
    if (shapeId) {
      const keep = !e.shiftKey && selected.includes(shapeId) && selected.length > 1;
      const nextSel = e.shiftKey ? [...new Set([...selected, shapeId])] : keep ? selected : [shapeId];
      if (!keep) layoutActions.select(nextSel, dev?.id ?? undefined);
      if (freeShape) startShapeDrag(nextSel, x, y);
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
    if (dev && !freeShape) {
      setDragState({ kind: "move", instId: dev.id, x0: x, y0: y, dx: 0, dy: 0, moved: false });
    }
  };

  const onMove = (e: React.MouseEvent) => {
    const view = viewRef.current;
    if (!view) return;
    const { sx, sy } = point(e);
    const w = toWorld(view, sx, sy);
    cursorRef.current = { x: w.x, y: w.y };
    layoutPointer.at = { x: w.x, y: w.y };
    const drag = dragRef.current;
    if (drag?.kind === "pan") {
      const moved = drag.moved || Math.hypot(sx - drag.sx, sy - drag.sy) > 4;
      dragRef.current = { ...drag, moved };
      viewRef.current = { ...drag.ov, ox: drag.ov.ox + (sx - drag.sx), oy: drag.ov.oy + (sy - drag.sy) };
      syncDomOverlays();
      scheduleDraw();
      return;
    }
    if (drag?.kind === "move" || drag?.kind === "moveRef" || drag?.kind === "moveShapes" || drag?.kind === "movePin") {
      const dx = snapW(w.x) - drag.x0;
      const dy = snapW(w.y) - drag.y0;
      dragRef.current = { ...drag, dx, dy, moved: drag.moved || dx !== 0 || dy !== 0 };
      syncDomOverlays();
      scheduleDraw();
      return;
    }
    if (drag?.kind === "rect" || drag?.kind === "chop" || drag?.kind === "pinbox") {
      const t = snapAt(w);
      snapRef.current = t;
      dragRef.current = { ...drag, cx: t.x, cy: t.y };
      // DRD while drawing a rectangle: the other nets' halos on the active layer, and the box snapped clear of them.
      if (drag.kind === "rect" && drdOn && drdNets && layout && LAYER[activeLayer].kind === "metal") {
        const box = { x1: Math.min(drag.x, t.x), y1: Math.min(drag.y, t.y), x2: Math.max(drag.x, t.x), y2: Math.max(drag.y, t.y) };
        if (box.x2 > box.x1 && box.y2 > box.y1) {
          const ix = shapeIndexByLayer.get(activeLayer);
          const r = drdSnapAndHalos(layout, box, activeLayer, undefined, { nets: drdNets, candidates: ix ? ix.query(grow(box, 4 * (layout.rules.minSpacing[activeLayer] ?? 0))) : shapesByLayer.get(activeLayer) ?? [], snapNm: 0 });
          halosRef.current = r.halos.length ? { halos: r.halos, box, clear: !r.violations.length } : null;
        }
      }
      updateHud(sx, sy);
      syncDomOverlays();
      scheduleDraw();
      return;
    }
    if (drag?.kind === "tap") {
      const t = snapAt(w);
      snapRef.current = t;
      // A row runs the longer way from where the drag started.
      const b = Math.abs(t.x - drag.a.x) >= Math.abs(t.y - drag.a.y) ? { x: t.x, y: drag.a.y } : { x: drag.a.x, y: t.y };
      dragRef.current = { ...drag, b };
      syncDomOverlays();
      scheduleDraw();
      return;
    }
    if (drag?.kind === "ruler") {
      const t = snapAt(w);
      snapRef.current = t;
      dragRef.current = { ...drag, b: { x: t.x, y: t.y } };
      syncDomOverlays();
      scheduleDraw();
      return;
    }
    if (drag?.kind === "zoombox") {
      dragRef.current = { ...drag, b: { x: w.x, y: w.y } };
      syncDomOverlays();
      scheduleDraw();
      return;
    }
    if (drag?.kind === "area") {
      dragRef.current = { ...drag, b: { x: w.x, y: w.y }, moved: drag.moved || Math.hypot(sx - drag.sx, sy - drag.sy) > 4 };
      syncDomOverlays();
      scheduleDraw();
      return;
    }
    if (drag?.kind === "stretch") {
      dragRef.current = { ...drag, d: drag.edge === "left" || drag.edge === "right" ? snapW(w.x) - drag.x0 : snapW(w.y) - drag.y0 };
      syncDomOverlays();
      scheduleDraw();
      return;
    }
    const v = hitViolation(w.x, w.y);
    if (v) {
      hoverRef.current = { sx, sy, text: `${v.message}\n${v.fix}` };
      layoutActions.hoverViolation(v.id);
    } else {
      // Over a heatmap: the shape's exact figure.
      const hot = overlayHit(overlay, w.x, w.y);
      hoverRef.current = hot ? { sx, sy, text: hot.text } : null;
      layoutActions.hoverViolation(null);
    }
    // Snap marker, DRD halos and the HUD while drawing
    const prevSnap = snapRef.current;
    snapRef.current = SNAPPING.includes(tool) ? snapAt(w) : null;
    if (activeRoute && tool === "route" && routeMode !== "assisted" && routeMode !== "shield") {
      const r = routeHalos(activeRoute, snapRef.current ?? { x: snapW(w.x), y: snapW(w.y) });
      halosRef.current = r && r.halos.length ? { halos: r.halos, box: r.box, clear: !r.violations.length } : null;
    } else if (halosRef.current) halosRef.current = null;
    updateHud(sx, sy);
    syncDomOverlays();
    const snapMoved = prevSnap?.x !== snapRef.current?.x || prevSnap?.y !== snapRef.current?.y || prevSnap?.kind !== snapRef.current?.kind;
    if (activeRoute || snapMoved || (draft.length && (tool === "polygon" || tool === "path"))) scheduleDraw();
  };

  /** The routing HUD near the cursor: Δx, Δy, length, width, and the wire's estimated R and C. */
  const updateHud = (sx: number, sy: number) => {
    const el = hudRef.current;
    if (!el) return;
    const cur = cursorRef.current;
    let lines: string[] | null = null;
    if (layout && cur) {
      const t = snapRef.current ?? { x: snapW(cur.x), y: snapW(cur.y) };
      if (activeRoute && tool === "route") {
        const last = activeRoute.points[activeRoute.points.length - 1];
        const run = activeRoute.points.slice(1).reduce((a, p, i) => a + Math.abs(p.x - activeRoute.points[i].x) + Math.abs(p.y - activeRoute.points[i].y), 0);
        const len = run + Math.abs(t.x - last.x) + Math.abs(t.y - last.y);
        lines = hudLines(last, t, activeRoute.layer, routeWidthOn(layout, activeRoute.layer), tech, len);
        // The live spec budget: what this wire would do to the specs and the matched pairs.
        const w = wireParasitics(tech, activeRoute.layer, len, routeWidthOn(layout, activeRoute.layer));
        lines.push(...previewWarnings(activeRoute.net ? { net: activeRoute.net, deltaC_F: w.c * 1e-15, deltaR_Ohm: w.r } : null));
      } else if (draft.length && tool === "path") {
        const last = draft[draft.length - 1];
        lines = hudLines(last, t, activeLayer, Math.ceil(((layout.rules.minWidth[activeLayer] ?? 3 * layout.lambda) * pathScale) / snapStep) * snapStep, tech);
      } else {
        const d = dragRef.current;
        if (d && (d.kind === "rect" || d.kind === "chop" || d.kind === "pinbox")) lines = [`${fmtUm(Math.abs(d.cx - d.x))} × ${fmtUm(Math.abs(d.cy - d.y))}`];
      }
    }
    if (!lines) {
      previewWarnings(null);
      el.style.display = "none";
      return;
    }
    el.style.display = "";
    el.style.left = `${sx + 18}px`;
    el.style.top = `${sy + 18}px`;
    const text = lines.join("\n");
    if (el.textContent !== text) el.textContent = text;
  };

  const onUp = (e: React.MouseEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (drag.kind === "pan" && drag.right && !drag.moved && layout) {
      viewRef.current = drag.ov;
      const { sx, sy } = point(e);
      const w = toWorld(drag.ov, sx, sy);
      setCtxMenu({ x: e.clientX, y: e.clientY, wx: w.x, wy: w.y, target: menuTargetAt(w, drag.ov.scale) });
    } else if (drag.kind === "rect") layoutActions.addRect({ x1: drag.x, y1: drag.y, x2: drag.cx, y2: drag.cy });
    else if (drag.kind === "chop") {
      if (drag.x !== drag.cx && drag.y !== drag.cy) layoutActions.chop({ x1: drag.x, y1: drag.y, x2: drag.cx, y2: drag.cy });
    } else if (drag.kind === "pinbox") {
      if (drag.x !== drag.cx && drag.y !== drag.cy) layoutActions.addPinBox({ x1: Math.min(drag.x, drag.cx), y1: Math.min(drag.y, drag.cy), x2: Math.max(drag.x, drag.cx), y2: Math.max(drag.y, drag.cy) });
      else if (layout) layoutActions.selectPin(pinOrLabelAt(layout, { x: drag.x, y: drag.y }, 6 / (viewRef.current?.scale ?? 1)));
    }
    else if (drag.kind === "move" && drag.moved) layoutActions.moveInstance(drag.instId, drag.dx, drag.dy);
    else if (drag.kind === "moveRef" && drag.moved) layoutActions.moveRef(drag.ref, drag.dx, drag.dy);
    else if ((drag.kind === "moveShapes" || drag.kind === "movePin") && drag.moved) layoutActions.moveSelection(drag.dx, drag.dy);
    else if (drag.kind === "ruler") layoutActions.addRuler(drag.a, drag.b);
    else if (drag.kind === "tap") {
      // A few pixels of jitter is still a click.
      const dragged = Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4 && (drag.a.x !== drag.b.x || drag.a.y !== drag.b.y);
      layoutActions.placeTap(drag.a, dragged ? drag.b : undefined);
    }
    else if (drag.kind === "zoombox" && viewRef.current) {
      const box = { x1: Math.min(drag.a.x, drag.b.x), y1: Math.min(drag.a.y, drag.b.y), x2: Math.max(drag.a.x, drag.b.x), y2: Math.max(drag.a.y, drag.b.y) };
      const next = zoomBoxView(box, size.w, size.h, viewRef.current);
      if (next) {
        viewRef.current = next;
        syncDomOverlays();
        scheduleDraw();
      }
      // The tool zooms once, then hands back to Select.
      if (tool === "zoombox") layoutActions.setTool("select");
    }
    else if (drag.kind === "area" && drag.moved) layoutActions.selectArea({ x1: Math.min(drag.a.x, drag.b.x), y1: Math.min(drag.a.y, drag.b.y), x2: Math.max(drag.a.x, drag.b.x), y2: Math.max(drag.a.y, drag.b.y) }, drag.add);
    else if (drag.kind === "stretch" && drag.d) layoutActions.stretch(drag.ids, drag.edge, drag.d);
    halosRef.current = null;
    if (hudRef.current) hudRef.current.style.display = "none";
    setDragState(null);
  };

  const onDoubleClick = () => {
    if (tool === "route" && activeRoute) {
      commitActiveRoute(activeRoute);
    }
    if (tool === "polygon" || tool === "path") layoutActions.finishDraft();
  };

  const onWheel = (e: React.WheelEvent) => {
    if (ctxMenu) setCtxMenu(null);
    const view = viewRef.current;
    if (!view) return;
    const { sx, sy } = point(e);
    const f = Math.exp(-e.deltaY * 0.0015);
    const w = toWorld(view, sx, sy);
    const scale = Math.min(50, Math.max(1e-5, view.scale * f));
    viewRef.current = { scale, ox: sx - w.x * scale, oy: sy + w.y * scale };
    scheduleDraw();
  };

  const drawOpts = useMemo<LayoutDrawOptions>(() => ({ viaFrom, viaTo, pathScale, arrayOpen: false, rows: 1, cols: 2, pitchX: 0, pitchY: 0 }), [viaFrom, viaTo, pathScale]);

  return (
    <div className="si-canvas" ref={wrap} onContextMenu={(e) => e.preventDefault()}>
      {useGl && <canvas ref={glCanvas} className="si-gl" style={{ width: size.w, height: size.h }} aria-hidden data-layout="canvas-gl" />}
      <canvas
        ref={canvas}
        className={useGl ? "si-overlay" : undefined}
        style={{ width: size.w, height: size.h }}
        onMouseDown={onDown}
        onMouseMove={onMove}
        onMouseUp={onUp}
        onDoubleClick={onDoubleClick}
        onMouseLeave={() => {
          hoverRef.current = null;
          cursorRef.current = null;
          layoutPointer.at = null;
          snapRef.current = null;
          if (hudRef.current) hudRef.current.style.display = "none";
          syncDomOverlays();
          if (activeRoute || (draft.length && (tool === "polygon" || tool === "path"))) scheduleDraw();
        }}
        onWheel={onWheel}
        data-layout="canvas"
      />
      {!layout && <div className="si-empty">No layout yet.</div>}
      <div ref={tipRef} className="si-tip" style={{ display: "none" }} />
      {!readOnly && hints && tool === "route" && (
        <div className="si-route-hint">
          {activeRoute
            ? routeMode === "assisted"
              ? `Assisted route of ${activeRoute.net || "the net"}: click end · Esc cancels`
              : `Routing ${activeRoute.net || "net"} on ${activeRoute.layer} · Space flips elbow · 1–7 metal+via · Enter/dbl-click finishes`
            : routeMode === "shield"
              ? "Shield: click a routed wire to add shield wires"
              : `Route (${activeLayer}, ${routeMode}): click to start · 1–7 switches metal`}
        </div>
      )}
      {!readOnly && hints && TOOL_HINT[tool] && <div className="si-route-hint" data-layout="tool-hint">{TOOL_HINT[tool]!(activeLayer, drawOpts)}</div>}
      <div ref={hudRef} className="si-hud" style={{ display: "none" }} data-layout="hud" />
      {!readOnly && layout && overlayMode !== "none" && <HeatLegend mode={overlayMode} overlay={overlay} />}
      {ctxMenu && layout && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          label="Layout"
          data={{ "data-layout": "ctx-menu", "data-target": ctxMenu.target.kind }}
          doc={wrap.current?.ownerDocument}
          items={layoutMenuItems(ctxMenu.target, { layout, at: { x: ctxMenu.wx, y: ctxMenu.wy }, readOnly: !!readOnly })}
          onClose={() => setCtxMenu(null)}
        />
      )}
    </div>
  );
}

const OVERLAY_LABEL: Record<OverlayMode, string> = { none: "No overlay", ir: "IR drop", em: "EM current density", impact: "Parasitic impact" };

/** When an overlay is active, its colour bar (min → limit or worst) and the jump to the worst place. */
function HeatLegend({ mode, overlay }: { mode: OverlayMode; overlay: Overlay | null }) {
  const busy = usePexTools((s) => s.heatBusy);
  return (
    <div className="si-heat" data-layout="overlay" onMouseDown={(e) => e.stopPropagation()}>
      <div className="si-heat-head">
        <span>{OVERLAY_LABEL[mode]}</span>
        <button className="x" title="Clear overlay" aria-label="Close overlay" onClick={() => pexTools.setOverlay("none")}>×</button>
      </div>
      {!overlay && <div className="si-heat-note">{busy ? "Solving the operating point…" : mode === "impact" ? "Rank nets by spec impact (PEX drawer) to see this." : "Compute IR drop & EM (PEX drawer) to see this."}</div>}
      {overlay && (
        <>
          <div className="si-heat-bar" style={{ background: heatGradient() }} />
          <div className="si-heat-scale"><span>{overlay.legend.min}</span><span>{overlay.legend.max}</span></div>
          {overlay.over > 0 && <div className="si-heat-over">{overlay.over} over the limit</div>}
          {overlay.legend.note && <div className="si-heat-note">{overlay.legend.note}</div>}
          {overlay.hotspot && <button className="link small" data-layout="overlay-worst" title={overlay.hotspot.text} onClick={() => pexTools.zoomTo(overlay.hotspot!.x, overlay.hotspot!.y)}>Zoom to worst</button>}
        </>
      )}
    </div>
  );
}

/**
 * Commits a route drawn by hand in the routing mode chosen: as drawn (manual), with its mirror
 * image on the partner net (symmetric), or as the centre line of a differential pair or a bus
 * (each net offset at the parallel pitch). Each is one undo step.
 */
export function commitRouteInMode(route: ActiveRoute) {
  const segs = routeSegmentsOf(route);
  if (!segs.length) return;
  const mode = useLayout.getState().routeMode;
  if (mode === "symmetric") layoutActions.commitSymmetric(segs);
  else if (mode === "diffpair" || mode === "bus") {
    const points = [...route.runs.flatMap((r) => r.points), ...route.points].filter((p, i, a) => i === 0 || p.x !== a[i - 1].x || p.y !== a[i - 1].y);
    layoutActions.routeAlong(points, route.layer, route.net, route.startLayer);
  } else layoutActions.commitRoute(segs);
}

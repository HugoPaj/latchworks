// The layout canvas: a Canvas2D view of one layout with pan and zoom, and interactive editing
// (select, move, route, ruler, rectangle, polygon, path, via, stretch) through the layout store.
// Drawing is in layout-draw.ts; the view transform and drag state in layout-view.ts.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flattenLayout, LAYER, type DrcViolation, type LayerName, type LayoutCell, type LayoutDevice, type RouteSegmentOptions } from "../../../core/layout.ts";
import { SpatialIndex } from "../../../core/layout-spatial.ts";
import { nearestEdge } from "../../../core/layout-edit.ts";
import { refAt } from "../../../core/layout-hierarchy.ts";
import { clearHighlight, highlightDevice, highlightNet, highlightNetAndDevice, requestPlotSignal } from "../model/crossprobe.ts";
import { useCrossProbe } from "../model/use-crossprobe.ts";
import { layoutActions, layoutExtraction, useLayout, type LayoutDrawOptions, type LayoutTool } from "../model/layout-store.ts";
import { actions, useApp } from "../store.ts";
import { drawLayout } from "./layout-draw.ts";
import { emOverlay, heatGradient, impactOverlay, irOverlay, overlayHit, type Overlay } from "./layout-overlay.ts";
import { pexTools, usePexTools, type OverlayMode } from "../model/pex-tools.ts";
import { ALL_LAYERS_VISIBLE, fitView, fmtUm, freshFindings, LAYER_ORDER, manhattanPts, toWorld, TOOL_HINT, type ActiveRoute, type DragState, type View } from "./layout-view.ts";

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
}

/** Canvas2D view of a layout: pan / zoom, GDS layers, ratsnest, rulers, DRC markers, interactive editing. */
export function LayoutCanvas({ layout, readOnly, activeRoute: extRoute, setActiveRoute: setExtRoute }: LayoutCanvasProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const coordsRef = useRef<HTMLDivElement>(null);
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
  const highlightedNet = useLayout((s) => s.highlightedNet);
  const highlightedDevice = useLayout((s) => s.highlightedDevice);
  const hoverViolation = useLayout((s) => s.hoverViolation);
  const activeLayer = useLayout((s) => s.activeLayer);
  const rulers = useLayout((s) => s.rulers);
  const pathScale = useLayout((s) => s.draw.pathScale);
  const viaFrom = useLayout((s) => s.draw.viaFrom);
  const viaTo = useLayout((s) => s.draw.viaTo);

  const cp = useCrossProbe();
  const theme = useApp((s) => s.theme);
  const visible = readOnly ? ALL_LAYERS_VISIBLE : storeVisible;
  const tool: LayoutTool = readOnly ? "select" : storeTool;
  const drc = readOnly ? [] : storeDrc;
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
  const ratsnest = useMemo(() => (layout && !readOnly && showRatsnest ? layoutExtraction(layout).ratsnest : []), [layout, readOnly, showRatsnest]);
  const netOfShape = useMemo(() => (layout ? layoutExtraction(layout).ex.netOfShape : new Map<string, string>()), [layout]);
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

  const palette = useMemo(() => ({
    sheet: cssVar("--sheet", "#fbfbfc"),
    grid: cssVar("--grid", "#d5d8de"),
    select: cssVar("--select", "#e0660b"),
    accent: cssVar("--accent", "#4f5bd5"),
    ink: cssVar("--ink", "#1b1f27"),
    panel: cssVar("--panel", "#ffffff"),
    error: cssVar("--error", "#d1343f"),
  }), [theme]);

  const scheduleDraw = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      drawRef.current();
    });
  }, []);

  useEffect(() => () => {
    // Clear the id too: StrictMode runs this cleanup and mounts again, and a stale id would make
    // scheduleDraw think a frame is pending forever (the canvas would never draw).
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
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
    const coords = coordsRef.current;
    const cur = cursorRef.current;
    if (coords) {
      if (cur && layout) {
        coords.style.display = "";
        coords.textContent = `${fmtUm(cur.x)}, ${fmtUm(cur.y)}`;
      } else {
        coords.style.display = "none";
      }
    }
    const c = canvas.current;
    if (c) {
      const drag = dragRef.current;
      c.style.cursor =
        drag?.kind === "pan"
          ? "grabbing"
          : drag?.kind === "stretch"
            ? drag.edge === "left" || drag.edge === "right" ? "ew-resize" : "ns-resize"
            : drag?.kind === "move" || drag?.kind === "moveRef"
              ? "move"
              : tool === "move"
                ? "grab"
                : tool === "select"
                  ? "default"
                  : "crosshair";
    }
  }, [layout, tool]);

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
  const lastLayoutName = useRef<string | null>(null);
  const autoView = useRef<View | null>(null);
  useEffect(() => {
    if (!layout) return;
    if (!readOnly && zoomBox) {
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
  }, [zoomN, readOnly ? layout : null]);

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
  }, [readOnly]);

  // Imperative draw function, invoked on dependency updates and RAF pointer frames.
  drawRef.current = () => {
    const c = canvas.current;
    if (!c) return;
    drawLayout(c, {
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
    layout,
    size,
    visible,
    highlightedNet,
    highlightedDevice,
    selected,
    selectedInstance,
    selectedRef,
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
    let best: { id: string; area: number; order: number } | null = null;
    for (const s of layout.shapes) {
      if (!visible[s.layer] || LAYER[s.layer].kind === "implant" || LAYER[s.layer].kind === "well" || s.layer === "BOUNDARY") continue;
      if (x < s.x1 || x > s.x2 || y < s.y1 || y > s.y2) continue;
      const area = (s.x2 - s.x1) * (s.y2 - s.y1);
      const o = LAYER_ORDER.get(s.layer) ?? 0;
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
    const view = viewRef.current;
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

  const setDragState = (next: DragState | null) => {
    dragRef.current = next;
    syncDomOverlays();
    scheduleDraw();
  };

  const onDown = (e: React.MouseEvent) => {
    const view = viewRef.current;
    if (!view) return;
    const { sx, sy } = point(e);
    const w = toWorld(view, sx, sy);
    const x = snapW(w.x), y = snapW(w.y);

    // Middle/right button always pans
    if (e.button === 1 || e.button === 2) {
      setDragState({ kind: "pan", sx, sy, ov: { ...view } });
      return;
    }
    if (readOnly) {
      setDragState({ kind: "pan", sx, sy, ov: { ...view } });
      return;
    }

    // Route tool: click-to-route Manhattan segments
    if (tool === "route" && layout) {
      if (!activeRoute) {
        const { ex } = layoutExtraction(layout);
        const hit = ex.pieces.find((p) => (p.layer === activeLayer || p.layer === "MET1" || p.layer === "MET2" || p.layer === "MET3" || p.layer === "POLY") && x >= p.box.x1 && x <= p.box.x2 && y >= p.box.y1 && y <= p.box.y2);
        const term = layout.terminals.find((t) => Math.hypot(t.x - x, t.y - y) <= 4 * layout.lambda);
        const net = term?.net ?? (hit && !/^net\d+$/.test(hit.net) ? hit.net : "");
        const startLayer = term?.layer ?? hit?.layer ?? activeLayer;
        setActiveRoute({
          net,
          startLayer,
          runs: [],
          layer: activeLayer,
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
      const found = pick(selected) ?? (hitId ? pick([hitId]) : null);
      if (found) {
        const ids = selected.includes(found.s.id) ? selected : [found.s.id];
        if (ids !== selected) layoutActions.select(ids, null);
        setDragState({ kind: "stretch", ids, edge: found.edge, x0: x, y0: y, d: 0 });
      } else if (hitId) layoutActions.select([hitId], null);
      else layoutActions.select([], null);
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
      const dev = hitDevice(w.x, w.y);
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
    const shapeId = hitShape(w.x, w.y);
    const dev = hitDevice(w.x, w.y);
    // A placed sub-cell is picked as a whole: select it and drag to move it.
    const ref = !shapeId && !dev && layout ? refAt(layout, w) : null;
    if (ref) {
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
        requestPlotSignal(`v(${rawNet})`);
        actions.toast(`Probing v(${rawNet}) in Waveforms`);
        return;
      }
    }

    if (shapeId) {
      layoutActions.select(e.shiftKey ? [...new Set([...selected, shapeId])] : [shapeId], dev?.id ?? undefined);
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
      setDragState({ kind: "move", instId: dev.id, x0: x, y0: y, dx: 0, dy: 0, moved: false });
    }
  };

  const onMove = (e: React.MouseEvent) => {
    const view = viewRef.current;
    if (!view) return;
    const { sx, sy } = point(e);
    const w = toWorld(view, sx, sy);
    cursorRef.current = { x: w.x, y: w.y };
    const drag = dragRef.current;
    if (drag?.kind === "pan") {
      viewRef.current = { ...drag.ov, ox: drag.ov.ox + (sx - drag.sx), oy: drag.ov.oy + (sy - drag.sy) };
      syncDomOverlays();
      scheduleDraw();
      return;
    }
    if (drag?.kind === "move" || drag?.kind === "moveRef") {
      const dx = snapW(w.x) - drag.x0;
      const dy = snapW(w.y) - drag.y0;
      dragRef.current = { ...drag, dx, dy, moved: drag.moved || dx !== 0 || dy !== 0 };
      syncDomOverlays();
      scheduleDraw();
      return;
    }
    if (drag?.kind === "rect") {
      dragRef.current = { ...drag, cx: snapW(w.x), cy: snapW(w.y) };
      syncDomOverlays();
      scheduleDraw();
      return;
    }
    if (drag?.kind === "ruler") {
      dragRef.current = { ...drag, b: { x: snapW(w.x), y: snapW(w.y) } };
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
    syncDomOverlays();
    if (activeRoute || (draft.length && (tool === "polygon" || tool === "path"))) scheduleDraw();
  };

  const onUp = () => {
    const drag = dragRef.current;
    if (!drag) return;
    if (drag.kind === "rect") layoutActions.addRect({ x1: drag.x, y1: drag.y, x2: drag.cx, y2: drag.cy });
    else if (drag.kind === "move" && drag.moved) layoutActions.moveInstance(drag.instId, drag.dx, drag.dy);
    else if (drag.kind === "moveRef" && drag.moved) layoutActions.moveRef(drag.ref, drag.dx, drag.dy);
    else if (drag.kind === "ruler") layoutActions.addRuler(drag.a, drag.b);
    else if (drag.kind === "area" && drag.moved) layoutActions.selectArea({ x1: Math.min(drag.a.x, drag.b.x), y1: Math.min(drag.a.y, drag.b.y), x2: Math.max(drag.a.x, drag.b.x), y2: Math.max(drag.a.y, drag.b.y) }, drag.add);
    else if (drag.kind === "stretch" && drag.d) layoutActions.stretch(drag.ids, drag.edge, drag.d);
    setDragState(null);
  };

  const onDoubleClick = () => {
    if (tool === "route" && activeRoute) {
      commitActiveRoute(activeRoute);
    }
    if (tool === "polygon" || tool === "path") layoutActions.finishDraft();
  };

  const onWheel = (e: React.WheelEvent) => {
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
      <canvas
        ref={canvas}
        style={{ width: size.w, height: size.h }}
        onMouseDown={onDown}
        onMouseMove={onMove}
        onMouseUp={onUp}
        onDoubleClick={onDoubleClick}
        onMouseLeave={() => {
          hoverRef.current = null;
          cursorRef.current = null;
          syncDomOverlays();
          if (activeRoute || (draft.length && (tool === "polygon" || tool === "path"))) scheduleDraw();
        }}
        onWheel={onWheel}
        data-layout="canvas"
      />
      {!layout && <div className="si-empty">No layout yet.</div>}
      <div ref={tipRef} className="si-tip" style={{ display: "none" }} />
      {!readOnly && tool === "route" && (
        <div className="si-route-hint">
          {activeRoute
            ? `Routing ${activeRoute.net || "net"} on ${activeRoute.layer} · Space flips elbow · 1/2/3 switches metal + via · Enter / dbl-click finishes · Esc cancels`
            : `Route (${activeLayer}): click to start · 1/2/3 switches MET1/MET2/MET3`}
        </div>
      )}
      {!readOnly && TOOL_HINT[tool] && <div className="si-route-hint" data-layout="tool-hint">{TOOL_HINT[tool]!(activeLayer, drawOpts)}</div>}
      <div ref={coordsRef} className="si-coords" style={{ display: "none" }} />
      {!readOnly && layout && <HeatLegend mode={overlayMode} overlay={overlay} />}
    </div>
  );
}

const OVERLAY_LABEL: Record<OverlayMode, string> = { none: "No overlay", ir: "IR drop", em: "EM current density", impact: "Parasitic impact" };

/** The overlay picker and, with an overlay on, its colour bar (min → limit or worst) and the jump to the worst place. */
function HeatLegend({ mode, overlay }: { mode: OverlayMode; overlay: Overlay | null }) {
  const busy = usePexTools((s) => s.heatBusy);
  return (
    <div className="si-heat" data-layout="overlay" onMouseDown={(e) => e.stopPropagation()}>
      <select aria-label="Heatmap overlay" value={mode} data-layout="overlay-mode" onChange={(e) => pexTools.setOverlay(e.target.value as OverlayMode)}>
        {(Object.keys(OVERLAY_LABEL) as OverlayMode[]).map((m) => <option key={m} value={m}>{OVERLAY_LABEL[m]}</option>)}
      </select>
      {mode !== "none" && !overlay && <div className="si-heat-note">{busy ? "Solving the operating point…" : mode === "impact" ? "Rank nets by spec impact (PEX drawer) to see this." : "Compute IR drop & EM (PEX drawer) to see this."}</div>}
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

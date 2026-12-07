// The schematic sheet: Canvas2D rendering and all pointer interaction.
// It draws straight from the store, outside React's render cycle, so editing stays smooth.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { busWidth, isBusName } from "../../../core/bus.ts";
import type { Net } from "../../../core/model/connectivity.ts";
import { junctions } from "../../../core/model/connectivity.ts";
import {
  clearHighlight,
  getCrossProbeState,
  highlightDevice,
  highlightNet,
  isDeviceHighlighted,
  isNetHighlighted,
  requestPlotSignal,
  subscribeCrossProbe,
  setActivePane,
} from "../model/crossprobe.ts";
import { useCrossProbe } from "../model/use-crossprobe.ts";
import { addWires, moveSelection } from "../../../core/model/edit.ts";
import { partBox, partPins, sideLabels, toWorld as partToWorld, type Box, type Env } from "../../../core/model/symbols.ts";
import { drawPart, type Colors } from "../model/symbols-draw.ts";
import { isElectrical, snap, type Cell, type Part, type Wire } from "../../../core/model/types.ts";
import { actions, derived, simData, useApp } from "../store.ts";
import { traceColor } from "../ui/colors.ts";
import { panelActions } from "../ui/panels.ts";
import { drawPresence } from "../collab/presence.ts";
import { commentPins, drawCommentPins } from "./comment-pins.ts";
import { reportPointer, useCollab } from "../collab/session.ts";
import type { Region } from "../../../core/oppoint.ts";
import { boxFromCorners, schematicViewForBox } from "./zoom-box.ts";
import { annotateMode, annotationLines, opKindLabel, opRows, REGIONS, regionVar, type AnnotateMode } from "../model/oppoint.ts";
import { opView, useOp, type OpView } from "../opstate.ts";
import { annotationFont, drawAnnotations, layoutAnnotations, placeLabels, type Annotation, type LabelPlace } from "./annotate.ts";

interface View {
  x: number;
  y: number;
  zoom: number;
}

const views = new Map<string, View>();

type Mode =
  | { type: "idle" }
  | { type: "pan"; sx: number; sy: number; vx: number; vy: number }
  | { type: "box"; x0: number; y0: number; x1: number; y1: number; add: boolean; zoom?: boolean }
  | { type: "drag"; x0: number; y0: number; dx: number; dy: number; moved: boolean }
  | { type: "wire"; x: number; y: number; vertFirst: boolean; fromSelect: boolean };

function cssColors(): Colors & { grid: string; wire: string; select: string; error: string; warn: string; panel: string; line: string; opText: string; region: Record<Region, string> } {
  const s = getComputedStyle(document.documentElement);
  const v = (n: string) => s.getPropertyValue(n).trim();
  return {
    ink: v("--ink"),
    dim: v("--ink-dim"),
    accent: v("--accent"),
    pin: v("--pin"),
    bg: v("--sheet"),
    good: v("--good"),
    grid: v("--grid"),
    wire: v("--wire"),
    select: v("--sheet-select"),
    error: v("--error"),
    warn: v("--warn"),
    panel: v("--panel"),
    line: v("--line"),
    opText: v("--op-ink"),
    region: Object.fromEntries(REGIONS.map((r) => [r, v(regionVar(r))])) as Record<Region, string>,
  };
}

function distToWire(px: number, py: number, w: Wire): number {
  const dx = w.x2 - w.x1;
  const dy = w.y2 - w.y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - w.x1) * dx + (py - w.y1) * dy) / len2));
  return Math.hypot(px - (w.x1 + t * dx), py - (w.y1 + t * dy));
}

function route(x0: number, y0: number, x1: number, y1: number, vertFirst: boolean): Omit<Wire, "id">[] {
  if (x0 === x1 || y0 === y1) return [{ x1: x0, y1: y0, x2: x1, y2: y1 }];
  const cx = vertFirst ? x0 : x1;
  const cy = vertFirst ? y1 : y0;
  return [
    { x1: x0, y1: y0, x2: cx, y2: cy },
    { x1: cx, y1: cy, x2: x1, y2: y1 },
  ];
}

// ---------- cached geometry ----------
// Parts, wires and cells are never changed in place, so what is derived from one can be
// kept for as long as that object lives. On a sheet with thousands of parts this is the
// difference between recomputing every box and pin on every pointer move and not.

/** What a part's geometry was worked out against; a block's also depends on the cell it shows. */
type Basis = { pdk: Env["pdk"]; project: Env["project"] };
const fresh = (part: Part, basis: Basis, env: Env) => basis.pdk === env.pdk && (part.kind !== "block" || basis.project === env.project);

const boxes = new WeakMap<Part, Basis & { box: Box }>();
/** partBox, remembered per part. */
function boxOf(part: Part, env: Env): Box {
  const hit = boxes.get(part);
  if (hit && fresh(part, hit, env)) return hit.box;
  const box = partBox(part, env);
  boxes.set(part, { pdk: env.pdk, project: env.project, box });
  return box;
}

const pinLists = new WeakMap<Part, Basis & { pins: ReturnType<typeof partPins> }>();
/** partPins, remembered per part. */
function pinsOf(part: Part, env: Env) {
  const hit = pinLists.get(part);
  if (hit && fresh(part, hit, env)) return hit.pins;
  const pins = partPins(part, env);
  pinLists.set(part, { pdk: env.pdk, project: env.project, pins });
  return pins;
}

const junctionLists = new WeakMap<Cell, { x: number; y: number }[]>();
function junctionsOf(cell: Cell) {
  let list = junctionLists.get(cell);
  if (!list) junctionLists.set(cell, (list = junctions(cell)));
  return list;
}

const wireMaps = new WeakMap<Cell, Map<string, Wire>>();
function wireOf(cell: Cell, id: string): Wire | undefined {
  let map = wireMaps.get(cell);
  if (!map) wireMaps.set(cell, (map = new Map(cell.wires.map((w) => [w.id, w]))));
  return map.get(id);
}

interface WireIndex {
  horizByY: Map<number, [number, number, number][]>;
  vertByX: Map<number, [number, number, number][]>;
  diag: Wire[];
}
const wireIndices = new WeakMap<Cell, WireIndex>();
function wireIndexOf(cell: Cell): WireIndex {
  let idx = wireIndices.get(cell);
  if (idx) return idx;
  const horizByY = new Map<number, [number, number, number][]>();
  const vertByX = new Map<number, [number, number, number][]>();
  const diag: Wire[] = [];
  for (const w of cell.wires) {
    if (w.y1 === w.y2) {
      const k = Math.round(w.y1);
      let list = horizByY.get(k);
      if (!list) horizByY.set(k, (list = []));
      list.push([Math.min(w.x1, w.x2), Math.max(w.x1, w.x2), w.y1]);
    } else if (w.x1 === w.x2) {
      const k = Math.round(w.x1);
      let list = vertByX.get(k);
      if (!list) vertByX.set(k, (list = []));
      list.push([Math.min(w.y1, w.y2), Math.max(w.y1, w.y2), w.x1]);
    } else {
      diag.push(w);
    }
  }
  idx = { horizByY, vertByX, diag };
  wireIndices.set(cell, idx);
  return idx;
}

function hasWireAt(cell: Cell, p: { x: number; y: number }): boolean {
  const idx = wireIndexOf(cell);
  for (let ky = Math.floor(p.y - 1); ky <= Math.ceil(p.y + 1); ky++) {
    const list = idx.horizByY.get(ky);
    if (!list) continue;
    for (const [x1, x2, y] of list) {
      if (p.x >= x1 - 1 && p.x <= x2 + 1 && Math.abs(p.y - y) <= 1) return true;
    }
  }
  for (let kx = Math.floor(p.x - 1); kx <= Math.ceil(p.x + 1); kx++) {
    const list = idx.vertByX.get(kx);
    if (!list) continue;
    for (const [y1, y2, x] of list) {
      if (p.y >= y1 - 1 && p.y <= y2 + 1 && Math.abs(p.x - x) <= 1) return true;
    }
  }
  for (const w of idx.diag) {
    if (p.x >= Math.min(w.x1, w.x2) - 1 && p.x <= Math.max(w.x1, w.x2) + 1 && p.y >= Math.min(w.y1, w.y2) - 1 && p.y <= Math.max(w.y1, w.y2) + 1) return true;
  }
  return false;
}

const TILE = 64;
let gridTile: { canvas: HTMLCanvasElement; pattern: CanvasPattern | null; color: string; dotSize: number } | null = null;
function drawGridDots(ctx: CanvasRenderingContext2D, v: View, w: number, h: number, color: string) {
  const step = v.zoom < 0.9 ? 40 : 20;
  const spacing = step * v.zoom;
  if (typeof DOMMatrix !== "undefined") {
    const dotSize = (1.5 * TILE) / spacing;
    if (!gridTile) {
      const c = document.createElement("canvas");
      c.width = TILE;
      c.height = TILE;
      gridTile = { canvas: c, pattern: ctx.createPattern(c, "repeat"), color: "", dotSize: -1 };
    }
    const g = gridTile.canvas.getContext("2d");
    if (g && gridTile.pattern && typeof gridTile.pattern.setTransform === "function") {
      if (gridTile.color !== color || Math.abs(gridTile.dotSize - dotSize) > 0.01) {
        g.clearRect(0, 0, TILE, TILE);
        g.fillStyle = color;
        const half = dotSize / 2;
        const cPos = TILE / 2;
        g.fillRect(cPos - half, cPos - half, dotSize, dotSize);
        gridTile.color = color;
        gridTile.dotSize = dotSize;
        // A pattern copies the tile's pixels when it is made, so make it again after drawing.
        gridTile.pattern = ctx.createPattern(gridTile.canvas, "repeat") ?? gridTile.pattern;
      }
      const scale = spacing / TILE;
      const gx0 = Math.floor(v.x / step) * step;
      const gy0 = Math.floor(v.y / step) * step;
      const ox = (gx0 - v.x) * v.zoom - (TILE / 2) * scale;
      const oy = (gy0 - v.y) * v.zoom - (TILE / 2) * scale;
      gridTile.pattern.setTransform(new DOMMatrix().translate(ox, oy).scale(scale));
      ctx.fillStyle = gridTile.pattern;
      ctx.fillRect(0, 0, w, h);
      return;
    }
  }
  const gx0 = Math.floor(v.x / step) * step;
  const gy0 = Math.floor(v.y / step) * step;
  ctx.fillStyle = color;
  ctx.beginPath();
  for (let gx = gx0; gx < v.x + w / v.zoom; gx += step) {
    const sx = (gx - v.x) * v.zoom - 0.75;
    for (let gy = gy0; gy < v.y + h / v.zoom; gy += step) {
      ctx.rect(sx, (gy - v.y) * v.zoom - 0.75, 1.5, 1.5);
    }
  }
  ctx.fill();
}

let busRipperCache: { cell: Cell; conn: { byWire: Map<string, Net> }; list: BusRipper[] } | null = null;
function busRippersOf(cell: Cell, conn: { byWire: Map<string, Net> }): BusRipper[] {
  if (!busRipperCache || busRipperCache.cell !== cell || busRipperCache.conn !== conn) {
    busRipperCache = { cell, conn, list: findBusRippers(cell, conn) };
  }
  return busRipperCache.list;
}

/** Where the operating-point text of each device goes; worked out once per drawing, run and mode. */
let annotationCache: { cell: Cell; view: OpView; mode: AnnotateMode; pdk: Env["pdk"]; list: Annotation[] } | null = null;

/** Where each part's name and size are written, clear of its neighbours; worked out once per drawing. */
let labelCache: { cell: Cell; pdk: Env["pdk"]; project: Env["project"]; places: Map<Part, LabelPlace> } | null = null;
const textWidths = new Map<string, number>();

interface BusRipper {
  x: number;
  y: number;
  /** Unit direction of the tap wire leaving the bus. */
  dx: number;
  dy: number;
}

/**
 * Detects bus ripper / tap points where a single-bit or sub-bus wire branches off a wider bus.
 */
function findBusRippers(cell: Cell, conn: { byWire: Map<string, Net> }): BusRipper[] {
  const rippers: BusRipper[] = [];
  const seen = new Set<string>();
  const wireWidth = new Map<string, number>();

  // Map each wire to its effective bus width (combining net width and local tap labels).
  const labelsByPt = new Map<string, Part[]>();
  for (const p of cell.parts) {
    if ((p.kind === "label" || p.kind === "pin") && p.name) {
      const k = `${p.x},${p.y}`;
      const list = labelsByPt.get(k);
      if (list) list.push(p);
      else labelsByPt.set(k, [p]);
    }
  }

  for (const wr of cell.wires) {
    const net = conn.byWire.get(wr.id);
    let w = net?.width ?? 1;
    // If a wire endpoint sits on an explicit narrow bit-tap label (e.g. DATA[0] or A<2>), treat this branch as narrow.
    const endLabs = [...(labelsByPt.get(`${wr.x1},${wr.y1}`) ?? []), ...(labelsByPt.get(`${wr.x2},${wr.y2}`) ?? [])];
    if (endLabs.length) {
      const explicitNarrow = endLabs
        .map((p) => (isBusName(p.name) ? busWidth(p.name) : 1))
        .filter((lw) => lw < w);
      if (explicitNarrow.length) w = Math.min(...explicitNarrow);
    }
    wireWidth.set(wr.id, w);
  }

  const onSeg = (px: number, py: number, s: Wire) => {
    if (s.x1 === s.x2 && px === s.x1 && py >= Math.min(s.y1, s.y2) && py <= Math.max(s.y1, s.y2)) return true;
    if (s.y1 === s.y2 && py === s.y1 && px >= Math.min(s.x1, s.x2) && px <= Math.max(s.x1, s.x2)) return true;
    return false;
  };

  const busWires = cell.wires.filter((wr) => (wireWidth.get(wr.id) ?? 1) > 1);
  if (!busWires.length) return rippers;

  const busEndCounts = new Map<string, number>();
  for (const b of busWires) {
    for (const [x, y] of [[b.x1, b.y1], [b.x2, b.y2]]) {
      const k = `${x},${y}`;
      busEndCounts.set(k, (busEndCounts.get(k) ?? 0) + 1);
    }
  }

  for (const tap of cell.wires) {
    const tw = wireWidth.get(tap.id) ?? 1;
    for (const [ex, ey, ox, oy] of [
      [tap.x1, tap.y1, tap.x2, tap.y2],
      [tap.x2, tap.y2, tap.x1, tap.y1],
    ]) {
      const len = Math.hypot(ox - ex, oy - ey);
      if (len < 1) continue;
      const dx = (ox - ex) / len;
      const dy = (oy - ey) / len;
      for (const bus of busWires) {
        if (bus.id === tap.id) continue;
        const bw = wireWidth.get(bus.id) ?? 1;
        if (!onSeg(ex, ey, bus)) continue;
        // Branching off a wider bus, OR perpendicular T-tap from a bus trunk toward a bit/pin.
        const isWiderBus = bw > tw;
        const busHoriz = bus.y1 === bus.y2;
        const tapHoriz = tap.y1 === tap.y2;
        const isInteriorT =
          busHoriz !== tapHoriz &&
          !((ex === bus.x1 && ey === bus.y1) || (ex === bus.x2 && ey === bus.y2));
        const farLabels = labelsByPt.get(`${ox},${oy}`) ?? [];
        const farNarrow = farLabels.some((p) => busWidth(p.name) < bw);
        if (isWiderBus || (isInteriorT && farNarrow)) {
          const key = `${ex},${ey},${Math.round(dx)},${Math.round(dy)}`;
          if (!seen.has(key)) {
            seen.add(key);
            rippers.push({ x: ex, y: ey, dx, dy });
          }
          break;
        }
      }
    }
  }
  return rippers;
}

type CtxMenu =
  | { x: number; y: number; kind: "part"; part: Part }
  | { x: number; y: number; kind: "wire"; net: Net | null }
  | { x: number; y: number; kind: "empty" };

export function SchematicCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<CtxMenu | null>(null);
  const traces = useApp((s) => s.traces);
  const hasClip = useApp((s) => !!s.clip);
  // Subscribe React lifecycle to cross-probe state as well as imperative canvas redraws.
  useCrossProbe();

  useLayoutEffect(() => {
    const el = menuRef.current;
    const canvas = ref.current;
    if (!el || !canvas || !menu) return;
    const left = Math.max(6, Math.min(canvas.clientWidth - el.offsetWidth - 6, menu.x));
    const top = Math.max(6, Math.min(canvas.clientHeight - el.offsetHeight - 6, menu.y));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onDownOutside = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(null);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(null);
    };
    window.addEventListener("pointerdown", onDownOutside, true);
    window.addEventListener("keydown", onEsc, true);
    return () => {
      window.removeEventListener("pointerdown", onDownOutside, true);
      window.removeEventListener("keydown", onEsc, true);
    };
  }, [menu]);

  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext("2d")!;
    let mode: Mode = { type: "idle" };
    let rightPan: { sx: number; sy: number; moved: boolean } | null = null;
    let mouse = { x: 0, y: 0, inside: false };
    let spaceDown = false;
    let colors = cssColors();
    let frame = 0;
    let lastViewRequest = useApp.getState().viewRequest.n;
    let lastCell = "";

    const view = (): View => {
      const id = useApp.getState().cellId;
      let v = views.get(id);
      if (!v) {
        v = { x: 0, y: 0, zoom: 1.6 };
        views.set(id, v);
        fit(v);
      }
      return v;
    };
    const size = () => ({ w: canvas.clientWidth, h: canvas.clientHeight });
    // For automated UI tests: where a sheet coordinate is on screen.
    (window as unknown as { latchworksView?: () => View }).latchworksView = () => ({ ...view() });
    const toWorld = (sx: number, sy: number) => {
      const v = view();
      return { x: sx / v.zoom + v.x, y: sy / v.zoom + v.y };
    };

    function fit(v: View, at?: { x: number; y: number }) {
      const d = derived();
      const { w, h } = size();
      if (at) {
        v.zoom = Math.max(v.zoom, 1.8);
        v.x = at.x - w / v.zoom / 2;
        v.y = at.y - h / v.zoom / 2;
        return;
      }
      if (!d || (d.cell.parts.length === 0 && d.cell.wires.length === 0)) {
        v.zoom = 1.6;
        v.x = -w / v.zoom / 2;
        v.y = -h / v.zoom / 2;
        return;
      }
      let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
      for (const p of d.cell.parts) {
        const b = boxOf(p, d.env);
        x1 = Math.min(x1, b.x1); y1 = Math.min(y1, b.y1); x2 = Math.max(x2, b.x2); y2 = Math.max(y2, b.y2);
      }
      for (const wr of d.cell.wires) {
        x1 = Math.min(x1, wr.x1, wr.x2); y1 = Math.min(y1, wr.y1, wr.y2); x2 = Math.max(x2, wr.x1, wr.x2); y2 = Math.max(y2, wr.y1, wr.y2);
      }
      const pad = 70;
      // Keep clear of the floating view bar along the bottom edge.
      const usable = Math.max(120, h - 52);
      v.zoom = Math.max(0.5, Math.min(2.2, Math.min(w / (x2 - x1 + pad * 2), usable / (y2 - y1 + pad * 2))));
      v.x = (x1 + x2) / 2 - w / v.zoom / 2;
      v.y = (y1 + y2) / 2 - usable / v.zoom / 2;
    }

    // ---------- hit testing ----------

    function hitPin(cell: Cell, env: Env, x: number, y: number, tol: number) {
      let best: { part: Part; pin: string; x: number; y: number; d: number } | null = null;
      for (const part of cell.parts) {
        // Pins sit on or near the symbol's box; skip parts that are nowhere near the pointer.
        const b = boxOf(part, env);
        if (x < b.x1 - tol - 40 || x > b.x2 + tol + 40 || y < b.y1 - tol - 40 || y > b.y2 + tol + 40) continue;
        for (const p of pinsOf(part, env)) {
          const d = Math.hypot(p.x - x, p.y - y);
          if (d <= tol && (!best || d < best.d)) best = { part, pin: p.name, x: p.x, y: p.y, d };
        }
      }
      return best;
    }
    function hitPart(cell: Cell, env: Env, x: number, y: number): Part | null {
      for (let i = cell.parts.length - 1; i >= 0; i--) {
        const b = boxOf(cell.parts[i], env);
        if (x >= b.x1 - 4 && x <= b.x2 + 4 && y >= b.y1 - 4 && y <= b.y2 + 4) return cell.parts[i];
      }
      return null;
    }
    function hitWire(cell: Cell, x: number, y: number, tol: number): Wire | null {
      let best: Wire | null = null;
      let bd = tol;
      for (const w of cell.wires) {
        const d = distToWire(x, y, w);
        if (d <= bd) {
          bd = d;
          best = w;
        }
      }
      return best;
    }

    /** The cell as it should be drawn right now (including an in-progress drag). */
    function shownCell(): { cell: Cell; env: Env } | null {
      const d = derived();
      if (!d) return null;
      if (mode.type === "drag" && mode.moved) {
        const sel = useApp.getState().selection;
        // The dragged copy only changes when the pointer crosses a grid line.
        if (!dragged || dragged.from !== d.cell || dragged.sel !== sel || dragged.dx !== mode.dx || dragged.dy !== mode.dy) {
          dragged = { from: d.cell, sel, dx: mode.dx, dy: mode.dy, cell: moveSelection(d.cell, d.env, sel.parts, sel.wires, mode.dx, mode.dy) };
        }
        return { cell: dragged.cell, env: d.env };
      }
      dragged = null;
      return { cell: d.cell, env: d.env };
    }
    let dragged: { from: Cell; sel: unknown; dx: number; dy: number; cell: Cell } | null = null;

    // ---------- drawing ----------

    function draw() {
      frame = 0;
      const s = useApp.getState();
      const d = derived(s);
      const dpr = window.devicePixelRatio || 1;
      const { w, h } = size();
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      if (s.cellId !== lastCell) {
        lastCell = s.cellId;
        mode = { type: "idle" };
        rightPan = null;
        setMenu(null);
      }
      if (s.viewRequest.n !== lastViewRequest) {
        lastViewRequest = s.viewRequest.n;
        const factor = s.viewRequest.zoom;
        if (factor) {
          // Zoom in or out around the middle of the sheet.
          const vw = view();
          const cx = vw.x + w / vw.zoom / 2;
          const cy = vw.y + h / vw.zoom / 2;
          vw.zoom = Math.max(0.3, Math.min(5, vw.zoom * factor));
          vw.x = cx - w / vw.zoom / 2;
          vw.y = cy - h / vw.zoom / 2;
        } else if (s.viewRequest.pan) {
          // Scroll just enough to bring the point well inside the sheet; the zoom stays.
          const vw = view();
          const at = s.viewRequest.pan;
          const mx = (w / vw.zoom) * 0.15;
          const my = (h / vw.zoom) * 0.15;
          if (at.x < vw.x + mx || at.x > vw.x + w / vw.zoom - mx || at.y < vw.y + my || at.y > vw.y + h / vw.zoom - my) {
            vw.x = at.x - w / vw.zoom / 2;
            vw.y = at.y - h / vw.zoom / 2;
          }
        } else fit(view(), s.viewRequest.at);
      }
      const v = view();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = colors.bg;
      ctx.fillRect(0, 0, w, h);
      if (!d) return;

      // Grid dots.
      if (s.grid) drawGridDots(ctx, v, w, h, colors.grid);

      ctx.setTransform(dpr * v.zoom, 0, 0, dpr * v.zoom, -v.x * v.zoom * dpr, -v.y * v.zoom * dpr);
      const shown = shownCell()!;
      const cell = shown.cell;
      const env = shown.env;
      const dragging = mode.type === "drag" && mode.moved;
      const conn = d.conn;
      const selParts = new Set(s.selection.parts);
      const selWires = new Set(s.selection.wires);
      const world = toWorld(mouse.x, mouse.y);

      // Net under the pointer (or of the selected wire) is highlighted as a whole.
      let hotNet: Net | null = null;
      if (!dragging && mouse.inside && mode.type === "idle" && (s.tool.type === "select" || s.tool.type === "probe")) {
        const hw = hitWire(cell, world.x, world.y, 5 / v.zoom);
        if (hw) hotNet = conn.byWire.get(hw.id) ?? null;
      }

      // Wires: one colour and one weight, the same weight as the symbols. A net under the
      // pointer is drawn a little heavier; plotted nets get a probe marker instead of a
      // different colour, so the drawing stays calm.
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      // Only what is in view is drawn. The margin leaves room for names and values
      // written beside a symbol whose box is just off screen.
      const MARGIN = 120;
      const vx1 = v.x - MARGIN, vy1 = v.y - MARGIN, vx2 = v.x + w / v.zoom + MARGIN, vy2 = v.y + h / v.zoom + MARGIN;
      const inView = (x1: number, y1: number, x2: number, y2: number) => x2 >= vx1 && x1 <= vx2 && y2 >= vy1 && y1 <= vy2;
      const wireInView = (wr: Wire) => inView(Math.min(wr.x1, wr.x2), Math.min(wr.y1, wr.y2), Math.max(wr.x1, wr.x2), Math.max(wr.y1, wr.y2));
      // Plain wires go to the screen as one path; bus wires (>1 bit), selected and highlighted ones follow.
      const cp = getCrossProbeState();
      const haloColor = s.theme === "dark" ? "#38bdf8" : "#2563eb";
      const special: Wire[] = [];
      const cpLitWires: Wire[] = [];
      const busWires: { wr: Wire; width: number }[] = [];
      const visible: Wire[] = [];
      ctx.strokeStyle = colors.wire;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (const wr of cell.wires) {
        if (!wireInView(wr)) continue;
        visible.push(wr);
        const net = dragging ? undefined : conn.byWire.get(wr.id);
        if (net && isNetHighlighted(cp, net.name)) cpLitWires.push(wr);
        if (selWires.has(wr.id) || (net && net === hotNet)) {
          special.push(wr);
          continue;
        }
        if (net && net.width > 1) {
          busWires.push({ wr, width: net.width });
          continue;
        }
        ctx.moveTo(wr.x1, wr.y1);
        ctx.lineTo(wr.x2, wr.y2);
      }
      ctx.stroke();

      // A cross-probed net gets a soft band behind it; the wire itself keeps its colour.
      if (cpLitWires.length) {
        ctx.save();
        ctx.strokeStyle = haloColor;
        ctx.lineWidth = 5.5;
        ctx.globalAlpha = 0.2;
        ctx.beginPath();
        for (const wr of cpLitWires) {
          ctx.moveTo(wr.x1, wr.y1);
          ctx.lineTo(wr.x2, wr.y2);
        }
        ctx.stroke();
        ctx.restore();
      }

      if (busWires.length) {
        ctx.strokeStyle = colors.wire;
        ctx.lineWidth = 3.2;
        ctx.beginPath();
        for (const { wr } of busWires) {
          ctx.moveTo(wr.x1, wr.y1);
          ctx.lineTo(wr.x2, wr.y2);
        }
        ctx.stroke();
        // Draw diagonal bus-width slash and bit-count tag on longer bus segments.
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        for (const { wr } of busWires) {
          if (Math.hypot(wr.x2 - wr.x1, wr.y2 - wr.y1) >= 40) {
            const mx = (wr.x1 + wr.x2) / 2;
            const my = (wr.y1 + wr.y2) / 2;
            ctx.moveTo(mx - 4.5, my + 4.5);
            ctx.lineTo(mx + 4.5, my - 4.5);
          }
        }
        ctx.stroke();
        ctx.font = "600 8.5px Inter, system-ui, sans-serif";
        ctx.fillStyle = colors.wire;
        ctx.textAlign = "left";
        ctx.textBaseline = "bottom";
        for (const { wr, width } of busWires) {
          if (Math.hypot(wr.x2 - wr.x1, wr.y2 - wr.y1) >= 60) {
            const mx = (wr.x1 + wr.x2) / 2;
            const my = (wr.y1 + wr.y2) / 2;
            ctx.fillText(`${width}`, mx + 4, my - 3);
          }
        }
        // Diagonal bus ripper / tap chevron markers where a single-bit or sub-bus branches off a wider bus.
        const rippers = busRippersOf(cell, conn);
        if (rippers.length) {
          ctx.save();
          ctx.strokeStyle = colors.wire;
          ctx.lineWidth = 2.0;
          ctx.beginPath();
          for (const rp of rippers) {
            if (!inView(rp.x, rp.y, rp.x, rp.y)) continue;
            // Perpendicular to tap direction (along the bus axis)
            const px = -rp.dy;
            const py = rp.dx;
            // Diagonal 45° ripper strut from the bus onto the tap wire
            const ax = rp.x - px * 5;
            const ay = rp.y - py * 5;
            const bx = rp.x + rp.dx * 7;
            const by = rp.y + rp.dy * 7;
            ctx.moveTo(ax, ay);
            ctx.lineTo(bx, by);
            // Companion chevron tick
            ctx.moveTo(rp.x + px * 5, rp.y + py * 5);
            ctx.lineTo(bx, by);
          }
          ctx.stroke();
          ctx.restore();
        }
      }
      for (const wr of special) {
        const selected = selWires.has(wr.id);
        const net = dragging ? undefined : conn.byWire.get(wr.id);
        ctx.strokeStyle = selected ? colors.select : colors.wire;
        ctx.lineWidth = (net && net.width > 1 ? 3.4 : selected ? 2.2 : 2.4);
        ctx.beginPath();
        ctx.moveTo(wr.x1, wr.y1);
        ctx.lineTo(wr.x2, wr.y2);
        ctx.stroke();
      }
      ctx.fillStyle = colors.wire;
      // While dragging, the drawing changes on every grid step: work the dots out from
      // the wires in view only. Otherwise they are remembered for the whole sheet.
      for (const j of dragging ? junctions({ ...cell, wires: visible }) : junctionsOf(cell)) {
        if (!inView(j.x, j.y, j.x, j.y)) continue;
        ctx.beginPath();
        ctx.arc(j.x, j.y, 2.4, 0, Math.PI * 2);
        ctx.fill();
      }

      if (!labelCache || labelCache.cell !== cell || labelCache.pdk !== env.pdk || labelCache.project !== env.project) {
        const items = [];
        const others = [];
        for (const part of cell.parts) {
          const side = sideLabels(part, env);
          if (side) items.push({ part, box: boxOf(part, env), ...side });
          else others.push(boxOf(part, env));
        }
        const measure = (text: string, small: boolean) => {
          const key = `${small ? 9 : 10}${text}`;
          let width = textWidths.get(key);
          if (width === undefined) {
            ctx.font = `500 ${small ? 9 : 10}px Inter, system-ui, sans-serif`;
            if (textWidths.size > 20000) textWidths.clear();
            textWidths.set(key, (width = ctx.measureText(text).width));
          }
          return width;
        };
        labelCache = { cell, pdk: env.pdk, project: env.project, places: placeLabels(items, others, cell.wires, measure) };
      }
      const labelPlaces = labelCache.places;

      // Parts. A selected one is drawn in the selection colour inside a hairline frame; one
      // picked in another view (layout, waveforms) gets the same frame in the probe colour.
      const hair = 1 / v.zoom;
      for (const part of cell.parts) {
        const b = boxOf(part, env);
        if (!inView(b.x1, b.y1, b.x2, b.y2)) continue;
        const cpHit = isDeviceHighlighted(cp, part.name) || ((part.kind === "label" || part.kind === "pin") && isNetHighlighted(cp, part.name));
        const selected = selParts.has(part.id);
        if (selected || cpHit) {
          ctx.strokeStyle = selected ? colors.select : haloColor;
          ctx.lineWidth = hair;
          // Selected: a solid frame. Picked in another view: the same frame, dashed.
          if (!selected) ctx.setLineDash([4 * hair, 3 * hair]);
          ctx.strokeRect(b.x1 - 3, b.y1 - 3, b.x2 - b.x1 + 6, b.y2 - b.y1 + 6);
          ctx.setLineDash([]);
        }
        drawPart(ctx, part, env, colors, selected ? colors.select : cpHit ? haloColor : colors.ink, part.kind === "pin" && hasWireAt(cell, partToWorld(part, part.dir === "out" ? 17 : -17, 0)), labelPlaces.get(part)?.at);
      }

      // Probe markers: a dot in the trace colour on each plotted net.
      if (!dragging) {
        s.traces.forEach((name, i) => {
          const net = conn.nets.find((n) => n.name === name);
          if (!net || net.wires.length === 0) return;
          const longest = net.wires.map((id) => wireOf(cell, id)).filter((x) => !!x).sort((a, b) => Math.hypot(b.x2 - b.x1, b.y2 - b.y1) - Math.hypot(a.x2 - a.x1, a.y2 - a.y1))[0];
          if (!longest) return;
          // A third of the way along, so the marker rarely lands on a junction.
          const mx = longest.x1 + (longest.x2 - longest.x1) / 3;
          const my = longest.y1 + (longest.y2 - longest.y1) / 3;
          ctx.beginPath();
          ctx.arc(mx, my, 3, 0, Math.PI * 2);
          ctx.fillStyle = traceColor(i);
          ctx.fill();
          ctx.strokeStyle = colors.bg;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        });
      }

      // Pins: open ones are shown as hollow squares so loose ends are obvious.
      if (!dragging) {
        for (const part of cell.parts) {
          if (!isElectrical(part.kind)) continue;
          const b = boxOf(part, env);
          if (!inView(b.x1, b.y1, b.x2, b.y2)) continue;
          for (const p of pinsOf(part, env)) {
            const net = conn.byPin.get(`${part.id}.${p.name}`);
            const open = !net || net.pins.length === 1;
            if (!open) continue;
            ctx.strokeStyle = colors.error;
            ctx.lineWidth = 1.2;
            ctx.strokeRect(p.x - 3, p.y - 3, 6, 6);
          }
        }
      }

      // Issue markers.
      if (!dragging) {
        for (const issue of d.issues) {
          // Open pins already show a red square; a ring on top would only add noise.
          if (!issue.at || issue.id.startsWith("float-") || !inView(issue.at.x, issue.at.y, issue.at.x, issue.at.y)) continue;
          // A small diamond on the spot itself, so it never covers a name or a value.
          const { x: ix, y: iy } = issue.at;
          ctx.beginPath();
          ctx.moveTo(ix, iy - 4.5);
          ctx.lineTo(ix + 4.5, iy);
          ctx.lineTo(ix, iy + 4.5);
          ctx.lineTo(ix - 4.5, iy);
          ctx.closePath();
          ctx.fillStyle = issue.severity === "error" ? colors.error : colors.warn;
          ctx.fill();
          ctx.strokeStyle = colors.bg;
          ctx.lineWidth = 1.2;
          ctx.stroke();
        }
      }

      // Operating-point voltages, written on each net.
      const { op } = simData(s);
      const netNames = cell.parts.filter((p) => p.kind === "label");
      /** Writes each net's voltage beside its longest wire; returns where, so other text keeps clear. */
      const voltageChips = (volts: (net: Net) => number | undefined): Box[] => {
        const boxes: Box[] = [];
        ctx.font = "600 9px Inter, system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        for (const net of conn.nets) {
          if (net.isGround || net.wires.length === 0) continue;
          const value = volts(net);
          if (value === undefined) continue;
          const longest = net.wires.map((id) => wireOf(cell, id)!).sort((a, b) => Math.hypot(b.x2 - b.x1, b.y2 - b.y1) - Math.hypot(a.x2 - a.x1, a.y2 - a.y1))[0];
          const tx = (longest.x1 + longest.x2) / 2;
          const my = (longest.y1 + longest.y2) / 2;
          // Above the wire, or below it when the wire's name is written there.
          const ty = netNames.some((p) => Math.abs(p.x - tx) < 36 && Math.abs(p.y - my) < 4) ? my + 10 : my - 9;
          const label = `${value.toFixed(3)} V`;
          const tw = ctx.measureText(label).width + 8;
          boxes.push({ x1: tx - tw / 2, y1: ty - 7, x2: tx + tw / 2, y2: ty + 7 });
          if (!inView(tx, ty, tx, ty)) continue;
          ctx.fillStyle = colors.panel;
          ctx.beginPath();
          ctx.roundRect(tx - tw / 2, ty - 7, tw, 14, 4);
          ctx.fill();
          ctx.fillStyle = colors.good;
          ctx.fillText(label, tx, ty);
        }
        return boxes;
      };
      const simVolts = op && !dragging && !s.sim.stale;
      let chips: Box[] = simVolts ? voltageChips((net) => {
        const idx = op.vars.findIndex((x) => x.name === `v(${net.name})`);
        return idx < 0 ? undefined : op.data[idx][0];
      }) : [];

      // Operating point of the devices, from the last operating-point run (see opstate.ts):
      // net voltages when the simulation itself has none to show, and each device's values.
      const annotate = annotateMode(s.project);
      const opv = annotate !== "off" && !dragging ? opView(s) : null;
      if (opv) {
        ctx.globalAlpha = opv.stale ? 0.4 : 1;
        if (!simVolts) chips = voltageChips((net) => opv.net(net.name));
        if (!annotationCache || annotationCache.cell !== cell || annotationCache.view !== opv || annotationCache.mode !== annotate || annotationCache.pdk !== env.pdk) {
          const items = [];
          const others = [...chips];
          for (const part of cell.parts) {
            const found = isElectrical(part.kind) && part.kind !== "block" ? opv.of(part) : undefined;
            if (found) items.push({ part, box: boxOf(part, env), lines: annotationLines(found, annotate), label: labelPlaces.get(part)?.box });
            else others.push(boxOf(part, env));
          }
          const measure = (text: string, bold: boolean) => {
            ctx.font = annotationFont(bold);
            return ctx.measureText(text).width;
          };
          annotationCache = { cell, view: opv, mode: annotate, pdk: env.pdk, list: layoutAnnotations(items, others, cell.wires, measure) };
        }
        drawAnnotations(ctx, annotationCache.list, { halo: colors.bg, text: colors.opText, region: colors.region }, inView);
        ctx.globalAlpha = 1;
      }

      // Other people in a live session: what they have selected and where they point.
      drawPresence(ctx, cell, env, s.cellId, v.zoom);
      // Open review comments on parts and nets.
      if (s.project?.comments?.length && d) drawCommentPins(ctx, commentPins(s.project, cell, env, d.conn), v.zoom, colors.warn || "#e8590c");

      // Tool feedback.
      const sx = snap(world.x);
      const sy = snap(world.y);
      if (s.tool.type === "place" && mouse.inside) {
        ctx.globalAlpha = 0.6;
        drawPart(ctx, { ...s.tool.proto, id: "ghost", name: s.tool.proto.name ?? "", x: sx, y: sy } as Part, env, colors, colors.accent);
        ctx.globalAlpha = 1;
      }
      // Seven pixels on screen, but never so far in the drawing that a click on a part's body grabs one of its pins (zoomed far out).
      const pinTol = Math.min(7 / Math.min(v.zoom, 1.5), 8);
      const hot = mouse.inside && mode.type !== "drag" && mode.type !== "box" && s.tool.type !== "place" ? hitPin(cell, env, world.x, world.y, pinTol) : null;
      // The part a click would pick is framed with a dashed hairline before it is clicked.
      const overAny = !hot && !dragging && mouse.inside && mode.type === "idle" && s.tool.type === "select" ? hitPart(cell, env, world.x, world.y) : null;
      if (overAny && !selParts.has(overAny.id)) {
        const b = boxOf(overAny, env);
        ctx.strokeStyle = colors.dim;
        ctx.lineWidth = 1 / v.zoom;
        ctx.setLineDash([3 / v.zoom, 3 / v.zoom]);
        ctx.strokeRect(b.x1 - 3, b.y1 - 3, b.x2 - b.x1 + 6, b.y2 - b.y1 + 6);
        ctx.setLineDash([]);
      }
      if (hot) {
        ctx.fillStyle = colors.accent;
        ctx.beginPath();
        ctx.arc(hot.x, hot.y, 4.5, 0, Math.PI * 2);
        ctx.fill();
      }
      if (mode.type === "wire") {
        const ex = hot ? hot.x : sx;
        const ey = hot ? hot.y : sy;
        ctx.strokeStyle = colors.accent;
        ctx.lineWidth = 1.8;
        for (const seg of route(mode.x, mode.y, ex, ey, mode.vertFirst)) {
          ctx.beginPath();
          ctx.moveTo(seg.x1, seg.y1);
          ctx.lineTo(seg.x2, seg.y2);
          ctx.stroke();
        }
      } else if (s.tool.type === "wire" && mouse.inside && !hot) {
        ctx.strokeStyle = colors.accent;
        ctx.lineWidth = 1.2;
        ctx.strokeRect(sx - 3, sy - 3, 6, 6);
      }
      if (mode.type === "box") {
        ctx.fillStyle = colors.select + "14";
        ctx.strokeStyle = colors.select;
        ctx.lineWidth = 1 / v.zoom;
        ctx.setLineDash(mode.zoom ? [4 / v.zoom, 3 / v.zoom] : []);
        const bx = Math.min(mode.x0, mode.x1), by = Math.min(mode.y0, mode.y1);
        ctx.fillRect(bx, by, Math.abs(mode.x1 - mode.x0), Math.abs(mode.y1 - mode.y0));
        ctx.strokeRect(bx, by, Math.abs(mode.x1 - mode.x0), Math.abs(mode.y1 - mode.y0));
        ctx.setLineDash([]);
      }

      // Name of the net under the pointer.
      if (hotNet && mode.type === "idle") {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const label = hotNet.isGround ? "ground" : hotNet.name.toUpperCase();
        ctx.font = "600 11px Inter, system-ui, sans-serif";
        const tw = ctx.measureText(label).width + 12;
        ctx.fillStyle = colors.ink;
        ctx.beginPath();
        ctx.roundRect(mouse.x + 12, mouse.y + 12, tw, 20, 5);
        ctx.fill();
        ctx.fillStyle = colors.bg;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(label, mouse.x + 18, mouse.y + 22);
      }

      // Every value of the device under the pointer.
      const overPart = opv && !hotNet ? overAny : null;
      const overOp = overPart ? opv!.of(overPart) : undefined;
      if (overPart && overOp) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const rows = opRows(overOp);
        const dev = overOp.device ? env.pdk.devices.find((x) => x.id === overOp.device) : undefined;
        const title = `${overPart.name}  ${dev?.label ?? opKindLabel(overOp.kind)}`;
        const note = opv!.stale ? "out of date" : "";
        ctx.font = "600 11px Inter, system-ui, sans-serif";
        const kw = Math.max(...rows.map(([k]) => ctx.measureText(k).width));
        const vw = Math.max(...rows.map(([, val]) => ctx.measureText(val).width));
        const bw = Math.max(kw + vw + 34, ctx.measureText(title).width + 20, note ? ctx.measureText(note).width + 20 : 0);
        const bh = 26 + rows.length * 16 + (note ? 16 : 0) + 4;
        const bx = Math.max(6, Math.min(w - bw - 6, mouse.x + 16));
        const by = Math.max(6, Math.min(h - bh - 6, mouse.y + 16));
        ctx.fillStyle = colors.panel;
        ctx.strokeStyle = colors.line;
        ctx.lineWidth = 1;
        ctx.shadowColor = "rgba(0, 0, 0, 0.22)";
        ctx.shadowBlur = 14;
        ctx.shadowOffsetY = 4;
        ctx.beginPath();
        ctx.roundRect(bx, by, bw, bh, 7);
        ctx.fill();
        ctx.shadowColor = "transparent";
        ctx.stroke();
        ctx.textBaseline = "middle";
        ctx.textAlign = "left";
        ctx.fillStyle = colors.ink;
        ctx.fillText(title, bx + 10, by + 14);
        ctx.font = "500 11px Inter, system-ui, sans-serif";
        rows.forEach(([k, val], i) => {
          const y = by + 34 + i * 16;
          ctx.textAlign = "left";
          ctx.fillStyle = colors.dim;
          ctx.fillText(k, bx + 10, y);
          ctx.textAlign = "right";
          ctx.fillStyle = k === "region" && overOp.region ? colors.region[overOp.region] : colors.ink;
          ctx.fillText(val, bx + bw - 10, y);
        });
        if (note) {
          ctx.textAlign = "left";
          ctx.fillStyle = colors.warn;
          ctx.fillText(note, bx + 10, by + 34 + rows.length * 16);
        }
      }

      canvas.style.cursor =
        mode.type === "pan" ? "grabbing" : spaceDown ? "grab" : s.tool.type === "zoombox" ? "zoom-in" : s.tool.type === "place" || s.tool.type === "wire" || mode.type === "wire" || hot ? "crosshair" : s.tool.type === "probe" ? "cell" : "default";
    }

    // Speed tests set window.latchworksFrames = [] and read back how long each draw took.
    const timedDraw = () => {
      const log = (window as unknown as { latchworksFrames?: number[] }).latchworksFrames;
      if (!log) return draw();
      const t = performance.now();
      draw();
      log.push(performance.now() - t);
    };
    const redraw = () => {
      if (!frame) frame = requestAnimationFrame(timedDraw);
    };

    // ---------- pointer ----------

    const local = (e: PointerEvent | WheelEvent | MouseEvent) => {
      const r = canvas.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    function finishWire(fromSelect: boolean) {
      mode = { type: "idle" };
      if (fromSelect) actions.setTool({ type: "select" });
    }

    function onDown(e: PointerEvent) {
      canvas.focus();
      setMenu(null);
      const p = local(e);
      mouse = { ...p, inside: true };
      const s = useApp.getState();
      const d = derived(s);
      if (!d) return;
      const v = view();
      const w = toWorld(p.x, p.y);
      if (e.button === 1 || e.button === 2 || spaceDown) {
        if (e.button === 2) rightPan = { sx: p.x, sy: p.y, moved: false };
        mode = { type: "pan", sx: p.x, sy: p.y, vx: v.x, vy: v.y };
        canvas.setPointerCapture(e.pointerId);
        return redraw();
      }
      if (e.button !== 0) return;
      // Zoom to box: the tool, or Alt+Shift+drag with any tool.
      if (s.tool.type === "zoombox" || (e.altKey && e.shiftKey && mode.type !== "wire")) {
        mode = { type: "box", x0: w.x, y0: w.y, x1: w.x, y1: w.y, add: false, zoom: true };
        canvas.setPointerCapture(e.pointerId);
        return redraw();
      }
      // Seven pixels on screen, but never so far in the drawing that a click on a part's body grabs one of its pins (zoomed far out).
      const pinTol = Math.min(7 / Math.min(v.zoom, 1.5), 8);
      const pin = hitPin(d.cell, d.env, w.x, w.y, pinTol);
      const sx = pin ? pin.x : snap(w.x);
      const sy = pin ? pin.y : snap(w.y);

      if (s.tool.type === "place") {
        actions.place({ ...s.tool.proto, x: snap(w.x), y: snap(w.y) });
        if (!e.shiftKey) actions.setTool({ type: "select" });
        return redraw();
      }

      if (mode.type === "wire") {
        const segs = route(mode.x, mode.y, sx, sy, mode.vertFirst);
        actions.edit((c) => addWires(c, segs));
        const onWire = !!hitWire(d.cell, sx, sy, 0.5);
        const same = sx === mode.x && sy === mode.y;
        if (pin || onWire || same) finishWire(mode.fromSelect);
        else mode = { ...mode, x: sx, y: sy, vertFirst: segs.length === 2 ? !mode.vertFirst : mode.vertFirst };
        return redraw();
      }

      if (s.tool.type === "wire" || (s.tool.type === "select" && pin && !e.shiftKey)) {
        // Leave a pin in the direction it points.
        const vertFirst = pin ? Math.abs(pin.y - pin.part.y) > Math.abs(pin.x - pin.part.x) : false;
        mode = { type: "wire", x: sx, y: sy, vertFirst, fromSelect: s.tool.type === "select" };
        actions.select([], []);
        return redraw();
      }

      if (s.tool.type === "probe") {
        // Clicking directly on a device/passive/source pin plots its terminal current when available.
        if (pin && s.sim.status === "done" && s.sim.cellId === s.cellId) {
          const vars = new Set(s.sim.plots.flatMap((p) => p.vars.map((v) => v.name)));
          let curVar: string | null = null;
          if (pin.part.kind === "vsource" || pin.part.kind === "iprobe" || pin.part.kind === "port") {
            const v = `i(v${pin.part.name.toLowerCase()})`;
            if (vars.has(v)) curVar = v;
          } else if (pin.part.kind === "res" || pin.part.kind === "cap" || pin.part.kind === "ind") {
            const letter = pin.part.kind === "res" ? "r" : pin.part.kind === "cap" ? "c" : "l";
            const a = `i(@${letter}${pin.part.name.toLowerCase()}[i])`;
            const b = `@${letter}${pin.part.name.toLowerCase()}[i]`;
            if (vars.has(a)) curVar = a;
            else if (vars.has(b)) curVar = b;
          } else if (pin.part.kind === "device") {
            const dev = d.env.pdk.devices.find((x) => x.id === pin.part.device);
            const idx = dev ? dev.pins.findIndex((p) => p.name === pin.pin) : -1;
            if (idx >= 0) {
              const v = `i(x${pin.part.name.toLowerCase()}:${idx + 1})`;
              if (vars.has(v)) curVar = v;
            }
          }
          if (curVar) {
            highlightDevice(pin.part.name);
            requestPlotSignal(curVar);
            return redraw();
          }
          if (e.shiftKey && !d.cell.sim.pinCurrents) {
            actions.toast("Enable 'Save device pin currents' in Simulate → Options to plot pin currents.");
            return redraw();
          }
        }
        const wire = hitWire(d.cell, w.x, w.y, 6 / v.zoom);
        const net = pin ? d.conn.byPin.get(`${pin.part.id}.${pin.pin}`) : wire ? d.conn.byWire.get(wire.id) : undefined;
        if (net) {
          highlightNet(net.name);
          actions.probeNet(net.name);
        }
        return redraw();
      }

      // Shift+click on a device pin/terminal or wire immediately cross-probes into Waveforms!
      if (e.shiftKey && s.tool.type === "select") {
        if (pin) {
          let sig: string | null = null;
          if (pin.part.kind === "vsource" || pin.part.kind === "iprobe" || pin.part.kind === "port") {
            sig = `i(v${pin.part.name.toLowerCase()})`;
          } else if (pin.part.kind === "device") {
            const dev = d.env.pdk.devices.find((x) => x.id === pin.part.device);
            const idx = dev ? dev.pins.findIndex((p) => p.name === pin.pin) : -1;
            const pinCur = idx >= 0 ? `i(x${pin.part.name.toLowerCase()}:${idx + 1})` : null;
            const vars = new Set(s.sim.plots.flatMap((p) => p.vars.map((v) => v.name.toLowerCase())));
            if (pinCur && vars.has(pinCur)) sig = pinCur;
            else {
              const net = d.conn.byPin.get(`${pin.part.id}.${pin.pin}`);
              sig = net && !net.isGround ? `v(${net.name})` : pinCur;
            }
          } else {
            const net = d.conn.byPin.get(`${pin.part.id}.${pin.pin}`);
            if (net && !net.isGround) sig = `v(${net.name})`;
          }
          if (sig) {
            if (isElectrical(pin.part.kind) && pin.part.name) highlightDevice(pin.part.name);
            // A net voltage inside a descended block is plotted under its hierarchical name.
            const netV = /^v\((.+)\)$/.exec(sig)?.[1];
            if (netV) actions.plotNet(netV);
            else requestPlotSignal(sig);
            return redraw();
          }
        }
        const shiftWire = hitWire(d.cell, w.x, w.y, 6 / v.zoom);
        if (shiftWire && !hitPart(d.cell, d.env, w.x, w.y)) {
          const net = d.conn.byWire.get(shiftWire.id);
          if (net && !net.isGround) {
            highlightNet(net.name);
            actions.plotNet(net.name);
            return redraw();
          }
        }
      }

      const part = hitPart(d.cell, d.env, w.x, w.y);
      const wire = part ? null : hitWire(d.cell, w.x, w.y, 5 / v.zoom);
      if (part || wire) {
        const inSel = part ? s.selection.parts.includes(part.id) : s.selection.wires.includes(wire!.id);
        if (e.shiftKey) {
          const parts = part ? (inSel ? s.selection.parts.filter((x) => x !== part.id) : [...s.selection.parts, part.id]) : s.selection.parts;
          const wires = wire ? (inSel ? s.selection.wires.filter((x) => x !== wire.id) : [...s.selection.wires, wire.id]) : s.selection.wires;
          actions.select(parts, wires);
        } else if (!inSel) {
          actions.select(part ? [part.id] : [], wire ? [wire.id] : []);
        }
        // Broadcast selection to Virtuoso XL cross-probe (Layout & Waveforms)
        if (part) {
          if (part.kind === "label" || part.kind === "pin") {
            if (part.name) highlightNet(part.name, e.shiftKey);
          } else if (part.name) {
            highlightDevice(part.name, e.shiftKey);
          }
        } else if (wire) {
          const net = d.conn.byWire.get(wire.id);
          if (net) highlightNet(net.name, e.shiftKey);
        }
        mode = { type: "drag", x0: w.x, y0: w.y, dx: 0, dy: 0, moved: false };
        canvas.setPointerCapture(e.pointerId);
      } else {
        if (!e.shiftKey) {
          actions.select([], []);
          clearHighlight();
        }
        mode = { type: "box", x0: w.x, y0: w.y, x1: w.x, y1: w.y, add: e.shiftKey };
        canvas.setPointerCapture(e.pointerId);
      }
      redraw();
    }

    function onMove(e: PointerEvent) {
      const p = local(e);
      mouse = { ...p, inside: true };
      const v = view();
      const w = toWorld(p.x, p.y);
      if (mode.type === "pan") {
        if (rightPan && !rightPan.moved && Math.hypot(p.x - rightPan.sx, p.y - rightPan.sy) > 4) {
          rightPan.moved = true;
        }
        v.x = mode.vx - (p.x - mode.sx) / v.zoom;
        v.y = mode.vy - (p.y - mode.sy) / v.zoom;
      } else if (mode.type === "drag") {
        const dx = snap(w.x - mode.x0);
        const dy = snap(w.y - mode.y0);
        mode = { ...mode, dx, dy, moved: mode.moved || dx !== 0 || dy !== 0 };
      } else if (mode.type === "box") {
        mode = { ...mode, x1: w.x, y1: w.y };
      }
      reportPointer(w);
      redraw();
    }

    function onUp(e: PointerEvent) {
      const s = useApp.getState();
      const d = derived(s);
      if (mode.type === "drag") {
        const m = mode;
        mode = { type: "idle" };
        if (m.moved && d) actions.edit((c) => moveSelection(c, d.env, s.selection.parts, s.selection.wires, m.dx, m.dy));
      } else if (mode.type === "box" && mode.zoom) {
        const v = view();
        const { w: cw, h: ch } = size();
        const next = schematicViewForBox(boxFromCorners({ x: mode.x0, y: mode.y0 }, { x: mode.x1, y: mode.y1 }), cw, ch, { zoomNow: v.zoom });
        if (next) Object.assign(v, next);
        mode = { type: "idle" };
        // The tool zooms once, then hands back to Select.
        if (s.tool.type === "zoombox") actions.setTool({ type: "select" });
      } else if (mode.type === "box" && d) {
        const x1 = Math.min(mode.x0, mode.x1), x2 = Math.max(mode.x0, mode.x1);
        const y1 = Math.min(mode.y0, mode.y1), y2 = Math.max(mode.y0, mode.y1);
        if (x2 - x1 > 3 || y2 - y1 > 3) {
          const parts = d.cell.parts.filter((pt) => {
            const b = boxOf(pt, d.env);
            return b.x1 >= x1 && b.x2 <= x2 && b.y1 >= y1 && b.y2 <= y2;
          }).map((pt) => pt.id);
          const wires = d.cell.wires.filter((wr) => Math.min(wr.x1, wr.x2) >= x1 && Math.max(wr.x1, wr.x2) <= x2 && Math.min(wr.y1, wr.y2) >= y1 && Math.max(wr.y1, wr.y2) <= y2).map((wr) => wr.id);
          actions.select(mode.add ? [...new Set([...s.selection.parts, ...parts])] : parts, mode.add ? [...new Set([...s.selection.wires, ...wires])] : wires);
        }
        mode = { type: "idle" };
      } else if (mode.type === "pan") {
        mode = { type: "idle" };
        const cleanRight = e.button === 2 && rightPan && !rightPan.moved;
        rightPan = null;
        if (cleanRight && d) {
          const p = local(e);
          const v = view();
          const w = toWorld(p.x, p.y);
          const part = hitPart(d.cell, d.env, w.x, w.y);
          const wire = part ? null : hitWire(d.cell, w.x, w.y, 5 / v.zoom);
          if (part) {
            if (!s.selection.parts.includes(part.id)) actions.select([part.id], []);
            setMenu({ x: p.x, y: p.y, kind: "part", part });
          } else if (wire) {
            if (!s.selection.wires.includes(wire.id)) actions.select([], [wire.id]);
            setMenu({ x: p.x, y: p.y, kind: "wire", net: d.conn.byWire.get(wire.id) ?? null });
          } else {
            setMenu({ x: p.x, y: p.y, kind: "empty" });
          }
        }
      }
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      redraw();
    }

    function onDouble(e: MouseEvent) {
      const d = derived();
      if (!d) return;
      const p = local(e);
      const w = toWorld(p.x, p.y);
      if (mode.type === "wire") return finishWire(mode.fromSelect), redraw();
      const part = hitPart(d.cell, d.env, w.x, w.y);
      if (part?.kind === "block" && part.cell) return actions.descendBlock(part.cell, part.name);
      // The first click of the two selected the part; the second asks for its properties.
      if (part) return panelActions.showProps(true);
      const wire = part ? null : hitWire(d.cell, w.x, w.y, 6 / view().zoom);
      const net = wire ? d.conn.byWire.get(wire.id) : undefined;
      if (net) actions.probeNet(net.name);
    }

    function onWheel(e: WheelEvent) {
      e.preventDefault();
      setMenu(null);
      const p = local(e);
      const v = view();
      const before = toWorld(p.x, p.y);
      v.zoom = Math.max(0.3, Math.min(5, v.zoom * Math.exp(-e.deltaY * 0.0015)));
      v.x = before.x - p.x / v.zoom;
      v.y = before.y - p.y / v.zoom;
      redraw();
    }

    function onKey(e: KeyboardEvent) {
      if (e.code === "Space" && !(e.target instanceof HTMLInputElement)) {
        spaceDown = e.type === "keydown";
        redraw();
      }
      if (e.type === "keydown" && (e.key === "Escape" || e.key === "Enter") && mode.type === "wire") {
        finishWire(mode.fromSelect);
        e.stopPropagation();
        redraw();
      }
    }

    const leave = () => {
      mouse.inside = false;
      reportPointer(null);
      redraw();
    };
    const noMenu = (e: Event) => e.preventDefault();
    const onTheme = () => {
      colors = cssColors();
      redraw();
    };

    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointerleave", leave);
    canvas.addEventListener("dblclick", onDouble);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("contextmenu", noMenu);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKey, true);
    const ro = new ResizeObserver(redraw);
    ro.observe(canvas);
    const unsub = useApp.subscribe((s, prev) => {
      if (s.theme !== prev.theme) requestAnimationFrame(onTheme);
      if (s.tool.type !== "wire" && s.tool.type !== "select" && mode.type === "wire") mode = { type: "idle" };
      redraw();
    });
    const unsubPeople = useCollab.subscribe(redraw);
    const unsubOp = useOp.subscribe(redraw);
    const unsubCrossProbe = subscribeCrossProbe(redraw);
    redraw();
    return () => {
      unsub();
      unsubPeople();
      unsubOp();
      unsubCrossProbe();
      ro.disconnect();
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointerleave", leave);
      canvas.removeEventListener("dblclick", onDouble);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("contextmenu", noMenu);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKey, true);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  const run = (fn: () => void) => {
    setMenu(null);
    fn();
  };

  return (
    <>
      <canvas ref={ref} className="sheet" tabIndex={0} aria-label="Schematic" onPointerDownCapture={() => setActivePane("schematic")} onFocus={() => setActivePane("schematic")} />
      {menu && (
        <div ref={menuRef} className="ctx-menu" role="menu" style={{ left: menu.x, top: menu.y }}>
          {menu.kind === "part" && (
            <>
              <button role="menuitem" onClick={() => run(() => panelActions.showProps(true))}>Properties<kbd>Q</kbd></button>
              <button role="menuitem" onClick={() => run(() => actions.transform("rotate"))}>Rotate<kbd>R</kbd></button>
              <button role="menuitem" onClick={() => run(() => actions.transform("flip"))}>Mirror<kbd>M</kbd></button>
              {menu.part.kind === "block" && menu.part.cell && (
                <button role="menuitem" onClick={() => run(() => actions.descendBlock(menu.part.cell!, menu.part.name))}>Descend</button>
              )}
              <hr />
              <button role="menuitem" onClick={() => run(() => actions.duplicate())}>Duplicate<kbd>Ctrl+D</kbd></button>
              <button role="menuitem" className="danger" onClick={() => run(() => actions.deleteSelection())}>Delete<kbd>Del</kbd></button>
            </>
          )}
          {menu.kind === "wire" && (
            <>
              <button role="menuitem" onClick={() => run(() => panelActions.showProps(true))}>Properties<kbd>Q</kbd></button>
              {menu.net && !menu.net.isGround && (
                <button role="menuitem" onClick={() => run(() => actions.toggleTrace(menu.net!.name))}>
                  {traces.includes(menu.net.name) ? "Remove from plot" : "Plot net"}
                </button>
              )}
              <hr />
              <button role="menuitem" className="danger" onClick={() => run(() => actions.deleteSelection())}>Delete<kbd>Del</kbd></button>
            </>
          )}
          {menu.kind === "empty" && (
            <>
              <button role="menuitem" onClick={() => run(() => actions.setTool({ type: "wire" }))}>Wire<kbd>W</kbd></button>
              <button role="menuitem" onClick={() => run(() => actions.setTool({ type: "select" }))}>Select<kbd>Esc</kbd></button>
              <button role="menuitem" onClick={() => run(() => actions.zoomTo())}>Zoom to fit<kbd>F</kbd></button>
              {hasClip && (
                <>
                  <hr />
                  <button role="menuitem" onClick={() => run(() => actions.paste())}>Paste<kbd>Ctrl+V</kbd></button>
                </>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}

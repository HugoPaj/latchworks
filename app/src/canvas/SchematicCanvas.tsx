// The schematic sheet: Canvas2D rendering and all pointer interaction.
// It draws straight from the store, outside React's render cycle, so editing stays smooth.

import { useEffect, useRef, useState } from "react";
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
import { addWires, copySelection, moveSelection, moveWireEndpoint, paste as pasteClip, splitWireUnderPart, updatePart, type Clip } from "../../../core/model/edit.ts";
import { partBox, partPins, sideLabels, toWorld as partToWorld, type Box, type Env } from "../../../core/model/symbols.ts";
import { drawPart, type Colors, type DrawEnv } from "../model/symbols-draw.ts";
import { isElectrical, snap, type Cell, type Part, type Wire } from "../../../core/model/types.ts";
import { actions, derived, simData, useApp } from "../store.ts";
import { traceColor } from "../ui/colors.ts";
import { panelActions } from "../ui/panels.ts";
import { drawPresence } from "../collab/presence.ts";
import { commentPins, drawCommentPins } from "./comment-pins.ts";
import { badgesOf, drawConstraintBadges, drawnBadges } from "./constraint-badges.ts";
import { badgeAt } from "../model/schematic-constraints.ts";
import { constraintActions } from "../model/schematic-constraints-actions.ts";
import { reportPointer, useCollab } from "../collab/session.ts";
import type { Region } from "../../../core/oppoint.ts";
import { boxFromCorners, schematicViewForBox } from "./zoom-box.ts";
import { annotateMode, annotationLines, opKindLabel, opRows, REGIONS, regionVar, type AnnotateMode } from "../model/oppoint.ts";
import { opView, useOp, type OpView } from "../opstate.ts";
import { annotationFont, drawAnnotations, layoutAnnotations, placeLabels, type Annotation, type LabelPlace } from "./annotate.ts";
import { ContextMenu, isMenuKey } from "../ui/ContextMenu.tsx";
import { NamePrompt } from "../ui/NamePrompt.tsx";
import { schematicMenuItems, type SchematicMenuTarget } from "./schematic-menu.ts";
import type { State } from "../store/state.ts";
import { hitIssueMarker, hoverCursor, isNetOnlyPart, ISSUE_RADIUS, issuePill, netPill, pinPill, placeHoverPill, probeNetAction, probePinAction, type Pill, type ProbeContext } from "./schematic-hover.ts";
import { ctrlDragDuplicates, marqueeKind, marqueeSelect, netSelection, selectClickIntent, selectStartsWire } from "./schematic-select.ts";
import { alignmentGuides, nudgeDelta, snapRings, wheelAction, type Guides } from "./schematic-guides.ts";
import { inlineEditFor, inlinePatch, netNameConfig, type InlineConfig } from "./schematic-inline.ts";
import { pasteOffset } from "./schematic-paste.ts";
import { cellBlockProto, cellDropProblem, registerCellDropTarget } from "./schematic-drop.ts";
import { altPress, dragDelta, dragRelease, hitWireEnd, snapWireEnd, type EndSnap } from "./schematic-drag.ts";
import {
  draftHead,
  draftSegments,
  DRAG_THRESHOLD,
  endWire,
  flipElbow,
  netAtPoint,
  netShort,
  popWaypoint,
  pressReleaseCommits,
  previewSegments,
  resolveWireSnap,
  shortPill,
  startDraft,
  wireClick,
  WIRE_SNAP_RADIUS,
  type WireClick,
  type WireDraft,
  type WireSnap,
} from "./schematic-wire.ts";

interface View {
  x: number;
  y: number;
  zoom: number;
}

const views = new Map<string, View>();

type Mode =
  | { type: "idle" }
  /** Panning; a wire being drawn when the pan started carries on after it (`resume`). */
  | { type: "pan"; sx: number; sy: number; vx: number; vy: number; resume?: WireMode }
  | { type: "box"; x0: number; y0: number; x1: number; y1: number; add: boolean; zoom?: boolean }
  | {
      type: "drag";
      x0: number;
      y0: number;
      dx: number;
      dy: number;
      moved: boolean;
      /** Alt+drag: move the selection off its wires. */
      detach?: boolean;
      /** Alt+click on a pin or wire: plotted on release when the pointer did not move. */
      deferredPlot?: () => void;
      /** What an Alt+drag picks up, selected once the pointer moves. */
      pending?: { parts: string[]; wires: string[] };
      /** Ctrl+drag: a copy of this is dragged, the originals stay put. */
      dup?: Clip;
    }
  /** Dragging one end of a wire (or the corner it makes) to `to`. */
  | { type: "wire-end"; wire: string; end: "start" | "end"; x0: number; y0: number; to: EndSnap; moved: boolean }
  | WireMode;

/** Drawing a wire: the draft, and the press that started it while the button is still down (screen pixels). */
type WireMode = { type: "wire"; draft: WireDraft; fromSelect: boolean; press?: { x: number; y: number } };

function cssColors(): Colors & { grid: string; wire: string; select: string; marker: string; error: string; warn: string; panel: string; line: string; lineStrong: string; opText: string; region: Record<Region, string> } {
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
    marker: v("--select"),
    error: v("--error"),
    warn: v("--warn"),
    panel: v("--panel"),
    line: v("--line"),
    lineStrong: v("--line-strong"),
    opText: v("--op-ink"),
    region: Object.fromEntries(REGIONS.map((r) => [r, v(regionVar(r))])) as Record<Region, string>,
  };
}

/** Cadence-style hollow 45° snap diamond: visually distinct from filled solder junctions and ERC diamonds. */
function drawSnapDiamond(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, stroke: string, lineWidth: number, fill?: string) {
  ctx.beginPath();
  ctx.moveTo(x, y - r);
  ctx.lineTo(x + r, y);
  ctx.lineTo(x, y + r);
  ctx.lineTo(x - r, y);
  ctx.closePath();
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  ctx.strokeStyle = stroke;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
}

function distToWire(px: number, py: number, w: Wire): number {
  const dx = w.x2 - w.x1;
  const dy = w.y2 - w.y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - w.x1) * dx + (py - w.y1) * dy) / len2));
  return Math.hypot(px - (w.x1 + t * dx), py - (w.y1 + t * dy));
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

/** Pins Select may start a wire from: not a label's, ground's, supply's or no-connect's (a click picks those up). */
const wireStartPart = (part: Part) => selectStartsWire(part.kind);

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

// ---------- probe and hover lookups ----------

/** Every vector name a run saved, remembered per run. */
const varSets = new WeakMap<object, Set<string>>();
function savedVars(plots: State["sim"]["plots"]): Set<string> {
  let set = varSets.get(plots);
  if (!set) varSets.set(plots, (set = new Set(plots.flatMap((p) => p.vars.map((v) => v.name)))));
  return set;
}

/** What a Probe click can plot in this schematic right now. */
function probeContext(s: State, cell: Cell): ProbeContext {
  const simDone = s.sim.status === "done" && s.sim.cellId === s.cellId;
  return { simDone, vars: simDone ? savedVars(s.sim.plots) : new Set(), pinCurrents: !!cell.sim.pinCurrents, traces: s.traces };
}

/** A PDK device's pin names in netlist order (its pin currents are numbered by them). */
function devicePinsOf(part: Part, env: Env): string[] | undefined {
  if (part.kind !== "device") return undefined;
  return env.pdk.devices.find((x) => x.id === part.device)?.pins.map((p) => p.name);
}

/** A net's voltage in an operating-point run. */
function opVolts(op: { vars: { name: string }[]; data: ArrayLike<number>[] }, net: string): number | undefined {
  const idx = op.vars.findIndex((x) => x.name === `v(${net})`);
  return idx < 0 ? undefined : op.data[idx][0];
}

/** An open context menu: where (viewport coordinates) and for what. */
type CtxMenu = { x: number; y: number; target: SchematicMenuTarget };

/** The in-place field: where (viewport coordinates), what it edits, and the part, or the point a new net label goes. */
type InlineEdit = { x: number; y: number; centered?: boolean; cfg: InlineConfig; partId?: string; at?: { x: number; y: number }; cellId: string };

/** What placing, pasting or dragging shows: guides, rings where pins connect, and the wire a two-pin part opens. */
interface Feedback {
  guides: Guides;
  rings: { x: number; y: number }[];
  split: { p1: { x: number; y: number }; p2: { x: number; y: number } } | null;
}
let feedbackCache: { cell: Cell; env: Env; key: string; src: unknown; fb: Feedback } | null = null;

export function SchematicCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);
  const [menu, setMenu] = useState<CtxMenu | null>(null);
  const [blockPrompt, setBlockPrompt] = useState<{ initial: string; make: (name: string) => string | void } | null>(null);
  const [inline, setInline] = useState<InlineEdit | null>(null);
  /** Sheet-to-viewport mapping and the in-place editor's openers, set by the canvas effect. */
  const api = useRef<{ openPart: (partId: string) => void; nameNet: (at: { x: number; y: number }, initial: string | undefined) => void } | null>(null);
  // Subscribe React lifecycle to cross-probe state as well as imperative canvas redraws.
  useCrossProbe();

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
    // For automated UI tests: whether a wire is being drawn (Enter ends it, Esc throws it away).
    (window as unknown as { latchworksWiring?: () => boolean }).latchworksWiring = () => mode.type === "wire" || (mode.type === "pan" && !!mode.resume);
    // For automated UI tests: the layout-intent badges last drawn (sheet coordinates).
    (window as unknown as { latchworksBadges?: () => unknown }).latchworksBadges = () => drawnBadges().rects.map((r) => ({ key: r.badge.key, label: r.badge.label, x: (r.x1 + r.x2) / 2, y: (r.y1 + r.y2) / 2, dot: r.dot }));
    const toWorld = (sx: number, sy: number) => {
      const v = view();
      return { x: sx / v.zoom + v.x, y: sy / v.zoom + v.y };
    };
    /** A sheet point in viewport coordinates (for fields laid over the canvas). */
    const toClient = (x: number, y: number) => {
      const v = view();
      const r = canvas.getBoundingClientRect();
      return { x: r.left + (x - v.x) * v.zoom, y: r.top + (y - v.y) * v.zoom };
    };

    /** Opens the in-place field directly over a label, pin name, or passive's value text. */
    function openInline(part: Part, env: Env): boolean {
      const cfg = inlineEditFor(part);
      if (!cfg) return false;
      let at: { x: number; y: number };
      let centered = false;
      if (cfg.kind === "value") {
        const sub = labelCache?.places.get(part)?.at.sub ?? sideLabels(part, env)?.at.sub;
        if (sub) {
          const wp = partToWorld(part, sub[0], sub[1]);
          at = toClient(wp.x, wp.y);
          centered = Math.abs(wp.x - part.x) < 4;
        } else {
          const b = boxOf(part, env);
          at = toClient(b.x2 + 4, (b.y1 + b.y2) / 2);
        }
      } else if (part.kind === "label") {
        at = toClient(part.x, part.y - 8);
        centered = true;
      } else {
        at = toClient(part.x, part.y);
      }
      setMenu(null);
      setInline({ x: at.x, y: at.y, centered, cfg, partId: part.id, cellId: useApp.getState().cellId });
      return true;
    }
    api.current = {
      openPart: (id) => {
        const d = derived();
        const part = d?.cell.parts.find((p) => p.id === id);
        if (d && part) openInline(part, d.env);
      },
      nameNet: (at, initial) => {
        const c = toClient(at.x, at.y);
        setMenu(null);
        setInline({ x: c.x, y: c.y, cfg: netNameConfig(initial), at, cellId: useApp.getState().cellId });
      },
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

    /** The nearest pin within `tol`; `only` keeps the pins of some parts (Select wires only from `selectStartsWire`). */
    function hitPin(cell: Cell, env: Env, x: number, y: number, tol: number, only?: (part: Part) => boolean) {
      let best: { part: Part; pin: string; x: number; y: number; d: number } | null = null;
      for (const part of cell.parts) {
        if (only && !only(part)) continue;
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

    /** What a wire being drawn snaps to at `w`: the pin there (`pin`, else looked up), a wire, or the grid. */
    function wireTarget(cell: Cell, env: Env, w: { x: number; y: number }, zoom: number, pin?: { x: number; y: number } | null): WireSnap {
      const pinTol = Math.min(7 / Math.min(zoom, 1.5), 8);
      const p = pin !== undefined ? pin : hitPin(cell, env, w.x, w.y, pinTol);
      return resolveWireSnap(w, p, cell.wires, WIRE_SNAP_RADIUS / zoom, snap);
    }
    /** The net at a sheet point: a pin's on it, else a wire's through it. */
    function netAt(cell: Cell, env: Env, conn: { byPin: Map<string, Net>; byWire: Map<string, Net> }, at: { x: number; y: number }): Net | undefined {
      const pin = hitPin(cell, env, at.x, at.y, 0.5);
      return netAtPoint(at, pin ? [{ x: pin.x, y: pin.y, net: conn.byPin.get(`${pin.part.id}.${pin.pin}`) }] : [], cell.wires, conn.byWire);
    }

    /** The cell as it should be drawn right now (including an in-progress drag). */
    function shownCell(): { cell: Cell; env: Env } | null {
      const d = derived();
      if (!d) return null;
      if (mode.type === "drag" && mode.moved) {
        const sel = useApp.getState().selection;
        // The dragged copy only changes when the pointer crosses a grid line.
        if (!dragged || dragged.from !== d.cell || dragged.sel !== (mode.dup ?? sel) || dragged.dx !== mode.dx || dragged.dy !== mode.dy) {
          if (mode.dup) {
            // Ctrl+drag: the copy moves, the originals stay where they are.
            const r = pasteClip(d.cell, mode.dup, mode.dx, mode.dy);
            dragged = { from: d.cell, sel: mode.dup, dx: mode.dx, dy: mode.dy, cell: r.cell, moving: { parts: r.parts, wires: r.wires } };
          } else dragged = { from: d.cell, sel, dx: mode.dx, dy: mode.dy, cell: moveSelection(d.cell, d.env, sel.parts, sel.wires, mode.dx, mode.dy, { detach: mode.detach }) };
        }
        return { cell: dragged.cell, env: d.env };
      }
      if (mode.type === "wire-end" && mode.moved) {
        const m = mode;
        if (!dragged || dragged.from !== d.cell || dragged.sel !== m.wire || dragged.dx !== m.to.x || dragged.dy !== m.to.y) {
          dragged = { from: d.cell, sel: m.wire, dx: m.to.x, dy: m.to.y, cell: moveWireEndpoint(d.cell, d.env, m.wire, m.end, m.to.x, m.to.y) };
        }
        return { cell: dragged.cell, env: d.env };
      }
      dragged = null;
      return { cell: d.cell, env: d.env };
    }
    let dragged: { from: Cell; sel: unknown; dx: number; dy: number; cell: Cell; moving?: { parts: string[]; wires: string[] } } | null = null;

    /**
     * Guides, connection rings and the wire a lone two-pin part would open, for the ghost being
     * placed, the clipboard being pasted, or the parts being dragged (remembered per drawing and spot).
     */
    function placementFeedback(s: State, cell: Cell, env: Env, original: Cell, world: { x: number; y: number }, viewKey: string, inViewBox: (b: Box) => boolean): Feedback | null {
      let movingParts: Part[] = [];
      let movingWires = new Set<string>();
      let key = "";
      let src: unknown = null;
      if (s.tool.type === "place" && mouse.inside && mode.type === "idle") {
        const ghost = { ...s.tool.proto, id: "ghost", name: s.tool.proto.name ?? "", x: snap(world.x), y: snap(world.y) } as Part;
        movingParts = [ghost];
        key = `place:${ghost.x},${ghost.y}|${viewKey}`;
        src = s.tool.proto;
      } else if (s.tool.type === "paste" && s.clip && mouse.inside && mode.type === "idle") {
        const { dx, dy } = pasteOffset(s.clip, world);
        movingParts = s.clip.parts.map((p) => ({ ...p, x: p.x + dx, y: p.y + dy }));
        key = `paste:${dx},${dy}|${viewKey}`;
        src = s.clip;
      } else if (mode.type === "drag" && mode.moved && dragged) {
        const sel = dragged.moving ?? s.selection;
        const ids = new Set(sel.parts);
        movingParts = cell.parts.filter((p) => ids.has(p.id));
        movingWires = new Set(sel.wires);
        key = `drag:${mode.dx},${mode.dy}|${viewKey}`;
        src = sel;
      } else return null;
      if (feedbackCache && feedbackCache.cell === cell && feedbackCache.env === env && feedbackCache.key === key && feedbackCache.src === src) return feedbackCache.fb;
      const movingIds = new Set(movingParts.map((p) => p.id));
      const moving = movingParts.length <= 24 ? movingParts.flatMap((p) => partPins(p, env)) : [];
      const stillPins: { x: number; y: number }[] = [];
      for (const p of cell.parts) if (!movingIds.has(p.id) && inViewBox(boxOf(p, env))) stillPins.push(...pinsOf(p, env));
      // Wires the drag stretched are not targets; only wires that stay where they were.
      const unchanged = new Set(original.wires);
      const stillWires = cell.wires.filter((w) => !movingWires.has(w.id) && (mode.type !== "drag" || unchanged.has(w)));
      let split: Feedback["split"] = null;
      // Placing and dragging put a lone two-pin part in series with a stationary wire under it (pasting does not).
      const lone = !key.startsWith("paste:") && movingParts.length === 1 && movingWires.size === 0 ? movingParts[0] : null;
      if (lone) {
        const eligible = mode.type === "drag" && !mode.detach && !mode.dup ? new Set(stillWires.map((w) => w.id)) : undefined;
        split = splitWireUnderPart(cell, env, lone, eligible).split;
      }
      const fb: Feedback = { guides: moving.length ? alignmentGuides(moving, stillPins) : { h: null, v: null }, rings: snapRings(moving, stillPins, stillWires), split };
      feedbackCache = { cell, env, key, src, fb };
      return fb;
    }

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
      const dragging = (mode.type === "drag" || mode.type === "wire-end") && mode.moved;
      const conn = d.conn;
      // While Ctrl+dragging a copy, the copy is what is shown selected.
      const shownSel = mode.type === "drag" && mode.moved && dragged?.moving ? dragged.moving : s.selection;
      const selParts = new Set(shownSel.parts);
      const selWires = new Set(shownSel.wires);
      const world = toWorld(mouse.x, mouse.y);

      // What is under the pointer: a selected wire's end handle, else a pin, else a part's body, else a wire segment or end.
      // Seven pixels on screen, but never so far in the drawing that a click on a part's body grabs one of its pins (zoomed far out).
      const pinTol = Math.min(7 / Math.min(v.zoom, 1.5), 8);
      const selEndHot = !dragging && mouse.inside && mode.type === "idle" && s.tool.type === "select" && selWires.size > 0
        ? hitWireEnd(cell.wires.filter((wr) => selWires.has(wr.id)), world, v.zoom)
        : null;
      // In Select, a label, ground, supply or no-connect is picked up by its body, so its pin is not offered as a wire start.
      const pinFilter = s.tool.type === "select" && mode.type === "idle" ? wireStartPart : undefined;
      const hot = !selEndHot && mouse.inside && mode.type !== "drag" && mode.type !== "wire-end" && mode.type !== "box" && s.tool.type !== "place" && s.tool.type !== "paste" ? hitPin(cell, env, world.x, world.y, pinTol, pinFilter) : null;
      const hotPinNet = hot && !dragging ? conn.byPin.get(`${hot.part.id}.${hot.pin}`) : undefined;
      // The part a click would pick is framed with a dashed hairline before it is clicked.
      const overAny = !selEndHot && !hot && !dragging && mouse.inside && mode.type === "idle" && s.tool.type === "select" ? hitPart(cell, env, world.x, world.y) : null;
      // Any other wire's end handle, only when no pin or part is under the pointer (matches onDown).
      const endHot = selEndHot ?? (!dragging && mouse.inside && mode.type === "idle" && s.tool.type === "select" && !hot && !overAny ? hitWireEnd(cell.wires, world, v.zoom) : null);
      // The issue marker under the pointer, in Select.
      const hoverIssue = !dragging && mouse.inside && mode.type === "idle" && s.tool.type === "select" ? hitIssueMarker(d.issues, world, ISSUE_RADIUS / v.zoom) : null;

      // The net under the pointer is highlighted as a whole, and the segment itself a little more.
      // A net label or port names its net, so hovering one lights the net up too; so does a pin.
      let hotNet: Net | null = null;
      let hotWire: Wire | null = null;
      if (!dragging && mouse.inside && mode.type === "idle" && (s.tool.type === "select" || s.tool.type === "probe")) {
        hotWire = hot || overAny ? null : hitWire(cell, world.x, world.y, 5 / v.zoom);
        if (hotWire) hotNet = conn.byWire.get(hotWire.id) ?? null;
        else if (overAny && isNetOnlyPart(overAny.kind)) {
          const p0 = pinsOf(overAny, env)[0];
          hotNet = (p0 && conn.byPin.get(`${overAny.id}.${p0.name}`)) || (overAny.name ? conn.byName.get(overAny.name) ?? null : null);
        } else if (hotPinNet) hotNet = hotPinNet;
      }
      // Labels and ports on the hot net (connected by name anywhere on the sheet) light up with it.
      const hotNetParts = hotNet ? new Set(hotNet.pins.map((p) => p.part.id)) : null;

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
      const viewKey = `${Math.round(v.x)},${Math.round(v.y)},${v.zoom.toFixed(2)}`;
      const feedback = placementFeedback(s, cell, env, d.cell, world, viewKey, (b) => inView(b.x1, b.y1, b.x2, b.y2));
      // Plain wires go to the screen as one path; bus wires (>1 bit), selected and highlighted ones follow.
      const cp = getCrossProbeState();
      const special: Wire[] = [];
      const cpLitIds = new Set<string>();
      const busWires: { wr: Wire; width: number }[] = [];
      const visible: Wire[] = [];
      ctx.strokeStyle = colors.wire;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (const wr of cell.wires) {
        if (!wireInView(wr)) continue;
        visible.push(wr);
        // A wire keeps the net it had before the drag, so a bus stays drawn as one while it moves.
        const before = conn.byWire.get(wr.id);
        const net = dragging ? undefined : before;
        const cpLit = !!net && isNetHighlighted(cp, net.name);
        if (cpLit) cpLitIds.add(wr.id);
        const isHot = !!net && net === hotNet;
        // A bus keeps its slash and width tag while it is hovered, selected or dragged.
        const bus = !!before && before.width > 1;
        if (bus) busWires.push({ wr, width: before.width });
        if (selWires.has(wr.id) || isHot || cpLit) {
          special.push(wr);
          continue;
        }
        if (bus) continue;
        ctx.moveTo(wr.x1, wr.y1);
        ctx.lineTo(wr.x2, wr.y2);
      }
      ctx.stroke();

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
        const cpLit = cpLitIds.has(wr.id);
        const net = conn.byWire.get(wr.id);
        const bus = !!net && net.width > 1;
        // Uniform wire weight (matching device leads at 1.6) so colour highlights meet pins cleanly with zero bulge.
        ctx.strokeStyle = selected || cpLit ? colors.select : colors.marker;
        ctx.lineWidth = bus ? 3.2 : 1.6;
        ctx.beginPath();
        ctx.moveTo(wr.x1, wr.y1);
        ctx.lineTo(wr.x2, wr.y2);
        ctx.stroke();
      }
      // While dragging, the drawing changes on every grid step: work the dots out from
      // the wires in view only. Otherwise they are remembered for the whole sheet.
      const selEnds = new Set<string>();
      for (const wr of visible) {
        if (!selWires.has(wr.id) && !cpLitIds.has(wr.id)) continue;
        selEnds.add(`${wr.x1},${wr.y1}`);
        selEnds.add(`${wr.x2},${wr.y2}`);
      }
      const hotEnds = new Set<string>();
      if (hotNet) {
        for (const wr of visible) {
          if (conn.byWire.get(wr.id) !== hotNet) continue;
          hotEnds.add(`${wr.x1},${wr.y1}`);
          hotEnds.add(`${wr.x2},${wr.y2}`);
        }
      }
      for (const j of dragging ? junctions({ ...cell, wires: visible }) : junctionsOf(cell)) {
        if (!inView(j.x, j.y, j.x, j.y)) continue;
        const k = `${j.x},${j.y}`;
        ctx.fillStyle = selEnds.has(k) ? colors.select : hotEnds.has(k) ? colors.marker : colors.wire;
        ctx.beginPath();
        ctx.arc(j.x, j.y, 2.3, 0, Math.PI * 2);
        ctx.fill();
      }

      // A two-pin part placed or dragged onto a wire opens it: the stretch between its pins is
      // cleared, so what the drop will do is plain before it happens.
      if (feedback?.split) {
        const { p1, p2 } = feedback.split;
        ctx.save();
        ctx.strokeStyle = colors.bg;
        ctx.lineCap = "butt";
        ctx.lineWidth = 6;
        ctx.beginPath();
        const ux = Math.sign(p2.x - p1.x);
        const uy = Math.sign(p2.y - p1.y);
        ctx.moveTo(p1.x + ux * 2.5, p1.y + uy * 2.5);
        ctx.lineTo(p2.x - ux * 2.5, p2.y - uy * 2.5);
        ctx.stroke();
        ctx.restore();
      }

      // Wire ends: crisp vertex squares on selected wires, and a Cadence-style hollow diamond on the
      // hovered or snapped end so grips never look like solder junctions.
      if (s.tool.type === "select") {
        const hs = 2.6 / v.zoom;
        ctx.lineWidth = 1.2 / v.zoom;
        ctx.strokeStyle = colors.select;
        ctx.fillStyle = colors.bg;
        for (const wr of cell.wires) {
          if (!selWires.has(wr.id) || !wireInView(wr)) continue;
          for (const [x, y] of [[wr.x1, wr.y1], [wr.x2, wr.y2]]) {
            ctx.fillRect(x - hs, y - hs, hs * 2, hs * 2);
            ctx.strokeRect(x - hs, y - hs, hs * 2, hs * 2);
          }
        }
        if (endHot) {
          drawSnapDiamond(ctx, endHot.x, endHot.y, 5 / v.zoom, colors.marker, 1.4 / v.zoom, colors.bg);
        }
        if (mode.type === "wire-end") {
          if (mode.to.to !== "grid") {
            drawSnapDiamond(ctx, mode.to.x, mode.to.y, 5.5 / v.zoom, colors.marker, 1.5 / v.zoom, colors.bg);
          } else {
            const cr = 3.5 / v.zoom;
            ctx.strokeStyle = colors.marker;
            ctx.lineWidth = 1.2 / v.zoom;
            ctx.beginPath();
            ctx.moveTo(mode.to.x - cr, mode.to.y);
            ctx.lineTo(mode.to.x + cr, mode.to.y);
            ctx.moveTo(mode.to.x, mode.to.y - cr);
            ctx.lineTo(mode.to.x, mode.to.y + cr);
            ctx.stroke();
          }
        }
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
      // Blocks show the view the open testbench's view configuration gives them.
      const drawEnv: DrawEnv = cell.viewConfig ? { ...env, viewConfig: cell.viewConfig } : env;
      for (const part of cell.parts) {
        const b = boxOf(part, env);
        if (!inView(b.x1, b.y1, b.x2, b.y2)) continue;
        const cpHit = isDeviceHighlighted(cp, part.name) || ((part.kind === "label" || part.kind === "pin") && isNetHighlighted(cp, part.name));
        const selected = selParts.has(part.id);
        if (selected || cpHit) {
          ctx.strokeStyle = colors.select;
          ctx.lineWidth = hair;
          // Selected: a solid frame. Picked in another view: the same frame, dashed.
          if (!selected) ctx.setLineDash([4 * hair, 3 * hair]);
          ctx.strokeRect(b.x1 - 3, b.y1 - 3, b.x2 - b.x1 + 6, b.y2 - b.y1 + 6);
          ctx.setLineDash([]);
        }
        const netLit = !!hotNetParts && (part.kind === "label" || part.kind === "pin") && hotNetParts.has(part.id);
        drawPart(ctx, part, drawEnv, colors, selected || cpHit ? colors.select : netLit ? colors.marker : colors.ink, part.kind === "pin" && hasWireAt(cell, partToWorld(part, part.dir === "out" ? 17 : -17, 0)), labelPlaces.get(part)?.at);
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
          ctx.arc(mx, my, 2.6, 0, Math.PI * 2);
          ctx.fillStyle = traceColor(i);
          ctx.fill();
          ctx.strokeStyle = colors.bg;
          ctx.lineWidth = 1.2;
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
      let chips: Box[] = simVolts ? voltageChips((net) => opVolts(op, net.name)) : [];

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
      // Layout intent: matched groups, symmetric pairs and net rules (canvas/constraint-badges.ts).
      if (d) drawConstraintBadges(ctx, badgesOf(cell, env, d.conn), v.zoom, s.selection);

      // Tool feedback.
      const sx = snap(world.x);
      const sy = snap(world.y);
      if (feedback) {
        const { h: gh, v: gv } = feedback.guides;
        if (gh || gv) {
          ctx.save();
          ctx.strokeStyle = colors.marker;
          ctx.globalAlpha = 0.55;
          ctx.lineWidth = 1 / v.zoom;
          ctx.setLineDash([4 / v.zoom, 3 / v.zoom]);
          ctx.beginPath();
          if (gh) ctx.moveTo(gh.x1 - 12, gh.y), ctx.lineTo(gh.x2 + 12, gh.y);
          if (gv) ctx.moveTo(gv.x, gv.y1 - 12), ctx.lineTo(gv.x, gv.y2 + 12);
          ctx.stroke();
          ctx.restore();
        }
      }
      if (s.tool.type === "place" && mouse.inside) {
        ctx.globalAlpha = 0.88;
        drawPart(ctx, { ...s.tool.proto, id: "ghost", name: s.tool.proto.name ?? "", x: sx, y: sy } as Part, env, colors, colors.marker);
        ctx.globalAlpha = 1;
      }
      if (s.tool.type === "paste" && s.clip && mouse.inside) {
        // The clipboard floats under the pointer, centred on it.
        const { dx, dy } = pasteOffset(s.clip, world);
        ctx.globalAlpha = 0.85;
        ctx.strokeStyle = colors.marker;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        for (const wr of s.clip.wires) {
          ctx.moveTo(wr.x1 + dx, wr.y1 + dy);
          ctx.lineTo(wr.x2 + dx, wr.y2 + dy);
        }
        ctx.stroke();
        for (const p of s.clip.parts) drawPart(ctx, { ...p, x: p.x + dx, y: p.y + dy }, env, colors, colors.marker);
        ctx.globalAlpha = 1;
      }
      if (feedback) {
        // Crisp hollow snap diamonds where a moving pin meets a pin or opens a wire in series.
        const rings = feedback.split ? [...feedback.rings, feedback.split.p1, feedback.split.p2] : feedback.rings;
        if (rings.length) {
          const seen = new Set<string>();
          for (const r of rings) {
            const k = `${r.x},${r.y}`;
            if (seen.has(k)) continue;
            seen.add(k);
            drawSnapDiamond(ctx, r.x, r.y, 4.8 / v.zoom, colors.good, 1.5 / v.zoom, colors.bg);
          }
        }
      }
      if (overAny && !selParts.has(overAny.id)) {
        const b = boxOf(overAny, env);
        ctx.strokeStyle = colors.marker;
        ctx.lineWidth = 1 / v.zoom;
        ctx.setLineDash([4 / v.zoom, 3 / v.zoom]);
        ctx.strokeRect(b.x1 - 3, b.y1 - 3, b.x2 - b.x1 + 6, b.y2 - b.y1 + 6);
        ctx.setLineDash([]);
      }
      if (hot) {
        drawSnapDiamond(ctx, hot.x, hot.y, 4.8 / v.zoom, colors.marker, 1.5 / v.zoom, colors.bg);
      }
      // A wire being drawn: placed corners solid, live rubber-band leg dashed, Cadence snap diamond on wire targets.
      let wireTo: WireSnap | null = null;
      let wireToNet: Net | undefined;
      let wireShort: { from: string; to: string } | null = null;
      if (mode.type === "wire") {
        wireTo = resolveWireSnap(world, mouse.inside ? hot : null, cell.wires, WIRE_SNAP_RADIUS / v.zoom, snap);
        if (wireTo.to !== "grid") {
          wireToNet = wireTo.to === "pin" && hot ? hotPinNet : netAt(cell, env, conn, wireTo);
          wireShort = netShort(netAt(cell, env, conn, mode.draft.start), wireToNet);
        }
        const tone = wireShort ? colors.error : colors.marker;
        const committed = draftSegments(mode.draft);
        const live = previewSegments(mode.draft, wireTo);
        if (committed.length) {
          ctx.strokeStyle = tone;
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          for (const seg of committed) {
            ctx.moveTo(seg.x1, seg.y1);
            ctx.lineTo(seg.x2, seg.y2);
          }
          ctx.stroke();
        }
        if (live.length) {
          ctx.save();
          ctx.strokeStyle = tone;
          ctx.lineWidth = 1.6;
          ctx.setLineDash([5 / v.zoom, 3 / v.zoom]);
          ctx.beginPath();
          for (const seg of live) {
            ctx.moveTo(seg.x1, seg.y1);
            ctx.lineTo(seg.x2, seg.y2);
          }
          ctx.stroke();
          ctx.restore();
        }
        // Subtle corner tick at the last placed corner (what Backspace takes back).
        if (committed.length) {
          const head = draftHead(mode.draft);
          const cs = 2.2 / v.zoom;
          ctx.fillStyle = colors.bg;
          ctx.strokeStyle = tone;
          ctx.lineWidth = 1.2 / v.zoom;
          ctx.fillRect(head.x - cs, head.y - cs, cs * 2, cs * 2);
          ctx.strokeRect(head.x - cs, head.y - cs, cs * 2, cs * 2);
        }
        if (wireTo.to === "wire") {
          drawSnapDiamond(ctx, wireTo.x, wireTo.y, 5 / v.zoom, tone, 1.5 / v.zoom, colors.bg);
        }
      } else if (s.tool.type === "wire" && mouse.inside && !hot) {
        drawSnapDiamond(ctx, sx, sy, 3.8 / v.zoom, colors.marker, 1.2 / v.zoom);
      }
      if (mode.type === "box") {
        // Zoom box: dashed blue. Window (left to right): solid blue. Crossing (right to left): dashed green.
        const crossing = !mode.zoom && marqueeKind(mode.x0, mode.x1) === "crossing";
        const tone = crossing ? colors.good : colors.select;
        ctx.fillStyle = tone + "14";
        ctx.strokeStyle = tone;
        ctx.lineWidth = 1 / v.zoom;
        ctx.setLineDash(crossing ? [6 / v.zoom, 3 / v.zoom] : mode.zoom ? [4 / v.zoom, 3 / v.zoom] : []);
        const bx = Math.min(mode.x0, mode.x1), by = Math.min(mode.y0, mode.y1);
        ctx.fillRect(bx, by, Math.abs(mode.x1 - mode.x0), Math.abs(mode.y1 - mode.y0));
        ctx.strokeRect(bx, by, Math.abs(mode.x1 - mode.x0), Math.abs(mode.y1 - mode.y0));
        ctx.setLineDash([]);
      }

      // One pill beside the pointer: an issue, what a Probe click would plot, the pin, or the net.
      const editingInline = (document.activeElement as HTMLElement | null)?.dataset?.schematic === "inline-edit";
      let pill: Pill | null = null;
      if (mouse.inside && !dragging && !editingInline) {
        if (hoverIssue) pill = issuePill(hoverIssue);
        else if (mode.type === "wire" && wireShort) pill = shortPill(wireShort);
        else if (mode.type === "wire" && wireTo?.to === "wire" && wireToNet) pill = netPill(wireToNet, s.traces);
        else if (s.tool.type === "probe" && mode.type === "idle" && (hot || hotWire)) {
          const act = hot ? probePinAction(hot.part, hot.pin, hotPinNet, devicePinsOf(hot.part, env), probeContext(s, cell)) : probeNetAction(hotNet ?? undefined, s.traces);
          if (act.kind !== "none") pill = act.pill;
        } else if (hot && (s.tool.type === "select" || s.tool.type === "wire") && (mode.type === "idle" || mode.type === "wire")) {
          pill = pinPill(hot.part, hot.pin, hotPinNet);
        }
        if (!pill && hotNet && mode.type === "idle") {
          const volts = op && !s.sim.stale ? opVolts(op, hotNet.name) : opv?.net(hotNet.name);
          pill = netPill(hotNet, s.traces, volts);
        }
      }
      if (pill) drawPill(pill, w, h, dpr);

      // Every value of the device under the pointer.
      const overPart = opv && !hotNet && !hoverIssue ? overAny : null;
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
        ctx.strokeStyle = colors.lineStrong;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(Math.round(bx) + 0.5, Math.round(by) + 0.5, bw, bh, 3);
        ctx.fill();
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

      const cursor = hoverCursor({ mode: mode.type === "wire-end" ? "drag" : mode.type, tool: s.tool.type, spaceDown, overPin: !!hot, overPart: !!overAny, overWireEnd: !!endHot, wire: hotWire, at: world, zoom: v.zoom });
      if (canvas.style.cursor !== cursor) canvas.style.cursor = cursor;
    }

    /** A compact, flat CAD readout tag beside the pointer: crisp 1px border, no blurry drop shadow. */
    function drawPill(pill: Pill, w: number, h: number, dpr: number) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.font = "550 11px Inter, system-ui, sans-serif";
      const sep = " · ";
      const sepW = ctx.measureText(sep).width;
      let textW = 0;
      for (let i = 0; i < pill.segments.length; i++) textW += ctx.measureText(pill.segments[i].text).width + (i ? sepW : 0);
      const dotW = pill.dot ? 10 : 0;
      const pw = Math.ceil(textW + dotW + 12);
      const ph = 20;
      const { x, y } = placeHoverPill(mouse.x, mouse.y, pw, ph, w, h, 14, 6);
      const rx = Math.round(x) + 0.5;
      const ry = Math.round(y) + 0.5;
      ctx.fillStyle = colors.panel;
      ctx.strokeStyle = colors.lineStrong;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(rx, ry, pw, ph, 3);
      ctx.fill();
      ctx.stroke();
      if (pill.dot) {
        const dot = pill.dot;
        ctx.fillStyle = "trace" in dot ? traceColor(dot.trace) : dot.tone === "error" ? colors.error : dot.tone === "warn" ? colors.warn : colors.marker;
        ctx.beginPath();
        ctx.arc(rx + 8.5, ry + ph / 2, 2.8, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      let tx = rx + 6 + dotW;
      for (let i = 0; i < pill.segments.length; i++) {
        const seg = pill.segments[i];
        if (i) {
          ctx.fillStyle = colors.dim;
          ctx.fillText(sep, tx, ry + ph / 2 + 0.5);
          tx += sepW;
        }
        ctx.fillStyle =
          seg.tone === "warn"
            ? colors.warn
            : seg.tone === "error"
              ? colors.error
              : seg.tone === "good"
                ? colors.good
                : seg.tone === "dim"
                  ? colors.dim
                  : colors.ink;
        ctx.fillText(seg.text, tx, ry + ph / 2 + 0.5);
        tx += ctx.measureText(seg.text).width;
      }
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

    /** When a wire was last written: the double-click that ends one is not also a double-click on it. */
    let wireWrittenAt = -Infinity;
    function finishWire(fromSelect: boolean) {
      mode = { type: "idle" };
      if (fromSelect) actions.setTool({ type: "select" });
    }
    /** Carries out a click (or Enter, a right-click, a release) while drawing: one undo step for the whole wire. */
    function applyWireClick(r: WireClick, m: WireMode, env: Env) {
      if (r.kind === "continue") {
        mode = { ...m, draft: r.draft, press: undefined };
        return;
      }
      if (r.kind === "commit") {
        const segs = r.segs;
        actions.edit((c) => addWires(c, segs, env));
        wireWrittenAt = performance.now();
      }
      finishWire(m.fromSelect);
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
        // A wire being drawn waits through the pan and carries on after it.
        const resume = mode.type === "wire" ? { ...mode, press: undefined } : mode.type === "pan" ? mode.resume : undefined;
        mode = { type: "pan", sx: p.x, sy: p.y, vx: v.x, vy: v.y, resume };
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

      if (s.tool.type === "place") {
        actions.place({ ...s.tool.proto, x: snap(w.x), y: snap(w.y) });
        if (!e.shiftKey) actions.setTool({ type: "select" });
        return redraw();
      }

      if (s.tool.type === "paste") {
        actions.pasteAt(w.x, w.y);
        if (!e.shiftKey) actions.setTool({ type: "select" });
        return redraw();
      }

      if (mode.type === "wire") {
        applyWireClick(wireClick(mode.draft, wireTarget(d.cell, d.env, w, v.zoom, pin)), mode, d.env);
        return redraw();
      }

      if (s.tool.type === "wire") {
        startWire(pin, wireTarget(d.cell, d.env, w, v.zoom, pin), false, e);
        return redraw();
      }

      if (s.tool.type === "probe") {
        // The same action the hover pill names: a pin's terminal current when the run saved it, else its net's voltage.
        const wire = pin ? null : hitWire(d.cell, w.x, w.y, 6 / v.zoom);
        const act = pin
          ? probePinAction(pin.part, pin.pin, d.conn.byPin.get(`${pin.part.id}.${pin.pin}`), devicePinsOf(pin.part, d.env), probeContext(s, d.cell))
          : probeNetAction(wire ? d.conn.byWire.get(wire.id) : undefined, s.traces);
        if (act.kind === "current") {
          highlightDevice(act.device);
          requestPlotSignal(act.signal);
        } else if (pin && e.shiftKey && s.sim.status === "done" && s.sim.cellId === s.cellId && !d.cell.sim.pinCurrents) {
          actions.toast("Enable 'Save device pin currents' in Simulate → Options to plot pin currents.");
        } else if (act.kind === "net") {
          highlightNet(act.net);
          actions.probeNet(act.net);
        }
        return redraw();
      }

      if (s.tool.type !== "select") return redraw();
      // A layout-intent badge selects its whole group, pair or net.
      const badge = !e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey ? badgeAt(drawnBadges().rects, w, v.zoom) : null;
      if (badge) {
        constraintActions.selectBadge(badge.badge);
        return redraw();
      }

      const wirePin = pin && selectStartsWire(pin.part.kind) ? pin : hitPin(d.cell, d.env, w.x, w.y, pinTol, wireStartPart);
      const part = hitPart(d.cell, d.env, w.x, w.y);
      const wire = part ? null : hitWire(d.cell, w.x, w.y, 5 / v.zoom);

      // A wire's end: a selected wire's handle wins over a pin under it; any other end only where
      // no pin or part is. Dragging it stretches the wire, or moves the corner it makes.
      if (!e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        const selSet = new Set(s.selection.wires);
        const end = hitWireEnd(d.cell.wires.filter((x) => selSet.has(x.id)), w, v.zoom) ?? (!pin && !part ? hitWireEnd(d.cell.wires, w, v.zoom) : null);
        if (end) {
          if (!selSet.has(end.wire)) actions.select([], [end.wire]);
          mode = { type: "wire-end", wire: end.wire, end: end.end, x0: end.x, y0: end.y, to: { x: end.x, y: end.y, to: "grid" }, moved: false };
          canvas.setPointerCapture(e.pointerId);
          return redraw();
        }
      }

      if (part && ctrlDragDuplicates({ shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey || e.metaKey }, { pin: !!pin, part: part.kind })) {
        // Ctrl+drag a part: drag a copy of it (of the whole selection when it is in one), one undo step.
        const inSel = s.selection.parts.includes(part.id);
        const sel = inSel ? s.selection : { parts: [part.id], wires: [] };
        if (!inSel) actions.select(sel.parts, sel.wires);
        if (part.name) highlightDevice(part.name);
        mode = { type: "drag", x0: w.x, y0: w.y, dx: 0, dy: 0, moved: false, dup: copySelection(d.cell, sel.parts, sel.wires) };
        canvas.setPointerCapture(e.pointerId);
        return redraw();
      }

      const alt = e.altKey && !e.shiftKey ? altPress({ pin: !!pin, wire: !!wire, part: !!part }) : { kind: "none" as const };
      const intent = selectClickIntent(
        { shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey || e.metaKey },
        { pin: !!pin, wirePin: !!wirePin, part: part?.kind ?? null, wire: !!wire },
      );

      if (intent === "quick-plot") {
        // Alt+click: plot what a Probe click would, but never take a shown trace off. It happens on
        // release; if the pointer moves first, Alt+drag rips the pin's part or the wire off instead.
        const plotWire = pin ? null : wire ?? hitWire(d.cell, w.x, w.y, 6 / v.zoom);
        const plot = () => {
          const act = pin
            ? probePinAction(pin.part, pin.pin, d.conn.byPin.get(`${pin.part.id}.${pin.pin}`), devicePinsOf(pin.part, d.env), probeContext(s, d.cell))
            : probeNetAction(plotWire ? d.conn.byWire.get(plotWire.id) : undefined, s.traces);
          if (act.kind === "current") {
            highlightDevice(act.device);
            requestPlotSignal(act.signal);
          } else if (act.kind === "net") {
            if (pin && isElectrical(pin.part.kind) && pin.part.name) highlightDevice(pin.part.name);
            else highlightNet(act.net);
            actions.plotNet(act.net);
            if (act.hint) actions.toast("Enable 'Save device pin currents' in Simulate → Options to plot pin currents.");
          }
        };
        const pending = pin ? { parts: [pin.part.id], wires: [] } : plotWire ? { parts: [], wires: [plotWire.id] } : undefined;
        mode = { type: "drag", x0: w.x, y0: w.y, dx: 0, dy: 0, moved: false, detach: true, deferredPlot: plot, pending };
        canvas.setPointerCapture(e.pointerId);
        return redraw();
      }

      if (intent === "select-net") {
        // Ctrl+click: every wire of the net under the pointer (a wire's, a pin's, or the net a label or port names).
        let net: Net | undefined;
        if (wire) net = d.conn.byWire.get(wire.id);
        else if (pin && (!part || !isNetOnlyPart(part.kind))) net = d.conn.byPin.get(`${pin.part.id}.${pin.pin}`);
        else if (part) {
          const p0 = pinsOf(part, d.env)[0];
          net = (p0 && d.conn.byPin.get(`${part.id}.${p0.name}`)) || (part.name ? d.conn.byName.get(part.name) : undefined);
        }
        if (net) {
          const next = netSelection(s.selection, net.wires, e.shiftKey);
          actions.select(next.parts, next.wires);
          highlightNet(net.name, e.shiftKey);
          if (next.wires.length || next.parts.length) {
            mode = { type: "drag", x0: w.x, y0: w.y, dx: 0, dy: 0, moved: false };
            canvas.setPointerCapture(e.pointerId);
          }
        }
        return redraw();
      }

      if (intent === "start-wire" && wirePin) {
        startWire(wirePin, wirePin, true, e);
        return redraw();
      }

      if (intent === "toggle" || intent === "select") {
        const inSel = part ? s.selection.parts.includes(part.id) : s.selection.wires.includes(wire!.id);
        if (intent === "toggle") {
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
        // Alt on a part's body (nothing to plot there) rips it off its wires.
        mode = { type: "drag", x0: w.x, y0: w.y, dx: 0, dy: 0, moved: false, detach: alt.kind === "detach" };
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

    /**
     * Starts a wire at `at`, leaving a pin in the direction it points. The press is remembered, so
     * letting go on a pin or wire after dragging finishes it there.
     */
    function startWire(pin: { part: Part; x: number; y: number } | null, at: { x: number; y: number }, fromSelect: boolean, e: PointerEvent) {
      const vertFirst = pin ? Math.abs(pin.y - pin.part.y) > Math.abs(pin.x - pin.part.x) : false;
      mode = { type: "wire", draft: startDraft(at, vertFirst), fromSelect, press: local(e) };
      canvas.setPointerCapture(e.pointerId);
      actions.select([], []);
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
        // A lone straight wire slides across its own line; Shift moves it freely.
        const s = useApp.getState();
        const sel = mode.pending ?? (mode.dup ? { parts: mode.dup.parts.map((p) => p.id), wires: mode.dup.wires.map((x) => x.id) } : s.selection);
        const lone = sel.parts.length === 0 && sel.wires.length === 1 ? derived(s)?.cell.wires.find((x) => x.id === sel.wires[0]) : undefined;
        const { dx, dy } = dragDelta({ rawDx: w.x - mode.x0, rawDy: w.y - mode.y0, parts: sel.parts.length, wires: lone ? [lone] : [], free: e.shiftKey, detach: !!mode.detach, snap });
        const moved = mode.moved || dx !== 0 || dy !== 0;
        if (moved && mode.pending) {
          // An Alt press became a drag: pick up what it was on.
          actions.select(mode.pending.parts, mode.pending.wires);
          mode = { ...mode, pending: undefined };
        }
        mode = { ...mode, dx, dy, moved };
      } else if (mode.type === "wire-end") {
        const d = derived();
        if (d) {
          const pinTol = Math.min(7 / Math.min(v.zoom, 1.5), 8);
          const pin = hitPin(d.cell, d.env, w.x, w.y, pinTol);
          const to = snapWireEnd(w, pin ? [pin] : [], d.cell.wires, 6 / v.zoom, snap, mode.wire);
          mode = { ...mode, to, moved: mode.moved || to.x !== mode.x0 || to.y !== mode.y0 };
        }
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
        const act = dragRelease({ moved: m.moved, deferredPlot: !!m.deferredPlot });
        if (act === "move" && d && m.dup) {
          // The copy and its move are one undo step; a lone two-pin copy dropped on a wire goes in series.
          const clip = m.dup;
          let made = { parts: [] as string[], wires: [] as string[] };
          actions.edit((c) => {
            const r = pasteClip(c, clip, m.dx, m.dy);
            made = { parts: r.parts, wires: r.wires };
            const lone = r.parts.length === 1 && r.wires.length === 0 ? r.cell.parts.find((p) => p.id === r.parts[0]) : undefined;
            return lone ? splitWireUnderPart(r.cell, d.env, lone).cell : r.cell;
          });
          actions.select(made.parts, made.wires);
        } else if (act === "move" && d) {
          const { parts, wires } = s.selection;
          actions.edit((c) => {
            const moved = moveSelection(c, d.env, parts, wires, m.dx, m.dy, { detach: m.detach });
            // A lone two-pin part dropped on a stationary straight wire goes in series with it, in the same step.
            const lone = parts.length === 1 && wires.length === 0 ? moved.parts.find((p) => p.id === parts[0]) : undefined;
            if (!lone) return moved;
            const origWires = new Set(c.wires);
            const eligible = !m.detach ? new Set(moved.wires.filter((w) => origWires.has(w)).map((w) => w.id)) : undefined;
            return splitWireUnderPart(moved, d.env, lone, eligible).cell;
          });
        } else if (act === "quick-plot") m.deferredPlot!();
      } else if (mode.type === "wire-end") {
        const m = mode;
        mode = { type: "idle" };
        if (m.moved && d) actions.edit((c) => moveWireEndpoint(c, d.env, m.wire, m.end, m.to.x, m.to.y));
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
          const { parts, wires } = marqueeSelect(mode.x0, mode.y0, mode.x1, mode.y1, d.cell.parts, (pt) => boxOf(pt, d.env), d.cell.wires);
          actions.select(mode.add ? [...new Set([...s.selection.parts, ...parts])] : parts, mode.add ? [...new Set([...s.selection.wires, ...wires])] : wires);
        }
        mode = { type: "idle" };
      } else if (mode.type === "wire" && mode.press && e.button === 0) {
        // The press that started the wire: dragged onto a pin or wire, it finishes there.
        const m = mode;
        const press = m.press!;
        mode = { ...m, press: undefined };
        if (d) {
          const p = local(e);
          const target = wireTarget(d.cell, d.env, toWorld(p.x, p.y), view().zoom);
          const moved = Math.hypot(p.x - press.x, p.y - press.y) > DRAG_THRESHOLD;
          if (pressReleaseCommits({ moved, target, start: m.draft.start })) applyWireClick(endWire(m.draft, target), m, d.env);
        }
      } else if (mode.type === "pan") {
        const resume = mode.resume;
        mode = resume ?? { type: "idle" };
        const cleanRight = e.button === 2 && rightPan && !rightPan.moved;
        rightPan = null;
        if (cleanRight && resume) {
          // A right-click while drawing ends the wire, keeping what was placed; no menu.
          if (d) applyWireClick(endWire(resume.draft), resume, d.env);
          else finishWire(resume.fromSelect);
        } else if (cleanRight && d) {
          const p = local(e);
          const v = view();
          const w = toWorld(p.x, p.y);
          const part = hitPart(d.cell, d.env, w.x, w.y);
          const wire = part ? null : hitWire(d.cell, w.x, w.y, 5 / v.zoom);
          const at = { x: e.clientX, y: e.clientY };
          if (part) {
            // Right-clicking one of several selected parts acts on all of them.
            if (s.selection.parts.includes(part.id) && s.selection.parts.length > 1) setMenu({ ...at, target: { kind: "multi" } });
            else {
              if (!s.selection.parts.includes(part.id)) actions.select([part.id], []);
              setMenu({ ...at, target: { kind: "part", part } });
            }
          } else if (wire) {
            if (!s.selection.wires.includes(wire.id)) actions.select([], [wire.id]);
            setMenu({ ...at, target: { kind: "wire", wire, net: d.conn.byWire.get(wire.id) ?? null, at: w } });
          } else {
            setMenu({ ...at, target: { kind: "empty" } });
          }
        }
      }
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      redraw();
    }

    const s0 = () => useApp.getState();
    function onDouble(e: MouseEvent) {
      const d = derived();
      if (!d) return;
      const p = local(e);
      const w = toWorld(p.x, p.y);
      if (mode.type === "wire") return applyWireClick(endWire(mode.draft), mode, d.env), redraw();
      // The double-click that just ended a wire is not a double-click on what lies under it.
      if (performance.now() - wireWrittenAt < 500) return;
      const part = hitPart(d.cell, d.env, w.x, w.y);
      if (part?.kind === "block" && part.cell) return actions.descendBlock(part.cell, part.name);
      // A label's or pin's name and an ideal passive's value are edited right there on the sheet.
      if (part && s0().tool.type === "select" && openInline(part, d.env)) return;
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
      const act = wheelAction(e, v.zoom);
      if (act.kind === "pan") {
        // A two-finger trackpad scroll, or Shift+wheel: move the sheet.
        v.x += act.dx;
        v.y += act.dy;
      } else {
        const before = toWorld(p.x, p.y);
        v.zoom = Math.max(0.3, Math.min(5, v.zoom * act.factor));
        v.x = before.x - p.x / v.zoom;
        v.y = before.y - p.y / v.zoom;
      }
      // An open in-place field would no longer sit over its part: take what was typed.
      const field = document.activeElement as HTMLElement | null;
      if (field?.dataset?.schematic === "inline-edit") field.blur();
      redraw();
    }

    /** Shift+F10 or the Menu key on the focused sheet: the menu of the selection, at the pointer or the middle. */
    function openMenuFromKeys() {
      const d = derived();
      const s = useApp.getState();
      if (!d) return;
      const r = canvas.getBoundingClientRect();
      const at = mouse.inside ? { x: r.left + mouse.x, y: r.top + mouse.y } : { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      const parts = s.selection.parts.map((id) => d.cell.parts.find((p) => p.id === id)).filter((p): p is Part => !!p);
      const wire = s.selection.wires.length && !parts.length ? d.cell.wires.find((w) => w.id === s.selection.wires[0]) : undefined;
      const target: SchematicMenuTarget =
        parts.length > 1 ? { kind: "multi" } : parts.length === 1 ? { kind: "part", part: parts[0] } : wire ? { kind: "wire", wire, net: d.conn.byWire.get(wire.id) ?? null, at: { x: wire.x1, y: wire.y1 } } : { kind: "empty" };
      setMenu({ ...at, target });
    }

    function onKey(e: KeyboardEvent) {
      if (e.type === "keydown" && isMenuKey(e) && document.activeElement === canvas) {
        e.preventDefault();
        e.stopPropagation();
        openMenuFromKeys();
        return;
      }
      if (e.type === "keydown" && !e.ctrlKey && !e.metaKey && !e.altKey && mode.type === "idle") {
        const step = nudgeDelta(e.key, e.shiftKey);
        const s = useApp.getState();
        // Only when the sheet is what has the keys: focused, or nothing else is.
        const focus = document.activeElement;
        if (step && s.tool.type === "select" && s.workspace === "schematic" && (focus === canvas || focus === document.body) && canvas.isConnected && (s.selection.parts.length || s.selection.wires.length)) {
          const d = derived(s);
          if (d) {
            e.preventDefault();
            e.stopPropagation();
            const { parts, wires } = s.selection;
            // Rapid taps are one undo step.
            actions.edit((c) => moveSelection(c, d.env, parts, wires, step.x, step.y), "nudge");
            return;
          }
        }
      }
      const targetEl = e.target as HTMLElement | null;
      const typingEl = !!targetEl && (targetEl.tagName === "INPUT" || targetEl.tagName === "TEXTAREA" || targetEl.tagName === "SELECT" || targetEl.isContentEditable);
      if (e.code === "Space" && !typingEl) {
        spaceDown = e.type === "keydown";
        redraw();
      }
      if (e.type === "keydown" && e.key === "Escape" && mode.type === "pan" && mode.resume) {
        const fromSelect = mode.resume.fromSelect;
        mode = { ...mode, resume: undefined };
        if (fromSelect) actions.setTool({ type: "select" });
        e.preventDefault();
        e.stopPropagation();
        redraw();
        return;
      }
      if (e.type === "keydown" && mode.type === "wire") {
        const m = mode;
        let handled = true;
        if (e.key === "Escape") finishWire(m.fromSelect); // nothing was written: the draft goes
        else if (typingEl || e.ctrlKey || e.metaKey || e.altKey) handled = false;
        else if (e.key === "Enter") {
          const d = derived();
          if (d) applyWireClick(endWire(m.draft), m, d.env);
          else finishWire(m.fromSelect);
        } else if (e.key === "Backspace") {
          const back = popWaypoint(m.draft);
          if (back) mode = { ...m, draft: back };
          else finishWire(m.fromSelect);
        } else if (e.key === "Tab" || e.key === "/") mode = { ...m, draft: flipElbow(m.draft) };
        else handled = false;
        if (handled) {
          // Not Delete (Backspace), not focus (Tab), not anything else listening.
          e.preventDefault();
          e.stopPropagation();
          redraw();
        }
      }
    }

    const leave = () => {
      mouse.inside = false;
      reportPointer(null);
      redraw();
    };
    // ---------- a cell dragged in from the browser ----------
    // While it is over the sheet the block floats under the pointer as the place tool's ghost.
    let dropGhost: string | null = null;
    const clearDropGhost = () => {
      if (!dropGhost) return;
      dropGhost = null;
      if (useApp.getState().tool.type === "place") actions.setTool({ type: "select" });
    };
    const sheetPoint = (clientX: number, clientY: number) => {
      const r = canvas.getBoundingClientRect();
      const inside = canvas.isConnected && r.width > 0 && clientX >= r.left && clientX < r.right && clientY >= r.top && clientY < r.bottom
        && document.elementFromPoint(clientX, clientY) === canvas;
      return { x: clientX - r.left, y: clientY - r.top, inside };
    };
    const unregisterDrop = registerCellDropTarget({
      over(id, clientX, clientY) {
        const p = sheetPoint(clientX, clientY);
        const d = derived();
        const cell = useApp.getState().project?.cells.find((c) => c.id === id);
        if (!p.inside || !d || !cell) {
          clearDropGhost();
          if (mouse.inside) leave();
          return { inside: false, problem: null };
        }
        const problem = cellDropProblem(d.cell, cell, d.env);
        if (problem) {
          clearDropGhost();
          return { inside: true, problem };
        }
        mouse = { x: p.x, y: p.y, inside: true };
        if (dropGhost !== id) {
          dropGhost = id;
          actions.setTool({ type: "place", proto: cellBlockProto(id) });
        }
        redraw();
        return { inside: true, problem: null };
      },
      leave() {
        clearDropGhost();
        leave();
      },
      drop(id, clientX, clientY) {
        const p = sheetPoint(clientX, clientY);
        const d = derived();
        const cell = useApp.getState().project?.cells.find((c) => c.id === id);
        if (!p.inside || !d || !cell || cellDropProblem(d.cell, cell, d.env)) {
          clearDropGhost();
          leave();
          return;
        }
        const t = useApp.getState().tool;
        const proto = t.type === "place" && t.proto.kind === "block" && t.proto.cell === id ? t.proto : cellBlockProto(id);
        const w = toWorld(p.x, p.y);
        actions.place({ ...proto, x: snap(w.x), y: snap(w.y) });
        dropGhost = null;
        actions.setTool({ type: "select" });
        setActivePane("schematic");
        canvas.focus();
        redraw();
      },
    });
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
      if (s.tool.type !== "wire" && s.tool.type !== "select") {
        if (mode.type === "wire") mode = { type: "idle" };
        else if (mode.type === "pan" && mode.resume) mode = { ...mode, resume: undefined };
      }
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
      clearDropGhost();
      unregisterDrop();
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKey, true);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <>
      <canvas ref={ref} className="sheet" tabIndex={0} aria-label="Schematic" aria-haspopup="menu" onPointerDownCapture={() => setActivePane("schematic")} onFocus={() => setActivePane("schematic")} />
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label="Schematic"
          data={{ "data-schematic": "ctx-menu" }}
          items={schematicMenuItems(menu.target, {
            askBlockName: (initial, make) => setBlockPrompt({ initial, make }),
            nameNet: (at, initial) => api.current?.nameNet(at, initial),
            editPartInline: (id) => api.current?.openPart(id),
          })}
          onClose={() => setMenu(null)}
        />
      )}
      {inline && <InlineField key={`${inline.cellId}:${inline.partId ?? `${inline.at?.x},${inline.at?.y}`}`} edit={inline} onClose={() => { setInline(null); ref.current?.focus(); }} />}
      {blockPrompt && (
        <NamePrompt
          title="Create block from selection"
          label="Name of the new schematic"
          action="Create block"
          initial={blockPrompt.initial}
          onSubmit={blockPrompt.make}
          onClose={() => setBlockPrompt(null)}
        />
      )}
    </>
  );
}

/**
 * The field laid over the sheet to rename a net label or pin, set a passive's value, or name a net
 * from a wire. Enter or leaving it takes the text (one undo step), Esc drops it; a new net label is
 * placed only once its name is confirmed, so Esc leaves nothing behind.
 */
function InlineField({ edit, onClose }: { edit: InlineEdit; onClose: () => void }) {
  const [text, setText] = useState(edit.cfg.initial);
  const [error, setError] = useState<string | null>(null);
  const done = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  /** Takes the text; false (and the field stays open) when it is not valid and `keepOpen`. */
  const commit = (keepOpen: boolean) => {
    if (done.current) return;
    const r = inlinePatch(edit.cfg, text);
    if ("error" in r) {
      if (keepOpen) return setError(r.error);
      done.current = true;
      return onClose();
    }
    done.current = true;
    if (useApp.getState().cellId === edit.cellId) {
      if (edit.at) {
        // Name net…: place the label when Enter confirms a name, or when blur commits a newly typed name.
        const name = "patch" in r ? r.patch.name : keepOpen ? edit.cfg.initial || undefined : undefined;
        if (name) actions.place({ kind: "label", name, x: edit.at.x, y: edit.at.y, rot: 0, flip: false });
      } else if ("patch" in r && edit.partId) {
        const id = edit.partId;
        const patch = r.patch;
        actions.edit((c) => updatePart(c, id, patch));
      }
    }
    onClose();
  };
  const winW = typeof window !== "undefined" ? window.innerWidth : 1000;
  const winH = typeof window !== "undefined" ? window.innerHeight : 800;
  const left = edit.centered ? Math.max(40, Math.min(winW - 40, edit.x)) : Math.max(6, Math.min(winW - 130, edit.x));
  const top = Math.max(18, Math.min(winH - 18, edit.y));
  return (
    <input
      ref={input}
      className={edit.centered ? "sheet-inline centered" : "sheet-inline"}
      data-schematic="inline-edit"
      data-kind={edit.cfg.kind}
      aria-label={edit.cfg.label}
      aria-invalid={error ? true : undefined}
      title={error ?? edit.cfg.label}
      placeholder={edit.cfg.placeholder}
      spellCheck={false}
      autoComplete="off"
      size={Math.max(4, text.length + 1)}
      value={text}
      style={{ left, top }}
      onChange={(e) => {
        setText(e.target.value);
        setError(null);
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          commit(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          done.current = true;
          onClose();
        }
      }}
      onBlur={() => commit(false)}
    />
  );
}

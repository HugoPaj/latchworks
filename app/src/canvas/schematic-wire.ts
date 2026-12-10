// Drawing a wire on the schematic: the draft (its start, every click's corners and the bend's
// direction), what the pointer snaps to (a pin, a wire, the grid), when a click or a release
// finishes it, and the warning when it would join two named nets. Nothing is written to the
// cell until the wire is finished, so it is one undo step. Pure, so the canvas and the tests
// share it.
//   node --test test/schematic-wire.test.ts   (in app/)

import type { Net } from "../../../core/model/connectivity.ts";
import type { Wire } from "../../../core/model/types.ts";
import { snapWireEnd, type EndSnap } from "./schematic-drag.ts";
import { netLabel, type Pill } from "./schematic-hover.ts";

export type Seg = Pick<Wire, "x1" | "y1" | "x2" | "y2">;
export type Pt = { x: number; y: number };

/** Screen radius around a wire in which a wire being drawn snaps onto it. */
export const WIRE_SNAP_RADIUS = 7;
/** Screen pixels a press must travel before its release can finish a wire (or a right-click pans). */
export const DRAG_THRESHOLD = 4;

const samePt = (a: Pt, b: Pt) => a.x === b.x && a.y === b.y;

/** One or two straight segments from (x0, y0) to (x1, y1): horizontal first, or vertical first. */
export function route(x0: number, y0: number, x1: number, y1: number, vertFirst: boolean): Seg[] {
  if (x0 === x1 && y0 === y1) return [];
  if (x0 === x1 || y0 === y1) return [{ x1: x0, y1: y0, x2: x1, y2: y1 }];
  const cx = vertFirst ? x0 : x1;
  const cy = vertFirst ? y1 : y0;
  return [
    { x1: x0, y1: y0, x2: cx, y2: cy },
    { x1: cx, y1: cy, x2: x1, y2: y1 },
  ];
}

// ---------- the draft ----------

/** One click while drawing: where it landed, the segments it added and the bend it was drawn with. */
export interface WireStep {
  at: Pt;
  segs: Seg[];
  vertFirst: boolean;
}

export interface WireDraft {
  start: Pt;
  steps: WireStep[];
  /** The next leg goes vertical first. */
  vertFirst: boolean;
}

export function startDraft(start: Pt, vertFirst: boolean): WireDraft {
  return { start: { x: start.x, y: start.y }, steps: [], vertFirst };
}

/** Where the next leg starts: the last click, or the start. */
export function draftHead(d: WireDraft): Pt {
  return d.steps.length ? d.steps[d.steps.length - 1].at : d.start;
}

/** Every segment placed so far. */
export function draftSegments(d: WireDraft): Seg[] {
  return d.steps.flatMap((s) => s.segs);
}

/** The leg from the last click to `to`, as the rubber band shows it. */
export function previewSegments(d: WireDraft, to: Pt): Seg[] {
  const h = draftHead(d);
  return route(h.x, h.y, to.x, to.y, d.vertFirst);
}

/**
 * A corner at `at`. After an L the bend alternates, so a run of clicks keeps going round the
 * way it started. A click on the last point changes nothing.
 */
export function addWaypoint(d: WireDraft, at: Pt): WireDraft {
  const segs = previewSegments(d, at);
  if (!segs.length) return d;
  const step = { at: { x: at.x, y: at.y }, segs, vertFirst: d.vertFirst };
  return { ...d, steps: [...d.steps, step], vertFirst: segs.length === 2 ? !d.vertFirst : d.vertFirst };
}

/** Backspace: takes the last click back, with the bend it had; null when only the start is left. */
export function popWaypoint(d: WireDraft): WireDraft | null {
  if (!d.steps.length) return null;
  const last = d.steps[d.steps.length - 1];
  return { ...d, steps: d.steps.slice(0, -1), vertFirst: last.vertFirst };
}

/** Tab or /: the next leg bends the other way. */
export function flipElbow(d: WireDraft): WireDraft {
  return { ...d, vertFirst: !d.vertFirst };
}

/** The segments to write: those placed, and the last leg to `end` when there is one. */
export function finalSegments(d: WireDraft, end?: Pt): Seg[] {
  const segs = draftSegments(d);
  return end ? [...segs, ...previewSegments(d, end)] : segs;
}

// ---------- snapping ----------

export type WireSnap = EndSnap;

/**
 * What the pointer snaps to while drawing: the pin under it, else a straight wire within `tol`
 * (on the grid point along it nearest the pointer), else the grid. A grid point that lands on a
 * wire counts as that wire, so a click there joins it.
 */
export function resolveWireSnap(at: Pt, pin: Pt | null, wires: readonly Pick<Wire, "id" | "x1" | "y1" | "x2" | "y2">[], tol: number, snap: (v: number) => number): WireSnap {
  const s = snapWireEnd(at, pin ? [pin] : [], wires, tol, snap);
  if (s.to !== "grid") return s;
  return wires.some((w) => onSegment(s, w)) ? { ...s, to: "wire" } : s;
}

/** True when `p` lies on the segment (within `tol`). */
export function onSegment(p: Pt, w: Seg, tol = 0.5): boolean {
  const dx = w.x2 - w.x1;
  const dy = w.y2 - w.y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - w.x1) * dx + (p.y - w.y1) * dy) / len2));
  return Math.hypot(p.x - (w.x1 + t * dx), p.y - (w.y1 + t * dy)) <= tol;
}

// ---------- finishing ----------

export type WireClick =
  /** Write these segments (one undo step) and stop drawing. */
  | { kind: "commit"; segs: Seg[] }
  /** Keep drawing from the new corner. */
  | { kind: "continue"; draft: WireDraft }
  /** Stop drawing; nothing to write. */
  | { kind: "exit" };

/** Ends the wire: what has been placed is written, or nothing when nothing has. */
export function endWire(d: WireDraft, end?: Pt): WireClick {
  const segs = finalSegments(d, end);
  return segs.length ? { kind: "commit", segs } : { kind: "exit" };
}

/** A click while drawing: on a pin or wire, or on the last point, it finishes; anywhere else it adds a corner. */
export function wireClick(d: WireDraft, target: WireSnap): WireClick {
  if (samePt(target, draftHead(d))) return endWire(d);
  if (target.to !== "grid") return endWire(d, target);
  return { kind: "continue", draft: addWaypoint(d, target) };
}

/**
 * Letting go of the press that started the wire: it finishes when the pointer travelled and is
 * on a pin or wire away from the start; otherwise the wire carries on click by click.
 */
export function pressReleaseCommits(r: { moved: boolean; target: WireSnap; start: Pt }): boolean {
  return r.moved && r.target.to !== "grid" && !samePt(r.target, r.start);
}

// ---------- nets ----------

/**
 * The net at a point: a pin's there (`pins`, nearest first within `tol`), else a wire's that
 * passes through it.
 */
export function netAtPoint<N>(at: Pt, pins: readonly (Pt & { net: N | undefined })[], wires: readonly Pick<Wire, "id" | "x1" | "y1" | "x2" | "y2">[], byWire: ReadonlyMap<string, N>, tol = 0.5): N | undefined {
  let best: N | undefined;
  let bd = tol;
  for (const p of pins) {
    const d = Math.hypot(p.x - at.x, p.y - at.y);
    if (d <= bd && p.net !== undefined) {
      bd = d;
      best = p.net;
    }
  }
  if (best !== undefined) return best;
  for (const w of wires) if (onSegment(at, w, tol)) {
    const n = byWire.get(w.id);
    if (n !== undefined) return n;
  }
  return undefined;
}

type NetLike = Pick<Net, "name" | "named" | "isGround">;

/** Finishing here would join two named nets (or a named net and ground): which, from and to. */
export function netShort(src: NetLike | undefined, dst: NetLike | undefined): { from: string; to: string } | null {
  if (!src || !dst) return null;
  if (!(src.named || src.isGround) || !(dst.named || dst.isGround)) return null;
  if (src.name === dst.name) return null;
  return { from: netLabel(src), to: netLabel(dst) };
}

/** The pill that warns of it. */
export function shortPill(s: { from: string; to: string }): Pill {
  return { segments: [{ text: `Shorting ${s.from} → ${s.to}`, tone: "error" }], dot: { tone: "error" } };
}

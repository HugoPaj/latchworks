// Dragging in the schematic's Select tool: a single wire slides across its own line, Alt+drag
// rips a part or wire off its wires while Alt+click still plots, and a wire's end is grabbed and
// snapped onto pins, wires or the grid. Pure, so the canvas and the tests share it.
//   node --test test/schematic-drag.test.ts   (in app/)

import type { Wire } from "../../../core/model/types.ts";
import { WIRE_END_RADIUS } from "./schematic-hover.ts";

type Seg = Pick<Wire, "x1" | "y1" | "x2" | "y2">;
type Pt = { x: number; y: number };

// ---------- axis-constrained slide ----------

export interface DragDeltaInput {
  /** The pointer's travel since the press, in sheet units. */
  rawDx: number;
  rawDy: number;
  /** How many parts are selected. */
  parts: number;
  /** The selected wires. */
  wires: readonly Seg[];
  /** Shift held: move freely on both axes. */
  free: boolean;
  /** An Alt+drag rip-off: never constrained. */
  detach: boolean;
  snap: (v: number) => number;
}

/** The axis a lone wire slides on: across it ("y" for a horizontal wire), or null for free movement. */
export function slideAxis(i: Pick<DragDeltaInput, "parts" | "wires" | "free" | "detach">): "x" | "y" | null {
  if (i.free || i.detach || i.parts !== 0 || i.wires.length !== 1) return null;
  const w = i.wires[0];
  if (w.y1 === w.y2 && w.x1 !== w.x2) return "y";
  if (w.x1 === w.x2 && w.y1 !== w.y2) return "x";
  return null;
}

/** The snapped move of a drag: a lone horizontal wire slides up and down, a vertical one sideways. */
export function dragDelta(i: DragDeltaInput): { dx: number; dy: number } {
  const axis = slideAxis(i);
  return { dx: axis === "y" ? 0 : i.snap(i.rawDx), dy: axis === "x" ? 0 : i.snap(i.rawDy) };
}

// ---------- Alt: click plots, drag rips off ----------

export type AltPressTarget =
  /** Alt on a pin or wire: plotted on release unless the pointer moved first. */
  | { kind: "plot-or-detach" }
  /** Alt on a part's body (nothing to plot): dragged off its wires. */
  | { kind: "detach" }
  | { kind: "none" };

/** What an Alt press (without Shift) in Select does. */
export function altPress(hit: { pin: boolean; wire: boolean; part: boolean }): AltPressTarget {
  if (hit.pin || hit.wire) return { kind: "plot-or-detach" };
  if (hit.part) return { kind: "detach" };
  return { kind: "none" };
}

/** What letting go of a drag does: an unmoved Alt press plots, a moved one commits the move. */
export function dragRelease(d: { moved: boolean; deferredPlot: boolean }): "quick-plot" | "move" | "none" {
  if (d.moved) return "move";
  return d.deferredPlot ? "quick-plot" : "none";
}

// ---------- wire ends ----------

export interface WireEndHit {
  wire: string;
  end: "start" | "end";
  x: number;
  y: number;
}

/**
 * The wire end within `WIRE_END_RADIUS` screen pixels of `at`, nearest first; the ends of selected
 * wires (`prefer`) win over others at the same distance.
 */
export function hitWireEnd(wires: readonly Pick<Wire, "id" | "x1" | "y1" | "x2" | "y2">[], at: Pt, zoom: number, prefer?: ReadonlySet<string>): WireEndHit | null {
  const r = WIRE_END_RADIUS / zoom;
  let best: (WireEndHit & { d: number; p: boolean }) | null = null;
  for (const w of wires) {
    for (const end of ["start", "end"] as const) {
      const x = end === "start" ? w.x1 : w.x2;
      const y = end === "start" ? w.y1 : w.y2;
      const d = Math.hypot(at.x - x, at.y - y);
      if (d > r) continue;
      const p = !!prefer?.has(w.id);
      if (!best || d < best.d - 1e-9 || (Math.abs(d - best.d) <= 1e-9 && p && !best.p)) best = { wire: w.id, end, x, y, d, p };
    }
  }
  return best ? { wire: best.wire, end: best.end, x: best.x, y: best.y } : null;
}

export type EndSnap = { x: number; y: number; to: "pin" | "wire" | "grid" };

/**
 * Where a dragged wire end lands: on a pin within `tol`, else on a wire within `tol` (at the
 * grid point along it nearest the pointer, or its end), else on the grid. `skip` leaves out the
 * wire being dragged.
 */
export function snapWireEnd(at: Pt, pins: readonly Pt[], wires: readonly Pick<Wire, "id" | "x1" | "y1" | "x2" | "y2">[], tol: number, snap: (v: number) => number, skip?: string): EndSnap {
  let pin: Pt | null = null;
  let pd = tol;
  for (const p of pins) {
    const d = Math.hypot(p.x - at.x, p.y - at.y);
    if (d <= pd) {
      pd = d;
      pin = p;
    }
  }
  if (pin) return { x: pin.x, y: pin.y, to: "pin" };
  let best: EndSnap | null = null;
  let bd = tol;
  for (const w of wires) {
    if (w.id === skip) continue;
    let q: Pt | null = null;
    if (w.y1 === w.y2) q = { x: Math.max(Math.min(w.x1, w.x2), Math.min(Math.max(w.x1, w.x2), snap(at.x))), y: w.y1 };
    else if (w.x1 === w.x2) q = { x: w.x1, y: Math.max(Math.min(w.y1, w.y2), Math.min(Math.max(w.y1, w.y2), snap(at.y))) };
    if (!q) continue;
    const d = Math.hypot(q.x - at.x, q.y - at.y);
    if (d <= bd) {
      bd = d;
      best = { ...q, to: "wire" };
    }
  }
  return best ?? { x: snap(at.x), y: snap(at.y), to: "grid" };
}

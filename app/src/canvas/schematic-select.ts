// What a click or a box does in the schematic's Select tool: which gesture a click is, which pins
// start a wire, whole-net selection and the window / crossing marquee. Pure, so the canvas and the
// tests share it.
//   node --test test/schematic-select.test.ts   (in app/)

import type { PartKind, Wire } from "../../../core/model/types.ts";

// ---------- clicks ----------

/**
 * Symbols whose only pin is their body (a net label, ground, a supply, a no-connect): in Select a
 * click on one picks it up instead of starting a wire. The Wire tool still starts and ends on them.
 */
export const isBodyPinPart = (kind: PartKind): boolean => kind === "label" || kind === "gnd" || kind === "vdd" || kind === "noconn";

/** Whether a click on a pin of this kind of part starts a wire in Select. */
export const selectStartsWire = (kind: PartKind): boolean => !isBodyPinPart(kind);

/** Parts that name a net, so Ctrl+click on one selects that net. */
export const namesNet = (kind: PartKind): boolean => isBodyPinPart(kind) || kind === "pin";

export interface ClickMods {
  shift: boolean;
  alt: boolean;
  /** Ctrl, or Cmd on a Mac. */
  ctrl: boolean;
}

export interface ClickHit {
  /** A pin of any part is under the pointer. */
  pin: boolean;
  /** A pin that Select may start a wire from (`selectStartsWire`) is under the pointer. */
  wirePin: boolean;
  /** The part whose body is under the pointer. */
  part: PartKind | null;
  /** A wire is under the pointer (and no part). */
  wire: boolean;
}

export type ClickIntent =
  /** Alt+Shift+drag: zoom to a box. */
  | "zoom-box"
  /** Alt+click a pin or wire: plot its current or net voltage, without taking it off. */
  | "quick-plot"
  /** Ctrl+click a wire, pin, label or port: select every wire of its net (Shift adds or removes them). */
  | "select-net"
  /** Click a pin of a device: start a wire. */
  | "start-wire"
  /** Shift+click a part or wire: add it to or take it off the selection. */
  | "toggle"
  /** Click a part or wire: select it (and drag it). */
  | "select"
  /** Press on empty sheet: box select (Shift adds to the selection). */
  | "box";

/** What a left press in the Select tool does. */
export function selectClickIntent(mods: ClickMods, hit: ClickHit): ClickIntent {
  if (mods.alt && mods.shift) return "zoom-box";
  if (mods.alt && (hit.pin || hit.wire)) return "quick-plot";
  if (mods.ctrl && !mods.alt && (hit.pin || hit.wire || (hit.part !== null && namesNet(hit.part)))) return "select-net";
  if (hit.wirePin && !mods.shift && !mods.ctrl && !mods.alt) return "start-wire";
  if (hit.part !== null || hit.wire) return mods.shift ? "toggle" : "select";
  return "box";
}

/**
 * Whether a Ctrl+press on a part's body drags a copy of it (the selection's, when it is selected):
 * not on a pin and not on a net label, port, ground or supply, where Ctrl+click selects the net.
 */
export function ctrlDragDuplicates(mods: ClickMods, hit: { pin: boolean; part: PartKind | null }): boolean {
  return mods.ctrl && !mods.alt && !mods.shift && !hit.pin && hit.part !== null && !namesNet(hit.part);
}

// ---------- whole net ----------

/**
 * The selection after Ctrl+click on a net: its wires alone, or with `toggle` (Shift held) its wires
 * added to the selection, or taken off when every one of them is already selected.
 */
export function netSelection(current: { parts: readonly string[]; wires: readonly string[] }, netWires: readonly string[], toggle: boolean): { parts: string[]; wires: string[] } {
  if (!toggle) return { parts: [], wires: [...netWires] };
  const have = new Set(current.wires);
  const all = netWires.length > 0 && netWires.every((id) => have.has(id));
  if (all) {
    const drop = new Set(netWires);
    return { parts: [...current.parts], wires: current.wires.filter((id) => !drop.has(id)) };
  }
  return { parts: [...current.parts], wires: [...new Set([...current.wires, ...netWires])] };
}

// ---------- marquee ----------

export interface Rect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** Left to right selects what is wholly inside (window); right to left what it touches (crossing). */
export type MarqueeKind = "window" | "crossing";

export const marqueeKind = (x0: number, x1: number): MarqueeKind => (x1 >= x0 ? "window" : "crossing");

/** The marquee's rectangle from its two corners. */
export const marqueeRect = (x0: number, y0: number, x1: number, y1: number): Rect => ({ x1: Math.min(x0, x1), y1: Math.min(y0, y1), x2: Math.max(x0, x1), y2: Math.max(y0, y1) });

const inside = (r: Rect, x: number, y: number) => x >= r.x1 && x <= r.x2 && y >= r.y1 && y <= r.y2;

/** True when box `b` lies wholly inside `r`. */
export const rectContains = (r: Rect, b: Rect): boolean => b.x1 >= r.x1 && b.x2 <= r.x2 && b.y1 >= r.y1 && b.y2 <= r.y2;

/** True when the two rectangles overlap or touch. */
export const rectsIntersect = (a: Rect, b: Rect): boolean => a.x1 <= b.x2 && a.x2 >= b.x1 && a.y1 <= b.y2 && a.y2 >= b.y1;

/** True when the segment (ax, ay)-(bx, by) meets the rectangle (Liang–Barsky clipping; touching counts). */
export function segmentIntersectsRect(ax: number, ay: number, bx: number, by: number, r: Rect): boolean {
  if (inside(r, ax, ay) || inside(r, bx, by)) return true;
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0;
    const t = q / p;
    if (p < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
    return true;
  };
  return clip(-dx, ax - r.x1) && clip(dx, r.x2 - ax) && clip(-dy, ay - r.y1) && clip(dy, r.y2 - ay) && t0 <= t1;
}

/** Whether a part with box `box` is picked by a marquee of this kind. */
export const marqueePicksBox = (r: Rect, box: Rect, kind: MarqueeKind): boolean => (kind === "window" ? rectContains(r, box) : rectsIntersect(r, box));

/** Whether a wire is picked: both ends inside (window), or any point of the segment inside (crossing). */
export function marqueePicksWire(r: Rect, w: Pick<Wire, "x1" | "y1" | "x2" | "y2">, kind: MarqueeKind): boolean {
  if (kind === "window") return inside(r, w.x1, w.y1) && inside(r, w.x2, w.y2);
  return segmentIntersectsRect(w.x1, w.y1, w.x2, w.y2, r);
}

/** The ids of the parts and wires a marquee from (x0, y0) to (x1, y1) picks; its kind from the drag's direction. */
export function marqueeSelect<P extends { id: string }>(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  parts: readonly P[],
  boxOf: (p: P) => Rect,
  wires: readonly Pick<Wire, "id" | "x1" | "y1" | "x2" | "y2">[],
): { kind: MarqueeKind; parts: string[]; wires: string[] } {
  const kind = marqueeKind(x0, x1);
  const r = marqueeRect(x0, y0, x1, y1);
  return {
    kind,
    parts: parts.filter((p) => marqueePicksBox(r, boxOf(p), kind)).map((p) => p.id),
    wires: wires.filter((w) => marqueePicksWire(r, w, kind)).map((w) => w.id),
  };
}

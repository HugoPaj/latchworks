// Feedback while a part is placed, pasted or dragged, and the sheet's wheel and arrow keys:
// alignment guides to the nearest pin in line, rings where a pin lands on a pin or wire, what a
// wheel or trackpad gesture does, and how far an arrow key nudges. Pure, so the canvas and the
// tests share it.
//   node --test test/schematic-guides.test.ts   (in app/)

import { onWire } from "../../../core/model/wire-edit.ts";

export interface Pt {
  x: number;
  y: number;
}
type Seg = { x1: number; y1: number; x2: number; y2: number };

export interface Guides {
  /** A horizontal guide: a moving pin and a still pin at the same y. */
  h: { y: number; x1: number; x2: number } | null;
  /** A vertical guide: a moving pin and a still pin at the same x. */
  v: { x: number; y1: number; y2: number } | null;
}

/**
 * At most one horizontal and one vertical guide: from a moving pin to the nearest still pin that
 * shares its y (or x) exactly. A still pin at the very same point is a connection, not a guide.
 */
export function alignmentGuides(moving: readonly Pt[], still: readonly Pt[]): Guides {
  let h: Guides["h"] = null;
  let v: Guides["v"] = null;
  let hd = Infinity;
  let vd = Infinity;
  for (const m of moving) {
    for (const s of still) {
      if (s.x === m.x && s.y === m.y) continue;
      if (s.y === m.y) {
        const d = Math.abs(s.x - m.x);
        if (d < hd) (hd = d), (h = { y: m.y, x1: Math.min(m.x, s.x), x2: Math.max(m.x, s.x) });
      }
      if (s.x === m.x) {
        const d = Math.abs(s.y - m.y);
        if (d < vd) (vd = d), (v = { x: m.x, y1: Math.min(m.y, s.y), y2: Math.max(m.y, s.y) });
      }
    }
  }
  return { h, v };
}

/** The moving pins that land on a still pin or on a still wire: where a ring says "this connects". */
export function snapRings(moving: readonly Pt[], stillPins: readonly Pt[], stillWires: readonly Seg[]): Pt[] {
  const pins = new Set(stillPins.map((p) => `${p.x},${p.y}`));
  const out: Pt[] = [];
  const seen = new Set<string>();
  for (const m of moving) {
    const k = `${m.x},${m.y}`;
    if (seen.has(k)) continue;
    if (pins.has(k) || stillWires.some((w) => onWire(w, m.x, m.y))) {
      seen.add(k);
      out.push({ x: m.x, y: m.y });
    }
  }
  return out;
}

export type WheelAction = { kind: "zoom"; factor: number } | { kind: "pan"; dx: number; dy: number };

export interface WheelInput {
  deltaX: number;
  deltaY: number;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

/**
 * What a wheel event does on the sheet (`dx`, `dy` in sheet units at `zoom`):
 * - Ctrl or Cmd (and a trackpad pinch, which arrives as Ctrl+wheel): zoom about the pointer;
 * - a sideways component (a two-finger trackpad scroll): pan both ways;
 * - Shift with a plain wheel: pan sideways;
 * - a plain wheel: zoom about the pointer, as before.
 */
export function wheelAction(e: WheelInput, zoom: number): WheelAction {
  if (e.ctrlKey || e.metaKey) return { kind: "zoom", factor: Math.exp(-e.deltaY * (e.ctrlKey && Math.abs(e.deltaY) < 50 ? 0.01 : 0.0015)) };
  if (e.deltaX !== 0) return { kind: "pan", dx: e.deltaX / zoom, dy: e.deltaY / zoom };
  if (e.shiftKey) return { kind: "pan", dx: e.deltaY / zoom, dy: 0 };
  return { kind: "zoom", factor: Math.exp(-e.deltaY * 0.0015) };
}

/** How far an arrow key moves the selection: one grid step (10), four with Shift; null for other keys. */
export function nudgeDelta(key: string, shift: boolean, step = 10): Pt | null {
  const n = shift ? step * 4 : step;
  switch (key) {
    case "ArrowUp":
      return { x: 0, y: -n };
    case "ArrowDown":
      return { x: 0, y: n };
    case "ArrowLeft":
      return { x: -n, y: 0 };
    case "ArrowRight":
      return { x: n, y: 0 };
    default:
      return null;
  }
}

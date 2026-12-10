// Pasting at the pointer: the copied parts and wires float under it, centred on their middle and on
// the grid, and R / M turn or mirror them before they are dropped. Pure, so the canvas, the store
// and the tests share it.
//   node --test test/schematic-paste.test.ts   (in app/)

import type { Clip } from "../../../core/model/edit.ts";
import type { Part } from "../../../core/model/types.ts";

const GRID = 10;
const onGrid = (v: number) => Math.round(v / GRID) * GRID;

/** The middle of what was copied (part origins and wire ends), on the grid. */
export function clipCenter(clip: Clip): { x: number; y: number } {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  const add = (x: number, y: number) => {
    x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x); y2 = Math.max(y2, y);
  };
  for (const p of clip.parts) add(p.x, p.y);
  for (const w of clip.wires) add(w.x1, w.y1), add(w.x2, w.y2);
  if (x1 === Infinity) return { x: 0, y: 0 };
  return { x: onGrid((x1 + x2) / 2), y: onGrid((y1 + y2) / 2) };
}

/** How far to move the clip so its middle lands on the grid point nearest `at`. */
export function pasteOffset(clip: Clip, at: { x: number; y: number }): { dx: number; dy: number } {
  const c = clipCenter(clip);
  return { dx: onGrid(at.x) - c.x, dy: onGrid(at.y) - c.y };
}

/** The clip turned a quarter turn (or mirrored left/right) as one rigid piece about its middle. */
export function transformClip(clip: Clip, op: "rotate" | "flip"): Clip {
  const { x: cx, y: cy } = clipCenter(clip);
  const pt = (x: number, y: number) => (op === "rotate" ? { x: cx - (y - cy), y: cy + (x - cx) } : { x: cx - (x - cx), y });
  const parts = clip.parts.map((p): Part => {
    const at = pt(p.x, p.y);
    if (op === "rotate") return { ...p, ...at, rot: ((p.rot + 1) % 4) as Part["rot"] };
    // As transformSelection mirrors: for a part turned sideways that is a flip plus a half turn.
    const odd = p.rot % 2 === 1;
    return { ...p, ...at, flip: !p.flip, rot: (odd ? (p.rot + 2) % 4 : p.rot) as Part["rot"] };
  });
  const wires = clip.wires.map((w) => {
    const a = pt(w.x1, w.y1);
    const b = pt(w.x2, w.y2);
    return { ...w, x1: a.x, y1: a.y, x2: b.x, y2: b.y };
  });
  return { parts, wires };
}

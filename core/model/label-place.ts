// Where each part's name and size go on a schematic so they stay clear of other symbols, wires
// and other names: beside the symbol when that place is clear, else further out, above or below
// it, or on its other side, whichever covers the least. Pure: the app's canvas and the SVG an
// agent is shown (core/agent-svg.ts) place them alike.

import { fromWorldOffset, sideLabels, toWorld, type Box, type Env, type LabelSpots } from "./symbols.ts";
import type { Part, Wire } from "./types.ts";

export const overlap = (a: Box, b: Box) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;

/** Buckets of boxes on a coarse grid, so each block of text is only compared with what is near it. */
export class Near<T> {
  private cells = new Map<string, { box: Box; item: T }[]>();
  private size: number;
  constructor(size = 120) {
    this.size = size;
  }
  private keys(b: Box): string[] {
    const out: string[] = [];
    for (let x = Math.floor(b.x1 / this.size); x <= Math.floor(b.x2 / this.size); x++) for (let y = Math.floor(b.y1 / this.size); y <= Math.floor(b.y2 / this.size); y++) out.push(`${x},${y}`);
    return out;
  }
  add(box: Box, item: T) {
    for (const k of this.keys(box)) {
      const list = this.cells.get(k);
      if (list) list.push({ box, item });
      else this.cells.set(k, [{ box, item }]);
    }
  }
  /** How many distinct entries overlap `b`, leaving out `skip`. */
  hits(b: Box, skip?: T): number {
    const seen = new Set<T>();
    for (const k of this.keys(b)) for (const e of this.cells.get(k) ?? []) if (e.item !== skip && overlap(b, e.box)) seen.add(e.item);
    return seen.size;
  }
}

export interface LabelPlace {
  at: LabelSpots;
  /** Around both lines, in sheet coordinates. */
  box: Box;
}

/** The box of one line of a part's label, written at symbol coordinates (lx, ly). */
function lineBox(part: Part, lx: number, ly: number, width: number): Box {
  const p = toWorld(part, lx, ly);
  const dx = p.x - part.x;
  const x1 = Math.abs(dx) < 4 ? p.x - width / 2 : dx > 0 ? p.x : p.x - width;
  return { x1: x1 - 1, y1: p.y - 5, x2: x1 + width + 1, y2: p.y + 5 };
}

/**
 * Where the name and size of each part go. They stay beside the symbol when that place is
 * clear; when another symbol, a wire or another name is there, they move further out, to
 * just above or below the symbol, or to its other side, whichever covers the least.
 */
export function placeLabels(items: { part: Part; box: Box; at: LabelSpots; name: string; sub: string }[], others: Box[], wires: Wire[], measure: (text: string, small: boolean) => number): Map<Part, LabelPlace> {
  const wireIndex = new Near<Wire>();
  for (const w of wires) wireIndex.add({ x1: Math.min(w.x1, w.x2) - 1.5, y1: Math.min(w.y1, w.y2) - 1.5, x2: Math.max(w.x1, w.x2) + 1.5, y2: Math.max(w.y1, w.y2) + 1.5 }, w);
  const symbols = new Near<Part | Box>();
  for (const b of others) symbols.add(b, b);
  for (const it of items) symbols.add(it.box, it.part);
  const placed = new Near<Part>();
  const out = new Map<Part, LabelPlace>();
  for (const it of items) {
    const wn = measure(it.name, false);
    const ws = it.sub ? measure(it.sub, true) : 0;
    const b = it.box;
    const wSpots = (nx: number, ny: number, sx: number, sy: number): LabelSpots => ({
      name: fromWorldOffset(it.part, nx, ny),
      sub: fromWorldOffset(it.part, sx, sy),
    });
    let candidates: LabelSpots[];
    if (it.part.rot % 2 === 1) {
      const yTop = b.y1 - it.part.y - 8;
      const yBot = b.y2 - it.part.y + 8;
      candidates = [
        it.at,
        wSpots(0, yTop - 12, 0, yTop),
        wSpots(0, yBot, 0, yBot + 12),
        wSpots(0, yTop - 16, 0, yBot + 16),
      ];
    } else {
      const wn0 = toWorld(it.part, it.at.name[0], it.at.name[1]);
      const dx0 = wn0.x - it.part.x;
      const sign = dx0 >= 0 ? 1 : -1;
      const tx = Math.abs(dx0) || 18;
      const yTop = b.y1 - it.part.y - 8;
      const yBot = b.y2 - it.part.y + 8;
      candidates = [
        it.at,
        wSpots(-sign * tx, -6, -sign * tx, 6.5),
        wSpots(sign * (tx + 18), -6, sign * (tx + 18), 6.5),
        wSpots(0, yTop - 12, 0, yTop),
        wSpots(0, yBot, 0, yBot + 12),
        wSpots(sign * (tx + 36), -6, sign * (tx + 36), 6.5),
      ];
    }
    let best: { at: LabelSpots; boxes: Box[]; cost: number } | null = null;
    for (let i = 0; i < candidates.length; i++) {
      const at = candidates[i];
      const boxes = [lineBox(it.part, at.name[0], at.name[1], wn)];
      if (it.sub) boxes.push(lineBox(it.part, at.sub[0], at.sub[1], ws));
      let cost = i;
      for (const b of boxes) cost += symbols.hits(b, it.part) * 30 + placed.hits(b) * 30 + wireIndex.hits(b) * 12;
      if (!best || cost < best.cost) best = { at, boxes, cost };
      // Nearly every part is clear where it is.
      if (cost === 0) break;
    }
    const { at, boxes } = best!;
    for (const b of boxes) placed.add(b, it.part);
    out.set(it.part, { at, box: { x1: Math.min(...boxes.map((b) => b.x1)), y1: Math.min(...boxes.map((b) => b.y1)), x2: Math.max(...boxes.map((b) => b.x2)), y2: Math.max(...boxes.map((b) => b.y2)) } });
  }
  return out;
}


/**
 * What `placeLabels` takes for a sheet: each part that carries a name and size beside it, and
 * the boxes the rest take up, a net label's as wide as its text (written centred 8 above its
 * point, as the canvas draws it), so a device's name does not land on a bulk's or a pin's tag.
 */
export function labelInputs(parts: Part[], env: Env, boxOf: (part: Part) => Box, measure: (text: string, small: boolean) => number) {
  const items: { part: Part; box: Box; at: LabelSpots; name: string; sub: string }[] = [];
  const others: Box[] = [];
  for (const part of parts) {
    const side = sideLabels(part, env);
    if (side) {
      items.push({ part, box: boxOf(part), ...side });
      continue;
    }
    const box = boxOf(part);
    if (part.kind === "label" && part.name) {
      const half = measure(part.name, false) / 2 + 1;
      others.push({ x1: Math.min(box.x1, part.x - half), y1: Math.min(box.y1, part.y - 14), x2: Math.max(box.x2, part.x + half), y2: box.y2 });
    } else others.push(box);
  }
  return { items, others };
}

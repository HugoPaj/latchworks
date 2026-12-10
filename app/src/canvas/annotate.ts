// Operating-point values written beside the devices: where each block of text goes so
// that it stays clear of names, sizes, wires and other symbols, and how it is drawn.

import type { Region } from "../../../core/oppoint.ts";
import type { AnnotationLine } from "../model/oppoint.ts";
import { fromWorldOffset, toWorld, type Box, type LabelSpots } from "../../../core/model/symbols.ts";
import type { Part, Wire } from "../../../core/model/types.ts";

export const ANNOTATION_FONT = "500 8.5px Inter, system-ui, sans-serif";
const REGION_FONT = "700 8.5px Inter, system-ui, sans-serif";
const PITCH = 10;
/** More lines than this are set in two columns. */
const ONE_COLUMN = 6;
const COLUMN_GAP = 9;

export interface Annotation {
  part: Part;
  /** Top-left corner and size, in sheet coordinates. */
  x: number;
  y: number;
  w: number;
  h: number;
  texts: { text: string; region?: Region; dx: number; dy: number }[];
}

interface Item {
  part: Part;
  box: Box;
  lines: AnnotationLine[];
  /** Where the part's name and size are written, when the canvas moved them (see placeLabels). */
  label?: Box;
}

const overlap = (a: Box, b: Box) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;

/** Buckets of boxes on a coarse grid, so each block of text is only compared with what is near it. */
class Near<T> {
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

/** Where a part's own name and size are written (see drawPart): beside it, on the side away from the gate. */
function labelBox(part: Part, box: Box): Box {
  const wide = box.x2 - box.x1 > 30 || part.kind === "vsource" || part.kind === "isource";
  const p = toWorld(part, wide ? 26 : 17, 0);
  const dx = p.x - part.x;
  const w = 62;
  const x1 = Math.abs(dx) < 4 ? p.x - w / 2 : dx > 0 ? p.x : p.x - w;
  return { x1, y1: p.y - 15, x2: x1 + w, y2: p.y + 15 };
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
 * Places the text of every device. Each block takes the first of a few positions around
 * its symbol that is clear; when none is, the one that covers the least.
 */
export function layoutAnnotations(items: Item[], others: Box[], wires: Wire[], measure: (text: string, bold: boolean) => number): Annotation[] {
  const wireIndex = new Near<Wire>();
  for (const w of wires) wireIndex.add({ x1: Math.min(w.x1, w.x2) - 1.5, y1: Math.min(w.y1, w.y2) - 1.5, x2: Math.max(w.x1, w.x2) + 1.5, y2: Math.max(w.y1, w.y2) + 1.5 }, w);
  const symbols = new Near<Part | Box>();
  for (const b of others) symbols.add(b, b);
  const labels = new Near<Part>();
  for (const it of items) {
    symbols.add(it.box, it.part);
    labels.add(it.label ?? labelBox(it.part, it.box), it.part);
  }
  const placed = new Near<Part>();
  const out: Annotation[] = [];

  for (const it of items) {
    if (it.lines.length === 0) continue;
    // Set the lines: one column, or a heading line and two columns when there are many.
    const texts: Annotation["texts"] = [];
    let w = 0;
    let h = 0;
    const two = it.lines.length > ONE_COLUMN;
    const head = two && it.lines[0].region ? 1 : 0;
    const body = it.lines.slice(head);
    const rows = two ? Math.ceil(body.length / 2) : body.length;
    const left = body.slice(0, rows);
    const right = body.slice(rows);
    const leftW = Math.max(0, ...left.map((l) => measure(l.text, !!l.region)));
    if (head) {
      texts.push({ ...it.lines[0], dx: 0, dy: 0 });
      w = measure(it.lines[0].text, true);
    }
    left.forEach((l, i) => texts.push({ ...l, dx: 0, dy: (head + i) * PITCH }));
    right.forEach((l, i) => texts.push({ ...l, dx: leftW + COLUMN_GAP, dy: (head + i) * PITCH }));
    w = Math.max(w, leftW + (right.length ? COLUMN_GAP + Math.max(...right.map((l) => measure(l.text, false))) : 0));
    h = (head + rows) * PITCH;

    const lab = it.label ?? labelBox(it.part, it.box);
    const b = it.box;
    const labelRight = lab.x1 >= it.part.x - 4;
    // An upright two-terminal part (resistor, source, diode) has nothing on the side away
    // from its name: its values go there, level with it, so name and size read on one
    // side and what was measured on the other.
    const upright = b.x2 - b.x1 <= 32 && b.y2 - b.y1 > b.x2 - b.x1;
    const gap = upright ? 3 : 5;
    // Otherwise, in order of preference: under the name and size, above them, on the
    // other side of the symbol (below, above, level), then beyond the name.
    const far = labelRight ? b.x1 - gap - w : b.x2 + gap;
    const near = labelRight ? Math.max(lab.x1, b.x2 + 5) : Math.min(lab.x2, b.x1 - 5) - w;
    const candidates: [number, number][] = [
      ...(upright ? [[far, it.part.y - h / 2] as [number, number]] : []),
      [near, lab.y2 + 1],
      [near, lab.y1 - 1 - h],
      [far, it.part.y + 5],
      [far, it.part.y - 5 - h],
      [labelRight ? lab.x2 + 6 : lab.x1 - 6 - w, it.part.y - h / 2],
      [far, it.part.y - h / 2],
      [it.part.x - w / 2, b.y2 + 6],
      [it.part.x - w / 2, b.y1 - 6 - h],
    ];
    let best: { x: number; y: number; cost: number } | null = null;
    candidates.forEach(([x, y], i) => {
      const box = { x1: x - 2, y1: y - 1, x2: x + w + 2, y2: y + h + 1 };
      const cost = placed.hits(box) * 40 + labels.hits(box) * 30 + symbols.hits(box, it.part) * 30 + (overlap(box, b) ? 60 : 0) + wireIndex.hits(box) * 12 + i;
      if (!best || cost < best.cost) best = { x, y, cost };
    });
    const at = best! as { x: number; y: number };
    // Left of its symbol, a single column is set flush right, against the symbol.
    if (!two && at.x + w <= it.part.x) for (const t of texts) t.dx = w - measure(t.text, !!t.region);
    placed.add({ x1: at.x - 2, y1: at.y - 1, x2: at.x + w + 2, y2: at.y + h + 1 }, it.part);
    out.push({ part: it.part, x: at.x, y: at.y, w, h, texts });
  }
  return out;
}

export interface AnnotationColors {
  halo: string;
  text: string;
  region: Record<Region, string>;
}

/** Draws placed annotations in sheet coordinates. Text is haloed in the sheet colour so wires never strike through it. */
export function drawAnnotations(c: CanvasRenderingContext2D, list: Annotation[], col: AnnotationColors, inView: (x1: number, y1: number, x2: number, y2: number) => boolean) {
  c.textAlign = "left";
  c.textBaseline = "middle";
  c.lineJoin = "round";
  c.lineWidth = 3;
  c.strokeStyle = col.halo;
  for (const a of list) {
    if (!inView(a.x, a.y, a.x + a.w, a.y + a.h)) continue;
    for (const t of a.texts) {
      c.font = t.region ? REGION_FONT : ANNOTATION_FONT;
      const x = a.x + t.dx;
      const y = a.y + t.dy + PITCH / 2;
      c.strokeText(t.text, x, y);
      c.fillStyle = t.region ? col.region[t.region] : col.text;
      c.fillText(t.text, x, y);
    }
  }
}

export const annotationFont = (bold: boolean) => (bold ? REGION_FONT : ANNOTATION_FONT);

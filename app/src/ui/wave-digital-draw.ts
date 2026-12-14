// Canvas drawing of the result viewer's logic and bus lanes (wave-draw.ts calls these): where
// each lane goes (digital lanes are short rows, analog lanes share what is left), a logic lane
// as a high / low line, a bus lane as a logic analyser draws one (hexagon-ended segments with
// their values), X as a tinted box, and the value at a cursor or the pointer.
// No React. Colours are the plot's palette, the trace's colour and the --error token.

import { busAt, logicAt, segmentIndexAt, type LogicLevel } from "../../../core/wave-digital.ts";
import { FONT, LANE_GAP, LEFT } from "./wave-axes.ts";
import type { DigitalLane } from "./wave-digital-lanes.ts";
import type { WavePalette } from "./wave-draw.ts";
import type { Lane } from "./waveview.ts";

/** Height of a logic or bus row, and the gap between two such rows. */
export const DIGITAL_H = 24;
const DIGITAL_GAP = 4;
/** With analog lanes too, digital rows take at most this share of the plot's height. */
const DIGITAL_SHARE = 0.6;

/** Where each lane goes in a plot area `ph` tall (from 0): its top and height; `analogH` is every analog lane's height. */
export function laneLayout(lanes: readonly Pick<Lane, "digital">[], ph: number): { top: number[]; height: number[]; analogH: number } {
  const n = Math.max(1, lanes.length);
  const isDigital = (i: number) => !!lanes[i]?.digital;
  let gaps = 0;
  for (let i = 1; i < n; i++) gaps += isDigital(i) && isDigital(i - 1) ? DIGITAL_GAP : LANE_GAP;
  const d = lanes.filter((l) => l.digital).length;
  const a = n - d;
  const room = Math.max(0, ph - gaps);
  let digitalH = d ? Math.min(a ? DIGITAL_H : DIGITAL_H + 4, (a ? room * DIGITAL_SHARE : room) / d) : 0;
  digitalH = Math.max(0, digitalH);
  const analogH = a ? (room - d * digitalH) / a : 0;
  const top: number[] = [];
  const height: number[] = [];
  let y = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0) y += isDigital(i) && isDigital(i - 1) ? DIGITAL_GAP : LANE_GAP;
    const h = isDigital(i) ? digitalH : analogH;
    top.push(y);
    height.push(h);
    y += h;
  }
  return { top, height, analogH };
}

const token = (doc: Document | null | undefined, name: string) => (doc ? getComputedStyle(doc.documentElement).getPropertyValue(name).trim() : "");

/** The colour a digital lane is drawn in: its first bit's. */
export const digitalColour = (lane: DigitalLane, colour: (c: NonNullable<DigitalLane["curves"][number]>) => string) => {
  const c = lane.curves.find((x) => x !== null);
  return c ? colour(c) : "";
};

/** The value of a span that holds more changes than it has pixels. */
const BUSY = "\u0000busy";

interface Span {
  a: number;
  b: number;
  /** Bus: the value's text; logic: "0" / "1". "X" either way when undefined. */
  value: string;
  /** Cut by the edge of the view at its start / end (drawn square there). */
  cutA: boolean;
  cutB: boolean;
}

/**
 * The segments in view as pixel spans; an X narrower than a few pixels between two defined values
 * (an edge passing through the band) becomes the boundary between them.
 */
function spans<T extends { t0: number; t1: number }>(segs: readonly T[], text: (s: T) => string, x0: number, x1: number, xOf: (x: number) => number): Span[] {
  const out: Span[] = [];
  let i = segmentIndexAt(segs, x0);
  if (i < 0) i = segs.length && x0 < segs[0].t0 ? 0 : segs.length;
  const left = xOf(x0);
  const right = xOf(x1);
  for (; i < segs.length && segs[i].t0 <= x1; i++) {
    const s = segs[i];
    if (s.t1 < x0) continue;
    const a = Math.max(left, xOf(s.t0));
    const b = Math.min(right, xOf(s.t1));
    out.push({ a, b, value: text(s), cutA: s.t0 < x0, cutB: s.t1 > x1 });
  }
  // Fold short X spans into the edge they belong to, and runs of changes closer than a pixel into one busy span.
  const kept: Span[] = [];
  for (let k = 0; k < out.length; k++) {
    const s = out[k];
    const prev = kept[kept.length - 1];
    const next = out[k + 1];
    if (s.value === "X" && s.b - s.a < 3 && prev && prev.value !== "X" && prev.value !== BUSY && next && next.value !== "X") {
      const mid = (s.a + s.b) / 2;
      prev.b = mid;
      next.a = mid;
      continue;
    }
    if (s.b - s.a < 1 && prev && (prev.value === BUSY || prev.b - prev.a < 1)) {
      prev.b = s.b;
      prev.value = BUSY;
      prev.cutB = s.cutB;
      continue;
    }
    kept.push(s);
  }
  return kept;
}

/** Draws a digital lane into the plot rectangle (pw wide from LEFT, `top`/`height`), with the name in the value-axis margin. */
export function drawDigitalLane(
  c: CanvasRenderingContext2D,
  lane: DigitalLane,
  geom: { top: number; height: number; pw: number; x0: number; x1: number; xOf: (x: number) => number; gridX: { major: number[]; minor: number[] } },
  palette: WavePalette,
  stroke: string,
) {
  const { top, height, pw, x0, x1, xOf } = geom;
  const { ink, dim, grid, frame } = palette;
  const error = token(c.canvas.ownerDocument, "--error") || dim;
  const px = (v: number) => Math.round(v) + 0.5;
  if (height < 4) return;

  // Time grid, as in the analog lanes.
  c.lineWidth = 1;
  c.strokeStyle = grid;
  const vline = (x: number) => {
    c.beginPath();
    c.moveTo(px(x), top);
    c.lineTo(px(x), top + height);
    c.stroke();
  };
  c.globalAlpha = 0.3;
  for (const t of geom.gridX.minor) vline(xOf(t));
  c.globalAlpha = 1;
  for (const t of geom.gridX.major) vline(xOf(t));

  const pad = Math.min(4, Math.max(1, height * 0.16));
  const hiY = top + pad;
  const loY = top + height - pad;
  const midY = (hiY + loY) / 2;

  c.save();
  c.beginPath();
  c.rect(LEFT, top, pw + 1, height + 1);
  c.clip();
  const xBox = (a: number, b: number) => {
    c.fillStyle = error;
    c.globalAlpha = 0.16;
    c.fillRect(a, hiY, Math.max(1, b - a), loY - hiY);
    c.globalAlpha = 1;
  };

  if (lane.kind === "logic") {
    const list = spans(lane.logic[0] ?? [], (s) => String(s.level), x0, x1, xOf);
    // X boxes first, the line over them.
    for (const s of list) if (s.value === "X") xBox(s.a, s.b);
    c.fillStyle = stroke;
    c.globalAlpha = 0.35;
    for (const s of list) if (s.value === BUSY) c.fillRect(s.a, hiY, Math.max(1, s.b - s.a), loY - hiY);
    c.globalAlpha = 1;
    c.strokeStyle = stroke;
    c.lineWidth = 1.4;
    c.lineJoin = "miter";
    c.beginPath();
    let prevY: number | null = null;
    for (const s of list) {
      if (s.value === "X" || s.value === BUSY) {
        prevY = null;
        continue;
      }
      const y = s.value === "1" ? hiY : loY;
      if (prevY === null) c.moveTo(s.a, y);
      else if (prevY !== y) c.lineTo(s.a, y);
      c.lineTo(s.b, y);
      prevY = y;
    }
    c.stroke();
    // An X region's outline in the error colour.
    c.strokeStyle = error;
    c.lineWidth = 1;
    for (const s of list) {
      if (s.value !== "X") continue;
      c.strokeRect(px(s.a), px(hiY), Math.max(1, Math.round(s.b - s.a)), Math.round(loY - hiY));
    }
  } else {
    const list = spans(lane.bus ?? [], (s) => s.value, x0, x1, xOf);
    c.font = `500 10.5px ${FONT}`;
    c.textAlign = "center";
    c.textBaseline = "middle";
    const slant = Math.min(3, (loY - hiY) / 2);
    for (const s of list) {
      const w = s.b - s.a;
      if (w <= 0) continue;
      const k = Math.min(slant, w / 2);
      const ka = s.cutA ? 0 : k;
      const kb = s.cutB ? 0 : k;
      const isX = s.value === "X";
      const busy = s.value === BUSY;
      c.beginPath();
      c.moveTo(s.a, midY);
      c.lineTo(s.a + ka, hiY);
      c.lineTo(s.b - kb, hiY);
      c.lineTo(s.b, midY);
      c.lineTo(s.b - kb, loY);
      c.lineTo(s.a + ka, loY);
      c.closePath();
      c.fillStyle = isX ? error : stroke;
      c.globalAlpha = isX ? 0.16 : busy ? 0.35 : 0.1;
      c.fill();
      c.globalAlpha = 1;
      c.strokeStyle = isX ? error : stroke;
      c.lineWidth = isX ? 1 : 1.2;
      c.stroke();
      // The value where it fits.
      const room = w - ka - kb - 6;
      if (room < 6 || busy) continue;
      const tw = c.measureText(s.value).width;
      if (tw > room) continue;
      c.fillStyle = isX ? error : ink;
      c.fillText(s.value, (s.a + s.b) / 2, midY + 0.5);
    }
  }
  c.restore();

  // Frame, and the name in the value-axis margin.
  c.strokeStyle = frame;
  c.lineWidth = 1;
  c.strokeRect(LEFT + 0.5, Math.round(top) + 0.5, pw, Math.round(height));
  c.font = `600 10.5px ${FONT}`;
  c.textAlign = "right";
  c.textBaseline = "middle";
  c.fillStyle = stroke || ink;
  c.fillText(fitText(c, lane.name, LEFT - 10), LEFT - 6, top + height / 2 + 0.5);
}

/** `text` cut with an ellipsis to fit `max` pixels in the context's font. */
function fitText(c: CanvasRenderingContext2D, text: string, max: number): string {
  if (c.measureText(text).width <= max) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (c.measureText(`${text.slice(0, mid)}…`).width <= max) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, lo)}…`;
}

/** A digital lane's value at plot x `at` as text: the bus value in its radix, or 0 / 1 / X; null outside the run. */
export function digitalValueAt(lane: DigitalLane, at: number): string | null {
  if (lane.kind === "bus") return busAt(lane.bus ?? [], at)?.value ?? null;
  const l: LogicLevel | null = logicAt(lane.logic[0] ?? [], at);
  return l === null ? null : String(l);
}

/**
 * The value of a digital lane at a cursor or the pointer, in a label beside the line at `x`; left
 * out on a bus whose segment there already shows its value (`view`: the x range shown and x -> pixel).
 */
export function drawDigitalReadout(c: CanvasRenderingContext2D, lane: DigitalLane, at: number, x: number, scale: { top: number; height: number }, flip: boolean, palette: WavePalette, stroke: string, view?: { x0: number; x1: number; xOf: (x: number) => number }) {
  const text = digitalValueAt(lane, at);
  if (text === null || scale.height < 8) return;
  c.font = `600 10.5px ${FONT}`;
  c.textBaseline = "middle";
  c.textAlign = "left";
  const tw = c.measureText(text).width;
  const seg = lane.kind === "bus" && view ? busAt(lane.bus ?? [], at) : null;
  if (seg && view && view.xOf(Math.min(seg.t1, view.x1)) - view.xOf(Math.max(seg.t0, view.x0)) - 12 >= tw) return;
  const left = flip ? x - tw - 14 : x + 8;
  const y = scale.top + scale.height / 2;
  c.fillStyle = palette.sheet;
  c.globalAlpha = 0.92;
  c.fillRect(left - 3, y - 8, tw + 6, 16);
  c.globalAlpha = 1;
  c.fillStyle = text === "X" ? token(c.canvas.ownerDocument, "--error") || palette.ink : stroke || palette.ink;
  c.fillText(text, left, y + 0.5);
}

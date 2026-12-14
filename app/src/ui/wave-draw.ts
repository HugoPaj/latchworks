// Canvas drawing of the result viewer (Waveforms.tsx): the static plot (lanes, grid, axes,
// curves, legend tags) on the base canvas, and the light overlay redrawn on every pointer move
// (zoom band, cursors, value labels, pointer read-out). No React: the component calls these.

import type { ResultSet } from "../model/results.ts";
import { valueAt } from "../../../core/measure.ts";
import { traceColor } from "./colors.ts";
import { walk } from "./envelope.ts";
import { fmtValue, type Curve, type Lane } from "./waveview.ts";
import { axisFormat, BOTTOM, decadeLabel, FONT, indexAt, LEFT, logTicks, MAX_LABELS, MAX_LEGEND, RIGHT, ticks, TOP, type Hover, type PlotMode, type Ticks } from "./wave-axes.ts";
import { visibleYRange, type YRange } from "./wave-yrange.ts";
import { drawSmithChart, drawSmithHover, type SmithOptions, type SmithPoint } from "./wave-smith.ts";
import { digitalColour, drawDigitalLane, drawDigitalReadout, laneLayout } from "./wave-digital-draw.ts";

/** The theme colours the plot is drawn in. */
export interface WavePalette {
  sheet: string;
  ink: string;
  dim: string;
  grid: string;
  frame: string;
  accent: string;
}

/** Where the static plot put things, for the overlay and the pointer. */
export interface PlotMeta {
  w: number;
  h: number;
  pw: number;
  ph: number;
  axisY: number;
  laneH: number;
  /** Per lane: its top, height, the value range drawn (plot coordinates) and value -> pixel. */
  laneScale: { top: number; height: number; lo: number; hi: number; yOf: (v: number) => number }[];
  xt: Ticks;
  xa: { fmt: (v: number) => string; base: number | null } | null;
  smithPoints: SmithPoint[];
}

/** Draws the static plot onto `canvas` and returns its geometry (null when it is too small to draw). */
export function drawPlot(
  canvas: HTMLCanvasElement,
  { set, mode, shown, lanes, points, x0, x1, xLog, xUnit, palette, families, colour, alpha, smith, yViews }: {
    set: ResultSet;
    /** A manual value range per lane (index as in `lanes`); a lane without one is ranged to what is visible. */
    yViews?: (YRange | null | undefined)[];
    smith?: SmithOptions;
    mode: PlotMode;
    shown: string[];
    lanes: Lane[];
    points: boolean;
    x0: number;
    x1: number;
    xLog: boolean;
    xUnit: string;
    palette: WavePalette;
    families: number;
    colour: (c: Curve) => string;
    /** Opacity of every curve, or per curve (a ghosted earlier run is drawn dimmed). */
    alpha: number | ((c: Curve) => number);
  },
): PlotMeta | null {
  const dpr = canvas.ownerDocument?.defaultView?.devicePixelRatio || window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const targetW = Math.round(w * dpr);
  const targetH = Math.round(h * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const c = canvas.getContext("2d")!;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  const { sheet, ink, dim, grid, frame } = palette;
  if (mode === "smith") {
    const smithPoints = drawSmithChart(c, w, h, set, shown, palette, smith);
    return { w, h, pw: 0, ph: 0, axisY: 0, laneH: 0, laneScale: [], xt: { step: 1, major: [], minor: [] }, xa: null, smithPoints };
  }
  c.fillStyle = sheet;
  c.fillRect(0, 0, w, h);
  const pw = w - LEFT - RIGHT;
  const ph = h - TOP - BOTTOM;
  if (pw < 40 || ph < 30) {
    return null;
  }
  const xOf = (x: number) => LEFT + ((x - x0) / (x1 - x0)) * pw;
  const px = (v: number) => Math.round(v) + 0.5;
  const hline = (y: number, a: number, b: number) => {
    c.beginPath();
    c.moveTo(a, px(y));
    c.lineTo(b, px(y));
    c.stroke();
  };
  const vline = (x: number, a: number, b: number) => {
    c.beginPath();
    c.moveTo(px(x), a);
    c.lineTo(px(x), b);
    c.stroke();
  };

  const count = Math.max(1, lanes.length);
  // Logic and bus lanes are short rows; the analog lanes share the rest (`laneH` each).
  const layout = laneLayout(lanes, ph);
  const laneH = layout.analogH;
  const laneTop = (i: number) => TOP + layout.top[i];
  const wantX = Math.max(2, Math.floor(pw / 96));
  const xl = xLog ? logTicks(x0, x1, wantX) : null;
  const xt: Ticks = xl ?? ticks(x0, x1, wantX);
  // Inside one decade of a log axis, label the real values with enough digits to tell them apart.
  const xa = xl ? null : axisFormat(x0, x1, xt.step, xUnit);
  const xfmt = xl ? (xl.inside ? (v: number) => fmtValue(10 ** v, xUnit, 4) : (v: number) => decadeLabel(v, xUnit)) : xa!.fmt;
  c.lineWidth = 1;

  const laneScale: PlotMeta["laneScale"] = [];
  for (let li = 0; li < count; li++) {
    const lane: Lane | undefined = lanes[li];
    const y0 = laneTop(li);
    if (lane?.digital) {
      const height = layout.height[li];
      drawDigitalLane(c, lane.digital, { top: y0, height, pw, x0, x1, xOf, gridX: xt }, palette, digitalColour(lane.digital, colour));
      laneScale.push({ top: y0, height, lo: 0, hi: 1, yOf: (v) => y0 + height - v * height });
      continue;
    }
    const manual = yViews?.[li] ?? null;
    // The range of what is inside the x window on screen (the whole curve for XY plots).
    const seen = manual ? { min: manual[0], max: manual[1] } : visibleYRange(lane?.curves ?? [], x0, x1, mode === "xy");
    let lo = seen.min;
    let hi = seen.max;
    if (!Number.isFinite(lo)) {
      lo = 0;
      hi = 1;
    }
    if (!(hi > lo)) {
      const d = Math.abs(lo) * 0.1 || 0.5;
      lo -= d;
      hi += d;
    }
    const wantY = Math.max(1, Math.floor(laneH / 20));
    const yl = lane?.log ? logTicks(lo, hi, wantY) : null;
    const yt: Ticks = yl ?? ticks(lo, hi, wantY);
    const unit = lane?.unit ?? "V";
    const ya = yl ? null : axisFormat(lo, hi, yt.step, unit);
    const yfmt = yl ? (yl.inside ? (v: number) => fmtValue(10 ** v, unit, 3) : (v: number) => decadeLabel(v, unit)) : ya!.fmt;
    if (!manual) {
      const pad = Math.max((hi - lo) * 0.06, ((hi - lo) / laneH) * 6);
      lo -= pad;
      // Room above the highest point for the lane's name tags, so that they never cover the curve.
      const head = laneH >= 70 ? 20 / laneH : 0;
      hi += Math.max(pad, (head * (hi - lo)) / (1 - head));
    }
    const yOf = (v: number) => y0 + laneH - ((v - lo) / (hi - lo)) * laneH;
    laneScale.push({ top: y0, height: laneH, lo, hi, yOf });
    const inLane = (v: number) => v >= lo && v <= hi;

    // Grid: minor lines faint, major lines stronger, zero line strongest.
    c.strokeStyle = grid;
    c.globalAlpha = 0.3;
    for (const t of xt.minor) vline(xOf(t), y0, y0 + laneH);
    for (const v of yt.minor) if (inLane(v)) hline(yOf(v), LEFT, LEFT + pw);
    c.globalAlpha = 1;
    for (const t of xt.major) vline(xOf(t), y0, y0 + laneH);
    for (const v of yt.major) if (inLane(v)) hline(yOf(v), LEFT, LEFT + pw);
    if (!lane?.log && lo < 0 && hi > 0) {
      c.strokeStyle = dim;
      c.globalAlpha = 0.55;
      hline(yOf(0), LEFT, LEFT + pw);
      c.globalAlpha = 1;
    }

    // Value axis.
    c.strokeStyle = dim;
    c.fillStyle = dim;
    c.font = `10.5px ${FONT}`;
    c.textAlign = "right";
    c.textBaseline = "middle";
    for (const v of yt.minor) if (inLane(v)) hline(yOf(v), LEFT - 3, LEFT);
    for (const v of yt.major) {
      if (!inLane(v)) continue;
      hline(yOf(v), LEFT - 5, LEFT);
      c.fillText(yfmt(v), LEFT - 8, Math.round(yOf(v)) + 0.5);
    }

    // Curves: every simulator point is drawn. When there are more points than pixels,
    // each pixel column shows the full min-max range, so no peak is lost.
    c.save();
    c.beginPath();
    c.rect(LEFT, y0, pw + 1, laneH + 1);
    c.clip();
    for (const s of lane?.curves ?? []) {
      if (s.x.length === 0) continue;
      const first = mode === "xy" ? 0 : indexAt(s.x, x0);
      const last = mode === "xy" ? s.x.length - 1 : Math.min(s.x.length - 1, indexAt(s.x, x1) + 1);
      const visible = last - first + 1;
      const dense = mode !== "xy" && visible > pw * 3;
      const sparse = points || visible < pw / 7;
      const stroke = colour(s);
      c.strokeStyle = stroke;
      c.globalAlpha = typeof alpha === "number" ? alpha : alpha(s);
      c.lineWidth = 1.4;
      c.lineJoin = "bevel";
      c.lineCap = "butt";
      c.beginPath();
      if (dense) {
        let colX = -1, mn = 0, mx = 0, enter = 0, leave = 0, started = false;
        const flush = () => {
          if (colX < 0) return;
          const x = colX + 0.5;
          if (!started) {
            c.moveTo(x, yOf(enter));
            started = true;
          } else c.lineTo(x, yOf(enter));
          if (enter <= leave) {
            c.lineTo(x, yOf(mn));
            c.lineTo(x, yOf(mx));
          } else {
            c.lineTo(x, yOf(mx));
            c.lineTo(x, yOf(mn));
          }
          c.lineTo(x, yOf(leave));
        };
        walk(s.x, s.y, first, last, pw, (v) => Math.floor(xOf(v)), (x, lo, hi, a, b) => {
          if (x !== colX) {
            flush();
            colX = x;
            mn = lo;
            mx = hi;
            enter = a;
          } else {
            if (lo < mn) mn = lo;
            if (hi > mx) mx = hi;
          }
          leave = b;
        });
        flush();
      } else {
        for (let i = first; i <= last; i++) {
          const x = xOf(s.x[i]);
          const y = yOf(s.y[i]);
          if (i === first) c.moveTo(x, y);
          else c.lineTo(x, y);
        }
      }
      c.stroke();
      if (sparse && !dense) {
        c.fillStyle = stroke;
        for (let i = first; i <= last; i++) {
          c.beginPath();
          c.arc(xOf(s.x[i]), yOf(s.y[i]), 2, 0, Math.PI * 2);
          c.fill();
        }
      }
      c.globalAlpha = 1;
    }
    c.restore();

    // Frame and legend: the lane's title, then one name per signal.
    c.strokeStyle = frame;
    c.lineWidth = 1;
    c.strokeRect(LEFT + 0.5, Math.round(y0) + 0.5, pw, Math.round(laneH));
    c.font = `600 10.5px ${FONT}`;
    c.textAlign = "left";
    c.textBaseline = "top";
    let lx = LEFT + 7;
    const tag = (text: string, fill: string) => {
      const tw = c.measureText(text).width;
      c.fillStyle = sheet;
      c.globalAlpha = 0.85;
      c.fillRect(lx - 3, y0 + 4, tw + 6, 14);
      c.globalAlpha = 1;
      c.fillStyle = fill;
      c.fillText(text, lx, y0 + 6);
      lx += tw + 12;
    };
    const named = new Set<number>();
    const title = lane?.title ?? "";
    const single = new Set((lane?.curves ?? []).map((s) => s.signal)).size === 1;
    if (title && !(single && set.kind !== "ac")) tag(title, dim);
    for (const s of lane?.curves ?? []) {
      if (named.has(s.signal)) continue;
      named.add(s.signal);
      tag(s.label.replace(/ (gain|phase)$/, ""), families > 1 && families <= MAX_LEGEND ? ink : traceColor(s.signal));
    }
    // The axis shows changes from this value (see axisFormat).
    if (ya && ya.base !== null) tag(`axis: ${fmtValue(ya.base, unit, 10)} +`, dim);
  }

  // X axis under the last lane.
  const axisY = TOP + ph;
  c.strokeStyle = dim;
  c.fillStyle = dim;
  c.font = `10.5px ${FONT}`;
  c.textBaseline = "top";
  c.textAlign = "center";
  for (const t of xt.minor) vline(xOf(t), axisY, axisY + 3);
  let lastRight = -Infinity;
  if (xa && xa.base !== null) {
    // The axis shows changes from this value (see axisFormat).
    const note = `${fmtValue(xa.base, xUnit, 10)} +`;
    c.textAlign = "left";
    c.fillText(note, 2, axisY + 9);
    c.textAlign = "center";
    lastRight = 2 + c.measureText(note).width;
  }
  for (const t of xt.major) {
    const x = xOf(t);
    vline(x, axisY, axisY + 5);
    const label = xfmt(t);
    const half = c.measureText(label).width / 2;
    const at = Math.max(half + 2, Math.min(w - half - 2, Math.round(x)));
    if (at - half < lastRight + 6) continue;
    lastRight = at + half;
    c.fillText(label, at, axisY + 9);
  }

  return { w, h, pw, ph, axisY, laneH, laneScale, xt, xa, smithPoints: [] };
}

/** Draws the overlay (zoom band, cursors, pointer read-out) onto `overlay`, over the plot `meta` describes. */
export function drawOverlay(
  overlay: HTMLCanvasElement,
  meta: PlotMeta | null,
  { mode, palette, smithPtr, band, hover, cursors, lanes, x0, x1, xLog, xUnit, colour, z0 }: {
    mode: PlotMode;
    z0?: number;
    palette: WavePalette;
    smithPtr: { x: number; y: number } | null;
    band: [number, number] | null;
    hover: Hover | null;
    cursors: { a: number | null; b: number | null };
    lanes: Lane[];
    x0: number;
    x1: number;
    xLog: boolean;
    xUnit: string;
    colour: (c: Curve) => string;
  },
) {
  const dpr = overlay.ownerDocument?.defaultView?.devicePixelRatio || window.devicePixelRatio || 1;
  const w = overlay.clientWidth;
  const h = overlay.clientHeight;
  const targetW = Math.round(w * dpr);
  const targetH = Math.round(h * dpr);
  if (overlay.width !== targetW || overlay.height !== targetH) {
    overlay.width = targetW;
    overlay.height = targetH;
  }
  const c = overlay.getContext("2d")!;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  if (!meta) return;

  if (mode === "smith") {
    drawSmithHover(c, w, meta.smithPoints, palette, smithPtr, z0);
    return;
  }

  const { pw, ph, axisY, laneH, laneScale, xt, xa } = meta;
  if (pw < 40 || ph < 30) return;
  const { sheet, ink, dim, accent } = palette;
  const xOf = (x: number) => LEFT + ((x - x0) / (x1 - x0)) * pw;
  const px = (v: number) => Math.round(v) + 0.5;
  const vline = (x: number, a: number, b: number) => {
    c.beginPath();
    c.moveTo(px(x), a);
    c.lineTo(px(x), b);
    c.stroke();
  };

  if (band) {
    const a = xOf(Math.max(x0, Math.min(band[0], band[1])));
    const b = xOf(Math.min(x1, Math.max(band[0], band[1])));
    c.fillStyle = accent;
    c.globalAlpha = 0.14;
    c.fillRect(a, TOP, b - a, ph);
    c.globalAlpha = 0.9;
    c.strokeStyle = accent;
    vline(a, TOP, TOP + ph);
    vline(b, TOP, TOP + ph);
    c.globalAlpha = 1;
  }

  const valueLabels = (at: number, x: number, flip: boolean) => {
    c.font = `600 10.5px ${FONT}`;
    c.textBaseline = "middle";
    let drawn = 0;
    lanes.forEach((lane, li) => {
      if (!laneScale[li]) return;
      if (lane.digital) return drawDigitalReadout(c, lane.digital, at, x, laneScale[li], flip, palette, digitalColour(lane.digital, colour), { x0, x1, xOf });
      for (const s of lane.curves) {
        if (drawn >= MAX_LABELS || s.x.length === 0 || at < s.x[0] || at > s.x[s.x.length - 1]) continue;
        drawn++;
        const v = valueAt(s.x, s.y, at);
        const y = laneScale[li].yOf(v);
        const stroke = colour(s);
        c.beginPath();
        c.arc(px(x), y, 3, 0, Math.PI * 2);
        c.fillStyle = sheet;
        c.fill();
        c.strokeStyle = stroke;
        c.lineWidth = 1.5;
        c.stroke();
        const label = fmtValue(lane.log ? 10 ** v : v, s.unit, 5);
        const tw = c.measureText(label).width;
        const left = flip ? x - tw - 14 : x + 8;
        const ly = Math.max(laneScale[li].top + 9, Math.min(laneScale[li].top + laneH - 9, y - 10));
        c.fillStyle = sheet;
        c.globalAlpha = 0.9;
        c.fillRect(left - 3, ly - 8, tw + 6, 16);
        c.globalAlpha = 1;
        c.fillStyle = stroke;
        c.textAlign = "left";
        c.fillText(label, left, ly);
      }
    });
    c.lineWidth = 1;
  };

  // Cursors.
  for (const [key, t] of [["1", cursors.a], ["2", cursors.b]] as const) {
    if (t === null || t < x0 || t > x1) continue;
    const x = xOf(t);
    c.strokeStyle = ink;
    c.setLineDash(key === "1" ? [] : [5, 3]);
    vline(x, TOP, TOP + ph);
    c.setLineDash([]);
    valueLabels(t, x, x > LEFT + pw - 90);
    c.fillStyle = ink;
    c.beginPath();
    c.roundRect(Math.round(x) - 8, TOP - 16, 17, 14, 3);
    c.fill();
    c.fillStyle = sheet;
    c.font = `700 9.5px ${FONT}`;
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(key, Math.round(x) + 0.5, TOP - 8.5);
  }

  // Pointer read-out: the x value on the axis, and the value of every curve there.
  if (hover && !band && hover.x >= x0 && hover.x <= x1) {
    const x = xOf(hover.x);
    c.strokeStyle = dim;
    c.setLineDash([2, 3]);
    vline(x, TOP, TOP + ph);
    c.setLineDash([]);
    valueLabels(hover.x, x, x > LEFT + pw - 90);
    // Where the axis shows changes from a base value, the pointer still reads the full value.
    const fine = xLog ? fmtValue(10 ** hover.x, xUnit, 5) : xa && xa.base !== null ? fmtValue(hover.x, xUnit, 12) : axisFormat(x0, x1, xt.step / 1000, xUnit, false).fmt(hover.x);
    c.font = `600 10.5px ${FONT}`;
    const tw = c.measureText(fine).width + 10;
    const bx = Math.max(LEFT, Math.min(LEFT + pw - tw, x - tw / 2));
    c.fillStyle = ink;
    c.beginPath();
    c.roundRect(bx, axisY + 6, tw, 16, 3);
    c.fill();
    c.fillStyle = sheet;
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(fine, bx + tw / 2, axisY + 14.5);
  }
}

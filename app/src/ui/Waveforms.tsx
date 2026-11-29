// Result viewer for every analysis: transient, DC sweep, AC (gain and phase), noise and
// swept operating points. Overlay or stacked lanes, linear or logarithmic axes, families
// of curves for sweeps and Monte Carlo, two cursors, zoom and pan, PNG and CSV export.

import { useEffect, useMemo, useRef, useState } from "react";
import { backend } from "../bridge.ts";
import { RESULT_LABEL, resultSets, type ResultKind } from "../model/results.ts";
import { actions, simData, useApp } from "../store.ts";
import { traceColor } from "./colors.ts";
import { addableVariables, buildLanes, fmtValue, measure, shownVariables, type Curve, type Lane } from "./waveview.ts";
import { RunStatus } from "./RunStatus.tsx";
import { saveFromViewer, takeMarks, wantedView } from "../specs-run.ts";
import { valueAt } from "../../../core/measure.ts";
import { pyramidOf, walk } from "./envelope.ts";
import "./analyses.css";

const LEFT = 66;
const RIGHT = 18;
const TOP = 22;
const BOTTOM = 28;
const LANE_GAP = 10;
const FONT = "Inter, system-ui, sans-serif";
/** Up to this many families each get their own colour and a legend entry. */
const MAX_LEGEND = 12;
/** Value labels at the cursors and pointer are drawn for at most this many curves. */
const MAX_LABELS = 8;

/** Index of the last point at or before x. */
function indexAt(xs: ArrayLike<number>, x: number): number {
  let lo = 0;
  let hi = xs.length - 1;
  if (x <= xs[0]) return 0;
  if (x >= xs[hi]) return hi;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  return lo;
}

interface Ticks {
  step: number;
  major: number[];
  minor: number[];
}

/** Major ticks on 1/2/5 steps, with minor ticks dividing each step in five (or four for 2). */
function ticks(lo: number, hi: number, count: number): Ticks {
  const span = hi - lo;
  if (!(span > 0)) return { step: 1, major: [lo], minor: [] };
  const raw = span / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const m = [1, 2, 5, 10].find((x) => x * mag >= raw * (1 - 1e-9))!;
  const step = m * mag;
  const sub = step / (m === 2 ? 4 : 5);
  const major: number[] = [];
  const minor: number[] = [];
  const eps = sub * 1e-6;
  for (let k = Math.ceil((lo - eps) / sub); k * sub <= hi + eps; k++) {
    const v = k * sub;
    const onMajor = Math.abs(v / step - Math.round(v / step)) < 1e-6;
    (onMajor ? major : minor).push(onMajor ? Math.round(v / step) * step : v);
  }
  return { step, major, minor };
}

/**
 * Ticks for a logarithmic axis, in log10 coordinates. Zoomed out: one major tick per
 * decade (or every few decades) with minor ticks at 2..9. Zoomed inside a decade: ordinary
 * 1/2/5 ticks on the exponent would be meaningless, so the caller falls back to `inside`.
 */
function logTicks(lo: number, hi: number, count: number): Ticks & { inside: boolean } {
  const decades = hi - lo;
  if (decades < 1.2) return { ...ticks(lo, hi, count), inside: true };
  const every = Math.max(1, Math.ceil(decades / Math.max(1, count)));
  const major: number[] = [];
  const minor: number[] = [];
  for (let k = Math.floor(lo); k <= Math.ceil(hi); k++) {
    if (k >= lo - 1e-9 && k <= hi + 1e-9) (k % every === 0 ? major : minor).push(k);
    if (every === 1) for (let d = 2; d <= 9; d++) {
      const v = k + Math.log10(d);
      if (v >= lo && v <= hi) minor.push(v);
    }
  }
  return { step: every, major, minor, inside: false };
}

const PREFIX: [number, string][] = [[1e12, "T"], [1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"], [1e-15, "f"], [1e-18, "a"]];
/** Units written with SI prefixes; the others (dB, degrees, °C, µm, counts) are plain numbers. */
const SI = new Set(["s", "Hz", "V", "A", "V/√Hz"]);

/**
 * Formats axis labels for one axis: every label uses the same prefix and as many decimals
 * as the tick step needs, so neighbouring labels never round to the same text.
 */
function axisFormat(lo: number, hi: number, step: number, unit: string, allowBase = true): { fmt: (v: number) => string; base: number | null } {
  const ref = Math.max(Math.abs(lo), Math.abs(hi));
  const tailOf = (prefix: string) => (unit === "°" ? "°" : unit || prefix ? ` ${prefix}${unit}` : "");
  const pick = (size: number) => (SI.has(unit) ? PREFIX.find(([s]) => size >= s * 0.9999) ?? PREFIX[PREFIX.length - 1] : ([1, ""] as [number, string]));
  // A range that is tiny next to its values (1.8 V ± 100 nV, a picosecond at one millisecond)
  // would need labels too long to read or to fit: label the change from a base value
  // instead, and let the caller show the base once.
  if (allowBase && step > 0 && ref / step > 2e5) {
    const base = Math.round((lo + hi) / 2 / step) * step;
    const [scale, prefix] = pick(Math.max(Math.abs(lo - base), Math.abs(hi - base)));
    const dec = Math.max(0, Math.min(12, Math.ceil(-Math.log10(step / scale) - 1e-9)));
    return {
      base,
      fmt: (v) => {
        const text = ((v - base) / scale).toFixed(dec);
        return Number(text) === 0 ? "0" : `${Number(text) > 0 ? "+" : ""}${text}${tailOf(prefix)}`;
      },
    };
  }
  const [scale, prefix] = pick(ref);
  const dec = Math.max(0, Math.min(12, Math.ceil(-Math.log10(step / scale) - 1e-9)));
  return { base: null, fmt: (v) => `${(v / scale).toFixed(dec)}${tailOf(prefix)}` };
}

/** Label of a decade tick: 10^k written with its prefix, "1 kHz". */
const decadeLabel = (k: number, unit: string) => fmtValue(10 ** k, unit, 3);

interface Hover {
  x: number;
}

/** Colour of a family among n: a ramp from blue through green to red. */
const familyColor = (k: number, n: number) => `hsl(${Math.round(225 - (225 * k) / Math.max(1, n - 1))} 78% 55%)`;

export function Waveforms() {
  const sim = useApp((s) => s.sim);
  const traces = useApp((s) => s.traces);
  const theme = useApp((s) => s.theme);
  const mine = useApp((s) => s.sim.cellId === s.cellId && s.sim.status === "done");
  const op = useApp((s) => simData(s).op);
  const dir = useApp((s) => s.dir);
  const cellName = useApp((s) => s.project?.cells.find((c) => c.id === s.cellId)?.name ?? "waves");
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [stacked, setStacked] = useState(true);
  const [points, setPoints] = useState(false);
  const [view, setView] = useState<ResultKind | null>(null);
  const [range, setRange] = useState<[number, number] | null>(null);
  const [cursors, setCursors] = useState<{ a: number | null; b: number | null }>({ a: null, b: null });
  const [hover, setHover] = useState<Hover | null>(null);
  const [band, setBand] = useState<[number, number] | null>(null);
  const [details, setDetails] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });

  // Which drawn sources are current sources, so that a sweep of one reads in amperes.
  const currentSources = useApp((s) => (s.project?.cells.find((c) => c.id === s.cellId)?.parts ?? []).filter((p) => p.kind === "isource").map((p) => p.name).join("\n"));
  const sets = useMemo(() => {
    const amps = new Set(currentSources.split("\n"));
    return mine ? resultSets(sim.plots, sim.sweep ?? null, sim.ran ?? null, (source) => (source === "temp" ? "°C" : amps.has(source) ? "A" : "V")) : [];
  }, [mine, sim.plots, sim.sweep, sim.ran, currentSources]);
  const set = sets.find((s) => s.kind === view) ?? sets[0] ?? null;
  const lanes = useMemo(() => (set ? buildLanes(set, traces, stacked) : []), [set, traces, stacked]);
  const curves = useMemo(() => lanes.flatMap((l) => l.curves), [lanes]);
  const xLog = !!set?.x.log;
  const xUnit = set?.x.unit ?? "";

  // The x range of everything that could be shown, so the axis does not jump when signals change.
  const full = useMemo<[number, number]>(() => {
    if (!set) return [0, 1];
    let lo = Infinity;
    let hi = -Infinity;
    for (const f of set.families) {
      if (!f.x.length) continue;
      const a = f.x[0];
      const b = f.x[f.x.length - 1];
      lo = Math.min(lo, a, b);
      hi = Math.max(hi, a, b);
    }
    if (!Number.isFinite(lo)) return [0, 1];
    if (xLog) return [Math.log10(Math.max(lo, 1e-300)), Math.log10(Math.max(hi, 1e-300))];
    return hi > lo ? [lo, hi] : [lo - 0.5, hi + 0.5];
  }, [set, xLog]);
  const [x0, x1] = range ?? full;
  /** Plot coordinate -> real value. */
  const real = (x: number) => (xLog ? 10 ** x : x);
  const xText = (x: number, digits = 6) => fmtValue(real(x), xUnit, digits);

  const families = set?.families.length ?? 1;
  const colour = (c: Curve) => (families > 1 && families <= MAX_LEGEND ? familyColor(c.family, families) : traceColor(c.signal));
  const alpha = families > MAX_LEGEND ? 0.4 : 1;

  // Measurements cover the span between the cursors when both are set, otherwise what is visible.
  const both = cursors.a !== null && cursors.b !== null && cursors.a !== cursors.b;
  const m0 = both ? Math.min(cursors.a!, cursors.b!) : x0;
  const m1 = both ? Math.max(cursors.a!, cursors.b!) : x1;
  const scope = both ? "between A and B" : range ? "visible range" : "whole run";
  const table = useMemo(() => (set && curves.length ? measure(set, lanes, real(m0), real(m1), scope) : null), [set, lanes, curves, m0, m1, scope]);

  // A large result arrives without its signal values: fetch those of the signals shown.
  const wanted = useMemo(() => (set ? shownVariables(set, traces).filter((v) => set.families.some((f) => f.pending?.includes(v))) : []), [set, traces]);
  useEffect(() => {
    if (wanted.length) void actions.loadSignals(wanted);
  }, [wanted]);

  // The view is kept when signal values arrive, and reset when a new result does.
  const resultKey = sim.plots.length ? `${sim.plots.length}|${sim.seconds}|${sim.plots[0].points}` : "";
  useEffect(() => {
    setRange(null);
    setCursors({ a: null, b: null });
  }, [set?.kind, resultKey]);

  // Esc with the keyboard focus in this panel stops a running simulation.
  const runningNow = sim.status === "running";
  useEffect(() => {
    if (!runningNow) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !(e.target instanceof Element) || !e.target.closest(".waves, .wave-empty")) return;
      e.preventDefault();
      e.stopPropagation();
      actions.stopSimulation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [runningNow]);

  // A run opened from the Specs tab: show the analysis it was measured in, cursors on the measured points.
  useEffect(() => {
    const want = wantedView(sim.plots);
    if (want && want !== set?.kind && view !== want && sets.some((s) => s.kind === want)) return setView(want);
    const at = takeMarks(set?.kind, sim.plots)?.map((v) => (xLog ? Math.log10(Math.max(v, 1e-300)) : v));
    if (at?.length) setCursors({ a: at[0], b: at[1] ?? null });
  }, [set?.kind, sim.plots]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [set !== null]);

  // ---------- drawing ----------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !set) return;
    const css = getComputedStyle(document.documentElement);
    const col = (n: string) => css.getPropertyValue(n).trim();
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const c = canvas.getContext("2d")!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const sheet = col("--sheet");
    const ink = col("--ink");
    const dim = col("--ink-dim");
    const grid = col("--grid");
    const frame = col("--line");
    c.fillStyle = sheet;
    c.fillRect(0, 0, w, h);
    const pw = w - LEFT - RIGHT;
    const ph = h - TOP - BOTTOM;
    if (pw < 40 || ph < 30) return;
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
    const laneH = (ph - LANE_GAP * (count - 1)) / count;
    const laneTop = (i: number) => TOP + i * (laneH + LANE_GAP);
    const wantX = Math.max(2, Math.floor(pw / 96));
    const xl = xLog ? logTicks(x0, x1, wantX) : null;
    const xt: Ticks = xl ?? ticks(x0, x1, wantX);
    // Inside one decade of a log axis, label the real values with enough digits to tell them apart.
    const xa = xl ? null : axisFormat(x0, x1, xt.step, xUnit);
    const xfmt = xl ? (xl.inside ? (v: number) => fmtValue(10 ** v, xUnit, 4) : (v: number) => decadeLabel(v, xUnit)) : xa!.fmt;
    c.lineWidth = 1;

    const laneScale: { top: number; yOf: (v: number) => number }[] = [];
    for (let li = 0; li < count; li++) {
      const lane: Lane | undefined = lanes[li];
      const y0 = laneTop(li);
      let lo = Infinity;
      let hi = -Infinity;
      // The range of each curve is worked out once and kept (see envelope.ts).
      for (const s of lane?.curves ?? []) {
        const r = pyramidOf(s.y);
        if (r.min < lo) lo = r.min;
        if (r.max > hi) hi = r.max;
      }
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
      const pad = Math.max((hi - lo) * 0.06, ((hi - lo) / laneH) * 6);
      const unit = lane?.unit ?? "V";
      const ya = yl ? null : axisFormat(lo, hi, yt.step, unit);
      const yfmt = yl ? (yl.inside ? (v: number) => fmtValue(10 ** v, unit, 3) : (v: number) => decadeLabel(v, unit)) : ya!.fmt;
      lo -= pad;
      // Room above the highest point for the lane's name tags, so that they never cover the curve.
      const head = laneH >= 70 ? 20 / laneH : 0;
      hi += Math.max(pad, (head * (hi - lo)) / (1 - head));
      const yOf = (v: number) => y0 + laneH - ((v - lo) / (hi - lo)) * laneH;
      laneScale.push({ top: y0, yOf });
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
        const first = indexAt(s.x, x0);
        const last = Math.min(s.x.length - 1, indexAt(s.x, x1) + 1);
        const visible = last - first + 1;
        const dense = visible > pw * 3;
        const sparse = points || visible < pw / 7;
        const stroke = colour(s);
        c.strokeStyle = stroke;
        c.globalAlpha = alpha;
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

    // Zoom selection.
    if (band) {
      const a = xOf(Math.max(x0, Math.min(band[0], band[1])));
      const b = xOf(Math.min(x1, Math.max(band[0], band[1])));
      c.fillStyle = col("--accent");
      c.globalAlpha = 0.14;
      c.fillRect(a, TOP, b - a, ph);
      c.globalAlpha = 0.9;
      c.strokeStyle = col("--accent");
      vline(a, TOP, TOP + ph);
      vline(b, TOP, TOP + ph);
      c.globalAlpha = 1;
    }

    const valueLabels = (at: number, x: number, flip: boolean) => {
      c.font = `600 10.5px ${FONT}`;
      c.textBaseline = "middle";
      let drawn = 0;
      lanes.forEach((lane, li) => {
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
    for (const [key, t] of [["A", cursors.a], ["B", cursors.b]] as const) {
      if (t === null || t < x0 || t > x1) continue;
      const x = xOf(t);
      c.strokeStyle = ink;
      c.setLineDash(key === "A" ? [] : [5, 3]);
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
  }, [set, lanes, points, x0, x1, cursors, hover, band, theme, size]);

  // ---------- interaction ----------
  const fracAt = (clientX: number) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return (clientX - r.left - LEFT) / (r.width - LEFT - RIGHT);
  };
  const xAt = (clientX: number) => x0 + Math.max(0, Math.min(1, fracAt(clientX))) * (x1 - x0);
  const clampRange = (a: number, b: number): [number, number] | null => {
    const whole = full[1] - full[0];
    const span = Math.max(Math.min(b - a, whole), whole * 1e-9);
    if (span >= whole * 0.9999) return null;
    const lo = Math.max(full[0], Math.min(full[1] - span, a));
    return [lo, lo + span];
  };
  const drag = useRef<{ x: number; t: number; moved: boolean; cursor: "a" | "b" | null } | null>(null);
  /** The cursor whose line is within a few pixels of the pointer. */
  const cursorNear = (clientX: number): "a" | "b" | null => {
    const r = canvasRef.current!.getBoundingClientRect();
    const xOf = (t: number) => r.left + LEFT + ((t - x0) / (x1 - x0)) * (r.width - LEFT - RIGHT);
    let best: "a" | "b" | null = null;
    let dist = 6;
    for (const k of ["a", "b"] as const) {
      const t = cursors[k];
      if (t === null) continue;
      const d = Math.abs(xOf(t) - clientX);
      if (d < dist) {
        dist = d;
        best = k;
      }
    }
    return best;
  };

  useEffect(() => {
    const el = canvasRef.current;
    if (!el || !set) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        // Pan.
        const d = ((e.shiftKey ? e.deltaY || e.deltaX : e.deltaX) / (el.clientWidth - LEFT - RIGHT)) * (x1 - x0);
        if (range) setRange(clampRange(x0 + d, x1 + d));
        return;
      }
      const at = xAt(e.clientX);
      const k = Math.exp(e.deltaY * 0.0015);
      setRange(clampRange(at - (at - x0) * k, at + (x1 - at) * k));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  async function exportPng() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const blob: Blob | null = await new Promise((r) => canvas.toBlob(r, "image/png"));
    if (blob) await (await backend()).saveFile(`${cellName}-${set?.kind ?? "waveforms"}.png`, new Uint8Array(await blob.arrayBuffer()), dir ?? undefined);
  }
  /** One row per simulator point, in real units; with several families, each row names its family. */
  async function exportCsv() {
    if (!set || !curves.length) return;
    const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    const xName = `${slug(set.x.name)}${set.x.unit ? `_${slug(set.x.unit === "°C" ? "degC" : set.x.unit === "µm" ? "um" : set.x.unit)}` : ""}`;
    const many = set.families.length > 1;
    const columns = curves.filter((c) => c.family === curves[0].family);
    const rows = [[...(many ? [slug(set.familyName ?? "family")] : []), xName, ...columns.map((c) => `${slug(c.label)}_${slug(c.unit === "°" ? "deg" : c.unit === "V/√Hz" ? "v_per_rthz" : c.unit)}`)].join(",")];
    for (let f = 0; f < set.families.length; f++) {
      const mineOf = curves.filter((c) => c.family === f);
      if (!mineOf.length) continue;
      const label = set.families[f].label.replace(/,/g, ";");
      for (let i = 0; i < mineOf[0].rx.length; i++) rows.push([...(many ? [label] : []), mineOf[0].rx[i], ...mineOf.map((c) => c.ry[i])].join(","));
    }
    await (await backend()).saveFile(`${cellName}-${set.kind === "tran" ? "waveforms" : set.kind}.csv`, rows.join("\n") + "\n", dir ?? undefined);
  }

  // The ribbon and the File menu export through here.
  const exporters = useRef({ png: exportPng, csv: exportCsv, ready: false });
  exporters.current = { png: exportPng, csv: exportCsv, ready: !!set };
  useEffect(() => {
    const onExport = (e: Event) => {
      if (!exporters.current.ready) return;
      e.preventDefault();
      void exporters.current[(e as CustomEvent<"png" | "csv">).detail]();
    };
    window.addEventListener("latchworks:export-waves", onExport);
    return () => window.removeEventListener("latchworks:export-waves", onExport);
  }, []);

  if (sim.status === "error" && sim.error) {
    return (
      <div className="wave-empty">
        <div className="error-card">
          <h3>{sim.error.title}</h3>
          <p>{sim.error.hint}</p>
          {sim.error.log && (
            <>
              <button className="link" onClick={() => setDetails(!details)}>{details ? "Hide details" : "Details"}</button>
              {details && <pre className="log">{sim.error.log}</pre>}
            </>
          )}
        </div>
      </div>
    );
  }
  if (sim.status === "running" && !set) {
    return (
      <div className="wave-empty" tabIndex={-1} ref={(el) => el?.focus({ preventScroll: true })}>
        <RunStatus />
      </div>
    );
  }
  if (!set) {
    return (
      <div className="wave-empty">
        {op ? (
          <p className="muted">Operating point calculated. The voltages are written on the nets in the drawing.</p>
        ) : (
          <p className="muted">No results yet. Press <b>Simulate</b> to see how your circuit behaves over time.</p>
        )}
      </div>
    );
  }

  const dx = cursors.a !== null && cursors.b !== null ? real(cursors.b) - real(cursors.a) : null;
  const rows = curves.slice(0, 12);
  const valueOf = (c: Curve, at: number | null) => {
    if (at === null || c.x.length === 0 || at < c.x[0] || at > c.x[c.x.length - 1]) return null;
    const v = valueAt(c.x, c.y, at);
    return lanes.find((l) => l.curves.includes(c))?.log ? 10 ** v : v;
  };
  const rowName = (c: Curve) => (families > 1 && c.familyLabel ? `${c.label} · ${c.familyLabel}` : c.label);
  const addable = addableVariables(set, traces);
  const removable = set.kind !== "noise";
  const running = sim.status === "running";
  return (
    <div className="waves" tabIndex={-1}>
      <div className="wave-side">
        {sets.length > 1 && (
          <div className="wave-views" role="tablist" aria-label="Analysis">
            {sets.map((s) => (
              <button key={s.kind} role="tab" aria-selected={s === set} className={s === set ? "on" : ""} onClick={() => setView(s.kind)}>{RESULT_LABEL[s.kind]}</button>
            ))}
          </div>
        )}
        <div className="wave-tools">
          {set.kind !== "ac" && (
            <div className="seg" role="group" aria-label="Layout">
              <button className={stacked ? "on" : ""} onClick={() => setStacked(true)} title="One lane per signal">Stacked</button>
              <button className={!stacked ? "on" : ""} onClick={() => setStacked(false)} title="All signals on one axis">Overlay</button>
            </div>
          )}
          <button className="ghost" onClick={() => setRange(null)} title="Show the whole simulation (double-click the plot)">Fit</button>
          <button className={`ghost${points ? " on" : ""}`} onClick={() => setPoints(!points)} title="Mark every point the simulator calculated" aria-pressed={points}>Points</button>
        </div>
        {sets.length === 1 && set.kind !== "tran" && <p className="muted small"><b>{RESULT_LABEL[set.kind]}</b> against {/^[A-Z][a-z]+$/.test(set.x.name) ? set.x.name.toLowerCase() : set.x.name === "Monte Carlo run" ? "the run number" : set.x.name}</p>}
        <div className="trace-scroll">
          <table className="trace-table">
            <thead>
              <tr><th>Signal</th><th>A</th><th>B</th><th>B − A</th><th /></tr>
            </thead>
            <tbody>
              {rows.map((c) => {
                const a = valueOf(c, cursors.a);
                const b = valueOf(c, cursors.b);
                const first = !rows.some((o) => o !== c && o.signal === c.signal && rows.indexOf(o) < rows.indexOf(c));
                return (
                  <tr key={c.key}>
                    <td><span className="chip" style={{ background: colour(c) }} />{rowName(c)}</td>
                    <td>{fmtValue(a, c.unit, 5)}</td>
                    <td>{fmtValue(b, c.unit, 5)}</td>
                    <td>{a !== null && b !== null ? fmtValue(b - a, c.unit, 5) : "–"}</td>
                    <td>{removable && first && <button className="x" title="Remove from plot" onClick={() => actions.toggleTrace(traces[c.signal])}>×</button>}</td>
                  </tr>
                );
              })}
              <tr className="time-row">
                <td>{set.x.name}</td>
                <td>{cursors.a !== null ? xText(cursors.a) : "click"}</td>
                <td>{cursors.b !== null ? xText(cursors.b) : "Shift + click"}</td>
                <td>{dx !== null ? fmtValue(dx, xUnit, 6) : "–"}</td>
                <td />
              </tr>
            </tbody>
          </table>
        </div>
        {curves.length > rows.length && <p className="muted small">Showing {rows.length} of {curves.length} curves in this table.</p>}
        {set.kind === "tran" && dx !== null && dx !== 0 && <div className="cursor-read"><span>1/Δt</span>{fmtValue(1 / Math.abs(dx), "Hz", 6)}</div>}
        {set.kind !== "tran" && xLog && cursors.a !== null && cursors.b !== null && cursors.a !== cursors.b && <div className="cursor-read"><span>B/A</span>{`${Number((10 ** (cursors.b - cursors.a)).toPrecision(5))} × (${Number((cursors.b - cursors.a).toFixed(3))} decades)`}</div>}
        {curves.length === 0 && <p className="muted small">Double-click a wire in the drawing to plot it, or pick a signal below.</p>}
        {addable.length > 0 && (
          <select className="add-signal" value="" onChange={(e) => e.target.value && actions.toggleTrace(e.target.value)} aria-label="Add signal">
            <option value="">+ Add signal…</option>
            {addable.map((v) => <option key={v.trace} value={v.trace}>{v.label}</option>)}
          </select>
        )}
        {families > 1 && (
          <div className="wave-legend">
            <b>{set.familyName ?? "Runs"}</b>
            {families <= MAX_LEGEND ? set.families.map((f, k) => <span key={k}><i style={{ background: familyColor(k, families) }} />{f.label}</span>) : <span>{families} curves per signal, drawn in the signal's colour</span>}
          </div>
        )}
        {table && (
          <>
            <div className="meas-head">
              <b>Measurements</b>
              <span>{table.scope}</span>
            </div>
            <div className="trace-scroll">
              <table className="trace-table meas">
                <thead>
                  <tr><th />{table.columns.map((col) => <th key={col.curve.key} style={{ color: colour(col.curve) }}>{col.label}</th>)}</tr>
                </thead>
                <tbody>
                  {table.rows.map((r) => (
                    <tr key={r.name} title={`${r.tip ? `${r.tip}\n` : ""}Click a figure to save it as a measurement`}><td>{r.name}</td>{r.cells.map((cell, i) => <td key={i} className="savable" onClick={() => saveFromViewer({ kind: set.kind, row: r.name, variable: shownVariables(set, traces)[table.columns[i].curve.signal], ...(both ? { from: real(m0), to: real(m1) } : {}) })}>{cell}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
            {table.extra.length > 0 && (
              <table className="trace-table meas">
                <tbody>
                  {table.extra.map((x) => (
                    <tr key={x.name} title={x.tip}><td>{x.name}</td><td className="savable" onClick={() => saveFromViewer({ kind: set.kind, row: x.name })}>{x.value}</td></tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
        <div className="wave-tools">
          <button className="ghost" onClick={exportPng}>Export PNG</button>
          <button className="ghost" onClick={exportCsv}>Export CSV</button>
        </div>
        <p className="muted small">Drag to zoom · wheel zooms · Shift + wheel pans · drag a cursor to move it</p>
        {running && <RunStatus compact />}
        {wanted.length > 0 && <p className="muted small">Reading {wanted.length === 1 ? "the signal" : `${wanted.length} signals`}…</p>}
        {sim.partial && !running && <p className="stale">{sets.length && sim.sweep ? "Stopped early: only the runs that had finished are shown." : "Stopped early: the results end where the simulation was stopped."}</p>}
        {sim.stale && !running && <p className="stale">The drawing changed. Simulate again to update.</p>}
      </div>
      <canvas
        ref={canvasRef}
        className="wave-canvas"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          drag.current = { x: e.clientX, t: xAt(e.clientX), moved: false, cursor: e.shiftKey ? null : cursorNear(e.clientX) };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const f = fracAt(e.clientX);
          const d = drag.current;
          e.currentTarget.style.cursor = d?.cursor || (!d && cursorNear(e.clientX)) ? "ew-resize" : "crosshair";
          setHover(f < 0 || f > 1 ? null : { x: xAt(e.clientX) });
          if (!d) return;
          if (Math.abs(e.clientX - d.x) > 3) d.moved = true;
          if (!d.moved) return;
          const t = xAt(e.clientX);
          if (d.cursor) setCursors((c) => ({ ...c, [d.cursor!]: t }));
          else setBand([d.t, t]);
        }}
        onPointerUp={(e) => {
          const d = drag.current;
          drag.current = null;
          setBand(null);
          if (!d) return;
          const t = xAt(e.clientX);
          if (!d.moved) setCursors((c) => (e.shiftKey ? { ...c, b: t } : { ...c, a: t }));
          else if (!d.cursor && t !== d.t) setRange(clampRange(Math.min(d.t, t), Math.max(d.t, t)));
        }}
        onPointerLeave={() => setHover(null)}
        onDoubleClick={() => setRange(null)}
      />
    </div>
  );
}

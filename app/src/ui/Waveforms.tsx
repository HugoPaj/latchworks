// Result viewer for every analysis: transient, DC sweep, AC (gain and phase), noise and
// swept operating points. Overlay or stacked lanes, linear or logarithmic axes, families
// of curves for sweeps and Monte Carlo, two cursors, zoom and pan, PNG and CSV export.

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { backend } from "../bridge.ts";
import { RESULT_LABEL, resultSets, traceVariable, variableLabel, type ResultKind, type ResultSet } from "../model/results.ts";
import { clearHighlight, highlightDevice, highlightNet, onProbeSignal, parseTraceTarget } from "../model/crossprobe.ts";
import { actions, simData, useApp } from "../store.ts";
import { traceColor } from "./colors.ts";
import { addableVariables, buildEyeLanes, buildFftView, buildLanes, buildXyLanes, fmtValue, measure, measureFft, requiredVariables, shownVariables, type Curve, type Lane } from "./waveview.ts";
import { RunStatus } from "./RunStatus.tsx";
import { Dropdown } from "./Dropdown.tsx";
import { Icon } from "./Icon.tsx";
import { saveFromViewer, takeMarks, wantedView } from "../specs-run.ts";
import { stats, valueAt } from "../../../core/measure.ts";
import { gammaToZ, returnLossDb, smithReactanceCircle, smithResistanceCircle, vswr } from "../../../core/rf.ts";
import { evalWaveExpr, type WindowKind } from "../../../core/wavemath.ts";
import { pyramidOf, walk } from "./envelope.ts";
import { eng, parseEng } from "./format.ts";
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

type PlotMode = "default" | "fft" | "eye" | "xy" | "smith";

/** Renders an interactive Smith chart for complex S-parameters on the given Canvas2D context. */
function drawSmithChart(
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  set: ResultSet,
  vars: string[],
  colors: { sheet: string; ink: string; dim: string; grid: string; frame: string; accent: string },
  pointer: { x: number; y: number } | null,
) {
  c.fillStyle = colors.sheet;
  c.fillRect(0, 0, w, h);
  const cx = w / 2;
  const cy = h / 2;
  const R = Math.max(40, Math.min(w, h) / 2 - 34);
  const toX = (re: number) => cx + re * R;
  const toY = (im: number) => cy - im * R;

  // Clip grid lines inside the unit circle |Gamma| <= 1.
  c.save();
  c.beginPath();
  c.arc(cx, cy, R, 0, Math.PI * 2);
  c.clip();

  c.strokeStyle = colors.grid;
  c.lineWidth = 1;
  // Real axis
  c.beginPath();
  c.moveTo(cx - R, cy);
  c.lineTo(cx + R, cy);
  c.stroke();

  // Constant resistance circles
  for (const r of [0.2, 0.5, 1, 2, 5]) {
    const circ = smithResistanceCircle(r);
    c.beginPath();
    c.arc(toX(circ.cx), toY(circ.cy), circ.radius * R, 0, Math.PI * 2);
    c.stroke();
  }
  // Constant reactance circles
  for (const x of [0.2, 0.5, 1, 2, 5]) {
    for (const sgn of [1, -1]) {
      const circ = smithReactanceCircle(sgn * x);
      c.beginPath();
      c.arc(toX(circ.cx), toY(circ.cy), circ.radius * R, 0, Math.PI * 2);
      c.stroke();
    }
  }
  c.restore();

  // Unit circle border and reference labels
  c.strokeStyle = colors.frame;
  c.lineWidth = 1.4;
  c.beginPath();
  c.arc(cx, cy, R, 0, Math.PI * 2);
  c.stroke();

  c.fillStyle = colors.dim;
  c.font = `10px ${FONT}`;
  c.textAlign = "center";
  c.textBaseline = "top";
  for (const r of [0.5, 1, 2]) {
    const g = (r - 1) / (r + 1);
    c.fillText(`${r}`, toX(g), cy + 4);
  }
  c.textAlign = "right";
  c.textBaseline = "middle";
  c.fillText("0 Ω", cx - R - 6, cy);
  c.textAlign = "left";
  c.fillText("∞", cx + R + 6, cy);
  c.textAlign = "center";
  c.textBaseline = "bottom";
  c.fillText("+j50 Ω", cx, cy - R - 4);
  c.textBaseline = "top";
  c.fillText("−j50 Ω", cx, cy + R + 4);

  // Plot every shown complex S-parameter trajectory
  const fam = set.families[0];
  let bestHit: { dist: number; label: string; color: string; freq: number; re: number; im: number; px: number; py: number } | null = null;
  if (fam) {
    vars.forEach((name, idx) => {
      const col = fam.columns.get(name);
      if (!col?.im || name === "nf" || name === "nfmin") return;
      const stroke = traceColor(idx);
      c.strokeStyle = stroke;
      c.lineWidth = 1.8;
      c.beginPath();
      for (let i = 0; i < col.re.length; i++) {
        const px = toX(col.re[i]);
        const py = toY(col.im[i]);
        if (i === 0) c.moveTo(px, py);
        else c.lineTo(px, py);
        if (pointer) {
          const dist = Math.hypot(px - pointer.x, py - pointer.y);
          if (dist < 18 && (!bestHit || dist < bestHit.dist)) {
            bestHit = { dist, label: variableLabel(name), color: stroke, freq: fam.x[i], re: col.re[i], im: col.im[i], px, py };
          }
        }
      }
      c.stroke();
      // Mark start (circle) and stop (square) frequency
      if (col.re.length > 0) {
        c.fillStyle = stroke;
        c.beginPath();
        c.arc(toX(col.re[0]), toY(col.im[0]), 3.5, 0, Math.PI * 2);
        c.fill();
        const last = col.re.length - 1;
        c.fillRect(toX(col.re[last]) - 3, toY(col.im[last]) - 3, 6, 6);
      }
    });
  }

  // Legend top-left
  c.font = `600 10.5px ${FONT}`;
  c.textAlign = "left";
  c.textBaseline = "top";
  let ly = 10;
  vars.forEach((name, idx) => {
    if (!fam?.columns.get(name)?.im || name === "nf" || name === "nfmin") return;
    c.fillStyle = traceColor(idx);
    c.fillText(`● ${variableLabel(name)}`, 12, ly);
    ly += 15;
  });

  // Hover impedance & return-loss readout box
  if (bestHit) {
    const hit = bestHit as { label: string; color: string; freq: number; re: number; im: number; px: number; py: number };
    c.beginPath();
    c.arc(hit.px, hit.py, 5, 0, Math.PI * 2);
    c.fillStyle = colors.sheet;
    c.fill();
    c.strokeStyle = hit.color;
    c.lineWidth = 2;
    c.stroke();

    const z = gammaToZ(hit.re, hit.im, 50);
    const magDb = 20 * Math.log10(Math.max(Math.hypot(hit.re, hit.im), 1e-300));
    const ang = (Math.atan2(hit.im, hit.re) * 180) / Math.PI;
    const rl = returnLossDb(hit.re, hit.im);
    const swr = vswr(hit.re, hit.im);
    const lines = [
      `${hit.label} @ ${fmtValue(hit.freq, "Hz", 4)}`,
      `|S| = ${magDb.toFixed(2)} dB ∠ ${ang.toFixed(1)}°`,
      `Z = ${z.re.toFixed(1)} ${z.im >= 0 ? "+" : "−"} j${Math.abs(z.im).toFixed(1)} Ω`,
      `RL = ${rl.toFixed(2)} dB · VSWR = ${Number.isFinite(swr) ? swr.toFixed(2) : "∞"}`,
    ];
    c.font = `600 10.5px ${FONT}`;
    const boxW = Math.max(...lines.map((l) => c.measureText(l).width)) + 16;
    const boxH = lines.length * 14 + 10;
    const bx = w - boxW - 12;
    const by = 10;
    c.fillStyle = colors.sheet;
    c.strokeStyle = colors.frame;
    c.lineWidth = 1;
    c.beginPath();
    c.roundRect(bx, by, boxW, boxH, 6);
    c.fill();
    c.stroke();
    c.fillStyle = colors.ink;
    c.textAlign = "left";
    c.textBaseline = "top";
    lines.forEach((l, k) => c.fillText(l, bx + 8, by + 6 + k * 14));
  }
}

/** A small choice in the app's own menu: the current value on a button, the options beneath. */
function Choice<T extends string | number>(props: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <Dropdown className="ghost wave-choice" title={props.label} button={<>{props.options.find((o) => o.value === props.value)?.label ?? ""}<Icon name="down" size={12} /></>}>
      {(close) => props.options.map((o) => (
        <button key={String(o.value)} role="menuitemradio" aria-checked={o.value === props.value} className={o.value === props.value ? "on" : ""} onClick={() => (close(), props.onChange(o.value))}>{o.label}</button>
      ))}
    </Dropdown>
  );
}
const addButton = <><Icon name="plus" size={12} />Add<Icon name="down" size={12} /></>;

/** Measurements shown before any are added. Analyses not listed here show all of theirs. */
const DEFAULT_MEAS: Partial<Record<ResultKind, string[]>> = { tran: ["Pk-Pk", "Period", "Rise", "Fall"] };
/** The measurements chosen per view, kept while the app is open. */
let savedMeas: Record<string, string[] | "all"> = {};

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
  const [meas, setMeasState] = useState(savedMeas);
  const [plotMode, setPlotMode] = useState<PlotMode>("default");
  const [fftWin, setFftWin] = useState<WindowKind>("hann");
  const [eyePeriod, setEyePeriod] = useState("10n");
  const [eyeUi, setEyeUi] = useState(2);
  const [xyVar, setXyVar] = useState("");
  const [calcExpr, setCalcExpr] = useState("");
  const [calcErr, setCalcErr] = useState<string | null>(null);
  const [calcOpen, setCalcOpen] = useState(false);
  const [smithPtr, setSmithPtr] = useState<{ x: number; y: number } | null>(null);
  const [range, setRange] = useState<[number, number] | null>(null);
  const [cursors, setCursors] = useState<{ a: number | null; b: number | null }>({ a: null, b: null });
  const [hover, setHover] = useState<Hover | null>(null);
  const [band, setBand] = useState<[number, number] | null>(null);
  const [details, setDetails] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const pinnedTraceRef = useRef<string | null>(null);

  // Which drawn sources are current sources, so that a sweep of one reads in amperes.
  const currentSources = useApp((s) => (s.project?.cells.find((c) => c.id === s.cellId)?.parts ?? []).filter((p) => p.kind === "isource").map((p) => p.name).join("\n"));
  const sets = useMemo(() => {
    const amps = new Set(currentSources.split("\n"));
    return mine ? resultSets(sim.plots, sim.sweep ?? null, sim.ran ?? null, (source) => (source === "temp" ? "°C" : amps.has(source) ? "A" : "V")) : [];
  }, [mine, sim.plots, sim.sweep, sim.ran, currentSources]);
  const set = sets.find((s) => s.kind === view) ?? sets[0] ?? null;

  // Clamp plotMode to modes valid for the current analysis kind.
  const mode: PlotMode = useMemo(() => {
    if (!set) return "default";
    if (set.kind === "tran" && (plotMode === "fft" || plotMode === "eye" || plotMode === "xy")) return plotMode;
    if ((set.kind === "dc" || set.kind === "op") && plotMode === "xy") return "xy";
    if (set.kind === "sp" && plotMode === "smith") return "smith";
    return "default";
  }, [set?.kind, plotMode]);

  const baseLanes = useMemo(() => (set ? buildLanes(set, traces, stacked) : []), [set, traces, stacked]);
  const shown = useMemo(() => (set ? shownVariables(set, traces) : []), [set, traces]);

  // Auto-pick default XY x-axis variable and Eye period when entering those modes.
  const effectiveXyVar = xyVar && set?.variables.includes(xyVar) ? xyVar : shown[0] ?? set?.variables[0] ?? "";
  const parsedEyePeriod = useMemo(() => {
    const p = parseEng(eyePeriod);
    if (p && p > 0) return p;
    const first = baseLanes[0]?.curves[0];
    const detected = first ? stats(first.rx, first.ry)?.period : null;
    return detected ?? 10e-9;
  }, [eyePeriod, baseLanes]);

  const fftData = useMemo(() => {
    if (!set || mode !== "fft") return null;
    const f0 = set.families[0]?.x;
    const from = f0?.length ? f0[0] : -Infinity;
    const to = f0?.length ? f0[f0.length - 1] : Infinity;
    return buildFftView(baseLanes, from, to, fftWin);
  }, [set, mode, baseLanes, fftWin]);

  const xyData = useMemo(() => {
    if (!set || mode !== "xy" || !effectiveXyVar) return null;
    return buildXyLanes(set, traces, effectiveXyVar);
  }, [set, mode, traces, effectiveXyVar]);

  const eyeLanes = useMemo(() => {
    if (!set || mode !== "eye") return null;
    const f0 = set.families[0]?.x;
    const from = f0?.length ? f0[0] : 0;
    const to = f0?.length ? f0[f0.length - 1] : 0;
    return buildEyeLanes(baseLanes, parsedEyePeriod, eyeUi, from, to);
  }, [set, mode, baseLanes, parsedEyePeriod, eyeUi]);

  const lanes = mode === "fft" ? fftData?.lanes ?? [] : mode === "eye" ? eyeLanes ?? [] : mode === "xy" ? xyData?.lanes ?? [] : baseLanes;
  const curves = useMemo(() => lanes.flatMap((l) => l.curves), [lanes]);
  const xLog = mode === "fft" ? true : mode === "eye" || mode === "xy" ? false : !!set?.x.log;
  const xUnit = mode === "fft" ? "Hz" : mode === "eye" ? "s" : mode === "xy" ? xyData?.xUnit ?? "" : set?.x.unit ?? "";
  const xAxisName = mode === "fft" ? "Frequency" : mode === "eye" ? "Time (UI)" : mode === "xy" ? xyData?.xName ?? "X" : set?.x.name ?? "";

  // The x range of everything that could be shown, so the axis does not jump when signals change.
  const full = useMemo<[number, number]>(() => {
    if (!set) return [0, 1];
    if (mode === "fft" || mode === "eye" || mode === "xy") {
      let lo = Infinity;
      let hi = -Infinity;
      for (const c of curves) {
        for (let i = 0; i < c.x.length; i++) {
          if (c.x[i] < lo) lo = c.x[i];
          if (c.x[i] > hi) hi = c.x[i];
        }
      }
      if (!Number.isFinite(lo)) return [0, 1];
      return hi > lo ? [lo, hi] : [lo - 0.5, hi + 0.5];
    }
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
  }, [set, mode, curves, xLog]);
  const [x0, x1] = range ?? full;
  /** Plot coordinate -> real value. */
  const real = (x: number) => (xLog ? 10 ** x : x);
  const xText = (x: number, digits = 6) => fmtValue(real(x), xUnit, digits);

  const families = mode === "eye" ? 1 : set?.families.length ?? 1;
  const colour = (c: Curve) => (families > 1 && families <= MAX_LEGEND ? familyColor(c.family, families) : traceColor(c.signal));
  const alpha = mode === "eye" ? 0.45 : families > MAX_LEGEND ? 0.4 : 1;

  // Measurements cover the span between the cursors when both are set, otherwise what is visible.
  const both = cursors.a !== null && cursors.b !== null && cursors.a !== cursors.b;
  const m0 = both ? Math.min(cursors.a!, cursors.b!) : x0;
  const m1 = both ? Math.max(cursors.a!, cursors.b!) : x1;
  const scope = both ? "between cursors" : range ? "visible range" : "whole run";
  const table = useMemo(() => {
    if (!set || !curves.length) return null;
    if (mode === "fft") return fftData ? measureFft(fftData.results, scope) : null;
    if (mode === "eye" || mode === "xy") return null;
    return measure(set, lanes, real(m0), real(m1), scope);
  }, [set, mode, fftData, lanes, curves, m0, m1, scope]);

  // A large result arrives without its signal values: fetch those of the signals shown (and calculator deps).
  const wanted = useMemo(() => {
    if (!set) return [];
    const req = requiredVariables(set, traces);
    if (mode === "xy" && effectiveXyVar && !req.includes(effectiveXyVar)) req.push(effectiveXyVar);
    return req.filter((v) => set.families.some((f) => f.pending?.includes(v)));
  }, [set, traces, mode, effectiveXyVar]);
  useEffect(() => {
    if (wanted.length) void actions.loadSignals(wanted);
  }, [wanted]);

  // The view is kept when signal values arrive, and reset when a new result does.
  const resultKey = sim.plots.length ? `${sim.plots.length}|${sim.seconds}|${sim.plots[0].points}` : "";
  useEffect(() => {
    setRange(null);
    setCursors({ a: null, b: null });
  }, [set?.kind, mode, resultKey]);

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

  // Virtuoso XL cross-probe: when Schematic or Layout probes a signal, enable that trace in Waveforms.
  useEffect(() => {
    return onProbeSignal((rawSignal) => {
      const target = rawSignal.trim();
      if (!target) return;
      const low = target.toLowerCase();
      const bareNet = /^v\(([^)]+)\)$/i.exec(target)?.[1]?.trim();
      const vars = set?.variables ?? sim.plots.flatMap((p) => p.vars.map((v) => v.name));
      const matched =
        vars.find((v) => v.toLowerCase() === low) ??
        (bareNet ? vars.find((v) => v.toLowerCase() === `v(${bareNet.toLowerCase()})`) : undefined) ??
        vars.find((v) => v.toLowerCase() === `v(${low})`);
      const toStore = matched
        ? (/^v\(([^)]+)\)$/i.exec(matched)?.[1] ?? matched)
        : (bareNet ?? target);
      if (!toStore || toStore === "0") return;
      const cur = useApp.getState().traces;
      const targetVar = traceVariable(toStore).toLowerCase();
      const exists = cur.some((t) => t.toLowerCase() === toStore.toLowerCase() || traceVariable(t).toLowerCase() === targetVar);
      useApp.setState({
        ...(exists ? {} : { traces: [...cur, toStore] }),
        bottomTab: "waves",
        bottomOpen: true,
      });
    });
  }, [set, sim.plots]);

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
    if (mode === "smith") {
      drawSmithChart(c, w, h, set, shown, { sheet, ink, dim, grid, frame, accent: col("--accent") }, smithPtr);
      return;
    }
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
        const first = mode === "xy" ? 0 : indexAt(s.x, x0);
        const last = mode === "xy" ? s.x.length - 1 : Math.min(s.x.length - 1, indexAt(s.x, x1) + 1);
        const visible = last - first + 1;
        const dense = mode !== "xy" && visible > pw * 3;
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
  }, [set, mode, shown, smithPtr, lanes, points, x0, x1, cursors, hover, band, theme, size]);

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
  const grouped = families > 1 && rows.every((c) => !!c.familyLabel);
  // Measurement columns of a sweep: the signal is named once above its runs.
  const colSignal = (col: { label: string; curve: Curve }) => (col.curve.familyLabel && col.label.endsWith(` · ${col.curve.familyLabel}`) ? col.label.slice(0, -col.curve.familyLabel.length - 3) : col.label);
  const colGroups = (cols: { label: string; curve: Curve }[]) => cols.reduce<{ name: string; n: number }[]>((g, col) => (g.length && g[g.length - 1].name === colSignal(col) ? (g[g.length - 1].n++, g) : [...g, { name: colSignal(col), n: 1 }]), []);
  const addable = addableVariables(set, traces);
  const removable = set.kind !== "noise" && set.kind !== "stb";
  const running = sim.status === "running";
  const canOverlay = set.kind !== "ac" && set.kind !== "stb" && set.kind !== "sp" && mode === "default";
  const modeButtons: [PlotMode, string][] =
    set.kind === "tran"
      ? [["default", "Time"], ["fft", "FFT"], ["eye", "Eye"], ["xy", "XY"]]
      : set.kind === "dc" || set.kind === "op"
        ? [["default", "Sweep"], ["xy", "XY"]]
        : set.kind === "sp"
          ? [["default", "Bode"], ["smith", "Smith"]]
          : [];

  const submitCalc = () => {
    const raw = calcExpr.trim();
    if (!raw) return;
    const expr = raw.startsWith("=") ? raw.slice(1).trim() : raw;
    const fam = set.families[0];
    if (fam) {
      try {
        evalWaveExpr(
          expr,
          fam.x,
          (vn) => {
            const c = fam.columns.get(vn);
            return c ? { re: c.re, ...(c.im ? { im: c.im } : {}) } : null;
          },
          set.x.unit,
        );
      } catch (e) {
        setCalcErr((e as Error).message);
        return;
      }
    }
    setCalcErr(null);
    actions.toggleTrace(`=${expr}`);
    setCalcExpr("");
  };

  // Cursor columns appear as cursors are placed, so an untouched plot is just a list of names.
  const hasB = cursors.b !== null;
  const showA = cursors.a !== null || hasB;
  const nameSpan = 1 + (showA ? 1 : 0) + (hasB ? 2 : 0);
  // Measurements: a short list to start with, the rest on request.
  const measKey = mode === "default" ? set.kind : `${set.kind}:${mode}`;
  const measDefault = mode === "default" ? DEFAULT_MEAS[set.kind] : undefined;
  const measChosen = meas[measKey] ?? measDefault ?? "all";
  const visRows = !table ? [] : measChosen === "all" ? table.rows : table.rows.filter((r) => measChosen.includes(r.name));
  const hiddenRows = table ? table.rows.filter((r) => !visRows.includes(r)) : [];
  const chooseMeas = (v: string) => {
    if (!v) return;
    const { [measKey]: _, ...others } = savedMeas;
    savedMeas = v === "-" ? others : { ...savedMeas, [measKey]: v === "*" ? "all" : [...(measChosen === "all" ? [] : measChosen), v] };
    setMeasState(savedMeas);
  };

  return (
    <div className="waves" tabIndex={-1}>
      <div className="wave-side">
        {running && <RunStatus compact />}
        {sim.partial && !running && <p className="stale">{sets.length && sim.sweep ? "Stopped early: only the runs that had finished are shown." : "Stopped early: the results end where the simulation was stopped."}</p>}
        {sim.stale && !running && <p className="stale">The drawing changed. Simulate again to update.</p>}
        {mode !== "smith" && (
          <div className="wave-head">
            <b>Signals</b>
            {set.kind !== "tran" && <span>against {/^[A-Z][a-z]+$/.test(xAxisName) ? xAxisName.toLowerCase() : xAxisName === "Monte Carlo run" ? "the run number" : xAxisName}</span>}
            <span className="wave-grow" />
            {wanted.length > 0 && <span>Reading {wanted.length === 1 ? "the signal" : `${wanted.length} signals`}…</span>}
            {addable.length > 0 && (
              <Dropdown className="ghost wave-choice add-signal" title="Add a signal to the plot" align="right" button={addButton}>
                {(close) => addable.map((v) => <button key={v.trace} role="menuitem" onClick={() => (close(), actions.toggleTrace(v.trace))}>{v.label}</button>)}
              </Dropdown>
            )}
            {set.kind !== "noise" && set.kind !== "stb" && (
              <button className={`ghost wave-fx${calcOpen ? " on" : ""}`} aria-pressed={calcOpen} title="Plot a calculated signal, such as outp - outn" onClick={() => setCalcOpen(!calcOpen)}>fx</button>
            )}
          </div>
        )}
        {mode !== "smith" && rows.length > 0 && (
          <div className="trace-scroll">
            <table className="trace-table">
              <thead>
                <tr>
                  <th>{grouped ? `Signal / ${set.familyName ?? "run"}` : "Signal"}</th>
                  {showA && <th><span className="cur" title="Cursor 1: click the plot">1</span></th>}
                  {hasB && <th><span className="cur two" title="Cursor 2: Shift + click the plot">2</span></th>}
                  {hasB && <th title="Cursor 2 minus cursor 1">Δ <small>2 − 1</small></th>}
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => {
                  const a = valueOf(c, cursors.a);
                  const b = valueOf(c, cursors.b);
                  const first = !rows.some((o) => o !== c && o.signal === c.signal && rows.indexOf(o) < rows.indexOf(c));
                  const traceVar = shown[c.signal] ?? traces[c.signal] ?? c.label;
                  const probeRow = (pin: boolean) => {
                    const target = parseTraceTarget(traceVar);
                    if (pin) pinnedTraceRef.current = traceVar;
                    if (target.device) highlightDevice(target.device);
                    else if (target.net) highlightNet(target.net);
                  };
                  const probe = {
                    title: "Hover or click to highlight this net/device on Schematic and Layout",
                    onMouseEnter: () => probeRow(false),
                    onMouseLeave: () => {
                      if (!pinnedTraceRef.current) clearHighlight();
                    },
                    onClick: () => probeRow(true),
                  };
                  const remove = removable && first && traces[c.signal] && <button className="x" title="Remove from plot" onClick={(e) => { e.stopPropagation(); actions.toggleTrace(traces[c.signal]); }}>×</button>;
                  // A swept signal is named once, with one line per run beneath it.
                  return (
                    <Fragment key={c.key}>
                      {grouped && first && <tr className="sig-row" {...probe}><td colSpan={nameSpan}>{c.label}</td><td>{remove}</td></tr>}
                      <tr className={grouped ? "run-row" : ""} {...probe}>
                        <td><span className="chip" style={{ background: colour(c) }} />{grouped ? c.familyLabel : c.label}</td>
                        {showA && <td>{fmtValue(a, c.unit, 5)}</td>}
                        {hasB && <td>{fmtValue(b, c.unit, 5)}</td>}
                        {hasB && <td>{a !== null && b !== null ? fmtValue(b - a, c.unit, 5) : "–"}</td>}
                        <td>{!grouped && remove}</td>
                      </tr>
                    </Fragment>
                  );
                })}
                {showA && (
                  <tr className="time-row">
                    <td>{xAxisName}</td>
                    <td>{cursors.a !== null ? xText(cursors.a, 5) : "–"}</td>
                    {hasB && <td>{xText(cursors.b!, 5)}</td>}
                    {hasB && <td>{dx !== null ? fmtValue(dx, xUnit, 5) : "–"}</td>}
                    <td />
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
        {mode !== "smith" && curves.length > rows.length && <p className="muted small">Showing {rows.length} of {curves.length} curves in this table.</p>}
        {mode === "default" && set.kind === "tran" && dx !== null && dx !== 0 && <div className="cursor-read"><span>1/Δt</span>{fmtValue(1 / Math.abs(dx), "Hz", 6)}</div>}
        {mode !== "smith" && xLog && cursors.a !== null && cursors.b !== null && cursors.a !== cursors.b && <div className="cursor-read"><span>2 ÷ 1</span>{`${Number((10 ** (cursors.b - cursors.a)).toPrecision(5))} × (${Number((cursors.b - cursors.a).toFixed(3))} decades)`}</div>}
        {mode !== "smith" && curves.length === 0 && <p className="wave-none">Nothing plotted yet. Double-click a wire in the drawing{addable.length > 0 ? ", or add a signal above" : ""}.</p>}
        {mode !== "smith" && curves.length > 0 && !hasB && <p className="wave-tip">{showA ? "Shift + click the plot for a second cursor and the difference." : "Click the plot to read values at a cursor."}</p>}
        {families > 1 && curves.length > 0 && (!grouped || families > MAX_LEGEND || curves.length > rows.length) && (
          <div className="wave-legend">
            <b>{set.familyName ?? "Runs"}</b>
            {families <= MAX_LEGEND ? set.families.map((f, k) => <span key={k}><i style={{ background: familyColor(k, families) }} />{f.label}</span>) : <span>{families} curves per signal, drawn in the signal's colour</span>}
          </div>
        )}
        {set.kind !== "noise" && set.kind !== "stb" && (calcOpen || calcExpr.trim() !== "" || calcErr) && (
          <>
            <label className="wave-calc" title={"Plot a calculated signal. Press Enter to add it.\nExamples: outp - outn · deriv(out) · v(vdd)*-i(vsupply_core)"}>
              <span>fx</span>
              <input
                value={calcExpr}
                spellCheck={false}
                placeholder="outp - outn, then Enter"
                autoFocus
                aria-label="Waveform calculator expression"
                onChange={(e) => (setCalcExpr(e.target.value), setCalcErr(null))}
                onKeyDown={(e) => e.key === "Enter" && submitCalc()}
              />
              {calcExpr.trim() && <button className="ghost small" onClick={submitCalc}>Plot</button>}
            </label>
            {calcErr && <p className="wave-calc-err">{calcErr}</p>}
          </>
        )}
        {table && (
          <>
            <div className="meas-head">
              <b>Measurements</b>
              <span>{table.scope}</span>
              <span className="wave-grow" />
              {(hiddenRows.length > 0 || (measDefault && meas[measKey])) && (
                <Dropdown className="ghost wave-choice add-meas" title="Add a measurement" align="right" button={addButton}>
                  {(close) => (
                    <>
                      {hiddenRows.map((r) => <button key={r.name} role="menuitem" title={r.tip} onClick={() => (close(), chooseMeas(r.name))}>{r.name}</button>)}
                      {hiddenRows.length > 0 && (hiddenRows.length > 1 || (measDefault && meas[measKey])) && <hr />}
                      {hiddenRows.length > 1 && <button role="menuitem" onClick={() => (close(), chooseMeas("*"))}>All measurements</button>}
                      {measDefault && meas[measKey] && <button role="menuitem" onClick={() => (close(), chooseMeas("-"))}>Back to the short list</button>}
                    </>
                  )}
                </Dropdown>
              )}
            </div>
            <div className="trace-scroll">
              <table className="trace-table meas">
                <thead>
                  {grouped && table.columns.every((col) => !!col.curve.familyLabel) ? (
                    <>
                      <tr className="col-groups"><th />{colGroups(table.columns).map((g, i) => <th key={i} colSpan={g.n}>{g.name}</th>)}</tr>
                      <tr><th />{table.columns.map((col) => <th key={col.curve.key} style={{ color: colour(col.curve) }}>{col.curve.familyLabel}</th>)}</tr>
                    </>
                  ) : (
                    <tr><th />{table.columns.map((col) => <th key={col.curve.key} style={{ color: colour(col.curve) }}>{col.label}</th>)}</tr>
                  )}
                </thead>
                <tbody>
                  {visRows.map((r) => (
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
        <p className="wave-foot">{mode === "smith" ? "Hover over a trace to read impedance (Z), return loss and VSWR · circle = start freq, square = stop freq" : "Drag to zoom · wheel zooms · Shift + wheel pans · drag a cursor to move it"}</p>
      </div>
      <div className="wave-main">
        <div className="wave-bar wave-toolbar">
          {sets.length > 1 ? (
            <div className="seg wave-views" role="tablist" aria-label="Analysis">
              {sets.map((s) => (
                <button key={s.kind} role="tab" aria-selected={s === set} className={s === set ? "on" : ""} onClick={() => setView(s.kind)}>{RESULT_LABEL[s.kind]}</button>
              ))}
            </div>
          ) : (
            <b className="wave-title">{RESULT_LABEL[set.kind]}</b>
          )}
          {modeButtons.length > 0 && (
            <>
              <span className="wave-label">View</span>
              <div className="seg" role="tablist" aria-label="Plot mode">
                {modeButtons.map(([id, label]) => (
                  <button key={id} role="tab" aria-selected={mode === id} className={mode === id ? "on" : ""} onClick={() => setPlotMode(id)}>{label}</button>
                ))}
              </div>
            </>
          )}
          {mode === "fft" && (
            <div className="wave-subtools">
              <span className="muted">Window</span>
              <Choice<WindowKind> label="FFT window" value={fftWin} onChange={setFftWin} options={[{ value: "hann", label: "Hann" }, { value: "blackman-harris", label: "Blackman-Harris" }, { value: "rect", label: "Rectangular" }]} />
            </div>
          )}
          {mode === "eye" && (
            <div className="wave-subtools">
              <span className="muted">Period</span>
              <input value={eyePeriod} onChange={(e) => setEyePeriod(e.target.value)} aria-label="Eye period" title="Unit interval period, e.g. 10n or 1n" />
              <span className="muted">({eng(parsedEyePeriod, "s")})</span>
              <Choice label="Eye UI count" value={eyeUi} onChange={setEyeUi} options={[{ value: 1, label: "1 UI" }, { value: 2, label: "2 UI" }]} />
            </div>
          )}
          {mode === "xy" && (
            <div className="wave-subtools">
              <span className="muted">X axis</span>
              <Choice label="XY X-axis signal" value={effectiveXyVar} onChange={setXyVar} options={set.variables.filter((v) => v.startsWith("v(") || v.startsWith("i(") || v.startsWith("@")).map((v) => ({ value: v, label: variableLabel(v) }))} />
            </div>
          )}
          <span className="wave-grow" />
          {mode !== "smith" && (
            <>
              {canOverlay && <button className={`ghost${stacked ? "" : " on"}`} onClick={() => setStacked(!stacked)} aria-pressed={!stacked} title="Draw every signal on one axis instead of one lane each">Overlay</button>}
              <button className={`ghost${points ? " on" : ""}`} onClick={() => setPoints(!points)} aria-pressed={points} title="Mark every point the simulator calculated">Points</button>
              <button className="ghost" onClick={() => setRange(null)} disabled={!range} title="Show the whole simulation (or double-click the plot)">Fit</button>
            </>
          )}
          <Dropdown className="ghost wave-icon" title="Export this plot" align="right" button={<Icon name="export" size={15} />}>
            {(close) => (
              <>
                <button role="menuitem" onClick={() => (close(), void exportPng())}>Picture (PNG)</button>
                <button role="menuitem" disabled={!curves.length} onClick={() => (close(), void exportCsv())}>Data (CSV)</button>
              </>
            )}
          </Dropdown>
        </div>
        <canvas
          ref={canvasRef}
          className="wave-canvas"
          onPointerDown={(e) => {
            if (e.button !== 0 || mode === "smith") return;
            drag.current = { x: e.clientX, t: xAt(e.clientX), moved: false, cursor: e.shiftKey ? null : cursorNear(e.clientX) };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (mode === "smith") {
              const r = e.currentTarget.getBoundingClientRect();
              setSmithPtr({ x: e.clientX - r.left, y: e.clientY - r.top });
              e.currentTarget.style.cursor = "crosshair";
              return;
            }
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
            if (mode === "smith") return;
            const d = drag.current;
            drag.current = null;
            setBand(null);
            if (!d) return;
            const t = xAt(e.clientX);
            if (!d.moved) setCursors((c) => (e.shiftKey ? { ...c, b: t } : { ...c, a: t }));
            else if (!d.cursor && t !== d.t) setRange(clampRange(Math.min(d.t, t), Math.max(d.t, t)));
          }}
          onPointerLeave={() => {
            setHover(null);
            setSmithPtr(null);
          }}
          onDoubleClick={() => mode !== "smith" && setRange(null)}
        />
      </div>
    </div>
  );
}

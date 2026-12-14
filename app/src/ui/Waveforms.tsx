// Result viewer for every analysis: transient, DC sweep, AC (gain and phase), noise and
// swept operating points. Overlay or stacked lanes, linear or logarithmic axes, families
// of curves for sweeps and Monte Carlo, two cursors, zoom and pan, PNG and CSV export.
//
// This file is the composition: what is plotted comes from wave-hooks.ts (`useWaveView`), the
// canvases are drawn by wave-draw.ts (axes in wave-axes.ts, Smith chart in wave-smith.ts), and
// small pieces live in WaveParts.tsx.

import { Fragment, useCallback, useEffect, useRef, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { backend } from "../bridge.ts";
import { readPoleZero } from "../../../core/pole-zero.ts";
import { RESULT_LABEL, variableLabel, type ResultKind } from "../model/results.ts";
import { clearHighlight, highlightDevice, highlightNet, parseTraceTarget } from "../model/crossprobe.ts";
import { actions, simData, useApp } from "../store.ts";
import { usePanels } from "./panels.ts";
import { addableVariables, checkCalcExpr, fmtValue, reconcileWaveViewport, shownVariables, type Curve } from "./waveview.ts";
import { RunStatus } from "./RunStatus.tsx";
import { OverlayMenu } from "./RunHistory.tsx";
import { Dropdown } from "./Dropdown.tsx";
import { Icon } from "./Icon.tsx";
import { Select } from "./Select.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { saveFromViewer, takeMarks, wantedView } from "../specs-run.ts";
import { valueAt } from "../../../core/measure.ts";
import type { WindowKind } from "../../../core/wavemath.ts";
import { eng } from "../../../core/format.ts";
import { familyColor, LEFT, MAX_LEGEND, RIGHT, type Hover, type PlotMode } from "./wave-axes.ts";
import { drawOverlay, drawPlot, type PlotMeta } from "./wave-draw.ts";
import { panY, valueAtPixel, zoomY, type YRange } from "./wave-yrange.ts";
import { addButton, Choice, PoleZeroTable } from "./WaveParts.tsx";
import { useExportEvent, useProbedSignals, useStopOnEscape, useWaveView } from "./wave-hooks.ts";
import { SP_VIEW_LABEL, spViews, type SpView } from "./wave-rf.ts";
import { twoPortAt, type SmithOptions } from "./wave-smith.ts";
import { LoadPullView } from "./LoadPullView.tsx";
import { PanelBoundary } from "./ErrorBoundary.tsx";
import { LOAD_PULL_TARGET } from "../../../core/rf-loadpull.ts";
import { phaseNoiseAt } from "../../../core/harmonic-balance.ts";
import { resetWaveZoom, setWaveViewField, useWaveField, useWaveViews, waveViewKey } from "../model/wave-view-store.ts";
import type { PlotData } from "../bridge.ts";
import { ContextMenu, type MenuEntry, type MenuItem } from "./ContextMenu.tsx";
import { QUICK_MEASURES, quickMeasure } from "./wave-measure.ts";
import { TRACE_COLORS } from "./colors.ts";
import { copyText } from "./show-in.ts";
import { useWaveDigital } from "./WaveDigital.tsx";
import "./analyses.css";

/** Measurements shown before any are added. Analyses not listed here show all of theirs. */
const DEFAULT_MEAS: Partial<Record<ResultKind, string[]>> = { tran: ["Pk-Pk", "Period", "Rise", "Fall"] };
/** Curves listed in the signal table before "Show all". */
const MAX_ROWS = 200;

/** The runs whose Specs marks were already applied, per analysis, so a remount does not apply them again. */
const marksApplied = new WeakMap<PlotData[], Set<string>>();
function firstTime(plots: PlotData[], what: string): boolean {
  const seen = marksApplied.get(plots) ?? new Set<string>();
  marksApplied.set(plots, seen);
  if (seen.has(what)) return false;
  seen.add(what);
  return true;
}

/** The measurements chosen per view, kept while the app is open. */
let savedMeas: Record<string, string[] | "all"> = {};

export function Waveforms() {
  const sim = useApp((s) => s.sim);
  const traces = useApp((s) => s.traces);
  const theme = useApp((s) => s.theme);
  const hints = usePanels((s) => s.hints);
  const mine = useApp((s) => s.sim.cellId === s.cellId && s.sim.status === "done");
  const op = useApp((s) => simData(s).op);
  const dir = useApp((s) => s.dir);
  const cellName = useApp((s) => s.project?.cells.find((c) => c.id === s.cellId)?.name ?? "waves");
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  // The view state lives per cell and testbench in model/wave-view-store.ts, so it survives switching
  // the Results tabs, the workspace or the cell.
  const slot = useApp((s) => waveViewKey(s.project?.cells.find((c) => c.id === s.cellId)));
  const [stacked, setStacked] = useWaveField(slot, "stacked");
  const [points, setPoints] = useWaveField(slot, "points");
  const [view, setView] = useWaveField(slot, "view");
  const [meas, setMeasState] = useState(savedMeas);
  const [plotMode, setPlotMode] = useWaveField(slot, "plotMode");
  const [fftWin, setFftWin] = useWaveField(slot, "fftWin");
  const [eyePeriod, setEyePeriod] = useWaveField(slot, "eyePeriod");
  const [eyeUi, setEyeUi] = useWaveField(slot, "eyeUi");
  const [xyVar, setXyVar] = useWaveField(slot, "xyVar");
  const [calcExpr, setCalcExpr] = useWaveField(slot, "calcExpr");
  const [calcErr, setCalcErr] = useState<string | null>(null);
  const [calcOpen, setCalcOpen] = useWaveField(slot, "calcOpen");
  const [range, setRange] = useWaveField(slot, "range");
  // Manual value ranges, per lane (`laneKey`); a lane without one follows what is visible.
  const [yZoom, setYZoom] = useWaveField(slot, "yZoom");
  const [allRows, setAllRows] = useState(false);
  const [cursors, setCursors] = useWaveField(slot, "cursors");
  const [traceOpts, setTraceOpts] = useWaveField(slot, "traceOpts");
  const [digital] = useWaveField(slot, "digital");
  const [menu, setMenu] = useState<{ x: number; y: number; kind: "plot"; at: number | null } | { x: number; y: number; kind: "trace"; curve: Curve; name: string } | null>(null);
  const hoverRef = useRef<Hover | null>(null);
  const bandRef = useRef<[number, number] | null>(null);
  const smithPtrRef = useRef<{ x: number; y: number } | null>(null);
  const overlayRafRef = useRef<number>(0);
  const overlayWinRef = useRef<Window>(window);
  const drawOverlayRef = useRef<() => void>(() => {});
  const plotMetaRef = useRef<PlotMeta | null>(null);
  const [details, setDetails] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const pinnedTraceRef = useRef<string | null>(null);
  // RF: reference impedance (the RF ports' Z0 unless set here), S-parameter view, HB unit, Smith overlays.
  const portZ0 = useApp((s) => s.project?.cells.find((c) => c.id === s.cellId)?.parts.find((p) => p.kind === "port")?.z0 ?? 50);
  const [z0Set, setZ0Set] = useWaveField(slot, "z0Set");
  const z0 = z0Set ?? portZ0;
  const [spView, setSpView] = useWaveField(slot, "spView");
  const [hbUnit, setHbUnit] = useWaveField(slot, "hbUnit");
  const [smithOpts, setSmithOpts] = useWaveField(slot, "smithOpts");
  const rf = useMemo(() => ({ z0, hbUnit, spView }), [z0, hbUnit, spView]);

  const palette = useMemo(() => {
    const css = getComputedStyle(document.documentElement);
    const col = (n: string) => css.getPropertyValue(n).trim();
    return {
      sheet: col("--sheet"),
      ink: col("--ink"),
      dim: col("--ink-dim"),
      grid: col("--grid"),
      frame: col("--line"),
      accent: col("--accent"),
    };
  }, [theme]);

  const { sets, set, rawSet, mode, shown, effectiveXyVar, parsedEyePeriod, lanes, curves, xLog, xUnit, xAxisName, full, x0, x1, real, xText, families, colour, alpha, both, m0, m1, table, wanted } = useWaveView({ sim, mine, traces, view, plotMode, stacked, eyePeriod, eyeUi, fftWin, xyVar, range, cursors, traceOpts, rf, digital });
  // Logic and bus lanes: row selection, their menus, rows and settings (WaveDigital.tsx).
  const dg = useWaveDigital({ slot, set, shown, traces, lanes, cursors, colour });
  const smith = useMemo<SmithOptions>(() => {
    const n = rawSet?.kind === "sp" ? rawSet.families[0]?.x.length ?? 0 : 0;
    // The overlays need a frequency: the middle of the sweep until one is chosen.
    const marker = smithOpts.marker !== null && smithOpts.marker < n ? smithOpts.marker : (smithOpts.stability || smithOpts.noise) && n ? Math.floor(n / 2) : smithOpts.marker;
    return { ...smithOpts, marker, z0 };
  }, [smithOpts, z0, rawSet]);

  // Keep zoom and cursors across re-simulations of the same cell/analysis/mode and across remounts
  // (the slot remembers what they were set on); reset only when switching the run's cell, analysis
  // kind, plot mode, or x-axis, or when the old view no longer overlaps.
  const viewKey = set ? `${sim.cellId ?? ""}|${set.kind}|${mode}|${xAxisName}|${xLog ? 1 : 0}` : null;
  const storedViewKey = useWaveViews((s) => s.views[slot]?.viewKey ?? null);
  useEffect(() => {
    if (!viewKey || storedViewKey === viewKey) return;
    if (storedViewKey !== null) resetWaveZoom(slot, viewKey);
    else setWaveViewField(slot, "viewKey", viewKey);
  }, [viewKey, storedViewKey, slot]);
  const fullMin = full[0];
  const fullMax = full[1];
  const hasSet = set !== null;
  useEffect(() => {
    if (!hasSet) return;
    setRange((prev) => reconcileWaveViewport(prev, { a: null, b: null }, [fullMin, fullMax]).range);
    setCursors((prev) => reconcileWaveViewport(null, prev, [fullMin, fullMax]).cursors);
  }, [hasSet, fullMin, fullMax]);
  const laneKeys = lanes.map((l, i) => `${i}:${l.title}`);
  const yViews = useMemo(() => laneKeys.map((k) => yZoom[k] ?? null), [laneKeys.join("|"), yZoom]);
  const yZoomed = laneKeys.some((k) => yZoom[k]);

  const runningNow = sim.status === "running";
  useStopOnEscape(runningNow);

  // A run opened from the Specs tab: show the analysis it was measured in, cursors on the measured points.
  // Each run's marks are applied once, so coming back to the viewer keeps what was chosen since.
  useEffect(() => {
    const want = wantedView(sim.plots);
    if (want && want !== set?.kind && view !== want && sets.some((s) => s.kind === want) && firstTime(sim.plots, "view")) return setView(want);
    const at = takeMarks(set?.kind, sim.plots)?.map((v) => (xLog ? Math.log10(Math.max(v, 1e-300)) : v));
    if (at?.length && firstTime(sim.plots, `marks:${set?.kind}`)) setCursors({ a: at[0], b: at[1] ?? null });
  }, [set?.kind, sim.plots]);

  useProbedSignals(set, sim.plots);

  useEffect(() => {
    const el = overlayRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [set !== null]);

  const scheduleOverlay = useCallback(() => {
    if (overlayRafRef.current) return;
    // The overlay's own window: a popped-out viewer keeps drawing while the main window is minimised.
    const win = overlayRef.current?.ownerDocument.defaultView ?? window;
    overlayWinRef.current = win;
    overlayRafRef.current = win.requestAnimationFrame(() => {
      overlayRafRef.current = 0;
      drawOverlayRef.current();
    });
  }, []);

  useEffect(() => () => {
    // Clear the id too: StrictMode runs this cleanup and mounts again; a stale id would block every later frame.
    if (overlayRafRef.current) overlayWinRef.current.cancelAnimationFrame(overlayRafRef.current);
    overlayRafRef.current = 0;
  }, []);

  // ---------- drawing (static waveform plot) ----------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !set) return;
    plotMetaRef.current = drawPlot(canvas, { set, mode, shown, lanes, points, x0, x1, xLog, xUnit, palette, families, colour, alpha, smith, yViews });
    drawOverlayRef.current();
  }, [set, mode, shown, lanes, points, x0, x1, palette, size, smith, yViews]);

  // ---------- drawing (lightweight overlay: zoom band, cursors, hover crosshair & readout) ----------
  drawOverlayRef.current = () => {
    const overlay = overlayRef.current;
    const meta = plotMetaRef.current;
    if (!overlay || !set) return;
    drawOverlay(overlay, meta, { mode, palette, smithPtr: smithPtrRef.current, band: bandRef.current, hover: hoverRef.current, cursors, lanes, x0, x1, xLog, xUnit, colour, z0 });
  };

  useEffect(() => {
    scheduleOverlay();
  }, [cursors, lanes, x0, x1, palette, size, scheduleOverlay]);

  // ---------- interaction ----------
  const fracAt = (clientX: number) => {
    const r = overlayRef.current!.getBoundingClientRect();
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
  /** The lane under a pointer height, with where it is drawn and the range it shows. */
  const laneAt = (clientY: number) => {
    const meta = plotMetaRef.current;
    if (!meta) return null;
    const py = clientY - overlayRef.current!.getBoundingClientRect().top;
    const i = meta.laneScale.findIndex((l) => py >= l.top && py <= l.top + l.height);
    if (i < 0 || !laneKeys[i]) return null;
    const l = meta.laneScale[i];
    return { key: laneKeys[i], py, top: l.top, height: l.height, range: [l.lo, l.hi] as YRange };
  };
  /** True over the value-axis strip left of the plot. */
  const onAxis = (clientX: number) => clientX - overlayRef.current!.getBoundingClientRect().left < LEFT;
  // Dragging on the value axis: pans that lane's values (Shift: scales them).
  const yDrag = useRef<{ key: string; py: number; top: number; height: number; range: YRange; scale: boolean } | null>(null);
  /** The cursor whose line is within a few pixels of the pointer. */
  const cursorNear = (clientX: number): "a" | "b" | null => {
    const r = overlayRef.current!.getBoundingClientRect();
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
    const el = overlayRef.current;
    if (!el || !set) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (mode === "smith") return;
      if (e.shiftKey || onAxis(e.clientX)) {
        // Zoom the value axis of the lane under the pointer, around the value at the pointer.
        const lane = laneAt(e.clientY);
        if (!lane) return;
        const delta = e.deltaY || e.deltaX;
        const at = valueAtPixel(lane.range, lane.top, lane.height, lane.py);
        setYZoom((z) => ({ ...z, [lane.key]: zoomY(lane.range, at, Math.exp(delta * 0.0015)) }));
        return;
      }
      if (e.altKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        // Pan.
        const d = ((e.altKey ? e.deltaY || e.deltaX : e.deltaX) / (el.clientWidth - LEFT - RIGHT)) * (x1 - x0);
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

  /** The plot and its overlay (cursors, markers, value labels) as one PNG. */
  async function plotPng(): Promise<Blob | null> {
    const base = canvasRef.current;
    if (!base) return null;
    // The plot and its overlay (cursors, markers, value labels) as one picture.
    const overlay = overlayRef.current;
    const canvas = document.createElement("canvas");
    canvas.width = base.width;
    canvas.height = base.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(base, 0, 0);
    if (overlay && overlay.width && overlay.height) ctx.drawImage(overlay, 0, 0, overlay.width, overlay.height, 0, 0, canvas.width, canvas.height);
    return new Promise((r) => canvas.toBlob(r, "image/png"));
  }
  async function exportPng() {
    const blob = await plotPng();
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

  async function copyPng() {
    const blob = await plotPng();
    try {
      if (!blob || typeof ClipboardItem === "undefined") throw new Error("no clipboard");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      actions.toast("Plot image copied to the clipboard.");
    } catch {
      actions.toast("This window cannot put images on the clipboard. Use Export picture (PNG) instead.");
    }
  }

  /** The legend row's menu: measure, colour, lane, copy, remove. */
  function traceMenu(c: Curve, name: string): MenuEntry[] {
    const both = cursors.a !== null && cursors.b !== null && cursors.a !== cursors.b;
    const from = both ? real(Math.min(cursors.a!, cursors.b!)) : real(x0);
    const to = both ? real(Math.max(cursors.a!, cursors.b!)) : real(x1);
    const isTime = set?.kind === "tran" && mode === "default";
    const opts = traceOpts[name] ?? {};
    const setOpt = (patch: Partial<typeof opts>) =>
      setTraceOpts((all) => {
        const next = { ...all[name], ...patch };
        for (const k of Object.keys(next) as (keyof typeof next)[]) if (next[k] === undefined) delete next[k];
        const { [name]: _, ...rest } = all;
        return Object.keys(next).length ? { ...rest, [name]: next } : rest;
      });
    const measures: MenuItem[] = QUICK_MEASURES.map((m) => ({
      label: m.label,
      id: `measure-${m.id}`,
      disabled: !!m.time && !isTime,
      disabledReason: "Measured against time only: open a transient result",
      onClick: () => {
        const r = quickMeasure(m.id, c.label, c.rx, c.ry, c.unit, from, to, isTime);
        actions.toast(r.value === null ? r.text : `${r.text} (${both ? "between the cursors" : "over the view"}). Copied.`);
        if (r.value !== null) void navigator.clipboard?.writeText(r.text).catch(() => {});
      },
    }));
    const colours: MenuItem[] = [
      ...TRACE_COLORS.map((col, i) => ({ label: `Colour ${i + 1}`, id: `colour-${i}`, swatch: col, checked: opts.color === col, onClick: () => setOpt({ color: col }) })),
      { type: "divider" as const },
      { label: "Automatic", id: "colour-auto", checked: !opts.color, onClick: () => setOpt({ color: undefined }) },
    ];
    const tracked = removable && !!traces[c.signal];
    return [
      { label: "Measure", id: "measure", submenu: measures, disabled: mode === "smith" },
      { label: "Colour", id: "colour", submenu: colours },
      {
        label: "Own lane",
        id: "own-lane",
        checked: opts.lane === "own",
        disabled: stacked,
        disabledReason: "Every signal already has its own lane; turn on Overlay first",
        onClick: () => setOpt({ lane: opts.lane === "own" ? undefined : "own" }),
      },
      ...dg.traceItems(name),
      { type: "divider" },
      { label: "Copy values at cursors", id: "copy-values", disabled: cursors.a === null, disabledReason: "Click the plot to place cursor 1 first", onClick: () => {
        const a = valueOf(c, cursors.a);
        const b = valueOf(c, cursors.b);
        void copyText([`${c.label} @ ${xText(cursors.a!, 6)}: ${fmtValue(a, c.unit, 6)}`, cursors.b !== null ? `${c.label} @ ${xText(cursors.b, 6)}: ${fmtValue(b, c.unit, 6)}` : ""].filter(Boolean).join("\n"), "Values copied");
      } },
      { label: "Export CSV…", id: "export-csv", onClick: () => void exportCsv() },
      { type: "divider" },
      { label: "Remove from plot", id: "remove", danger: true, disabled: !tracked, disabledReason: "This signal is part of the analysis and is always shown", onClick: () => actions.toggleTrace(traces[c.signal]) },
    ];
  }

  /** The plot area's menu: view, cursors, picture, data. */
  function plotMenu(at: number | null): MenuEntry[] {
    return [
      { label: "Zoom to fit", id: "fit", onClick: () => (setRange(null), setYZoom({})) },
      at !== null && { label: "Place cursor 1 here", id: "cursor-1", onClick: () => setCursors((c) => ({ ...c, a: at })) },
      at !== null && { label: "Place cursor 2 here", id: "cursor-2", onClick: () => setCursors((c) => ({ ...c, b: at })) },
      { label: "Clear cursors", id: "clear-cursors", disabled: cursors.a === null && cursors.b === null, disabledReason: "No cursor is placed", onClick: () => setCursors({ a: null, b: null }) },
      { type: "divider" },
      canOverlay && { label: "Overlay", id: "overlay", checked: !stacked, onClick: () => setStacked(!stacked) },
      { label: "Points", id: "points", checked: points, onClick: () => setPoints(!points) },
      { type: "divider" },
      { label: "Copy image", id: "copy-image", onClick: () => void copyPng() },
      { label: "Export picture (PNG)…", id: "export-png", onClick: () => void exportPng() },
      { label: "Export data (CSV)…", id: "export-csv", disabled: !curves.length, disabledReason: "Nothing is plotted", onClick: () => void exportCsv() },
    ];
  }

  // The ribbon and the File menu export through here.
  useExportEvent(exportPng, exportCsv, !!set);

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
  const pz = mine ? readPoleZero(sim.plots) : null;
  if (!set && pz) {
    return (
      <div className="wave-empty" style={{ alignItems: "stretch", overflow: "auto" }}>
        <PoleZeroTable result={pz} />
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
  const rows = allRows ? curves : curves.slice(0, MAX_ROWS);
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
    const checked = checkCalcExpr(set, expr);
    if ("error" in checked) {
      setCalcErr(checked.error);
      return;
    }
    // Signals a large result has not sent yet are fetched now; the trace plots when they arrive.
    if (checked.pending.length) void actions.loadSignals(checked.pending);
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

  const spFam = rawSet?.kind === "sp" ? rawSet.families[0] : undefined;
  const pnFam = set?.kind === "noise" && set.families[0]?.columns.has("phase_noise") ? set.families[0] : undefined;
  const views = rawSet?.kind === "sp" ? spViews(rawSet).filter((v) => mode !== "smith" || v === "s" || v === "mixed") : [];
  const hasNoise = !!spFam && spFam.columns.has("nfmin") && (spFam.columns.has("sopt") || spFam.columns.has("gopt")) && spFam.columns.has("rn");
  const twoPort = !!spFam && twoPortAt(spFam, 0) !== null;
  const rfControls = (
    <div className="wave-rf" data-wave="rf">
      <label className="wave-rf-field" title="Reference impedance for Z / Y, the Smith chart and dBm">
        <span>Z0</span>
        <input
          type="number"
          min={1e-3}
          step={1}
          value={z0}
          aria-label="Reference impedance Z0 in ohms"
          onChange={(e) => {
            const v = Number(e.target.value);
            setZ0Set(Number.isFinite(v) && v > 0 ? v : null);
          }}
        />
        <span>Ω</span>
      </label>
      {set.kind === "sp" && views.length > 1 && (
        <label className="wave-rf-field">
          <span>View</span>
          <Select value={views.includes(spView) ? spView : "s"} aria-label="S-parameter view" onChange={(e) => setSpView(e.target.value as SpView)}>
            {views.map((v) => <option key={v} value={v}>{SP_VIEW_LABEL[v]}</option>)}
          </Select>
        </label>
      )}
      {set.kind === "hb" && (
        <label className="wave-rf-field">
          <span>Spectrum</span>
          <Select value={hbUnit} aria-label="Harmonic balance spectrum unit" onChange={(e) => setHbUnit(e.target.value as "dBV" | "dBm")}>
            <option value="dBV">dBV (1 V peak)</option>
            <option value="dBm">dBm into Z0</option>
          </Select>
        </label>
      )}
      {set.kind === "sp" && mode === "smith" && (
        <div className="toggle-chips wave-rf-checks">
          <label className="toggle-chip" title="Admittance grid"><input type="checkbox" checked={smithOpts.yGrid} onChange={(e) => setSmithOpts({ ...smithOpts, yGrid: e.target.checked })} />Y grid</label>
          <label className={`toggle-chip${twoPort ? "" : " disabled"}`} title={twoPort ? "Source and load stability circles at the marker frequency" : "Needs a 2-port result"}><input type="checkbox" disabled={!twoPort} checked={smithOpts.stability} onChange={(e) => setSmithOpts({ ...smithOpts, stability: e.target.checked })} />Stability circles</label>
          <label className={`toggle-chip${hasNoise ? "" : " disabled"}`} title={hasNoise ? "Constant noise-figure circles and Γopt at the marker frequency" : "Turn on RF noise in the S-parameter settings"}><input type="checkbox" disabled={!hasNoise} checked={smithOpts.noise} onChange={(e) => setSmithOpts({ ...smithOpts, noise: e.target.checked })} />NF circles</label>
        </div>
      )}
      {set.kind === "sp" && mode === "smith" && spFam && spFam.x.length > 1 && (
        <label className="wave-rf-field wave-rf-marker">
          <span>Marker</span>
          <input type="range" min={0} max={spFam.x.length - 1} value={smith.marker ?? 0} aria-label="Marker frequency" onChange={(e) => setSmithOpts({ ...smithOpts, marker: Number(e.target.value) })} />
          <span>{smith.marker !== null ? fmtValue(spFam.x[smith.marker], "Hz", 4) : "off"}</span>
        </label>
      )}
    </div>
  );

  return (
    <div className="waves" tabIndex={-1}>
      <div className="wave-side">
        {running && <RunStatus compact />}
        {sim.partial && !running && <p className="stale">{sets.length && sim.sweep ? "Stopped early: only the runs that had finished are shown." : "Stopped early: the results end where the simulation was stopped."}</p>}
        {sim.stale && !running && <p className="stale">The drawing changed. Simulate again to update.</p>}
        {(set.kind === "sp" || set.kind === "hb") && rfControls}
        {set.kind === "tran" && sim.sweep?.target === LOAD_PULL_TARGET && !running && (
          <PanelBoundary panel="loadpull" label="load-pull">
            <LoadPullView plots={sim.plots} sim={sim.ran} />
          </PanelBoundary>
        )}
        {set.kind === "noise" && pnFam && (
          <div className="wave-rf" data-wave="pnoise">
            {[1e5, 1e6, 1e7].map((o) => {
              const v = phaseNoiseAt(pnFam.x, pnFam.columns.get("phase_noise")!.re, o);
              return v === null ? null : <span key={o} className="wave-rf-field">L({fmtValue(o, "Hz", 3)}) <b>{v.toFixed(1)} dBc/Hz</b></span>;
            })}
          </div>
        )}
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
              <Tooltip title="Calculated signal" hint="Plot a math expression such as outp - outn or deriv(out)">
                <button className={`ghost wave-fx${calcOpen ? " on" : ""}`} aria-pressed={calcOpen} onClick={() => setCalcOpen(!calcOpen)}>fx Expr</button>
              </Tooltip>
            )}
          </div>
        )}
        {mode !== "smith" && (rows.length > 0 || dg.count > 0) && (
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
                    "data-trace-row": traceVar,
                    onContextMenu: (e: ReactMouseEvent) => {
                      e.preventDefault();
                      setMenu({ x: e.clientX, y: e.clientY, kind: "trace", curve: c, name: traceVar });
                    },
                    onMouseEnter: () => probeRow(false),
                    onMouseLeave: () => {
                      if (!pinnedTraceRef.current) clearHighlight();
                    },
                    onClick: (e: ReactMouseEvent) => {
                      if (!dg.clickRow(traceVar, e)) probeRow(true);
                    },
                  };
                  const remove = removable && first && traces[c.signal] && <button className="x" title="Remove from plot" onClick={(e) => { e.stopPropagation(); actions.toggleTrace(traces[c.signal]); }}>×</button>;
                  // A swept signal is named once, with one line per run beneath it.
                  return (
                    <Fragment key={c.key}>
                      {grouped && first && <tr className="sig-row" {...probe}><td colSpan={nameSpan}>{c.label}</td><td>{remove}</td></tr>}
                      <tr className={`${grouped ? "run-row" : ""}${dg.isSelected(traceVar) ? " sel" : ""}`} {...probe}>
                        <td><span className="chip" style={{ background: colour(c) }} />{grouped ? c.familyLabel : c.label}</td>
                        {showA && <td>{fmtValue(a, c.unit, 5)}</td>}
                        {hasB && <td>{fmtValue(b, c.unit, 5)}</td>}
                        {hasB && <td>{a !== null && b !== null ? fmtValue(b - a, c.unit, 5) : "–"}</td>}
                        <td>{!grouped && remove}</td>
                      </tr>
                    </Fragment>
                  );
                })}
                {dg.tableRows(showA, hasB)}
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
        {mode !== "smith" && curves.length > MAX_ROWS && (
          <p className="wave-rows" data-wave="rows">
            {allRows ? `All ${curves.length} curves listed.` : `Showing ${rows.length} of ${curves.length} curves in this table; the plot draws all of them.`}
            <button className="link" onClick={() => setAllRows(!allRows)}>{allRows ? `Show first ${MAX_ROWS}` : "Show all"}</button>
          </p>
        )}
        {mode === "default" && set.kind === "tran" && dx !== null && dx !== 0 && <div className="cursor-read"><span>1/Δt</span>{fmtValue(1 / Math.abs(dx), "Hz", 6)}</div>}
        {mode !== "smith" && xLog && cursors.a !== null && cursors.b !== null && cursors.a !== cursors.b && <div className="cursor-read"><span>2 ÷ 1</span>{`${Number((10 ** (cursors.b - cursors.a)).toPrecision(5))} × (${Number((cursors.b - cursors.a).toFixed(3))} decades)`}</div>}
        {mode !== "smith" && curves.length === 0 && dg.count === 0 && <p className="wave-none">Nothing plotted yet. Double-click a wire in the drawing{addable.length > 0 ? ", or add a signal above" : ""}.</p>}
        {hints && mode !== "smith" && curves.length > 0 && !hasB && <p className="wave-tip">{showA ? "Shift + click the plot for a second cursor and the difference." : "Click the plot to read values at a cursor."}</p>}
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
        {hints && <p className="wave-foot">{mode === "smith" ? "Hover over a trace to read impedance (Z), admittance (Y), return loss and VSWR · circle = start freq, square = stop freq" : "Drag to zoom · wheel zooms · Alt + wheel pans · Shift + wheel or the value axis zooms values · drag the value axis to pan it · double-click to fit"}</p>}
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
              <button className="ghost" onClick={() => setYZoom({})} disabled={!yZoomed} title="Range the value axes to what is visible again (or double-click the value axis)">Auto Y</button>
              <button className="ghost" onClick={() => (setRange(null), setYZoom({}))} disabled={!range && !yZoomed} title="Show the whole simulation (or double-click the plot)">Fit</button>
            </>
          )}
          <OverlayMenu />
          <Dropdown className="ghost wave-icon" title="Export this plot" align="right" button={<Icon name="export" size={15} />}>
            {(close) => (
              <>
                <button role="menuitem" onClick={() => (close(), void exportPng())}>Picture (PNG)</button>
                <button role="menuitem" disabled={!curves.length} onClick={() => (close(), void exportCsv())}>Data (CSV)</button>
              </>
            )}
          </Dropdown>
        </div>
        <div className="wave-stage">
          <canvas ref={canvasRef} className="wave-canvas-base" aria-hidden="true" />
          <canvas
            ref={overlayRef}
            className="wave-canvas"
            onPointerDown={(e) => {
              if (e.button !== 0 || mode === "smith") return;
              if (onAxis(e.clientX)) {
                const lane = laneAt(e.clientY);
                if (lane) {
                  yDrag.current = { ...lane, scale: e.shiftKey };
                  e.currentTarget.setPointerCapture(e.pointerId);
                }
                return;
              }
              drag.current = { x: e.clientX, t: xAt(e.clientX), moved: false, cursor: e.shiftKey ? null : cursorNear(e.clientX) };
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              if (mode === "smith") {
                const r = e.currentTarget.getBoundingClientRect();
                smithPtrRef.current = { x: e.clientX - r.left, y: e.clientY - r.top };
                e.currentTarget.style.cursor = "crosshair";
                scheduleOverlay();
                return;
              }
              const yd = yDrag.current;
              if (yd) {
                const py = e.clientY - e.currentTarget.getBoundingClientRect().top;
                const span = yd.range[1] - yd.range[0];
                const next = yd.scale
                  ? zoomY(yd.range, valueAtPixel(yd.range, yd.top, yd.height, yd.py), Math.exp((yd.py - py) * 0.01))
                  : panY(yd.range, ((py - yd.py) / yd.height) * span);
                setYZoom((z) => ({ ...z, [yd.key]: next }));
                return;
              }
              if (!drag.current && onAxis(e.clientX)) {
                e.currentTarget.style.cursor = "ns-resize";
                hoverRef.current = null;
                scheduleOverlay();
                return;
              }
              const f = fracAt(e.clientX);
              const d = drag.current;
              e.currentTarget.style.cursor = d?.cursor || (!d && cursorNear(e.clientX)) ? "ew-resize" : "crosshair";
              hoverRef.current = f < 0 || f > 1 ? null : { x: xAt(e.clientX) };
              if (d) {
                if (Math.abs(e.clientX - d.x) > 3) d.moved = true;
                if (d.moved) {
                  const t = xAt(e.clientX);
                  if (d.cursor) setCursors((c) => ({ ...c, [d.cursor!]: t }));
                  else bandRef.current = [d.t, t];
                }
              }
              scheduleOverlay();
            }}
            onPointerUp={(e) => {
              if (mode === "smith") return;
              if (yDrag.current) {
                yDrag.current = null;
                return;
              }
              const d = drag.current;
              drag.current = null;
              bandRef.current = null;
              scheduleOverlay();
              if (!d) return;
              const t = xAt(e.clientX);
              if (!d.moved) setCursors((c) => (e.shiftKey ? { ...c, b: t } : { ...c, a: t }));
              else if (!d.cursor && t !== d.t) setRange(clampRange(Math.min(d.t, t), Math.max(d.t, t)));
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              if (mode === "smith") return;
              const lane = laneAt(e.clientY);
              const digitalLane = lane ? lanes[laneKeys.indexOf(lane.key)]?.digital : undefined;
              if (digitalLane) return dg.openLaneMenu(digitalLane, e.clientX, e.clientY, e.currentTarget.ownerDocument);
              const f = fracAt(e.clientX);
              setMenu({ x: e.clientX, y: e.clientY, kind: "plot", at: f >= 0 && f <= 1 && !onAxis(e.clientX) ? xAt(e.clientX) : null });
            }}
            onPointerLeave={() => {
              hoverRef.current = null;
              smithPtrRef.current = null;
              scheduleOverlay();
            }}
            onDoubleClick={(e) => {
              if (mode === "smith") return;
              if (onAxis(e.clientX)) {
                const lane = laneAt(e.clientY);
                if (lane) setYZoom(({ [lane.key]: _, ...rest }) => rest);
                return;
              }
              setRange(null);
              setYZoom({});
            }}
          />
        </div>
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          doc={overlayRef.current?.ownerDocument}
          label={menu.kind === "trace" ? `${menu.curve.label} menu` : "Plot menu"}
          data={{ "data-wave": menu.kind === "trace" ? "trace-menu" : "plot-menu" }}
          items={menu.kind === "trace" ? traceMenu(menu.curve, menu.name) : plotMenu(menu.at)}
          onClose={() => setMenu(null)}
        />
      )}
      {dg.dialogs}
    </div>
  );
}

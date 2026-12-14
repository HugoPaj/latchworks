// State wiring of the result viewer (Waveforms.tsx): what is plotted (`useWaveView`: the result
// sets, plot mode, lanes, x range, colours and measurements, and fetching the signal values a
// large result has not sent yet), and the window events the viewer listens to.

import { useEffect, useMemo, useRef } from "react";
import { resultSets, traceVariable, type ResultKind } from "../model/results.ts";
import { onProbeSignal } from "../model/crossprobe.ts";
import { actions, useApp, type SimState } from "../store.ts";
import { traceColor } from "./colors.ts";
import { buildEyeLanes, buildFftView, buildLanes, buildXyLanes, fmtValue, splitOwnLanes, measure, measureFft, requiredVariables, shownVariables, type Curve, type RfViewOptions } from "./waveview.ts";
import { deriveSpSet, type SpView } from "./wave-rf.ts";
import { isOnScreen } from "./RunHistory.tsx";
import { overlaySets } from "../model/run-history.ts";
import { loadOverlaySignals, useRuns } from "../run-history-store.ts";
import { useGhostRun } from "../tuning-store.ts";
import { stats } from "../../../core/measure.ts";
import type { WindowKind } from "../../../core/wavemath.ts";
import { parseEng } from "../../../core/format.ts";
import type { TraceOptions } from "../model/wave-view-store.ts";
import { familyColor, MAX_LEGEND, type PlotMode } from "./wave-axes.ts";
import { digitalKinds, hasDigital, NO_DIGITAL, SUPPLY_VARIABLE, supplyOf, withDigitalLanes, type WaveDigital } from "./wave-digital-lanes.ts";

/** How strongly a ghosted earlier run is drawn. */
const GHOST_ALPHA = 0.32;

/** Everything the viewer plots and measures, derived from the result and the viewer's settings. */
export function useWaveView({ sim, mine, traces, view, plotMode, stacked, eyePeriod, eyeUi, fftWin, xyVar, range, cursors, traceOpts = {}, rf = { z0: 50, hbUnit: "dBV", spView: "s" }, digital = NO_DIGITAL }: {
  sim: SimState;
  mine: boolean;
  traces: string[];
  view: ResultKind | null;
  plotMode: PlotMode;
  stacked: boolean;
  eyePeriod: string;
  eyeUi: number;
  fftWin: WindowKind;
  xyVar: string;
  range: [number, number] | null;
  cursors: { a: number | null; b: number | null };
  /** Per-signal colour and lane choices, by variable name. */
  traceOpts?: Record<string, TraceOptions>;
  /** RF settings: reference impedance, HB spectrum unit, and how S-parameters are viewed. */
  rf?: RfViewOptions & { spView: SpView };
  /** Signals read as logic and buses (wave-digital-lanes.ts). */
  digital?: WaveDigital;
}) {
  // Which drawn sources are current sources, so that a sweep of one reads in amperes.
  const currentSources = useApp((s) => (s.project?.cells.find((c) => c.id === s.cellId)?.parts ?? []).filter((p) => p.kind === "isource").map((p) => p.name).join("\n"));
  // An earlier run drawn under this one (Run history), when it is not the one on screen; while
  // tuning, the previous tuning run, ghosted.
  const ghostRun = useGhostRun(sim.cellId);
  const overlayRun = useRuns((r) => r.waves.find((w) => w.id === (ghostRun ?? r.overlay[sim.cellId ?? ""])) ?? null);
  const earlier = overlayRun && mine && !isOnScreen(overlayRun, sim) ? overlayRun : null;
  const sets = useMemo(() => {
    const amps = new Set(currentSources.split("\n"));
    const unit = (source: string) => (source === "temp" ? "°C" : amps.has(source) ? "A" : "V");
    const now = mine ? resultSets(sim.plots, sim.sweep ?? null, sim.ran ?? null, unit) : [];
    return earlier ? overlaySets(now, resultSets(earlier.plots, earlier.sweep, earlier.ran, unit), earlier.name, earlier.id === ghostRun) : now;
  }, [mine, sim.plots, sim.sweep, sim.ran, currentSources, earlier, ghostRun]);
  const rawSet = sets.find((s) => s.kind === view) ?? sets[0] ?? null;

  // Clamp plotMode to modes valid for the current analysis kind.
  const mode: PlotMode = useMemo(() => {
    if (!rawSet) return "default";
    if (rawSet.kind === "tran" && (plotMode === "fft" || plotMode === "eye" || plotMode === "xy")) return plotMode;
    if ((rawSet.kind === "dc" || rawSet.kind === "op") && plotMode === "xy") return "xy";
    if (rawSet.kind === "sp" && plotMode === "smith") return "smith";
    return "default";
  }, [rawSet?.kind, plotMode]);

  // S-parameters seen as mixed-mode, Z / Y or a passive's L, C, Q; the Smith chart shows reflection coefficients only.
  const spView: SpView = mode === "smith" && rf.spView !== "mixed" ? "s" : rf.spView;
  const set = useMemo(() => (rawSet && rawSet.kind === "sp" ? deriveSpSet(rawSet, spView, rf.z0) : rawSet), [rawSet, spView, rf.z0]);
  const rfOpts = useMemo<RfViewOptions>(() => ({ z0: rf.z0, hbUnit: rf.hbUnit }), [rf.z0, rf.hbUnit]);

  const shown = useMemo(() => (set ? shownVariables(set, traces) : []), [set, traces]);
  const baseLanes = useMemo(() => {
    if (!set) return [];
    const lanes = buildLanes(set, traces, stacked, rfOpts);
    // "Own lane" matters only where signals share a lane.
    const own = (c: Curve) => traceOpts[shown[c.signal]]?.lane === "own";
    return !stacked && lanes.some((l) => l.curves.length > 1 && l.curves.some(own)) ? splitOwnLanes(lanes, own) : lanes;
  }, [set, traces, stacked, rfOpts, traceOpts, shown]);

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

  // Logic and bus lanes in place of the analog lanes of their signals.
  const supply = useMemo(() => (hasDigital(digital) ? supplyOf(set) : null), [set, digital]);
  const timeLanes = useMemo(() => {
    if (!set || !digitalKinds(set.kind) || !hasDigital(digital)) return baseLanes;
    return withDigitalLanes(baseLanes, digital, (c) => shown[c.signal], supply === "pending" ? null : supply);
  }, [set, baseLanes, digital, shown, supply]);
  const lanes = mode === "fft" ? fftData?.lanes ?? [] : mode === "eye" ? eyeLanes ?? [] : mode === "xy" ? xyData?.lanes ?? [] : timeLanes;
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
  // A ghosted earlier run takes the colours of the current one's families, dimmed.
  const live = mode === "eye" ? 1 : set?.families.filter((f) => !f.ghost).length || families;
  const ghosted = (c: Curve) => !!set?.families[c.family]?.ghost;
  const colour = (c: Curve) => traceOpts[shown[c.signal]]?.color ?? (live > 1 && live <= MAX_LEGEND ? familyColor(ghosted(c) ? (c.family - live) % live : c.family, live) : traceColor(c.signal));
  const solid = mode === "eye" ? 0.45 : live > MAX_LEGEND ? 0.4 : 1;
  const alpha = live < families ? (c: Curve) => (ghosted(c) ? solid * GHOST_ALPHA : solid) : solid;

  // Measurements cover the span between the cursors when both are set, otherwise what is visible.
  const both = cursors.a !== null && cursors.b !== null && cursors.a !== cursors.b;
  const m0 = both ? Math.min(cursors.a!, cursors.b!) : x0;
  const m1 = both ? Math.max(cursors.a!, cursors.b!) : x1;
  const scope = both ? "between cursors" : range ? "visible range" : "whole run";
  const table = useMemo(() => {
    if (!set || !curves.length) return null;
    if (mode === "fft") return fftData ? measureFft(fftData.results, scope) : null;
    if (mode === "eye" || mode === "xy") return null;
    return measure(set, lanes, real(m0), real(m1), scope, rfOpts);
  }, [set, mode, fftData, lanes, curves, m0, m1, scope, rfOpts]);

  // A large result arrives without its signal values: fetch those of the signals shown (and calculator deps).
  const wanted = useMemo(() => {
    if (!set) return [];
    const req = requiredVariables(set, traces);
    if (mode === "xy" && effectiveXyVar && !req.includes(effectiveXyVar)) req.push(effectiveXyVar);
    // Derived RF views and the Smith overlays read the raw S-parameters (and noise parameters).
    // The default logic threshold is the supply's midpoint.
    if (supply === "pending" && !req.includes(SUPPLY_VARIABLE)) req.push(SUPPLY_VARIABLE);
    if (rawSet?.kind === "sp") for (const v of rawSet.variables) if (/^s_\d+_\d+$/.test(v) || ["nf", "nfmin", "sopt", "rn"].includes(v)) if (!req.includes(v)) req.push(v);
    return req.filter((v) => set.families.some((f) => f.pending?.includes(v)));
  }, [set, rawSet, traces, mode, effectiveXyVar, supply]);
  useEffect(() => {
    if (wanted.length) void actions.loadSignals(wanted);
  }, [wanted]);
  useEffect(() => {
    if (earlier && wanted.length) void loadOverlaySignals(earlier.id, wanted);
  }, [wanted, earlier?.id]);

  return { sets, set, rawSet, mode, shown, effectiveXyVar, parsedEyePeriod, lanes, curves, xLog, xUnit, xAxisName, full, x0, x1, real, xText, families, colour, alpha, both, m0, m1, table, wanted };
}

/** Esc with the keyboard focus in the viewer stops a running simulation. */
export function useStopOnEscape(runningNow: boolean) {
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
}

/** Virtuoso XL cross-probe: when Schematic or Layout probes a signal, enable that trace in Waveforms. */
export function useProbedSignals(set: { variables: string[] } | null, plots: SimState["plots"]) {
  useEffect(() => {
    return onProbeSignal((rawSignal) => {
      const target = rawSignal.trim();
      if (!target) return;
      const low = target.toLowerCase();
      const bareNet = /^v\(([^)]+)\)$/i.exec(target)?.[1]?.trim();
      const vars = set?.variables ?? plots.flatMap((p) => p.vars.map((v) => v.name));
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
  }, [set, plots]);
}

/** The ribbon and the File menu export the plot through the "latchworks:export-waves" event. */
export function useExportEvent(png: () => Promise<void>, csv: () => Promise<void>, ready: boolean) {
  const exporters = useRef({ png, csv, ready: false });
  exporters.current = { png, csv, ready };
  useEffect(() => {
    const onExport = (e: Event) => {
      if (!exporters.current.ready) return;
      e.preventDefault();
      void exporters.current[(e as CustomEvent<"png" | "csv">).detail]();
    };
    window.addEventListener("latchworks:export-waves", onExport);
    return () => window.removeEventListener("latchworks:export-waves", onExport);
  }, []);
}

// View context kept while the app is open, so switching tabs and workspaces brings back what was
// shown. Results: the result viewer's view state (zoom, value ranges, cursors, plot mode, chosen analysis,
// calculator, RF options) and the plotted traces, kept per cell and testbench while the app is
// open, so switching the Results tabs, the workspace or the cell brings back what was shown.
// Waveforms.tsx reads and writes a slot through `useWaveField`; store/state.ts keeps `traces` in
// step with the open cell's slot. Nothing here is saved; `resetWaveViewStore` clears it when a
// project closes. Layout: the layout canvas's pan and zoom per cell and layout (`layoutViews`,
// used by screens/LayoutCanvas.tsx; `resetLayoutViews` clears them).

import { useCallback } from "react";
import { create } from "zustand";
import type { ResultKind } from "./results.ts";
import type { WindowKind } from "../../../core/wavemath.ts";
import type { PlotMode } from "../ui/wave-axes.ts";
import type { YRange } from "../ui/wave-yrange.ts";
import type { SpView } from "../ui/wave-rf.ts";
import type { SmithOptions } from "../ui/wave-smith.ts";
import type { WaveDigital } from "../ui/wave-digital-lanes.ts";

export interface TraceOptions {
  color?: string;
  lane?: "own";
}

export interface WaveViewState {
  /** The shown x range, or null for the whole result. */
  range: [number, number] | null;
  /** Manual value ranges per lane (`laneKey`). */
  yZoom: Record<string, YRange>;
  cursors: { a: number | null; b: number | null };
  plotMode: PlotMode;
  view: ResultKind | null;
  stacked: boolean;
  points: boolean;
  fftWin: WindowKind;
  eyePeriod: string;
  eyeUi: number;
  xyVar: string;
  calcExpr: string;
  calcOpen: boolean;
  spView: SpView;
  hbUnit: "dBV" | "dBm";
  smithOpts: Omit<SmithOptions, "z0">;
  z0Set: number | null;
  /** Per plotted signal (its variable name): a colour of its own, and a lane of its own in the overlay view. */
  traceOpts: Record<string, TraceOptions>;
  /** Signals read as logic and nets grouped as buses (ui/wave-digital-lanes.ts). */
  digital: WaveDigital;
  /** What the zoom and cursors were set on (cell of the run, analysis, mode, x axis); a change resets them. */
  viewKey: string | null;
}

export function defaultWaveView(): WaveViewState {
  return {
    range: null,
    yZoom: {},
    cursors: { a: null, b: null },
    plotMode: "default",
    view: null,
    stacked: true,
    points: false,
    fftWin: "hann",
    eyePeriod: "10n",
    eyeUi: 2,
    xyVar: "",
    calcExpr: "",
    calcOpen: false,
    spView: "s",
    hbUnit: "dBV",
    smithOpts: { yGrid: false, stability: false, noise: false, marker: null },
    z0Set: null,
    traceOpts: {},
    digital: { logic: {}, buses: [] },
    viewKey: null,
  };
}

interface WaveViewStore {
  views: Record<string, WaveViewState>;
  /** The plotted signals per cell and testbench. */
  tracesByKey: Record<string, string[]>;
}

export const useWaveViews = create<WaveViewStore>(() => ({ views: {}, tracesByKey: {} }));

/** The slot of a cell and its active testbench (the default one when none is chosen). */
export function waveViewKey(cell: { id: string; testbench?: string } | null | undefined): string {
  if (!cell) return "";
  const tb = cell.testbench && cell.testbench !== "default" ? cell.testbench : "";
  return `${cell.id}::${tb}`;
}

/** The cell id part of a slot key. */
export const waveKeyCell = (key: string): string => key.slice(0, Math.max(0, key.lastIndexOf("::")));

const fallback = defaultWaveView();

export function getWaveView(key: string): WaveViewState {
  return useWaveViews.getState().views[key] ?? fallback;
}

export type Update<T> = T | ((prev: T) => T);

export function setWaveViewField<K extends keyof WaveViewState>(key: string, field: K, value: Update<WaveViewState[K]>) {
  useWaveViews.setState((s) => {
    const cur = s.views[key] ?? defaultWaveView();
    const next = typeof value === "function" ? (value as (prev: WaveViewState[K]) => WaveViewState[K])(cur[field]) : value;
    if (Object.is(next, cur[field]) && s.views[key]) return s;
    return { views: { ...s.views, [key]: { ...cur, [field]: next } } };
  });
}

/** Clears the zoom, value ranges and cursors of a slot and records what they now belong to. */
export function resetWaveZoom(key: string, viewKey: string | null) {
  useWaveViews.setState((s) => {
    const cur = s.views[key] ?? defaultWaveView();
    return { views: { ...s.views, [key]: { ...cur, range: null, yZoom: {}, cursors: { a: null, b: null }, viewKey } } };
  });
}

/** One field of a slot, used like `useState`. */
export function useWaveField<K extends keyof WaveViewState>(key: string, field: K): [WaveViewState[K], (value: Update<WaveViewState[K]>) => void] {
  const value = useWaveViews((s) => (s.views[key] ?? fallback)[field]);
  const setter = useCallback((v: Update<WaveViewState[K]>) => setWaveViewField(key, field, v), [key, field]);
  return [value, setter];
}

export function storedTraces(key: string): string[] | undefined {
  return useWaveViews.getState().tracesByKey[key];
}

export function saveTraces(key: string, traces: string[]) {
  if (!key) return;
  const s = useWaveViews.getState();
  if (s.tracesByKey[key] === traces) return;
  useWaveViews.setState({ tracesByKey: { ...s.tracesByKey, [key]: traces } });
}

/**
 * The traces to show when the open slot changes from `from` to `to`: what the target showed
 * before; for a testbench of the same cell shown for the first time, the current ones (its nets
 * are the same); otherwise none.
 */
export function tracesOnSwitch(from: string | null, to: string, current: string[]): string[] {
  const stored = storedTraces(to);
  if (stored) return stored;
  if (from && waveKeyCell(from) === waveKeyCell(to)) return current;
  return [];
}

/** Forgets every slot; called when a project closes. */
export function resetWaveViewStore() {
  useWaveViews.setState({ views: {}, tracesByKey: {} }, true);
}

// ---------- layout canvas views ----------

/** A layout canvas's pan and zoom (as screens/layout-view.ts's `View`). */
export interface SavedLayoutView {
  view: { scale: number; ox: number; oy: number };
  /** The view was the automatic fit (not panned or zoomed), so a resize may refit it. */
  auto: boolean;
  /** The layout's bounding box when the view was left. */
  bbox: { x1: number; y1: number; x2: number; y2: number };
}

/** The views of the layouts shown, by `layoutViewKey`. */
export const layoutViews = new Map<string, SavedLayoutView>();

/** The last `zoomRequest.n` acted on by a read-only or editable LayoutCanvas. */
export const layoutZoomHandled = { ro: 0, rw: 0 };

export function layoutViewKey(cellId: string | null | undefined, layoutName: string, readOnly: boolean): string {
  return `${cellId || layoutName}:${layoutName}:${readOnly ? "ro" : "rw"}`;
}

/**
 * The saved view to show again for a layout whose bounding box is now `bbox`, or null to fit it:
 * none was saved, or the layout grew or shrank more than four times or moved clear of where it was.
 */
export function restoreLayoutView(saved: SavedLayoutView | undefined, bbox: { x1: number; y1: number; x2: number; y2: number }): SavedLayoutView | null {
  if (!saved) return null;
  const size = (b: typeof bbox) => Math.max(1, b.x2 - b.x1, b.y2 - b.y1);
  const ratio = size(bbox) / size(saved.bbox);
  if (ratio > 4 || ratio < 0.25) return null;
  const overlaps = bbox.x1 <= saved.bbox.x2 && bbox.x2 >= saved.bbox.x1 && bbox.y1 <= saved.bbox.y2 && bbox.y2 >= saved.bbox.y1;
  return overlaps ? saved : null;
}

/** Forgets every layout view; called when a project closes. */
export function resetLayoutViews() {
  layoutViews.clear();
  layoutZoomHandled.ro = 0;
  layoutZoomHandled.rw = 0;
}

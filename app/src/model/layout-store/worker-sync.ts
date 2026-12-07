// The layout's heavy work off the main thread (layout-worker.ts): the cached extraction with its
// flightlines and ratsnest, the live analysis after each edit, the PEX extraction and the live
// DRC, one run in the worker at a time. Import from model/layout-store.ts, never from this file.

import { computeFlightlines, computeRatsnest, extractLayout, runDrc, type Box, type DrcViolation, type Extraction, type Flightline, type LayoutCell, type RatsnestLine } from "../../../../core/layout.ts";
import { hasLayoutWorker, NoWorker, runInWorker } from "../layout-worker.ts";
import type { LayoutAnalysis } from "../layout-worker-protocol.ts";
import { extractParasiticSubckt, type PexOptions, type PexResult } from "../../../../core/pex.ts";
import type { Pdk } from "../../../../core/pdk.ts";
import type { Circuit } from "../../../../core/netlist.ts";
import { useApp } from "../../store.ts";
import { type LayoutState, type LiveAnalysis, get, set } from "./state.ts";
import { currentLayout } from "./project-sync.ts";
import { fail } from "./helpers.ts";

// Extraction, flightlines and ratsnest are cached on the layout object identity.
let exCache: { layout: LayoutCell; ex: Extraction; fl: Flightline[]; rn: RatsnestLine[] } | null = null;
/**
 * The extraction of `layout`, now: for a click that looks up a net. It is the worker's
 * (`requestAnalysis`) when that has arrived for this very layout, else made here.
 */
export function layoutExtraction(layout: LayoutCell): { ex: Extraction; flightlines: Flightline[]; ratsnest: RatsnestLine[] } {
  const a = get().analysis;
  if (a?.layout === layout && exCache?.layout !== layout) exCache = { layout, ex: a.ex, fl: a.flightlines, rn: a.ratsnest };
  if (!exCache || exCache.layout !== layout) {
    const ex = extractLayout(layout);
    exCache = {
      layout,
      ex,
      fl: computeFlightlines(layout, ex),
      rn: computeRatsnest(layout, ex),
    };
  }
  return { ex: exCache.ex, flightlines: exCache.fl, ratsnest: exCache.rn };
}

/**
 * The last extraction made for the open cell (see `LayoutState.analysis`): the canvas draws the
 * ratsnest, marked nets and DRD halos from it, and keeps the previous one while the worker
 * extracts the edited layout. Null before the first arrives.
 */
export function liveAnalysis(s: LayoutState = get()): LiveAnalysis | null {
  const a = s.analysis;
  return a && a.cellId === useApp.getState().cellId && s.layouts[a.cellId] ? a : null;
}

let analysisInFlight: LayoutCell | null = null;
let analysisQueued = false;

/**
 * Extracts the open layout in the worker (one at a time: an edit made meanwhile is extracted
 * when the running one ends), and puts the result in `analysis`. Never blocks: without a worker
 * in a browser it runs after the current frame; in Node (the unit tests) nothing asks for it.
 */
export function requestAnalysis() {
  const layout = currentLayout();
  if (!layout || get().analysis?.layout === layout || analysisInFlight === layout) return;
  if (analysisInFlight) {
    analysisQueued = true;
    return;
  }
  const cellId = useApp.getState().cellId;
  const accept = (r: LayoutAnalysis) => {
    if (!exCache || exCache.layout !== layout) exCache = { layout, ex: r.ex, fl: r.flightlines, rn: r.ratsnest };
    if (useApp.getState().cellId === cellId && get().layouts[cellId]) set({ analysis: { ...r, cellId, layout } });
  };
  const onMain = () => {
    if (typeof window === "undefined") return;
    setTimeout(() => {
      if (currentLayout() !== layout) return;
      try {
        const { ex, flightlines, ratsnest } = layoutExtraction(layout);
        accept({ ex, flightlines, ratsnest });
      } catch {
        // A layout that does not extract shows no ratsnest; the checks say why.
      }
    }, 0);
  };
  if (!hasLayoutWorker()) {
    onMain();
    return;
  }
  analysisInFlight = layout;
  runInWorker("extract", layout, {})
    .then(accept, (e) => {
      if (e instanceof NoWorker) onMain();
    })
    .finally(() => {
      if (analysisInFlight === layout) analysisInFlight = null;
      if (analysisQueued) {
        analysisQueued = false;
        requestAnalysis();
      }
    });
}

/** The PEX extraction of `layout`, in the worker when there is one (else here). */
export async function extractPex(circuit: Circuit, layout: LayoutCell, pdk: Pdk, opts: PexOptions): Promise<PexResult> {
  if (hasLayoutWorker()) {
    try {
      return await runInWorker("pex", layout, { circuit, pdk, opts });
    } catch (e) {
      if (!(e instanceof NoWorker)) throw e;
    }
  }
  return extractParasiticSubckt(circuit, layout, { pdk }, opts);
}

let drcSeq = 0;
/** Resolves the promise of the DRC run on its way, which a newer run replaces. */
let drcPendingResolve: (() => void) | null = null;
/** A DRC run is in the worker, and the run to start when it ends (the latest asked for meanwhile). */
let drcInFlight = false;
let drcQueued: (() => void) | null = null;

/** DRC of the whole layout, or only around `region` (incremental). Uses a Web Worker when available. */
export function runDrcNow(region?: Box): Promise<void> {
  const layout = currentLayout();
  if (!layout) return Promise.resolve();
  const reqId = ++drcSeq;
  // The run this one replaces never reports, so this one checks the whole layout, not only its own region.
  if (drcPendingResolve) region = undefined;
  drcPendingResolve?.();
  drcPendingResolve = null;
  const apply = (fresh: DrcViolation[], target: LayoutCell) => {
    if (!region) {
      set({ drc: fresh, drcAt: new Date().toISOString() });
      return;
    }
    const near = (b: Box) => b.x1 <= region.x2 + 20 * target.lambda && b.x2 >= region.x1 - 20 * target.lambda && b.y1 <= region.y2 + 20 * target.lambda && b.y2 >= region.y1 - 20 * target.lambda;
    const keep = get().drc.filter((v) => !near(v.bbox) && v.shapes.every((id) => target.shapes.some((s) => s.id === id)));
    const seen = new Set(keep.map((v) => `${v.rule}|${v.layer}|${[...v.shapes].sort().join(",")}`));
    set({ drc: [...keep, ...fresh.filter((v) => !seen.has(`${v.rule}|${v.layer}|${[...v.shapes].sort().join(",")}`))], drcAt: new Date().toISOString() });
  };
  const onMain = () => {
    try {
      const fresh = region ? runDrc(layout, layout.rules, { region }) : runDrc(layout);
      apply(fresh, layout);
    } catch (e) {
      fail(e);
    }
  };
  if (!hasLayoutWorker()) {
    onMain();
    return Promise.resolve();
  }
  // The extraction goes first: the canvas wants it sooner, and it carries the layout to the
  // worker, which this DRC then names without sending it again.
  requestAnalysis();
  set({ drcBusy: true });
  return new Promise<void>((resolve) => {
    drcPendingResolve = resolve;
    const start = () => {
      // Replaced while it waited (a newer edit, or the project closed): nothing to check.
      if (reqId !== drcSeq) return resolve();
      drcInFlight = true;
      runInWorker("layout-drc", layout, region ? { region } : {})
      .then(
        (fresh) => {
          if (reqId === drcSeq && currentLayout() === layout) apply(fresh, layout);
        },
        (e) => {
          if (reqId !== drcSeq || currentLayout() !== layout) return;
          if (e instanceof NoWorker) onMain();
          else fail(e);
        },
      )
      .finally(() => {
        drcInFlight = false;
        if (reqId === drcSeq) {
          drcPendingResolve = null;
          set({ drcBusy: false });
        }
        resolve();
        const next = drcQueued;
        drcQueued = null;
        next?.();
      });
    };
    // One run in the worker at a time: of the edits made while it runs only the last is checked,
    // so quick edits on a large layout do not queue a run each behind the extraction.
    if (drcInFlight) drcQueued = start;
    else start();
  });
}

/** Forgets the cached extraction and every DRC and extraction run on its way (resetLayoutStore). */
export function resetWorkerState() {
  exCache = null;
  drcSeq++;
  drcPendingResolve?.();
  drcPendingResolve = null;
  drcQueued = null;
  analysisInFlight = null;
  analysisQueued = false;
}

// The layout workspace's worker: the live DRC, the extraction behind the ratsnest, net lookups,
// DRD halos and marked nets, the built-in LVS, the PEX extraction and the fast per-net
// parasitics of the live spec budget. layout-worker.ts sends every request, so one copy of a
// layout serves them all. The heavy work of an edit runs here, so the canvas never waits for it.

import { computeFlightlines, computeRatsnest, extractLayout, runDrc, runLvs, type LayoutCell } from "../../../core/layout.ts";
import { computeFastNetParasitics, updateFastNetParasitics, type FastPexSnapshot } from "../../../core/pex-budget.ts";
import { extractParasiticSubckt } from "../../../core/pex.ts";
import { HELD_LAYOUTS, type LayoutAnalysis, type LayoutWorkerRequest, type LayoutWorkerResponse } from "./layout-worker-protocol.ts";

/** The last fast-parasitics snapshot per cell: the next one only recomputes the nets an edit touched. */
const lastByCell = new Map<string, FastPexSnapshot>();
const held = new Map<number, LayoutCell>();

/** Keeps `layout` under `key` as the most recent, dropping the oldest past HELD_LAYOUTS. */
function hold(key: number, layout: LayoutCell) {
  held.delete(key);
  held.set(key, layout);
  while (held.size > HELD_LAYOUTS) held.delete(held.keys().next().value!);
}

function answer(req: LayoutWorkerRequest, layout: LayoutCell): unknown {
  switch (req.kind) {
    case "layout-drc":
      return req.region ? runDrc(layout, layout.rules, { region: req.region }) : runDrc(layout);
    case "extract": {
      const ex = extractLayout(layout);
      return { ex, flightlines: computeFlightlines(layout, ex), ratsnest: computeRatsnest(layout, ex) } satisfies LayoutAnalysis;
    }
    case "lvs":
      return runLvs(req.circuit, layout, { pdk: req.pdk });
    case "pex":
      return extractParasiticSubckt(req.circuit, layout, { pdk: req.pdk }, req.opts);
    case "fast-pex": {
      const prev = lastByCell.get(req.cell);
      try {
        const snap = prev ? updateFastNetParasitics(prev, layout, [], req.tech) : computeFastNetParasitics(layout, req.tech);
        lastByCell.set(req.cell, snap);
        // The incremental state stays here; the reply leaves it out.
        const { state: _state, ...light } = snap;
        return light;
      } catch (err) {
        lastByCell.delete(req.cell);
        throw err;
      }
    }
  }
}

self.onmessage = (e: MessageEvent<LayoutWorkerRequest>) => {
  const req = e.data;
  if (req.layout) hold(req.key, req.layout);
  const layout = held.get(req.key);
  if (!layout) {
    self.postMessage({ kind: "layout", id: req.id, missing: true } satisfies LayoutWorkerResponse);
    return;
  }
  hold(req.key, layout);
  let result: unknown;
  try {
    result = answer(req, layout);
  } catch (err) {
    self.postMessage({ kind: "layout", id: req.id, error: (err as Error).message } satisfies LayoutWorkerResponse);
    return;
  }
  try {
    self.postMessage({ kind: "layout", id: req.id, result } satisfies LayoutWorkerResponse);
  } catch {
    self.postMessage({ kind: "layout", id: req.id, unsent: true } satisfies LayoutWorkerResponse);
  }
};

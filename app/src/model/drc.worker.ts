import { runDrc, type Box, type DrcViolation, type LayoutCell } from "../../../core/layout.ts";
import { computeFastNetParasitics, updateFastNetParasitics, type FastPexSnapshot } from "../../../core/pex-budget.ts";
import type { ParasiticTech } from "../../../core/pex.ts";

/** Live DRC (the original protocol: no `kind`). */
export interface DrcWorkerRequest {
  kind?: "drc";
  id: number;
  layout: LayoutCell;
  region?: Box;
}

export interface DrcWorkerResponse {
  id: number;
  violations: DrcViolation[];
  error?: string;
}

/**
 * Fast per-net parasitics for the live spec budget (core/pex-budget.ts). With `prev` (or the
 * snapshot this worker last made under the same `key`), only the nets the edit touched are
 * recomputed; the reply leaves out the incremental state, which stays here.
 */
export interface PexFastRequest {
  kind: "pex-fast";
  id: number;
  layout: LayoutCell;
  tech?: ParasiticTech;
  prev?: FastPexSnapshot | null;
  dirtyNets?: string[];
  /** Cache key (the cell): the last snapshot under it is the default `prev`. */
  key?: string;
}

export interface PexFastResponse {
  kind: "pex-fast";
  id: number;
  snapshot: FastPexSnapshot | null;
  error?: string;
}

const lastByKey = new Map<string, FastPexSnapshot>();

self.onmessage = (e: MessageEvent<DrcWorkerRequest | PexFastRequest>) => {
  const req = e.data;
  if (req.kind === "pex-fast") {
    try {
      const prev = req.prev ?? (req.key ? lastByKey.get(req.key) : undefined);
      const snap = prev ? updateFastNetParasitics(prev, req.layout, req.dirtyNets ?? [], req.tech) : computeFastNetParasitics(req.layout, req.tech);
      if (req.key) lastByKey.set(req.key, snap);
      const { state: _state, ...light } = snap;
      const res: PexFastResponse = { kind: "pex-fast", id: req.id, snapshot: light };
      self.postMessage(res);
    } catch (err) {
      if (req.key) lastByKey.delete(req.key);
      const res: PexFastResponse = { kind: "pex-fast", id: req.id, snapshot: null, error: (err as Error).message };
      self.postMessage(res);
    }
    return;
  }
  const { id, layout, region } = req;
  try {
    const violations = region ? runDrc(layout, layout.rules, { region }) : runDrc(layout);
    const res: DrcWorkerResponse = { id, violations };
    self.postMessage(res);
  } catch (err) {
    const res: DrcWorkerResponse = { id, violations: [], error: (err as Error).message };
    self.postMessage(res);
  }
};

// What the main thread and the layout worker (drc.worker.ts) say to each other about a layout
// (layout-worker.ts sends it). No code runs here, so both sides can import it.

import type { Box, DrcViolation, Extraction, Flightline, LayoutCell, LvsReport, RatsnestLine } from "../../../core/layout.ts";
import type { ParasiticTech, PexOptions, PexResult } from "../../../core/pex.ts";
import type { FastPexSnapshot } from "../../../core/pex-budget.ts";
import type { Circuit } from "../../../core/netlist.ts";
import type { Pdk } from "../../../core/pdk.ts";

/** How many layouts the worker keeps (layout-worker.ts keeps the same count of what it sent). */
export const HELD_LAYOUTS = 3;

/**
 * A request about one layout. The layout travels once: `key` names it, and a request for a
 * layout the worker already holds (one of the last few sent) leaves `layout` out. A request for
 * a key the worker no longer holds is answered `missing`, and is sent again with the layout.
 */
export type LayoutWorkerRequest =
  | { kind: "layout-drc"; id: number; key: number; layout?: LayoutCell; region?: Box }
  | { kind: "extract"; id: number; key: number; layout?: LayoutCell }
  | { kind: "lvs"; id: number; key: number; layout?: LayoutCell; circuit: Circuit; pdk: Pdk }
  | { kind: "pex"; id: number; key: number; layout?: LayoutCell; circuit: Circuit; pdk: Pdk; opts: PexOptions }
  /** The live spec budget's per-net parasitics; the worker keeps the last snapshot per `cell` and updates it. */
  | { kind: "fast-pex"; id: number; key: number; layout?: LayoutCell; tech?: ParasiticTech; cell: string };

/** What the canvas and the net lookups use: the extraction, its flightlines and its ratsnest. */
export interface LayoutAnalysis {
  ex: Extraction;
  flightlines: Flightline[];
  ratsnest: RatsnestLine[];
}

export type LayoutWorkerResult = { "layout-drc": DrcViolation[]; extract: LayoutAnalysis; lvs: LvsReport; pex: PexResult; "fast-pex": FastPexSnapshot };

export interface LayoutWorkerResponse {
  kind: "layout";
  id: number;
  /** The worker no longer holds the layout of this key: send the request again with it. */
  missing?: boolean;
  /** The result could not be sent back (it does not clone): do the work on the main thread. */
  unsent?: boolean;
  result?: unknown;
  error?: string;
}

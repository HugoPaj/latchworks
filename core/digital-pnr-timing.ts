// Place and route (digital-pnr.ts): per-µm wire RC, net RC estimates from placement and timing a
// placed design.
//
// Pure: no Node or DOM imports, no PDK names. Deterministic: integer nm, every sort broken by name.

import type { PdkStdCellRouteLayer } from "./pdk.ts";
import { LAYER, type LayerName } from "./layout-types.ts";
import { runSta, type SdcConstraints, type StaCorner, type StaNetRc, type StaRcSegment, type StaResult } from "./digital-sta.ts";
import { cmp, r6 } from "./digital-util.ts";
import { prep, netPins, type PnrDesign, type PnrContext, type Ctx } from "./digital-pnr-types.ts";

// =====================================================================================
// Wire RC and timing
// =====================================================================================

export interface WireRcModel {
  /** kΩ per µm */
  resPerUm: number;
  /** pF per µm */
  capPerUm: number;
  layers: LayerName[];
  /** Some numbers were not in the package's parasitics. */
  fallback: boolean;
}

/** Per-µm R and C of a signal wire: the mean of the first routing layer and the first crossing one, from `layout.parasitics` (else the generic layer table, else conservative constants). */
export function wireRcModel(context: PnrContext): WireRcModel {
  const ctx = prep(context);
  const cfg = ctx.cfg;
  const first = cfg.routeLayers.find((l) => l.layer === cfg.firstRouteLayer) ?? cfg.routeLayers[0];
  const cross = cfg.routeLayers.find((l) => first && l.direction !== first.direction);
  const used = [first, cross].filter((l): l is PdkStdCellRouteLayer => !!l);
  if (!used.length) return { resPerUm: 0.0002, capPerUm: 0.0002, layers: [], fallback: true };
  let fallback = false, r = 0, c = 0;
  for (const l of used) {
    const p = ctx.pdk.layout?.parasitics?.layers?.[l.layer];
    const d = LAYER[l.layer];
    const sheet = p?.sheetRes ?? d?.sheetRes ?? 0.2;
    const area = p?.areaCap ?? d?.areaCap ?? 40;
    const fringe = p?.fringeCap ?? d?.fringeCap ?? 45;
    if (p?.sheetRes === undefined || p?.areaCap === undefined || p?.fringeCap === undefined) fallback = true;
    const wUm = Math.max(l.width, ctx.rules.minWidth[l.layer] ?? 0) / 1000;
    r += sheet / wUm / 1000; // kΩ per µm
    c += (area * wUm + 2 * fringe) * 1e-6; // pF per µm
  }
  return { resPerUm: r / used.length, capPerUm: c / used.length, layers: used.map((l) => l.layer), fallback };
}

/**
 * Every driven net as an RC tree from its placed pins: a rectilinear minimum spanning tree grown
 * from the driver (Prim, Manhattan lengths, ties by node name), each edge `res` / `cap` from
 * `wireRcModel`. The nodes are the STA's (`inst/pin`, port names).
 */
export function estimateNetRcs(design: PnrDesign, context: PnrContext, opts: { model?: WireRcModel } = {}): StaNetRc[] {
  const ctx = prep(context);
  const model = opts.model ?? wireRcModel(context);
  const nets = netPins(design, ctx);
  const out: StaNetRc[] = [];
  for (const name of [...nets.keys()].sort(cmp)) {
    const e = nets.get(name)!;
    if (!e.driver || e.nodes.length < 2) continue;
    const nodes = [...e.nodes].sort((a, b) => (a.node === e.driver ? -1 : b.node === e.driver ? 1 : cmp(a.node, b.node)));
    const n = nodes.length;
    const inTree = new Uint8Array(n);
    const dist = new Float64Array(n).fill(Infinity);
    const from = new Int32Array(n).fill(-1);
    inTree[0] = 1;
    for (let k = 1; k < n; k++) {
      dist[k] = Math.abs(nodes[k].x - nodes[0].x) + Math.abs(nodes[k].y - nodes[0].y);
      from[k] = 0;
    }
    const segments: StaRcSegment[] = [];
    for (let added = 1; added < n; added++) {
      let best = -1;
      for (let k = 1; k < n; k++) if (!inTree[k] && (best < 0 || dist[k] < dist[best])) best = k;
      inTree[best] = 1;
      const um = dist[best] / 1000;
      segments.push({ from: nodes[from[best]].node, to: nodes[best].node, res: r6(model.resPerUm * um * 1e3) / 1e3, cap: r6(model.capPerUm * um * 1e3) / 1e3 });
      for (let k = 1; k < n; k++) {
        if (inTree[k]) continue;
        const d = Math.abs(nodes[k].x - nodes[best].x) + Math.abs(nodes[k].y - nodes[best].y);
        if (d < dist[k]) {
          dist[k] = d;
          from[k] = best;
        }
      }
    }
    out.push({ net: name, segments });
  }
  return out;
}

/** The corners, constraints and options the repair steps time with. */
export interface PnrTiming {
  /** SS, TT and FF. */
  corners: StaCorner[];
  sdc: string | SdcConstraints;
  asyncPorts?: string[];
  /** Extra clock arrival at flop clock pins (`inst/pin`), ns: a skew known beyond the tree. */
  clockArrivals?: Record<string, number | { min: number; max: number }>;
}

export function timeDesign(design: PnrDesign, ctx: Ctx, timing: PnrTiming): StaResult {
  const sta = runSta({
    netlist: design.netlist,
    corners: timing.corners,
    sdc: timing.sdc,
    nets: estimateNetRcs(design, ctx),
    mode: "repair",
    maxPaths: 1_000_000,
    ...(timing.asyncPorts ? { asyncPorts: timing.asyncPorts } : {}),
    ...(timing.clockArrivals ? { clockArrivals: timing.clockArrivals } : {}),
  });
  if (sta.refused) throw new Error(`Timing refused the placed design: ${sta.errors.join(" ")}`);
  return sta;
}

/** Times the placed design at every corner with wire RC from placement (repair mode). */
export function timePlacedDesign(design: PnrDesign, context: PnrContext, timing: PnrTiming): StaResult {
  return timeDesign(design, prep(context), timing);
}

/** Worst slack per endpoint over the corners for one check. */
export function endpointSlacks(sta: StaResult, check: "setup" | "hold"): Map<string, number> {
  const m = new Map<string, number>();
  for (const c of sta.corners) for (const p of c.checks[check].paths) m.set(p.endpoint, Math.min(m.get(p.endpoint) ?? Infinity, p.slack));
  return m;
}

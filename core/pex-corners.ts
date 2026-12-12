// Pre- vs post-layout across corners: the specs measured on the schematic and with the
// extracted layout at each process corner (and temperature/supply condition) of a spec run,
// compared per corner (core/pex.ts `comparePrePost`) and summed up as the worst change of each
// measurement over all corners. Pure.

import { comparePrePost, type PrePostComparison } from "./pex.ts";

type Metrics = Parameters<typeof comparePrePost>[0];

export interface CornerPrePostInput {
  /** Corner id ("tt", "ss"), or a condition key. */
  corner: string;
  /** For people ("Slow-slow, 125 °C"). */
  label?: string;
  pre: Metrics;
  post: Metrics;
}

export interface CornerPrePost {
  corner: string;
  label: string;
  comparison: PrePostComparison;
}

export interface MeasurementAcrossCorners {
  name: string;
  /** Corner where the measurement degrades most (or changes most when nothing degrades). */
  worstCorner: string;
  /** Degradation there in percent (0 when it improves everywhere). */
  worstPct: number;
  /** Largest |change| in percent over the corners. */
  maxAbsPct: number;
  pre: number;
  post: number;
  /** Corners where it got worse. */
  worseIn: string[];
  /** Per corner: pre, post, change in percent. */
  byCorner: Record<string, { pre: number; post: number; pct: number; worse: boolean }>;
}

export interface MultiCornerPrePost {
  corners: CornerPrePost[];
  measurements: MeasurementAcrossCorners[];
  /** The single worst degradation over every corner. */
  worst: { name: string; corner: string; pct: number } | null;
  summary: string;
}

/** Pre vs post per corner, and each measurement's worst change across the corners. */
export function comparePrePostCorners(runs: CornerPrePostInput[], opts: { higherIsBetter?: Record<string, boolean>; limits?: Record<string, { min?: number; max?: number }> } = {}): MultiCornerPrePost {
  const corners = runs.map((r) => ({ corner: r.corner, label: r.label ?? r.corner, comparison: comparePrePost(r.pre, r.post, opts) }));
  const byName = new Map<string, MeasurementAcrossCorners>();
  for (const c of corners)
    for (const row of c.comparison.rows) {
      const m = byName.get(row.name) ?? { name: row.name, worstCorner: c.corner, worstPct: 0, maxAbsPct: 0, pre: row.pre, post: row.post, worseIn: [], byCorner: {} };
      m.byCorner[c.corner] = { pre: row.pre, post: row.post, pct: row.pct, worse: row.worse };
      const abs = Number.isFinite(row.pct) ? Math.abs(row.pct) : Infinity;
      if (row.worse) {
        m.worseIn.push(c.corner);
        if (abs > m.worstPct || (m.worstPct === 0 && m.worseIn.length === 1)) {
          m.worstPct = abs;
          m.worstCorner = c.corner;
          m.pre = row.pre;
          m.post = row.post;
        }
      } else if (!m.worseIn.length && abs > m.maxAbsPct) {
        m.worstCorner = c.corner;
        m.pre = row.pre;
        m.post = row.post;
      }
      m.maxAbsPct = Math.max(m.maxAbsPct, abs);
      byName.set(row.name, m);
    }
  const measurements = [...byName.values()].sort((a, b) => b.worstPct - a.worstPct || b.maxAbsPct - a.maxAbsPct);
  const top = measurements.find((m) => m.worseIn.length);
  const worst = top ? { name: top.name, corner: top.worstCorner, pct: top.worstPct } : null;
  const label = (id: string) => corners.find((c) => c.corner === id)?.label ?? id;
  const summary = !corners.length
    ? "Nothing to compare."
    : worst
      ? `Over ${corners.length} corner${corners.length > 1 ? "s" : ""}, ${measurements.filter((m) => m.worseIn.length).length} of ${measurements.length} measurements degrade after layout; worst is ${worst.name} at ${label(worst.corner)} (${Number.isFinite(worst.pct) ? worst.pct.toFixed(1) : "∞"} %).`
      : `No measurement degrades after layout at any of ${corners.length} corner${corners.length > 1 ? "s" : ""} (${measurements.length} compared).`;
  return { corners, measurements, worst, summary };
}

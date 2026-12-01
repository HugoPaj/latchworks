// Heatmap overlays of the layout canvas: IR drop (per shape, as a share of its net's limit),
// electromigration current density (per wire and via cluster, as a share of the layer's
// limit) and parasitic impact (each net's wiring by how far its parasitics alone move the
// specs). Pure: turns results from core/ into coloured boxes, a legend and hover text; the
// canvas (layout-draw.ts) paints them and LayoutCanvas.tsx shows the legend and tooltips.

import type { EmReport } from "../../../core/em-check.ts";
import { formatVolts, type IrDropReport } from "../../../core/ir-drop.ts";
import { extractLayout, flattenLayout, type Box, type LayoutCell } from "../../../core/layout.ts";
import { formatParasitic, type NetImpactRow } from "../../../core/pex.ts";

export type OverlayKind = "ir" | "em" | "impact";

/** Colour stops from cool (0) to hot (1, the limit or the worst). */
export const HEAT_STOPS = ["#2c7bb6", "#abd9e9", "#ffffbf", "#fdae61", "#d7191c"];

export interface OverlayEntry {
  id: string;
  box: Box;
  /** 0 … 1 along the colour bar (1 at the limit and beyond). */
  t: number;
  /** Above the limit. */
  over: boolean;
  color: string;
  /** Hover text. */
  text: string;
}

export interface Overlay {
  kind: OverlayKind;
  title: string;
  entries: OverlayEntry[];
  legend: { min: string; max: string; note?: string };
  /** The worst place, marked on the canvas. */
  hotspot?: { x: number; y: number; text: string };
  /** Entries over the limit. */
  over: number;
}

const hex = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));

/** The colour at `t` (clamped to 0 … 1) along `HEAT_STOPS`. */
export function heatColor(t: number): string {
  const x = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 1)) * (HEAT_STOPS.length - 1);
  const i = Math.min(HEAT_STOPS.length - 2, Math.floor(x));
  const f = x - i;
  const a = hex(HEAT_STOPS[i]), b = hex(HEAT_STOPS[i + 1]);
  return `#${a.map((v, k) => Math.round(v + (b[k] - v) * f).toString(16).padStart(2, "0")).join("")}`;
}

/** CSS gradient of the colour bar. */
export const heatGradient = () => `linear-gradient(to right, ${HEAT_STOPS.join(", ")})`;

const pct = (x: number) => `${(x * 100).toFixed(x < 0.1 ? 1 : 0)} %`;
const num = (x: number) => Number(x.toPrecision(3)).toString();

function boxes(layout: LayoutCell): Map<string, Box> {
  return new Map(flattenLayout(layout).shapes.map((s) => [s.id, { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }]));
}

/** IR drop per shape of each checked supply net, as a share of the net's limit. */
export function irOverlay(ir: IrDropReport, layout: LayoutCell): Overlay {
  const at = boxes(layout);
  const entries: OverlayEntry[] = [];
  for (const n of ir.nets)
    for (const [id, drop] of Object.entries(n.shapes)) {
      const box = at.get(id);
      if (!box) continue;
      const t = n.limit > 0 ? drop / n.limit : 0;
      entries.push({ id, box, t: Math.min(1, t), over: t > 1, color: heatColor(t), text: `${n.net}: ${formatVolts(drop)} drop, ${pct(t)} of the ${formatVolts(n.limit)} limit` });
    }
  const worst = [...ir.nets].sort((a, b) => b.worstDrop / (b.limit || 1) - a.worstDrop / (a.limit || 1))[0];
  const limits = [...new Set(ir.nets.map((n) => formatVolts(n.limit)))];
  return {
    kind: "ir",
    title: "IR drop",
    entries,
    legend: { min: "0 V", max: limits.length === 1 ? `${limits[0]} (limit)` : "the net's limit", note: ir.nets.length ? ir.nets.map((n) => `${n.net} worst ${formatVolts(n.worstDrop)}`).join(" · ") : ir.summary },
    ...(worst ? { hotspot: { x: worst.worstAt.x, y: worst.worstAt.y, text: `Worst IR drop: ${worst.net} ${formatVolts(worst.worstDrop)}${worst.worstAt.device ? ` at ${worst.worstAt.device}` : ""}` } } : {}),
    over: entries.filter((e) => e.over).length,
  };
}

/** Electromigration: each wire's current density and each via cluster's current per cut, as a share of the limit. */
export function emOverlay(em: EmReport, layout: LayoutCell): Overlay {
  const at = boxes(layout);
  const entries: OverlayEntry[] = [];
  for (const s of Object.values(em.shapes)) {
    const box = at.get(s.shape);
    if (!box || s.limit === undefined) continue;
    entries.push({ id: s.shape, box, t: Math.min(1, s.utilization), over: s.utilization > 1, color: heatColor(s.utilization), text: `${s.layer} on ${s.net}: ${num(s.density)} mA/µm, ${pct(s.utilization)} of ${num(s.limit)} mA/µm${s.limitFrom === "generic" ? " (generic limit)" : ""}` });
  }
  for (const v of em.vias) {
    if (v.limit === undefined) continue;
    const ids = v.shapes.length ? v.shapes : [];
    const text = `${v.layer} cluster (${v.cuts} cut${v.cuts === 1 ? "" : "s"}) on ${v.net}: ${num(v.perCut)} mA in the busiest cut, ${pct(v.utilization)} of ${num(v.limit)} mA/cut${v.limitFrom === "generic" ? " (generic limit)" : ""}`;
    if (!ids.length) entries.push({ id: v.id, box: v.box, t: Math.min(1, v.utilization), over: v.utilization > 1, color: heatColor(v.utilization), text });
    for (const id of ids) {
      const box = at.get(id) ?? v.box;
      entries.push({ id, box, t: Math.min(1, v.utilization), over: v.utilization > 1, color: heatColor(v.utilization), text });
    }
  }
  const w = em.worst;
  return {
    kind: "em",
    title: "EM current density",
    entries,
    legend: { min: "0", max: "100 % of limit", note: em.source },
    ...(w ? { hotspot: { x: w.x, y: w.y, text: `Worst EM: ${w.layer} on ${w.net}, ${pct(w.utilization)} of its limit` } } : {}),
    over: entries.filter((e) => e.over).length,
  };
}

/** Parasitic impact: each net's wiring coloured by how far its parasitics alone move a spec. */
export function impactOverlay(rows: NetImpactRow[], layout: LayoutCell): Overlay {
  const flat = flattenLayout(layout);
  const netOf = extractLayout(flat).netOfShape;
  const byNet = new Map(rows.map((r) => [r.net.toLowerCase(), r]));
  const max = Math.max(1e-12, ...rows.map((r) => r.worstPct));
  const entries: OverlayEntry[] = [];
  let topEntry: OverlayEntry | undefined;
  for (const s of flat.shapes) {
    if (s.layer === "BOUNDARY" || s.layer === "NWELL") continue;
    const net = netOf.get(s.id) ?? s.net;
    const r = net ? byNet.get(net.toLowerCase()) : undefined;
    if (!r) continue;
    const t = r.worstPct / max;
    const e: OverlayEntry = { id: s.id, box: { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }, t, over: false, color: heatColor(t), text: `${r.net}: ${r.worstSpec ? `${r.worstSpec} moves ${pct(r.worstPct)}` : "no spec moves"} · C ${formatParasitic(r.c + r.cc, "F")} · R ${formatParasitic(r.r, "Ω")}` };
    entries.push(e);
    if (r === rows[0] && !topEntry) topEntry = e;
  }
  const top = rows[0];
  return {
    kind: "impact",
    title: "Parasitic impact",
    entries,
    legend: { min: "0 %", max: `${pct(max)} (worst net)`, note: rows.length ? `Each net's parasitics alone, ${rows.length} nets ranked` : "Rank the nets by spec impact first" },
    ...(top?.worstSpec && topEntry ? { hotspot: { x: (topEntry.box.x1 + topEntry.box.x2) / 2, y: (topEntry.box.y1 + topEntry.box.y2) / 2, text: `Most impact: ${top.net} (${top.worstSpec})` } } : {}),
    over: 0,
  };
}

/** The overlay entry under a point: the smallest box that holds it. */
export function overlayHit(o: Overlay | null, x: number, y: number): OverlayEntry | null {
  if (!o) return null;
  let best: OverlayEntry | null = null, area = Infinity;
  for (const e of o.entries) {
    if (x < e.box.x1 || x > e.box.x2 || y < e.box.y1 || y > e.box.y2) continue;
    const a = (e.box.x2 - e.box.x1) * (e.box.y2 - e.box.y1);
    if (a < area) {
      area = a;
      best = e;
    }
  }
  return best;
}

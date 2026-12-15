// Layer density: how much of the chip (and of every density window) each layer covers, against
// the limits the PDK package gives (`layout.density`). The foundry decks check this at the chip
// level; this estimate needs no tools, so the layout workspace shows it live and says what to do.
// Pure: PDK-agnostic (the limits and the fill shapes come from the package).

import type { Pdk, PdkDensityRule } from "./pdk.ts";
import { SpatialIndex, bboxOf, flattenLayout, rectilinearView, refBoxOf } from "./layout-spatial.ts";
import { LAYER, isLayer, type Box, type LayerName, type LayoutCell, type LayoutRect } from "./layout-types.ts";
import { foundryCellGeometry } from "./gds-import.ts";

export interface DensityLayer {
  layer: LayerName;
  /** "Metal 1 (Metal1)". */
  title: string;
  rule?: string;
  min?: number;
  max?: number;
  /** Covered share of the whole chip area (0..1). */
  global: number;
  /** Least and most covered window (the chip itself when it is smaller than one window). */
  low: number;
  high: number;
  windows: number;
  /** Covered by dummy fill (0..1 of the chip). */
  fill: number;
  /** The package describes dummy fill for this layer. */
  canFill: boolean;
}

export interface DensityFinding {
  id: string;
  layer: LayerName;
  rule: string;
  bound: "min" | "max";
  density: number;
  limit: number;
  bbox: Box;
  message: string;
  fix: string;
}

export interface DensityReport {
  /** The chip area the shares are taken of (the cell boundary). */
  area: Box;
  layers: DensityLayer[];
  findings: DensityFinding[];
  summary: string;
}

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

/** Area covered by the union of `boxes` inside `clip`, nm² (sweep over x, merged y intervals). */
export function unionArea(boxes: Box[], clip: Box): number {
  const bs = boxes
    .map((b) => ({ x1: Math.max(b.x1, clip.x1), y1: Math.max(b.y1, clip.y1), x2: Math.min(b.x2, clip.x2), y2: Math.min(b.y2, clip.y2) }))
    .filter((b) => b.x2 > b.x1 && b.y2 > b.y1);
  if (!bs.length) return 0;
  const xs = [...new Set(bs.flatMap((b) => [b.x1, b.x2]))].sort((a, b) => a - b);
  let area = 0;
  for (let i = 0; i + 1 < xs.length; i++) {
    const xa = xs[i], xb = xs[i + 1];
    const spans = bs.filter((b) => b.x1 <= xa && b.x2 >= xb).map((b) => [b.y1, b.y2] as [number, number]).sort((a, b) => a[0] - b[0]);
    let covered = 0, cur: [number, number] | null = null;
    for (const s of spans) {
      if (!cur || s[0] > cur[1]) {
        if (cur) covered += cur[1] - cur[0];
        cur = [s[0], s[1]];
      } else cur[1] = Math.max(cur[1], s[1]);
    }
    if (cur) covered += cur[1] - cur[0];
    area += covered * (xb - xa);
  }
  return area;
}

/** The chip area of a layout: its cell boundary, else its bounding box. */
export function chipArea(layout: LayoutCell): Box {
  const b = layout.shapes.filter((s) => s.layer === "BOUNDARY");
  return b.length ? bboxOf(b) : layout.bbox;
}

/**
 * A square die of `side` nm centred on the layout (on a 1 µm grid), or the cell's own area when it is
 * larger: the chip area to fill and check when the cell stands for the whole chip.
 */
export function dieAround(layout: LayoutCell, side: number): Box {
  const a = chipArea(layout);
  const s = Math.max(side, a.x2 - a.x1, a.y2 - a.y1);
  const cx = Math.round((a.x1 + a.x2) / 2000) * 1000, cy = Math.round((a.y1 + a.y2) / 2000) * 1000;
  const h = Math.ceil(s / 2000) * 1000;
  return { x1: cx - h, y1: cy - h, x2: cx + h, y2: cy + h };
}

/** The layers a PDK package gives density limits for, with their rules. */
export function densityRules(pdk: Pdk): [LayerName, PdkDensityRule][] {
  return Object.entries(pdk.layout?.density ?? {}).filter((e): e is [LayerName, PdkDensityRule] => isLayer(e[0]));
}

function layerTitle(pdk: Pdk, l: LayerName) {
  const m = pdk.layout?.layers[l];
  return m ? `${LAYER[l].label} (${m.name})` : LAYER[l].label;
}

/**
 * Windows of `size` stepped by `step` (default half a window) over `area`, the last row and column
 * flush with its far edges; without a size, the area itself (a global limit).
 */
export function windowsOver(area: Box, size: number | undefined, step = (size ?? 0) / 2): Box[] {
  const w = area.x2 - area.x1, h = area.y2 - area.y1;
  if (!size || (w <= size && h <= size)) return [area];
  const starts = (lo: number, span: number) => {
    if (span <= size) return [lo];
    const out: number[] = [];
    for (let x = lo; x + size < lo + span; x += step) out.push(x);
    out.push(lo + span - size);
    return out;
  };
  const out: Box[] = [];
  for (const x of starts(area.x1, w)) for (const y of starts(area.y1, h)) out.push({ x1: x, y1: y, x2: Math.min(x + size, area.x2), y2: Math.min(y + size, area.y2) });
  return out;
}

const viewCache = new WeakMap<LayoutCell, WeakMap<Pdk, LayoutCell>>();

/**
 * The layout as the density decks see it: flattened, in rectangles, with each placed foundry cell
 * (pads, corners, fillers, the seal ring, fixed device cells) as its real geometry from the
 * installed GDS instead of the keep-out boxes that stand for it. A foundry cell whose file is not
 * loaded keeps its keep-out boxes (an over-estimate). Other keep-outs (an RF coil's) are no mask.
 */
export function densityView(layout: LayoutCell, pdk: Pdk): LayoutCell {
  let byPdk = viewCache.get(layout);
  const hit = byPdk?.get(pdk);
  if (hit) return hit;
  const flat = rectilinearView(flattenLayout(layout));
  const missing: Box[] = [];
  const shapes: LayoutRect[] = [];
  for (const o of flat.opaque ?? []) {
    const g = foundryCellGeometry(pdk, o.foundry);
    if (!g) {
      missing.push(o.bbox);
      continue;
    }
    for (const s of g.shapes) if (s.layer !== "BOUNDARY") shapes.push({ id: `${o.id}/${s.id}`, layer: s.layer, ...refBoxOf(o, s) });
  }
  const touches = (s: Box, b: Box) => s.x1 < b.x2 && s.x2 > b.x1 && s.y1 < b.y2 && s.y2 > b.y1;
  const own = flat.shapes.filter((s) => s.role !== "keepout" || missing.some((b) => touches(s, b)));
  const view = { ...flat, shapes: [...own, ...shapes] };
  if (!byPdk) {
    byPdk = new WeakMap();
    viewCache.set(layout, byPdk);
  }
  byPdk.set(pdk, view);
  return view;
}

/**
 * The density of every layer the package gives limits for, over the chip and over each window,
 * with a finding (and its fix) for each limit a layer misses.
 */
export function densityReport(layout: LayoutCell, pdk: Pdk, opts: { area?: Box } = {}): DensityReport {
  const flat = densityView(layout, pdk);
  const area = opts.area ?? chipArea(flat);
  const chip = Math.max(1, (area.x2 - area.x1) * (area.y2 - area.y1));
  const layers: DensityLayer[] = [];
  const findings: DensityFinding[] = [];
  // RF keep-outs (an inductor's, a line's, a package inductor's IND marker): fill stays out of them.
  // (the density view leaves keep-outs out, so they are read from the layout itself).
  const rfIndex = new SpatialIndex(flattenLayout(layout).shapes.filter((s) => (s.role === "keepout" || s.layer === "IND") && isLayer(s.layer) && LAYER[s.layer].kind === "marker"));
  const mostlyRf = (b: Box) => unionArea(rfIndex.query(b), b) > 0.5 * (b.x2 - b.x1) * (b.y2 - b.y1);
  for (const [layer, r] of densityRules(pdk)) {
    const shapes = flat.shapes.filter((s) => s.layer === layer);
    const fills = shapes.filter((s) => s.role === "fill");
    const index = new SpatialIndex(shapes);
    const covered = (b: Box) => unionArea(index.query(b), b) / Math.max(1, (b.x2 - b.x1) * (b.y2 - b.y1));
    const global = unionArea(shapes, area) / chip;
    const wins = windowsOver(area, r.window, r.step);
    let low = Infinity, high = -Infinity;
    const title = layerTitle(pdk, layer);
    const rule = r.rule ?? `${layer} density`;
    const canFill = !!r.fill;
    for (const w of wins) {
      const d = wins.length === 1 ? global : covered(w);
      low = Math.min(low, d);
      high = Math.max(high, d);
      const where = wins.length === 1 ? "the cell" : `the ${((w.x2 - w.x1) / 1000).toFixed(0)} × ${((w.y2 - w.y1) / 1000).toFixed(0)} µm window at (${(w.x1 / 1000).toFixed(0)}, ${(w.y1 / 1000).toFixed(0)}) µm`;
      if (r.min !== undefined && d < r.min - 1e-9)
        findings.push({
          id: `density${findings.length + 1}`, layer, rule, bound: "min", density: d, limit: r.min, bbox: w,
          message: `${title} covers ${pct(d)} of ${where}; the foundry needs at least ${pct(r.min)} (${rule}).`,
          fix: mostlyRf(w)
            ? `An RF device's keep-out covers most of ${where}, and fill stays out of it (it would lower the device's Q). The limits are the chip's: check the chip that places this cell, or give a die around it, where fill goes round the device.`
            : canFill
            ? `Run Fill to add dummy ${LAYER[layer].label}, or draw more ${LAYER[layer].label} here; then check the density again.`
            : `Draw more ${LAYER[layer].label} here (wider supply straps, or the foundry's own fill cells; the ${pdk.manifest.name} package describes no fill for this layer), then check the density again.`,
        });
      if (r.max !== undefined && d > r.max + 1e-9)
        findings.push({
          id: `density${findings.length + 1}`, layer, rule, bound: "max", density: d, limit: r.max, bbox: w,
          message: `${title} covers ${pct(d)} of ${where}; the foundry allows at most ${pct(r.max)} (${rule}).`,
          fix: `Remove dummy fill here (Layout → Remove fill), or slot or narrow the wide ${LAYER[layer].label} shapes; then check the density again.`,
        });
    }
    layers.push({ layer, title, rule: r.rule, min: r.min, max: r.max, global, low, high, windows: wins.length, fill: unionArea(fills, area) / chip, canFill });
  }
  const summary = !layers.length
    ? `The ${pdk.manifest.name} package gives no density limits; add a "density" section to its layout (docs/pdk-package-format.md) to check them here.`
    : findings.length
      ? `Density: ${findings.length} window${findings.length === 1 ? "" : "s"} out of limits on ${[...new Set(findings.map((f) => LAYER[f.layer].label))].join(", ")}.`
      : `Density: every layer within its limits (${layers.length} layer${layers.length === 1 ? "" : "s"} checked).`;
  return { area, layers, findings, summary };
}


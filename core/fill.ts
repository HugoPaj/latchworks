// Dummy fill: squares on the layers the PDK package describes fill for (`layout.density.<layer>.fill`),
// kept `keepout` from the drawn shapes of their layer (and from the other layers and the device masks,
// such as a resistor's marker, the package names),
// `spacing` from each other, inside the chip area, until the layer meets its density limits.
// Fill shapes carry no net (role "fill"): extraction leaves them out, so LVS does not change, and
// GDS export writes them on the foundry's fill datatype. A shape with role "keepout" (an RF
// inductor's magnetic keep-out) blocks fill on its layer, or on every layer when it is drawn on a
// marker layer. Pure: PDK-agnostic.

import type { Pdk } from "./pdk.ts";
import { chipArea, densityReport, densityRules, densityView, unionArea, windowsOver, type DensityReport } from "./density.ts";
import { SpatialIndex, bboxOf, flattenLayout, grow, overlaps, refBoxOf } from "./layout-spatial.ts";
import { foundryCellGeometry } from "./gds-import.ts";
import { derivedMaskShapes } from "./layout-gds.ts";
import { LAYER, newShapeId, oversizeProblem, type Box, type LayerName, type LayoutCell, type LayoutRect } from "./layout-types.ts";

export interface FillOptions {
  /** Only these layers (default: every layer the package describes fill for). */
  layers?: LayerName[];
  /** The chip area to fill; the cell boundary is moved out to it. Default: the cell boundary. */
  area?: Box;
}

export interface FillResult {
  layout: LayoutCell;
  /** Squares added per layer. */
  added: Partial<Record<LayerName, number>>;
  before: DensityReport;
  after: DensityReport;
  /** One sentence per layer that fill could not bring into its limits, with what to do. */
  notes: string[];
  summary: string;
}

/** The cell without its dummy fill (on the given layers, or all). */
export function removeFill(layout: LayoutCell, layers?: LayerName[]): LayoutCell {
  return { ...layout, shapes: layout.shapes.filter((s) => s.role !== "fill" || (layers && !layers.includes(s.layer))) };
}

/** Fill the chip area of a layout so each layer meets the package's density limits, keeping every drawn shape clear. */
export function addFill(layout: LayoutCell, pdk: Pdk, opts: FillOptions = {}): FillResult {
  const rules = densityRules(pdk).filter(([l, r]) => r.fill && (!opts.layers || opts.layers.includes(l)));
  let cell = removeFill(layout, rules.map(([l]) => l));
  const oversized = oversizeProblem(layout.name, opts.area ?? chipArea(cell));
  if (oversized) throw new Error(oversized);
  if (opts.area) {
    const a = opts.area;
    const shapes = cell.shapes.filter((s) => s.layer !== "BOUNDARY");
    shapes.push({ id: newShapeId(), layer: "BOUNDARY", ...a, role: "cell" });
    cell = { ...cell, shapes, bbox: bboxOf([cell.bbox, a]) };
  }
  const before = densityReport(cell, pdk);
  const area = chipArea(cell);
  const grid = pdk.layout?.grid && pdk.layout.grid > 0 ? pdk.layout.grid : 5;
  const snap = (v: number) => Math.ceil(v / grid) * grid;
  const added: Partial<Record<LayerName, number>> = {};
  const notes: string[] = [];
  const shapes = [...cell.shapes];
  // FEOL first: poly fill keeps clear of active fill, metals of nothing but their own layer.
  const order: LayerName[] = ["DIFF", "POLY", "MET1", "MET2", "MET3", "MET4", "MET5", "TOPMETAL1", "TOPMETAL2"];
  rules.sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
  // Placed foundry cells that are not devices (a pad ring's pads, corners and fillers) whose real
  // geometry is installed: metal fill keeps clear of their metal instead of their whole box, so the
  // ring's empty metal (an I/O library's corners and fillers carry no Metal 2) can be filled.
  const open = (flattenLayout(cell).opaque ?? []).filter((o) => !o.foundry.drawn && !o.foundry.device).flatMap((o) => {
    const g = foundryCellGeometry(pdk, o.foundry);
    return g ? [{ prefix: `${o.id}/`, place: o, shapes: g.shapes }] : [];
  });
  const devices = (flattenLayout(cell).opaque ?? []).filter((o) => o.foundry.device);
  // How much of the area an RF device's keep-out takes (no fill of any layer goes there): a cell that
  // is mostly an inductor cannot meet the limits on its own, which are the chip's.
  const rfKeep = flattenLayout(cell).shapes.filter((s) => (s.role === "keepout" || s.layer === "IND") && LAYER[s.layer].kind === "marker");
  const rfShare = rfKeep.length ? unionArea(rfKeep, area) / ((area.x2 - area.x1) * (area.y2 - area.y1)) : 0;
  // The masks the package writes around devices (a resistor's RES_MK), which some fill keeps clear of.
  const masks = rules.some(([, r]) => r.fill?.keepoutMasks) && pdk.layout ? derivedMaskShapes(flattenLayout(cell), pdk.layout) : [];
  for (const [layer, r] of rules) {
    const f = r.fill!;
    const flat = flattenLayout({ ...cell, shapes }).shapes;
    const keep: Box[] = [];
    for (const m of masks) if (f.keepoutMasks?.[m.name] !== undefined) keep.push(grow(m.box, f.keepoutMasks[m.name]));
    const metal = LAYER[layer].kind === "metal";
    if (metal) for (const o of open) for (const s of o.shapes) if (s.layer === layer) keep.push(grow(refBoxOf(o.place, s), f.keepout));
    // Placed foundry device cells (bipolar transistors): the package's clearance from their outline.
    if (f.deviceCellKeepout !== undefined) for (const o of devices) keep.push(grow(o.bbox, f.deviceCellKeepout));
    for (const s of flat) {
      // An RF keep-out (an inductor's, a transformer's, a line's) on a marker layer (GUARD,
      // BOUNDARY), or a package inductor's IND marker: no fill of any layer inside it. On a mask
      // layer it blocks that layer's fill.
      if ((s.role === "keepout" || s.layer === "IND") && LAYER[s.layer].kind === "marker") {
        keep.push(grow(s, f.spacing));
        continue;
      }
      // An open foundry cell's metal keep-out box gives way to its real metal (above).
      if (metal && s.layer === layer && s.role === "keepout" && open.some((o) => s.id.startsWith(o.prefix))) continue;
      if (s.layer === layer) keep.push(grow(s, s.role === "fill" ? f.spacing : f.keepout));
      // Other layers' fill is no obstacle (the foundries space fill from drawn shapes only).
      const extra = s.role === "fill" ? undefined : f.keepoutLayers?.[s.layer];
      if (extra !== undefined) keep.push(grow(s, extra));
    }
    const blocked = new SpatialIndex(keep);
    // What covers the layer already: drawn shapes and the foundry cells' real geometry (not their keep-out).
    const drawn = densityView({ ...cell, shapes }, pdk).shapes.filter((s) => s.layer === layer);
    const chip = (area.x2 - area.x1) * (area.y2 - area.y1);
    let covered = unionArea(drawn, area);
    const h = f.height ?? f.size;
    const px = snap(f.size + f.spacing), py = snap(h + f.spacing);
    const margin = snap(f.edge ?? f.spacing / 2);
    const nx = Math.floor((area.x2 - area.x1 - 2 * margin + f.spacing) / px), ny = Math.floor((area.y2 - area.y1 - 2 * margin + f.spacing) / py);
    // Centre the array in the chip, then take every free site; stop short of the layer's maximum.
    const x0 = snap(area.x1 + (area.x2 - area.x1 - (nx * px - f.spacing)) / 2), y0 = snap(area.y1 + (area.y2 - area.y1 - (ny * py - f.spacing)) / 2);
    // Fill each window toward just under its maximum: a margin of 5 % of the chip, or half the
    // window between the limits when they are closer than that, so the target stays inside [min, max].
    const target = r.max !== undefined ? r.max - Math.min(0.05, Math.max(0, r.max - (r.min ?? 0)) / 2) : Infinity;
    const wins = windowsOver(area, r.window, r.step);
    const winIx = new SpatialIndex(wins.map((w, k) => ({ ...w, k })));
    const winCovered = wins.map((w) => unionArea(drawn, w));
    const winArea = wins.map((w) => (w.x2 - w.x1) * (w.y2 - w.y1));
    const clip = (a: Box, b: Box) => Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) * Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
    const sites: Box[] = [];
    if (f.over) {
      // A stripe across each fill shape of the other layer, past both its ends.
      const oh = snap(f.overhang ?? 0);
      for (const o of shapes) if (o.layer === f.over && o.role === "fill") {
        // Without a height the fill covers the other fill shape whole, `overhang` past every side.
        if (f.height === undefined) {
          sites.push(grow(o, oh));
          continue;
        }
        const yc = Math.round((o.y1 + o.y2) / 2 / grid) * grid;
        sites.push({ x1: o.x1 - oh, y1: yc - Math.floor(h / 2 / grid) * grid, x2: o.x2 + oh, y2: yc - Math.floor(h / 2 / grid) * grid + h });
      }
    } else for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) sites.push({ x1: x0 + i * px, y1: y0 + j * py, x2: x0 + i * px + f.size, y2: y0 + j * py + h });
    // A checkerboard order first keeps a thinned fill even across the chip.
    const ordered = [...sites.filter((_, k) => (k + Math.floor(k / Math.max(1, nx))) % 2 === 0), ...sites.filter((_, k) => (k + Math.floor(k / Math.max(1, nx))) % 2 === 1)];
    let n = 0;
    for (const b of ordered) {
      // Per window: a site goes in where a window it touches is still under the target and none
      // it touches would go over it.
      const inWins = winIx.query(b).filter((w) => clip(w, b) > 0);
      if (!inWins.length) continue;
      if (!inWins.some((w) => winCovered[w.k] / winArea[w.k] < target)) continue;
      if (inWins.some((w) => (winCovered[w.k] + clip(w, b)) / winArea[w.k] > target)) continue;
      if (blocked.query(b).some((k) => overlaps(k, b))) continue;
      shapes.push({ id: newShapeId("f"), layer, ...b, role: "fill" } satisfies LayoutRect);
      covered += (b.x2 - b.x1) * (b.y2 - b.y1);
      for (const w of inWins) winCovered[w.k] += clip(w, b);
      n++;
    }
    added[layer] = n;
    const low = r.min !== undefined ? wins.filter((w, k) => winCovered[k] / winArea[k] < r.min!).length : 0;
    if (r.min !== undefined && covered / chip < r.min && rfShare > 0.5)
      notes.push(`${LAYER[layer].label}: fill reaches ${((covered / chip) * 100).toFixed(1)}%, short of ${(r.min * 100).toFixed(0)}% (${r.rule ?? "density"}): an RF device's keep-out covers ${(rfShare * 100).toFixed(0)}% of the area, and no fill goes there (it would lower the device's Q). The limits are the chip's: fill the chip that places this cell, around the device.`);
    else if (r.min !== undefined && covered / chip < r.min)
      notes.push(`${LAYER[layer].label}: fill reaches ${((covered / chip) * 100).toFixed(1)}%, short of ${(r.min * 100).toFixed(0)}% (${r.rule ?? "density"}): the drawn shapes and their keep-out leave too little room. Make the chip area larger, or draw wider ${LAYER[layer].label} straps, then fill again.`);
    else if (low)
      notes.push(`${LAYER[layer].label}: ${low} density window${low === 1 ? "" : "s"} stay below ${(r.min! * 100).toFixed(0)}% (${r.rule ?? "density"}) after fill: drawn shapes and their keep-out crowd them. Move or spread the shapes there, or draw ${LAYER[layer].label} straps in them, then fill again.`);
  }
  const out = { ...cell, shapes };
  const after = densityReport(out, pdk);
  const total = Object.values(added).reduce((a, b) => a + (b ?? 0), 0);
  const summary = !rules.length
    ? `The ${pdk.manifest.name} package describes no dummy fill; add "fill" to its layout density section (docs/pdk-package-format.md) to fill here.`
    : `Fill: ${total} dummy shape${total === 1 ? "" : "s"} on ${Object.entries(added).filter(([, v]) => v).map(([l]) => LAYER[l as LayerName].label).join(", ") || "no layer"}; ${after.findings.length ? `${after.findings.length} density finding${after.findings.length === 1 ? "" : "s"} left.` : "every layer within its density limits."}`;
  return { layout: out, added, before, after, notes, summary };
}

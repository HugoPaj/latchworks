// KLayout layer properties (.lyp) from a package's mask layers, so a GDS or OASIS file written here
// opens in KLayout with the layers named and coloured as in the layout editor. Pure: the package's
// `layout` section in, the XML text out. Each GDS layer/datatype the export can write gets one
// entry: drawn, pin and label purposes of every layout layer, the tie diffusion, the derived masks,
// the per-device masks and recognition texts, and the dummy fill. The foundry's own cells (a
// bipolar's GDS) bring layers of their own, which KLayout lists unnamed after these. The first name for a pair wins (a marker that is also a
// derived mask is listed once). KLayout's own palette of dither patterns is used (I0 solid …).

import { LAYER, isLayer, type LayerKind } from "./layout-types.ts";
import type { Pdk } from "./pdk.ts";

/** One layer entry of a .lyp file. */
export interface LypEntry {
  /** What KLayout shows: the package's name and purpose, with the GDS pair. */
  name: string;
  layer: number;
  datatype: number;
  /** CSS hex colour. */
  color: string;
  /** KLayout dither pattern index (`I<n>`). */
  dither: number;
  /** Pin and label purposes are drawn hollow with a thicker frame. */
  purpose: "drawing" | "pin" | "label" | "fill" | "mask";
}

// KLayout's built-in dither patterns by index (layDitherPattern.cc): 0 solid, 1 hollow, 2 dotted,
// 3 coarsely dotted, 5 lightly left-hatched, 9 lightly right-hatched, 13 lightly cross-hatched,
// 33 vertical, 38 horizontal.
const DITHER_BY_KIND: Record<LayerKind, number> = { well: 3, implant: 2, diff: 9, poly: 5, cut: 0, marker: 1, metal: 9 } as Record<LayerKind, number>;
const METAL_DITHER = [9, 5, 13, 38, 33, 9, 5, 13];
const HOLLOW = 1;
const OTHER_COLORS = ["#9a8c5a", "#5a8c9a", "#8c5a9a", "#9a5a6c", "#6c9a5a", "#5a6c9a", "#b08040", "#4080b0"];

/** Every GDS layer/datatype the package's export can write, with its name, colour and pattern. */
export function lypEntries(pdk: Pick<Pdk, "layout">): LypEntry[] {
  const pl = pdk.layout;
  if (!pl) return [];
  const out: LypEntry[] = [];
  const seen = new Set<string>();
  const add = (e: Omit<LypEntry, "name"> & { base: string }) => {
    const k = `${e.layer}/${e.datatype}`;
    if (seen.has(k)) return;
    seen.add(k);
    const { base, ...rest } = e;
    out.push({ name: `${base} ${k}`, ...rest });
  };
  let metals = 0;
  let other = 0;
  const nextOther = () => OTHER_COLORS[other++ % OTHER_COLORS.length];
  for (const [key, m] of Object.entries(pl.layers)) {
    const def = isLayer(key) ? LAYER[key] : undefined;
    const color = def?.color ?? nextOther();
    const dither = def?.kind === "metal" ? METAL_DITHER[metals++ % METAL_DITHER.length] : def ? (DITHER_BY_KIND[def.kind] ?? HOLLOW) : HOLLOW;
    add({ base: `${m.name}.drawing`, layer: m.gds[0], datatype: m.gds[1], color, dither: key === "BOUNDARY" ? HOLLOW : dither, purpose: "drawing" });
    if (m.pin) add({ base: `${m.name}.pin`, layer: m.pin[0], datatype: m.pin[1], color, dither: HOLLOW, purpose: "pin" });
    if (m.label) add({ base: `${m.name}.label`, layer: m.label[0], datatype: m.label[1], color, dither: HOLLOW, purpose: "label" });
  }
  if (pl.tap) add({ base: `${pl.tap.name}.drawing`, layer: pl.tap.gds[0], datatype: pl.tap.gds[1], color: LAYER.DIFF.color, dither: 13, purpose: "drawing" });
  for (const d of pl.derived ?? []) add({ base: d.name, layer: d.gds[0], datatype: d.gds[1], color: nextOther(), dither: HOLLOW, purpose: "mask" });
  for (const dev of Object.values(pl.devices ?? {})) {
    for (const l of dev.layers ?? []) add({ base: l.name, layer: l.gds[0], datatype: l.gds[1], color: nextOther(), dither: HOLLOW, purpose: "mask" });
    // A device's recognition text (a varactor's, an inductor's) goes on a text layer of its own.
    if (dev.text) add({ base: "text", layer: dev.text.gds[0], datatype: dev.text.gds[1], color: "#808080", dither: HOLLOW, purpose: "label" });
  }
  for (const [key, rule] of Object.entries(pl.density ?? {})) {
    if (!rule.fill) continue;
    const color = isLayer(key) ? LAYER[key].color : nextOther();
    add({ base: rule.fill.name, layer: rule.fill.gds[0], datatype: rule.fill.gds[1], color, dither: 2, purpose: "fill" });
  }
  return out.sort((a, b) => a.layer - b.layer || a.datatype - b.datatype);
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The package's layers as a KLayout layer properties file (`<package>.lyp`). */
export function klayoutLayerProperties(pdk: Pick<Pdk, "layout">): string {
  const L = ['<?xml version="1.0" encoding="utf-8"?>', "<layer-properties>"];
  for (const e of lypEntries(pdk)) {
    L.push(
      " <properties>",
      `  <frame-color>${e.color}</frame-color>`,
      `  <fill-color>${e.color}</fill-color>`,
      "  <frame-brightness>0</frame-brightness>",
      "  <fill-brightness>0</fill-brightness>",
      `  <dither-pattern>I${e.dither}</dither-pattern>`,
      "  <line-style/>",
      "  <valid>true</valid>",
      "  <visible>true</visible>",
      "  <transparent>false</transparent>",
      `  <width>${e.purpose === "pin" || e.purpose === "label" ? 2 : 1}</width>`,
      "  <marked>false</marked>",
      "  <xfill>false</xfill>",
      "  <animation>0</animation>",
      `  <name>${xml(e.name)}</name>`,
      `  <source>${e.layer}/${e.datatype}@1</source>`,
      " </properties>",
    );
  }
  L.push(" <name/>", "</layer-properties>", "");
  return L.join("\n");
}

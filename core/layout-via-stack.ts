// DRC-clean via stacks between any two layers of the layout stack (contact, vias, top vias),
// with pads sized to each layer's enclosure, width and area rules: used by the MIM capacitor
// generator, by routed segments and by the editing operations in layout-edit.ts.
// Pure; nothing here names a specific PDK.

import { newShapeId, type DrcRules, type LayerName, type LayoutRect } from "./layout-types.ts";

const VIA_STACK_ORDER: LayerName[] = ["POLY", "MET1", "MET2", "MET3", "MET4", "MET5", "TOPMETAL1", "TOPMETAL2"];
const CUT_BETWEEN: Record<string, LayerName> = {
  "DIFF|MET1": "CONT",
  "MET1|DIFF": "CONT",
  "POLY|MET1": "CONT",
  "MET1|POLY": "CONT",
  "MET1|MET2": "VIA1",
  "MET2|MET1": "VIA1",
  "MET2|MET3": "VIA2",
  "MET3|MET2": "VIA2",
  "MET3|MET4": "VIA3",
  "MET4|MET3": "VIA3",
  "MET4|MET5": "VIA4",
  "MET5|MET4": "VIA4",
  "MET5|TOPMETAL1": "TOPVIA1",
  "TOPMETAL1|MET5": "TOPVIA1",
  "TOPMETAL1|TOPMETAL2": "TOPVIA2",
  "TOPMETAL2|TOPMETAL1": "TOPVIA2",
};

export function layerIndexInStack(layer: LayerName): number {
  if (layer === "DIFF") return 0;
  return VIA_STACK_ORDER.indexOf(layer);
}

/** Appends a DRC-clean via stack connecting `fromLayer` to `toLayer` centered at `(x, y)`. */
export function pushViaStack(
  added: LayoutRect[],
  x: number,
  y: number,
  fromLayer: LayerName,
  toLayer: LayerName,
  net: string,
  rules: DrcRules,
  gridNm: number,
) {
  if (fromLayer === toLayer) return;
  const a = layerIndexInStack(fromLayer);
  const b = layerIndexInStack(toLayer);
  if (a < 0 || b < 0 || a === b) return;
  const dir = a < b ? 1 : -1;
  const lam = rules.lambda;

  const padHalfFor = (layer: LayerName, cutLayer: LayerName, cutHalf: number): number => {
    // A square pad: the larger "ends" enclosure on every side satisfies two-sided rules too.
    let enc = 0, found = false;
    for (const r of rules.minEnclosure) {
      if (r.inner !== cutLayer || !r.outer.includes(layer) || r.only || (r.where && r.where !== layer)) continue;
      enc = Math.max(enc, r.value, r.ends ?? 0);
      found = true;
    }
    if (!found) enc = lam;
    const minW = rules.minWidth[layer] ?? 3 * lam;
    const minA = rules.minArea[layer] ?? 0;
    const need = Math.max(cutHalf + enc, minW / 2, Math.sqrt(minA) / 2);
    return Math.ceil(need / gridNm) * gridNm;
  };

  for (let i = a; i !== b; i += dir) {
    const l1 = i === 0 && fromLayer === "DIFF" ? "DIFF" : VIA_STACK_ORDER[i];
    const nextIdx = i + dir;
    const l2 = nextIdx === 0 && toLayer === "DIFF" ? "DIFF" : VIA_STACK_ORDER[nextIdx];
    const cut = CUT_BETWEEN[`${l1}|${l2}`];
    if (!cut) continue;
    const cutW = rules.cutSize?.[cut] ?? rules.minWidth[cut] ?? 2 * lam;
    const cutLo = Math.floor(cutW / 2 / gridNm) * gridNm;
    const cutHi = cutW - cutLo;
    const cutHalf = Math.max(cutLo, cutHi);
    const p1 = padHalfFor(l1, cut, cutHalf);
    const p2 = padHalfFor(l2, cut, cutHalf);
    added.push({ id: newShapeId("r"), layer: l1, x1: x - p1, y1: y - p1, x2: x + p1, y2: y + p1, net, role: "via" });
    added.push({ id: newShapeId("v"), layer: cut, x1: x - cutLo, y1: y - cutLo, x2: x + cutHi, y2: y + cutHi, net, role: cut === "CONT" ? "contact" : "via" });
    added.push({ id: newShapeId("r"), layer: l2, x1: x - p2, y1: y - p2, x2: x + p2, y2: y + p2, net, role: "via" });
  }
}

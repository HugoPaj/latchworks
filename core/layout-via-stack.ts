// DRC-clean via stacks between any two layers of the layout stack (contact, vias, top vias),
// with pads sized to each layer's enclosure, width and area rules: used by the MIM capacitor
// generator, by routed segments and by the editing operations in layout-edit.ts.
// Pure; nothing here names a specific PDK.

import { cutCountProblem, newShapeId, type DrcRules, type LayerName, type LayoutRect } from "./layout-types.ts";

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

export interface ViaStackOptions {
  /**
   * Width (and height) of the wire the stack joins, in nm. When it is wide enough for more than
   * one cut, every level gets an N x M array of exact-size cuts at the PDK's cut spacing, with
   * pads that cover the wire end and keep the enclosure on every side.
   */
  width?: number;
  height?: number;
}

/** The cut layer joining two adjacent layers of the via stack, if any. */
export function cutBetween(a: LayerName, b: LayerName): LayerName | undefined {
  return CUT_BETWEEN[`${a}|${b}`];
}

/** The enclosure a pad on `layer` needs around a `cut` (the larger "ends" value on every side). */
function viaEnclosure(rules: DrcRules, layer: LayerName, cut: LayerName): number {
  let enc = 0, found = false;
  for (const r of rules.minEnclosure) {
    if (r.inner !== cut || !r.outer.includes(layer) || r.only || (r.where && r.where !== layer)) continue;
    enc = Math.max(enc, r.value, r.ends ?? 0);
    found = true;
  }
  return found ? enc : rules.lambda;
}

/**
 * How many cuts fit across `span` nm with each pad keeping `enc` around them: at least one.
 * `pitch` is cut size plus the cut spacing.
 */
export function cutsAcross(span: number, cut: number, pitch: number, enc: number): number {
  return Math.max(1, Math.floor((span - 2 * enc - cut) / pitch) + 1);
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
  opts: ViaStackOptions = {},
) {
  if (fromLayer === toLayer) return;
  const a = layerIndexInStack(fromLayer);
  const b = layerIndexInStack(toLayer);
  if (a < 0 || b < 0 || a === b) return;
  const dir = a < b ? 1 : -1;
  const lam = rules.lambda;
  const ceilG = (v: number) => Math.ceil(v / gridNm) * gridNm;

  const padHalfFor = (layer: LayerName, cutLayer: LayerName, cutHalf: number): number => {
    // A square pad: the larger "ends" enclosure on every side satisfies two-sided rules too.
    const enc = viaEnclosure(rules, layer, cutLayer);
    const minW = rules.minWidth[layer] ?? 3 * lam;
    const minA = rules.minArea[layer] ?? 0;
    const need = Math.max(cutHalf + enc, minW / 2, Math.sqrt(minA) / 2);
    return ceilG(need);
  };

  const wireW = opts.width && opts.width > 0 ? opts.width : 0;
  const wireH = opts.height && opts.height > 0 ? opts.height : wireW;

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
    // A wide wire: as many cuts as fit inside the wire with both pads' enclosure.
    const enc = Math.max(viaEnclosure(rules, l1, cut), viaEnclosure(rules, l2, cut));
    const pitch = cutW + ceilG(rules.minSpacing[cut] ?? cutW);
    const nx = wireW ? cutsAcross(wireW, cutW, pitch, enc) : 1;
    const ny = wireH ? cutsAcross(wireH, cutW, pitch, enc) : 1;
    const many = cutCountProblem(nx, ny);
    if (many) throw new Error(many);
    if (nx === 1 && ny === 1) {
      const wl = wireW ? Math.max(Math.floor(wireW / 2 / gridNm) * gridNm, 0) : 0;
      const wh = wireW ? wireW - wl : 0;
      const hl = wireH ? Math.max(Math.floor(wireH / 2 / gridNm) * gridNm, 0) : 0;
      const hh = wireH ? wireH - hl : 0;
      const pad = (layer: LayerName, p: number): LayoutRect => ({ id: newShapeId("r"), layer, x1: x - Math.max(p, wl), y1: y - Math.max(p, hl), x2: x + Math.max(p, wh), y2: y + Math.max(p, hh), net, role: "via" });
      added.push(pad(l1, p1));
      added.push({ id: newShapeId("v"), layer: cut, x1: x - cutLo, y1: y - cutLo, x2: x + cutHi, y2: y + cutHi, net, role: cut === "CONT" ? "contact" : "via" });
      added.push(pad(l2, p2));
      continue;
    }
    // The array, centred on (x, y) on the grid; the pads cover the array with the enclosure and the wire end.
    const spanX = (nx - 1) * pitch + cutW, spanY = (ny - 1) * pitch + cutW;
    const x0 = x - Math.floor(spanX / 2 / gridNm) * gridNm;
    const y0 = y - Math.floor(spanY / 2 / gridNm) * gridNm;
    const cuts: LayoutRect[] = [];
    for (let ix = 0; ix < nx; ix++)
      for (let iy = 0; iy < ny; iy++) {
        const cx1 = x0 + ix * pitch, cy1 = y0 + iy * pitch;
        cuts.push({ id: newShapeId("v"), layer: cut, x1: cx1, y1: cy1, x2: cx1 + cutW, y2: cy1 + cutW, net, role: cut === "CONT" ? "contact" : "via" });
      }
    const wl = Math.floor(wireW / 2 / gridNm) * gridNm, hl = Math.floor(wireH / 2 / gridNm) * gridNm;
    const padFor = (layer: LayerName, p: number): LayoutRect => {
      const e = ceilG(viaEnclosure(rules, layer, cut));
      return {
        id: newShapeId("r"),
        layer,
        x1: Math.min(x0 - e, x - wl, x - p),
        y1: Math.min(y0 - e, y - hl, y - p),
        x2: Math.max(x0 + spanX + e, x - wl + wireW, x + p),
        y2: Math.max(y0 + spanY + e, y - hl + wireH, y + p),
        net,
        role: "via",
      };
    };
    added.push(padFor(l1, p1), ...cuts, padFor(l2, p2));
  }
}

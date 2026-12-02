// The process stackup the RF tools work with: the package's `layout.stackup` (substrate,
// dielectric, per-metal height, thickness and conductivity) or, for a package without one, a
// generic stack made from its metals and their sheet resistance; the metals an RF cell is drawn
// on (thick top metals first); and the skin effect. Pure; nothing here names a specific PDK.

import type { Pdk, PdkStackup, PdkStackupLayer } from "./pdk.ts";
import { LAYER, METAL_STACK, type LayerName } from "./layout-types.ts";

export const MU0 = 4e-7 * Math.PI;
export const EPS0 = 8.8541878128e-12;
export const C0 = 299792458;

/** The metals the package draws, bottom to top. */
export function rfMetalStack(pdk: Pdk): LayerName[] {
  const pl = pdk.layout;
  const metals = METAL_STACK.filter((l) => !pl || pl.layers[l]);
  return metals.length ? metals : ["MET1", "MET2", "MET3"];
}

/** The metals RF cells use, top first: [top, the one below it, the one below that, ...]. */
export function rfMetalsTopDown(pdk: Pdk): LayerName[] {
  return [...rfMetalStack(pdk)].reverse();
}

/** Sheet resistance of a layer (Ω/□): the package's parasitics, else the generic table. */
export function layerSheetRes(pdk: Pdk, layer: LayerName): number {
  return pdk.layout?.parasitics?.layers[layer]?.sheetRes ?? LAYER[layer].sheetRes ?? 0.05;
}

/** Resistance of one cut of a via layer (Ω). */
export function layerCutRes(pdk: Pdk, layer: LayerName): number {
  return pdk.layout?.parasitics?.layers[layer]?.cutRes ?? LAYER[layer].cutRes ?? 2;
}

/** Area and fringe capacitance of a layer to the substrate (aF/µm², aF/µm). */
export function layerSubstrateCap(pdk: Pdk, layer: LayerName): { area: number; fringe: number } {
  const p = pdk.layout?.parasitics?.layers[layer];
  return { area: p?.areaCap ?? LAYER[layer].areaCap ?? 10, fringe: p?.fringeCap ?? LAYER[layer].fringeCap ?? 30 };
}

export interface RfStackup extends PdkStackup {
  /** True when the package has no stackup and generic numbers stand in. */
  generic: boolean;
}

/** The package's stackup, or a generic one (1.2 µm per level, thick top two) from its metals and sheet resistances. */
export function stackupOf(pdk: Pdk): RfStackup {
  const s = pdk.layout?.stackup;
  if (s && Object.keys(s.layers ?? {}).length) return { ...s, generic: false };
  const metals = rfMetalStack(pdk);
  const layers: Record<string, PdkStackupLayer> = {};
  let z = 0.8;
  metals.forEach((m, i) => {
    const t = i >= metals.length - 2 && metals.length > 3 ? 2 : 0.5;
    layers[m] = { zUm: z, thicknessUm: t, conductivitySm: 1 / (layerSheetRes(pdk, m) * t * 1e-6) };
    z += t + 0.8;
  });
  return { substrate: { thicknessUm: 250, er: 11.9, resistivityOhmCm: 10 }, oxideEr: 4.0, layers, generic: true, source: "generic stack (the package has no layout.stackup)" };
}

/** One layer of the stackup (generic numbers for a layer the stackup leaves out). */
export function stackLayer(pdk: Pdk, layer: LayerName, stack: RfStackup = stackupOf(pdk)): PdkStackupLayer {
  const l = stack.layers[layer];
  if (l) return l;
  const t = 0.5;
  return { zUm: 1, thicknessUm: t, conductivitySm: 1 / (layerSheetRes(pdk, layer) * t * 1e-6) };
}

/** Skin depth (m) at `f` Hz in a conductor of conductivity `sigma` S/m. */
export function skinDepth(f: number, sigma: number): number {
  return f > 0 && sigma > 0 ? Math.sqrt(1 / (Math.PI * f * MU0 * sigma)) : Infinity;
}

/** R(f)/R(dc) of a strip `thicknessM` thick: sqrt(1 + (t / 2δ)²). */
export function skinFactor(f: number, sigma: number, thicknessM: number): number {
  const d = skinDepth(f, sigma);
  return Number.isFinite(d) ? Math.sqrt(1 + (thicknessM / (2 * d)) ** 2) : 1;
}

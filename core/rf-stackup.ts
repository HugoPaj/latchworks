// The process stackup the RF tools work with: the package's `layout.stackup` (substrate,
// dielectric, per-metal height, thickness and conductivity) or, for a package without one, a
// generic stack made from its metals and their sheet resistance; the metals an RF cell is drawn
// on (thick top metals first); the skin effect of a rectangular conductor; and the silicon under
// the oxide (the C_ox + (R_sub ∥ C_sub) shunt) and the lateral capacitance between wires.
// Pure; nothing here names a specific PDK.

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

/**
 * R(f)/R(dc) of a slab `thicknessM` thick carrying current on both faces: the exact solution of
 * the 1-D diffusion equation, x·(sinh 2x + sin 2x)/(cosh 2x − cos 2x) with x = t/(2δ) (1 at DC,
 * 1 + 4x⁴/45 at low frequency, x when the slab is many skin depths thick).
 */
export function slabSkinFactor(f: number, sigma: number, thicknessM: number): number {
  const d = skinDepth(f, sigma);
  if (!Number.isFinite(d) || !(thicknessM > 0)) return 1;
  const x = thicknessM / (2 * d);
  if (x < 1e-3) return 1;
  if (x > 20) return x;
  return (x * (Math.sinh(2 * x) + Math.sin(2 * x))) / (Math.cosh(2 * x) - Math.cos(2 * x));
}

/** Cell edges across a conductor `size` long: graded from both faces (smallest cell ≈ δ/3, growing 1.5× inwards). */
function gradedCells(size: number, delta: number): number[] {
  const h0 = Math.min(size / 4, delta / 3);
  const half: number[] = [];
  let h = h0, sum = 0;
  while (sum + h < size / 2 - 1e-12 && half.length < 14) {
    half.push(h);
    sum += h;
    h *= 1.5;
  }
  const mid = size - 2 * sum;
  const cells = [...half, ...(mid > 1e-12 ? [mid] : []), ...half.slice().reverse()];
  const edges = [0];
  for (const c of cells) edges.push(edges[edges.length - 1] + c);
  edges[edges.length - 1] = size;
  return edges;
}

const SKIN_CACHE = new Map<string, number>();

/**
 * R(f)/R(dc) of an isolated rectangular conductor `thicknessM` × `widthM` (width left out: a wide
 * slab, `slabSkinFactor`). The cross-section is cut into filaments graded towards its faces, each
 * with its DC resistance and the 2-D partial inductance between them (−μ0/2π·ln of the distance,
 * a rectangle's own geometric mean distance 0.2235(a + b) for itself), all at one voltage: the
 * current crowds to the faces and most to the edges and corners, as a filament field solver
 * (FastHenry) finds it. Within a few per cent of FastHenry's 15 × 11 graded filaments for strips 3 µm
 * thick, 3 to 20 µm wide at 5 GHz (test/rf-phase3.test.ts). The proximity of neighbouring turns crowds
 * the current further (to the inner edges of a coil); FastHenry on the whole coil sees that, this does not.
 */
export function skinFactor(f: number, sigma: number, thicknessM: number, widthM = Infinity): number {
  if (!Number.isFinite(widthM) || !(widthM > 0)) return slabSkinFactor(f, sigma, thicknessM);
  const d = skinDepth(f, sigma);
  if (!Number.isFinite(d) || !(thicknessM > 0)) return 1;
  // Far below a skin depth across both sides: the low-frequency limit of the slab is ample.
  if (Math.max(thicknessM, widthM) < 0.2 * d) return slabSkinFactor(f, sigma, Math.max(thicknessM, widthM));
  const key = `${f.toPrecision(6)}|${sigma.toPrecision(6)}|${thicknessM.toPrecision(6)}|${widthM.toPrecision(6)}`;
  const hit = SKIN_CACHE.get(key);
  if (hit !== undefined) return hit;
  const xs = gradedCells(widthM, d), ys = gradedCells(thicknessM, d);
  const fil: { x: number; y: number; a: number; b: number }[] = [];
  for (let i = 0; i + 1 < xs.length; i++) for (let j = 0; j + 1 < ys.length; j++) {
    fil.push({ x: (xs[i] + xs[i + 1]) / 2, y: (ys[j] + ys[j + 1]) / 2, a: xs[i + 1] - xs[i], b: ys[j + 1] - ys[j] });
  }
  const n = fil.length;
  const w = 2 * Math.PI * f;
  const k = (MU0 / (2 * Math.PI)) * w;
  // Z = R + jωL per unit length, solved for Z·i = 1 (every filament at one voltage) by Gaussian
  // elimination on real and imaginary parts kept apart.
  const re: Float64Array[] = [], im: Float64Array[] = [];
  for (let i = 0; i < n; i++) {
    const r = new Float64Array(n + 1), q = new Float64Array(n + 1);
    for (let j = 0; j < n; j++) {
      const dist = i === j ? 0.2235 * (fil[i].a + fil[i].b) : Math.hypot(fil[i].x - fil[j].x, fil[i].y - fil[j].y);
      q[j] = -k * Math.log(dist);
    }
    r[i] = 1 / (sigma * fil[i].a * fil[i].b);
    r[n] = 1;
    re.push(r);
    im.push(q);
  }
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.hypot(re[r][c], im[r][c]) > Math.hypot(re[p][c], im[p][c])) p = r;
    [re[c], re[p]] = [re[p], re[c]];
    [im[c], im[p]] = [im[p], im[c]];
    const pr = re[c][c], pi = im[c][c], pd = pr * pr + pi * pi;
    for (let r = c + 1; r < n; r++) {
      // f = a[r][c] / a[c][c]
      const ar = re[r][c], ai = im[r][c];
      if (ar === 0 && ai === 0) continue;
      const fr = (ar * pr + ai * pi) / pd, fi = (ai * pr - ar * pi) / pd;
      const Rr = re[r], Ri = im[r], Cr = re[c], Ci = im[c];
      for (let j = c; j <= n; j++) {
        Rr[j] -= fr * Cr[j] - fi * Ci[j];
        Ri[j] -= fr * Ci[j] + fi * Cr[j];
      }
    }
  }
  const xr = new Float64Array(n), xi = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let sr = re[r][n], si = im[r][n];
    for (let j = r + 1; j < n; j++) {
      sr -= re[r][j] * xr[j] - im[r][j] * xi[j];
      si -= re[r][j] * xi[j] + im[r][j] * xr[j];
    }
    const pr = re[r][r], pi = im[r][r], pd = pr * pr + pi * pi;
    xr[r] = (sr * pr + si * pi) / pd;
    xi[r] = (si * pr - sr * pi) / pd;
  }
  // The conductor's impedance is 1 / Σ i; its real part against the DC resistance.
  let yr = 0, yi = 0;
  for (let i = 0; i < n; i++) {
    yr += xr[i];
    yi += xi[i];
  }
  const rAc = yr / (yr * yr + yi * yi);
  const out = Math.max(1, rAc * sigma * widthM * thicknessM);
  if (SKIN_CACHE.size > 4096) SKIN_CACHE.clear();
  SKIN_CACHE.set(key, out);
  return out;
}

/** Substrate conductivity, S/m, of a stackup; null when it is left out (the substrate is then an ideal ground under the oxide). */
export function substrateConductivity(stack: PdkStackup): number | null {
  const rho = stack.substrate?.resistivityOhmCm;
  return rho !== undefined && Number.isFinite(rho) && rho > 0 ? 100 / rho : null;
}

/** The oxide-to-substrate shunt of a piece of wiring: C_ox in series with (R_sub ∥ C_sub) to ground. */
export interface SubstrateShunt {
  /** Oxide capacitance, F. */
  cOx: number;
  /** Substrate capacitance and conductance under the oxide, F and S (0 and 0: the substrate is an ideal ground). */
  cSub: number;
  gSub: number;
}

/**
 * The silicon under a conductor of footprint `areaUm2` (wire `widthUm` wide at `heightUm` over the
 * silicon, the whole structure `spanUm` across): the field fans out through the oxide to a width of
 * w + 2h at the surface, and the current spreads to a depth of half the structure's span (at least
 * that width, at most the wafer), so C_sub = ε_si·A_eff/h_eff and G_sub = σ·A_eff/h_eff. Their
 * ratio, the substrate's relaxation time ε_si·ε0·ρ, is set by the material alone. For a 200 µm coil
 * on 10 Ω·cm this gives G_sub ≈ 1e-7 S/µm² and C_sub ≈ 1e-3 fF/µm², as measured (Yue and Wong 1998).
 * Zero when the package gives no substrate resistivity (the oxide then ends on ideal ground).
 */
export function substrateUnder(stack: PdkStackup, o: { areaUm2: number; widthUm: number; heightUm: number; spanUm: number }): { cSub: number; gSub: number } {
  const sigma = substrateConductivity(stack);
  if (sigma === null || !(o.areaUm2 > 0)) return { cSub: 0, gSub: 0 };
  const wEff = o.widthUm + 2 * Math.max(0, o.heightUm);
  const aEff = o.areaUm2 * (wEff / Math.max(o.widthUm, 1e-3)) * 1e-12;
  const tSub = stack.substrate.thicknessUm > 0 ? stack.substrate.thicknessUm : 250;
  const hEff = Math.min(tSub, Math.max(wEff, o.spanUm / 2)) * 1e-6;
  return { cSub: (EPS0 * (stack.substrate.er || 11.9) * aEff) / hEff, gSub: (sigma * aEff) / hEff };
}

/** Admittance of a shunt to ground at ω: jωC_ox in series with G_sub + jωC_sub (just jωC_ox over an ideal ground). */
export function shuntAdmittance(s: SubstrateShunt, w: number): { re: number; im: number } {
  if (!(s.cOx > 0)) return { re: 0, im: 0 };
  if (!(s.gSub > 0) && !(s.cSub > 0)) return { re: 0, im: w * s.cOx };
  // 1 / (1/(jωCox) + 1/(G + jωCsub))
  const a = { re: 0, im: -1 / (w * s.cOx) };
  const d = s.gSub * s.gSub + (w * s.cSub) ** 2;
  const b = { re: s.gSub / d, im: (-w * s.cSub) / d };
  const z = { re: a.re + b.re, im: a.im + b.im };
  const m = z.re * z.re + z.im * z.im;
  return { re: z.re / m, im: -z.im / m };
}

/**
 * Coupling capacitance per metre between two parallel coplanar strips `spaceM` apart (thickness
 * `thicknessM`, the narrower `widthM` wide) in a dielectric of `er`: the sidewall plate t/s plus the
 * fringe over and under, (2/π)·ln(1 + 2w/s) (two half-plane conformal maps).
 */
export function lateralCapPerM(er: number, thicknessM: number, spaceM: number, widthM: number): number {
  if (!(spaceM > 0)) return 0;
  return EPS0 * er * (thicknessM / spaceM + (2 / Math.PI) * Math.log(1 + (2 * widthM) / spaceM));
}

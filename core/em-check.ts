// Electromigration (EM): the DC current density in the supply wiring of a layout. The static
// IR drop (core/ir-drop.ts) solves each supply net's resistor mesh with the devices drawing
// their operating-point currents; the current in every branch of that mesh gives each wire's
// current per µm of width (mA/µm) and each contact or via cluster's current per cut (mA/cut).
// These are held against the PDK package's `layout.em` limits, or conservative generic ones
// where it declares none (the report says which). Pure: runs in the UI and in Node.

import type { Box, LayerName, LayoutCell, LayoutEnv } from "./layout.ts";
import type { Circuit } from "./netlist.ts";
import type { Pdk } from "./pdk.ts";
import { irDrop, type IrDropMesh, type IrDropOptions, type IrDropReport } from "./ir-drop.ts";

export interface EmLimit {
  /** mA per µm of wire width. */
  jmax?: number;
  /**
   * mA a narrow wire may carry whatever its width (IHP's IMAX for lines up to 0.36 µm): the wire's
   * limit is the larger of jmax·w and this, so a minimum-width line is not held to jmax alone.
   */
  imax?: number;
  /** mA per cut. */
  cutMax?: number;
}

/**
 * Conservative limits for a package that declares none: well below what foundries allow for
 * DC at 105–125 °C on thin metals, so a pass means little and a failure is worth a look.
 */
export const GENERIC_EM_LIMITS: Partial<Record<LayerName, EmLimit>> = {
  POLY: { jmax: 0.1 },
  MET1: { jmax: 1 },
  MET2: { jmax: 1 },
  MET3: { jmax: 1 },
  MET4: { jmax: 1 },
  MET5: { jmax: 1 },
  TOPMETAL1: { jmax: 4 },
  TOPMETAL2: { jmax: 8 },
  CONT: { cutMax: 0.1 },
  VIA1: { cutMax: 0.15 },
  VIA2: { cutMax: 0.15 },
  VIA3: { cutMax: 0.15 },
  VIA4: { cutMax: 0.15 },
  TOPVIA1: { cutMax: 0.5 },
  TOPVIA2: { cutMax: 1 },
};

export interface EmLimits {
  limits: Partial<Record<LayerName, EmLimit>>;
  /** Per layer: "pdk" when the package gives the limit, "generic" when it is the fallback. */
  from: Partial<Record<LayerName, "pdk" | "generic">>;
  source: string;
  /** Temperature the limits are for (°C), and the factor the reference limits were scaled by. */
  temperature: number;
  derating: number;
}

/** Reference temperature of the limits when the package gives none (°C). */
export const EM_REFERENCE_C = 110;

/**
 * Black's equation, MTTF ∝ J⁻ⁿ·exp(Ea/kT): the factor that keeps the lifetime of a limit given at
 * `refC` when the wire runs at `tC` (below 1 when hotter). Ea in eV.
 */
export function emDerating(tC: number, refC = EM_REFERENCE_C, activationEv = 0.9, exponent = 2): number {
  const k = 8.617333262e-5; // eV/K
  const t = tC + 273.15, r = refC + 273.15;
  return Math.exp((activationEv / (exponent * k)) * (1 / t - 1 / r));
}

/**
 * Generic current density of a metal for a package that gives no limit, mA per µm of width per µm
 * of thickness (0.25 MA/cm², Al-Cu DC at 110 °C, kept low on purpose): a 0.36 µm metal gets
 * 0.9 mA/µm, a 3 µm top metal 7.5 mA/µm, a 0.1 µm local interconnect 0.25 mA/µm.
 */
export const GENERIC_EM_DENSITY = 2.5;

/**
 * The limits a check uses: the package's `layout.em`, the generic ones where it is silent (from
 * each metal's stackup thickness when the package gives it), then the caller's; all derated from
 * the limits' temperature to `temperature` (default: the limits' own).
 */
export function emLimits(pdk: Pdk | undefined, override?: Partial<Record<LayerName, EmLimit>>, opts: { temperature?: number } = {}): EmLimits {
  const declared = pdk?.layout?.em;
  const limits: Partial<Record<LayerName, EmLimit>> = {};
  const from: EmLimits["from"] = {};
  const stack = pdk?.layout?.stackup?.layers ?? {};
  const refC = declared?.temperature ?? EM_REFERENCE_C;
  // The generic limits hold at EM_REFERENCE_C; a package whose own limits hold at another
  // temperature gets them moved there, so every layer's limit is for the same temperature.
  const toRef = emDerating(refC, EM_REFERENCE_C, declared?.activationEv, declared?.currentExponent);
  for (const [layer, l] of Object.entries(GENERIC_EM_LIMITS) as [LayerName, EmLimit][]) {
    const t = stack[layer]?.thicknessUm;
    const g: EmLimit = l.jmax !== undefined && t !== undefined && t > 0 ? { ...l, jmax: Number((GENERIC_EM_DENSITY * t).toPrecision(3)) } : { ...l };
    if (g.jmax !== undefined) g.jmax *= toRef;
    if (g.cutMax !== undefined) g.cutMax *= toRef;
    limits[layer] = g;
    from[layer] = "generic";
  }
  for (const [layer, l] of Object.entries(declared?.layers ?? {}) as [LayerName, EmLimit][]) {
    limits[layer] = { ...limits[layer], ...l };
    from[layer] = "pdk";
  }
  const temperature = opts.temperature ?? refC;
  const derating = emDerating(temperature, refC, declared?.activationEv, declared?.currentExponent);
  if (derating !== 1) {
    for (const l of Object.values(limits)) {
      if (!l) continue;
      if (l.jmax !== undefined) l.jmax *= derating;
      if (l.imax !== undefined) l.imax *= derating;
      if (l.cutMax !== undefined) l.cutMax *= derating;
    }
  }
  for (const [layer, l] of Object.entries(override ?? {}) as [LayerName, EmLimit][]) {
    // A width rule given alone replaces the package's narrow-line floor too, so a stricter
    // density is not loosened again on narrow wires.
    const { imax: _floor, ...kept } = limits[layer] ?? {};
    limits[layer] = { ...(l.jmax !== undefined && l.imax === undefined ? kept : limits[layer]), ...l };
    from[layer] = "pdk";
  }
  const at = derating !== 1 ? `, derated ×${Number(derating.toPrecision(3))} to ${temperature} °C` : "";
  const source = declared
    ? `${declared.source ?? `the ${pdk!.manifest.name} package's layout.em limits`} at ${refC} °C${at}`
    : `generic conservative limits at ${refC} °C${at}, because this PDK package declares no layout.em section`;
  return { limits, from, source, temperature, derating };
}

export interface EmShape {
  shape: string;
  layer: LayerName;
  net: string;
  /** Largest current through the shape (A). */
  current: number;
  /** Width across the current (µm). */
  width: number;
  /** mA per µm. */
  density: number;
  /** mA per µm allowed; absent when the layer has no limit. */
  limit?: number;
  /** density / limit (0 without a limit). */
  utilization: number;
  limitFrom?: "pdk" | "generic";
  /** Where the density is highest (nm). */
  x: number;
  y: number;
}

export interface EmVia {
  /** "VIA1@x,y" style id. */
  id: string;
  layer: LayerName;
  net: string;
  cuts: number;
  /** Total current through the cluster (A). */
  current: number;
  /** Largest current through one cut (mA). */
  perCut: number;
  /** mA per cut allowed. */
  limit?: number;
  utilization: number;
  limitFrom?: "pdk" | "generic";
  box: Box;
  /** The cut shapes in the cluster, when known. */
  shapes: string[];
}

export interface EmHotspot {
  kind: "wire" | "via";
  id: string;
  layer: LayerName;
  net: string;
  utilization: number;
  x: number;
  y: number;
  /** mA/µm (wire) or mA/cut (via). */
  value: number;
  limit?: number;
}

export interface EmReport {
  /** Per shape id, the worst current density through it. */
  shapes: Record<string, EmShape>;
  vias: EmVia[];
  /** Over the limit, worst first. */
  violations: EmHotspot[];
  /** Above `warnAt` of the limit but within it, worst first. */
  warnings: EmHotspot[];
  worst: EmHotspot | null;
  ok: boolean;
  /** Where the limits come from. */
  source: string;
  /** True when any limit used is the generic fallback. */
  generic: boolean;
  summary: string;
  fix?: string;
}

export interface EmOptions {
  /** Limits per layer, over the package's. */
  limits?: Partial<Record<LayerName, EmLimit>>;
  /** Wire temperature (°C); the limits are derated to it (default: the limits' own temperature). */
  temperature?: number;
  /** Fraction of the limit at which a shape is listed as a warning (default 0.8). */
  warnAt?: number;
}

const mA = (a: number) => Math.abs(a) * 1e3;
const fmt = (x: number) => Number(x.toPrecision(3)).toString();

/** The electromigration check of the meshes of an IR-drop report (run with `branches: true`). */
export function emFromIrDrop(report: IrDropReport, pdk: Pdk | undefined, opts: EmOptions = {}): EmReport {
  const { limits, from, source } = emLimits(pdk, opts.limits, opts.temperature !== undefined ? { temperature: opts.temperature } : {});
  const warnAt = opts.warnAt ?? 0.8;
  const shapes: Record<string, EmShape> = {};
  const vias: EmVia[] = [];
  const usedGeneric = new Set<LayerName>();
  for (const net of report.nets) {
    const mesh = net.mesh;
    if (!mesh) continue;
    wireDensities(mesh, net.net, limits, from, shapes, usedGeneric);
    vias.push(...viaClusters(mesh, net.net, limits, from, usedGeneric));
  }
  const hot: EmHotspot[] = [
    ...Object.values(shapes).filter((s) => s.limit !== undefined).map((s): EmHotspot => ({ kind: "wire", id: s.shape, layer: s.layer, net: s.net, utilization: s.utilization, x: s.x, y: s.y, value: s.density, limit: s.limit })),
    ...vias.filter((v) => v.limit !== undefined).map((v): EmHotspot => ({ kind: "via", id: v.id, layer: v.layer, net: v.net, utilization: v.utilization, x: (v.box.x1 + v.box.x2) / 2, y: (v.box.y1 + v.box.y2) / 2, value: v.perCut, limit: v.limit })),
  ].sort((a, b) => b.utilization - a.utilization);
  const violations = hot.filter((h) => h.utilization > 1);
  const warnings = hot.filter((h) => h.utilization <= 1 && h.utilization >= warnAt);
  const worst = hot[0] ?? null;
  const generic = usedGeneric.size > 0;
  const words = (h: EmHotspot) => `${h.kind === "wire" ? `${h.layer} ${h.id}` : `${h.layer} cluster at ${fmt(h.x / 1000)}, ${fmt(h.y / 1000)} µm`} on ${h.net}: ${fmt(h.value)} ${h.kind === "wire" ? "mA/µm" : "mA/cut"} of ${fmt(h.limit ?? 0)} (${Math.round(h.utilization * 100)} %)`;
  const summary = !report.nets.some((n) => n.mesh)
    ? `No supply net could be checked for electromigration. ${report.skipped[0]?.reason ?? "Give the circuit a DC supply and run an operating point, then check again."}`
    : violations.length
      ? `Electromigration: ${violations.length} over the limit; worst ${words(violations[0])}.`
      : worst
        ? `Electromigration within the limits; worst ${words(worst)}.`
        : "Electromigration: no current flows in the checked wiring.";
  const fix = violations.length
    ? violations[0].kind === "wire"
      ? `Widen ${violations[0].id} on ${violations[0].layer} to at least ${fmt(widthFor(shapes[violations[0].id], violations[0], limits[violations[0].layer]?.jmax))} µm, or share the current with a parallel strap on another metal.`
      : `Add cuts to the ${violations[0].layer} cluster at ${fmt(violations[0].x / 1000)}, ${fmt(violations[0].y / 1000)} µm (an array that spreads the current, at least ${Math.ceil(violations[0].utilization * (vias.find((v) => v.id === violations[0].id)?.cuts ?? 1))} cuts).`
    : undefined;
  return {
    shapes,
    vias,
    violations,
    warnings,
    worst,
    ok: violations.length === 0,
    source: generic && !source.startsWith("generic") ? `${source}; generic limits for ${[...usedGeneric].join(", ")}` : source,
    generic,
    summary: generic ? `${summary} (Limits: ${source.startsWith("generic") ? "generic estimates" : "partly generic"}.)` : summary,
    ...(fix ? { fix } : {}),
  };
}

/**
 * The width a wire needs for its current: the current over the layer's density limit (a wire over
 * the limit carries more than a narrow-line `imax` floor, which a wider wire leaves behind).
 */
function widthFor(shape: EmShape | undefined, h: EmHotspot, jmax: number | undefined): number {
  const width = shape?.width ?? 0;
  return jmax ? (h.value * width) / jmax : (h.value / (h.limit ?? 1)) * width;
}

function wireDensities(mesh: IrDropMesh, net: string, limits: EmLimits["limits"], from: EmLimits["from"], out: Record<string, EmShape>, generic: Set<LayerName>) {
  // Each node: the largest current in a branch that touches it (what flows through the shape there).
  const through = new Float64Array(mesh.nodes);
  for (const b of mesh.branches) {
    const i = Math.abs(b.current);
    if (i > through[b.a]) through[b.a] = i;
    if (i > through[b.b]) through[b.b] = i;
  }
  const take = (shape: string, layer: LayerName, current: number, widthNm: number, x: number, y: number) => {
    const width = Math.max(1, widthNm) / 1000;
    const density = mA(current) / width;
    const cur = out[shape];
    if (cur && cur.density >= density) return;
    const j = limits[layer]?.jmax, floor = limits[layer]?.imax;
    // A narrow line may carry imax whatever its width: its limit per µm is the larger of the two.
    const lim = j !== undefined && floor !== undefined ? Math.max(j, floor / width) : j;
    if (lim !== undefined && from[layer] === "generic") generic.add(layer);
    out[shape] = { shape, layer, net, current: Math.abs(current), width, density, ...(lim !== undefined ? { limit: lim, limitFrom: from[layer] } : {}), utilization: lim ? density / lim : 0, x: Math.round(x), y: Math.round(y) };
  };
  for (const b of mesh.branches) if (b.kind === "wire" && b.shape !== undefined && b.layer !== "DIFF") take(b.shape, b.layer, b.current, b.width ?? mesh.width[b.a], b.x, b.y);
  // Shapes too short to have a branch along them: the current that reaches them.
  for (let k = 0; k < mesh.nodes; k++) {
    if (mesh.layer[k] === "DIFF" || through[k] === 0) continue;
    take(mesh.shape[k], mesh.layer[k], through[k], mesh.width[k], mesh.x[k], mesh.y[k]);
  }
}

function viaClusters(mesh: IrDropMesh, net: string, limits: EmLimits["limits"], from: EmLimits["from"], generic: Set<LayerName>): EmVia[] {
  const perCut = new Map<number, number>();
  for (const b of mesh.branches) if (b.kind === "cut" && b.cut !== undefined) perCut.set(b.cut, (perCut.get(b.cut) ?? 0) + Math.abs(b.current));
  const ids = [...perCut.keys()];
  // Cuts of a layer closer than their own size form one cluster (a via array).
  const parent = new Map(ids.map((i) => [i, i]));
  const find = (i: number): number => (parent.get(i) === i ? i : (parent.set(i, find(parent.get(i)!)), parent.get(i)!));
  for (let x = 0; x < ids.length; x++)
    for (let y = x + 1; y < ids.length; y++) {
      const a = mesh.cuts[ids[x]], b = mesh.cuts[ids[y]];
      if (a.layer !== b.layer) continue;
      const size = Math.max(a.box.x2 - a.box.x1, a.box.y2 - a.box.y1, b.box.x2 - b.box.x1, b.box.y2 - b.box.y1);
      const gap = Math.max(Math.max(a.box.x1, b.box.x1) - Math.min(a.box.x2, b.box.x2), Math.max(a.box.y1, b.box.y1) - Math.min(a.box.y2, b.box.y2));
      if (gap <= size) parent.set(find(ids[y]), find(ids[x]));
    }
  const groups = new Map<number, number[]>();
  for (const i of ids) groups.set(find(i), [...(groups.get(find(i)) ?? []), i]);
  const out: EmVia[] = [];
  for (const members of groups.values()) {
    const layer = mesh.cuts[members[0]].layer;
    const box = members.reduce<Box>((b, i) => {
      const c = mesh.cuts[i].box;
      return { x1: Math.min(b.x1, c.x1), y1: Math.min(b.y1, c.y1), x2: Math.max(b.x2, c.x2), y2: Math.max(b.y2, c.y2) };
    }, { ...mesh.cuts[members[0]].box });
    const currents = members.map((i) => perCut.get(i) ?? 0);
    const total = currents.reduce((a, b) => a + b, 0);
    const worst = mA(Math.max(...currents));
    const lim = limits[layer]?.cutMax;
    if (lim !== undefined && from[layer] === "generic") generic.add(layer);
    out.push({
      id: `${layer}@${Math.round((box.x1 + box.x2) / 2)},${Math.round((box.y1 + box.y2) / 2)}`,
      layer,
      net,
      cuts: members.length,
      current: total,
      perCut: worst,
      ...(lim !== undefined ? { limit: lim, limitFrom: from[layer] } : {}),
      utilization: lim ? worst / lim : 0,
      box,
      shapes: members.map((i) => mesh.cuts[i].shape).filter((s): s is string => !!s),
    });
  }
  return out;
}

/**
 * Electromigration of the supply nets of `layout` with the devices drawing their
 * operating-point currents: the IR-drop meshes, solved, then each branch's current density
 * against the limits. Returns the IR-drop report it used too.
 */
export function emCheck(circuit: Circuit, layout: LayoutCell, env: LayoutEnv, opts: IrDropOptions & EmOptions): EmReport & { ir: IrDropReport } {
  const ir = irDrop(circuit, layout, env, { ...opts, branches: true });
  return { ...emFromIrDrop(ir, env.pdk, opts), ir };
}

/** The current through each device (A, magnitude) from its operating point (`readOp` values: id, ids, i or ic). */
export function opDeviceCurrents(op: { path: string; values: [string, number][] }[] | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of op ?? []) {
    const v = Object.fromEntries(x.values) as Record<string, number>;
    const i = v.id ?? v.ids ?? v.i ?? v.ic;
    if (i !== undefined && Number.isFinite(i)) out[x.path] = Math.abs(i);
  }
  return out;
}

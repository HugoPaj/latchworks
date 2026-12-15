// gm/ID sizing for any PDK: characterise one transistor with the PDK's own models (a DC
// sweep of the gate through native ngspice), or estimate it with an EKV model straight
// from the package's limits for an instant preview, then turn a target gm/ID and current
// (or transconductance) into a width.
//
// Everything here is pure except `characterizeGmidNgspice`, which loads the Node-only
// runner on demand, so UI code can import this file.

import { evalExpr } from "./expr.ts";
import { buildNetlist, type Circuit } from "./netlist.ts";
import { expressionNames, opPlan } from "./oppoint.ts";
import { findDevice, fingerKey, isMos, type Pdk, type PdkDevice, type PdkParam } from "./pdk.ts";

export interface GmidPoint {
  /** Gate-source voltage magnitude, V. */
  vgs: number;
  /** Drain current magnitude at the reference width, A. */
  id: number;
  /** Current density, A per µm of width. */
  idPerW: number;
  /** Transconductance at the reference width, S. */
  gm: number;
  /** Output conductance at the reference width, S. */
  gds: number;
  /** gm/ID, 1/V. */
  gmId: number;
  /** Intrinsic gain gm·ro. */
  gmRo: number;
  /** Overdrive VGS − VTH, V (negative in weak inversion). */
  vov: number;
  /** Transit frequency gm / (2π Cgg), Hz (Cgg estimated when the table's `ftEstimated` is set). */
  ft: number;
}

export interface GmidTable {
  pdkId: string;
  deviceId: string;
  /** Channel length, µm. */
  l: number;
  /** Drain-source voltage magnitude the table was taken at, V. */
  vds: number;
  corner: string;
  points: GmidPoint[];
  /** Width the absolute currents were taken at, µm. */
  wRef: number;
  /** Where the numbers come from. */
  source: "ngspice" | "analytical";
  /**
   * True when fT is not the models' own: the gate capacitance was estimated from the oxide
   * implied by the supply (an analytical table, or a package that declares no `cgg` in its
   * device's `op.values`), so fT is a rough guide only.
   */
  ftEstimated: boolean;
  /** Threshold voltage estimate, V. */
  vth: number;
}

export interface GmidSizing {
  /** Total width of one instance across its fingers, µm: the package's `w`. */
  w: number;
  l: number;
  /** Fingers per instance (1 when the device has no finger parameter). */
  fingers: number;
  /** Width of each finger, w / fingers, µm (rounded to the PDK step and clamped). */
  wFinger: number;
  /** Multiplier needed when the width exceeds the PDK's maximum. */
  m: number;
  /** The parameters to put on the part, by the package's own names (w, l, the finger count, m). */
  params: Record<string, number>;
  id: number;
  gm: number;
  gmId: number;
  ro: number;
  gmRo: number;
  vov: number;
  vgs: number;
  ft: number;
  /** fT is an estimate, not the models' own (see GmidTable.ftEstimated). */
  ftEstimated: boolean;
  idPerW: number;
  warnings: string[];
}

export interface GmidOptions {
  /** Channel length, µm. Default: the device's minimum length. */
  l?: number;
  /** Drain-source voltage magnitude, V. Default: half the device's supply. */
  vds?: number;
  corner?: string;
  /** Number of gate-voltage points. Default 121. */
  steps?: number;
  temperature?: number;
  /** Width of the characterised device, µm. Default: a wide reference (5 µm where allowed). */
  w?: number;
}

// ---------- device helpers ----------

/** The MOS devices of a PDK, NMOS first. */
export function mosDevices(pdk: Pdk): PdkDevice[] {
  return pdk.devices.filter((d) => isMos(d)).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "nmos" ? -1 : 1));
}

/** Clamps a parameter value to the PDK's limits, its step and its allowed values. */
export function clampParam(def: PdkParam | undefined, v: number): number {
  if (!def) return v;
  if (def.choices?.length) return def.choices.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a));
  let x = v;
  if (def.min !== undefined) x = Math.max(def.min, x);
  if (def.max !== undefined) x = Math.min(def.max, x);
  if (def.integer) x = Math.round(x);
  else if (def.step) {
    x = Math.round(x / def.step) * def.step;
    // Rounding must not undo the clamping.
    if (def.min !== undefined && x < def.min - 1e-12) x += def.step;
    if (def.max !== undefined && x > def.max + 1e-12) x -= def.step;
    x = Number(x.toPrecision(10));
  }
  return x;
}

const minOf = (def: PdkParam | undefined, fallback: number) => (def?.choices?.length ? Math.min(...def.choices) : def?.min ?? def?.default ?? fallback);

function mosDevice(pdk: Pdk, deviceId: string): PdkDevice {
  const dev = findDevice(pdk, deviceId);
  if (!isMos(dev)) throw new Error(`${dev.label} is not a MOS transistor; gm/ID sizing needs an NMOS or PMOS.`);
  if (!dev.params.w || !dev.params.l) throw new Error(`${dev.label} has no width and length parameters.`);
  return dev;
}

function referenceWidth(dev: PdkDevice): number {
  const w = dev.params.w;
  // Wide enough that edge effects do not dominate, inside the PDK's range.
  return clampParam(w, Math.max(minOf(w, 1) * 10, Math.min(w.max ?? 10, 5)));
}

// ---------- characterisation through ngspice ----------

export interface GmidBench {
  netlist: string;
  /**
   * Vector names to read, as the simulator writes them (lower case). `cgg` is the package's
   * total gate capacitance expression (`op.values.cgg`) with the vector of each of its names.
   */
  vectors: { id: string; gm?: string; gds?: string; vth?: string; cgg?: { expr: string; vars: Record<string, string> } };
  vg: number[];
  w: number;
  l: number;
  vds: number;
  vdd: number;
  corner: string;
  polarity: 1 | -1;
}

/**
 * A one-transistor bench: the gate swept from 0 to the supply in a nested sweep with the
 * drain at VDS and VDS + 20 mV, so gm and gds can also be taken numerically when the
 * models do not report them.
 */
export function buildGmidBench(pdk: Pdk, deviceId: string, opts: GmidOptions = {}, withCaps = true): GmidBench {
  const dev = mosDevice(pdk, deviceId);
  const vdd = pdk.supplies[dev.supply]?.nominal ?? pdk.supplies[pdk.defaultSupply].nominal;
  const l = clampParam(dev.params.l, opts.l ?? minOf(dev.params.l, 0.15));
  const w = opts.w !== undefined ? clampParam(dev.params.w, opts.w) : referenceWidth(dev);
  const vds = Math.min(vdd, Math.max(0.05, opts.vds ?? vdd / 2));
  const steps = Math.max(21, Math.min(2001, Math.round(opts.steps ?? 121)));
  const step = Number((vdd / (steps - 1)).toPrecision(6));
  const corner = opts.corner && pdk.simulator.ngspice.corners[opts.corner] ? opts.corner : pdk.simulator.ngspice.defaultCorner;
  const nmos = dev.kind === "nmos";
  const roles = Object.fromEntries(dev.pins.map((p) => [p.role, p.name]));
  const params: Record<string, number> = { w, l };
  // NMOS: source and bulk at 0, drain at VDS. PMOS: source and bulk at VDD, drain at VDD - VDS.
  const conn: Record<string, string> = { [roles.drain]: "d", [roles.gate]: "g", [roles.source]: nmos ? "0" : "vs", ...(roles.bulk ? { [roles.bulk]: nmos ? "0" : "vs" } : {}) };
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: `gmid_${dev.id}`,
    ground: "0",
    instances: [
      { id: "M1", device: dev.id, conn, params },
      { id: "VD", source: "voltage", conn: { p: "d", n: "0" }, dc: nmos ? vds : vdd - vds },
      { id: "VG", source: "voltage", conn: { p: "g", n: "0" }, dc: 0 },
      ...(nmos ? [] : [{ id: "VS", source: "voltage" as const, conn: { p: "vs", n: "0" }, dc: vdd }]),
    ],
    analyses: [{ type: "dc", source: "VG", start: 0, stop: vdd, step, second: { source: "VD", start: nmos ? vds : vdd - vds - 0.02, stop: nmos ? vds + 0.02 : vdd - vds, step: 0.02 } }],
  };
  let netlist = buildNetlist(circuit, pdk, { corner, temperature: opts.temperature, save: "all", devicePoints: false });
  const entry = opPlan(circuit, pdk).entries.find((e) => e.path === "M1");
  const vectors: GmidBench["vectors"] = { id: "i(vvd)" };
  const saves: string[] = [];
  if (entry) {
    const pick = (keys: string[]) => {
      for (const k of keys) {
        const v = entry.vars[k];
        if (v && v.startsWith("@")) return v.toLowerCase();
      }
      return undefined;
    };
    vectors.gm = pick(["gm"]);
    vectors.gds = pick(["gds"]);
    vectors.vth = pick(["vth"]);
    // The total gate capacitance as the package declares it (intrinsic plus overlap terms).
    const cggExpr = entry.values.find(([k]) => k === "cgg")?.[1];
    if (cggExpr && withCaps) {
      const vars: Record<string, string> = {};
      for (const n of expressionNames(cggExpr)) if (entry.vars[n]?.startsWith("@")) vars[n] = entry.vars[n].toLowerCase();
      if (Object.keys(vars).length === expressionNames(cggExpr).length) vectors.cgg = { expr: cggExpr, vars };
    }
    for (const v of [vectors.gm, vectors.gds, vectors.vth, ...Object.values(vectors.cgg?.vars ?? {})]) if (v && !saves.includes(v)) saves.push(v);
  }
  if (saves.length) netlist = netlist.replace(/\n\.end\n?$/, `\n.save all ${saves.join(" ")}\n.end\n`);
  const vg = Array.from({ length: Math.round(vdd / step) + 1 }, (_, i) => i * step);
  return { netlist, vectors, vg, w, l, vds, vdd, corner, polarity: nmos ? 1 : -1 };
}

/** Plot-shaped input: what core/rawfile.ts or the app's backend returns. */
export interface GmidPlotLike {
  vars?: { name: string }[];
  variables?: { name: string }[];
  data: ArrayLike<number>[];
}

const deriv = (x: ArrayLike<number>, y: ArrayLike<number>, i: number) => {
  const a = Math.max(0, i - 1);
  const b = Math.min(x.length - 1, i + 1);
  return (y[b] - y[a]) / (x[b] - x[a] || 1e-30);
};

/** Turns the bench's DC sweep into a table. */
export function gmidTableFromPlot(pdk: Pdk, deviceId: string, bench: GmidBench, plot: GmidPlotLike): GmidTable {
  const vars = (plot.variables ?? plot.vars ?? []).map((v) => v.name.toLowerCase());
  const col = (name: string | undefined) => {
    if (!name) return null;
    // ngspice names voltage-like device quantities "v(@...[vth])".
    let i = vars.indexOf(name.toLowerCase());
    if (i < 0) i = vars.indexOf(`v(${name.toLowerCase()})`);
    return i >= 0 ? plot.data[i] : null;
  };
  const idCol = col(bench.vectors.id);
  if (!idCol) throw new Error(`The characterisation run did not return ${bench.vectors.id}.`);
  // The first half of the points is at VDS, the second at VDS + 20 mV; the first column is the gate voltage.
  const n = Math.floor(idCol.length / 2);
  if (n < 5) throw new Error(`The characterisation run returned only ${idCol.length} points.`);
  const sweep = plot.data[0];
  const vgs = Array.from({ length: n }, (_, i) => (bench.polarity === 1 ? sweep[i] : bench.vdd - sweep[i]));
  const order = vgs.map((_, i) => i).sort((a, b) => vgs[a] - vgs[b]);
  const x = order.map((i) => vgs[i]);
  // For a PMOS the drain sweep runs upward, so the bench's own VDS is the second half.
  const base = bench.polarity === 1 ? 0 : n;
  const other = n - base;
  const id0 = order.map((i) => Math.abs(idCol[base + i]));
  const id1 = order.map((i) => Math.abs(idCol[other + i]));
  const gmCol = col(bench.vectors.gm);
  const gdsCol = col(bench.vectors.gds);
  const vthCol = col(bench.vectors.vth);
  const cggCols = bench.vectors.cgg ? Object.entries(bench.vectors.cgg.vars).map(([name, vec]) => [name, col(vec)] as const) : [];
  const at = (c: ArrayLike<number> | null, k: number) => (c ? Math.abs(c[base + order[k]]) : NaN);
  /** The models' total gate capacitance at point k, or NaN when the run lacks any part of it. */
  const cggAt = (k: number) => {
    if (!bench.vectors.cgg || !cggCols.length || cggCols.some(([, c]) => !c)) return NaN;
    const vars = Object.fromEntries(cggCols.map(([name, c]) => [name, c![base + order[k]]]));
    try {
      return Math.abs(evalExpr(bench.vectors.cgg.expr, vars));
    } catch {
      return NaN;
    }
  };
  const gm = x.map((_, k) => {
    const m = at(gmCol, k);
    return Number.isFinite(m) && m > 0 ? m : Math.max(0, deriv(x, id0, k));
  });
  const gds = x.map((_, k) => {
    const m = at(gdsCol, k);
    return Number.isFinite(m) && m > 0 ? m : Math.max(1e-30, Math.abs(id1[k] - id0[k]) / 0.02);
  });
  // Threshold: from the models, else by extrapolating the current at the peak of gm.
  let vth = NaN;
  if (vthCol) {
    const mid = order[Math.floor(n * 0.6)];
    vth = Math.abs(vthCol[base + mid]);
  }
  if (!Number.isFinite(vth) || vth <= 0 || vth > bench.vdd) {
    // Transconductance-change method: the threshold is where dgm/dVGS peaks.
    let best = 1;
    let top = -Infinity;
    for (let k = 1; k < n - 1; k++) {
      const d2 = (gm[k + 1] - gm[k - 1]) / (x[k + 1] - x[k - 1] || 1e-30);
      if (d2 > top) [top, best] = [d2, k];
    }
    vth = x[best];
  }
  const dev = mosDevice(pdk, deviceId);
  const caps = analyticalParams(pdk, dev);
  const points: GmidPoint[] = [];
  // fT is the models' own only when every point has the package's gate capacitance.
  let ftEstimated = false;
  for (let k = 0; k < n; k++) {
    const id = id0[k];
    if (!(id > 1e-12 * bench.w) || !(gm[k] > 0)) continue;
    const c = cggAt(k);
    const simulated = Number.isFinite(c) && c > 0;
    if (!simulated) ftEstimated = true;
    const cgg = simulated ? c : caps.cgg(bench.w, bench.l);
    const gmId = gm[k] / id;
    points.push({ vgs: x[k], id, idPerW: id / bench.w, gm: gm[k], gds: gds[k], gmId, gmRo: gm[k] / gds[k], vov: x[k] - vth, ft: gm[k] / (2 * Math.PI * cgg) });
  }
  if (points.length < 5) throw new Error(`${dev.label} conducts too little in this sweep to build a gm/ID table.`);
  return { pdkId: pdk.id, deviceId: dev.id, l: bench.l, vds: bench.vds, corner: bench.corner, points, wRef: bench.w, source: "ngspice", ftEstimated, vth };
}

/**
 * Characterises a transistor with the PDK's real models through native ngspice. `run`
 * replaces the bundled runner (e.g. the app's backend); without it the PDK must be a
 * loaded package (core/pdk-node.ts) or one whose id is installed.
 */
export async function characterizeGmidNgspice(pdk: Pdk, deviceId: string, opts: GmidOptions = {}, run?: (netlist: string) => Promise<GmidPlotLike[]>): Promise<GmidTable> {
  const runner =
    run ??
    (async (netlist: string) => {
      // Variable specifiers keep bundlers from pulling the Node-only runner into the browser build.
      const ng = "./ngspice.ts";
      const pn = "./pdk-node.ts";
      const { runNetlist } = (await import(/* @vite-ignore */ ng)) as { runNetlist(n: string, p: Pdk): { plots: GmidPlotLike[] } };
      const { loadPdk } = (await import(/* @vite-ignore */ pn)) as { loadPdk(id: string): Pdk };
      const loaded = "dataDir" in pdk ? pdk : loadPdk(pdk.id);
      return runNetlist(netlist, loaded).plots;
    });
  let bench = buildGmidBench(pdk, deviceId, opts, true);
  let plots: GmidPlotLike[];
  try {
    plots = await runner(bench.netlist);
  } catch (e) {
    // Some models do not report a gate capacitance; try once more without it.
    if (!bench.vectors.cgg) throw e;
    bench = buildGmidBench(pdk, deviceId, opts, false);
    plots = await runner(bench.netlist);
  }
  const dc = plots.find((p) => (p as { name?: string }).name?.toLowerCase().startsWith("dc")) ?? plots[0];
  if (!dc) throw new Error("The characterisation run returned no results.");
  return gmidTableFromPlot(pdk, deviceId, bench, dc);
}

// ---------- analytical (EKV) estimate ----------

interface Analytical {
  vth: number;
  n: number;
  /** µ·Cox, A/V². */
  kp: number;
  /** Channel-length modulation at 1 µm, 1/V. */
  lambda1: number;
  /** Velocity saturation field times length scale, V/µm. */
  esat: number;
  cgg(w: number, l: number): number;
}

/** Process numbers estimated from the package: minimum length and supply set the oxide and threshold. */
function analyticalParams(pdk: Pdk, dev: PdkDevice): Analytical {
  const vdd = pdk.supplies[dev.supply]?.nominal ?? pdk.supplies[pdk.defaultSupply].nominal;
  const lmin = minOf(dev.params.l, 0.15);
  // Oxide thickness roughly tracks the supply the device is rated for (≈ 2.3 nm per volt).
  const tox = Math.max(1.2e-9, Math.min(12e-9, vdd * 2.3e-9));
  const cox = (3.9 * 8.854e-12) / tox; // F/m²
  const mobility = dev.kind === "nmos" ? 0.03 : 0.01; // m²/Vs, with surface degradation
  return {
    vth: Math.min(0.7, 0.2 * vdd + 0.12),
    n: 1.3,
    kp: mobility * cox,
    lambda1: 0.08 * Math.max(0.5, Math.min(2, lmin / 0.15)) ** 0.25,
    esat: dev.kind === "nmos" ? 6 : 12,
    // Intrinsic gate capacitance plus overlap (0.3 fF/µm).
    cgg: (w, l) => (2 / 3) * cox * w * 1e-6 * l * 1e-6 + 0.3e-15 * w,
  };
}

/** EKV drain current at the reference width: smooth from weak to strong inversion. */
function ekv(a: Analytical, w: number, l: number, vgs: number): { id: number; gm: number } {
  const ut = 0.02585;
  const is = 2 * a.n * a.kp * ut * ut * (w / l);
  const x = (vgs - a.vth) / (2 * a.n * ut);
  const f = x > 40 ? x : Math.log1p(Math.exp(x));
  const s = x > 40 ? 1 : 1 / (1 + Math.exp(-x));
  const vov = Math.max(0, vgs - a.vth);
  const vsat = 1 + vov / (a.esat * l);
  const id = (is * f * f) / vsat;
  // d/dvgs of is f² / vsat
  const gm = (is * 2 * f * s) / (2 * a.n * ut) / vsat - (vov > 0 ? (is * f * f) / (vsat * vsat) / (a.esat * l) : 0);
  return { id, gm: Math.max(gm, 1e-30) };
}

/** An instant gm/ID table from an EKV model of the device; for previews before a real run. */
export function buildAnalyticalGmidTable(pdk: Pdk, deviceId: string, l?: number, opts: { vds?: number; steps?: number } = {}): GmidTable {
  const dev = mosDevice(pdk, deviceId);
  const a = analyticalParams(pdk, dev);
  const vdd = pdk.supplies[dev.supply]?.nominal ?? pdk.supplies[pdk.defaultSupply].nominal;
  const len = clampParam(dev.params.l, l ?? minOf(dev.params.l, 0.15));
  const w = referenceWidth(dev);
  const vds = Math.min(vdd, opts.vds ?? vdd / 2);
  const steps = Math.max(21, Math.round(opts.steps ?? 121));
  const lambda = a.lambda1 / len;
  const points: GmidPoint[] = [];
  for (let i = 1; i < steps; i++) {
    const vgs = (vdd * i) / (steps - 1);
    const { id: id0, gm } = ekv(a, w, len, vgs);
    const id = id0 * (1 + lambda * vds);
    const gds = lambda * id0;
    const gmS = gm * (1 + lambda * vds);
    if (id < 1e-13) continue;
    points.push({ vgs, id, idPerW: id / w, gm: gmS, gds, gmId: gmS / id, gmRo: gmS / gds, vov: vgs - a.vth, ft: gmS / (2 * Math.PI * a.cgg(w, len)) });
  }
  return { pdkId: pdk.id, deviceId: dev.id, l: len, vds, corner: pdk.simulator.ngspice.defaultCorner, points, wRef: w, source: "analytical", ftEstimated: true, vth: a.vth };
}

// ---------- inverse sizing ----------

/** The part of the table from the gm/ID peak upward in VGS, where gm/ID falls steadily with current density. */
export function usableBranch(table: GmidTable): GmidPoint[] {
  const pts = [...table.points].sort((a, b) => a.vgs - b.vgs);
  if (!pts.length) return pts;
  let peak = 0;
  for (let i = 1; i < pts.length; i++) if (pts[i].gmId > pts[peak].gmId) peak = i;
  const out = [pts[peak]];
  for (let i = peak + 1; i < pts.length; i++) if (pts[i].gmId < out[out.length - 1].gmId) out.push(pts[i]);
  return out;
}

/** Interpolates every column of the table at a gm/ID value. */
export function interpolateGmid(table: GmidTable, gmId: number): { point: GmidPoint; clamped: "high" | "low" | null } {
  const br = usableBranch(table);
  if (!br.length) throw new Error("The gm/ID table is empty.");
  if (gmId >= br[0].gmId) return { point: br[0], clamped: gmId > br[0].gmId * 1.0001 ? "high" : null };
  const last = br[br.length - 1];
  if (gmId <= last.gmId) return { point: last, clamped: gmId < last.gmId * 0.9999 ? "low" : null };
  let i = 0;
  while (i < br.length - 2 && br[i + 1].gmId > gmId) i++;
  const a = br[i];
  const b = br[i + 1];
  const f = (a.gmId - gmId) / (a.gmId - b.gmId);
  const lin = (x: number, y: number) => x + (y - x) * f;
  const log = (x: number, y: number) => (x > 0 && y > 0 ? Math.exp(Math.log(x) + (Math.log(y) - Math.log(x)) * f) : lin(x, y));
  return {
    point: {
      vgs: lin(a.vgs, b.vgs),
      id: log(a.id, b.id),
      idPerW: log(a.idPerW, b.idPerW),
      gm: log(a.gm, b.gm),
      gds: log(a.gds, b.gds),
      gmId,
      gmRo: lin(a.gmRo, b.gmRo),
      vov: lin(a.vov, b.vov),
      ft: log(a.ft, b.ft),
    },
    clamped: null,
  };
}

/** Inversion level for a gm/ID value: weak above ~20 /V, strong below ~10 /V. */
export function inversionRegion(gmId: number): "weak" | "moderate" | "strong" {
  return gmId >= 20 ? "weak" : gmId >= 10 ? "moderate" : "strong";
}

/**
 * Splits the total width one instance needs into fingers. The table was taken on a single
 * finger `wRef` wide, so fingers about that wide keep the current density it reports;
 * each finger stays at least the package's minimum width, the finger count within its
 * limits and the total within the package's maximum (the package's `w` is the total width
 * of an instance across its fingers). Without a finger parameter the instance is one finger.
 */
export function fingerSplit(dev: PdkDevice | undefined, wInst: number, wRef: number, unit?: number): { fingers: number; wFinger: number } {
  const wDef = dev?.params.w;
  if (!wDef) return { fingers: 1, wFinger: Number(wInst.toPrecision(4)) };
  const fk = dev ? fingerKey(dev) : undefined;
  const fDef = fk ? dev!.params[fk] : undefined;
  const wmin = minOf(wDef, 0);
  const wmax = wDef.choices?.length ? Math.max(...wDef.choices) : wDef.max;
  let fingers = 1;
  if (fDef && unit !== undefined && unit > 0) {
    // A unit finger given (a mirror's copies built from its diode's finger): whole fingers of it.
    const wFinger = clampParam(wDef, unit);
    let n = Math.max(1, Math.round(clampParam(fDef, Math.max(1, Math.round(wInst / wFinger)))));
    // Rounding up to whole fingers must not take the total past the package's maximum.
    if (wmax !== undefined) n = Math.max(1, Math.min(n, Math.floor(wmax / wFinger + 1e-9)));
    return { fingers: n, wFinger };
  }
  if (fDef && wRef > 0) {
    const byRef = Math.max(1, Math.round(wInst / wRef));
    const byMin = wmin > 0 ? Math.max(1, Math.floor(wInst / wmin + 1e-9)) : byRef;
    fingers = Math.max(1, Math.round(clampParam(fDef, Math.min(byRef, byMin))));
  }
  let wFinger = clampParam(wDef, wInst / fingers);
  // Rounding each finger up must not take the total past the package's maximum.
  if (wmax !== undefined && wDef.step && !wDef.choices?.length) {
    while (wFinger * fingers > wmax + 1e-9 && wFinger - wDef.step >= wmin - 1e-12) wFinger = Number((wFinger - wDef.step).toPrecision(10));
  }
  return { fingers, wFinger };
}

/**
 * Sizes a transistor for a gm/ID and either a drain current or a transconductance:
 * reads the current density at that gm/ID from the table and solves for the width,
 * rounded and clamped to what the PDK allows: split into fingers about as wide as the
 * characterised device when the device has a finger parameter, with a multiplier when the
 * total is beyond the widest instance the package allows.
 */
export function sizeFromGmid(table: GmidTable, target: { gmId: number; id?: number; gm?: number; wFinger?: number }, pdk?: Pdk): GmidSizing {
  const warnings: string[] = [];
  if (!(target.gmId > 0)) throw new Error("The target gm/ID must be above zero.");
  if (!(target.id !== undefined && target.id > 0) && !(target.gm !== undefined && target.gm > 0)) throw new Error("Give a target drain current or transconductance above zero.");
  const { point, clamped } = interpolateGmid(table, target.gmId);
  if (clamped === "high") warnings.push(`gm/ID of ${target.gmId.toFixed(1)} /V is beyond weak inversion for this device; the highest reachable is ${point.gmId.toFixed(1)} /V.`);
  if (clamped === "low") warnings.push(`gm/ID of ${target.gmId.toFixed(1)} /V needs more gate voltage than the supply allows; the lowest reachable is ${point.gmId.toFixed(1)} /V.`);
  const gmId = point.gmId;
  let id = target.id !== undefined && target.id > 0 ? target.id : target.gm! / gmId;
  const wantW = id / point.idPerW;
  const dev = pdk ? pdk.devices.find((d) => d.id === table.deviceId) : undefined;
  const wDef = dev?.params.w;
  let m = 1;
  if (wDef) {
    const wmax = wDef.choices?.length ? Math.max(...wDef.choices) : wDef.max;
    if (wmax !== undefined && wantW > wmax) {
      m = Math.ceil(wantW / wmax);
      const mDef = dev?.params.m;
      if (mDef?.max !== undefined && m > mDef.max) {
        m = mDef.max;
        warnings.push(`The width needed (${wantW.toFixed(2)} µm) is more than ${dev!.label} allows even with ${m} in parallel.`);
      }
    }
  }
  const wInst = wantW / m;
  if (target.wFinger !== undefined && !(target.wFinger > 0)) throw new Error("The finger width must be above zero.");
  const unit = target.wFinger;
  if (unit !== undefined && dev && !fingerKey(dev)) warnings.push(`${dev.label} has no finger parameter, so the finger width ${unit} µm is not used: the instance is one finger.`);
  const { fingers, wFinger } = fingerSplit(dev, wInst, table.wRef, unit);
  if (wDef && wFinger > wInst / fingers + Math.max(1e-9, (wDef.step ?? 0) / 2 + 1e-9) && wFinger <= minOf(wDef, 0) + 1e-9) {
    warnings.push(`The width ${(wInst / fingers).toFixed(3)} µm is below the minimum ${wFinger} µm; the current rises to keep gm/ID.`);
  }
  const w = Number((wFinger * fingers).toPrecision(10));
  // Keep the gm/ID (the bias point): the current follows the width actually used.
  const wTotal = w * m;
  const idActual = point.idPerW * wTotal;
  const shape = `W = ${w} µm${fingers > 1 ? ` (${fingers} × ${wFinger} µm)` : ""}${m > 1 ? ` × ${m}` : ""}`;
  if (Math.abs(idActual - id) / id > 0.02) warnings.push(`With ${shape} the drain current is ${(idActual * 1e6).toPrecision(3)} µA.`);
  id = idActual;
  const gm = gmId * id;
  const gds = point.gds * (wTotal / table.wRef);
  const ro = gds > 0 ? 1 / gds : Infinity;
  if (point.vov < -0.05 && gmId < 10) warnings.push("The device is near threshold at this length; check the result with an operating-point run.");
  const ftEstimated = table.ftEstimated ?? table.source !== "ngspice";
  if (ftEstimated && table.source === "ngspice") warnings.push(`fT is an estimate: ${dev?.label ?? table.deviceId} declares no gate capacitance (cgg) in its package, so ngspice could not give it. Add cgg to the device's op.values in pdk.json.`);
  const params: Record<string, number> = { w, l: table.l };
  const fk = dev ? fingerKey(dev) : undefined;
  if (fk) params[fk] = fingers;
  if (!dev || dev.params.m) params.m = m;
  return { w, l: table.l, fingers, wFinger, m, params, id, gm, gmId, ro, gmRo: gm * ro, vov: point.vov, vgs: point.vgs, ft: point.ft, ftEstimated, idPerW: point.idPerW, warnings };
}

/**
 * Inverse sizing checked against the real models: sizes from a characterisation, then
 * re-characterises at the finger width found (narrow and short devices do not scale
 * linearly with W) until the size settles. Usually one or two extra runs of about 50 ms.
 */
export async function sizeFromGmidNgspice(
  pdk: Pdk,
  deviceId: string,
  target: { gmId: number; id?: number; gm?: number; wFinger?: number },
  opts: GmidOptions = {},
  run?: (netlist: string) => Promise<GmidPlotLike[]>,
  start?: GmidTable,
): Promise<{ sizing: GmidSizing; table: GmidTable }> {
  let table = start && start.source === "ngspice" && start.deviceId === deviceId ? start : await characterizeGmidNgspice(pdk, deviceId, opts, run);
  let sizing = sizeFromGmid(table, target, pdk);
  // The table is taken on one finger: re-characterise at the finger width chosen.
  for (let i = 0; i < 4 && Math.abs(sizing.wFinger - table.wRef) > 0.02 * sizing.wFinger; i++) {
    table = await characterizeGmidNgspice(pdk, deviceId, { ...opts, l: table.l, vds: table.vds, corner: table.corner, w: sizing.wFinger }, run);
    const next = sizeFromGmid(table, target, pdk);
    const settled = next.w === sizing.w && next.m === sizing.m && next.fingers === sizing.fingers;
    sizing = next;
    if (settled) break;
  }
  return { sizing, table };
}

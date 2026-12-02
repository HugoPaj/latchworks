// RF transistor sizing for any PDK, the RF counterpart of core/gmid.ts: fT, fmax, NFmin and
// the optimum source impedance Zopt against current density, for MOSFETs (drain current per
// micron of width) and bipolars / SiGe HBTs (collector current per emitter). An analytical
// estimate from the package's limits opens instantly; `characterizeRfNgspice` measures the
// real models with two-port S-parameter and noise runs (.sp with noise) through ngspice.
// `sizeForRfTarget` turns a mode (peak fT, peak fmax, minimum NF, or a chosen density) and a
// current or gm into a size.
//
// Pure except `characterizeRfNgspice`, which loads the Node-only runner on demand when no
// runner is given, so UI code can import this file.

import { buildAnalyticalGmidTable, clampParam } from "./gmid.ts";
import { buildNetlist, type Circuit, type Instance } from "./netlist.ts";
import { findDevice, type Pdk, type PdkDevice, type PdkParam } from "./pdk.ts";
import { h21FromS, masonGainPoint, type Complex } from "./rf.ts";

export type RfDeviceKind = "mos" | "bjt";

export interface RfPoint {
  /** Bias voltage magnitude: VGS for a MOSFET, VBE for a bipolar, V. */
  vbias: number;
  /** Current at the reference size (drain or collector), A. */
  current: number;
  /**
   * Current density: A per µm of width for a MOSFET (1 A/µm = 10⁶ µA/µm = 10⁶ mA/mm), A per
   * emitter (or per device when it has no emitter count) for a bipolar.
   */
  density: number;
  /** Transconductance at the reference size, S. */
  gm: number;
  ft: number;
  fmax: number;
  /** Minimum noise figure at the table's frequency, dB. */
  nfMinDb: number;
  /** Optimum source impedance at the reference size, ohms. */
  zOpt: Complex;
}

export interface RfTable {
  pdkId: string;
  deviceId: string;
  kind: RfDeviceKind;
  polarity: 1 | -1;
  /** Frequency NFmin and Zopt are taken at, Hz. */
  freq: number;
  /** MOS: channel length and reference width (µm). Bipolar: emitters of the reference device. */
  l?: number;
  wRef?: number;
  nxRef?: number;
  /** Drain / collector-emitter voltage magnitude, V. */
  vds: number;
  corner: string;
  points: RfPoint[];
  source: "ngspice" | "analytical";
  /** "µA/µm" or "mA/emitter" — how the UI shows `density`. */
  densityUnit: "µA/µm" | "mA/emitter" | "mA/device";
}

export type RfMode = "peak_ft" | "peak_fmax" | "min_nf" | "custom";

export interface RfTarget {
  mode: RfMode;
  /** Bias current, A (or give gm). */
  current?: number;
  /** Transconductance, S, used when no current is given. */
  gm?: number;
  /** Custom mode: the density to bias at, in the table's own unit (A/µm or A per emitter). */
  density?: number;
}

export interface RfSizing {
  kind: RfDeviceKind;
  /** MOS: total width per instance (µm), length, fingers (nf / ng) and multiplier. */
  w?: number;
  l?: number;
  fingers?: number;
  /** Bipolar: emitters per device. */
  nx?: number;
  m: number;
  /** The parameters to put on the part, by the package's own names. */
  params: Record<string, number>;
  current: number;
  density: number;
  gm: number;
  ft: number;
  fmax: number;
  nfMinDb: number;
  zOpt: Complex;
  vbias: number;
  warnings: string[];
}

export interface RfCharOptions {
  /** Frequency of NFmin / Zopt, Hz (default 2.4 GHz). */
  freq?: number;
  /** MOS channel length, µm (default the minimum). */
  l?: number;
  /** Drain / collector voltage magnitude, V (default half the device's supply, at most 1.2 V for a SiGe HBT). */
  vds?: number;
  corner?: string;
  temperature?: number;
  /** Bias points (default 16). */
  steps?: number;
}

// ---------- devices ----------

const isMos = (d: PdkDevice) => d.kind === "nmos" || d.kind === "pmos";
const isBjt = (d: PdkDevice) => d.kind === "npn" || d.kind === "pnp";

/** The transistors RF sizing can work on: MOSFETs (NMOS first) and bipolars (NPN first). */
export function rfDevices(pdk: Pdk): PdkDevice[] {
  const order = { nmos: 0, npn: 1, pmos: 2, pnp: 3 } as Record<string, number>;
  return pdk.devices.filter((d) => (isMos(d) && d.params.w && d.params.l) || isBjt(d)).sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9));
}

const minOf = (def: PdkParam | undefined, fallback: number) => (def?.choices?.length ? Math.min(...def.choices) : def?.min ?? def?.default ?? fallback);
const supplyOf = (pdk: Pdk, dev: PdkDevice) => pdk.supplies[dev.supply]?.nominal ?? pdk.supplies[pdk.defaultSupply].nominal;
const fingerParam = (dev: PdkDevice) => (dev.params.nf ? "nf" : dev.params.ng ? "ng" : null);

function rfDevice(pdk: Pdk, deviceId: string): PdkDevice {
  const dev = findDevice(pdk, deviceId);
  if (!isMos(dev) && !isBjt(dev)) throw new Error(`${dev.label} is not a transistor; RF sizing needs a MOSFET or a bipolar.`);
  if (isMos(dev) && (!dev.params.w || !dev.params.l)) throw new Error(`${dev.label} has no width and length parameters.`);
  return dev;
}

/** Emitter area of a bipolar, µm², from its parameters or the size in its name ("10p00x10p00", "W1p00L2p00"). */
function emitterArea(dev: PdkDevice): number {
  const num = (s: string) => Number(s.replace("p", "."));
  const xy = /(\d+p\d+)x(\d+p\d+)/i.exec(dev.id);
  if (xy) return num(xy[1]) * num(xy[2]);
  const wl = /W(\d+p\d+)L(\d+p\d+)/i.exec(dev.id);
  if (wl) return num(wl[1]) * num(wl[2]);
  const le = dev.params.le?.default ?? 0.9;
  return 0.07 * le;
}

/** A SiGe HBT (an emitter count and a low breakdown) rather than a parasitic CMOS bipolar. */
const isHbt = (dev: PdkDevice) => !!dev.params.nx && (dev.ratings?.vMax ?? 5) <= 3;

// ---------- analytical estimate ----------

/**
 * An instant RF table from simple device models: EKV with gate resistance and overlap
 * capacitance for MOSFETs (NFmin and Zopt from the classic channel-noise model), and a
 * transit-time model with a Kirk-effect roll-off for bipolars. Good for the shape of the
 * curves and a first size; characterise with ngspice before committing.
 */
export function buildAnalyticalRfTable(pdk: Pdk, deviceId: string, opts: RfCharOptions = {}): RfTable {
  const dev = rfDevice(pdk, deviceId);
  const freq = opts.freq ?? 2.4e9;
  if (!(freq > 0)) throw new Error("The RF frequency must be above zero.");
  const w = 2 * Math.PI * freq;
  const vdd = supplyOf(pdk, dev);
  const corner = pdk.simulator.ngspice.defaultCorner;
  if (isMos(dev)) {
    const l = clampParam(dev.params.l, opts.l ?? minOf(dev.params.l, 0.15));
    const g = buildAnalyticalGmidTable(pdk, dev.id, l, { vds: opts.vds, steps: 121 });
    const wRef = g.wRef;
    // Fingers of about 2 µm, poly sheet ≈ 8 Ω/□ contacted at one end (R = Rsh·Wf / (3·L·nf)).
    const fingers = Math.max(1, Math.round(wRef / 2));
    const rg = (8 * (wRef / fingers)) / (3 * l * fingers);
    const cgd = 0.3e-15 * wRef;
    const points: RfPoint[] = [];
    for (const p of g.points) {
      if (p.idPerW < 1e-9 || p.vov < -0.1) continue;
      const cgs = p.gm / (2 * Math.PI * p.ft) - cgd;
      const ft = p.ft;
      const fmax = ft / (2 * Math.sqrt(Math.max(1e-12, p.gds * rg + 2 * Math.PI * ft * rg * cgd)));
      // Channel noise (γ = 2, δ = 4, |c| = 0.395, α ≈ 0.85): Fmin ≈ 1 + 2.3·f/fT, plus the gate resistance.
      const fmin = 1 + 2.3 * (freq / ft) * Math.sqrt(1 + 2 * p.gm * rg);
      const wc = w * Math.max(cgs, 1e-18);
      points.push({ vbias: p.vgs, current: p.id, density: p.idPerW, gm: p.gm, ft, fmax, nfMinDb: 10 * Math.log10(fmin), zOpt: { re: 0.288 / wc + rg, im: 0.707 / wc } });
    }
    return { pdkId: pdk.id, deviceId: dev.id, kind: "mos", polarity: dev.kind === "nmos" ? 1 : -1, freq, l, wRef, vds: g.vds, corner, points, source: "analytical", densityUnit: "µA/µm" };
  }
  // Bipolar: per emitter (SiGe HBT) or per device.
  const hbt = isHbt(dev);
  const area = emitterArea(dev);
  const fast = hbt && (dev.ratings?.vMax ?? 2) < 2;
  const tauF = hbt ? (fast ? 0.45e-12 : 1.1e-12) : 25e-12 * Math.sqrt(Math.max(area, 0.25));
  const ikirk = hbt ? 14e-3 * area : 0.3e-3 * area;
  const cje = hbt ? 12e-15 * area + 2e-15 : 1.5e-15 * area + 5e-15;
  const cbc = hbt ? 6e-15 * area + 1.5e-15 : 1e-15 * area + 5e-15;
  const rb = hbt ? 30 / Math.max(area / 0.063, 0.25) : 150 / Math.sqrt(Math.max(area, 0.25));
  const beta = hbt ? 500 : 80;
  const vt = 0.02585;
  const is = hbt ? 1e-18 * area / 0.063 : 1e-17 * area;
  const vds = Math.min(opts.vds ?? (hbt ? Math.min(1.2, (dev.ratings?.vMax ?? 1.6) * 0.75) : vdd / 2), vdd);
  const steps = Math.max(8, Math.round(opts.steps ?? 40));
  const points: RfPoint[] = [];
  for (let i = 0; i < steps; i++) {
    const ic = ikirk * 10 ** (-2.5 + (3 * i) / (steps - 1));
    const gm = ic / vt;
    const tau = tauF * (1 + (ic / ikirk) ** 2) + (cje + cbc) / gm;
    const ft = 1 / (2 * Math.PI * tau);
    const fmax = Math.sqrt(ft / (8 * Math.PI * rb * cbc));
    const r = freq / ft;
    const a = 1 / beta + r * r;
    const fmin = 1 + 1 / beta + Math.sqrt(2 * gm * rb * a);
    points.push({ vbias: vt * Math.log(ic / is), current: ic, density: ic, gm, ft, fmax, nfMinDb: 10 * Math.log10(fmin), zOpt: { re: Math.sqrt(2 * gm * rb + 1) / (gm * Math.sqrt(a)), im: r / (gm * a) } });
  }
  return { pdkId: pdk.id, deviceId: dev.id, kind: "bjt", polarity: dev.kind === "npn" ? 1 : -1, freq, nxRef: 1, vds, corner, points, source: "analytical", densityUnit: dev.params.nx ? "mA/emitter" : "mA/device" };
}

// ---------- characterisation through ngspice ----------

/** Plot-shaped input: what core/rawfile.ts or the app's backend returns. */
export interface RfPlotLike {
  name?: string;
  vars?: { name: string }[];
  variables?: { name: string }[];
  data: ArrayLike<number>[];
  imag?: ArrayLike<number>[];
}

export interface RfBench {
  netlist: string;
  vbias: number;
}

const BIG_L = 10e-3;
const BIG_C = 10e-6;

/**
 * A two-port bench at one bias: the device between RF ports 1 (gate / base) and 2 (drain /
 * collector) through bias tees, the source / emitter at AC ground, an operating point and a
 * noisy S-parameter sweep from f/20 to 4f (fT and fmax are extrapolated at −20 dB/decade).
 */
export function buildRfBench(pdk: Pdk, deviceId: string, vbias: number, opts: RfCharOptions & { wRef?: number; nxRef?: number } = {}): RfBench {
  const dev = rfDevice(pdk, deviceId);
  const freq = opts.freq ?? 2.4e9;
  const vdd = supplyOf(pdk, dev);
  const corner = opts.corner && pdk.simulator.ngspice.corners[opts.corner] ? opts.corner : pdk.simulator.ngspice.defaultCorner;
  const roles = Object.fromEntries(dev.pins.map((p) => [p.role, p.name]));
  const params: Record<string, number> = {};
  for (const [k, def] of Object.entries(dev.params)) params[k] = def.default;
  const pos = dev.kind === "nmos" || dev.kind === "npn";
  let vout: number;
  const conn: Record<string, string> = {};
  if (isMos(dev)) {
    params.l = clampParam(dev.params.l, opts.l ?? minOf(dev.params.l, 0.15));
    params.w = clampParam(dev.params.w, opts.wRef ?? Math.min(dev.params.w.max ?? 10, 5));
    const fp = fingerParam(dev);
    if (fp) params[fp] = clampParam(dev.params[fp], Math.max(1, Math.round(params.w / 2)));
    vout = Math.min(vdd, opts.vds ?? vdd / 2);
    Object.assign(conn, { [roles.gate]: "g", [roles.drain]: "d", [roles.source]: pos ? "0" : "vs" });
    if (roles.bulk) conn[roles.bulk] = pos ? "0" : "vs";
  } else {
    if (dev.params.nx) params.nx = clampParam(dev.params.nx, opts.nxRef ?? 1);
    vout = Math.min(vdd, opts.vds ?? (isHbt(dev) ? Math.min(1.2, (dev.ratings?.vMax ?? 1.6) * 0.75) : vdd / 2));
    Object.assign(conn, { [roles.base]: "g", [roles.collector]: "d", [roles.emitter]: pos ? "0" : "vs" });
    if (roles.substrate) conn[roles.substrate] = "0";
  }
  const top = pos ? 0 : vdd;
  const sgn = pos ? 1 : -1;
  const instances: Instance[] = [
    { id: "X1", device: dev.id, conn, params },
    { id: "VG", source: "voltage", conn: { p: "vg", n: "0" }, dc: top + sgn * vbias },
    { id: "VD", source: "voltage", conn: { p: "vd", n: "0" }, dc: top + sgn * vout },
    { id: "LG", passive: "l", conn: { p: "vg", n: "g" }, value: BIG_L },
    { id: "LD", passive: "l", conn: { p: "vd", n: "d" }, value: BIG_L },
    { id: "CG", passive: "c", conn: { p: "rf1", n: "g" }, value: BIG_C },
    { id: "CD", passive: "c", conn: { p: "rf2", n: "d" }, value: BIG_C },
    { id: "P1", port: 1, z0: 50, conn: { p: "rf1", n: "0" }, dc: 0 },
    { id: "P2", port: 2, z0: 50, conn: { p: "rf2", n: "0" }, dc: 0 },
    ...(pos ? [] : [{ id: "VS", source: "voltage" as const, conn: { p: "vs", n: "0" }, dc: vdd }]),
  ];
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: `rf_${dev.id}`,
    ground: "0",
    instances,
    analyses: [{ type: "op" }, { type: "sp", doNoise: true, scale: "dec", points: 10, start: freq / 20, stop: freq * 4 }],
  };
  return { netlist: buildNetlist(circuit, pdk, { corner, temperature: opts.temperature, save: "all", devicePoints: false }), vbias };
}

const varNames = (p: RfPlotLike) => (p.vars ?? p.variables ?? []).map((v) => v.name.toLowerCase());
function col(p: RfPlotLike, name: string): { re: ArrayLike<number>; im?: ArrayLike<number> } | null {
  const i = varNames(p).indexOf(name);
  return i >= 0 ? { re: p.data[i], im: p.imag?.[i] } : null;
}

/** fT and fmax by extrapolation: f·|h21| and f·√U averaged where they fall at −20 dB/decade. */
function extrapolate(freq: ArrayLike<number>, s: { re: ArrayLike<number>; im: ArrayLike<number> }[]): { ft: number; fmax: number } {
  const fts: number[] = [];
  const fmaxs: number[] = [];
  for (let k = 0; k < freq.length; k++) {
    const at = (c: { re: ArrayLike<number>; im: ArrayLike<number> }): Complex => ({ re: c.re[k], im: c.im[k] });
    const h = h21FromS(at(s[0]), at(s[1]), at(s[2]), at(s[3]));
    const mag = Math.hypot(h.re, h.im);
    if (mag > 1.2 && mag < 40) fts.push(freq[k] * mag);
    const u = masonGainPoint(at(s[0]), at(s[1]), at(s[2]), at(s[3])).u;
    if (u > 1.5 && u < 2000) fmaxs.push(freq[k] * Math.sqrt(u));
  }
  const median = (a: number[]) => (a.length ? a.sort((x, y) => x - y)[a.length >> 1] : NaN);
  return { ft: median(fts), fmax: median(fmaxs) };
}

/** Reads one bias point from a bench's plots (null when the run lacks what is needed). */
export function rfPointFromPlots(table: Pick<RfTable, "freq">, vbias: number, density: (current: number) => number, plots: RfPlotLike[]): RfPoint | null {
  const op = plots.find((p) => (p.name ?? "").toLowerCase().startsWith("operating point"));
  const sp = plots.find((p) => (p.name ?? "").toLowerCase().startsWith("sp"));
  if (!sp) return null;
  const freq = sp.data[0];
  const ss = ["s_1_1", "s_1_2", "s_2_1", "s_2_2"].map((n) => col(sp, n));
  if (ss.some((c) => !c?.im)) return null;
  const s = ss.map((c) => ({ re: c!.re, im: c!.im! }));
  const { ft, fmax } = extrapolate(freq, s);
  const id = op ? Math.abs(col(op, "i(vvd)")?.re[0] ?? NaN) : NaN;
  if (!(id > 0) || !Number.isFinite(ft)) return null;
  // Noise parameters at the table frequency (log interpolation between the sweep points).
  let k = 0;
  while (k < freq.length - 2 && freq[k + 1] < table.freq) k++;
  const t = Math.log(table.freq / freq[k]) / Math.log(freq[k + 1] / freq[k]);
  const lerp = (a: ArrayLike<number> | undefined) => (a ? a[k] + t * (a[k + 1] - a[k]) : NaN);
  const nfmin = col(sp, "nfmin");
  const sopt = col(sp, "sopt") ?? col(sp, "gopt") ?? col(sp, "gammaopt");
  const gOpt: Complex = { re: lerp(sopt?.re), im: lerp(sopt?.im) };
  const d = (1 - gOpt.re) ** 2 + gOpt.im ** 2;
  const zOpt = Number.isFinite(gOpt.re) && d > 1e-12 ? { re: (50 * (1 - gOpt.re ** 2 - gOpt.im ** 2)) / d, im: (50 * 2 * gOpt.im) / d } : { re: NaN, im: NaN };
  // gm from S21 at the lowest frequency: S21 ≈ −2·gm·Z0 / (1 + gds·Z0) for a short-circuit-ish load.
  const s21lo = Math.hypot(s[2].re[0], s[2].im[0]);
  return { vbias, current: id, density: density(id), gm: s21lo / (2 * 50), ft, fmax: Number.isFinite(fmax) ? fmax : NaN, nfMinDb: lerp(nfmin?.re), zOpt };
}

/**
 * Characterises a transistor with the package's real models: a two-port S-parameter and noise
 * run at each bias (VGS or VBE) through ngspice. `run` replaces the bundled runner (the app's
 * backend); without it the PDK must be a loaded package or one whose id is installed. Bias
 * points where a run fails or the models report no noise keep the analytical NFmin and Zopt.
 */
export async function characterizeRfNgspice(pdk: Pdk, deviceId: string, opts: RfCharOptions = {}, run?: (netlist: string) => Promise<RfPlotLike[]>): Promise<RfTable> {
  const dev = rfDevice(pdk, deviceId);
  const runner =
    run ??
    (async (netlist: string) => {
      const ng = "./ngspice.ts";
      const pn = "./pdk-node.ts";
      const { runNetlist } = (await import(/* @vite-ignore */ ng)) as { runNetlist(n: string, p: Pdk): { plots: RfPlotLike[] } };
      const { loadPdk } = (await import(/* @vite-ignore */ pn)) as { loadPdk(id: string): Pdk };
      const loaded = "dataDir" in pdk ? pdk : loadPdk(pdk.id);
      return runNetlist(netlist, loaded).plots;
    });
  const analytic = buildAnalyticalRfTable(pdk, deviceId, opts);
  const vdd = supplyOf(pdk, dev);
  const steps = Math.max(4, Math.min(40, Math.round(opts.steps ?? 16)));
  const lo = isMos(dev) ? Math.min(0.25, vdd * 0.2) : 0.6;
  const hi = isMos(dev) ? vdd : isHbt(dev) ? 1.0 : 0.85;
  const wRef = analytic.wRef;
  const benchOpts = { ...opts, l: analytic.l, vds: analytic.vds, wRef, nxRef: 1 };
  const density = (i: number) => (isMos(dev) ? i / (wRef ?? 1) : i);
  const points: RfPoint[] = [];
  for (let i = 0; i < steps; i++) {
    const vb = Number((lo + ((hi - lo) * i) / (steps - 1)).toFixed(4));
    let plots: RfPlotLike[];
    try {
      plots = await runner(buildRfBench(pdk, deviceId, vb, benchOpts).netlist);
    } catch {
      continue;
    }
    const p = rfPointFromPlots(analytic, vb, density, plots);
    if (!p) continue;
    if (!Number.isFinite(p.nfMinDb) || !Number.isFinite(p.zOpt.re)) {
      // The models gave no noise parameters: take them from the estimate at the same density.
      const near = analytic.points.reduce((a, b) => (Math.abs(Math.log(b.density / p.density)) < Math.abs(Math.log(a.density / p.density)) ? b : a));
      if (!Number.isFinite(p.nfMinDb)) p.nfMinDb = near.nfMinDb;
      if (!Number.isFinite(p.zOpt.re)) p.zOpt = near.zOpt;
    }
    if (!Number.isFinite(p.fmax)) p.fmax = p.ft;
    points.push(p);
  }
  if (points.length < 2) throw new Error(`ngspice gave no usable RF points for ${dev.label}. Check the models are installed (npm run setup), or use the analytical estimate.`);
  points.sort((a, b) => a.density - b.density);
  return { ...analytic, points, source: "ngspice" };
}

// ---------- sizing ----------

/** The bias point a mode asks for: peak fT, peak fmax, lowest NFmin, or the nearest to a density. */
export function rfBiasPoint(table: RfTable, target: Pick<RfTarget, "mode" | "density">): RfPoint {
  const pts = table.points.filter((p) => Number.isFinite(p.ft) && p.current > 0);
  if (!pts.length) throw new Error("The RF table is empty. Characterise the device again.");
  const best = (score: (p: RfPoint) => number) => pts.reduce((a, b) => (score(b) > score(a) ? b : a));
  switch (target.mode) {
    case "peak_ft":
      return best((p) => p.ft);
    case "peak_fmax":
      return best((p) => (Number.isFinite(p.fmax) ? p.fmax : -Infinity));
    case "min_nf":
      return best((p) => (Number.isFinite(p.nfMinDb) ? -p.nfMinDb : -Infinity));
    case "custom": {
      if (!(target.density !== undefined && target.density > 0)) throw new Error("Enter the current density to bias at.");
      const d = target.density;
      const sorted = [...pts].sort((a, b) => a.density - b.density);
      if (d <= sorted[0].density) return sorted[0];
      if (d >= sorted[sorted.length - 1].density) return sorted[sorted.length - 1];
      let k = 0;
      while (sorted[k + 1].density < d) k++;
      const a = sorted[k];
      const b = sorted[k + 1];
      const t = Math.log(d / a.density) / Math.log(b.density / a.density);
      const lin = (x: number, y: number) => x + t * (y - x);
      const log = (x: number, y: number) => (x > 0 && y > 0 ? Math.exp(lin(Math.log(x), Math.log(y))) : lin(x, y));
      return { vbias: lin(a.vbias, b.vbias), current: log(a.current, b.current), density: d, gm: log(a.gm, b.gm), ft: log(a.ft, b.ft), fmax: log(a.fmax, b.fmax), nfMinDb: lin(a.nfMinDb, b.nfMinDb), zOpt: { re: log(a.zOpt.re, b.zOpt.re), im: lin(a.zOpt.im, b.zOpt.im) } };
    }
  }
}

/**
 * Sizes a transistor for an RF target: the bias density from the mode, the current (or gm)
 * asked for, and the width (MOS: fingers of about 2 µm, a multiplier past the widest allowed)
 * or the emitter count (bipolar: emitters per device, then a multiplier). Zopt scales with the
 * inverse of the size, so it is reported for the device as sized.
 */
export function sizeForRfTarget(table: RfTable, pdk: Pdk, deviceId: string, target: RfTarget): RfSizing {
  const dev = rfDevice(pdk, deviceId);
  const pt = rfBiasPoint(table, target);
  const warnings: string[] = [];
  const gmPerI = pt.gm / pt.current;
  let current = target.current !== undefined && target.current > 0 ? target.current : target.gm !== undefined && target.gm > 0 ? target.gm / gmPerI : NaN;
  if (!(current > 0)) throw new Error("Give a bias current or a transconductance above zero.");
  const params: Record<string, number> = {};
  for (const [k, def] of Object.entries(dev.params)) params[k] = def.default;
  let m = 1;
  let scale: number;
  const out: Partial<RfSizing> = {};
  if (table.kind === "mos") {
    const wTotal = current / pt.density;
    const wDef = dev.params.w;
    const wmax = wDef.choices?.length ? Math.max(...wDef.choices) : wDef.max ?? Infinity;
    if (wTotal > wmax) m = Math.ceil(wTotal / wmax);
    const mDef = dev.params.m;
    if (mDef?.max !== undefined && m > mDef.max) {
      m = mDef.max;
      warnings.push(`The width needed (${wTotal.toFixed(1)} µm) is more than ${dev.label} allows even with ${m} in parallel.`);
    }
    const w = clampParam(wDef, wTotal / m);
    const fp = fingerParam(dev);
    const fingers = fp ? clampParam(dev.params[fp], Math.max(1, Math.round(w / 2))) : 1;
    if (fp) params[fp] = fingers;
    params.w = w;
    params.l = table.l ?? clampParam(dev.params.l, minOf(dev.params.l, 0.15));
    if (dev.params.m) params.m = m;
    const actual = w * m;
    if (Math.abs(actual - wTotal) / wTotal > 0.02) warnings.push(`W = ${w} µm${m > 1 ? ` × ${m}` : ""} gives ${(pt.density * actual * 1e3).toPrecision(3)} mA at the same density.`);
    current = pt.density * actual;
    scale = actual / (table.wRef ?? actual);
    Object.assign(out, { w, l: params.l, fingers });
  } else {
    const per = current / pt.density;
    const nxDef = dev.params.nx;
    let nx = 1;
    if (nxDef) {
      const nxMax = nxDef.max ?? 10;
      m = Math.max(1, Math.ceil(per / nxMax));
      nx = clampParam(nxDef, Math.ceil(per / m));
      params.nx = nx;
    } else m = Math.max(1, Math.round(per));
    const mDef = dev.params.m;
    if (mDef?.max !== undefined && m > mDef.max) {
      m = mDef.max;
      warnings.push(`That current needs more than ${mDef.max} ${dev.label} in parallel.`);
    }
    if (dev.params.m) params.m = m;
    const units = nx * m;
    if (Math.abs(units - per) / per > 0.05) warnings.push(`${units} emitter${units > 1 ? "s" : ""} at the same density draw ${(pt.density * units * 1e3).toPrecision(3)} mA.`);
    current = pt.density * units;
    scale = units / (table.nxRef ?? 1);
    Object.assign(out, { nx });
  }
  if (table.source === "analytical") warnings.push("These numbers are an analytical estimate. Characterise with ngspice before committing the size.");
  const zOpt = { re: pt.zOpt.re / scale, im: pt.zOpt.im / scale };
  if (table.freq > pt.ft / 3) warnings.push(`At ${(table.freq / 1e9).toPrecision(3)} GHz the device runs above fT/3; expect little gain. Use a faster device or a lower frequency.`);
  return { kind: table.kind, ...out, m, params, current, density: pt.density, gm: gmPerI * current, ft: pt.ft, fmax: pt.fmax, nfMinDb: pt.nfMinDb, zOpt, vbias: pt.vbias, warnings };
}

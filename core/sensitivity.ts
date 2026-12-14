// Parameter sensitivity (tornado chart) and per-device noise contributors.
//
// - `runSensitivity` perturbs each parameter ±delta around nominal (central finite
//   difference) and reports how every metric moves; `buildTornadoRows` sorts the bars.
// - `runMismatchContribution` measures each transistor's share of a metric's Vth-mismatch σ.
// - `analyzeDeviceNoise` runs (or parses) an ngspice `.noise` analysis with per-generator
//   summaries and attributes the integrated noise to every device, split into thermal (white)
//   and flicker (1/f) parts. When the simulator's per-device vectors are not available it
//   falls back to a physical small-signal estimate (4kTγgm, 4kT/R, Kf·gm²/(Cox·W·L·f)).
//
// Pure: runs in the UI and in Node. Running ngspice from Node loads the simulator lazily.

import { buildNetlist, type Circuit, type DeviceInstance, type Instance, type NetlistOptions, type PassiveInstance, type Subcircuit } from "./netlist.ts";
import type { OpValues } from "./oppoint.ts";
import { findDevice, ratedVoltage, type Pdk } from "./pdk.ts";
import type { PlotLike } from "./optimizer.ts";

export type { PlotLike };

// ---------- sensitivity ----------

export interface SensitivityParam {
  name: string;
  nominal: number;
  /** Overrides the run's deltaPct for this parameter. */
  deltaPct?: number;
  /** Perturbed values are kept inside these bounds (the difference becomes one-sided-safe). */
  min?: number;
  max?: number;
}

export type SensitivityEvaluator = (values: Record<string, number>) => Promise<Record<string, number | null>> | Record<string, number | null>;

export interface SensitivityEntry {
  param: string;
  nominalParam: number;
  lowParam: number;
  highParam: number;
  nominalMetric: number | null;
  lowMetric: number | null;
  highMetric: number | null;
  /** highMetric - lowMetric. */
  span: number | null;
  /** dM/dp by central difference. */
  derivative: number | null;
  /** (ΔM/M) / (Δp/p): percent change of the metric per percent change of the parameter. */
  normalizedSensitivity: number | null;
}

export interface SensitivityError {
  param?: string;
  values: Record<string, number>;
  message: string;
}

export interface SensitivityResult {
  params: SensitivityParam[];
  metrics: string[];
  nominal: Record<string, number | null>;
  /** metric -> one entry per parameter, in parameter order. */
  entries: Record<string, SensitivityEntry[]>;
  evaluations: number;
  stopped: boolean;
  /** Any evaluation errors caught during the sweep, with parameter context. */
  errors: SensitivityError[];
}

export interface SensitivityOptions {
  /** Perturbation in percent of the nominal value (default 5). */
  deltaPct?: number;
  /** Metrics to report; every metric the evaluator returns when left out. */
  metrics?: string[];
  /** Pre-computed nominal metrics to avoid re-evaluating the baseline circuit. */
  nominal?: Record<string, number | null>;
  onProgress?: (done: number, total: number) => void;
  onError?: (error: SensitivityError) => void;
  shouldStop?: () => boolean;
}

const finite = (v: number | null | undefined): v is number => v !== null && v !== undefined && Number.isFinite(v);

/** Perturbs every parameter ±deltaPct around nominal and measures how the metrics move. */
export async function runSensitivity(params: SensitivityParam[], evaluate: SensitivityEvaluator, opts: SensitivityOptions = {}): Promise<SensitivityResult> {
  const base: Record<string, number> = Object.fromEntries(params.map((p) => [p.name, p.nominal]));
  // The low and high values, each kept inside the parameter's bounds.
  const stepsOf = (p: SensitivityParam) => {
    const pct = (p.deltaPct ?? opts.deltaPct ?? 5) / 100;
    const d = Math.abs(p.nominal) > 1e-30 ? Math.abs(p.nominal) * pct : pct;
    return { lowParam: Math.max(p.min ?? -Infinity, p.nominal - d), highParam: Math.min(p.max ?? Infinity, p.nominal + d) };
  };
  const total = (opts.nominal ? 0 : 1) + params.reduce((n, p) => {
    const { lowParam, highParam } = stepsOf(p);
    return n + (lowParam === p.nominal ? 0 : 1) + (highParam === p.nominal ? 0 : 1);
  }, 0);
  let done = 0;
  let stopped = false;
  const errors: SensitivityError[] = [];
  const run = async (values: Record<string, number>, param?: string) => {
    if (opts.shouldStop?.()) {
      stopped = true;
      return null;
    }
    let out: Record<string, number | null>;
    try {
      out = await evaluate(values);
    } catch (e) {
      const err: SensitivityError = {
        ...(param !== undefined ? { param } : {}),
        values,
        message: e instanceof Error ? e.message : String(e),
      };
      errors.push(err);
      opts.onError?.(err);
      out = {};
    }
    done++;
    opts.onProgress?.(done, total);
    return out;
  };
  const nominal = opts.nominal ?? (await run(base)) ?? {};
  const metrics = opts.metrics ?? Object.keys(nominal);
  const entries: Record<string, SensitivityEntry[]> = Object.fromEntries(metrics.map((m) => [m, []]));
  for (const p of params) {
    const { lowParam, highParam } = stepsOf(p);
    // A step its bound holds at the nominal value (a minimum length) is the nominal run: not run again.
    const lo = stopped ? null : lowParam === p.nominal ? nominal : await run({ ...base, [p.name]: lowParam }, p.name);
    const hi = stopped ? null : highParam === p.nominal ? nominal : await run({ ...base, [p.name]: highParam }, p.name);
    for (const m of metrics) {
      const n = nominal[m] ?? null;
      const l = lo?.[m] ?? null;
      const h = hi?.[m] ?? null;
      const span = finite(l) && finite(h) ? h - l : null;
      const dp = highParam - lowParam;
      const derivative = span !== null && dp > 0 ? span / dp : null;
      const normalizedSensitivity = derivative !== null && finite(n) && Math.abs(n) > 1e-300 && Math.abs(p.nominal) > 1e-30 ? (derivative * p.nominal) / n : null;
      entries[m].push({ param: p.name, nominalParam: p.nominal, lowParam, highParam, nominalMetric: finite(n) ? n : null, lowMetric: finite(l) ? l : null, highMetric: finite(h) ? h : null, span, derivative, normalizedSensitivity });
    }
    if (stopped) break;
  }
  return { params, metrics, nominal, entries, evaluations: done, stopped, errors };
}

export interface TornadoRow extends SensitivityEntry {
  /** lowMetric - nominalMetric and highMetric - nominalMetric (bar extents around the axis). */
  lowDelta: number | null;
  highDelta: number | null;
  /** |span| as a fraction of the largest |span| (0..1), for drawing. */
  relative: number;
}

/** The tornado bars of one metric, widest swing first. */
export function buildTornadoRows(result: SensitivityResult, metric: string): TornadoRow[] {
  const rows = (result.entries[metric] ?? []).map((e) => ({
    ...e,
    lowDelta: e.lowMetric !== null && e.nominalMetric !== null ? e.lowMetric - e.nominalMetric : null,
    highDelta: e.highMetric !== null && e.nominalMetric !== null ? e.highMetric - e.nominalMetric : null,
    relative: 0,
  }));
  rows.sort((a, b) => Math.abs(b.span ?? 0) - Math.abs(a.span ?? 0));
  const big = Math.max(...rows.map((r) => Math.abs(r.span ?? 0)), 0);
  for (const r of rows) r.relative = big > 0 ? Math.abs(r.span ?? 0) / big : 0;
  return rows;
}

// ---------- mismatch contributions ----------
//
// Each transistor's threshold voltage varies by σ(ΔVth) = AVt / √(W·L·m) (Pelgrom). A DC
// source in series with its gate shifts its Vth by a chosen amount without touching the
// foundry model, so the sensitivity of every metric to each device's Vth is measured with the
// same simulator and testbench as the specs. The device's share of the metric's mismatch σ is
// (∂M/∂Vth · σVth)², summed as independent variances.

export interface MismatchDevice {
  /** Hierarchical instance path in the circuit ("M1" at top level, or "B1/M9" inside a block). */
  id: string;
  device: string;
  kind: "nmos" | "pmos";
  /** Total gate width, length (µm) and multiplier the σ is computed from. */
  w: number;
  l: number;
  m: number;
  /** Pelgrom threshold mismatch coefficient used, mV·µm. */
  avt: number;
  /** Where `avt` came from: the PDK package (measured from its mismatch models), the caller, or an oxide-thickness estimate. */
  avtSource: "package" | "given" | "estimate";
  /** For a package value: how it was measured (core/mismatch-avt.ts). */
  avtMeasured?: string;
  /** σ(ΔVth) in volts. */
  sigmaVth: number;
  /** Optional Pelgrom current-factor mismatch coefficient A_beta in %·µm. */
  abeta?: number;
  /** Where `abeta` came from when present. */
  abetaSource?: "package" | "given";
  /** σ(Δβ/β) as a dimensionless fraction (abeta * 1e-2 / √(W·L·m)), when A_beta is configured. */
  sigmaBeta?: number;
}

/** One entry per device type: its AVt and where it came from, in words (for the UI and reports). */
export function avtSources(devices: MismatchDevice[]): { device: string; text: string; detail?: string }[] {
  const seen = new Map<string, { device: string; text: string; detail?: string }>();
  for (const d of devices) {
    if (seen.has(d.device)) continue;
    const from =
      d.avtSource === "package"
        ? "measured from the PDK's mismatch models"
        : d.avtSource === "given"
          ? "as given"
          : "estimated from the oxide: no measured value for this device, so confirm with Monte Carlo";
    seen.set(d.device, { device: d.device, text: `${d.device} ${d.avt} mV·µm (${from})`, ...(d.avtMeasured ? { detail: d.avtMeasured } : {}) });
  }
  return [...seen.values()];
}

/**
 * Fallback only, for a transistor whose package has no measured AVt (tools/measure-avt.ts): Pelgrom
 * AVt (mV·µm) estimated from the gate oxide, about 1 mV·µm per nm of oxide, with the
 * oxide estimated from the device's rated voltage (see `estimateCox`).
 */
export function estimateAvt(ratedV: number): number {
  const toxNm = Math.max(1.5e-9, ratedV / 5e8) * 1e9;
  return Number(toxNm.toFixed(2));
}

/**
 * Every transistor in the circuit (top-level and inside hierarchical subcircuits) with its
 * σ(ΔVth) and optional σ(Δβ/β). `avt` (mV·µm, by device path, device id, or kind) and
 * `abeta` (%·µm) override the package's values.
 */
export function mismatchDevices(
  circuit: Circuit,
  pdk: Pdk,
  avt: Record<string, number> = {},
  abeta: Record<string, number> = {},
): { devices: MismatchDevice[]; skipped: string[] } {
  const devices: MismatchDevice[] = [];
  const skipped: string[] = [];
  for (const f of flattenCircuit(circuit)) {
    if (!("device" in f.inst) || "block" in f.inst) continue;
    const inst = f.inst as DeviceInstance;
    let dev;
    try {
      dev = findDevice(pdk, inst.device);
    } catch {
      skipped.push(f.path);
      continue;
    }
    if (dev.kind !== "nmos" && dev.kind !== "pmos") continue;
    const p = inst.params ?? {};
    const val = (k: string, d: number) => p[k] ?? dev.params[k]?.default ?? d;
    const w = val("w", 1), l = val("l", 1), m = Math.max(1, val("m", 1));
    const areaRoot = Math.sqrt(w * l * m);
    const given = avt[f.path] ?? avt[dev.id] ?? avt[dev.kind];
    const pkg = dev.mismatch?.avt;
    const a = given ?? pkg ?? estimateAvt(ratedVoltage(dev));
    const givenBeta = abeta[f.path] ?? abeta[dev.id] ?? abeta[dev.kind];
    const pkgBeta = (dev.mismatch as { abeta?: number } | undefined)?.abeta;
    const ab = givenBeta ?? pkgBeta;
    devices.push({
      id: f.path,
      device: dev.id,
      kind: dev.kind,
      w,
      l,
      m,
      avt: a,
      avtSource: given !== undefined ? "given" : pkg !== undefined ? "package" : "estimate",
      ...(given === undefined && pkg !== undefined && dev.mismatch?.measured ? { avtMeasured: dev.mismatch.measured } : {}),
      sigmaVth: (a * 1e-3) / areaRoot,
      ...(ab !== undefined && ab > 0
        ? {
            abeta: ab,
            abetaSource: givenBeta !== undefined ? "given" : "package",
            sigmaBeta: (ab * 1e-2) / areaRoot,
          }
        : {}),
    });
  }
  return { devices, skipped };
}

const safeId = (path: string) => path.replace(/[^A-Za-z0-9_]/g, "_");

/**
 * Clones `circuit` and specializes any shared subcircuits along hierarchical paths so an
 * edit to `"B1/M9"` only mutates block instance `B1` and leaves other callers untouched.
 */
function applyDeviceShifts(
  circuit: Circuit,
  shifts: Record<string, number>,
  editDevice: (inst: DeviceInstance, amount: number, fullPath: string, added: Instance[]) => Instance,
): Circuit {
  const subcircuits = (circuit.subcircuits ?? []).map((s) => ({ ...s, instances: [...s.instances] }));
  const subMap = new Map(subcircuits.map((s) => [s.name, s]));
  const usedNames = new Set(subcircuits.map((s) => s.name));
  const uniqueSubName = (base: string, prefix: string) => {
    let cand = `${base}__mm_${safeId(prefix)}`;
    let k = 2;
    while (usedNames.has(cand)) cand = `${base}__mm_${safeId(prefix)}_${k++}`;
    usedNames.add(cand);
    return cand;
  };
  let topInstances = [...circuit.instances];

  const editList = (list: Instance[], segs: string[], amount: number, fullPath: string, prefix: string): Instance[] => {
    const [head, ...rest] = segs;
    const added: Instance[] = [];
    const next = list.map((inst): Instance => {
      if (inst.id !== head) return inst;
      if (rest.length === 0) {
        if (!("device" in inst)) return inst;
        return editDevice(inst as DeviceInstance, amount, fullPath, added);
      }
      if (!("block" in inst)) return inst;
      const orig = subMap.get(inst.block);
      if (!orig) return inst;
      const newName = uniqueSubName(orig.name, prefix ? `${prefix}_${inst.id}` : inst.id);
      const cloned: Subcircuit = { ...orig, name: newName, instances: editList(orig.instances, rest, amount, fullPath, prefix ? `${prefix}_${inst.id}` : inst.id) as Subcircuit["instances"] };
      subcircuits.push(cloned);
      subMap.set(newName, cloned);
      return { ...inst, block: newName };
    });
    return added.length ? [...next, ...added] : next;
  };

  for (const [path, dv] of Object.entries(shifts)) {
    if (!dv) continue;
    const segs = path.split("/");
    topInstances = editList(topInstances, segs, dv, path, "");
  }
  return {
    ...circuit,
    ...(circuit.subcircuits ? { subcircuits } : {}),
    instances: topInstances,
  };
}

/**
 * The circuit with the threshold voltage of each listed transistor raised by `shift` volts
 * (negative lowers it): a DC source between the gate net and the transistor's gate pin.
 * Supports both top-level ids (`"M1"`) and hierarchical block paths (`"B1/M9"`).
 */
export function withVthShift(circuit: Circuit, pdk: Pdk, shifts: Record<string, number>): Circuit {
  return applyDeviceShifts(circuit, shifts, (d, dv, fullPath, added) => {
    const dev = findDevice(pdk, d.device);
    const gate = dev.pins.find((p) => p.role === "gate")?.name;
    if (!gate || d.conn[gate] === undefined) return d;
    const tag = safeId(fullPath);
    const inner = `${d.conn[gate]}__vth_${tag}`;
    // n-channel: a higher Vth acts like a lower gate voltage; p-channel: like a higher one.
    added.push({ id: `VTH_${tag}`, source: "voltage", conn: { p: inner, n: d.conn[gate] }, dc: dev.kind === "pmos" ? dv : -dv });
    return { ...d, conn: { ...d.conn, [gate]: inner } };
  });
}

/**
 * The circuit with the current factor β (transconductance & drain current) of each listed
 * transistor scaled by `(1 + deltaBeta)`: a 0 V sense source on the drain plus a parallel
 * current-controlled current source (`F`) across drain-source with gain `deltaBeta`.
 * Supports both top-level ids (`"M1"`) and hierarchical block paths (`"B1/M9"`).
 */
export function withBetaShift(circuit: Circuit, pdk: Pdk, shifts: Record<string, number>): Circuit {
  return applyDeviceShifts(circuit, shifts, (d, dBeta, fullPath, added) => {
    const dev = findDevice(pdk, d.device);
    const drain = dev.pins.find((p) => p.role === "drain")?.name;
    const source = dev.pins.find((p) => p.role === "source")?.name;
    if (!drain || !source || d.conn[drain] === undefined || d.conn[source] === undefined) return d;
    const tag = safeId(fullPath);
    const outerD = d.conn[drain];
    const outerS = d.conn[source];
    const innerD = `${outerD}__beta_${tag}`;
    // Controlled CCCS emits a single 0 V sense source between outerD and innerD and mirrors
    // dBeta * I_D from outerD to outerS.
    added.push({ id: `FBETA_${tag}`, controlled: "cccs", conn: { p: outerD, n: outerS, cp: outerD, cn: innerD }, gain: dBeta });
    return { ...d, conn: { ...d.conn, [drain]: innerD } };
  });
}

export interface MismatchContribution {
  id: string;
  sigmaVth: number;
  /** ∂metric/∂Vth by central difference over ±σVth. */
  derivative: number | null;
  /** |∂M/∂Vth| · σVth + β mismatch combined 1σ swing of the metric (√(σ_vth² + σ_beta²)). */
  sigma: number | null;
  /** Share of the metric's total mismatch variance, 0..1. */
  share: number;
  /** Vth-only 1σ swing, when A_beta is also present. */
  vthSigma?: number | null;
  /** σ(Δβ/β) fraction when A_beta is configured. */
  sigmaBeta?: number;
  /** ∂metric/∂(Δβ/β) by central difference over ±σBeta. */
  betaDerivative?: number | null;
  /** β-mismatch-only 1σ swing of the metric. */
  betaSigma?: number | null;
}

export interface MismatchResult {
  devices: MismatchDevice[];
  skipped: string[];
  metrics: string[];
  nominal: Record<string, number | null>;
  /** metric -> contributions, largest first. */
  contributions: Record<string, MismatchContribution[]>;
  /** metric -> the root-sum-square of the contributions (1σ from mismatch). */
  total: Record<string, number | null>;
  evaluations: number;
  stopped: boolean;
  /** Any simulation errors encountered during mismatch sweeps. */
  errors: SensitivityError[];
}

export interface MismatchOptions {
  /** AVt overrides in mV·µm, by device path/id or "nmos" / "pmos". */
  avt?: Record<string, number>;
  /** A_beta overrides in %·µm, by device path/id or "nmos" / "pmos". */
  abeta?: Record<string, number>;
  /** Only these transistors (instance paths/ids); all transistors when left out. */
  only?: string[];
  metrics?: string[];
  onProgress?: (done: number, total: number) => void;
  onError?: (error: SensitivityError) => void;
  shouldStop?: () => boolean;
}

/**
 * How much each transistor's threshold (AVt) and optional current-factor (A_beta) mismatch
 * moves every metric: central differences over ±σVth (and ±σBeta when configured), traversing
 * both top-level and hierarchical subcircuit transistors.
 */
export async function runMismatchContribution(circuit: Circuit, pdk: Pdk, evaluate: (c: Circuit) => Promise<Record<string, number | null>> | Record<string, number | null>, opts: MismatchOptions = {}): Promise<MismatchResult> {
  const found = mismatchDevices(circuit, pdk, opts.avt, opts.abeta);
  const devices = opts.only ? found.devices.filter((d) => opts.only!.includes(d.id)) : found.devices;
  const betaDevices = devices.filter((d) => (d.sigmaBeta ?? 0) > 0);
  const totalEvals = 1 + 2 * devices.length + 2 * betaDevices.length;
  const vthParams = devices.map((d) => ({ name: d.id, nominal: 0, deltaPct: d.sigmaVth * 100 }));
  const sens = await runSensitivity(vthParams, (values) => evaluate(withVthShift(circuit, pdk, values)), {
    metrics: opts.metrics,
    onProgress: opts.onProgress ? (d) => opts.onProgress!(d, totalEvals) : undefined,
    onError: opts.onError,
    shouldStop: opts.shouldStop,
  });

  const betaById = new Map<string, SensitivityEntry[]>();
  let betaEvals = 0;
  let stopped = sens.stopped;
  const errors = [...sens.errors];
  if (betaDevices.length && !stopped) {
    const betaParams = betaDevices.map((d) => ({ name: d.id, nominal: 0, deltaPct: d.sigmaBeta! * 100 }));
    const betaSens = await runSensitivity(betaParams, (values) => evaluate(withBetaShift(circuit, pdk, values)), {
      metrics: sens.metrics,
      nominal: sens.nominal,
      onProgress: opts.onProgress ? (d) => opts.onProgress!(sens.evaluations + d, totalEvals) : undefined,
      onError: opts.onError,
      shouldStop: opts.shouldStop,
    });
    betaEvals = betaSens.evaluations;
    stopped = stopped || betaSens.stopped;
    errors.push(...betaSens.errors);
    for (const m of sens.metrics) betaById.set(m, betaSens.entries[m] ?? []);
  }

  const contributions: Record<string, MismatchContribution[]> = {};
  const total: Record<string, number | null> = {};
  for (const m of sens.metrics) {
    const betaEntries = new Map((betaById.get(m) ?? []).map((e) => [e.param, e]));
    const rows = (sens.entries[m] ?? []).map((e, i): MismatchContribution => {
      const dev = devices[i];
      const vthSigma = e.derivative !== null ? Math.abs(e.derivative) * dev.sigmaVth : null;
      const be = betaEntries.get(dev.id);
      const betaDerivative = be ? be.derivative : undefined;
      const betaSigma = be && be.derivative !== null && dev.sigmaBeta ? Math.abs(be.derivative) * dev.sigmaBeta : be ? null : undefined;
      let sigma: number | null = null;
      if (vthSigma !== null || (betaSigma !== undefined && betaSigma !== null)) {
        sigma = Math.hypot(vthSigma ?? 0, betaSigma ?? 0);
      }
      return {
        id: e.param,
        sigmaVth: dev.sigmaVth,
        derivative: e.derivative,
        sigma,
        share: 0,
        ...(betaDevices.length ? { vthSigma } : {}),
        ...(dev.sigmaBeta !== undefined ? { sigmaBeta: dev.sigmaBeta, betaDerivative, betaSigma } : {}),
      };
    });
    const variance = rows.reduce((a, r) => a + (r.sigma ?? 0) ** 2, 0);
    for (const r of rows) r.share = variance > 0 ? (r.sigma ?? 0) ** 2 / variance : 0;
    rows.sort((a, b) => (b.sigma ?? -1) - (a.sigma ?? -1));
    contributions[m] = rows;
    total[m] = rows.some((r) => r.sigma !== null) ? Math.sqrt(variance) : null;
  }
  return { devices, skipped: found.skipped, metrics: sens.metrics, nominal: sens.nominal, contributions, total, evaluations: sens.evaluations + betaEvals, stopped, errors };
}

// ---------- per-device noise ----------

export type NoiseDeviceKind = "nmos" | "pmos" | "resistor" | "bjt" | "diode" | "other";

export interface DeviceNoise {
  /** Device path, as on the schematic ("M1", or "B1/M1" inside a block). */
  device: string;
  kind: NoiseDeviceKind;
  /** Integrated output noise over the band, V². */
  thermalV2: number;
  flickerV2: number;
  totalV2: number;
  /** Share of the summed device noise, in percent (all devices sum to 100). */
  sharePct: number;
  /** Input-referred integrated noise (V²), when the simulator reported it. */
  inputV2?: number;
  /** Simulator element the numbers came from. */
  element?: string;
}

export interface DeviceNoiseReport {
  source: "ngspice" | "analytical";
  band: [number, number];
  devices: DeviceNoise[];
  /** Total integrated output noise, V² (the simulator's own total when it reported one). */
  totalV2: number;
  totalRms: number;
  inputReferredV2?: number;
  inputReferredRms?: number;
  netlist?: string;
}

const BOLTZMANN = 1.380649e-23;
const EPS_OX = 3.9 * 8.8541878128e-12;

/** Generator names ngspice gives the 1/f part of a device's noise. */
const FLICKER = /(1overf|flicker|flickeredge|\bfn)$/i;

/** All device instances of a circuit, flattened through blocks, with their path and nets. */
export interface FlatDevice {
  path: string;
  inst: DeviceInstance | PassiveInstance | Instance;
  /** Pin -> flattened net name ("0" for ground). */
  nets: Record<string, string>;
  /** "x" path of the subcircuit instance above it, as ngspice names it ("" at top level). */
  xpath: string;
}

/** Walks the circuit's hierarchy and returns every non-block instance with flattened nets. */
export function flattenCircuit(circuit: Circuit): FlatDevice[] {
  const subs = new Map<string, Subcircuit>((circuit.subcircuits ?? []).map((s) => [s.name, s]));
  const globals = new Set((circuit.globals ?? []).map((g) => g.toLowerCase()));
  const out: FlatDevice[] = [];
  const isGround = (n: string) => n === circuit.ground || n === "0";
  const walk = (instances: Instance[], names: string[], xpath: string, node: (n: string) => string, depth: number) => {
    if (depth > 32) return;
    for (const inst of instances) {
      if ("block" in inst) {
        const sub = subs.get(inst.block);
        if (!sub) continue;
        const outer = inst.nets.map(node);
        const x = `${xpath ? xpath + "." : ""}x${inst.id}`.toLowerCase();
        const scope = [...names, inst.id].join("/");
        walk(sub.instances, [...names, inst.id], x, (n) => {
          if (isGround(n)) return "0";
          const port = sub.ports.indexOf(n);
          if (port >= 0) return outer[port] ?? "0";
          return globals.has(n.toLowerCase()) ? n.toLowerCase() : `${scope}/${n}`.toLowerCase();
        }, depth + 1);
        continue;
      }
      const conn = (inst as { conn?: Record<string, string> }).conn ?? {};
      const nets: Record<string, string> = {};
      for (const [pin, n] of Object.entries(conn)) nets[pin] = node(n);
      out.push({ path: [...names, inst.id].join("/"), inst, nets, xpath });
    }
  };
  walk(circuit.instances, [], "", (n) => (isGround(n) ? "0" : n.toLowerCase()), 0);
  return out;
}

/**
 * The device path an ngspice noise generator belongs to. `m.xm1.msky130_fd_pr__nfet_01v8`
 * and `n.xm1.nsg13_lv_nmos` are M1; `rrl` is RL; `m.xb1.xm2.m…` is B1/M2.
 */
export function noiseElementToPath(element: string, known?: string[]): string {
  const e = element.toLowerCase();
  const segs = e.split(".");
  const byLower = new Map((known ?? []).map((k) => [k.toLowerCase(), k]));
  const pick = (cands: string[]) => {
    for (const c of cands) if (byLower.has(c)) return byLower.get(c)!;
    return null;
  };
  if (segs.length === 1) {
    const id = e.slice(1);
    return pick([id]) ?? id.toUpperCase();
  }
  // segs[0] is the element letter ngspice prefixes hierarchical names with.
  const inner = segs.slice(1);
  const xs = inner.slice(0, -1).filter((s) => s.startsWith("x")).map((s) => s.slice(1));
  const last = inner[inner.length - 1];
  const withLast = [...xs, last.slice(1)].join("/");
  const viaX = xs.join("/");
  const hit = pick([withLast, viaX]);
  if (hit) return hit;
  if (!xs.length) return last.slice(1).toUpperCase();
  // A PDK device is a subcircuit around one model element: the x-path is the device.
  return xs.map((s) => s.toUpperCase()).join("/");
}

function vars(plot: PlotLike): string[] {
  return (plot.variables ?? plot.vars ?? []).map((v) => v.name);
}

// ngspice sometimes drops the closing parenthesis on OSDI device summaries.
const stripV = (n: string) => n.replace(/^v\((.*?)\)?$/i, "$1");

interface Generator {
  device: string;
  element: string;
  /** True for the device's own summary (sum of its generators). */
  summary: boolean;
  flicker: boolean;
  outV2: number;
  inV2?: number;
}

/** Splits ngspice per-generator names into (element, generator) using the summary names. */
function groupGenerators(names: string[], prefix: string): Map<string, { element: string; gen: string | null }> {
  // Names look like  <prefix>.<element>[.<gen>]  (BSIM)  or  <prefix>_<element>[_<gen>]  (OSDI, R).
  const body = names
    .filter((n) => n.toLowerCase().startsWith(prefix + ".") || n.toLowerCase().startsWith(prefix + "_"))
    .map((n) => ({ full: n, rest: n.slice(prefix.length + 1) }))
    .filter((x) => x.rest && !/^(spectrum|total)$/i.test(x.rest));
  const rests = body.map((b) => b.rest.toLowerCase());
  // A summary is a name that prefixes another name followed by "." or "_".
  const summaries = rests.filter((r) => rests.some((o) => o !== r && (o.startsWith(r + ".") || o.startsWith(r + "_"))));
  const out = new Map<string, { element: string; gen: string | null }>();
  for (const b of body) {
    const r = b.rest.toLowerCase();
    if (summaries.includes(r)) {
      out.set(b.full, { element: r, gen: null });
      continue;
    }
    const owner = summaries.filter((s) => r.startsWith(s + ".") || r.startsWith(s + "_")).sort((a, z) => z.length - a.length)[0];
    if (owner) out.set(b.full, { element: owner, gen: r.slice(owner.length + 1) });
    else out.set(b.full, { element: r, gen: null });
  }
  return out;
}

function kindOfElement(element: string, circuit?: Circuit, pdk?: Pdk, path?: string): NoiseDeviceKind {
  if (circuit && pdk && path) {
    const flat = flattenCircuit(circuit).find((f) => f.path.toLowerCase() === path.toLowerCase());
    if (flat && "device" in flat.inst) {
      try {
        const k = findDevice(pdk, (flat.inst as DeviceInstance).device).kind;
        if (k === "npn" || k === "pnp") return "bjt";
        if (k === "capacitor" || k === "inductor") return "other";
        return k;
      } catch {
        // fall through to the element letter
      }
    }
    if (flat && "passive" in flat.inst) return (flat.inst as PassiveInstance).passive === "r" ? "resistor" : "other";
  }
  const letter = element.trim()[0]?.toLowerCase();
  if (letter === "r") return "resistor";
  if (letter === "q") return "bjt";
  if (letter === "d") return "diode";
  if (letter === "m" || letter === "n") return "nmos";
  return "other";
}

/** Trapezoidal integral of a density over [f1, f2] (density in V²/Hz). */
function integrate(freq: ArrayLike<number>, d2: ArrayLike<number>, f1: number, f2: number): number {
  let s = 0;
  for (let i = 1; i < freq.length; i++) {
    const a = Math.max(freq[i - 1], f1);
    const b = Math.min(freq[i], f2);
    if (!(b > a)) continue;
    const span = freq[i] - freq[i - 1];
    const at = (x: number) => (span > 0 ? d2[i - 1] + ((d2[i] - d2[i - 1]) * (x - freq[i - 1])) / span : d2[i]);
    s += 0.5 * (at(a) + at(b)) * (b - a);
  }
  return s;
}

export interface ParseNoiseOptions {
  /** Integrate the spectral densities over this band instead of using the simulator's totals. */
  band?: [number, number];
  /** The circuit, to name devices exactly and know their kind. */
  circuit?: Circuit;
  pdk?: Pdk;
}

/**
 * Reads ngspice's per-device noise (the `.noise … <pts_per_summary>` vectors) and attributes
 * the total. Returns null when the result has no per-device noise.
 */
export function parseDeviceNoise(plots: PlotLike[], opts: ParseNoiseOptions = {}): DeviceNoiseReport | null {
  const known = opts.circuit ? flattenCircuit(opts.circuit).map((f) => f.path) : undefined;
  const integ = plots.find((p) => /integrated noise/i.test(p.name) || vars(p).some((n) => /^v?\(?onoise_total\)?$/i.test(n)));
  const spec = plots.find((p) => /noise spectral density/i.test(p.name) || vars(p).includes("onoise_spectrum"));
  const gens: Generator[] = [];
  let totalOut: number | null = null;
  let totalIn: number | null = null;
  let band: [number, number] = opts.band ?? [0, 0];

  if (spec && opts.band) {
    const names = vars(spec);
    const fi = names.findIndex((n) => n.toLowerCase() === "frequency");
    if (fi >= 0) {
      const freq = spec.data[fi];
      const groups = groupGenerators(names, "onoise");
      for (const [full, g] of groups) {
        const col = spec.data[names.indexOf(full)];
        const d2 = Array.from(col, (v) => v * v);
        gens.push({ device: noiseElementToPath(g.element, known), element: g.element, summary: g.gen === null, flicker: g.gen !== null && FLICKER.test(g.gen), outV2: integrate(freq, d2, opts.band[0], opts.band[1]) });
      }
      const oi = names.indexOf("onoise_spectrum");
      if (oi >= 0) totalOut = integrate(freq, Array.from(spec.data[oi], (v) => v * v), opts.band[0], opts.band[1]);
      const ii = names.indexOf("inoise_spectrum");
      if (ii >= 0) totalIn = integrate(freq, Array.from(spec.data[ii], (v) => v * v), opts.band[0], opts.band[1]);
    }
  } else if (integ) {
    const names = vars(integ).map(stripV);
    const outGroups = groupGenerators(names, "onoise_total");
    const inGroups = groupGenerators(names, "inoise_total");
    const inByKey = new Map<string, number>();
    for (const [full, g] of inGroups) inByKey.set(`${g.element}|${g.gen ?? ""}`, integ.data[names.indexOf(full)][0] ** 2);
    for (const [full, g] of outGroups) {
      const v = integ.data[names.indexOf(full)][0];
      gens.push({
        device: noiseElementToPath(g.element, known),
        element: g.element,
        summary: g.gen === null,
        flicker: g.gen !== null && FLICKER.test(g.gen),
        outV2: v * v,
        inV2: inByKey.get(`${g.element}|${g.gen ?? ""}`),
      });
    }
    const to = names.findIndex((n) => n.toLowerCase() === "onoise_total");
    if (to >= 0) totalOut = integ.data[to][0] ** 2;
    const ti = names.findIndex((n) => n.toLowerCase() === "inoise_total");
    if (ti >= 0) totalIn = integ.data[ti][0] ** 2;
    if (spec) {
      const fi = vars(spec).findIndex((n) => n.toLowerCase() === "frequency");
      if (fi >= 0 && spec.data[fi].length) band = [spec.data[fi][0], spec.data[fi][spec.data[fi].length - 1]];
    }
  }
  if (!gens.length) return null;

  // One row per device: thermal = everything that is not 1/f; the summary is the check.
  const byDevice = new Map<string, DeviceNoise>();
  for (const g of gens) {
    let d = byDevice.get(g.device);
    if (!d) {
      d = { device: g.device, kind: kindOfElement(g.element, opts.circuit, opts.pdk, g.device), thermalV2: 0, flickerV2: 0, totalV2: 0, sharePct: 0, element: g.element };
      byDevice.set(g.device, d);
    }
    if (g.summary) continue;
    if (g.flicker) d.flickerV2 += g.outV2;
    else d.thermalV2 += g.outV2;
    if (g.inV2 !== undefined) d.inputV2 = (d.inputV2 ?? 0) + g.inV2;
  }
  // Devices that only have a summary (no generator breakdown): count it as thermal.
  for (const g of gens) {
    if (!g.summary) continue;
    const d = byDevice.get(g.device)!;
    const parts = d.thermalV2 + d.flickerV2;
    if (parts === 0 && g.outV2 > 0) d.thermalV2 = g.outV2;
    else if (parts > 0 && g.outV2 > 0) {
      // Correlated generators (e.g. induced gate noise in PSP) do not add in power: keep the
      // device's own total and split it in the generators' proportions.
      const k = g.outV2 / parts;
      d.thermalV2 *= k;
      d.flickerV2 *= k;
    }
    // The summary's input-referred figure is the device total.
    if (g.inV2 !== undefined) d.inputV2 = g.inV2;
  }
  const devices = [...byDevice.values()];
  for (const d of devices) d.totalV2 = d.thermalV2 + d.flickerV2;
  const sum = devices.reduce((a, d) => a + d.totalV2, 0);
  for (const d of devices) d.sharePct = sum > 0 ? (100 * d.totalV2) / sum : 0;
  devices.sort((a, b) => b.totalV2 - a.totalV2);
  const totalV2 = totalOut ?? sum;
  return {
    source: "ngspice",
    band,
    devices,
    totalV2,
    totalRms: Math.sqrt(totalV2),
    ...(totalIn !== null ? { inputReferredV2: totalIn, inputReferredRms: Math.sqrt(totalIn) } : {}),
  };
}

// ---------- analytical fallback ----------

export interface AnalyticalNoiseOptions {
  circuit: Circuit;
  pdk: Pdk;
  /** Device operating points (core/oppoint.ts readOp). */
  op: OpValues[];
  band: [number, number];
  /** °C; 27 when left out. */
  temperature?: number;
  /** Channel thermal-noise factor (default 2/3, long-channel strong inversion). */
  gamma?: number;
  /** Flicker coefficients in V²·F (default nmos 1e-25, pmos 4e-26). */
  kf?: { nmos?: number; pmos?: number };
  /**
   * |transimpedance|² from each device's noise current to the output, Ω². When left out,
   * every device is taken to inject into a common output node of impedance 1/(Σgds + Σ1/R).
   */
  weights?: Record<string, number>;
}

/** Gate-oxide capacitance per area (F/m²) estimated from the device's rated voltage (~5 MV/cm). */
export function estimateCox(ratedV: number): number {
  const tox = Math.max(1.5e-9, ratedV / 5e8);
  return EPS_OX / tox;
}

/** Physically grounded per-device noise estimate from operating points and sizes. */
export function estimateDeviceNoise(o: AnalyticalNoiseOptions): DeviceNoiseReport {
  const [f1raw, f2] = o.band;
  const f1 = Math.max(f1raw, 1e-3);
  const T = (o.temperature ?? 27) + 273.15;
  const kT4 = 4 * BOLTZMANN * T;
  const gamma = o.gamma ?? 2 / 3;
  const flat = flattenCircuit(o.circuit);
  const opBy = new Map(o.op.map((x) => [x.path.toLowerCase(), Object.fromEntries(x.values) as Record<string, number>]));
  let gOut = 0;
  const raw: { device: string; kind: NoiseDeviceKind; thermalI2: number; flickerI2: number }[] = [];
  for (const f of flat) {
    if ("device" in f.inst) {
      const inst = f.inst as DeviceInstance;
      let dev;
      try {
        dev = findDevice(o.pdk, inst.device);
      } catch {
        continue;
      }
      const op = opBy.get(f.path.toLowerCase());
      if (dev.kind === "nmos" || dev.kind === "pmos") {
        if (!op) continue;
        const gm = Math.abs(op.gm ?? 0);
        const gds = Math.abs(op.gds ?? 0);
        gOut += gds;
        const p = (k: string) => inst.params?.[k] ?? dev.params[k]?.default;
        const w = (p("w") ?? 1) * 1e-6 * (p("m") ?? 1);
        const l = (p("l") ?? 0.15) * 1e-6;
        const cox = estimateCox(ratedVoltage(dev) || 1.8);
        const kf = dev.kind === "nmos" ? o.kf?.nmos ?? 1e-25 : o.kf?.pmos ?? 4e-26;
        raw.push({
          device: f.path,
          kind: dev.kind,
          thermalI2: kT4 * gamma * gm * (f2 - f1),
          flickerI2: ((kf * gm * gm) / (cox * w * l)) * Math.log(f2 / f1),
        });
      } else if (dev.kind === "resistor" && op && op.r) {
        gOut += 1 / Math.abs(op.r);
        raw.push({ device: f.path, kind: "resistor", thermalI2: (kT4 / Math.abs(op.r)) * (f2 - f1), flickerI2: 0 });
      }
    } else if ("passive" in f.inst && (f.inst as PassiveInstance).passive === "r") {
      const r = Math.abs((f.inst as PassiveInstance).value);
      gOut += 1 / r;
      raw.push({ device: f.path, kind: "resistor", thermalI2: (kT4 / r) * (f2 - f1), flickerI2: 0 });
    }
  }
  const zOut2 = gOut > 0 ? 1 / (gOut * gOut) : 1;
  const devices: DeviceNoise[] = raw.map((r) => {
    const w = o.weights?.[r.device] ?? o.weights?.[r.device.toLowerCase()] ?? zOut2;
    const thermalV2 = r.thermalI2 * w;
    const flickerV2 = r.flickerI2 * w;
    return { device: r.device, kind: r.kind, thermalV2, flickerV2, totalV2: thermalV2 + flickerV2, sharePct: 0 };
  });
  const sum = devices.reduce((a, d) => a + d.totalV2, 0);
  for (const d of devices) d.sharePct = sum > 0 ? (100 * d.totalV2) / sum : 0;
  devices.sort((a, b) => b.totalV2 - a.totalV2);
  return { source: "analytical", band: [f1, f2], devices, totalV2: sum, totalRms: Math.sqrt(sum) };
}

// ---------- running ngspice ----------

export interface NoiseBreakdownSetup {
  /** Output net of the noise analysis. */
  output: string;
  /** Input source id the noise is referred to. */
  input: string;
  /** Optional reference net (differential output). */
  reference?: string;
  band: [number, number];
  /** Points per decade (default 20). */
  points?: number;
  corner?: string;
  temperature?: number;
  modelsDir?: string;
}

/** The circuit's netlist with an operating point and a per-device summarized noise analysis. */
export function buildNoiseBreakdownNetlist(circuit: Circuit, pdk: Pdk, setup: NoiseBreakdownSetup): string {
  const [f1, f2] = setup.band;
  if (!(f1 > 0) || !(f2 > f1)) throw new Error("The noise band needs 0 < start < stop.");
  const c: Circuit = {
    ...circuit,
    analyses: [
      { type: "op" },
      { type: "noise", output: setup.output, ...(setup.reference ? { reference: setup.reference } : {}), input: setup.input, scale: "dec", points: setup.points ?? 20, start: f1, stop: f2 },
    ],
  };
  const o: NetlistOptions = { save: "all", ...(setup.corner ? { corner: setup.corner } : {}), ...(setup.temperature !== undefined ? { temperature: setup.temperature } : {}), ...(setup.modelsDir ? { modelsDir: setup.modelsDir } : {}) };
  const netlist = buildNetlist(c, pdk, o);
  // pts_per_summary = 1: ngspice then keeps every noise generator of every device.
  return netlist.replace(/^(\.noise\s.*)$/im, "$1 1");
}

export interface DeviceNoiseOptions extends NoiseBreakdownSetup {
  circuit: Circuit;
  pdk: Pdk;
  /** Parse these results instead of running a simulation. */
  plots?: PlotLike[];
  /** Runs a netlist; in Node, ngspice is used when left out (needs a loaded PDK). */
  run?: (netlist: string) => Promise<PlotLike[]> | PlotLike[];
  /** Device operating points for the analytical fallback. */
  op?: OpValues[];
}

/**
 * Per-device noise breakdown: ngspice's own per-generator figures when available, the
 * physical estimate otherwise. Shares always sum to 100 %.
 */
export async function analyzeDeviceNoise(o: DeviceNoiseOptions): Promise<DeviceNoiseReport> {
  let plots = o.plots;
  let netlist: string | undefined;
  if (!plots) {
    netlist = buildNoiseBreakdownNetlist(o.circuit, o.pdk, o);
    if (o.run) plots = await o.run(netlist);
    else {
      const modPath = "./ngspice.ts";
      const ng = (await import(/* @vite-ignore */ modPath)) as { runNetlist: (s: string, pdk: unknown) => { plots: PlotLike[] } };
      plots = ng.runNetlist(netlist, o.pdk).plots;
    }
  }
  const parsed = parseDeviceNoise(plots, { circuit: o.circuit, pdk: o.pdk });
  if (parsed && parsed.devices.some((d) => d.totalV2 > 0)) return { ...parsed, band: o.band, ...(netlist ? { netlist } : {}) };
  let op = o.op;
  if (!op) {
    const { opPlan, readOp } = await import("./oppoint.ts");
    const opPlot = plots.find((p) => /operating point/i.test(p.name));
    if (opPlot) {
      const names = vars(opPlot).map((n) => n.toLowerCase());
      op = readOp(opPlan(o.circuit, o.pdk).entries, (v) => {
        const i = names.indexOf(v.toLowerCase());
        return i < 0 ? undefined : opPlot.data[i][0];
      });
    }
  }
  return { ...estimateDeviceNoise({ circuit: o.circuit, pdk: o.pdk, op: op ?? [], band: o.band, temperature: o.temperature }), ...(netlist ? { netlist } : {}) };
}

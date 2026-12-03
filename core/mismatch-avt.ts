// Pelgrom AVt measured from a PDK's own mismatch models.
//
// One netlist holds `count` copies of a transistor, each diode-connected and fed the same
// small current (constant-current threshold: I = iUnit · W/L, near weak inversion, where the
// gate voltage follows the threshold and current-factor mismatch adds little). With the
// statistical models on, every copy draws its own mismatch, so the spread of the gate
// voltages across the copies of one run is σ(ΔVth) of one device; anything that moves all
// copies together (a global process draw) does not widen it. AVt = σ · √(W·L), checked at a
// couple of sizes: Pelgrom scaling holds when AVt comes out the same at each.
//
// The PDK's "mismatch" Monte Carlo mode (simulator.ngspice.monteCarlo.modes.mismatch) is used:
// device mismatch only, at the default corner. An older single-mode package uses its one mode,
// plus `simulator.ngspice.mismatch.replace` where that mode leaves device mismatch off. A PDK
// whose models carry no mismatch gives a spread of zero: no AVt, and the oxide estimate stays
// (core/sensitivity.ts estimateAvt).
//
// The netlist and statistics here are pure; `measureAvt` runs ngspice (core/ngspice.ts).

import { buildNetlist, type Circuit, type Instance } from "./netlist.ts";
import { findDevice, type Pdk, type PdkDevice } from "./pdk.ts";
import type { LoadedPdk } from "./pdk-node.ts";

/** Copies per size: σ comes out within about ±2 % (1/√(2n)). */
export const AVT_COUNT = 1000;
/** Drain current per square (A) that sets the constant-current threshold. */
export const AVT_I_UNIT = 100e-9;
/** AVt at the sizes measured may differ by this share (largest over smallest) before Pelgrom scaling counts as broken: the foundry models are binned by size, so it is never exact. */
export const PELGROM_TOLERANCE = 0.5;

export interface AvtSize {
  w: number;
  l: number;
}

/**
 * The sizes to measure: about 1, 4 and 16 µm² (square-ish, within the device's limits), each
 * with alternatives in order of preference. A device with a list of allowed sizes gets the
 * allowed W/L pairs nearest each area: some packages allow a length the models have no bin for.
 */
export function avtCandidates(dev: PdkDevice): AvtSize[][] {
  const pw = dev.params.w;
  const pl = dev.params.l;
  const l0 = Math.max(1, 2 * (pl?.min ?? 0.15));
  const w0 = Math.max(1, 2 * (pw?.min ?? 0.15), l0);
  const clamp = (p: typeof pw, x: number) => Number(Math.min(p?.max ?? Infinity, Math.max(p?.min ?? 0, x)).toFixed(3));
  const targets = [1, 2, 4].map((k) => ({ w: w0 * k, l: l0 * k }));
  if (!pw?.choices?.length && !pl?.choices?.length) return targets.map((t) => [{ w: clamp(pw, t.w), l: clamp(pl, t.l) }]);
  const ws = pw?.choices?.length ? pw.choices : [...new Set(targets.map((t) => clamp(pw, t.w)))];
  const ls = pl?.choices?.length ? pl.choices : [...new Set(targets.map((t) => clamp(pl, t.l)))];
  const pairs = ws.flatMap((w) => ls.map((l) => ({ w, l })));
  // Nearest in area (log), then the squarer one.
  const cost = (p: AvtSize, t: AvtSize) => Math.abs(Math.log((p.w * p.l) / (t.w * t.l))) + 0.1 * Math.abs(Math.log(p.w / p.l));
  return targets.map((t) => [...pairs].sort((a, b) => cost(a, t) - cost(b, t)));
}

/** The first choice of each size (see avtCandidates). */
export const avtSizes = (dev: PdkDevice): AvtSize[] => avtCandidates(dev).map((c) => c[0]);

const NODE = (i: number) => `g${i}`;

/** The measuring circuit: `count` diode-connected copies at one size, sources and bulks at ground. */
export function avtCircuit(dev: PdkDevice, size: AvtSize, count = AVT_COUNT, iUnit = AVT_I_UNIT): Circuit {
  const i = iUnit * (size.w / size.l);
  const instances: Instance[] = [];
  for (let k = 0; k < count; k++) {
    const g = NODE(k);
    // An n-channel copy takes the current in at its drain; a p-channel one gives it out (its gate goes below ground).
    instances.push({ id: `M${k}`, device: dev.id, conn: { d: g, g, s: "0", b: "0" }, params: { w: size.w, l: size.l } });
    instances.push({ id: `I${k}`, source: "current", conn: dev.kind === "pmos" ? { p: g, n: "0" } : { p: "0", n: g }, dc: i });
  }
  return { format: "latchworks.circuit/0", name: `avt_${dev.id}`, ground: "0", instances, analyses: [{ type: "op" }] };
}

/** The Monte Carlo netlist for one size, with the PDK's mismatch switches applied. */
export function avtNetlist(pdk: Pdk, dev: PdkDevice, size: AvtSize, seed: number, count = AVT_COUNT): string {
  if (pdk.simulator.ngspice.monteCarlo?.modes) {
    return buildNetlist(avtCircuit(dev, size, count), pdk, { monteCarlo: { seed, mode: "mismatch" }, save: "nets" });
  }
  const netlist = buildNetlist(avtCircuit(dev, size, count), pdk, { monteCarlo: { seed }, save: "nets" });
  return (pdk.simulator.ngspice.mismatch?.replace ?? []).reduce((t, [from, to]) => t.replaceAll(from, to), netlist);
}

/** An operating-point result: variable names and one column per variable. */
export interface PlotOf {
  variables: { name: string }[];
  data: ArrayLike<number>[];
}

/** The gate voltages of the copies, from the operating point (|V|, so both polarities read alike). */
export function gateVoltages(plot: PlotOf, count = AVT_COUNT): number[] {
  const byName = new Map(plot.variables.map((v, i) => [v.name.toLowerCase(), plot.data[i]]));
  const out: number[] = [];
  for (let k = 0; k < count; k++) {
    const d = byName.get(`v(${NODE(k)})`) ?? byName.get(NODE(k));
    if (d && d.length) out.push(Math.abs(d[0]));
  }
  return out;
}

export function stdDev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1));
}

export interface AvtAtSize extends AvtSize {
  /** σ of the gate voltage across the copies, V. */
  sigma: number;
  /** σ · √(W·L), mV·µm. */
  avt: number;
  /** Mean |Vgs|, V. */
  vgs: number;
}

export interface AvtResult {
  device: string;
  kind: "nmos" | "pmos";
  sizes: AvtAtSize[];
  /** mV·µm: the mean over the sizes; null when the models carry no mismatch. */
  avt: number | null;
  /** Largest over smallest AVt across the sizes, minus one (0 = perfect Pelgrom scaling). */
  spread: number;
  pelgrom: boolean;
  /** How it was measured, for the package and the UI. */
  measured: string;
}

/** The result from the gate voltages measured at each size. */
export function avtFrom(dev: PdkDevice, sizes: { size: AvtSize; vgs: number[] }[], how: string): AvtResult {
  const rows = sizes.map(({ size, vgs }) => {
    const sigma = stdDev(vgs);
    return { ...size, sigma, avt: sigma * 1e3 * Math.sqrt(size.w * size.l), vgs: vgs.reduce((a, b) => a + b, 0) / Math.max(1, vgs.length) };
  });
  const values = rows.map((r) => r.avt);
  // Under 0.05 mV·µm is numerical noise, not mismatch: the models do not vary per device.
  const none = values.some((v) => !(v > 0.05));
  const spread = none ? 0 : Math.max(...values) / Math.min(...values) - 1;
  const avt = none ? null : Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(2));
  return { device: dev.id, kind: dev.kind as "nmos" | "pmos", sizes: rows, avt, spread, pelgrom: !none && spread <= PELGROM_TOLERANCE, measured: how };
}

/** One line for the package: how and where the value was measured. */
export function measuredText(pdk: Pdk, sizes: AvtSize[], count: number, ngspiceVersion: string): string {
  const s = sizes.map((z) => `${z.w}/${z.l}`).join(", ");
  return `ngspice ${ngspiceVersion} Monte Carlo of the ${pdk.manifest.name} ${pdk.version} mismatch models: σ(Vgs) of ${count} diode-connected copies at ${AVT_I_UNIT * 1e9} nA·W/L, W/L ${s} µm`;
}

/** Runs the measurement for one transistor with ngspice. */
export async function measureAvt(pdk: LoadedPdk, deviceId: string, opts: { count?: number; seed?: number } = {}): Promise<AvtResult> {
  const { runNetlist, NGSPICE_VERSION } = await import("./ngspice.ts");
  const dev = findDevice(pdk, deviceId);
  if (dev.kind !== "nmos" && dev.kind !== "pmos") throw new Error(`${deviceId} is not a transistor.`);
  if (!pdk.simulator.ngspice.monteCarlo) throw new Error(`${pdk.manifest.name} has no Monte Carlo models, so its mismatch cannot be measured.`);
  const count = opts.count ?? AVT_COUNT;
  const measured: { size: AvtSize; vgs: number[] }[] = [];
  const failed: string[] = [];
  for (const [k, options] of avtCandidates(dev).entries()) {
    for (const size of options) {
      if (measured.some((m) => m.size.w * m.size.l === size.w * size.l)) continue;
      try {
        const r = runNetlist(avtNetlist(pdk, dev, size, (opts.seed ?? 1) + k, count), pdk);
        const vgs = gateVoltages(r.plots[0], count);
        if (vgs.length !== count) throw new Error(`returned ${vgs.length} of ${count} gate voltages`);
        measured.push({ size, vgs });
        break;
      } catch (e) {
        // A size the models cannot simulate (no bin): try the next one.
        failed.push(`${size.w}/${size.l}: ${(e as Error).message}`);
        if (failed.length > 12) break;
      }
    }
  }
  if (measured.length < 2) throw new Error(`${dev.id}: fewer than two sizes could be simulated, so Pelgrom scaling cannot be checked (${failed.slice(0, 3).join("; ")}).`);
  measured.sort((a, b) => a.size.w * a.size.l - b.size.w * b.size.l);
  return avtFrom(dev, measured, measuredText(pdk, measured.map((m) => m.size), count, NGSPICE_VERSION));
}

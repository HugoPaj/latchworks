// Load-pull on any engine, ngspice included: the load port's impedance steps over a grid of
// reflections Γ_L on the Smith chart, each Γ_L is drawn as the equivalent passive load at the
// fundamental (Z_L = Z0 (1 + Γ_L) / (1 − Γ_L): the port's own resistance R_L > 0 with a series
// inductor or capacitor for its reactance, core/model/circuit.ts), every point runs a coherent
// transient, and the steady-state tone of each run (core/rf-sweeps.ts) gives the delivered
// output power, gain, drain efficiency and PAE. The optimum loads and the Smith-chart contours
// follow. Pure: the app, the CLI, the MCP server and tests share it.

import type { Complex } from "./rf.ts";
import { averagePower, dbmToWatts, extractToneFromTransient, loadPullContours, wattsToDbm, type LoadPullContour } from "./rf-sweeps.ts";
import type { Cell, Part, SimSettings } from "./model/types.ts";
import type { Circuit, PortInstance } from "./netlist.ts";

export type LoadPullSettings = NonNullable<SimSettings["loadPull"]>;

/** Default load-pull settings for a load port: |Γ| up to 0.7 in 4 rings of 8 spokes, around the centre. */
export const defaultLoadPull = (port: string, f0: number): LoadPullSettings => ({ on: true, port, f0, grid: "polar", magMax: 0.7, rings: 4, spokes: 8 });

/** The equivalent load at the fundamental for a reflection Γ against Z0. */
export interface SynthesizedLoad {
  gamma: Complex;
  /** Z_L at f0, ohms. */
  z: Complex;
  /** The series element that makes the reactance at f0 (none when X = 0). */
  series: { kind: "L" | "C"; value: number } | null;
}

/** Z_L = Z0 (1 + Γ) / (1 − Γ), drawn as R_L (> 0) in series with an L or a C at f0. Throws for |Γ| ≥ 1 (R_L ≤ 0). */
export function synthesizeLoad(gamma: Complex, z0: number, f0: number): SynthesizedLoad {
  const m2 = gamma.re * gamma.re + gamma.im * gamma.im;
  if (!(m2 < 1)) throw new Error(`Load-pull: |Γ| = ${Math.sqrt(m2).toFixed(3)} is not a passive load. Keep |Γ| below 1 (0.9 at most is usual).`);
  if (!(z0 > 0)) throw new Error("Load-pull: the port's Z0 must be above zero.");
  if (!(f0 > 0)) throw new Error("Load-pull: the fundamental frequency must be above zero.");
  const d = (1 - gamma.re) ** 2 + gamma.im ** 2;
  const z = { re: (z0 * (1 - m2)) / d, im: (z0 * 2 * gamma.im) / d };
  const w = 2 * Math.PI * f0;
  const series = z.im > 1e-12 * z0 ? { kind: "L" as const, value: z.im / w } : z.im < -1e-12 * z0 ? { kind: "C" as const, value: -1 / (w * z.im) } : null;
  return { gamma, z, series };
}

const polar = (mag: number, deg: number): Complex => ({ re: mag * Math.cos((deg * Math.PI) / 180), im: mag * Math.sin((deg * Math.PI) / 180) });

/**
 * The reflections a load-pull steps through. "polar": the centre, then `rings` circles of equal
 * spacing out to `magMax` around it with `spokes` points each, kept inside |Γ| < 0.99. "list":
 * the given points. Γ values are against the load port's Z0.
 */
export function loadPullGammas(s: LoadPullSettings): Complex[] {
  if (s.grid === "list") {
    const pts = (s.points ?? []).map((p) => polar(p.mag, p.angleDeg));
    return pts.filter((g) => Math.hypot(g.re, g.im) < 0.99);
  }
  const c = s.center ? polar(s.center.mag, s.center.angleDeg) : { re: 0, im: 0 };
  const { rings, spokes, points } = polarGrid(s);
  // A grid this large is refused by loadPullProblems before it is ever drawn.
  if (!(points <= MAX_DRAWN_GRID)) throw new Error(Number.isNaN(points) ? NOT_COUNTS : tooMany(points));
  const out: Complex[] = [c];
  for (let k = 1; k <= rings; k++) {
    const r = ((s.magMax ?? 0.7) * k) / rings;
    for (let j = 0; j < spokes; j++) {
      const a = (2 * Math.PI * j) / spokes;
      const g = { re: c.re + r * Math.cos(a), im: c.im + r * Math.sin(a) };
      if (Math.hypot(g.re, g.im) < 0.99) out.push(g);
    }
  }
  return out;
}

/** The most load points a load-pull runs (one transient each). */
export const MAX_LOAD_POINTS = 400;
/** Past this many grid points the grid is not drawn to count the ones inside |Γ| < 0.99. */
const MAX_DRAWN_GRID = 100_000;

/** A polar grid's rings and spokes as drawn, and its points before those outside |Γ| < 0.99 are dropped. */
function polarGrid(s: LoadPullSettings): { rings: number; spokes: number; points: number } {
  const rings = Math.max(1, Math.round(s.rings ?? 4));
  const spokes = Math.max(3, Math.round(s.spokes ?? 8));
  return { rings, spokes, points: 1 + rings * spokes };
}

const tooMany = (n: number) =>
  `Load-pull: ${Number.isFinite(n) && n < 1e15 ? `${n} points is` : "the rings times the spokes are"} too many. Use fewer rings or spokes (at most ${MAX_LOAD_POINTS} points).`;

const NOT_COUNTS = "Load-pull: the rings and the spokes must be whole numbers (4 rings of 8 spokes is usual).";

/** Problems with the load-pull settings, in plain language (empty when it can run). */
export function loadPullProblems(cell: Cell, s: LoadPullSettings): string[] {
  const out: string[] = [];
  const ports = cell.parts.filter((p) => p.kind === "port");
  const load = ports.find((p) => p.name === s.port);
  if (!s.port) out.push("Load-pull: choose the load port (the output RF port).");
  else if (!load) out.push(`Load-pull: port ${s.port} is no longer in the drawing. Choose another.`);
  const input = s.input ? ports.find((p) => p.name === s.input) : ports.find((p) => p.name !== s.port && p.powerDbm !== undefined);
  if (s.input && !input) out.push(`Load-pull: input port ${s.input} is no longer in the drawing. Choose another.`);
  else if (!input || input.powerDbm === undefined) out.push("Load-pull: drive the amplifier from an RF port with a power (dBm) and a frequency.");
  if (input && load && input === load) out.push("Load-pull: the input and the load must be different ports.");
  if (!(s.f0 > 0)) out.push("Load-pull: the fundamental frequency must be above zero (the input port's frequency).");
  if (s.grid === "polar") {
    if (!(s.magMax! > 0 && s.magMax! < 1)) out.push("Load-pull: the largest |Γ| must be between 0 and 1 (0.7 is usual).");
    if (s.center && !(s.center.mag >= 0 && s.center.mag < 0.99)) out.push("Load-pull: the centre's |Γ| must be from 0 to below 0.99.");
  }
  const grid = s.grid === "list" ? 0 : polarGrid(s).points;
  if (!(grid <= MAX_DRAWN_GRID)) {
    out.push(Number.isNaN(grid) ? NOT_COUNTS : tooMany(grid));
    return out;
  }
  const n = loadPullGammas(s).length;
  if (n < 4) out.push("Load-pull: at least four load points are needed for contours. Add rings or points.");
  if (n > MAX_LOAD_POINTS) out.push(tooMany(n));
  return out;
}

/** The cell with the load port set to Γ (and its reactance sized at f0). */
export function withLoadGamma(cell: Cell, s: LoadPullSettings, gamma: Complex): Cell {
  const mag = Math.hypot(gamma.re, gamma.im);
  const angleDeg = (Math.atan2(gamma.im, gamma.re) * 180) / Math.PI;
  return { ...cell, parts: cell.parts.map((p): Part => (p.kind === "port" && p.name === s.port ? { ...p, gamma: { mag, angleDeg }, x0: undefined, freq: s.f0 } : p)) };
}

/** A label for one load point: "Γ 0.35∠45°". */
export const gammaLabel = (g: Complex) => `Γ ${Math.hypot(g.re, g.im).toFixed(2)}∠${Math.round((Math.atan2(g.im, g.re) * 180) / Math.PI)}°`;

/** The sweep target a load-pull plan steps (the family value is the point's index). */
export const LOAD_PULL_TARGET = "loadpull";

// ---------- measuring each point ----------

/** One run of a load-pull: the transient of the load port's voltage, and the supplies that feed the amplifier. */
export interface LoadPullRunData {
  gamma: Complex;
  time: ArrayLike<number>;
  /** Voltage across the load port (its plus net minus its minus net). */
  vLoad: ArrayLike<number>;
  /** Supply sources: the voltage across each and the current the simulator reports into its plus pin. */
  supplies?: { v: ArrayLike<number>; i: ArrayLike<number> }[];
}

export interface LoadPullPointResult {
  gamma: Complex;
  z: Complex;
  /** Delivered output power at f0, dBm: ½|V|²·Re(1/Z_L). */
  poutDbm: number;
  /** Transducer gain Pout / Pavs, dB. */
  gainDb: number;
  /** DC power from the supplies, watts (null when no supply current was recorded). */
  pdcW: number | null;
  /** Drain (collector) efficiency Pout / PDC, percent. */
  drainEffPct: number | null;
  /** Power-added efficiency (Pout − Pavs) / PDC, percent. */
  paePct: number | null;
}

/**
 * The figures of one load point from the steady state of its transient: the tone at f0 across
 * the load gives the delivered power into Z_L (the series L or C takes none), the input port's
 * available power the transducer gain, and the supplies' mean V·I the DC power.
 */
export function measureLoadPullPoint(run: LoadPullRunData, z0: number, f0: number, pavsDbm: number, periods?: number): LoadPullPointResult {
  const { z } = synthesizeLoad(run.gamma, z0, f0);
  const tone = extractToneFromTransient(run.time, run.vLoad, f0, periods ? { periods } : {});
  const gL = z.re / (z.re * z.re + z.im * z.im);
  const poutW = 0.5 * tone.amplitude * tone.amplitude * gL;
  const poutDbm = wattsToDbm(poutW);
  let pdcW: number | null = null;
  if (run.supplies?.length) {
    pdcW = 0;
    for (const s of run.supplies) pdcW += -averagePower(run.time, s.v, s.i, tone.from, tone.to);
    if (!(pdcW > 0)) pdcW = null;
  }
  const pavsW = dbmToWatts(pavsDbm);
  return {
    gamma: run.gamma,
    z,
    poutDbm,
    gainDb: poutDbm - pavsDbm,
    pdcW,
    drainEffPct: pdcW ? (100 * poutW) / pdcW : null,
    paePct: pdcW ? (100 * (poutW - pavsW)) / pdcW : null,
  };
}

export interface LoadPullAnalysis {
  points: LoadPullPointResult[];
  /** Load for the most output power, and the figures there. */
  optPout: LoadPullPointResult | null;
  /** Load for the highest PAE (null without supply currents). */
  optPae: LoadPullPointResult | null;
  /** Pout contours at the maximum minus 1, 2 and 3 dB (dBm levels). */
  poutContours: LoadPullContour[];
  /** PAE contours at the peak minus 2, 5 and 10 points (percent levels). */
  paeContours: LoadPullContour[];
}

/** Optimum loads and Smith-chart contours from the load points. */
export function analyzeLoadPull(points: LoadPullPointResult[], opts: { poutSteps?: number[]; paeSteps?: number[] } = {}): LoadPullAnalysis {
  const good = points.filter((p) => Number.isFinite(p.poutDbm));
  let optPout: LoadPullPointResult | null = null;
  for (const p of good) if (!optPout || p.poutDbm > optPout.poutDbm) optPout = p;
  let optPae: LoadPullPointResult | null = null;
  for (const p of good) if (p.paePct !== null && Number.isFinite(p.paePct) && (!optPae || p.paePct > optPae.paePct!)) optPae = p;
  const poutContours = optPout ? loadPullContours(good.map((p) => ({ gamma: p.gamma, value: p.poutDbm })), (opts.poutSteps ?? [1, 2, 3]).map((d) => optPout!.poutDbm - d)).contours : [];
  const paePts = good.filter((p) => p.paePct !== null && Number.isFinite(p.paePct));
  const paeContours = optPae ? loadPullContours(paePts.map((p) => ({ gamma: p.gamma, value: p.paePct! })), (opts.paeSteps ?? [2, 5, 10]).map((d) => optPae!.paePct! - d)).contours : [];
  return { points, optPout, optPae, poutContours, paeContours };
}

/** The input port that drives a load-pull: the one named, else the first other port with a power. */
export function loadPullInput(cell: Cell, s: LoadPullSettings): Part | undefined {
  return s.input ? cell.parts.find((p) => p.kind === "port" && p.name === s.input) : cell.parts.find((p) => p.kind === "port" && p.name !== s.port && p.powerDbm !== undefined);
}

// ---------- from a run's results ----------

/** A supply source of the circuit: the current column the simulator writes and the nets across it. */
export interface SupplyProbe {
  current: string;
  p: string;
  n: string;
}

/** The automatic supply sources of a circuit (one per global supply), whose currents every run records. */
export function supplyProbes(circuit: Circuit): SupplyProbe[] {
  const out: SupplyProbe[] = [];
  for (const i of circuit.instances) if ("source" in i && i.source === "voltage" && /^supply_/i.test(i.id)) out.push({ current: `i(v${i.id.toLowerCase()})`, p: i.conn.p.toLowerCase(), n: i.conn.n.toLowerCase() });
  return out;
}

/** Column of a node voltage ("0" is ground, null). */
export const voltageColumn = (net: string) => (net === "0" ? null : `v(${net.toLowerCase()})`);

/** What a load-pull's results are read with: its points, the load port's nets, the drive and the supplies. */
export interface LoadPullContext {
  settings: LoadPullSettings;
  gammas: Complex[];
  z0: number;
  pavsDbm: number;
  load: { p: string; n: string };
  supplies: SupplyProbe[];
}

/** The load-pull context of a cell and its circuit (as drawn, before the load is stepped). */
export function loadPullContext(cell: Cell, circuit: Circuit): LoadPullContext {
  const s = cell.sim.loadPull;
  if (!s) throw new Error("Load-pull is not set up for this cell. Turn it on in the simulation settings.");
  const port = cell.parts.find((p) => p.kind === "port" && p.name === s.port);
  const inst = circuit.instances.find((i) => "port" in i && i.id === s.port) as PortInstance | undefined;
  if (!port || !inst) throw new Error(`Load-pull: port ${s.port} is not in the drawing. Choose the load port again.`);
  const input = loadPullInput(cell, s);
  if (!input || input.powerDbm === undefined) throw new Error("Load-pull: drive the amplifier from an RF port with a power (dBm).");
  return { settings: s, gammas: loadPullGammas(s), z0: port.z0 ?? 50, pavsDbm: input.powerDbm, load: { p: inst.conn.p.toLowerCase(), n: inst.conn.n.toLowerCase() }, supplies: supplyProbes(circuit) };
}

/** The columns a load-pull reads from each run. */
export function loadPullColumns(ctx: LoadPullContext): string[] {
  return [voltageColumn(ctx.load.p), voltageColumn(ctx.load.n), ...ctx.supplies.flatMap((s) => [s.current, voltageColumn(s.p), voltageColumn(s.n)])].filter((c): c is string => !!c);
}

/** One transient run of a load-pull: its point index, time axis and a column reader. */
export interface LoadPullRun {
  index: number;
  time: ArrayLike<number>;
  column: (name: string) => ArrayLike<number> | null;
}

/** Measures every run of a load-pull and finds the optimum loads and contours. */
export function loadPullFromRuns(ctx: LoadPullContext, runs: LoadPullRun[]): LoadPullAnalysis {
  const points: LoadPullPointResult[] = [];
  for (const r of runs) {
    const gamma = ctx.gammas[r.index];
    if (!gamma) continue;
    const n = r.time.length;
    const zeros = new Float64Array(n);
    const v = (net: string) => {
      const c = voltageColumn(net);
      return c ? r.column(c) : zeros;
    };
    const vp = v(ctx.load.p);
    const vn = v(ctx.load.n);
    if (!vp || !vn) throw new Error(`Load-pull: the voltage of port ${ctx.settings.port} was not recorded. Simulate again.`);
    const supplies: { v: Float64Array; i: ArrayLike<number> }[] = [];
    for (const s of ctx.supplies) {
      const i = r.column(s.current);
      const a = v(s.p);
      const b = v(s.n);
      if (i && a && b) supplies.push({ v: Float64Array.from({ length: n }, (_, k) => a[k] - b[k]), i });
    }
    points.push(measureLoadPullPoint({ gamma, time: r.time, vLoad: Float64Array.from({ length: n }, (_, k) => vp[k] - vn[k]), supplies }, ctx.z0, ctx.settings.f0, ctx.pavsDbm));
  }
  if (points.length < 3) throw new Error("Load-pull: fewer than three load points finished. Look at the simulator log for the ones that failed.");
  return analyzeLoadPull(points);
}

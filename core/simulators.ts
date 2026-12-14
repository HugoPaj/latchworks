// Pluggable simulator back-ends. Every Latchworks netlist is written for ngspice (the
// bundled engine); the other engines get the same netlist adapted to their dialect.
//
// The adaptation functions are pure and run anywhere (browser, Node, Tauri). Detecting
// and running an engine needs Node: those parts load node modules on demand, so this file
// can be imported by UI code without pulling in the file system.

import { parseXyceHbFd, parseXyceHbTd, xyceHeaderColumns } from "./harmonic-balance.ts";
import { parseEng } from "./format.ts";
import type { Pdk } from "./pdk.ts";
import SIMULATOR_META from "./simulators.json" with { type: "json" };
import { parseTouchstone, portsFromFileName } from "./touchstone.ts";

export { SIMULATOR_META };

/** A result plot, as core/rawfile.ts reads it (declared here so this file stays free of Node types). */
export interface Plot {
  title: string;
  name: string;
  variables: { name: string; type: string }[];
  points: number;
  data: Float64Array[];
  imag?: Float64Array[];
}

export type SimulatorEngine = "ngspice" | "xyce" | "vacask";

export const SIMULATOR_ENGINES: SimulatorEngine[] = ["ngspice", "xyce", "vacask"];

export interface SimulatorCapabilities {
  /** Driven periodic steady state in the frequency domain (Xyce `.HB`). */
  harmonicBalance: boolean;
  /** Harmonic balance with two or more tones (a mixer, a two-tone IIP3 test). */
  hbMultiTone: boolean;
  /**
   * Autonomous (oscillator) harmonic balance, the frequency solved for. Xyce: the `HBOSC` and
   * `REFNODE` options of `.OPTIONS HBINT` (in its source and nightly regression test
   * `HB/RC/lcosc.cir`, not in its Reference Guide), so Latchworks offers it as experimental.
   */
  hbOscillator: boolean;
  /** Can split one run across several cores or processes. */
  multiCore: boolean;
  /** Loads compiled Verilog-A (OSDI) device models. */
  osdi: boolean;
  /** Small-signal S-parameters between RF ports. */
  sparam: boolean;
  /** Small-signal noise analysis. */
  noise: boolean;
  /** Poles and zeros of a small-signal transfer function (.pz). */
  poleZero: boolean;
  /** Noise added to DC sources during a transient run (trnoise). */
  transientNoise: boolean;
  /**
   * A phase-noise analysis in the engine itself (PNOISE / HB noise). None of the engines Latchworks
   * drives offers one (Xyce has no `.HBNOISE`); oscillator phase noise comes from a transient with
   * noise sources instead (`transientNoise`, core/rf-phase-noise.ts).
   */
  phaseNoise: boolean;
}

/** One harmonic-balance tone: the fundamental frequency and how many harmonics to keep. */
export interface HbTone {
  freq: number;
  harmonics?: number;
}

export interface AdaptOptions {
  /** Harmonic balance: replaces the transient analysis with a .hb run at these tones. */
  hb?: { tones: (number | HbTone)[]; startupPeriods?: number; method?: "hb" | "tahb"; currents?: boolean };
  /** Worker processes/threads to ask the engine for. */
  threads?: number;
}

export interface AdaptedNetlist {
  engine: SimulatorEngine;
  netlist: string;
  /** Lines or features that could not be carried over, in plain language. */
  warnings: string[];
}

export interface DetectResult {
  available: boolean;
  /** Full path or command used to start the engine. */
  command?: string;
  version?: string;
  /** What to do when the engine is not installed. */
  install?: string;
}

export interface SimRunOptions extends AdaptOptions {
  keepDir?: boolean;
  /** Seconds before the run is stopped. */
  timeout?: number;
  /** Aborts an external engine run (Xyce / VACASK) cleanly. */
  signal?: AbortSignal;
}

export type SimRunResult =
  | { ok: true; engine: SimulatorEngine; plots: Plot[]; log: string; seconds: number; netlist: string; warnings: string[]; files?: Record<string, string> }
  | { ok: false; engine: SimulatorEngine; message: string; log: string; netlist: string; warnings: string[]; install?: string; cancelled?: boolean };

export interface SimulatorAdapter {
  id: SimulatorEngine;
  label: string;
  description: string;
  capabilities: SimulatorCapabilities;
  /** Rewrites an ngspice netlist (as written by core/netlist.ts) for this engine. */
  adaptNetlist(netlist: string, opts?: AdaptOptions): AdaptedNetlist;
  /** Whether the engine can be started on this machine (Node only). */
  detect(): Promise<DetectResult>;
  /** Adapts and runs a netlist (Node only). `pdk` must be a loaded package (core/pdk-node.ts). */
  run(netlist: string, pdk: Pdk, opts?: SimRunOptions): Promise<SimRunResult>;
}

// ---------- helpers ----------

/** Joins SPICE continuation lines ("+ ...") onto the line they continue. */
export function joinContinuations(netlist: string): string[] {
  const out: string[] = [];
  for (const raw of netlist.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\s*\+/.test(raw) && out.length) out[out.length - 1] += " " + raw.replace(/^\s*\+/, "").trim();
    else out.push(raw);
  }
  return out;
}

const fmtNum = (v: number) => Number(v.toPrecision(12)).toString();

/**
 * The harmonic-balance directive for Xyce: `.HB f1 [f2 ...]` and one `.OPTIONS HBINT` line
 * (checked against Xyce's own parser, src/AnalysisPKG/N_ANP_HB.C, and its Reference Guide):
 * - `NUMFREQ=h1[,h2...]`: harmonics per tone, one entry per tone, comma-separated;
 * - `TAHB`: the initial guess. 1 (Xyce's default) runs a transient of the first tone first,
 *   `STARTUPPERIODS` periods of it before the one sampled; 2 starts from the DC operating point.
 *   `method: "hb"` writes 2, `"tahb"` writes 1, and nothing leaves Xyce's default;
 * - oscillator: `HBOSC=1 REFNODE="V(node)"`: the first tone is only a guess of the oscillation
 *   frequency and the phase is pinned at `node`.
 */
export function buildHarmonicBalanceDirective(tones: (number | HbTone)[], opts: { startupPeriods?: number; method?: "hb" | "tahb"; oscillator?: { node?: string } } = {}): string[] {
  const list = tones.map((t) => (typeof t === "number" ? { freq: t } : t));
  if (!list.length) throw new Error("Harmonic balance needs at least one tone frequency.");
  for (const t of list) {
    if (!(t.freq > 0)) throw new Error(`Harmonic balance tone ${t.freq} Hz: frequencies must be above zero.`);
    if (t.harmonics !== undefined && !(Number.isInteger(t.harmonics) && t.harmonics >= 1)) throw new Error(`Harmonic balance tone ${t.freq} Hz: harmonics must be a whole number of at least 1.`);
  }
  if (opts.oscillator && list.length > 1) throw new Error("Oscillator harmonic balance has one tone, the guess of the oscillation frequency: remove the second tone.");
  const opt = [`numfreq=${list.map((t) => t.harmonics ?? 7).join(",")}`];
  // STARTUPPERIODS only matters to the transient-assisted guess (TAHB=1, Xyce's default).
  if (opts.method !== "hb" && opts.startupPeriods !== undefined) opt.push(`startupperiods=${Math.max(0, Math.round(opts.startupPeriods))}`);
  if (opts.method) opt.push(`tahb=${opts.method === "hb" ? 2 : 1}`);
  if (opts.oscillator) opt.push(...hbOscillatorOptions(opts.oscillator.node));
  return [`.hb ${list.map((t) => fmtNum(t.freq)).join(" ")}`, `.options hbint ${opt.join(" ")}`];
}

/**
 * Autonomous (oscillator) harmonic balance in Xyce: `HBOSC=1` with `REFNODE="V(node)"`, the node
 * whose phase is pinned (Xyce's regression test HB/RC/lcosc.cir writes it so). Xyce needs the
 * node: without one it warns "Unrecognized value for HB option REFNode" and pins nothing.
 */
export function hbOscillatorOptions(node?: string): string[] {
  if (!node) throw new Error("Oscillator harmonic balance needs a net of the oscillator to pin its phase: pick it in the harmonic balance settings.");
  return ["hbosc=1", `refnode="V(${node})"`];
}

// ---------- ngspice ----------

// The bundled ngspice 47 has .pz and trnoise sources, and neither .pss nor phase noise.
const NGSPICE_CAPS: SimulatorCapabilities = SIMULATOR_META.ngspice.capabilities;

// Minimal shapes of the Node modules used here, so the file type-checks without Node types.
interface SpawnResult {
  status: number | null;
  stdout?: string;
  stderr?: string;
  error?: Error;
  cancelled?: boolean;
  timedOut?: boolean;
}
interface ChildStream {
  setEncoding?(enc: string): void;
  on(event: "data", cb: (chunk: string | Uint8Array) => void): void;
}
interface SpawnedChild {
  pid?: number;
  stdout: ChildStream | null;
  stderr: ChildStream | null;
  kill(signal?: string): boolean;
  on(event: "error", cb: (err: Error) => void): void;
  on(event: "close", cb: (code: number | null) => void): void;
}
interface NodeDeps {
  cp: {
    spawnSync(cmd: string, args: string[], opts: Record<string, unknown>): SpawnResult;
    spawn(cmd: string, args: string[], opts: Record<string, unknown>): SpawnedChild;
  };
  fs: {
    existsSync(p: string): boolean;
    statSync(p: string): { isFile(): boolean };
    readdirSync(p: string): string[];
    mkdtempSync(prefix: string): string;
    writeFileSync(p: string, data: string): void;
    readFileSync(p: string): Uint8Array;
    rmSync(p: string, opts: { recursive: boolean; force: boolean }): void;
  };
  os: { tmpdir(): string };
  path: { join(...parts: string[]): string; delimiter: string };
}
interface NodeProcess {
  env: Record<string, string | undefined>;
  platform: string;
  kill?(pid: number, signal?: string | number): boolean;
}
const nodeProcess = (): NodeProcess => (globalThis as unknown as { process: NodeProcess }).process;

// Variable specifiers keep bundlers from pulling Node-only modules into the browser build.
const load = (spec: string): Promise<unknown> => import(/* @vite-ignore */ spec);

async function nodeModules(): Promise<NodeDeps> {
  const [cp, fs, os, path] = await Promise.all(["node:child_process", "node:fs", "node:os", "node:path"].map(load));
  return { cp, fs, os, path } as NodeDeps;
}

interface NgspiceModule {
  findNgspice(): string;
  runNetlist(netlist: string, pdk: Pdk, opts?: { keepDir?: boolean }): { plots: Plot[]; log: string; seconds: number; netlist: string };
}
const ngspiceModule = () => load("./ngspice.ts") as Promise<NgspiceModule>;
const pdkNodeModule = () => load("./pdk-node.ts") as Promise<{ modelsDir(pdk: Pdk): string }>;
const rawModule = () => load("./rawfile.ts") as Promise<{ parseRaw(buf: Uint8Array): Plot[] }>;

const ngspiceAdapter: SimulatorAdapter = {
  id: "ngspice",
  label: SIMULATOR_META.ngspice.label,
  description: SIMULATOR_META.ngspice.description,
  capabilities: NGSPICE_CAPS,
  adaptNetlist(netlist, opts = {}) {
    const warnings: string[] = [];
    if (opts.hb || /^\.hb\s/im.test(netlist)) warnings.push("ngspice has no harmonic balance; run a long transient and take an FFT instead, or choose Xyce.");
    return { engine: "ngspice", netlist, warnings };
  },
  async detect() {
    try {
      const { findNgspice } = await ngspiceModule();
      return { available: true, command: findNgspice(), version: "47" };
    } catch (e) {
      return { available: false, install: (e as Error).message };
    }
  },
  async run(netlist, pdk, opts = {}) {
    const adapted = this.adaptNetlist(netlist, opts);
    try {
      const { runNetlist } = await ngspiceModule();
      const out = runNetlist(netlist, pdk, { keepDir: opts.keepDir });
      return { ok: true, engine: "ngspice", plots: out.plots, log: out.log, seconds: out.seconds, netlist: out.netlist, warnings: adapted.warnings };
    } catch (e) {
      const err = e as Error & { log?: string; netlist?: string };
      return { ok: false, engine: "ngspice", message: err.message, log: err.log ?? "", netlist: err.netlist ?? netlist, warnings: adapted.warnings };
    }
  },
};

// ---------- Xyce ----------

const XYCE_INSTALL =
  "Xyce is not installed (no `Xyce` program on PATH). Install the Xyce add-on (Tools → Add-ons, or `latchworks addons install xyce`), " +
  "or install it from https://xyce.sandia.gov/downloads/ or build it from https://github.com/Xyce/Xyce, then restart Latchworks. " +
  "Set LATCHWORKS_XYCE to the program's full path if it is installed somewhere else.";

const addonsModule = () => load("./addons-node.ts") as Promise<{ addonLaunch(id: string): { program: string } | null }>;

/** LATCHWORKS_XYCE, else the Xyce add-on (core/addons.ts), else PATH. */
async function findXyce(): Promise<string | null> {
  const proc = nodeProcess();
  if (proc.env.LATCHWORKS_XYCE) return whichProgram(["Xyce", "xyce"], "LATCHWORKS_XYCE");
  const addon = (await addonsModule()).addonLaunch("xyce");
  return addon?.program ?? whichProgram(["Xyce", "xyce"]);
}

/** Rewrites one ngspice `.options` line as Xyce option groups. */
function xyceOptions(line: string, warnings: string[]): string[] {
  const out: string[] = [];
  const device: string[] = [];
  const timeint: string[] = [];
  const nonlin: string[] = [];
  const nonlinTran: string[] = [];
  for (const kv of line.replace(/^\.options?\s*/i, "").split(/\s+/).filter(Boolean)) {
    const [k, v] = kv.split("=");
    const key = k.toLowerCase();
    if (key === "gmin") device.push(`gmin=${v}`);
    else if (key === "reltol") timeint.push(`reltol=${v}`);
    else if (key === "abstol") timeint.push(`abstol=${v}`);
    else if (key === "vntol") nonlin.push(`deltaxtol=${v}`);
    else if (key === "method") timeint.push(`method=${v?.toLowerCase() === "gear" ? "gear" : "trap"}`);
    else if (key === "seed") out.push(`.options sampling seed=${v}`);
    // Newton step limits: Xyce's DC (nonlin) and transient (nonlin-tran) MAXSTEP.
    else if (key === "itl1") nonlin.push(`maxstep=${v}`);
    else if (key === "itl4") nonlinTran.push(`maxstep=${v}`);
    // Xyce falls back to gmin and source stepping (continuation) on its own when Newton fails.
    else if (key === "gminsteps" || key === "srcsteps" || key === "noopiter") warnings.push(`Option ${kv} was left out: Xyce chooses its own gmin and source stepping when the operating point does not converge.`);
    else warnings.push(`Option ${kv} has no Xyce equivalent and was left out.`);
  }
  if (device.length) out.push(`.options device ${device.join(" ")}`);
  if (timeint.length) out.push(`.options timeint ${timeint.join(" ")}`);
  if (nonlin.length) out.push(`.options nonlin ${nonlin.join(" ")}`);
  if (nonlinTran.length) out.push(`.options nonlin-tran ${nonlinTran.join(" ")}`);
  return out;
}

/**
 * An ngspice RF port (`V... p n dc 0 ac 1 portnum 1 z0 50 [sin(...)]`) as a Xyce port
 * (`P... p n [dc V] port=1 z0=50 [sin(...)]`): its bias and transient stimulus stay on it, so
 * a port driven by RF power still drives .tran and .hb.
 */
function xycePort(line: string, keepAc = true): string | null {
  const m = /^v(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/i.exec(line);
  if (!m || !/\bportnum\b/i.test(m[4])) return null;
  const rest = m[4];
  const num = /\bportnum\s*=?\s*(\d+)/i.exec(rest)?.[1] ?? "1";
  const z0 = /\bz0\s*=?\s*([^\s]+)/i.exec(rest)?.[1] ?? "50";
  const dc = /\bdc\s+([^\s]+)/i.exec(rest)?.[1];
  const ac = /\bac\s+([^\s]+)(?:\s+([-+]?[0-9.][^\s]*))?/i.exec(rest);
  const tran = /\b(sin|pulse|pwl)\s*\([^)]*\)/i.exec(rest)?.[0];
  const parts = [`P${m[1]} ${m[2]} ${m[3]}`];
  // A non-zero bias stays on the port.
  if (dc !== undefined && Number(dc) !== 0) parts.push(`dc ${dc}`);
  // The small-signal stimulus stays too, so a port drives .ac and is the input of .noise; an
  // S-parameter run (.lin) makes its own excitation, so there it is left out.
  if (keepAc && ac && Number(ac[1]) !== 0) parts.push(`ac ${ac[1]}${ac[2] !== undefined ? ` ${ac[2]}` : ""}`);
  parts.push(`port=${num} z0=${z0}`);
  if (tran) parts.push(tran);
  return parts.join(" ");
}

/**
 * ngspice's switch model (`.model m sw vt= vh= ron= roff=`, abrupt with hysteresis) as Xyce's
 * VSWITCH (`von`/`voff`, a smooth transition between them, no hysteresis). The switch line
 * itself (`S… p n cp cn model`) is the same in both.
 */
export function xyceSwitchModel(line: string): { line: string; warning: string } | null {
  const m = /^\.model\s+(\S+)\s+sw\b(.*)$/i.exec(line.trim());
  if (!m) return null;
  const param = (k: string) => {
    const v = new RegExp(`\\b${k}\\s*=\\s*([^\\s)]+)`, "i").exec(m[2])?.[1];
    const n = v === undefined ? NaN : parseEng(v) ?? NaN;
    return Number.isFinite(n) ? n : undefined;
  };
  const vt = param("vt") ?? 0;
  const vh = Math.abs(param("vh") ?? 0);
  const band = Math.max(vh, 1e-3);
  const ron = param("ron") ?? 1;
  const roff = param("roff") ?? 1e12;
  return {
    line: `.model ${m[1]} vswitch von=${vt + band} voff=${vt - band} ron=${ron} roff=${roff}`,
    warning: `Switch model ${m[1]}: Xyce's switch has no hysteresis; it turns on smoothly between ${vt - band} V and ${vt + band} V instead of at ${vt} V ± ${vh} V. Choose ngspice where the hysteresis matters.`,
  };
}

/** ngspice-only functions in a behavioral source, with Xyce's name where it has one. */
const NGSPICE_ONLY_B: { re: RegExp; xyce?: string; name: string }[] = [
  { re: /\bu\s*\(/gi, xyce: "stp(", name: "u()" },
  { re: /\bternary_fcn\s*\(/gi, name: "ternary_fcn()" },
  { re: /\bpwl\s*\(/gi, name: "pwl()" },
  { re: /\bnint\s*\(/gi, name: "nint()" },
];

/**
 * A behavioral source (`B… p n V = expr`) that uses what Xyce cannot read: ngspice's `u()` becomes
 * Xyce's `stp()`; device vectors (`@m1[id]`) and the other ngspice-only functions are kept as they
 * are and reported, since Xyce will refuse them. Null when the line needs nothing.
 */
export function xyceBehavioralProblem(line: string): { line: string; warning: string } | null {
  const name = line.split(/\s+/)[0];
  let out = line;
  const renamed: string[] = [];
  const unsupported: string[] = [];
  for (const f of NGSPICE_ONLY_B) {
    f.re.lastIndex = 0;
    if (!f.re.test(out)) continue;
    f.re.lastIndex = 0;
    if (f.xyce) {
      out = out.replace(f.re, f.xyce);
      renamed.push(`${f.name} → ${f.xyce})`);
    } else unsupported.push(f.name);
  }
  if (/@[a-z]/i.test(line)) unsupported.push("device vectors (@…)");
  if (!renamed.length && !unsupported.length) return null;
  const parts: string[] = [];
  if (renamed.length) parts.push(`${renamed.join(", ")} was rewritten for Xyce`);
  if (unsupported.length) parts.push(`${unsupported.join(", ")} ${unsupported.length === 1 ? "is" : "are"} ngspice-only and Xyce will refuse ${unsupported.length === 1 ? "it" : "them"}; rewrite the expression without ${unsupported.length === 1 ? "it" : "them"} or choose ngspice`);
  return { line: out, warning: `Behavioral source ${name}: ${parts.join("; ")}.` };
}

/**
 * Harmonic balance output: Xyce writes the frequency-domain solution as a text table,
 * `<netlist>.HB.FD.prn` (and the time domain as `.HB.TD.prn`), read by core/harmonic-balance.ts.
 */
const HB_PRINT = ".print hb v(*)";
const HB_PRINT_WITH_I = ".print hb v(*) i(*)";
/** The frequency-domain table Xyce writes for `circuit.cir`. */
export const XYCE_HB_FD_FILE = "circuit.cir.HB.FD.prn";
/** The time-domain table Xyce writes for `circuit.cir` alongside `.HB.FD.prn`. */
export const XYCE_HB_TD_FILE = "circuit.cir.HB.TD.prn";
/** The small-signal noise table Xyce writes for `circuit.cir`. */
export const XYCE_NOISE_FILE = "circuit.cir.NOISE.prn";
/** The Touchstone S-parameter file Xyce writes for a 2-port `.lin` sweep. */
export const XYCE_SP_FILE = "circuit.cir.s2p";

/** Reads Xyce's `.NOISE.prn` table (`Index FREQ INOISE ONOISE ...`) into a Noise Spectral Density plot. */
export function parseXyceNoisePrn(text: string): Plot {
  const rows = text.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
  const headAt = rows.findIndex((l) => /^(?:index\s+)?freq\b/i.test(l));
  if (headAt < 0) throw new Error("The Xyce noise output has no header line (Index FREQ INOISE ONOISE).");
  const cols = xyceHeaderColumns(rows[headAt]);
  const freqCol = cols.findIndex((c) => /^freq$/i.test(c));
  if (freqCol < 0) throw new Error("The Xyce noise output has no FREQ column.");
  const sigCols = cols
    .map((c, i) => {
      const low = c.toLowerCase();
      const name = low === "inoise" ? "inoise_spectrum" : low === "onoise" ? "onoise_spectrum" : low;
      return { name, index: i, raw: low };
    })
    .filter((c) => c.index !== freqCol && c.raw !== "index");
  if (!sigCols.length) throw new Error("The Xyce noise output has no INOISE/ONOISE columns.");
  const table: number[][] = [];
  for (const line of rows.slice(headAt + 1)) {
    if (/^end of xyce/i.test(line)) break;
    const v = line.split(/[\s,]+/).map(Number);
    if (v.length < cols.length || v.some((x) => !Number.isFinite(x))) continue;
    table.push(v);
  }
  if (!table.length) throw new Error("The Xyce noise output has a header but no values.");
  return {
    title: "Noise analysis",
    name: "Noise Spectral Density",
    variables: [
      { name: "frequency", type: "frequency" },
      ...sigCols.map((s) => ({ name: s.name, type: s.name.startsWith("i(") ? "current" : "voltage" })),
    ],
    points: table.length,
    data: [
      Float64Array.from(table, (r) => r[freqCol]),
      ...sigCols.map((s) => Float64Array.from(table, (r) => r[s.index])),
    ],
  };
}

export function touchstoneToSpPlot(text: string, portsHint?: number): Plot {
  const ts = parseTouchstone(text, portsHint);
  if (ts.parameter !== "S") throw new Error(`Expected S-parameters in Touchstone output, got ${ts.parameter}.`);
  const nf = ts.freq.length;
  const variables: { name: string; type: string }[] = [{ name: "frequency", type: "frequency" }];
  const data: Float64Array[] = [Float64Array.from(ts.freq)];
  const imag: Float64Array[] = [new Float64Array(nf)];
  for (let i = 0; i < ts.ports; i++) {
    for (let j = 0; j < ts.ports; j++) {
      variables.push({ name: `s_${i + 1}_${j + 1}`, type: "voltage" });
      const re = new Float64Array(nf);
      const im = new Float64Array(nf);
      for (let k = 0; k < nf; k++) {
        re[k] = ts.matrix[k][i][j].re;
        im[k] = ts.matrix[k][i][j].im;
      }
      data.push(re);
      imag.push(im);
    }
  }
  return { title: "S-parameters", name: "SP Analysis", variables, points: nf, data, imag };
}

/**
 * The plots in the text files a Xyce run leaves beside its raw file (the desktop backend sends
 * them by name): harmonic balance (frequency and time domain), the noise table, Touchstone files.
 */
export function xyceTextPlots(files: Record<string, string>): Plot[] {
  const out: Plot[] = [];
  if (files[XYCE_HB_FD_FILE] !== undefined) out.push(parseXyceHbFd(files[XYCE_HB_FD_FILE]));
  if (files[XYCE_HB_TD_FILE] !== undefined) out.push(parseXyceHbTd(files[XYCE_HB_TD_FILE]));
  if (files[XYCE_NOISE_FILE] !== undefined) out.push(parseXyceNoisePrn(files[XYCE_NOISE_FILE]));
  for (const name of Object.keys(files).filter((f) => /^circuit\.cir\.s\d+p$/i.test(f)).sort()) out.push(touchstoneToSpPlot(files[name], portsFromFileName(name) ?? undefined));
  return out;
}

/** Xyce's command line for a netlist: `-r out.raw` except for .HB and .LIN runs, which Xyce refuses it for. */
export function xyceCommandArgs(netlist: string): string[] {
  return /^\.(hb|lin)\b/im.test(netlist) ? ["circuit.cir"] : ["-r", "out.raw", "circuit.cir"];
}

/** The raw file a Xyce run leaves: out.raw (from -r), circuit.cir.raw for a .LIN run's AC print, none for .HB. */
export function xyceRawName(netlist: string): string | null {
  if (/^\.hb\b/im.test(netlist)) return null;
  if (/^\.lin\b/im.test(netlist)) return "circuit.cir.raw";
  return "out.raw";
}

export function adaptForXyce(netlist: string, opts: AdaptOptions = {}): AdaptedNetlist {
  const warnings: string[] = [];
  const lines = joinContinuations(netlist);
  const wantsHbCurrents =
    !!opts.hb?.currents ||
    /^\.(?:save|probe)\b[^\n]*(?:\bi\(|@)/im.test(netlist) ||
    /^\.probe\b/im.test(netlist);
  const hbPrint = wantsHbCurrents ? HB_PRINT_WITH_I : HB_PRINT;
  const out: string[] = [];
  const prints: string[] = [];
  let hasSp = false;
  let hasHb = false;
  let sawEnd = false;
  let inControl = false;
  let savedDeviceWarned = false;
  let hasOp = false;
  const spRun = /^\.sp\b/im.test(netlist);
  for (const raw of lines) {
    const line = raw.trim();
    const low = line.toLowerCase();
    if (inControl) {
      if (low.startsWith(".endc")) inControl = false;
      continue;
    }
    if (low.startsWith(".control")) {
      inControl = true;
      warnings.push("The .control block is ngspice-only and was left out.");
      continue;
    }
    if (!line || line.startsWith("*")) {
      out.push(raw);
      continue;
    }
    if (low === ".end") {
      sawEnd = true;
      continue;
    }
    if (low.startsWith(".save") || low.startsWith(".probe")) {
      // Xyce writes every node and source current to the raw file; ngspice's device vectors it cannot.
      const vecs = line.match(/@[^\s]+/g);
      if (vecs?.length && !savedDeviceWarned) {
        savedDeviceWarned = true;
        warnings.push(`Device vectors such as ${vecs[0]} (device pin currents, saved with .save @…) are ngspice-only; Xyce does not write them. Choose ngspice to plot them.`);
      }
      continue;
    }
    if (low.startsWith(".pz ") || low === ".pz") {
      warnings.push("Pole-zero analysis (.pz) is not supported by Xyce and was left out; choose ngspice for .pz.");
      continue;
    }
    if (low.startsWith(".temp")) {
      out.push(`.options device temp=${line.split(/\s+/)[1]}`);
      continue;
    }
    if (low.startsWith(".options hbint")) {
      out.push(line); // already Xyce's (core/netlist.ts writes harmonic balance in Xyce syntax)
      continue;
    }
    if (low.startsWith(".hbnoise")) {
      // Xyce has no .HBNOISE (its parser knows no such command): leave it out rather than fail the run.
      warnings.push("Xyce has no HB noise (.hbnoise) and it was left out. For an oscillator's phase noise, run a transient with noise on ngspice (Transient → Phase noise).");
      continue;
    }
    if (low.startsWith(".hb ")) {
      out.push(line);
      hasHb = true;
      prints.push(hbPrint);
      continue;
    }
    if (low.startsWith(".option")) {
      out.push(...xyceOptions(line, warnings));
      continue;
    }
    if (low.startsWith(".tran")) {
      if (opts.hb) continue; // replaced by the harmonic-balance run
      // ngspice's "uic" is Xyce's "noop": skip the operating point and start from .ic.
      out.push(line.replace(/\s+uic\b/i, " noop"));
      prints.push(".print tran format=raw v(*) i(*)");
      continue;
    }
    if (low.startsWith(".ac")) {
      out.push(line);
      prints.push(".print ac format=raw v(*) i(*)");
      continue;
    }
    if (low.startsWith(".dc")) {
      out.push(line);
      prints.push(".print dc format=raw v(*) i(*)");
      continue;
    }
    if (low.startsWith(".noise")) {
      out.push(line);
      prints.push(".print noise inoise onoise");
      continue;
    }
    if (low.startsWith(".op")) {
      out.push(".op");
      hasOp = true;
      continue;
    }
    if (low.startsWith(".model")) {
      const sw = xyceSwitchModel(line);
      if (sw) {
        out.push(sw.line);
        warnings.push(sw.warning);
        continue;
      }
    }
    if (/^b/i.test(line)) {
      const problem = xyceBehavioralProblem(line);
      if (problem) {
        warnings.push(problem.warning);
        out.push(problem.line);
        continue;
      }
    }
    if (low.startsWith(".sp ") || low === ".sp") {
      // Xyce computes S-parameters from an AC sweep with .lin and P ports.
      // `.sp <scale> <points> <start> <stop> [donoise]`
      const parts = line.split(/\s+/);
      const sweep = parts.slice(1, 5);
      out.push(`.ac ${sweep.join(" ")}`, ".lin sparcalc=1 format=touchstone2");
      prints.push(".print ac format=raw v(*)");
      hasSp = true;
      if (parts[5] === "1") warnings.push("Noise figure from .sp is ngspice-only; Xyce reports the S-parameters without noise.");
      continue;
    }
    if (/^v/i.test(line)) {
      const port = xycePort(line, !spRun);
      if (port) {
        out.push(port);
        continue;
      }
    }
    if (/\btrnoise\s*\([^)]*\)/i.test(line)) {
      const srcName = line.split(/\s+/)[0];
      warnings.push(`Transient noise (trnoise) on ${srcName} is ngspice-only and was removed for Xyce; choose ngspice for transient noise.`);
      out.push(line.replace(/\s*\btrnoise\s*\([^)]*\)/gi, ""));
      continue;
    }
    out.push(raw);
  }
  if (opts.hb && !hasHb) {
    out.push(...buildHarmonicBalanceDirective(opts.hb.tones, opts.hb));
    prints.push(hbPrint);
  }
  // A bare .op writes nothing to the output file in Xyce; on its own, its DC print carries the operating point.
  if (hasOp && !prints.length && !hasHb) prints.push(".print dc format=raw v(*) i(*)");
  if (hasSp) warnings.push("S-parameters are written as a Touchstone file next to the netlist (circuit.cir.s2p).");
  out.push(...[...new Set(prints)], ".end", "");
  if (!sawEnd) warnings.push("The netlist had no .end line; one was added.");
  return { engine: "xyce", netlist: out.join("\n"), warnings };
}

// ---------- VACASK ----------

const VACASK_INSTALL =
  "VACASK is not installed (no `vacask` program on PATH). Get it from https://codeberg.org/arpadbuermen/VACASK " +
  "(release builds for Linux and Windows) and put `vacask` on PATH, or set LATCHWORKS_VACASK to its full path. " +
  "VACASK only uses compiled Verilog-A (OSDI) device models.";

/** ngspice element letter -> VACASK built-in device. */
const VACASK_PRIMITIVE: Record<string, { model: string; value?: string; ports: number }> = {
  r: { model: "resistor", value: "r", ports: 2 },
  c: { model: "capacitor", value: "c", ports: 2 },
  l: { model: "inductor", value: "l", ports: 2 },
  v: { model: "vsource", ports: 2 },
  i: { model: "isource", ports: 2 },
  e: { model: "vcvs", value: "gain", ports: 4 },
  g: { model: "vccs", value: "gain", ports: 4 },
};

/** What the elements VACASK has no device for are, for the warning that leaves them out. */
const VACASK_UNSUPPORTED: Record<string, string> = {
  s: "voltage-controlled switch",
  w: "current-controlled switch",
  h: "current-controlled voltage source",
  f: "current-controlled current source",
  k: "inductor coupling",
  t: "transmission line",
  o: "lossy transmission line",
  b: "behavioral source",
  a: "XSPICE code model",
};

function vacaskSource(name: string, nodes: string[], rest: string, warnings: string[]): string {
  const params: string[] = [];
  const dc = /\bdc\s+([^\s]+)/i.exec(rest)?.[1];
  const acm = /\bac\s+([^\s]+)(?:\s+([-+]?[0-9.][^\s]*))?/i.exec(rest);
  const ac = acm?.[1];
  const acPhase = acm?.[2];
  const pulse = /\bpulse\s*\(([^)]*)\)/i.exec(rest)?.[1];
  const sin = /\bsin\s*\(([^)]*)\)/i.exec(rest)?.[1];
  const pwl = /\bpwl\s*\(([^)]*)\)/i.exec(rest)?.[1];
  if (dc) params.push(`dc=${dc}`);
  else if (/^[-+0-9.]/.test(rest.trim()) && !pulse && !sin && !pwl) params.push(`dc=${rest.trim().split(/\s+/)[0]}`);
  if (ac) params.push(`mag=${ac}`);
  // VACASK's AC phase is in degrees, as in SPICE.
  if (ac && acPhase !== undefined && Number(acPhase) !== 0) params.push(`phase=${acPhase}`);
  if (pulse) {
    const [v1, v2, td, tr, tf, pw, per] = pulse.trim().split(/[\s,]+/);
    params.push(`type="pulse"`, `val0=${v1}`, `val1=${v2}`, `delay=${td ?? 0}`, `rise=${tr ?? 0}`, `fall=${tf ?? 0}`, `width=${pw ?? 0}`, `period=${per ?? 0}`);
  } else if (sin) {
    const [vo, va, freq, td, theta, phase] = sin.trim().split(/[\s,]+/);
    params.push(`type="sine"`, `sinedc=${vo}`, `ampl=${va}`, `freq=${freq}`, `delay=${td ?? 0}`, `damp=${theta ?? 0}`, `sinephase=${phase ?? 0}`);
  } else if (pwl) {
    params.push(`type="pwl"`, `wave=[${pwl.trim().split(/[\s,]+/).join(", ")}]`);
  }
  if (/\bportnum\b/i.test(rest)) warnings.push(`RF port ${name}: VACASK has no S-parameter analysis; it is kept as a plain source.`);
  return `${name} (${nodes.join(" ")}) ${name[0].toLowerCase() === "i" ? "isource" : "vsource"} ${params.join(" ")}`.trim();
}

/** `k=v k2={expr}` -> `k=v k2=(expr)`, VACASK's expression syntax. */
const vacaskParams = (s: string) => s.replace(/\{([^}]*)\}/g, "($1)").replace(/\s*=\s*/g, "=").trim();

function vacaskAnalysis(line: string, index: number, warnings: string[]): string | null {
  const p = line.split(/\s+/);
  const kind = p[0].toLowerCase();
  if (kind === ".op") return `  analysis op${index} op`;
  if (kind === ".tran") {
    const [step, stop] = [p[1], p[2]];
    return `  analysis tran${index} tran step=${step} stop=${stop}${/\buic\b/i.test(line) ? " icmode=\"uic\"" : ""}`;
  }
  if (kind === ".ac") {
    const [scale, points, start, stop] = p.slice(1);
    const mode = scale.toLowerCase() === "lin" ? "lin" : scale.toLowerCase() === "oct" ? "oct" : "dec";
    return `  analysis ac${index} ac from=${start} to=${stop} mode="${mode}" points=${points}`;
  }
  if (kind === ".dc") {
    const [src, start, stop, step] = p.slice(1);
    if (src.toLowerCase() === "temp") return `  sweep temp${index} option="temp" from=${start} to=${stop} step=${step}\n  analysis dc${index} op`;
    if (p.length > 5) warnings.push("Nested DC sweeps: only the first variable was carried over to VACASK.");
    return `  sweep s${index} instance="${src}" parameter="dc" from=${start} to=${stop} step=${step}\n  analysis dc${index} op`;
  }
  if (kind === ".noise") {
    const out = /v\(([^)]*)\)/i.exec(line)?.[1] ?? "out";
    const rest = line.replace(/^.*?v\([^)]*\)\s*/i, "").split(/\s+/);
    const [input, scale, points, start, stop] = rest;
    return `  analysis noise${index} noise out="${out}" in="${input}" from=${start} to=${stop} mode="${(scale ?? "dec").toLowerCase()}" points=${points}`;
  }
  if (kind === ".sp") {
    warnings.push("S-parameter analysis (.sp) is not available in VACASK and was left out.");
    return null;
  }
  return null;
}

export function adaptForVacask(netlist: string, opts: AdaptOptions = {}): AdaptedNetlist {
  const warnings: string[] = [];
  const out: string[] = [];
  const analyses: string[] = [];
  const globals: string[] = [];
  const options: string[] = [];
  let title = "";
  let inControl = false;
  let inSubckt: string | null = null;
  for (const raw of joinContinuations(netlist)) {
    const line = raw.trim();
    const low = line.toLowerCase();
    if (!title) {
      title = line.replace(/^\*\s*/, "") || "circuit";
      out.push(`// ${title}`, "ground 0");
      continue;
    }
    if (inControl) {
      if (low.startsWith(".endc")) inControl = false;
      continue;
    }
    if (low.startsWith(".control")) {
      inControl = true;
      warnings.push("The .control block is ngspice-only and was left out.");
      continue;
    }
    if (!line) continue;
    if (line.startsWith("*")) {
      out.push(`// ${line.slice(1).trim()}`);
      continue;
    }
    if (low === ".end" || low.startsWith(".save") || low.startsWith(".probe")) continue;
    if (low.startsWith(".lib") || low.startsWith(".include")) {
      // PDK model libraries are written for ngspice. VACASK reads SPICE files through its
      // converter; models must be OSDI.
      const m = /^\.(lib|include)\s+("?)([^"\s]+)\2\s*(\S+)?/i.exec(line);
      if (m) out.push(m[1].toLowerCase() === "lib" && m[4] ? `include "${m[3]}" section=${m[4]}` : `include "${m[3]}"`);
      warnings.push(`Model library ${m?.[3] ?? line}: VACASK loads compiled OSDI models only; convert built-in SPICE models with VACASK's ng2vc tool first.`);
      continue;
    }
    if (low.startsWith(".temp")) {
      options.push(`temp=${line.split(/\s+/)[1]}`);
      continue;
    }
    if (low.startsWith(".option")) {
      for (const kv of line.replace(/^\.options?\s*/i, "").split(/\s+/).filter(Boolean)) {
        const [k, v] = kv.split("=");
        if (["reltol", "abstol", "vntol", "gmin"].includes(k.toLowerCase())) options.push(`${k.toLowerCase()}=${v}`);
        else warnings.push(`Option ${kv} has no VACASK equivalent and was left out.`);
      }
      continue;
    }
    if (low.startsWith(".param")) {
      out.push(`parameters ${vacaskParams(line.replace(/^\.param\s*/i, ""))}`);
      continue;
    }
    if (low.startsWith(".global")) {
      globals.push(...line.split(/\s+/).slice(1));
      continue;
    }
    if (low.startsWith(".subckt")) {
      const p = line.split(/\s+/);
      inSubckt = p[1] ?? "?";
      const at = p.findIndex((x) => x.toLowerCase() === "params:");
      const ports = (at >= 0 ? p.slice(2, at) : p.slice(2)).filter((x) => !x.includes("="));
      const params = (at >= 0 ? p.slice(at + 1) : p.slice(2).filter((x) => x.includes("="))).join(" ");
      out.push(`subckt ${p[1]}(${ports.join(" ")})`);
      if (params) out.push(`  parameters ${vacaskParams(params)}`);
      continue;
    }
    if (low.startsWith(".ends")) {
      inSubckt = null;
      out.push("ends");
      continue;
    }
    if ((low.startsWith(".ic") || low.startsWith(".nodeset")) && inSubckt) {
      // VACASK takes them at the top level only, where these names are another subcircuit's.
      warnings.push(`VACASK takes ${low.startsWith(".ic") ? "initial conditions" : "node sets"} at the top level only, so "${line}" inside subcircuit ${inSubckt} was left out. Give it on a top-level net, or run on ngspice.`);
      continue;
    }
    if (low.startsWith(".ic") || low.startsWith(".nodeset")) {
      const pairs = [...line.matchAll(/v\(([^)]+)\)\s*=\s*([^\s]+)/gi)].map((m) => `"${m[1]}"; ${m[2]}`);
      options.push(`${low.startsWith(".ic") ? "ic" : "nodeset"}=[${pairs.join("; ")}]`);
      continue;
    }
    if (low.startsWith(".model")) {
      const p = line.split(/\s+/);
      out.push(`model ${p[1]} ${p[2]} ${vacaskParams(p.slice(3).join(" ").replace(/[()]/g, " "))}`.trim());
      continue;
    }
    if (low.startsWith(".pz ") || low === ".pz") {
      warnings.push("Pole-zero analysis (.pz) is not available in VACASK and was left out. Choose ngspice under Advanced → Engine for poles and zeros.");
      continue;
    }
    if (low.startsWith(".tran") || low.startsWith(".ac") || low.startsWith(".dc") || low.startsWith(".op") || low.startsWith(".noise") || low.startsWith(".sp")) {
      if (opts.hb && low.startsWith(".tran")) {
        warnings.push("VACASK has no harmonic balance in this release; the transient analysis was kept instead.");
      }
      const a = vacaskAnalysis(line, analyses.length + 1, warnings);
      if (a) analyses.push(a);
      continue;
    }
    if (line.startsWith(".")) {
      warnings.push(`${line.split(/\s+/)[0]} is not supported by VACASK and was left out.`);
      continue;
    }
    // Elements.
    const letter = low[0];
    const tokens = line.split(/\s+/);
    const name = tokens[0];
    if (letter === "x") {
      const eq = tokens.findIndex((t, i) => i > 0 && t.includes("="));
      const head = eq >= 0 ? tokens.slice(1, eq) : tokens.slice(1);
      const model = head[head.length - 1];
      const nodes = head.slice(0, -1);
      const params = eq >= 0 ? vacaskParams(tokens.slice(eq).join(" ")) : "";
      out.push(`${name} (${nodes.join(" ")}) ${model}${params ? ` ${params}` : ""}`);
      continue;
    }
    if (letter === "v" || letter === "i") {
      out.push(vacaskSource(name, tokens.slice(1, 3), tokens.slice(3).join(" "), warnings));
      continue;
    }
    const prim = VACASK_PRIMITIVE[letter];
    if (prim) {
      const nodes = tokens.slice(1, 1 + prim.ports);
      const value = tokens[1 + prim.ports];
      const extra = tokens.slice(2 + prim.ports).join(" ");
      out.push(`${name} (${nodes.join(" ")}) ${prim.model}${prim.value && value ? ` ${prim.value}=${value.replace(/[{}]/g, "")}` : ""}${extra ? ` ${vacaskParams(extra)}` : ""}`);
      continue;
    }
    if (letter === "q") {
      const eq = tokens.findIndex((t, i) => i > 0 && t.includes("="));
      const head = eq >= 0 ? tokens.slice(1, eq) : tokens.slice(1);
      // Support both 3-terminal (c b e model) and 4-terminal substrate BJTs (c b e s model).
      const hasSub = head.length >= 5 && !/^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?|off)$/i.test(head[4]);
      const ports = hasSub ? 4 : 3;
      const nodes = head.slice(0, ports);
      const model = head[ports] ?? "";
      const rest = [...head.slice(ports + 1), ...(eq >= 0 ? tokens.slice(eq) : [])];
      out.push(`${name} (${nodes.join(" ")}) ${model} ${vacaskParams(rest.join(" "))}`.trim());
      continue;
    }
    if (letter === "m" || letter === "d" || letter === "n") {
      const ports = letter === "d" ? 2 : 4;
      const nodes = tokens.slice(1, 1 + ports);
      const model = tokens[1 + ports];
      out.push(`${name} (${nodes.join(" ")}) ${model} ${vacaskParams(tokens.slice(2 + ports).join(" "))}`.trim());
      continue;
    }
    warnings.push(`Element ${name} (${VACASK_UNSUPPORTED[letter] ?? letter.toUpperCase()}) has no VACASK equivalent and was left out; the results will not include it. Choose ngspice under Advanced → Engine to simulate it.`);
  }
  if (globals.length) out.splice(2, 0, `global ${globals.filter((g) => g !== "0").join(" ")}`);
  out.push("", "control");
  if (options.length) out.push(`  options ${options.join(" ")}`);
  if (opts.threads && opts.threads > 1) out.push(`  options nthreads=${Math.round(opts.threads)}`);
  out.push(...analyses);
  if (!analyses.length) warnings.push("No analysis could be carried over to VACASK.");
  out.push("endc", "");
  return { engine: "vacask", netlist: out.join("\n"), warnings };
}

// ---------- running an external engine ----------

/** Finds a program on PATH (or at an explicit path). Node only. */
export async function whichProgram(names: string[], envOverride?: string): Promise<string | null> {
  const { fs, path } = await nodeModules();
  const proc = nodeProcess();
  const override = envOverride ? proc.env[envOverride] : undefined;
  if (override) return fs.existsSync(override) ? override : null;
  const exts = proc.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of (proc.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      for (const ext of exts) {
        const full = path.join(dir, n + ext);
        try {
          if (fs.statSync(full).isFile()) return full;
        } catch {
          // not here
        }
      }
    }
  }
  return null;
}

interface ExternalResultCtx {
  read(name: string): string | null;
  readBytes(name: string): Uint8Array | null;
  listFiles(): string[];
  parseRaw(buf: Uint8Array): Plot[];
  files: Record<string, string>;
}

async function spawnAsync(
  cp: NodeDeps["cp"],
  command: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
): Promise<SpawnResult> {
  if (opts.signal?.aborted) return { status: null, stdout: "", stderr: "", cancelled: true };
  return await new Promise<SpawnResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let done = false;
    let cancelled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const proc = nodeProcess();
    const useGroup = proc.platform !== "win32";
    const child = cp.spawn(command, args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...(useGroup ? { detached: true } : {}) });
    const killTree = (sig: string) => {
      if (useGroup && child.pid && proc.kill) {
        try {
          proc.kill(-child.pid, sig);
          return;
        } catch {}
      }
      try {
        child.kill(sig);
      } catch {}
    };
    const stopChild = () => {
      killTree("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTree("SIGKILL");
        }, 2000);
      }
    };
    const onAbort = () => {
      cancelled = true;
      stopChild();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, opts.timeoutMs);
    const finish = (res: SpawnResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(res);
    };
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on("data", (d) => { stdout += typeof d === "string" ? d : new TextDecoder().decode(d); });
    child.stderr?.on("data", (d) => { stderr += typeof d === "string" ? d : new TextDecoder().decode(d); });
    child.on("error", (error) => finish({ status: null, stdout, stderr, error, cancelled, timedOut }));
    child.on("close", (status) => finish({ status, stdout, stderr, cancelled, timedOut }));
  });
}

async function runExternal(
  engine: SimulatorEngine,
  command: string,
  args: (dir: string) => string[],
  adapted: AdaptedNetlist,
  pdk: Pdk,
  opts: SimRunOptions,
  rawName: string | null,
  /** Further results written as other files (Xyce's HB/noise/Touchstone or VACASK's per-analysis raw files). */
  extra?: (ctx: ExternalResultCtx) => Plot[],
): Promise<SimRunResult> {
  const { cp, fs, os, path } = await nodeModules();
  const { modelsDir } = await pdkNodeModule();
  const { parseRaw } = await rawModule();
  let netlist = adapted.netlist;
  const warnings = [...adapted.warnings];
  if (opts.signal?.aborted) {
    return { ok: false, engine, message: "Stopped.", log: "", netlist, warnings, cancelled: true };
  }
  let modelsDiagnostic: string | null = null;
  if (netlist.includes("{models}")) {
    try {
      const mdir = modelsDir(pdk);
      if (!mdir || mdir.startsWith("undefined")) {
        throw new Error(`PDK "${pdk.id}" has no installed dataDir`);
      }
      netlist = netlist.replaceAll("{models}", mdir);
      if (!fs.existsSync(mdir)) {
        modelsDiagnostic = `PDK models directory "${mdir}" was not found; run \`npm run setup\` if model files fail to load.`;
      }
    } catch (e) {
      modelsDiagnostic = `Could not resolve PDK models directory for "${pdk.id}" (${(e as Error).message}); leaving "{models}" unresolved.`;
      warnings.push(modelsDiagnostic);
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `latchworks-${engine}-`));
  try {
    fs.writeFileSync(path.join(dir, "circuit.cir"), netlist);
    const started = performance.now();
    const proc = await spawnAsync(cp, command, args(dir), { cwd: dir, timeoutMs: (opts.timeout ?? 3600) * 1000, signal: opts.signal });
    const seconds = (performance.now() - started) / 1000;
    const log = (proc.stdout ?? "") + (proc.stderr ?? "");
    if (proc.cancelled) return { ok: false, engine, message: "Stopped.", log, netlist, warnings, cancelled: true };
    if (proc.timedOut) return { ok: false, engine, message: `${engine} took too long and was stopped.`, log, netlist, warnings };
    if (proc.error) return { ok: false, engine, message: `Could not start ${engine}: ${proc.error.message}`, log, netlist, warnings };
    const raw = rawName ? path.join(dir, rawName) : null;
    const files: Record<string, string> = {};
    let more: Plot[] = [];
    if (proc.status === 0 && extra) {
      try {
        const ctx: ExternalResultCtx = {
          read: (name) => {
            const file = path.join(dir, name);
            if (!fs.existsSync(file)) return null;
            const text = new TextDecoder().decode(fs.readFileSync(file));
            files[name] = text;
            return text;
          },
          readBytes: (name) => {
            const file = path.join(dir, name);
            return fs.existsSync(file) ? fs.readFileSync(file) : null;
          },
          listFiles: () => fs.readdirSync(dir),
          parseRaw,
          files,
        };
        more = extra(ctx);
      } catch (e) {
        return { ok: false, engine, message: `${engine} wrote a result file Latchworks could not read: ${(e as Error).message}`, log, netlist, warnings };
      }
    }
    const hasRaw = !!(raw && fs.existsSync(raw));
    if (proc.status !== 0 || (!hasRaw && !more.length)) {
      const extraHint = modelsDiagnostic ? ` ${modelsDiagnostic}` : "";
      return { ok: false, engine, message: `${engine} failed (exit code ${proc.status})${extraHint}`, log, netlist, warnings };
    }
    let plots: Plot[] = [];
    try {
      if (raw && fs.existsSync(raw)) plots = parseRaw(fs.readFileSync(raw));
      plots.push(...more);
    } catch (e) {
      return { ok: false, engine, message: `${engine} wrote a result file Latchworks could not read: ${(e as Error).message}`, log, netlist, warnings };
    }
    return {
      ok: true,
      engine,
      plots,
      log,
      seconds,
      netlist,
      warnings,
      ...(Object.keys(files).length ? { files } : {}),
    };
  } finally {
    if (!opts.keepDir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

const xyceAdapter: SimulatorAdapter = {
  id: "xyce",
  label: SIMULATOR_META.xyce.label,
  description: SIMULATOR_META.xyce.description,
  // Xyce has no .pz, no trnoise sources and no HB noise; it runs driven (and oscillator) .HB.
  capabilities: SIMULATOR_META.xyce.capabilities,
  adaptNetlist: adaptForXyce,
  async detect() {
    const command = await findXyce();
    if (!command) return { available: false, install: XYCE_INSTALL };
    const { cp } = await nodeModules();
    const v = cp.spawnSync(command, ["-v"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
    return { available: true, command, version: (v.stdout || v.stderr || "").trim().split("\n")[0] || undefined };
  },
  async run(netlist, pdk, opts = {}) {
    const adapted = adaptForXyce(netlist, opts);
    const found = await this.detect();
    if (!found.available || !found.command) return { ok: false, engine: "xyce", message: "Xyce is not installed.", install: found.install, log: "", netlist: adapted.netlist, warnings: adapted.warnings };
    const threads = Math.max(1, Math.round(opts.threads ?? 1));
    const mpirun = threads > 1 ? await whichProgram(["mpirun", "mpiexec"]) : null;
    if (threads > 1 && !mpirun) adapted.warnings.push("Multi-core Xyce needs MPI (mpirun); running on one core.");
    const command = mpirun ?? found.command;
    const hb = /^\.hb\s/im.test(adapted.netlist);
    const hasNoise = /^\.noise\s/im.test(adapted.netlist);
    const hasSp = /^\.lin\b/im.test(adapted.netlist);
    // Xyce stops with "-r and -a outputs are not supported for ... .HB, .LIN" (OutputMgr::prepareOutput),
    // so those runs go without -r: .HB writes its .prn tables, and .LIN its Touchstone file plus the
    // AC sweep its `.print ac format=raw` line puts in circuit.cir.raw.
    const xyceArgs = xyceCommandArgs(adapted.netlist);
    const args = (_dir: string) => (mpirun ? ["-np", String(threads), found.command!, ...xyceArgs] : xyceArgs);
    return runExternal("xyce", command, args, adapted, pdk, opts, xyceRawName(adapted.netlist), (ctx) => {
      const extra: Plot[] = [];
      if (hb) {
        const fd = ctx.read(XYCE_HB_FD_FILE);
        if (fd === null) throw new Error(`Xyce wrote no ${XYCE_HB_FD_FILE}. Check that this Xyce build has harmonic balance (Xyce 7.6 or later), or turn harmonic balance off.`);
        extra.push(parseXyceHbFd(fd));
        const td = ctx.read(XYCE_HB_TD_FILE);
        if (td !== null) extra.push(parseXyceHbTd(td));
      }
      if (hasNoise) {
        const noise = ctx.read(XYCE_NOISE_FILE);
        if (noise !== null) extra.push(parseXyceNoisePrn(noise));
      }
      if (hasSp) {
        const spFiles = ctx.listFiles().filter((f) => /^circuit\.cir\.s\d+p$/i.test(f)).sort();
        for (const f of spFiles) {
          const tsText = ctx.read(f);
          if (tsText !== null) extra.push(touchstoneToSpPlot(tsText, portsFromFileName(f) ?? undefined));
        }
      }
      return extra;
    });
  },
};

const vacaskAdapter: SimulatorAdapter = {
  id: "vacask",
  label: SIMULATOR_META.vacask.label,
  description: SIMULATOR_META.vacask.description,
  capabilities: SIMULATOR_META.vacask.capabilities,
  adaptNetlist: adaptForVacask,
  async detect() {
    const command = await whichProgram(["vacask"], "LATCHWORKS_VACASK");
    if (!command) return { available: false, install: VACASK_INSTALL };
    const { cp } = await nodeModules();
    const v = cp.spawnSync(command, ["--version"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
    return { available: true, command, version: (v.stdout || v.stderr || "").trim().split("\n")[0] || undefined };
  },
  async run(netlist, pdk, opts = {}) {
    const adapted = adaptForVacask(netlist, opts);
    const found = await this.detect();
    if (!found.available || !found.command) return { ok: false, engine: "vacask", message: "VACASK is not installed.", install: found.install, log: "", netlist: adapted.netlist, warnings: adapted.warnings };
    // VACASK writes one raw file per analysis, named after it; read and concatenate all generated .raw files.
    const declared = [...adapted.netlist.matchAll(/^\s*analysis\s+(\S+)/gm)].map((m) => `${m[1]}.raw`);
    return runExternal("vacask", found.command, () => ["circuit.cir"], adapted, pdk, opts, null, (ctx) => {
      const onDisk = ctx.listFiles().filter((f) => f.toLowerCase().endsWith(".raw")).sort();
      const ordered = [...new Set([...declared.filter((f) => onDisk.includes(f)), ...onDisk])];
      const plots: Plot[] = [];
      for (const file of ordered) {
        const bytes = ctx.readBytes(file);
        if (bytes && bytes.length > 0) plots.push(...ctx.parseRaw(bytes));
      }
      return plots;
    });
  },
};

export const SIMULATORS: Record<SimulatorEngine, SimulatorAdapter> = { ngspice: ngspiceAdapter, xyce: xyceAdapter, vacask: vacaskAdapter };

/** What each engine can do, without loading anything (for the settings checks in the UI). */
export const ENGINE_CAPABILITIES: Record<SimulatorEngine, SimulatorCapabilities> = { ngspice: NGSPICE_CAPS, xyce: xyceAdapter.capabilities, vacask: vacaskAdapter.capabilities };

export function simulatorAdapter(id: string): SimulatorAdapter {
  const a = SIMULATORS[id as SimulatorEngine];
  if (!a) throw new Error(`Unknown simulator "${id}". Choose one of: ${SIMULATOR_ENGINES.join(", ")}.`);
  return a;
}

export interface SimulatorInfo {
  id: SimulatorEngine;
  label: string;
  description: string;
  capabilities: SimulatorCapabilities;
  available: boolean;
  command?: string;
  version?: string;
  install?: string;
}

/** Every engine with what it can do and whether it is installed here. */
export async function listSimulators(): Promise<SimulatorInfo[]> {
  return Promise.all(
    SIMULATOR_ENGINES.map(async (id) => {
      const a = SIMULATORS[id];
      let d: DetectResult;
      try {
        d = await a.detect();
      } catch (e) {
        d = { available: false, install: (e as Error).message };
      }
      return { id, label: a.label, description: a.description, capabilities: a.capabilities, ...d };
    }),
  );
}

/** Adapts and runs a netlist on the chosen engine. */
export function runOnEngine(engine: SimulatorEngine, netlist: string, pdk: Pdk, opts: SimRunOptions = {}): Promise<SimRunResult> {
  return simulatorAdapter(engine).run(netlist, pdk, opts);
}

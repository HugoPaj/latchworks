// Circuit (PDK-agnostic) + PDK package -> ngspice netlist and init file.
// Pure: runs in the UI and in Node.

import { parseIteratedName } from "./bus.ts";
import { withheldValueWarning } from "./device-offer.ts";
import { evalExpr, fmt } from "./expr.ts";
import { opPlan } from "./oppoint.ts";
import { defaultMonteCarloMode, findDevice, modelSetLines, monteCarloMode, statKeepsCorner, statLines, MONTE_CARLO_MODE_LABELS, type MonteCarloMode, type Pdk, type PdkDevice } from "./pdk.ts";
import { applyLdeToLine, lengthSuffix } from "./pex-lde.ts";
import { inductorModel } from "./layout-inductor.ts";
import { buildHarmonicBalanceDirective } from "./simulators.ts";
import { compileVerilogSubckt, parseVerilog } from "./verilog.ts";

/** A number, or a value derived from one of the PDK's supplies. */
export type Value = number | { supply: string; scale?: number };

export interface DeviceInstance {
  id: string;
  /** "nmos" / "pmos" (the PDK's default device of that kind) or a device id. */
  device: string;
  conn: Record<string, string>;
  params?: Record<string, number>;
  /**
   * Layout-dependent effects measured by extraction (`sa`, `sb`, `sd` in µm; `sca`, `scb`,
   * `scc` dimensionless), written over the template's own `sa=…` tokens.
   */
  lde?: Record<string, number>;
}

export interface SourceInstance {
  id: string;
  /** A current source drives its current from p, through itself, to n. */
  source: "voltage" | "current";
  conn: { p: string; n: string };
  dc?: Value;
  pulse?: { v1: Value; v2: Value; delay: number; rise: number; fall: number; width: number; period: number };
  /** offset + amplitude * sin(2 pi freq (t - delay) + phase) * exp(-(t - delay) * damping); phase in degrees. */
  sine?: { offset: Value; amplitude: number; freq: number; delay?: number; damping?: number; phase?: number };
  /** Piecewise linear: [time, value] points in rising time order. */
  pwl?: [number, number][];
  /** Rises from 0 V to `dc` over this many seconds in a transient (a supply's power-up); other analyses see `dc`. */
  ramp?: number;
  /** Small-signal stimulus for AC analysis: magnitude and phase in degrees. */
  ac?: { mag: number; phase?: number };
  /**
   * Transient noise on a DC source (engines with `transientNoise`): white noise of `rms`
   * (V or A) drawn every `step` seconds, plus 1/f noise of exponent `alpha` and amplitude `amp`.
   */
  trnoise?: { rms: number; step: number; alpha?: number; amp?: number };
}

/** An ideal resistor (ohm), capacitor (farad) or inductor (henry). */
export interface PassiveInstance {
  id: string;
  passive: "r" | "c" | "l";
  conn: { p: string; n: string };
  value: number;
}

/** Mutual inductance (K-element) coupling two inductors `l1` and `l2` with coefficient `k` (-1 <= k <= 1). */
export interface InductorCoupling {
  id: string;
  /** Instance id (or SPICE name) of the first coupled inductor. */
  l1: string;
  /** Instance id (or SPICE name) of the second coupled inductor. */
  l2: string;
  /** Coupling coefficient k (-1 <= k <= 1). */
  k: number;
}

export interface BlockInstance {
  id: string;
  /** Name of a subcircuit in Circuit.subcircuits or Circuit.rawSubckts. */
  block: string;
  /** Nets, in the order of the subcircuit's ports. */
  nets: string[];
  /** Optional parameter overrides emitted on the X... call (for parameterized subcircuits). */
  params?: Record<string, number | string>;
  /**
   * A Touchstone S-parameter block (the file name): its subcircuit in `rawSubckts` is a model
   * synthesized from measured or EM-extracted data, not a layout.
   */
  touchstone?: string;
}

/** Linear controlled source: E (vcvs), G (vccs), H (ccvs), F (cccs). */
export interface ControlledInstance {
  id: string;
  controlled: "vcvs" | "vccs" | "ccvs" | "cccs";
  conn: { p: string; n: string; cp: string; cn: string };
  gain: number;
}

/** Arbitrary behavioral source (B-source): voltage or current expression. */
export interface BehavioralInstance {
  id: string;
  behavioral: "voltage" | "current";
  conn: { p: string; n: string };
  expr: string;
}

/** Ideal voltage-controlled switch (S-element). */
export interface SwitchInstance {
  id: string;
  switch: true;
  conn: { p: string; n: string; cp: string; cn: string };
  vt: number;
  vh: number;
  ron: number;
  roff: number;
}

/** Loop stability probe (0 V short in normal analyses; Tian injection point in .stb). */
export interface ProbeInstance {
  id: string;
  probe: true;
  conn: { p: string; n: string };
}

/** RF port with characteristic impedance Z0 and port number for S-parameter (.sp) analysis. */
export interface PortInstance {
  id: string;
  port: number;
  z0: number;
  conn: { p: string; n: string };
  dc?: Value;
  ac?: { mag: number; phase?: number };
  sine?: SourceInstance["sine"];
  pulse?: SourceInstance["pulse"];
  pwl?: SourceInstance["pwl"];
  /**
   * A second tone in series with the port's own source (two-tone IMD3 / IP3 tests): an
   * open-circuit peak `amplitude` (V) at `freq`, phase in degrees, behind the same Z0.
   */
  tone2?: { amplitude: number; freq: number; phase?: number };
  /**
   * A complex port impedance z0 + j·x0 at `xFreq` (Hz): a series inductor (x0 > 0) or
   * capacitor (x0 < 0) between the port's source and its plus net.
   */
  x0?: number;
  xFreq?: number;
}

/** Ideal single-pole op-amp behavioral macro. */
export interface OpampInstance {
  id: string;
  opamp: true;
  conn: { inp: string; inn: string; out: string };
  /** Open-loop DC gain (V/V, e.g. 1e5 = 100 dB). */
  gain: number;
  /** Gain-bandwidth product in Hz (e.g. 100e6). */
  gbw: number;
  /** Output supply clamping (optional; unconstrained when omitted). */
  vhigh?: Value;
  vlow?: Value;
}

/** Ideal lossless transmission line (T-element). */
export interface TlineInstance {
  id: string;
  tline: true;
  conn: { p1: string; n1: string; p2: string; n2: string };
  z0: number;
  td: number;
}

/** Ideal broadband single-ended-to-differential balun / transformer. */
export interface BalunInstance {
  id: string;
  balun: true;
  conn: { p: string; n: string; dp: string; dn: string };
  /** Voltage turns ratio (V_diff / V_se). */
  ratio: number;
}

/** Digital Verilog behavioral block for mixed-signal co-simulation. */
export interface VerilogInstance {
  id: string;
  verilog: string;
  conn: Record<string, string>;
  vdd?: Value;
}

export type Instance =
  | DeviceInstance
  | SourceInstance
  | PassiveInstance
  | BlockInstance
  | ControlledInstance
  | BehavioralInstance
  | SwitchInstance
  | ProbeInstance
  | PortInstance
  | OpampInstance
  | TlineInstance
  | BalunInstance
  | VerilogInstance;

export interface Subcircuit {
  name: string;
  ports: string[];
  /** Default subcircuit parameters emitted as `params: k=v ...` on the `.subckt` header. */
  params?: Record<string, number | string>;
  /** No sources are drawn inside a block; the phase-noise transient adds its noise sources there (core/device-noise.ts). */
  instances: Exclude<Instance, PortInstance>[];
  /** Mutual inductance couplings (K-elements) between inductors inside this subcircuit. */
  couplings?: InductorCoupling[];
  /** Parts of the block's own cell marked off-chip (`Circuit.offChip`): its testbench, not the chip. */
  offChip?: string[];
  /** Its inner nodes are not saved, only its ports: a post-layout extraction's wiring nodes, hundreds of them. */
  hideInner?: boolean;
}

/** A frequency sweep: `points` per decade or octave, or in total for "lin". */
export interface FrequencySweep {
  scale: "dec" | "oct" | "lin";
  points: number;
  start: number;
  stop: number;
}

/** One swept quantity of a DC sweep: the id of a source instance, or "temp" for temperature. */
export interface DcSweep {
  source: string;
  start: number;
  stop: number;
  step: number;
}

export type Analysis =
  | { type: "tran"; step: number; stop: number; maxStep?: number; uic?: boolean }
  | { type: "op" }
  | ({ type: "dc"; second?: DcSweep } & DcSweep)
  | ({ type: "ac" } & FrequencySweep)
  | ({ type: "noise"; output: string; reference?: string; input: string } & FrequencySweep)
  | ({ type: "sp"; doNoise?: boolean } & FrequencySweep)
  | ({ type: "stb"; probe: string } & FrequencySweep)
  /** Harmonic balance (engines with that capability, see core/simulators.ts): one tone, or two for a mixer. */
  | {
      type: "hb";
      tones: number[];
      harmonics: number;
      startupPeriods?: number;
      /** Autonomous (oscillator) harmonic balance; `node` is where the phase is pinned (Xyce's REFNODE, required). */
      oscillator?: { node?: string };
    }
  /**
   * Poles and zeros of the transfer from `input` to `output` (nets, against ground or the
   * reference nets): a voltage gain ("vol") or a transimpedance ("cur"). Engines with `poleZero`.
   */
  | { type: "pz"; input: string; inputRef?: string; output: string; outputRef?: string; transfer: "vol" | "cur"; find?: "pz" | "pol" | "zer" };

/** Simulator settings; anything left out keeps the simulator's (or the PDK's) default. */
export interface SimOptions {
  reltol?: number;
  abstol?: number;
  vntol?: number;
  gmin?: number;
  method?: "trap" | "gear";
  /** DC operating-point Newton iteration limit (ngspice default 100). */
  itl1?: number;
  /** DC transfer-curve iteration limit per point (default 50). */
  itl2?: number;
  /** Transient iteration limit per time point (default 10). */
  itl4?: number;
  /** Capacitance from every node to ground (F), to tame floating or very fast nodes. */
  cshunt?: number;
  /** Conductance from every node to ground (S), for floating nodes and singular matrices. */
  gshunt?: number;
  /** Resistance from every node to ground (Ω): the same as gshunt = 1 / rshunt. */
  rshunt?: number;
  /** Gmin stepping steps for the operating point (0 skips gmin stepping). */
  gminsteps?: number;
  /** Source stepping steps for the operating point (0 skips source stepping). */
  srcsteps?: number;
  /** Skip the plain Newton iteration and go straight to gmin stepping. */
  noopiter?: boolean;
  /** Transient truncation-error tolerance factor (default 7). */
  trtol?: number;
}

/** The convergence options and the order they are written in. */
export const CONVERGENCE_OPTIONS = ["itl1", "itl2", "itl4", "gminsteps", "srcsteps", "noopiter", "gshunt", "rshunt", "cshunt", "trtol"] as const;

/** One `.options` entry: `name=value`, a bare flag for true, nothing for false. */
function optionText(k: string, v: string | number | boolean): string | null {
  if (typeof v === "boolean") return v ? k : null;
  if (typeof v === "number") return `${k}=${/^(itl\d|gminsteps|srcsteps)$/.test(k) ? String(Math.round(v)) : fmt(v)}`;
  return `${k}=${v}`;
}

export interface Circuit {
  format: string;
  name: string;
  /** Name of the net that is ground; netlisted as node 0. */
  ground: string;
  /** Nets shared by every level of hierarchy (supplies). */
  globals?: string[];
  /** Design variables emitted as `.param k=v` so expressions and external subcircuits can reference them. */
  params?: Record<string, number | string>;
  subcircuits?: Subcircuit[];
  /** Raw external `.subckt ... .ends` definitions (e.g. stdcells, third-party models, PEX extracted views). */
  rawSubckts?: string[];
  instances: Instance[];
  analyses: Analysis[];
  /** The cell's ports (its pins), when it declares them: a part on ports and supplies only is a load, not a chip part. */
  ports?: string[];
  /** Ids of parts marked off-chip: testbench only, so the layout, LVS and tapeout do not ask for them. */
  offChip?: string[];
  options?: SimOptions;
  /** Initial conditions (.ic v(net)=value) for transient / DC convergence. */
  ic?: { net: string; value: number }[];
  /** Node bias hints (.nodeset v(net)=value) for DC operating point convergence. */
  nodeset?: { net: string; value: number }[];
  /** Mutual inductance couplings (K-elements) between top-level inductors. */
  couplings?: InductorCoupling[];
  /** Extra hierarchical net voltages (e.g. "x1.mid") to save even in fast "nets" save mode. */
  probeNets?: string[];
}

export interface NetlistOptions {
  corner?: string;
  temperature?: number;
  /** Absolute folder of the installed model files. Left as "{models}" when omitted. */
  modelsDir?: string;
  /**
   * What the simulator writes to the result file. "nets" keeps the voltage of every net
   * of the top level and the current of every source; "all" also keeps every node inside
   * every device model and block. Default: "nets" for transient and operating-point runs
   * (several times less data on PDKs whose device models have internal nodes), "all" otherwise.
   */
  save?: "nets" | "all";
  /**
   * Keep what is needed to show every device's operating point (see oppoint.ts). On by
   * default when the run includes an operating-point analysis.
   */
  devicePoints?: boolean;
  /** Also save top-level device pin currents (via .probe I(X...) and passive @r[i]). */
  pinCurrents?: boolean;
  /**
   * Statistical models with this random seed, for one run of a Monte Carlo analysis. `mode`
   * picks what varies (default: the package's `defaultMode`, else "both", process and mismatch).
   */
  monteCarlo?: { seed: number; mode?: MonteCarloMode };
}

export function resolveValue(v: Value, pdk: Pdk): number {
  if (typeof v === "number") return v;
  const key = v.supply === "default" ? pdk.defaultSupply : v.supply;
  const supply = pdk.supplies[key];
  if (!supply) throw new Error(`PDK "${pdk.id}" has no supply "${v.supply}"`);
  return supply.nominal * (v.scale ?? 1);
}

/** The device's line, after a comment for each value the package withholds (it simulates; it cannot be laid out). */
/**
 * Raw subcircuit texts with every `.subckt … .ends` block that an earlier text already defines
 * word for word left out: two blocks' extracted views that place the same package inductor each
 * carry its model (core/pex.ts), and SPICE takes one definition of a name.
 */
function withoutRepeatedSubckts(raws: string[]): string[] {
  const seen = new Set<string>();
  return raws.map((raw) => {
    const lines = raw.split("\n");
    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (!/^\s*\.subckt\s/i.test(lines[i])) {
        out.push(lines[i]);
        continue;
      }
      const end = lines.findIndex((l, j) => j > i && /^\s*\.(ends|subckt)\b/i.test(l));
      // A block that holds another (nested) is kept as it is, to its own `.ends`.
      if (end < 0 || !/^\s*\.ends\b/i.test(lines[end])) {
        let depth = 0, j = i;
        for (; j < lines.length; j++) {
          if (/^\s*\.subckt\s/i.test(lines[j])) depth++;
          else if (/^\s*\.ends\b/i.test(lines[j]) && --depth === 0) break;
        }
        out.push(...lines.slice(i, j + 1));
        i = j;
        continue;
      }
      const block = lines.slice(i, end + 1).map((l) => l.trim()).join("\n");
      if (!seen.has(block)) out.push(...lines.slice(i, end + 1));
      seen.add(block);
      i = end;
    }
    return out.join("\n");
  });
}

function deviceLines(inst: DeviceInstance, pdk: Pdk, net: (n: string) => string, extraSubckts?: string[]): string[] {
  const dev = findDevice(pdk, inst.device);
  const params: Record<string, number> = {};
  const warnings: string[] = [];
  for (const [name, def] of Object.entries(dev.params)) {
    const v = inst.params?.[name] ?? def.default;
    // A value the package withholds simulates (the models have it); the netlist says why it cannot be laid out.
    const withheld = withheldValueWarning(pdk, dev.id, name, v);
    if (withheld) {
      warnings.push(`* Warning: ${inst.id}: ${withheld}`);
      params[name] = v;
      continue;
    }
    if (def.min !== undefined && v < def.min) {
      throw new Error(`${inst.id}: ${def.label} ${v} ${def.unit} is below the minimum ${def.min} ${def.unit} for ${dev.label}`);
    }
    if (def.max !== undefined && v > def.max) {
      throw new Error(`${inst.id}: ${def.label} ${v} ${def.unit} is above the maximum ${def.max} ${def.unit} for ${dev.label}`);
    }
    if (def.choices && !def.choices.includes(v)) {
      throw new Error(`${inst.id}: ${def.label} ${v} ${def.unit} is not available for ${dev.label}; choose one of ${def.choices.join(", ")} ${def.unit}`.trimEnd());
    }
    params[name] = v;
  }
  for (const pin of dev.pins) {
    if (!inst.conn[pin.name]) throw new Error(`${inst.id}: pin "${pin.name}" of ${dev.label} is not connected`);
  }
  // A device whose models ignore `m` is written as m parallel copies of one (multiplierCopies).
  const copies = dev.multiplierCopies && params.m > 1 ? Math.round(params.m) : 1;
  const values = copies > 1 ? { ...params, m: 1 } : params;
  // "{spiral}": the model of an inductor drawn as the package's coil (core/layout-inductor.ts), one subcircuit per size.
  let spiral: string | undefined;
  if (dev.spice.includes("{spiral}")) {
    const model = inductorModel(pdk, dev, values);
    spiral = model.name;
    if (extraSubckts && !extraSubckts.some((l) => l.startsWith(`.subckt ${model.name} `) || l.includes(`\n.subckt ${model.name} `))) extraSubckts.push(model.lines.join("\n"));
  }
  const lineOf = (name: string) =>
    dev.spice.replace(/\{([^}]+)\}/g, (_, body: string) => {
      if (body === "name") return name;
      if (body === "spiral" && spiral) return spiral;
      if (body.startsWith("pin.")) return net(inst.conn[body.slice(4)]);
      // "{w|p2}": the value with two decimals and the point written "p" (0.35 -> 0p35), for a model named by its size.
      const named = /^(.+)\|p(\d)$/.exec(body);
      if (named) return evalExpr(named[1], values).toFixed(Number(named[2])).replace(".", "p");
      return fmt(evalExpr(body, values));
    });
  const withLde = (line: string) => (inst.lde && Object.keys(inst.lde).length ? applyLdeToLine(line, inst.lde, lengthSuffix(dev)) : line);
  const lines = [withLde(lineOf(inst.id))];
  for (let k = 2; k <= copies; k++) lines.push(withLde(lineOf(`${inst.id}__${k}`)));
  return [...warnings, ...lines];
}

function sourceLine(inst: SourceInstance, pdk: Pdk, net: (n: string) => string): string {
  const head = `${inst.source === "current" ? "I" : "V"}${inst.id} ${net(inst.conn.p)} ${net(inst.conn.n)}`;
  const ac = inst.ac && inst.ac.mag !== 0 ? ` ac ${fmt(inst.ac.mag)} ${fmt(inst.ac.phase ?? 0)}` : "";
  if (inst.trnoise && inst.ramp && inst.ramp > 0) throw new Error(`${inst.id}: transient noise cannot ride on a supply that ramps up. Turn off Supply ramp, or put the noise on a separate DC source in series.`);
  if (inst.trnoise && (inst.pulse || inst.sine || inst.pwl)) throw new Error(`${inst.id}: transient noise goes on a DC source only. Put it on a separate DC source in series, or choose another source.`);
  if (inst.pulse) {
    const p = inst.pulse;
    const v = [resolveValue(p.v1, pdk), resolveValue(p.v2, pdk), p.delay, p.rise, p.fall, p.width, p.period];
    return `${head}${ac} pulse(${v.map(fmt).join(" ")})`;
  }
  if (inst.sine) {
    const s = inst.sine;
    if (!(s.freq > 0)) throw new Error(`${inst.id}: the sine frequency must be above zero`);
    const v = [resolveValue(s.offset, pdk), s.amplitude, s.freq, s.delay ?? 0, s.damping ?? 0, s.phase ?? 0];
    return `${head}${ac} sin(${v.map(fmt).join(" ")})`;
  }
  if (inst.pwl) {
    if (inst.pwl.length === 0) throw new Error(`${inst.id}: the piecewise-linear source has no points`);
    for (let i = 1; i < inst.pwl.length; i++) {
      if (!(inst.pwl[i][0] > inst.pwl[i - 1][0])) throw new Error(`${inst.id}: point ${i + 1} of the piecewise-linear source must be later than point ${i}`);
    }
    return `${head}${ac} pwl(${inst.pwl.map(([t, v]) => `${fmt(t)} ${fmt(v)}`).join(" ")})`;
  }
  if (inst.ramp && inst.ramp > 0 && resolveValue(inst.dc ?? 0, pdk) !== 0) {
    const v = fmt(resolveValue(inst.dc ?? 0, pdk));
    // The DC value is what the operating point and DC sweeps see; the transient starts from 0 V.
    return `${head} dc ${v}${ac} pwl(0 0 ${fmt(inst.ramp)} ${v})`;
  }
  const tn = inst.trnoise;
  if (tn) {
    if (!(tn.rms >= 0) || !(tn.step > 0)) throw new Error(`${inst.id}: transient noise needs an amplitude of zero or more and a time step above zero`);
    return `${head} dc ${fmt(resolveValue(inst.dc ?? 0, pdk))}${ac} trnoise(${[tn.rms, tn.step, tn.alpha ?? 0, tn.amp ?? 0].map(fmt).join(" ")})`;
  }
  return `${head} dc ${fmt(resolveValue(inst.dc ?? 0, pdk))}${ac}`;
}

function passiveLine(inst: PassiveInstance, net: (n: string) => string): string {
  const what = inst.passive === "r" ? "resistance" : inst.passive === "c" ? "capacitance" : "inductance";
  if (!(inst.value > 0) || !Number.isFinite(inst.value)) throw new Error(`${inst.id}: the ${what} must be above zero`);
  return `${inst.passive.toUpperCase()}${inst.id} ${net(inst.conn.p)} ${net(inst.conn.n)} ${fmt(inst.value)}`;
}

function couplingLine(inst: InductorCoupling, scopeInstances: Instance[]): string {
  if (!Number.isFinite(inst.k) || Math.abs(inst.k) > 1) {
    throw new Error(`${inst.id}: mutual coupling coefficient k (${inst.k}) must be between -1 and 1`);
  }
  const inductors = scopeInstances.filter((x): x is PassiveInstance => "passive" in x && x.passive === "l");
  const resolveInd = (ref: string): string => {
    const exact = inductors.find((l) => l.id === ref || l.id.toLowerCase() === ref.toLowerCase());
    if (exact) return `L${exact.id}`;
    if (/^l/i.test(ref)) {
      const stripped = inductors.find((l) => `l${l.id}`.toLowerCase() === ref.toLowerCase());
      if (stripped) return `L${stripped.id}`;
    }
    throw new Error(`${inst.id}: coupled inductor "${ref}" is not in this circuit scope`);
  };
  const l1 = resolveInd(inst.l1);
  const l2 = resolveInd(inst.l2);
  if (l1.toLowerCase() === l2.toLowerCase()) {
    throw new Error(`${inst.id}: cannot couple inductor ${inst.l1} to itself`);
  }
  return `K${inst.id} ${l1} ${l2} ${fmt(inst.k)}`;
}

function controlledLines(inst: ControlledInstance, net: (n: string) => string): string[] {
  if (!Number.isFinite(inst.gain)) throw new Error(`${inst.id}: the gain must be a finite number`);
  const p = net(inst.conn.p);
  const n = net(inst.conn.n);
  const cp = net(inst.conn.cp);
  const cn = net(inst.conn.cn);
  if (inst.controlled === "vcvs") return [`E${inst.id} ${p} ${n} ${cp} ${cn} ${fmt(inst.gain)}`];
  if (inst.controlled === "vccs") return [`G${inst.id} ${p} ${n} ${cp} ${cn} ${fmt(inst.gain)}`];
  // CCVS (H) and CCCS (F) sense current through a 0 V voltage source placed between cp and cn.
  const sense = `V${inst.id}_sense`;
  const letter = inst.controlled === "ccvs" ? "H" : "F";
  return [`${sense} ${cp} ${cn} dc 0`, `${letter}${inst.id} ${p} ${n} ${sense} ${fmt(inst.gain)}`];
}

function behavioralLine(inst: BehavioralInstance, net: (n: string) => string): string {
  const expr = inst.expr.trim();
  if (!expr) throw new Error(`${inst.id}: the behavioral source needs an expression`);
  const lhs = inst.behavioral === "current" ? "I" : "V";
  return `B${inst.id} ${net(inst.conn.p)} ${net(inst.conn.n)} ${lhs} = ${expr}`;
}

function switchLines(inst: SwitchInstance, net: (n: string) => string): string[] {
  if (!(inst.ron > 0) || !(inst.roff > 0)) throw new Error(`${inst.id}: switch resistances must be above zero`);
  const model = `sw_${inst.id.toLowerCase()}`;
  return [
    `.model ${model} sw vt=${fmt(inst.vt)} vh=${fmt(Math.abs(inst.vh))} ron=${fmt(inst.ron)} roff=${fmt(inst.roff)}`,
    `S${inst.id} ${net(inst.conn.p)} ${net(inst.conn.n)} ${net(inst.conn.cp)} ${net(inst.conn.cn)} ${model}`,
  ];
}

/**
 * An RF port: `V… p n dc … ac … portnum N z0 Z0 [sin|pulse|pwl]`, a source with internal
 * resistance Z0. A second tone is a plain sine source in series on the minus side, so both
 * tones sit behind the same Z0 in every analysis (.sp sees a 0 V short; .tran and Xyce's .hb
 * see the sum).
 */
function portLines(inst: PortInstance, pdk: Pdk, net: (n: string) => string): string[] {
  if (!(inst.port >= 1) || !Number.isInteger(inst.port)) throw new Error(`${inst.id}: port number must be a positive integer`);
  if (!(inst.z0 > 0)) throw new Error(`${inst.id}: port impedance Z0 must be above zero`);
  const t2 = inst.tone2;
  if (t2 && !(t2.freq > 0)) throw new Error(`${inst.id}: the second tone's frequency must be above zero`);
  if (t2 && !(t2.amplitude >= 0)) throw new Error(`${inst.id}: the second tone's power must be a number`);
  const inner = t2 ? `_rf2_${inst.id.toLowerCase()}` : net(inst.conn.n);
  const extra = t2 ? [`V${inst.id}_tone2 ${inner} ${net(inst.conn.n)} dc 0 sin(${[0, t2.amplitude, t2.freq, 0, 0, t2.phase ?? 0].map(fmt).join(" ")})`] : [];
  const x0 = inst.x0 ?? 0;
  if (x0 !== 0 && !(inst.xFreq !== undefined && inst.xFreq > 0)) throw new Error(`${inst.id}: a port with a reactance needs the frequency it applies at. Set the port's frequency.`);
  const pNode = x0 !== 0 ? `_rfx_${inst.id.toLowerCase()}` : net(inst.conn.p);
  if (x0 > 0) extra.push(`L${inst.id}_x ${pNode} ${net(inst.conn.p)} ${fmt(x0 / (2 * Math.PI * inst.xFreq!))}`);
  else if (x0 < 0) extra.push(`C${inst.id}_x ${pNode} ${net(inst.conn.p)} ${fmt(-1 / (2 * Math.PI * inst.xFreq! * x0))}`);
  const head = `V${inst.id} ${pNode} ${inner}`;
  const portPart = ` portnum ${inst.port} z0 ${fmt(inst.z0)}`;
  const ac = inst.ac && inst.ac.mag !== 0 ? ` ac ${fmt(inst.ac.mag)} ${fmt(inst.ac.phase ?? 0)}` : "";
  let line: string;
  if (inst.sine) {
    const s = inst.sine;
    if (!(s.freq > 0)) throw new Error(`${inst.id}: the sine frequency must be above zero`);
    const v = [resolveValue(s.offset, pdk), s.amplitude, s.freq, s.delay ?? 0, s.damping ?? 0, s.phase ?? 0];
    line = `${head} dc ${fmt(resolveValue(inst.dc ?? s.offset, pdk))}${ac}${portPart} sin(${v.map(fmt).join(" ")})`;
  } else if (inst.pulse) {
    const p = inst.pulse;
    const v = [resolveValue(p.v1, pdk), resolveValue(p.v2, pdk), p.delay, p.rise, p.fall, p.width, p.period];
    line = `${head} dc ${fmt(resolveValue(inst.dc ?? p.v1, pdk))}${ac}${portPart} pulse(${v.map(fmt).join(" ")})`;
  } else if (inst.pwl && inst.pwl.length) {
    line = `${head} dc ${fmt(resolveValue(inst.dc ?? inst.pwl[0][1], pdk))}${ac}${portPart} pwl(${inst.pwl.map(([t, v]) => `${fmt(t)} ${fmt(v)}`).join(" ")})`;
  } else {
    line = `${head} dc ${fmt(resolveValue(inst.dc ?? 0, pdk))}${ac}${portPart}`;
  }
  return [line, ...extra];
}

function opampLines(inst: OpampInstance, pdk: Pdk, net: (n: string) => string): string[] {
  if (!(inst.gain > 0) || !(inst.gbw > 0)) throw new Error(`${inst.id}: op-amp gain and GBW must be above zero`);
  // Single-pole macro: G_in (gm = 1 S) drives R_p = gain and C_p = 1 / (2*pi*gbw), buffered to output.
  // Pole freq = gbw / gain, DC gain = gain, UGF = gbw. Optional smooth rail clamp when vhigh/vlow given.
  const inp = net(inst.conn.inp);
  const inn = net(inst.conn.inn);
  const out = net(inst.conn.out);
  const mid = `_oa_${inst.id.toLowerCase()}`;
  const cp = 1 / (2 * Math.PI * inst.gbw);
  const lines = [
    `G${inst.id}_in 0 ${mid} ${inp} ${inn} 1`,
    `R${inst.id}_p ${mid} 0 ${fmt(inst.gain)}`,
    `C${inst.id}_p ${mid} 0 ${fmt(cp)}`,
  ];
  if (inst.vhigh !== undefined && inst.vlow !== undefined) {
    const vh = resolveValue(inst.vhigh, pdk);
    const vl = resolveValue(inst.vlow, pdk);
    const midV = (vh + vl) / 2;
    const span = Math.max(Math.abs(vh - vl) / 2, 1e-3);
    lines.push(`B${inst.id}_out ${out} 0 V = ${fmt(midV)} + ${fmt(span)} * tanh(v(${mid}) / ${fmt(span)})`);
  } else {
    lines.push(`E${inst.id}_out ${out} 0 ${mid} 0 1`);
  }
  return lines;
}

function tlineLine(inst: TlineInstance, net: (n: string) => string): string {
  if (!(inst.z0 > 0) || !(inst.td > 0)) throw new Error(`${inst.id}: transmission line Z0 and delay must be above zero`);
  return `T${inst.id} ${net(inst.conn.p1)} ${net(inst.conn.n1)} ${net(inst.conn.p2)} ${net(inst.conn.n2)} Z0=${fmt(inst.z0)} TD=${fmt(inst.td)}`;
}

function balunLines(inst: BalunInstance, net: (n: string) => string): string[] {
  if (!(inst.ratio > 0)) throw new Error(`${inst.id}: balun ratio must be above zero`);
  // Ideal broadband 1:ratio balun: V(dp) - V(dn) = ratio * (V(p) - V(n)), centered on midpoint,
  // and primary current matches reflected differential current for exact impedance transformation.
  const p = net(inst.conn.p);
  const n = net(inst.conn.n);
  const dp = net(inst.conn.dp);
  const dn = net(inst.conn.dn);
  const r2 = inst.ratio / 2;
  const s1 = `V${inst.id}_dp`;
  const s2 = `V${inst.id}_dn`;
  const m1 = `_bal_${inst.id.toLowerCase()}_p`;
  const m2 = `_bal_${inst.id.toLowerCase()}_n`;
  return [
    `E${inst.id}_p ${m1} 0 ${p} ${n} ${fmt(r2)}`,
    `E${inst.id}_n ${m2} 0 ${p} ${n} ${fmt(-r2)}`,
    `${s1} ${m1} ${dp} dc 0`,
    `${s2} ${m2} ${dn} dc 0`,
    `F${inst.id}_p ${p} ${n} ${s1} ${fmt(r2)}`,
    `F${inst.id}_n ${p} ${n} ${s2} ${fmt(-r2)}`,
  ];
}

function verilogLines(inst: VerilogInstance, pdk: Pdk, net: (n: string) => string, extraSubckts: string[]): string[] {
  const parsed = parseVerilog(inst.verilog);
  const subName = `vlog_${inst.id.toLowerCase()}_${parsed.name.toLowerCase()}`;
  const vdd = resolveValue(inst.vdd ?? { supply: "default" }, pdk);
  pushAll(extraSubckts, compileVerilogSubckt(parsed, subName, vdd));
  const nets = parsed.ports.map((p) => {
    const conn = inst.conn[p.name] ?? inst.conn[p.name.toLowerCase()];
    if (!conn) throw new Error(`${inst.id}: Verilog port "${p.name}" is not connected`);
    return net(conn);
  });
  return [`X${inst.id} ${nets.join(" ")} ${subName}`];
}

function instanceLines(inst: Instance, pdk: Pdk, net: (n: string) => string, extraSubckts: string[]): string[] {
  if ("source" in inst) return [sourceLine(inst, pdk, net)];
  if ("passive" in inst) return [passiveLine(inst, net)];
  if ("block" in inst) {
    const pStr = inst.params && Object.keys(inst.params).length
      ? " " + Object.entries(inst.params).map(([k, v]) => `${k}=${typeof v === "number" ? fmt(v) : v}`).join(" ")
      : "";
    return [`X${inst.id} ${inst.nets.map(net).join(" ")} ${inst.block}${pStr}`];
  }
  if ("controlled" in inst) return controlledLines(inst, net);
  if ("behavioral" in inst) return [behavioralLine(inst, net)];
  if ("switch" in inst) return switchLines(inst, net);
  if ("probe" in inst) return [`V${inst.id} ${net(inst.conn.p)} ${net(inst.conn.n)} dc 0`];
  if ("port" in inst) return portLines(inst, pdk, net);
  if ("opamp" in inst) return opampLines(inst, pdk, net);
  if ("tline" in inst) return [tlineLine(inst, net)];
  if ("balun" in inst) return balunLines(inst, net);
  if ("verilog" in inst) return verilogLines(inst, pdk, net, extraSubckts);
  return deviceLines(inst, pdk, net, extraSubckts);
}

/** `.save` lines for all schematic nets (top-level and inside subcircuit blocks) and source currents. */
function saveLines(circuit: Circuit, net: (n: string) => string, pdk?: Pdk, pinCurrents = false): string[] {
  const names = new Set<string>();
  const probes: string[] = [];
  const subs = new Map((circuit.subcircuits ?? []).map((s) => [s.name, s]));
  const globals = new Set(circuit.globals ?? []);
  const walkNets = (instances: Instance[], xpath: string, resolve: (n: string) => string, depth = 0) => {
    if (depth > 32) return;
    for (const inst of instances) {
      const nets = "block" in inst ? inst.nets : Object.values(inst.conn);
      for (const n of nets) {
        const r = resolve(n);
        if (r !== "0") names.add(`v(${r})`);
      }
      if ("block" in inst) {
        const sub = subs.get(inst.block);
        if (!sub || sub.hideInner) continue;
        const x = `${xpath ? xpath + "." : ""}x${inst.id}`.toLowerCase();
        const outer = inst.nets.map(resolve);
        walkNets(sub.instances, x, (n) => {
          if (n === circuit.ground || n === "0") return "0";
          const port = sub.ports.indexOf(n);
          if (port >= 0) return outer[port] ?? "0";
          return globals.has(n) ? net(n) : `${x}.${n.toLowerCase()}`;
        }, depth + 1);
      }
    }
  };
  walkNets(circuit.instances, "", net);
  for (const inst of circuit.instances) {
    if ("source" in inst && inst.source === "voltage") names.add(`i(V${inst.id})`);
    if ("probe" in inst || "port" in inst) names.add(`i(V${inst.id})`);
    if (pinCurrents) {
      if ("passive" in inst) names.add(`@${inst.passive}${inst.id.toLowerCase()}[i]`);
      if ("device" in inst && pdk) {
        const dev = findDevice(pdk, inst.device);
        const isSubckt = dev.spice.trim().toLowerCase().startsWith("x");
        if (isSubckt) {
          probes.push(`I(X${inst.id})`);
          for (let k = 1; k <= dev.pins.length; k++) names.add(`i(x${inst.id.toLowerCase()}:${k})`);
        }
      }
    }
  }
  for (const pn of circuit.probeNets ?? []) {
    const s = pn.trim().toLowerCase();
    if (!s || s === "0") continue;
    names.add(/^[vi]\(.+\)$/.test(s) ? s : `v(${s})`);
  }
  return [...chunked(".save", [...names]), ...chunked(".probe", probes, 8)];
}

const chunked = (head: string, all: string[], per = 12): string[] => {
  const lines: string[] = [];
  for (let i = 0; i < all.length; i += per) lines.push(`${head} ${all.slice(i, i + per).join(" ")}`);
  return lines;
};

/** Name of a source's element in the netlist, as analyses refer to it (an RF port is a `V` source). */
export function elementName(inst: SourceInstance | PortInstance): string {
  return `${"source" in inst && inst.source === "current" ? "I" : "V"}${inst.id}`;
}

/** The source an analysis names; `ports` also accepts an RF port (the AC and noise input). */
function findSource(circuit: Circuit, id: string, what: string, ports = false): SourceInstance | PortInstance {
  const inst = circuit.instances.find((i): i is SourceInstance | PortInstance => ("source" in i || (ports && "port" in i)) && i.id === id);
  if (!inst) {
    const port = !ports && circuit.instances.some((i) => "port" in i && i.id === id);
    if (port) throw new Error(`${what} cannot sweep the RF port "${id}". Sweep a voltage or current source instead.`);
    throw new Error(id ? `${what} uses source "${id}", which is not in the drawing.` : `${what} needs a source: pick one in the simulation settings.`);
  }
  return inst;
}

function sweepText(circuit: Circuit, s: DcSweep, what: string): string {
  if (!(s.step > 0)) throw new Error(`${what}: the step must be larger than zero.`);
  if (s.start === s.stop) throw new Error(`${what}: start and stop are the same value.`);
  // SPICE wants the step to carry the direction of the sweep.
  const step = s.stop < s.start ? -s.step : s.step;
  const name = s.source === "temp" ? "temp" : elementName(findSource(circuit, s.source, what));
  return `${name} ${fmt(s.start)} ${fmt(s.stop)} ${fmt(step)}`;
}

function frequencyText(f: FrequencySweep, what: string): string {
  if (!(f.start > 0) || !(f.stop > f.start)) throw new Error(`${what}: the stop frequency must be above the start frequency, and both above zero.`);
  if (!(f.points >= 1)) throw new Error(`${what}: at least one point is needed.`);
  return `${f.scale} ${Math.round(f.points)} ${fmt(f.start)} ${fmt(f.stop)}`;
}

function analysisLine(a: Analysis, circuit: Circuit, net: (n: string) => string): string | null {
  switch (a.type) {
    case "op":
      return ".op";
    case "tran":
      return `.tran ${fmt(a.step)} ${fmt(a.stop)}${a.maxStep ? ` 0 ${fmt(a.maxStep)}` : a.uic ? " 0" : ""}${a.uic ? " uic" : ""}`;
    case "dc":
      return `.dc ${sweepText(circuit, a, "The DC sweep")}${a.second ? " " + sweepText(circuit, a.second, "The second DC sweep") : ""}`;
    case "ac":
      return `.ac ${frequencyText(a, "The AC analysis")}`;
    case "noise": {
      if (!a.output) throw new Error("The noise analysis needs an output net: pick one in the simulation settings.");
      const out = a.reference ? `v(${net(a.output)},${net(a.reference)})` : `v(${net(a.output)})`;
      return `.noise ${out} ${elementName(findSource(circuit, a.input, "The noise analysis", true))} ${frequencyText(a, "The noise analysis")}`;
    }
    case "sp": {
      const ports = circuit.instances.filter((i): i is PortInstance => "port" in i);
      if (ports.length < 2) throw new Error("S-parameter analysis needs at least two RF ports in the drawing (Port 1 and Port 2).");
      return `.sp ${frequencyText(a, "The S-parameter analysis")}${a.doNoise ? " 1" : " 0"}`;
    }
    case "stb":
      // Handled by buildStabilityNetlists (two AC passes at the same operating point).
      return null;
    case "pz": {
      if (!a.input || !a.output) throw new Error("The pole-zero analysis needs an input and an output net: pick them in the simulation settings.");
      const n = (x?: string) => (x ? net(x) : "0");
      return `.pz ${n(a.input)} ${n(a.inputRef)} ${n(a.output)} ${n(a.outputRef)} ${a.transfer} ${a.find ?? "pz"}`;
    }
    case "hb": {
      // Xyce syntax: ngspice has no harmonic balance, and the planner only offers it on engines that do.
      const lines = buildHarmonicBalanceDirective(a.tones.map((freq) => ({ freq, harmonics: a.harmonics })), {
        startupPeriods: a.startupPeriods,
        ...(a.oscillator ? { oscillator: { node: a.oscillator.node ? net(a.oscillator.node) : undefined } } : {}),
      });
      return lines.join("\n");
    }
  }
}

/** Plain-language reason shown when a PDK's bundled models have no statistical mode. */
export function monteCarloUnsupported(pdk: Pdk): string {
  return `The models that come with ${pdk.manifest.name} do not describe manufacturing variation, so Monte Carlo is not available for this process.`;
}

/** Plain-language reason shown when a PDK's models have statistical models, but not for this mode. */
export function monteCarloModeUnsupported(pdk: Pdk, mode: MonteCarloMode): string {
  return `The models that come with ${pdk.manifest.name} have no statistical models for "${MONTE_CARLO_MODE_LABELS[mode]}". Pick another Monte Carlo mode in the simulation settings.`;
}

/**
 * The corner a Monte Carlo run of this mode actually uses: the selected one when the mode keeps
 * it (mismatch at a corner), else the package's default (statistical models drawn around typical).
 */
export function monteCarloCorner(pdk: Pdk, cornerId: string, mode: MonteCarloMode = defaultMonteCarloMode(pdk)): string {
  if (!pdk.simulator.ngspice.corners[cornerId]) throw new Error(`PDK "${pdk.id}" has no corner "${cornerId}"`);
  const spec = monteCarloMode(pdk, mode);
  if (!spec) throw new Error(pdk.simulator.ngspice.monteCarlo ? monteCarloModeUnsupported(pdk, mode) : monteCarloUnsupported(pdk));
  return statKeepsCorner(spec) ? cornerId : pdk.simulator.ngspice.defaultCorner;
}

/** The base model lines for a run: the corner's, or the PDK's statistical ones for Monte Carlo. */
function modelLines(pdk: Pdk, cornerId: string, monteCarlo?: MonteCarloMode): string[] {
  const sim = pdk.simulator.ngspice;
  const corner = sim.corners[cornerId];
  if (!corner) throw new Error(`PDK "${pdk.id}" has no corner "${cornerId}"`);
  if (!monteCarlo) return corner.lines;
  const spec = monteCarloMode(pdk, monteCarlo);
  if (!spec) throw new Error(sim.monteCarlo ? monteCarloModeUnsupported(pdk, monteCarlo) : monteCarloUnsupported(pdk));
  return statLines(spec, corner.lines, cornerId);
}

/** The model token of a device's SPICE template (the first word that is not the name or a pin). */
function templateModel(spice: string): string | null {
  const words = spice.trim().split(/\s+/).slice(1);
  return words.find((w) => !w.includes("{") && !w.includes("=")) ?? null;
}

/**
 * Adds a Monte Carlo mode's per-device text (`deviceParams`) to every instance line of those
 * devices, including the ones inside extracted (PEX) subcircuits.
 */
/** Appends `items` to `into` one by one: `push(...items)` overflows the call stack on a large design. */
function pushAll<T>(into: T[], items: readonly T[]): void {
  for (const it of items) into.push(it);
}

function withDeviceParams(lines: string[], pdk: Pdk, deviceParams: Record<string, string> | undefined): string[] {
  const rules = Object.entries(deviceParams ?? {}).flatMap(([id, text]) => {
    const dev = pdk.devices.find((d) => d.id === id);
    const model = dev ? templateModel(dev.spice) : null;
    const trimmed = text.trim();
    return dev && model && trimmed ? [{ lead: dev.spice.trim()[0].toLowerCase(), model: model.toLowerCase(), text: trimmed, tokens: trimmed.toLowerCase().split(/\s+/) }] : [];
  });
  if (!rules.length) return lines;
  return lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("*") || trimmed.startsWith(".") || trimmed.startsWith("+")) return line;
    const words = trimmed.toLowerCase().split(/\s+/);
    const rule = rules.find((r) => words[0].startsWith(r.lead) && words.slice(1).includes(r.model));
    return rule && !rule.tokens.every((t) => words.includes(t)) ? `${line} ${rule.text}` : line;
  });
}

/**
 * A copy of the circuit with one quantity changed, for one point of a parameter sweep.
 * Supports:
 * - `"<instance>.<parameter>"` or `"<source>"` at top level
 * - Hierarchical subcircuit paths (`"B1/M1.w"`, `"B1/C2/R1.value"`, `"B1.M1.w"`)
 * - `.param` variables (`"param.<name>"`, `"var.<name>"`, or `<name>` matching `circuit.params`)
 * Temperature is not part of the circuit; pass it in NetlistOptions instead.
 */
export function withValue(circuit: Circuit, target: string, value: number): Circuit {
  if (!target) throw new Error("The sweep needs something to change: pick it in the simulation settings.");

  // Explicit .param / .var target.
  if (target.startsWith("param.") || target.startsWith("var.") || target.startsWith("var:")) {
    const name = target.slice(target.indexOf(target.startsWith("var:") ? ":" : ".") + 1);
    if (!name) throw new Error(`The sweep changes "${target}", which names no parameter.`);
    return { ...circuit, params: { ...(circuit.params ?? {}), [name]: value } };
  }

  // Parse hierarchical path + optional parameter.
  let pathSegs: string[];
  let param: string;
  if (target.includes("/")) {
    const slashParts = target.split("/");
    const last = slashParts[slashParts.length - 1];
    const dot = last.indexOf(".");
    if (dot >= 0) {
      slashParts[slashParts.length - 1] = last.slice(0, dot);
      param = last.slice(dot + 1);
    } else {
      param = "";
    }
    pathSegs = slashParts;
  } else {
    const parts = target.split(".");
    if (parts.length > 2) {
      param = parts[parts.length - 1];
      pathSegs = parts.slice(0, -1);
    } else if (parts.length === 2) {
      // Could be "M1.w", "R1.value", "B1.w", or "B1.V1" / "B1<1:0>.V1" (block.source).
      const firstIter = parseIteratedName(parts[0]);
      const firstIds = firstIter.count > 1 ? new Set(firstIter.indices.map((idx) => `${firstIter.base}_${idx}`)) : null;
      const firstBlock = circuit.instances.find((i): i is BlockInstance => "block" in i && (i.id === parts[0] || Boolean(firstIds?.has(i.id))));
      const subHasSecond = Boolean(firstBlock) && (circuit.subcircuits ?? []).some((s) =>
        s.name === firstBlock!.block &&
        s.instances.some((si) => si.id === parts[1]),
      );
      if (subHasSecond) {
        pathSegs = parts;
        param = "";
      } else {
        pathSegs = [parts[0]];
        param = parts[1];
      }
    } else {
      pathSegs = [parts[0]];
      param = "";
    }
  }

  // Bare name matching a circuit .param when no top-level instance matches.
  if (pathSegs.length === 1 && !param && circuit.params && pathSegs[0] in circuit.params) {
    const hasTop = circuit.instances.some((i) => i.id === pathSegs[0]);
    if (!hasTop) {
      return { ...circuit, params: { ...circuit.params, [pathSegs[0]]: value } };
    }
  }

  const subcircuits = (circuit.subcircuits ?? []).map((s) => ({ ...s, instances: [...s.instances] }));
  const subMap = new Map(subcircuits.map((s) => [s.name, s]));
  const usedNames = new Set(subcircuits.map((s) => s.name));
  const uniqueName = (base: string, hint: string) => {
    let cand = `${base}__${hint.replace(/[^A-Za-z0-9_]/g, "_")}`;
    let k = 2;
    while (usedNames.has(cand)) cand = `${base}__${hint.replace(/[^A-Za-z0-9_]/g, "_")}_${k++}`;
    usedNames.add(cand);
    return cand;
  };

  let found = false;
  const applyLeaf = (inst: Instance): Instance => {
    if ("source" in inst && !param) {
      found = true;
      const { pulse: _pulse, sine: _sine, pwl: _pwl, ...rest } = inst;
      return { ...rest, dc: value };
    }
    if ("device" in inst && param) {
      found = true;
      return { ...inst, params: { ...inst.params, [param]: value } };
    }
    if ("passive" in inst && (!param || param === "value" || param === inst.passive)) {
      found = true;
      return { ...inst, value };
    }
    if ("block" in inst && param) {
      found = true;
      return { ...inst, params: { ...(inst.params ?? {}), [param]: value } };
    }
    return inst;
  };

  const applyCouplings = (couplings: InductorCoupling[] | undefined, targetId: string): InductorCoupling[] | undefined => {
    if (!couplings || (param && param !== "k")) return couplings;
    return couplings.map((c) => {
      if (c.id !== targetId) return c;
      found = true;
      return { ...c, k: value };
    });
  };

  const walk = (list: Instance[], segs: string[], prefix: string, scopeCouplings?: InductorCoupling[]): { instances: Instance[]; couplings?: InductorCoupling[] } => {
    const [head, ...rest] = segs;
    const iter = parseIteratedName(head);
    const iterIds = iter.count > 1 ? new Set(iter.indices.map((idx) => `${iter.base}_${idx}`)) : null;
    let nextCouplings = scopeCouplings;
    const instances = list.map((inst): Instance => {
      if (inst.id !== head && !iterIds?.has(inst.id)) return inst;
      if (rest.length === 0) return applyLeaf(inst);
      if (!("block" in inst)) return inst;
      const orig = subMap.get(inst.block);
      if (!orig) return inst;
      const hint = prefix ? `${prefix}_${inst.id}` : inst.id;
      const newName = uniqueName(orig.name, hint);
      const res = walk(orig.instances, rest, hint, orig.couplings);
      if (!found) return inst;
      const cloned: Subcircuit = { ...orig, name: newName, instances: res.instances as Subcircuit["instances"], ...(res.couplings ? { couplings: res.couplings } : {}) };
      subcircuits.push(cloned);
      subMap.set(newName, cloned);
      return { ...inst, block: newName };
    });
    if (rest.length === 0 && !found) nextCouplings = applyCouplings(scopeCouplings, head);
    return { instances, couplings: nextCouplings };
  };

  const rootRes = walk(circuit.instances, pathSegs, "", circuit.couplings);
  if (!found) throw new Error(`The sweep changes "${target}", which is not in the drawing.`);
  return {
    ...circuit,
    ...(circuit.subcircuits ? { subcircuits } : {}),
    ...(rootRes.couplings ? { couplings: rootRes.couplings } : {}),
    instances: rootRes.instances,
  };
}

/**
 * The model or subcircuit names a device's SPICE line instantiates (its plain words after the
 * instance name, in its simulation and LVS lines), as patterns over a lower-cased word: a name made from a parameter
 * (`sky130_fd_pr__res_high_po_{w|p2}`) matches any word it can make.
 */
/** The words of a netlist's device lines (X, M, R, C, D, Q; not comments or dot lines) after each instance name, lower-cased. */
export function deviceLineWords(text: string): string[] {
  return [...new Set(text.split("\n").filter((l) => /^\s*[xmrcdq]/i.test(l)).flatMap((l) => l.trim().split(/\s+/).slice(1).map((w) => w.toLowerCase())))];
}

export function deviceModelNames(d: PdkDevice): RegExp[] {
  // The LVS line too: an extraction names the device as the decks do (SKY130's per-width resistor
  // subcircuits), which may not be the subcircuit the simulation line calls.
  return [d.spice, d.lvs ?? ""]
    .flatMap((t) => t.trim().split(/\s+/).slice(1))
    .filter((w) => /^[a-z_](?:[\w.]|\{[^}=\s]*\})*$/i.test(w))
    .map((w) => new RegExp(`^${w.toLowerCase().split(/\{[^}]*\}/).map((t) => t.replace(/[.]/g, "\\.")).join("[\\w.]+")}$`));
}

export function buildNetlist(circuit: Circuit, pdk: Pdk, opts: NetlistOptions = {}): string {
  const sim = pdk.simulator.ngspice;
  const mcMode = opts.monteCarlo ? (opts.monteCarlo.mode ?? defaultMonteCarloMode(pdk)) : undefined;
  const cornerId = mcMode ? monteCarloCorner(pdk, opts.corner ?? sim.defaultCorner, mcMode) : (opts.corner ?? sim.defaultCorner);
  const models = modelLines(pdk, cornerId, mcMode);
  const deviceParams = mcMode ? monteCarloMode(pdk, mcMode)?.deviceParams : undefined;
  const net = (n: string) => (n === circuit.ground ? "0" : n);

  const lines = [`* ${circuit.name} | ${pdk.id} ${pdk.version} | corner ${cornerId}${opts.monteCarlo ? ` | monte carlo seed ${opts.monteCarlo.seed}, ${mcMode}` : ""}`];
  // Model sets: only the files the devices in this circuit need, so small circuits load fast.
  const used = new Set<string>();
  for (const inst of [...circuit.instances, ...(circuit.subcircuits ?? []).flatMap((s) => s.instances)]) {
    if ("device" in inst) used.add(inst.device);
  }
  // Extracted PEX views (in rawSubckts) declare the PDK device ids they instantiate via `* latchworks-devices:`.
  for (const raw of circuit.rawSubckts ?? []) {
    for (const m of raw.matchAll(/^\*\s*latchworks-devices:\s*(.+)$/gm)) {
      for (const id of m[1].trim().split(/\s+/)) {
        if (id && pdk.devices.some((d) => d.id === id)) used.add(id);
      }
    }
  }
  // Any other subcircuit (a standard cell's) by the package models its instances name.
  const rawModels = (circuit.rawSubckts ?? []).filter((r) => !/^\*\s*latchworks-devices:/m.test(r));
  if (rawModels.length) {
    // Device lines of every kind a package template may write (X, M, R, C, D, Q), not comments or dot lines.
    const words = deviceLineWords(rawModels.join("\n"));
    for (const d of pdk.devices) if (deviceModelNames(d).some((m) => words.some((w) => m.test(w)))) used.add(d.id);
  }
  for (const l of [...models, ...modelSetLines(pdk, used, cornerId, mcMode)]) lines.push(opts.modelsDir ? l.replaceAll("{models}", opts.modelsDir) : l);
  lines.push(`.temp ${fmt(opts.temperature ?? sim.temperature.default)}`);
  const designParams = Object.entries(circuit.params ?? {}).filter(([, v]) => v !== undefined && v !== "");
  if (designParams.length) {
    lines.push(`.param ${designParams.map(([k, v]) => `${k}=${typeof v === "number" ? fmt(v) : v}`).join(" ")}`);
  }
  const options: [string, string | number | boolean][] = Object.entries(circuit.options ?? {}).filter(([, v]) => v !== undefined && v !== null);
  if (opts.monteCarlo) options.push(["seed", Math.max(1, Math.round(opts.monteCarlo.seed))]);
  const optionWords = options.map(([k, v]) => optionText(k, v)).filter((t): t is string => !!t);
  if (optionWords.length) lines.push(`.options ${optionWords.join(" ")}`);
  const globals = (circuit.globals ?? []).filter((g) => g !== circuit.ground);
  if (globals.length) lines.push(`.global ${globals.join(" ")}`);

  const extraSubckts: string[] = withoutRepeatedSubckts(circuit.rawSubckts ?? []);
  const subLines: string[] = [];
  for (const sub of circuit.subcircuits ?? []) {
    const pStr = sub.params && Object.keys(sub.params).length
      ? " params: " + Object.entries(sub.params).map(([k, v]) => `${k}=${typeof v === "number" ? fmt(v) : v}`).join(" ")
      : "";
    subLines.push(`.subckt ${sub.name} ${sub.ports.join(" ")}${pStr}`);
    for (const inst of sub.instances) pushAll(subLines, instanceLines(inst, pdk, net, extraSubckts));
    for (const c of sub.couplings ?? []) subLines.push(couplingLine(c, sub.instances));
    subLines.push(`.ends ${sub.name}`);
  }
  const topLines: string[] = [];
  for (const inst of circuit.instances) pushAll(topLines, instanceLines(inst, pdk, net, extraSubckts));
  for (const c of circuit.couplings ?? []) topLines.push(couplingLine(c, circuit.instances));
  pushAll(lines, withDeviceParams([...extraSubckts, ...subLines, ...topLines].flatMap((l) => l.split("\n")), pdk, deviceParams));

  if (circuit.nodeset?.length) {
    lines.push(`.nodeset ${circuit.nodeset.map((x) => `v(${net(x.net)})=${fmt(x.value)}`).join(" ")}`);
  }
  if (circuit.ic?.length) {
    lines.push(`.ic ${circuit.ic.map((x) => `v(${net(x.net)})=${fmt(x.value)}`).join(" ")}`);
  }

  const realAnalyses = circuit.analyses.filter((a) => a.type !== "stb");
  const nets = (opts.save ?? (realAnalyses.every((a) => a.type === "tran" || a.type === "op") ? "nets" : "all")) === "nets";
  if (nets) pushAll(lines, saveLines(circuit, net, pdk, !!opts.pinCurrents));
  else if (opts.pinCurrents) {
    const probes: string[] = [];
    const extraSaves: string[] = [];
    for (const inst of circuit.instances) {
      if ("passive" in inst) extraSaves.push(`@${inst.passive}${inst.id.toLowerCase()}[i]`);
      if ("device" in inst) {
        const dev = findDevice(pdk, inst.device);
        if (dev.spice.trim().toLowerCase().startsWith("x")) {
          probes.push(`I(X${inst.id})`);
          for (let k = 1; k <= dev.pins.length; k++) extraSaves.push(`i(x${inst.id.toLowerCase()}:${k})`);
        }
      }
    }
    if (extraSaves.length || probes.length) {
      lines.push(".save all");
      pushAll(lines, chunked(".save", extraSaves, 8));
      pushAll(lines, chunked(".probe", probes, 8));
    }
  }
  // Device operating points: the vectors each device's package asks for, at every depth.
  if (opts.devicePoints ?? (realAnalyses.some((a) => a.type === "op") && !realAnalyses.some((a) => a.type === "tran"))) {
    const plan = opPlan(circuit, pdk);
    if (plan.save.length) {
      if (!nets) lines.push(".save all");
      pushAll(lines, chunked(".save", plan.save, 6));
    }
    pushAll(lines, chunked(".probe", plan.probe, 8));
  }
  for (const a of circuit.analyses) {
    const line = analysisLine(a, circuit, net);
    if (line) lines.push(line);
  }
  lines.push(".end", "");
  return lines.join("\n");
}

export interface StabilityNetlists {
  pass1: string;
  pass2: string;
  /** Lower-case node name where V(b) is measured. */
  nodeB: string;
  /** Lower-case branch current vector name, e.g. "i(v_stb_inj)". */
  iInj: string;
}

/**
 * Builds the two AC netlists for Tian-Middlebrook loop stability analysis around an `iprobe`.
 * All other AC stimuli in the circuit are zeroed so only the probe excites the loop, while
 * the DC operating point stays identical.
 */
export function buildStabilityNetlists(
  circuit: Circuit,
  pdk: Pdk,
  probeId: string,
  sweep: FrequencySweep,
  opts: NetlistOptions = {},
): StabilityNetlists {
  const net = (n: string) => (n === circuit.ground ? "0" : n);
  const injId = "_stb_inj";
  const baseAc: Analysis[] = [{ type: "ac", scale: sweep.scale, points: sweep.points, start: sweep.start, stop: sweep.stop }];
  const stripAc = (inst: Instance): Instance => {
    if ("source" in inst) {
      const { ac: _ac, ...rest } = inst;
      return rest;
    }
    if ("port" in inst) {
      const { ac: _ac, ...rest } = inst;
      return rest;
    }
    return inst;
  };

  // Top-level probe lookup first (fast path, preserves exact existing behaviour).
  const topProbe = circuit.instances.find((i): i is ProbeInstance => "probe" in i && i.id === probeId);
  if (topProbe) {
    let nodeA = net(topProbe.conn.p);
    let nodeB = net(topProbe.conn.n);
    if (nodeA === "0" && nodeB === "0") throw new Error(`Stability probe "${probeId}" has both ends on ground.`);
    // Tian's formula is symmetric in (a, b); pick the non-ground side as injection node b.
    if (nodeB === "0") [nodeA, nodeB] = [nodeB, nodeA];
    const baseInstances = circuit.instances.filter((i) => i !== topProbe).map(stripAc);
    const c1: Circuit = {
      ...circuit,
      instances: [...baseInstances, { id: injId, source: "voltage", conn: { p: nodeA, n: nodeB }, dc: 0, ac: { mag: 1, phase: 0 } }],
      analyses: baseAc,
    };
    const c2: Circuit = {
      ...circuit,
      instances: [
        ...baseInstances,
        { id: injId, source: "voltage", conn: { p: nodeA, n: nodeB }, dc: 0 },
        { id: "_stb_i", source: "current", conn: { p: "0", n: nodeB }, dc: 0, ac: { mag: 1, phase: 0 } },
      ],
      analyses: baseAc,
    };
    return {
      pass1: buildNetlist(c1, pdk, { ...opts, save: "nets", devicePoints: false }),
      pass2: buildNetlist(c2, pdk, { ...opts, save: "nets", devicePoints: false }),
      nodeB: nodeB.toLowerCase(),
      iInj: `i(v${injId})`,
    };
  }

  // Hierarchical probe lookup: either explicit "B1/PR1" / "B1.PR1" or unique bare "PR1" inside a subcircuit.
  if (!probeId) throw new Error("Stability analysis needs a loop stability probe (iprobe) in the drawing.");
  const subsByName = new Map((circuit.subcircuits ?? []).map((s) => [s.name, s]));
  const matches: { blockPath: BlockInstance[]; subPath: Subcircuit[]; probe: ProbeInstance }[] = [];
  const search = (instances: Instance[], blockPath: BlockInstance[], subPath: Subcircuit[], depth: number) => {
    if (depth > 32) return;
    for (const inst of instances) {
      if ("probe" in inst) {
        const fullSlash = [...blockPath.map((b) => b.id), inst.id].join("/");
        const fullDot = [...blockPath.map((b) => b.id), inst.id].join(".");
        if (probeId === fullSlash || probeId === fullDot || (!probeId.includes("/") && !probeId.includes(".") && inst.id === probeId)) {
          matches.push({ blockPath, subPath, probe: inst });
        }
      } else if ("block" in inst) {
        const sub = subsByName.get(inst.block);
        if (sub) search(sub.instances, [...blockPath, inst], [...subPath, sub], depth + 1);
      }
    }
  };
  search(circuit.instances, [], [], 0);
  if (!matches.length) throw new Error(`Stability analysis uses probe "${probeId}", which is not in the drawing.`);
  if (matches.length > 1) {
    const paths = matches.map((m) => [...m.blockPath.map((b) => b.id), m.probe.id].join("/"));
    throw new Error(`Stability probe "${probeId}" matches several blocks (${paths.join(", ")}); specify the full path.`);
  }

  const { blockPath, subPath, probe } = matches[0];
  // Resolve local net inside the leaf subcircuit to its flattened ngspice node name.
  const globals = new Set((circuit.globals ?? []).map((g) => g.toLowerCase()));
  const resolveFlatNet = (localNet: string): string => {
    let cur = localNet;
    for (let k = subPath.length - 1; k >= 0; k--) {
      if (net(cur) === "0") return "0";
      const sub = subPath[k];
      const blk = blockPath[k];
      const pi = sub.ports.indexOf(cur);
      if (pi >= 0) cur = blk.nets[pi] ?? "0";
      else if (globals.has(cur.toLowerCase())) return cur.toLowerCase();
      else {
        const xp = blockPath.slice(0, k + 1).map((b) => `x${b.id}`).join(".").toLowerCase();
        return `${xp}.${cur.toLowerCase()}`;
      }
    }
    return net(cur).toLowerCase();
  };

  let rawA = net(probe.conn.p);
  let rawB = net(probe.conn.n);
  let flatA = resolveFlatNet(probe.conn.p);
  let flatB = resolveFlatNet(probe.conn.n);
  if (flatA === "0" && flatB === "0") throw new Error(`Stability probe "${probeId}" has both ends on ground.`);
  if (flatB === "0") {
    [rawA, rawB] = [rawB, rawA];
    [flatA, flatB] = [flatB, flatA];
  }

  const xpath = blockPath.map((b) => `x${b.id}`).join(".").toLowerCase();
  const iInj = `i(v.${xpath}.v${injId})`;
  const buildPass = (extraInj: Instance[]): Circuit => {
    const subs = (circuit.subcircuits ?? []).map((s) => ({ ...s, instances: s.instances.map(stripAc) as Subcircuit["instances"] }));
    const sMap = new Map(subs.map((s) => [s.name, s]));
    const used = new Set(subs.map((s) => s.name));
    const unique = (base: string, tag: string) => {
      let c = `${base}__stb_${tag}`;
      let n = 2;
      while (used.has(c)) c = `${base}__stb_${tag}_${n++}`;
      used.add(c);
      return c;
    };
    const rewrite = (list: Instance[], idx: number): Instance[] =>
      list.map((inst): Instance => {
        if (inst.id !== blockPath[idx].id || !("block" in inst)) return inst;
        const orig = sMap.get(inst.block)!;
        const newName = unique(orig.name, blockPath.slice(0, idx + 1).map((b) => b.id).join("_"));
        let nextInsts: Instance[];
        if (idx === blockPath.length - 1) {
          nextInsts = [...orig.instances.filter((x) => x.id !== probe.id), ...extraInj];
        } else {
          nextInsts = rewrite(orig.instances, idx + 1);
        }
        const cloned: Subcircuit = { ...orig, name: newName, instances: nextInsts as Subcircuit["instances"] };
        subs.push(cloned);
        sMap.set(newName, cloned);
        return { ...inst, block: newName };
      });
    const probeNets = [...new Set([...(circuit.probeNets ?? []), flatB, iInj])];
    return {
      ...circuit,
      subcircuits: subs,
      instances: rewrite(circuit.instances.map(stripAc), 0),
      analyses: baseAc,
      probeNets,
    };
  };

  const c1 = buildPass([{ id: injId, source: "voltage", conn: { p: rawA, n: rawB }, dc: 0, ac: { mag: 1, phase: 0 } }]);
  const c2 = buildPass([
    { id: injId, source: "voltage", conn: { p: rawA, n: rawB }, dc: 0 },
    { id: "_stb_i", source: "current", conn: { p: "0", n: rawB }, dc: 0, ac: { mag: 1, phase: 0 } },
  ]);
  return {
    pass1: buildNetlist(c1, pdk, { ...opts, save: "nets", devicePoints: false }),
    pass2: buildNetlist(c2, pdk, { ...opts, save: "nets", devicePoints: false }),
    nodeB: flatB,
    iInj,
  };
}

/**
 * Contents of the per-run .spiceinit: PDK settings, simulator plug-ins and the XSPICE code
 * model libraries the netlist uses (`xspiceCodeModels`), by path.
 */
export function buildInit(pdk: Pdk, pluginPaths: string[], codeModelPaths: string[] = []): string {
  const lines = ["* generated by latchworks", "set filetype=binary", ...pdk.simulator.ngspice.init];
  for (const p of codeModelPaths) lines.push(`codemodel '${p.replace(/\\/g, "/")}'`);
  for (const p of pluginPaths) lines.push(`osdi '${p.replace(/\\/g, "/")}'`);
  return lines.join("\n") + "\n";
}

/**
 * The XSPICE code model libraries a netlist needs, by file name: `digital.cm` when a `.model`
 * is one of its event-driven types (the `d_` gates, flip-flops and lookup tables, and the
 * `adc_bridge` / `dac_bridge` between them and the analog nets), as a hardened macro's XSPICE
 * view (`emitXspiceDigitalSubckt`) writes them. The runs start ngspice without its stock init
 * file, which would load every library from where it was built, so each one is named here.
 * Mirrored by `xspice_code_models` in app/src-tauri/src/sim/engines.rs.
 */
export function xspiceCodeModels(netlist: string): string[] {
  return /^\s*\.model\s+\S+\s+(?:d_\w+|adc_bridge|dac_bridge)\s*\(/im.test(netlist) ? ["digital.cm"] : [];
}

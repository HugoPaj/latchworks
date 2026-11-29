// Circuit (PDK-agnostic) + PDK package -> ngspice netlist and init file.
// Pure: runs in the UI and in Node.

import { evalExpr, fmt } from "./expr.ts";
import { opPlan } from "./oppoint.ts";
import { findDevice, modelSetLines, type Pdk } from "./pdk.ts";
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
  /** Small-signal stimulus for AC analysis: magnitude and phase in degrees. */
  ac?: { mag: number; phase?: number };
}

/** An ideal resistor (ohm), capacitor (farad) or inductor (henry). */
export interface PassiveInstance {
  id: string;
  passive: "r" | "c" | "l";
  conn: { p: string; n: string };
  value: number;
}

export interface BlockInstance {
  id: string;
  /** Name of a subcircuit in Circuit.subcircuits or Circuit.rawSubckts. */
  block: string;
  /** Nets, in the order of the subcircuit's ports. */
  nets: string[];
  /** Optional parameter overrides emitted on the X... call (for parameterized subcircuits). */
  params?: Record<string, number | string>;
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
  instances: Exclude<Instance, SourceInstance | PortInstance>[];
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
  | { type: "hb"; tones: number[]; harmonics: number; startupPeriods?: number };

/** Simulator settings; anything left out keeps the simulator's (or the PDK's) default. */
export interface SimOptions {
  reltol?: number;
  abstol?: number;
  vntol?: number;
  gmin?: number;
  method?: "trap" | "gear";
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
  /** Statistical models with this random seed, for one run of a Monte Carlo analysis. */
  monteCarlo?: { seed: number };
}

export function resolveValue(v: Value, pdk: Pdk): number {
  if (typeof v === "number") return v;
  const key = v.supply === "default" ? pdk.defaultSupply : v.supply;
  const supply = pdk.supplies[key];
  if (!supply) throw new Error(`PDK "${pdk.id}" has no supply "${v.supply}"`);
  return supply.nominal * (v.scale ?? 1);
}

function deviceLine(inst: DeviceInstance, pdk: Pdk, net: (n: string) => string): string {
  const dev = findDevice(pdk, inst.device);
  const params: Record<string, number> = {};
  for (const [name, def] of Object.entries(dev.params)) {
    const v = inst.params?.[name] ?? def.default;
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
  return dev.spice.replace(/\{([^}]+)\}/g, (_, body: string) => {
    if (body === "name") return inst.id;
    if (body.startsWith("pin.")) return net(inst.conn[body.slice(4)]);
    return fmt(evalExpr(body, params));
  });
}

function sourceLine(inst: SourceInstance, pdk: Pdk, net: (n: string) => string): string {
  const head = `${inst.source === "current" ? "I" : "V"}${inst.id} ${net(inst.conn.p)} ${net(inst.conn.n)}`;
  const ac = inst.ac && inst.ac.mag !== 0 ? ` ac ${fmt(inst.ac.mag)} ${fmt(inst.ac.phase ?? 0)}` : "";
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
  return `${head} dc ${fmt(resolveValue(inst.dc ?? 0, pdk))}${ac}`;
}

function passiveLine(inst: PassiveInstance, net: (n: string) => string): string {
  const what = inst.passive === "r" ? "resistance" : inst.passive === "c" ? "capacitance" : "inductance";
  if (!(inst.value > 0) || !Number.isFinite(inst.value)) throw new Error(`${inst.id}: the ${what} must be above zero`);
  return `${inst.passive.toUpperCase()}${inst.id} ${net(inst.conn.p)} ${net(inst.conn.n)} ${fmt(inst.value)}`;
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

function portLine(inst: PortInstance, pdk: Pdk, net: (n: string) => string): string {
  if (!(inst.port >= 1) || !Number.isInteger(inst.port)) throw new Error(`${inst.id}: port number must be a positive integer`);
  if (!(inst.z0 > 0)) throw new Error(`${inst.id}: port impedance Z0 must be above zero`);
  const head = `V${inst.id} ${net(inst.conn.p)} ${net(inst.conn.n)}`;
  const portPart = ` portnum ${inst.port} z0 ${fmt(inst.z0)}`;
  const ac = inst.ac && inst.ac.mag !== 0 ? ` ac ${fmt(inst.ac.mag)} ${fmt(inst.ac.phase ?? 0)}` : "";
  if (inst.sine) {
    const s = inst.sine;
    const v = [resolveValue(s.offset, pdk), s.amplitude, s.freq, s.delay ?? 0, s.damping ?? 0, s.phase ?? 0];
    return `${head} dc ${fmt(resolveValue(inst.dc ?? s.offset, pdk))}${ac}${portPart} sin(${v.map(fmt).join(" ")})`;
  }
  if (inst.pulse) {
    const p = inst.pulse;
    const v = [resolveValue(p.v1, pdk), resolveValue(p.v2, pdk), p.delay, p.rise, p.fall, p.width, p.period];
    return `${head} dc ${fmt(resolveValue(inst.dc ?? p.v1, pdk))}${ac}${portPart} pulse(${v.map(fmt).join(" ")})`;
  }
  if (inst.pwl && inst.pwl.length) {
    return `${head} dc ${fmt(resolveValue(inst.dc ?? inst.pwl[0][1], pdk))}${ac}${portPart} pwl(${inst.pwl.map(([t, v]) => `${fmt(t)} ${fmt(v)}`).join(" ")})`;
  }
  return `${head} dc ${fmt(resolveValue(inst.dc ?? 0, pdk))}${ac}${portPart}`;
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
    lines.push(`B${inst.id}_out ${out} 0 V = ${fmt(midV)} + ${fmt(span)} * tanh((v(${mid}) - ${fmt(midV)}) / ${fmt(span)})`);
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
  extraSubckts.push(...compileVerilogSubckt(parsed, subName, vdd));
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
  if ("port" in inst) return [portLine(inst, pdk, net)];
  if ("opamp" in inst) return opampLines(inst, pdk, net);
  if ("tline" in inst) return [tlineLine(inst, net)];
  if ("balun" in inst) return balunLines(inst, net);
  if ("verilog" in inst) return verilogLines(inst, pdk, net, extraSubckts);
  return [deviceLine(inst, pdk, net)];
}

/** `.save` lines for the top-level nets and source currents, a few per line. */
function saveLines(circuit: Circuit, net: (n: string) => string, pdk?: Pdk, pinCurrents = false): string[] {
  const names = new Set<string>();
  const probes: string[] = [];
  for (const inst of circuit.instances) {
    const nets = "block" in inst ? inst.nets : Object.values(inst.conn);
    for (const n of nets) if (net(n) !== "0") names.add(`v(${net(n)})`);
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

/** Name of a source's element in the netlist, as analyses refer to it. */
export function elementName(inst: SourceInstance): string {
  return `${inst.source === "current" ? "I" : "V"}${inst.id}`;
}

function findSource(circuit: Circuit, id: string, what: string): SourceInstance {
  const inst = circuit.instances.find((i): i is SourceInstance => "source" in i && i.id === id);
  if (!inst) throw new Error(id ? `${what} uses source "${id}", which is not in the drawing.` : `${what} needs a source: pick one in the simulation settings.`);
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
      return `.noise ${out} ${elementName(findSource(circuit, a.input, "The noise analysis"))} ${frequencyText(a, "The noise analysis")}`;
    }
    case "sp": {
      const ports = circuit.instances.filter((i): i is PortInstance => "port" in i);
      if (ports.length < 2) throw new Error("S-parameter analysis needs at least two RF ports in the drawing (Port 1 and Port 2).");
      return `.sp ${frequencyText(a, "The S-parameter analysis")}${a.doNoise ? " 1" : " 0"}`;
    }
    case "stb":
      // Handled by buildStabilityNetlists (two AC passes at the same operating point).
      return null;
    case "hb":
      // Xyce syntax: ngspice has no harmonic balance, and the planner only offers it on engines that do.
      return buildHarmonicBalanceDirective(a.tones.map((freq) => ({ freq, harmonics: a.harmonics })), { startupPeriods: a.startupPeriods }).join("\n");
  }
}

/** Plain-language reason shown when a PDK's bundled models have no statistical mode. */
export function monteCarloUnsupported(pdk: Pdk): string {
  return `The models that come with ${pdk.manifest.name} do not describe manufacturing variation, so Monte Carlo is not available for this process.`;
}

/** The model lines for a run: the corner's, or the PDK's statistical ones for Monte Carlo. */
function modelLines(pdk: Pdk, cornerId: string, monteCarlo: boolean): string[] {
  const sim = pdk.simulator.ngspice;
  const corner = sim.corners[cornerId];
  if (!corner) throw new Error(`PDK "${pdk.id}" has no corner "${cornerId}"`);
  if (!monteCarlo) return corner.lines;
  const mc = sim.monteCarlo;
  if (!mc) throw new Error(monteCarloUnsupported(pdk));
  return (mc.lines ?? corner.lines).map((l) => (mc.replace ?? []).reduce((t, [from, to]) => t.replaceAll(from, to), l));
}

/**
 * A copy of the circuit with one quantity changed, for one point of a parameter sweep.
 * `target` is "<instance>.<parameter>" for a device parameter or "<source>" for a source's
 * DC value. Temperature is not part of the circuit; pass it in NetlistOptions instead.
 */
export function withValue(circuit: Circuit, target: string, value: number): Circuit {
  const dot = target.indexOf(".");
  const id = dot < 0 ? target : target.slice(0, dot);
  const param = dot < 0 ? "" : target.slice(dot + 1);
  let found = false;
  const instances = circuit.instances.map((inst): Instance => {
    if (inst.id !== id) return inst;
    if ("source" in inst && !param) {
      found = true;
      const { pulse: _pulse, sine: _sine, pwl: _pwl, ...rest } = inst;
      return { ...rest, dc: value };
    }
    if ("device" in inst && param) {
      found = true;
      return { ...inst, params: { ...inst.params, [param]: value } };
    }
    return inst;
  });
  if (!found) throw new Error(target ? `The sweep changes "${target}", which is not in the drawing.` : "The sweep needs something to change: pick it in the simulation settings.");
  return { ...circuit, instances };
}

export function buildNetlist(circuit: Circuit, pdk: Pdk, opts: NetlistOptions = {}): string {
  const sim = pdk.simulator.ngspice;
  const cornerId = opts.corner ?? sim.defaultCorner;
  const models = modelLines(pdk, cornerId, !!opts.monteCarlo);
  const net = (n: string) => (n === circuit.ground ? "0" : n);

  const lines = [`* ${circuit.name} | ${pdk.id} ${pdk.version} | corner ${cornerId}${opts.monteCarlo ? ` | monte carlo seed ${opts.monteCarlo.seed}` : ""}`];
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
  for (const l of [...models, ...modelSetLines(pdk, used, cornerId)]) lines.push(opts.modelsDir ? l.replaceAll("{models}", opts.modelsDir) : l);
  lines.push(`.temp ${fmt(opts.temperature ?? sim.temperature.default)}`);
  const designParams = Object.entries(circuit.params ?? {}).filter(([, v]) => v !== undefined && v !== "");
  if (designParams.length) {
    lines.push(`.param ${designParams.map(([k, v]) => `${k}=${typeof v === "number" ? fmt(v) : v}`).join(" ")}`);
  }
  const options: [string, string | number][] = Object.entries(circuit.options ?? {}).filter(([, v]) => v !== undefined);
  if (opts.monteCarlo) options.push(["seed", Math.max(1, Math.round(opts.monteCarlo.seed))]);
  if (options.length) lines.push(`.options ${options.map(([k, v]) => `${k}=${typeof v === "number" ? fmt(v) : v}`).join(" ")}`);
  const globals = (circuit.globals ?? []).filter((g) => g !== circuit.ground);
  if (globals.length) lines.push(`.global ${globals.join(" ")}`);

  const extraSubckts: string[] = [...(circuit.rawSubckts ?? [])];
  const subLines: string[] = [];
  for (const sub of circuit.subcircuits ?? []) {
    const pStr = sub.params && Object.keys(sub.params).length
      ? " params: " + Object.entries(sub.params).map(([k, v]) => `${k}=${typeof v === "number" ? fmt(v) : v}`).join(" ")
      : "";
    subLines.push(`.subckt ${sub.name} ${sub.ports.join(" ")}${pStr}`);
    for (const inst of sub.instances) subLines.push(...instanceLines(inst, pdk, net, extraSubckts));
    subLines.push(`.ends ${sub.name}`);
  }
  const topLines: string[] = [];
  for (const inst of circuit.instances) topLines.push(...instanceLines(inst, pdk, net, extraSubckts));
  lines.push(...extraSubckts, ...subLines, ...topLines);

  if (circuit.nodeset?.length) {
    lines.push(`.nodeset ${circuit.nodeset.map((x) => `v(${net(x.net)})=${fmt(x.value)}`).join(" ")}`);
  }
  if (circuit.ic?.length) {
    lines.push(`.ic ${circuit.ic.map((x) => `v(${net(x.net)})=${fmt(x.value)}`).join(" ")}`);
  }

  const realAnalyses = circuit.analyses.filter((a) => a.type !== "stb");
  const nets = (opts.save ?? (realAnalyses.every((a) => a.type === "tran" || a.type === "op") ? "nets" : "all")) === "nets";
  if (nets) lines.push(...saveLines(circuit, net, pdk, !!opts.pinCurrents));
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
      lines.push(".save all", ...chunked(".save", extraSaves, 8), ...chunked(".probe", probes, 8));
    }
  }
  // Device operating points: the vectors each device's package asks for, at every depth.
  if (opts.devicePoints ?? (realAnalyses.some((a) => a.type === "op") && !realAnalyses.some((a) => a.type === "tran"))) {
    const plan = opPlan(circuit, pdk);
    if (plan.save.length) {
      if (!nets) lines.push(".save all");
      lines.push(...chunked(".save", plan.save, 6));
    }
    lines.push(...chunked(".probe", plan.probe, 8));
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
  const probe = circuit.instances.find((i): i is ProbeInstance => "probe" in i && i.id === probeId);
  if (!probe) throw new Error(probeId ? `Stability analysis uses probe "${probeId}", which is not in the drawing.` : "Stability analysis needs a loop stability probe (iprobe) in the drawing.");
  const net = (n: string) => (n === circuit.ground ? "0" : n);
  let nodeA = net(probe.conn.p);
  let nodeB = net(probe.conn.n);
  if (nodeA === "0" && nodeB === "0") throw new Error(`Stability probe "${probeId}" has both ends on ground.`);
  // Tian's formula is symmetric in (a, b); pick the non-ground side as injection node b.
  if (nodeB === "0") [nodeA, nodeB] = [nodeB, nodeA];

  // Zero out AC stimuli on all other sources/ports and replace the probe with V_stb_inj (+ I_stb_inj in pass 2).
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
  const baseInstances = circuit.instances.filter((i) => i !== probe).map(stripAc);
  const injId = "_stb_inj";
  const baseAc: Analysis[] = [{ type: "ac", scale: sweep.scale, points: sweep.points, start: sweep.start, stop: sweep.stop }];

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

/** Contents of the per-run .spiceinit: PDK settings and simulator plug-ins. */
export function buildInit(pdk: Pdk, pluginPaths: string[]): string {
  const lines = ["* generated by latchworks", "set filetype=binary", ...pdk.simulator.ngspice.init];
  for (const p of pluginPaths) lines.push(`osdi '${p.replace(/\\/g, "/")}'`);
  return lines.join("\n") + "\n";
}

// Circuit (PDK-agnostic) + PDK package -> ngspice netlist and init file.
// Pure: runs in the UI and in Node.

import { evalExpr, fmt } from "./expr.ts";
import { opPlan } from "./oppoint.ts";
import { findDevice, modelSetLines, type Pdk } from "./pdk.ts";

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
  /** Name of a subcircuit in Circuit.subcircuits. */
  block: string;
  /** Nets, in the order of the subcircuit's ports. */
  nets: string[];
}

export type Instance = DeviceInstance | SourceInstance | PassiveInstance | BlockInstance;

export interface Subcircuit {
  name: string;
  ports: string[];
  instances: (DeviceInstance | PassiveInstance | BlockInstance)[];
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
  | { type: "tran"; step: number; stop: number; maxStep?: number }
  | { type: "op" }
  | ({ type: "dc"; second?: DcSweep } & DcSweep)
  | ({ type: "ac" } & FrequencySweep)
  | ({ type: "noise"; output: string; reference?: string; input: string } & FrequencySweep);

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
  subcircuits?: Subcircuit[];
  instances: Instance[];
  analyses: Analysis[];
  options?: SimOptions;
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

function instanceLine(inst: Instance, pdk: Pdk, net: (n: string) => string): string {
  if ("source" in inst) return sourceLine(inst, pdk, net);
  if ("passive" in inst) return passiveLine(inst, net);
  if ("block" in inst) return `X${inst.id} ${inst.nets.map(net).join(" ")} ${inst.block}`;
  return deviceLine(inst, pdk, net);
}

/** `.save` lines for the top-level nets and source currents, a few per line. */
function saveLines(circuit: Circuit, net: (n: string) => string): string[] {
  const names = new Set<string>();
  for (const inst of circuit.instances) {
    const nets = "block" in inst ? inst.nets : Object.values(inst.conn);
    for (const n of nets) if (net(n) !== "0") names.add(`v(${net(n)})`);
    if ("source" in inst && inst.source === "voltage") names.add(`i(V${inst.id})`);
  }
  return chunked(".save", [...names]);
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

function analysisLine(a: Analysis, circuit: Circuit, net: (n: string) => string): string {
  switch (a.type) {
    case "op":
      return ".op";
    case "tran":
      return `.tran ${fmt(a.step)} ${fmt(a.stop)}${a.maxStep ? ` 0 ${fmt(a.maxStep)}` : ""}`;
    case "dc":
      return `.dc ${sweepText(circuit, a, "The DC sweep")}${a.second ? " " + sweepText(circuit, a.second, "The second DC sweep") : ""}`;
    case "ac":
      return `.ac ${frequencyText(a, "The AC analysis")}`;
    case "noise": {
      if (!a.output) throw new Error("The noise analysis needs an output net: pick one in the simulation settings.");
      const out = a.reference ? `v(${net(a.output)},${net(a.reference)})` : `v(${net(a.output)})`;
      return `.noise ${out} ${elementName(findSource(circuit, a.input, "The noise analysis"))} ${frequencyText(a, "The noise analysis")}`;
    }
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
  for (const l of [...models, ...modelSetLines(pdk, used, cornerId)]) lines.push(opts.modelsDir ? l.replaceAll("{models}", opts.modelsDir) : l);
  lines.push(`.temp ${fmt(opts.temperature ?? sim.temperature.default)}`);
  const options: [string, string | number][] = Object.entries(circuit.options ?? {}).filter(([, v]) => v !== undefined);
  if (opts.monteCarlo) options.push(["seed", Math.max(1, Math.round(opts.monteCarlo.seed))]);
  if (options.length) lines.push(`.options ${options.map(([k, v]) => `${k}=${typeof v === "number" ? fmt(v) : v}`).join(" ")}`);
  const globals = (circuit.globals ?? []).filter((g) => g !== circuit.ground);
  if (globals.length) lines.push(`.global ${globals.join(" ")}`);
  for (const sub of circuit.subcircuits ?? []) {
    lines.push(`.subckt ${sub.name} ${sub.ports.join(" ")}`);
    for (const inst of sub.instances) lines.push(instanceLine(inst, pdk, net));
    lines.push(`.ends ${sub.name}`);
  }
  for (const inst of circuit.instances) lines.push(instanceLine(inst, pdk, net));
  const nets = (opts.save ?? (circuit.analyses.every((a) => a.type === "tran" || a.type === "op") ? "nets" : "all")) === "nets";
  if (nets) lines.push(...saveLines(circuit, net));
  // Device operating points: the vectors each device's package asks for, at every depth.
  if (opts.devicePoints ?? (circuit.analyses.some((a) => a.type === "op") && !circuit.analyses.some((a) => a.type === "tran"))) {
    const plan = opPlan(circuit, pdk);
    if (plan.save.length) {
      if (!nets) lines.push(".save all");
      lines.push(...chunked(".save", plan.save, 6));
    }
    lines.push(...chunked(".probe", plan.probe, 8));
  }
  for (const a of circuit.analyses) lines.push(analysisLine(a, circuit, net));
  lines.push(".end", "");
  return lines.join("\n");
}

/** Contents of the per-run .spiceinit: PDK settings and simulator plug-ins. */
export function buildInit(pdk: Pdk, pluginPaths: string[]): string {
  const lines = ["* generated by latchworks", "set filetype=binary", ...pdk.simulator.ngspice.init];
  for (const p of pluginPaths) lines.push(`osdi '${p.replace(/\\/g, "/")}'`);
  return lines.join("\n") + "\n";
}

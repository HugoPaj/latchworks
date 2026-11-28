// Circuit (PDK-agnostic) + PDK package -> ngspice netlist and init file.
// Pure: runs in the UI and in Node.

import { evalExpr, fmt } from "./expr.ts";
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

export type Analysis = { type: "tran"; step: number; stop: number } | { type: "op" };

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
}

export interface NetlistOptions {
  corner?: string;
  temperature?: number;
  /** Absolute folder of the installed model files. Left as "{models}" when omitted. */
  modelsDir?: string;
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

export function buildNetlist(circuit: Circuit, pdk: Pdk, opts: NetlistOptions = {}): string {
  const sim = pdk.simulator.ngspice;
  const cornerId = opts.corner ?? sim.defaultCorner;
  const corner = sim.corners[cornerId];
  if (!corner) throw new Error(`PDK "${pdk.id}" has no corner "${cornerId}"`);
  const net = (n: string) => (n === circuit.ground ? "0" : n);

  const lines = [`* ${circuit.name} | ${pdk.id} ${pdk.version} | corner ${cornerId}`];
  // Model sets: only the files the devices in this circuit need, so small circuits load fast.
  const used = new Set<string>();
  for (const inst of [...circuit.instances, ...(circuit.subcircuits ?? []).flatMap((s) => s.instances)]) {
    if ("device" in inst) used.add(inst.device);
  }
  for (const l of [...corner.lines, ...modelSetLines(pdk, used, cornerId)]) lines.push(opts.modelsDir ? l.replaceAll("{models}", opts.modelsDir) : l);
  lines.push(`.temp ${fmt(opts.temperature ?? sim.temperature.default)}`);
  const globals = (circuit.globals ?? []).filter((g) => g !== circuit.ground);
  if (globals.length) lines.push(`.global ${globals.join(" ")}`);
  for (const sub of circuit.subcircuits ?? []) {
    lines.push(`.subckt ${sub.name} ${sub.ports.join(" ")}`);
    for (const inst of sub.instances) lines.push(instanceLine(inst, pdk, net));
    lines.push(`.ends ${sub.name}`);
  }
  for (const inst of circuit.instances) lines.push(instanceLine(inst, pdk, net));
  for (const a of circuit.analyses) {
    lines.push(a.type === "tran" ? `.tran ${fmt(a.step)} ${fmt(a.stop)}` : ".op");
  }
  lines.push(".end", "");
  return lines.join("\n");
}

/** Contents of the per-run .spiceinit: PDK settings and simulator plug-ins. */
export function buildInit(pdk: Pdk, pluginPaths: string[]): string {
  const lines = ["* generated by latchworks", "set filetype=binary", ...pdk.simulator.ngspice.init];
  for (const p of pluginPaths) lines.push(`osdi '${p.replace(/\\/g, "/")}'`);
  return lines.join("\n") + "\n";
}

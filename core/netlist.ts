// Circuit (PDK-agnostic) + PDK package -> ngspice netlist and init file.
// Pure: runs in the UI and in Node.

import { evalExpr, fmt } from "./expr.ts";
import { findDevice, type Pdk } from "./pdk.ts";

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
  source: "voltage";
  conn: { p: string; n: string };
  dc?: Value;
  pulse?: { v1: Value; v2: Value; delay: number; rise: number; fall: number; width: number; period: number };
}

export interface BlockInstance {
  id: string;
  /** Name of a subcircuit in Circuit.subcircuits. */
  block: string;
  /** Nets, in the order of the subcircuit's ports. */
  nets: string[];
}

export type Instance = DeviceInstance | SourceInstance | BlockInstance;

export interface Subcircuit {
  name: string;
  ports: string[];
  instances: (DeviceInstance | BlockInstance)[];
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
  /**
   * What the simulator writes to the result file. "nets" keeps the voltage of every net
   * of the top level and the current of every source; "all" also keeps every node inside
   * every device model and block. Default: "nets" for transient and operating-point runs
   * (several times less data on PDKs whose device models have internal nodes), "all" otherwise.
   */
  save?: "nets" | "all";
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
  const head = `V${inst.id} ${net(inst.conn.p)} ${net(inst.conn.n)}`;
  if (inst.pulse) {
    const p = inst.pulse;
    const v = [resolveValue(p.v1, pdk), resolveValue(p.v2, pdk), p.delay, p.rise, p.fall, p.width, p.period];
    return `${head} pulse(${v.map(fmt).join(" ")})`;
  }
  return `${head} dc ${fmt(resolveValue(inst.dc ?? 0, pdk))}`;
}

function instanceLine(inst: Instance, pdk: Pdk, net: (n: string) => string): string {
  if ("source" in inst) return sourceLine(inst, pdk, net);
  if ("block" in inst) return `X${inst.id} ${inst.nets.map(net).join(" ")} ${inst.block}`;
  return deviceLine(inst, pdk, net);
}

/** `.save` lines for the top-level nets and source currents, a few per line. */
function saveLines(circuit: Circuit, net: (n: string) => string): string[] {
  const names = new Set<string>();
  for (const inst of circuit.instances) {
    const nets = "block" in inst ? inst.nets : Object.values(inst.conn);
    for (const n of nets) if (net(n) !== "0") names.add(`v(${net(n)})`);
    if ("source" in inst) names.add(`i(V${inst.id})`);
  }
  const all = [...names];
  const lines: string[] = [];
  for (let i = 0; i < all.length; i += 12) lines.push(`.save ${all.slice(i, i + 12).join(" ")}`);
  return lines;
}

export function buildNetlist(circuit: Circuit, pdk: Pdk, opts: NetlistOptions = {}): string {
  const sim = pdk.simulator.ngspice;
  const cornerId = opts.corner ?? sim.defaultCorner;
  const corner = sim.corners[cornerId];
  if (!corner) throw new Error(`PDK "${pdk.id}" has no corner "${cornerId}"`);
  const net = (n: string) => (n === circuit.ground ? "0" : n);

  const lines = [`* ${circuit.name} | ${pdk.id} ${pdk.version} | corner ${cornerId}`];
  for (const l of corner.lines) lines.push(opts.modelsDir ? l.replaceAll("{models}", opts.modelsDir) : l);
  lines.push(`.temp ${fmt(opts.temperature ?? sim.temperature.default)}`);
  const globals = (circuit.globals ?? []).filter((g) => g !== circuit.ground);
  if (globals.length) lines.push(`.global ${globals.join(" ")}`);
  for (const sub of circuit.subcircuits ?? []) {
    lines.push(`.subckt ${sub.name} ${sub.ports.join(" ")}`);
    for (const inst of sub.instances) lines.push(instanceLine(inst, pdk, net));
    lines.push(`.ends ${sub.name}`);
  }
  for (const inst of circuit.instances) lines.push(instanceLine(inst, pdk, net));
  if ((opts.save ?? (circuit.analyses.every((a) => a.type === "tran" || a.type === "op") ? "nets" : "all")) === "nets") lines.push(...saveLines(circuit, net));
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

// Fast event-driven digital/analog co-simulation of a mapped gate-level netlist in ngspice's XSPICE
// (`digital.cm`): every Liberty cell becomes an event-driven primitive (a native gate, a `d_lut`
// from its boolean `function`, `d_dff` / `d_dlatch` for its `ff` / `latch` group, a latch and a gate
// for an integrated clock-gating cell, `d_pullup` / `d_pulldown` for a tie cell) with its delays
// from the Liberty tables, and the ports cross into the analog circuit through `adc_bridge` and
// `dac_bridge` (thresholds and levels from the supply, ratiometric when the supply pins are given).
// Nothing is named after a cell: a cell is what its Liberty says it is.
//
// Pure: no Node or DOM imports, no PDK names, only `Math`. Deterministic: every order by name.

import type { StaNetlist } from "./digital-sta.ts";
import type { LibertyCell, LibertyLibrary, LibertyPin, LibertyTable } from "./macro-char.ts";
import { cmp } from "./digital-util.ts";

// =====================================================================================
// Liberty boolean functions
// =====================================================================================

export type LibertyBoolExpr =
  | { k: "const"; v: 0 | 1 }
  | { k: "var"; name: string }
  | { k: "not"; a: LibertyBoolExpr }
  | { k: "and" | "or" | "xor"; a: LibertyBoolExpr; b: LibertyBoolExpr };

const IDENT = /[A-Za-z_][A-Za-z0-9_.[\]$]*/y;

/**
 * Parses a Liberty `function` (or `next_state`, `clocked_on`, `clear` ...): `!` and a postfix `'`
 * invert, then `^` (XOR), then AND (`&`, `*` or two terms side by side), then OR (`|`, `+`), with
 * parentheses and the constants `0` and `1`. Throws on anything else, saying where.
 */
export function parseLibertyBool(text: string): LibertyBoolExpr {
  const src = text.replace(/^\s*"|"\s*$/g, "");
  let i = 0;
  const ws = () => {
    while (i < src.length && /\s/.test(src[i])) i++;
  };
  const err = (what: string): never => {
    throw new Error(`Cannot read the Liberty function "${src}": ${what} at character ${i + 1}. Write it with ! ' & * | + ^ ( ) 0 1 and pin names.`);
  };
  const startsPrimary = () => {
    ws();
    const c = src[i];
    return c !== undefined && (c === "(" || c === "!" || c === "0" || c === "1" || /[A-Za-z_]/.test(c));
  };
  const primary = (): LibertyBoolExpr => {
    ws();
    const c = src[i];
    let e: LibertyBoolExpr;
    if (c === "!") {
      i++;
      e = { k: "not", a: primary() };
      return postfix(e);
    }
    if (c === "(") {
      i++;
      e = or();
      ws();
      if (src[i] !== ")") err("a missing )");
      i++;
    } else if (c === "0" || c === "1") {
      i++;
      e = { k: "const", v: c === "1" ? 1 : 0 };
    } else {
      IDENT.lastIndex = i;
      const m = IDENT.exec(src);
      if (!m) return err(c === undefined ? "an unexpected end" : `an unexpected "${c}"`);
      i += m[0].length;
      e = { k: "var", name: m[0] };
    }
    return postfix(e);
  };
  const postfix = (e: LibertyBoolExpr): LibertyBoolExpr => {
    ws();
    while (src[i] === "'") {
      i++;
      e = { k: "not", a: e };
      ws();
    }
    return e;
  };
  const xor = (): LibertyBoolExpr => {
    let a = primary();
    for (;;) {
      ws();
      if (src[i] !== "^") return a;
      i++;
      a = { k: "xor", a, b: primary() };
    }
  };
  const and = (): LibertyBoolExpr => {
    let a = xor();
    for (;;) {
      ws();
      const c = src[i];
      if (c === "&" || c === "*") {
        i++;
        a = { k: "and", a, b: xor() };
      } else if (startsPrimary()) a = { k: "and", a, b: xor() };
      else return a;
    }
  };
  const or = (): LibertyBoolExpr => {
    let a = and();
    for (;;) {
      ws();
      const c = src[i];
      if (c !== "|" && c !== "+") return a;
      i++;
      a = { k: "or", a, b: and() };
    }
  };
  ws();
  if (i >= src.length) err("an empty function");
  const e = or();
  ws();
  if (i < src.length) err(`an unexpected "${src[i]}"`);
  return e;
}

/** The variables a function reads, in the order they first appear. */
export function libertyBoolVars(expr: string | LibertyBoolExpr): string[] {
  const e = typeof expr === "string" ? parseLibertyBool(expr) : expr;
  const out: string[] = [];
  const walk = (x: LibertyBoolExpr) => {
    if (x.k === "var") {
      if (!out.includes(x.name)) out.push(x.name);
    } else if (x.k === "not") walk(x.a);
    else if (x.k !== "const") {
      walk(x.a);
      walk(x.b);
    }
  };
  walk(e);
  return out;
}

/** Evaluates a Liberty function for the given values (a variable it reads but `vars` lacks throws). */
export function evalLibertyBool(expr: string | LibertyBoolExpr, vars: Record<string, boolean | 0 | 1>): boolean {
  const e = typeof expr === "string" ? parseLibertyBool(expr) : expr;
  const ev = (x: LibertyBoolExpr): boolean => {
    switch (x.k) {
      case "const":
        return x.v === 1;
      case "var": {
        if (!Object.prototype.hasOwnProperty.call(vars, x.name)) throw new Error(`The function reads ${x.name}, which has no value. Give every pin the function names.`);
        return !!vars[x.name];
      }
      case "not":
        return !ev(x.a);
      case "and":
        return ev(x.a) && ev(x.b);
      case "or":
        return ev(x.a) || ev(x.b);
      case "xor":
        return ev(x.a) !== ev(x.b);
    }
  };
  return ev(e);
}

/** The truth table of a function over `inputs` as XSPICE `d_lut` writes it: entry k has input j at bit j of k (the first input least significant). */
export function libertyTruthTable(expr: string | LibertyBoolExpr, inputs: string[]): string {
  const e = typeof expr === "string" ? parseLibertyBool(expr) : expr;
  let out = "";
  const vars: Record<string, boolean> = {};
  for (let k = 0; k < 1 << inputs.length; k++) {
    for (let j = 0; j < inputs.length; j++) vars[inputs[j]] = ((k >> j) & 1) === 1;
    out += evalLibertyBool(e, vars) ? "1" : "0";
  }
  return out;
}

// =====================================================================================
// The XSPICE subcircuit
// =====================================================================================

export interface XspiceCosimOptions {
  /** Subcircuit name (default the netlist's). */
  name?: string;
  /** The Liberty to map with when the caller (the hardener) has none of its own to pass. */
  liberty?: LibertyLibrary | LibertyLibrary[];
  /** Supply and ground levels, V (default the Liberty's `nom_voltage`, else 1.8, and 0). */
  vdd?: number;
  vss?: number;
  /** An input reads 0 below and 1 above these fractions of the supply (default 0.3 and 0.7). */
  inLowFraction?: number;
  inHighFraction?: number;
  /** Output edge times, ns (default the driving cell's transition at the nominal point, else 0.1). */
  outRiseNs?: number;
  outFallNs?: number;
  /** The nominal point the Liberty delay tables are read at: input transition (ns) and load (pF) (default 0.1 ns, 0.005 pF). */
  slewNs?: number;
  loadPf?: number;
  /** Delays per instance (ns) instead of the Liberty's, e.g. from SDF. */
  instanceDelaysNs?: Record<string, { rise: number; fall: number }>;
  /** Cells with no logic, left out: taps, end caps, fillers, decaps, antenna diodes. */
  physicalCells?: string[];
  /** Pins of the supply and ground: the bridges then follow them (thresholds and levels as fractions of the supply). */
  supplyPorts?: { power: string; ground: string };
  /** More pins at the end of the subcircuit, unconnected inside (the isolation rings' ties). */
  extraPorts?: string[];
  /** The least delay any primitive gets, ns (XSPICE refuses zero; default 0.001). */
  minDelayNs?: number;
}

export interface XspiceCosimResult {
  name: string;
  /** The subcircuit text, `.subckt` to `.ends`, with its models inside. */
  subckt: string;
  /** Its pins, in order. */
  pins: string[];
  /** Netlist port to subcircuit pin (bus bits `a[3]` become `a_3`). */
  portMap: Record<string, string>;
  inputs: string[];
  outputs: string[];
  counts: { instances: number; skipped: number; gates: number; luts: number; flops: number; latches: number; clockGates: number; ties: number; models: number };
  skippedInstances: string[];
  warnings: string[];
}

const num = (v: number) => Number(v.toPrecision(5)).toString();
const san = (s: string) => s.replace(/[^A-Za-z0-9_]/g, "_").replace(/^([^A-Za-z_])/, "_$1");
const CONST_NET: Record<string, 0 | 1> = { "1'b0": 0, "1'b1": 1, "1'h0": 0, "1'h1": 1 };

/** Seconds per Liberty time unit ("1ns", "10ps"). */
function timeUnitSeconds(u: string | undefined): number {
  const m = /^\s*([0-9.eE+-]*)\s*(s|ms|us|ns|ps|fs)\s*$/.exec(u ?? "1ns");
  if (!m) return 1e-9;
  const k = m[1] ? Number(m[1]) : 1;
  return k * ({ s: 1, ms: 1e-3, us: 1e-6, ns: 1e-9, ps: 1e-12, fs: 1e-15 } as Record<string, number>)[m[2]];
}

/** Capacitance unit in farads from `capacitive_load_unit (1, pf)`. */
function capUnitFarads(u: [number, string] | undefined): number {
  const [k, unit] = u ?? [1, "pf"];
  return k * ({ f: 1, mf: 1e-3, uf: 1e-6, nf: 1e-9, pf: 1e-12, ff: 1e-15 } as Record<string, number>)[String(unit).toLowerCase()] || 1e-12;
}

/** Linear interpolation (and extrapolation at the ends) of a Liberty table at (index1, index2). */
export function libertyTableAt(t: LibertyTable | undefined, x1: number, x2: number): number | undefined {
  if (!t || !t.values?.length) return undefined;
  const along = (idx: number[], x: number): [number, number, number] => {
    if (idx.length < 2) return [0, 0, 0];
    let k = 0;
    while (k < idx.length - 2 && x > idx[k + 1]) k++;
    const span = idx[k + 1] - idx[k];
    return [k, k + 1, span ? (x - idx[k]) / span : 0];
  };
  const [r0, r1, fr] = along(t.index1 ?? [], x1);
  const [c0, c1, fc] = along(t.index2 ?? [], x2);
  const v = (r: number, c: number) => t.values[Math.min(r, t.values.length - 1)]?.[Math.min(c, (t.values[0]?.length ?? 1) - 1)] ?? 0;
  const a = v(r0, c0) + (v(r0, c1) - v(r0, c0)) * fc;
  const b = v(r1, c0) + (v(r1, c1) - v(r1, c0)) * fc;
  return a + (b - a) * fr;
}

/** A refused cell or net: what is wrong and what to do. */
function refuse(what: string, fix: string): never {
  throw new Error(`${what} ${fix}`);
}

/**
 * Compiles a mapped gate-level netlist into one self-contained ngspice XSPICE `.subckt`: an
 * `adc_bridge` on the signal inputs, a `dac_bridge` on every signal output, every logic cell as an
 * event-driven primitive with its Liberty delays, the physical-only cells left out. A cell or net it
 * cannot model (no function, a function over pins the cell lacks, an undriven net, a net with two
 * drivers, a cell missing from the Liberty) throws with what to do; nothing is dropped silently.
 */
export function emitXspiceDigitalSubckt(netlist: StaNetlist, liberty: LibertyLibrary | LibertyLibrary[], opts: XspiceCosimOptions = {}): XspiceCosimResult {
  const libs = Array.isArray(liberty) ? liberty : [liberty];
  if (!libs.length) refuse(`No Liberty library was given for ${netlist.name}'s XSPICE model.`, "Pass the standard-cell library's Liberty (the typical corner).");
  const lib0 = libs[0];
  const cells = new Map<string, LibertyCell>();
  for (const l of libs) for (const c of l.cells) if (!cells.has(c.name)) cells.set(c.name, c);
  const tUnit = timeUnitSeconds(lib0.timeUnit);
  const cUnit = capUnitFarads(lib0.capacitiveLoadUnit);
  const vdd = opts.vdd ?? (lib0.nomVoltage > 0 ? lib0.nomVoltage : 1.8);
  const vss = opts.vss ?? 0;
  const lo = opts.inLowFraction ?? 0.3, hi = opts.inHighFraction ?? 0.7;
  if (!(lo > 0 && hi < 1 && lo < hi)) refuse(`The input thresholds ${lo} and ${hi} are not fractions of the supply with low under high.`, "Give inLowFraction and inHighFraction between 0 and 1, low first (0.3 and 0.7 are usual).");
  const slew = (opts.slewNs ?? 0.1) * 1e-9 / tUnit;
  const load = (opts.loadPf ?? 0.005) * 1e-12 / cUnit;
  const minDelay = (opts.minDelayNs ?? 0.001) * 1e-9;
  const physical = new Set(opts.physicalCells ?? []);
  const name = san(opts.name ?? netlist.name);
  const warnings: string[] = [];
  const counts = { instances: 0, skipped: 0, gates: 0, luts: 0, flops: 0, latches: 0, clockGates: 0, ties: 0, models: 0 };
  const skippedInstances: string[] = [];

  // ---- event nodes: one per net, named apart ----
  const nodeOf = new Map<string, string>();
  const usedNodes = new Set<string>();
  const freshNode = (base: string) => {
    let n = `d_${san(base)}`;
    if (usedNodes.has(n)) {
      let k = 1;
      while (usedNodes.has(`${n}_${k}`)) k++;
      n = `${n}_${k}`;
    }
    usedNodes.add(n);
    return n;
  };
  const node = (net: string) => {
    let n = nodeOf.get(net);
    if (!n) nodeOf.set(net, (n = freshNode(net)));
    return n;
  };

  // ---- models, shared by their text ----
  const models = new Map<string, string>();
  const modelLines: string[] = [];
  const model = (kind: string, base: string, params: string) => {
    const key = `${kind}(${params})`;
    let m = models.get(key);
    if (!m) {
      m = `m_${san(base)}`;
      if ([...models.values()].includes(m)) {
        let k = 1;
        while ([...models.values()].includes(`${m}_${k}`)) k++;
        m = `${m}_${k}`;
      }
      models.set(key, m);
      modelLines.push(`.model ${m} ${kind}(${params})`);
    }
    return m;
  };
  const lines: string[] = [];
  const usedA = new Set<string>();
  const aName = (base: string) => {
    let n = `a_${san(base)}`;
    if (usedA.has(n)) {
      let k = 1;
      while (usedA.has(`${n}_${k}`)) k++;
      n = `${n}_${k}`;
    }
    usedA.add(n);
    return n;
  };
  const sec = (v: number) => num(Math.max(minDelay, v));

  // constants: one pull-up and one pull-down node, made when needed
  const constNode: Partial<Record<0 | 1, string>> = {};
  const tie = (v: 0 | 1, into?: string): string => {
    if (!into && constNode[v]) return constNode[v]!;
    const out = into ?? freshNode(v ? "const1" : "const0");
    lines.push(`${aName(v ? "tie_hi" : "tie_lo")} ${out} ${model(v ? "d_pullup" : "d_pulldown", v ? "pullup" : "pulldown", "load=1e-15")}`);
    counts.ties++;
    if (!into) constNode[v] = out;
    return out;
  };

  // ---- gates from truth tables ----
  const nativeOf = (table: string, n: number): string | null => {
    const size = 1 << n;
    if (n === 1) return table === "10" ? "d_inverter" : table === "01" ? "d_buffer" : null;
    const all = (f: (k: number) => boolean) => Array.from({ length: size }, (_, k) => (f(k) ? "1" : "0")).join("");
    const and = all((k) => k === size - 1), or = all((k) => k !== 0);
    const inv = (t: string) => t.replace(/[01]/g, (c) => (c === "1" ? "0" : "1"));
    if (table === and) return "d_and";
    if (table === inv(and)) return "d_nand";
    if (table === or) return "d_or";
    if (table === inv(or)) return "d_nor";
    if (n === 2) {
      if (table === "0110") return "d_xor";
      if (table === "1001") return "d_xnor";
    }
    return null;
  };
  /** A gate computing `table` over `ins` into `out`. Returns the A line written. */
  const gate = (inst: string, cellName: string, label: string, table: string, ins: string[], out: string, rise: number, fall: number, inLoadF: number) => {
    const native = nativeOf(table, ins.length);
    const delays = `rise_delay=${sec(rise)} fall_delay=${sec(fall)} input_load=${num(inLoadF)}`;
    if (native) {
      const m = model(native, `${cellName}_${label}`, delays);
      lines.push(native === "d_inverter" || native === "d_buffer" ? `${aName(`${inst}_${label}`)} ${ins[0]} ${out} ${m}` : `${aName(`${inst}_${label}`)} [${ins.join(" ")}] ${out} ${m}`);
      counts.gates++;
    } else {
      const m = model("d_lut", `${cellName}_${label}`, `${delays} table_values="${table}"`);
      lines.push(`${aName(`${inst}_${label}`)} [${ins.join(" ")}] ${out} ${m}`);
      counts.luts++;
    }
  };
  /**
   * The node of a function over named nodes: the node itself when the function is one variable, a
   * constant's node, or a fresh node driven by a gate (with the least delay: the cell's own delay
   * is on the element it feeds).
   */
  const exprNode = (inst: string, cellName: string, label: string, text: string, vars: Map<string, string>): string => {
    const e = parseLibertyBool(text);
    const names = libertyBoolVars(e);
    const unknown = names.filter((v) => !vars.has(v));
    if (unknown.length) refuse(`${cellName} (${inst}): its ${label} "${text}" reads ${unknown.join(", ")}, which is not a pin of the cell.`, "Correct the cell's Liberty, or list the cell in physicalCells if it has no logic.");
    if (e.k === "var") return vars.get(e.name)!;
    if (!names.length) return tie(evalLibertyBool(e, {}) ? 1 : 0);
    const table = libertyTruthTable(e, names);
    if (/^0+$/.test(table) || /^1+$/.test(table)) return tie(table[0] === "1" ? 1 : 0);
    const out = freshNode(`${inst}_${label}`);
    gate(inst, cellName, label, table, names.map((v) => vars.get(v)!), out, 0, 0, 1e-15);
    return out;
  };

  // ---- ports ----
  const portMap: Record<string, string> = {};
  const pinNames = new Set<string>();
  const pinOf = (p: string) => {
    let n = san(p.replace(/\[(\d+)\]$/, "_$1"));
    if (pinNames.has(n.toLowerCase())) {
      let k = 1;
      while (pinNames.has(`${n}_${k}`.toLowerCase())) k++;
      n = `${n}_${k}`;
    }
    pinNames.add(n.toLowerCase());
    return n;
  };
  const signal = netlist.ports.filter((p) => p.use !== "power" && p.use !== "ground");
  const inputs: { port: string; pin: string; net: string }[] = [];
  const outputs: { port: string; pin: string; net: string }[] = [];
  for (const p of signal) {
    const pin = pinOf(p.name);
    portMap[p.name] = pin;
    (p.direction === "input" ? inputs : outputs).push({ port: p.name, pin, net: p.net ?? p.name });
  }
  const supply = opts.supplyPorts ? { power: pinOf(opts.supplyPorts.power), ground: pinOf(opts.supplyPorts.ground) } : null;
  if (supply && opts.supplyPorts) {
    portMap[opts.supplyPorts.power] = supply.power;
    portMap[opts.supplyPorts.ground] = supply.ground;
  }
  const extra = (opts.extraPorts ?? []).filter((p) => !(p in portMap)).map((p) => (portMap[p] = pinOf(p)));

  // ---- drivers ----
  const driver = new Map<string, string>();
  const drive = (net: string, by: string) => {
    const was = driver.get(net);
    if (was) refuse(`Net ${net} of ${netlist.name} is driven by both ${was} and ${by}.`, "Fix the netlist so every net has one driver (a wired-OR or tri-state bus cannot be modelled event-driven).");
    driver.set(net, by);
  };
  for (const i of inputs) drive(i.net, `input ${i.port}`);

  // ---- cells ----
  const insts = [...netlist.instances].sort((a, b) => cmp(a.name, b.name));
  const cellIns = (c: LibertyCell) => c.pins.filter((p) => p.direction === "input" && !p.pgType);
  const cellOuts = (c: LibertyCell) => c.pins.filter((p) => (p.direction === "output" || p.direction === "inout") && !p.pgType);
  type Plan = { inst: (typeof insts)[number]; cell: LibertyCell };
  const plans: Plan[] = [];
  for (const inst of insts) {
    if (physical.has(inst.cell)) {
      counts.skipped++;
      skippedInstances.push(inst.name);
      continue;
    }
    const cell = cells.get(inst.cell);
    if (!cell) {
      if (!Object.keys(inst.pins).length) {
        counts.skipped++;
        skippedInstances.push(inst.name);
        continue;
      }
      refuse(`${inst.name} is a ${inst.cell}, which the Liberty does not have, so its logic cannot be modelled.`, `Give the library's Liberty with ${inst.cell} in it, or list ${inst.cell} in physicalCells if it has no logic.`);
    }
    if (!cellOuts(cell).length) {
      // no output: a tap, end cap, filler, decap or antenna diode
      counts.skipped++;
      skippedInstances.push(inst.name);
      continue;
    }
    for (const o of cellOuts(cell)) {
      const net = inst.pins[o.name];
      if (net !== undefined && !(net in CONST_NET)) drive(net, `${inst.name}/${o.name}`);
    }
    plans.push({ inst, cell });
  }
  // every input of every cell, and every output port, must have a driver
  const source = (net: string, who: string): string => {
    if (net in CONST_NET) return tie(CONST_NET[net]);
    if (!driver.has(net)) refuse(`Net ${net} (${who}) of ${netlist.name} has no driver.`, "Tie it to a constant or drive it from a port or a cell, then write the model again.");
    return node(net);
  };

  const inLoad = (p: LibertyPin | undefined) => Math.max(1e-16, (p?.capacitance ?? 0.001) * cUnit);
  const arcDelay = (pin: LibertyPin, types: (t: string | undefined) => boolean): { rise: number; fall: number } | null => {
    let rise = -1, fall = -1;
    for (const t of pin.timing) {
      if (!types(t.timingType)) continue;
      const r = libertyTableAt(t.cellRise, slew, load), f = libertyTableAt(t.cellFall, slew, load);
      if (r !== undefined) rise = Math.max(rise, r);
      if (f !== undefined) fall = Math.max(fall, f);
    }
    if (rise < 0 && fall < 0) return null;
    return { rise: Math.max(rise, 0) * tUnit || Math.max(fall, 0) * tUnit, fall: Math.max(fall, 0) * tUnit || Math.max(rise, 0) * tUnit };
  };
  const combinational = (t: string | undefined) => !t || /^combinational/.test(t);
  const edge = (t: string | undefined) => t === "rising_edge" || t === "falling_edge" || !t;
  const delaysOf = (inst: string, pin: LibertyPin, types: (t: string | undefined) => boolean) => {
    const o = opts.instanceDelaysNs?.[inst];
    if (o) return { rise: o.rise * 1e-9, fall: o.fall * 1e-9 };
    return arcDelay(pin, types) ?? { rise: minDelay, fall: minDelay };
  };
  const transitionOf = new Map<string, { rise: number; fall: number }>();

  for (const { inst, cell } of plans) {
    counts.instances++;
    const vars = new Map<string, string>();
    for (const p of cellIns(cell)) {
      const net = inst.pins[p.name];
      if (net === undefined) refuse(`${inst.name} (${cell.name}) has input ${p.name} unconnected.`, `Tie ${inst.name}/${p.name} to a net or a constant, then write the model again.`);
      vars.set(p.name, source(net, `${inst.name}/${p.name}`));
    }
    const outNet = (o: LibertyPin) => {
      const net = inst.pins[o.name];
      if (net === undefined || net in CONST_NET) return freshNode(`${inst.name}_${o.name}_nc`);
      return node(net);
    };
    const avgIn = cellIns(cell).length ? Math.max(...cellIns(cell).map(inLoad)) : 1e-15;
    const noteTransition = (o: LibertyPin) => {
      const net = inst.pins[o.name];
      if (net === undefined) return;
      let rise = 0, fall = 0;
      for (const t of o.timing) {
        rise = Math.max(rise, libertyTableAt(t.riseTransition, slew, load) ?? 0);
        fall = Math.max(fall, libertyTableAt(t.fallTransition, slew, load) ?? 0);
      }
      if (rise || fall) transitionOf.set(net, { rise: (rise || fall) * tUnit, fall: (fall || rise) * tUnit });
    };

    if (cell.clockGatingIntegratedCell) {
      // ---- integrated clock gate: a latch on the enable, a gate on the clock ----
      const m = /^(latch|none)_(posedge|negedge)(?:_(precontrol|postcontrol))?/.exec(cell.clockGatingIntegratedCell);
      if (!m) refuse(`${cell.name} is a clock gate of type "${cell.clockGatingIntegratedCell}", which the model does not know.`, "Use a latch_posedge / latch_negedge / none_posedge / none_negedge clock gate (with _precontrol or _postcontrol), or keep it out of the design.");
      const [, kind, pol, control] = m;
      const clkPin = cellIns(cell).find((p) => p.clockGateClockPin) ?? cellIns(cell).find((p) => p.clock);
      const enPins = cellIns(cell).filter((p) => p.clockGateEnablePin);
      const tePins = cellIns(cell).filter((p) => p.clockGateTestPin);
      const outPin = cellOuts(cell).find((p) => p.clockGateOutPin) ?? cellOuts(cell)[0];
      if (!clkPin || !enPins.length) refuse(`${cell.name} is a clock gate without a clock_gate_clock_pin and a clock_gate_enable_pin.`, "Mark its clock and enable pins in the Liberty (clock_gate_clock_pin, clock_gate_enable_pin).");
      const before = control === "postcontrol" ? enPins : [...enPins, ...tePins];
      const en = exprNode(inst.name, cell.name, "en", before.map((p) => p.name).join(" | "), vars);
      const clk = vars.get(clkPin.name)!;
      let q = en;
      if (kind === "latch") {
        // transparent while the clock is low (posedge) or high (negedge)
        const le = pol === "posedge" ? exprNode(inst.name, cell.name, "clkn", `!${clkPin.name}`, vars) : clk;
        q = freshNode(`${inst.name}_q`);
        lines.push(`${aName(`${inst.name}_latch`)} ${en} ${le} NULL NULL ${q} NULL ${model("d_dlatch", `${cell.name}_latch`, `data_delay=${sec(0)} enable_delay=${sec(0)} set_delay=${sec(0)} reset_delay=${sec(0)} rise_delay=${sec(0)} fall_delay=${sec(0)}`)}`);
        counts.latches++;
      }
      if (control === "postcontrol" && tePins.length) {
        const qv = new Map([...vars, ["__Q", q]]);
        q = exprNode(inst.name, cell.name, "qt", ["__Q", ...tePins.map((p) => p.name)].join(" | "), qv);
      }
      const d = delaysOf(inst.name, outPin, (t) => combinational(t) || edge(t));
      const table = pol === "posedge" ? "0001" : "1101"; // inputs [CLK, Q]: CLK & Q, or CLK | !Q
      gate(inst.name, cell.name, "gclk", table, [clk, q], outNet(outPin), d.rise, d.fall, avgIn);
      noteTransition(outPin);
      counts.clockGates++;
      continue;
    }

    const state = cell.ff ?? cell.latch;
    if (state) {
      // ---- flip-flop or latch ----
      const [iq, iqn] = state.vars;
      const outs = cellOuts(cell);
      const fnOf = (o: LibertyPin) => {
        if (!o.function) refuse(`${cell.name} has output ${o.name} with no function.`, "Give the pin its Liberty function (IQ or IQN of the state group).");
        return parseLibertyBool(o.function);
      };
      let qNode: string | null = null, qnNode: string | null = null;
      const direct = new Set<string>();
      for (const o of outs) {
        const f = fnOf(o);
        const net = inst.pins[o.name];
        if (net === undefined || net in CONST_NET) continue;
        if (f.k === "var" && f.name === iq && !qNode) {
          qNode = node(net);
          direct.add(o.name);
        } else if (f.k === "var" && f.name === iqn && !qnNode) {
          qnNode = node(net);
          direct.add(o.name);
        }
      }
      const needQ = outs.some((o) => !direct.has(o.name) && inst.pins[o.name] !== undefined);
      if (needQ) {
        qNode ??= freshNode(`${inst.name}_iq`);
        qnNode ??= freshNode(`${inst.name}_iqn`);
      }
      const set = state.preset ? exprNode(inst.name, cell.name, "preset", state.preset, vars) : "NULL";
      const reset = state.clear ? exprNode(inst.name, cell.name, "clear", state.clear, vars) : "NULL";
      const qPin = outs.find((o) => direct.has(o.name)) ?? outs[0];
      if (cell.ff) {
        const clk = exprNode(inst.name, cell.name, "clk", cell.ff.clockedOn, vars);
        const data = exprNode(inst.name, cell.name, "d", cell.ff.nextState, vars);
        const d = delaysOf(inst.name, qPin, edge);
        const sr = arcDelay(qPin, (t) => t === "clear" || t === "preset");
        const params = `clk_delay=${sec(0)} set_delay=${sec(sr ? Math.max(sr.rise, sr.fall) : d.rise)} reset_delay=${sec(sr ? Math.max(sr.rise, sr.fall) : d.fall)} rise_delay=${sec(d.rise)} fall_delay=${sec(d.fall)} data_load=${num(avgIn)} clk_load=${num(avgIn)}`;
        lines.push(`${aName(inst.name)} ${data} ${clk} ${set} ${reset} ${qNode ?? "NULL"} ${qnNode ?? "NULL"} ${model("d_dff", cell.name, params)}`);
        counts.flops++;
      } else {
        const en = exprNode(inst.name, cell.name, "en", cell.latch!.enable, vars);
        const data = exprNode(inst.name, cell.name, "d", cell.latch!.dataIn, vars);
        const d = delaysOf(inst.name, qPin, (t) => combinational(t) || edge(t));
        const params = `data_delay=${sec(0)} enable_delay=${sec(0)} set_delay=${sec(d.rise)} reset_delay=${sec(d.fall)} rise_delay=${sec(d.rise)} fall_delay=${sec(d.fall)} data_load=${num(avgIn)} enable_load=${num(avgIn)}`;
        lines.push(`${aName(inst.name)} ${data} ${en} ${set} ${reset} ${qNode ?? "NULL"} ${qnNode ?? "NULL"} ${model("d_dlatch", cell.name, params)}`);
        counts.latches++;
      }
      // outputs that are other functions of the state (and the inputs)
      const sv = new Map([...vars, ...(qNode ? [[iq, qNode] as [string, string]] : []), ...(qnNode && iqn ? [[iqn, qnNode] as [string, string]] : [])]);
      for (const o of outs) {
        noteTransition(o);
        if (direct.has(o.name) || inst.pins[o.name] === undefined) continue;
        const f = fnOf(o);
        const names = libertyBoolVars(f);
        const unknown = names.filter((v) => !sv.has(v));
        if (unknown.length) refuse(`${cell.name} output ${o.name} = "${o.function}" reads ${unknown.join(", ")}, which is neither a pin nor the state.`, "Correct the cell's Liberty function.");
        const net = inst.pins[o.name];
        if (net in CONST_NET) continue;
        if (!names.length) tie(evalLibertyBool(f, {}) ? 1 : 0, node(net));
        else gate(inst.name, cell.name, o.name, libertyTruthTable(f, names), names.map((v) => sv.get(v)!), node(net), minDelay, minDelay, 1e-15);
      }
      continue;
    }

    // ---- combinational: one primitive per output ----
    for (const o of cellOuts(cell)) {
      if (!o.function) refuse(`${cell.name} has output ${o.name} with no function, and no ff, latch or clock-gating group.`, `Give ${o.name} its Liberty function, or list ${cell.name} in physicalCells if it has no logic.`);
      const net = inst.pins[o.name];
      if (net === undefined || net in CONST_NET) continue;
      const f = parseLibertyBool(o.function);
      const names = libertyBoolVars(f);
      const unknown = names.filter((v) => !vars.has(v));
      if (unknown.length) refuse(`${cell.name} output ${o.name} = "${o.function}" reads ${unknown.join(", ")}, which is not an input of the cell (a state table the model does not read).`, `Model ${cell.name} with an ff or latch group, or keep it out of the design.`);
      if (names.length > 12) refuse(`${cell.name} output ${o.name} has ${names.length} inputs; a lookup table of 2^${names.length} entries is too large.`, "Map the design onto cells of at most 12 inputs.");
      if (!names.length) {
        tie(evalLibertyBool(f, {}) ? 1 : 0, node(net));
        continue;
      }
      const table = libertyTruthTable(f, names);
      const d = delaysOf(inst.name, o, combinational);
      gate(inst.name, cell.name, o.name, table, names.map((v) => vars.get(v)!), node(net), d.rise, d.fall, avgIn);
      noteTransition(o);
    }
  }

  // ---- bridges ----
  const bridges: string[] = [];
  const span = vdd - vss;
  if (inputs.length) {
    if (supply) {
      for (const i of inputs) bridges.push(`b_${i.pin}_in ${i.pin}_xin 0 V = v(${i.pin},${supply.ground})/max(v(${supply.power},${supply.ground}),1e-3)`);
      const m = model("adc_bridge", "adc", `in_low=${num(lo)} in_high=${num(hi)} rise_delay=${sec(0)} fall_delay=${sec(0)}`);
      bridges.push(`${aName("adc")} [${inputs.map((i) => `${i.pin}_xin`).join(" ")}] [${inputs.map((i) => node(i.net)).join(" ")}] ${m}`);
    } else {
      const m = model("adc_bridge", "adc", `in_low=${num(vss + lo * span)} in_high=${num(vss + hi * span)} rise_delay=${sec(0)} fall_delay=${sec(0)}`);
      bridges.push(`${aName("adc")} [${inputs.map((i) => i.pin).join(" ")}] [${inputs.map((i) => node(i.net)).join(" ")}] ${m}`);
    }
  }
  for (const o of outputs) {
    const src = source(o.net, `output ${o.port}`);
    const tr = transitionOf.get(o.net);
    const tRise = opts.outRiseNs !== undefined ? opts.outRiseNs * 1e-9 : tr?.rise ?? 1e-10;
    const tFall = opts.outFallNs !== undefined ? opts.outFallNs * 1e-9 : tr?.fall ?? 1e-10;
    const levels = supply ? "out_low=0 out_high=1 out_undef=0.5" : `out_low=${num(vss)} out_high=${num(vdd)} out_undef=${num(vss + span / 2)}`;
    const m = model("dac_bridge", "dac", `${levels} input_load=1e-15 t_rise=${sec(tRise)} t_fall=${sec(tFall)}`);
    if (supply) {
      bridges.push(`${aName(`dac_${o.pin}`)} [${src}] [${o.pin}_xout] ${m}`);
      bridges.push(`b_${o.pin}_out ${o.pin} ${supply.ground} V = v(${supply.power},${supply.ground})*v(${o.pin}_xout)`);
    } else bridges.push(`${aName(`dac_${o.pin}`)} [${src}] [${o.pin}] ${m}`);
  }
  counts.models = models.size;
  if (!outputs.length) warnings.push(`${netlist.name} has no signal output: its XSPICE model drives nothing.`);

  const ordered = signal.map((p) => portMap[p.name]);
  const allPins = [...ordered, ...(supply ? [supply.power, supply.ground] : []), ...extra];
  const head = [
    `* ${name}: event-driven XSPICE model of ${netlist.name} (${counts.instances} cells: ${counts.gates} gates, ${counts.luts} lookup tables, ${counts.flops} flip-flops, ${counts.latches} latches, ${counts.clockGates} clock gates, ${counts.ties} ties; ${counts.skipped} physical cells left out)`,
    `* Liberty ${lib0.name} at ${num(slew * tUnit * 1e9)} ns input transition, ${num(load * cUnit * 1e12)} pF load; inputs switch at ${num(lo * 100)} % / ${num(hi * 100)} % of ${supply ? `v(${supply.power},${supply.ground})` : `${num(vdd)} V`}.`,
    `* Needs ngspice's XSPICE code models (digital.cm).`,
  ];
  const wrap = (l: string) => {
    if (l.length <= 200) return [l];
    const words = l.split(" ");
    const out: string[] = [];
    let cur = "";
    for (const w of words) {
      if (cur && cur.length + 1 + w.length > 200) {
        out.push(cur);
        cur = `+ ${w}`;
      } else cur = cur ? `${cur} ${w}` : w;
    }
    if (cur) out.push(cur);
    return out;
  };
  // Each port's direction, as CDL writes it (I, O, B; P and G the supplies), for a cell made from this model.
  const dirOf = new Map<string, string>([...signal.map((p) => [portMap[p.name], p.direction === "input" ? "I" : p.direction === "inout" ? "B" : "O"] as const), ...(supply ? [[supply.power, "P"], [supply.ground, "G"]] as const : [])]);
  const pinInfo: string[] = [];
  for (let i = 0; i < allPins.length; i += 16) pinInfo.push(`*.PININFO ${allPins.slice(i, i + 16).map((p) => `${p}:${dirOf.get(p) ?? "B"}`).join(" ")}`);
  const text = [...head, ...wrap(`.subckt ${name} ${allPins.join(" ")}`), ...pinInfo, ...modelLines, ...bridges.flatMap(wrap), ...lines.flatMap(wrap), `.ends ${name}`, ""].join("\n");
  return {
    name,
    subckt: text,
    pins: allPins,
    portMap,
    inputs: inputs.map((i) => i.pin),
    outputs: outputs.map((o) => o.pin),
    counts,
    skippedInstances,
    warnings,
  };
}

// Device operating points: which simulator vectors to keep for every device of a circuit
// (at any depth of hierarchy), and how to turn them into the values shown on the drawing.
// How a PDK device is read comes from its package (PdkDevice.op); only the ideal parts
// (R, C, L and sources), which are plain SPICE elements, are described here.
// Pure: runs in the UI and in Node.

import { evalExpr } from "./expr.ts";
import type { Circuit, DeviceInstance, Instance, PassiveInstance, PortInstance, ProbeInstance, SourceInstance, Subcircuit } from "./netlist.ts";
import { findDevice, type Pdk, type PdkOp } from "./pdk.ts";

/** What a device is, for labels and for the region of operation. */
export type OpKind = "nmos" | "pmos" | "resistor" | "capacitor" | "diode" | "npn" | "pnp" | "inductor" | "vsource" | "isource";

export type Region = "cutoff" | "subthreshold" | "triode" | "saturation";

/** How one device's values are read from a result. */
export interface OpEntry {
  /** Names of the instances from the top level down: "M1", or "B1/M1" inside block B1. */
  path: string;
  kind: OpKind;
  /** PDK device id, for PDK devices. */
  device?: string;
  /** Quantity -> expression over `vars`, in display order. */
  values: [string, string][];
  /** Variable of the expressions -> simulator vector, or "0" for the ground node. */
  vars: Record<string, string>;
  units?: Record<string, string>;
}

export interface OpPlan {
  entries: OpEntry[];
  /** Vectors for `.save`. */
  save: string[];
  /** Arguments for `.probe`: devices whose pin currents are measured at their terminals. */
  probe: string[];
  /**
   * Every net of every sheet and the vector holding its voltage. `scope` is the path of
   * the block the net is drawn in ("" for the top level, "B1" or "B1/B2" inside blocks).
   */
  nets: { scope: string; net: string; vector: string }[];
}

export interface OpValues {
  path: string;
  kind: OpKind;
  device?: string;
  /** Quantities that could be read, in display order. */
  values: [string, number][];
  units?: Record<string, string>;
  region?: Region;
}

const FUNCTIONS = new Set(["int", "floor", "ceil", "min", "max", "abs"]);

/** Names an expression refers to. */
export function expressionNames(expr: string): string[] {
  const out: string[] = [];
  for (const m of expr.matchAll(/[A-Za-z_][A-Za-z_0-9]*(?![A-Za-z_0-9]|\s*\()/g)) {
    // A number such as 1e3 is not a name.
    if (m.index! > 0 && /[\d.]/.test(expr[m.index! - 1])) continue;
    if (!FUNCTIONS.has(m[0]) && !out.includes(m[0])) out.push(m[0]);
  }
  return out;
}

/**
 * The simulator's name for an element. `letter` is the first letter of its netlist line;
 * `xpath` the subcircuit instances above it ("" at the top level, else "xb1" or "xb1.xb2").
 */
export function elementName(letter: string, id: string, xpath: string): string {
  const name = `${letter}${id}`.toLowerCase();
  return xpath ? `${letter.toLowerCase()}.${xpath}.${name}` : name;
}

/**
 * Fills a package's element template. `{x}` is the path of the device's own subcircuit
 * instance ("xm1", or "xb1.xm1" inside block B1); `{element}` is the device's own element
 * when its netlist line is a plain SPICE element rather than a subcircuit.
 */
export function resolveElement(template: string, spiceLine: string, id: string, xpath: string): string {
  const letter = spiceLine.trim()[0] ?? "x";
  const x = `${xpath ? xpath + "." : ""}x${id}`.toLowerCase();
  return template.replaceAll("{x}", x).replaceAll("{element}", elementName(letter, id, xpath)).toLowerCase();
}

const IDEAL: Record<string, { kind: OpKind; letter: string; op: PdkOp }> = {
  r: { kind: "resistor", letter: "r", op: { element: "{element}", values: { v: "v_p - v_n", i: "i", p: "(v_p - v_n) * i" } } },
  c: { kind: "capacitor", letter: "c", op: { values: { v: "v_p - v_n" } } },
  l: { kind: "inductor", letter: "l", op: { element: "{element}", values: { i: "i", v: "v_p - v_n" } } },
};

function entryFor(path: string, kind: OpKind, device: string | undefined, op: PdkOp, spiceLine: string, id: string, xpath: string, pinNode: Record<string, string>, top: boolean, m = 1): { entry: OpEntry; probe: string | null } {
  const vars: Record<string, string> = {};
  const element = op.element ? resolveElement(op.element, spiceLine, id, xpath) : null;
  let probe: string | null = null;
  const values: [string, string][] = [];
  const hierSub = new Map<string, string>();
  for (const [key, expr] of Object.entries(op.values)) {
    let ok = true;
    for (const name of expressionNames(expr)) {
      if (name in vars) continue;
      const pinV = /^v_(.+)$/.exec(name);
      const pinI = /^i_(.+)$/.exec(name);
      if (pinV && pinV[1] in pinNode) vars[name] = pinNode[pinV[1]] === "0" ? "0" : `v(${pinNode[pinV[1]]})`;
      else if (pinI && op.terminals?.[pinI[1]] !== undefined) {
        if (top) {
          probe = `I(X${id})`;
          vars[name] = `i(x${id}:${op.terminals[pinI[1]]})`.toLowerCase();
        } else if (element) {
          const hc = op.hierCurrent;
          vars[name] = `@${element}[${hc?.param ?? "i"}]`;
          if (hc && (hc.sign === -1 || (hc.perM && m !== 1))) {
            const signed = hc.sign === -1 ? `(0 - ${name})` : name;
            hierSub.set(name, hc.perM && m !== 1 ? `(${signed} * ${m})` : signed);
          }
        } else ok = false;
      } else {
        const alias = Object.keys(op.elements ?? {}).find((a) => name.startsWith(a + "_"));
        if (alias) vars[name] = `@${resolveElement(op.elements![alias], spiceLine, id, xpath)}[${name.slice(alias.length + 1).toLowerCase()}]`;
        else if (element) vars[name] = `@${element}[${name.toLowerCase()}]`;
        else ok = false;
      }
    }
    if (ok) {
      let finalExpr = expr;
      for (const [n, rep] of hierSub) finalExpr = finalExpr.replace(new RegExp(`\\b${n}\\b`, "g"), rep);
      values.push([key, finalExpr]);
    }
  }
  // Drop variables only used by quantities that were left out.
  const used = new Set(values.flatMap(([, e]) => expressionNames(e)));
  for (const k of Object.keys(vars)) if (!used.has(k)) delete vars[k];
  if (probe && ![...used].some((n) => n.startsWith("i_"))) probe = null;
  return { entry: { path, kind, ...(device ? { device } : {}), values, vars, ...(op.units ? { units: op.units } : {}) }, probe };
}

/**
 * What to keep from a run to know every device's operating point. Devices whose package
 * does not say how to read them are left out.
 */
export function opPlan(circuit: Circuit, pdk: Pdk): OpPlan {
  const entries: OpEntry[] = [];
  const probe: string[] = [];
  const nets = new Map<string, { scope: string; net: string; vector: string }>();
  const subs = new Map<string, Subcircuit>((circuit.subcircuits ?? []).map((s) => [s.name, s]));
  const globals = new Set(circuit.globals ?? []);
  const isGround = (n: string) => n === circuit.ground || n === "0";

  const walk = (instances: Instance[], names: string[], xpath: string, node: (n: string) => string) => {
    const top = names.length === 0;
    const scope = names.join("/");
    const seen = (n: string) => {
      const at = node(n);
      if (at !== "0" && !nets.has(`${scope}\n${n}`)) nets.set(`${scope}\n${n}`, { scope, net: n, vector: `v(${at})` });
    };
    for (const inst of instances) {
      for (const n of "block" in inst ? inst.nets : Object.values(inst.conn)) seen(n);
      const path = [...names, inst.id].join("/");
      if ("block" in inst) {
        const sub = subs.get(inst.block);
        // A post-layout extraction (`hideInner`) is read at its ports only, as when it was SPICE text.
        if (!sub || sub.hideInner) continue;
        const x = `${xpath ? xpath + "." : ""}x${inst.id}`.toLowerCase();
        const outer = inst.nets.map(node);
        walk(sub.instances, [...names, inst.id], x, (n) => {
          if (isGround(n)) return "0";
          const port = sub.ports.indexOf(n);
          if (port >= 0) return outer[port] ?? "0";
          return globals.has(n) ? n.toLowerCase() : `${x}.${n.toLowerCase()}`;
        });
        continue;
      }
      const pinNode: Record<string, string> = {};
      for (const [pin, n] of Object.entries(inst.conn)) pinNode[pin] = node(n);
      let made: { entry: OpEntry; probe: string | null } | null = null;
      if ("device" in inst) {
        const devInst = inst as DeviceInstance;
        const dev = findDevice(pdk, devInst.device);
        const m = typeof devInst.params?.m === "number" ? devInst.params.m : 1;
        if (dev.op) made = entryFor(path, dev.kind, dev.id, dev.op, dev.spice, inst.id, xpath, pinNode, top, m);
        // Netlisted as m copies (`X<id>`, `X<id>__2`, …): the quantities in `perCopy` are summed
        // over every copy, each read from its own element, so a Monte Carlo run's per-copy
        // spread is kept; the others are the first copy's.
        if (made && dev.op && dev.multiplierCopies && m > 1 && dev.op.perCopy?.length) {
          const per = new Set(dev.op.perCopy);
          const copies = Math.round(m);
          const extra = Array.from({ length: copies - 1 }, (_, i) => entryFor(path, dev.kind, dev.id, dev.op!, dev.spice, `${inst.id}__${i + 2}`, xpath, pinNode, top, m));
          const renamed = (expr: string, k: number) => expressionNames(expr).reduce((e, n) => e.replace(new RegExp(`\\b${n}\\b`, "g"), `${n}__c${k}`), expr);
          for (const [i, x] of extra.entries()) {
            const k = i + 2;
            for (const [n, v] of Object.entries(x.entry.vars)) made.entry.vars[`${n}__c${k}`] = v;
            if (x.probe && x.probe !== made.probe) probe.push(x.probe);
          }
          made.entry.values = made.entry.values.map(([key, e]) => {
            if (!per.has(key)) return [key, e];
            const terms = [`(${e})`, ...extra.map((x, i) => {
              const ek = x.entry.values.find(([k2]) => k2 === key)?.[1];
              return ek === undefined ? null : `(${renamed(ek, i + 2)})`;
            })];
            return terms.includes(null) ? [key, `(${e}) * ${copies}`] : [key, terms.join(" + ")];
          });
          const used = new Set(made.entry.values.flatMap(([, e]) => expressionNames(e)));
          for (const k of Object.keys(made.entry.vars)) if (!used.has(k)) delete made.entry.vars[k];
        }
      } else if ("passive" in inst) {
        const ideal = IDEAL[(inst as PassiveInstance).passive];
        made = entryFor(path, ideal.kind, undefined, ideal.op, ideal.letter, inst.id, xpath, pinNode, top);
      } else if ("source" in inst) {
        const src = inst as SourceInstance;
        // A source's branch current flows from p through the source to n; `i` is what it delivers at p.
        const voltage = src.source === "voltage";
        const vars: Record<string, string> = {
          v_p: pinNode.p === "0" ? "0" : `v(${pinNode.p})`,
          v_n: pinNode.n === "0" ? "0" : `v(${pinNode.n})`,
          i: voltage ? `i(${elementName("v", src.id, xpath)})` : `@${elementName("i", src.id, xpath)}[current]`,
        };
        const values: [string, string][] = voltage
          ? [["v", "v_p - v_n"], ["i", "0 - i"], ["p", "(v_p - v_n) * (0 - i)"]]
          : [["i", "i"], ["v", "v_p - v_n"], ["p", "(v_n - v_p) * i"]];
        made = { entry: { path, kind: voltage ? "vsource" : "isource", values, vars }, probe: null };
      } else if ("probe" in inst || "port" in inst) {
        const src = inst as ProbeInstance | PortInstance;
        const vars: Record<string, string> = {
          v_p: pinNode.p === "0" ? "0" : `v(${pinNode.p})`,
          v_n: pinNode.n === "0" ? "0" : `v(${pinNode.n})`,
          i: `i(${elementName("v", src.id, xpath)})`,
        };
        made = { entry: { path, kind: "vsource", values: [["v", "v_p - v_n"], ["i", "i"]], vars }, probe: null };
      }
      if (made && made.entry.values.length) {
        entries.push(made.entry);
        if (made.probe) probe.push(made.probe);
      }
    }
  };
  walk(circuit.instances, [], "", (n) => (isGround(n) ? "0" : n.toLowerCase()));

  const save = new Set<string>();
  for (const n of nets.values()) save.add(n.vector);
  for (const e of entries) for (const v of Object.values(e.vars)) if (v !== "0") save.add(v);
  return { entries, save: [...save], probe, nets: [...nets.values()] };
}

/** Region of operation of a MOSFET from its own values, all in the device's polarity. */
export function mosRegion(v: Record<string, number>): Region | undefined {
  const { vgs, vth, vds, vdsat, id } = v;
  if (vgs === undefined || vth === undefined) return undefined;
  if (vgs < vth) {
    // Below threshold: "cutoff" when the channel carries next to nothing.
    return id !== undefined && Math.abs(id) >= CUTOFF_CURRENT ? "subthreshold" : "cutoff";
  }
  if (vds === undefined || vdsat === undefined) return undefined;
  return Math.abs(vds) < vdsat ? "triode" : "saturation";
}

/** Below threshold, a drain current under this (in amperes) counts as switched off. */
export const CUTOFF_CURRENT = 1e-9;

/**
 * Reads the operating point of every planned device. `lookup` returns the value of a
 * simulator vector (names in lower case), or undefined when the result does not have it.
 * A quantity is left out when anything it needs is missing; nothing is estimated.
 */
export function readOp(entries: OpEntry[], lookup: (vector: string) => number | undefined): OpValues[] {
  // The simulator writes a device's currents as i(@m1[id]) and its voltages as v(@m1[vgs]).
  const get = (vector: string) => (vector === "0" ? 0 : lookup(vector) ?? lookup(`i(${vector})`) ?? lookup(`v(${vector})`));
  const out: OpValues[] = [];
  for (const e of entries) {
    const vars: Record<string, number> = {};
    for (const [name, vector] of Object.entries(e.vars)) {
      const v = get(vector);
      if (v !== undefined && Number.isFinite(v)) vars[name] = v;
    }
    const values: [string, number][] = [];
    for (const [key, expr] of e.values) {
      if (!expressionNames(expr).every((n) => n in vars)) continue;
      try {
        // Not a finite number at this bias (for example a ratio with a zero current): left out.
        const v = evalExpr(expr, vars);
        if (Number.isFinite(v)) values.push([key, v]);
      } catch {
        // An expression the package got wrong reads as "not available", never as a made-up value.
      }
    }
    if (!values.length) continue;
    // Derive output resistance ro = 1/gds and intrinsic gain gm*ro for transistors when gds > 0.
    if (e.kind === "nmos" || e.kind === "pmos") {
      const map = Object.fromEntries(values);
      if (map.gds !== undefined && Math.abs(map.gds) > 1e-18 && !("ro" in map)) {
        values.push(["ro", 1 / map.gds]);
        if (map.gm !== undefined && !("gain" in map)) values.push(["gain", map.gm / map.gds]);
      }
      // Transit frequency from the package's total gate capacitance (intrinsic plus overlap).
      if (map.cgg !== undefined && Math.abs(map.cgg) > 1e-22 && map.gm !== undefined && !("ft" in map)) {
        values.push(["ft", Math.abs(map.gm) / (2 * Math.PI * Math.abs(map.cgg))]);
      }
    }
    // No fT for a bipolar from its operating point: gm / (2π (Cπ + Cμ)) leaves out the emitter
    // and collector resistances, which in a SiGe HBT (gm·RE near 1) multiply the extrinsic
    // capacitances and put it 50–60 % above the measured fT. core/rf-char.ts measures it (h21).
    const item: OpValues = { path: e.path, kind: e.kind, values, ...(e.device ? { device: e.device } : {}), ...(e.units ? { units: e.units } : {}) };
    if (e.kind === "nmos" || e.kind === "pmos") {
      const region = mosRegion(Object.fromEntries(values));
      if (region) item.region = region;
    }
    out.push(item);
  }
  return out;
}

/** Unit of a quantity, from its key: currents start with i, voltages with v, conductances with g. */
export function opUnit(key: string, units?: Record<string, string>): string {
  if (units && key in units) return units[key];
  if (key === "gm_id") return "1/V";
  if (key === "ft") return "Hz";
  if (key === "beta" || key === "gain") return "";
  if (key.startsWith("i")) return "A";
  if (key.startsWith("v")) return "V";
  if (key.startsWith("g")) return "S";
  if (key.startsWith("p")) return "W";
  if (key.startsWith("r")) return "Ω";
  if (key.startsWith("c")) return "F";
  return "";
}

/**
 * Name of a quantity as shown. P-type devices report their voltages in their own polarity
 * (source above gate), so those are named the other way round.
 */
export function opLabel(key: string, kind: OpKind): string {
  if (key === "gm_id") return "gm/id";
  if (kind === "pmos") {
    if (key === "vgs") return "vsg";
    if (key === "vds") return "vsd";
    if (key === "vth") return "|vth|";
  }
  if (kind === "pnp") {
    if (key === "vbe") return "veb";
    if (key === "vce") return "vec";
  }
  return key;
}

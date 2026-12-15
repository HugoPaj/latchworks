// Integrated digital / mixed-signal RTL-to-GDS flow and tapeout precheck.
// Pure TypeScript, zero external tools: Verilog RTL -> bit-level gate netlist on a generic
// standard-cell library -> row placement -> metal-1/2/3 channel routing -> LayoutCell -> GDSII.
// Area, timing and power are estimates scaled from the PDK's smallest gate length; the
// standard cells are abstract (rails, wells, implants, gates and pin access), so the GDS is
// a floorplan-accurate view rather than a foundry-signoff cell library.

import { parseVerilog, type ParsedVerilog } from "./verilog.ts";
import type { Pdk } from "./pdk.ts";
import { validateGds, type GdsLibrary } from "./gds.ts";
import { bboxOf, cutBox, deriveRules, exportGds, extractLayout, layoutToGds, newShapeId, runDrc, tapDistanceFor, TIE_REACH_USE, tieShapes, type DrcViolation, type LayerName, type LayoutCell, type LayoutLabel, type LayoutPin, type LayoutRect, type LvsReport } from "./layout.ts";
import { signoffChecks, unprovenDeviceReasons, type SignoffReport } from "./signoff.ts";
import { checkChipRing, checkHarnessWiring } from "./chip-ring.ts";
import { chipCore, chipFinishing, padRingSizing } from "./pad-ring.ts";
import { harnessSubmissionProblems } from "./harness-submission.ts";
import { macroGroundDomainProblem, type MacroPrecheck } from "./digital-macro.ts";
import { placedMacros } from "./layout-macro.ts";
import { densityReport, densityRules } from "./density.ts";

// ---------- standard cells ----------

export interface StdCellDef {
  name: string;
  inputs: string[];
  outputs: string[];
  /** Width in placement sites. */
  sites: number;
  /** Intrinsic delay in units of the PDK's inverter delay (tau). */
  delay: number;
  /** Sequential cells: clock-to-Q and setup, in tau. */
  setup?: number;
  sequential?: boolean;
  /** Number of transistors (for reporting). */
  transistors: number;
}

export const STD_CELLS: Record<string, StdCellDef> = {
  TIE0: { name: "TIE0", inputs: [], outputs: ["Y"], sites: 2, delay: 0, transistors: 2 },
  TIE1: { name: "TIE1", inputs: [], outputs: ["Y"], sites: 2, delay: 0, transistors: 2 },
  BUF: { name: "BUF", inputs: ["A"], outputs: ["Y"], sites: 2, delay: 1.6, transistors: 4 },
  INV: { name: "INV", inputs: ["A"], outputs: ["Y"], sites: 2, delay: 1, transistors: 2 },
  NAND2: { name: "NAND2", inputs: ["A", "B"], outputs: ["Y"], sites: 3, delay: 1.3, transistors: 4 },
  NOR2: { name: "NOR2", inputs: ["A", "B"], outputs: ["Y"], sites: 3, delay: 1.6, transistors: 4 },
  AND2: { name: "AND2", inputs: ["A", "B"], outputs: ["Y"], sites: 4, delay: 2.1, transistors: 6 },
  OR2: { name: "OR2", inputs: ["A", "B"], outputs: ["Y"], sites: 4, delay: 2.4, transistors: 6 },
  XOR2: { name: "XOR2", inputs: ["A", "B"], outputs: ["Y"], sites: 5, delay: 2.6, transistors: 10 },
  XNOR2: { name: "XNOR2", inputs: ["A", "B"], outputs: ["Y"], sites: 5, delay: 2.6, transistors: 10 },
  MUX2: { name: "MUX2", inputs: ["A", "B", "S"], outputs: ["Y"], sites: 5, delay: 2.4, transistors: 12 },
  HA: { name: "HA", inputs: ["A", "B"], outputs: ["S", "CO"], sites: 6, delay: 2.6, transistors: 14 },
  FA: { name: "FA", inputs: ["A", "B", "CI"], outputs: ["S", "CO"], sites: 9, delay: 3.2, transistors: 28 },
  DFF: { name: "DFF", inputs: ["D", "CLK"], outputs: ["Q"], sites: 10, delay: 3.5, setup: 1.8, sequential: true, transistors: 24 },
  DFFR: { name: "DFFR", inputs: ["D", "CLK", "RN"], outputs: ["Q"], sites: 12, delay: 3.8, setup: 2, sequential: true, transistors: 28 },
  DFFS: { name: "DFFS", inputs: ["D", "CLK", "SN"], outputs: ["Q"], sites: 12, delay: 3.8, setup: 2, sequential: true, transistors: 28 },
  PIN_IN: { name: "PIN_IN", inputs: [], outputs: ["P"], sites: 1, delay: 0, transistors: 0 },
  PIN_OUT: { name: "PIN_OUT", inputs: ["P"], outputs: [], sites: 1, delay: 0, transistors: 0 },
};

export interface GateInstance {
  name: string;
  type: string;
  /** Pin -> net. */
  pins: Record<string, string>;
}

// ---------- expression parser ----------

type Ast =
  | { t: "id"; name: string; hi?: number; lo?: number }
  | { t: "num"; bits: number[]; width: number }
  | { t: "un"; op: string; a: Ast }
  | { t: "bin"; op: string; a: Ast; b: Ast }
  | { t: "tern"; c: Ast; a: Ast; b: Ast }
  | { t: "cat"; parts: Ast[] }
  | { t: "rep"; n: number; a: Ast };

function tokenize(src: string): string[] {
  const out: string[] = [];
  const re = /\s*(\d*'[sS]?[bBhHdDoO][0-9a-fA-F_xXzZ?]+|\d+|[A-Za-z_]\w*|<<<|>>>|<<|>>|<=|>=|==|!=|&&|\|\||~&|~\||~\^|\^~|[~!&|^+\-*?:(){}\[\],<>%\/])/y;
  let at = 0;
  while (at < src.length) {
    if (/^\s*$/.test(src.slice(at))) break;
    re.lastIndex = at;
    const m = re.exec(src);
    if (!m) throw new Error(`Cannot read Verilog expression near "${src.slice(at, at + 12)}"`);
    out.push(m[1]);
    at = re.lastIndex;
  }
  return out;
}

function parseNumber(tok: string): { bits: number[]; width: number } {
  const m = /^(\d*)'[sS]?([bBhHdDoO])([0-9a-fA-F_xXzZ?]+)$/.exec(tok);
  let value: bigint;
  let width: number;
  if (m) {
    const base = { b: 2, h: 16, d: 10, o: 8 }[m[2].toLowerCase() as "b"]!;
    const digits = m[3].replace(/_/g, "").replace(/[xXzZ?]/g, "0");
    value = [...digits].reduce((acc, d) => acc * BigInt(base) + BigInt(parseInt(d, base)), 0n);
    width = m[1] ? Number(m[1]) : Math.max(1, value.toString(2).length);
  } else {
    value = BigInt(tok);
    width = Math.max(1, value.toString(2).length);
  }
  const bits = Array.from({ length: width }, (_, i) => Number((value >> BigInt(i)) & 1n));
  return { bits, width };
}

const BIN_PREC: Record<string, number> = { "||": 1, "&&": 2, "|": 3, "~|": 3, "^": 4, "~^": 4, "^~": 4, "&": 5, "~&": 5, "==": 6, "!=": 6, "<": 7, "<=": 7, ">": 7, ">=": 7, "<<": 8, ">>": 8, "<<<": 8, ">>>": 8, "+": 9, "-": 9, "*": 10, "/": 10, "%": 10 };

function parseExpr(src: string): Ast {
  const toks = tokenize(src);
  let i = 0;
  const peek = () => toks[i];
  const eat = (t?: string) => {
    const v = toks[i++];
    if (t && v !== t) throw new Error(`Expected "${t}" in Verilog expression "${src}"`);
    return v;
  };
  const primary = (): Ast => {
    const t = eat();
    if (t === undefined) throw new Error(`Unexpected end of Verilog expression "${src}"`);
    if (t === "(") {
      const e = ternary();
      eat(")");
      return e;
    }
    if (t === "{") {
      const first = ternary();
      if (peek() === "{") {
        // replication {n{a}}
        eat("{");
        const a = ternary();
        eat("}");
        eat("}");
        const n = first.t === "num" ? first.bits.reduce((acc, b, k) => acc + b * 2 ** k, 0) : 1;
        return { t: "rep", n, a };
      }
      const parts = [first];
      while (peek() === ",") {
        eat(",");
        parts.push(ternary());
      }
      eat("}");
      return { t: "cat", parts };
    }
    if (/^\d/.test(t) || /^'/.test(t)) return { t: "num", ...parseNumber(t) };
    if (/^[A-Za-z_]/.test(t)) {
      if (peek() === "[") {
        eat("[");
        const hi = Number(eat());
        let lo = hi;
        if (peek() === ":") {
          eat(":");
          lo = Number(eat());
        }
        eat("]");
        return { t: "id", name: t, hi, lo };
      }
      return { t: "id", name: t };
    }
    if (["~", "!", "-", "+", "&", "|", "^", "~&", "~|", "~^"].includes(t)) return { t: "un", op: t, a: primary() };
    throw new Error(`Unexpected "${t}" in Verilog expression "${src}"`);
  };
  const binary = (min: number): Ast => {
    let left = primary();
    for (;;) {
      const op = peek();
      const p = op !== undefined ? BIN_PREC[op] : undefined;
      if (p === undefined || p < min) return left;
      eat();
      const right = binary(p + 1);
      left = { t: "bin", op, a: left, b: right };
    }
  };
  const ternary = (): Ast => {
    const c = binary(1);
    if (peek() === "?") {
      eat("?");
      const a = ternary();
      eat(":");
      const b = ternary();
      return { t: "tern", c, a, b };
    }
    return c;
  };
  const e = ternary();
  if (i < toks.length) throw new Error(`Unexpected "${toks[i]}" in Verilog expression "${src}"`);
  return e;
}

// ---------- synthesis ----------

export interface Netlist {
  module: string;
  ports: { name: string; dir: "in" | "out"; width: number; bits: string[] }[];
  gates: GateInstance[];
  nets: string[];
}

function declaredWidths(source: string, parsed: ParsedVerilog): Map<string, number> {
  const w = new Map<string, number>();
  for (const p of parsed.ports) w.set(p.name, p.width);
  const body = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
  for (const m of body.matchAll(/\b(wire|reg)\s+(?:\[\s*(\d+)\s*:\s*(\d+)\s*\]\s*)?([^;]+);/g)) {
    const width = m[2] !== undefined ? Math.abs(Number(m[2]) - Number(m[3])) + 1 : 1;
    for (const raw of m[4].split(",")) {
      const id = raw.trim().split(/\s*=/)[0].trim();
      if (/^[A-Za-z_]\w*$/.test(id) && !w.has(id)) w.set(id, width);
    }
  }
  return w;
}

const bitName = (name: string, width: number, i: number) => (width === 1 ? name : `${name}[${i}]`);

/** RTL -> gate-level netlist on the generic standard-cell library. */
export function synthesize(source: string): Netlist {
  const parsed = parseVerilog(source);
  const widths = declaredWidths(source, parsed);
  const gates: GateInstance[] = [];
  let gi = 0, ni = 0;
  const fresh = new Set<string>();
  const net = () => {
    const n = `_n${++ni}`;
    fresh.add(n);
    return n;
  };
  const gate = (type: string, ins: string[], outs?: string[]): string[] => {
    const def = STD_CELLS[type];
    const o = outs ?? def.outputs.map(() => net());
    const pins: Record<string, string> = {};
    def.inputs.forEach((p, k) => (pins[p] = ins[k]));
    def.outputs.forEach((p, k) => (pins[p] = o[k]));
    gates.push({ name: `U${++gi}`, type, pins });
    return o;
  };
  let tie0: string | null = null, tie1: string | null = null;
  const tie = (v: number) => {
    if (v) return (tie1 ??= gate("TIE1", [], ["_tie1"])[0]);
    return (tie0 ??= gate("TIE0", [], ["_tie0"])[0]);
  };
  const sig = (name: string) => {
    const w = widths.get(name) ?? 1;
    return Array.from({ length: w }, (_, i) => bitName(name, w, i));
  };
  const extend = (bits: string[], w: number) => (bits.length >= w ? bits.slice(0, w) : [...bits, ...Array(w - bits.length).fill(null).map(() => tie(0))]);
  const reduce = (bits: string[], type: string): string => {
    let level = bits;
    if (level.length === 1) return level[0];
    while (level.length > 1) {
      const next: string[] = [];
      for (let k = 0; k + 1 < level.length; k += 2) next.push(gate(type, [level[k], level[k + 1]])[0]);
      if (level.length % 2) next.push(level[level.length - 1]);
      level = next;
    }
    return level[0];
  };
  const bool = (bits: string[]) => (bits.length === 1 ? bits[0] : reduce(bits, "OR2"));
  const adder = (a: string[], b: string[], cin: string | null): { sum: string[]; cout: string } => {
    const sum: string[] = [];
    let c = cin;
    for (let k = 0; k < a.length; k++) {
      if (c === null) {
        const [s, co] = gate("HA", [a[k], b[k]]);
        sum.push(s);
        c = co;
      } else {
        const [s, co] = gate("FA", [a[k], b[k], c]);
        sum.push(s);
        c = co;
      }
    }
    return { sum, cout: c ?? tie(0) };
  };
  const syn = (e: Ast, hint = 0): string[] => {
    switch (e.t) {
      case "id": {
        const all = sig(e.name);
        if (e.hi === undefined) return all;
        const lo = Math.min(e.hi, e.lo!), hi = Math.max(e.hi, e.lo!);
        return all.slice(lo, hi + 1);
      }
      case "num": {
        const w = Math.max(e.width, 1);
        return Array.from({ length: w }, (_, k) => tie(e.bits[k] ?? 0));
      }
      case "cat": {
        const out: string[] = [];
        for (const p of [...e.parts].reverse()) out.push(...syn(p));
        return out;
      }
      case "rep": {
        const a = syn(e.a);
        return Array.from({ length: e.n }, () => a).flat();
      }
      case "un": {
        if (e.op === "~") {
          if (e.a.t === "bin" && ["&", "|", "^"].includes(e.a.op)) {
            const w = Math.max(syn(e.a.a).length, 1);
            const a = syn(e.a.a, hint), b = syn(e.a.b, hint);
            const n = Math.max(a.length, b.length, w);
            const A = extend(a, n), B = extend(b, n);
            const type = e.a.op === "&" ? "NAND2" : e.a.op === "|" ? "NOR2" : "XNOR2";
            return A.map((x, k) => gate(type, [x, B[k]])[0]);
          }
          return syn(e.a, hint).map((x) => gate("INV", [x])[0]);
        }
        if (e.op === "!") return [gate("INV", [bool(syn(e.a))])[0]];
        if (e.op === "-") {
          const a = syn(e.a, hint);
          const inv = a.map((x) => gate("INV", [x])[0]);
          return adder(inv, extend([], a.length), tie(1)).sum;
        }
        if (e.op === "+") return syn(e.a, hint);
        const bits = syn(e.a);
        if (e.op === "&") return [reduce(bits, "AND2")];
        if (e.op === "|") return [reduce(bits, "OR2")];
        if (e.op === "^") return [reduce(bits, "XOR2")];
        if (e.op === "~&") return [gate("INV", [reduce(bits, "AND2")])[0]];
        if (e.op === "~|") return [gate("INV", [reduce(bits, "OR2")])[0]];
        return [gate("INV", [reduce(bits, "XOR2")])[0]];
      }
      case "tern": {
        const c = bool(syn(e.c));
        const a = syn(e.a, hint), b = syn(e.b, hint);
        const n = Math.max(a.length, b.length, hint);
        const A = extend(a, n), B = extend(b, n);
        return A.map((x, k) => gate("MUX2", [B[k], x, c])[0]);
      }
      case "bin": {
        const op = e.op;
        if (op === "&&" || op === "||") return [gate(op === "&&" ? "AND2" : "OR2", [bool(syn(e.a)), bool(syn(e.b))])[0]];
        if (op === "<<" || op === ">>" || op === "<<<" || op === ">>>") {
          const a = syn(e.a, hint);
          if (e.b.t === "num") {
            const s = e.b.bits.reduce((acc, b2, k) => acc + b2 * 2 ** k, 0);
            const z = tie(0);
            return op.startsWith("<<") ? [...Array(s).fill(z), ...a].slice(0, a.length) : [...a.slice(s), ...Array(Math.min(s, a.length)).fill(z)];
          }
          // barrel shifter
          let cur = a;
          syn(e.b).forEach((sb, k) => {
            const s = 2 ** k;
            const z = tie(0);
            const shifted = op.startsWith("<<") ? cur.map((_, j) => (j - s >= 0 ? cur[j - s] : z)) : cur.map((_, j) => (j + s < cur.length ? cur[j + s] : z));
            cur = cur.map((x, j) => gate("MUX2", [x, shifted[j], sb])[0]);
          });
          return cur;
        }
        const a = syn(e.a, hint), b = syn(e.b, hint);
        const n = Math.max(a.length, b.length, ["+", "-", "*"].includes(op) ? hint : 0);
        const A = extend(a, n), B = extend(b, n);
        switch (op) {
          case "&":
            return A.map((x, k) => gate("AND2", [x, B[k]])[0]);
          case "|":
            return A.map((x, k) => gate("OR2", [x, B[k]])[0]);
          case "^":
            return A.map((x, k) => gate("XOR2", [x, B[k]])[0]);
          case "~^":
          case "^~":
            return A.map((x, k) => gate("XNOR2", [x, B[k]])[0]);
          case "~&":
            return A.map((x, k) => gate("NAND2", [x, B[k]])[0]);
          case "~|":
            return A.map((x, k) => gate("NOR2", [x, B[k]])[0]);
          case "+":
            return adder(A, B, null).sum;
          case "-":
            return adder(A, B.map((x) => gate("INV", [x])[0]), tie(1)).sum;
          case "==":
          case "!=": {
            const eq = reduce(A.map((x, k) => gate("XNOR2", [x, B[k]])[0]), "AND2");
            return [op === "==" ? eq : gate("INV", [eq])[0]];
          }
          case "<":
          case ">=":
          case ">":
          case "<=": {
            // a - b: carry out = a >= b
            const [x, y] = op === "<" || op === ">=" ? [A, B] : [B, A];
            const { cout } = adder(x, y.map((v) => gate("INV", [v])[0]), tie(1));
            return [op === ">=" || op === "<=" ? cout : gate("INV", [cout])[0]];
          }
          case "*": {
            // array multiplier, truncated to n bits
            let acc = A.map((x) => gate("AND2", [x, B[0]])[0]);
            for (let k = 1; k < n; k++) {
              const pp = A.slice(0, n - k).map((x) => gate("AND2", [x, B[k]])[0]);
              const hi = adder(acc.slice(k), pp, null).sum;
              acc = [...acc.slice(0, k), ...hi];
            }
            return acc;
          }
          default:
            throw new Error(`The RTL flow does not synthesize the "${op}" operator yet`);
        }
      }
    }
  };

  const alias = new Map<string, string>();
  const drive = (targetBits: string[], resultBits: string[]) => {
    targetBits.forEach((t, k) => {
      const r = resultBits[k] ?? tie(0);
      if (fresh.has(r) && !alias.has(r)) {
        alias.set(r, t);
        fresh.delete(r);
      } else if (r === "_tie0" || r === "_tie1") gate(r === "_tie0" ? "TIE0" : "TIE1", [], [t]);
      else gate("BUF", [r], [t]);
    });
  };
  for (const a of parsed.assigns) {
    const target = sig(a.target);
    drive(target, syn(parseExpr(a.expr), target.length));
  }
  const clockInv = new Map<string, string>();
  for (const c of parsed.clocked) {
    const q = sig(c.target);
    const d = extend(syn(parseExpr(c.expr), q.length), q.length);
    let clk = sig(c.clock)[0];
    if (c.edge === "negedge") {
      if (!clockInv.has(clk)) clockInv.set(clk, gate("INV", [clk])[0]);
      clk = clockInv.get(clk)!;
    }
    let rn: string | null = null;
    let resetBits: number[] = [];
    if (c.reset) {
      rn = sig(c.reset.signal)[0];
      if (c.reset.edge === "posedge") rn = gate("INV", [rn])[0];
      const rv = parseExpr(c.reset.value);
      resetBits = rv.t === "num" ? rv.bits : [];
    }
    q.forEach((qb, k) => {
      if (rn) gate(resetBits[k] ? "DFFS" : "DFFR", [d[k], clk, rn], [qb]);
      else gate("DFF", [d[k], clk], [qb]);
    });
  }
  const resolve = (n: string) => {
    let x = n;
    for (let guard = 0; alias.has(x) && guard < 1000; guard++) x = alias.get(x)!;
    return x;
  };
  for (const g of gates) for (const p of Object.keys(g.pins)) g.pins[p] = resolve(g.pins[p]);
  const ports = parsed.ports.map((p) => ({ ...p, bits: Array.from({ length: p.width }, (_, i) => bitName(p.name, p.width, i)) }));
  const nets = [...new Set(gates.flatMap((g) => Object.values(g.pins)))];
  return { module: parsed.name, ports, gates, nets };
}

// ---------- timing / power ----------

export interface FlowStats {
  cellCount: number;
  byType: Record<string, number>;
  transistors: number;
  /** Standard-cell area and die (layout) area in µm². */
  cellArea: number;
  dieArea: number;
  utilization: number;
  criticalPathPs: number;
  criticalPath: string[];
  fmaxMHz: number;
  power: { dynamicUw: number; leakageUw: number; totalUw: number; clockHz: number; activity: number };
  tauPs: number;
}

function minGateLengthNm(pdk: Pdk): number {
  let best = Infinity;
  for (const d of pdk.devices) if ((d.kind === "nmos" || d.kind === "pmos") && d.params.l) best = Math.min(best, (d.params.l.min ?? d.params.l.default) * 1000);
  return Number.isFinite(best) ? best : 180;
}

function analyze(nl: Netlist, pdk: Pdk, lam: number, opts: { clockHz?: number; activity?: number }) {
  const tau = 0.12 * minGateLengthNm(pdk); // ps
  const fanout = new Map<string, number>();
  for (const g of nl.gates) for (const p of STD_CELLS[g.type].inputs) fanout.set(g.pins[p], (fanout.get(g.pins[p]) ?? 0) + 1);
  const arrival = new Map<string, number>();
  const from = new Map<string, string>();
  for (const g of nl.gates) {
    const def = STD_CELLS[g.type];
    if (def.sequential) for (const o of def.outputs) arrival.set(g.pins[o], def.delay * tau);
  }
  let changed = true;
  for (let iter = 0; changed && iter < nl.gates.length + 2; iter++) {
    changed = false;
    for (const g of nl.gates) {
      const def = STD_CELLS[g.type];
      if (def.sequential) continue;
      let t = 0, worst = "";
      for (const p of def.inputs) {
        const a = arrival.get(g.pins[p]) ?? 0;
        if (a >= t) {
          t = a;
          worst = g.pins[p];
        }
      }
      for (const o of def.outputs) {
        const out = g.pins[o];
        const v = t + def.delay * tau * (1 + 0.15 * (fanout.get(out) ?? 1));
        if ((arrival.get(out) ?? -1) < v - 1e-9) {
          arrival.set(out, v);
          from.set(out, worst);
          changed = true;
        }
      }
    }
  }
  let crit = 0, endNet = "";
  const outs = new Set(nl.ports.filter((p) => p.dir === "out").flatMap((p) => p.bits));
  for (const n of outs) if ((arrival.get(n) ?? 0) > crit) { crit = arrival.get(n)!; endNet = n; }
  for (const g of nl.gates) {
    const def = STD_CELLS[g.type];
    if (!def.sequential) continue;
    const v = (arrival.get(g.pins.D) ?? 0) + (def.setup ?? 0) * tau;
    if (v > crit) { crit = v; endNet = g.pins.D; }
  }
  const path: string[] = [];
  for (let n = endNet, guard = 0; n && guard < 500; n = from.get(n) ?? "", guard++) path.unshift(n);
  const byType: Record<string, number> = {};
  let sites = 0, transistors = 0;
  for (const g of nl.gates) {
    byType[g.type] = (byType[g.type] ?? 0) + 1;
    sites += STD_CELLS[g.type].sites;
    transistors += STD_CELLS[g.type].transistors;
  }
  const site = 8 * lam, height = 40 * lam;
  const cellArea = (sites * site * height) / 1e6;
  const vdd = pdk.supplies[pdk.defaultSupply]?.nominal ?? 1.8;
  const clockHz = opts.clockHz ?? 50e6, activity = opts.activity ?? 0.15;
  const capPerSite = 0.5e-15 * (lam / 75);
  const dynamic = activity * sites * capPerSite * vdd * vdd * clockHz * 1e6; // µW
  const leakage = nl.gates.length * 1e-3 * (75 / lam); // µW
  return {
    tauPs: tau,
    criticalPathPs: crit,
    criticalPath: path,
    fmaxMHz: crit > 0 ? 1e6 / crit : Infinity,
    byType,
    transistors,
    cellArea,
    power: { dynamicUw: dynamic, leakageUw: leakage, totalUw: dynamic + leakage, clockHz, activity },
  };
}

// ---------- placement and routing ----------

export interface DigitalFlowOptions {
  /** Shuttle template (die size, power net names, required pins). */
  template?: ShuttleTemplate | string;
  clockHz?: number;
  activity?: number;
  /** Row aspect: die width / height target (default 1). */
  aspect?: number;
  powerNets?: [string, string];
}

export interface DigitalFlowResult {
  module: string;
  netlist: Netlist;
  stats: FlowStats;
  layout: LayoutCell;
  gds: Uint8Array;
  gdsLibrary: GdsLibrary;
  drc: DrcViolation[];
  /** Connectivity check of the routed layout against the gate netlist. */
  connectivity: { clean: boolean; opens: string[]; shorts: string[][] };
  warnings: string[];
  log: string[];
}

interface Placed {
  inst: GateInstance;
  def: StdCellDef;
  x: number;
  row: number;
  pinX: Record<string, number>;
}

/** Verilog RTL -> gates -> placed and routed layout -> GDSII, with area, timing and power. */
export function runDigitalFlow(verilog: string, pdk: Pdk, opts: DigitalFlowOptions = {}): DigitalFlowResult {
  const log: string[] = [];
  const warnings: string[] = [];
  const template = typeof opts.template === "string" ? SHUTTLE_TEMPLATES.find((t) => t.id === opts.template) : opts.template;
  const rules = deriveRules(pdk);
  const lam = rules.lambda;
  const nl = synthesize(verilog);
  log.push(`Synthesized ${nl.module}: ${nl.gates.length} cells on ${nl.nets.length} nets.`);
  const [vddNet, vssNet] = opts.powerNets ?? template?.powerNets ?? ["VDD", "VSS"];

  // I/O pin cells
  const cells: GateInstance[] = [];
  for (const p of nl.ports) for (const b of p.bits) cells.push({ name: `PIN_${b}`, type: p.dir === "in" ? "PIN_IN" : "PIN_OUT", pins: { P: b } });
  const ins = cells.filter((c) => c.type === "PIN_IN"), outs = cells.filter((c) => c.type === "PIN_OUT");
  const used = new Set(nl.gates.flatMap((g) => Object.values(g.pins)));
  const order = [...ins, ...nl.gates, ...outs];
  for (const p of nl.ports) for (const b of p.bits) if (!used.has(b)) warnings.push(`Port bit ${b} is not used by any logic.`);

  // rows
  const site = 8 * lam, H = 40 * lam;
  const totalSites = order.reduce((a, g) => a + STD_CELLS[g.type].sites, 0);
  const aspect = opts.aspect ?? 1;
  const rowSites = Math.max(8, Math.ceil(Math.sqrt((totalSites * (H + 30 * lam) * aspect) / site)));
  const placed: Placed[] = [];
  // Tap cells (a substrate tie and a well tie, as real flows insert them): at the start of every
  // row and often enough that no cell is farther from one than the PDK's latch-up distance allows.
  const reach = Math.min(tapDistanceFor(rules, "substrate")?.value ?? Infinity, tapDistanceFor(rules, "well")?.value ?? Infinity);
  const probe = tieShapes(rules, 0, 0, "PIMP", vssNet);
  const tapSites = Math.max(1, Math.ceil((probe.implant.x2 - probe.implant.x1) / site));
  const tapEvery = Number.isFinite(reach) ? Math.max(tapSites + 1, Math.floor((TIE_REACH_USE * reach) / site)) : Infinity;
  const taps: { x: number; row: number }[] = [];
  let row = 0, col = 0, afterTap = 0;
  for (const g of order) {
    const def = STD_CELLS[g.type];
    if (col + def.sites > rowSites && col > 0) {
      row++;
      col = 0;
    }
    if (Number.isFinite(tapEvery) && (col === 0 || col + def.sites - afterTap > tapEvery)) {
      taps.push({ x: col * site, row });
      col += tapSites;
      afterTap = col;
    }
    const pinX: Record<string, number> = {};
    [...def.inputs, ...def.outputs].forEach((p, k) => (pinX[p] = (col + k) * site + 2 * lam));
    placed.push({ inst: g, def, x: col * site, row, pinX });
    col += def.sites;
  }
  const rows = row + 1;
  const rowWidth = Math.max(...placed.map((p) => p.x + p.def.sites * site), ...taps.map((t) => t.x + tapSites * site));

  // nets -> pins
  type PinRef = { x: number; row: number; net: string };
  const pinsOf = new Map<string, PinRef[]>();
  for (const p of placed) for (const [pin, x] of Object.entries(p.pinX)) {
    const n = p.inst.pins[pin];
    if (!n) continue;
    let list = pinsOf.get(n);
    if (!list) {
      list = [];
      pinsOf.set(n, list);
    }
    list.push({ x, row: p.row, net: n });
  }
  // spines for multi-row nets, right of the rows
  const spineX = new Map<string, number>();
  let sx = rowWidth + 6 * lam;
  for (const [n, ps] of pinsOf) {
    if (ps.length < 2) continue;
    if (new Set(ps.map((p) => p.row)).size > 1) {
      spineX.set(n, sx);
      sx += 8 * lam;
    }
  }
  // tracks per channel (left-edge)
  type Track = { net: string; x1: number; x2: number; t: number };
  const channels: Track[][] = Array.from({ length: rows }, () => []);
  for (let r = 0; r < rows; r++) {
    const spans: { net: string; x1: number; x2: number }[] = [];
    for (const [n, ps] of pinsOf) {
      if (ps.length < 2) continue;
      const here = ps.filter((p) => p.row === r);
      if (!here.length) continue;
      const xs = here.map((p) => p.x);
      const s = spineX.get(n);
      if (s === undefined && here.length < 2) continue;
      spans.push({ net: n, x1: Math.min(...xs), x2: Math.max(...xs, ...(s !== undefined ? [s] : [])) + 4 * lam });
    }
    spans.sort((a, b) => a.x1 - b.x1);
    const ends: number[] = [];
    for (const sp of spans) {
      let t = ends.findIndex((e) => e + 3 * lam <= sp.x1);
      if (t < 0) {
        t = ends.length;
        ends.push(0);
      }
      ends[t] = sp.x2;
      channels[r].push({ ...sp, t });
    }
  }
  const chanH = channels.map((c) => (c.length ? Math.max(...c.map((t) => t.t)) + 1 : 0) * 7 * lam + 8 * lam);
  const rowY: number[] = [];
  let y = 0;
  for (let r = 0; r < rows; r++) {
    rowY.push(y);
    y += H + chanH[r];
  }

  const shapes: LayoutRect[] = [];
  const labels: LayoutLabel[] = [];
  const pins: LayoutPin[] = [];
  const R = (layer: LayerName, x1: number, y1: number, x2: number, y2: number, net?: string, role?: LayoutRect["role"], device?: string) => shapes.push({ id: newShapeId("d"), layer, x1, y1, x2, y2, ...(net !== undefined ? { net } : {}), ...(role ? { role } : {}), ...(device ? { device } : {}) });
  const encOf = (inner: LayerName, outer: LayerName): number => {
    let e = 0;
    for (const r of rules.minEnclosure) {
      if (r.inner === inner && r.outer.includes(outer) && !r.only && (!r.where || r.where === outer)) {
        e = Math.max(e, r.value, r.ends ?? 0);
      }
    }
    const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
    return Math.ceil(e / g) * g;
  };
  const padFor = (cut: { x1: number; y1: number; x2: number; y2: number }, inner: LayerName, outer: LayerName, minBox: { x1: number; y1: number; x2: number; y2: number }) => {
    const e = encOf(inner, outer);
    return {
      x1: Math.min(minBox.x1, cut.x1 - e),
      y1: Math.min(minBox.y1, cut.y1 - e),
      x2: Math.max(minBox.x2, cut.x2 + e),
      y2: Math.max(minBox.y2, cut.y2 + e),
    };
  };

  // rows: rails, wells, implants
  const railLeft = -26 * lam;
  for (let r = 0; r < rows; r++) {
    const y0 = rowY[r];
    R("MET1", -12 * lam, y0, rowWidth, y0 + 4 * lam, vssNet, "rail");
    R("MET1", railLeft, y0 + H - 4 * lam, rowWidth, y0 + H, vddNet, "rail");
    R("NWELL", -5 * lam, y0 + 20 * lam, rowWidth + 5 * lam, y0 + 40 * lam, vddNet, "well");
    // The implant bands stop at the tap cells, whose ties take the opposite implant.
    const gaps = taps.filter((t) => t.row === r).map((t) => [t.x, t.x + tapSites * site]).sort((a, b) => a[0] - b[0]);
    let from = -2 * lam;
    for (const [g1, g2] of [...gaps, [rowWidth + 2 * lam, rowWidth + 2 * lam]]) {
      // A sliver at a row end (beside a tap cell, with no cell in it) is left out.
      if (g1 - from >= Math.max(rules.minWidth.NIMP ?? 0, rules.minWidth.PIMP ?? 0, 4 * lam)) {
        R("NIMP", from, y0 + 5 * lam, g1, y0 + 15 * lam, undefined, "implant");
        R("PIMP", from, y0 + 23 * lam, g1, y0 + 33 * lam, undefined, "implant");
      }
      from = Math.max(from, g2);
    }
    // rail vias to the power spines
    for (const [x, net, yy] of [[-10 * lam, vssNet, y0 + 2 * lam], [-22 * lam, vddNet, y0 + H - 2 * lam]] as const) {
      const v = cutBox(rules, "VIA1", { x1: x - lam, y1: yy - lam, x2: x + lam, y2: yy + lam });
      const m1 = padFor(v, "VIA1", "MET1", { x1: x - 2 * lam, y1: yy - 2 * lam, x2: x + 2 * lam, y2: yy + 2 * lam });
      const m2 = padFor(v, "VIA1", "MET2", { x1: x - 2 * lam, y1: yy - 2 * lam, x2: x + 2 * lam, y2: yy + 2 * lam });
      if (m1.x1 < x - 2 * lam || m1.y1 < yy - 2 * lam || m1.x2 > x + 2 * lam || m1.y2 > yy + 2 * lam) R("MET1", m1.x1, m1.y1, m1.x2, m1.y2, net, "strap");
      R("VIA1", v.x1, v.y1, v.x2, v.y2, net, "via");
      R("MET2", m2.x1, m2.y1, m2.x2, m2.y2, net, "via");
    }
  }
  const top = rowY[rows - 1] + H;
  R("MET2", -12 * lam, 0, -8 * lam, top, vssNet, "rail");
  R("MET2", -24 * lam, 0, -20 * lam, top, vddNet, "rail");
  pins.push({ name: vssNet, net: vssNet, layer: "MET2", x1: -12 * lam, y1: 0, x2: -8 * lam, y2: 4 * lam });
  pins.push({ name: vddNet, net: vddNet, layer: "MET2", x1: -24 * lam, y1: 0, x2: -20 * lam, y2: 4 * lam });
  labels.push({ text: vssNet, layer: "MET2", x: -10 * lam, y: 2 * lam }, { text: vddNet, layer: "MET2", x: -22 * lam, y: 2 * lam });

  // tap cells: the substrate tie strapped down to the ground rail, the well tie up to the supply rail
  for (const t of taps) {
    const y0 = rowY[t.row], x = t.x + Math.round((tapSites * site) / 2 / lam) * lam;
    for (const [y, implant, net] of [[y0 + 10 * lam, "PIMP", vssNet], [y0 + 28 * lam, "NIMP", vddNet]] as const) shapes.push(...tieShapes(rules, x, y, implant, net).shapes);
    R("MET1", x - 2 * lam, y0, x + 2 * lam, y0 + 10 * lam, vssNet, "strap");
    R("MET1", x - 2 * lam, y0 + 28 * lam, x + 2 * lam, y0 + H, vddNet, "strap");
  }
  // cells
  for (const p of placed) {
    const y0 = rowY[p.row];
    const w = p.def.sites * site;
    const isPin = p.def.name.startsWith("PIN_");
    if (!isPin) {
      R("DIFF", p.x + 2 * lam, y0 + 7 * lam, p.x + w - 2 * lam, y0 + 13 * lam, undefined, "sd", p.inst.name);
      R("DIFF", p.x + 2 * lam, y0 + 25 * lam, p.x + w - 2 * lam, y0 + 31 * lam, undefined, "sd", p.inst.name);
      const gatesN = Math.max(1, Math.min(p.def.sites - 1, Math.ceil(p.def.transistors / 4)));
      for (let k = 0; k < gatesN; k++) {
        const gx = p.x + (k + 1) * site - lam;
        R("POLY", gx, y0 + 5 * lam, gx + 2 * lam, y0 + 33 * lam, undefined, "gate", p.inst.name);
      }
    }
    for (const [pin, px] of Object.entries(p.pinX)) {
      const n = p.inst.pins[pin];
      const py = y0 + 17 * lam;
      const v = cutBox(rules, "VIA1", { x1: px + lam, y1: py + lam, x2: px + 3 * lam, y2: py + 3 * lam });
      const m1 = padFor(v, "VIA1", "MET1", { x1: px, y1: py, x2: px + 4 * lam, y2: py + 4 * lam });
      const m2 = padFor(v, "VIA1", "MET2", { x1: px, y1: py, x2: px + 4 * lam, y2: py + 4 * lam });
      R("MET1", m1.x1, m1.y1, m1.x2, m1.y2, n, "strap", p.inst.name);
      R("VIA1", v.x1, v.y1, v.x2, v.y2, n, "via", p.inst.name);
      R("MET2", m2.x1, m2.y1, m2.x2, m2.y2, n, "via", p.inst.name);
      labels.push({ text: n, layer: "MET2", x: px + 2 * lam, y: py + 2 * lam });
      if (isPin) pins.push({ name: n, net: n, layer: "MET2", x1: px, y1: py, x2: px + 4 * lam, y2: py + 4 * lam });
    }
  }
  // routing
  const trackY = (r: number, t: number) => rowY[r] + H + 4 * lam + t * 7 * lam;
  for (let r = 0; r < rows; r++) {
    for (const tr of channels[r]) {
      const ty = trackY(r, tr.t);
      R("MET3", tr.x1, ty, tr.x2, ty + 4 * lam, tr.net, "route");
      for (const p of pinsOf.get(tr.net)!.filter((q) => q.row === r)) {
        const v = cutBox(rules, "VIA2", { x1: p.x + lam, y1: ty + lam, x2: p.x + 3 * lam, y2: ty + 3 * lam });
        const m2 = padFor(v, "VIA2", "MET2", { x1: p.x, y1: ty, x2: p.x + 4 * lam, y2: ty + 4 * lam });
        const m3 = padFor(v, "VIA2", "MET3", { x1: p.x, y1: ty, x2: p.x + 4 * lam, y2: ty + 4 * lam });
        R("MET2", p.x, rowY[r] + 17 * lam, p.x + 4 * lam, ty + 4 * lam, tr.net, "route");
        if (m2.x1 < p.x || m2.x2 > p.x + 4 * lam || m2.y2 > ty + 4 * lam) R("MET2", m2.x1, m2.y1, m2.x2, m2.y2, tr.net, "via");
        if (m3.x1 < tr.x1 || m3.x2 > tr.x2 || m3.y1 < ty || m3.y2 > ty + 4 * lam) R("MET3", m3.x1, m3.y1, m3.x2, m3.y2, tr.net, "via");
        R("VIA2", v.x1, v.y1, v.x2, v.y2, tr.net, "via");
      }
      const s = spineX.get(tr.net);
      if (s !== undefined) {
        const v = cutBox(rules, "VIA2", { x1: s + lam, y1: ty + lam, x2: s + 3 * lam, y2: ty + 3 * lam });
        const m2 = padFor(v, "VIA2", "MET2", { x1: s, y1: ty, x2: s + 4 * lam, y2: ty + 4 * lam });
        const m3 = padFor(v, "VIA2", "MET3", { x1: s, y1: ty, x2: s + 4 * lam, y2: ty + 4 * lam });
        R("MET2", m2.x1, m2.y1, m2.x2, m2.y2, tr.net, "via");
        if (m3.x1 < tr.x1 || m3.x2 > tr.x2 || m3.y1 < ty || m3.y2 > ty + 4 * lam) R("MET3", m3.x1, m3.y1, m3.x2, m3.y2, tr.net, "via");
        R("VIA2", v.x1, v.y1, v.x2, v.y2, tr.net, "via");
      }
    }
  }
  for (const [n, s] of spineX) {
    const ys = channels.flatMap((c, r) => c.filter((t) => t.net === n).map((t) => trackY(r, t.t)));
    R("MET2", s, Math.min(...ys), s + 4 * lam, Math.max(...ys) + 4 * lam, n, "route");
  }
  const bb = bboxOf(shapes);
  const bbox = { x1: bb.x1 - 2 * lam, y1: bb.y1 - 2 * lam, x2: bb.x2 + 2 * lam, y2: bb.y2 + 2 * lam };
  shapes.push({ id: newShapeId("d"), layer: "BOUNDARY", ...bbox, role: "cell" });
  const name = template?.topPrefix && !nl.module.startsWith(template.topPrefix) ? `${template.topPrefix}${nl.module}` : nl.module;
  const layout: LayoutCell = {
    name,
    pdk: pdk.id,
    lambda: lam,
    shapes,
    labels,
    pins,
    devices: [],
    terminals: [],
    ports: [...nl.ports.flatMap((p) => p.bits), vddNet, vssNet],
    bbox,
    rules,
    notes: ["Abstract standard cells: rails, wells, implants, gates and pin access; not a foundry cell library."],
    abstract: "The cells are Latchworks' abstract standard cells (rails, wells, gates and pin access), not the foundry's library: the transistors inside them are not real.",
  };
  const drc = runDrc(layout);
  log.push(`Placed ${placed.length} cells in ${rows} row${rows > 1 ? "s" : ""}; routed ${[...pinsOf.values()].filter((p) => p.length > 1).length} nets; DRC ${drc.length ? `${drc.length} violations` : "clean"}.`);

  // connectivity: every net's pins in one piece, no two nets joined
  const ex = extractLayout(layout);
  const opens = ex.opens.map((o) => o.label).filter((l) => (pinsOf.get(l)?.length ?? 0) > 1);
  const shorts = ex.shorts.map((s) => s.labels);
  const gdsLibrary = layoutToGds(layout, { pdk });
  const gds = exportGds(layout, { pdk });
  const a = analyze(nl, pdk, lam, opts);
  const dieArea = ((bbox.x2 - bbox.x1) / 1000) * ((bbox.y2 - bbox.y1) / 1000);
  const stats: FlowStats = { cellCount: nl.gates.length, byType: a.byType, transistors: a.transistors, cellArea: a.cellArea, dieArea, utilization: a.cellArea / dieArea, criticalPathPs: a.criticalPathPs, criticalPath: a.criticalPath, fmaxMHz: a.fmaxMHz, power: a.power, tauPs: a.tauPs };
  log.push(`Critical path ${a.criticalPathPs.toFixed(0)} ps (fmax ${Number.isFinite(a.fmaxMHz) ? a.fmaxMHz.toFixed(0) : "∞"} MHz), ${stats.power.totalUw.toFixed(2)} µW at ${(stats.power.clockHz / 1e6).toFixed(0)} MHz.`);
  return { module: nl.module, netlist: nl, stats, layout, gds, gdsLibrary, drc, connectivity: { clean: !opens.length && !shorts.length, opens, shorts }, warnings, log };
}

// ---------- shuttles and precheck ----------

export interface ShuttleTemplate {
  id: string;
  name: string;
  /** Compact label for narrow toolbar buttons (falls back to `name`). */
  shortName?: string;
  /** Usable design area in µm. */
  dieWidth: number;
  dieHeight: number;
  /** Pins the top level must expose (bus syntax allowed). */
  requiredPins: string[];
  powerNets: [string, string];
  /** Top-level module name prefix, when the shuttle requires one. */
  topPrefix?: string;
  url: string;
  notes: string;
  /** Words that identify this shuttle in a PDK package's list of shuttles. */
  match: RegExp;
  /**
   * Who draws the I/O pad ring and the seal ring: "provided" (the shuttle's harness or tile has
   * them, so the design must not), "required" (the submission is the whole die and must carry
   * them) or "ask" (depends on the run; check its call).
   */
  finishing: { padRing: "provided" | "required" | "ask"; sealRing: "provided" | "required" | "ask" };
  exampleVerilog: string;
}

const TT_EXAMPLE = `// Tiny Tapeout: an 8-bit accumulator
module tt_um_accumulator (
  input  [7:0] ui_in,
  output [7:0] uo_out,
  input  [7:0] uio_in,
  output [7:0] uio_out,
  output [7:0] uio_oe,
  input        ena,
  input        clk,
  input        rst_n
);
  reg [7:0] acc;
  always @(posedge clk or negedge rst_n) begin
    if (!rst_n) acc <= 8'd0;
    else acc <= acc + ui_in;
  end
  assign uo_out = acc;
  assign uio_out = 8'd0;
  assign uio_oe = 8'd0;
endmodule
`;

const GENERIC_EXAMPLE = `// A 4-bit counter with enable
module counter4 (
  input        clk,
  input        rst_n,
  input        en,
  output [3:0] count
);
  reg [3:0] q;
  always @(posedge clk or negedge rst_n) begin
    if (!rst_n) q <= 4'd0;
    else q <= en ? q + 4'd1 : q;
  end
  assign count = q;
endmodule
`;

export const SHUTTLE_TEMPLATES: ShuttleTemplate[] = [
  {
    id: "tinytapeout",
    name: "Tiny Tapeout",
    dieWidth: 160,
    dieHeight: 100,
    requiredPins: ["ui_in[7:0]", "uo_out[7:0]", "uio_in[7:0]", "uio_out[7:0]", "uio_oe[7:0]", "ena", "clk", "rst_n"],
    powerNets: ["VPWR", "VGND"],
    topPrefix: "tt_um_",
    url: "https://tinytapeout.com",
    notes: "One tile (about 160 × 100 µm). The top module must be called tt_um_<name> and expose the standard ui_in / uo_out / uio interface.",
    finishing: { padRing: "provided", sealRing: "provided" },
    match: /tiny\s*tapeout/i,
    exampleVerilog: TT_EXAMPLE,
  },
  {
    id: "caravel",
    name: "Caravel User Project",
    shortName: "Caravel",
    dieWidth: 2920,
    dieHeight: 3520,
    requiredPins: [],
    powerNets: ["vccd1", "vssd1"],
    url: "https://caravel-harness.readthedocs.io",
    notes: "The user project area of the Caravel harness (about 2.92 × 3.52 mm). Your macro is wrapped in user_project_wrapper and wired to the logic analyser, Wishbone and GPIO.",
    finishing: { padRing: "provided", sealRing: "provided" },
    match: /caravel|efabless|chipignite|open\s*mpw/i,
    exampleVerilog: GENERIC_EXAMPLE,
  },
  {
    id: "waferspace",
    name: "wafer.space",
    dieWidth: 3880,
    dieHeight: 5070,
    requiredPins: [],
    powerNets: ["VDD", "VSS"],
    url: "https://wafer.space",
    notes: "A full wafer.space project slot (about 3.9 × 5.1 mm). Check the current run's exact die size and pad ring before submitting.",
    finishing: { padRing: "required", sealRing: "ask" },
    match: /wafer\.?\s*space/i,
    exampleVerilog: GENERIC_EXAMPLE,
  },
  {
    id: "ihp-mpw",
    name: "IHP SG13G2 Open MPW",
    shortName: "IHP MPW",
    dieWidth: 1000,
    dieHeight: 1000,
    requiredPins: [],
    powerNets: ["VDD", "VSS"],
    url: "https://github.com/IHP-GmbH/IHP-Open-PDK",
    notes: "A research multi-project-wafer slot (planning size 1 × 1 mm; the run's call sets the real limit).",
    finishing: { padRing: "required", sealRing: "required" },
    match: /\bihp\b|sg13/i,
    exampleVerilog: GENERIC_EXAMPLE,
  },
];

/** Does the PDK package list this shuttle among its tapeout options? */
export function shuttleOffered(t: ShuttleTemplate, pdk: Pdk): boolean {
  return pdk.manifest.tapeout.shuttles.some((s) => t.match.test(s.name) || t.match.test(s.url));
}

/** The shuttle whose user area a layout is placed in (`layout.harness`), if the package names one. */
export function harnessShuttle(pdk: Pdk, layout?: LayoutCell): string | undefined {
  return layout?.harness ? pdk.layout?.harnesses?.[layout.harness.id]?.shuttles.find((id) => SHUTTLE_TEMPLATES.some((t) => t.id === id)) : undefined;
}

/**
 * The shuttle to export for when none is chosen: the one whose user area the layout is placed in,
 * else the first the package lists, else the first offered (the CLI, MCP and the app's tapeout dialog).
 */
export function defaultShuttle(pdk: Pdk, layout?: LayoutCell): string {
  const placed = harnessShuttle(pdk, layout);
  if (placed) return placed;
  for (const offered of pdk.manifest.tapeout.shuttles) {
    const hit = SHUTTLE_TEMPLATES.find((t) => t.match.test(offered.name) || t.match.test(offered.url));
    if (hit) return hit.id;
  }
  return SHUTTLE_TEMPLATES.find((s) => shuttleOffered(s, pdk))?.id ?? SHUTTLE_TEMPLATES[0].id;
}

function expandPins(list: string[]): string[] {
  const out: string[] = [];
  for (const p of list) {
    const m = /^([A-Za-z_]\w*)\[(\d+):(\d+)\]$/.exec(p);
    if (!m) {
      out.push(p);
      continue;
    }
    const a = Number(m[2]), b = Number(m[3]);
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.push(`${m[1]}[${i}]`);
  }
  return out;
}

export type CheckStatus = "pass" | "fail" | "warn" | "skip";

export interface PrecheckItem {
  id: "area" | "drc" | "lvs" | "pins" | "power" | "gds" | "devices" | "name" | "padring" | "sealring" | "harness" | "abstract" | "signoff" | "macros" | "density";
  label: string;
  status: CheckStatus;
  detail: string;
}

export interface PrecheckResult {
  pass: boolean;
  template: ShuttleTemplate;
  items: PrecheckItem[];
  summary: string;
}

export interface PrecheckOptions {
  template: ShuttleTemplate | string;
  layout: LayoutCell;
  pdk?: Pdk;
  requireLvs?: boolean;
  gds?: Uint8Array;
  drc?: DrcViolation[];
  /** An analog LVS report, or the digital flow's connectivity check. */
  lvs?: LvsReport | { clean: boolean; opens: string[]; shorts: string[][] };
  /** The design's top-level ports (bit names); the layout's pins when left out. */
  designPorts?: string[];
  /**
   * Results of the foundry's own decks on this layout (core/signoff.ts `readSignoffRun`). Without
   * them the precheck rests on the built-in checks alone and says so.
   */
  signoff?: Pick<SignoffReport, "check" | "status" | "clean" | "summary">[];
  /**
   * The hardened macros the layout places (`core/digital-macro.ts`): each one's live-session sync
   * state (`evaluateMacroSyncState`) and its ground against the parent's. A macro missing here,
   * stale or on a second ground domain fails the precheck.
   */
  macroChecks?: MacroPrecheck[];
}

/**
 * Layer density over the die, for a layout that is the whole die (a pad ring around the core):
 * the foundry's density rules are the chip's, so a die short of them is refused at tapeout. A
 * foundry density deck given to the precheck decides; otherwise the built-in estimate, with each
 * layer's worst window named. A harnessed core or a bare core is the shuttle's to fill.
 */
function densityItem(L: LayoutCell, pdk: Pdk, runs: PrecheckOptions["signoff"]): PrecheckItem | null {
  if (!L.chip || !densityRules(pdk).length) return null;
  const label = "Layer density within the foundry's limits";
  const decks = new Set(signoffChecks(pdk).filter((c) => c.kind === "density").map((c) => c.check));
  const deck = (runs ?? []).filter((r) => decks.has(r.check) && r.status === "ran");
  if (deck.length) {
    const bad = deck.filter((r) => !r.clean);
    return bad.length
      ? { id: "density", label, status: "fail", detail: `${bad.map((r) => r.summary).join(" ")} Add dummy fill (Verify → Chip finishing → Density, Fill; "density <project> --fill --save" on the command line, add_fill for an agent), then run the deck and the precheck again` }
      : { id: "density", label, status: "pass", detail: `The foundry's density deck passed (${deck.map((r) => r.check).join(", ")})` };
  }
  const r = densityReport(L, pdk);
  const unread = r.unread.length ? `the foundry GDS of ${r.unread.slice(0, 4).join(", ")}${r.unread.length > 4 ? ` and ${r.unread.length - 4} more` : ""} is not loaded, so their keep-outs stood in for them` : "";
  if (!r.findings.length) return { id: "density", label, status: unread ? "warn" : "pass", detail: unread ? `Within limits by the estimate, but ${unread}: install the package's data (npm run setup) or run the foundry's density deck` : `${r.layers.length} layer${r.layers.length === 1 ? "" : "s"} checked over the die` };
  const worst = new Map<string, (typeof r.findings)[number]>();
  for (const f of r.findings) {
    const key = `${f.layer}:${f.bound}`, w = worst.get(key);
    if (!w || (f.bound === "min" ? f.density < w.density : f.density > w.density)) worst.set(key, f);
  }
  const pct = (v: number) => `${(v * 100).toFixed(1)} %`;
  const layer = (f: (typeof r.findings)[number]) => r.layers.find((l) => l.layer === f.layer);
  const parts = [...worst.values()].map((f) => `${layer(f)?.title ?? f.layer} ${pct(f.density)} (${f.bound === "min" ? "at least" : "at most"} ${pct(f.limit)})`);
  const sparse = [...worst.values()].filter((f) => f.bound === "min");
  const unfillable = sparse.filter((f) => !layer(f)?.canFill).map((f) => layer(f)?.title ?? f.layer);
  const fix = [
    sparse.length > unfillable.length ? `add dummy fill (Verify → Chip finishing → Density, Fill; "density <project> --fill --save" on the command line, add_fill for an agent)` : "",
    unfillable.length ? `draw more ${unfillable.join(" and ")} (the package describes no fill for ${unfillable.length > 1 ? "them" : "it"})` : "",
    [...worst.values()].some((f) => f.bound === "max") ? `remove fill or slot the wide metal where a layer is too dense` : "",
  ].filter(Boolean).join(", and ");
  // Without the foundry cells' geometry the estimate cannot hold the die to the rules: a warning that says why.
  if (unread) return { id: "density", label, status: "warn", detail: `${parts.join(", ")} by the estimate, but ${unread}: install the package's data (npm run setup) or run the foundry's density deck, then ${fix}` };
  return { id: "density", label, status: "fail", detail: `${parts.join(", ")}: ${fix}, then run the precheck again` };
}

/** The pad ring and seal ring items of the precheck: what the shuttle expects against what the layout has. */
function finishingItems(template: ShuttleTemplate, L: LayoutCell, pdk?: Pdk): PrecheckItem[] {
  const out: PrecheckItem[] = [];
  // A shuttle whose user area the package declares (`layout.harnesses`): the core belongs in it.
  const areas = Object.entries(pdk?.layout?.harnesses ?? {}).filter(([, h]) => h.shuttles.includes(template.id));
  if (L.harness) {
    const wiring = checkHarnessWiring(L);
    const mine = areas.some(([id]) => id === L.harness!.id);
    // What the shuttle's own precheck would reject that the layout already shows (name, stripes, analog pins, layers, tie-offs).
    const shuttle = pdk ? harnessSubmissionProblems(L, pdk) : [];
    const n = Object.keys(L.harness.connections).length;
    const drawn = [L.harness.stripes?.length ? `${L.harness.stripes.map((s) => s.net).join(" and ")} stripes` : "", L.harness.tied?.length ? `${L.harness.tied.length} unused outputs tied to ${pdk?.layout?.harnesses?.[L.harness.id]?.tie?.net ?? "ground"}` : ""].filter(Boolean);
    out.push({
      id: "harness",
      label: `Placed in the ${L.harness.label}`,
      status: !mine || wiring.length || shuttle.length ? "fail" : "pass",
      detail: !mine
        ? harnessMismatch(template, L, areas, pdk)
        : wiring.length
          ? `${wiring.length} problem${wiring.length > 1 ? "s" : ""}, first: ${wiring[0].message}`
          : shuttle.length
            ? `${template.name}'s precheck would reject it (${shuttle.length} problem${shuttle.length > 1 ? "s" : ""}), first: ${shuttle[0].message}`
            : `${n} pin${n === 1 ? "" : "s"} wired to the core${drawn.length ? `, ${drawn.join(", ")}` : ""}; run ${template.name}'s own precheck on the exported files before submitting`,
    });
  } else if (areas.length) {
    out.push({ id: "harness", label: `Placed in the ${areas[0][1].label}`, status: "warn", detail: `${template.name} takes the core inside its user area: place it there (Layout → Chip → Harness; "harness <project> --save" on the command line, the harness tool for an agent), then run the precheck again` });
  }
  const hasPads = !!L.chip?.pads.length;
  const ring = hasPads ? checkChipRing(L) : [];
  const f = template.finishing;
  if (f.padRing === "provided") {
    out.push({ id: "padring", label: "No pad ring (the shuttle provides it)", status: hasPads ? "fail" : "pass", detail: hasPads ? `${template.name} provides the pads; remove the pad ring (Layout, Pad Ring, Remove) and submit the core` : `${template.name} wires your design to its own pads` });
  } else if (hasPads) {
    out.push({ id: "padring", label: "Pad ring wired to the core", status: ring.length ? "fail" : "pass", detail: ring.length ? `${ring.length} problem${ring.length > 1 ? "s" : ""}, first: ${ring[0].message}` : `${L.chip!.pads.length} pads, every one reaches its core pin` });
  } else if (f.padRing === "required") {
    // A package without a pad library cannot draw one: say so and what to do, not to draw it.
    const cannot = pdk && !pdk.layout?.padRing ? chipFinishing(pdk).padRingNote : undefined;
    out.push({ id: "padring", label: "Pad ring", status: "fail", detail: cannot ? `${template.name} takes the whole die and does not supply pads. ${cannot}` : `${template.name} takes the whole die and does not supply pads: add the foundry's I/O pads around the core (Layout, Pad Ring; or "padring <project> --save" on the command line, the pad_ring tool with op=generate for an agent), then run the precheck again` });
  } else {
    const cannot = pdk && !pdk.layout?.padRing ? chipFinishing(pdk).padRingNote : undefined;
    out.push({ id: "padring", label: "Pad ring", status: "warn", detail: cannot ? `Check whether this ${template.name} run provides the pads. ${cannot}` : `Check whether this ${template.name} run provides the pads; if not, add a pad ring (Layout, Pad Ring)` });
  }
  const sealed = !!L.chip?.sealRing;
  if (f.sealRing === "provided") {
    out.push({ id: "sealring", label: "No seal ring (the shuttle provides it)", status: sealed ? "fail" : "pass", detail: sealed ? `${template.name} draws the seal ring; generate the pad ring again without one, or remove it` : `${template.name} draws the seal ring around the die` });
  } else {
    out.push({ id: "sealring", label: "Seal ring around the die", status: sealed ? "pass" : f.sealRing === "required" ? "fail" : "warn", detail: sealed ? "Drawn from the package's seal ring rules" : f.sealRing === "required" && pdk && !pdk.layout?.sealRing ? `${template.name} does not draw a seal ring. ${chipFinishing(pdk).sealRingNote}` : f.sealRing === "required" ? `${template.name} does not draw a seal ring: generate the pad ring with the seal ring on (Layout, Pad Ring; or "padring <project> --save" without --no-seal on the command line, pad_ring with sealRing=true for an agent), then run the precheck again` : pdk && !pdk.layout?.sealRing ? `Ask the ${template.name} run whether it adds the seal ring. ${chipFinishing(pdk).sealRingNote}` : `Ask the ${template.name} run whether it adds the seal ring; if not, generate the pad ring with the seal ring on` });
  }
  return out;
}

/** A core in another shuttle's user area: export for that shuttle, or move the core to this shuttle's area. */
function harnessMismatch(template: ShuttleTemplate, L: LayoutCell, areas: [string, { label: string }][], pdk?: Pdk): string {
  const owner = pdk ? SHUTTLE_TEMPLATES.find((t) => t.id === harnessShuttle(pdk, L)) : undefined;
  const move = areas.length ? `take the core out and place it in the ${areas.map(([, h]) => h.label).join(" or ")}` : `${template.name} has no user area in this package`;
  return owner
    ? `The core is in the ${L.harness!.label}, which is ${owner.name}'s: choose the ${owner.name} shuttle, or to export for ${template.name}, ${move}`
    : `The ${L.harness!.label} is not ${template.name}'s user area: ${move}`;
}

const pdkHarnessFor = (pdk: Pdk | undefined, id: string, shuttle: string) => {
  const h = pdk?.layout?.harnesses?.[id];
  return h && h.shuttles.includes(shuttle) ? h : undefined;
};

/** Tapeout precheck: area budget, DRC, LVS, pins, power rails and GDSII validity. */
export function runTapeoutPrecheck(opts: PrecheckOptions): PrecheckResult {
  const template = typeof opts.template === "string" ? SHUTTLE_TEMPLATES.find((t) => t.id === opts.template) : opts.template;
  if (!template) throw new Error(`Unknown shuttle template "${String(opts.template)}"`);
  const L = opts.layout;
  const items: PrecheckItem[] = [];
  const w = (L.bbox.x2 - L.bbox.x1) / 1000, h = (L.bbox.y2 - L.bbox.y1) / 1000;
  // A core in the shuttle's user area is held to that area's outline, not the generic budget.
  const area = L.harness ? pdkHarnessFor(opts.pdk, L.harness.id, template.id) : undefined;
  if (area) {
    const d = area.die, same = L.bbox.x1 === d[0] && L.bbox.y1 === d[1] && L.bbox.x2 === d[2] && L.bbox.y2 === d[3];
    items.push({ id: "area", label: `Outline of the ${area.label}`, status: same ? "pass" : "fail", detail: same ? `${w.toFixed(2)} × ${h.toFixed(2)} µm, the area's own outline` : `${w.toFixed(2)} × ${h.toFixed(2)} µm, but the ${area.label} is ${((d[2] - d[0]) / 1000).toFixed(2)} × ${((d[3] - d[1]) / 1000).toFixed(2)} µm: place the core in the harness again` });
  } else {
    const fits = (w <= template.dieWidth && h <= template.dieHeight) || (h <= template.dieWidth && w <= template.dieHeight);
    // The budget is the die's sides, not its area: a long, thin die of less area still does not fit.
    const size = `${w.toFixed(1)} × ${h.toFixed(1)} µm`;
    const budget = `${template.name}'s ${template.dieWidth} × ${template.dieHeight} µm`;
    let fix = "Make the layout smaller (a chip: spread its pads over all four sides and generate the pad ring again), or choose another shuttle.";
    // A chip whose core with the ring round it, before any pad, is already too long: no pad plan fits, so the core must change.
    if (!fits && L.chip && opts.pdk) {
      let least: { width: number; height: number } | undefined;
      let core: LayoutCell | undefined;
      try {
        core = chipCore(L);
        least = padRingSizing(core, opts.pdk, [], { ...(L.chip.supply ? { supply: L.chip.supply } : {}), ...(L.chip.ground ? { ground: L.chip.ground } : {}) }).minDie;
      } catch {}
      if (least && core) {
        const bw = least.width / 1000, bh = least.height / 1000;
        const cb = core.bbox;
        if (!((bw <= template.dieWidth && bh <= template.dieHeight) || (bh <= template.dieWidth && bw <= template.dieHeight))) fix = `Its core is ${((cb.x2 - cb.x1) / 1000).toFixed(1)} × ${((cb.y2 - cb.y1) / 1000).toFixed(1)} µm: with the ring round it the die is at least ${bw.toFixed(0)} × ${bh.toFixed(0)} µm before any pad, so no pad plan fits. Make the core smaller or squarer (fold long resistors: a device layout constraint's folds; a cell of blocks in more rows), then generate the pad ring again; or choose another shuttle.`;
      }
    }
    items.push({ id: "area", label: "Die area within the shuttle budget", status: fits ? "pass" : "fail", detail: fits ? `${size} (${((100 * w * h) / (template.dieWidth * template.dieHeight)).toFixed(1)} % of ${template.dieWidth} × ${template.dieHeight} µm)` : `${size} does not fit in ${budget}. ${fix}` });
  }
  // Geometry that stands in for the foundry's (abstract standard cells) is never ready.
  if (L.abstract) items.push({ id: "abstract", label: "Foundry geometry, not abstract cells", status: "fail", detail: `${L.abstract} Harden the block with the foundry's standard-cell library (or import a hardened foundry macro in its place) and check the result again.` });
  const drc = opts.drc ?? runDrc(L);
  items.push({ id: "drc", label: "DRC clean (built-in rules)", status: drc.length ? "fail" : "pass", detail: drc.length ? `${drc.length} violation${drc.length > 1 ? "s" : ""}, first: ${drc[0].message}` : "No violations" });
  if (!opts.lvs) {
    const needLvs = L.devices.length > 0 || !!L.chip || !!L.harness || !!L.rfProbe || opts.requireLvs === true;
    items.push({
      id: "lvs",
      label: "LVS clean",
      status: needLvs ? "fail" : "skip",
      detail: needLvs ? "No LVS result given; run LVS against the schematic before tapeout" : "No LVS result given",
    });
  } else {
    const lvs = opts.lvs;
    const detail = "summary" in lvs ? lvs.summary : lvs.clean ? "Every net connected, no shorts" : `${lvs.opens.length} open net(s), ${lvs.shorts.length} short(s)`;
    items.push({ id: "lvs", label: "LVS clean", status: lvs.clean ? "pass" : "fail", detail });
  }
  if (opts.pdk) {
    const placeholder = unprovenDeviceReasons(opts.pdk, L);
    if (placeholder.length) {
      items.push({
        id: "devices",
        label: "Foundry-proven device geometry",
        status: "fail",
        detail: `Placeholder geometry (not foundry-proven): ${placeholder.map((d) => d.label).join(", ")}. Replace with the foundry's own cell before tapeout. Why: ${placeholder.map((d) => `${d.label}: ${d.reason}`).join(" ")}`,
      });
    } else if (L.devices.length > 0) {
      items.push({
        id: "devices",
        label: "Foundry-proven device geometry",
        status: "pass",
        detail: "Every device geometry is marked foundry-proven",
      });
    }
  }
  const pinNames = new Set(L.pins.map((p) => p.name));
  const required = expandPins(template.requiredPins);
  const missingReq = required.filter((p) => !pinNames.has(p));
  const design = opts.designPorts ?? [];
  const missingDesign = design.filter((p) => !pinNames.has(p));
  const missing = [...new Set([...missingReq, ...missingDesign])];
  items.push({ id: "pins", label: required.length ? "Pins match the shuttle interface" : "Every design port has a pin", status: missing.length ? "fail" : "pass", detail: missing.length ? `Missing: ${missing.slice(0, 12).join(", ")}${missing.length > 12 ? ` and ${missing.length - 12} more` : ""}` : `${required.length || design.length || pinNames.size} pins present` });
  if (L.chip) {
    // A chip with a pad ring: its supplies come in through the core supply and ground pads.
    const chip = L.chip;
    const want = [chip.supply, chip.ground].filter((n): n is string => !!n);
    const padded = (n: string) => chip.pads.some((p) => p.bond === n);
    const pMissing = want.filter((n) => !padded(n));
    items.push({
      id: "power",
      label: "Supply and ground pads present",
      status: !want.length || pMissing.length ? "fail" : "pass",
      detail: !want.length ? "The chip names no core supply or ground; generate the pad ring again from a core with supply and ground pins" : pMissing.length ? `No pad brings in ${pMissing.join(" / ")}; add a supply or ground pad for it in the Pad Ring dialog` : `${want.join(" and ")} come in through their pads`,
    });
  } else {
    // In a harness the supplies are the harness's (VPWR, VGND, ...), not the core's own names.
    const harnessed = L.harness ? Object.keys(L.harness.power) : [];
    const want = harnessed.length ? harnessed : template.powerNets.slice(0, 2);
    const hasNet = (n: string) => L.pins.some((p) => p.net === n || p.name === n) || L.shapes.some((s) => s.net === n && (s.role === "rail" || s.layer.startsWith("MET")));
    const pMissing = want.filter((n) => !hasNet(n));
    const fix = L.harness ? `: wire the core's supply and ground to the ${L.harness.label}'s ${pMissing.join(" and ")} (Layout → Chip → Harness, the power option), then run the precheck again` : `: bring ${pMissing.join(" and ")} out as a rail or pin of the top cell, then run the precheck again`;
    items.push({ id: "power", label: "Power rails present", status: pMissing.length ? "fail" : "pass", detail: pMissing.length ? `No ${pMissing.join(" / ")} rail or pin${fix}` : `${want.join(" and ")} rails found` });
  }
  items.push(...finishingItems(template, L, opts.pdk));
  const density = opts.pdk ? densityItem(L, opts.pdk, opts.signoff) : null;
  if (density) items.push(density);
  items.push(signoffItem(opts.signoff));
  if (opts.macroChecks?.length) items.push(macroItem(opts.macroChecks));
  else {
    // A layout that places macros, checked without their files: say so rather than pass silently.
    const placed = placedMacros(L).map((f) => f.cell);
    if (placed.length) items.push({ id: "macros", label: "Hardened macros present and current", status: "fail", detail: `${placed.join(", ")}: files not checked. Run the precheck from the project folder.` });
  }
  const gds = opts.gds ?? exportGds(L, opts.pdk ? { pdk: opts.pdk } : {});
  const v = validateGds(gds);
  items.push({ id: "gds", label: "GDSII stream valid", status: v.ok ? "pass" : "fail", detail: v.ok ? `${v.cells} cell${v.cells > 1 ? "s" : ""}, ${v.shapes} shapes, ${v.texts} labels, ${(gds.length / 1024).toFixed(1)} KiB` : v.error ?? "Invalid" });
  if (template.topPrefix) {
    const ok = L.name.startsWith(template.topPrefix);
    items.push({ id: "name", label: `Top cell named ${template.topPrefix}…`, status: ok ? "pass" : "warn", detail: ok ? L.name : `${L.name} should start with ${template.topPrefix}` });
  }
  const pass = items.every((i) => i.status === "pass" || i.status === "warn" || i.status === "skip");
  const failed = items.filter((i) => i.status === "fail");
  const foundry = items.find((i) => i.id === "signoff")?.status === "pass";
  return {
    pass,
    template,
    items,
    summary: pass
      ? foundry
        ? `Ready for ${template.name}: every check passed, the foundry's decks included.`
        : `Passes the built-in checks for ${template.name}; run the foundry's DRC and LVS decks before submitting.`
      : `${failed.length} check${failed.length > 1 ? "s" : ""} failed: ${failed.map((f) => f.label).join(", ")}.`,
  };
}

/** The hardened macros item: every placed macro here with the shared hash, signed off on its own, on the parent's one ground. */
function macroItem(macros: MacroPrecheck[]): PrecheckItem {
  const label = "Hardened macros present and current";
  const problems = macros.flatMap((m) => {
    const ground = m.groundNet ? macroGroundDomainProblem(m.cellName, m.groundNet, m.parentGroundNet, m.isolatedGround ? { isolatedGround: m.isolatedGround } : {}) : null;
    const signoff = m.signoff && m.signoff.state !== "signed-off" ? [`${m.signoff.message} ${m.signoff.fix}`] : [];
    return [...(m.blocksSignoff ? [`${m.message} ${m.fix}`] : []), ...signoff, ...(ground ? [`${ground.error} ${ground.fix}`] : [])];
  });
  if (problems.length) return { id: "macros", label, status: "fail", detail: problems.join(" ") };
  const signed = macros.every((m) => m.signoff?.state === "signed-off");
  return { id: "macros", label, status: "pass", detail: `${macros.map((m) => m.cellName).join(", ")}: current${signed ? ", signed off" : ""}, ${macros.some((m) => m.isolatedGround && m.groundNet !== m.parentGroundNet) ? "isolated grounds in deep N-well" : "one ground domain"}` };
}

/** The foundry sign-off item: the decks' results when given, else a warning that only the built-in checks ran. */
function signoffItem(runs: PrecheckOptions["signoff"]): PrecheckItem {
  const label = "Foundry DRC and LVS decks";
  if (!runs?.length) return { id: "signoff", label, status: "warn", detail: "Only the built-in checks ran. Run the foundry's decks and give their results to the precheck: Layout → Verify in the app, `latchworks export --format tapeout --signoff` on the command line, or build_tapeout_bundle with signoff=true (or generate_and_verify_layout with signoff=true first) over MCP." };
  const bad = runs.filter((r) => r.status !== "ran" || !r.clean);
  const kinds = new Set(runs.map((r) => (r.check.startsWith("lvs") ? "lvs" : r.check.startsWith("drc") ? "drc" : "other")));
  const lacking = (["drc", "lvs"] as const).filter((k) => !kinds.has(k));
  if (bad.length) return { id: "signoff", label, status: "fail", detail: `${bad.map((r) => `${r.check}: ${r.status !== "ran" ? r.status : "not clean"} (${r.summary})`).join("; ")}. Fix the findings and run the decks again.` };
  if (lacking.length) return { id: "signoff", label, status: "warn", detail: `${runs.map((r) => r.check).join(", ")} clean; no foundry ${lacking.join(" or ").toUpperCase()} result given. Run it before submitting.` };
  return { id: "signoff", label, status: "pass", detail: `${runs.map((r) => r.check).join(", ")}: clean` };
}

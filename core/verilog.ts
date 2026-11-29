// Pure-TypeScript Verilog-to-SPICE behavioral compiler for mixed-signal co-simulation.
// Compiles synthesizable combinational (`assign`) and clocked (`always @(posedge/negedge ...)`)
// Verilog modules into smooth, convergence-safe ngspice B-source subcircuits with zero
// external compilers or XSPICE code models required.

import { fmt } from "./expr.ts";

export interface VerilogPort {
  name: string;
  dir: "in" | "out";
  /** Bit width; 1 for scalar ports. */
  width: number;
}

export interface VerilogAssign {
  target: string;
  expr: string;
}

export interface VerilogClocked {
  clock: string;
  edge: "posedge" | "negedge";
  reset?: { signal: string; edge: "posedge" | "negedge"; value: string };
  target: string;
  expr: string;
}

export interface ParsedVerilog {
  name: string;
  ports: VerilogPort[];
  wires: string[];
  regs: string[];
  assigns: VerilogAssign[];
  clocked: VerilogClocked[];
}

/** Strips // and /* *\/ comments while keeping line structure. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
}

/** Expands a bit range like "[3:0]" into its bit count; returns 1 when omitted. */
function parseWidth(range: string | undefined): number {
  if (!range) return 1;
  const m = /\[\s*(\d+)\s*:\s*(\d+)\s*\]/.exec(range);
  if (!m) return 1;
  return Math.abs(Number(m[1]) - Number(m[2])) + 1;
}

/** Parses a single Verilog module into ports, continuous assignments and clocked registers. */
export function parseVerilog(source: string): ParsedVerilog {
  const clean = stripComments(source).trim();
  const mod = /\bmodule\s+([A-Za-z_]\w*)\s*\(([\s\S]*?)\)\s*;([\s\S]*?)\bendmodule\b/.exec(clean);
  if (!mod) throw new Error("Verilog block must define a module: module <name>(...); ... endmodule");
  const name = mod[1];
  const header = mod[2].trim();
  const body = mod[3];

  const ports: VerilogPort[] = [];
  const portOrder: string[] = [];
  const portMap = new Map<string, VerilogPort>();

  // Parse header: either ANSI (input a, output reg y) or Verilog-95 (a, b, y).
  if (header) {
    let curDir: "in" | "out" | null = null;
    let curWidth = 1;
    for (const rawItem of header.split(",")) {
      const item = rawItem.trim();
      if (!item) continue;
      const m = /^(input|output|inout)(?:\s+(?:wire|reg))?(?:\s+(\[\s*\d+\s*:\s*\d+\s*\]))?\s+([A-Za-z_]\w*)$/.exec(item);
      if (m) {
        curDir = m[1] === "output" ? "out" : "in";
        curWidth = parseWidth(m[2]);
        const p: VerilogPort = { name: m[3], dir: curDir, width: curWidth };
        portOrder.push(p.name);
        portMap.set(p.name, p);
      } else {
        const bare = /^(?:(?:wire|reg)\s+)?(?:\[\s*\d+\s*:\s*\d+\s*\]\s+)?([A-Za-z_]\w*)$/.exec(item);
        if (!bare) throw new Error(`Cannot read Verilog port "${item}"`);
        portOrder.push(bare[1]);
        if (curDir) portMap.set(bare[1], { name: bare[1], dir: curDir, width: curWidth });
      }
    }
  }

  // Parse body port declarations (Verilog-95), wires and regs.
  const wires: string[] = [];
  const regs: string[] = [];
  for (const m of body.matchAll(/\b(input|output|inout)\s+(?:(?:wire|reg)\s+)?(\[\s*\d+\s*:\s*\d+\s*\]\s*)?([^;]+);/g)) {
    const dir: "in" | "out" = m[1] === "output" ? "out" : "in";
    const width = parseWidth(m[2]);
    for (const id of m[3].split(",").map((s) => s.trim()).filter(Boolean)) {
      const cleanId = id.replace(/^(?:wire|reg)\s+/, "").trim();
      if (!/^[A-Za-z_]\w*$/.test(cleanId)) continue;
      portMap.set(cleanId, { name: cleanId, dir, width });
      if (!portOrder.includes(cleanId)) portOrder.push(cleanId);
    }
  }
  for (const id of portOrder) {
    const p = portMap.get(id);
    if (!p) throw new Error(`Verilog port "${id}" has no input/output declaration.`);
    ports.push(p);
  }
  if (!ports.length) throw new Error(`Verilog module "${name}" must have at least one port.`);

  for (const m of body.matchAll(/\b(wire|reg)\s+(?:\[\s*\d+\s*:\s*\d+\s*\]\s*)?([^;]+);/g)) {
    const list = m[1] === "wire" ? wires : regs;
    for (const raw of m[2].split(",")) {
      const id = raw.trim().split(/\s*=/)[0].trim();
      if (/^[A-Za-z_]\w*$/.test(id) && !list.includes(id)) list.push(id);
    }
  }

  // Continuous assignments: `assign target = expr;`
  const assigns: VerilogAssign[] = [];
  for (const m of body.matchAll(/\bassign\s+([A-Za-z_]\w*)\s*=\s*([^;]+);/g)) {
    assigns.push({ target: m[1], expr: m[2].trim() });
  }

  // Clocked sequential blocks: `always @(posedge clk [or posedge/negedge rst]) ...`
  const clocked: VerilogClocked[] = [];
  const alwaysRe = /\balways\s*@\s*\(\s*(posedge|negedge)\s+([A-Za-z_]\w*)(?:\s+or\s+(posedge|negedge)\s+([A-Za-z_]\w*))?\s*\)\s*/g;
  for (const m of body.matchAll(alwaysRe)) {
    const edge = m[1] as "posedge" | "negedge";
    const clock = m[2];
    const resetEdge = m[3] as "posedge" | "negedge" | undefined;
    const resetSig = m[4];
    const start = m.index! + m[0].length;
    const block = extractStatement(body, start);
    parseAlwaysBody(block, clock, edge, resetSig ? { signal: resetSig, edge: resetEdge! } : undefined, clocked);
  }

  return { name, ports, wires, regs, assigns, clocked };
}

/** Extracts one statement or begin...end block starting at `pos`. */
function extractStatement(body: string, pos: number): string {
  const rest = body.slice(pos).trimStart();
  if (rest.startsWith("begin")) {
    let depth = 0;
    const re = /\b(begin|end)\b/g;
    for (const m of rest.matchAll(re)) {
      if (m[1] === "begin") depth++;
      else if (--depth === 0) return rest.slice(5, m.index!).trim();
    }
    throw new Error("Verilog begin block is missing a matching end.");
  }
  const semi = rest.indexOf(";");
  if (semi < 0) throw new Error("Verilog statement is missing ';'.");
  // Handle single-statement if (...) stmt else stmt
  if (/^if\s*\(/.test(rest)) {
    const afterIf = rest.slice(semi + 1).trimStart();
    if (/^else\b/.test(afterIf)) {
      const elseIdx = rest.indexOf("else", semi + 1);
      const endSemi = rest.indexOf(";", elseIdx);
      if (endSemi >= 0) return rest.slice(0, endSemi + 1);
    }
  }
  return rest.slice(0, semi + 1);
}

/** Extracts `target <= expr` assignments from an always block, handling simple if/else reset or mux. */
function parseAlwaysBody(
  block: string,
  clock: string,
  edge: "posedge" | "negedge",
  asyncReset: { signal: string; edge: "posedge" | "negedge" } | undefined,
  out: VerilogClocked[],
) {
  const ifElse = /^if\s*\(\s*([^)]+)\s*\)\s*([\s\S]+?)\s*\belse\b\s*([\s\S]+)$/.exec(block.trim());
  if (ifElse) {
    const cond = ifElse[1].trim();
    const thenAssigns = collectNonBlocking(ifElse[2]);
    const elseAssigns = collectNonBlocking(ifElse[3]);
    const isReset = asyncReset && (cond === asyncReset.signal || cond === `!${asyncReset.signal}` || cond === `~${asyncReset.signal}`);
    const targets = new Set([...thenAssigns.keys(), ...elseAssigns.keys()]);
    for (const target of targets) {
      const tVal = thenAssigns.get(target) ?? target;
      const eVal = elseAssigns.get(target) ?? target;
      if (isReset && asyncReset) {
        out.push({ clock, edge, reset: { signal: asyncReset.signal, edge: asyncReset.edge, value: tVal }, target, expr: eVal });
      } else {
        out.push({ clock, edge, target, expr: `(${cond}) ? (${tVal}) : (${eVal})` });
      }
    }
    return;
  }
  for (const [target, expr] of collectNonBlocking(block)) {
    out.push({ clock, edge, target, expr });
  }
}

function collectNonBlocking(text: string): Map<string, string> {
  const clean = text.replace(/^\s*begin\b/, "").replace(/\bend\s*$/, "");
  const out = new Map<string, string>();
  for (const m of clean.matchAll(/([A-Za-z_]\w*)\s*(?:<=|=)\s*([^;]+);/g)) {
    out.set(m[1], m[2].trim());
  }
  return out;
}

/**
 * Compiles a Verilog boolean/ternary expression over scalar logic signals into an ngspice
 * B-source expression that evaluates to 0 (logic low) or 1 (logic high).
 * Every signal `s` is normalized to boolean via `(v(s) > vth)`.
 */
export function compileVerilogExpr(expr: string, vth: number): string {
  const tokens = tokenizeVerilog(expr);
  let i = 0;
  const peek = () => tokens[i];
  const eat = (tok: string) => {
    if (tokens[i] !== tok) throw new Error(`Expected "${tok}" in Verilog expression "${expr}"`);
    i++;
  };
  const vthStr = fmt(vth);
  const toBool = (e: string) => `((${e}) > 0.5)`;

  function parseTernary(): string {
    const c = parseLogOr();
    if (peek() === "?") {
      i++;
      const t = parseTernary();
      eat(":");
      const f = parseTernary();
      return `(${toBool(c)} ? (${t}) : (${f}))`;
    }
    return c;
  }
  function parseLogOr(): string {
    let left = parseLogAnd();
    while (peek() === "||" || peek() === "|") {
      i++;
      const right = parseLogAnd();
      left = `((${toBool(left)} || ${toBool(right)}) ? 1 : 0)`;
    }
    return left;
  }
  function parseLogAnd(): string {
    let left = parseXor();
    while (peek() === "&&" || peek() === "&") {
      i++;
      const right = parseXor();
      left = `((${toBool(left)} && ${toBool(right)}) ? 1 : 0)`;
    }
    return left;
  }
  function parseXor(): string {
    let left = parseEq();
    while (peek() === "^" || peek() === "~^" || peek() === "^~") {
      const op = tokens[i++];
      const right = parseEq();
      const l = toBool(left);
      const r = toBool(right);
      left = op === "^" ? `(((${l} && !(${r})) || (!(${l}) && ${r})) ? 1 : 0)` : `(((${l} && ${r}) || (!(${l}) && !(${r}))) ? 1 : 0)`;
    }
    return left;
  }
  function parseEq(): string {
    let left = parseUnary();
    while (peek() === "==" || peek() === "!=") {
      const op = tokens[i++];
      const right = parseUnary();
      const l = toBool(left);
      const r = toBool(right);
      left = op === "==" ? `(((${l} && ${r}) || (!(${l}) && !(${r}))) ? 1 : 0)` : `(((${l} && !(${r})) || (!(${l}) && ${r})) ? 1 : 0)`;
    }
    return left;
  }
  function parseUnary(): string {
    if (peek() === "~" || peek() === "!") {
      i++;
      const x = parseUnary();
      return `(${toBool(x)} ? 0 : 1)`;
    }
    return parsePrimary();
  }
  function parsePrimary(): string {
    const tok = tokens[i++];
    if (tok === undefined) throw new Error(`Unexpected end of Verilog expression "${expr}"`);
    if (tok === "(") {
      const inner = parseTernary();
      eat(")");
      return inner;
    }
    // Verilog literals: 1'b0, 1'b1, 0, 1
    if (/^\d+'[bB][01]$/.test(tok)) return tok.endsWith("1") ? "1" : "0";
    if (/^\d+'[dDhH][0-9a-fA-F]+$/.test(tok)) {
      const [, base, digits] = /'([dDhH])([0-9a-fA-F]+)$/.exec(tok)!;
      return parseInt(digits, base.toLowerCase() === "h" ? 16 : 10) !== 0 ? "1" : "0";
    }
    if (/^\d+$/.test(tok)) return Number(tok) !== 0 ? "1" : "0";
    if (/^[A-Za-z_]\w*$/.test(tok)) return `(v(${tok.toLowerCase()}) > ${vthStr} ? 1 : 0)`;
    throw new Error(`Unexpected token "${tok}" in Verilog expression "${expr}"`);
  }

  const out = parseTernary();
  if (i !== tokens.length) throw new Error(`Unexpected "${tokens[i]}" in Verilog expression "${expr}"`);
  return out;
}

function tokenizeVerilog(src: string): string[] {
  const out: string[] = [];
  const re = /\s*(\d+'[bBdDhH][0-9a-fA-F_]+|\d+|[A-Za-z_]\w*|&&|\|\||==|!=|~\^|\^~|[~!&|^?:()])/gy;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    out.push(m[1].replace(/_/g, ""));
    last = re.lastIndex;
  }
  if (src.slice(last).trim().length > 0) throw new Error(`Cannot parse Verilog expression near "${src.slice(last).trim()}"`);
  return out;
}

/**
 * Emits a self-contained ngspice `.subckt` for a parsed Verilog module.
 * Logic 0 = 0 V, Logic 1 = `vdd` V, input threshold = `vdd / 2`.
 * Outputs use an RC edge shaper (tau = 20 ps) for fast, glitch-free transient convergence,
 * and clocked registers use a master-slave transmission-gate-style latch with smooth tanh gain.
 */
export function compileVerilogSubckt(parsed: ParsedVerilog, subcktName: string, vdd: number): string[] {
  const vth = vdd / 2;
  const vddStr = fmt(vdd);
  const vthStr = fmt(vth);
  const slope = fmt(20 / Math.max(vdd, 0.5));
  const lines: string[] = [`.subckt ${subcktName} ${parsed.ports.map((p) => p.name.toLowerCase()).join(" ")}`];
  let idx = 0;

  // Combinational assignments: raw behavioral voltage -> 20 ps RC filter to avoid discontinuous steps.
  for (const a of parsed.assigns) {
    const n = ++idx;
    const tgt = a.target.toLowerCase();
    const expr = compileVerilogExpr(a.expr, vth);
    lines.push(`Bcomb${n} _c${n} 0 V = ${vddStr} * (${expr})`);
    lines.push(`Rcomb${n} _c${n} ${tgt} 1k`);
    lines.push(`Ccomb${n} ${tgt} 0 20f`);
  }

  // Clocked registers: master-slave latch driven by clock polarity (transparent on opposite phase, holds on active edge).
  for (const reg of parsed.clocked) {
    const n = ++idx;
    const tgt = reg.target.toLowerCase();
    const clk = reg.clock.toLowerCase();
    const dExpr = compileVerilogExpr(reg.expr, vth);
    const clkHigh = reg.edge === "posedge" ? `(v(${clk}) > ${vthStr})` : `(v(${clk}) < ${vthStr})`;
    const rstExpr = reg.reset
      ? reg.reset.edge === "posedge"
        ? `(v(${reg.reset.signal.toLowerCase()}) > ${vthStr})`
        : `(v(${reg.reset.signal.toLowerCase()}) < ${vthStr})`
      : null;
    const rstVal = reg.reset ? compileVerilogExpr(reg.reset.value, vth) : "0";
    // Compute next-state D voltage at _d{n}.
    lines.push(`Bd${n} _d${n} 0 V = ${vddStr} * (${dExpr})`);
    // Master latch tracks D when clock is INACTIVE, holds when clock is ACTIVE (edge-triggered!).
    const mTrack = rstExpr
      ? `(${rstExpr} ? (${vddStr} * (${rstVal})) : (${clkHigh} ? v(_m${n}) : v(_d${n})))`
      : `(${clkHigh} ? v(_m${n}) : v(_d${n}))`;
    // Slave latch tracks Master when clock is ACTIVE, holds when clock is INACTIVE.
    const sTrack = rstExpr
      ? `(${rstExpr} ? (${vddStr} * (${rstVal})) : (${clkHigh} ? v(_m${n}) : v(_s${n})))`
      : `(${clkHigh} ? v(_m${n}) : v(_s${n}))`;
    // Smooth regenerative feedback + small RC time constant (15 ps) prevents algebraic loops and converges cleanly.
    lines.push(`Bm${n} _mi${n} 0 V = ${mTrack}`);
    lines.push(`Rm${n} _mi${n} _m${n} 1k`);
    lines.push(`Cm${n} _m${n} 0 15f`);
    lines.push(`Bs${n} _si${n} 0 V = ${sTrack}`);
    lines.push(`Rs${n} _si${n} _s${n} 1k`);
    lines.push(`Cs${n} _s${n} 0 15f`);
    // Clean buffered output rail-to-rail via tanh.
    lines.push(`Bq${n} _qi${n} 0 V = ${vddStr} * 0.5 * (1 + tanh(${slope} * (v(_s${n}) - ${vthStr})))`);
    lines.push(`Rq${n} _qi${n} ${tgt} 1k`);
    lines.push(`Cq${n} ${tgt} 0 15f`);
  }

  lines.push(`.ends ${subcktName}`);
  return lines;
}

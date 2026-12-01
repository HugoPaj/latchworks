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
  /** Bit widths of declared ports, wires and regs (entries > 1 for vectors). */
  widths?: Record<string, number>;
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

// ---------- statement-level tokenizer & recursive-descent parser for `always` blocks ----------

interface SrcToken {
  text: string;
  pos: number;
  end: number;
}

function tokenizeStatements(src: string): SrcToken[] {
  const out: SrcToken[] = [];
  const re = /\s*(\d+'[bBdDhHoO][0-9a-fA-F_xXzZ]+|[A-Za-z_]\w*|\d+|<=|>=|==|!=|===|!==|&&|\|\||<<|>>|~\^|\^~|@\s*\*|[:;,()[\]{}@=<>+\-*/%!&|^~?])/gy;
  let idx = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    out.push({ text: m[1], pos: m.index + (m[0].length - m[1].length), end: re.lastIndex });
    idx = re.lastIndex;
  }
  const rest = src.slice(idx).trim();
  if (rest.length > 0) throw new Error(`Cannot parse Verilog near "${rest.slice(0, 32)}"`);
  return out;
}

type AlwaysStmt =
  | { kind: "block"; stmts: AlwaysStmt[] }
  | { kind: "assign"; target: string; expr: string }
  | { kind: "if"; cond: string; thenStmt: AlwaysStmt; elseStmt?: AlwaysStmt }
  | { kind: "case"; sel: string; items: { pats: string[]; stmt: AlwaysStmt }[]; defaultStmt?: AlwaysStmt }
  | { kind: "noop" };

function parseAlwaysBlock(body: string, startPos: number): { stmt: AlwaysStmt; endPos: number } {
  const sub = body.slice(startPos);
  const toks = tokenizeStatements(sub);
  let i = 0;
  const peek = () => toks[i]?.text;
  const atEnd = () => i >= toks.length;
  const eat = (tok: string) => {
    if (toks[i]?.text !== tok) throw new Error(`Expected "${tok}" in Verilog always block, got "${toks[i]?.text ?? "EOF"}"`);
    i++;
  };
  const sliceBetween = (fromIdx: number, toIdxExclusive: number): string => {
    if (fromIdx >= toIdxExclusive) return "";
    return sub.slice(toks[fromIdx].pos, toks[toIdxExclusive - 1].end).trim();
  };

  function readBalancedParens(): string {
    eat("(");
    const startIdx = i;
    let depth = 1;
    while (!atEnd() && depth > 0) {
      const t = toks[i++].text;
      if (t === "(") depth++;
      else if (t === ")") depth--;
    }
    if (depth !== 0) throw new Error("Unclosed '(' in Verilog condition.");
    return sliceBetween(startIdx, i - 1);
  }

  function readUntil(stops: string[]): string {
    const startIdx = i;
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    while (!atEnd()) {
      const t = toks[i].text;
      if (t === "(") pDepth++;
      else if (t === ")") pDepth = Math.max(0, pDepth - 1);
      else if (t === "[") bDepth++;
      else if (t === "]") bDepth = Math.max(0, bDepth - 1);
      else if (t === "{") cDepth++;
      else if (t === "}") cDepth = Math.max(0, cDepth - 1);
      else if (pDepth === 0 && bDepth === 0 && cDepth === 0 && stops.includes(t)) break;
      i++;
    }
    return sliceBetween(startIdx, i);
  }

  function parseStmt(): AlwaysStmt {
    if (atEnd()) throw new Error("Unexpected end of Verilog always block.");
    const t = peek()!;
    if (t === ";") {
      i++;
      return { kind: "noop" };
    }
    if (t === "begin") {
      i++;
      if (peek() === ":") {
        i++;
        if (!atEnd()) i++; // skip optional `begin : label`
      }
      const stmts: AlwaysStmt[] = [];
      while (!atEnd() && peek() !== "end") stmts.push(parseStmt());
      eat("end");
      return { kind: "block", stmts };
    }
    if (t === "if") {
      i++;
      const cond = readBalancedParens();
      const thenStmt = parseStmt();
      let elseStmt: AlwaysStmt | undefined;
      if (peek() === "else") {
        i++;
        elseStmt = parseStmt();
      }
      return { kind: "if", cond, thenStmt, elseStmt };
    }
    if (t === "case" || t === "casez" || t === "casex") {
      i++;
      const sel = readBalancedParens();
      const items: { pats: string[]; stmt: AlwaysStmt }[] = [];
      let defaultStmt: AlwaysStmt | undefined;
      while (!atEnd() && peek() !== "endcase") {
        if (peek() === "default") {
          i++;
          if (peek() === ":") i++;
          defaultStmt = parseStmt();
        } else {
          const pats: string[] = [];
          while (!atEnd()) {
            const p = readUntil([",", ":"]);
            if (p) pats.push(p);
            if (peek() === ",") {
              i++;
              continue;
            }
            break;
          }
          eat(":");
          const stmt = parseStmt();
          items.push({ pats, stmt });
        }
      }
      eat("endcase");
      return { kind: "case", sel, items, defaultStmt };
    }
    // Assignment: target [optional bit-select] (<= | =) expr ;
    const target = toks[i++].text;
    if (!/^[A-Za-z_]\w*$/.test(target)) throw new Error(`Expected assignment target in Verilog, got "${target}"`);
    if (peek() === "[") {
      while (!atEnd() && peek() !== "]") i++;
      eat("]");
    }
    const op = peek();
    if (op !== "<=" && op !== "=") throw new Error(`Expected "=" or "<=" after "${target}" in Verilog statement`);
    i++;
    const expr = readUntil([";"]);
    eat(";");
    return { kind: "assign", target, expr };
  }

  const stmt = parseStmt();
  const endPos = i > 0 ? startPos + toks[i - 1].end : startPos;
  return { stmt, endPos };
}

function evalAlwaysStmt(stmt: AlwaysStmt, state: Map<string, string>, selfFallback: boolean): Map<string, string> {
  const next = new Map(state);
  switch (stmt.kind) {
    case "noop":
      return next;
    case "assign":
      next.set(stmt.target, stmt.expr);
      return next;
    case "block": {
      let cur = next;
      for (const s of stmt.stmts) cur = evalAlwaysStmt(s, cur, selfFallback);
      return cur;
    }
    case "if": {
      const tMap = evalAlwaysStmt(stmt.thenStmt, state, selfFallback);
      const eMap = stmt.elseStmt ? evalAlwaysStmt(stmt.elseStmt, state, selfFallback) : state;
      const targets = new Set([...tMap.keys(), ...eMap.keys()]);
      const out = new Map<string, string>();
      for (const target of targets) {
        const tv = tMap.get(target) ?? (selfFallback ? target : "0");
        const ev = eMap.get(target) ?? (selfFallback ? target : "0");
        out.set(target, tv === ev ? tv : `(${stmt.cond}) ? (${tv}) : (${ev})`);
      }
      return out;
    }
    case "case": {
      let cur = stmt.defaultStmt ? evalAlwaysStmt(stmt.defaultStmt, state, selfFallback) : new Map(state);
      for (let k = stmt.items.length - 1; k >= 0; k--) {
        const item = stmt.items[k];
        const iMap = evalAlwaysStmt(item.stmt, state, selfFallback);
        const cond = item.pats.map((p) => `((${stmt.sel}) == (${p}))`).join(" || ");
        const targets = new Set([...iMap.keys(), ...cur.keys()]);
        const merged = new Map<string, string>();
        for (const target of targets) {
          const iv = iMap.get(target) ?? (selfFallback ? target : "0");
          const cv = cur.get(target) ?? (selfFallback ? target : "0");
          merged.set(target, iv === cv ? iv : `(${cond}) ? (${iv}) : (${cv})`);
        }
        cur = merged;
      }
      return cur;
    }
  }
}

function isResetCondition(cond: string, sig: string): boolean {
  const c = cond.replace(/\s+/g, "").replace(/^\((.*)\)$/, "$1");
  return (
    c === sig ||
    c === `!${sig}` ||
    c === `~${sig}` ||
    c === `${sig}==1'b1` ||
    c === `${sig}==1'b0` ||
    c === `${sig}==1` ||
    c === `${sig}==0`
  );
}

function unwrapSingleIf(stmt: AlwaysStmt): Extract<AlwaysStmt, { kind: "if" }> | null {
  if (stmt.kind === "if") return stmt;
  if (stmt.kind === "block" && stmt.stmts.length === 1 && stmt.stmts[0].kind === "if") return stmt.stmts[0];
  return null;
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
  const widths: Record<string, number> = {};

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
        if (curWidth > 1) widths[p.name] = curWidth;
      } else {
        const bare = /^(?:(?:wire|reg)\s+)?(?:\[\s*\d+\s*:\s*\d+\s*\]\s+)?([A-Za-z_]\w*)$/.exec(item);
        if (!bare) throw new Error(`Cannot read Verilog port "${item}"`);
        portOrder.push(bare[1]);
        if (curDir) {
          portMap.set(bare[1], { name: bare[1], dir: curDir, width: curWidth });
          if (curWidth > 1) widths[bare[1]] = curWidth;
        }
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
      if (width > 1) widths[cleanId] = width;
      if (!portOrder.includes(cleanId)) portOrder.push(cleanId);
    }
  }
  for (const id of portOrder) {
    const p = portMap.get(id);
    if (!p) throw new Error(`Verilog port "${id}" has no input/output declaration.`);
    ports.push(p);
  }
  if (!ports.length) throw new Error(`Verilog module "${name}" must have at least one port.`);

  for (const m of body.matchAll(/\b(wire|reg)\s+(\[\s*\d+\s*:\s*\d+\s*\]\s*)?([^;]+);/g)) {
    const list = m[1] === "wire" ? wires : regs;
    const width = parseWidth(m[2]);
    for (const raw of m[3].split(",")) {
      const id = raw.trim().split(/\s*=/)[0].trim();
      if (/^[A-Za-z_]\w*$/.test(id)) {
        if (!list.includes(id)) list.push(id);
        if (width > 1 && widths[id] === undefined) widths[id] = width;
      }
    }
  }

  // Continuous assignments: `assign target = expr;`
  const assigns: VerilogAssign[] = [];
  for (const m of body.matchAll(/\bassign\s+([A-Za-z_]\w*)\s*=\s*([^;]+);/g)) {
    assigns.push({ target: m[1], expr: m[2].trim() });
  }

  // Always blocks: clocked `always @(posedge/negedge ...)` and combinational `always @*` / `always @(...)`.
  const clocked: VerilogClocked[] = [];
  const alwaysHeaderRe = /\balways\s*@\s*(\*|\([^)]*\))\s*/g;
  for (const m of body.matchAll(alwaysHeaderRe)) {
    const sens = m[1].trim();
    const start = m.index! + m[0].length;
    const { stmt } = parseAlwaysBlock(body, start);
    const edgeRe = /^\(\s*(posedge|negedge)\s+([A-Za-z_]\w*)(?:\s*(?:or|,)\s*(posedge|negedge)\s+([A-Za-z_]\w*))?\s*\)$/.exec(sens);
    if (edgeRe) {
      const edge = edgeRe[1] as "posedge" | "negedge";
      const clock = edgeRe[2];
      const resetEdge = edgeRe[3] as "posedge" | "negedge" | undefined;
      const resetSig = edgeRe[4];
      const asyncReset = resetSig ? { signal: resetSig, edge: resetEdge! } : undefined;
      const ifNode = asyncReset ? unwrapSingleIf(stmt) : null;
      if (asyncReset && ifNode && isResetCondition(ifNode.cond, asyncReset.signal)) {
        const rstMap = evalAlwaysStmt(ifNode.thenStmt, new Map(), false);
        const nxtMap = ifNode.elseStmt ? evalAlwaysStmt(ifNode.elseStmt, new Map(), true) : new Map<string, string>();
        const targets = new Set([...rstMap.keys(), ...nxtMap.keys()]);
        for (const target of targets) {
          clocked.push({
            clock,
            edge,
            reset: { signal: asyncReset.signal, edge: asyncReset.edge, value: rstMap.get(target) ?? target },
            target,
            expr: nxtMap.get(target) ?? target,
          });
        }
      } else {
        const res = evalAlwaysStmt(stmt, new Map(), true);
        for (const [target, expr] of res) clocked.push({ clock, edge, target, expr });
      }
    } else {
      // Combinational always @* / always @(*) / always @(a or b)
      const res = evalAlwaysStmt(stmt, new Map(), false);
      for (const [target, expr] of res) assigns.push({ target, expr });
    }
  }

  return { name, ports, wires, regs, ...(Object.keys(widths).length ? { widths } : {}), assigns, clocked };
}

interface CompiledExpr {
  code: string;
  width: number;
}

const pow2 = (k: number) => String(Math.pow(2, k));
const mod2W = (expr: string, width: number) => {
  const m = pow2(width);
  return `((${expr}) - ${m} * floor((${expr}) / ${m}))`;
};

/**
 * Compiles a Verilog boolean, arithmetic, vector/bus, bit-select, or ternary expression
 * into an ngspice B-source expression.
 * Scalar signals (`width === 1`) normalize via `(v(s) > vth ? 1 : 0)` and evaluate to `0` or `1`;
 * multi-bit vector signals (`width > 1`, declared in `widths`) read as integers `floor(v(s) + 0.5)`.
 */
export function compileVerilogExpr(expr: string, vth: number, widths: Record<string, number> = {}): string {
  const tokens = tokenizeVerilog(expr);
  let i = 0;
  const peek = () => tokens[i];
  const eat = (tok: string) => {
    if (tokens[i] !== tok) throw new Error(`Expected "${tok}" in Verilog expression "${expr}"`);
    i++;
  };
  const vthStr = fmt(vth);
  const toBool = (e: string) => `((${e}) > 0.5)`;
  const bitAt = (code: string, k: number): string => {
    const d1 = pow2(k);
    const d2 = pow2(k + 1);
    return k === 0 ? `(floor(${code}) - 2 * floor((${code}) / 2))` : `(floor((${code}) / ${d1}) - 2 * floor((${code}) / ${d2}))`;
  };
  const bitwiseBin = (a: CompiledExpr, b: CompiledExpr, op: "&" | "|" | "^" | "~^" | "^~"): CompiledExpr => {
    const w = Math.min(16, Math.max(a.width, b.width));
    const terms: string[] = [];
    for (let k = 0; k < w; k++) {
      const ba = `(${bitAt(a.code, k)} > 0.5)`;
      const bb = `(${bitAt(b.code, k)} > 0.5)`;
      let cond: string;
      if (op === "&") cond = `(${ba} && ${bb})`;
      else if (op === "|") cond = `(${ba} || ${bb})`;
      else if (op === "^") cond = `((${ba} && !(${bb})) || (!(${ba}) && ${bb}))`;
      else cond = `((${ba} && ${bb}) || (!(${ba}) && !(${bb})))`;
      const scale = k === 0 ? "" : `${pow2(k)} * `;
      terms.push(`(${scale}(${cond} ? 1 : 0))`);
    }
    return { code: `(${terms.join(" + ")})`, width: w };
  };

  function parseTernary(): CompiledExpr {
    const c = parseLogOr();
    if (peek() === "?") {
      i++;
      const t = parseTernary();
      eat(":");
      const f = parseTernary();
      return { code: `(${toBool(c.code)} ? (${t.code}) : (${f.code}))`, width: Math.max(t.width, f.width) };
    }
    return c;
  }
  function parseLogOr(): CompiledExpr {
    let left = parseLogAnd();
    while (peek() === "||") {
      i++;
      const right = parseLogAnd();
      left = { code: `((${toBool(left.code)} || ${toBool(right.code)}) ? 1 : 0)`, width: 1 };
    }
    return left;
  }
  function parseLogAnd(): CompiledExpr {
    let left = parseBitOr();
    while (peek() === "&&") {
      i++;
      const right = parseBitOr();
      left = { code: `((${toBool(left.code)} && ${toBool(right.code)}) ? 1 : 0)`, width: 1 };
    }
    return left;
  }
  function parseBitOr(): CompiledExpr {
    let left = parseXor();
    while (peek() === "|") {
      i++;
      const right = parseXor();
      if (left.width === 1 && right.width === 1) {
        left = { code: `((${toBool(left.code)} || ${toBool(right.code)}) ? 1 : 0)`, width: 1 };
      } else {
        left = bitwiseBin(left, right, "|");
      }
    }
    return left;
  }
  function parseXor(): CompiledExpr {
    let left = parseBitAnd();
    while (peek() === "^" || peek() === "~^" || peek() === "^~") {
      const op = tokens[i++] as "^" | "~^" | "^~";
      const right = parseBitAnd();
      if (left.width === 1 && right.width === 1) {
        const l = toBool(left.code);
        const r = toBool(right.code);
        left = {
          code: op === "^" ? `(((${l} && !(${r})) || (!(${l}) && ${r})) ? 1 : 0)` : `(((${l} && ${r}) || (!(${l}) && !(${r}))) ? 1 : 0)`,
          width: 1,
        };
      } else {
        left = bitwiseBin(left, right, op);
      }
    }
    return left;
  }
  function parseBitAnd(): CompiledExpr {
    let left = parseEq();
    while (peek() === "&") {
      i++;
      const right = parseEq();
      if (left.width === 1 && right.width === 1) {
        left = { code: `((${toBool(left.code)} && ${toBool(right.code)}) ? 1 : 0)`, width: 1 };
      } else {
        left = bitwiseBin(left, right, "&");
      }
    }
    return left;
  }
  function parseEq(): CompiledExpr {
    let left = parseRel();
    while (peek() === "==" || peek() === "!=" || peek() === "===" || peek() === "!==") {
      const op = tokens[i++];
      const right = parseRel();
      if (left.width === 1 && right.width === 1) {
        const l = toBool(left.code);
        const r = toBool(right.code);
        const isEq = op === "==" || op === "===";
        left = {
          code: isEq ? `(((${l} && ${r}) || (!(${l}) && !(${r}))) ? 1 : 0)` : `(((${l} && !(${r})) || (!(${l}) && ${r})) ? 1 : 0)`,
          width: 1,
        };
      } else {
        const isEq = op === "==" || op === "===";
        left = {
          code: isEq ? `(abs((${left.code}) - (${right.code})) < 0.5 ? 1 : 0)` : `(abs((${left.code}) - (${right.code})) >= 0.5 ? 1 : 0)`,
          width: 1,
        };
      }
    }
    return left;
  }
  function parseRel(): CompiledExpr {
    let left = parseShift();
    while (peek() === "<" || peek() === "<=" || peek() === ">" || peek() === ">=") {
      const op = tokens[i++];
      const right = parseShift();
      const cmp =
        op === "<" ? `((${left.code}) < (${right.code}) - 0.5)` :
        op === "<=" ? `((${left.code}) < (${right.code}) + 0.5)` :
        op === ">" ? `((${left.code}) > (${right.code}) + 0.5)` :
        `((${left.code}) > (${right.code}) - 0.5)`;
      left = { code: `(${cmp} ? 1 : 0)`, width: 1 };
    }
    return left;
  }
  function parseShift(): CompiledExpr {
    let left = parseAdd();
    while (peek() === "<<" || peek() === ">>") {
      const op = tokens[i++];
      const right = parseAdd();
      const shiftConst = /^\d+$/.test(right.code) ? Number(right.code) : null;
      const factor = shiftConst !== null ? pow2(shiftConst) : `(2**(${right.code}))`;
      left = {
        code: op === "<<" ? `((${left.code}) * ${factor})` : `(floor((${left.code}) / ${factor}))`,
        width: Math.max(left.width, 2),
      };
    }
    return left;
  }
  function parseAdd(): CompiledExpr {
    let left = parseMul();
    while (peek() === "+" || peek() === "-") {
      const op = tokens[i++];
      const right = parseMul();
      left = { code: `((${left.code}) ${op} (${right.code}))`, width: Math.max(left.width, right.width, 2) };
    }
    return left;
  }
  function parseMul(): CompiledExpr {
    let left = parseUnary();
    while (peek() === "*" || peek() === "/") {
      const op = tokens[i++];
      const right = parseUnary();
      left = { code: `((${left.code}) ${op} (${right.code}))`, width: Math.max(left.width, right.width, 2) };
    }
    return left;
  }
  function parseUnary(): CompiledExpr {
    if (peek() === "!") {
      i++;
      const x = parseUnary();
      return { code: `(${toBool(x.code)} ? 0 : 1)`, width: 1 };
    }
    if (peek() === "~") {
      i++;
      const x = parseUnary();
      if (x.width === 1) return { code: `(${toBool(x.code)} ? 0 : 1)`, width: 1 };
      const mask = Math.pow(2, x.width) - 1;
      return { code: `(${mask} - ${mod2W(x.code, x.width)})`, width: x.width };
    }
    if (peek() === "-") {
      i++;
      const x = parseUnary();
      return { code: `(-(${x.code}))`, width: Math.max(x.width, 2) };
    }
    return parsePrimary();
  }
  function parsePrimary(): CompiledExpr {
    const tok = tokens[i++];
    if (tok === undefined) throw new Error(`Unexpected end of Verilog expression "${expr}"`);
    if (tok === "(") {
      const inner = parseTernary();
      eat(")");
      return inner;
    }
    if (tok === "{") {
      const parts: CompiledExpr[] = [];
      while (peek() !== undefined && peek() !== "}") {
        parts.push(parseTernary());
        if (peek() === ",") i++;
        else break;
      }
      eat("}");
      let shift = 0;
      const terms: string[] = [];
      for (let k = parts.length - 1; k >= 0; k--) {
        const p = parts[k];
        const masked = p.width === 1 ? `(${toBool(p.code)} ? 1 : 0)` : mod2W(p.code, p.width);
        terms.push(shift === 0 ? masked : `(${masked} * ${pow2(shift)})`);
        shift += p.width;
      }
      return { code: `(${terms.reverse().join(" + ")})`, width: Math.max(1, shift) };
    }
    // Verilog sized literals: N'b..., N'd..., N'h..., N'o...
    const lit = /^(\d+)'([bBdDhHoO])([0-9a-fA-F]+)$/.exec(tok);
    if (lit) {
      const width = Math.max(1, Number(lit[1]));
      const base = lit[2].toLowerCase();
      const radix = base === "b" ? 2 : base === "o" ? 8 : base === "h" ? 16 : 10;
      const val = parseInt(lit[3], radix);
      const masked = width <= 30 ? val & ((1 << width) - 1) : val % Math.pow(2, width);
      return { code: String(masked), width };
    }
    if (/^\d+$/.test(tok)) {
      const n = Number(tok);
      const width = n <= 1 ? 1 : Math.ceil(Math.log2(n + 1));
      return { code: String(n), width };
    }
    if (/^[A-Za-z_]\w*$/.test(tok)) {
      const sigName = tok.toLowerCase();
      const sigW = widths[tok] ?? widths[sigName] ?? 1;
      // Optional bit-select or part-select: a[k] or a[hi:lo]
      if (peek() === "[") {
        i++;
        const hi = Number(tokens[i++]);
        if (!Number.isInteger(hi) || hi < 0) throw new Error(`Invalid bit index in Verilog expression "${expr}"`);
        let lo = hi;
        if (peek() === ":") {
          i++;
          lo = Number(tokens[i++]);
          if (!Number.isInteger(lo) || lo < 0) throw new Error(`Invalid part-select index in Verilog expression "${expr}"`);
        }
        eat("]");
        const loBit = Math.min(hi, lo);
        const hiBit = Math.max(hi, lo);
        const sliceW = hiBit - loBit + 1;
        if (sigW === 1 && loBit === 0 && sliceW === 1) {
          return { code: `(v(${sigName}) > ${vthStr} ? 1 : 0)`, width: 1 };
        }
        const intVal = `floor(v(${sigName}) + 0.5)`;
        const shifted = loBit === 0 ? intVal : `floor((${intVal}) / ${pow2(loBit)})`;
        const span = pow2(sliceW);
        const hiDiv = pow2(hiBit + 1);
        return { code: `(${shifted} - ${span} * floor((${intVal}) / ${hiDiv}))`, width: sliceW };
      }
      if (sigW > 1) return { code: `floor(v(${sigName}) + 0.5)`, width: sigW };
      return { code: `(v(${sigName}) > ${vthStr} ? 1 : 0)`, width: 1 };
    }
    throw new Error(`Unexpected token "${tok}" in Verilog expression "${expr}"`);
  }

  const out = parseTernary();
  if (i !== tokens.length) throw new Error(`Unexpected "${tokens[i]}" in Verilog expression "${expr}"`);
  return out.code;
}

function tokenizeVerilog(src: string): string[] {
  const out: string[] = [];
  const re = /\s*(\d+'[bBdDhHoO][0-9a-fA-F_]+|\d+|[A-Za-z_]\w*|&&|\|\||===|!==|==|!=|<=|>=|<<|>>|~\^|\^~|[~!&|^?:()[\]{},+\-*/<>])/gy;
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
 * Scalar signals use Logic 0 = 0 V, Logic 1 = `vdd` V, input threshold = `vdd / 2`.
 * Multi-bit vector signals (width > 1) represent unsigned integers `0 .. 2^W - 1`.
 * Outputs use an RC edge shaper (tau = 20 ps) for fast, glitch-free transient convergence,
 * and clocked registers use a master-slave transmission-gate-style latch.
 */
export function compileVerilogSubckt(parsed: ParsedVerilog, subcktName: string, vdd: number): string[] {
  const vth = vdd / 2;
  const vddStr = fmt(vdd);
  const vthStr = fmt(vth);
  const slope = fmt(20 / Math.max(vdd, 0.5));
  const widths: Record<string, number> = { ...(parsed.widths ?? {}) };
  for (const p of parsed.ports) if (p.width > 1) widths[p.name] = p.width;
  const widthOf = (name: string) => widths[name] ?? widths[name.toLowerCase()] ?? 1;
  const lines: string[] = [`.subckt ${subcktName} ${parsed.ports.map((p) => p.name.toLowerCase()).join(" ")}`];
  let idx = 0;

  // Combinational assignments: raw behavioral voltage -> 20 ps RC filter to avoid discontinuous steps.
  for (const a of parsed.assigns) {
    const n = ++idx;
    const tgt = a.target.toLowerCase();
    const w = widthOf(a.target);
    const expr = compileVerilogExpr(a.expr, vth, widths);
    lines.push(`Bcomb${n} _c${n} 0 V = ${w > 1 ? mod2W(expr, w) : `${vddStr} * (${expr})`}`);
    lines.push(`Rcomb${n} _c${n} ${tgt} 1k`);
    lines.push(`Ccomb${n} ${tgt} 0 20f`);
  }

  // Clocked registers: master-slave latch driven by clock polarity (transparent on opposite phase, holds on active edge).
  for (const reg of parsed.clocked) {
    const n = ++idx;
    const tgt = reg.target.toLowerCase();
    const clk = reg.clock.toLowerCase();
    const w = widthOf(reg.target);
    const dExpr = compileVerilogExpr(reg.expr, vth, widths);
    const dVal = w > 1 ? mod2W(dExpr, w) : `${vddStr} * (${dExpr})`;
    const clkHigh = reg.edge === "posedge" ? `(v(${clk}) > ${vthStr})` : `(v(${clk}) < ${vthStr})`;
    const rstExpr = reg.reset
      ? reg.reset.edge === "posedge"
        ? `(v(${reg.reset.signal.toLowerCase()}) > ${vthStr})`
        : `(v(${reg.reset.signal.toLowerCase()}) < ${vthStr})`
      : null;
    const rstRaw = reg.reset ? compileVerilogExpr(reg.reset.value, vth, widths) : "0";
    const rstVal = w > 1 ? mod2W(rstRaw, w) : `${vddStr} * (${rstRaw})`;
    // Compute next-state D voltage at _d{n}.
    lines.push(`Bd${n} _d${n} 0 V = ${dVal}`);
    // Master latch tracks D when clock is INACTIVE, holds when clock is ACTIVE (edge-triggered!).
    const mTrack = rstExpr
      ? `(${rstExpr} ? (${rstVal}) : (${clkHigh} ? v(_m${n}) : v(_d${n})))`
      : `(${clkHigh} ? v(_m${n}) : v(_d${n}))`;
    // Slave latch tracks Master when clock is ACTIVE, holds when clock is INACTIVE.
    const sTrack = rstExpr
      ? `(${rstExpr} ? (${rstVal}) : (${clkHigh} ? v(_m${n}) : v(_s${n})))`
      : `(${clkHigh} ? v(_m${n}) : v(_s${n}))`;
    // Smooth regenerative feedback + small RC time constant (15 ps) prevents algebraic loops and converges cleanly.
    lines.push(`Bm${n} _mi${n} 0 V = ${mTrack}`);
    lines.push(`Rm${n} _mi${n} _m${n} 1k`);
    lines.push(`Cm${n} _m${n} 0 15f`);
    lines.push(`Bs${n} _si${n} 0 V = ${sTrack}`);
    lines.push(`Rs${n} _si${n} _s${n} 1k`);
    lines.push(`Cs${n} _s${n} 0 15f`);
    // Clean buffered output: rail-to-rail tanh for 1-bit scalars, quantized integer for vectors.
    lines.push(
      w > 1
        ? `Bq${n} _qi${n} 0 V = floor(v(_s${n}) + 0.5)`
        : `Bq${n} _qi${n} 0 V = ${vddStr} * 0.5 * (1 + tanh(${slope} * (v(_s${n}) - ${vthStr})))`,
    );
    lines.push(`Rq${n} _qi${n} ${tgt} 1k`);
    lines.push(`Cq${n} ${tgt} 0 15f`);
  }

  lines.push(`.ends ${subcktName}`);
  return lines;
}

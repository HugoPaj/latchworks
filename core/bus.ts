// Bus, vector net, and iterated instance algebra (Virtuoso / xschem compatible).
// Pure: runs in the UI and in Node.
//
// Supported net/bus expressions:
//   - Scalar:              "out", "vdd"
//   - Range:               "data[7:0]", "data<7:0>", "bus[0:3]", "even[6:0:2]"
//   - Concatenation:       "a[3:0],b[1:0],en"
//   - Replication:         "4*vdd", "2*(a,b)"
//   - Single bit tap:      "data[2]" or "data<2>"
//
// Supported iterated instance names:
//   - "Xbuf<3:0>", "M1[7:0]", "R_load<0:3>"

export interface IteratedName {
  /** Base name without the range suffix (e.g. "Xbuf" for "Xbuf<3:0>"). */
  base: string;
  /** Expanded indices in order (e.g. [3, 2, 1, 0]); empty when scalar. */
  indices: number[];
  /** Number of instances (1 when scalar). */
  count: number;
}

const MAX_BUS_WIDTH = 1024;

/** Normalizes a bit index token (e.g. `data<2>` -> `data[2]`, lower-cased). */
export function normalizeBusName(raw: string): string {
  return raw.trim().replace(/\s+/g, "").toLowerCase().replace(/</g, "[").replace(/>/g, "]");
}

/** Splits a comma-separated bus expression at top-level commas (respecting parentheses). */
function splitTopCommas(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts.filter((p) => p.length > 0);
}

/**
 * Expands a bus or scalar net expression into an ordered array of canonical bit names.
 * Examples:
 *   "data[3:0]"       -> ["data[3]", "data[2]", "data[1]", "data[0]"]
 *   "a[1:0],en"       -> ["a[1]", "a[0]", "en"]
 *   "3*vdd"           -> ["vdd", "vdd", "vdd"]
 *   "2*(a,b)"         -> ["a", "b", "a", "b"]
 *   "out"             -> ["out"]
 */
export function expandBusExpr(raw: string): string[] {
  const norm = normalizeBusName(raw);
  if (!norm) return [];
  const out: string[] = [];
  const push = (bit: string) => {
    if (out.length >= MAX_BUS_WIDTH) throw new Error(`Bus "${raw}" exceeds maximum width of ${MAX_BUS_WIDTH} bits.`);
    out.push(bit);
  };

  const evalTerm = (term: string) => {
    // Replication: N*expr or N*(a,b)
    const rep = /^(\d+)\*(.+)$/.exec(term);
    if (rep) {
      const n = Number(rep[1]);
      if (n < 1 || n > MAX_BUS_WIDTH) throw new Error(`Invalid bus multiplier ${n} in "${raw}".`);
      let inner = rep[2];
      if (inner.startsWith("(") && inner.endsWith(")")) inner = inner.slice(1, -1);
      const sub = expandBusExpr(inner);
      for (let i = 0; i < n; i++) for (const b of sub) push(b);
      return;
    }
    if (term.startsWith("(") && term.endsWith(")")) {
      for (const b of expandBusExpr(term.slice(1, -1))) push(b);
      return;
    }
    // Range: name[hi:lo] or name[hi:lo:step]
    const range = /^([a-z0-9_]+)\[(\d+):(\d+)(?::(\d+))?\]$/.exec(term);
    if (range) {
      const base = range[1];
      const a = Number(range[2]);
      const b = Number(range[3]);
      const step = Math.max(1, Number(range[4] ?? 1));
      const dir = a <= b ? 1 : -1;
      for (let k = a; dir > 0 ? k <= b : k >= b; k += dir * step) {
        push(`${base}[${k}]`);
      }
      return;
    }
    // Single bit tap: name[k]
    const bit = /^([a-z0-9_]+)\[(\d+)\]$/.exec(term);
    if (bit) {
      push(`${bit[1]}[${Number(bit[2])}]`);
      return;
    }
    // Plain scalar identifier (clean non-identifier chars except _)
    const clean = term.replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
    if (clean) push(clean);
  };

  for (const part of splitTopCommas(norm)) evalTerm(part);
  return out;
}

/** True when a net/pin name represents a multi-bit bus (> 1 bit). */
export function isBusName(raw: string): boolean {
  try {
    return expandBusExpr(raw).length > 1;
  } catch {
    return false;
  }
}

/** Width (number of bits) of a net or bus expression; returns 1 for a plain scalar net. */
export function busWidth(raw: string): number {
  try {
    return Math.max(1, expandBusExpr(raw).length);
  } catch {
    return 1;
  }
}

/**
 * Converts a canonical net or bit name (e.g. "data[3]") into a SPICE-safe node name ("data_3").
 * Plain names without brackets pass through unchanged; "0" stays "0".
 */
export function spiceNetName(bitName: string): string {
  if (bitName === "0") return "0";
  const m = /^([a-z0-9_]+)\[(\d+)\]$/.exec(bitName.toLowerCase());
  if (m) return `${m[1]}_${m[2]}`;
  return bitName.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "n";
}

/**
 * Parses an iterated instance name such as "Xbuf<3:0>" or "M1[0:7]".
 * Returns `{ base, indices, count }` with `count = 1` and `indices = []` for normal scalar names.
 */
export function parseIteratedName(raw: string): IteratedName {
  const s = raw.trim();
  const m = /^([A-Za-z0-9_]+)\s*[<[]\s*(\d+)\s*:\s*(\d+)(?:\s*:\s*(\d+))?\s*[>\]]$/.exec(s);
  if (!m) return { base: s, indices: [], count: 1 };
  const base = m[1];
  const a = Number(m[2]);
  const b = Number(m[3]);
  const step = Math.max(1, Number(m[4] ?? 1));
  const dir = a <= b ? 1 : -1;
  const indices: number[] = [];
  for (let k = a; dir > 0 ? k <= b : k >= b; k += dir * step) {
    if (indices.length >= MAX_BUS_WIDTH) throw new Error(`Instance "${raw}" exceeds maximum array size (${MAX_BUS_WIDTH}).`);
    indices.push(k);
  }
  return { base, indices, count: Math.max(1, indices.length) };
}

/**
 * Slices a net/bus attached to a pin of an iterated instance of width `instCount`.
 * - If the net is scalar (width 1): shared across every element (`bits[0]` for all `i`).
 * - If the net width equals `instCount`: 1-to-1 bit slice (`bits[i]` for element `i`).
 * - If the net width is an exact multiple `k * instCount` (for a `k`-bit block port): returns the `k`-bit slice.
 * - Otherwise throws a plain-language width mismatch error.
 */
export function sliceBusForInstance(netExpr: string, instCount: number, portWidth = 1, label = ""): string[] {
  const bits = expandBusExpr(netExpr);
  if (bits.length === 0) return Array.from({ length: instCount * portWidth }, () => "0");
  if (instCount === 1) {
    if (portWidth === 1 && bits.length === 1) return bits;
    if (bits.length === portWidth) return bits;
    if (bits.length === 1) return Array.from({ length: portWidth }, () => bits[0]);
    throw new Error(`${label || "Bus"} width mismatch: net "${netExpr}" has ${bits.length} bits, expected ${portWidth}.`);
  }
  if (bits.length === 1) {
    // Scalar net fans out to every element of the iterated instance.
    return Array.from({ length: instCount * portWidth }, () => bits[0]);
  }
  if (bits.length === portWidth) {
    // A bus matching the single-element port width fans out to every element.
    const out: string[] = [];
    for (let i = 0; i < instCount; i++) out.push(...bits);
    return out;
  }
  if (bits.length === instCount * portWidth) {
    return bits;
  }
  throw new Error(`${label || "Bus"} width mismatch: net "${netExpr}" has ${bits.length} bits, cannot match ${instCount} × ${portWidth}-bit pin.`);
}

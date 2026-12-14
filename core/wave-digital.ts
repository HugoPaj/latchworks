// Digital views of analog waveforms: a net read as logic (0 / 1 / X) against a threshold with a
// hysteresis band, several such nets decoded as a bus (hex, unsigned, signed, binary), and the
// bit order of a bus inferred from its nets' names (`d[3]`, `d_3`, `d<3>`). The result viewer's
// logic and bus lanes (app/src/ui/wave-digital-lanes.ts) draw these.
// Pure: runs in the UI and in Node.

export type LogicLevel = 0 | 1 | "X";

/** A stretch of time at one logic level; consecutive segments abut (`t1` of one is `t0` of the next). */
export interface LogicSegment {
  t0: number;
  t1: number;
  level: LogicLevel;
}

export type Radix = "hex" | "unsigned" | "signed" | "binary";

export const RADIX_LABEL: Record<Radix, string> = { hex: "Hexadecimal", unsigned: "Unsigned decimal", signed: "Signed decimal", binary: "Binary" };

/** A stretch of time at one bus value. `code` is null where any bit is X (`value` is then "X"). */
export interface BusSegment {
  t0: number;
  t1: number;
  value: string;
  code: bigint | null;
}

/**
 * The level of one sample: 1 above the band, 0 below it, X inside it (edges included). The band
 * is `threshold` ± `hysteresis` / 2; with no hysteresis only the threshold itself is X.
 */
export function levelOf(v: number, threshold: number, hysteresis = 0): LogicLevel {
  const h = Math.max(0, hysteresis) / 2;
  if (v > threshold + h) return 1;
  if (v < threshold - h) return 0;
  return "X";
}

/**
 * Analog samples as logic segments. Between two samples the trace is taken as a straight line,
 * so a level starts where the line crosses the band's edge: an edge through the band is X for
 * the time it spends inside it (mid-transition). NaN samples are X. `times` ascend or descend
 * (a DC sweep may run downwards); the segments always ascend.
 */
export function toLogic(times: ArrayLike<number>, values: ArrayLike<number>, threshold: number, hysteresis = 0): LogicSegment[] {
  const n = Math.min(times.length, values.length);
  const out: LogicSegment[] = [];
  if (n === 0) return out;
  if (n >= 2 && times[0] > times[n - 1]) {
    const t: number[] = new Array(n);
    const v: number[] = new Array(n);
    for (let i = 0; i < n; i++) (t[i] = times[n - 1 - i]), (v[i] = values[n - 1 - i]);
    return toLogic(t, v, threshold, hysteresis);
  }
  const lo = threshold - Math.max(0, hysteresis) / 2;
  const hi = threshold + Math.max(0, hysteresis) / 2;
  const level = (v: number): LogicLevel => (Number.isNaN(v) ? "X" : levelOf(v, threshold, hysteresis));
  let cur = level(values[0]);
  let start = times[0];
  const change = (t: number, next: LogicLevel) => {
    if (next === cur) return;
    if (t > start) out.push({ t0: start, t1: t, level: cur });
    start = Math.max(start, t);
    cur = next;
  };
  for (let i = 1; i < n; i++) {
    const t0 = times[i - 1];
    const t1 = times[i];
    const v0 = values[i - 1];
    const v1 = values[i];
    const next = level(v1);
    // A straight line cannot leave a level and come back to it within one step.
    if (next === cur) continue;
    if (Number.isNaN(v0) || Number.isNaN(v1) || v0 === v1 || !(t1 > t0)) {
      change(t1, next);
      continue;
    }
    const at = (v: number) => t0 + ((v - v0) / (v1 - v0)) * (t1 - t0);
    // The band edges the line crosses, in the order it crosses them.
    if (v1 > v0) {
      if (v0 < lo && v1 >= lo) change(at(lo), "X");
      if (v0 <= hi && v1 > hi) change(at(hi), 1);
    } else {
      if (v0 > hi && v1 <= hi) change(at(hi), "X");
      if (v0 >= lo && v1 < lo) change(at(lo), 0);
    }
    change(t1, next);
  }
  const end = times[n - 1];
  if (end > start || !out.length) out.push({ t0: start, t1: Math.max(start, end), level: cur });
  return out;
}

/** Index of the segment holding `t` (the later one at a shared edge), or -1 outside them all. */
export function segmentIndexAt<T extends { t0: number; t1: number }>(segs: readonly T[], t: number): number {
  if (!segs.length || t < segs[0].t0 || t > segs[segs.length - 1].t1) return -1;
  let lo = 0;
  let hi = segs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (segs[mid].t0 <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The logic level at `t`, or null outside the segments. */
export function logicAt(segs: readonly LogicSegment[], t: number): LogicLevel | null {
  const i = segmentIndexAt(segs, t);
  return i < 0 ? null : segs[i].level;
}

/** The bus segment at `t`, or null outside them. */
export function busAt(segs: readonly BusSegment[], t: number): BusSegment | null {
  const i = segmentIndexAt(segs, t);
  return i < 0 ? null : segs[i];
}

/** Number of characters `formatBusValue` gives for a bus of `width` bits in `radix` (for sizing). */
export function busDigits(width: number, radix: Radix): number {
  const w = Math.max(1, width);
  if (radix === "binary") return w;
  if (radix === "hex") return Math.ceil(w / 4);
  if (radix === "unsigned") return String((1n << BigInt(w)) - 1n).length;
  return String(-(1n << BigInt(w - 1))).length;
}

/**
 * A bus code as text: hexadecimal and binary padded to the bus width (upper case, no prefix),
 * unsigned decimal, or signed decimal (two's complement). `prefix` adds 0x / 0b.
 */
export function formatBusValue(code: bigint | null, width: number, radix: Radix, prefix = false): string {
  if (code === null) return "X";
  const w = Math.max(1, width);
  if (radix === "hex") return `${prefix ? "0x" : ""}${code.toString(16).toUpperCase().padStart(Math.ceil(w / 4), "0")}`;
  if (radix === "binary") return `${prefix ? "0b" : ""}${code.toString(2).padStart(w, "0")}`;
  if (radix === "signed" && code >= 1n << BigInt(w - 1)) return String(code - (1n << BigInt(w)));
  return String(code);
}

/**
 * Several bits' logic segments (most significant first) decoded as one bus: a segment wherever
 * the value stays the same, X where any bit is X or has no samples. Neighbouring segments of the
 * same value are merged.
 */
export function decodeBus(bits: readonly (readonly LogicSegment[])[], radix: Radix = "hex"): BusSegment[] {
  const width = bits.length;
  const out: BusSegment[] = [];
  if (!width) return out;
  let from = Infinity;
  let to = -Infinity;
  for (const b of bits) {
    if (!b.length) continue;
    from = Math.min(from, b[0].t0);
    to = Math.max(to, b[b.length - 1].t1);
  }
  if (!(to >= from)) return out;
  // Every bit's edges, in time order.
  const edges: number[] = [from, to];
  for (const b of bits) for (const s of b) edges.push(s.t0, s.t1);
  edges.sort((a, b) => a - b);
  const times: number[] = [];
  for (const t of edges) if (!times.length || t > times[times.length - 1]) times.push(t);
  const ptr = new Array<number>(width).fill(0);
  const push = (t0: number, t1: number, code: bigint | null) => {
    const last = out[out.length - 1];
    if (last && last.code === code) {
      last.t1 = t1;
      return;
    }
    out.push({ t0, t1, code, value: formatBusValue(code, width, radix) });
  };
  for (let k = 0; k + 1 < times.length; k++) {
    const a = times[k];
    const b = times[k + 1];
    const mid = (a + b) / 2;
    let code: bigint | null = 0n;
    for (let i = 0; i < width; i++) {
      const segs = bits[i];
      while (ptr[i] < segs.length && segs[ptr[i]].t1 <= mid) ptr[i]++;
      const s = segs[ptr[i]];
      const level = s && s.t0 <= mid ? s.level : "X";
      if (level === "X") {
        code = null;
        break;
      }
      code = (code << 1n) | BigInt(level);
    }
    push(a, b, code);
  }
  if (!out.length) {
    // Every bit is a single instant: one value at that instant.
    let code: bigint | null = 0n;
    for (const b of bits) {
      const l = b[0]?.level ?? "X";
      if (l === "X") {
        code = null;
        break;
      }
      code = (code << 1n) | BigInt(l);
    }
    out.push({ t0: from, t1: to, code, value: formatBusValue(code, width, radix) });
  }
  return out;
}

// ---------- bit order from names ----------

/** A net name without the `v(...)` around a voltage variable, and without a block path's case. */
const bareName = (name: string) => /^v\((.*)\)$/i.exec(name.trim())?.[1] ?? name.trim();

/**
 * The bus base and bit index of a net or variable name: `d[3]`, `d<3>`, `d_3` (as the netlister
 * writes `d[3]`), `v(x1.d_3)`, or, failing those, trailing digits (`d3`). Null for a name with no
 * index.
 */
export function parseBusBit(name: string): { base: string; index: number } | null {
  const n = bareName(name);
  const m = /^(.*?)(?:\[(\d+)\]|<(\d+)>|_(\d+))$/.exec(n) ?? /^(.*?[^\d_])(\d+)$/.exec(n);
  if (!m || !m[1]) return null;
  const index = Number(m[2] ?? m[3] ?? m[4] ?? m[5]);
  return Number.isSafeInteger(index) ? { base: m[1], index } : null;
}

/**
 * Names in bus order, most significant bit first: those with an index by index (highest first),
 * names of one base kept together, and names without an index after them in the order given.
 */
export function orderBusBits(names: readonly string[]): string[] {
  const parsed = names.map((name, i) => ({ name, i, bit: parseBusBit(name) }));
  const baseRank = new Map<string, number>();
  for (const p of parsed) if (p.bit && !baseRank.has(p.bit.base.toLowerCase())) baseRank.set(p.bit.base.toLowerCase(), p.i);
  return parsed
    .sort((a, b) => {
      if (!a.bit || !b.bit) return a.bit ? -1 : b.bit ? 1 : a.i - b.i;
      const ra = baseRank.get(a.bit.base.toLowerCase())!;
      const rb = baseRank.get(b.bit.base.toLowerCase())!;
      return ra !== rb ? ra - rb : b.bit.index - a.bit.index || a.i - b.i;
    })
    .map((p) => p.name);
}

/** The names in `all` of the same bus as `name` (same base, case-blind), most significant first; empty when `name` has no index. */
export function busSiblings(name: string, all: readonly string[]): string[] {
  const bit = parseBusBit(name);
  if (!bit) return [];
  const base = bit.base.toLowerCase();
  const seen = new Set<number>();
  const same = all.filter((n) => {
    const b = parseBusBit(n);
    if (!b || b.base.toLowerCase() !== base || seen.has(b.index)) return false;
    seen.add(b.index);
    return true;
  });
  return orderBusBits(same);
}

/**
 * A name for a bus of these bits (MSB first): `d[3:0]` for one base with a run of indexes,
 * `d[3,1,0]` for one base with gaps, else the first bit's name and the count.
 */
export function busName(bits: readonly string[]): string {
  if (!bits.length) return "bus";
  const parsed = bits.map(parseBusBit);
  const base = parsed[0]?.base;
  if (base && parsed.every((p) => p && p.base.toLowerCase() === base.toLowerCase())) {
    const idx = parsed.map((p) => p!.index);
    const run = idx.every((v, i) => i === 0 || Math.abs(v - idx[i - 1]) === 1) && new Set(idx).size === idx.length;
    if (run && idx.length > 1) return `${base}[${idx[0]}:${idx[idx.length - 1]}]`;
    return `${base}[${idx.join(",")}]`;
  }
  return `${bareName(bits[0])}…(${bits.length})`;
}

// ---------- thresholds ----------

/** The smallest and largest finite value, or null for none. */
export function valueSpan(values: ArrayLike<number>): { min: number; max: number } | null {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null;
}

/**
 * The default threshold and hysteresis: the midpoint of the supply (its highest value over the
 * run, so a supply ramping up counts at its full value) when there is one, else the midpoint of
 * the traces' own range; the hysteresis band is a tenth of that swing.
 */
export function defaultLogicLevels(supply: ArrayLike<number> | null, traces: readonly ArrayLike<number>[]): { threshold: number; hysteresis: number; from: "supply" | "trace" } {
  const sup = supply ? valueSpan(supply) : null;
  if (sup && sup.max > 0) return { threshold: sup.max / 2, hysteresis: sup.max / 10, from: "supply" };
  let min = Infinity;
  let max = -Infinity;
  for (const t of traces) {
    const s = valueSpan(t);
    if (!s) continue;
    min = Math.min(min, s.min);
    max = Math.max(max, s.max);
  }
  if (!Number.isFinite(min)) return { threshold: 0, hysteresis: 0, from: "trace" };
  return { threshold: (min + max) / 2, hysteresis: (max - min) / 10, from: "trace" };
}

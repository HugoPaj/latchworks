// Waveform calculator (pointwise & calculus expressions over curves), FFT spectrum analysis
// with SNR / SNDR / SFDR / THD / ENOB, and eye-diagram slicing.
// Pure: runs in the UI and in Node.

import { valueAt } from "./measure.ts";

export interface WaveSeries {
  re: Float64Array;
  im?: Float64Array;
  unit?: string;
}

export interface EvalWaveResult {
  re: Float64Array;
  im?: Float64Array;
  unit: string;
}

interface Token {
  kind: "num" | "sig" | "id" | "op" | "lp" | "rp" | "comma";
  text: string;
}

/**
 * Tokenizes a waveform calculator expression.
 * Recognizes SPICE signal literals such as `v(out)`, `i(vv1)`, `i(xm1:1)`, `@r1[i]`,
 * `s_2_1`, bare net names like `outp`, numbers with SI suffixes (`1.8`, `1k`, `10n`), and operators.
 */
function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    if (/\s/.test(src[i])) {
      i++;
      continue;
    }
    // SPICE vector literal: v(...), i(...), @dev[param]
    const sp = /^(?:[viVI]\([^)]+\)|@[A-Za-z_][\w.]*\[[^\]]+\])/.exec(src.slice(i));
    if (sp) {
      out.push({ kind: "sig", text: sp[0].toLowerCase() });
      i += sp[0].length;
      continue;
    }
    // Number (with optional scientific notation)
    const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      out.push({ kind: "num", text: num[0] });
      i += num[0].length;
      continue;
    }
    // Identifier (function name or bare net name)
    const id = /^[A-Za-z_][A-Za-z0-9_#.]*/.exec(src.slice(i));
    if (id) {
      out.push({ kind: "id", text: id[0] });
      i += id[0].length;
      continue;
    }
    const ch = src[i++];
    if (ch === "(") out.push({ kind: "lp", text: ch });
    else if (ch === ")") out.push({ kind: "rp", text: ch });
    else if (ch === ",") out.push({ kind: "comma", text: ch });
    else if ("+-*/^".includes(ch)) out.push({ kind: "op", text: ch });
    else throw new Error(`Unexpected "${ch}" in expression "${src}"`);
  }
  return out;
}

const WAVE_FUNCS = new Set(["abs", "sqrt", "exp", "ln", "log10", "db", "db20", "db10", "mag", "phase", "re", "im", "sin", "cos", "min", "max", "deriv", "integ", "smooth"]);

/** Signal variables (normalized, e.g. `v(out)`, `i(vv1)`) referenced by a waveform expression. */
export function waveExprDeps(expr: string): string[] {
  let tokens: Token[];
  try {
    tokens = tokenize(expr);
  } catch {
    return [];
  }
  const deps: string[] = [];
  const push = (v: string) => {
    if (!deps.includes(v)) deps.push(v);
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "sig") push(t.text);
    else if (t.kind === "id") {
      const lower = t.text.toLowerCase();
      if (tokens[i + 1]?.kind === "lp" && WAVE_FUNCS.has(lower)) continue;
      if (lower === "pi" || lower === "e" || lower === "x" || lower === "time" || lower === "freq") continue;
      // S-parameter names like s_2_1 or noise curves stay literal; bare net names become v(net).
      push(isCurveName(lower) ? lower : `v(${lower})`);
    }
  }
  return deps;
}

/** Variables the viewer derives from S-parameters (mixed-mode, Z / Y, passive L, C, Q): see app/src/ui/wave-rf.ts. */
export const isRfDerived = (name: string) => /^(?:s(?:dd|cc|cd|dc)|[zy](?:re|im))_\d+_\d+$/.test(name) || ["rf_cmrr", "rf_leff", "rf_ceff", "rf_q", "rf_zin_re", "rf_zin_im"].includes(name);

/**
 * A result curve read by its bare name, not a net: an S-parameter, a noise spectrum, the loop gain,
 * the noise figures, phase noise and what the viewer derives from S-parameters. Any other bare name
 * is a net's voltage (`traceVariable` in app/src/model/results.ts, and `evalWaveExpr`'s lookup).
 */
export const isCurveName = (name: string) =>
  isRfDerived(name) || name.includes("_spectrum") || /^s_\d+_\d+$/.test(name) || ["loop_gain", "nf", "nfmin", "phase_noise"].includes(name);

/** The calls of a spec's `expr` whose first argument is a signal (the spec evaluator's `SIGNAL_FUNCS`, typed over this list). */
export const SIGNAL_CALLS = ["vmin", "vmax", "pp", "avg", "rms", "initial", "final", "at"] as const;

/**
 * `signal` with the net `isFrom` matches renamed `to`, read as the evaluator reads it: a plain net,
 * each name inside `v(…)` (both of `v(p, n)`), and in an '=' expression each bare name too, which the
 * evaluator reads as a net (not a function, a constant, a number's suffix (`1k`) or a curve:
 * `isCurveName`). A spec's `expr` (`kind: "expr"`) names other specs
 * bare, so there a bare name is a net only inside the first argument of a signal call (`vmax(out)`,
 * `at(out, t1)`: `signalCalls`, the spec evaluator's), and its `v(…)` everywhere. Currents,
 * `@dev[…]` and everything else are kept as written.
 */
export function renameSignalNet(
  signal: string,
  isFrom: (net: string) => boolean,
  to: string,
  kind: "signal" | "expr" = "signal",
  signalCalls: readonly string[] = SIGNAL_CALLS,
): string {
  const inV = (args: string) => args.split(",").map((a) => (a.trim() && isFrom(a.trim()) ? a.replace(a.trim(), () => to) : a)).join(",");
  // A trace read alone (a plain signal, a signal call's plain argument) is a net unless it is a
  // curve; inside an expression the constants are not nets either.
  const traceNet = (name: string) => !isCurveName(name.toLowerCase());
  const exprNet = (name: string) => traceNet(name) && !["pi", "e", "x", "time", "freq"].includes(name.toLowerCase());
  const plainName = /^\s*[A-Za-z_][\w#.]*\s*$/;
  const bare = kind === "signal" && signal.trim().startsWith("=");
  if (kind === "signal" && !bare) {
    const whole = /^(\s*[vV]\()([^()]*)(\)\s*)$/.exec(signal);
    if (whole) return whole[1] + inV(whole[2]) + whole[3];
    // A whole signal may name a bus bit (`d[0]`), which a signal call's argument cannot.
    if (/^\s*[A-Za-z_][\w#.[\]]*\s*$/.test(signal)) return traceNet(signal.trim()) && isFrom(signal.trim()) ? signal.replace(signal.trim(), () => to) : signal;
  }
  // Each open parenthesis: the call it opens (lower case, "" for grouping), which argument is being
  // read, and for a signal call whether its signal is a plain name (read as a trace, not an expression).
  const stack: { fn: string; arg: number; plain: boolean }[] = [];
  /** The innermost signal call whose signal is being read, if any. */
  const signalArg = () => [...stack].reverse().find((s) => s.arg === 0 && signalCalls.includes(s.fn));
  /** The first argument of the call opened at `open` (the index after its parenthesis). */
  const firstArg = (open: number) => {
    let depth = 0;
    for (let k = open; k < signal.length; k++) {
      const ch = signal[k];
      if (ch === "(") depth++;
      else if ((ch === ")" || ch === ",") && depth === 0) return signal.slice(open, k);
      else if (ch === ")") depth--;
    }
    return signal.slice(open);
  };
  let out = "";
  for (let i = 0; i < signal.length; ) {
    const rest = signal.slice(i);
    const after = !/[\w#.]/.test(signal[i - 1] ?? "");
    const v = /^[vV]\(([^()]*)\)/.exec(rest);
    if (v && after) {
      out += `${rest[0]}(${inV(v[1])})`;
      i += v[0].length;
      continue;
    }
    const lit = /^(?:[iI]\([^()]+\)|@[A-Za-z_][\w.]*\[[^\]]+\]|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[A-Za-z]*)/.exec(rest);
    if (lit && after) {
      out += lit[0];
      i += lit[0].length;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_#.]*/.exec(rest);
    if (id) {
      const called = /^\s*\(/.exec(signal.slice(i + id[0].length));
      const lower = id[0].toLowerCase();
      const call = kind === "expr" ? signalArg() : undefined;
      const isNet = bare ? exprNet(id[0]) : call ? (call.plain ? traceNet(id[0]) : exprNet(id[0])) : false;
      out += isNet && !called && isFrom(id[0]) ? to : id[0];
      i += id[0].length;
      if (called) {
        out += called[0];
        i += called[0].length;
        stack.push({ fn: lower, arg: 0, plain: signalCalls.includes(lower) && plainName.test(firstArg(i)) });
      }
      continue;
    }
    const ch = signal[i++];
    if (ch === "(") stack.push({ fn: "", arg: 0, plain: false });
    else if (ch === ")") stack.pop();
    else if (ch === "," && stack.length) stack[stack.length - 1].arg++;
    out += ch;
  }
  return out;
}

interface Val {
  re: Float64Array;
  im?: Float64Array;
  unit: string;
  /** A plain number written in the expression (2, pi, 2*pi): its value. */
  k?: number;
  /** The factor numbers applied to a signal of `unit` (combineUnits); `finalUnit` reads the two. */
  s?: number;
}

/** A unit with the plain factor applied to it: none when the factor converts (a thousand: mV) or is lost (NaN). */
const plainFactor = (k: number) => Math.abs(k) > 0.01 && Math.abs(k) < 100;
export function finalUnit(v: { unit: string; s?: number }): string {
  return v.s === undefined || plainFactor(v.s) ? v.unit : "";
}

/**
 * The unit of `a op b` as a base unit and the plain factor it carries (`s`, product of every
 * number that scaled it), so the order of the factors does not matter: `1000*v(a)/1000` is in V,
 * `10*10*v(a)` and `10*(10*v(a))` alike in none. A sum of two different units has none (V + A);
 * a factor between 0.01 and 100 keeps the unit (a mean, `(v(a)+v(b))/2`), any other converts to
 * another unit (mV), so `finalUnit` says none rather than a wrong one. The spec table takes an
 * expression's unit from here (expressionSignalUnit).
 */
export function combineUnits(op: string, a: { unit: string; k?: number; s?: number }, b: { unit: string; k?: number; s?: number }): { unit: string; s: number } {
  const sa = a.s ?? 1;
  const sb = b.s ?? 1;
  if (a.k !== undefined && b.k !== undefined) return { unit: "", s: 1 };
  if (op === "+" || op === "-") {
    if (a.k !== undefined) return { unit: b.unit, s: sb };
    if (b.k !== undefined) return { unit: a.unit, s: sa };
    if (a.unit && b.unit && a.unit !== b.unit) return { unit: "", s: 1 };
    // A sum keeps its factor when both terms carry it, whatever their signs (`-1000*v(a) + 1000*v(b)`).
    return { unit: a.unit || b.unit, s: Math.abs(sa) === Math.abs(sb) ? Math.abs(sa) : plainFactor(sa) && plainFactor(sb) ? 1 : NaN };
  }
  if (op === "*") {
    if (a.k !== undefined) return { unit: b.unit, s: sb * a.k };
    if (b.k !== undefined) return { unit: a.unit, s: sa * b.k };
    const u = (a.unit === "V" && b.unit === "A") || (a.unit === "A" && b.unit === "V") ? "W" : !a.unit ? b.unit : !b.unit ? a.unit : "";
    return { unit: u, s: sa * sb };
  }
  if (op === "/") {
    if (b.k !== undefined) return { unit: a.unit, s: sa / b.k };
    if (a.k !== undefined) return { unit: "", s: 1 };
    const u = a.unit === "V" && b.unit === "A" ? "Ω" : a.unit === "A" && b.unit === "V" ? "S" : !b.unit ? a.unit : "";
    return { unit: u, s: sa / sb };
  }
  return { unit: "", s: 1 };
}

/** The unit of `a op b` for plain units and numbers (`ka`, `kb` when a side is a number). */
export function inferBinaryUnit(op: string, a: string, b: string, ka?: number, kb?: number): string {
  return finalUnit(combineUnits(op, { unit: a, k: ka }, { unit: b, k: kb }));
}

function derivUnit(yUnit: string, xUnit: string): string {
  if (yUnit === "A" && xUnit === "V") return "S";
  if (yUnit === "V" && xUnit === "A") return "Ω";
  if (yUnit && xUnit) return `${yUnit}/${xUnit}`;
  return "";
}

/** Central difference dy/dx (one-sided at the endpoints). */
function differentiate(x: ArrayLike<number>, y: Float64Array): Float64Array {
  const n = y.length;
  const out = new Float64Array(n);
  if (n < 2) return out;
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - 1);
    const hi = Math.min(n - 1, i + 1);
    const dx = x[hi] - x[lo];
    out[i] = dx === 0 ? 0 : (y[hi] - y[lo]) / dx;
  }
  return out;
}

/** Cumulative trapezoidal integral of y with respect to x. */
function integrate(x: ArrayLike<number>, y: Float64Array): Float64Array {
  const n = y.length;
  const out = new Float64Array(n);
  let acc = 0;
  for (let i = 1; i < n; i++) {
    acc += 0.5 * (y[i - 1] + y[i]) * (x[i] - x[i - 1]);
    out[i] = acc;
  }
  return out;
}

/** Moving average over `win` points (centred). */
function smooth(y: Float64Array, win: number): Float64Array {
  const n = y.length;
  const k = Math.max(1, Math.min(n, Math.round(win)));
  if (k <= 1) return Float64Array.from(y);
  const out = new Float64Array(n);
  const half = Math.floor(k / 2);
  let sum = 0;
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < n; i++) {
    const wantHi = Math.min(n, i + half + 1);
    const wantLo = Math.max(0, i - half);
    while (hi < wantHi) sum += y[hi++];
    while (lo < wantLo) sum -= y[lo++];
    out[i] = sum / (hi - lo);
  }
  return out;
}

/**
 * Evaluates a waveform calculator expression over a family's points.
 * Supports real and complex series, pointwise math, `deriv()`, `integ()`, `smooth()`, `db20()`, `mag()`, `phase()`.
 */
export function evalWaveExpr(
  expr: string,
  x: ArrayLike<number>,
  lookup: (varName: string) => WaveSeries | null,
  xUnit = "",
): EvalWaveResult {
  const tokens = tokenize(expr.trim());
  if (!tokens.length) throw new Error("Enter an expression.");
  const n = x.length;
  let i = 0;
  const peek = () => tokens[i];
  const constant = (v: number): Val => {
    const re = new Float64Array(n);
    re.fill(v);
    return { re, unit: "", k: v };
  };

  function binary(op: string, a: Val, b: Val): Val {
    const complex = !!(a.im || b.im);
    const re = new Float64Array(n);
    const im = complex ? new Float64Array(n) : undefined;
    for (let k = 0; k < n; k++) {
      const ar = a.re[k], ai = a.im ? a.im[k] : 0;
      const br = b.re[k], bi = b.im ? b.im[k] : 0;
      if (op === "+") {
        re[k] = ar + br;
        if (im) im[k] = ai + bi;
      } else if (op === "-") {
        re[k] = ar - br;
        if (im) im[k] = ai - bi;
      } else if (op === "*") {
        re[k] = ar * br - ai * bi;
        if (im) im[k] = ar * bi + ai * br;
      } else if (op === "/") {
        if (im) {
          const d = br * br + bi * bi;
          re[k] = d === 0 ? NaN : (ar * br + ai * bi) / d;
          im[k] = d === 0 ? NaN : (ai * br - ar * bi) / d;
        } else {
          re[k] = br === 0 ? NaN : ar / br;
        }
      } else if (op === "^") {
        re[k] = ar ** br;
      }
    }
    // Two plain numbers make a plain number (2*pi).
    const k = a.k !== undefined && b.k !== undefined && !im ? re[0] : undefined;
    const u = combineUnits(op, a, b);
    return { re, ...(im ? { im } : {}), unit: u.unit, ...(u.s !== 1 ? { s: u.s } : {}), ...(k !== undefined && n ? { k } : {}) };
  }

  function applyFunc(fn: string, args: Val[]): Val {
    const a = args[0];
    if (!a) throw new Error(`${fn}() needs an argument.`);
    if (fn === "deriv") {
      return { re: differentiate(x, a.re), ...(a.im ? { im: differentiate(x, a.im) } : {}), unit: derivUnit(finalUnit(a), xUnit) };
    }
    if (fn === "integ") {
      return { re: integrate(x, a.re), ...(a.im ? { im: integrate(x, a.im) } : {}), unit: "" };
    }
    if (fn === "smooth") {
      const win = args[1] ? args[1].re[0] : 5;
      return { re: smooth(a.re, win), unit: a.unit, s: a.s };
    }
    if (fn === "re") return { re: Float64Array.from(a.re), unit: a.unit, s: a.s, k: a.k };
    if (fn === "im") return { re: a.im ? Float64Array.from(a.im) : new Float64Array(n), unit: a.unit, s: a.s, ...(a.k !== undefined ? { k: 0 } : {}) };
    const re = new Float64Array(n);
    if (fn === "mag" || fn === "abs") {
      for (let k = 0; k < n; k++) re[k] = a.im ? Math.hypot(a.re[k], a.im[k]) : Math.abs(a.re[k]);
      return { re, unit: a.unit, s: a.s === undefined ? undefined : Math.abs(a.s), ...(a.k !== undefined ? { k: Math.abs(a.k) } : {}) };
    }
    if (fn === "phase") {
      let prev = 0;
      for (let k = 0; k < n; k++) {
        const ai = a.im ? a.im[k] : 0;
        let p = (Math.atan2(ai, a.re[k]) * 180) / Math.PI;
        if (k > 0) p -= 360 * Math.round((p - prev) / 360);
        re[k] = p;
        prev = p;
      }
      return { re, unit: "°" };
    }
    if (fn === "db" || fn === "db20" || fn === "db10") {
      const mult = fn === "db10" ? 10 : 20;
      for (let k = 0; k < n; k++) {
        const m = a.im ? Math.hypot(a.re[k], a.im[k]) : Math.abs(a.re[k]);
        re[k] = mult * Math.log10(Math.max(m, 1e-300));
      }
      return { re, unit: "dB" };
    }
    if (fn === "min" || fn === "max") {
      if (args.length < 2) throw new Error(`${fn}() needs two arguments.`);
      const b = args[1];
      for (let k = 0; k < n; k++) re[k] = fn === "min" ? Math.min(a.re[k], b.re[k]) : Math.max(a.re[k], b.re[k]);
      // Of one unit as a sum is (max(v(a), 0) is in V; max(v(a), i(VL)) has none).
      const u = combineUnits("+", a, b);
      return { re, unit: u.unit, ...(u.s !== 1 ? { s: u.s } : {}), ...(a.k !== undefined && b.k !== undefined && n ? { k: re[0] } : {}) };
    }
    const map1: Record<string, (v: number) => number> = {
      sqrt: Math.sqrt,
      exp: Math.exp,
      ln: Math.log,
      log10: Math.log10,
      sin: Math.sin,
      cos: Math.cos,
    };
    const f1 = map1[fn];
    if (!f1) throw new Error(`Unknown function "${fn}"`);
    for (let k = 0; k < n; k++) re[k] = f1(a.re[k]);
    return { re, unit: "" };
  }

  function parseSum(): Val {
    let v = parseProd();
    while (peek()?.kind === "op" && (peek()!.text === "+" || peek()!.text === "-")) {
      const op = tokens[i++].text;
      v = binary(op, v, parseProd());
    }
    return v;
  }
  function parseProd(): Val {
    let v = parsePow();
    while (peek()?.kind === "op" && (peek()!.text === "*" || peek()!.text === "/")) {
      const op = tokens[i++].text;
      v = binary(op, v, parsePow());
    }
    return v;
  }
  function parsePow(): Val {
    let v = parseUnary();
    while (peek()?.kind === "op" && peek()!.text === "^") {
      i++;
      v = binary("^", v, parseUnary());
    }
    return v;
  }
  function parseUnary(): Val {
    if (peek()?.kind === "op" && peek()!.text === "-") {
      i++;
      const v = parseUnary();
      const re = new Float64Array(n);
      const im = v.im ? new Float64Array(n) : undefined;
      for (let k = 0; k < n; k++) {
        re[k] = -v.re[k];
        if (im) im[k] = -v.im![k];
      }
      return { re, ...(im ? { im } : {}), unit: v.unit, ...(v.s !== undefined ? { s: -v.s } : {}), ...(v.k !== undefined ? { k: -v.k } : {}) };
    }
    if (peek()?.kind === "op" && peek()!.text === "+") {
      i++;
      return parseUnary();
    }
    return parsePrimary();
  }
  function parsePrimary(): Val {
    const t = tokens[i++];
    if (!t) throw new Error("Unexpected end of expression.");
    if (t.kind === "lp") {
      const v = parseSum();
      if (tokens[i++]?.kind !== "rp") throw new Error('Missing closing ")"');
      return v;
    }
    if (t.kind === "num") return constant(Number(t.text));
    if (t.kind === "sig") {
      const got = lookup(t.text);
      if (!got) throw new Error(`Signal "${t.text}" is not in the results.`);
      return { re: got.re, im: got.im, unit: got.unit ?? (t.text.startsWith("i(") || t.text.startsWith("@") ? "A" : "V") };
    }
    if (t.kind === "id") {
      const lower = t.text.toLowerCase();
      if (peek()?.kind === "lp") {
        if (!WAVE_FUNCS.has(lower)) throw new Error(`Unknown function "${t.text}". Functions: ${[...WAVE_FUNCS].join(", ")}.`);
        i++;
        const args: Val[] = [];
        if (peek()?.kind !== "rp") {
          args.push(parseSum());
          while (peek()?.kind === "comma") {
            i++;
            args.push(parseSum());
          }
        }
        if (tokens[i++]?.kind !== "rp") throw new Error(`Missing closing ")" after ${t.text}(`);
        return applyFunc(lower, args);
      }
      if (lower === "pi") return constant(Math.PI);
      if (lower === "e") return constant(Math.E);
      if (lower === "x" || lower === "time" || lower === "freq") return { re: Float64Array.from(x), unit: xUnit };
      const got = lookup(lower) ?? lookup(`v(${lower})`);
      if (!got) throw new Error(`Signal "${t.text}" is not in the results.`);
      return { re: got.re, im: got.im, unit: got.unit ?? "V" };
    }
    throw new Error(`Unexpected "${t.text}"`);
  }

  const res = parseSum();
  if (i !== tokens.length) throw new Error(`Unexpected "${tokens[i].text}"`);
  return { re: res.re, ...(res.im ? { im: res.im } : {}), unit: finalUnit(res) };
}

// ---------- FFT & Spectral Metrics ----------

export type WindowKind = "hann" | "blackman-harris" | "rect";

export interface SpectralMetrics {
  /** Fundamental frequency (Hz), highest non-DC spectral bin. */
  fundamentalFreq: number;
  /** Fundamental peak amplitude in dBV (20*log10(V_peak)). */
  fundamentalDb: number;
  /** Total harmonic distortion in dB (harmonics 2..10 relative to fundamental; negative is cleaner). */
  thd: number | null;
  /** Signal-to-noise ratio in dB (excluding DC and harmonics 2..10). */
  snr: number | null;
  /** Signal-to-noise-and-distortion ratio (SINAD) in dB. */
  sndr: number | null;
  /** Spurious-free dynamic range in dB (fundamental minus highest non-fundamental spur). */
  sfdr: number | null;
  /** Effective number of bits: (SNDR - 1.76) / 6.02. */
  enob: number | null;
}

export interface FftResult {
  freq: Float64Array;
  /** Single-sided peak amplitude (same unit as input signal). */
  mag: Float64Array;
  /** 20*log10(mag) in dB. */
  db: Float64Array;
  sampleRate: number;
  size: number;
  window: WindowKind;
  metrics: SpectralMetrics | null;
}

/** In-place radix-2 Cooley-Tukey FFT on arrays of power-of-2 length. */
function fftRadix2(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * curRe - im[i + j + half] * curIm;
        const vIm = re[i + j + half] * curIm + im[i + j + half] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

function windowWeight(kind: WindowKind, i: number, n: number): number {
  const x = (2 * Math.PI * i) / n;
  if (kind === "hann") return 0.5 * (1 - Math.cos(x));
  if (kind === "blackman-harris") return 0.35875 - 0.48829 * Math.cos(x) + 0.14128 * Math.cos(2 * x) - 0.01168 * Math.cos(3 * x);
  return 1;
}

/**
 * Computes single-sided FFT and analog/mixed-signal spectral metrics (THD, SNR, SNDR, SFDR, ENOB)
 * on a transient waveform over [from, to]. Non-uniform SPICE steps are linearly resampled onto
 * a uniform power-of-2 grid.
 */
export function computeFft(
  time: ArrayLike<number>,
  signal: ArrayLike<number>,
  opts: { from?: number; to?: number; window?: WindowKind; size?: number } = {},
): FftResult | null {
  const len = time.length;
  if (len < 8) return null;
  const from = Math.max(opts.from ?? -Infinity, time[0]);
  const to = Math.min(opts.to ?? Infinity, time[len - 1]);
  const span = to - from;
  if (!(span > 0)) return null;

  // Count points inside the window to choose a clean power-of-2 FFT size.
  let inside = 0;
  for (let i = 0; i < len; i++) if (time[i] >= from && time[i] <= to) inside++;
  let size = opts.size ?? 1 << Math.ceil(Math.log2(Math.max(64, inside)));
  size = Math.max(64, Math.min(65536, 1 << Math.round(Math.log2(size))));

  const win = opts.window ?? "hann";
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const dt = span / size;

  // Uniformly resample and compute mean.
  let mean = 0;
  for (let i = 0; i < size; i++) {
    const v = valueAt(time, signal, from + i * dt);
    re[i] = v;
    mean += v;
  }
  mean /= size;

  // Apply window (removing DC before windowing prevents DC leakage into low bins).
  let wSum = 0;
  for (let i = 0; i < size; i++) {
    const w = windowWeight(win, i, size);
    wSum += w;
    re[i] = (re[i] - mean) * w;
  }
  fftRadix2(re, im);

  const bins = size / 2;
  const df = 1 / span;
  const freq = new Float64Array(bins);
  const mag = new Float64Array(bins);
  const db = new Float64Array(bins);
  for (let k = 0; k < bins; k++) {
    freq[k] = k * df;
    // Coherent gain normalized to peak amplitude of a sine wave.
    const a = k === 0 ? Math.abs(mean) : (2 * Math.hypot(re[k], im[k])) / wSum;
    mag[k] = a;
    db[k] = 20 * Math.log10(Math.max(a, 1e-300));
  }

  // Spectral metrics: skip DC leakage bins, find fundamental peak.
  const lobe = win === "rect" ? 0 : win === "hann" ? 2 : 4;
  let fundBin = -1;
  let fundMag = 0;
  for (let k = lobe + 1; k < bins; k++) {
    if (mag[k] > fundMag) {
      fundMag = mag[k];
      fundBin = k;
    }
  }
  let metrics: SpectralMetrics | null = null;
  if (fundBin > 0 && fundMag > 1e-15) {
    const isNear = (k: number, center: number) => Math.abs(k - center) <= lobe;
    // Fundamental power (sum over window main lobe).
    let sigPow = 0;
    const used = new Uint8Array(bins);
    for (let k = 0; k <= lobe; k++) used[k] = 1; // DC
    for (let k = Math.max(1, fundBin - lobe); k <= Math.min(bins - 1, fundBin + lobe); k++) {
      sigPow += mag[k] * mag[k];
      used[k] = 1;
    }
    // Harmonics 2..10 (with aliasing reflection back into [0, bins]).
    let harmPow = 0;
    for (let h = 2; h <= 10; h++) {
      let hb = (h * fundBin) % size;
      if (hb > bins) hb = size - hb;
      if (hb <= lobe || hb >= bins || isNear(hb, fundBin)) continue;
      for (let k = Math.max(1, hb - lobe); k <= Math.min(bins - 1, hb + lobe); k++) {
        if (!used[k]) {
          harmPow += mag[k] * mag[k];
          used[k] = 2;
        }
      }
    }
    let noisePow = 0;
    let maxSpur = 0;
    for (let k = lobe + 1; k < bins; k++) {
      if (used[k] === 1) continue;
      if (mag[k] > maxSpur) maxSpur = mag[k];
      if (used[k] === 0) noisePow += mag[k] * mag[k];
    }
    const totalNoiseDist = noisePow + harmPow;
    const thd = harmPow > 0 ? 10 * Math.log10(harmPow / sigPow) : null;
    const snr = noisePow > 0 ? 10 * Math.log10(sigPow / noisePow) : null;
    const sndr = totalNoiseDist > 0 ? 10 * Math.log10(sigPow / totalNoiseDist) : null;
    const sfdr = maxSpur > 0 ? 20 * Math.log10(fundMag / maxSpur) : null;
    const enob = sndr !== null ? (sndr - 1.76) / 6.02 : null;
    metrics = {
      fundamentalFreq: freq[fundBin],
      fundamentalDb: db[fundBin],
      thd,
      snr,
      sndr,
      sfdr,
      enob,
    };
  }

  return { freq, mag, db, sampleRate: size / span, size, window: win, metrics };
}

// ---------- Eye Diagram ----------

export interface EyeTrace {
  x: Float64Array;
  y: Float64Array;
}

/**
 * Slices a transient waveform into overlaid eye-diagram sweeps of length `uiCount * period`.
 */
export function sliceEye(
  time: ArrayLike<number>,
  signal: ArrayLike<number>,
  period: number,
  opts: { from?: number; to?: number; offset?: number; uiCount?: number } = {},
): EyeTrace[] {
  if (!(period > 0) || time.length < 2) return [];
  const uiCount = Math.max(1, Math.min(4, Math.round(opts.uiCount ?? 2)));
  const span = period * uiCount;
  const from = Math.max(opts.from ?? time[0], time[0]);
  const to = Math.min(opts.to ?? time[time.length - 1], time[time.length - 1]);
  const offset = opts.offset ?? 0;
  if (!(to - from >= period)) return [];

  const traces: EyeTrace[] = [];
  // Step by 1 UI (period) so each trace spans `uiCount` UIs, giving a classic multi-UI eye.
  const maxTraces = 200;
  for (let start = from + offset; start + span <= to + 1e-18 && traces.length < maxTraces; start += period) {
    const end = start + span;
    const xs: number[] = [0];
    const ys: number[] = [valueAt(time, signal, start)];
    for (let i = 0; i < time.length; i++) {
      if (time[i] <= start) continue;
      if (time[i] >= end) break;
      xs.push(time[i] - start);
      ys.push(signal[i]);
    }
    xs.push(span);
    ys.push(valueAt(time, signal, end));
    traces.push({ x: Float64Array.from(xs), y: Float64Array.from(ys) });
  }
  return traces;
}

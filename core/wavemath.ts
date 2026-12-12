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
      push(/^s_\d+_\d+$/.test(lower) || lower.endsWith("_spectrum") || lower === "nf" || lower === "nfmin" ? lower : `v(${lower})`);
    }
  }
  return deps;
}

interface Val {
  re: Float64Array;
  im?: Float64Array;
  unit: string;
}

function inferBinaryUnit(op: string, a: string, b: string): string {
  if (op === "+" || op === "-") return a || b;
  if (op === "*") {
    if ((a === "V" && b === "A") || (a === "A" && b === "V")) return "W";
    if (!a) return b;
    if (!b) return a;
    return "";
  }
  if (op === "/") {
    if (a === "V" && b === "A") return "Ω";
    if (a === "A" && b === "V") return "S";
    if (a === b && a) return "";
    if (!b) return a;
    return "";
  }
  return "";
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
    return { re, unit: "" };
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
    return { re, ...(im ? { im } : {}), unit: inferBinaryUnit(op, a.unit, b.unit) };
  }

  function applyFunc(fn: string, args: Val[]): Val {
    const a = args[0];
    if (!a) throw new Error(`${fn}() needs an argument.`);
    if (fn === "deriv") {
      return { re: differentiate(x, a.re), ...(a.im ? { im: differentiate(x, a.im) } : {}), unit: derivUnit(a.unit, xUnit) };
    }
    if (fn === "integ") {
      return { re: integrate(x, a.re), ...(a.im ? { im: integrate(x, a.im) } : {}), unit: "" };
    }
    if (fn === "smooth") {
      const win = args[1] ? args[1].re[0] : 5;
      return { re: smooth(a.re, win), unit: a.unit };
    }
    if (fn === "re") return { re: Float64Array.from(a.re), unit: a.unit };
    if (fn === "im") return { re: a.im ? Float64Array.from(a.im) : new Float64Array(n), unit: a.unit };
    const re = new Float64Array(n);
    if (fn === "mag" || fn === "abs") {
      for (let k = 0; k < n; k++) re[k] = a.im ? Math.hypot(a.re[k], a.im[k]) : Math.abs(a.re[k]);
      return { re, unit: a.unit };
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
      return { re, unit: a.unit || b.unit };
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
      return { re, ...(im ? { im } : {}), unit: v.unit };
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
  return { re: res.re, ...(res.im ? { im: res.im } : {}), unit: res.unit };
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

// Harmonic balance results: reading the frequency-domain table an engine writes, and the
// figures read from it (fundamental, THD, conversion gain). Pure: no Node, no DOM.
//
// Latchworks runs harmonic balance on Xyce (`.hb`). Xyce writes the frequency-domain
// solution as a text table, `<netlist>.HB.FD.prn`:
//
//   Index   FREQ          Re(V(OUT))     Im(V(OUT))     Re(V(IN))  ...
//   0       0.00000e+00   1.2e-01        0.0e+00        ...
//   ...
//   End of Xyce(TM) Simulation
//
// The values are Fourier coefficients X_k of x(t) = Σ X_k e^{j2πf_k t}. The plot this file
// makes holds, for every frequency f ≥ 0, the one-sided peak phasor: X_0 at DC, and
// X_k + conj(X_-k) (2·X_k when only the positive half is written) above it, so the
// magnitude is the peak amplitude of that tone in volts.

import type { Plot } from "./simulators.ts";

/** Name of the plot harmonic balance results are read into; the result viewer keys on it. */
export const HB_PLOT_NAME = "Harmonic balance spectrum";
/** Name of the time-domain plot Xyce writes alongside `.hb` (`circuit.cir.HB.TD.prn`). */
export const HB_TD_PLOT_NAME = "Transient (Harmonic balance)";

/** Frequencies within this relative distance are the same tone. */
const SAME = 1e-6;
const same = (a: number, b: number) => Math.abs(a - b) <= SAME * Math.max(Math.abs(a), Math.abs(b), 1e-30);
const freqBucket = (f: number) => Math.round(Math.log(Math.abs(f)) * 1e5);

function findBucketRow(buckets: Map<number, number[][]>, targetAbsFreq: number, freqCol: number): number[] | undefined {
  const b = freqBucket(targetAbsFreq);
  for (let d = -1; d <= 1; d++) {
    const list = buckets.get(b + d);
    if (!list) continue;
    for (const row of list) {
      if (same(Math.abs(row[freqCol]), targetAbsFreq)) return row;
    }
  }
  return undefined;
}

function hasBucketFreq(buckets: Map<number, number[]>, targetFreq: number): boolean {
  const b = freqBucket(targetFreq);
  for (let d = -1; d <= 1; d++) {
    const list = buckets.get(b + d);
    if (!list) continue;
    for (const f of list) {
      if (same(f, targetFreq)) return true;
    }
  }
  return false;
}

/**
 * The column names of a Xyce table header: split at whitespace and at commas outside
 * parentheses, so a differential column `Re(V(6,2))` stays one name (Xyce's .prn header
 * separates with spaces, its .csv with commas).
 */
export function xyceHeaderColumns(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  for (const ch of line) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if ((/\s/.test(ch) || ch === ",") && depth === 0) {
      if (cur) out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Reads Xyce's harmonic balance frequency-domain table into a complex plot named
 * HB_PLOT_NAME: "frequency" first, then one variable per signal ("v(out)", lower case).
 * Throws with a plain message when the text is not such a table.
 */
export function parseXyceHbFd(text: string): Plot {
  const rows = text.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
  const headAt = rows.findIndex((l) => /^index\s/i.test(l) || /^freq\s/i.test(l));
  if (headAt < 0) throw new Error("The harmonic balance output has no header line (Index FREQ Re(...) Im(...)). Simulate again; if it repeats, send the log to the Latchworks developers.");
  const cols = xyceHeaderColumns(rows[headAt]);
  const freqCol = cols.findIndex((c) => /^freq$/i.test(c));
  if (freqCol < 0) throw new Error("The harmonic balance output has no FREQ column. Simulate again with Xyce 7.6 or later.");
  // Pair Re(x) with Im(x).
  const signals: { name: string; re: number; im: number }[] = [];
  cols.forEach((c, i) => {
    const m = /^re\((.*)\)$/i.exec(c);
    if (!m) return;
    const im = cols.findIndex((d) => d.toLowerCase() === `im(${m[1].toLowerCase()})`);
    if (im >= 0) signals.push({ name: m[1].toLowerCase(), re: i, im });
  });
  if (!signals.length) throw new Error("The harmonic balance output has no Re(...)/Im(...) columns. Print at least one net (v(out)) in the harmonic balance run.");
  const table: number[][] = [];
  for (const line of rows.slice(headAt + 1)) {
    if (/^end of xyce/i.test(line)) break;
    const v = line.split(/[\s,]+/).map(Number);
    if (v.length < cols.length || v.some((x) => !Number.isFinite(x))) continue;
    table.push(v);
  }
  if (!table.length) throw new Error("The harmonic balance output has a header but no values. Look at the simulator log for why it stopped.");

  // Index negative frequencies in O(N) via log-frequency buckets for O(N) folding.
  const negByBucket = new Map<number, number[][]>();
  let hasNegative = false;
  for (const r of table) {
    const f = r[freqCol];
    if (f < 0 && !same(f, 0)) {
      hasNegative = true;
      const b = freqBucket(-f);
      let list = negByBucket.get(b);
      if (!list) {
        list = [];
        negByBucket.set(b, list);
      }
      list.push(r);
    }
  }

  // Fold negative frequencies onto positive ones: one-sided peak phasors.
  const freqs: number[] = [];
  const re: number[][] = signals.map(() => []);
  const im: number[][] = signals.map(() => []);
  const seenPosBuckets = new Map<number, number[]>();
  let sawDc = false;
  for (const r of table) {
    const f = r[freqCol];
    if (f < 0) continue;
    const isDc = same(f, 0) || f === 0;
    if (isDc) {
      if (sawDc) continue;
      sawDc = true;
    } else {
      if (hasBucketFreq(seenPosBuckets, f)) continue;
      const b = freqBucket(f);
      let list = seenPosBuckets.get(b);
      if (!list) {
        list = [];
        seenPosBuckets.set(b, list);
      }
      list.push(f);
    }
    freqs.push(f);
    const neg = !isDc && hasNegative ? findBucketRow(negByBucket, f, freqCol) : undefined;
    signals.forEach((s, k) => {
      const a = r[s.re];
      const b = r[s.im];
      if (isDc) {
        re[k].push(a);
        im[k].push(b);
        return;
      }
      if (neg) {
        // X_k + conj(X_-k)
        re[k].push(a + neg[s.re]);
        im[k].push(b - neg[s.im]);
      } else {
        re[k].push(2 * a);
        im[k].push(2 * b);
      }
    });
  }
  const order = freqs.map((_, i) => i).sort((a, b) => freqs[a] - freqs[b]);
  const pick = (a: number[]) => Float64Array.from(order.map((i) => a[i]));
  return {
    title: "Harmonic balance",
    name: HB_PLOT_NAME,
    variables: [{ name: "frequency", type: "frequency" }, ...signals.map((s) => ({ name: s.name, type: s.name.startsWith("i(") ? "current" : "voltage" }))],
    points: freqs.length,
    data: [pick(freqs), ...re.map(pick)],
    imag: [new Float64Array(freqs.length), ...im.map(pick)],
  };
}

/** Reads Xyce's `.HB.TD.prn` time-domain table into a real transient-compatible plot. */
export function parseXyceHbTd(text: string): Plot {
  const rows = text.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
  const headAt = rows.findIndex((l) => /^(?:index\s+)?time\b/i.test(l));
  if (headAt < 0) throw new Error("The harmonic balance time-domain output has no header line (Index TIME ...).");
  const cols = xyceHeaderColumns(rows[headAt]);
  const timeCol = cols.findIndex((c) => /^time$/i.test(c));
  if (timeCol < 0) throw new Error("The harmonic balance time-domain output has no TIME column.");
  const sigCols = cols
    .map((c, i) => ({ name: c.toLowerCase(), index: i }))
    .filter((c) => c.index !== timeCol && c.name !== "index");
  const table: number[][] = [];
  for (const line of rows.slice(headAt + 1)) {
    if (/^end of xyce/i.test(line)) break;
    const v = line.split(/[\s,]+/).map(Number);
    if (v.length < cols.length || v.some((x) => !Number.isFinite(x))) continue;
    table.push(v);
  }
  if (!table.length) throw new Error("The harmonic balance time-domain output has a header but no values.");
  const variables = [
    { name: "time", type: "time" },
    ...sigCols.map((s) => ({ name: s.name, type: s.name.startsWith("i(") ? "current" : "voltage" })),
  ];
  const data = [
    Float64Array.from(table, (r) => r[timeCol]),
    ...sigCols.map((s) => Float64Array.from(table, (r) => r[s.index])),
  ];
  return {
    title: "Harmonic balance time domain",
    name: HB_TD_PLOT_NAME,
    variables,
    points: table.length,
    data,
  };
}

/** One signal of a harmonic balance result: frequencies (ascending, from 0) and one-sided peak phasors. */
export interface HbSignal {
  freq: ArrayLike<number>;
  re: ArrayLike<number>;
  im: ArrayLike<number>;
}

/** A complex number: a peak phasor (V or A) or an impedance (Ω). */
export interface HbComplex {
  re: number;
  im: number;
}

/** Index of the tone at frequency `f`, or -1. */
function toneIndex(s: HbSignal, f: number): number {
  for (let i = 0; i < s.freq.length; i++) if (same(s.freq[i], f)) return i;
  return -1;
}

/** Peak amplitude at frequency `f`, or null when the result has no tone there. */
export function hbAmplitude(s: HbSignal, f: number): number | null {
  const i = toneIndex(s, f);
  return i < 0 ? null : Math.hypot(s.re[i], s.im[i]);
}

/** One-sided peak phasor at frequency `f`, or null when the result has no tone there. */
export function hbPhasor(s: HbSignal, f: number): HbComplex | null {
  const i = toneIndex(s, f);
  return i < 0 ? null : { re: s.re[i], im: s.im[i] };
}

/** Peak amplitude in dBV (dB relative to 1 V peak). */
export const dbv = (amplitude: number) => 20 * Math.log10(Math.max(amplitude, 1e-300));

/** Watts in dBm. */
export const wattsToDbm = (w: number) => 10 * Math.log10(Math.max(w * 1000, 1e-300));

const asZ = (z: number | HbComplex): HbComplex => (typeof z === "number" ? { re: z, im: 0 } : z);

/**
 * Power (W) a sinusoid of peak voltage `amplitude` across impedance Z = R + jX delivers into it:
 * ½·|V|²·R / |Z|² (½·|V|²/R for a resistor; the peak, not RMS, convention of the HB phasors).
 */
export function deliveredPowerW(amplitude: number, z: number | HbComplex): number {
  const { re, im } = asZ(z);
  const m2 = re * re + im * im;
  return m2 > 0 ? (0.5 * amplitude * amplitude * re) / m2 : 0;
}

/** Power in dBm of a peak sinusoidal voltage across load impedance `z0` (default 50 Ω; complex allowed). */
export const dbm = (amplitude: number, z0: number | HbComplex = 50) => wattsToDbm(deliveredPowerW(amplitude, z0));

/**
 * Power (W) of the wave incident on a circuit at frequency `f`, from the port's terminal voltage `v`
 * and the current `iInto` flowing from the port into the circuit, referred to the source impedance
 * `zs` (Kurokawa power waves): a = (V + Zs·I) / (2·√Re Zs), P = ½·|a|². For a source of EMF Vs
 * behind Zs, V + Zs·I = Vs, so this is the source's available power |Vs|² / (8·Re Zs) under any
 * input mismatch, reactive or not. Null when either signal has no tone at `f`.
 */
export function hbIncidentPowerW(v: HbSignal, iInto: HbSignal, zs: number | HbComplex, f: number): number | null {
  const V = hbPhasor(v, f);
  const I = hbPhasor(iInto, f);
  const z = asZ(zs);
  if (!V || !I || !(z.re > 0)) return null;
  const re = V.re + z.re * I.re - z.im * I.im;
  const im = V.im + z.re * I.im + z.im * I.re;
  return (re * re + im * im) / (8 * z.re);
}

/**
 * Total harmonic distortion of the tone at `f0`: √(Σ A(k·f0)², k = 2..) / A(f0), over all
 * harmonics present in the spectrum (up to `maxHarmonic` when given). Missing harmonics
 * (e.g. even harmonics in a balanced/differential circuit) are skipped rather than stopping early.
 */
export function hbThd(s: HbSignal, f0: number, maxHarmonic = Infinity): { ratio: number; harmonics: number } | null {
  if (!(f0 > 0)) return null;
  const a1 = hbAmplitude(s, f0);
  if (a1 === null || !(a1 > 0)) return null;
  let sum = 0;
  const seen = new Set<number>();
  for (let i = 0; i < s.freq.length; i++) {
    const f = s.freq[i];
    if (!(f > 0)) continue;
    const k = Math.round(f / f0);
    if (k < 2 || k > maxHarmonic || seen.has(k) || !same(f, k * f0)) continue;
    seen.add(k);
    const a = Math.hypot(s.re[i], s.im[i]);
    sum += a * a;
  }
  if (!seen.size) return null;
  return { ratio: Math.sqrt(sum) / a1, harmonics: seen.size };
}

/** Two-tone 3rd-order intermodulation distortion at `2·min - max` and `2·max - min`. */
export interface HbImd3Result {
  /** Worst-case IM3 amplitude divided by the power-mean fundamental amplitude √((A1² + A2²) / 2). */
  ratio: number;
  /** IM3 relative to fundamental in dBc (negative for linear circuits). */
  dbc: number;
  /** Amplitude of the lower IM3 product (at |2·f_lo − f_hi|), or null if absent or on a fundamental. */
  im3Low: number | null;
  /** Amplitude of the upper IM3 product (2·f_hi - f_lo), or null if absent. */
  im3High: number | null;
  fLow: number;
  fHigh: number;
}

/** Power-mean of the two output tones' peak amplitudes, √((A1² + A2²) / 2), or null. */
function toneMean(s: HbSignal, f1: number, f2: number): number | null {
  const a1 = hbAmplitude(s, f1);
  const a2 = hbAmplitude(s, f2);
  if (a1 === null || a2 === null || !(a1 > 0 && a2 > 0)) return null;
  return Math.sqrt((a1 * a1 + a2 * a2) / 2);
}

/** Computes two-tone 3rd-order intermodulation (IMD3) for fundamental tones `f1` and `f2`. */
export function hbImd3(s: HbSignal, f1: number, f2: number): HbImd3Result | null {
  if (!(f1 > 0) || !(f2 > 0) || same(f1, f2)) return null;
  const aFund = toneMean(s, f1, f2);
  if (aFund === null) return null;
  const lo = Math.min(f1, f2);
  const hi = Math.max(f1, f2);
  // 2·f_lo − f_hi below zero is a real product at its magnitude (cos is even), unless it lands on
  // DC or on a fundamental (f_hi = 3·f_lo), where it cannot be told apart from the tone.
  const fLow = Math.abs(2 * lo - hi);
  const fHigh = 2 * hi - lo;
  const lowUsable = fLow > 0 && !same(fLow, 0) && !same(fLow, lo) && !same(fLow, hi);
  const im3Low = lowUsable ? hbAmplitude(s, fLow) : null;
  const im3High = hbAmplitude(s, fHigh);
  if (im3Low === null && im3High === null) return null;
  const worst = Math.max(im3Low ?? 0, im3High ?? 0);
  if (!(worst >= 0)) return null;
  return {
    ratio: worst / aFund,
    dbc: dbv(worst) - dbv(aFund),
    im3Low,
    im3High,
    fLow,
    fHigh,
  };
}

/**
 * Output-referred 3rd-order intercept point (OIP3) from a two-tone HB spectrum: the power-mean
 * output tone + |IMD3| / 2. Returns dBm of the power delivered into `zLoad` (Ω, complex allowed)
 * when given, otherwise dBV (consistent with `dbv`).
 */
export function hbOip3(out: HbSignal, f1: number, f2: number, zLoad?: number | HbComplex): number | null {
  const imd = hbImd3(out, f1, f2);
  if (!imd) return null;
  const aFund = toneMean(out, f1, f2)!;
  const pFund = zLoad !== undefined ? dbm(aFund, zLoad) : dbv(aFund);
  return pFund - imd.dbc / 2;
}

/**
 * What IIP3 is referred to:
 * - `availableDbm`: the power available from the source at each tone (dBm; one number for equal
 *   tones). The result is power-referred, in dBm: P_avs − IMD3 / 2, which is OIP3 minus the
 *   transducer gain P_out / P_avs whatever the input match and the port impedances.
 * - `voltage`: the input node's spectrum. The result is voltage-referred, in dBV: the input tone's
 *   amplitude − IMD3 / 2 (OIP3 in dBV minus the voltage gain). Never a dBm figure: a node
 *   voltage alone does not tell the power that drives it.
 * - `gainDb`: a known gain from input to output, subtracted from OIP3. With `zLoad` OIP3 is in dBm
 *   and `gainDb` must be the transducer power gain; without it OIP3 is in dBV and `gainDb` the
 *   voltage gain.
 */
export type HbIip3Reference =
  | { availableDbm: number | readonly [number, number] }
  | { voltage: HbSignal }
  | { gainDb: number; zLoad?: number | HbComplex };

/** Input-referred 3rd-order intercept point (IIP3) of a two-tone HB spectrum: see HbIip3Reference for the unit. */
export function hbIip3(out: HbSignal, f1: number, f2: number, ref: HbIip3Reference): number | null {
  const imd = hbImd3(out, f1, f2);
  if (!imd) return null;
  if ("gainDb" in ref) {
    const oip3 = hbOip3(out, f1, f2, ref.zLoad);
    return oip3 === null || !Number.isFinite(ref.gainDb) ? null : oip3 - ref.gainDb;
  }
  if ("voltage" in ref) {
    const inFund = toneMean(ref.voltage, f1, f2);
    return inFund === null ? null : dbv(inFund) - imd.dbc / 2;
  }
  const [p1, p2] = typeof ref.availableDbm === "number" ? [ref.availableDbm, ref.availableDbm] : ref.availableDbm;
  if (!Number.isFinite(p1) || !Number.isFinite(p2)) return null;
  // The same power mean as the output tones in IMD3: (P1 + P2) / 2 in watts.
  const pIn = 10 * Math.log10((10 ** (p1 / 10) + 10 ** (p2 / 10)) / 2);
  return pIn - imd.dbc / 2;
}

/**
 * Transducer power gain (dB) at a tone: the power delivered into `zLoad` by the output tone at
 * `fOut` over the power available from the source at the input, `availableDbm`.
 */
export function hbTransducerGain(out: HbSignal, fOut: number, zLoad: number | HbComplex, availableDbm: number): number | null {
  const a = hbAmplitude(out, fOut);
  return a === null || !Number.isFinite(availableDbm) ? null : dbm(a, zLoad) - availableDbm;
}

/**
 * Voltage conversion gain in dB: the output tone's amplitude at `fOut` over the input tone's at
 * `fIn` (e.g. IF over RF for a mixer). A ratio of two node voltages, not a power gain.
 */
export function hbConversionGain(out: HbSignal, fOut: number, input: HbSignal, fIn: number): number | null {
  const a = hbAmplitude(out, fOut);
  const b = hbAmplitude(input, fIn);
  if (a === null || b === null || !(b > 0)) return null;
  return dbv(a) - dbv(b);
}

/**
 * A spectrum as stems for a line plot: for every tone a vertical line from `floor` up to
 * its level. Returns x (Hz) and y (the level) arrays three points per tone.
 */
export function hbStems(freq: ArrayLike<number>, level: ArrayLike<number>, floor: number): { x: Float64Array; y: Float64Array } {
  const n = freq.length;
  const x = new Float64Array(3 * n);
  const y = new Float64Array(3 * n);
  for (let i = 0; i < n; i++) {
    x[3 * i] = x[3 * i + 1] = x[3 * i + 2] = freq[i];
    y[3 * i] = floor;
    y[3 * i + 1] = level[i];
    y[3 * i + 2] = floor;
  }
  return { x, y };
}

/**
 * Name of the phase-noise plot (from a transient with noise, core/rf-phase-noise.ts); it reads as a
 * noise result whose x axis is the offset from the carrier. No engine Latchworks drives has an HB
 * noise analysis: Xyce has no `.HBNOISE`.
 */
export const HB_PNOISE_PLOT_NAME = "Noise Spectral Density (phase noise)";

/** Phase noise at an offset (log-interpolated between the table's points), dBc/Hz, or null outside it. */
export function phaseNoiseAt(offset: ArrayLike<number>, dbcHz: ArrayLike<number>, at: number): number | null {
  const n = Math.min(offset.length, dbcHz.length);
  if (!n || !(at > 0) || at < offset[0] * (1 - 1e-9) || at > offset[n - 1] * (1 + 1e-9)) return null;
  for (let i = 1; i < n; i++) {
    if (at <= offset[i]) {
      const t = offset[i - 1] > 0 ? Math.log(at / offset[i - 1]) / Math.log(offset[i] / offset[i - 1]) : (at - offset[i - 1]) / (offset[i] - offset[i - 1]);
      return dbcHz[i - 1] + t * (dbcHz[i] - dbcHz[i - 1]);
    }
  }
  return dbcHz[n - 1];
}

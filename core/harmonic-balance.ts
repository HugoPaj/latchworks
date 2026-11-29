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

/** Frequencies within this relative distance are the same tone. */
const SAME = 1e-6;
const same = (a: number, b: number) => Math.abs(a - b) <= SAME * Math.max(Math.abs(a), Math.abs(b), 1e-30);

/**
 * Reads Xyce's harmonic balance frequency-domain table into a complex plot named
 * HB_PLOT_NAME: "frequency" first, then one variable per signal ("v(out)", lower case).
 * Throws with a plain message when the text is not such a table.
 */
export function parseXyceHbFd(text: string): Plot {
  const rows = text.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
  const headAt = rows.findIndex((l) => /^index\s/i.test(l) || /^freq\s/i.test(l));
  if (headAt < 0) throw new Error("The harmonic balance output has no header line (Index FREQ Re(...) Im(...)). Simulate again; if it repeats, send the log to the Latchworks developers.");
  const cols = rows[headAt].split(/[\s,]+/).filter(Boolean);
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

  // Fold negative frequencies onto positive ones: one-sided peak phasors.
  const freqs: number[] = [];
  const re: number[][] = signals.map(() => []);
  const im: number[][] = signals.map(() => []);
  const hasNegative = table.some((r) => r[freqCol] < 0);
  const indexOf = (f: number) => freqs.findIndex((g) => same(f, g));
  for (const r of table) {
    const f = r[freqCol];
    if (f < 0) continue;
    if (indexOf(f) >= 0) continue;
    freqs.push(f);
    const isDc = same(f, 0) || f === 0;
    signals.forEach((s, k) => {
      const a = r[s.re];
      const b = r[s.im];
      if (isDc) {
        re[k].push(a);
        im[k].push(b);
        return;
      }
      const neg = hasNegative ? table.find((q) => q[freqCol] < 0 && same(-q[freqCol], f)) : undefined;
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

/** One signal of a harmonic balance result: frequencies (ascending, from 0) and one-sided peak phasors. */
export interface HbSignal {
  freq: ArrayLike<number>;
  re: ArrayLike<number>;
  im: ArrayLike<number>;
}

/** Peak amplitude at frequency `f`, or null when the result has no tone there. */
export function hbAmplitude(s: HbSignal, f: number): number | null {
  for (let i = 0; i < s.freq.length; i++) if (same(s.freq[i], f)) return Math.hypot(s.re[i], s.im[i]);
  return null;
}

/** Peak amplitude in dBV (dB relative to 1 V peak). */
export const dbv = (amplitude: number) => 20 * Math.log10(Math.max(amplitude, 1e-300));

/**
 * Total harmonic distortion of the tone at `f0`: √(Σ A(k·f0)², k = 2..) / A(f0), over the
 * harmonics the result holds (up to `maxHarmonic` when given). A ratio, not in percent.
 */
export function hbThd(s: HbSignal, f0: number, maxHarmonic = Infinity): { ratio: number; harmonics: number } | null {
  const a1 = hbAmplitude(s, f0);
  if (a1 === null || !(a1 > 0)) return null;
  let sum = 0;
  let n = 0;
  for (let k = 2; k <= maxHarmonic; k++) {
    const a = hbAmplitude(s, k * f0);
    if (a === null) break;
    sum += a * a;
    n++;
  }
  if (!n) return null;
  return { ratio: Math.sqrt(sum) / a1, harmonics: n };
}

/** Conversion gain in dB: the output tone at `fOut` over the input tone at `fIn` (e.g. IF over RF for a mixer). */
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

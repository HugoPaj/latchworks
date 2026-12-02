// Oscillator phase noise from a transient run with noise on (ngspice `trnoise`): the rising
// zero crossings after start-up give the oscillation period and each cycle's timing error, the
// timing error is the excess phase φ(t), and a Welch spectrum of φ gives single-sideband phase
// noise L(Δf) = S_φ(Δf) / 2 in dBc/Hz. Pure: runs in the UI, the CLI and tests. It is the one
// phase-noise path in Latchworks: Xyce has no HB noise (no `.HBNOISE`, no PNOISE; checked against
// its parser and Reference Guide), and VACASK's `pnoise` / `hbnoise` are not in a release yet.
//
// The noise a run injects (core/model/circuit.ts, `sim.pnoise`) is the thermal noise of the
// drawn resistors, 4kT/R, as a white current in parallel with each, optionally scaled up by
// `scale` (amplitude) to rise above the simulator's numerical noise; the phase noise is then
// `20·log10(scale)` dB too high and this module takes it off again (it is linear in the noise
// power while L(Δf) is well below 0 dBc/Hz).

import type { Plot } from "./simulators.ts";
import { HB_PNOISE_PLOT_NAME } from "./harmonic-balance.ts";
import { spiceNetName } from "./bus.ts";
import { voltageColumn, type SupplyProbe } from "./rf-loadpull.ts";
import type { SimSettings } from "./model/types.ts";

/** Boltzmann's constant, J/K. */
export const BOLTZMANN = 1.380649e-23;

export interface PhaseNoiseOptions {
  /** Start of the analysed window (after start-up), seconds. Default: a fifth of the run. */
  from?: number;
  /** End of the window. Default: the end of the run. */
  to?: number;
  /** Crossing level. Default: the mean of the waveform over the window. */
  threshold?: number;
  /** Welch averages (segments, 50 % overlap). Default 8. */
  segments?: number;
  /** Amplitude scale the injected noise was given; L(Δf) is lowered by 20·log10(scale). Default 1. */
  noiseScale?: number;
  /** Offsets to report L at, Hz. Default 100 kHz, 1 MHz and 10 MHz (those inside the spectrum). */
  offsets?: number[];
  /** DC power of the oscillator, watts, for the figure of merit. */
  pdcW?: number;
  /** Points per decade of the smoothed curve. Default 10. */
  perDecade?: number;
}

export interface TransientPhaseNoise {
  /** Oscillation frequency (least-squares fit of the crossing times), Hz. */
  fOsc: number;
  /** Peak amplitude over the window: (max − min) / 2. */
  amplitude: number;
  /** Rising crossings used. */
  cycles: number;
  window: { from: number; to: number };
  jitter: {
    /** RMS deviation of each period from the mean period, seconds. */
    periodRms: number;
    /** RMS difference between neighbouring periods, seconds. */
    cycleToCycleRms: number;
    /** RMS accumulated timing error (the crossing times against the fitted ideal clock), seconds. */
    accumulatedRms: number;
  };
  /** Smoothed L(Δf): offsets (Hz, log-spaced) and dBc/Hz. */
  offset: Float64Array;
  dbcHz: Float64Array;
  /** Lowest and highest offset the spectrum resolves, Hz. */
  range: { min: number; max: number };
  /** L at the requested offsets that lie inside the range. */
  at: { offset: number; dbcHz: number }[];
  /** FoM = L(Δf) − 20·log10(f0/Δf) + 10·log10(PDC / 1 mW), dB, at each reported offset; null without PDC. */
  fom: { offset: number; dB: number }[] | null;
  /** dB taken off for the noise scale. */
  correctionDb: number;
}

/** The rising crossings of `level`, linearly interpolated, with a hysteresis band so noise cannot count one edge twice. */
export function risingCrossings(time: ArrayLike<number>, wave: ArrayLike<number>, level: number, hysteresis: number, from = -Infinity, to = Infinity): number[] {
  const out: number[] = [];
  let armed = false;
  const n = Math.min(time.length, wave.length);
  for (let k = 1; k < n; k++) {
    if (time[k] < from) {
      armed = wave[k] < level - hysteresis;
      continue;
    }
    if (time[k - 1] > to) break;
    if (wave[k] < level - hysteresis) armed = true;
    if (armed && wave[k - 1] < level && wave[k] >= level) {
      const t = time[k - 1] + ((level - wave[k - 1]) / (wave[k] - wave[k - 1])) * (time[k] - time[k - 1]);
      if (t >= from && t <= to) out.push(t);
      armed = false;
    }
  }
  return out;
}

/** In-place radix-2 FFT (length a power of two). */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len;
    const wr = Math.cos(a);
    const wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const xr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const xi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k + len / 2] = re[i + k] - xr;
        im[i + k + len / 2] = im[i + k] - xi;
        re[i + k] += xr;
        im[i + k] += xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

/**
 * One-sided power spectral density of a uniformly sampled sequence by Welch's method: `segments`
 * Hann-windowed segments with 50 % overlap (each a power of two long, its linear trend removed),
 * averaged. Returns the bin frequencies (from bin 1) and the density in units²/Hz.
 */
export function welchPsd(x: ArrayLike<number>, fs: number, segments = 8): { f: Float64Array; psd: Float64Array; segmentLength: number } {
  const n = x.length;
  const k = Math.max(1, Math.round(segments));
  let len = 1;
  while (len * 2 <= (2 * n) / (k + 1)) len *= 2;
  if (len < 16) throw new Error("Too few oscillation cycles for a phase-noise spectrum. Simulate for longer (a few hundred cycles after start-up at least).");
  const hop = len / 2;
  const win = Float64Array.from({ length: len }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / len));
  const u = win.reduce((s, w) => s + w * w, 0);
  const acc = new Float64Array(len / 2);
  let count = 0;
  for (let start = 0; start + len <= n; start += hop) {
    // Remove the segment's own straight line: the phase of a free-running oscillator wanders.
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = 0; i < len; i++) {
      const y = x[start + i];
      sx += i;
      sy += y;
      sxx += i * i;
      sxy += i * y;
    }
    const slope = (len * sxy - sx * sy) / (len * sxx - sx * sx);
    const icept = (sy - slope * sx) / len;
    const re = new Float64Array(len);
    const im = new Float64Array(len);
    for (let i = 0; i < len; i++) re[i] = (x[start + i] - icept - slope * i) * win[i];
    fft(re, im);
    for (let b = 1; b < len / 2; b++) acc[b] += (2 * (re[b] * re[b] + im[b] * im[b])) / (fs * u);
    count++;
  }
  const f = Float64Array.from({ length: len / 2 - 1 }, (_, i) => ((i + 1) * fs) / len);
  const psd = Float64Array.from({ length: len / 2 - 1 }, (_, i) => acc[i + 1] / count);
  return { f, psd, segmentLength: len };
}

/** Averages a spectrum into log-spaced bins (in linear power), `perDecade` per decade. */
function logBins(f: Float64Array, p: Float64Array, fmin: number, perDecade: number): { f: Float64Array; p: Float64Array } {
  const of: number[] = [];
  const op: number[] = [];
  const lo = Math.log10(fmin);
  let bin = -1;
  let sf = 0, sp = 0, c = 0;
  const flush = () => {
    if (c) {
      of.push(10 ** (sf / c));
      op.push(sp / c);
    }
    sf = sp = c = 0;
  };
  for (let i = 0; i < f.length; i++) {
    if (f[i] < fmin) continue;
    const b = Math.floor((Math.log10(f[i]) - lo) * perDecade);
    if (b !== bin) {
      flush();
      bin = b;
    }
    sf += Math.log10(f[i]);
    sp += p[i];
    c++;
  }
  flush();
  return { f: Float64Array.from(of), p: Float64Array.from(op) };
}

/** Log-log interpolation of a curve (dB over log frequency); null outside it. */
function dbAt(f: Float64Array, db: Float64Array, at: number): number | null {
  if (!f.length || at < f[0] * (1 - 1e-9) || at > f[f.length - 1] * (1 + 1e-9)) return null;
  for (let i = 1; i < f.length; i++) {
    if (at <= f[i]) {
      const t = (Math.log10(at) - Math.log10(f[i - 1])) / (Math.log10(f[i]) - Math.log10(f[i - 1]) || 1);
      return db[i - 1] + t * (db[i] - db[i - 1]);
    }
  }
  return db[db.length - 1];
}

/**
 * Phase noise, frequency, amplitude and jitter of an oscillator from a transient waveform (a
 * single-ended net, or the difference of a differential pair). Throws with a plain message when
 * the waveform does not oscillate or the run is too short.
 */
export function transientPhaseNoise(time: ArrayLike<number>, wave: ArrayLike<number>, opts: PhaseNoiseOptions = {}): TransientPhaseNoise {
  const n = Math.min(time.length, wave.length);
  if (n < 16) throw new Error("The transient run has too few points for phase noise. Simulate longer.");
  const end = Math.min(opts.to ?? time[n - 1], time[n - 1]);
  const from = Math.max(opts.from ?? time[0] + (end - time[0]) / 5, time[0]);
  if (!(end > from)) throw new Error("Phase noise: the analysis window is empty. Start it (the settling time) before the end of the run.");
  let lo = Infinity, hi = -Infinity, mean = 0, span = 0;
  for (let k = 1; k < n; k++) {
    const t0 = Math.max(time[k - 1], from);
    const t1 = Math.min(time[k], end);
    if (time[k] >= from && time[k] <= end) {
      lo = Math.min(lo, wave[k]);
      hi = Math.max(hi, wave[k]);
    }
    if (t1 > t0) {
      mean += ((wave[k - 1] + wave[k]) / 2) * (t1 - t0);
      span += t1 - t0;
    }
  }
  mean /= span || 1;
  const amplitude = (hi - lo) / 2;
  if (!(amplitude > 0)) throw new Error("Phase noise: the output does not swing after the settling time. Check that the oscillator starts (initial conditions, enough loop gain).");
  const level = opts.threshold ?? mean;
  const crossings = risingCrossings(time, wave, level, 0.1 * amplitude, from, end);
  if (crossings.length < 64) throw new Error(`Phase noise: only ${crossings.length} oscillation cycles after the settling time. Simulate for longer (a few thousand cycles give offsets down to about a hundredth of the frequency).`);
  // The ideal clock: t_k = a + T·k by least squares; the residual is the timing error.
  const m = crossings.length;
  const kMean = (m - 1) / 2;
  const tMean = crossings.reduce((s, t) => s + t, 0) / m;
  let sxy = 0, sxx = 0;
  for (let k = 0; k < m; k++) {
    sxy += (k - kMean) * (crossings[k] - tMean);
    sxx += (k - kMean) ** 2;
  }
  const period = sxy / sxx;
  const fOsc = 1 / period;
  const err = Float64Array.from(crossings, (t, k) => t - (tMean + period * (k - kMean)));
  const periods = Float64Array.from({ length: m - 1 }, (_, k) => crossings[k + 1] - crossings[k]);
  const rms = (a: ArrayLike<number>, centre = 0) => Math.sqrt(Array.from(a).reduce((s, v) => s + (v - centre) ** 2, 0) / Math.max(1, a.length));
  const periodRms = rms(periods, period);
  const c2c = Float64Array.from({ length: periods.length - 1 }, (_, k) => periods[k + 1] - periods[k]);
  const jitter = { periodRms, cycleToCycleRms: rms(c2c), accumulatedRms: rms(err) };
  // Excess phase in radians, one sample per cycle.
  const phi = Float64Array.from(err, (e) => (2 * Math.PI * e) / period);
  const { f, psd, segmentLength } = welchPsd(phi, fOsc, opts.segments ?? 8);
  const scale = opts.noiseScale ?? 1;
  if (!(scale > 0)) throw new Error("Phase noise: the noise scale must be above zero.");
  const correctionDb = 20 * Math.log10(scale);
  // The first bins carry the detrending and the window's leakage; the top end, aliasing.
  const fMin = (2 * fOsc) / segmentLength;
  const fMax = 0.4 * fOsc;
  const keep = Array.from(f.keys()).filter((i) => f[i] >= fMin && f[i] <= fMax);
  const fk = Float64Array.from(keep, (i) => f[i]);
  const pk = Float64Array.from(keep, (i) => psd[i]);
  const bins = logBins(fk, pk, fMin, opts.perDecade ?? 10);
  const dbcHz = Float64Array.from(bins.p, (s) => 10 * Math.log10(Math.max(s / 2, 1e-300)) - correctionDb);
  const range = { min: bins.f[0] ?? fMin, max: bins.f[bins.f.length - 1] ?? fMax };
  const wanted = opts.offsets ?? [1e5, 1e6, 1e7];
  const at: { offset: number; dbcHz: number }[] = [];
  for (const o of wanted) {
    const v = dbAt(bins.f, dbcHz, o);
    if (v !== null) at.push({ offset: o, dbcHz: v });
  }
  const fom = opts.pdcW !== undefined && opts.pdcW > 0 ? at.map((a) => ({ offset: a.offset, dB: a.dbcHz - 20 * Math.log10(fOsc / a.offset) + 10 * Math.log10(opts.pdcW! / 1e-3) })) : null;
  return { fOsc, amplitude, cycles: m, window: { from, to: end }, jitter, offset: bins.f, dbcHz, range, at, fom, correctionDb };
}

/** The phase-noise result as a plot: it reads as a noise result over the offset frequency, like a noise result over the offset (the Noise view and the `hb_pnoise` spec read it). */
export function phaseNoisePlot(pn: TransientPhaseNoise): Plot {
  return {
    title: "Phase noise (transient noise)",
    name: HB_PNOISE_PLOT_NAME,
    variables: [{ name: "frequency", type: "frequency" }, { name: "phase_noise", type: "dbc" }],
    points: pn.offset.length,
    data: [Float64Array.from(pn.offset), Float64Array.from(pn.dbcHz)],
  };
}

/** White thermal-noise current density of a resistor, A/√Hz (one-sided): √(4kT/R). */
export const resistorNoiseDensity = (ohms: number, celsius = 27) => Math.sqrt((4 * BOLTZMANN * (celsius + 273.15)) / ohms);

/**
 * Phase noise of an ideal parallel LC oscillator whose only noise is its loss resistor R (the
 * energy-restoring element noiseless), at peak amplitude A: L(Δf) = kT / (R·C²·A²·(2πΔf)²)
 * (Leeson with F = 1; Hajimiri's ISF with Γrms² = ½). For checking the extractor.
 */
export function lcTankPhaseNoise(r: number, c: number, amplitude: number, offset: number, celsius = 27): number {
  const kT = BOLTZMANN * (celsius + 273.15);
  const dw = 2 * Math.PI * offset;
  return 10 * Math.log10(kT / (r * c * c * amplitude * amplitude * dw * dw));
}

// ---------- from a run's results ----------

export type PhaseNoiseSettings = NonNullable<SimSettings["pnoise"]>;

/** The columns a phase-noise extraction reads (the output, its reference, and the supplies for the FoM). */
export function phaseNoiseColumns(pn: PhaseNoiseSettings, supplies: SupplyProbe[] = []): string[] {
  return [voltageColumn(spiceNetName(pn.output)), pn.ref ? voltageColumn(spiceNetName(pn.ref)) : null, ...supplies.flatMap((s) => [s.current, voltageColumn(s.p), voltageColumn(s.n)])].filter((c): c is string => !!c);
}

/** Phase noise of a transient run with `sim.pnoise` on: v(output) − v(ref) after the settling time, the FoM from the supplies' power. */
export function phaseNoiseFromRun(pn: PhaseNoiseSettings, time: ArrayLike<number>, column: (name: string) => ArrayLike<number> | null, supplies: SupplyProbe[] = []): TransientPhaseNoise {
  const n = time.length;
  const v = (net: string) => {
    const c = voltageColumn(spiceNetName(net));
    return c ? column(c) : new Float64Array(n);
  };
  const out = v(pn.output);
  if (!out) throw new Error(`Phase noise: net ${pn.output} was not recorded. Choose a net of the drawing and simulate again.`);
  const ref = pn.ref ? v(pn.ref) : null;
  if (pn.ref && !ref) throw new Error(`Phase noise: net ${pn.ref} was not recorded. Choose a net of the drawing and simulate again.`);
  const wave = ref ? Float64Array.from({ length: n }, (_, k) => out[k] - ref[k]) : out;
  const from = pn.settle ?? time[0] + (time[n - 1] - time[0]) / 5;
  let pdcW: number | undefined;
  for (const s of supplies) {
    const i = column(s.current);
    const a = v(s.p);
    const b = v(s.n);
    if (!i || !a || !b) continue;
    let e = 0;
    for (let k = 1; k < n; k++) {
      if (time[k] <= from) continue;
      const t0 = Math.max(time[k - 1], from);
      e += (-((a[k - 1] - b[k - 1]) * i[k - 1] + (a[k] - b[k]) * i[k]) / 2) * (time[k] - t0);
    }
    pdcW = (pdcW ?? 0) + e / Math.max(time[n - 1] - from, 1e-300);
  }
  return transientPhaseNoise(time, wave, { from, noiseScale: pn.scale ?? 1, offsets: pn.offsets, pdcW: pdcW !== undefined && pdcW > 0 ? pdcW : undefined });
}

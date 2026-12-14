// Oscillator phase noise from a transient run with noise on (ngspice `trnoise`). The output is
// band-pass filtered around the oscillation frequency f0 (an analytic signal over f0 ± f0/2),
// its phase θ(t) sampled once a cycle, and the excess phase φ (θ less the fitted ideal clock)
// gives single-sideband phase noise L(Δf) = S_φ(Δf) / 2 in dBc/Hz by a Welch spectrum, the
// jitter, and the frequency. The filter keeps what a spectrum analyser sees around the carrier:
// without it, sampling the zero crossings once a cycle folds every bit of additive noise on the
// output, up to the simulator's bandwidth, onto offsets below f0/2 as a flat floor (`filter:
// false` gives that raw crossing method). Pure: runs in the UI, the CLI and tests. It is the one
// phase-noise path in Latchworks: Xyce has no HB noise (no `.HBNOISE`, no PNOISE; checked against
// its parser and Reference Guide), and VACASK's `pnoise` / `hbnoise` are not in a release yet.
//
// The noise a run injects (core/device-noise.ts, `sim.pnoise`) is every resistor's thermal noise
// and every transistor's own thermal / shot and 1/f noise, following its current through the
// cycle; optionally scaled up by `scale` (amplitude) to rise above the simulator's numerical
// noise; the phase noise is then `20·log10(scale)` dB too high and this module takes it off again
// (it is linear in the noise power while L(Δf) is well below 0 dBc/Hz).

import type { Plot } from "./simulators.ts";
import { HB_PNOISE_PLOT_NAME } from "./harmonic-balance.ts";
import { spiceNetName } from "./bus.ts";
import { voltageColumn, type SupplyProbe } from "./rf-loadpull.ts";
import type { SimSettings } from "./model/types.ts";
import { BOLTZMANN, type PhaseNoiseInjection } from "./device-noise.ts";

export { BOLTZMANN, resistorNoiseDensity } from "./device-noise.ts";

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
  /**
   * Band-pass the output around f0 before reading its phase (default true): f0 ± f0/2, flat to
   * f0 ± 0.4·f0. False reads the raw zero crossings, which fold all additive noise in.
   */
  filter?: boolean;
  /** What the run injected, carried into the result. */
  injection?: PhaseNoiseInjection;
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
  /** How the phase was read: the band-pass analytic phase (and its band, Hz) or the raw crossings. */
  extraction: { method: "bandpass"; bandHz: [number, number]; flatHz: [number, number] } | { method: "crossings" };
  /** The noise the run injected (resistors, transistors' thermal and 1/f), when known. */
  injection?: PhaseNoiseInjection;
  /** What may make the result wrong, with what to do. */
  warnings: string[];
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

/** Least-squares line y = a + slope·k over k = 0…n−1: the slope and the residuals. */
function lineResidual(y: ArrayLike<number>): { slope: number; residual: Float64Array } {
  const m = y.length;
  const kMean = (m - 1) / 2;
  let yMean = 0;
  for (let k = 0; k < m; k++) yMean += y[k];
  yMean /= m;
  let sxy = 0, sxx = 0;
  for (let k = 0; k < m; k++) {
    sxy += (k - kMean) * (y[k] - yMean);
    sxx += (k - kMean) ** 2;
  }
  const slope = sxy / sxx;
  return { slope, residual: Float64Array.from(y, (v, k) => v - (yMean + slope * (k - kMean))) };
}

/** Linear interpolation of (time, wave) at t, with a moving cursor for rising t. */
function sampler(time: ArrayLike<number>, wave: ArrayLike<number>) {
  let i = 1;
  const n = Math.min(time.length, wave.length);
  return (t: number) => {
    while (i < n - 1 && time[i] < t) i++;
    while (i > 1 && time[i - 1] > t) i--;
    const t0 = time[i - 1], t1 = time[i];
    const a = t1 > t0 ? Math.min(Math.max((t - t0) / (t1 - t0), 0), 1) : 0;
    return wave[i - 1] + a * (wave[i] - wave[i - 1]);
  };
}

/** The largest record the band-pass extraction transforms at once (complex doubles: 64 MB). */
export const BANDPASS_MAX_POINTS = 2 ** 22;

/**
 * The unwrapped phase of the output's analytic signal over f0 ± f0/2 (flat to ± 0.4·f0), sampled
 * once a nominal period from `start` to `stop`: the waveform resampled at its own median step,
 * transformed, every bin outside the band dropped (and the negative ones), transformed back.
 */
export function bandpassPhase(time: ArrayLike<number>, wave: ArrayLike<number>, from: number, to: number, f0: number, mean: number): { theta: Float64Array; t0: number; period: number; dt: number } {
  const n = Math.min(time.length, wave.length);
  let inWindow = 0;
  for (let k = 0; k < n; k++) if (time[k] >= from && time[k] <= to) inWindow++;
  const span = to - from;
  let dt = span / Math.max(inWindow - 1, 1);
  // Enough samples a period to keep the harmonics (each carrying k·φ) from folding onto f0.
  dt = Math.min(dt, 1 / (16 * f0));
  let size = 1;
  while (size < span / dt + 1) size *= 2;
  if (size > BANDPASS_MAX_POINTS) {
    size = BANDPASS_MAX_POINTS;
    dt = span / (size - 1);
  }
  const count = Math.min(size, Math.floor(span / dt) + 1);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const at = sampler(time, wave);
  for (let k = 0; k < count; k++) re[k] = at(from + k * dt) - mean;
  fft(re, im);
  const df = 1 / (size * dt);
  const lo = 0.5 * f0, hi = 1.5 * f0, flat = 0.4 * f0;
  for (let b = 0; b < size; b++) {
    const f = b <= size / 2 ? b * df : -(size - b) * df;
    let h = 0;
    if (f > lo && f < hi) {
      const off = Math.abs(f - f0);
      h = off <= flat ? 2 : 2 * (0.5 + 0.5 * Math.cos((Math.PI * (off - flat)) / (0.5 * f0 - flat)));
    }
    re[b] *= h;
    im[b] *= h;
  }
  // Inverse transform: conj(fft(conj(X))) / N.
  for (let b = 0; b < size; b++) im[b] = -im[b];
  fft(re, im);
  // The filter rings for a few 1/(0.1·f0) at each end of the record: leave those out.
  const trim = Math.min(40 / f0, span / 4);
  const period = 1 / f0;
  const t0 = from + trim;
  const cycles = Math.floor((span - 2 * trim) / period) + 1;
  const theta = new Float64Array(Math.max(cycles, 0));
  // Unwrap along the fine grid, then read once a period.
  let last = 0, unwrapped = 0, k = Math.max(0, Math.floor(trim / dt) - 1);
  last = Math.atan2(-im[k], re[k]);
  unwrapped = last;
  for (let c = 0; c < cycles; c++) {
    const t = t0 + c * period;
    const kt = (t - from) / dt;
    while (k + 1 <= Math.min(Math.floor(kt) + 1, count - 1)) {
      k++;
      const a = Math.atan2(-im[k], re[k]);
      let d = a - last;
      d -= 2 * Math.PI * Math.round(d / (2 * Math.PI));
      unwrapped += d;
      last = a;
    }
    // θ at t: back from sample k by the fraction (k − kt), at the local phase rate.
    const prev = k > 0 ? Math.atan2(-im[k - 1], re[k - 1]) : last;
    let d = last - prev;
    d -= 2 * Math.PI * Math.round(d / (2 * Math.PI));
    theta[c] = unwrapped - (k - kt) * d;
  }
  return { theta, t0, period, dt };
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
  const tooFew = (c: number) => new Error(`Phase noise: only ${c} oscillation cycles after the settling time. Simulate for longer (a few thousand cycles give offsets down to about a hundredth of the frequency).`);
  if (crossings.length < 64) throw tooFew(crossings.length);
  const warnings: string[] = [];
  // Jitter is what an oscilloscope reads: the raw crossings against the fitted ideal clock.
  const raw = lineResidual(crossings);
  const rms = (a: ArrayLike<number>, centre = 0) => Math.sqrt(Array.from(a).reduce((s, v) => s + (v - centre) ** 2, 0) / Math.max(1, a.length));
  const periods = Float64Array.from({ length: crossings.length - 1 }, (_, k) => crossings[k + 1] - crossings[k]);
  const c2c = Float64Array.from({ length: periods.length - 1 }, (_, k) => periods[k + 1] - periods[k]);
  const jitter = { periodRms: rms(periods, raw.slope), cycleToCycleRms: rms(c2c), accumulatedRms: rms(raw.residual) };
  // The excess phase, one sample a cycle, in radians; and the period.
  let phi: Float64Array;
  let period: number;
  let extraction: TransientPhaseNoise["extraction"];
  if (opts.filter ?? true) {
    const f0 = 1 / raw.slope;
    const bp = bandpassPhase(time, wave, from, end, f0, level);
    if (bp.theta.length < 64) throw tooFew(bp.theta.length);
    // θ_k = 2π·f·T0·k + φ_k: the fitted slope gives the frequency, the residual the excess phase.
    const fit = lineResidual(bp.theta);
    period = (2 * Math.PI * bp.period) / fit.slope;
    phi = fit.residual;
    extraction = { method: "bandpass", bandHz: [0.5 * f0, 1.5 * f0], flatHz: [0.6 * f0, 1.4 * f0] };
  } else {
    period = raw.slope;
    // A late edge is a phase lag.
    phi = Float64Array.from(raw.residual, (e) => (-2 * Math.PI * e) / period);
    extraction = { method: "crossings" };
    warnings.push("The phase was read from the raw zero crossings: additive noise on the output up to the noise bandwidth folds onto offsets below f0/2 as a flat floor. Leave the band-pass filter on for L(Δf).");
  }
  const fOsc = 1 / period;
  const m = phi.length;
  const { f, psd, segmentLength } = welchPsd(phi, fOsc, opts.segments ?? 8);
  const scale = opts.noiseScale ?? 1;
  if (!(scale > 0)) throw new Error("Phase noise: the noise scale must be above zero.");
  const correctionDb = 20 * Math.log10(scale);
  // The first bins carry the detrending and the window's leakage; above 0.4·f0 the filter's edge (or, raw, aliasing).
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
  // Only offsets the caller asked for: the defaults outside the range are not worth a warning.
  const outside = (opts.offsets ?? []).filter((o) => !at.some((a) => a.offset === o));
  // None of them in range (a short run, a fast oscillator): L at the decades the range holds
  // instead, else at its 1-2-5 steps, else at its middle, so the summary is not empty.
  const decades: number[] = [];
  if (!at.length && bins.f.length) {
    const steps = (mults: number[]) => {
      const out: number[] = [];
      for (let k = Math.floor(Math.log10(range.min)); 10 ** k <= range.max; k++) for (const m of mults) if (m * 10 ** k >= range.min && m * 10 ** k <= range.max) out.push(Number((m * 10 ** k).toPrecision(2)));
      return out;
    };
    const mid = Math.sqrt(range.min * range.max);
    const middle = Number(mid.toPrecision(2)) >= range.min && Number(mid.toPrecision(2)) <= range.max ? Number(mid.toPrecision(2)) : mid;
    const pick = [steps([1]), steps([1, 2, 5]), [middle]].find((xs) => xs.length) ?? [];
    for (const o of pick) {
      const v = dbAt(bins.f, dbcHz, o);
      if (v !== null) {
        at.push({ offset: o, dbcHz: v });
        decades.push(o);
      }
    }
  }
  if (outside.length) {
    const low = outside.filter((o) => o < range.min);
    warnings.push(`No L at ${outside.map((o) => o.toPrecision(3)).join(", ")} Hz: the result spans ${range.min.toPrecision(3)} to ${range.max.toPrecision(3)} Hz${decades.length ? `, so L is given at ${decades.map((o) => o.toPrecision(3)).join(", ")} Hz instead` : ""}.${low.length ? ` For ${Math.min(...low).toPrecision(3)} Hz simulate about ${Math.ceil((range.min / Math.min(...low)) * 10) / 10}× longer after settling.` : ""}`);
  }
  const inj = opts.injection;
  if (inj) {
    if (inj.fmaxHz < 2 * fOsc) warnings.push(`The noise bandwidth (${inj.fmaxHz.toPrecision(3)} Hz) is below twice the oscillation frequency: the noise around f0 and its harmonics, which sets the 1/Δf² phase noise, is left out. Raise the bandwidth or leave it empty.`);
    if (!inj.resistors && !inj.pdkResistors && !inj.inductors && !inj.mos && !inj.bjt && !inj.extraDensity) warnings.push("Nothing in the circuit had noise: the result is the simulator's numerical noise. Draw the resistors and transistors whose noise counts, or give an extra density.");
    if (inj.flickerFmaxHz !== null && inj.flickerFmaxHz < fOsc) warnings.push(`The 1/f sources stop at ${inj.flickerFmaxHz.toPrecision(3)} Hz (their sample count is bounded): enough for the 1/f³ region, not for 1/f noise near f0.`);
  }
  const fom = opts.pdcW !== undefined && opts.pdcW > 0 ? at.map((a) => ({ offset: a.offset, dB: a.dbcHz - 20 * Math.log10(fOsc / a.offset) + 10 * Math.log10(opts.pdcW! / 1e-3) })) : null;
  return { fOsc, amplitude, cycles: m, window: { from, to: end }, jitter, offset: bins.f, dbcHz, range, at, fom, correctionDb, extraction, ...(inj ? { injection: inj } : {}), warnings };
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
export function phaseNoiseFromRun(pn: PhaseNoiseSettings, time: ArrayLike<number>, column: (name: string) => ArrayLike<number> | null, supplies: SupplyProbe[] = [], injection?: PhaseNoiseInjection): TransientPhaseNoise {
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
  return transientPhaseNoise(time, wave, { from, noiseScale: pn.scale ?? 1, offsets: pn.offsets, pdcW: pdcW !== undefined && pdcW > 0 ? pdcW : undefined, filter: pn.filter ?? true, ...(injection ? { injection } : {}) });
}

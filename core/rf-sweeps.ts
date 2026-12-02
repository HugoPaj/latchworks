// RF large-signal figures: input-power sweeps (gain compression, P1dB, Psat, AM-AM, AM-PM,
// PAE and drain efficiency), the steady-state tone of a transient run (so ngspice can measure
// them without harmonic balance), and load-pull (a grid of load reflections and contours of
// a figure over the Smith chart). Pure: runs in the UI, the CLI and tests.

import type { Complex } from "./rf.ts";

// ---------- power sweeps ----------

/** One point of an input-power sweep. */
export interface PowerSweepPoint {
  /** Available input power, dBm. */
  pinDbm: number;
  /** Output power at the fundamental, dBm. */
  poutDbm: number;
  /** Phase of the output fundamental (degrees), relative to the input, for AM-PM. */
  phaseDeg?: number;
  /** DC power drawn from the supplies, watts, for PAE and efficiency. */
  pdcW?: number;
}

export interface PowerSweepAnalysis {
  pinDbm: number[];
  poutDbm: number[];
  /** Pout − Pin, dB. */
  gainDb: number[];
  /** Small-signal gain: the gain at the lowest input power, dB. */
  smallSignalGainDb: number;
  /** AM-AM: gain change from the small-signal gain, dB (negative when compressing). */
  compressionDb: number[];
  /** AM-PM: output phase change from the lowest input power, degrees (unwrapped); null without phases. */
  amPmDeg: number[] | null;
  /** Input power at 1 dB gain compression (interpolated), dBm; null when the sweep never compresses 1 dB. */
  ip1dbDbm: number | null;
  /** Output power at 1 dB compression: IP1dB + small-signal gain − 1, dBm. */
  op1dbDbm: number | null;
  /** Highest output power in the sweep (saturated output power), dBm. */
  psatDbm: number;
  /** Power-added efficiency (Pout − Pin) / PDC, percent; null without DC power. */
  paePct: number[] | null;
  /** Drain (collector) efficiency Pout / PDC, percent; null without DC power. */
  efficiencyPct: number[] | null;
  /** Peak PAE and the input power it is reached at. */
  peakPae: { pct: number; pinDbm: number } | null;
  /** AM-PM at the 1 dB compression point, degrees. */
  amPmAtP1dbDeg: number | null;
}

/** dBm → watts. */
export const dbmToWatts = (dbm: number) => 1e-3 * 10 ** (dbm / 10);
/** Watts → dBm. */
export const wattsToDbm = (w: number) => 10 * Math.log10(Math.max(w, 1e-300) / 1e-3);

const unwrap = (deg: number[]): number[] => {
  const out = deg.slice();
  for (let i = 1; i < out.length; i++) {
    let d = out[i] - out[i - 1];
    while (d > 180) {
      out[i] -= 360;
      d -= 360;
    }
    while (d < -180) {
      out[i] += 360;
      d += 360;
    }
  }
  return out;
};

/**
 * Gain compression, P1dB, Psat, AM-AM / AM-PM and efficiency of an input-power sweep. Points
 * are sorted by input power; the small-signal gain is the gain at the lowest one, so the sweep
 * should start at least 10 dB below compression.
 */
export function analyzePowerSweep(points: PowerSweepPoint[]): PowerSweepAnalysis {
  const pts = points.filter((p) => Number.isFinite(p.pinDbm) && Number.isFinite(p.poutDbm)).sort((a, b) => a.pinDbm - b.pinDbm);
  if (pts.length < 2) throw new Error("A power sweep needs at least two input powers with an output power each. Sweep the port's power (dBm) over a wider range.");
  const pinDbm = pts.map((p) => p.pinDbm);
  const poutDbm = pts.map((p) => p.poutDbm);
  const gainDb = pts.map((p) => p.poutDbm - p.pinDbm);
  const g0 = gainDb[0];
  const compressionDb = gainDb.map((g) => g - g0);
  let ip1dbDbm: number | null = null;
  for (let i = 1; i < pts.length; i++) {
    const a = compressionDb[i - 1] + 1;
    const b = compressionDb[i] + 1;
    if (a > 0 && b <= 0) {
      const t = a / (a - b);
      ip1dbDbm = pinDbm[i - 1] + t * (pinDbm[i] - pinDbm[i - 1]);
      break;
    }
  }
  const op1dbDbm = ip1dbDbm === null ? null : ip1dbDbm + g0 - 1;
  const psatDbm = Math.max(...poutDbm);
  const havePhase = pts.every((p) => p.phaseDeg !== undefined && Number.isFinite(p.phaseDeg));
  const amPmDeg = havePhase ? (() => {
    const u = unwrap(pts.map((p) => p.phaseDeg!));
    return u.map((v) => v - u[0]);
  })() : null;
  const haveDc = pts.every((p) => p.pdcW !== undefined && p.pdcW > 0);
  const paePct = haveDc ? pts.map((p) => (100 * (dbmToWatts(p.poutDbm) - dbmToWatts(p.pinDbm))) / p.pdcW!) : null;
  const efficiencyPct = haveDc ? pts.map((p) => (100 * dbmToWatts(p.poutDbm)) / p.pdcW!) : null;
  let peakPae: PowerSweepAnalysis["peakPae"] = null;
  if (paePct) {
    let k = 0;
    for (let i = 1; i < paePct.length; i++) if (paePct[i] > paePct[k]) k = i;
    peakPae = { pct: paePct[k], pinDbm: pinDbm[k] };
  }
  const amPmAtP1dbDeg = amPmDeg && ip1dbDbm !== null ? interp(pinDbm, amPmDeg, ip1dbDbm) : null;
  return { pinDbm, poutDbm, gainDb, smallSignalGainDb: g0, compressionDb, amPmDeg, ip1dbDbm, op1dbDbm, psatDbm, paePct, efficiencyPct, peakPae, amPmAtP1dbDeg };
}

function interp(x: number[], y: number[], at: number): number {
  if (at <= x[0]) return y[0];
  for (let i = 1; i < x.length; i++) {
    if (at <= x[i]) {
      const t = (at - x[i - 1]) / (x[i] - x[i - 1] || 1);
      return y[i - 1] + t * (y[i] - y[i - 1]);
    }
  }
  return y[y.length - 1];
}

// ---------- the tone of a transient run ----------

export interface ToneOptions {
  /** Whole periods to analyse, counted back from the end of the run (default: every whole period in the last half). */
  periods?: number;
  /** Analyse only up to this time (default: the end of the run). */
  to?: number;
  /** Analyse only from this time on (default: as `periods` says). */
  from?: number;
  /** Harmonic of `freq` to extract (1 = the fundamental). */
  harmonic?: number;
}

export interface ExtractedTone {
  /** Peak amplitude of the tone. */
  amplitude: number;
  /** Phase in degrees: the tone is amplitude · cos(2π f t + phase). */
  phaseDeg: number;
  /** The one-sided peak phasor (amplitude · e^{j·phase}). */
  re: number;
  im: number;
  /** Mean value over the window. */
  dc: number;
  /** Whole periods in the window, and its bounds. */
  periods: number;
  from: number;
  to: number;
}

/** Value of a sampled waveform at time t (linear between samples); `k` is a search hint. */
function sampleAt(time: ArrayLike<number>, wave: ArrayLike<number>, t: number): number {
  let lo = 0;
  let hi = time.length - 1;
  if (t <= time[0]) return wave[0];
  if (t >= time[hi]) return wave[hi];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (time[mid] <= t) lo = mid;
    else hi = mid;
  }
  const dt = time[hi] - time[lo];
  return dt > 0 ? wave[lo] + ((t - time[lo]) / dt) * (wave[hi] - wave[lo]) : wave[lo];
}

/**
 * The steady-state phasor of one tone of a transient waveform: a window of a whole number of
 * periods at the end of the run (where start-up has settled), resampled uniformly at 64 points
 * per period, and a single-bin DFT. Exact for a periodic signal, whatever the simulator's
 * time steps were, so an ngspice transient gives the same Pout and AM-PM as harmonic balance.
 */
export function extractToneFromTransient(time: ArrayLike<number>, wave: ArrayLike<number>, freq: number, opts: ToneOptions = {}): ExtractedTone {
  if (!(freq > 0)) throw new Error("The tone frequency must be above zero. Enter the frequency of the RF port's tone.");
  const n = Math.min(time.length, wave.length);
  if (n < 4) throw new Error("The transient run has too few points for a tone. Simulate longer.");
  const harmonic = Math.max(1, Math.round(opts.harmonic ?? 1));
  const period = 1 / freq;
  const end = Math.min(opts.to ?? time[n - 1], time[n - 1]);
  const start0 = opts.from ?? (opts.periods ? end - opts.periods * period : time[0] + (end - time[0]) / 2);
  const periods = Math.floor((end - Math.max(start0, time[0])) / period + 1e-9);
  if (periods < 1) throw new Error(`The transient run is shorter than one period of ${freq} Hz. Simulate for at least a few periods.`);
  const from = end - periods * period;
  const per = 64 * harmonic;
  const count = periods * per;
  const dt = (periods * period) / count;
  const w = 2 * Math.PI * freq * harmonic;
  let a = 0;
  let b = 0;
  let dc = 0;
  for (let i = 0; i < count; i++) {
    const t = from + i * dt;
    const x = sampleAt(time, wave, t);
    a += x * Math.cos(w * t);
    b += x * Math.sin(w * t);
    dc += x;
  }
  a *= 2 / count;
  b *= 2 / count;
  dc /= count;
  // x ≈ a·cos(ωt) + b·sin(ωt) = A·cos(ωt + φ) with A·cos φ = a and −A·sin φ = b.
  const amplitude = Math.hypot(a, b);
  const phase = Math.atan2(-b, a);
  return { amplitude, phaseDeg: (phase * 180) / Math.PI, re: a, im: -b, dc, periods, from, to: end };
}

/** Average power of a periodic waveform pair over a window (∫ v·i dt / T), watts; negative when delivering. */
export function averagePower(time: ArrayLike<number>, v: ArrayLike<number>, i: ArrayLike<number>, from: number, to: number): number {
  let e = 0;
  for (let k = 1; k < time.length; k++) {
    const t0 = Math.max(time[k - 1], from);
    const t1 = Math.min(time[k], to);
    if (t1 <= t0) continue;
    const p0 = v[k - 1] * i[k - 1];
    const p1 = v[k] * i[k];
    e += ((p0 + p1) / 2) * (t1 - t0);
  }
  return e / Math.max(to - from, 1e-300);
}

// ---------- load-pull ----------

export interface LoadPullPoint {
  gamma: Complex;
  /** The load impedance for this reflection, ohms. */
  z: Complex;
}

/**
 * A load-pull grid: the centre of the Smith chart, then rings of equal spacing out to
 * |Γ| = rMax, each with about the same arc between points (6 on the first ring).
 */
export function loadPullGrid(rMax = 0.8, rings = 5, z0 = 50, center: Complex = { re: 0, im: 0 }): LoadPullPoint[] {
  if (!(rMax > 0 && rMax < 1)) throw new Error("Load-pull: the largest |Γ| must be between 0 and 1 (0.8 is usual).");
  const n = Math.max(1, Math.round(rings));
  const out: LoadPullPoint[] = [];
  const push = (re: number, im: number) => {
    if (Math.hypot(re, im) >= 0.999) return;
    const d = (1 - re) ** 2 + im * im;
    out.push({ gamma: { re, im }, z: { re: (z0 * (1 - re * re - im * im)) / d, im: (z0 * 2 * im) / d } });
  };
  push(center.re, center.im);
  for (let k = 1; k <= n; k++) {
    const r = (rMax * k) / n;
    const m = 6 * k;
    for (let j = 0; j < m; j++) {
      const a = (2 * Math.PI * j) / m;
      push(center.re + r * Math.cos(a), center.im + r * Math.sin(a));
    }
  }
  return out;
}

export interface LoadPullSample {
  gamma: Complex;
  value: number;
}

export interface LoadPullContour {
  level: number;
  /** Polylines of Γ points (closed ones repeat their first point at the end). */
  lines: Complex[][];
}

export interface LoadPullContours {
  contours: LoadPullContour[];
  /** The best sample: the highest value (Pout, PAE, gain) or, with `minimize`, the lowest (NF). */
  optimum: LoadPullSample | null;
}

/**
 * Contours of constant value over the Smith chart from load-pull samples: the samples are
 * interpolated onto a square grid over the unit disk (inverse-distance weighting of the nearest
 * samples, only within the region the samples cover) and traced with marching squares.
 */
export function loadPullContours(samples: LoadPullSample[], levels: number[], opts: { resolution?: number; minimize?: boolean } = {}): LoadPullContours {
  const good = samples.filter((s) => Number.isFinite(s.value) && Number.isFinite(s.gamma.re) && Number.isFinite(s.gamma.im));
  let optimum: LoadPullSample | null = null;
  for (const s of good) if (!optimum || (opts.minimize ? s.value < optimum.value : s.value > optimum.value)) optimum = s;
  if (good.length < 3) return { contours: levels.map((level) => ({ level, lines: [] })), optimum };
  const N = Math.max(11, Math.min(201, Math.round(opts.resolution ?? 61)));
  const reach = Math.max(...good.map((s) => Math.hypot(s.gamma.re, s.gamma.im)));
  // Typical sample spacing: the mean nearest-neighbour distance.
  let spacing = 0;
  for (const a of good) {
    let best = Infinity;
    for (const b of good) if (a !== b) best = Math.min(best, Math.hypot(a.gamma.re - b.gamma.re, a.gamma.im - b.gamma.im));
    spacing += best;
  }
  spacing /= good.length;
  const coord = (i: number) => -1 + (2 * i) / (N - 1);
  const grid: Float64Array = new Float64Array(N * N).fill(NaN);
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const x = coord(i);
      const y = coord(j);
      const r = Math.hypot(x, y);
      if (r > Math.min(0.999, reach + spacing * 0.5)) continue;
      // Inverse-distance weighting over the nearest samples.
      const near = good.map((s) => ({ d: Math.hypot(s.gamma.re - x, s.gamma.im - y), v: s.value })).sort((a, b) => a.d - b.d).slice(0, 6);
      if (near[0].d > spacing * 1.5) continue;
      if (near[0].d < 1e-12) {
        grid[j * N + i] = near[0].v;
        continue;
      }
      let sw = 0;
      let sv = 0;
      for (const p of near) {
        const wgt = 1 / (p.d * p.d);
        sw += wgt;
        sv += wgt * p.v;
      }
      grid[j * N + i] = sv / sw;
    }
  }
  const contours = levels.map((level) => ({ level, lines: marchingSquares(grid, N, coord, level) }));
  return { contours, optimum };
}

/** Marching squares on an N×N grid (NaN cells are outside); segments are joined into polylines. */
function marchingSquares(grid: Float64Array, N: number, coord: (i: number) => number, level: number): Complex[][] {
  const at = (i: number, j: number) => grid[j * N + i];
  // Edge points keyed by edge id, so neighbouring cells share them exactly.
  const point = new Map<string, Complex>();
  const edgePoint = (key: string, i0: number, j0: number, i1: number, j1: number): string => {
    if (!point.has(key)) {
      const a = at(i0, j0);
      const b = at(i1, j1);
      const t = (level - a) / (b - a);
      point.set(key, { re: coord(i0) + t * (coord(i1) - coord(i0)), im: coord(j0) + t * (coord(j1) - coord(j0)) });
    }
    return key;
  };
  const segs: [string, string][] = [];
  for (let j = 0; j < N - 1; j++) {
    for (let i = 0; i < N - 1; i++) {
      const v0 = at(i, j), v1 = at(i + 1, j), v2 = at(i + 1, j + 1), v3 = at(i, j + 1);
      if ([v0, v1, v2, v3].some((v) => Number.isNaN(v))) continue;
      const c = (v0 >= level ? 1 : 0) | (v1 >= level ? 2 : 0) | (v2 >= level ? 4 : 0) | (v3 >= level ? 8 : 0);
      if (c === 0 || c === 15) continue;
      const bottom = () => edgePoint(`h${i},${j}`, i, j, i + 1, j);
      const right = () => edgePoint(`v${i + 1},${j}`, i + 1, j, i + 1, j + 1);
      const top = () => edgePoint(`h${i},${j + 1}`, i, j + 1, i + 1, j + 1);
      const left = () => edgePoint(`v${i},${j}`, i, j, i, j + 1);
      const center = (v0 + v1 + v2 + v3) / 4;
      switch (c) {
        case 1: case 14: segs.push([left(), bottom()]); break;
        case 2: case 13: segs.push([bottom(), right()]); break;
        case 3: case 12: segs.push([left(), right()]); break;
        case 4: case 11: segs.push([right(), top()]); break;
        case 6: case 9: segs.push([bottom(), top()]); break;
        case 7: case 8: segs.push([left(), top()]); break;
        case 5:
          if (center >= level) segs.push([left(), top()], [bottom(), right()]);
          else segs.push([left(), bottom()], [right(), top()]);
          break;
        case 10:
          if (center >= level) segs.push([left(), bottom()], [right(), top()]);
          else segs.push([left(), top()], [bottom(), right()]);
          break;
      }
    }
  }
  // Join segments that share an end into polylines.
  const ends = new Map<string, number[]>();
  segs.forEach(([a, b], k) => {
    for (const e of [a, b]) {
      const l = ends.get(e) ?? [];
      l.push(k);
      ends.set(e, l);
    }
  });
  const used = new Uint8Array(segs.length);
  const lines: Complex[][] = [];
  const extend = (chain: string[], fromEnd: string) => {
    let cur = fromEnd;
    for (;;) {
      const next = (ends.get(cur) ?? []).find((k) => !used[k]);
      if (next === undefined) return;
      used[next] = 1;
      const [a, b] = segs[next];
      cur = a === cur ? b : a;
      chain.push(cur);
    }
  };
  for (let k = 0; k < segs.length; k++) {
    if (used[k]) continue;
    used[k] = 1;
    const chain = [segs[k][0], segs[k][1]];
    extend(chain, chain[chain.length - 1]);
    const back: string[] = [chain[0]];
    extend(back, chain[0]);
    const full = [...back.slice(1).reverse(), ...chain];
    lines.push(full.map((key) => point.get(key)!));
  }
  return lines;
}

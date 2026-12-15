// Waveform measurements shared by tests and the waveform viewer.

type Num = ArrayLike<number>;

export interface Crossing {
  time: number;
  direction: "rise" | "fall";
}

/** Linearly interpolated times where v crosses `level`. */
export function crossings(time: Num, v: Num, level: number): Crossing[] {
  const out: Crossing[] = [];
  for (let i = 1; i < v.length; i++) {
    const a = v[i - 1] - level;
    const b = v[i] - level;
    if ((a < 0 && b >= 0) || (a >= 0 && b < 0)) {
      const t = time[i - 1] + ((time[i] - time[i - 1]) * a) / (a - b);
      out.push({ time: t, direction: b > a ? "rise" : "fall" });
    }
  }
  return out;
}

export function valueAt(time: Num, v: Num, t: number): number {
  let lo = 0;
  let hi = time.length - 1;
  if (t <= time[lo]) return v[lo];
  if (t >= time[hi]) return v[hi];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (time[mid] <= t) lo = mid;
    else hi = mid;
  }
  return v[lo] + ((v[hi] - v[lo]) * (t - time[lo])) / (time[hi] - time[lo]);
}

/**
 * Whether a signal from `min` to `max` moves at all: more than a millionth of its level (and
 * 1e-12 near zero). A simulator holds a flat node only to its tolerances (reltol 1e-3), so a
 * swing under that is the solver's noise, whose crossings are no edges.
 */
export function swings(min: number, max: number): boolean {
  return max - min > Math.max(1e-12, 1e-6 * Math.max(Math.abs(max), Math.abs(min)));
}

export function range(time: Num, v: Num, from = -Infinity, to = Infinity): { min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < v.length; i++) {
    if (time[i] < from || time[i] > to) continue;
    if (v[i] < min) min = v[i];
    if (v[i] > max) max = v[i];
  }
  return { min, max };
}

/** Intervals during which v is below `level`. */
export function lowIntervals(time: Num, v: Num, level: number): [number, number][] {
  const out: [number, number][] = [];
  let start: number | null = v[0] < level ? time[0] : null;
  for (const c of crossings(time, v, level)) {
    if (c.direction === "fall") start = c.time;
    else if (start !== null) {
      out.push([start, c.time]);
      start = null;
    }
  }
  if (start !== null) out.push([start, time[time.length - 1]]);
  return out;
}

export interface Stats {
  min: number;
  max: number;
  /** Time-weighted average over the window. */
  mean: number;
  rms: number;
  /** From 50 % rising crossings; null when there are fewer than two. */
  period: number | null;
  /** Fraction of a period spent above 50 %. */
  duty: number | null;
  /** 10 % to 90 % of the first complete rising edge. */
  rise: number | null;
  /** 90 % to 10 % of the first complete falling edge. */
  fall: number | null;
}

/**
 * Measurements over [from, to]. The waveform is taken as piecewise linear between the
 * simulator's time points, which makes the integrals exact for the data as drawn; the
 * window ends are interpolated, so they need not fall on a time point.
 */
export function stats(time: Num, v: Num, from = -Infinity, to = Infinity): Stats | null {
  const n = time.length;
  if (n < 2) return null;
  from = Math.max(from, time[0]);
  to = Math.min(to, time[n - 1]);
  if (!(to > from)) return null;
  const t: number[] = [from];
  const y: number[] = [valueAt(time, v, from)];
  for (let i = 0; i < n; i++) {
    if (time[i] <= from) continue;
    if (time[i] >= to) break;
    t.push(time[i]);
    y.push(v[i]);
  }
  t.push(to);
  y.push(valueAt(time, v, to));

  let min = Infinity;
  let max = -Infinity;
  let area = 0;
  let sq = 0;
  for (let i = 0; i < t.length; i++) {
    if (y[i] < min) min = y[i];
    if (y[i] > max) max = y[i];
    if (i === 0) continue;
    const dt = t[i] - t[i - 1];
    const a = y[i - 1];
    const b = y[i];
    area += (dt * (a + b)) / 2;
    sq += (dt * (a * a + a * b + b * b)) / 3;
  }
  const span = to - from;
  const out: Stats = { min, max, mean: area / span, rms: Math.sqrt(sq / span), period: null, duty: null, rise: null, fall: null };
  const swing = max - min;
  if (!swings(min, max)) return out;

  const mid = crossings(t, y, min + swing * 0.5);
  const rises = mid.filter((c) => c.direction === "rise");
  if (rises.length >= 2) {
    const first = rises[0].time;
    const last = rises[rises.length - 1].time;
    out.period = (last - first) / (rises.length - 1);
    let high = 0;
    let up: number | null = null;
    for (const c of mid) {
      if (c.time < first || c.time > last) continue;
      if (c.direction === "rise") up = c.time;
      else if (up !== null) {
        high += c.time - up;
        up = null;
      }
    }
    out.duty = high / (last - first);
  }

  const lo = crossings(t, y, min + swing * 0.1);
  const hi = crossings(t, y, min + swing * 0.9);
  out.rise = edge(lo, hi, "rise");
  out.fall = edge(hi, lo, "fall");
  return out;
}

/** Time from the last `start` crossing before the first `end` crossing, both in `direction`. */
function edge(start: Crossing[], end: Crossing[], direction: "rise" | "fall"): number | null {
  const s = start.filter((c) => c.direction === direction);
  for (const e of end) {
    if (e.direction !== direction) continue;
    let begin: number | null = null;
    for (const c of s) if (c.time <= e.time) begin = c.time;
    if (begin !== null) return e.time - begin;
  }
  return null;
}

export interface Delay {
  /** Time from the 50 % crossing of the first signal to the next 50 % crossing of the second. */
  time: number;
  from: "rise" | "fall";
  to: "rise" | "fall";
}

/** Propagation delays from a to b in [from, to]: one for the first rising edge of a, one for the first falling edge. */
export function delays(time: Num, a: Num, b: Num, from = -Infinity, to = Infinity): Delay[] {
  const ra = range(time, a, from, to);
  const rb = range(time, b, from, to);
  if (!swings(ra.min, ra.max) || !swings(rb.min, rb.max)) return [];
  const inside = (c: Crossing) => c.time >= from && c.time <= to;
  const ca = crossings(time, a, (ra.min + ra.max) / 2).filter(inside);
  const cb = crossings(time, b, (rb.min + rb.max) / 2).filter(inside);
  const out: Delay[] = [];
  for (const dir of ["rise", "fall"] as const) {
    const start = ca.find((c) => c.direction === dir);
    if (!start) continue;
    const next = ca.find((c) => c.time > start.time);
    const end = cb.find((c) => c.time >= start.time && (!next || c.time < next.time));
    if (end) out.push({ time: end.time - start.time, from: dir, to: end.direction });
  }
  return out;
}

// ---------- frequency response (AC analysis) ----------

/** Magnitude in dB and phase in degrees of a complex response. The phase is unwrapped: it
 * continues past ±180° instead of jumping, so phase lag can be read directly. */
export function bode(re: Num, im: Num): { db: number[]; phase: number[] } {
  const db: number[] = [];
  const phase: number[] = [];
  let previous = 0;
  for (let i = 0; i < re.length; i++) {
    const mag = Math.hypot(re[i], im[i]);
    db.push(20 * Math.log10(Math.max(mag, 1e-300)));
    let p = mag === 0 ? previous : (Math.atan2(im[i], re[i]) * 180) / Math.PI;
    if (i > 0) p -= 360 * Math.round((p - previous) / 360);
    phase.push(p);
    previous = p;
  }
  return { db, phase };
}

/** Value of y at frequency f, interpolating linearly against log(frequency). */
export function valueAtLog(freq: Num, y: Num, f: number): number {
  const n = freq.length;
  if (f <= freq[0]) return y[0];
  if (f >= freq[n - 1]) return y[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (freq[mid] <= f) lo = mid;
    else hi = mid;
  }
  return y[lo] + ((y[hi] - y[lo]) * Math.log(f / freq[lo])) / Math.log(freq[hi] / freq[lo]);
}

/** First frequency at which y passes `level` in the given direction; log-frequency interpolation. */
function firstCrossing(freq: Num, y: Num, level: number, direction: "down" | "up"): number | null {
  for (let i = 1; i < freq.length; i++) {
    const a = y[i - 1] - level;
    const b = y[i] - level;
    const hit = direction === "down" ? a > 0 && b <= 0 : a < 0 && b >= 0;
    if (hit) return freq[i - 1] * (freq[i] / freq[i - 1]) ** (a / (a - b));
  }
  return null;
}

/** Half power: 10·log10(2) dB below the low-frequency gain. */
export const HALF_POWER_DB = 10 * Math.log10(2);

export interface AcMeasures {
  /** Gain at the lowest simulated frequency, dB. */
  lowGain: number;
  /** Frequency where the gain has fallen 3.01 dB (half power) below `lowGain`. */
  bandwidth: number | null;
  /** Frequency where the gain falls through 0 dB. */
  unityFreq: number | null;
  /** 180° minus the phase lag accumulated since low frequency, at `unityFreq`. */
  phaseMargin: number | null;
  /** Frequency where the accumulated phase lag reaches 180°. */
  phaseCrossFreq: number | null;
  /** How far the gain is below 0 dB at `phaseCrossFreq`. */
  gainMargin: number | null;
  /**
   * A loop gain (`stbMeasures`) that is positive feedback at the lowest frequency (its phase within
   * 30° of 180°): with gain above 0 dB the margins then read 0° and 0 dB at most, whether the circuit
   * latches or a second loop closes inside it; below 0 dB the circuit has latched at a rail.
   */
  positiveAtDc?: boolean;
}

/**
 * Stability and bandwidth figures from a gain (dB) and unwrapped phase (degrees) curve.
 * Phase lag is counted from the low-frequency phase rounded to a multiple of 180°, so an
 * inverting and a non-inverting response give the same margins.
 */
export function acMeasures(freq: Num, db: Num, phase: Num): AcMeasures | null {
  if (freq.length < 2) return null;
  const lowGain = db[0];
  const reference = Math.round(phase[0] / 180) * 180;
  const lag = Array.from(phase, (p) => reference - p);
  const unityFreq = lowGain > 0 ? firstCrossing(freq, db, 0, "down") : null;
  const phaseCrossFreq = firstCrossing(freq, lag, 180, "up");
  return {
    lowGain,
    bandwidth: firstCrossing(freq, db, lowGain - HALF_POWER_DB, "down"),
    unityFreq,
    phaseMargin: unityFreq === null ? null : 180 - valueAtLog(freq, lag, unityFreq),
    phaseCrossFreq,
    gainMargin: phaseCrossFreq === null ? null : -valueAtLog(freq, db, phaseCrossFreq),
  };
}

/**
 * Stability margins from a sign-normalized Tian loop gain T(jω) (0° = negative feedback,
 * ±180° = positive feedback). Uses 0° as the phase reference so DC positive feedback
 * reports negative/unstable margins and AC-coupled loops starting near +90° do not produce
 * a spurious 180° crossing at midband.
 */
export function stbMeasures(freq: Num, db: Num, phase: Num): AcMeasures | null {
  if (freq.length < 2) return null;
  const lowGain = db[0];
  // Wrap positive-feedback DC phase (+180° branch of atan2) to -180° so lag is >= 180°.
  // Match the 150° threshold used for dcPositiveFeedback so stable AC-coupled loops
  // starting between +90° and +150° with positive gain are not shifted by -360°.
  const dcPositiveFeedback = lowGain > 0 && Math.abs(phase[0]) > 150;
  // Below 0 dB the polarity says it when the gain never rises past 0 dB (an AC-coupled loop starts
  // below 0 dB near 180° and rises into a healthy midband): a loop wired to the wrong input sits
  // latched at a rail, where little gain is left, so it reads tens of dB down with its phase at 180°.
  // It has no margins to read, on either side of the branch cut.
  const latched = !dcPositiveFeedback && Math.abs(phase[0]) > 150 && Array.prototype.every.call(db, (v: number) => v <= 0);
  if (latched) return { lowGain, bandwidth: firstCrossing(freq, db, lowGain - HALF_POWER_DB, "down"), unityFreq: null, phaseMargin: null, phaseCrossFreq: null, gainMargin: null, positiveAtDc: true };
  const shift = dcPositiveFeedback && phase[0] > 0 ? -360 : 0;
  const lag = Array.from(phase, (p) => -(p + shift));
  const unityFreq = firstCrossing(freq, db, 0, "down");
  const rawCross = firstCrossing(freq, lag, 180, "up");
  const phaseCrossFreq = rawCross ?? (lag[0] >= 180 || dcPositiveFeedback ? freq[0] : null);
  let phaseMargin = unityFreq === null ? null : 180 - valueAtLog(freq, lag, unityFreq);
  if (dcPositiveFeedback && phaseMargin !== null && phaseMargin > 0) {
    // Unstable at DC: ensure phase margin is never reported as positive.
    phaseMargin = 0;
  }
  return {
    lowGain,
    bandwidth: firstCrossing(freq, db, lowGain - HALF_POWER_DB, "down"),
    unityFreq,
    phaseMargin,
    phaseCrossFreq,
    gainMargin: phaseCrossFreq === null ? null : -valueAtLog(freq, db, phaseCrossFreq),
    ...(dcPositiveFeedback ? { positiveAtDc: true } : {}),
  };
}

// ---------- noise ----------

/**
 * RMS noise between two frequencies from a spectral density in V/√Hz (or A/√Hz). The
 * power density is taken as a power law between neighbouring points, which is exact for
 * white and 1/f noise however coarsely the frequencies are spaced.
 */
export function integrateNoise(freq: Num, density: Num, from = -Infinity, to = Infinity): number {
  const n = freq.length;
  if (n < 2) return 0;
  from = Math.max(from, freq[0]);
  to = Math.min(to, freq[n - 1]);
  if (!(to > from)) return 0;
  let power = 0;
  for (let i = 1; i < n; i++) {
    const f1 = freq[i - 1];
    const f2 = freq[i];
    if (f2 <= from || f1 >= to || !(f2 > f1)) continue;
    const s1 = density[i - 1] ** 2;
    const s2 = density[i] ** 2;
    const a = Math.max(f1, from);
    const b = Math.min(f2, to);
    if (s1 > 0 && s2 > 0 && f1 > 0) {
      // S(f) = s1·(f/f1)^k
      const k = Math.log(s2 / s1) / Math.log(f2 / f1);
      power += Math.abs(k + 1) < 1e-9 ? s1 * f1 * Math.log(b / a) : ((s1 * f1) / (k + 1)) * ((b / f1) ** (k + 1) - (a / f1) ** (k + 1));
    } else {
      const at = (f: number) => s1 + ((s2 - s1) * (f - f1)) / (f2 - f1);
      power += ((at(a) + at(b)) / 2) * (b - a);
    }
  }
  return Math.sqrt(power);
}

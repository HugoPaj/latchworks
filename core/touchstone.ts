// Touchstone (.s1p / .s2p / .snp) network-parameter files: reading (v1.1 and v2.0), writing,
// conversion to and from the simulator's S-parameter results (with Smith impedance, VSWR,
// return loss, Rollett K and mu from core/rf.ts), and synthesis of an ngspice subcircuit
// that reproduces the measured S-matrix in AC, transient and operating-point runs.
// Pure: runs in the UI and in Node.

import { gammaToZ, returnLossDb, twoPortMetrics, vswr, type Complex, type TwoPortMetrics } from "./rf.ts";

export type FreqUnit = "HZ" | "KHZ" | "MHZ" | "GHZ";
export type TouchstoneFormat = "RI" | "MA" | "DB";
export type NetworkParameter = "S" | "Y" | "Z" | "H" | "G";

export interface TouchstoneNoisePoint {
  /** Hz */
  freq: number;
  /** Minimum noise figure in dB. */
  nfminDb: number;
  /** Optimum source reflection coefficient. */
  gammaOpt: Complex;
  /** Effective noise resistance normalized to the reference impedance. */
  rn: number;
}

export interface TouchstoneData {
  version: "1.1" | "2.0";
  ports: number;
  parameter: NetworkParameter;
  /** Reference impedance in ohm (the first port's when they differ). */
  z0: number;
  /** Per-port reference impedances (Touchstone 2.0 [Reference]); all equal to `z0` otherwise. */
  z0s?: number[];
  /** Frequencies in Hz. */
  freq: number[];
  /** matrix[f][i][j] = P_(i+1)(j+1) at freq[f]. */
  matrix: Complex[][][];
  noise?: TouchstoneNoisePoint[];
  /** Comment lines (without the leading "!"). */
  comments: string[];
  /** The unit and format the file was written in (kept for re-export). */
  freqUnit?: FreqUnit;
  format?: TouchstoneFormat;
}

const UNIT_SCALE: Record<FreqUnit, number> = { HZ: 1, KHZ: 1e3, MHZ: 1e6, GHZ: 1e9 };

export class TouchstoneError extends Error {}

// ---------- parsing ----------

function toComplex(a: number, b: number, format: TouchstoneFormat): Complex {
  if (format === "RI") return { re: a, im: b };
  const mag = format === "DB" ? Math.pow(10, a / 20) : a;
  const ang = (b * Math.PI) / 180;
  return { re: mag * Math.cos(ang), im: mag * Math.sin(ang) };
}

function fromComplex(c: Complex, format: TouchstoneFormat): [number, number] {
  if (format === "RI") return [c.re, c.im];
  const mag = Math.hypot(c.re, c.im);
  const ang = (Math.atan2(c.im, c.re) * 180) / Math.PI;
  return [format === "DB" ? 20 * Math.log10(Math.max(mag, 1e-300)) : mag, ang];
}

/** Port count from a file name such as "amp.s2p" or "x.S4P". */
export function portsFromFileName(name: string): number | null {
  const m = /\.s(\d+)p$/i.exec(name.trim());
  return m ? Number(m[1]) : null;
}

/**
 * Reads a Touchstone file. `portsHint` is needed for v1.1 files other than 2-port ones whose
 * port count cannot be inferred from the data (pass it from the file extension); it is
 * otherwise guessed from the number of values per frequency.
 */
export function parseTouchstone(text: string, portsHint?: number): TouchstoneData {
  const comments: string[] = [];
  let freqUnit: FreqUnit = "GHZ";
  let parameter: NetworkParameter = "S";
  let format: TouchstoneFormat = "MA";
  let z0 = 50;
  let version: "1.1" | "2.0" = "1.1";
  let ports = portsHint ?? 0;
  let z0s: number[] | undefined;
  let nFreq: number | undefined;
  let order: "12_21" | "21_12" | undefined;
  let matrixFormat: "FULL" | "LOWER" | "UPPER" = "FULL";
  let sawOption = false;
  let section: "header" | "network" | "noise" | "end" = "header";
  let pendingReference = false;

  const networkLines: number[][] = [];
  const noiseLines: number[][] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const bang = rawLine.indexOf("!");
    if (bang >= 0) {
      const c = rawLine.slice(bang + 1).trim();
      if (c || rawLine.trim() === "!") comments.push(c);
    }
    const line = (bang >= 0 ? rawLine.slice(0, bang) : rawLine).trim();
    if (!line) continue;
    if (section === "end") continue;

    if (line.startsWith("[")) {
      const m = /^\[([^\]]+)\]\s*(.*)$/.exec(line);
      if (!m) throw new TouchstoneError(`Bad keyword line: ${line}`);
      const key = m[1].trim().toLowerCase();
      const val = m[2].trim();
      pendingReference = false;
      switch (key) {
        case "version":
          version = val.startsWith("2") ? "2.0" : "1.1";
          break;
        case "number of ports":
          ports = Number(val);
          break;
        case "two-port data order":
        case "two-port order":
          order = val.replace(/\s/g, "") === "21_12" ? "21_12" : "12_21";
          break;
        case "number of frequencies":
          nFreq = Number(val);
          break;
        case "number of noise frequencies":
          break;
        case "reference": {
          const nums = val.split(/\s+/).filter(Boolean).map(Number);
          z0s = nums;
          pendingReference = !ports || nums.length < ports;
          break;
        }
        case "matrix format":
          matrixFormat = (val.toUpperCase() as typeof matrixFormat) || "FULL";
          break;
        case "network data":
          section = "network";
          break;
        case "noise data":
          section = "noise";
          break;
        case "end":
          section = "end";
          break;
        default:
          // Mixed-mode order, begin/end information and other v2 keywords: not needed here.
          break;
      }
      continue;
    }

    if (line.startsWith("#")) {
      sawOption = true;
      const toks = line.slice(1).trim().toUpperCase().split(/\s+/).filter(Boolean);
      for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (t in UNIT_SCALE) freqUnit = t as FreqUnit;
        else if (t === "S" || t === "Y" || t === "Z" || t === "H" || t === "G") parameter = t;
        else if (t === "RI" || t === "MA" || t === "DB") format = t;
        else if (t === "R" && i + 1 < toks.length) z0 = Number(toks[++i]);
      }
      if (section === "header" && version === "1.1") section = "network";
      continue;
    }

    const nums = line.split(/[\s,]+/).filter(Boolean).map(Number);
    if (nums.some((n) => !Number.isFinite(n))) throw new TouchstoneError(`Not a number in data line: ${line}`);
    if (pendingReference && z0s) {
      z0s.push(...nums);
      if (z0s.length >= ports) pendingReference = false;
      continue;
    }
    if (section === "noise") noiseLines.push(nums);
    else networkLines.push(nums);
  }
  if (!sawOption && version === "1.1" && !networkLines.length) throw new TouchstoneError("Not a Touchstone file: no option line (# ...) and no data");

  // v1.1 2-port files may append noise parameters: 5 values per line, frequency restarting.
  if (version === "1.1") {
    let last = -Infinity;
    let split = -1;
    for (let i = 0; i < networkLines.length; i++) {
      const l = networkLines[i];
      if (l.length === 5 && l[0] <= last && (ports === 2 || !ports)) {
        split = i;
        break;
      }
      if (l.length === 9) last = l[0];
    }
    if (split >= 0) noiseLines.push(...networkLines.splice(split));
  }

  const tokens = networkLines.flat();
  if (!ports) {
    // Guess: the first line holds 1 + 2 n^2 values for n <= 2; otherwise rows of at most 4 pairs.
    const first = networkLines[0]?.length ?? 0;
    if (first === 3) ports = 1;
    else if (first === 9) ports = 2;
    else {
      for (let n = 3; n <= 32; n++) {
        const per = 1 + 2 * n * n;
        if (tokens.length % per === 0) {
          ports = n;
          break;
        }
      }
    }
    if (!ports) throw new TouchstoneError("Cannot tell the number of ports: give it from the file extension (.sNp)");
  }
  const n = ports;
  const stored = matrixFormat === "FULL" ? n * n : (n * (n + 1)) / 2;
  const per = 1 + 2 * stored;
  if (tokens.length % per !== 0) throw new TouchstoneError(`Data does not divide into ${n}-port records (${tokens.length} values, ${per} per frequency)`);
  const scale = UNIT_SCALE[freqUnit];
  const freq: number[] = [];
  const matrix: Complex[][][] = [];
  for (let k = 0; k < tokens.length; k += per) {
    freq.push(tokens[k] * scale);
    const m: Complex[][] = Array.from({ length: n }, () => Array.from({ length: n }, () => ({ re: 0, im: 0 })));
    const vals: Complex[] = [];
    for (let q = 0; q < stored; q++) vals.push(toComplex(tokens[k + 1 + 2 * q], tokens[k + 2 + 2 * q], format));
    if (matrixFormat === "FULL") {
      if (n === 2 && (version === "1.1" || order === "21_12")) {
        // v1.1 and [Two-Port Data Order] 21_12: S11 S21 S12 S22.
        m[0][0] = vals[0];
        m[1][0] = vals[1];
        m[0][1] = vals[2];
        m[1][1] = vals[3];
      } else {
        for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) m[i][j] = vals[i * n + j];
      }
    } else {
      let q = 0;
      for (let i = 0; i < n; i++) {
        const [a, b] = matrixFormat === "LOWER" ? [0, i] : [i, n - 1];
        for (let j = a; j <= b; j++) {
          m[i][j] = vals[q];
          m[j][i] = vals[q];
          q++;
        }
      }
    }
    matrix.push(m);
  }
  if (nFreq !== undefined && nFreq !== freq.length) throw new TouchstoneError(`[Number of Frequencies] says ${nFreq} but the file has ${freq.length}`);

  let noise: TouchstoneNoisePoint[] | undefined;
  const noiseTok = noiseLines.flat();
  if (noiseTok.length) {
    if (noiseTok.length % 5 !== 0) throw new TouchstoneError("Noise data must have 5 values per frequency");
    noise = [];
    for (let k = 0; k < noiseTok.length; k += 5) {
      noise.push({ freq: noiseTok[k] * scale, nfminDb: noiseTok[k + 1], gammaOpt: toComplex(noiseTok[k + 2], noiseTok[k + 3], "MA"), rn: noiseTok[k + 4] });
    }
  }
  if (z0s && z0s.length) z0 = z0s[0];
  return { version, ports: n, parameter, z0, ...(z0s && z0s.length ? { z0s: z0s.slice(0, n) } : {}), freq, matrix, ...(noise ? { noise } : {}), comments, freqUnit, format };
}

// ---------- writing ----------

export interface TouchstoneWriteOptions {
  freqUnit?: FreqUnit;
  format?: TouchstoneFormat;
  comments?: string[];
  /** "1.1" (default, read by every tool) or "2.0". */
  version?: "1.1" | "2.0";
  /** Significant digits of the values (default 12). */
  digits?: number;
}

const z0Text = (z: number) => Number(z.toPrecision(10)).toString();
const num = (v: number, digits: number) => {
  if (v === 0) return "0";
  return v.toExponential(digits - 1).replace(/e\+?/, "e");
};

/** Writes a Touchstone file. */
export function formatTouchstone(data: TouchstoneData, opts: TouchstoneWriteOptions = {}): string {
  const unit = opts.freqUnit ?? data.freqUnit ?? "GHZ";
  const format = opts.format ?? data.format ?? "RI";
  const version = opts.version ?? "1.1";
  const digits = opts.digits ?? 12;
  const n = data.ports;
  const scale = UNIT_SCALE[unit];
  const out: string[] = [];
  for (const c of opts.comments ?? data.comments ?? []) out.push(`! ${c}`);
  if (version === "2.0") {
    out.push("[Version] 2.0");
    out.push(`# ${unit} ${data.parameter} ${format} R ${z0Text(data.z0)}`);
    out.push(`[Number of Ports] ${n}`);
    if (n === 2) out.push("[Two-Port Data Order] 12_21");
    out.push(`[Number of Frequencies] ${data.freq.length}`);
    if (data.noise?.length) out.push(`[Number of Noise Frequencies] ${data.noise.length}`);
    if (data.z0s && data.z0s.some((z) => z !== data.z0)) out.push(`[Reference] ${data.z0s.map(z0Text).join(" ")}`);
    out.push("[Matrix Format] Full");
    out.push("[Network Data]");
  } else {
    out.push(`# ${unit} ${data.parameter} ${format} R ${z0Text(data.z0)}`);
  }
  const pair = (c: Complex) => fromComplex(c, format).map((v) => num(v, digits)).join(" ");
  for (let k = 0; k < data.freq.length; k++) {
    const m = data.matrix[k];
    const f = num(data.freq[k] / scale, 15);
    if (n === 1) out.push(`${f} ${pair(m[0][0])}`);
    else if (n === 2) {
      const seq = version === "1.1" ? [m[0][0], m[1][0], m[0][1], m[1][1]] : [m[0][0], m[0][1], m[1][0], m[1][1]];
      out.push(`${f} ${seq.map(pair).join(" ")}`);
    } else {
      for (let i = 0; i < n; i++) {
        const row = m[i];
        for (let j = 0; j < n; j += 4) {
          const chunk = row.slice(j, j + 4).map(pair).join(" ");
          out.push(i === 0 && j === 0 ? `${f} ${chunk}` : `  ${chunk}`);
        }
      }
    }
  }
  if (data.noise?.length) {
    if (version === "2.0") out.push("[Noise Data]");
    else out.push("! Noise parameters: freq NFmin(dB) |Gopt| ang(Gopt) Rn/Z0");
    for (const p of data.noise) {
      const [mag, ang] = fromComplex(p.gammaOpt, "MA");
      out.push(`${num(p.freq / scale, 15)} ${num(p.nfminDb, digits)} ${num(mag, digits)} ${num(ang, digits)} ${num(p.rn, digits)}`);
    }
  }
  if (version === "2.0") out.push("[End]");
  return out.join("\n") + "\n";
}

// ---------- simulator results ----------

export interface ComplexColumn {
  re: Float64Array;
  im: Float64Array;
}

export interface RfMetrics {
  /** Input impedance seen at each port with the others terminated in z0 (Smith chart point). */
  zIn: ComplexColumn[];
  /** Return loss (dB) per port. */
  returnLossDb: Float64Array[];
  /** VSWR per port. */
  vswr: Float64Array[];
  /** 2-port only: Rollett K, mu, MAG/MSG. */
  twoPort?: TwoPortMetrics;
}

/** S-parameter results of an `.sp` run (or an imported Touchstone file). */
export interface RfResult {
  /** Hz */
  freq: Float64Array;
  ports: number;
  z0: number;
  /** s[i][j] = S_(i+1)(j+1) over frequency. */
  s: ComplexColumn[][];
  /** Noise figure (dB) when the run computed it. */
  nf?: Float64Array;
  noise?: TouchstoneNoisePoint[];
  metrics?: RfMetrics;
}

/** Smith impedance, VSWR, return loss and (for 2 ports) K / mu / Gmax of an S-matrix. */
export function rfMetrics(rf: Pick<RfResult, "s" | "ports" | "z0" | "freq">): RfMetrics {
  const nf = rf.freq.length;
  const zIn: ComplexColumn[] = [];
  const rl: Float64Array[] = [];
  const sw: Float64Array[] = [];
  for (let p = 0; p < rf.ports; p++) {
    const sii = rf.s[p][p];
    const z = { re: new Float64Array(nf), im: new Float64Array(nf) };
    const r = new Float64Array(nf);
    const v = new Float64Array(nf);
    for (let k = 0; k < nf; k++) {
      const zz = gammaToZ(sii.re[k], sii.im[k], rf.z0);
      z.re[k] = zz.re;
      z.im[k] = zz.im;
      r[k] = returnLossDb(sii.re[k], sii.im[k]);
      v[k] = vswr(sii.re[k], sii.im[k]);
    }
    zIn.push(z);
    rl.push(r);
    sw.push(v);
  }
  const out: RfMetrics = { zIn, returnLossDb: rl, vswr: sw };
  if (rf.ports === 2) out.twoPort = twoPortMetrics(rf.s[0][0], rf.s[0][1], rf.s[1][0], rf.s[1][1]);
  return out;
}

/** Any plot with named columns (core `Plot` uses `variables`, the app's `PlotData` uses `vars`). */
export interface SpPlotLike {
  variables?: { name: string }[];
  vars?: { name: string }[];
  data: ArrayLike<number>[];
  imag?: (ArrayLike<number> | undefined)[];
}

/** Reads the `s_i_j` (and `nf`) vectors of an ngspice `.sp` plot. */
export function rfResultFromPlot(plot: SpPlotLike, z0 = 50): RfResult {
  const names = (plot.variables ?? plot.vars ?? []).map((v) => v.name.toLowerCase());
  const col = (name: string) => names.indexOf(name);
  const fi = names.findIndex((n) => n === "frequency" || n === "freq");
  const freq = Float64Array.from(plot.data[fi >= 0 ? fi : 0]);
  let ports = 0;
  for (const n of names) {
    const m = /^s_(\d+)_(\d+)$/.exec(n);
    if (m) ports = Math.max(ports, Number(m[1]), Number(m[2]));
  }
  if (!ports) throw new Error("This plot has no S-parameters (s_1_1, s_2_1, ...): run an S-parameter (.sp) analysis");
  const zero = () => new Float64Array(freq.length);
  const s: ComplexColumn[][] = [];
  for (let i = 1; i <= ports; i++) {
    const row: ComplexColumn[] = [];
    for (let j = 1; j <= ports; j++) {
      const c = col(`s_${i}_${j}`);
      if (c < 0) row.push({ re: zero(), im: zero() });
      else row.push({ re: Float64Array.from(plot.data[c]), im: plot.imag?.[c] ? Float64Array.from(plot.imag[c]!) : zero() });
    }
    s.push(row);
  }
  const nfc = col("nf");
  const rf: RfResult = { freq, ports, z0, s, ...(nfc >= 0 ? { nf: Float64Array.from(plot.data[nfc]) } : {}) };
  rf.metrics = rfMetrics(rf);
  return rf;
}

/** RF results as Touchstone data (S-parameters). */
export function rfResultToTouchstoneData(rf: RfResult, comments: string[] = []): TouchstoneData {
  const matrix: Complex[][][] = [];
  for (let k = 0; k < rf.freq.length; k++) {
    matrix.push(rf.s.map((row) => row.map((c) => ({ re: c.re[k], im: c.im[k] }))));
  }
  return { version: "1.1", ports: rf.ports, parameter: "S", z0: rf.z0, freq: Array.from(rf.freq), matrix, ...(rf.noise ? { noise: rf.noise } : {}), comments };
}

/** Writes RF results as a `.sNp` file (RI in GHz by default, full precision). */
export function rfResultToTouchstone(rf: RfResult, opts: TouchstoneWriteOptions = {}): string {
  const comments = opts.comments ?? [`Written by Latchworks: ${rf.ports}-port S-parameters, ${rf.freq.length} frequencies`];
  return formatTouchstone(rfResultToTouchstoneData(rf, comments), { format: "RI", freqUnit: "GHZ", ...opts, comments });
}

/** Touchstone S-parameters as RF results, with Smith impedance, VSWR, return loss, K and mu. */
export function touchstoneToRfResult(ts: TouchstoneData): RfResult {
  if (ts.parameter !== "S") throw new Error(`Only S-parameter files can be shown as RF results (this one holds ${ts.parameter}-parameters)`);
  const nf = ts.freq.length;
  const s: ComplexColumn[][] = [];
  for (let i = 0; i < ts.ports; i++) {
    const row: ComplexColumn[] = [];
    for (let j = 0; j < ts.ports; j++) {
      const c = { re: new Float64Array(nf), im: new Float64Array(nf) };
      for (let k = 0; k < nf; k++) {
        c.re[k] = ts.matrix[k][i][j].re;
        c.im[k] = ts.matrix[k][i][j].im;
      }
      row.push(c);
    }
    s.push(row);
  }
  const rf: RfResult = { freq: Float64Array.from(ts.freq), ports: ts.ports, z0: ts.z0, s, ...(ts.noise ? { noise: ts.noise } : {}) };
  rf.metrics = rfMetrics(rf);
  return rf;
}

export interface TouchstoneSummary {
  ports: number;
  points: number;
  fmin: number;
  fmax: number;
  z0: number;
  /** Smallest return loss over frequency and ports (dB): the worst match. */
  minReturnLossDb: number;
  maxVswr: number;
  /** 2-port only. */
  minK?: number;
  minMu?: number;
  /** |S21| in dB at the lowest and highest frequency (2-port only). */
  s21DbAt?: { fmin: number; fmax: number };
}

/** The numbers worth showing for an RF result at a glance. */
export function summarizeRf(rf: RfResult): TouchstoneSummary {
  const m = rf.metrics ?? rfMetrics(rf);
  const all = (arrs: Float64Array[]) => arrs.flatMap((a) => Array.from(a)).filter((v) => !Number.isNaN(v));
  const rl = all(m.returnLossDb);
  const sw = all(m.vswr);
  const out: TouchstoneSummary = {
    ports: rf.ports,
    points: rf.freq.length,
    fmin: rf.freq[0] ?? 0,
    fmax: rf.freq[rf.freq.length - 1] ?? 0,
    z0: rf.z0,
    minReturnLossDb: rl.length ? Math.min(...rl) : NaN,
    maxVswr: sw.length ? Math.max(...sw) : NaN,
  };
  if (m.twoPort) {
    const k = Array.from(m.twoPort.k).filter(Number.isFinite);
    const mu = Array.from(m.twoPort.mu).filter(Number.isFinite);
    out.minK = k.length ? Math.min(...k) : Infinity;
    out.minMu = mu.length ? Math.min(...mu) : Infinity;
    const db = (k: number) => 20 * Math.log10(Math.max(Math.hypot(rf.s[1][0].re[k], rf.s[1][0].im[k]), 1e-300));
    out.s21DbAt = { fmin: db(0), fmax: db(rf.freq.length - 1) };
  }
  return out;
}

// ---------- SPICE model synthesis ----------

/** Solves min ||A x - b|| by Householder QR (A is m x n, m >= n). */
function leastSquares(A: number[][], b: number[]): number[] {
  const m = A.length, n = A[0].length;
  const R = A.map((r) => r.slice());
  const y = b.slice();
  for (let k = 0; k < n; k++) {
    let norm = 0;
    for (let i = k; i < m; i++) norm += R[i][k] * R[i][k];
    norm = Math.sqrt(norm);
    if (norm === 0) continue;
    const alpha = R[k][k] > 0 ? -norm : norm;
    const v = new Array(m).fill(0);
    v[k] = R[k][k] - alpha;
    for (let i = k + 1; i < m; i++) v[i] = R[i][k];
    let vv = 0;
    for (let i = k; i < m; i++) vv += v[i] * v[i];
    if (vv === 0) continue;
    for (let j = k; j < n; j++) {
      let d = 0;
      for (let i = k; i < m; i++) d += v[i] * R[i][j];
      const f = (2 * d) / vv;
      for (let i = k; i < m; i++) R[i][j] -= f * v[i];
    }
    let d = 0;
    for (let i = k; i < m; i++) d += v[i] * y[i];
    const f = (2 * d) / vv;
    for (let i = k; i < m; i++) y[i] -= f * v[i];
  }
  const x = new Array(n).fill(0);
  const tol = 1e-12 * Math.max(...Array.from({ length: n }, (_, i) => Math.abs(R[i][i])), 1e-300);
  for (let i = n - 1; i >= 0; i--) {
    let s = y[i];
    for (let j = i + 1; j < n; j++) s -= R[i][j] * x[j];
    x[i] = Math.abs(R[i][i]) > tol ? s / R[i][i] : 0;
  }
  return x;
}

export interface ComplexPolePair {
  /** Real part magnitude α > 0 (poles at s = -α ± jω_0, rad/s). */
  alpha: number;
  /** Imaginary part ω_0 > 0 (rad/s). */
  omega: number;
  /** Real part `a` of the residue `a + jb` at `-α + jω_0`. */
  re: number;
  /** Imaginary part `b` of the residue `a + jb` at `-α + jω_0`. */
  im: number;
}

export interface RationalFit {
  /** Constant term. */
  d: number;
  /** Real poles at s = -a_k (rad/s) with residues r_k. */
  poles: number[];
  residues: number[];
  /** Complex-conjugate pole pairs at s = -α ± jω_0 with residues a ± jb (for resonant networks). */
  complexPoles?: ComplexPolePair[];
  /** Largest |S_fit - S| over the data. */
  maxError: number;
  /** Largest |S_fit(jω)| evaluated across the band. */
  maxMagnitude?: number;
  /** True when maxMagnitude <= 1 + 1e-4 across the fitted band. */
  passive?: boolean;
}

/** Evaluates d + sum r_k / (s + a_k) + sum [(a+jb)/(s+α-jω_0) + (a-jb)/(s+α+jω_0)] at frequency f. */
export function evalRationalFit(fit: RationalFit, f: number): Complex {
  const w = 2 * Math.PI * f;
  let re = fit.d, im = 0;
  for (let k = 0; k < fit.poles.length; k++) {
    const a = fit.poles[k], r = fit.residues[k];
    const den = a * a + w * w;
    re += (r * a) / den;
    im += (-r * w) / den;
  }
  for (const cp of fit.complexPoles ?? []) {
    const dm = cp.alpha * cp.alpha + (w - cp.omega) * (w - cp.omega);
    const dp = cp.alpha * cp.alpha + (w + cp.omega) * (w + cp.omega);
    const invSum = 1 / dm + 1 / dp;
    const invDiff = 1 / dm - 1 / dp;
    const wMinus = (w - cp.omega) / dm;
    const wPlus = (w + cp.omega) / dp;
    re += cp.re * cp.alpha * invSum + cp.im * (wMinus - wPlus);
    im += -cp.re * (wMinus + wPlus) + cp.im * cp.alpha * invDiff;
  }
  return { re, im };
}

function solveRationalSystem(
  freq: number[],
  values: Complex[],
  realPoles: number[],
  complexSpec: { alpha: number; omega: number }[],
): RationalFit {
  const A: number[][] = [];
  const b: number[] = [];
  for (let m = 0; m < freq.length; m++) {
    const w = 2 * Math.PI * freq[m];
    const re: number[] = [1], im: number[] = [0];
    for (const a of realPoles) {
      const den = a * a + w * w;
      re.push((a * a) / den);
      im.push((-a * w) / den);
    }
    for (const cp of complexSpec) {
      const dm = cp.alpha * cp.alpha + (w - cp.omega) * (w - cp.omega);
      const dp = cp.alpha * cp.alpha + (w + cp.omega) * (w + cp.omega);
      const wMinus = (w - cp.omega) / dm;
      const wPlus = (w + cp.omega) / dp;
      re.push(cp.alpha * cp.alpha * (1 / dm + 1 / dp), cp.alpha * (wMinus - wPlus));
      im.push(-cp.alpha * (wMinus + wPlus), cp.alpha * cp.alpha * (1 / dm - 1 / dp));
    }
    A.push(re, im);
    b.push(values[m].re, values[m].im);
  }
  const x = leastSquares(A, b);
  const residues = realPoles.map((a, k) => x[k + 1] * a);
  const off = 1 + realPoles.length;
  const complexPoles: ComplexPolePair[] = complexSpec.map((cp, k) => ({
    alpha: cp.alpha,
    omega: cp.omega,
    re: x[off + 2 * k] * cp.alpha,
    im: x[off + 2 * k + 1] * cp.alpha,
  }));
  const fit: RationalFit = {
    d: x[0],
    poles: realPoles,
    residues,
    ...(complexPoles.length ? { complexPoles } : {}),
    maxError: 0,
    maxMagnitude: 0,
    passive: true,
  };
  let maxErr = 0;
  let maxMag = Math.abs(fit.d);
  for (let m = 0; m < freq.length; m++) {
    const e = evalRationalFit(fit, freq[m]);
    maxErr = Math.max(maxErr, Math.hypot(e.re - values[m].re, e.im - values[m].im));
    maxMag = Math.max(maxMag, Math.hypot(e.re, e.im));
  }
  fit.maxError = maxErr;
  fit.maxMagnitude = maxMag;
  fit.passive = maxMag <= 1 + 1e-4;
  return fit;
}

/** Finds up to `limit` local peak frequencies in `freq` where `scores` has local maxima. */
function detectPeakFreqs(freq: number[], scores: number[], limit = 3): number[] {
  const peaks: { f: number; score: number }[] = [];
  for (let i = 1; i < freq.length - 1; i++) {
    if (freq[i] > 0 && scores[i] >= scores[i - 1] && scores[i] >= scores[i + 1] && (scores[i] > scores[i - 1] || scores[i] > scores[i + 1])) {
      peaks.push({ f: freq[i], score: scores[i] });
    }
  }
  if (!peaks.length && freq.length >= 3) {
    let bestIdx = 1;
    for (let i = 2; i < freq.length - 1; i++) if (scores[i] > scores[bestIdx]) bestIdx = i;
    if (freq[bestIdx] > 0) peaks.push({ f: freq[bestIdx], score: scores[bestIdx] });
  }
  peaks.sort((a, b) => b.score - a.score);
  return peaks.slice(0, limit).map((p) => p.f);
}

/**
 * Fits one S-parameter over frequency with a constant, stable real poles, and (when resonant
 * or sharp spectral features are present) complex-conjugate pole pairs placed and refined by
 * least squares. Realized with R, C, and controlled sources so it runs in AC, transient, and OP.
 */
export function fitRational(freq: number[], values: Complex[], polesPerDecade = 3): RationalFit {
  const fpos = freq.filter((f) => f > 0);
  if (!fpos.length || values.length < 2) {
    const v = values[0] ?? { re: 0, im: 0 };
    const mag = Math.hypot(v.re, v.im);
    return { d: v.re, poles: [], residues: [], maxError: Math.abs(v.im), maxMagnitude: mag, passive: mag <= 1 + 1e-4 };
  }
  const fmin = Math.min(...fpos), fmax = Math.max(...fpos);
  const decades = Math.max(Math.log10(fmax / fmin), 0.5) + 1;
  const maxPoles = Math.max(0, Math.min(2 * values.length - 2, 24));
  const K = Math.min(maxPoles, Math.max(2, Math.round(decades * polesPerDecade)));
  const lo = Math.log10(2 * Math.PI * fmin / 3), hi = Math.log10(2 * Math.PI * fmax * 3);
  const realPoles = Array.from({ length: K }, (_, k) => Math.pow(10, K === 1 ? (lo + hi) / 2 : lo + ((hi - lo) * k) / (K - 1)));

  let best = solveRationalSystem(freq, values, realPoles, []);
  if (best.maxError <= 1e-3 || freq.length < 4) return best;

  // Identify resonance / steep transition candidates from data magnitude & real-fit residual.
  const magScores = values.map((v) => Math.hypot(v.re, v.im));
  const resScores = freq.map((f, m) => {
    const e = evalRationalFit(best, f);
    return Math.hypot(e.re - values[m].re, e.im - values[m].im);
  });
  const peakFreqs: number[] = [];
  for (const f of [...detectPeakFreqs(freq, magScores, 2), ...detectPeakFreqs(freq, resScores, 2)]) {
    if (!peakFreqs.some((g) => Math.abs(g - f) <= 0.05 * Math.max(f, g))) peakFreqs.push(f);
  }
  if (!peakFreqs.length) return best;

  const baseReal = realPoles.filter((_, k) => k % 2 === 0 || realPoles.length <= 6);
  const maxPairs = Math.min(peakFreqs.length, Math.max(1, Math.floor((2 * values.length - 2 - baseReal.length) / 2)));
  const candidates = peakFreqs.slice(0, maxPairs);
  let pairs = candidates.map((f) => ({ alpha: 0.05 * 2 * Math.PI * f, omega: 2 * Math.PI * f }));

  // Coarse damping grid to locate resonant Q, then coordinate refinement on (alpha, omega).
  for (const zeta of [0.01, 0.03, 0.08, 0.2, 0.4]) {
    const trial = candidates.map((f) => {
      const w = 2 * Math.PI * f;
      return { alpha: zeta * w, omega: w };
    });
    if (1 + baseReal.length + 2 * trial.length > 2 * freq.length) continue;
    const fit = solveRationalSystem(freq, values, baseReal, trial);
    if (fit.maxError < best.maxError) {
      best = fit;
      pairs = trial;
    }
  }

  // Coordinate search around the best complex pole pairs.
  if (best.complexPoles?.length) {
    let cur = pairs.map((p) => ({ ...p }));
    for (const step of [0.4, 0.15, 0.05, 0.015]) {
      for (let idx = 0; idx < cur.length; idx++) {
        for (const mult of [1 - step, 1 + step]) {
          for (const field of ["alpha", "omega"] as const) {
            const next = cur.map((p, k) => (k === idx ? { ...p, [field]: Math.max(1e-3, p[field] * mult) } : p));
            const fit = solveRationalSystem(freq, values, baseReal, next);
            if (fit.maxError < best.maxError) {
              best = fit;
              cur = next;
            }
          }
        }
      }
    }
  }
  return best;
}

/**
 * Largest singular value ||S||_2 = sqrt(lambda_max(S^H S)) of a complex N×N matrix.
 * A passive S-matrix satisfies ||S(jω)||_2 <= 1 at all frequencies.
 */
export function maxSingularValue(matrix: Complex[][]): number {
  const n = matrix.length;
  if (n === 0) return 0;
  if (n === 1) return Math.hypot(matrix[0][0].re, matrix[0][0].im);
  // Build Hermitian H = S^H S.
  const hRe: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  const hIm: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      let sr = 0, si = 0;
      for (let k = 0; k < n; k++) {
        const a = matrix[k][i];
        const b = matrix[k][j];
        // conj(a) * b
        sr += a.re * b.re + a.im * b.im;
        si += a.re * b.im - a.im * b.re;
      }
      hRe[i][j] = sr;
      hIm[i][j] = si;
      hRe[j][i] = sr;
      hIm[j][i] = -si;
    }
  }
  if (n === 2) {
    const tr = hRe[0][0] + hRe[1][1];
    const diff = hRe[0][0] - hRe[1][1];
    const off2 = hRe[0][1] * hRe[0][1] + hIm[0][1] * hIm[0][1];
    const lmax = 0.5 * (tr + Math.sqrt(Math.max(0, diff * diff + 4 * off2)));
    return Math.sqrt(Math.max(0, lmax));
  }
  // Power iteration on Hermitian PSD matrix H (fallback with Frobenius norm trace bound).
  // Use 2n×2n real symmetric embedding [[Re(H), -Im(H)], [Im(H), Re(H)]] and Jacobi rotations
  // so eigenvalues are found reliably even for degenerate singular values.
  const m = 2 * n;
  const A: number[][] = Array.from({ length: m }, () => new Array(m).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      A[i][j] = hRe[i][j];
      A[i][j + n] = -hIm[i][j];
      A[i + n][j] = hIm[i][j];
      A[i + n][j + n] = hRe[i][j];
    }
  }
  for (let sweep = 0; sweep < 20; sweep++) {
    let changed = false;
    for (let p = 0; p < m - 1; p++) {
      for (let q = p + 1; q < m; q++) {
        const apq = A[p][q];
        if (Math.abs(apq) < 1e-14) continue;
        changed = true;
        const tau = (A[q][q] - A[p][p]) / (2 * apq);
        const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = t * c;
        const app = A[p][p], aqq = A[q][q];
        A[p][p] = app - t * apq;
        A[q][q] = aqq + t * apq;
        A[p][q] = A[q][p] = 0;
        for (let r = 0; r < m; r++) {
          if (r === p || r === q) continue;
          const arp = A[r][p], arq = A[r][q];
          A[r][p] = A[p][r] = c * arp - s * arq;
          A[r][q] = A[q][r] = s * arp + c * arq;
        }
      }
    }
    if (!changed) break;
  }
  let lmax = 0;
  for (let i = 0; i < m; i++) lmax = Math.max(lmax, A[i][i]);
  return Math.sqrt(Math.max(0, lmax));
}

export interface PassivityReport {
  passive: boolean;
  maxSigma: number;
  worstFreq: number;
  violations: { freq: number; sigma: number }[];
}

/** Verifies passivity (||S(jω)||_2 <= 1 + tol) across all frequencies of a Touchstone dataset. */
export function checkTouchstonePassivity(ts: TouchstoneData, tol = 1e-4): PassivityReport {
  if (ts.parameter !== "S") throw new Error("Passivity check applies to S-parameter data.");
  let maxSigma = 0;
  let worstFreq = ts.freq[0] ?? 0;
  const violations: { freq: number; sigma: number }[] = [];
  for (let k = 0; k < ts.freq.length; k++) {
    const s = maxSingularValue(ts.matrix[k]);
    if (s > maxSigma) {
      maxSigma = s;
      worstFreq = ts.freq[k];
    }
    if (s > 1 + tol) violations.push({ freq: ts.freq[k], sigma: s });
  }
  return { passive: violations.length === 0, maxSigma, worstFreq, violations };
}

const sp = (v: number) => {
  if (!Number.isFinite(v)) return "0";
  return Number(v.toPrecision(12)).toString();
};

export interface SubcktOptions {
  /** Real poles per decade of the fitted band (default 3). */
  polesPerDecade?: number;
  /** Clamp passive networks whose rational fit ripples slightly above ||S||_2 = 1 (default true). */
  enforcePassivity?: boolean;
}

export interface TouchstoneSubcktResult {
  subckt: string;
  passive: boolean;
  maxSigma: number;
  worstFreq: number;
  maxError: number;
  warnings: string[];
  /** Rational fits per S-matrix entry (after passivity enforcement, if applied). */
  fits?: (RationalFit | null)[][];
}

/** Dominant singular triple (sigma_max, u, v) of a complex n×n matrix S. */
function dominantSingularTriple(matrix: Complex[][]): { sigma: number; u: Complex[]; v: Complex[] } {
  const n = matrix.length;
  const sigma = maxSingularValue(matrix);
  if (n === 0 || sigma === 0) {
    return { sigma, u: Array.from({ length: n }, () => ({ re: 0, im: 0 })), v: Array.from({ length: n }, () => ({ re: 0, im: 0 })) };
  }
  if (n === 1) {
    const a = matrix[0][0];
    return { sigma, u: [{ re: a.re / sigma, im: a.im / sigma }], v: [{ re: 1, im: 0 }] };
  }
  // Start v from the column of S with largest norm (robust against sparse/triangular S).
  let bestCol = 0, bestNorm = -1;
  for (let j = 0; j < n; j++) {
    let s2 = 0;
    for (let i = 0; i < n; i++) s2 += matrix[i][j].re ** 2 + matrix[i][j].im ** 2;
    if (s2 > bestNorm) { bestNorm = s2; bestCol = j; }
  }
  let v: Complex[] = Array.from({ length: n }, (_, j) => ({ re: j === bestCol ? 1 : 0, im: 0 }));
  let u: Complex[] = Array.from({ length: n }, () => ({ re: 0, im: 0 }));
  for (let it = 0; it < 20; it++) {
    // u = S * v
    let uNorm = 0;
    for (let i = 0; i < n; i++) {
      let re = 0, im = 0;
      for (let j = 0; j < n; j++) {
        re += matrix[i][j].re * v[j].re - matrix[i][j].im * v[j].im;
        im += matrix[i][j].re * v[j].im + matrix[i][j].im * v[j].re;
      }
      u[i] = { re, im };
      uNorm += re * re + im * im;
    }
    uNorm = Math.sqrt(uNorm);
    if (uNorm === 0) break;
    for (let i = 0; i < n; i++) u[i] = { re: u[i].re / uNorm, im: u[i].im / uNorm };
    // v = S^H * u
    let vNorm = 0;
    const vNext: Complex[] = Array.from({ length: n }, () => ({ re: 0, im: 0 }));
    for (let j = 0; j < n; j++) {
      let re = 0, im = 0;
      for (let i = 0; i < n; i++) {
        re += matrix[i][j].re * u[i].re + matrix[i][j].im * u[i].im;
        im += matrix[i][j].re * u[i].im - matrix[i][j].im * u[i].re;
      }
      vNext[j] = { re, im };
      vNorm += re * re + im * im;
    }
    vNorm = Math.sqrt(vNorm);
    if (vNorm === 0) break;
    for (let j = 0; j < n; j++) v[j] = { re: vNext[j].re / vNorm, im: vNext[j].im / vNorm };
  }
  return { sigma, u, v };
}

/** Basis values of all real and complex-pole residues of `fit` at angular frequency `w`, with dimensionless pole scaling. */
function fitResidueBasis(fit: RationalFit, w: number): { basis: Complex[]; scale: number[] } {
  const basis: Complex[] = [];
  const scale: number[] = [];
  for (let k = 0; k < fit.poles.length; k++) {
    const a = fit.poles[k];
    const den = a * a + w * w;
    basis.push({ re: (a * a) / den, im: (-a * w) / den });
    scale.push(a);
  }
  for (const cp of fit.complexPoles ?? []) {
    const sc = Math.hypot(cp.alpha, cp.omega);
    const dm = cp.alpha * cp.alpha + (w - cp.omega) * (w - cp.omega);
    const dp = cp.alpha * cp.alpha + (w + cp.omega) * (w + cp.omega);
    const invSum = 1 / dm + 1 / dp;
    const invDiff = 1 / dm - 1 / dp;
    const wMinus = (w - cp.omega) / dm;
    const wPlus = (w + cp.omega) / dp;
    basis.push({ re: sc * cp.alpha * invSum, im: -sc * (wMinus + wPlus) });
    scale.push(sc);
    basis.push({ re: sc * (wMinus - wPlus), im: sc * cp.alpha * invDiff });
    scale.push(sc);
  }
  return { basis, scale };
}

/** Builds a dense passivity check grid including inter-sample points and complex-pole resonances. */
function buildPassivityGrid(freq: number[], fits: (RationalFit | null)[][]): number[] {
  const set = new Set<number>([0]);
  const pos = freq.filter((f) => f > 0).sort((a, b) => a - b);
  for (const f of pos) set.add(f);
  for (let i = 0; i + 1 < pos.length; i++) {
    const a = pos[i], b = pos[i + 1];
    if (b <= a) continue;
    for (let k = 1; k <= 3; k++) set.add(a * Math.pow(b / a, k / 4));
  }
  for (const row of fits) {
    for (const fit of row) {
      for (const cp of fit?.complexPoles ?? []) {
        const f0 = cp.omega / (2 * Math.PI);
        const bw = cp.alpha / (2 * Math.PI);
        for (const mult of [-2, -1, -0.5, -0.25, 0, 0.25, 0.5, 1, 2]) {
          const fc = f0 + mult * bw;
          if (fc > 0) set.add(fc);
        }
      }
    }
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * Synthesizes an ngspice subcircuit from Touchstone S-parameters along with passivity and
 * fit-error diagnostics (`passive`, `maxSigma`, `worstFreq`, `maxError`, `warnings`).
 */
export function synthesizeTouchstoneSubckt(ts: TouchstoneData, subcktName: string, opts: SubcktOptions = {}): TouchstoneSubcktResult {
  if (ts.parameter !== "S") throw new Error("Only S-parameter data can be turned into a SPICE model");
  const n = ts.ports;
  const name = subcktName.replace(/[^A-Za-z0-9_]/g, "_") || "sparam";
  const z0 = ts.z0s ?? Array(n).fill(ts.z0);
  const portNames = Array.from({ length: n }, (_, i) => `p${i + 1}`);
  const warnings: string[] = [];

  const fits: (RationalFit | null)[][] = Array.from({ length: n }, () => Array(n).fill(null));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const vals = ts.matrix.map((m) => m[i][j]);
      if (vals.every((v) => v.re === 0 && v.im === 0)) continue;
      fits[i][j] = fitRational(ts.freq, vals, opts.polesPerDecade);
    }
  }

  // Evaluate passivity of the rational fit across data points, inter-sample points,
  // resonant complex-pole neighborhoods, DC, and the high-frequency asymptote.
  const inputPassivity = checkTouchstonePassivity(ts, 1e-4);
  const checkFreqs = buildPassivityGrid(ts.freq, fits);
  const evalMat = (f: number): Complex[][] =>
    Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (_, j) => (fits[i][j] ? evalRationalFit(fits[i][j]!, f) : { re: 0, im: 0 })),
    );
  const evalInfMat = (): Complex[][] =>
    Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (_, j) => ({ re: fits[i][j]?.d ?? 0, im: 0 })),
    );
  const measureFitPassivity = () => {
    let maxS = 0;
    let wFreq = checkFreqs[0] ?? 0;
    for (const f of checkFreqs) {
      const s = maxSingularValue(evalMat(f));
      if (s > maxS) {
        maxS = s;
        wFreq = f;
      }
    }
    const sInf = maxSingularValue(evalInfMat());
    if (sInf > maxS) {
      maxS = sInf;
      wFreq = Infinity;
    }
    return { maxS, wFreq };
  };

  let { maxS: maxSigma, wFreq: worstFreq } = measureFitPassivity();
  let passive = maxSigma <= 1 + 1e-4;
  if (!passive) {
    if (inputPassivity.passive && opts.enforcePassivity !== false) {
      const origMaxSigma = maxSigma;
      const origWorstFreq = worstFreq;
      // 1. If the high-frequency asymptote D violates passivity, clamp D alone first.
      const sInf0 = maxSingularValue(evalInfMat());
      if (sInf0 > 1 + 1e-4) {
        const dScale = 1 / (sInf0 * (1 + 1e-5));
        for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (fits[i][j]) fits[i][j]!.d *= dScale;
      }
      // 2. Iterative localized singular-value perturbation: moves only residues responsive at
      // worstFreq, projected orthogonal to the DC basis when worstFreq > 0 so DC is preserved.
      const dcPassive = maxSingularValue(evalMat(0)) <= 1 + 1e-4;
      for (let iter = 0; iter < 32; iter++) {
        const cur = measureFitPassivity();
        maxSigma = cur.maxS;
        worstFreq = cur.wFreq;
        if (maxSigma <= 1 + 1e-4 || !Number.isFinite(worstFreq)) break;
        const w = 2 * Math.PI * worstFreq;
        const { sigma, u, v } = dominantSingularTriple(evalMat(worstFreq));
        if (sigma <= 1 + 1e-4) break;
        const preserveDc = worstFreq > 0 && dcPassive;
        const grads: number[][][] = Array.from({ length: n }, () => Array.from({ length: n }, () => []));
        const scales: number[][][] = Array.from({ length: n }, () => Array.from({ length: n }, () => []));
        let gradNorm2 = 0;
        for (let i = 0; i < n; i++) {
          for (let j = 0; j < n; j++) {
            const fit = fits[i][j];
            if (!fit) continue;
            const { basis: bw, scale: sc } = fitResidueBasis(fit, w);
            if (!bw.length) continue;
            // conj(u_i) * v_j
            const cr = u[i].re * v[j].re + u[i].im * v[j].im;
            const ci = u[i].re * v[j].im - u[i].im * v[j].re;
            const g = bw.map((b) => cr * b.re - ci * b.im);
            if (preserveDc && g.length > 1) {
              const b0 = fitResidueBasis(fit, 0).basis.map((b) => b.re);
              let dot = 0, b02 = 0;
              for (let k = 0; k < g.length; k++) { dot += g[k] * b0[k]; b02 += b0[k] * b0[k]; }
              if (b02 > 1e-30) {
                const proj = dot / b02;
                for (let k = 0; k < g.length; k++) g[k] -= proj * b0[k];
              }
            }
            grads[i][j] = g;
            scales[i][j] = sc;
            for (const x of g) gradNorm2 += x * x;
          }
        }
        if (gradNorm2 <= 1e-30) break;
        const eta = (0.9 * (sigma - (1 - 2e-4))) / gradNorm2;
        for (let i = 0; i < n; i++) {
          for (let j = 0; j < n; j++) {
            const fit = fits[i][j];
            const g = grads[i][j];
            const sc = scales[i][j];
            if (!fit || !g.length) continue;
            let idx = 0;
            for (let k = 0; k < fit.poles.length; k++) { fit.residues[k] -= eta * g[idx] * sc[idx]; idx++; }
            for (const cp of fit.complexPoles ?? []) {
              cp.re -= eta * g[idx] * sc[idx]; idx++;
              cp.im -= eta * g[idx] * sc[idx]; idx++;
            }
          }
        }
      }
      // 3. Fallback global scaling only if localized perturbation could not resolve a violation (e.g. DC-only or 0-pole fit).
      let rechecked = measureFitPassivity();
      if (rechecked.maxS > 1 + 1e-4) {
        const scale = 1 / (rechecked.maxS * (1 + 1e-6));
        for (let i = 0; i < n; i++) {
          for (let j = 0; j < n; j++) {
            const fit = fits[i][j];
            if (!fit) continue;
            fit.d *= scale;
            fit.residues = fit.residues.map((r) => r * scale);
            if (fit.complexPoles) fit.complexPoles = fit.complexPoles.map((cp) => ({ ...cp, re: cp.re * scale, im: cp.im * scale }));
          }
        }
        rechecked = measureFitPassivity();
      }
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          const fit = fits[i][j];
          if (!fit) continue;
          let err = 0;
          for (let m = 0; m < ts.freq.length; m++) {
            const e = evalRationalFit(fit, ts.freq[m]);
            err = Math.max(err, Math.hypot(e.re - ts.matrix[m][i][j].re, e.im - ts.matrix[m][i][j].im));
          }
          fit.maxError = err;
          fit.passive = rechecked.maxS <= 1 + 1e-4;
        }
      }
      warnings.push(`Non-passive rational fit overshoot (||S||_2 = ${origMaxSigma.toFixed(4)} at ${Number.isFinite(origWorstFreq) ? `${origWorstFreq.toExponential(2)} Hz` : "inf"}) was perturbed locally to enforce passivity.`);
      maxSigma = rechecked.maxS;
      worstFreq = rechecked.wFreq;
      passive = maxSigma <= 1 + 1e-4;
    } else {
      warnings.push(`Network is non-passive (||S||_2 = ${maxSigma.toFixed(4)} > 1 at ${Number.isFinite(worstFreq) ? `${worstFreq.toExponential(2)} Hz` : "inf"}); transient runs may diverge without passive termination.`);
    }
  }

  // Below the data the fit is an extrapolation: at DC (the bias) it may conduct where the network does not.
  if ((ts.freq[0] ?? 0) > 0) warnings.push(`The data start at ${ts.freq[0].toExponential(2)} Hz: below that, and at DC (bias currents), the model is an extrapolation and may conduct where the network does not. Add a 0 Hz point to the data (an EM job's model has one), or keep it out of bias paths.`);
  const lines: string[] = [];
  lines.push(`* ${name}: ${n}-port S-parameter model synthesized by Latchworks from Touchstone data`);
  lines.push(`* ${ts.freq.length} frequencies, ${(ts.freq[0] ?? 0).toExponential(3)} Hz .. ${(ts.freq[ts.freq.length - 1] ?? 0).toExponential(3)} Hz, z0 = ${z0.join(" ")} ohm`);
  lines.push(`* b_i = sum_j S_ij(s) a_j with real and complex-conjugate poles; passive = ${passive} (max ||S||_2 = ${maxSigma.toFixed(4)})`);
  for (const w of warnings) lines.push(`* WARNING: ${w}`);
  // Its resistances are conductances (G elements): the realization's own resistors are not the
  // network's loss, and as resistors every simulator would add their thermal noise to a noise run.
  lines.push(`* Noiseless: the realization adds no noise of its own (a passive network's thermal noise is not modelled).`);
  lines.push(`.subckt ${name} ${portNames.join(" ")}`);
  for (let j = 0; j < n; j++) {
    // Sense current into port j and form u_j = V(p_j) + z0_j I_j (= 2 sqrt(z0) a_j).
    lines.push(`Vs${j + 1} p${j + 1} q${j + 1} 0`);
    lines.push(`GRu${j + 1} q${j + 1} n${j + 1} q${j + 1} n${j + 1} ${sp(1 / z0[j])}`);
    lines.push(`Bu${j + 1} u${j + 1} 0 V = V(p${j + 1}) + ${sp(z0[j])} * I(Vs${j + 1})`);
  }
  let worst = 0;
  for (let i = 0; i < n; i++) {
    const terms: string[] = [];
    for (let j = 0; j < n; j++) {
      const fit = fits[i][j];
      if (!fit) continue;
      // Unequal reference impedances: V(n_i) = sum_j S_ij sqrt(z0_i / z0_j) u_j.
      const ratio = Math.sqrt(z0[i] / z0[j]);
      const d = fit.d * ratio;
      const residues = fit.residues.map((r) => r * ratio);
      const cpairs = (fit.complexPoles ?? []).map((cp) => ({ ...cp, re: cp.re * ratio, im: cp.im * ratio }));
      worst = Math.max(worst, fit.maxError);
      const tag = `${i + 1}${j + 1}`;
      lines.push(`* S${tag}: d = ${sp(d)}, ${fit.poles.length} real + ${cpairs.length} complex pole pairs, max fit error ${fit.maxError.toExponential(2)}`);
      if (d !== 0) terms.push(`${sp(d)} * V(u${j + 1})`);
      fit.poles.forEach((a, k) => {
        const r = residues[k];
        if (r === 0) return;
        // Node x: C = 1/a farad, R = 1 ohm, driven by a current (r/a) u  ->  V(x) = r u / (s + a).
        const x = `x${tag}_${k}`;
        lines.push(`G${tag}_${k} 0 ${x} u${j + 1} 0 ${sp(r / a)}`);
        lines.push(`GR${tag}_${k} ${x} 0 ${x} 0 1`);
        lines.push(`C${tag}_${k} ${x} 0 ${sp(1 / a)}`);
        terms.push(`V(${x})`);
      });
      cpairs.forEach((cp, k) => {
        if (cp.re === 0 && cp.im === 0) return;
        // 2-state realization of (2a(s+α) - 2bω) / ((s+α)^2 + ω^2):
        // (s+α) X1 + ω X2 = u,  (s+α) X2 - ω X1 = 0  => output 2a X1 - 2b X2.
        const wn = Math.hypot(cp.alpha, cp.omega);
        const cVal = 1 / wn;
        const rVal = wn / cp.alpha;
        const x1 = `xc${tag}_${k}_a`;
        const x2 = `xc${tag}_${k}_b`;
        lines.push(`C${tag}_c${k}_1 ${x1} 0 ${sp(cVal)}`);
        lines.push(`GR${tag}_c${k}_1 ${x1} 0 ${x1} 0 ${sp(1 / rVal)}`);
        lines.push(`G${tag}_c${k}_in 0 ${x1} u${j + 1} 0 ${sp(cVal)}`);
        lines.push(`G${tag}_c${k}_12 0 ${x1} ${x2} 0 ${sp(-cp.omega / wn)}`);
        lines.push(`C${tag}_c${k}_2 ${x2} 0 ${sp(cVal)}`);
        lines.push(`GR${tag}_c${k}_2 ${x2} 0 ${x2} 0 ${sp(1 / rVal)}`);
        lines.push(`G${tag}_c${k}_21 0 ${x2} ${x1} 0 ${sp(cp.omega / wn)}`);
        if (cp.re !== 0) terms.push(`${sp(2 * cp.re)} * V(${x1})`);
        if (cp.im !== 0) terms.push(`${sp(-2 * cp.im)} * V(${x2})`);
      });
    }
    lines.push(`Bn${i + 1} n${i + 1} 0 V = ${terms.length ? terms.join(" + ") : "0"}`);
  }
  lines.push(`.ends ${name}`);
  lines.splice(3, 0, `* worst-case fit error |dS| = ${worst.toExponential(2)}`);
  return { subckt: lines.join("\n") + "\n", passive, maxSigma, worstFreq, maxError: worst, warnings, fits };
}

/**
 * An ngspice subcircuit with ports p1..pN (referenced to ground) whose S-matrix reproduces
 * the Touchstone data. Each port i is a reference resistor z0 behind a voltage source equal
 * to sum_j S_ij(s) * (V_j + z0 I_j), i.e. b_i = sum_j S_ij a_j. Every S_ij is a rational
 * fit (constant + real + complex-conjugate poles) realized as RC/gyrator sections driven by
 * controlled sources, so the model is valid in AC, transient and operating-point analyses.
 */
export function touchstoneToSpiceSubckt(ts: TouchstoneData, subcktName: string, opts: SubcktOptions = {}): string {
  return synthesizeTouchstoneSubckt(ts, subcktName, opts).subckt;
}

// EM jobs: an EM solver run on a layout, shaped like a sign-off job. core/em-extract.ts builds
// the job (files, steps, outputs, ports); a backend runs it (`runEmJob` in
// core/physical-tools.ts for the CLI, the MCP server and the dev backend; `run_em_job` in
// app/src-tauri/src/em.rs for the desktop app) and hands back an `EmRun`; `readEmRun` here turns
// that into a report: the series L(f), R(f) and Q(f) of each conductor, the self-resonance, a
// passive Touchstone network and the SPICE model of an `sparam` part.
//
// FastHenry solves the magneto-quasistatic problem: the impedance between the two ends of each
// conductor, floating (no ground), with the eddy currents of closed loops nearby (guard rings).
// `readEmRun` makes that a network between the pins, each referred to ground, and adds the RLCK
// extraction's capacitance (core/pex-rf.ts) unless asked not to: at each pin the oxide in series
// with the silicon (R_sub ∥ C_sub) and any shield's capacitance, and between the pins the
// inter-turn and underpass capacitance. So the result has the substrate loss and a self-resonance,
// and drops into a schematic as an `sparam` part wired to the pins' nets.
//
// openEMS solves the full-wave problem in the time domain: one run per excited port, each leaving
// voltage and current probes at every port; `readEmRun` turns them into S (core/em-openems.ts),
// the self impedance of each port (L, R, Q, the resonance) and the same Touchstone file and model.
//
// Pure and PDK-agnostic. The programs: FastHenry ships with the app (`signoff/fasthenry`, built
// by tools/signoff-tools/build-fasthenry.sh); openEMS is an on-demand add-on (core/addons.ts,
// built by tools/addons/build-openems.sh) or the user's own.

import { emTouchstoneToCellModel, invertComplex, parseFastHenryImpedance, zToS, type EmCellModel, type EmJob, type EmShunt, type EmTool, type FastHenryImpedance } from "./em-extract.ts";
import { shuntAdmittance } from "./rf-stackup.ts";
import type { Complex } from "./rf.ts";
import { checkTouchstonePassivity, formatTouchstone, type TouchstoneData } from "./touchstone.ts";
import { linearFrequencies, openEmsSParameters, probeName } from "./em-openems.ts";
import type { LayoutCell } from "./layout-types.ts";
import type { Pdk } from "./pdk.ts";
import { extractRfParasitics, rfNetworkImpedance, skinLadderImpedance, type RfParasitics, type SkinLadder } from "./pex-rf.ts";

export { buildEmJob, EM_SOLVERS, type EmJob, type EmJobOptions, type EmPort, type EmShunt, type EmSolver, type EmStep, type EmTool } from "./em-extract.ts";

/** The EM programs a backend may run, in the order it looks for them. */
export const EM_TOOLS: EmTool[] = ["fasthenry", "openems"];

/** How each EM program is named, found and installed. */
export const EM_TOOL_INFO: Record<EmTool, { label: string; program: string; env: string; home: string; bundled: boolean; addon?: string }> = {
  fasthenry: { label: "FastHenry", program: "fasthenry", env: "LATCHWORKS_FASTHENRY", home: "https://github.com/ediloren/FastHenry2", bundled: true },
  openems: { label: "openEMS", program: "openEMS", env: "LATCHWORKS_OPENEMS", home: "https://www.openems.de", bundled: false, addon: "openems" },
};

/** What a backend found for one EM program (`detectEmTools`). */
export interface EmToolInfo {
  name: EmTool;
  available: boolean;
  path: string | null;
  version: string | null;
  /** LATCHWORKS_<TOOL>, the installed add-on, the copy bundled with Latchworks, or PATH. */
  source: "bundled" | "env" | "path" | "addon" | null;
}

export interface EmStepResult {
  tool: string;
  code: number | null;
  stdout: string;
  stderr: string;
  /** The program was not found. */
  missing?: boolean;
  /** Where the program was found and what ran. */
  program?: string;
  source?: "bundled" | "env" | "path" | "addon";
}

/** What a backend hands back for a job: each step's output and the job's output files. */
export interface EmRun {
  steps: EmStepResult[];
  outputs: Record<string, string>;
  durationMs?: number;
  cancelled?: boolean;
}

export interface EmPoint {
  fGhz: number;
  /** Series inductance, nH: Im Z / ω. */
  lNh: number;
  /** Series resistance, Ω: Re Z. */
  rOhm: number;
  /** Im Z / Re Z. */
  q: number;
}

export interface EmPortResult {
  name: string;
  plus: string;
  minus: string;
  /** The series impedance between the two pins (FastHenry's, no capacitance), per frequency. */
  points: EmPoint[];
  /** At the lowest frequency. */
  lNh: number;
  rOhm: number;
  peakQ: number;
  peakQGhz: number;
  /**
   * With the substrate capacitance: driven at `plus` with `minus` grounded and the other pins
   * open, as an inductor is measured. The self-resonance is where its reactance turns capacitive: in
   * the sweep, or estimated from L and the capacitance at `plus` when the sweep stops below it.
   */
  singleEnded?: { points: { fGhz: number; lNh: number; q: number }[]; peakQ: number; peakQGhz: number; srfGhz: number | null; srfFrom: "sweep" | "estimate" | null };
}

export interface EmReport {
  ok: boolean;
  status: "ok" | "missing" | "failed" | "cancelled" | "manual";
  solver: EmJob["solver"];
  cell: string;
  summary: string;
  /** What to do next when it did not work. */
  fix?: string;
  /** The tail of the programs' output. */
  log: string;
  ports: EmPortResult[];
  /** The Touchstone ports, in order: pin names. */
  terminals: string[];
  /** The capacitance to ground at each pin (oxide and shield, fF) put into the network; empty when left out. */
  substrateCFf: Record<string, number>;
  /** The shunts (oxide in series with the silicon) and the capacitance between the pins put into the network. */
  substrateNetwork?: Record<string, EmShunt>;
  pinCapsFf?: { a: string; b: string; cFf: number }[];
  touchstone?: TouchstoneData;
  /** The network as a Touchstone file (`touchstoneName`), its ports referred to ground. */
  touchstoneText?: string;
  touchstoneName?: string;
  /** Largest singular value of S over the sweep (≤ 1 when passive). */
  maxSigma?: number;
  passive?: boolean;
  /** The SPICE model and the `sparam` part that holds it. */
  model?: EmCellModel;
  /** FastHenry's own output file, as written. */
  raw?: string;
  durationMs?: number;
  notes: string[];
}

export interface ReadEmOptions {
  /** Put the substrate capacitance at each pin (default true when the job has it). */
  substrateC?: boolean;
  /** Fit the SPICE model (default true). */
  model?: boolean;
  /** Poles per decade of the fit (default: the fewest of 3, 4, 5, 6, 8 that fit within 2 %). */
  polesPerDecade?: number;
}

const c = (re: number, im = 0): Complex => ({ re, im });
const add = (a: Complex, b: Complex) => c(a.re + b.re, a.im + b.im);
const mul = (a: Complex, b: Complex) => c(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re);
const inv1 = (a: Complex) => {
  const d = a.re * a.re + a.im * a.im;
  return c(a.re / d, -a.im / d);
};
const matmul = (a: Complex[][], b: Complex[][]) => a.map((row) => b[0].map((_, j) => row.reduce((s, x, k) => add(s, mul(x, b[k][j])), c(0))));

/** What the network adds to FastHenry's series impedance: shunts to ground at the pins and capacitors between them. */
export interface NetworkExtras {
  /** At a pin: the oxide in series with the silicon (R_sub ∥ C_sub), and a shield's capacitance (fF, Ω). */
  shunts?: Record<string, EmShunt>;
  /** Between two pins, fF. */
  caps?: { a: string; b: string; cFf: number }[];
}

/**
 * The admittance between the pins, each referred to ground: Y = Aᵀ Z⁻¹ A, where row k of A is
 * +1 at port k's `plus` pin and −1 at its `minus` pin, plus jωC at each pin (`cF`, F), the
 * oxide + substrate shunt at each pin and the capacitors between pins (`extra`).
 */
export function terminalAdmittance(z: Complex[][], ports: { plus: string; minus: string }[], terminals: string[], fHz: number, cF: Record<string, number> = {}, extra: NetworkExtras = {}): Complex[][] {
  const n = terminals.length;
  const yp = invertComplex(z);
  const a = ports.map((p) => terminals.map((t) => c(t === p.plus ? 1 : t === p.minus ? -1 : 0)));
  const at = terminals.map((_, i) => ports.map((_, k) => a[k][i]));
  const y = matmul(matmul(at, yp), a);
  const w = 2 * Math.PI * fHz;
  for (let i = 0; i < n; i++) y[i][i] = add(y[i][i], c(0, w * (cF[terminals[i]] ?? 0)));
  for (const [pin, sh] of Object.entries(extra.shunts ?? {})) {
    const i = terminals.indexOf(pin);
    if (i < 0) continue;
    const ys = shuntAdmittance({ cOx: sh.cOxFf * 1e-15, cSub: sh.cSubFf * 1e-15, gSub: Number.isFinite(sh.rSubOhm) && sh.rSubOhm > 0 ? 1 / sh.rSubOhm : 0 }, w);
    y[i][i] = add(y[i][i], c(ys.re, ys.im + w * sh.cShieldFf * 1e-15));
  }
  for (const cap of extra.caps ?? []) {
    const i = terminals.indexOf(cap.a), j = terminals.indexOf(cap.b);
    if (i < 0 || j < 0 || i === j) continue;
    const yc = w * cap.cFf * 1e-15;
    y[i][i] = add(y[i][i], c(0, yc));
    y[j][j] = add(y[j][j], c(0, yc));
    y[i][j] = add(y[i][j], c(0, -yc));
    y[j][i] = add(y[j][i], c(0, -yc));
  }
  return y;
}

/** S = (I + z0·Y)⁻¹ (I − z0·Y). */
export function admittanceToS(y: Complex[][], z0 = 50): Complex[][] {
  const n = y.length;
  const id = (i: number, j: number) => (i === j ? 1 : 0);
  const plus = y.map((row, i) => row.map((v, j) => c(id(i, j) + z0 * v.re, z0 * v.im)));
  const minus = y.map((row, i) => row.map((v, j) => c(id(i, j) - z0 * v.re, -z0 * v.im)));
  return matmul(invertComplex(plus), minus);
}

/**
 * FastHenry's impedances as the network between a job's pins (Touchstone S, ports = `job.terminals`):
 * with `extra`, the shunts take the place of a plain capacitance at the pins they name.
 */
export function fastHenryNetwork(fh: FastHenryImpedance, job: Pick<EmJob, "ports" | "terminals" | "z0" | "cell">, cFf: Record<string, number> = {}, extra: NetworkExtras = {}): { touchstone: TouchstoneData; y: Complex[][][] } {
  if (fh.z[0].length !== job.ports.length) throw new Error(`FastHenry wrote ${fh.z[0].length} port${fh.z[0].length === 1 ? "" : "s"} but the job has ${job.ports.length}. The Zc.mat is from another deck: run the job again.`);
  const cF = Object.fromEntries(Object.entries(cFf).filter(([k]) => !extra.shunts?.[k]).map(([k, v]) => [k, v * 1e-15]));
  const y = fh.z.map((z, i) => terminalAdmittance(z, job.ports, job.terminals, fh.freq[i], cF, extra));
  const sh = extra.shunts ?? {};
  const comments = [
    `${job.cell}: FastHenry, written by Latchworks`,
    ...job.terminals.map((t, i) => `port ${i + 1}: pin ${t}, referred to ground`),
    Object.keys(sh).length
      ? `shunts from the RLCK extraction (oxide in series with R_sub || C_sub, and shield): ${job.terminals.map((t) => (sh[t] ? `${t} Cox ${sh[t].cOxFf.toFixed(2)} fF, Csub ${sh[t].cSubFf.toFixed(2)} fF, Rsub ${Number.isFinite(sh[t].rSubOhm) ? sh[t].rSubOhm.toFixed(1) : "inf"} ohm, Cshield ${sh[t].cShieldFf.toFixed(2)} fF` : `${t} none`)).join("; ")}`
      : Object.keys(cFf).length ? `substrate capacitance from the RLCK extraction: ${job.terminals.map((t) => `${t} ${(cFf[t] ?? 0).toFixed(2)} fF`).join(", ")}` : "no substrate capacitance (FastHenry's series impedance only)",
    ...(extra.caps?.length ? [`capacitance between the pins (inter-turn and underpass): ${extra.caps.map((q) => `${q.a}-${q.b} ${q.cFf.toFixed(2)} fF`).join(", ")}`] : []),
  ];
  return { touchstone: { version: "1.1", ports: job.terminals.length, parameter: "S", z0: job.z0, freq: [...fh.freq], matrix: y.map((m) => admittanceToS(m, job.z0)), comments, freqUnit: "GHZ", format: "RI" }, y };
}

/**
 * The network at 0 Hz: each port's conductor as its DC resistance, solved from the deck's own
 * segments (`fastHenryDeckDc`: length over σ·w·h, the via links included) when the job carries
 * the deck, else the lowest frequency's resistance (a little above DC by the skin effect); and no
 * shunt (the oxide blocks DC). As S referred to the job's z0.
 */
export function fastHenryDc(fh: FastHenryImpedance, job: Pick<EmJob, "ports" | "terminals" | "z0"> & { files?: EmJob["files"] }): Complex[][] {
  const deck = job.files?.find((f) => f.name.endsWith(".inp"));
  const exact = deck ? fastHenryDeckDc(deck.content) : null;
  const r = exact && exact.ports.length === fh.z[0].length ? exact.r.map((row) => row.map((v) => c(v, 0))) : fh.z[0].map((row) => row.map((v) => c(v.re, 0)));
  return admittanceToS(terminalAdmittance(r, job.ports, job.terminals, 0), job.z0);
}

/**
 * The DC resistance matrix between a FastHenry deck's `.external` ports, by nodal analysis of its
 * segments (R = length / (σ·w·h); `.units`, `.default` and `.equiv` honoured; conductors with
 * no port, such as a guard ring's shorted mesh, carry no DC current). R[i][j] is the voltage at
 * port i for a unit current into port j, with every other port open. Null when the deck cannot be
 * read or a port's two nodes are not joined.
 */
export function fastHenryDeckDc(inp: string): { ports: string[]; r: number[][] } | null {
  const scale: Record<string, number> = { km: 1e3, m: 1, cm: 1e-2, mm: 1e-3, um: 1e-6, in: 0.0254, mils: 2.54e-5 };
  let unit = 1;
  const def: Record<string, number> = {};
  const nodes = new Map<string, [number, number, number]>();
  const parent = new Map<string, string>();
  const find = (n: string): string => {
    let r = n;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
    return r;
  };
  const segs: { a: string; b: string; g: number }[] = [];
  const ports: { name: string; a: string; b: string }[] = [];
  // Continuation lines start with "+".
  const lines: string[] = [];
  for (const raw of inp.split(/\r?\n/)) {
    const l = raw.replace(/\s+$/, "");
    if (/^\s*\+/.test(l) && lines.length) lines[lines.length - 1] += " " + l.replace(/^\s*\+/, "");
    else lines.push(l);
  }
  const kv = (words: string[]) => Object.fromEntries(words.filter((w) => w.includes("=")).map((w) => { const [k, v] = w.split("="); return [k.toLowerCase(), Number(v)]; }));
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith("*")) continue;
    const words = t.split(/\s+/);
    const head = words[0].toLowerCase();
    if (head === ".units") unit = scale[(words[1] ?? "m").toLowerCase()] ?? 1;
    else if (head === ".default") Object.assign(def, kv(words.slice(1)));
    else if (head === ".equiv") for (const n of words.slice(2)) parent.set(find(n.toLowerCase()), find(words[1].toLowerCase()));
    else if (head === ".external") ports.push({ name: words[3] ?? `port${ports.length + 1}`, a: words[1].toLowerCase(), b: words[2].toLowerCase() });
    else if (head === ".end" || head.startsWith(".")) continue;
    else if (head.startsWith("n")) {
      const p = { ...def, ...kv(words.slice(1)) };
      nodes.set(head, [(p.x ?? 0) * unit, (p.y ?? 0) * unit, (p.z ?? 0) * unit]);
    } else if (head.startsWith("e")) {
      const p = { ...def, ...kv(words.slice(3)) };
      const a = nodes.get(words[1].toLowerCase()), b = nodes.get(words[2].toLowerCase());
      // σ is per the deck's length unit: S/unit.
      const sigma = (p.sigma ?? (p.rho ? 1 / p.rho : NaN)) / unit;
      const w = (p.w ?? NaN) * unit, h = (p.h ?? NaN) * unit;
      if (!a || !b || !(sigma > 0 && w > 0 && h > 0)) return null;
      const len = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      segs.push({ a: words[1].toLowerCase(), b: words[2].toLowerCase(), g: len > 0 ? (sigma * w * h) / len : 1e12 });
    }
  }
  if (!ports.length) return null;
  // Nodes merged by .equiv, then numbered; one node of each conductor held at 0 V.
  const id = new Map<string, number>();
  const at = (n: string) => {
    const r = find(n);
    if (!id.has(r)) id.set(r, id.size);
    return id.get(r)!;
  };
  for (const s0 of segs) (at(s0.a), at(s0.b));
  for (const p of ports) (at(p.a), at(p.b));
  const n = id.size;
  const comp = Array.from({ length: n }, (_, i) => i);
  const root = (i: number): number => (comp[i] === i ? i : (comp[i] = root(comp[i])));
  for (const s0 of segs) comp[root(at(s0.a))] = root(at(s0.b));
  for (const p of ports) if (root(at(p.a)) !== root(at(p.b))) return null;
  const G = Array.from({ length: n }, () => new Float64Array(n));
  for (const s0 of segs) {
    const i = at(s0.a), j = at(s0.b);
    if (i === j) continue;
    G[i][i] += s0.g;
    G[j][j] += s0.g;
    G[i][j] -= s0.g;
    G[j][i] -= s0.g;
  }
  const fixed = new Set<number>();
  for (let i = 0; i < n; i++) if (root(i) === i) fixed.add(i);
  const free = [...Array(n).keys()].filter((i) => !fixed.has(i));
  const idx = new Map(free.map((k, i) => [k, i]));
  const m = free.length;
  // Dense LU of the reduced conductance matrix (decks are a few thousand nodes at most).
  const A = free.map((r) => Float64Array.from(free, (col) => G[r][col]));
  const perm = [...Array(m).keys()];
  for (let k = 0; k < m; k++) {
    let p = k;
    for (let i = k + 1; i < m; i++) if (Math.abs(A[i][k]) > Math.abs(A[p][k])) p = i;
    if (Math.abs(A[p][k]) < 1e-300) return null;
    [A[k], A[p]] = [A[p], A[k]];
    [perm[k], perm[p]] = [perm[p], perm[k]];
    for (let i = k + 1; i < m; i++) {
      const f = (A[i][k] /= A[k][k]);
      if (f) for (let j = k + 1; j < m; j++) A[i][j] -= f * A[k][j];
    }
  }
  const solve = (b: Float64Array) => {
    const x = Float64Array.from(perm, (pi) => b[pi]);
    for (let i = 0; i < m; i++) for (let j = 0; j < i; j++) x[i] -= A[i][j] * x[j];
    for (let i = m - 1; i >= 0; i--) {
      for (let j = i + 1; j < m; j++) x[i] -= A[i][j] * x[j];
      x[i] /= A[i][i];
    }
    return x;
  };
  const v = (x: Float64Array, node: number) => (idx.has(node) ? x[idx.get(node)!] : 0);
  const r = ports.map(() => new Array<number>(ports.length).fill(0));
  ports.forEach((pj, j) => {
    const b = new Float64Array(m);
    const a = at(pj.a), bb = at(pj.b);
    if (idx.has(a)) b[idx.get(a)!] += 1;
    if (idx.has(bb)) b[idx.get(bb)!] -= 1;
    const x = solve(b);
    ports.forEach((pi, i) => (r[i][j] = v(x, at(pi.a)) - v(x, at(pi.b))));
  });
  return { ports: ports.map((p) => p.name), r };
}

/** How a FastHenry-calibrated RLCK model matches the run, per port. */
export interface RfCalibration {
  fGhz: number;
  ports: { port: string; plus: string; minus: string; branch: string | null; rDcOhm: number | null; lNh: number; rOhm: number; modelLNh: number; modelROhm: number }[];
  /** Largest |error| of the model's series L and R against FastHenry over the whole sweep, as a fraction. */
  maxLError: number;
  maxRError: number;
}

/**
 * A physical model of an inductor or line from a FastHenry run: the RLCK extraction
 * (core/pex-rf.ts) with each branch's L, DC R (the deck's own, `fastHenryDeckDc`) and R at the
 * sweep's centre set to what FastHenry solved, so its series impedance follows the field
 * solution, while the skin-effect ladder, the oxide and substrate shunts, the inter-turn
 * capacitance and the eddy loops stay. Unlike the S-parameter fit it is made of real R, L, C and
 * K elements: its resistors make thermal noise (an LNA's NF sees the coil's loss), it is passive
 * by construction and exact at DC. A FastHenry port whose two pins are not one branch's (a
 * centre-tapped coil driven p to n) is left as extracted, with a note.
 */
export function calibrateRfToFastHenry(layout: LayoutCell, pdk: Pdk, fh: FastHenryImpedance, job: Pick<EmJob, "ports" | "files">, opts: { fGhz?: number; subcktName?: string; sections?: number } = {}): RfParasitics & { calibration: RfCalibration } {
  const freqs = fh.freq;
  const want = (opts.fGhz ?? Math.sqrt(freqs[0] * freqs[freqs.length - 1]) / 1e9) * 1e9;
  const fi = freqs.reduce((best, f, i) => (Math.abs(Math.log(f / want)) < Math.abs(Math.log(freqs[best] / want)) ? i : best), 0);
  const f0 = freqs[fi], w0 = 2 * Math.PI * f0;
  const deck = job.files?.find((f) => f.name.endsWith(".inp"));
  const dc = deck ? fastHenryDeckDc(deck.content) : null;
  const rowOf = (name: string, k: number) => {
    const i = fh.ports.findIndex((p) => p.name.toLowerCase() === name.toLowerCase());
    return i >= 0 ? i : k;
  };
  const base = { fGhz: f0 / 1e9, ...(opts.subcktName ? { subcktName: opts.subcktName } : {}) };
  let x = extractRfParasitics(layout, pdk, base);
  const branchOf = (xx: RfParasitics, a: string, b: string) => xx.branches.find((q) => (q.from === a && q.to === b) || (q.from === b && q.to === a));
  const targets = job.ports.map((p, k) => {
    const row = rowOf(p.name, k);
    const dcRow = dc ? dc.ports.findIndex((n) => n.toLowerCase() === p.name.toLowerCase()) : -1;
    return { p, row, rDc: dcRow >= 0 ? dc!.r[dcRow][dcRow] : fh.z[0][row][row].re };
  });
  const series = (xx: RfParasitics) => ({ ...xx.network, shunts: [], caps: [] });
  const values: Record<string, { ladder: SkinLadder }> = {};
  // The port sees the branch plus what the eddy loops and couplings add (Δ). Fit the branch's
  // RL ladder to FastHenry minus Δ over the whole sweep, then again with the new branch in place.
  for (let it = 0; it < 3; it++) {
    let changed = false;
    for (const t of targets) {
      const b = branchOf(x, t.p.plus, t.p.minus);
      const e = b && x.network.inductors.find((q) => q.name === b.name);
      if (!b || !e?.skin) continue;
      const target = freqs.map((f, i) => {
        const w = 2 * Math.PI * f;
        const zn = rfNetworkImpedance(series(x), f, t.p.plus, t.p.minus), zb = skinLadderImpedance(e.skin!, w);
        const zf = fh.z[i][t.row][t.row];
        return { re: zf.re - (zn.re - zb.re), im: zf.im - (zn.im - zb.im) };
      });
      values[`${b.from}\u0000${b.to}`] = { ladder: fitSkinLadder(freqs, target, t.rDc, opts.sections ?? 4) };
      changed = true;
    }
    if (!changed) break;
    x = extractRfParasitics(layout, pdk, { ...base, branchValues: values });
  }
  let maxL = 0, maxR = 0;
  const ports = targets.map((t) => {
    const b = branchOf(x, t.p.plus, t.p.minus);
    if (b) for (const [i, f] of freqs.entries()) {
      const zf = fh.z[i][t.row][t.row], zm = rfNetworkImpedance(series(x), f, t.p.plus, t.p.minus);
      maxL = Math.max(maxL, Math.abs(zm.im / zf.im - 1));
      maxR = Math.max(maxR, Math.abs(zm.re / zf.re - 1));
    }
    const zf = fh.z[fi][t.row][t.row], zm = rfNetworkImpedance(series(x), f0, t.p.plus, t.p.minus);
    return { port: t.p.name, plus: t.p.plus, minus: t.p.minus, branch: b?.name ?? null, rDcOhm: b ? t.rDc : null, lNh: (zf.im / w0) * 1e9, rOhm: zf.re, modelLNh: (zm.im / w0) * 1e9, modelROhm: zm.re };
  });
  const loose = ports.filter((p) => !p.branch);
  const fit = ports.length > loose.length;
  const notes = [
    ...(fit ? [`Fitted to FastHenry: each branch an RL ladder (DC R from the deck's own segments, ${opts.sections ?? 4} skin and proximity sections) with the eddy loops in place; the series L is within ${(maxL * 100).toFixed(1)} % and R within ${(maxR * 100).toFixed(1)} % of FastHenry over ${(freqs[0] / 1e9).toPrecision(3)}–${(freqs[freqs.length - 1] / 1e9).toPrecision(3)} GHz. The shunts and the inter-turn C are the extraction's.`] : []),
    ...(loose.length ? [`${loose.map((p) => `${p.port} (${p.plus}–${p.minus})`).join(", ")} spans more than one branch, so it is left as extracted; compare its curve with FastHenry's before trusting it.`] : []),
    ...x.notes,
  ];
  return { ...x, notes, calibration: { fGhz: f0 / 1e9, ports, maxLError: maxL, maxRError: maxR } };
}

/**
 * An RL ladder rDc + jωL_main + Σ (R_k ∥ jωL_k) through `z` (one complex impedance per
 * frequency, Hz), with rDc fixed: the corners 1/τ_k are spread log-evenly over the sweep and
 * L_main and each R_k (≥ 0, so the ladder is passive) come from non-negative least squares on
 * the relative error of R and X.
 */
export function fitSkinLadder(freqs: number[], z: Complex[], rDc: number, sections = 4): SkinLadder {
  const lo = freqs[0] > 0 ? freqs[0] : freqs[1] ?? 1e8, hi = freqs[freqs.length - 1];
  const corners = Array.from({ length: sections }, (_, k) => 2 * Math.PI * lo * Math.pow((hi * 2) / lo, (k + 0.5) / sections));
  // Unknowns: L_main, then R_k (L_k = R_k / ω_k). Rows: Re and Im at each frequency, each over its own size.
  const A: number[][] = [], b: number[] = [];
  freqs.forEach((f, i) => {
    if (!(f > 0)) return;
    const w = 2 * Math.PI * f;
    const sr = Math.max(Math.abs(z[i].re), 1e-9), sx = Math.max(Math.abs(z[i].im), 1e-9);
    A.push([0, ...corners.map((wk) => (w * w) / (w * w + wk * wk) / sr)]);
    b.push((z[i].re - rDc) / sr);
    A.push([w / sx, ...corners.map((wk) => (w * wk) / (w * w + wk * wk) / sx)]);
    b.push(z[i].im / sx);
  });
  const x = nnls(A, b);
  return { rDc, lMain: x[0], sections: corners.map((wk, k) => ({ r: x[k + 1], l: x[k + 1] / wk })).filter((s) => s.r > 1e-9) };
}

/** Lawson–Hanson non-negative least squares: min |Ax − b| with x ≥ 0 (small dense problems). */
function nnls(A: number[][], b: number[]): number[] {
  const n = A[0]?.length ?? 0;
  const x = new Array<number>(n).fill(0);
  const passive = new Set<number>();
  const lsq = (cols: number[]) => {
    // Normal equations on the chosen columns.
    const m = cols.length;
    const M = cols.map((i) => cols.map((j) => A.reduce((s, r) => s + r[i] * r[j], 0)));
    const v = cols.map((i) => A.reduce((s, r, k) => s + r[i] * b[k], 0));
    for (let k = 0; k < m; k++) {
      let p = k;
      for (let i = k + 1; i < m; i++) if (Math.abs(M[i][k]) > Math.abs(M[p][k])) p = i;
      [M[k], M[p]] = [M[p], M[k]];
      [v[k], v[p]] = [v[p], v[k]];
      if (Math.abs(M[k][k]) < 1e-300) continue;
      for (let i = k + 1; i < m; i++) {
        const f = M[i][k] / M[k][k];
        for (let j = k; j < m; j++) M[i][j] -= f * M[k][j];
        v[i] -= f * v[k];
      }
    }
    const out = new Array<number>(m).fill(0);
    for (let i = m - 1; i >= 0; i--) {
      let s = v[i];
      for (let j = i + 1; j < m; j++) s -= M[i][j] * out[j];
      out[i] = Math.abs(M[i][i]) < 1e-300 ? 0 : s / M[i][i];
    }
    return out;
  };
  for (let outer = 0; outer < 3 * n; outer++) {
    const r = b.map((bk, k) => bk - A[k].reduce((s, a, j) => s + a * x[j], 0));
    const wv = Array.from({ length: n }, (_, j) => A.reduce((s, row, k) => s + row[j] * r[k], 0));
    let t = -1;
    for (let j = 0; j < n; j++) if (!passive.has(j) && wv[j] > 1e-12 && (t < 0 || wv[j] > wv[t])) t = j;
    if (t < 0) break;
    passive.add(t);
    for (let inner = 0; inner < 3 * n; inner++) {
      const cols = [...passive].sort((p, q) => p - q);
      const z = lsq(cols);
      if (z.every((v) => v > 0)) {
        for (const j of cols) x[j] = z[cols.indexOf(j)];
        break;
      }
      let alpha = 1;
      cols.forEach((j, k) => {
        if (z[k] <= 0) alpha = Math.min(alpha, x[j] / Math.max(x[j] - z[k], 1e-300));
      });
      cols.forEach((j, k) => {
        x[j] += alpha * (z[k] - x[j]);
        if (x[j] <= 1e-15) {
          x[j] = 0;
          passive.delete(j);
        }
      });
    }
  }
  return x;
}

/** The Touchstone data with a point at 0 Hz in front (unless it starts there). */
export function withDcPoint(ts: TouchstoneData, sDc: Complex[][]): TouchstoneData {
  if (ts.freq[0] === 0) return ts;
  return { ...ts, freq: [0, ...ts.freq], matrix: [sDc, ...ts.matrix], comments: [...(ts.comments ?? []), "0 Hz: each branch's resistance, no shunt (added for the model fit)"] };
}

/**
 * The impedance at pin `i` with pin `j` grounded and every other pin open: Z of the network
 * left when `j`'s row and column leave Y. Falls back to 1/Y_ii (the others grounded too) when
 * an open pin floats with nothing to ground.
 */
export function drivenImpedance(y: Complex[][], i: number, j: number): Complex {
  const keep = y.map((_, k) => k).filter((k) => k !== j);
  try {
    const zr = invertComplex(keep.map((r) => keep.map((col) => y[r][col])));
    const at = keep.indexOf(i);
    return zr[at][at];
  } catch {
    return inv1(y[i][i]);
  }
}

/** Where a sampled curve first crosses zero going down, interpolated; null when it does not. */
function firstDownCrossing(x: number[], v: number[]): number | null {
  for (let i = 1; i < v.length; i++) if (v[i - 1] > 0 && v[i] <= 0) return x[i - 1] + ((x[i] - x[i - 1]) * v[i - 1]) / (v[i - 1] - v[i]);
  return null;
}

const tail = (s: string, n = 40) => s.split(/\r?\n/).filter((l) => l.trim()).slice(-n).join("\n");

/** Reads a backend's run of an EM job back: the per-port curves, the network, its passivity and the SPICE model. Never throws. */
export function readEmRun(job: EmJob, run: EmRun, opts: ReadEmOptions = {}): EmReport {
  const label = job.solver === "fasthenry" ? "FastHenry" : job.solver === "openems" ? "openEMS" : "Palace";
  const log = tail(run.steps.map((s) => `${s.stdout}\n${s.stderr}`).join("\n"));
  const base = { solver: job.solver, cell: job.cell, log, ports: [], terminals: job.terminals, substrateCFf: {}, notes: [...job.notes], ...(run.durationMs !== undefined ? { durationMs: run.durationMs } : {}) };
  const info = EM_TOOL_INFO[(job.steps[0]?.tool ?? "fasthenry") as EmTool];
  if (!job.runnable) return { ...base, ok: false, status: "manual", summary: `The ${label} deck runs by hand: ${job.command.join(" ")} in its folder.`, fix: `Write the deck, run it, then load ${job.output} (Load result…). FastHenry runs here directly.` };
  if (run.cancelled || run.steps.some((s) => /^Cancelled\.?$/m.test(s.stderr) && s.code === null)) return { ...base, ok: false, status: "cancelled", summary: `${label} run of ${job.cell} cancelled.`, fix: "Run it again when you are ready." };
  const missing = run.steps.find((s) => s.missing);
  if (missing || !run.steps.length) {
    return {
      ...base, ok: false, status: "missing",
      summary: `${info.label} is not installed here, so ${job.cell} was not solved.`,
      fix: info.addon
        ? `Install the ${info.label} add-on (Tools → Add-ons, or \`latchworks addons install ${info.addon}\`), put \`${info.program}\` on PATH, or set ${info.env} to the program (${info.home}). Meanwhile, write the deck and run it elsewhere.`
        : `Run \`npm run setup\` (it installs the bundled ${info.label} where one is published), put \`${info.program}\` on PATH, or set ${info.env} to the program (${info.home}). Meanwhile, write the deck and run it elsewhere.`,
    };
  }
  const bad = run.steps.find((s) => s.code !== 0);
  const text = run.outputs[job.output];
  if (bad || text === undefined) {
    return {
      ...base, ok: false, status: "failed",
      summary: bad ? `${info.label} stopped with ${bad.code === null ? "no exit code" : `exit code ${bad.code}`} on ${job.cell}${text === undefined ? ` and left no ${job.output}` : ""}.` : `${info.label} finished but left no ${job.output}.`,
      fix: `Read the log below; write the deck and run \`${job.command.join(" ")}\` in its folder to see the whole output.`,
    };
  }
  if (job.solver === "openems") return readOpenEmsRun(job, run, base, opts);
  try {
    const fh = parseFastHenryImpedance(text);
    const withC = (opts.substrateC ?? true) && (Object.values(job.substrateCFf).some((v) => v > 0) || !!job.pinCapsFf?.length);
    const cFf = withC ? job.substrateCFf : {};
    const extra: NetworkExtras = withC ? { ...(job.substrateNetwork ? { shunts: job.substrateNetwork } : {}), ...(job.pinCapsFf ? { caps: job.pinCapsFf } : {}) } : {};
    const { touchstone, y } = fastHenryNetwork(fh, job, cFf, extra);
    const ports: EmPortResult[] = job.ports.map((p, k) => {
      const points = fh.freq.map((f, i) => {
        const z = fh.z[i][k][k];
        return { fGhz: f / 1e9, lNh: (z.im / (2 * Math.PI * f)) * 1e9, rOhm: z.re, q: z.re > 0 ? z.im / z.re : Infinity };
      });
      const best = points.reduce((a, b) => (b.q > a.q ? b : a), points[0]);
      const r: EmPortResult = { name: p.name, plus: p.plus, minus: p.minus, points, lNh: points[0].lNh, rOhm: points[0].rOhm, peakQ: best.q, peakQGhz: best.fGhz };
      if (withC) {
        const ti = job.terminals.indexOf(p.plus), tj = job.terminals.indexOf(p.minus);
        const zse = fh.freq.map((_, i) => drivenImpedance(y[i], ti, tj));
        const se = fh.freq.map((f, i) => ({ fGhz: f / 1e9, lNh: (zse[i].im / (2 * Math.PI * f)) * 1e9, q: zse[i].re > 0 ? zse[i].im / zse[i].re : 0 }));
        const sePeak = se.reduce((a, b) => (b.q > a.q ? b : a), se[0]);
        // The resonance is where the susceptance −Im(1/Z) (smooth, unlike L) goes through zero.
        let srfGhz = firstDownCrossing(se.map((s) => s.fGhz), zse.map((z) => -inv1(z).im));
        let srfFrom: "sweep" | "estimate" | null = srfGhz === null ? null : "sweep";
        // At low frequency the shunt is the oxide (and shield) capacitance, with the pin capacitors across.
        const cPlus = ((cFf[p.plus] ?? 0) + (job.pinCapsFf ?? []).filter((q) => q.a === p.plus || q.b === p.plus).reduce((s0, q) => s0 + q.cFf, 0)) * 1e-15;
        // Above the sweep: L with the capacitance at the driven pin (and none else), the shunt's
        // capacitance taken at the resonance itself (the silicon under the oxide lowers it as f rises).
        const shP = extra.shunts?.[p.plus];
        const pinC = (job.pinCapsFf ?? []).filter((q) => q.a === p.plus || q.b === p.plus).reduce((s0, q) => s0 + q.cFf, 0) * 1e-15;
        const cAt = (fHz: number) => {
          if (!shP) return cPlus;
          const w = 2 * Math.PI * fHz;
          const ys = shuntAdmittance({ cOx: shP.cOxFf * 1e-15, cSub: shP.cSubFf * 1e-15, gSub: Number.isFinite(shP.rSubOhm) && shP.rSubOhm > 0 ? 1 / shP.rSubOhm : 0 }, w);
          return ys.im / w + shP.cShieldFf * 1e-15 + pinC;
        };
        let est: number | null = null;
        if (cPlus > 0 && r.lNh > 0) {
          let fe = 1 / (2 * Math.PI * Math.sqrt(r.lNh * 1e-9 * cPlus));
          for (let k = 0; k < 30; k++) fe = 1 / (2 * Math.PI * Math.sqrt(r.lNh * 1e-9 * Math.max(cAt(fe), 1e-18)));
          est = fe / 1e9;
        }
        if (srfGhz === null && est !== null && est > fh.freq[fh.freq.length - 1] / 1e9) {
          srfGhz = est;
          srfFrom = "estimate";
        }
        r.singleEnded = { points: se, peakQ: sePeak.q, peakQGhz: sePeak.fGhz, srfGhz, srfFrom };
      }
      return r;
    });
    const pass = checkTouchstonePassivity(touchstone, 1e-6);
    const name = `${job.cell.replace(/[^A-Za-z0-9_]/g, "_") || "em"}_fasthenry.s${touchstone.ports}p`;
    const touchstoneText = formatTouchstone(touchstone, { format: "RI", freqUnit: "GHZ" });
    let model: EmCellModel | undefined;
    const notes = [...base.notes];
    if (opts.model ?? true) {
      try {
        // The fewest poles per decade that fit within 2 % (a coil's S has resonances a sparse fit misses).
        // The model is fitted with the network at DC too (each branch its resistance, no shunt
        // through the oxide), so it carries a bias current the way the coil does: fitted from the
        // sweep alone it is free below it, and may leak to ground.
        const fitTs = withDcPoint(touchstone, fastHenryDc(fh, job));
        for (const ppd of opts.polesPerDecade ? [opts.polesPerDecade] : [3, 4, 5, 6, 8]) {
          const m = emTouchstoneToCellModel(fitTs, job.cell, { polesPerDecade: ppd });
          if (!model || m.maxError < model.maxError) model = m;
          if (m.maxError <= 0.02) break;
        }
      } catch (e) {
        notes.push(`The SPICE model could not be fitted (${(e as Error).message}); the Touchstone file is still good for an sparam part.`);
      }
    }
    const pin = (t: string, i: number) => `p${i + 1} = ${t}`;
    const lines = ports.map((p) => {
      const se = p.singleEnded;
      const srf = se?.srfGhz ? `, SRF ${se.srfGhz.toFixed(2)} GHz${se.srfFrom === "estimate" ? " (estimated, above the sweep)" : ""}` : "";
      const top = p.points[p.points.length - 1].fGhz;
      const q = (v: number, at: number) => (at >= top ? `Q ${v.toFixed(1)} rising at the sweep's end (${fmtGhz(at)}; sweep higher for its peak)` : `Q peak ${v.toFixed(1)} at ${fmtGhz(at)}`);
      return `${p.plus}→${p.minus}: L ${p.lNh.toFixed(3)} nH, R ${p.rOhm.toFixed(3)} Ω at ${fmtGhz(p.points[0].fGhz)}, ${q(p.peakQ, p.peakQGhz)}${se ? ` (single-ended ${q(se.peakQ, se.peakQGhz)})` : ""}${srf}`;
    });
    const summary = `FastHenry solved ${job.cell}: ${lines.join("; ")}. ${touchstone.ports}-port network (${job.terminals.map(pin).join(", ")}), ${pass.passive ? "passive" : `NOT passive (|S| up to ${pass.maxSigma.toFixed(4)})`}.`;
    return {
      ...base, ok: pass.passive, status: pass.passive ? "ok" : "failed", summary, ports, substrateCFf: cFf, ...(extra.shunts ? { substrateNetwork: extra.shunts } : {}), ...(extra.caps ? { pinCapsFf: extra.caps } : {}),
      touchstone, touchstoneText, touchstoneName: name, maxSigma: pass.maxSigma, passive: pass.passive,
      ...(model ? { model } : {}), raw: text, notes,
      ...(pass.passive ? {} : { fix: "A quasi-static solve is passive by construction: check the deck's segments (overlaps, zero widths) and run it again." }),
    };
  } catch (e) {
    return { ...base, ok: false, status: "failed", summary: `${job.output} from ${info.label} could not be read: ${(e as Error).message}`, fix: "Run the job again; if it fails again, write the deck and run it by hand to see FastHenry's whole output." };
  }
}

/**
 * Z = D(I + S)(I − S)⁻¹D with D = diag(√z0ᵢ): each port's impedance with the other ports open, for
 * one reference impedance or one per port (the power waves a = (V + z0·I)/2√z0 openEMS measures).
 */
export function sToZ(s: Complex[][], z0: number | number[] = 50): Complex[][] {
  const id = (i: number, j: number) => (i === j ? 1 : 0);
  const r = (i: number) => (Array.isArray(z0) ? z0[i] : z0);
  const plus = s.map((row, i) => row.map((v, j) => c(id(i, j) + v.re, v.im)));
  const minus = s.map((row, i) => row.map((v, j) => c(id(i, j) - v.re, -v.im)));
  return matmul(plus, invertComplex(minus)).map((row, i) => row.map((v, j) => {
    const k = Math.sqrt(r(i) * r(j));
    return c(k * v.re, k * v.im);
  }));
}

/** An openEMS run read back: S from the port probes, each port's self impedance, the network and its model. */
function readOpenEmsRun(job: EmJob, run: EmRun, base: Omit<EmReport, "ok" | "status" | "summary">, opts: ReadEmOptions): EmReport {
  try {
    const points = job.points ?? 101;
    const freqs = linearFrequencies(job.fStartGhz * 1e9, job.fStopGhz * 1e9, points).filter((f) => f > 0);
    const ports = job.ports.map((p, k) => ({ number: k + 1, z0: p.z0 ?? job.z0 }));
    const s = openEmsSParameters(ports, freqs, (e, k, kind) => run.outputs[probeName(e, k, kind)] ?? null);
    const comments = [`${job.cell}: openEMS (FDTD), written by Latchworks`, ...job.ports.map((p, i) => `port ${i + 1}: ${p.plus} to ${p.minus === "ground" ? "the on-chip ground" : p.minus}`)];
    // Each port's waves are against its own z0: Z from those, and the file's S against the job's one z0.
    const z0s = ports.map((p) => p.z0);
    const z = s.map((m) => sToZ(m, z0s));
    const mixed = z0s.some((v) => v !== job.z0);
    if (mixed) comments.push(`measured against ${z0s.join(", ")} ohm per port, renormalised to ${job.z0} ohm`);
    // A port between two pins: the network between the pins, each referred to ground, as FastHenry's.
    const floating = job.ports.some((p) => p.minus !== "ground");
    const terminals = [...new Set([...job.terminals, ...job.ports.flatMap((p) => [p.plus, p.minus])].filter((t) => t !== "ground"))];
    if (floating) comments.push(...terminals.map((t, i) => `network port ${i + 1}: pin ${t}, referred to ground`));
    const matrix = floating ? z.map((m, i) => admittanceToS(terminalAdmittance(m, job.ports, terminals, freqs[i]), job.z0)) : mixed ? z.map((m) => zToS(m, job.z0)) : s;
    const touchstone: TouchstoneData = { version: "1.1", ports: floating ? terminals.length : ports.length, parameter: "S", z0: job.z0, freq: freqs, matrix, comments, freqUnit: "GHZ", format: "RI" };
    const portResults: EmPortResult[] = job.ports.map((p, k) => {
      const pts = freqs.map((f, i) => {
        const zk = z[i][k][k];
        return { fGhz: f / 1e9, lNh: (zk.im / (2 * Math.PI * f)) * 1e9, rOhm: zk.re, q: zk.re > 0 ? zk.im / zk.re : Infinity };
      });
      const finite = pts.filter((q) => Number.isFinite(q.q));
      const best = finite.length ? finite.reduce((a, b) => (b.q > a.q ? b : a)) : pts[0];
      const srf = firstDownCrossing(pts.map((q) => q.fGhz), z.map((m) => m[k][k].im));
      return {
        name: p.name, plus: p.plus, minus: p.minus, points: pts, lNh: pts[0].lNh, rOhm: pts[0].rOhm, peakQ: best.q, peakQGhz: best.fGhz,
        singleEnded: { points: pts.map(({ fGhz, lNh, q }) => ({ fGhz, lNh, q })), peakQ: best.q, peakQGhz: best.fGhz, srfGhz: srf, srfFrom: srf === null ? null : "sweep" },
      };
    });
    // FDTD is passive only to its numerical accuracy: allow 1 % over |S| = 1.
    const pass = checkTouchstonePassivity(touchstone, 0.01);
    const name = `${job.cell.replace(/[^A-Za-z0-9_]/g, "_") || "em"}_openems.s${touchstone.ports}p`;
    const touchstoneText = formatTouchstone(touchstone, { format: "RI", freqUnit: "GHZ" });
    const notes = [...base.notes];
    let model: EmCellModel | undefined;
    if (opts.model ?? true) {
      try {
        for (const ppd of opts.polesPerDecade ? [opts.polesPerDecade] : [3, 4, 5, 6, 8]) {
          const m = emTouchstoneToCellModel(touchstone, job.cell, { polesPerDecade: ppd });
          if (!model || m.maxError < model.maxError) model = m;
          if (m.maxError <= 0.02) break;
        }
      } catch (e) {
        notes.push(`The SPICE model could not be fitted (${(e as Error).message}); the Touchstone file is still good for an sparam part.`);
      }
    }
    const mag = (v: Complex) => Math.hypot(v.re, v.im);
    const lines = portResults.map((p, k) => `${p.name} (${p.plus}): |S${k + 1}${k + 1}| ${mag(s[0][k][k]).toFixed(3)} at ${fmtGhz(freqs[0])}, L ${p.lNh.toFixed(3)} nH, ${p.peakQGhz >= freqs[freqs.length - 1] ? "Q rising at the sweep's end:" : "Q peak"} ${Number.isFinite(p.peakQ) ? p.peakQ.toFixed(1) : "∞"} at ${fmtGhz(p.peakQGhz)}${p.singleEnded?.srfGhz ? `, SRF ${p.singleEnded.srfGhz.toFixed(2)} GHz` : ""}`);
    const summary = `openEMS solved ${job.cell}: ${lines.join("; ")}. ${touchstone.ports}-port network, ${pass.passive ? "passive" : `NOT passive (|S| up to ${pass.maxSigma.toFixed(4)})`}.`;
    return {
      ...base, ok: pass.passive, status: pass.passive ? "ok" : "failed", summary, ports: portResults, substrateCFf: {}, touchstone, touchstoneText, touchstoneName: name, maxSigma: pass.maxSigma, passive: pass.passive,
      ...(model ? { model } : {}), notes,
      ...(pass.passive ? {} : { fix: "The FDTD run ended before the energy decayed or the mesh is too coarse: lower the mesh step or raise the number of timesteps, and run it again." }),
    };
  } catch (e) {
    return { ...base, ok: false, status: "failed", summary: `The openEMS probes of ${job.cell} could not be read: ${(e as Error).message}`, fix: "Run the job again; if it fails again, write the deck and run openEMS on it by hand to see its whole output." };
  }
}

function fmtGhz(f: number): string {
  return f >= 1 ? `${Number(f.toPrecision(3))} GHz` : `${Number((f * 1000).toPrecision(3))} MHz`;
}

/** A report without its large texts and per-point curves trimmed to `maxPoints`, for JSON output (CLI, MCP). */
export function emReportJson(r: EmReport, maxPoints = 41): Record<string, unknown> {
  const pick = <T,>(a: T[]) => (a.length <= maxPoints ? a : Array.from({ length: maxPoints }, (_, i) => a[Math.round((i * (a.length - 1)) / (maxPoints - 1))]));
  return {
    ok: r.ok, status: r.status, solver: r.solver, cell: r.cell, summary: r.summary, ...(r.fix ? { fix: r.fix } : {}),
    terminals: r.terminals, substrateCFf: r.substrateCFf, passive: r.passive, maxSigma: r.maxSigma, touchstoneName: r.touchstoneName,
    ports: r.ports.map((p) => ({ ...p, points: pick(p.points), ...(p.singleEnded ? { singleEnded: { ...p.singleEnded, points: pick(p.singleEnded.points) } } : {}) })),
    ...(r.model ? { model: { subcktName: r.model.subcktName, ports: r.model.ports, passive: r.model.passive, maxError: r.model.maxError, warnings: r.model.warnings } } : {}),
    ...(r.durationMs !== undefined ? { durationMs: r.durationMs } : {}),
    notes: r.notes, ...(r.ok ? {} : { log: r.log }),
  };
}

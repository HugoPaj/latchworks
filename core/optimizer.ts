// Automated circuit sizing: bounded, deterministic, zero-dependency optimizers (Nelder-Mead
// simplex, Powell / coordinate line search, and a Latin-hypercube multi-start hybrid) that
// drive a circuit's specs feasible first, then optimize an objective (worst-case margin,
// power, area, gain...).
//
// Pure: runs in the UI (evaluating through `backend().simulate`) and in Node (through
// `runNgspice`). The Node-only helper `optimizeWithNgspice` loads the simulator lazily so this
// file never pulls Node modules into the browser bundle.

import type { Circuit, NetlistOptions } from "./netlist.ts";
import type { Pdk } from "./pdk.ts";

// ---------- public types ----------

export interface OptParam {
  /** Design variable name, or a label for a device parameter ("M1.w"). */
  name: string;
  min: number;
  max: number;
  initial: number;
  /** Grid the value snaps to (e.g. 0.005 µm manufacturing grid). */
  step?: number;
  /** "log" searches evenly in decades: right for widths, currents, resistors spanning a wide range. */
  scale?: "linear" | "log";
  /** "var": a design variable (cell/project `.param`). "deviceParam": a part parameter. */
  kind?: "var" | "deviceParam";
  /** deviceParam: the part's reference name (e.g. "M1"). */
  partRef?: string;
  /** deviceParam: the parameter key (e.g. "w", "l", "nf"). */
  paramKey?: string;
}

export interface OptSpecConstraint {
  /** Metric name, as returned by the evaluator. */
  name: string;
  min?: number;
  max?: number;
  /** Relative importance in the cost (default 1). */
  weight?: number;
}

export type OptObjectiveKind = "max-margin" | "min-value" | "max-value" | "feasibility";

export interface OptObjective {
  kind: OptObjectiveKind;
  /** Metric minimized / maximized by "min-value" / "max-value". */
  targetMetric?: string;
}

export type OptMethod = "nelder-mead" | "powell" | "hybrid";

export interface OptOptions {
  method?: OptMethod;
  /** Real (uncached) evaluations allowed; default 120. */
  maxEvals?: number;
  /** Convergence tolerance on the cost and on the simplex size in the unit cube; default 1e-4. */
  tol?: number;
  /** Hybrid: local searches started from the best Latin-hypercube samples; default 2. */
  restarts?: number;
  /** Seed of the deterministic random generator; default 1. */
  seed?: number;
  /** Called after every real evaluation. */
  onProgress?: (point: OptHistoryPoint, best: OptHistoryPoint, evaluations: number) => void;
  /** Checked before every evaluation; return true to stop and keep the best point so far. */
  shouldStop?: () => boolean;
}

/** What an evaluation returns: metric values (null when not measurable) and an optional error. */
export interface OptEvalResult {
  metrics: Record<string, number | null>;
  /** False when the simulation failed; the point is then treated as badly infeasible. */
  ok?: boolean;
  error?: string;
}

export type OptEvaluator = (
  values: Record<string, number>,
) => Promise<OptEvalResult | Record<string, number | null>> | OptEvalResult | Record<string, number | null>;

export interface OptMargin {
  name: string;
  value: number | null;
  /** Normalized: positive inside the limits, negative outside. */
  margin: number;
  pass: boolean;
}

export interface OptHistoryPoint {
  /** 1-based index of the real evaluation. */
  eval: number;
  values: Record<string, number>;
  metrics: Record<string, number | null>;
  margins: OptMargin[];
  /** Smallest normalized margin across constraints (Infinity when there are none). */
  worstMargin: number;
  feasible: boolean;
  /** Raw value of the objective metric (null for margin / feasibility objectives). */
  objective: number | null;
  cost: number;
  /** Cost of the best point (feasible first, then lowest cost) up to and including this evaluation. */
  bestCost: number;
  error?: string;
}

export interface OptResult {
  best: OptHistoryPoint;
  initial: OptHistoryPoint;
  history: OptHistoryPoint[];
  evaluations: number;
  converged: boolean;
  stopped: boolean;
  method: OptMethod;
  /** Plain-language summary. */
  message: string;
}

// ---------- deterministic randomness ----------

/** Small, fast, seedable PRNG (mulberry32): same seed, same sequence, on every platform. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0 || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `n` Latin-hypercube samples in the unit cube [0,1]^dim (one sample per stratum per axis). */
export function latinHypercube(n: number, dim: number, rng: () => number): number[][] {
  const cols: number[][] = [];
  for (let d = 0; d < dim; d++) {
    const perm = Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [perm[i], perm[j]] = [perm[j], perm[i]];
    }
    cols.push(perm.map((k) => (k + rng()) / n));
  }
  return Array.from({ length: n }, (_, i) => cols.map((c) => c[i]));
}

// ---------- parameter scaling ----------

const clamp01 = (u: number) => (u < 0 ? 0 : u > 1 ? 1 : Number.isFinite(u) ? u : 0.5);

function checkParam(p: OptParam): void {
  if (!(Number.isFinite(p.min) && Number.isFinite(p.max)) || !(p.max > p.min)) throw new Error(`${p.name}: the maximum must be above the minimum`);
  if (p.scale === "log" && !(p.min > 0)) throw new Error(`${p.name}: a logarithmic range needs a minimum above zero`);
}

/** Value -> position in [0, 1]. */
export function encodeParam(p: OptParam, value: number): number {
  const v = Math.min(p.max, Math.max(p.min, value));
  if (p.scale === "log") return clamp01(Math.log(v / p.min) / Math.log(p.max / p.min));
  return clamp01((v - p.min) / (p.max - p.min));
}

/** Snaps to the parameter's grid (counted from its minimum) and keeps it within range. */
export function quantize(p: OptParam, value: number): number {
  let v = Math.min(p.max, Math.max(p.min, value));
  if (p.step && p.step > 0) {
    v = p.min + Math.round((v - p.min) / p.step) * p.step;
    if (v > p.max + 1e-12 * Math.abs(p.max)) v -= p.step;
    // Kill floating-point dust so values print cleanly (0.30000000000000004 -> 0.3).
    v = Number(v.toPrecision(12));
  }
  return Math.min(p.max, Math.max(p.min, v));
}

/** Position in [0, 1] -> value (quantized). */
export function decodeParam(p: OptParam, u: number): number {
  const c = clamp01(u);
  const raw = p.scale === "log" ? p.min * Math.pow(p.max / p.min, c) : p.min + c * (p.max - p.min);
  return quantize(p, raw);
}

// ---------- specs, margins and cost ----------

/** Normalizing span of a constraint: half its window, or the size of its single limit. */
function constraintScale(c: OptSpecConstraint): number {
  if (c.min !== undefined && c.max !== undefined) return Math.max(Math.abs(c.max - c.min) / 2, 1e-30);
  const lim = c.min ?? c.max ?? 1;
  return Math.abs(lim) > 1e-30 ? Math.abs(lim) : 1;
}

/** A missing or failed metric counts as this far outside its limits. */
export const MISSING_MARGIN = -10;

/** Normalized margins of every constraint: positive = inside its limits by that fraction. */
export function specMargins(metrics: Record<string, number | null | undefined>, constraints: OptSpecConstraint[]): OptMargin[] {
  return constraints.map((c) => {
    const v = metrics[c.name];
    if (v === null || v === undefined || !Number.isFinite(v)) return { name: c.name, value: null, margin: MISSING_MARGIN, pass: false };
    const s = constraintScale(c);
    let m = Infinity;
    if (c.min !== undefined) m = Math.min(m, (v - c.min) / s);
    if (c.max !== undefined) m = Math.min(m, (c.max - v) / s);
    if (m === Infinity) m = 0; // no limits: reported, never fails
    return { name: c.name, value: v, margin: m, pass: m >= 0 };
  });
}

/** L1 (exact) + quadratic exterior penalty weights. */
const PENALTY_L1 = 100;
const PENALTY_L2 = 1000;

interface CostParts {
  margins: OptMargin[];
  worstMargin: number;
  feasible: boolean;
  objective: number | null;
  cost: number;
}

/**
 * Composite cost (lower is better). Infeasible points pay an exact penalty on every violated
 * constraint, so the search first pulls every spec inside its limits; among feasible points
 * only the objective matters.
 */
export function compositeCost(
  metrics: Record<string, number | null>,
  constraints: OptSpecConstraint[],
  objective: OptObjective,
  objScale = 1,
): CostParts {
  const margins = specMargins(metrics, constraints);
  const worstMargin = margins.length ? Math.min(...margins.map((m) => m.margin)) : Infinity;
  const feasible = margins.every((m) => m.pass);
  let penalty = 0;
  constraints.forEach((c, i) => {
    const v = Math.max(0, -margins[i].margin);
    const w = c.weight ?? 1;
    penalty += w * (PENALTY_L1 * v + PENALTY_L2 * v * v);
  });
  let objective_: number | null = null;
  let obj = 0;
  const scale = objScale > 0 && Number.isFinite(objScale) ? objScale : 1;
  switch (objective.kind) {
    case "max-margin": {
      // Weighted soft-min of margins: maximizes the worst one while still rewarding the others.
      if (margins.length) {
        const ws = constraints.map((c) => c.weight ?? 1);
        const k = 20;
        const mins = margins.map((m, i) => Math.min(m.margin, 1e3) * ws[i]);
        const lo = Math.min(...mins);
        const soft = lo - Math.log(mins.reduce((a, m) => a + Math.exp(-k * (m - lo)), 0)) / k;
        obj = -soft;
      }
      penalty = 0; // the margin itself is the cost
      break;
    }
    case "min-value":
    case "max-value": {
      const v = objective.targetMetric ? metrics[objective.targetMetric] : null;
      if (v === null || v === undefined || !Number.isFinite(v)) {
        obj = 1e3;
      } else {
        objective_ = v;
        obj = (objective.kind === "min-value" ? v : -v) / scale;
      }
      break;
    }
    case "feasibility":
      // Once feasible, push for a little more margin so the answer is not on the edge.
      obj = feasible ? -Math.min(worstMargin, 0.1) : 0;
      break;
  }
  return { margins, worstMargin, feasible, objective: objective_, cost: obj + penalty };
}

// ---------- generic bounded minimizers in the unit cube ----------

export type UnitFn = (u: number[]) => Promise<number>;

class StopSearch extends Error {}

export interface LocalOptions {
  maxEvals: number;
  tol: number;
  /** Initial simplex edge / line search reach in the unit cube. */
  scale?: number;
}

/** Bounded Nelder-Mead (adaptive coefficients, clamped to the unit cube). Returns the best point. */
export async function nelderMead(f: UnitFn, x0: number[], o: LocalOptions): Promise<{ x: number[]; f: number; evals: number; converged: boolean }> {
  const n = x0.length;
  let evals = 0;
  const F = async (x: number[]) => {
    evals++;
    return f(x.map(clamp01));
  };
  // Adaptive parameters (Gao & Han 2012) behave better above two dimensions.
  const alpha = 1;
  const beta = 1 + 2 / Math.max(n, 2);
  const gamma = 0.75 - 1 / (2 * Math.max(n, 2));
  const delta = 1 - 1 / Math.max(n, 2);
  const h = o.scale ?? 0.2;
  const simplex: { x: number[]; f: number }[] = [];
  const start = x0.map(clamp01);
  simplex.push({ x: start, f: await F(start) });
  for (let i = 0; i < n; i++) {
    const x = [...start];
    x[i] = x[i] + h <= 1 ? x[i] + h : x[i] - h;
    simplex.push({ x: x.map(clamp01), f: await F(x) });
  }
  let converged = false;
  let iter = 0;
  while (evals < o.maxEvals && iter < o.maxEvals * 4) {
    iter++;
    simplex.sort((a, b) => a.f - b.f);
    const best = simplex[0];
    const worst = simplex[n];
    const spreadF = Math.abs(worst.f - best.f);
    let size = 0;
    for (const s of simplex) for (let k = 0; k < n; k++) size = Math.max(size, Math.abs(s.x[k] - best.x[k]));
    if (spreadF <= o.tol * (1 + Math.abs(best.f)) && size <= Math.max(o.tol * 10, 1e-6)) {
      converged = true;
      break;
    }
    if (size < 1e-9) {
      converged = true;
      break;
    }
    const c = new Array(n).fill(0);
    for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) c[k] += simplex[i].x[k] / n;
    const along = (t: number) => c.map((ck, k) => clamp01(ck + t * (worst.x[k] - ck)));
    const xr = along(-alpha);
    const fr = await F(xr);
    if (fr < best.f) {
      const xe = along(-alpha * beta);
      const fe = await F(xe);
      simplex[n] = fe < fr ? { x: xe, f: fe } : { x: xr, f: fr };
      continue;
    }
    if (fr < simplex[n - 1].f) {
      simplex[n] = { x: xr, f: fr };
      continue;
    }
    // Contraction (outside when the reflection helped a bit, inside otherwise).
    const outside = fr < worst.f;
    const xc = along(outside ? -alpha * gamma : gamma);
    const fc = await F(xc);
    if (fc < Math.min(fr, worst.f)) {
      simplex[n] = { x: xc, f: fc };
      continue;
    }
    // Shrink towards the best vertex.
    for (let i = 1; i <= n; i++) {
      const x = simplex[i].x.map((v, k) => clamp01(best.x[k] + delta * (v - best.x[k])));
      simplex[i] = { x, f: await F(x) };
    }
  }
  simplex.sort((a, b) => a.f - b.f);
  return { x: simplex[0].x, f: simplex[0].f, evals, converged };
}

const GOLD = (Math.sqrt(5) - 1) / 2;

/**
 * Line search of t in [lo, hi] (the box segment) from t = 0 (value f0): brackets the nearest
 * downhill minimum by step doubling, then refines it by golden section. Local on purpose, so
 * a line crossing two valleys does not jump to the far one.
 */
async function lineSearch(g: (t: number) => Promise<number>, lo: number, hi: number, f0: number, maxEvals: number, tol: number, h0 = 0.02): Promise<{ t: number; f: number; evals: number }> {
  let evals = 0;
  let bestT = 0;
  let bestF = f0;
  const G = async (t: number) => {
    evals++;
    const v = await g(t);
    if (v < bestF) {
      bestF = v;
      bestT = t;
    }
    return v;
  };
  if (hi - lo < 1e-12 || maxEvals < 2) return { t: 0, f: f0, evals };
  const h = Math.min(h0, (hi - lo) / 4);
  // Pick the downhill side.
  let dir = 1;
  let t1 = Math.min(h, hi);
  let f1 = t1 > 0 ? await G(t1) : Infinity;
  if (!(f1 < f0)) {
    const tm = Math.max(-h, lo);
    const fm = tm < 0 ? await G(tm) : Infinity;
    if (!(fm < f0)) {
      // The minimum is within ±h: golden section on [-h, h].
      return golden(G, Math.max(-h, lo), Math.min(h, hi), maxEvals - evals, tol, () => ({ t: bestT, f: bestF, evals }));
    }
    dir = -1;
    t1 = tm;
    f1 = fm;
  }
  // Expand downhill until the function rises or the box ends.
  let a = 0;
  let step = Math.abs(t1);
  let tb = t1;
  let fb = f1;
  while (evals < maxEvals) {
    step *= 2;
    const tc = dir > 0 ? Math.min(tb + dir * step, hi) : Math.max(tb + dir * step, lo);
    if (tc === tb) return { t: bestT, f: bestF, evals };
    const fc = await G(tc);
    if (fc >= fb) return golden(G, Math.min(a, tc), Math.max(a, tc), maxEvals - evals, tol, () => ({ t: bestT, f: bestF, evals }));
    a = tb;
    tb = tc;
    fb = fc;
  }
  return { t: bestT, f: bestF, evals };
}

async function golden(G: (t: number) => Promise<number>, lo: number, hi: number, budget: number, tol: number, result: () => { t: number; f: number; evals: number }) {
  let a = lo;
  let b = hi;
  let x1 = b - GOLD * (b - a);
  let x2 = a + GOLD * (b - a);
  let used = 0;
  if (budget < 2) return result();
  let f1 = await G(x1);
  let f2 = await G(x2);
  used += 2;
  while (used < budget && b - a > tol) {
    if (f1 <= f2) {
      b = x2;
      x2 = x1;
      f2 = f1;
      x1 = b - GOLD * (b - a);
      f1 = await G(x1);
    } else {
      a = x1;
      x1 = x2;
      f1 = f2;
      x2 = a + GOLD * (b - a);
      f2 = await G(x2);
    }
    used++;
  }
  return result();
}

/** Segment [lo, hi] of t for which x + t d stays in the unit cube. */
function boxSegment(x: number[], d: number[]): [number, number] {
  let lo = -Infinity;
  let hi = Infinity;
  for (let k = 0; k < x.length; k++) {
    if (Math.abs(d[k]) < 1e-15) continue;
    const a = (0 - x[k]) / d[k];
    const b = (1 - x[k]) / d[k];
    lo = Math.max(lo, Math.min(a, b));
    hi = Math.min(hi, Math.max(a, b));
  }
  return [Number.isFinite(lo) ? lo : 0, Number.isFinite(hi) ? hi : 0];
}

/**
 * Powell's conjugate-direction method with bounded golden-section line searches (starts as
 * a coordinate search, then learns combined directions). Returns the best point.
 */
export async function powell(f: UnitFn, x0: number[], o: LocalOptions): Promise<{ x: number[]; f: number; evals: number; converged: boolean }> {
  const n = x0.length;
  let evals = 0;
  let x = x0.map(clamp01);
  let fx = await f(x);
  evals++;
  const identity = (m: number) => Array.from({ length: m }, (_, i) => Array.from({ length: m }, (_, k) => (k === i ? 1 : 0)));
  // Axes rotated by 45° in pairs: (e0 ± e1)/√2, (e2 ± e3)/√2, ...; an odd last axis stays.
  const rotated = (m: number) => {
    const out: number[][] = [];
    for (let i = 0; i < m; i += 2) {
      if (i + 1 >= m) {
        out.push(Array.from({ length: m }, (_, k) => (k === i ? 1 : 0)));
        break;
      }
      out.push(Array.from({ length: m }, (_, k) => (k === i || k === i + 1 ? Math.SQRT1_2 : 0)));
      out.push(Array.from({ length: m }, (_, k) => (k === i ? Math.SQRT1_2 : k === i + 1 ? -Math.SQRT1_2 : 0)));
    }
    return out;
  };
  const dirs: number[][] = identity(n);
  /** 0: learned directions, 1: fresh axes, 2: fresh rotated axes. */
  let fresh: 0 | 1 | 2 = 1;
  const reach = o.scale ?? 0.5;
  const perLine = Math.max(8, Math.ceil(Math.log(reach / Math.max(o.tol, 1e-6)) / Math.log(1 / GOLD)) + 2);
  let converged = false;
  let iter = 0;
  while (evals < o.maxEvals && iter < Math.max(50, o.maxEvals)) {
    iter++;
    const xStart = [...x];
    const fStart = fx;
    let bigDrop = 0;
    let bigIdx = 0;
    for (let i = 0; i < n && evals < o.maxEvals; i++) {
      const d = dirs[i];
      const [lo, hi] = boxSegment(x, d);
      const r = await lineSearch(async (t) => f(x.map((v, k) => clamp01(v + t * d[k]))), Math.max(lo, -reach), Math.min(hi, reach), fx, Math.min(perLine, o.maxEvals - evals), o.tol);
      evals += r.evals;
      if (r.f < fx) {
        if (fx - r.f > bigDrop) {
          bigDrop = fx - r.f;
          bigIdx = i;
        }
        x = x.map((v, k) => clamp01(v + r.t * d[k]));
        fx = r.f;
      }
    }
    const moved = x.map((v, k) => v - xStart[k]);
    const step = Math.max(...moved.map(Math.abs));
    if ((Math.abs(fStart - fx) <= o.tol * (1 + Math.abs(fx)) && step <= o.tol * 10) || step <= 1e-12) {
      // Learned directions can collapse onto each other, and a spec boundary makes a ridge no
      // axis can slide along: retry along the axes, then along 45° pairs, before stopping.
      if (fresh === 0) {
        dirs.splice(0, dirs.length, ...identity(n));
        fresh = 1;
        continue;
      }
      if (fresh === 1 && n >= 2) {
        dirs.splice(0, dirs.length, ...rotated(n));
        fresh = 2;
        continue;
      }
      converged = true;
      break;
    }
    fresh = 0;
    if (evals >= o.maxEvals) break;
    // Powell's test (Numerical Recipes): only adopt the overall move as a new direction when
    // the extrapolated point is better and the move is not dominated by one old direction.
    const xe = x.map((v, k) => clamp01(2 * v - xStart[k]));
    const fe = await f(xe);
    evals++;
    if (fe < fStart && 2 * (fStart - 2 * fx + fe) * (fStart - fx - bigDrop) ** 2 < bigDrop * (fStart - fe) ** 2) {
      const [lo, hi] = boxSegment(x, moved);
      const r = await lineSearch(async (t) => f(x.map((v, k) => clamp01(v + t * moved[k]))), Math.max(lo, -1), Math.min(hi, 1), fx, Math.min(perLine, o.maxEvals - evals), o.tol);
      evals += r.evals;
      if (r.f < fx) {
        x = x.map((v, k) => clamp01(v + r.t * moved[k]));
        fx = r.f;
      }
      const norm = Math.hypot(...moved);
      dirs.splice(bigIdx, 1);
      dirs.push(moved.map((v) => v / norm));
    }
  }
  return { x, f: fx, evals, converged };
}

/** Minimizes a function of the unit cube with any of the methods (used by optimizeCircuit and tests). */
export async function minimizeUnit(
  f: UnitFn,
  x0: number[],
  opts: { method?: OptMethod; maxEvals?: number; tol?: number; restarts?: number; seed?: number } = {},
): Promise<{ x: number[]; f: number; evals: number; converged: boolean }> {
  const method = opts.method ?? "hybrid";
  const maxEvals = opts.maxEvals ?? 200;
  const tol = opts.tol ?? 1e-4;
  if (method === "nelder-mead") return nelderMead(f, x0, { maxEvals, tol });
  if (method === "powell") return powell(f, x0, { maxEvals, tol });
  // Hybrid: Latin hypercube global look, Nelder-Mead from the best starts, Powell polish.
  const n = x0.length;
  const rng = mulberry32(opts.seed ?? 1);
  const restarts = Math.max(1, opts.restarts ?? 2);
  const samples = Math.min(Math.max(4 * n, 6), Math.floor(maxEvals * 0.25));
  let used = 0;
  const starts: { x: number[]; f: number }[] = [{ x: x0.map(clamp01), f: await f(x0.map(clamp01)) }];
  used++;
  for (const s of latinHypercube(samples, n, rng)) {
    if (used >= maxEvals) break;
    starts.push({ x: s, f: await f(s) });
    used++;
  }
  starts.sort((a, b) => a.f - b.f);
  let best = { x: starts[0].x, f: starts[0].f, converged: false };
  const localBudget = Math.max(n + 2, Math.floor((maxEvals - used) * 0.75 / restarts));
  for (let r = 0; r < restarts && r < starts.length && used < maxEvals; r++) {
    const res = await nelderMead(f, starts[r].x, { maxEvals: Math.min(localBudget, maxEvals - used), tol, scale: 0.15 });
    used += res.evals;
    if (res.f < best.f) best = { x: res.x, f: res.f, converged: res.converged };
  }
  if (used < maxEvals) {
    const res = await powell(f, best.x, { maxEvals: maxEvals - used, tol, scale: 0.1 });
    used += res.evals;
    if (res.f <= best.f) best = { x: res.x, f: res.f, converged: res.converged || best.converged };
  }
  return { ...best, evals: used };
}

// ---------- circuit optimization ----------

function normalizeEval(r: OptEvalResult | Record<string, number | null>): OptEvalResult {
  if (r && typeof r === "object" && "metrics" in r && typeof (r as OptEvalResult).metrics === "object") return r as OptEvalResult;
  return { metrics: r as Record<string, number | null>, ok: true };
}

/**
 * Sizes a circuit: searches the parameters' box for the point that meets every constraint
 * and best meets the objective. `evaluate` runs the simulation(s) for one set of values and
 * returns the metrics; identical (quantized) points are evaluated once.
 */
export async function optimizeCircuit(
  params: OptParam[],
  constraints: OptSpecConstraint[],
  objective: OptObjective,
  evaluate: OptEvaluator,
  opts: OptOptions = {},
): Promise<OptResult> {
  if (!params.length) throw new Error("Pick at least one parameter to optimize.");
  for (const p of params) checkParam(p);
  if ((objective.kind === "min-value" || objective.kind === "max-value") && !objective.targetMetric) {
    throw new Error("The objective needs a metric to minimize or maximize.");
  }
  if ((objective.kind === "max-margin" || objective.kind === "feasibility") && !constraints.length) {
    throw new Error("Add at least one spec with limits to optimize the margin.");
  }
  const method = opts.method ?? "hybrid";
  const maxEvals = Math.max(params.length + 2, opts.maxEvals ?? 120);
  const tol = opts.tol ?? 1e-4;
  const history: OptHistoryPoint[] = [];
  const cache = new Map<string, Promise<OptHistoryPoint>>();
  let best: OptHistoryPoint | null = null;
  let stopped = false;
  let objScale = 1;

  const valuesOf = (u: number[]): Record<string, number> => Object.fromEntries(params.map((p, i) => [p.name, decodeParam(p, u[i])]));

  const runPoint = async (values: Record<string, number>): Promise<OptHistoryPoint> => {
    if (opts.shouldStop?.()) {
      stopped = true;
      throw new StopSearch();
    }
    if (history.length >= maxEvals) throw new StopSearch();
    let res: OptEvalResult;
    try {
      res = normalizeEval(await evaluate(values));
    } catch (e) {
      res = { metrics: {}, ok: false, error: (e as Error).message };
    }
    const metrics = res.ok === false ? Object.fromEntries(constraints.map((c) => [c.name, null])) : res.metrics;
    if (history.length === 0 && objective.targetMetric) {
      const v = metrics[objective.targetMetric];
      if (v !== null && v !== undefined && Number.isFinite(v) && Math.abs(v) > 1e-30) objScale = Math.abs(v);
    }
    const parts = compositeCost(metrics, constraints, objective, objScale);
    const cost = res.ok === false ? 1e6 : parts.cost;
    const point: OptHistoryPoint = {
      eval: history.length + 1,
      values,
      metrics,
      margins: parts.margins,
      worstMargin: parts.worstMargin,
      feasible: res.ok !== false && parts.feasible,
      objective: parts.objective,
      cost,
      bestCost: cost,
      ...(res.error ? { error: res.error } : {}),
    };
    history.push(point);
    if (!best || better(point, best)) best = point;
    point.bestCost = best.cost;
    opts.onProgress?.(point, best, history.length);
    return point;
  };

  const f: UnitFn = async (u) => {
    const values = valuesOf(u);
    const key = params.map((p) => values[p.name].toPrecision(10)).join("|");
    let pending = cache.get(key);
    if (!pending) {
      pending = runPoint(values);
      cache.set(key, pending);
      pending.catch(() => cache.delete(key));
    }
    return (await pending).cost;
  };

  const x0 = params.map((p) => encodeParam(p, p.initial));
  let converged = false;
  try {
    const r = await minimizeUnit(f, x0, { method, maxEvals, tol, restarts: opts.restarts, seed: opts.seed });
    converged = r.converged;
  } catch (e) {
    if (!(e instanceof StopSearch)) throw e;
  }
  if (!history.length || !best) throw new Error(stopped ? "Stopped before the first evaluation." : "The optimizer made no evaluations.");
  const b: OptHistoryPoint = best;
  const initial = history[0];
  const message = summarize(b, initial, objective, history.length, stopped, converged, maxEvals);
  return { best: b, initial, history, evaluations: history.length, converged, stopped, method, message };
}

/** Ranking used for "best": feasible beats infeasible, then lower cost. */
function better(a: OptHistoryPoint, b: OptHistoryPoint): boolean {
  if (a.feasible !== b.feasible) return a.feasible;
  return a.cost < b.cost;
}

function summarize(best: OptHistoryPoint, initial: OptHistoryPoint, objective: OptObjective, evals: number, stopped: boolean, converged: boolean, maxEvals: number): string {
  // A search whose steps came back to points already simulated (a bound it is pressed against,
  // where every step is clamped onto the same point) ends before its budget of simulations.
  const short = !stopped && !converged && evals < maxEvals;
  const how = stopped ? "Stopped" : converged ? "Converged" : short ? "Settled" : "Finished the evaluation budget";
  const after = `${how} after ${evals} simulation${evals === 1 ? "" : "s"}${short ? ` of ${maxEvals} allowed: its last steps came back to points already simulated` : ""}.`;
  if (!best.feasible) {
    const bad = best.margins.filter((m) => !m.pass).map((m) => m.name);
    return `${after} No point met every spec; closest misses ${bad.join(", ") || "the objective"}.`;
  }
  const margin = Number.isFinite(best.worstMargin) ? ` Worst-case margin ${(best.worstMargin * 100).toFixed(1)} %.` : "";
  if ((objective.kind === "min-value" || objective.kind === "max-value") && best.objective !== null) {
    const was = initial.objective;
    const change = was !== null && Math.abs(was) > 0 ? ` (${(((best.objective - was) / Math.abs(was)) * 100).toFixed(1)} % from the start)` : "";
    return `${after} All specs met; ${objective.targetMetric} = ${Number(best.objective.toPrecision(5))}${change}.${margin}`;
  }
  return `${after} All specs met.${margin}`;
}

// ---------- worst case across corners ----------

/**
 * Combines one set of metrics per corner into the worst case: for each constraint the value
 * with the smallest margin, for the objective the least favourable value.
 */
export function worstCaseMetrics(
  perCorner: Record<string, number | null>[],
  constraints: OptSpecConstraint[],
  objective?: OptObjective,
): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  const names = new Set<string>(perCorner.flatMap((m) => Object.keys(m)));
  for (const name of names) {
    const vals = perCorner.map((m) => m[name]);
    if (vals.some((v) => v === null || v === undefined || !Number.isFinite(v))) {
      out[name] = null;
      continue;
    }
    const nums = vals as number[];
    const c = constraints.find((x) => x.name === name);
    if (c) {
      let worst = nums[0];
      let wm = Infinity;
      for (const v of nums) {
        const m = specMargins({ [name]: v }, [c])[0].margin;
        if (m < wm) {
          wm = m;
          worst = v;
        }
      }
      out[name] = worst;
    } else if (objective?.targetMetric === name) {
      out[name] = objective.kind === "max-value" ? Math.min(...nums) : Math.max(...nums);
    } else {
      out[name] = nums[0];
    }
  }
  return out;
}

// ---------- Node: optimize with ngspice directly ----------

/** Minimal shape of a simulator plot (core/rawfile.ts `Plot`). */
export interface PlotLike {
  name: string;
  variables?: { name: string; type?: string }[];
  vars?: { name: string; type?: string }[];
  data: ArrayLike<number>[];
  imag?: ArrayLike<number>[];
}

export interface NgspiceCorner {
  corner?: string;
  temperature?: number;
  label?: string;
}

export interface NgspiceOptimizeRequest {
  /** A loaded PDK (core/pdk-node.ts `loadPdk`). */
  pdk: Pdk & { dataDir: string; packageDir: string };
  /** Builds the circuit for one set of values (and one corner, for corner-dependent stimuli). */
  circuit: (values: Record<string, number>, corner: NgspiceCorner) => Circuit;
  /** Reads the metrics from the result plots of one run. */
  measure: (plots: PlotLike[], values: Record<string, number>, corner: NgspiceCorner) => Record<string, number | null>;
  /** PVT conditions; the PDK's default corner when left out. Metrics are combined worst case. */
  corners?: NgspiceCorner[];
  params: OptParam[];
  constraints: OptSpecConstraint[];
  objective: OptObjective;
  opts?: OptOptions;
  netlist?: Omit<NetlistOptions, "corner" | "temperature">;
}

/** Plot vector by name (case-insensitive). */
export function plotVector(plot: PlotLike, name: string): ArrayLike<number> | undefined {
  const vars = plot.variables ?? plot.vars ?? [];
  const lower = name.toLowerCase();
  const i = vars.findIndex((v) => v.name.toLowerCase() === lower);
  return i < 0 ? undefined : plot.data[i];
}

/**
 * Node only: optimizes a circuit with the real ngspice across one or more PVT corners. The
 * simulator module is loaded on first use so this file stays browser-safe.
 */
export async function optimizeWithNgspice(req: NgspiceOptimizeRequest): Promise<OptResult> {
  const modPath = "./ngspice.ts";
  const ng = (await import(/* @vite-ignore */ modPath)) as { simulate: (c: Circuit, pdk: unknown, o?: NetlistOptions) => { plots: PlotLike[] } };
  const corners = req.corners?.length ? req.corners : [{ corner: req.pdk.simulator.ngspice.defaultCorner }];
  const evaluate: OptEvaluator = (values) => {
    const per: Record<string, number | null>[] = [];
    for (const c of corners) {
      try {
        const res = ng.simulate(req.circuit(values, c), req.pdk, { ...(req.netlist ?? {}), corner: c.corner ?? req.pdk.simulator.ngspice.defaultCorner, ...(c.temperature !== undefined ? { temperature: c.temperature } : {}) });
        per.push(req.measure(res.plots, values, c));
      } catch (e) {
        return { metrics: {}, ok: false, error: (e as Error).message };
      }
    }
    return { metrics: worstCaseMetrics(per, req.constraints, req.objective), ok: true };
  };
  return optimizeCircuit(req.params, req.constraints, req.objective, evaluate, req.opts);
}

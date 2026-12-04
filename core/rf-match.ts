// Impedance-matching synthesis: two-element L sections, three-element Pi and T networks for a
// chosen Q, and single-stub transmission-line matches, all for complex source and load
// impedances (the network makes the load look like Z_S*, the conjugate of the source). Also the
// path a match takes on the Smith chart and the schematic parts that build it. Pure.

import { addPart, addWires } from "./model/edit.ts";
import type { Cell, Part } from "./model/types.ts";
import type { Complex } from "./rf.ts";

const c = (re: number, im = 0): Complex => ({ re, im });
const add = (a: Complex, b: Complex): Complex => ({ re: a.re + b.re, im: a.im + b.im });
const inv = (a: Complex): Complex => {
  const d = a.re * a.re + a.im * a.im;
  return d === 0 ? { re: Infinity, im: 0 } : { re: a.re / d, im: -a.im / d };
};
const mul = (a: Complex, b: Complex): Complex => ({ re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re });
const div = (a: Complex, b: Complex): Complex => mul(a, inv(b));

/** One element of a matching network. Networks list them from the load towards the source. */
export type MatchElement =
  | { kind: "series-l" | "series-c" | "shunt-l" | "shunt-c"; /** henry or farad */ value: number }
  /** A series transmission line of impedance z0 and electrical length (degrees at the design frequency). */
  | { kind: "line"; z0: number; thetaDeg: number; /** delay, s */ td: number; /** length in wavelengths */ lengthWl: number }
  /** A shunt stub, open or shorted at its far end. */
  | { kind: "stub-open" | "stub-short"; z0: number; thetaDeg: number; td: number; lengthWl: number };

export type MatchTopology = "lowpass" | "highpass" | "bandpass" | "line";

export interface MatchSolution {
  /** "L (shunt C, series L)", "Pi", "T", "Single stub (open)". */
  name: string;
  topology: MatchTopology;
  /** From the load towards the source. */
  elements: MatchElement[];
  /** Highest node Q along the network (|X| / R at each node). */
  q: number;
  /** Estimated fractional bandwidth (≈ 2 / Q for a doubly terminated match). */
  bandwidth: number;
  /** The impedance the source sees through the network (should equal Z_S*). */
  zIn: Complex;
}

/** Reactance of a lumped element at ω (series view), or null for a shunt one. */
function lumped(kind: "l" | "c", x: number, w: number): number {
  return kind === "l" ? x / w : -1 / (w * x);
}

/** The element that gives a series reactance X (ohms) at ω, or null when X is (near) zero. */
function seriesFor(x: number, w: number): MatchElement | null {
  if (Math.abs(x) < 1e-9) return null;
  return x > 0 ? { kind: "series-l", value: lumped("l", x, w) } : { kind: "series-c", value: lumped("c", x, w) };
}

/** The element that gives a shunt susceptance B (siemens) at ω, or null when B is (near) zero. */
function shuntFor(b: number, w: number): MatchElement | null {
  if (Math.abs(b) < 1e-12) return null;
  // B > 0: a capacitor (B = ωC); B < 0: an inductor (B = −1 / (ωL)).
  return b > 0 ? { kind: "shunt-c", value: b / w } : { kind: "shunt-l", value: -1 / (w * b) };
}

/** Impedance after an element, looking from the source side towards the load. */
export function applyElement(z: Complex, e: MatchElement, freqHz: number): Complex {
  const w = 2 * Math.PI * freqHz;
  switch (e.kind) {
    case "series-l":
      return add(z, c(0, w * e.value));
    case "series-c":
      return add(z, c(0, -1 / (w * e.value)));
    case "shunt-l":
      return inv(add(inv(z), c(0, -1 / (w * e.value))));
    case "shunt-c":
      return inv(add(inv(z), c(0, w * e.value)));
    case "line": {
      const t = Math.tan((e.thetaDeg * Math.PI) / 180);
      return mul(c(e.z0), div(add(z, c(0, e.z0 * t)), add(c(e.z0), mul(c(0, t), z))));
    }
    case "stub-open":
    case "stub-short": {
      const t = Math.tan((e.thetaDeg * Math.PI) / 180);
      const b = e.kind === "stub-open" ? t / e.z0 : -1 / (e.z0 * t);
      return inv(add(inv(z), c(0, b)));
    }
  }
}

/** The impedance a source sees through the network into the load. */
export function networkInput(zLoad: Complex, elements: MatchElement[], freqHz: number): Complex {
  return elements.reduce((z, e) => applyElement(z, e, freqHz), zLoad);
}

function nodeQ(zLoad: Complex, elements: MatchElement[], freqHz: number): number {
  let q = Math.abs(zLoad.im) / Math.max(zLoad.re, 1e-30);
  let z = zLoad;
  for (const e of elements) {
    z = applyElement(z, e, freqHz);
    q = Math.max(q, Math.abs(z.im) / Math.max(z.re, 1e-30));
  }
  return q;
}

function topologyOf(elements: MatchElement[]): MatchTopology {
  if (elements.some((e) => e.kind === "line" || e.kind.startsWith("stub"))) return "line";
  const lowpass = elements.every((e) => e.kind === "series-l" || e.kind === "shunt-c");
  const highpass = elements.every((e) => e.kind === "series-c" || e.kind === "shunt-l");
  return lowpass ? "lowpass" : highpass ? "highpass" : "bandpass";
}

function solution(name: string, zLoad: Complex, elements: MatchElement[], freqHz: number): MatchSolution {
  const q = nodeQ(zLoad, elements, freqHz);
  return { name, topology: topologyOf(elements), elements, q, bandwidth: q > 0 ? Math.min(2, 2 / q) : 2, zIn: networkInput(zLoad, elements, freqHz) };
}

const checkZ = (z: Complex, what: string) => {
  if (!(Number.isFinite(z.re) && Number.isFinite(z.im))) throw new Error(`${what} must be a finite complex impedance.`);
  if (!(z.re > 0)) throw new Error(`${what} needs a positive real part (a passive network cannot match a lossless or active load). Add the loss of the part, or check the S-parameters.`);
};
const checkF = (f: number) => {
  if (!(f > 0)) throw new Error("The matching frequency must be above zero.");
};

/**
 * The two ways to put a shunt element next to `z` and then a series one so the result is
 * `target` (two-element L section, shunt at the load side). [] when the shunt cannot reach.
 */
function shuntThenSeries(z: Complex, target: Complex, w: number): MatchElement[][] {
  const y = inv(z);
  const g = y.re;
  const disc = g / target.re - g * g;
  if (disc < -1e-15) return [];
  const root = Math.sqrt(Math.max(0, disc));
  const out: MatchElement[][] = [];
  for (const s of root > 0 ? [1, -1] : [1]) {
    const bTot = s * root;
    const b = bTot - y.im;
    const zMid = inv(c(g, bTot));
    const x = target.im - zMid.im;
    out.push([shuntFor(b, w), seriesFor(x, w)].filter((e): e is MatchElement => !!e));
  }
  return out;
}

/** The series-then-shunt L sections from `z` to `target` (series element at the load side). */
function seriesThenShunt(z: Complex, target: Complex, w: number): MatchElement[][] {
  const yt = inv(target);
  const r = z.re;
  const disc = r / yt.re - r * r;
  if (disc < -1e-9 * Math.max(1, r * r)) return [];
  const root = Math.sqrt(Math.max(0, disc));
  const out: MatchElement[][] = [];
  for (const s of root > 0 ? [1, -1] : [1]) {
    const xTot = s * root;
    const x = xTot - z.im;
    const yMid = inv(c(r, xTot));
    const b = yt.im - yMid.im;
    out.push([seriesFor(x, w), shuntFor(b, w)].filter((e): e is MatchElement => !!e));
  }
  return out;
}

/** Merges neighbouring elements of the same placement (series + series, shunt + shunt) into one. */
function merge(elements: MatchElement[], w: number): MatchElement[] {
  const out: MatchElement[] = [];
  const xOf = (e: MatchElement) => (e.kind === "series-l" ? w * e.value : e.kind === "series-c" ? -1 / (w * e.value) : 0);
  const bOf = (e: MatchElement) => (e.kind === "shunt-c" ? w * e.value : e.kind === "shunt-l" ? -1 / (w * e.value) : 0);
  for (const e of elements) {
    const last = out[out.length - 1];
    if (last && last.kind.startsWith("series") && e.kind.startsWith("series")) {
      out.pop();
      const m = seriesFor(xOf(last) + xOf(e), w);
      if (m) out.push(m);
    } else if (last && last.kind.startsWith("shunt") && e.kind.startsWith("shunt")) {
      out.pop();
      const m = shuntFor(bOf(last) + bOf(e), w);
      if (m) out.push(m);
    } else out.push(e);
  }
  return out;
}

const describeL = (els: MatchElement[]) =>
  els.length ? `L (${els.map((e) => e.kind.replace("-l", " L").replace("-c", " C")).join(", ")})` : "Already matched";

/**
 * Every two-element L section that makes `zLoad` look like Z_S* at `freqHz`: shunt-first and
 * series-first, each with its two solutions (low-pass, high-pass or mixed). Sorted with the
 * low-pass ones first, then by Q.
 */
export function synthesizeLMatch(zLoad: Complex, zSource: Complex, freqHz: number): MatchSolution[] {
  checkZ(zLoad, "The load impedance");
  checkZ(zSource, "The source impedance");
  checkF(freqHz);
  const w = 2 * Math.PI * freqHz;
  const target = c(zSource.re, -zSource.im);
  const all = [...shuntThenSeries(zLoad, target, w), ...seriesThenShunt(zLoad, target, w)];
  const seen = new Set<string>();
  const out: MatchSolution[] = [];
  for (const els of all) {
    const key = els.map((e) => `${e.kind}:${"value" in e ? e.value.toPrecision(6) : ""}`).join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(solution(describeL(els), zLoad, els, freqHz));
  }
  const rank = (t: MatchTopology) => (t === "lowpass" ? 0 : t === "highpass" ? 1 : 2);
  return out.sort((a, b) => rank(a.topology) - rank(b.topology) || a.q - b.q);
}

function qFloor(zLoad: Complex, target: Complex): number {
  const hi = Math.max(zLoad.re, target.re);
  const lo = Math.min(zLoad.re, target.re);
  return Math.sqrt(Math.max(0, hi / lo - 1));
}

/**
 * Pi networks (shunt, series, shunt) for a loaded node Q of `qTarget`: the load is brought down
 * to a virtual resistance R_v = max(R_L, R_S) / (Q² + 1), then up to Z_S*. Up to four solutions.
 */
export function synthesizePiMatch(zLoad: Complex, zSource: Complex, freqHz: number, qTarget: number): MatchSolution[] {
  checkZ(zLoad, "The load impedance");
  checkZ(zSource, "The source impedance");
  checkF(freqHz);
  const target = c(zSource.re, -zSource.im);
  const qMin = qFloor(zLoad, target);
  if (!(qTarget > qMin)) throw new Error(`A Pi match between these impedances needs Q above ${qMin.toFixed(2)}. Raise Q, or use an L match.`);
  const w = 2 * Math.PI * freqHz;
  const rv = Math.max(zLoad.re, target.re) / (qTarget * qTarget + 1);
  const out: MatchSolution[] = [];
  for (const first of shuntThenSeries(zLoad, c(rv), w)) {
    for (const second of seriesThenShunt(c(rv), target, w)) {
      const els = merge([...first, ...second], w);
      out.push(solution("Pi (shunt, series, shunt)", zLoad, els, freqHz));
    }
  }
  if (!out.length) throw new Error("No Pi match reaches these impedances at that Q. Try another Q, or an L match.");
  return out.sort((a, b) => Number(a.topology !== "lowpass") - Number(b.topology !== "lowpass"));
}

/**
 * T networks (series, shunt, series) for a loaded node Q of `qTarget`: the load is brought up to
 * a virtual resistance R_v = min(R_L, R_S) · (Q² + 1), then down to Z_S*.
 */
export function synthesizeTMatch(zLoad: Complex, zSource: Complex, freqHz: number, qTarget: number): MatchSolution[] {
  checkZ(zLoad, "The load impedance");
  checkZ(zSource, "The source impedance");
  checkF(freqHz);
  const target = c(zSource.re, -zSource.im);
  const qMin = qFloor(zLoad, target);
  if (!(qTarget > qMin)) throw new Error(`A T match between these impedances needs Q above ${qMin.toFixed(2)}. Raise Q, or use an L match.`);
  const w = 2 * Math.PI * freqHz;
  const rv = Math.min(zLoad.re, target.re) * (qTarget * qTarget + 1);
  const out: MatchSolution[] = [];
  for (const first of seriesThenShunt(zLoad, c(rv), w)) {
    for (const second of shuntThenSeries(c(rv), target, w)) {
      const els = merge([...first, ...second], w);
      out.push(solution("T (series, shunt, series)", zLoad, els, freqHz));
    }
  }
  if (!out.length) throw new Error("No T match reaches these impedances at that Q. Try another Q, or an L match.");
  return out.sort((a, b) => Number(a.topology !== "lowpass") - Number(b.topology !== "lowpass"));
}

function lineElement(kind: "line" | "stub-open" | "stub-short", z0: number, thetaRad: number, freqHz: number): MatchElement {
  let th = thetaRad % Math.PI;
  if (th < 0) th += Math.PI;
  return { kind, z0, thetaDeg: (th * 180) / Math.PI, td: th / (2 * Math.PI * freqHz), lengthWl: th / (2 * Math.PI) };
}

/**
 * Single shunt-stub matches: a series line of impedance z0 from the load, then an open or
 * shorted stub across it. The line length is found where the real part of the admittance
 * equals that of 1 / Z_S*; the stub then cancels what is left of the susceptance. Usually two
 * solutions (the shorter line first).
 */
export function synthesizeStubMatch(zLoad: Complex, zSource: Complex, freqHz: number, z0 = 50, stubKind: "open" | "short" = "open"): MatchSolution[] {
  checkZ(zLoad, "The load impedance");
  checkZ(zSource, "The source impedance");
  checkF(freqHz);
  if (!(z0 > 0)) throw new Error("The line impedance Z0 must be above zero.");
  const target = c(zSource.re, -zSource.im);
  const yt = inv(target);
  const yAt = (th: number) => inv(applyElement(zLoad, { kind: "line", z0, thetaDeg: (th * 180) / Math.PI, td: 0, lengthWl: 0 }, freqHz));
  const f = (th: number) => yAt(th).re - yt.re;
  const N = 3600;
  const roots: number[] = [];
  let prev = f(0);
  if (Math.abs(prev) < 1e-12) roots.push(0);
  for (let k = 1; k <= N; k++) {
    const th = (Math.PI * k) / N;
    const cur = f(th);
    if (Number.isFinite(prev) && Number.isFinite(cur) && prev * cur < 0) {
      let a = (Math.PI * (k - 1)) / N;
      let b = th;
      let fa = prev;
      for (let it = 0; it < 80; it++) {
        const m = (a + b) / 2;
        const fm = f(m);
        if (fa * fm <= 0) b = m;
        else {
          a = m;
          fa = fm;
        }
      }
      roots.push((a + b) / 2);
    }
    prev = cur;
  }
  if (!roots.length) throw new Error("No single-stub match exists on that line for these impedances. Try a line of another Z0, or an L match.");
  const out: MatchSolution[] = [];
  for (const th of roots) {
    const y = yAt(th);
    const b = yt.im - y.im;
    // Open stub: B = tan(βl) / Z0; shorted: B = −cot(βl) / Z0.
    const stubTheta = stubKind === "open" ? Math.atan(b * z0) : Math.atan(-1 / (b * z0 || 1e-300));
    const els: MatchElement[] = [lineElement("line", z0, th, freqHz)];
    if (Math.abs(b) > 1e-12 || stubKind === "short") els.push(lineElement(stubKind === "open" ? "stub-open" : "stub-short", z0, stubTheta, freqHz));
    out.push(solution(`Single stub (${stubKind})`, zLoad, els, freqHz));
  }
  return out;
}

// ---------- the path on the Smith chart ----------

export interface MatchStep {
  element: MatchElement;
  /** Reflection coefficients (to z0) along the element, from its load side. */
  gamma: Complex[];
  z: Complex[];
}

const gammaOf = (z: Complex, z0: number): Complex => div(add(z, c(-z0)), add(z, c(z0)));

/**
 * Dense Γ samples along each element of a network (from the load), so the path draws as true
 * arcs on the Smith chart: constant-resistance or constant-conductance circles for lumped
 * elements and circles around the line's impedance for a line.
 */
export function matchTrajectory(zLoad: Complex, elements: MatchElement[], freqHz: number, z0 = 50, samples = 48): { start: Complex; end: Complex; steps: MatchStep[] } {
  const w = 2 * Math.PI * freqHz;
  const steps: MatchStep[] = [];
  let z = zLoad;
  for (const e of elements) {
    const zs: Complex[] = [];
    for (let k = 0; k <= samples; k++) {
      const t = k / samples;
      let zk: Complex;
      if (e.kind === "series-l" || e.kind === "series-c") {
        const x = e.kind === "series-l" ? w * e.value : -1 / (w * e.value);
        zk = add(z, c(0, t * x));
      } else if (e.kind === "shunt-l" || e.kind === "shunt-c") {
        const b = e.kind === "shunt-c" ? w * e.value : -1 / (w * e.value);
        zk = inv(add(inv(z), c(0, t * b)));
      } else if (e.kind === "line") {
        zk = applyElement(z, { ...e, thetaDeg: t * e.thetaDeg }, freqHz);
      } else {
        const st = e as Extract<MatchElement, { kind: "stub-open" | "stub-short" }>;
        if (k === 0) {
          zk = z;
        } else {
          const rad = (st.thetaDeg * Math.PI) / 180;
          const tanVal = Math.tan(rad);
          const full = st.kind === "stub-open" ? tanVal / st.z0 : -1 / (st.z0 * tanVal);
          if (!Number.isFinite(full) || Math.abs(full) > 1e12) {
            if (k === samples) {
              zk = c(0, 0);
            } else {
              const sign = st.kind === "stub-open" ? (Math.sin(rad) >= 0 ? 1 : -1) : -1;
              const b = (sign * Math.tan((Math.PI / 2) * t)) / st.z0;
              zk = inv(add(inv(z), c(0, b)));
            }
          } else {
            zk = inv(add(inv(z), c(0, t * full)));
          }
        }
      }
      zs.push(zk);
    }
    steps.push({ element: e, z: zs, gamma: zs.map((v) => gammaOf(v, z0)) });
    z = zs[zs.length - 1];
  }
  return { start: gammaOf(zLoad, z0), end: gammaOf(z, z0), steps };
}

// ---------- schematic ----------

const PITCH = 80;

export interface MatchSchematic {
  /** Parts without ids or names (names are templates like "L?"); see insertMatchNetwork. */
  parts: Omit<Part, "id">[];
  wires: { x1: number; y1: number; x2: number; y2: number }[];
  /** Where the source side and the load side of the network end. */
  input: { x: number; y: number };
  output: { x: number; y: number };
}

/**
 * The parts and wires of a network drawn left (source) to right (load) along y = startY:
 * series elements on the line, shunt elements and stubs hanging below it to ground.
 */
export function buildMatchSchematicParts(elements: MatchElement[], startX: number, startY: number): MatchSchematic {
  const parts: Omit<Part, "id">[] = [];
  const wires: MatchSchematic["wires"] = [];
  const base = { rot: 0 as Part["rot"], flip: false };
  const gnd = (x: number, y: number) => parts.push({ kind: "gnd", name: "", x, y, ...base });
  let x = startX;
  const y = startY;
  const ordered = [...elements].reverse();
  wires.push({ x1: x - 20, y1: y, x2: x, y2: y });
  for (const e of ordered) {
    switch (e.kind) {
      case "series-l":
      case "series-c":
        // Turned three quarters: p on the left, n on the right.
        parts.push({ kind: e.kind === "series-l" ? "ind" : "cap", name: e.kind === "series-l" ? "L?" : "C?", value: e.value, x: x + PITCH / 2, y, rot: 3, flip: false });
        wires.push({ x1: x, y1: y, x2: x + PITCH / 2 - 30, y2: y }, { x1: x + PITCH / 2 + 30, y1: y, x2: x + PITCH, y2: y });
        x += PITCH;
        break;
      case "shunt-l":
      case "shunt-c":
        parts.push({ kind: e.kind === "shunt-l" ? "ind" : "cap", name: e.kind === "shunt-l" ? "L?" : "C?", value: e.value, x, y: y + 40, ...base });
        wires.push({ x1: x, y1: y, x2: x, y2: y + 10 });
        gnd(x, y + 70);
        wires.push({ x1: x, y1: y, x2: x + 20, y2: y });
        x += 20;
        break;
      case "line":
        // p1 and p2 on the line, n1 and n2 to ground.
        parts.push({ kind: "tline", name: "T?", z0: e.z0, td: e.td, x: x + PITCH / 2, y: y + 10, ...base });
        wires.push({ x1: x, y1: y, x2: x + PITCH / 2 - 30, y2: y }, { x1: x + PITCH / 2 + 30, y1: y, x2: x + PITCH, y2: y });
        gnd(x + PITCH / 2 - 30, y + 20);
        gnd(x + PITCH / 2 + 30, y + 20);
        x += PITCH;
        break;
      case "stub-open":
      case "stub-short": {
        // Hanging below the node: p1 fed from the node, the far end open (no-connect) or shorted.
        const cx = x + 30;
        const cy = y + 50;
        parts.push({ kind: "tline", name: "T?", z0: e.z0, td: e.td, x: cx, y: cy, ...base });
        wires.push({ x1: x, y1: y, x2: x, y2: cy - 10 }, { x1: x, y1: cy - 10, x2: cx - 30, y2: cy - 10 });
        gnd(cx - 30, cy + 10);
        if (e.kind === "stub-open") parts.push({ kind: "noconn", name: "", x: cx + 30, y: cy - 10, ...base });
        else wires.push({ x1: cx + 30, y1: cy - 10, x2: cx + 30, y2: cy + 10 });
        gnd(cx + 30, cy + 10);
        wires.push({ x1: x, y1: y, x2: x + PITCH, y2: y });
        x += PITCH;
        break;
      }
    }
  }
  wires.push({ x1: x, y1: y, x2: x + 20, y2: y });
  return { parts, wires: wires.filter((w) => w.x1 !== w.x2 || w.y1 !== w.y2), input: { x: startX - 20, y }, output: { x: x + 20, y } };
}

/** Adds a matching network to a cell (fresh reference names: L1, C3, T2…). */
export function insertMatchNetwork(cell: Cell, elements: MatchElement[], startX: number, startY: number): { cell: Cell; partIds: string[]; input: { x: number; y: number }; output: { x: number; y: number } } {
  const sch = buildMatchSchematicParts(elements, startX, startY);
  let next = cell;
  const partIds: string[] = [];
  for (const p of sch.parts) {
    const r = addPart(next, p);
    next = r.cell;
    partIds.push(r.part.id);
  }
  next = addWires(next, sch.wires);
  return { cell: next, partIds, input: sch.input, output: sch.output };
}

// ---------- impedances from an S-parameter result ----------

/** A plot as the simulators return it (core/rawfile.ts, the app's backend). */
export interface SparamPlotLike {
  name?: string;
  vars?: { name: string }[];
  data: ArrayLike<number>[];
  imag?: ArrayLike<number>[];
}

/**
 * The impedance looking into port `port` (Sii) of an S-parameter result at the frequency
 * nearest `freqHz`: Z = Z0 (1 + Γ) / (1 − Γ). Null when the plot has no Sii.
 */
export function portImpedanceFromSparams(plot: SparamPlotLike, port: number, freqHz: number, z0 = 50): { z: Complex; gamma: Complex; freq: number } | null {
  const names = (plot.vars ?? []).map((v) => v.name.toLowerCase());
  const fi = names.findIndex((n) => n === "frequency");
  const si = names.findIndex((n) => n === `s_${port}_${port}`);
  if (fi < 0 || si < 0 || !plot.imag?.[si]) return null;
  const f = plot.data[fi];
  if (!f.length) return null;
  let k = 0;
  for (let i = 1; i < f.length; i++) if (Math.abs(f[i] - freqHz) < Math.abs(f[k] - freqHz)) k = i;
  const gamma = { re: plot.data[si][k], im: plot.imag[si][k] };
  const z = mul(c(z0), div(add(c(1), gamma), add(c(1), { re: -gamma.re, im: -gamma.im })));
  return { z, gamma, freq: f[k] };
}

/** Every solution the synthesisers give for these impedances (L, Pi, T, open and shorted stubs). */
export function allMatchSolutions(zLoad: Complex, zSource: Complex, freqHz: number, opts: { q?: number; z0?: number } = {}): { solutions: MatchSolution[]; problems: string[] } {
  const solutions: MatchSolution[] = [];
  const problems: string[] = [];
  const tryAdd = (what: string, fn: () => MatchSolution[]) => {
    try {
      solutions.push(...fn());
    } catch (e) {
      problems.push(`${what}: ${(e as Error).message}`);
    }
  };
  tryAdd("L", () => synthesizeLMatch(zLoad, zSource, freqHz));
  tryAdd("Pi", () => synthesizePiMatch(zLoad, zSource, freqHz, opts.q ?? 3));
  tryAdd("T", () => synthesizeTMatch(zLoad, zSource, freqHz, opts.q ?? 3));
  tryAdd("Open stub", () => synthesizeStubMatch(zLoad, zSource, freqHz, opts.z0 ?? 50, "open"));
  tryAdd("Shorted stub", () => synthesizeStubMatch(zLoad, zSource, freqHz, opts.z0 ?? 50, "short"));
  return { solutions, problems };
}

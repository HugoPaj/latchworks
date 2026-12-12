// Measures a capacitor's capacitance against its size from the package's own models and keeps it
// as `capacitance` in pdks/<id>/pdk.json (`node tools/measure-capacitance.ts`), for sizing a
// capacitor to a value (core/passive-size.ts).
//
// One ngspice AC run at 1 MHz: copies of the device at several sizes, each driven on its plus pin
// by its own 1 V AC source with every other pin on ground, so C = Im(I) / (2π f). The sizes give
// C = (a·w·l + p·2(w + l) + c0)·m by least squares on the relative error; a copy at m = 2 checks
// that the models multiply by m; copies at a sweep of the plus pin's DC bias (± the device's
// supply, within its rating) tell a varactor from a fixed capacitor.
// Pure apart from `measureDeviceCapacitance`, which runs ngspice.

import { buildNetlist, type Circuit, type Instance } from "./netlist.ts";
import { findDevice, type Pdk, type PdkCapacitance, type PdkDevice } from "./pdk.ts";
import type { LoadedPdk } from "./pdk-node.ts";

/** Temperature of the measurement, °C. */
export const CAPACITANCE_CELSIUS = 27;
/** Frequency of the AC analysis, Hz. */
export const CAPACITANCE_FREQ = 1e6;
/** A bias sweep that moves C by more than this (relative) marks the device bias-dependent. */
const TUNING_THRESHOLD = 0.05;

const defaults = (dev: PdkDevice) => Object.fromEntries(Object.entries(dev.params).map(([k, p]) => [k, p.default]));
const sig = (v: number) => Number(v.toPrecision(4));

/** One copy of the measuring circuit: its size, m and the plus pin's DC bias. */
export interface CapacitanceCopy {
  w: number;
  l: number;
  m: number;
  bias: number;
}

/** A value of a size parameter near `want`, within its limits and among its offered values. */
function near(p: PdkDevice["params"][string], want: number): number {
  if (p.choices?.length) return p.choices.reduce((a, c) => (Math.abs(Math.log(c / want)) < Math.abs(Math.log(a / want)) ? c : a));
  const lo = p.min ?? 0, hi = p.max ?? Infinity;
  return sig(Math.min(hi, Math.max(lo, want)));
}

/** The sizes fitted: the smallest, the default, four times it, and two oblong ones (distinct, within the limits). */
export function capacitanceSizes(dev: PdkDevice): { w: number; l: number }[] {
  const w = dev.params.w, l = dev.params.l;
  if (!w || !l) throw new Error(`${dev.id} has no width and length parameters.`);
  const small = { w: near(w, Math.max(w.min ?? w.default / 4, w.default / 4)), l: near(l, Math.max(l.min ?? l.default / 4, l.default / 4)) };
  const all = [
    small,
    { w: w.default, l: l.default },
    { w: near(w, 4 * w.default), l: near(l, 4 * l.default) },
    { w: w.default, l: near(l, 4 * l.default) },
    { w: near(w, 4 * w.default), l: l.default },
  ];
  const seen = new Set<string>();
  return all.filter((s) => (seen.has(`${s.w}/${s.l}`) ? false : (seen.add(`${s.w}/${s.l}`), true)));
}

/** The plus pin's DC biases: ± the device's supply (within its voltage rating) and halfway. */
export function capacitanceBiases(pdk: Pdk, dev: PdkDevice): number[] {
  const supply = (pdk.supplies[dev.supply] ?? pdk.supplies[pdk.defaultSupply]).nominal;
  const v = Math.min(supply, dev.ratings.vMax ?? supply);
  return [-v, -v / 2, v / 2, v].map(sig);
}

/** Every copy the run holds: the sizes at zero bias, the default at m = 2 (when it has m), the default at each bias. */
export function capacitanceCopies(pdk: Pdk, dev: PdkDevice): CapacitanceCopy[] {
  const sizes = capacitanceSizes(dev).map((s) => ({ ...s, m: 1, bias: 0 }));
  const d = { w: dev.params.w.default, l: dev.params.l.default };
  const mm = dev.params.m && (dev.params.m.max ?? 2) >= 2 ? [{ ...d, m: 2, bias: 0 }] : [];
  return [...sizes, ...mm, ...capacitanceBiases(pdk, dev).map((bias) => ({ ...d, m: 1, bias }))];
}

const pinOf = (dev: PdkDevice, role: string) => dev.pins.find((p) => p.role === role)?.name;

export function capacitanceCircuit(pdk: Pdk, dev: PdkDevice): Circuit {
  const plus = pinOf(dev, "plus");
  if (!plus || !pinOf(dev, "minus")) throw new Error(`${dev.id} has no plus and minus pins.`);
  const instances: Instance[] = [];
  capacitanceCopies(pdk, dev).forEach((c, k) => {
    const conn: Record<string, string> = {};
    for (const p of dev.pins) conn[p.name] = "0";
    conn[plus] = `p${k}`;
    instances.push({ id: `pcq${k}`, device: dev.id, conn, params: { ...defaults(dev), w: c.w, l: c.l, ...(dev.params.m ? { m: c.m } : {}) } });
    instances.push({ id: `V${k}`, source: "voltage", conn: { p: `p${k}`, n: "0" }, dc: c.bias, ac: { mag: 1 } });
  });
  return {
    format: "latchworks.circuit/0",
    name: `cap_${dev.id}`,
    ground: "0",
    instances,
    analyses: [{ type: "ac", scale: "lin", points: 2, start: CAPACITANCE_FREQ, stop: 2 * CAPACITANCE_FREQ }],
  };
}

/** C = (a·w·l + p·2(w + l) + c0)·m, fF, from the measured copies at zero bias and m = 1 (least squares on the relative error). */
export function capacitanceFit(points: { w: number; l: number; fF: number }[]): { a: number; p: number; c0: number; errPct: number } {
  // Three unknowns, rows weighted by 1/C: solve the normal equations.
  const rows = points.map((q) => [q.w * q.l, 2 * (q.w + q.l), 1].map((x) => x / q.fF));
  const solve = (cols: number[]) => {
    const n = cols.length;
    const A = cols.map((i) => cols.map((j) => rows.reduce((s, r) => s + r[i] * r[j], 0)));
    const b = cols.map((i) => rows.reduce((s, r) => s + r[i], 0));
    // Gaussian elimination.
    for (let c = 0; c < n; c++) {
      let piv = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
      [A[c], A[piv]] = [A[piv], A[c]];
      [b[c], b[piv]] = [b[piv], b[c]];
      for (let r = 0; r < n; r++) {
        if (r === c || !A[c][c]) continue;
        const f = A[r][c] / A[c][c];
        for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
        b[r] -= f * b[c];
      }
    }
    const x = [0, 0, 0];
    cols.forEach((i, k) => (x[i] = A[k][k] ? b[k] / A[k][k] : 0));
    return x;
  };
  const errOf = (x: number[]) => 100 * Math.max(...points.map((q) => Math.abs((x[0] * q.w * q.l + x[1] * 2 * (q.w + q.l) + x[2]) / q.fF - 1)));
  // The full fit when there are enough points, else area and perimeter alone, else area alone;
  // keep the simplest that is as good (a constant or fringe term only when it earns its place).
  const tries = [[0], [0, 1], [0, 1, 2]].filter((cols) => cols.length < points.length || cols.length === 1).map((cols) => solve(cols));
  let best = tries[0];
  for (const x of tries.slice(1)) if (errOf(x) < 0.5 * errOf(best) && errOf(best) > 0.2) best = x;
  return { a: sig(best[0]), p: sig(best[1]), c0: sig(best[2]), errPct: errOf(best.map(sig)) };
}

export interface CapacitanceResult {
  device: string;
  capacitance: PdkCapacitance | null;
  /** The measured copies, fF. */
  points: (CapacitanceCopy & { fF: number })[];
  /** Fit error and checks, in words. */
  quality: string;
}

/** The package entry from the measured copies (pure: the run's numbers in, the entry out). */
export function capacitanceFromPoints(dev: PdkDevice, points: (CapacitanceCopy & { fF: number })[], how: string): CapacitanceResult {
  const sized = points.filter((q) => q.m === 1 && q.bias === 0);
  if (sized.some((q) => !(q.fF > 0))) throw new Error(`${dev.id}: a copy shows no capacitance.`);
  const fit = capacitanceFit(sized);
  const dW = dev.params.w.default, dL = dev.params.l.default;
  const c0 = sized.find((q) => q.w === dW && q.l === dL)?.fF ?? NaN;
  const atM2 = points.find((q) => q.m === 2);
  const mRatio = atM2 ? atM2.fF / c0 : 2;
  const multiplies = Math.abs(mRatio / 2 - 1) <= 0.02;
  const biased = points.filter((q) => q.m === 1 && q.bias !== 0 && q.w === dW && q.l === dL).sort((a, b) => a.bias - b.bias);
  const ratios = biased.map((q) => q.fF / c0);
  const tuning = ratios.length && Math.max(...ratios.map((r) => Math.abs(r - 1))) > TUNING_THRESHOLD;
  const parts = [`C within ${fit.errPct.toFixed(1)} % at W/L ${sized.map((q) => `${q.w}/${q.l}`).join(", ")} µm (${sized.map((q) => sig(q.fF)).join(", ")} fF)`];
  if (!multiplies) parts.push(`m = 2 gives ${mRatio.toFixed(2)}× the capacitance, so sizing keeps m = 1`);
  if (biased.length) parts.push(tuning ? `bias-dependent: ${ratios.map((r, i) => `${(r * 100).toFixed(0)} % at ${biased[i].bias} V`).join(", ")} of C at 0 V` : `within ${(100 * Math.max(...ratios.map((r) => Math.abs(r - 1)))).toFixed(1)} % from ${biased[0].bias} to ${biased[biased.length - 1].bias} V`);
  const quality = parts.join("; ");
  if (fit.errPct > 3) return { device: dev.id, capacitance: null, points, quality: `${quality}: the area and perimeter model does not fit, so nothing is kept` };
  const capacitance: PdkCapacitance = {
    areaFfPerUm2: fit.a,
    perimFfPerUm: fit.p,
    ...(fit.c0 ? { fixedFf: fit.c0 } : {}),
    ...(multiplies ? {} : { multiplier: false as const }),
    ...(tuning ? { tuning: { vMin: biased[0].bias, vMax: biased[biased.length - 1].bias, ratioAtVMin: sig(ratios[0]), ratioAtVMax: sig(ratios[ratios.length - 1]) } } : {}),
    celsius: CAPACITANCE_CELSIUS,
    measured: `${how}; ${quality}`,
  };
  return { device: dev.id, capacitance, points, quality };
}

/** Measures one capacitor with ngspice. */
export async function measureDeviceCapacitance(pdk: LoadedPdk, deviceId: string): Promise<CapacitanceResult> {
  const { runNetlist, NGSPICE_VERSION } = await import("./ngspice.ts");
  const dev = findDevice(pdk, deviceId);
  if (dev.kind !== "capacitor") throw new Error(`${dev.id} is a ${dev.kind}: only capacitors are measured for capacitance.`);
  const copies = capacitanceCopies(pdk, dev);
  const r = runNetlist(buildNetlist(capacitanceCircuit(pdk, dev), pdk, { temperature: CAPACITANCE_CELSIUS, save: "nets" }), pdk);
  const plot = r.plots.find((p) => p.imag);
  if (!plot) throw new Error("ngspice returned no AC result.");
  const freq = plot.data[plot.variables.findIndex((v) => v.name === "frequency")]?.[0] ?? CAPACITANCE_FREQ;
  const points = copies.map((c, k) => {
    const i = plot.variables.findIndex((v) => v.name === `i(vv${k})`);
    if (i < 0) throw new Error(`no current through copy ${k + 1}`);
    return { ...c, fF: (Math.abs(plot.imag![i][0]) / (2 * Math.PI * freq)) * 1e15 };
  });
  const how = `ngspice ${NGSPICE_VERSION} AC at ${CAPACITANCE_FREQ / 1e6} MHz of the ${pdk.manifest.name} ${pdk.version} models at ${CAPACITANCE_CELSIUS} °C, other pins on ground`;
  return capacitanceFromPoints(dev, points, how);
}

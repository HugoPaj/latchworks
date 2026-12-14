// Measures a device's noise from the package's own models for phase noise (core/device-noise.ts)
// and keeps it as `noise` in pdks/<id>/pdk.json (`node tools/measure-noise.ts`).
//
// Transistors: copies of the device, each held by DC sources at one bias (a sweep of Vgs at
// Vds = Vdd/2, or of Vbe at |Vce| = 1 V), the current of each copy's drain (base) turned into a
// voltage by a 1 Ω CCVS, the CCVSs in series as the output of one ngspice `.noise` with
// `pts_per_summary` so the result holds every noise source of every copy apart. Each copy's
// density S(f) (its sources summed, leaving out those that rise with frequency: body and
// junction resistors coupled through capacitance) is fitted as Sw + K / f^ef. A MOSFET is
// measured at its default width and five gate lengths (short-channel effects make a per-square
// scaling miss by several dB) and kept as tables (core/pdk.ts PdkMosNoiseTable); a run at four
// times the width checks that the noise scales with it. A bipolar's base 1/f noise is fitted as
// kf·Ib^af. Resistors: their current at 0.1 V over four sizes gives rsh, rc, dw.
// Pure apart from `measureDeviceNoise`, which runs ngspice.

import { buildNetlist, type Circuit, type Instance } from "./netlist.ts";
import { ELECTRON, mosNoise } from "./device-noise.ts";
import { opPlan, readOp } from "./oppoint.ts";
import { findDevice, type Pdk, type PdkDevice, type PdkDeviceNoise, type PdkMosNoiseTable, type PdkResistance } from "./pdk.ts";
import type { LoadedPdk } from "./pdk-node.ts";

/** Temperature of the measurement, °C. */
export const NOISE_CELSIUS = 27;
const COPY = (k: number) => `pnq${k}`;

export interface NoisePlot {
  name?: string;
  variables: { name: string }[];
  data: ArrayLike<number>[];
}

const supplyOf = (pdk: Pdk, dev: PdkDevice) => (pdk.supplies[dev.supply] ?? pdk.supplies[pdk.defaultSupply]).nominal;
const defaults = (dev: PdkDevice) => Object.fromEntries(Object.entries(dev.params).map(([k, p]) => [k, p.default]));
const pin = (dev: PdkDevice, role: string) => {
  const p = dev.pins.find((x) => x.role === role)?.name;
  if (!p) throw new Error(`${dev.id} has no ${role} pin.`);
  return p;
};

/** The biases a transistor is measured at: Vgs (Vbe) of each copy, with the sign of the device. */
export function noiseBiases(pdk: Pdk, dev: PdkDevice): { control: number[]; output: number } {
  const sign = dev.kind === "pmos" || dev.kind === "pnp" ? -1 : 1;
  if (dev.kind === "nmos" || dev.kind === "pmos") {
    const vdd = supplyOf(pdk, dev);
    return { control: Array.from({ length: 12 }, (_, k) => sign * vdd * (0.15 + (0.85 * k) / 11)), output: (sign * vdd) / 2 };
  }
  return { control: Array.from({ length: 9 }, (_, k) => sign * (0.55 + 0.05 * k)), output: sign * 1 };
}

/** The measuring circuit of a transistor: one copy per bias, the noise read at the drain (MOS) or base (bipolar). */
export function noiseCircuit(pdk: Pdk, dev: PdkDevice, size?: { w: number; l: number }): Circuit {
  const { control, output } = noiseBiases(pdk, dev);
  const mos = dev.kind === "nmos" || dev.kind === "pmos";
  const instances: Instance[] = [];
  control.forEach((v, k) => {
    const q = COPY(k);
    const conn: Record<string, string> = {};
    for (const p of dev.pins) conn[p.name] = "0";
    const sensed = mos ? pin(dev, "drain") : pin(dev, "base");
    conn[sensed] = `s${k}`;
    if (mos) {
      conn[pin(dev, "gate")] = `c${k}`;
      instances.push({ id: `VC${k}`, source: "voltage", conn: { p: `c${k}`, n: "0" }, dc: v, ...(k === 0 ? { ac: { mag: 1 } } : {}) });
      instances.push({ id: `VO${k}`, source: "voltage", conn: { p: `o${k}`, n: "0" }, dc: output });
    } else {
      conn[pin(dev, "collector")] = `col${k}`;
      instances.push({ id: `VC${k}`, source: "voltage", conn: { p: `c${k}`, n: "0" }, dc: v, ...(k === 0 ? { ac: { mag: 1 } } : {}) });
      instances.push({ id: `VO${k}`, source: "voltage", conn: { p: `col${k}`, n: "0" }, dc: output });
    }
    instances.push({ id: q, device: dev.id, conn, params: { ...defaults(dev), ...(size ?? {}) } });
    // The sensed terminal reaches its source through the CCVS's 0 V sense: 1 V per A at the output.
    instances.push({ id: `H${k}`, controlled: "ccvs", conn: { p: `n${k}`, n: k ? `n${k - 1}` : "0", cp: `s${k}`, cn: mos ? `o${k}` : `c${k}` }, gain: 1 });
  });
  return {
    format: "latchworks.circuit/0",
    name: `noise_${dev.id}`,
    ground: "0",
    instances,
    analyses: [{ type: "op" }, { type: "noise", output: `n${control.length - 1}`, input: "VC0", scale: "dec", points: 2, start: 1, stop: 1e9 }],
  };
}

/** The netlist: ngspice keeps every source of every copy apart with `pts_per_summary`. */
export function noiseNetlist(pdk: Pdk, dev: PdkDevice, size?: { w: number; l: number }): string {
  return buildNetlist(noiseCircuit(pdk, dev, size), pdk, { temperature: NOISE_CELSIUS, save: "all" }).replace(/^(\.noise .*)$/m, "$1 1");
}

/** Resistor sizes measured: the default and four times its width and length (within the limits). */
export function resistorSizes(dev: PdkDevice): { w: number; l: number }[] {
  const w = dev.params.w, l = dev.params.l;
  if (!w || !l) throw new Error(`${dev.id} has no width and length parameters.`);
  // About four times the default, within the limits and among the offered values.
  const larger = (p: typeof w) => {
    const want = Math.min(4 * p.default, p.max ?? Infinity);
    if (!p.choices?.length) return want;
    const up = p.choices.filter((c) => c > p.default);
    return up.length ? up.reduce((a, c) => (Math.abs(Math.log(c / want)) < Math.abs(Math.log(a / want)) ? c : a)) : p.default;
  };
  const w1 = larger(w), l1 = larger(l);
  return [{ w: w.default, l: l.default }, { w: w.default, l: l1 }, { w: w1, l: l.default }, { w: w1, l: l1 }];
}

/** Each other width the package offers (`choices`), at the two lengths of `resistorSizes`: a width the one fit misses gets its own. */
export function resistorWidthSizes(dev: PdkDevice): { w: number; l: number }[] {
  const base = resistorSizes(dev);
  const ws = (dev.params.w?.choices ?? []).filter((w) => !base.some((s) => s.w === w));
  return ws.flatMap((w) => [{ w, l: base[0].l }, { w, l: base[1].l }]);
}

export function resistorCircuit(dev: PdkDevice): Circuit {
  const plus = pin(dev, "plus"), minus = pin(dev, "minus");
  const instances: Instance[] = [];
  [...resistorSizes(dev), ...resistorWidthSizes(dev)].forEach((s, k) => {
    const conn: Record<string, string> = {};
    for (const p of dev.pins) conn[p.name] = "0";
    conn[plus] = `p${k}`;
    conn[minus] = "0";
    instances.push({ id: COPY(k), device: dev.id, conn, params: { ...defaults(dev), w: s.w, l: s.l, m: 1 } });
    instances.push({ id: `V${k}`, source: "voltage", conn: { p: `p${k}`, n: "0" }, dc: 0.1 });
  });
  return { format: "latchworks.circuit/0", name: `noise_${dev.id}`, ground: "0", instances, analyses: [{ type: "op" }] };
}

const columnOf = (plot: NoisePlot, name: string) => {
  const i = plot.variables.findIndex((v) => v.name.toLowerCase() === name.toLowerCase());
  return i >= 0 ? plot.data[i] : null;
};

/**
 * Each copy's density over frequency (A²/Hz), its noise sources summed: a source that rises with
 * frequency (a body or junction resistor coupled through capacitance) is left out.
 */
export function copySpectra(plot: NoisePlot, copies: number): { f: Float64Array; s: Float64Array[] } {
  const f = Float64Array.from(columnOf(plot, "frequency") ?? []);
  if (!f.length) throw new Error("The noise analysis returned no frequencies.");
  // ngspice names a source onoise.<element>.<source> (MOS) or onoise_<element>_<source> (bipolar).
  const names = plot.variables.map((v) => v.name.toLowerCase()).filter((n) => /^onoise[._]/.test(n) && n !== "onoise_spectrum");
  const leaves = names.filter((n) => !names.some((o) => o !== n && (o.startsWith(n + ".") || o.startsWith(n + "_"))));
  const s = Array.from({ length: copies }, () => new Float64Array(f.length));
  const lo = f.findIndex((x) => x >= 1e3);
  for (const name of leaves) {
    const seg = name.split(/[._]/).find((x) => /^[a-z]pnq\d+$/.test(x));
    if (!seg) continue;
    const copy = Number(seg.slice(4));
    if (!(copy < copies)) continue;
    const d = columnOf(plot, name)!;
    // Densities come as A/√Hz.
    if (d[f.length - 1] ** 2 > 2 * d[Math.max(lo, 0)] ** 2) continue;
    for (let i = 0; i < f.length; i++) s[copy][i] += d[i] * d[i];
  }
  return { f, s };
}

/** Least-squares fit of S(f) = sw + k/f^e (relative error), e on a grid or fixed. */
export function fitSpectrum(f: ArrayLike<number>, s: ArrayLike<number>, fixedE?: number): { sw: number; k: number; e: number; err: number } {
  let best = { sw: 0, k: 0, e: 1, err: Infinity };
  const es = fixedE !== undefined ? [fixedE] : Array.from({ length: 141 }, (_, i) => 0.4 + i * 0.01);
  for (const e of es) {
    // Weighted normal equations with weight 1/s².
    let a11 = 0, a12 = 0, a22 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < f.length; i++) {
      if (!(s[i] > 0)) continue;
      const w = 1 / (s[i] * s[i]);
      const x = f[i] ** -e;
      a11 += w;
      a12 += w * x;
      a22 += w * x * x;
      b1 += w * s[i];
      b2 += w * x * s[i];
    }
    const det = a11 * a22 - a12 * a12;
    let sw = (b1 * a22 - b2 * a12) / det;
    let k = (a11 * b2 - a12 * b1) / det;
    if (!(sw >= 0)) {
      sw = 0;
      k = b2 / a22;
    }
    if (!(k >= 0)) {
      k = 0;
      sw = b1 / a11;
    }
    let err = 0;
    for (let i = 0; i < f.length; i++) if (s[i] > 0) err += ((sw + k * f[i] ** -e - s[i]) / s[i]) ** 2;
    if (err < best.err) best = { sw, k, e, err };
  }
  return best;
}

/**
 * The circuit that reads a MOSFET's gate capacitance: one device per length, gate at the full
 * supply and every other pin on ground (strong inversion, no drain voltage), so Cgg is the oxide
 * over the whole channel plus the overlaps.
 */
export function gateCapCircuit(pdk: Pdk, dev: PdkDevice, w: number, lengths: number[]): Circuit {
  const sign = dev.kind === "pmos" ? -1 : 1;
  const instances: Instance[] = [{ id: "VG", source: "voltage", conn: { p: "g", n: "0" }, dc: sign * supplyOf(pdk, dev) }];
  lengths.forEach((l, k) => {
    const conn: Record<string, string> = {};
    for (const p of dev.pins) conn[p.name] = "0";
    conn[pin(dev, "gate")] = "g";
    instances.push({ id: `MC${k}`, device: dev.id, conn, params: { ...defaults(dev), w, l } });
  });
  return { format: "latchworks.circuit/0", name: `cgg_${dev.id}`, ground: "0", instances, analyses: [{ type: "op" }] };
}

/**
 * Oxide capacitance per channel area, F/µm², from Cgg at the given lengths (µm) and width `w` (µm):
 * the slope of Cgg against L between the two longest (the overlaps and edge terms cancel), or
 * Cgg / (W·L) when there is one length only. Null when the values give no positive capacitance.
 */
export function coxFromGateCaps(w: number, points: { l: number; cgg: number }[]): number | null {
  const ok = points.filter((p) => Number.isFinite(p.cgg) && Math.abs(p.cgg) > 0 && p.l > 0).map((p) => ({ l: p.l, cgg: Math.abs(p.cgg) })).sort((a, b) => a.l - b.l);
  if (!ok.length || !(w > 0)) return null;
  const b = ok[ok.length - 1], a = ok[ok.length - 2];
  const cox = a && b.l > a.l ? (b.cgg - a.cgg) / (w * (b.l - a.l)) : b.cgg / (w * b.l);
  return cox > 0 && Number.isFinite(cox) ? Number(cox.toPrecision(4)) : null;
}

/** The gate lengths a MOSFET is measured at: its default and 2, 4, 10 and 30 times it, within its limits (and its offered values), up to 10 µm. */
export function mosLengths(dev: PdkDevice): number[] {
  const l = dev.params.l;
  if (!l) throw new Error(`${dev.id} has no length parameter.`);
  const top = Math.min(l.max ?? Infinity, Math.max(10, l.default));
  const want = [1, 2, 4, 10, 30].map((k) => Math.min(k * l.default, top));
  const pick = (v: number) => (l.choices?.length ? l.choices.reduce((a, c) => (Math.abs(Math.log(c / v)) < Math.abs(Math.log(a / v)) ? c : a)) : v);
  return [...new Set(want.map((v) => Number(pick(v).toPrecision(6))))].sort((a, b) => a - b);
}

export interface NoisePoint {
  /** Gate length (MOS). */
  l?: number;
  /** Gate (base) voltage of the copy. */
  control: number;
  /** |Id| or |Ib|, and |Ic| for a bipolar. */
  current: number;
  collector?: number;
  sw: number;
  k: number;
  e: number;
}

export interface NoiseResult {
  device: string;
  noise: PdkDeviceNoise | null;
  points: NoisePoint[];
  /** Fit errors, dB rms, and checks against the textbook. */
  quality: string;
}

const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : NaN;
};
const sig = (v: number) => Number(v.toPrecision(4));

/** A MOSFET's or bipolar's noise model from its measured points (a MOSFET's at width `w`, each with its length). */
export function noiseFromPoints(dev: PdkDevice, points: NoisePoint[], how: string, w = dev.params.w?.default ?? 1): NoiseResult {
  const mos = dev.kind === "nmos" || dev.kind === "pmos";
  if (mos) {
    const lengths: PdkMosNoiseTable[] = [];
    const efs = points.filter((p) => p.k > 0).map((p) => p.e);
    const ef = efs.length ? median(efs) : undefined;
    for (const l of [...new Set(points.map((p) => p.l ?? 1))].sort((a, b) => a - b)) {
      const on = points.filter((p) => (p.l ?? 1) === l && p.current > 1e-14 * w && p.sw > 0).sort((a, b) => a.current - b.current);
      if (on.length < 4) continue;
      const j = on.map((p) => p.current / w);
      const th = on.map((p) => p.sw / w);
      const sig4 = (v: number[]) => v.map(sig);
      const fl0 = on.map((p) => (p.k > 0 ? p.k / w : 0));
      const flicker = fl0.filter((v) => v > 0).length >= 2;
      // Where 1/f noise stays under the white noise above 10 Hz, carry it down as j² (gm² in weak inversion).
      const firstFl = fl0.findIndex((v) => v > 0);
      const fl = flicker ? fl0.map((v, i) => (v > 0 ? v : i < firstFl ? fl0[firstFl] * (j[i] / j[firstFl]) ** 2 : fl0[fl0.slice(0, i).map((x, k) => (x > 0 ? k : -1)).filter((k) => k >= 0).pop()!])) : null;
      lengths.push({ l, j: sig4(j), th: sig4(th), ...(fl ? { fl: sig4(fl) } : {}) });
    }
    if (!lengths.length) throw new Error(`${dev.id}: fewer than four biases conduct at any length, so its noise cannot be read.`);
    const hasFl = lengths.some((t) => t.fl);
    const quality = `tables at L ${lengths.map((t) => t.l).join(", ")} µm, W ${w} µm; ${hasFl ? `1/f exponent ${ef!.toFixed(2)}` : "no 1/f noise in the models"}`;
    return { device: dev.id, noise: { kind: "mos", lengths, ...(hasFl ? { ef: Number(ef!.toFixed(3)) } : {}), celsius: NOISE_CELSIUS, measured: `${how}; ${quality}` }, points, quality };
  }
  // Bipolar: base 1/f noise kf·|Ib|^af.
  const on = points.filter((p) => p.current > 1e-13 && (p.collector ?? 0) > 1e-10 && (p.collector ?? 0) < 0.05);
  const withFl = on.filter((p) => p.k > 0);
  const shot = on.length ? median(on.map((p) => p.sw / (2 * ELECTRON * p.current))) : NaN;
  let flicker: { kf: number; af: number; ef: number } | undefined;
  let flText = "no base 1/f noise in the models";
  if (withFl.length >= 3) {
    const ef = median(withFl.map((p) => p.e));
    const x = withFl.map((p) => Math.log(p.current));
    const y = withFl.map((p) => Math.log(p.k));
    const xm = x.reduce((a, v) => a + v, 0) / x.length, ym = y.reduce((a, v) => a + v, 0) / y.length;
    const af = x.reduce((a, v, i) => a + (v - xm) * (y[i] - ym), 0) / x.reduce((a, v) => a + (v - xm) ** 2, 0);
    const kf = Math.exp(ym - af * xm);
    const errDb = (10 / Math.LN10) * Math.sqrt(x.reduce((a, v, i) => a + (y[i] - (Math.log(kf) + af * v)) ** 2, 0) / x.length);
    flicker = { kf: sig(kf), af: Number(af.toFixed(3)), ef: Number(ef.toFixed(3)) };
    flText = `base 1/f kf·Ib^af within ${errDb.toFixed(1)} dB rms, exponent ${ef.toFixed(2)}`;
  }
  const quality = `white base noise ${Number.isFinite(shot) ? shot.toFixed(2) : "—"} × 2q·Ib (median); ${flText}`;
  return { device: dev.id, noise: { kind: "bjt", ...(flicker ? { flicker } : {}), celsius: NOISE_CELSIUS, measured: `${how}; ${quality}` }, points, quality };
}

/** A resistor's rsh, rc, dw from its resistance at four sizes: R·(w − dw) = rsh·l + rc. */
export function resistanceFit(sizes: { w: number; l: number }[], ohms: number[]): { rsh: number; rc: number; dw: number; errPct: number } {
  let best = { rsh: 0, rc: 0, dw: 0, errPct: Infinity };
  const wMin = Math.min(...sizes.map((s) => s.w));
  for (let i = 0; i <= 2000; i++) {
    const dw = -wMin + (i / 2000) * 1.9 * wMin;
    const y = sizes.map((s, k) => ohms[k] * (s.w - dw));
    const x = sizes.map((s) => s.l);
    const xm = x.reduce((a, v) => a + v, 0) / x.length, ym = y.reduce((a, v) => a + v, 0) / y.length;
    const sxx = x.reduce((a, v) => a + (v - xm) ** 2, 0);
    const rsh = sxx > 0 ? x.reduce((a, v, k) => a + (v - xm) * (y[k] - ym), 0) / sxx : ym / xm;
    const rc = ym - rsh * xm;
    const errPct = 100 * Math.max(...sizes.map((s, k) => Math.abs((rsh * s.l + rc) / (s.w - dw) / ohms[k] - 1)));
    if (errPct < best.errPct) best = { rsh, rc, dw, errPct };
  }
  return { rsh: sig(best.rsh), rc: sig(best.rc), dw: sig(best.dw), errPct: best.errPct };
}

/** Measures one device with ngspice. */
export async function measureDeviceNoise(pdk: LoadedPdk, deviceId: string): Promise<NoiseResult> {
  const { runNetlist, NGSPICE_VERSION } = await import("./ngspice.ts");
  const dev = findDevice(pdk, deviceId);
  const how = `ngspice ${NGSPICE_VERSION} .noise of the ${pdk.manifest.name} ${pdk.version} models at ${NOISE_CELSIUS} °C`;
  if (dev.kind === "resistor") {
    const sizes = resistorSizes(dev), extra = resistorWidthSizes(dev);
    const r = runNetlist(buildNetlist(resistorCircuit(dev), pdk, { temperature: NOISE_CELSIUS, save: "nets" }), pdk);
    const op = r.plots[0];
    const all = [...sizes, ...extra].map((_, k) => {
      const i = columnOf(op, `i(vv${k})`);
      if (!i || !(Math.abs(i[0]) > 0)) throw new Error(`no current through size ${k + 1}`);
      return 0.1 / Math.abs(i[0]);
    });
    const ohms = all.slice(0, sizes.length);
    const fit = resistanceFit(sizes, ohms);
    // A width the fit misses by more than 1 % (models binned by width): R = (rsh·l + rc) / w there.
    const widths: NonNullable<PdkResistance["widths"]> = [];
    for (let k = 0; k < extra.length; k += 2) {
      const [a, b] = [extra[k], extra[k + 1]], [ra, rb] = [all[sizes.length + k], all[sizes.length + k + 1]];
      const off = Math.max(...[[a, ra], [b, rb]].map(([s, o]) => Math.abs((fit.rsh * (s as typeof a).l + fit.rc) / ((s as typeof a).w - fit.dw) / (o as number) - 1)));
      if (off <= 0.01) continue;
      const rsh = ((rb - ra) / (b.l - a.l)) * a.w;
      widths.push({ w: a.w, rsh: sig(rsh), rc: sig(ra * a.w - rsh * a.l) });
    }
    const quality = `R within ${fit.errPct.toFixed(1)} % at W/L ${sizes.map((s) => `${s.w}/${s.l}`).join(", ")} µm (${ohms.map((o) => sig(o)).join(", ")} Ω)${widths.length ? `; w ${widths.map((x) => x.w).join(", ")} µm fitted on their own` : ""}`;
    const resistance: PdkResistance = { rsh: fit.rsh, rc: fit.rc, dw: fit.dw, ...(widths.length ? { widths } : {}) };
    return { device: dev.id, noise: { kind: "resistor", resistance, celsius: NOISE_CELSIUS, measured: `${how.replace(".noise", "operating point")}; ${quality}` }, points: [], quality };
  }
  if (!["nmos", "pmos", "npn", "pnp"].includes(dev.kind)) throw new Error(`${dev.id} is a ${dev.kind}: only transistors and resistors carry noise data.`);
  const { control } = noiseBiases(pdk, dev);
  const mos = dev.kind === "nmos" || dev.kind === "pmos";
  /** One run: each bias's current and spectrum fit (free exponent). */
  const sweep = (size?: { w: number; l: number }) => {
    const r = runNetlist(noiseNetlist(pdk, dev, size), pdk);
    const op = r.plots.find((p) => p.variables.some((v) => v.name.toLowerCase() === "i(vvc0)"));
    const nz = r.plots.find((p) => p.variables.some((v) => v.name.toLowerCase() === "onoise_spectrum"));
    if (!op || !nz) throw new Error("ngspice returned no operating point or noise result.");
    const { f, s } = copySpectra(nz, control.length);
    return control.map((v, k) => {
      const io = Math.abs(columnOf(op, `i(vvo${k})`)?.[0] ?? NaN);
      const ic = Math.abs(columnOf(op, `i(vvc${k})`)?.[0] ?? NaN);
      return { v, l: size?.l, current: mos ? io : ic, collector: mos ? undefined : io, f, s: s[k], fit: fitSpectrum(f, s[k]) };
    });
  };
  const w = dev.params.w?.default ?? 1;
  // A length the models have no bin for fails alone; the others stay.
  const failed: string[] = [];
  const raw = mos
    ? mosLengths(dev).flatMap((l) => {
        try {
          return sweep({ w, l });
        } catch (e) {
          failed.push(`L ${l} µm: ${(e as Error).message.split("\n")[0]}`);
          return [];
        }
      })
    : sweep();
  if (!raw.length) throw new Error(`no length could be simulated (${failed.join("; ")})`);
  // 1/f noise counts where it crosses the white noise above 10 Hz. One exponent for every bias
  // and length (the median of the free fits), then each one's levels again with it.
  const significant = (fit: { sw: number; k: number; e: number }) => fit.k > 0 && fit.k / 10 ** fit.e > fit.sw;
  const ef = median(raw.filter((p) => significant(p.fit)).map((p) => p.fit.e));
  const toPoint = (p: (typeof raw)[number]): NoisePoint => {
    const fit = Number.isFinite(ef) ? fitSpectrum(p.f, p.s, ef) : p.fit;
    const flicker = significant(fit);
    return { ...(p.l !== undefined ? { l: p.l } : {}), control: p.v, current: p.current, ...(p.collector !== undefined ? { collector: p.collector } : {}), sw: flicker ? fit.sw : fitSpectrum(p.f, p.s, 1).sw, k: flicker ? fit.k : 0, e: fit.e };
  };
  const points = raw.map(toPoint);
  const result = noiseFromPoints(dev, points, `${how}, ${mos ? "drain" : "base"} current at ${control.length} biases`, w);
  if (!mos || result.noise?.kind !== "mos") return result;
  // Oxide capacitance, for the induced gate noise: Cgg in strong inversion at the lengths of the tables.
  try {
    const ls = result.noise.lengths.map((t) => t.l);
    const circuit = gateCapCircuit(pdk, dev, w, ls);
    const run = runNetlist(buildNetlist(circuit, pdk, { temperature: NOISE_CELSIUS, save: "nets" }), pdk);
    const opPlot = run.plots[0];
    const values = readOp(opPlan(circuit, pdk).entries, (name) => columnOf(opPlot, name)?.[0]);
    const cox = coxFromGateCaps(w, ls.map((l, k) => ({ l, cgg: values.find((v) => v.path === `MC${k}`)?.values.find(([key]) => key === "cgg")?.[1] ?? NaN })));
    if (cox !== null) {
      const text = `${result.quality}; Cox ${(cox * 1e15).toFixed(2)} fF/µm²`;
      result.noise = { ...result.noise, cox, measured: result.noise.measured.replace(result.quality, text) };
      result.quality = text;
    }
  } catch {
    // No gate capacitance from these models: the injection then assumes one and says so.
  }
  // Width: the same at four times the width (default length) should be four times the noise.
  const l0 = dev.params.l.default;
  const wp = dev.params.w;
  const wide = wp.choices?.length ? wp.choices.filter((c) => c > w).reduce((a, c) => (Math.abs(Math.log(c / (4 * w))) < Math.abs(Math.log(a / (4 * w))) ? c : a), w) : Math.min(4 * w, wp.max ?? Infinity);
  if (!(wide > w)) return result;
  const errs: number[] = [];
  let check: NoisePoint[] = [];
  try {
    check = sweep({ w: wide, l: l0 }).map(toPoint);
  } catch {
    return result;
  }
  for (const p of check) {
    if (!(p.current > 1e-12 * wide) || !(p.sw > 0)) continue;
    const m = mosNoise(result.noise, wide, l0, 1, p.current);
    errs.push(10 * Math.log10(m.thermal / p.sw));
    if (p.k > 0 && m.flicker1Hz > 0) errs.push(10 * Math.log10(m.flicker1Hz / p.k));
  }
  const worst = errs.length ? Math.max(...errs.map(Math.abs)) : NaN;
  const skipped = failed.length ? `; no model bin at ${failed.map((f) => f.split(":")[0]).join(", ")}` : "";
  const quality = `${result.quality}; at W ${wide} µm the tables are within ${worst.toFixed(1)} dB${skipped}`;
  return { ...result, quality, noise: { ...result.noise, measured: result.noise.measured.replace(result.quality, quality) } };
}

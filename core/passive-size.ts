// Sizing a package resistor or capacitor to a value: "a 2 kΩ resistor", "a 1.5 pF MIM capacitor".
//
// The models' own numbers, measured into the package, give the value of a size:
// - resistor: R = (rsh·l + rc) / (w − dw) / m, from `noise.resistance` (tools/measure-noise.ts);
// - capacitor: C = (a·w·l + p·2(w + l) + c0)·m, from `capacitance` (tools/measure-capacitance.ts).
// `sizePassive` solves the length (a resistor, at the package's default width unless told) or a
// square plate (a capacitor, or the aspect asked for), snaps to the parameters' steps, keeps to the
// values the package offers (`paramChoices`, `sizePairs`, withheld values, min and max: the same
// rules as core/device-offer.ts) and, when one instance cannot reach the value, takes a multiplier
// m (in parallel) or, for a resistor too long for one instance, segments in series. Pure; nothing
// here names a PDK.

import { pdkResistance, resistanceAt } from "./device-noise.ts";
import { paramChoices, paramValueProblem, sizePairProblem, snapToParamStep } from "./device-offer.ts";
import { eng } from "./format.ts";
import type { Pdk, PdkCapacitance, PdkDevice, PdkParam } from "./pdk.ts";

export interface PassiveSizeOptions {
  /** Width to use, µm (otherwise the package's default width for a resistor, a square-ish plate for a capacitor). */
  w?: number;
  /** Capacitors: W/L of the plate (default 1, square). */
  aspect?: number;
  /** Longest length of one instance, µm (default the parameter's maximum). */
  maxL?: number;
  /** Multiplier to use (default: the smallest that reaches the value). */
  m?: number;
  /** Resistors: most instances in series (default 100). */
  maxSegments?: number;
  /** Error allowed, % (default 1). */
  tolerancePct?: number;
}

export interface PassiveSizing {
  device: string;
  kind: "resistor" | "capacitor";
  /** Ω or F. */
  target: number;
  /** What the sizing gives by the package's model, Ω or F. */
  achieved: number;
  /** (achieved − target) / target, %. */
  errorPct: number;
  withinTolerance: boolean;
  /** Every parameter of one instance (the device's defaults filled in). */
  params: Record<string, number>;
  /** Instances in series (resistors; 1 = a single instance). */
  segments: number;
  /** Drawn area of all instances, µm². */
  areaUm2: number;
  /** The model the value comes from, in words. */
  model: string;
  /** What the sizing chose and why (multiplier, segments, a bias-dependent capacitance). */
  notes: string[];
}

export class PassiveSizeError extends Error {}

const same = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
const um = (v: number) => `${Number(v.toPrecision(6))} µm`;

function deviceOf(pdk: Pdk, ref: string): PdkDevice {
  const id = pdk.defaultDevices[ref] ?? ref;
  const dev = pdk.devices.find((d) => d.id === id);
  if (!dev) throw new PassiveSizeError(`${pdk.manifest.name} has no device "${ref}". Its resistors and capacitors: ${pdk.devices.filter((d) => d.kind === "resistor" || d.kind === "capacitor").map((d) => d.id).join(", ")}.`);
  return dev;
}

const defaults = (dev: PdkDevice) => Object.fromEntries(Object.entries(dev.params).map(([k, p]) => [k, p.default]));

/** C of one instance, fF, at size w × l µm and multiplier m (the package's model). */
export function capacitanceFf(c: PdkCapacitance, w: number, l: number, m = 1): number {
  return (c.areaFfPerUm2 * w * l + c.perimFfPerUm * 2 * (w + l) + (c.fixedFf ?? 0)) * (c.multiplier === false ? 1 : Math.max(m, 1));
}

/**
 * The value of a package resistor (Ω) or capacitor (F) at these parameters, by the model the
 * package measured; `segments` instances in series for a resistor. Null when the package has no
 * such data for the device.
 */
export function passiveValue(pdk: Pdk, deviceRef: string, params: Record<string, number | undefined>, segments = 1): number | null {
  const dev = deviceOf(pdk, deviceRef);
  const v = { ...defaults(dev), ...Object.fromEntries(Object.entries(params).filter(([, x]) => x !== undefined)) } as Record<string, number>;
  if (dev.kind === "resistor" && dev.noise?.kind === "resistor") return segments * pdkResistance(dev.noise, v.w, v.l, v.m ?? 1);
  if (dev.kind === "capacitor" && dev.capacitance) return capacitanceFf(dev.capacitance, v.w, v.l, v.m ?? 1) * 1e-15;
  return null;
}

/** Why a device cannot be sized to a value (no model data), with what to do; null when it can. */
export function passiveSizeProblem(pdk: Pdk, deviceRef: string): string | null {
  const dev = deviceOf(pdk, deviceRef);
  if (dev.kind !== "resistor" && dev.kind !== "capacitor") return `${dev.label} is a ${dev.kind}: only resistors and capacitors are sized to a value. Give its parameters instead.`;
  if (!dev.params.w || !dev.params.l) return `${dev.label} has no width and length parameters to size. Give its parameters instead.`;
  if (dev.kind === "resistor" && dev.noise?.kind !== "resistor") return `The ${pdk.manifest.name} package has no measured sheet resistance for ${dev.label}. Run node tools/measure-noise.ts ${pdk.id} --write, or give w and l.`;
  if (dev.kind === "capacitor" && !dev.capacitance) return `The ${pdk.manifest.name} package has no measured capacitance for ${dev.label}. Run node tools/measure-capacitance.ts ${pdk.id} --write, or give w and l.`;
  return null;
}

/** The values a size parameter may take here: its offered list, or null for any value in [lo, hi] on its step. */
function range(pdk: Pdk, dev: PdkDevice, name: string, hiCap = Infinity): { list: number[] | null; lo: number; hi: number; def: PdkParam } {
  const def = dev.params[name];
  const list = paramChoices(pdk, dev.id, name) ?? null;
  const lo = def.min ?? def.step ?? 1e-3;
  const hi = Math.min(def.max ?? Infinity, hiCap);
  return { list: list ? list.filter((v) => v <= hi + 1e-12 || v === Math.min(...list)) : null, lo, hi, def };
}

/** Nearest offered value to `v` (from a list, or snapped to the step within [lo, hi]). */
function onOffer(r: ReturnType<typeof range>, v: number): number {
  if (r.list) return r.list.reduce((a, c) => (Math.abs(Math.log(c / v)) < Math.abs(Math.log(a / v)) ? c : a));
  return snapToParamStep({ ...r.def, min: r.lo, max: r.hi }, Math.min(r.hi, Math.max(r.lo, v)));
}

/** A few values around `v` on the step (to pick the one that lands closest after snapping). */
function around(r: ReturnType<typeof range>, v: number): number[] {
  if (r.list) return [onOffer(r, v)];
  const s = r.def.step ?? 0;
  const c = onOffer(r, v);
  return s ? [...new Set([c - s, c, c + s].map((x) => onOffer(r, x)))] : [c];
}

interface Candidate {
  params: Record<string, number>;
  segments: number;
  value: number;
}

function check(pdk: Pdk, dev: PdkDevice, name: string, v: number) {
  const p = paramValueProblem(pdk, dev.id, name, v);
  if (p) throw new PassiveSizeError(p);
}

/**
 * Sizes a package resistor or capacitor to `target` (Ω or F). Throws `PassiveSizeError`, saying
 * what to do, when the device has no measured model, a given constraint is not on offer, or the
 * value is out of reach (smaller than the smallest instance, or more than the multiplier and
 * segments allow). A result outside the tolerance (a size list too coarse) comes back with
 * `withinTolerance: false` and a note.
 */
export function sizePassive(pdk: Pdk, deviceRef: string, target: number, opts: PassiveSizeOptions = {}): PassiveSizing {
  const dev = deviceOf(pdk, deviceRef);
  const problem = passiveSizeProblem(pdk, dev.id);
  if (problem) throw new PassiveSizeError(problem);
  if (!(target > 0) || !Number.isFinite(target)) throw new PassiveSizeError(`The value must be a positive number of ${dev.kind === "resistor" ? "ohms" : "farads"} (for example ${dev.kind === "resistor" ? '"2k"' : '"1.5p"'}).`);
  const tol = opts.tolerancePct ?? 1;
  const notes: string[] = [];
  const mDef = dev.params.m;
  const capM = dev.kind === "capacitor" && dev.capacitance?.multiplier === false;
  const mMax = capM || !mDef ? 1 : (mDef.max ?? 1000);
  if (opts.m !== undefined) {
    if (!mDef && opts.m !== 1) throw new PassiveSizeError(`${dev.label} has no multiplier m.`);
    if (mDef) check(pdk, dev, "m", opts.m);
    if (capM && opts.m !== 1) throw new PassiveSizeError(`${dev.label}'s models do not multiply its capacitance by m (${dev.capacitance!.measured.split("; ").find((s) => s.startsWith("m = 2")) ?? "m = 2 is not twice m = 1"}). Leave m at 1 and place several in parallel.`);
  }
  if (opts.maxL !== undefined && !(opts.maxL > 0)) throw new PassiveSizeError("maxL must be a positive length in µm.");
  const W = range(pdk, dev, "w");
  const L = range(pdk, dev, "l", opts.maxL ?? Infinity);
  if (L.hi < L.lo) throw new PassiveSizeError(`maxL ${um(opts.maxL!)} is below ${dev.label}'s shortest length ${um(L.lo)}.`);
  let wFixed: number | undefined;
  if (opts.w !== undefined) {
    const snapped = snapToParamStep(W.def, opts.w);
    if (!same(snapped, opts.w)) notes.push(`w ${opts.w} µm is off the ${W.def.step} µm step; using ${snapped} µm.`);
    check(pdk, dev, "w", snapped);
    wFixed = snapped;
  }
  // The pairs the models exist at, when the device lists them for w and l.
  const pairs = dev.sizePairs && dev.sizePairs.params.includes("w") && dev.sizePairs.params.includes("l") ? dev.sizePairs.pairs.map(([a, b]) => (dev.sizePairs!.params[0] === "w" ? { w: a, l: b } : { w: b, l: a })) : null;
  const base = defaults(dev);
  const valueOf = (w: number, l: number, m: number, s: number) => passiveValue(pdk, dev.id, { ...base, w, l, ...(mDef ? { m } : {}) }, s)!;
  const cands: Candidate[] = [];
  const add = (w: number, l: number, m: number, s: number) => {
    if (l > L.hi + 1e-9 && !L.list) return;
    if (sizePairProblem(pdk, dev.id, { ...base, w, l })) return;
    if (paramValueProblem(pdk, dev.id, "w", w) || paramValueProblem(pdk, dev.id, "l", l)) return;
    cands.push({ params: { ...base, w, l, ...(mDef ? { m } : {}) }, segments: s, value: valueOf(w, l, m, s) });
  };
  const mList = (lo: number) => (opts.m !== undefined ? [opts.m] : [...new Set([lo, lo + 1].filter((m) => m >= 1 && m <= mMax))]);

  if (dev.kind === "resistor") {
    const fit = dev.noise!.kind === "resistor" ? dev.noise!.resistance : null!;
    const maxSeg = Math.max(1, Math.floor(opts.maxSegments ?? 100));
    const lFor = (w: number, unit: number) => {
      const r = resistanceAt(fit, w);
      return (unit * Math.max(w - r.dw, 1e-3 * w) - r.rc) / r.rsh;
    };
    // Widths: the one given, else the default and wider ones (for a value too small at the default width).
    const ws = wFixed !== undefined ? [wFixed] : pairs ? [...new Set(pairs.map((p) => p.w))] : W.list ? W.list : [W.def.default, ...Array.from({ length: 12 }, (_, k) => W.def.default * 2 ** (k + 1)).filter((x) => x <= W.hi), W.hi].map((x) => onOffer(W, x));
    for (const w of [...new Set(ws)]) {
      const rUnitMin = valueOf(w, L.list ? Math.min(...L.list) : L.lo, 1, 1);
      const rUnitMax = valueOf(w, L.list ? Math.max(...L.list) : L.hi, 1, 1);
      // Parallel copies for a small value, series segments for a large one.
      const segs = target > rUnitMax ? Math.ceil(target / rUnitMax - 1e-9) : 1;
      if (segs > maxSeg) continue;
      const m0 = target < rUnitMin / segs ? Math.ceil((rUnitMin / target) * segs - 1e-9) : 1;
      for (const m of mList(m0)) {
        for (const s of [...new Set([segs, segs + 1])].filter((x) => x <= maxSeg)) {
          const unit = (target * m) / s;
          const ls = pairs ? pairs.filter((p) => same(p.w, w)).map((p) => p.l) : around(L, lFor(w, unit));
          for (const l of ls) add(w, l, m, s);
        }
      }
    }
  } else {
    const c = dev.capacitance!;
    if (c.tuning) notes.push(`${dev.label}'s capacitance depends on its bias: sized at 0 V; it is ${Math.round(c.tuning.ratioAtVMin * 100)} % of that at ${c.tuning.vMin} V and ${Math.round(c.tuning.ratioAtVMax * 100)} % at ${c.tuning.vMax} V.`);
    const fit = /C within ([\d.]+) %/.exec(c.measured)?.[1];
    if (fit && Number(fit) > tol) notes.push(`The package's model of ${dev.label} fits its simulation within ${fit} % only.`);
    const aspect = opts.aspect ?? 1;
    if (!(aspect > 0)) throw new PassiveSizeError("aspect (W/L) must be a positive number.");
    const tFf = target * 1e15;
    // l solving a·w·l + p·2(w + l) + c0 = C for a given w, or with w = aspect·l.
    const lForW = (w: number, unit: number) => (unit - (c.fixedFf ?? 0) - 2 * c.perimFfPerUm * w) / (c.areaFfPerUm2 * w + 2 * c.perimFfPerUm);
    const lForAspect = (unit: number) => {
      const A = c.areaFfPerUm2 * aspect, B = 2 * c.perimFfPerUm * (aspect + 1), C0 = (c.fixedFf ?? 0) - unit;
      return A ? (-B + Math.sqrt(Math.max(0, B * B - 4 * A * C0))) / (2 * A) : -C0 / B;
    };
    const wTop = W.list ? Math.max(...W.list) : W.hi, lTop = L.list ? Math.max(...L.list) : L.hi;
    // Without an aspect asked for, a plate is square where the limits allow and as near as they let it otherwise.
    const free = opts.aspect === undefined;
    const unitMax = wFixed !== undefined ? capacitanceFf(c, wFixed, lTop) : free ? capacitanceFf(c, wTop, lTop) : (() => {
      // The largest plate of this aspect within both limits.
      const l = Math.min(L.list ? Math.max(...L.list) : L.hi, (W.list ? Math.max(...W.list) : W.hi) / aspect);
      return capacitanceFf(c, Math.min(aspect * l, W.list ? Math.max(...W.list) : W.hi), l);
    })();
    const m0 = Math.max(1, Math.ceil(tFf / unitMax - 1e-9));
    if (m0 > mMax) throw new PassiveSizeError(`${eng(target, "F")} needs ${m0} of ${dev.label}'s largest instance (${eng(unitMax * 1e-15, "F")}) and ${capM ? "its models do not scale with m" : `m goes up to ${mMax}`}. Place several in parallel, or use a denser capacitor.`);
    for (const m of mList(m0)) {
      const unit = tFf / m;
      if (wFixed !== undefined) for (const l of around(L, lForW(wFixed, unit))) add(wFixed, l, m, 1);
      else if (pairs) for (const p of pairs) add(p.w, p.l, m, 1);
      else {
        let l0 = lForAspect(unit), w0 = aspect * l0;
        if (free) {
          // a·w·l + p·2(w + l) + c0 is symmetric in w and l: the same formula solves w for a given l.
          const wLo = W.list ? Math.min(...W.list) : W.lo, lLo = L.list ? Math.min(...L.list) : L.lo;
          if (l0 > lTop || l0 < lLo) (l0 = Math.min(lTop, Math.max(lLo, l0))), (w0 = lForW(l0, unit));
          if (w0 > wTop || w0 < wLo) (w0 = Math.min(wTop, Math.max(wLo, w0))), (l0 = lForW(w0, unit));
        }
        for (const l of around(L, l0)) for (const w of around(W, free ? w0 * (l / l0) : aspect * l)) for (const l2 of [l, ...around(L, lForW(w, unit))]) add(w, l2, m, 1);
      }
    }
  }
  const smallestCap = dev.kind === "capacitor" && wFixed === undefined ? valueOf(W.list ? Math.min(...W.list) : W.lo, L.list ? Math.min(...L.list) : L.lo, 1, 1) : null;
  if (smallestCap !== null && target < smallestCap * (1 - tol / 100)) cands.length = 0;
  if (!cands.length) {
    const smallest = dev.kind === "capacitor" ? valueOf(W.list ? Math.min(...W.list) : W.lo, L.list ? Math.min(...L.list) : L.lo, 1, 1) : null;
    if (smallest !== null && target < smallest) throw new PassiveSizeError(`${eng(target, "F")} is below ${dev.label}'s smallest instance (${eng(smallest, "F")} at ${um(W.list ? Math.min(...W.list) : W.lo)} × ${um(L.list ? Math.min(...L.list) : L.lo)}). Use a smaller capacitor, or an ideal one for a testbench.`);
    throw new PassiveSizeError(`${dev.label} cannot reach ${eng(target, dev.kind === "resistor" ? "Ω" : "F")}${opts.w !== undefined ? ` at w ${um(wFixed!)}` : ""}${opts.m !== undefined ? ` with m ${opts.m}` : ""}${opts.maxL !== undefined ? ` within l ${um(opts.maxL)}` : ""}. ${dev.kind === "resistor" ? "Allow more segments in series (maxSegments), a longer maxL, or another resistor." : "Allow a larger m, or another capacitor."}`);
  }
  const err = (x: Candidate) => Math.abs(x.value / target - 1) * 100;
  const units = (x: Candidate) => x.segments * (x.params.m ?? 1);
  const area = (x: Candidate) => x.params.w * x.params.l * units(x);
  const wPref = W.def.default;
  cands.sort((a, b) => {
    const ina = err(a) <= tol, inb = err(b) <= tol;
    if (ina !== inb) return ina ? -1 : 1;
    if (!ina) return err(a) - err(b);
    // Fewest instances, then (a resistor) the width closest to the package's default, then the closest value, then the smallest.
    const near = (x: Candidate) => Math.round(err(x) / 0.05);
    return units(a) - units(b) || (dev.kind === "resistor" ? Math.abs(Math.log(a.params.w / wPref)) - Math.abs(Math.log(b.params.w / wPref)) : 0) || near(a) - near(b) || area(a) - area(b) || err(a) - err(b);
  });
  const best = cands[0];
  const e = err(best);
  // Off by more than half: not a coarse size but a value out of reach (w or m held, or a slip of unit).
  if (best.value > target * 1.5 || best.value < target / 1.5) {
    const u = dev.kind === "resistor" ? "Ω" : "F";
    const low = best.value > target;
    const fix =
      dev.kind === "resistor"
        ? low
          ? "Give a wider w or a larger m (copies in parallel), or use a resistor of lower sheet resistance."
          : "Allow more segments in series (maxSegments) or a longer maxL, or use a resistor of higher sheet resistance."
        : low
          ? "Give a smaller w, or use a smaller capacitor (or an ideal one for a testbench)."
          : "Give a larger w or m, or use a denser capacitor.";
    throw new PassiveSizeError(`${dev.label} cannot reach ${eng(target, u)}${opts.w !== undefined ? ` at w ${um(wFixed!)}` : ""}${opts.m !== undefined ? ` with m ${opts.m}` : ""}${opts.maxL !== undefined ? ` within l ${um(opts.maxL)}` : ""}: the closest is ${eng(best.value, u)}. ${fix}`);
  }
  if (e > tol) notes.push(`The closest ${dev.label} on offer is ${e.toFixed(2)} % off (the sizes it comes in are too coarse for ${tol} %).`);
  if ((best.params.m ?? 1) > 1) notes.push(dev.kind === "resistor" ? `m ${best.params.m} in parallel: one instance at the minimum length is already above the value.` : `m ${best.params.m}: one plate within the size limits holds less.`);
  if (best.segments > 1) notes.push(`${best.segments} in series: one instance would be longer than ${um(L.hi)}.`);
  const model =
    dev.kind === "resistor"
      ? (() => {
          const r = resistanceAt((dev.noise as Extract<NonNullable<PdkDevice["noise"]>, { kind: "resistor" }>).resistance, best.params.w ?? 0);
          return `R = (${r.rsh} Ω/sq · l + ${r.rc} Ω·µm) / (w ${r.dw < 0 ? `+ ${-r.dw}` : `− ${r.dw}`} µm) / m${best.segments > 1 ? ` × ${best.segments} in series` : ""}`;
        })()
      : `C = (${dev.capacitance!.areaFfPerUm2} fF/µm² · w·l + ${dev.capacitance!.perimFfPerUm} fF/µm · 2(w + l)${dev.capacitance!.fixedFf ? ` + ${dev.capacitance!.fixedFf} fF` : ""})${dev.capacitance!.multiplier === false ? "" : " · m"}`;
  return {
    device: dev.id,
    kind: dev.kind as "resistor" | "capacitor",
    target,
    achieved: best.value,
    errorPct: Number((((best.value - target) / target) * 100).toFixed(4)),
    withinTolerance: e <= tol,
    params: best.params,
    segments: best.segments,
    areaUm2: Number(area(best).toPrecision(6)),
    model,
    notes,
  };
}

/**
 * The package's resistor or capacitor to realise a value with when none is named: one it can size
 * (measured data, a capacitance that holds still with bias and multiplies by m). A resistor: the
 * highest sheet resistance that still takes at least three squares at its default width (so the
 * ends and the width bias stay small), else the lowest one. A capacitor: the densest. Ties (2 %)
 * go to the one listed first. Null when the package has none.
 */
export function defaultPassiveDevice(pdk: Pdk, kind: "resistor" | "capacitor", target: number, opts: { fits?: (device: string) => boolean } = {}): PdkDevice | null {
  const all = pdk.devices.filter((d) => d.kind === kind && !passiveSizeProblem(pdk, d.id) && !(kind === "capacitor" && (d.capacitance?.tuning || d.capacitance?.multiplier === false)));
  // Devices that fit what the design already uses (one process option throughout), when any do.
  const fitting = opts.fits ? all.filter((d) => opts.fits!(d.id)) : all;
  const ok = fitting.length ? fitting : all;
  if (!ok.length) return null;
  const score = (d: PdkDevice) => (kind === "resistor" ? (d.noise as Extract<NonNullable<PdkDevice["noise"]>, { kind: "resistor" }>).resistance.rsh : d.capacitance!.areaFfPerUm2);
  const pickTop = (list: PdkDevice[], higher: boolean) => list.reduce((a, d) => ((higher ? score(d) > score(a) * 1.02 : score(d) < score(a) / 1.02) ? d : a));
  if (kind === "capacitor") return pickTop(ok, true);
  const squares = ok.filter((d) => target / score(d) >= 3);
  return squares.length ? pickTop(squares, true) : pickTop(ok, false);
}

/** "2 kΩ" or "1.5 pF". */
export const passiveText = (kind: "resistor" | "capacitor", v: number) => eng(v, kind === "resistor" ? "Ω" : "F");

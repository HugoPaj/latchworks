// The noise a phase-noise transient injects (`sim.pnoise`, ngspice `trnoise`): every resistor's
// thermal noise and every transistor's own noise, at the top level and inside every block.
// Pure: runs in the UI, the CLI and tests.
//
// - Resistors (ideal and the package's): 4kT/R as a white current in parallel; a package
//   resistor's R comes from its measured `noise.resistance`.
// - MOSFETs: drain-current thermal and 1/f noise, cyclostationary: a 0 V source senses the drain
//   current and a B-source between drain and source draws unit noise times √S(Id(t)), with
//   S(Id) read from the package's measured tables (core/pdk.ts PdkDeviceNoise) through ngspice's
//   pwl() over ln|Id|. The noise follows the device through the cycle (none while it is off), as
//   a real oscillator's does.
// - Bipolars: collector and base shot noise 2q|Ic(t)| and 2q|Ib(t)|, and base 1/f noise.
//
// ngspice's trnoise, as measured on ngspice 47 (test/phase-noise-engine.test.ts):
//   trnoise(NA NT 0 0)      white, one-sided S = 2·NA²·NT up to 1/(2·NT);
//   trnoise(0 NT α NAMP)    1/f^α, one-sided S(f) = 2·NT·NAMP²·(2π·f·NT)^−α (Kasdin's filter;
//                           1/(π·f) at NAMP = 1, α = 1, whatever NT).
// A B-source multiplies a unit source (rms 1) by the coefficient that gives the density.

import type { BlockInstance, Circuit, ControlledInstance, DeviceInstance, Instance, InductorCoupling, PassiveInstance, SourceInstance, Subcircuit } from "./netlist.ts";
import { inductorModel } from "./layout-inductor.ts";
import { findDevice, type Pdk, type PdkDevice, type PdkDeviceNoise, type PdkMosNoiseTable, type PdkResistance } from "./pdk.ts";
import { fmt } from "./expr.ts";

/** Boltzmann's constant, J/K, and the elementary charge, C. */
export const BOLTZMANN = 1.380649e-23;
export const ELECTRON = 1.602176634e-19;

/** One-sided density (units²/Hz) of ngspice's trnoise(NA NT 0 0) below 1/(2·NT). */
export const whiteDensity = (na: number, nt: number) => 2 * na * na * nt;

/** One-sided density at f of ngspice's trnoise(0 NT α NAMP). */
export const flickerDensity = (namp: number, nt: number, alpha: number, f: number) => 2 * nt * namp * namp * (2 * Math.PI * f * nt) ** -alpha;

/**
 * Transient-noise source settings for a white density (V/√Hz or A/√Hz) up to `fmax`, plus an
 * optional 1/f^alpha part whose density is `flicker.k / f^alpha` (units²/Hz): samples every
 * 1/(2·fmax) seconds, with the rms and the 1/f amplitude that give those densities.
 */
export function trnoiseFromDensity(density: number, fmax: number, flicker?: { k: number; alpha: number }): { rms: number; step: number; alpha?: number; amp?: number } {
  if (!(density >= 0) || !(fmax > 0)) throw new Error("Transient noise needs a density of zero or more and a bandwidth above zero.");
  const step = 1 / (2 * fmax);
  const out: { rms: number; step: number; alpha?: number; amp?: number } = { rms: density * Math.sqrt(fmax), step };
  if (flicker && flicker.k > 0) {
    if (!(flicker.alpha > 0 && flicker.alpha < 2)) throw new Error("Transient 1/f noise needs an exponent above 0 and below 2 (ngspice's trnoise).");
    out.alpha = flicker.alpha;
    out.amp = Math.sqrt(flicker.k / flickerDensity(1, step, flicker.alpha, 1));
  }
  return out;
}

/** White thermal-noise current density of a resistor, A/√Hz (one-sided): √(4kT/R). */
export const resistorNoiseDensity = (ohms: number, celsius = 27) => Math.sqrt((4 * BOLTZMANN * (celsius + 273.15)) / ohms);

/** Gate-oxide capacitance assumed for a transistor whose package has none measured, F/µm². */
export const ASSUMED_COX = 1e-14;

/** White thermal-noise voltage density of a resistance, V/√Hz (one-sided): √(4kTR). */
export const voltageNoiseDensity = (ohms: number, celsius = 27) => Math.sqrt(4 * BOLTZMANN * (celsius + 273.15) * ohms);

/**
 * Effective lumped gate resistance Rg (Ω) of a MOSFET from the PDK's poly sheet resistance and
 * contact resistance: distributed one-side-contacted finger resistance R_sh·(W/nf)/(3·L) + R_cont,
 * divided across nf·m parallel fingers.
 */
export function mosGateResistance(pdk: Pdk, dev: PdkDevice, inst: DeviceInstance): number {
  const p = deviceParams(dev, inst);
  const w = p.w, l = p.l;
  if (!(w > 0) || !(l > 0)) return 0;
  const nf = Math.max(1, p.nf ?? p.ng ?? 1);
  const m = Math.max(1, p.m ?? 1);
  const wf = w / nf;
  const rshPoly = pdk.layout?.parasitics?.layers?.POLY?.sheetRes ?? 10;
  const rCont = pdk.layout?.parasitics?.layers?.CONT?.cutRes ?? 15;
  return ((rshPoly * wf) / (3 * l) + rCont) / (nf * m);
}

/** Effective base resistance Rb (Ω) of a BJT/HBT, scaled by m·nx parallel emitters. */
export function bjtBaseResistance(dev: PdkDevice, inst: DeviceInstance): number {
  const p = deviceParams(dev, inst);
  const mult = Math.max(1, (p.m ?? 1) * (p.nx ?? 1));
  const rb1 = dev.noise?.kind === "bjt" && dev.noise.rb !== undefined ? dev.noise.rb : 50;
  return rb1 > 0 ? rb1 / mult : 0;
}

/** g(j, b) = j / (0.5 + √(0.25 + j/b)): the EKV shape of a MOSFET's gm against its current per square. */
export const ekvShape = (j: number, b: number) => j / (0.5 + Math.sqrt(0.25 + j / b));

type MosNoise = Extract<PdkDeviceNoise, { kind: "mos" }>;

/** Current per µm of width the tables are read over at run time: 10⁻¹⁶ A/µm (off) up to ten times the highest measured. */
const J_FLOOR = 1e-16;

/**
 * Generic long-channel MOS noise for a device the package has not measured, as a table at the
 * given length: thermal 4kT·γ·gm with γ/n ≈ ½ (2q·Id in weak inversion, 4kT·⅔·gm/1.3 in strong)
 * over the EKV shape with a specific current of 0.3 µA per square; no 1/f noise.
 */
export function genericMosNoise(l: number): MosNoise {
  const j = Array.from({ length: 21 }, (_, k) => 10 ** (-12 + k / 2));
  return { kind: "mos", lengths: [{ l, j, th: j.map((x) => (2 * ELECTRON * ekvShape(x * l, 3e-7)) / l) }], celsius: 27, measured: "generic long-channel estimate" };
}

/** ln S at ln j on one length's table: linear between points, slope `lowSlope` below the first, the last segment's slope above. */
function lnAt(t: PdkMosNoiseTable, ys: number[], lowSlope: number, lnj: number): number {
  const x = t.j.map(Math.log);
  const y = ys.map((v) => Math.log(Math.max(v, 1e-300)));
  if (lnj <= x[0]) return y[0] + lowSlope * (lnj - x[0]);
  for (let i = 1; i < x.length; i++) if (lnj <= x[i]) return y[i - 1] + ((y[i] - y[i - 1]) * (lnj - x[i - 1])) / (x[i] - x[i - 1]);
  const n = x.length - 1;
  return y[n] + ((y[n] - y[n - 1]) / (x[n] - x[n - 1] || 1)) * (lnj - x[n]);
}

/** ln S per µm of width at length l and current per µm j: log-log between the two nearest lengths (the end ones outside). */
function lnPerWidth(noise: MosNoise, l: number, j: number, which: "th" | "fl"): number | null {
  const tables = [...noise.lengths].sort((a, b) => a.l - b.l).filter((t) => (which === "th" ? t.th : t.fl)?.length === t.j.length);
  if (!tables.length) return null;
  const lnj = Math.log(Math.max(j, 1e-300));
  const read = (t: PdkMosNoiseTable) => lnAt(t, which === "th" ? t.th : t.fl!, which === "th" ? 1 : 2, lnj);
  if (l <= tables[0].l) return read(tables[0]);
  for (let i = 1; i < tables.length; i++) {
    if (l <= tables[i].l) {
      const a = Math.log(tables[i - 1].l), b = Math.log(tables[i].l);
      return read(tables[i - 1]) + ((read(tables[i]) - read(tables[i - 1])) * (Math.log(l) - a)) / (b - a);
    }
  }
  return read(tables[tables.length - 1]);
}

/** Drain thermal and 1/f noise of a MOSFET at drain current `id`, A²/Hz (1/f part at 1 Hz). */
export function mosNoise(noise: MosNoise, w: number, l: number, m: number, id: number, celsius = noise.celsius): { thermal: number; flicker1Hz: number; ef: number } {
  const wm = w * m;
  const j = Math.abs(id) / wm;
  const th = lnPerWidth(noise, l, j, "th");
  const fl = lnPerWidth(noise, l, j, "fl");
  const tRatio = (celsius + 273.15) / (noise.celsius + 273.15);
  return { thermal: th === null ? 0 : wm * Math.exp(th) * tRatio, flicker1Hz: fl === null ? 0 : wm * Math.exp(fl), ef: noise.ef ?? 1 };
}

/** The current grid (per µm of width) a device's run-time table uses: the measured currents of its nearest length, and the ends. */
function runGrid(noise: MosNoise, l: number): number[] {
  const near = [...noise.lengths].sort((a, b) => Math.abs(Math.log(a.l / l)) - Math.abs(Math.log(b.l / l)))[0];
  const js = [...near.j].sort((a, b) => a - b);
  return [J_FLOOR, ...js.filter((x) => x > J_FLOOR), 10 * js[js.length - 1]];
}

/** The rsh, rc and dw of a resistor at one width: the width's own fit when it has one, else the package's fit. */
export function resistanceAt(r: PdkResistance, w: number): { rsh: number; rc: number; dw: number } {
  const own = r.widths?.find((x) => Math.abs(x.w - w) <= 1e-6 * Math.max(1, w));
  return own ? { rsh: own.rsh, rc: own.rc, dw: 0 } : r;
}

/** A package resistor's resistance from its measured noise data, Ω. */
export function pdkResistance(noise: Extract<PdkDeviceNoise, { kind: "resistor" }>, w: number, l: number, m: number): number {
  const r = resistanceAt(noise.resistance, w);
  return (r.rsh * l + r.rc) / Math.max(w - r.dw, 1e-3 * w) / Math.max(m, 1);
}

export interface PhaseNoiseInjectionOptions {
  /** Bandwidth of the white noise, Hz. */
  fmax: number;
  /** Amplitude scale of every source (taken off the result again). */
  scale: number;
  celsius: number;
  /** Length of the transient, s: bounds the 1/f sources' sample count. */
  stop: number;
  /** Transistors' own noise (default on). */
  devices?: boolean;
  /** Their 1/f noise (default on). */
  flicker?: boolean;
  /** Gate (Rg + induced gate) and base (Rb) thermal resistance noise (default on). */
  gateBaseNoise?: boolean;
  /** Extra white density between the output and its reference, A/√Hz. */
  extra?: { density: number; p: string; n: string };
}

/** What the phase-noise transient was given: shown with the result so nobody mistakes what was modelled. */
export interface PhaseNoiseInjection {
  /** Ideal resistors with 4kT/R. */
  resistors: number;
  /** The package's resistors with 4kT/R from their measured resistance. */
  pdkResistors: number;
  /** MOSFETs with drain thermal noise (cyclostationary). */
  mos: number;
  /** Bipolars with collector and base shot noise. */
  bjt: number;
  /** Devices with 1/f noise. */
  flicker: number;
  /** MOSFETs/BJTs with gate (Rg + induced gate) or base (Rb) thermal noise. */
  gateBase: number;
  /** White-noise bandwidth, Hz. */
  fmaxHz: number;
  /** Highest frequency of the 1/f sources, Hz (their sample count is bounded). */
  flickerFmaxHz: number | null;
  /** Extra density across the output, A/√Hz. */
  extraDensity: number | null;
  scale: number;
  /** Parts given noise from an estimate, and why. */
  assumed: string[];
  /** The package's spiral inductors, and EM coil models written as R, L, C and K (`rlckSubcircuit`), with 4kT/R in every resistor of their model (the coil's series and skin resistance, the substrate under it). */
  inductors?: number;
  /** Parts left noiseless, and why (diodes, capacitors and ideal inductors are noiseless by nature). */
  skipped: string[];
}

/** The most 1/f samples a source may draw (ngspice holds them all: 8 bytes each). */
export const FLICKER_MAX_SAMPLES = 2 ** 20;

const safe = (id: string) => id.replace(/[^A-Za-z0-9_]/g, "_");

interface Ctx {
  pdk: Pdk;
  o: Required<Omit<PhaseNoiseInjectionOptions, "extra">>;
  /** White unit source: trnoise(1 nt 0 0); density 2·nt. */
  nt: number;
  /** 1/f unit sources' step. */
  ntf: number;
  summary: PhaseNoiseInjection;
  assumedDevices: Set<string>;
  /** Devices whose oxide capacitance was assumed (said once each). */
  assumedCox: Set<string>;
  /** Spiral inductors' models rebuilt as blocks with their resistors' noise, by name. */
  coils: Map<string, Subcircuit>;
}

const deviceParams = (dev: PdkDevice, inst: DeviceInstance) => {
  const p: Record<string, number> = {};
  for (const [k, def] of Object.entries(dev.params)) p[k] = inst.params?.[k] ?? def.default;
  return p;
};
const pinOf = (dev: PdkDevice, role: string) => dev.pins.find((p) => p.role === role)?.name;

/** Unit sources (white, and 1/f of exponent `ef`), each `V<name> <name> 0`. */
function unitWhite(name: string, ctx: Ctx): SourceInstance {
  return { id: name, source: "voltage", conn: { p: name, n: "0" }, dc: 0, trnoise: { rms: 1, step: ctx.nt, alpha: 0, amp: 0 } };
}
function unitFlicker(name: string, ef: number, ctx: Ctx): SourceInstance {
  return { id: name, source: "voltage", conn: { p: name, n: "0" }, dc: 0, trnoise: { rms: 0, step: ctx.ntf, alpha: ef, amp: 1 } };
}

/** `sqrt(i(V)²+i0²)`: the sensed current's magnitude, smooth through zero. */
const magnitude = (sense: string, i0: number) => `sqrt(i(V${sense})*i(V${sense})+${fmt(i0 * i0)})`;

function injectMos(inst: DeviceInstance, dev: PdkDevice, ctx: Ctx): Instance[] | null {
  const d = pinOf(dev, "drain");
  const g = pinOf(dev, "gate");
  const s = pinOf(dev, "source");
  if (!d || !s) return null;
  const p = deviceParams(dev, inst);
  const w = p.w, l = p.l, m = p.m ?? 1;
  if (!(w > 0) || !(l > 0)) return null;
  const measured = dev.noise?.kind === "mos" ? dev.noise : null;
  const noise = measured ?? genericMosNoise(l);
  if (!measured && !ctx.assumedDevices.has(dev.id)) {
    ctx.assumedDevices.add(dev.id);
    ctx.summary.assumed.push(`${dev.id}: no measured noise in the package, so a generic long-channel estimate (thermal only, no 1/f). Run node tools/measure-noise.ts ${ctx.pdk.id} --write.`);
  }
  const wm = w * m;
  const id = safe(inst.id);
  const sense = `pns_${id}`, inner = `pnd_${id}`, uw = `pnw_${id}`, uf = `pnf_${id}`;
  const dNet = inst.conn[d];
  const sNet = inst.conn[s];
  const gNet = g ? inst.conn[g] : undefined;
  // The B-source draws the unit source times √(S/density of the unit source): exp(½·(ln S − ln density)),
  // ln S read by pwl() over ln(|Id|/(W·m)) from a table made for this device's size.
  const grid = runGrid(noise, l);
  const lnj = `ln(${magnitude(sense, J_FLOOR * wm)}*${fmt(1 / wm)})`;
  const tRatio = (ctx.o.celsius + 273.15) / (noise.celsius + 273.15);
  const table = (which: "th" | "fl", unitDensity: number) => grid.map((j) => `${fmt(Math.log(j))},${fmt(0.5 * ((lnPerWidth(noise, l, j, which) ?? -700) + Math.log(wm) - Math.log(unitDensity)))}`).join(",");
  const terms = [`v(${uw})*exp(pwl(${lnj},${table("th", (2 * ctx.nt) / tRatio)}))`];
  const rg = g && gNet && ctx.o.gateBaseNoise ? mosGateResistance(ctx.pdk, dev, inst) : 0;
  const conn: Record<string, string> = { ...inst.conn, [d]: inner };
  const extraGate: Instance[] = [];
  if (rg > 0 && g && gNet) {
    const pg = `png_${id}`;
    conn[g] = pg;
    extraGate.push({
      id: `pnrg_${id}`,
      source: "voltage",
      conn: { p: gNet, n: pg },
      dc: 0,
      trnoise: trnoiseFromDensity(ctx.o.scale * voltageNoiseDensity(rg, ctx.o.celsius), ctx.o.fmax),
    });
    // Cyclostationary induced gate current noise (S_ig = 4kT·δ·(ω·Cgs)²/(5·gm), δ=4/3) via an
    // isolated RC-limited dummy capacitor branch (zero circuit loading; exact ω² spectrum up to fmax).
    const cDum = 1e-15;
    const rDum = 1 / (4 * Math.PI * ctx.o.fmax * cDum);
    // The channel's oxide capacitance per area, measured from the package's models (tools/measure-noise.ts).
    const coxPerUm2 = noise.cox ?? ASSUMED_COX;
    if (measured && noise.cox === undefined && !ctx.assumedCox.has(dev.id)) {
      ctx.assumedCox.add(dev.id);
      ctx.summary.assumed.push(`${dev.id}: induced gate noise with an assumed oxide capacitance of ${ASSUMED_COX * 1e15} fF/µm²; the package has no measured one. Run node tools/measure-noise.ts ${ctx.pdk.id} --write.`);
    }
    const cgs = (2 / 3) * coxPerUm2 * wm * l;
    const igSrc = `pnigv_${id}`, igMid = `pnigm_${id}`, igCap = `pnigc_${id}`;
    const kT = BOLTZMANN * (ctx.o.celsius + 273.15);
    const delta = 4 / 3;
    const gamma = 2 / 3;
    // Channel inversion onset (EKV specific current per µm): below jSpec, Cgs_ch ∝ j so Cgs_ch²/gm ∝ j → 0 smoothly.
    const jSpec = 3e-7 / Math.max(l, 0.05);
    const igTable = grid.map((j) => {
      const lnSth = lnPerWidth(noise, l, j, "th") ?? -700;
      const sid = wm * Math.exp(lnSth) * tRatio;
      const gmEst = Math.max(sid / (4 * kT * gamma), 1e-15);
      const onFrac = j / (j + jSpec);
      const sigPerW2 = ((4 * kT * delta) / (5 * gmEst)) * (cgs * onFrac) ** 2;
      const gain = Math.sqrt(Math.max(sigPerW2 / (2 * ctx.nt * cDum * cDum), 1e-300));
      return `${fmt(Math.log(j))},${fmt(Math.log(gain))}`;
    }).join(",");
    // Its level follows |Id|/(W·m) through a low-pass of half a noise step, not the drain current
    // itself: read at once, the product of that current and the spiky dummy branch's stalls ngspice
    // ("Timestep too small") once the gate sits on wiring resistance instead of a source, as after
    // layout. Half a step lags the cycle by at most an eighth of the noise band's period. The filter
    // is a current (the density in mA/µm) into 1 Ω and a capacitor, so its node is the capacitor's
    // state rather than a source's node ngspice must settle as the current passes zero, and the
    // logarithm is taken after it.
    const magRaw = `pnia_${id}`, magLow = `pnil_${id}`;
    const lnLow = `ln(max(v(${magLow}),${fmt(J_FLOOR * 1e3)})*1e-3)`;
    extraGate.push(
      unitWhite(igSrc, ctx),
      { id: `pnigr_${id}`, passive: "r", conn: { p: igSrc, n: igMid }, value: rDum },
      { id: igCap, passive: "c", conn: { p: igMid, n: "0" }, value: cDum },
      { id: magRaw, behavioral: "current", conn: { p: "0", n: magLow }, expr: `${magnitude(sense, J_FLOOR * wm)}*${fmt(1e3 / wm)}` },
      { id: `pnilr_${id}`, passive: "r", conn: { p: magLow, n: "0" }, value: 1 },
      { id: `pnilc_${id}`, passive: "c", conn: { p: magLow, n: "0" }, value: ctx.nt / 2 },
      { id: `pnig_${id}`, behavioral: "current", conn: { p: gNet, n: sNet }, expr: `${fmt(ctx.o.scale)}*i(V${igSrc})*exp(pwl(${lnLow},${igTable}))` },
    );
    ctx.summary.gateBase++;
  }
  const out: Instance[] = [
    { ...inst, conn },
    { id: sense, source: "voltage", conn: { p: dNet, n: inner }, dc: 0 },
    unitWhite(uw, ctx),
    ...extraGate,
  ];
  const hasFlicker = noise.lengths.some((t) => t.fl?.length === t.j.length);
  if (hasFlicker && ctx.o.flicker) {
    const ef = Math.min(Math.max(noise.ef ?? 1, 0.05), 1.95);
    terms.push(`v(${uf})*exp(pwl(${lnj},${table("fl", flickerDensity(1, ctx.ntf, ef, 1))}))`);
    out.push(unitFlicker(uf, ef, ctx));
    ctx.summary.flicker++;
  }
  out.push({ id: `pn_${id}`, behavioral: "current", conn: { p: dNet, n: sNet }, expr: `${fmt(ctx.o.scale)}*(${terms.join("+")})` });
  ctx.summary.mos++;
  return out;
}

function injectBjt(inst: DeviceInstance, dev: PdkDevice, ctx: Ctx): Instance[] | null {
  const c = pinOf(dev, "collector");
  const b = pinOf(dev, "base");
  const e = pinOf(dev, "emitter");
  if (!c || !b || !e) return null;
  const noise = dev.noise?.kind === "bjt" ? dev.noise : null;
  if (!noise?.flicker && ctx.o.flicker && !ctx.assumedDevices.has(dev.id)) {
    ctx.assumedDevices.add(dev.id);
    ctx.summary.assumed.push(`${dev.id}: shot noise only; the package has no measured base 1/f noise. Run node tools/measure-noise.ts ${ctx.pdk.id} --write.`);
  }
  const id = safe(inst.id);
  const sc = `pnsc_${id}`, sb = `pnsb_${id}`, ic = `pnic_${id}`, ib = `pnib_${id}`;
  const wc = `pnwc_${id}`, wb = `pnwb_${id}`, fb = `pnfb_${id}`;
  const cNet = inst.conn[c], bNet = inst.conn[b], eNet = inst.conn[e];
  const k = (2 * ELECTRON) / (2 * ctx.nt);
  const i0 = 1e-15;
  const baseTerms = [`v(${wb})*sqrt(${fmt(k)}*${magnitude(sb, i0)})`];
  const rb = ctx.o.gateBaseNoise ? bjtBaseResistance(dev, inst) : 0;
  const bDevNet = rb > 0 ? `pnibr_${id}` : ib;
  const out: Instance[] = [
    { ...inst, conn: { ...inst.conn, [c]: ic, [b]: bDevNet } },
    { id: sc, source: "voltage", conn: { p: cNet, n: ic }, dc: 0 },
    { id: sb, source: "voltage", conn: { p: bNet, n: ib }, dc: 0 },
    ...(rb > 0
      ? [{ id: `pnrb_${id}`, source: "voltage" as const, conn: { p: ib, n: bDevNet }, dc: 0, trnoise: trnoiseFromDensity(ctx.o.scale * voltageNoiseDensity(rb, ctx.o.celsius), ctx.o.fmax) }]
      : []),
    unitWhite(wc, ctx),
    unitWhite(wb, ctx),
    { id: `pnc_${id}`, behavioral: "current", conn: { p: cNet, n: eNet }, expr: `${fmt(ctx.o.scale)}*v(${wc})*sqrt(${fmt(k)}*${magnitude(sc, i0)})` },
  ];
  if (rb > 0) ctx.summary.gateBase++;
  const fl = noise?.flicker;
  if (fl && ctx.o.flicker) {
    const p = deviceParams(dev, inst);
    const mult = Math.max(1, (p.m ?? 1) * (p.nx ?? 1));
    const ef = Math.min(Math.max(fl.ef, 0.05), 1.95);
    // N uncorrelated parallel emitters sharing total base current Ib = N·Ib1 have PSD
    // N·kf·(Ib/N)^af = kf·Ib^af·N^(1−af), so amplitude scales by N^((1−af)/2).
    const kfl = Math.sqrt(fl.kf / flickerDensity(1, ctx.ntf, ef, 1)) * Math.pow(mult, (1 - fl.af) / 2);
    // √(kf·|Ib|^af) = √kf·|Ib|^(af/2)
    baseTerms.push(`v(${fb})*${fmt(kfl)}*exp(${fmt(fl.af / 2)}*ln(${magnitude(sb, i0)}))`);
    out.push(unitFlicker(fb, ef, ctx));
    ctx.summary.flicker++;
  }
  out.push({ id: `pnb_${id}`, behavioral: "current", conn: { p: bNet, n: eNet }, expr: `${fmt(ctx.o.scale)}*(${baseTerms.join("+")})` });
  ctx.summary.bjt++;
  return out;
}

/**
 * A noise current between p and n of the given one-sided density: trnoise on a voltage source of
 * its own, turned into current by a unit VCCS. Never trnoise on a current source: ngspice 47 stalls
 * ("Timestep too small" at the second noise step) when a circuit has trnoise on both current and
 * voltage sources, as every circuit with a resistor and a transistor here would.
 */
function noiseCurrent(name: string, p: string, n: string, density: number, fmax: number): [SourceInstance, ControlledInstance] {
  const unit = `pnu_${name}`;
  return [
    { id: unit, source: "voltage", conn: { p: unit, n: "0" }, dc: 0, trnoise: trnoiseFromDensity(density, fmax) },
    { id: `pn_${name}`, controlled: "vccs", conn: { p, n, cp: unit, cn: "0" }, gain: 1 },
  ];
}

function resistorSource(id: string, p: string, n: string, ohms: number, ctx: Ctx): Instance[] {
  return noiseCurrent(safe(id), p, n, ctx.o.scale * resistorNoiseDensity(ohms, ctx.o.celsius), ctx.o.fmax);
}

/**
 * A spiral inductor drawn as the package's coil, as a block of its model's own R, L, C and K with
 * 4kT/R across every resistor: the coil's loss is the noise of an LC tank, which the model written
 * as text (`{spiral}` in the netlister) would leave out. A string says why it could not be.
 */
function noisyCoil(inst: DeviceInstance, dev: PdkDevice, ctx: Ctx): BlockInstance | string {
  if (!dev.spice.includes("{spiral}")) return "its model is not the package's drawn coil, so its loss has no noise here.";
  const roles = ["plus", "minus", ...(dev.pins.some((p) => p.role === "centretap") ? ["centretap"] : []), "substrate"];
  const pins = roles.map((r) => pinOf(dev, r));
  if (pins.some((p) => !p || !inst.conn[p])) return "its pins could not be read, so its loss has no noise here.";
  let model: ReturnType<typeof inductorModel>;
  try {
    model = inductorModel(ctx.pdk, dev, deviceParams(dev, inst));
  } catch (e) {
    return `${(e as Error).message} Its loss has no noise here.`;
  }
  const name = `${model.name}_pn`;
  if (!ctx.coils.has(name)) {
    const parts: PassiveInstance[] = [];
    const couplings: InductorCoupling[] = [];
    for (const line of model.lines.join("\n").split("\n")) {
      const w = line.trim().split(/\s+/);
      const kind = w[0]?.[0]?.toLowerCase();
      if (kind === "r" || kind === "l" || kind === "c") parts.push({ id: w[0].slice(1), passive: kind, conn: { p: w[1], n: w[2] }, value: Number(w[3]) });
      else if (kind === "k") couplings.push({ id: w[0].slice(1), l1: w[1], l2: w[2], k: Number(w[3]) });
    }
    if (!parts.length || parts.some((p) => !(p.value > 0)) || couplings.some((c) => !Number.isFinite(c.k))) return "its model could not be read, so its loss has no noise here.";
    // Its resistors are the coil's, counted as one inductor, not as resistors of the circuit.
    const before = ctx.summary.resistors;
    const instances = injectList(parts, ctx, name) as Subcircuit["instances"];
    ctx.summary.resistors = before;
    ctx.coils.set(name, { name, ports: [...(roles.length === 4 ? ["p", "n", "ct"] : ["p", "n"]), "sub"], instances, couplings });
  }
  ctx.summary.inductors = (ctx.summary.inductors ?? 0) + 1;
  return { id: inst.id, block: name, nets: pins.map((p) => inst.conn[p!]) };
}

function injectList<T extends Instance>(instances: T[], ctx: Ctx, scope: string): Instance[] {
  const out: Instance[] = [];
  const where = (id: string) => (scope ? `${scope}/${id}` : id);
  for (const inst of instances) {
    if ("passive" in inst && inst.passive === "r") {
      out.push(inst);
      if (inst.value > 0) {
        out.push(...resistorSource(inst.id, inst.conn.p, inst.conn.n, inst.value, ctx));
        ctx.summary.resistors++;
      }
      continue;
    }
    if (!("device" in inst)) {
      out.push(inst);
      continue;
    }
    const devInst = inst as DeviceInstance;
    let dev: PdkDevice;
    try {
      dev = findDevice(ctx.pdk, devInst.device);
    } catch {
      out.push(inst);
      continue;
    }
    if (dev.kind === "resistor") {
      out.push(inst);
      const p = deviceParams(dev, devInst);
      const plus = pinOf(dev, "plus"), minus = pinOf(dev, "minus");
      if (dev.noise?.kind === "resistor" && plus && minus && p.w > 0 && p.l > 0) {
        out.push(...resistorSource(devInst.id, devInst.conn[plus], devInst.conn[minus], pdkResistance(dev.noise, p.w, p.l, p.m ?? 1), ctx));
        ctx.summary.pdkResistors++;
      } else ctx.summary.skipped.push(`${where(devInst.id)} (${dev.id}): no measured resistance in the package, so no thermal noise. Run node tools/measure-noise.ts ${ctx.pdk.id} --write.`);
      continue;
    }
    if (dev.kind === "inductor") {
      const made = noisyCoil(devInst, dev, ctx);
      if (typeof made === "string") {
        out.push(inst);
        ctx.summary.skipped.push(`${where(devInst.id)} (${dev.id}): ${made}`);
      } else out.push(made);
      continue;
    }
    if (!ctx.o.devices || (dev.kind !== "nmos" && dev.kind !== "pmos" && dev.kind !== "npn" && dev.kind !== "pnp")) {
      out.push(inst);
      continue;
    }
    const made = dev.kind === "nmos" || dev.kind === "pmos" ? injectMos(devInst, dev, ctx) : injectBjt(devInst, dev, ctx);
    if (made) out.push(...made);
    else {
      out.push(inst);
      ctx.summary.skipped.push(`${where(devInst.id)} (${dev.id}): its pins or size could not be read, so it is noiseless.`);
    }
  }
  return out;
}

const SPICE_SCALE: Record<string, number> = { t: 1e12, g: 1e9, meg: 1e6, k: 1e3, m: 1e-3, mil: 25.4e-6, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15, a: 1e-18 };

/** A plain SPICE number (`2239.58`, `1.35e-11`, `40f`); null for an expression or a parameter. */
export function spiceValue(tok: string): number | null {
  const m = /^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)(meg|mil|[tgkmunpfa])?$/i.exec(tok);
  const v = m ? Number(m[1]) * (m[2] ? SPICE_SCALE[m[2].toLowerCase()] : 1) : NaN;
  return Number.isFinite(v) ? v : null;
}

/**
 * A SPICE block written as text that holds only R, L, C and K elements of plain values (the RLCK
 * model of an EM-extracted coil, `rfModelIntoProject`), as a block whose resistors can be given
 * their noise. Null for anything else (another element, a parameter, an expression, two blocks).
 */
export function rlckSubcircuit(raw: string): (Omit<Subcircuit, "instances"> & { instances: PassiveInstance[] }) | null {
  const lines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.replace(/\s;.*$|\s\$.*$/, "").trim();
    if (!t || t.startsWith("*")) continue;
    if (t.startsWith("+")) {
      if (!lines.length) return null;
      lines[lines.length - 1] += ` ${t.slice(1)}`;
    } else lines.push(t);
  }
  const head = /^\.subckt\s+(\S+)((?:\s+\S+)*)$/i.exec(lines[0] ?? "");
  if (!head || !/^\.ends\b/i.test(lines[lines.length - 1] ?? "")) return null;
  const ports = head[2].trim().split(/\s+/).filter(Boolean);
  if (!ports.length || ports.some((q) => q.includes("=") || /^params:$/i.test(q))) return null;
  const instances: PassiveInstance[] = [];
  const couplings: InductorCoupling[] = [];
  const names = new Set<string>();
  const coupled: string[][] = [];
  for (const line of lines.slice(1, -1)) {
    const w = line.trim().split(/\s+/);
    const kind = w[0][0].toLowerCase();
    const v = w.length === 4 ? spiceValue(w[3]) : null;
    if (v === null || w[0].length < 2 || names.has(w[0].toLowerCase())) return null;
    names.add(w[0].toLowerCase());
    if (kind === "r" || kind === "l" || kind === "c") {
      if (!(v > 0)) return null;
      instances.push({ id: w[0].slice(1), passive: kind, conn: { p: w[1], n: w[2] }, value: v });
    } else if (kind === "k" && Math.abs(v) <= 1) {
      couplings.push({ id: w[0].slice(1), l1: w[1], l2: w[2], k: v });
      coupled.push([w[1], w[2]]);
    } else return null;
  }
  if (!instances.length) return null;
  // Each coupling names two distinct inductors of the block, kept by their id (the netlister writes
  // `L<id>`; matching the written name, `LL1` stays apart from `L1`).
  const inductorId = (ref: string) => instances.find((i) => i.passive === "l" && `l${i.id}`.toLowerCase() === ref.toLowerCase())?.id;
  for (let k = 0; k < couplings.length; k++) {
    const [a, b] = coupled[k].map(inductorId);
    if (a === undefined || b === undefined || a === b) return null;
    couplings[k] = { ...couplings[k], l1: a, l2: b };
  }
  return { name: head[1], ports, instances, ...(couplings.length ? { couplings } : {}) };
}

/**
 * The circuit with its noise for a phase-noise transient: every resistor's and (with `devices`)
 * every transistor's, at the top level and inside every block it defines (each placement of a
 * block draws its own noise). A SPICE block written as text gets its resistors' noise when it is
 * R, L, C and K only (an EM coil's model: `rlckSubcircuit`, counted in `inductors`); any other
 * stays noiseless and is listed in `skipped`.
 */
export function injectPhaseNoise(circuit: Circuit, pdk: Pdk, opts: PhaseNoiseInjectionOptions): { circuit: Circuit; injection: PhaseNoiseInjection } {
  if (!(opts.fmax > 0)) throw new Error("Phase noise: the noise bandwidth must be above zero.");
  const nt = 1 / (2 * opts.fmax);
  const ntf = Math.max(nt, opts.stop > 0 ? opts.stop / FLICKER_MAX_SAMPLES : nt);
  const summary: PhaseNoiseInjection = { resistors: 0, pdkResistors: 0, mos: 0, bjt: 0, flicker: 0, gateBase: 0, fmaxHz: opts.fmax, flickerFmaxHz: null, extraDensity: null, scale: opts.scale, assumed: [], skipped: [] };
  const ctx: Ctx = { pdk, o: { fmax: opts.fmax, scale: opts.scale, celsius: opts.celsius, stop: opts.stop, devices: opts.devices ?? true, flicker: opts.flicker ?? true, gateBaseNoise: opts.gateBaseNoise ?? true }, nt, ntf, summary, assumedDevices: new Set(), assumedCox: new Set(), coils: new Map() };
  const subcircuits: Subcircuit[] = (circuit.subcircuits ?? []).map((s) => ({ ...s, instances: injectList(s.instances, ctx, s.name) as Subcircuit["instances"] }));
  const instances = injectList(circuit.instances, ctx, "");
  if (opts.extra && opts.extra.density > 0) {
    instances.push(...noiseCurrent("extra", opts.extra.p, opts.extra.n, opts.scale * opts.extra.density, opts.fmax));
    summary.extraDensity = opts.extra.density;
  }
  if (summary.flicker) summary.flickerFmaxHz = 1 / (2 * ntf);
  // An EM coil's RLCK model: its resistors' 4kT/R is the coil's and the substrate's loss, the
  // dominant noise of an LC tank. Counted as an inductor, as the package's coils are.
  // A block stays text when a block of its name is already written (the netlister writes repeated
  // text blocks once), or when a node of it is the circuit's ground under another name than 0, which
  // the netlister turns into 0 inside a block it writes itself.
  // A name that more than one different text block defines is left to the netlister as text.
  const raw: string[] = [];
  const taken = new Set([...subcircuits.map((b) => b.name.toLowerCase()), ...[...ctx.coils.keys()].map((n) => n.toLowerCase())]);
  const texts = new Map<string, Set<string>>();
  for (const text of circuit.rawSubckts ?? [])
    for (const m of text.matchAll(/^\s*\.subckt\s+(\S+)/gim)) texts.set(m[1].toLowerCase(), (texts.get(m[1].toLowerCase()) ?? new Set()).add(text.trim()));
  const read = new Set<string>();
  const ground = circuit.ground && circuit.ground !== "0" ? circuit.ground : null;
  for (const text of circuit.rawSubckts ?? []) {
    const block = rlckSubcircuit(text);
    const name = block?.name.toLowerCase() ?? "";
    if (block && read.has(name)) continue;
    if (!block || taken.has(name) || texts.get(name)!.size > 1 || (ground && [...block.ports, ...block.instances.flatMap((i) => [i.conn.p, i.conn.n])].includes(ground))) {
      raw.push(text);
      continue;
    }
    read.add(name);
    const before = summary.resistors;
    subcircuits.push({ ...block, instances: injectList(block.instances, ctx, block.name) as Subcircuit["instances"] });
    if (summary.resistors > before) summary.inductors = (summary.inductors ?? 0) + 1;
    summary.resistors = before;
  }
  if (raw.length) {
    const names = raw.map((t) => /^\s*\.subckt\s+(\S+)/im.exec(t)?.[1]).filter(Boolean);
    summary.skipped.push(`${raw.length} SPICE block${raw.length > 1 ? "s" : ""} written as text${names.length ? ` (${names.join(", ")})` : ""}: noiseless, since only a block of R, L, C and K with plain values can be given its noise here.`);
  }
  const all = [...subcircuits, ...ctx.coils.values()];
  return { circuit: { ...circuit, instances, ...(all.length ? { subcircuits: all } : {}), ...(circuit.rawSubckts ? { rawSubckts: raw } : {}) }, injection: summary };
}

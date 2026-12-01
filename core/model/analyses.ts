// Simulation settings of a cell -> the analyses the netlister understands, plus defaults,
// the lists the settings forms choose from, and plain-language validation.

import type { Analysis, SimOptions } from "../netlist.ts";
import type { Pdk } from "../pdk.ts";
import { ENGINE_CAPABILITIES, type SimulatorEngine } from "../simulators.ts";
import type { Cell, SimSettings } from "./types.ts";

export type SimulatorId = SimulatorEngine;

declare module "./types.ts" {
  interface SimSettings {
    /** Simulator engine ("ngspice" when omitted). */
    engine?: SimulatorEngine;
  }
}

export function simEngine(sim: SimSettings): SimulatorId {
  return sim.engine ?? "ngspice";
}

export type AnalysisId = "tran" | "op" | "dc" | "ac" | "noise" | "stb" | "sp" | "hb" | "pz";

export const ANALYSIS_LABEL: Record<AnalysisId, string> = {
  tran: "Transient",
  op: "Operating point",
  dc: "DC sweep",
  ac: "AC",
  noise: "Noise",
  stb: "Stability",
  sp: "S-parameters",
  hb: "Harmonic balance",
  pz: "Pole-zero",
};

/** Whether the engine can run harmonic balance (Xyce can; the bundled ngspice 47 has neither .hb nor .pss). */
export const engineHasHb = (engine: SimulatorId) => ENGINE_CAPABILITIES[engine]?.harmonicBalance ?? false;
/** Whether the engine has a pole-zero analysis (the bundled ngspice does; Xyce and VACASK do not). */
export const engineHasPz = (engine: SimulatorId) => ENGINE_CAPABILITIES[engine]?.poleZero ?? false;
/** Whether the engine adds noise to sources during a transient run (ngspice's trnoise). */
export const engineHasTranNoise = (engine: SimulatorId) => ENGINE_CAPABILITIES[engine]?.transientNoise ?? false;
/** Whether any engine here computes phase noise; none does yet, so the settings say so instead of offering it. */
export const engineHasPhaseNoise = (engine: SimulatorId) => ENGINE_CAPABILITIES[engine]?.phaseNoise ?? false;

/** A tab of the simulation settings dialog. */
export type SetupTab = AnalysisId | "sweep" | "mc" | "vars" | "options";
/** The tab the settings dialog shows when it next opens; the ribbon sets it. */
export const setupOpen: { tab: SetupTab | null } = { tab: null };

const round2 =(v: number) => Number(v.toPrecision(2));

export const defaultDc = (source: string, vdd: number): NonNullable<SimSettings["dc"]> => ({ on: true, source, start: 0, stop: vdd, step: round2(vdd / 100) });
export const defaultAc = (input: string): NonNullable<SimSettings["ac"]> => ({ on: true, input, scale: "dec", points: 20, start: 1, stop: 10e9 });
export const defaultNoise = (output: string, input: string): NonNullable<SimSettings["noise"]> => ({ on: true, output, input, scale: "dec", points: 10, start: 1, stop: 1e9 });
export const defaultStb = (probe: string): NonNullable<SimSettings["stb"]> => ({ on: true, probe, scale: "dec", points: 20, start: 1, stop: 10e9 });
export const defaultSp = (): NonNullable<SimSettings["sp"]> => ({ on: true, doNoise: false, scale: "dec", points: 20, start: 1e6, stop: 40e9 });
export const defaultSweep = (pdk: Pdk): NonNullable<SimSettings["sweep"]> => {
  const t = pdk.simulator.ngspice.temperature;
  return { on: true, target: "temp", start: t.min, stop: t.max, count: 5, scale: "lin" };
};
export const defaultHb = (): NonNullable<SimSettings["hb"]> => ({ on: true, f1: 1e6, harmonics: 7 });
export const defaultMc = (): NonNullable<SimSettings["mc"]> => ({ on: true, runs: 20, seed: 1 });
export const defaultPz = (input: string, output: string): NonNullable<SimSettings["pz"]> => ({ on: true, input, output, transfer: "vol" });
export const defaultTranNoise = (source: string): NonNullable<SimSettings["tranNoise"]> => ({ on: true, source, density: 10e-9, fmax: 1e9 });

/** Most runs one press of Simulate may start. */
export const MAX_RUNS = 500;

export function enabledAnalyses(sim: SimSettings): AnalysisId[] {
  const out: AnalysisId[] = [];
  if (sim.op) out.push("op");
  if (sim.tran) out.push("tran");
  if (sim.dc?.on) out.push("dc");
  if (sim.ac?.on) out.push("ac");
  if (sim.noise?.on) out.push("noise");
  if (sim.stb?.on) out.push("stb");
  if (sim.sp?.on) out.push("sp");
  if (sim.hb?.on) out.push("hb");
  if (sim.pz?.on) out.push("pz");
  return out;
}

/** The analyses, simulator options, and selected engine for the netlister. `acInput` is the source that gets the small-signal stimulus. */
export function toAnalyses(sim: SimSettings): { analyses: Analysis[]; options?: SimOptions; acInput: string | null; engine: SimulatorId } {
  const analyses: Analysis[] = [];
  if (sim.op) analyses.push({ type: "op" });
  if (sim.tran) analyses.push({ type: "tran", step: sim.step, stop: sim.stop, ...(sim.options?.maxStep ? { maxStep: sim.options.maxStep } : {}), ...(sim.uic ? { uic: true } : {}) });
  if (sim.dc?.on) {
    const { source, start, stop, step, second } = sim.dc;
    analyses.push({ type: "dc", source, start, stop, step, ...(second?.on ? { second: { source: second.source, start: second.start, stop: second.stop, step: second.step } } : {}) });
  }
  if (sim.ac?.on) analyses.push({ type: "ac", scale: sim.ac.scale, points: sim.ac.points, start: sim.ac.start, stop: sim.ac.stop });
  if (sim.noise?.on) analyses.push({ type: "noise", output: sim.noise.output, input: sim.noise.input, scale: sim.noise.scale, points: sim.noise.points, start: sim.noise.start, stop: sim.noise.stop });
  if (sim.sp?.on) analyses.push({ type: "sp", doNoise: !!sim.sp.doNoise, scale: sim.sp.scale, points: sim.sp.points, start: sim.sp.start, stop: sim.sp.stop });
  if (sim.stb?.on) analyses.push({ type: "stb", probe: sim.stb.probe, scale: sim.stb.scale, points: sim.stb.points, start: sim.stb.start, stop: sim.stb.stop });
  if (sim.hb?.on) analyses.push({ type: "hb", tones: hbTones(sim.hb), harmonics: Math.round(sim.hb.harmonics) });
  if (sim.pz?.on) analyses.push({ type: "pz", input: sim.pz.input, output: sim.pz.output, transfer: sim.pz.transfer });
  const { maxStep: _maxStep, ...rest } = sim.options ?? {};
  const options = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== null)) as SimOptions;
  // The simulator also wants a small-signal value on the source that noise is referred to.
  const acInput = (sim.ac?.on && sim.ac.input) || (sim.noise?.on && sim.noise.input) || null;
  return { analyses, options: Object.keys(options).length ? options : undefined, acInput, engine: simEngine(sim) };
}

/** The tone frequencies of a harmonic balance run: the fundamental, then the second tone when there is one. */
export const hbTones = (hb: NonNullable<SimSettings["hb"]>) => (hb.f2 ? [hb.f1, hb.f2] : [hb.f1]);

export interface Choice {
  value: string;
  label: string;
  /** For a source: "V" for a voltage source or supply, "A" for a current source. */
  unit?: string;
}

/** Sources an analysis can sweep or use as its input: the drawn ones, then the automatic supplies. */
export function sourceChoices(cell: Cell, pdk: Pdk): Choice[] {
  const out: Choice[] = cell.parts.filter((p) => p.kind === "vsource" && p.name).map((p) => ({ value: p.name, label: p.name, unit: "V" }));
  for (const p of cell.parts) if (p.kind === "isource" && p.name) out.push({ value: p.name, label: `${p.name} (current)`, unit: "A" });
  const supplies = new Set<string>();
  for (const p of cell.parts) if (p.kind === "vdd") supplies.add(!p.supply || p.supply === "default" ? pdk.defaultSupply : p.supply);
  for (const key of supplies) out.push({ value: `supply_${key}`, label: `${pdk.supplies[key]?.label ?? key} supply`, unit: "V" });
  return out;
}

/** Loop stability probes (`iprobe`) in the drawing. */
export function probeChoices(cell: Cell): Choice[] {
  return cell.parts.filter((p) => p.kind === "iprobe" && p.name).map((p) => ({ value: p.name, label: p.name }));
}

/** Unit of what a sweep steps: "°C" for the temperature, "A" for a current source, otherwise "V". */
export function sourceUnit(cell: Cell, source: string): string {
  if (source === "temp") return "°C";
  return cell.parts.some((p) => p.kind === "isource" && p.name === source) ? "A" : "V";
}

/** Everything a parameter sweep can step: temperature, design variables, source values, then each device parameter. */
export function sweepChoices(cell: Cell, pdk: Pdk, projectParams?: Record<string, string>): (Choice & { unit: string; min?: number; max?: number })[] {
  const t = pdk.simulator.ngspice.temperature;
  const out: (Choice & { unit: string; min?: number; max?: number })[] = [{ value: "temp", label: "Temperature", unit: "°C", min: t.min, max: t.max }];
  const varNames = [...new Set([...Object.keys(projectParams ?? {}), ...Object.keys(cell.params ?? {})])];
  for (const v of varNames) {
    out.push({ value: `var:${v}`, label: `Variable ${v}`, unit: "" });
  }
  for (const s of sourceChoices(cell, pdk)) out.push(s.unit === "A" ? { value: s.value, label: `${s.value} current`, unit: "A" } : { value: s.value, label: `${s.label} voltage`, unit: "V" });
  for (const p of cell.parts) {
    if (p.kind !== "device") continue;
    const dev = pdk.devices.find((d) => d.id === p.device);
    if (!dev) continue;
    for (const [name, def] of Object.entries(dev.params)) {
      if (def.integer) continue;
      out.push({ value: `${p.name}.${name}`, label: `${p.name} ${def.label.toLowerCase()}`, unit: def.unit, min: def.min, max: def.max });
    }
  }
  return out;
}

/** The values a parameter sweep steps through. */
export function sweepValues(s: NonNullable<SimSettings["sweep"]>): number[] {
  const n = Math.max(1, Math.round(s.count));
  if (n === 1) return [s.start];
  if (s.scale === "log") return Array.from({ length: n }, (_, i) => Number((s.start * (s.stop / s.start) ** (i / (n - 1))).toPrecision(12)));
  return Array.from({ length: n }, (_, i) => Number((s.start + ((s.stop - s.start) * i) / (n - 1)).toPrecision(12)));
}

/** Number of points a DC range produces. */
export const dcPoints = (r: { start: number; stop: number; step: number }) => (r.step > 0 ? Math.floor(Math.abs(r.stop - r.start) / r.step + 1e-9) + 1 : 0);

/**
 * Problems with the simulation settings, in plain language, keyed by the tab they belong
 * to. Empty when Simulate can run.
 */
export function simProblems(cell: Cell, pdk: Pdk, projectParams?: Record<string, string>): { tab: AnalysisId | "sweep" | "mc" | "options"; message: string }[] {
  const sim = cell.sim;
  const out: { tab: AnalysisId | "sweep" | "mc" | "options"; message: string }[] = [];
  const sources = new Set(sourceChoices(cell, pdk).map((s) => s.value));
  const temp = pdk.simulator.ngspice.temperature;
  const source = (tab: AnalysisId, name: string, what: string) => {
    if (!name) out.push({ tab, message: `${what}: choose a source.` });
    else if (!sources.has(name)) out.push({ tab, message: `${what}: source ${name} is no longer in the drawing. Choose another.` });
  };
  const frequency = (tab: AnalysisId, f: { start: number; stop: number; points: number }, what: string) => {
    if (!(f.start > 0)) out.push({ tab, message: `${what}: the start frequency must be above zero.` });
    else if (!(f.stop > f.start)) out.push({ tab, message: `${what}: the stop frequency must be above the start frequency.` });
    if (!(f.points >= 1)) out.push({ tab, message: `${what}: at least one point is needed.` });
  };
  const range = (tab: AnalysisId, r: { source: string; start: number; stop: number; step: number }, what: string) => {
    if (r.source !== "temp") source(tab, r.source, what);
    if (r.start === r.stop) out.push({ tab, message: `${what}: start and stop are the same value.` });
    else if (!(r.step > 0)) out.push({ tab, message: `${what}: the step must be larger than zero.` });
    else if (dcPoints(r) > 100_000) out.push({ tab, message: `${what}: that step gives ${dcPoints(r).toLocaleString("en")} points. Use a larger step.` });
    if (r.source === "temp" && (Math.min(r.start, r.stop) < temp.min || Math.max(r.start, r.stop) > temp.max)) out.push({ tab, message: `${what}: ${pdk.manifest.name} is characterised from ${temp.min} °C to ${temp.max} °C.` });
  };

  if (enabledAnalyses(sim).length === 0) out.push({ tab: "tran", message: "Turn on at least one analysis." });
  if (sim.tran) {
    if (!(sim.stop > 0)) out.push({ tab: "tran", message: "Transient: the time to simulate for must be above zero." });
    else if (!(sim.step > 0) || sim.step > sim.stop) out.push({ tab: "tran", message: "Transient: the time step must be above zero and no longer than the simulated time." });
  }
  if (sim.dc?.on) {
    range("dc", sim.dc, "DC sweep");
    if (sim.dc.second?.on) {
      range("dc", sim.dc.second, "DC sweep, second variable");
      if (sim.dc.second.source === sim.dc.source) out.push({ tab: "dc", message: "DC sweep: the two swept variables must be different." });
    }
  }
  if (sim.ac?.on) {
    source("ac", sim.ac.input, "AC");
    frequency("ac", sim.ac, "AC");
  }
  if (sim.noise?.on) {
    source("noise", sim.noise.input, "Noise");
    if (!sim.noise.output) out.push({ tab: "noise", message: "Noise: choose the output net." });
    frequency("noise", sim.noise, "Noise");
    if (sim.ac?.on && sim.ac.input && sim.noise.input && sim.ac.input !== sim.noise.input) {
      out.push({ tab: "noise", message: `Noise and AC run together need the same input source. AC uses ${sim.ac.input}; choose it here too, or run them one at a time.` });
    }
  }
  if (sim.stb?.on) {
    const probes = new Set(probeChoices(cell).map((p) => p.value));
    if (!sim.stb.probe) out.push({ tab: "stb", message: "Stability: place a loop stability probe (iprobe) and choose it here." });
    else if (!probes.has(sim.stb.probe)) out.push({ tab: "stb", message: `Stability: probe ${sim.stb.probe} is no longer in the drawing. Choose another.` });
    frequency("stb", sim.stb, "Stability");
  }
  if (sim.sp?.on) {
    const ports = cell.parts.filter((p) => p.kind === "port");
    if (ports.length < 2) out.push({ tab: "sp", message: "S-parameters: place at least two RF ports (Port 1 and Port 2) in the drawing." });
    frequency("sp", sim.sp, "S-parameters");
  }
  if (sim.hb?.on) {
    const hb = sim.hb;
    const engine = simEngine(sim);
    if (!engineHasHb(engine)) {
      out.push({ tab: "hb", message: `Harmonic balance: ${engine === "ngspice" ? "the bundled ngspice has no harmonic balance (and no .pss)" : `${engine} has no harmonic balance`}. Choose Xyce under Advanced → Engine, or turn harmonic balance off and take an FFT of a long transient.` });
    }
    if (!(hb.f1 > 0)) out.push({ tab: "hb", message: "Harmonic balance: the fundamental frequency must be above zero." });
    if (hb.f2 !== undefined && !(hb.f2 > 0)) out.push({ tab: "hb", message: "Harmonic balance: the second tone must be above zero, or left empty for a single tone." });
    if (hb.f2 !== undefined && hb.f2 === hb.f1) out.push({ tab: "hb", message: "Harmonic balance: the two tones are the same frequency. Change one, or leave the second empty." });
    if (!(Number.isInteger(hb.harmonics) && hb.harmonics >= 1 && hb.harmonics <= 64)) out.push({ tab: "hb", message: "Harmonic balance: harmonics must be a whole number from 1 to 64 (7 is usual)." });
    const others = enabledAnalyses(sim).filter((a) => a !== "hb");
    if (others.length) out.push({ tab: "hb", message: `Harmonic balance runs on its own: turn off ${others.map((a) => ANALYSIS_LABEL[a]).join(", ")}, or run them in another pass.` });
  }
  if (sim.pz?.on) {
    const pz = sim.pz;
    const engine = simEngine(sim);
    if (!engineHasPz(engine)) out.push({ tab: "pz", message: `Pole-zero: ${engine} has no pole-zero analysis. Choose ngspice under Advanced → Engine, or turn pole-zero off.` });
    if (!pz.input) out.push({ tab: "pz", message: "Pole-zero: choose the input net." });
    if (!pz.output) out.push({ tab: "pz", message: "Pole-zero: choose the output net." });
    if (pz.input && pz.input === pz.output) out.push({ tab: "pz", message: "Pole-zero: the input and output are the same net. Choose another output." });
    const others = enabledAnalyses(sim).filter((a) => a !== "pz" && a !== "op");
    if (others.length) out.push({ tab: "pz", message: `Pole-zero runs on its own (an operating point may go with it): turn off ${others.map((a) => ANALYSIS_LABEL[a]).join(", ")}, or run them in another pass.` });
  }
  if (sim.tranNoise?.on) {
    const tn = sim.tranNoise;
    const engine = simEngine(sim);
    if (!engineHasTranNoise(engine)) out.push({ tab: "tran", message: `Transient noise: ${engine} cannot add noise to a source. Choose ngspice under Advanced → Engine, or turn transient noise off.` });
    if (!sim.tran) out.push({ tab: "tran", message: "Transient noise needs the transient analysis: turn it on." });
    const part = cell.parts.find((p) => (p.kind === "vsource" || p.kind === "isource") && p.name === tn.source);
    if (!tn.source) out.push({ tab: "tran", message: "Transient noise: choose the source that carries the noise." });
    else if (!part) out.push({ tab: "tran", message: `Transient noise: source ${tn.source} is no longer in the drawing. Choose another.` });
    else if (part.wave && part.wave.type !== "dc") out.push({ tab: "tran", message: `Transient noise: ${tn.source} is a ${part.wave.type} source; noise goes on a DC source. Add a DC source in series for the noise, or choose another.` });
    if (!(tn.density >= 0)) out.push({ tab: "tran", message: "Transient noise: the density must be zero or more." });
    if (!(tn.fmax > 0)) out.push({ tab: "tran", message: "Transient noise: the bandwidth must be above zero." });
    else if (sim.tran && sim.step > 0 && 1 / (2 * tn.fmax) < sim.step / 1000) out.push({ tab: "tran", message: "Transient noise: that bandwidth needs a time step a thousand times finer than the transient's. Lower the bandwidth or shorten the run." });
  }
  if (sim.temperature !== undefined && (sim.temperature < temp.min || sim.temperature > temp.max)) {
    out.push({ tab: "options", message: `Temperature: ${pdk.manifest.name} is characterised from ${temp.min} °C to ${temp.max} °C.` });
  }
  if (sim.sweep?.on && sim.mc?.on) out.push({ tab: "sweep", message: "A parameter sweep and Monte Carlo cannot run together. Turn one of them off." });
  if (sim.sweep?.on) {
    const s = sim.sweep;
    const choice = sweepChoices(cell, pdk, projectParams).find((c) => c.value === s.target);
    if (!choice) out.push({ tab: "sweep", message: s.target ? `Sweep: ${s.target} is no longer in the drawing. Choose what to sweep.` : "Sweep: choose what to sweep." });
    if (!(s.count >= 2)) out.push({ tab: "sweep", message: "Sweep: at least two values are needed." });
    else if (s.count > MAX_RUNS) out.push({ tab: "sweep", message: `Sweep: at most ${MAX_RUNS} values.` });
    if (s.start === s.stop) out.push({ tab: "sweep", message: "Sweep: the first and last value are the same." });
    if (s.scale === "log" && !(s.start > 0 && s.stop > 0)) out.push({ tab: "sweep", message: "Sweep: logarithmic spacing needs values above zero." });
    if (choice) {
      const lo = Math.min(s.start, s.stop);
      const hi = Math.max(s.start, s.stop);
      const unit = choice.unit === "um" ? "µm" : choice.unit;
      if ((choice.min !== undefined && lo < choice.min) || (choice.max !== undefined && hi > choice.max)) {
        out.push({ tab: "sweep", message: `Sweep: ${choice.label} must stay between ${choice.min} and ${choice.max} ${unit}.` });
      }
    }
  }
  if (sim.mc?.on) {
    if (!pdk.simulator.ngspice.monteCarlo) out.push({ tab: "mc", message: `The models that come with ${pdk.manifest.name} do not describe manufacturing variation, so Monte Carlo is not available for this process.` });
    if (!(sim.mc.runs >= 2)) out.push({ tab: "mc", message: "Monte Carlo: at least two runs are needed." });
    else if (sim.mc.runs > MAX_RUNS) out.push({ tab: "mc", message: `Monte Carlo: at most ${MAX_RUNS} runs.` });
  }
  const o = sim.options ?? {};
  for (const [key, label] of [["reltol", "Relative tolerance"], ["abstol", "Current tolerance"], ["vntol", "Voltage tolerance"], ["gmin", "Minimum conductance"], ["maxStep", "Largest time step"]] as const) {
    const v = o[key];
    if (v !== undefined && !(v > 0)) out.push({ tab: "options", message: `${label} must be above zero.` });
  }
  if (o.reltol !== undefined && o.reltol >= 1) out.push({ tab: "options", message: "Relative tolerance must be below 1 (0.001 is the usual value)." });
  return out;
}

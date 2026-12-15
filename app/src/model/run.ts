// Runs a cell's analyses: one simulator run, or one per point of a parameter sweep,
// temperature sweep or Monte Carlo analysis. Independent of the editor's state, so
// anything that needs results for a given corner and temperature can call it.

import { buildNetlist, buildStabilityNetlists, withValue, type Circuit, type NetlistOptions, type StabilityNetlists } from "../../../core/netlist.ts";
import { defaultMonteCarloMode } from "../../../core/pdk.ts";
import { tianLoopGain } from "../../../core/stability.ts";
import { backend, type PlotData } from "../bridge.ts";
import { powerSweepPort, secondSweep, simEngine, simProblems, sweepChoices, sweepValues, type SimulatorId } from "../../../core/model/analyses.ts";
import { toCircuit } from "../../../core/model/circuit.ts";
import { configuredForRun } from "../../../core/model/view-config.ts";
import { column, fetchColumns, imagColumn, opPoint, plotKind, resultIds } from "./results.ts";
import { LOAD_PULL_TARGET, gammaLabel, loadPullGammas, supplyProbes, withLoadGamma, type SupplyProbe } from "../../../core/rf-loadpull.ts";
import { phaseNoiseColumns, phaseNoiseFromRun, phaseNoisePlot, type PhaseNoiseSettings, type TransientPhaseNoise } from "../../../core/rf-phase-noise.ts";
import { injectPhaseNoise, spiceValue, type PhaseNoiseInjection } from "../../../core/device-noise.ts";
import { spiceNetName } from "../../../core/bus.ts";
import { eng } from "../../../core/format.ts";
import type { Env } from "../../../core/model/symbols.ts";
import type { Cell, SimSettings } from "../../../core/model/types.ts";

export interface RunOptions {
  corner: string;
  /** °C; overrides the cell's own setting. */
  temperature?: number;
  /** Settings to use instead of the cell's own. */
  sim?: SimSettings;
  /** Simulator engine override ("ngspice" when omitted). */
  engine?: SimulatorId;
  onProgress?: (done: number, total: number) => void;
  /** Checked between runs; return true to stop. */
  cancelled?: () => boolean;
  /**
   * A handle from `runControl()`. Calling its `cancel()` stops the simulator at once, also
   * in the middle of a run; one handle can be passed to several calls to stop them together.
   */
  control?: RunControl;
  /** Called a few times a second while running: time spent and, for a single run, how far the simulator has got. */
  onLive?: (live: LiveProgress) => void;
  /** Changes the circuit before it is netlisted (the mismatch analysis shifts a transistor's threshold this way). */
  transform?: (circuit: Circuit) => Circuit;
}

/** Stops runs that are in flight. Make one with `runControl()`. */
export interface RunControl {
  cancel(): void;
  readonly cancelled: boolean;
  /** For runPlan: the jobs to stop when `cancel()` is called. */
  readonly jobs: Set<string>;
}

export function runControl(): RunControl {
  const jobs = new Set<string>();
  let cancelled = false;
  return {
    jobs,
    get cancelled() {
      return cancelled;
    },
    cancel() {
      cancelled = true;
      if (jobs.size) void backend().then((api) => api.cancel([...jobs])).catch(() => {});
    },
  };
}

export interface LiveProgress {
  /** Seconds since the runs started. */
  seconds: number;
  /** Single run only: the analysis being written and its latest sweep value (time, for a transient run). */
  plot: string | null;
  value: number | null;
}

/** What the runs step through, when there is more than one. */
export interface SweepInfo {
  kind: "sweep" | "mc";
  /** "temp", a source name, or "<part>.<parameter>"; "run" for Monte Carlo. */
  target: string;
  label: string;
  unit: string;
  values: number[];
  /**
   * A nested sweep's outer quantity: each of its values repeats the whole inner sweep
   * (`values`), so run k has inner value values[k % values.length] and outer value
   * outer.values[floor(k / values.length)].
   */
  outer?: { target: string; label: string; unit: string; values: number[] };
}

export interface PlannedRun {
  /** Main netlist for Tran/OP/DC/AC/Noise/SP; empty when only stability analysis is enabled. */
  netlist: string;
  /** Two-pass Tian-Middlebrook stability netlists when stability analysis is enabled. */
  stability?: StabilityNetlists;
  /** Position in the sweep, with the stepped value and how to show it. */
  run?: { index: number; value: number; label: string; /** A nested sweep's outer value. */ outer?: { value: number; label: string } };
  /** Phase noise from the transient (sim.pnoise): read after the run and added as a phase-noise plot. */
  pnoise?: { settings: PhaseNoiseSettings; supplies: SupplyProbe[]; injection?: PhaseNoiseInjection };
}

export interface Plan {
  runs: PlannedRun[];
  sweep: SweepInfo | null;
  /** Simulator engine to execute this plan on ("ngspice" by default). */
  engine?: SimulatorId;
}

const unitText = (u: string) => (u === "um" ? "µm" : u);

/**
 * The netlists to run for a cell. Throws an Error with a plain-language message when the
 * settings or the drawing cannot be simulated.
 */
export function planRuns(drawnCell: Cell, drawnEnv: Env, opts: RunOptions): Plan {
  // The blocks simulated with the views the testbench's view configuration chooses (the
  // schematic as drawn when it sets none): the app, the specs and the CLI run the same netlist.
  const { cell, env } = configuredForRun(drawnCell, drawnEnv);
  const sim = opts.sim ?? cell.sim;
  const engine: SimulatorId = opts.engine ?? simEngine(sim);
  // The settings are checked against the engine that will run them (harmonic balance needs one that has it).
  const checked = engine === simEngine(sim) ? sim : { ...sim, engine };
  const subject = checked === cell.sim ? cell : { ...cell, sim: checked };
  const problems = simProblems(subject, env.pdk, env.project.params);
  if (problems.length) throw new Error(problems[0].message);
  const drawn = toCircuit(subject, env).circuit;
  // An empty netlist gives the simulator nothing to write, so its results would be unreadable.
  if (!drawn.instances.length) throw new Error(`${cell.name} has nothing to simulate: place devices, sources or blocks in it (or simulate its test bench), then run again.`);
  const circuit = opts.transform ? opts.transform(drawn) : drawn;
  const base: NetlistOptions = { corner: opts.corner, temperature: opts.temperature ?? sim.temperature, pinCurrents: !!sim.pinCurrents };
  const hasMain = circuit.analyses.some((a) => a.type !== "stb");
  // Loop gain needs its analysis in the circuit run (a post-layout circuit drops it when the layout closes the loop).
  const stbSpec = sim.stb?.on && circuit.analyses.some((a) => a.type === "stb") ? sim.stb : null;
  const make = (c: typeof circuit, o: NetlistOptions): Pick<PlannedRun, "netlist" | "stability"> => ({
    netlist: hasMain ? buildNetlist(c, env.pdk, o) : "",
    ...(stbSpec ? { stability: buildStabilityNetlists(c, env.pdk, stbSpec.probe, stbSpec, o) } : {}),
  });

  if (sim.mc?.on) {
    const runs = Math.round(sim.mc.runs);
    const seed = Math.max(1, Math.round(sim.mc.seed));
    const mode = sim.mc.mode ?? defaultMonteCarloMode(env.pdk);
    return {
      engine,
      sweep: { kind: "mc", target: "run", label: "Monte Carlo run", unit: "", values: Array.from({ length: runs }, (_, i) => i + 1) },
      runs: Array.from({ length: runs }, (_, i) => ({
        ...make(circuit, { ...base, monteCarlo: { seed: seed + i, mode } }),
        run: { index: i, value: i + 1, label: `run ${i + 1}` },
      })),
    };
  }
  if (sim.loadPull?.on) {
    // Load-pull: one run per load reflection, the load port drawn as its R + L/C at f0.
    const lp = sim.loadPull;
    const gammas = loadPullGammas(lp);
    return {
      engine,
      sweep: { kind: "sweep", target: LOAD_PULL_TARGET, label: `Load Γ at ${lp.port}`, unit: "", values: gammas.map((_, i) => i) },
      runs: gammas.map((g, index) => {
        const stepped = toCircuit(withLoadGamma(subject, lp, g), env).circuit;
        return { ...make(opts.transform ? opts.transform(stepped) : stepped, base), run: { index, value: index, label: gammaLabel(g) } };
      }),
    };
  }
  if (sim.sweep?.on) {
    const choices = sweepChoices(subject, env.pdk, env.project.params);
    const axisOf = (target: string) => {
      const choice = choices.find((c) => c.value === target)!;
      return { target, label: choice.label, unit: unitText(choice.unit) };
    };
    const inner = axisOf(sim.sweep.target);
    const values = sweepValues(sim.sweep);
    const second = secondSweep(sim.sweep);
    const outer = second ? { ...axisOf(second.target), values: sweepValues(second) } : null;
    // An SI unit takes a prefix (50 µA, 2.2 pF); µm, °C and bare numbers are written as they are.
    const valueLabel = (target: string, unit: string, value: number) =>
      powerSweepPort(subject, target) ? `${Number(value.toPrecision(6))} dBm` : /^(V|A|Ω|F|H|Hz|s|W)$/.test(unit) ? eng(value, unit, 4) : `${Number(value.toPrecision(6))}${unit ? ` ${unit}` : ""}`;
    // One run's netlist with each swept quantity set: the drawing's own changes (an RF port's
    // power, a design variable) first, then the device and source values, then the temperature.
    const stepped = (steps: [string, number][]) => {
      let c: Cell = subject;
      let e: Env = env;
      let o: NetlistOptions = base;
      const late: [string, number][] = [];
      for (const [target, value] of steps) {
        const port = powerSweepPort(subject, target);
        if (target === "temp") o = { ...o, temperature: value };
        else if (port) c = { ...c, parts: c.parts.map((p) => (p.kind === "port" && p.name === port ? { ...p, powerDbm: value } : p)) };
        else if (target.startsWith("var:")) {
          const varName = target.slice(4);
          c = { ...c, params: { ...(c.params ?? {}), [varName]: String(value) } };
          e = { ...e, project: { ...e.project, params: { ...(e.project.params ?? {}), [varName]: String(value) } } };
        } else late.push([target, value]);
      }
      let circ = circuit;
      if (c !== subject || e !== env) {
        const drawnAgain = toCircuit(c, e).circuit;
        circ = opts.transform ? opts.transform(drawnAgain) : drawnAgain;
      }
      for (const [target, value] of late) circ = withValue(circ, target, value);
      return make(circ, o);
    };
    const runs: PlannedRun[] = [];
    for (const [k, ov] of (outer ? outer.values : [null]).entries()) {
      values.forEach((value, i) => {
        const label = valueLabel(inner.target, inner.unit, value);
        const index = k * values.length + i;
        if (outer && ov !== null) {
          const outerLabel = valueLabel(outer.target, outer.unit, ov);
          runs.push({ ...stepped([[outer.target, ov], [inner.target, value]]), run: { index, value, label: `${label}, ${outerLabel}`, outer: { value: ov, label: outerLabel } } });
        } else runs.push({ ...stepped([[inner.target, value]]), run: { index, value, label } });
      });
    }
    return { engine, sweep: { kind: "sweep", ...inner, values, ...(outer ? { outer } : {}) }, runs };
  }
  if (sim.pnoise?.on && sim.tran) {
    // Phase noise: every resistor's and transistor's noise on the transient (core/device-noise.ts).
    const pn = sim.pnoise;
    const { circuit: noisy, injection } = injectPhaseNoise(circuit, env.pdk, {
      fmax: pn.fmax ?? 1 / (4 * sim.step),
      scale: pn.scale ?? 1,
      celsius: opts.temperature ?? sim.temperature ?? env.pdk.simulator.ngspice.temperature.default,
      stop: sim.stop,
      devices: pn.devices ?? true,
      flicker: pn.flicker ?? true,
      ...(pn.extraDensity && pn.extraDensity > 0 && pn.output ? { extra: { density: pn.extraDensity, p: spiceNetName(pn.output), n: pn.ref ? spiceNetName(pn.ref) : "0" } } : {}),
    });
    return { engine, sweep: null, runs: [{ ...make(noisy, base), pnoise: { settings: pn, supplies: supplyProbes(circuit), injection } }] };
  }
  return { engine, sweep: null, runs: [make(circuit, base)] };
}

/**
 * Phase noise of a transient run (sim.pnoise), as a plot over the offset frequency, and the
 * figures. Null with the reason when the run has no transient or the oscillator did not run.
 */
export async function phaseNoiseOfRun(plots: PlotData[], pn: NonNullable<PlannedRun["pnoise"]>): Promise<{ plot: PlotData; result: TransientPhaseNoise } | { error: string }> {
  const tran = plots.find((p) => plotKind(p) === "tran");
  if (!tran) return { error: "Phase noise: the run has no transient result." };
  const [full] = await fetchColumns([tran], phaseNoiseColumns(pn.settings, pn.supplies));
  try {
    const result = phaseNoiseFromRun(pn.settings, full.data[0], (name) => column(full, name), pn.supplies, pn.injection);
    const p = phaseNoisePlot(result);
    return { plot: { name: p.name, vars: p.variables, points: p.points, data: p.data }, result };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** The `.ic` values a netlist sets, by plot variable (`v(outp)`), continuation lines joined. */
function icValues(netlist: string): Map<string, number> {
  const out = new Map<string, number>();
  const lines: string[] = [];
  for (const line of netlist.split(/\r?\n/)) {
    if (/^\s*\+/.test(line) && lines.length) lines[lines.length - 1] += ` ${line.replace(/^\s*\+/, "")}`;
    else lines.push(line);
  }
  for (const line of lines) {
    if (!/^\s*\.ic\s/i.test(line)) continue;
    for (const m of line.matchAll(/v\(\s*([^()\s]+)\s*\)\s*=\s*([^\s=]+)/gi)) {
      const v = spiceValue(m[2]);
      if (v !== null && Number.isFinite(v)) out.set(`v(${m[1].toLowerCase()})`, v);
    }
  }
  return out;
}

/**
 * A warning when a transient's `.ic` kicked the circuit: a net held at its `.ic` away from where an
 * inductor or a source sets it (an LC tank's outputs, tied to its centre tap at DC) carries the
 * difference as a current at t = 0, which rings the net far past the supplies. Null when the run
 * has no `.ic`, no transient, every `.ic` within 0.1 V of the operating point, or the `.ic` nets
 * stay within three times the highest supply, either side of ground (an LC tank swings to twice it).
 * The supply is the operating point's highest node voltage, the `.ic` nets aside; without one (or
 * when it holds no other node), the transient's at its start and end.
 */
export async function icKickWarning(netlist: string, plots: PlotData[]): Promise<{ message: string; short: string } | null> {
  const ic = icValues(netlist);
  const tran0 = plots.find((p) => plotKind(p) === "tran");
  if (!ic.size || !tran0) return null;
  const op = opPoint(plots);
  const name = (n: string) => n.slice(2, -1);
  const away = [...ic].filter(([n, v]) => op?.has(n) && Math.abs(op.get(n)! - v) > 0.1).map(([n, v]) => `${name(n)} ${eng(v, "V", 3)} against ${eng(op!.get(n)!, "V", 3)}`);
  if (op && !away.length && [...ic.keys()].every((n) => op.has(n))) return null;
  let rail = 0;
  const volts = tran0.vars.map((v) => v.name.toLowerCase()).filter((n) => /^v\(/.test(n));
  if (op) for (const [n, v] of op) if (/^v\(/i.test(n) && !ic.has(n.toLowerCase())) rail = Math.max(rail, Math.abs(v));
  // Without the supply in the operating point, the transient's at its start and end.
  const fromTran = !(rail > 0);
  const [tran] = await fetchColumns([tran0], fromTran ? volts : [...ic.keys()]);
  if (fromTran)
    for (const n of volts) {
      if (ic.has(n)) continue;
      const c = column(tran, n);
      if (c?.length) rail = Math.max(rail, Math.abs(c[0]), Math.abs(c[c.length - 1]));
    }
  if (!(rail > 0)) return null;
  let worst: { net: string; peak: number } | null = null;
  for (const n of ic.keys()) {
    const c = column(tran, n);
    if (!c) continue;
    let peak = 0;
    for (const v of c) if (Math.abs(v) > Math.abs(peak)) peak = v;
    if (Math.abs(peak) > 3 * rail + 0.5 && (!worst || Math.abs(peak) > Math.abs(worst.peak))) worst = { net: n, peak };
  }
  if (!worst) return null;
  const from = away.length ? `.ic values far from the operating point (${away.join(", ")})` : ".ic values";
  return {
    message: `The transient starts from ${from}, and ${name(worst.net)} reaches ${eng(worst.peak, "V", 3)}, far past the supplies (${eng(rail, "V", 3)}): a net held at its .ic away from where an inductor or a source sets it carries the difference as a current at t = 0, which kicks the circuit. Set each .ic within a few tens of mV of its operating point (to start an oscillator, offset its two sides a little either way), or remove it.`,
    short: `The .ic kicked the transient: ${name(worst.net)} reaches ${eng(worst.peak, "V", 3)}. Set each .ic near its operating point.`,
  };
}

export type RunOutcome =
  | { ok: true; plots: PlotData[]; sweep: SweepInfo | null; netlist: string; log: string; seconds: number; /** Stopped part-way: the plots hold what had been calculated. */ partial?: boolean; /** Short warnings about the results (an .ic that kicked the transient), each once. */ warnings?: string[] }
  | { ok: false; message: string; log: string; netlist: string; cancelled?: boolean };

/** Runs side by side; the simulator is single-threaded, so this uses otherwise idle cores. */
const PARALLEL = 4;

/** Runs a plan. Plots of a sweep carry `run`, and come back in sweep order. */
export async function runPlan(pdkId: string, plan: Plan, opts: Pick<RunOptions, "onProgress" | "cancelled" | "control" | "onLive"> = {}): Promise<RunOutcome> {
  const api = await backend();
  const total = plan.runs.length;
  const results: ({ plots: PlotData[]; log: string; seconds: number } | undefined)[] = new Array(total);
  const warnings = new Set<string>();
  let failure: RunOutcome | null = null;
  let next = 0;
  let done = 0;
  let partial = false;
  const started = performance.now();
  const control = opts.control;
  const stopped = () => !!control?.cancelled || !!opts.cancelled?.();
  const active = new Set<string>();
  // Time spent, and for a single run how far the simulator has got, a few times a second.
  let polling = false;
  const ticker = opts.onLive
    ? setInterval(async () => {
        const seconds = (performance.now() - started) / 1000;
        const job = total === 1 ? [...active][0] : undefined;
        if (!job || polling) return opts.onLive!({ seconds, plot: null, value: null });
        polling = true;
        try {
          const p = await api.progress(job);
          if (active.has(job)) opts.onLive!({ seconds, plot: p?.plot ?? null, value: p?.value ?? null });
        } catch {
          // Progress is a nicety; the run itself reports failures.
        } finally {
          polling = false;
        }
      }, 300)
    : null;
  const worker = async () => {
    while (!failure) {
      const i = next++;
      if (i >= total) return;
      if (stopped()) {
        failure = { ok: false, message: "Stopped.", log: "", netlist: plan.runs[i].netlist, cancelled: true };
        return;
      }
      const planned = plan.runs[i];
      const runOne = async (netlist: string) => {
        const job = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        active.add(job);
        control?.jobs.add(job);
        try {
          return await api.simulate(pdkId, netlist, job, plan.engine);
        } finally {
          active.delete(job);
          control?.jobs.delete(job);
        }
      };
      const where = planned.run ? ` (${plan.sweep?.kind === "mc" ? "Monte Carlo " : plan.sweep?.outer ? `${plan.sweep.label}, ${plan.sweep.outer.label} = ` : `${plan.sweep?.label} = `}${planned.run.label})` : "";
      const collected: PlotData[] = [];
      let log = "";
      let seconds = 0;

      if (planned.netlist) {
        const out = await runOne(planned.netlist);
        if (!out.ok && (out.cancelled || stopped())) {
          failure ??= { ok: false, message: "Stopped.", log: out.log, netlist: planned.netlist, cancelled: true };
          return;
        }
        if (!out.ok) {
          failure ??= { ok: false, message: out.message, log: (where ? `Failed at${where}\n` : "") + (out.log || out.message), netlist: planned.netlist };
          return;
        }
        if (out.partial && total > 1) {
          void api.release(resultIds(out.plots));
          failure ??= { ok: false, message: "Stopped.", log: out.log, netlist: planned.netlist, cancelled: true };
          return;
        }
        if (out.partial) partial = true;
        collected.push(...out.plots);
        log = out.log;
        seconds += out.seconds;
        if (planned.pnoise && !out.partial) {
          const pn = await phaseNoiseOfRun(out.plots, planned.pnoise);
          if ("plot" in pn) collected.push(pn.plot);
          else log = `${pn.error}\n${log}`;
        }
        if (!out.partial) {
          const kick = await icKickWarning(planned.netlist, out.plots);
          if (kick) {
            log = `${kick.message}\n${log}`;
            warnings.add(kick.short);
          }
        }
      }

      if (planned.stability && !stopped()) {
        const stb = planned.stability;
        const [o1, o2] = await Promise.all([runOne(stb.pass1), runOne(stb.pass2)]);
        for (const [o, nl] of [[o1, stb.pass1], [o2, stb.pass2]] as const) {
          if (!o.ok && (o.cancelled || stopped())) {
            failure ??= { ok: false, message: "Stopped.", log: o.log, netlist: nl, cancelled: true };
            return;
          }
          if (!o.ok) {
            failure ??= { ok: false, message: o.message, log: (where ? `Failed at${where}\n` : "") + (o.log || o.message), netlist: nl };
            return;
          }
        }
        if (o1.ok && o2.ok) {
          const p1 = o1.plots.find((p) => plotKind(p) === "ac") ?? o1.plots[0];
          const p2 = o2.plots.find((p) => plotKind(p) === "ac") ?? o2.plots[0];
          const vKey = `v(${stb.nodeB})`;
          const vb1Re = p1 && column(p1, vKey), vb1Im = p1 && imagColumn(p1, vKey);
          const iv1Re = p1 && column(p1, stb.iInj), iv1Im = p1 && imagColumn(p1, stb.iInj);
          const vb2Re = p2 && column(p2, vKey), vb2Im = p2 && imagColumn(p2, vKey);
          const iv2Re = p2 && column(p2, stb.iInj), iv2Im = p2 && imagColumn(p2, stb.iInj);
          if (!p1 || !vb1Re || !vb1Im || !iv1Re || !iv1Im || !vb2Re || !vb2Im || !iv2Re || !iv2Im) {
            failure ??= { ok: false, message: "Stability analysis did not return the required AC vectors.", log: o1.log, netlist: stb.pass1 };
            return;
          }
          const t = tianLoopGain({ vbRe: vb1Re, vbIm: vb1Im, ivRe: iv1Re, ivIm: iv1Im }, { vbRe: vb2Re, vbIm: vb2Im, ivRe: iv2Re, ivIm: iv2Im });
          const freq = p1.data[0];
          collected.push({
            name: "Stability Analysis",
            vars: [{ name: "frequency", type: "frequency" }, { name: "loop_gain", type: "ratio" }],
            points: freq.length,
            data: [freq, t.re],
            imag: [new Float64Array(freq.length), t.im],
          });
          if (!log) log = o1.log;
          seconds += o1.seconds + o2.seconds;
        }
      }

      results[i] = { plots: planned.run ? collected.map((p) => ({ ...p, run: planned.run })) : collected, log, seconds };
      opts.onProgress?.(++done, total);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(PARALLEL, total) }, worker));
  } finally {
    if (ticker) clearInterval(ticker);
  }
  const finished = results.filter((r): r is { plots: PlotData[]; log: string; seconds: number } => !!r);
  const failed = failure as RunOutcome | null;
  const cancelled = !!failed && !failed.ok && !!failed.cancelled;
  // Stopping a sweep keeps the runs that had finished.
  if (failure && !(cancelled && finished.length)) {
    void api.release(resultIds(finished.flatMap((r) => r.plots)));
    return failure;
  }
  return {
    ok: true,
    plots: finished.flatMap((r) => r.plots),
    sweep: plan.sweep,
    netlist: plan.runs[0].netlist || plan.runs[0].stability?.pass1 || "",
    log: finished[0].log,
    seconds: (performance.now() - started) / 1000,
    ...(partial || failure ? { partial: true } : {}),
    ...(warnings.size ? { warnings: [...warnings] } : {}),
  };
}

/** Plans and runs in one step. Planning mistakes come back as a failed outcome with a plain message. */
export async function runAnalyses(cell: Cell, env: Env, opts: RunOptions): Promise<RunOutcome> {
  let plan: Plan;
  try {
    plan = planRuns(cell, env, opts);
  } catch (e) {
    return { ok: false, message: (e as Error).message, log: "", netlist: "" };
  }
  return runPlan(env.pdk.id, plan, opts);
}

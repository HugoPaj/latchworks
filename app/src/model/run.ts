// Runs a cell's analyses: one simulator run, or one per point of a parameter sweep,
// temperature sweep or Monte Carlo analysis. Independent of the editor's state, so
// anything that needs results for a given corner and temperature can call it.

import { buildNetlist, withValue, type NetlistOptions } from "../../../core/netlist.ts";
import { backend, type PlotData } from "../bridge.ts";
import { simProblems, sweepChoices, sweepValues } from "./analyses.ts";
import { toCircuit } from "./circuit.ts";
import { resultIds } from "./results.ts";
import type { Env } from "./symbols.ts";
import type { Cell, SimSettings } from "./types.ts";

export interface RunOptions {
  corner: string;
  /** °C; overrides the cell's own setting. */
  temperature?: number;
  /** Settings to use instead of the cell's own. */
  sim?: SimSettings;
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
}

export interface PlannedRun {
  netlist: string;
  /** Position in the sweep, with the stepped value and how to show it. */
  run?: { index: number; value: number; label: string };
}

export interface Plan {
  runs: PlannedRun[];
  sweep: SweepInfo | null;
}

const unitText = (u: string) => (u === "um" ? "µm" : u);

/**
 * The netlists to run for a cell. Throws an Error with a plain-language message when the
 * settings or the drawing cannot be simulated.
 */
export function planRuns(cell: Cell, env: Env, opts: RunOptions): Plan {
  const sim = opts.sim ?? cell.sim;
  const subject = sim === cell.sim ? cell : { ...cell, sim };
  const problems = simProblems(subject, env.pdk);
  if (problems.length) throw new Error(problems[0].message);
  const { circuit } = toCircuit(subject, env);
  const base: NetlistOptions = { corner: opts.corner, temperature: opts.temperature ?? sim.temperature };

  if (sim.mc?.on) {
    const runs = Math.round(sim.mc.runs);
    const seed = Math.max(1, Math.round(sim.mc.seed));
    return {
      sweep: { kind: "mc", target: "run", label: "Monte Carlo run", unit: "", values: Array.from({ length: runs }, (_, i) => i + 1) },
      runs: Array.from({ length: runs }, (_, i) => ({
        netlist: buildNetlist(circuit, env.pdk, { ...base, monteCarlo: { seed: seed + i } }),
        run: { index: i, value: i + 1, label: `run ${i + 1}` },
      })),
    };
  }
  if (sim.sweep?.on) {
    const target = sim.sweep.target;
    const choice = sweepChoices(subject, env.pdk).find((c) => c.value === target)!;
    const unit = unitText(choice.unit);
    const values = sweepValues(sim.sweep);
    return {
      sweep: { kind: "sweep", target, label: choice.label, unit, values },
      runs: values.map((value, index) => ({
        netlist: target === "temp" ? buildNetlist(circuit, env.pdk, { ...base, temperature: value }) : buildNetlist(withValue(circuit, target, value), env.pdk, base),
        run: { index, value, label: `${Number(value.toPrecision(6))}${unit ? ` ${unit}` : ""}` },
      })),
    };
  }
  return { sweep: null, runs: [{ netlist: buildNetlist(circuit, env.pdk, base) }] };
}

export type RunOutcome =
  | { ok: true; plots: PlotData[]; sweep: SweepInfo | null; netlist: string; log: string; seconds: number; /** Stopped part-way: the plots hold what had been calculated. */ partial?: boolean }
  | { ok: false; message: string; log: string; netlist: string; cancelled?: boolean };

/** Runs side by side; the simulator is single-threaded, so this uses otherwise idle cores. */
const PARALLEL = 4;

/** Runs a plan. Plots of a sweep carry `run`, and come back in sweep order. */
export async function runPlan(pdkId: string, plan: Plan, opts: Pick<RunOptions, "onProgress" | "cancelled" | "control" | "onLive"> = {}): Promise<RunOutcome> {
  const api = await backend();
  const total = plan.runs.length;
  const results: ({ plots: PlotData[]; log: string; seconds: number } | undefined)[] = new Array(total);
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
      const job = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      active.add(job);
      control?.jobs.add(job);
      let out;
      try {
        out = await api.simulate(pdkId, planned.netlist, job);
      } finally {
        active.delete(job);
        control?.jobs.delete(job);
      }
      if (!out.ok && (out.cancelled || stopped())) {
        failure ??= { ok: false, message: "Stopped.", log: out.log, netlist: planned.netlist, cancelled: true };
        return;
      }
      if (!out.ok) {
        const where = planned.run ? ` (${plan.sweep?.kind === "mc" ? "Monte Carlo " : `${plan.sweep?.label} = `}${planned.run.label})` : "";
        failure ??= { ok: false, message: out.message, log: (where ? `Failed at${where}\n` : "") + (out.log || out.message), netlist: planned.netlist };
        return;
      }
      // A stopped run of a sweep is dropped; a stopped single run keeps what was calculated.
      if (out.partial && total > 1) {
        void api.release(resultIds(out.plots));
        failure ??= { ok: false, message: "Stopped.", log: out.log, netlist: planned.netlist, cancelled: true };
        return;
      }
      if (out.partial) partial = true;
      results[i] = { plots: planned.run ? out.plots.map((p) => ({ ...p, run: planned.run })) : out.plots, log: out.log, seconds: out.seconds };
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
    netlist: plan.runs[0].netlist,
    log: finished[0].log,
    seconds: (performance.now() - started) / 1000,
    ...(partial || failure ? { partial: true } : {}),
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

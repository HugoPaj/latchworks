// Simulation actions: traces, running and stopping a simulation, and fetching the signals of a
// large result.
// Composed into `actions` in store.ts; import them from there, never from this file.

import { waveExprDeps } from "../../../core/wavemath.ts";
import { simEngine, simProblems } from "../../../core/model/analyses.ts";
import { fetchColumns, traceVariable, unfetched } from "../model/results.ts";
import { planRuns, runControl, runPlan, type Plan } from "../model/run.ts";
import { friendlyError } from "../model/errors.ts";
import { finishJob, patchJob, startJob } from "../jobs-store.ts";
import { emptySim, get, openWaveKey, set } from "./state.ts";
import { saveTraces, storedTraces, waveViewKey } from "../model/wave-view-store.ts";
import { derived } from "./derived.ts";
import { simOverride } from "../model/sim-override.ts";
import { runtime } from "./persistence.ts";
import { actions } from "../store.ts";

export const simActions = {
  // ----- simulation -----

  toggleTrace(net: string) {
    if (!net || net === "0") return;
    set((s) => ({ traces: s.traces.includes(net) ? s.traces.filter((t) => t !== net) : [...s.traces, net], bottomTab: "waves", bottomOpen: true }));
  },

  async simulate(quiet = false) {
    const s = get();
    const d = derived(s);
    if (!d || !s.project || s.sim.status === "running") return;
    const errors = d.issues.filter((i) => i.severity === "error" || i.stopsSimulation);
    if (errors.length) {
      if (!quiet) {
        set({ bottomTab: "checks", bottomOpen: true });
        actions.toast(errors.length === 1 ? "Fix the problem listed below, then simulate." : `Fix the ${errors.length} problems listed below, then simulate.`);
      }
      return;
    }
    const problems = simProblems(d.cell, d.env.pdk, s.project.params);
    if (problems.length) {
      if (quiet) return;
      actions.toast(problems[0].message);
      set({ modal: "sim-setup" });
      return;
    }
    // While tuning, the run simulates the tuned values (model/sim-override.ts); the design stays as drawn.
    const tuned = simOverride(s.project, d.cell.id);
    const runCell = tuned?.cells.find((c) => c.id === d.cell.id) ?? d.cell;
    const runEnv = tuned ? { ...d.env, project: tuned } : d.env;
    let plan: Plan;
    try {
      plan = planRuns(runCell, runEnv, { corner: s.project.corner, engine: simEngine(d.cell.sim) }); // ngspice unless the settings choose another engine the backend has
    } catch (e) {
      const message = (e as Error).message;
      set({ sim: { ...emptySim, status: "error", cellId: d.cell.id, error: { title: message, hint: "Fix this in the drawing or in the simulation settings, then simulate again.", log: "" } }, bottomTab: "waves", bottomOpen: true });
      return;
    }
    const epoch = runtime.projectEpoch;
    const netlist = plan.runs[0].netlist;
    const project = s.project;
    const ran = d.cell.sim;
    const many = plan.runs.length > 1;
    set({ sim: { ...s.sim, status: "running", cellId: d.cell.id, error: null, netlist, ran, stopping: false, live: { seconds: 0, plot: null, value: null }, progress: many ? { done: 0, total: plan.runs.length } : null } });
    const control = runControl();
    runtime.activeRun = control;
    const before = s.sim;
    // In the job queue (Jobs tab of the review dock), with its progress, log and a Cancel.
    const job = startJob({ kind: "simulate", label: `Simulate ${d.cell.name}${many ? ` (${plan.runs.length} runs)` : ""}`, cellId: d.cell.id, cancel: () => actions.stopSimulation() });
    const stopTime = ran.tran ? ran.stop : 0;
    try {
      const out = await runPlan(project.pdk.id, plan, {
        control,
        onProgress: (done, total) => {
          if (runtime.projectEpoch !== epoch) return;
          if (many) set((st) => ({ sim: { ...st.sim, progress: { done, total } } }));
          patchJob(job, { progress: { fraction: total ? done / total : null, text: `${done} of ${total} runs` } });
        },
        onLive: (live) => {
          if (runtime.projectEpoch !== epoch) return;
          if (get().sim.status === "running") set((st) => ({ sim: { ...st.sim, live } }));
          if (!many) {
            const fraction = stopTime > 0 && live.value !== null && /^transient/i.test(live.plot ?? "") ? Math.min(1, Math.max(0, live.value / stopTime)) : null;
            patchJob(job, { progress: { fraction, text: `${live.seconds.toFixed(1)} s${live.plot ? ` · ${live.plot}` : ""}` } });
          }
        },
      });
      if (!out.ok && out.cancelled) finishJob(job, "cancelled", { message: runtime.projectEpoch !== epoch ? "Project was closed." : "Stopped before anything was calculated." });
      else if (!out.ok) finishJob(job, "failed", { log: out.log || out.message, message: `${friendlyError(out.message, out.log).title}. ${friendlyError(out.message, out.log).hint}` });
      else finishJob(job, "done", { log: out.log, ...(out.partial ? { message: "Stopped part-way: the plots hold what had been calculated." } : {}) });
      if (runtime.projectEpoch !== epoch) return;
      const stale = get().project !== project;
      if (!out.ok && out.cancelled) {
        // Stopped before anything was calculated: what was on screen stays.
        set({ sim: before.status === "running" ? emptySim : { ...before, stale: before.stale || stale, progress: null, live: null, stopping: false } });
        if (!quiet) actions.toast("Simulation stopped.");
        return;
      }
      if (!out.ok) {
        set({ sim: { ...emptySim, status: "error", cellId: d.cell.id, netlist: out.netlist || netlist, log: out.log, error: { ...friendlyError(out.message, out.log), log: out.log || out.message }, stale }, bottomTab: "waves", bottomOpen: true });
        return;
      }
      // First run: show the pins, which is what a beginner wants to see.
      const names = new Set(out.plots.flatMap((p) => p.vars.map((v) => v.name)));
      // The traces belong to the cell and testbench that ran; when another one is open now, its own stay on screen.
      const runKey = waveViewKey(d.cell);
      const here = openWaveKey(get()) === runKey;
      let traces = (here ? get().traces : storedTraces(runKey) ?? []).filter((t) => (t.startsWith("=") ? waveExprDeps(t.slice(1)).every((dep) => names.has(dep)) : names.has(traceVariable(t))));
      if (traces.length === 0) {
        traces = d.cell.parts.filter((p) => p.kind === "pin" && p.name && names.has(`v(${p.name})`)).sort((a, b) => (a.dir === b.dir ? a.y - b.y : a.dir === "in" ? -1 : 1)).map((p) => p.name);
        if (traces.length === 0 && names.has("loop_gain")) traces = ["loop_gain"];
        if (traces.length === 0) {
          const sp = [...names].filter((n) => /^s_\d+_\d+$/.test(n));
          if (sp.length) traces = sp;
        }
        traces = [...new Set(traces)];
      }
      if (!here) saveTraces(runKey, traces);
      if (!quiet && out.warnings?.length) actions.toast(out.warnings[0]);
      set({ sim: { status: "done", cellId: d.cell.id, plots: out.plots, error: null, netlist, log: out.log, seconds: out.seconds, stale, sweep: out.sweep, ran, progress: null, ...(out.partial ? { partial: true } : {}) }, ...(here ? { traces } : {}), bottomTab: "waves", bottomOpen: true });
    } catch (e) {
      finishJob(job, "failed", { log: String(e), message: `The simulator could not be run: ${String(e)}. Check the engine in Simulate → Analyses, then simulate again.` });
      if (runtime.projectEpoch !== epoch) return;
      set({ sim: { ...emptySim, status: "error", cellId: d.cell.id, netlist, error: { ...friendlyError(String(e), ""), log: String(e) } }, bottomTab: "waves", bottomOpen: true });
    } finally {
      if (runtime.activeRun === control) runtime.activeRun = null;
    }
  },

  /** Stops the running simulation. A transient run keeps what had been calculated; a sweep keeps its finished runs. */
  stopSimulation() {
    if (get().sim.status !== "running" || !runtime.activeRun) return;
    set((st) => ({ sim: { ...st.sim, stopping: true } }));
    runtime.activeRun.cancel();
  },

  /**
   * Fetches the values of the named variables ("v(out)", "i(vv1)") where a large result
   * has not sent them yet. Does nothing when they are already here.
   */
  async loadSignals(names: string[]) {
    const epoch = runtime.projectEpoch;
    const plots = get().sim.plots;
    const want = unfetched(plots, names).filter((n) => !runtime.loading.has(n));
    if (!want.length) return;
    for (const n of want) runtime.loading.add(n);
    try {
      const next = await fetchColumns(plots, want);
      if (runtime.projectEpoch !== epoch) return;
      // A newer result may have arrived meanwhile; these values belong to the old one.
      if (get().sim.plots === plots) set((st) => ({ sim: { ...st.sim, plots: next } }));
      else if (unfetched(get().sim.plots, want).length) setTimeout(() => void actions.loadSignals(want), 0);
    } catch (e) {
      if (runtime.projectEpoch === epoch) actions.toast(`Could not read the results: ${String(e)}`);
    } finally {
      for (const n of want) runtime.loading.delete(n);
    }
  },
};

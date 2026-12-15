// The live spec budget of the layout workspace: after every layout edit, the fast per-net
// parasitics (in the DRC worker, only the nets the edit touched), the specs predicted from the
// cell's calibration, the mismatch of its differential pairs and symmetric devices, and the
// worst supply IR drop / EM from cached operating-point currents. Calibrate runs the
// sensitivity simulations; Auto-verify re-measures the specs with SPICE once the layout has
// been still for 1.5 s and re-anchors the calibration on the result. The physics is pure in
// core/pex-budget.ts; this file only schedules it and holds the results.

import { create } from "zustand";
import { lintInputFromPlots } from "../../../core/analog-lint.ts";
import { opDeviceCurrents } from "../../../core/em-check.ts";
import type { LayoutCell, LayoutConstraint } from "../../../core/layout.ts";
import { layoutCircuit, toCircuit } from "../../../core/model/circuit.ts";
import { probeJoinedNets } from "../../../core/chip-parts.ts";
import type { Cell } from "../../../core/model/types.ts";
import { backAnnotate, type ParasiticTech } from "../../../core/pex.ts";
import {
  calibrateParasiticBudget,
  calibrationValid,
  checkParasiticMismatch,
  computeFastNetParasitics,
  estimateSupplyRisk,
  matchedNetPairs,
  predictSpecRisk,
  reanchorCalibration,
  schematicHashOf,
  updateFastNetParasitics,
  type FastPexSnapshot,
  type MismatchReport,
  type PreviewDelta,
  type SpecBudgetCalibration,
  type SpecDef,
  type SpecRiskReport,
  type SupplyRisk,
} from "../../../core/pex-budget.ts";
import { finishJob, onCancel, startJob, wasCancelled } from "../jobs-store.ts";
import { actions, derived, useApp } from "../store.ts";
import { hasLayoutWorker, NoWorker, runInWorker } from "./layout-worker.ts";
import { currentLayout, layoutActions, postLayoutPrep, useLayout } from "./layout-store.ts";
import { runAnalyses } from "./run.ts";
import { KINDS } from "./specs.ts";

export interface PexBudgetState {
  /** Per cell id. Kept until the schematic or the specs change. */
  calibrations: Record<string, SpecBudgetCalibration>;
  /** The latest fast snapshot and the layout it was computed on. */
  snapshot: { cellId: string; layout: LayoutCell; snap: FastPexSnapshot } | null;
  report: SpecRiskReport | null;
  mismatch: MismatchReport | null;
  supply: SupplyRisk | null;
  /** Operating-point currents the supply badge is solved with, per cell. */
  currents: Record<string, Record<string, number>>;
  /** The wire being drawn or dragged, not yet in the snapshot. */
  livePreviewDelta: PreviewDelta | null;
  previewWarnings: string[];
  /** Re-measure with SPICE when the layout settles (opt-in). */
  autoVerify: boolean;
  /** The last SPICE-verified metrics and the layout they belong to. */
  verified: { cellId: string; layout: LayoutCell; metrics: Record<string, number> } | null;
  calibrating: { cellId: string; done: number; total: number } | null;
  verifying: boolean;
  /** Shown although the cell has no calibration or matched nets (toggled from the PEX drawer). */
  stripForced: boolean;
  error: string | null;
}

export const usePexBudget = create<PexBudgetState>(() => ({
  calibrations: {},
  snapshot: null,
  report: null,
  mismatch: null,
  supply: null,
  currents: {},
  livePreviewDelta: null,
  previewWarnings: [],
  autoVerify: false,
  verified: null,
  calibrating: null,
  verifying: false,
  stripForced: false,
  error: null,
}));

const get = usePexBudget.getState;
const set = usePexBudget.setState;
const fail = (e: unknown) => actions.toast(e instanceof Error ? e.message : String(e));

// ---------- what the open cell needs ----------

/** The specs with limits of a cell, as the budget engine takes them. */
export function specDefsOf(cell: Cell | null | undefined): SpecDef[] {
  return (cell?.specs?.measurements ?? [])
    .filter((m) => m.min !== undefined || m.max !== undefined)
    .map((m) => {
      const kindUnit = KINDS.find((k) => k.id === m.kind)?.unit;
      const unit = m.unit ?? (kindUnit && kindUnit !== "signal" ? kindUnit : undefined);
      return { name: m.name, ...(m.min !== undefined ? { min: m.min } : {}), ...(m.max !== undefined ? { max: m.max } : {}), ...(unit ? { unit } : {}) };
    });
}

const constraintsOf = (cell: Cell | null | undefined, layout: LayoutCell | null): LayoutConstraint[] => cell?.layoutConstraints ?? layout?.layoutConstraints ?? [];

/** The nets the cell's loop probes join (wires on the chip), once per schematic edit: pairs across one are not compared. */
const joinedCache = new WeakMap<Cell, ReturnType<typeof probeJoinedNets>>();
function joinedOf(d: NonNullable<ReturnType<typeof derived>>): ReturnType<typeof probeJoinedNets> {
  let j = joinedCache.get(d.cell);
  if (!j) {
    try {
      j = probeJoinedNets(layoutCircuit(d.cell, d.env).circuit);
    } catch {
      j = new Map();
    }
    joinedCache.set(d.cell, j);
  }
  return j;
}

let hashCache: { cell: Cell; hash: string } | null = null;
/** The open cell's schematic hash (cached on the cell object). */
function schematicHash(): string | null {
  const d = derived();
  if (!d) return null;
  if (hashCache?.cell === d.cell) return hashCache.hash;
  try {
    const hash = schematicHashOf(toCircuit(d.cell, d.env).circuit);
    hashCache = { cell: d.cell, hash };
    return hash;
  } catch {
    return null;
  }
}

/** The open cell's calibration, when it still holds for its schematic and specs. */
export function activeCalibration(s: PexBudgetState = get()): SpecBudgetCalibration | null {
  const d = derived();
  if (!d) return null;
  const cal = s.calibrations[d.cell.id];
  const h = cal ? schematicHash() : null;
  return cal && h && calibrationValid(cal, h, specDefsOf(d.cell)) ? cal : null;
}

/** Whether the open cell has anything for the strip to watch. */
export function budgetRelevant(): boolean {
  const d = derived();
  if (!d) return false;
  if (get().stripForced || activeCalibration()) return true;
  return matchedNetPairs(constraintsOf(d.cell, currentLayout()), currentLayout() ?? undefined).length > 0;
}

const techOf = (): ParasiticTech | undefined => derived()?.env.pdk.layout?.parasitics as ParasiticTech | undefined;

// ---------- the fast snapshot, off the main thread ----------

let inFlight = false;
let queued = false;
let mainPrev: FastPexSnapshot | null = null;

let pendingFor: { cellId: string; layout: LayoutCell } | null = null;

function accept(snap: FastPexSnapshot) {
  const p = pendingFor;
  if (!p || useApp.getState().cellId !== p.cellId) return;
  set({ snapshot: { cellId: p.cellId, layout: p.layout, snap }, error: null });
  recompute();
  scheduleSupply();
  scheduleVerify();
}

/** Recomputes the snapshot of the open layout (in the worker when there is one). */
export function refresh() {
  const layout = currentLayout();
  const cellId = useApp.getState().cellId;
  if (!layout) return;
  if (inFlight) {
    queued = true;
    return;
  }
  queued = false;
  pendingFor = { cellId, layout };
  const tech = techOf();
  if (hasLayoutWorker()) {
    // The layout worker: the copy of this layout it already holds for the live DRC serves this too.
    inFlight = true;
    runInWorker("fast-pex", layout, { ...(tech ? { tech } : {}), cell: cellId })
      .then(
        (snap) => {
          if (pendingFor?.layout === layout) accept(snap);
        },
        (e) => {
          if (e instanceof NoWorker) onMain(layout, tech);
          else set({ error: e instanceof Error ? e.message : String(e) });
        },
      )
      .finally(() => {
        inFlight = false;
        if (queued) refresh();
      });
    return;
  }
  onMain(layout, tech);
}

function onMain(layout: LayoutCell, tech: ReturnType<typeof techOf>) {
  try {
    mainPrev = mainPrev ? updateFastNetParasitics(mainPrev, layout, [], tech) : computeFastNetParasitics(layout, tech);
    accept(mainPrev);
  } catch (e) {
    mainPrev = null;
    set({ error: e instanceof Error ? e.message : String(e) });
  }
}

/** The report and mismatch from the snapshot, the calibration and the preview. */
function recompute() {
  const s = get();
  const d = derived();
  const snap = s.snapshot?.snap ?? null;
  const cal = activeCalibration(s);
  const layout = currentLayout();
  const verified = s.verified && s.verified.layout === layout ? s.verified.metrics : null;
  const report = cal ? predictSpecRisk(cal, snap, { verified }) : null;
  const mismatch = d && snap ? checkParasiticMismatch(constraintsOf(d.cell, layout), snap, { ...(layout ? { layout } : {}), joined: joinedOf(d) }) : null;
  set({ report, mismatch });
}

// ---------- the wire being drawn ----------

/**
 * Warnings for the cursor HUD while a wire on `net` is drawn: the spec it threatens and the
 * pair it unbalances. Sub-millisecond; empty when nothing is at risk.
 */
export function previewWarnings(preview: PreviewDelta | null): string[] {
  const s = get();
  if (!preview || !preview.net) {
    if (s.livePreviewDelta) set({ livePreviewDelta: null, previewWarnings: [] });
    return [];
  }
  const snap = s.snapshot?.snap ?? null;
  const out: string[] = [];
  const cal = activeCalibration(s);
  if (cal && snap) {
    const r = predictSpecRisk(cal, snap, { preview });
    if (r.previewWarning) out.push(`⚠ ${r.previewWarning}`);
  }
  const d = derived();
  if (d && snap) {
    const layout = currentLayout();
    const m = checkParasiticMismatch(constraintsOf(d.cell, layout), snap, { ...(layout ? { layout } : {}), joined: joinedOf(d), preview });
    if (m.previewWarning) out.push(`⚠ ${m.previewWarning}`);
  }
  if (out.join("\n") !== s.previewWarnings.join("\n")) set({ livePreviewDelta: preview, previewWarnings: out });
  return out;
}

// ---------- supply IR / EM ----------

let supplyTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleSupply() {
  const d = derived();
  if (!d || !get().currents[d.cell.id]) return;
  if (supplyTimer) clearTimeout(supplyTimer);
  supplyTimer = setTimeout(() => {
    supplyTimer = null;
    const dd = derived();
    const layout = currentLayout();
    const currents = dd ? get().currents[dd.cell.id] : undefined;
    if (!dd || !layout || !currents) return;
    try {
      const { circuit } = toCircuit(dd.cell, dd.env);
      set({ supply: estimateSupplyRisk(circuit, layout, { pdk: dd.env.pdk }, currents) });
    } catch (e) {
      set({ supply: null, error: e instanceof Error ? e.message : String(e) });
    }
  }, 300);
}

// ---------- auto-verify ----------

let verifyTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleVerify() {
  if (verifyTimer) clearTimeout(verifyTimer);
  verifyTimer = null;
  const s = get();
  if (!s.autoVerify || s.verifying || s.calibrating || !activeCalibration(s)) return;
  verifyTimer = setTimeout(() => {
    verifyTimer = null;
    void pexBudget.verifyNow({ quiet: true });
  }, 1500);
}

// ---------- subscriptions ----------

let started = false;
/** Watches the layout and the open cell (once; the strip calls it when it mounts). */
export function startPexBudget() {
  if (started) return;
  started = true;
  useLayout.subscribe((st, prev) => {
    const id = useApp.getState().cellId;
    if (st.layouts[id] === prev.layouts[id]) return;
    if (budgetRelevant()) refresh();
  });
  useApp.subscribe((st, prev) => {
    if (st.cellId !== prev.cellId) {
      mainPrev = null;
      set({ snapshot: null, report: null, mismatch: null, supply: null, previewWarnings: [], livePreviewDelta: null });
      if (budgetRelevant()) refresh();
    } else if (st.project !== prev.project && get().snapshot) recompute();
  });
  if (budgetRelevant()) refresh();
}

// ---------- actions ----------

export const pexBudget = {
  setAutoVerify(on: boolean) {
    set({ autoVerify: on });
    if (on) scheduleVerify();
  },

  setStripForced(on: boolean) {
    set({ stripForced: on });
    startPexBudget();
    if (on) refresh();
  },

  clear() {
    const d = derived();
    if (!d) return;
    const { [d.cell.id]: _drop, ...rest } = get().calibrations;
    set({ calibrations: rest, report: null, verified: null });
    recompute();
  },

  /** Probes the net driving a spec: highlighted in the schematic and marked on the canvas. */
  probeDriver(net: string) {
    layoutActions.probe(net, null);
    layoutActions.markNetByName(net);
  },

  /**
   * Simulates the post-layout specs once and once per perturbation of the critical nets, and
   * keeps the sensitivities for the open cell. Also caches the operating-point currents for the
   * supply badge.
   */
  async calibrate() {
    const d0 = derived();
    const specs = specDefsOf(d0?.cell);
    if (d0 && !specs.length) {
      actions.toast("Give the cell's specs a minimum or maximum (Specs panel) first: the budget is how far each net can go before a spec fails.");
      return;
    }
    const prep = await postLayoutPrep();
    if (!prep || get().calibrating) return;
    const { cell, env, circuit, pex, measure } = prep;
    const layout = currentLayout()!;
    const tech = env.pdk.layout?.parasitics as ParasiticTech | undefined;
    let fast: FastPexSnapshot;
    try {
      fast = computeFastNetParasitics(layout, tech);
    } catch (e) {
      fail(e);
      return;
    }
    const constraints = constraintsOf(cell, layout);
    const criticalNets = [...new Set([...matchedNetPairs(constraints, layout).flatMap((p) => [p.a, p.b]), ...constraints.flatMap((c) => (c.kind === "net" && c.role !== "supply" ? [c.net] : []))])];
    const job = startJob({ kind: "spec", label: `Calibrate the live spec budget of ${cell.name}`, cellId: cell.id });
    let stopped = false;
    onCancel(job, () => (stopped = true));
    set({ calibrating: { cellId: cell.id, done: 0, total: 1 } });
    try {
      const cal = await calibrateParasiticBudget({
        circuit,
        pex,
        pdk: env.pdk,
        specs,
        fast,
        criticalNets,
        schematicHash: schematicHashOf(toCircuit(cell, env).circuit),
        measure: (c) => measure(c),
        cancelled: () => stopped || wasCancelled(job),
        onProgress: (done, total) => set({ calibrating: { cellId: cell.id, done, total } }),
      });
      set((s) => ({ calibrations: { ...s.calibrations, [cell.id]: cal }, verified: { cellId: cell.id, layout, metrics: cal.baseMetrics } }));
      finishJob(job, "done", { message: `${cal.simulations} simulations; ${cal.nets.length} nets calibrated.` });
      startPexBudget();
      mainPrev = null;
      refresh();
      actions.toast(`Live spec budget calibrated on ${cal.nets.length} nets (${cal.simulations} simulations). Edit the layout: the strip estimates the specs as you go.`);
    } catch (e) {
      finishJob(job, stopped || wasCancelled(job) ? "cancelled" : "failed", { message: e instanceof Error ? e.message : String(e) });
      if (!stopped) fail(e);
    } finally {
      set({ calibrating: null });
    }
    void pexBudget.cacheCurrents().catch(() => undefined);
  },

  /** An operating-point run of the open cell, kept for the supply IR / EM badge. */
  async cacheCurrents() {
    const d = derived();
    if (!d) return;
    const { cell, env } = d;
    const { circuit } = toCircuit(cell, env);
    const op = await runAnalyses(cell, env, { corner: env.project.corner, sim: { ...cell.sim, op: true, tran: false, dc: undefined, ac: undefined, noise: undefined, stb: undefined, sp: undefined, hb: undefined, pz: undefined, tranNoise: undefined, sweep: undefined, mc: undefined } });
    if (!op.ok) throw new Error(`The operating point did not run: ${op.message} Fix the simulation, then try again.`);
    const currents = opDeviceCurrents(lintInputFromPlots(circuit, env.pdk, op.plots).op);
    if (!Object.keys(currents).length) throw new Error("The operating point gave no device currents. Give the cell a DC supply, then try again.");
    set((s) => ({ currents: { ...s.currents, [cell.id]: currents } }));
    scheduleSupply();
  },

  /** Re-measures the specs with SPICE on the layout as it is and re-anchors the calibration. */
  async verifyNow(opts: { quiet?: boolean } = {}) {
    const cal = activeCalibration();
    if (!cal) {
      if (!opts.quiet) actions.toast("Calibrate the live spec budget first (Calibrate in the strip or the PEX drawer).");
      return;
    }
    if (get().verifying) return;
    const layout = currentLayout();
    const prep = await postLayoutPrep();
    if (!prep || !layout) return;
    const job = startJob({ kind: "spec", label: `Verify the live spec estimates of ${prep.cell.name}`, cellId: prep.cell.id });
    set({ verifying: true });
    try {
      const raw = await prep.measure(backAnnotate(prep.circuit, prep.pex));
      if (wasCancelled(job)) return;
      const metrics = Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === "number" && Number.isFinite(v))) as Record<string, number>;
      const snap = computeFastNetParasitics(layout, prep.env.pdk.layout?.parasitics as ParasiticTech | undefined);
      set((s) => ({ calibrations: { ...s.calibrations, [prep.cell.id]: reanchorCalibration(cal, metrics, snap) }, verified: { cellId: prep.cell.id, layout, metrics } }));
      finishJob(job, "done", { message: "Specs measured with the parasitics; the estimates are re-anchored." });
      recompute();
    } catch (e) {
      finishJob(job, "failed", { message: e instanceof Error ? e.message : String(e) });
      if (!opts.quiet) fail(e);
    } finally {
      set({ verifying: false });
    }
  },
};

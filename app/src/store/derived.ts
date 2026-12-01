// Derived data: values computed from the state (the open cell, its connectivity and checks,
// cached on object identity) and the views of the simulation results the panels show.

import type { Pdk } from "../../../core/pdk.ts";
import type { PdkInfo } from "../bridge.ts";
import { runChecks, type Issue } from "../../../core/model/checks.ts";
import { sourceUnit } from "../../../core/model/analyses.ts";
import { plotKind, resultSets, type ResultSet } from "../model/results.ts";
import { connectivity, type Connectivity } from "../../../core/model/connectivity.ts";
import type { Env } from "../../../core/model/symbols.ts";
import type { Cell, Project } from "../../../core/model/types.ts";
import { get, type State } from "./state.ts";

// ---------- derived data (cached on object identity) ----------

export function pdkOf(project: Project | null, pdks: PdkInfo[] = get().pdks): Pdk | null {
  return pdks.find((p) => p.pdk.id === project?.pdk.id)?.pdk ?? null;
}

export function currentCell(s: State = get()): Cell | null {
  return s.project?.cells.find((c) => c.id === s.cellId) ?? null;
}

let cache: { project: Project; cellId: string; env: Env; conn: Connectivity; issues: Issue[] } | null = null;

export function derived(s: State = get()): { env: Env; cell: Cell; conn: Connectivity; issues: Issue[] } | null {
  const cell = currentCell(s);
  const pdk = pdkOf(s.project, s.pdks);
  if (!s.project || !cell || !pdk) return null;
  if (!cache || cache.project !== s.project || cache.cellId !== s.cellId || cache.env.pdk !== pdk) {
    const env: Env = { pdk, project: s.project };
    const conn = connectivity(cell, env);
    cache = { project: s.project, cellId: s.cellId, env, conn, issues: runChecks(cell, env, conn) };
  }
  return { env: cache.env, cell, conn: cache.conn, issues: cache.issues };
}

/** Forgets the cached checks (when the project closes). */
export function clearDerivedCache() {
  cache = null;
}

/** Results of the transient / operating-point analysis for the open cell. */
export function simData(s: State) {
  if (s.sim.cellId !== s.cellId || s.sim.status !== "done") return { tran: null, op: null };
  // With a sweep or Monte Carlo these are the first run's.
  const tran = s.sim.plots.find((p) => plotKind(p) === "tran") ?? null;
  const op = s.sim.plots.find((p) => plotKind(p) === "op") ?? null;
  return { tran, op };
}

/** Every analysis result of the open cell, grouped for the viewer. */
export function simResults(s: State): ResultSet[] {
  if (s.sim.cellId !== s.cellId || s.sim.status !== "done") return [];
  const cell = s.project?.cells.find((c) => c.id === s.cellId);
  return resultSets(s.sim.plots, s.sim.sweep ?? null, s.sim.ran ?? null, cell ? (source) => sourceUnit(cell, source) : undefined);
}

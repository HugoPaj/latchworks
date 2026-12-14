// What a simulation of the open cell runs instead of the design, while something asks for it:
// interactive tuning (tuning-store.ts) registers the project with its tuned values written in.
// Simulate (store/sim-actions.ts) and the spec table (specs-run.ts) plan from that project, so
// tuning runs through the one simulation path; the design on screen is never changed by it.

import type { Project } from "../../../core/model/types.ts";

type Provider = (project: Project, cellId: string) => Project | null;

let provider: Provider | null = null;

/** Registers (or, with null, removes) the source of the project a run simulates. */
export function setSimOverride(fn: Provider | null) {
  provider = fn;
}

/** The project a run of `cellId` simulates instead of `project`, or null to simulate the design. */
export function simOverride(project: Project, cellId: string): Project | null {
  const p = provider?.(project, cellId) ?? null;
  return p && p !== project ? p : null;
}

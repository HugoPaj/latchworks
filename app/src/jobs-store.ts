// The job queue in the app (model/jobs.ts): the simulations that run and wait, each with a way
// to cancel it. Simulate (store.ts) and spec runs (specs-run.ts) report here; the Jobs tab of
// the review dock shows it.

import { create } from "zustand";
import { addJobs, clearFinished, isActive, updateJob, type Job, type JobKind } from "./model/jobs.ts";
import { uid } from "../../core/model/types.ts";

export const useJobs = create<{ jobs: Job[] }>(() => ({ jobs: [] }));
const get = useJobs.getState;
const set = useJobs.setState;

/** How to stop each job that is waiting or running. */
const cancels = new Map<string, () => void>();

export interface NewJob {
  kind: JobKind;
  label: string;
  cellId?: string;
  batch?: string;
  /** Starts running at once rather than waiting. */
  running?: boolean;
  cancel?: () => void;
}

/** Puts jobs in the queue; returns their ids, in order. */
export function queueJobs(list: NewJob[]): string[] {
  const now = Date.now();
  const jobs: Job[] = list.map((n) => {
    const id = uid("job");
    if (n.cancel) cancels.set(id, n.cancel);
    return { id, kind: n.kind, label: n.label, ...(n.cellId ? { cellId: n.cellId } : {}), ...(n.batch ? { batch: n.batch } : {}), status: n.running ? "running" : "queued", queuedAt: now, ...(n.running ? { startedAt: now } : {}), log: "" };
  });
  set({ jobs: addJobs(get().jobs, jobs) });
  return jobs.map((j) => j.id);
}

export const startJob = (n: Omit<NewJob, "running">) => queueJobs([{ ...n, running: true }])[0];

export function patchJob(id: string, patch: Partial<Job>) {
  const jobs = updateJob(get().jobs, id, patch);
  if (jobs !== get().jobs) set({ jobs });
  if (patch.status && !isActive({ status: patch.status } as Job)) cancels.delete(id);
}

/** Replaces how a job is stopped (e.g. once it has started running). */
export function onCancel(id: string, cancel: () => void) {
  cancels.set(id, cancel);
}

export function finishJob(id: string, status: "done" | "failed" | "cancelled", extra: { log?: string; message?: string } = {}) {
  patchJob(id, { status, ...extra });
}

/** True when the user cancelled this job while it waited. */
export const wasCancelled = (id: string) => get().jobs.find((j) => j.id === id)?.status === "cancelled";

export function cancelJob(id: string) {
  const job = get().jobs.find((j) => j.id === id);
  if (!job || !isActive(job)) return;
  const stop = cancels.get(id);
  cancels.delete(id);
  // A waiting job is simply never started; a running one is stopped by its owner, which reports how it ended.
  if (job.status === "queued") patchJob(id, { status: "cancelled", message: "Cancelled before it ran." });
  stop?.();
}

export function cancelAll() {
  for (const j of get().jobs) if (isActive(j)) cancelJob(j.id);
}

/** Removes one finished job from the list (a running one is cancelled first). */
export function removeJob(id: string) {
  const job = get().jobs.find((j) => j.id === id);
  if (!job || isActive(job)) return;
  set({ jobs: get().jobs.filter((j) => j.id !== id) });
}

export function clearDone() {
  set({ jobs: clearFinished(get().jobs) });
}

if (typeof window !== "undefined") (window as unknown as { latchworksJobs: unknown }).latchworksJobs = { useJobs, cancelJob, cancelAll, clearDone };

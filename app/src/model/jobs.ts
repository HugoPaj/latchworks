// The job queue: every simulation the app runs (Simulate, each condition of a spec run, an EM solve, a foundry sign-off deck,
// opening a spec run's waveforms), with what is running and waiting, how far each has got,
// and each one's simulator log. Pure: app/src/jobs-store.ts holds the list and the cancel
// handles.

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type JobKind = "simulate" | "spec" | "open-run" | "em" | "signoff";

export interface Job {
  id: string;
  kind: JobKind;
  /** "Simulate amp", "Specs amp: ss, 125 °C". */
  label: string;
  /** Spec runs of one press of Run all share a batch. */
  batch?: string;
  cellId?: string;
  status: JobStatus;
  /** Milliseconds since 1970. */
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  /** How far it has got: a share (0..1) when known, and a line of text. */
  progress?: { fraction: number | null; text: string };
  /** What went wrong, in plain words, with what to do. */
  message?: string;
  /** The simulator's log (bounded). */
  log: string;
}

/** Most finished jobs kept; running and queued ones are always kept. */
export const MAX_FINISHED = 200;
/** Most characters of log kept per job: the end, where the errors are. */
export const MAX_LOG = 64 * 1024;

export const isActive = (j: Job) => j.status === "queued" || j.status === "running";

export function clipLog(log: string): string {
  return log.length <= MAX_LOG ? log : `[… ${log.length - MAX_LOG} earlier characters left out]\n${log.slice(-MAX_LOG)}`;
}

/** Adds jobs at the end of the queue, dropping the oldest finished ones over the limit. */
export function addJobs(list: Job[], jobs: Job[]): Job[] {
  return trimJobs([...list, ...jobs.map((j) => ({ ...j, log: clipLog(j.log) }))]);
}

export function updateJob(list: Job[], id: string, patch: Partial<Job>): Job[] {
  let hit = false;
  const next = list.map((j) => {
    if (j.id !== id) return j;
    hit = true;
    const merged = { ...j, ...patch, ...(patch.log !== undefined ? { log: clipLog(patch.log) } : {}) };
    // A finished job stays finished: a late progress message does not bring it back.
    if (!isActive(j) && patch.status && isActive({ ...j, status: patch.status })) return j;
    if (patch.status && !isActive(merged) && !merged.endedAt) merged.endedAt = Date.now();
    if (patch.status === "running" && !merged.startedAt) merged.startedAt = Date.now();
    return merged;
  });
  return hit ? next : list;
}

export function trimJobs(list: Job[]): Job[] {
  const finished = list.filter((j) => !isActive(j));
  if (finished.length <= MAX_FINISHED) return list;
  const drop = new Set(finished.slice(0, finished.length - MAX_FINISHED).map((j) => j.id));
  return list.filter((j) => !drop.has(j.id));
}

/** Removes the finished jobs. */
export const clearFinished = (list: Job[]) => list.filter(isActive);

/** "2 running, 14 waiting" or "Nothing running". */
export function queueSummary(list: Job[]): string {
  const running = list.filter((j) => j.status === "running").length;
  const queued = list.filter((j) => j.status === "queued").length;
  if (!running && !queued) return "Nothing running";
  return [running ? `${running} running` : "", queued ? `${queued} waiting` : ""].filter(Boolean).join(", ");
}

/** Seconds a job has run (until now while it runs). */
export function jobSeconds(j: Job, now = Date.now()): number | null {
  if (!j.startedAt) return null;
  return ((j.endedAt ?? now) - j.startedAt) / 1000;
}

/** The jobs newest first, the active ones on top. */
export function ordered(list: Job[]): Job[] {
  const rank = (j: Job) => (j.status === "running" ? 0 : j.status === "queued" ? 1 : 2);
  return [...list].sort((a, b) => rank(a) - rank(b) || (rank(a) === 1 ? a.queuedAt - b.queuedAt : (b.endedAt ?? b.queuedAt) - (a.endedAt ?? a.queuedAt)));
}

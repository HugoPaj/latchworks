// The main thread's side of the Tcl console's worker (tcl.worker.ts): one run at a time, Cancel
// terminates the worker (the layout and the folder stay as they were). Without a worker (Node, the
// unit tests) the run happens on the main thread (job-worker.ts), its code loaded then.

import { createJobRunner, type Job, type JobWorkerLike } from "./job-worker.ts";
import type { TclRunAnswer, TclRunRequest } from "./tcl-folder.ts";

export type { TclRunAnswer, TclRunRequest } from "./tcl-folder.ts";
export { folderSnapshot, mergeTclFolder } from "./tcl-folder.ts";
export { isCancelled, JobCancelled } from "./job-worker.ts";

// Vite bundles the worker only when `new Worker(new URL(...))` is written out in one expression.
const spawnDefault = (): JobWorkerLike | null =>
  typeof Worker === "undefined" ? null : (new Worker(new URL("./tcl.worker.ts", import.meta.url), { type: "module" }) as unknown as JobWorkerLike);

// The fallback loads the interpreter only when it runs, so the main bundle does not carry it.
const local = async (req: TclRunRequest) => (await import("./tcl-run-job.ts")).computeTclRun(req);

let runner = createJobRunner<TclRunRequest, TclRunAnswer>({ spawn: spawnDefault, local });

/** Runs a script (in the worker when there is one); cancels a run in flight. */
export const runTclJob = (req: TclRunRequest): Job<TclRunAnswer> => runner.run(req);
/** Stops the run in flight, if any (its promise rejects with JobCancelled). */
export const cancelTclRun = () => runner.cancel();
export const tclRunBusy = () => runner.busy();

/** For tests: a stand-in worker (or none), and a fresh runner. */
export function resetTclWorker(spawn: () => JobWorkerLike | null = spawnDefault) {
  runner.reset();
  runner = createJobRunner<TclRunRequest, TclRunAnswer>({ spawn, local });
}

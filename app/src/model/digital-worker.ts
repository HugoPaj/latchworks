// The main thread's side of the digital flow worker (digital.worker.ts): one run at a time, a new
// run cancels the last, Cancel terminates the worker. Without a worker (Node, the unit tests) the
// flow runs on the main thread (job-worker.ts).

import { createJobRunner, type Job, type JobWorkerLike } from "./job-worker.ts";
import { computeDigitalFlow, type DigitalFlowAnswer, type DigitalFlowRequest } from "./digital-flow-job.ts";

export type { DigitalFlowAnswer, DigitalFlowRequest } from "./digital-flow-job.ts";
export { isCancelled, JobCancelled } from "./job-worker.ts";

// Vite bundles the worker only when `new Worker(new URL(...))` is written out in one expression.
const spawnDefault = (): JobWorkerLike | null =>
  typeof Worker === "undefined" ? null : (new Worker(new URL("./digital.worker.ts", import.meta.url), { type: "module" }) as unknown as JobWorkerLike);

let runner = createJobRunner<DigitalFlowRequest, DigitalFlowAnswer>({ spawn: spawnDefault, local: computeDigitalFlow });

/** Runs the flow and the precheck (in the worker when there is one); cancels a run in flight. */
export const runDigitalFlowJob = (req: DigitalFlowRequest): Job<DigitalFlowAnswer> => runner.run(req);
/** Stops the run in flight, if any (its promise rejects with JobCancelled). */
export const cancelDigitalFlow = () => runner.cancel();
export const digitalFlowBusy = () => runner.busy();

/** For tests: a stand-in worker (or none), and a fresh runner. */
export function resetDigitalWorker(spawn: () => JobWorkerLike | null = spawnDefault) {
  runner.reset();
  runner = createJobRunner<DigitalFlowRequest, DigitalFlowAnswer>({ spawn, local: computeDigitalFlow });
}

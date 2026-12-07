// One-shot jobs in a worker that can be cancelled: the digital flow (digital.worker.ts) and the
// Tcl console (tcl.worker.ts). Unlike the layout worker (layout-worker.ts), which keeps layouts
// between requests, a job is sent whole and answered once. Cancel terminates the worker, so a
// script stuck in a long loop stops at once; the next job starts a fresh one. Where there is no
// worker (Node, the unit tests), it failed to start, or a request or its answer does not clone,
// the job runs on the main thread (after a tick, so a busy indicator can paint first) and Cancel
// only discards its result.

/** The rejection of a cancelled job. */
export class JobCancelled extends Error {
  constructor() {
    super("Cancelled.");
    this.name = "JobCancelled";
  }
}

export const isCancelled = (e: unknown): e is JobCancelled => e instanceof JobCancelled;

/** What a job worker answers. */
export type JobResponse<R> = { id: number; result: R } | { id: number; error: string } | { id: number; unsent: true };

/** The worker's side: answers each `{ id, req }` with `handler(req)`, or its error. */
export function serveJobs<Q, R>(scope: { onmessage: unknown; postMessage(m: unknown): void }, handler: (req: Q) => R) {
  scope.onmessage = (e: MessageEvent<{ id: number; req: Q }>) => {
    const { id, req } = e.data;
    let result: R;
    try {
      result = handler(req);
    } catch (err) {
      scope.postMessage({ id, error: err instanceof Error ? err.message : String(err) } satisfies JobResponse<R>);
      return;
    }
    try {
      scope.postMessage({ id, result } satisfies JobResponse<R>);
    } catch {
      scope.postMessage({ id, unsent: true } satisfies JobResponse<R>);
    }
  };
}

/** The part of a Worker a job runner uses (tests pass a stand-in). */
export interface JobWorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((e: MessageEvent) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
}

export interface Job<R> {
  promise: Promise<R>;
  /** Stops the job: its promise rejects with JobCancelled. Does nothing once it has settled. */
  cancel(): void;
  /** Where it runs: "worker", or "main" (the fallback). */
  where: "worker" | "main";
}

export interface JobRunner<Q, R> {
  run(req: Q): Job<R>;
  /** Whether a job is running. */
  busy(): boolean;
  /** Cancels the running job, if any. */
  cancel(): void;
  /** For tests: forget the worker (and whether it failed). */
  reset(): void;
}

/**
 * A runner of one job at a time: starting a job cancels the one running. `spawn` makes the worker
 * (null where there is none); `local` does the same work on the main thread (it may load its code first).
 */
export function createJobRunner<Q, R>(opts: { spawn: () => JobWorkerLike | null; local: (req: Q) => R | Promise<R> }): JobRunner<Q, R> {
  let worker: JobWorkerLike | null = null;
  let failed = false;
  let seq = 0;
  let current: { id: number; resolve: (r: R) => void; reject: (e: Error) => void; fallback: () => void } | null = null;

  const drop = () => {
    worker?.terminate();
    worker = null;
  };

  const getWorker = (): JobWorkerLike | null => {
    if (failed) return null;
    if (worker) return worker;
    try {
      worker = opts.spawn();
    } catch {
      worker = null;
    }
    if (!worker) {
      failed = true;
      return null;
    }
    worker.onmessage = (e: MessageEvent) => {
      const res = e.data as JobResponse<R>;
      const c = current;
      if (!c || res?.id !== c.id) return;
      if ("unsent" in res) c.fallback();
      else if ("error" in res) c.reject(new Error(res.error));
      else c.resolve(res.result);
    };
    // A worker that cannot start (or dies) is not used again; the job in flight runs here instead.
    worker.onerror = () => {
      failed = true;
      drop();
      current?.fallback();
    };
    return worker;
  };

  const runLocal = (req: Q, live: () => boolean, resolve: (r: R) => void, reject: (e: Error) => void) => {
    setTimeout(() => {
      if (!live()) return;
      let r: R | Promise<R>;
      try {
        r = opts.local(req);
      } catch (e) {
        if (live()) reject(e instanceof Error ? e : new Error(String(e)));
        return;
      }
      Promise.resolve(r).then(
        (v) => live() && resolve(v),
        (e: unknown) => live() && reject(e instanceof Error ? e : new Error(String(e))),
      );
    }, 0);
  };

  const cancelCurrent = () => {
    const c = current;
    if (!c) return;
    // Terminating the worker is the only way to stop a job in it; the next job starts a new one.
    drop();
    c.reject(new JobCancelled());
  };

  return {
    run(req) {
      cancelCurrent();
      const id = ++seq;
      let done = false;
      let where: "worker" | "main" = "worker";
      let resolveP!: (r: R) => void;
      let rejectP!: (e: Error) => void;
      const promise = new Promise<R>((res, rej) => ((resolveP = res), (rejectP = rej)));
      const live = () => !done && current?.id === id;
      const settle = (fn: () => void) => {
        if (done) return;
        done = true;
        if (current?.id === id) current = null;
        fn();
      };
      const resolve = (r: R) => settle(() => resolveP(r));
      const reject = (e: Error) => settle(() => rejectP(e));
      const fallback = () => {
        where = "main";
        runLocal(req, live, resolve, reject);
      };
      current = { id, resolve, reject, fallback };
      const w = getWorker();
      if (!w) fallback();
      else {
        try {
          w.postMessage({ id, req });
        } catch {
          // Something in the request does not clone: this one runs here.
          fallback();
        }
      }
      return {
        promise,
        cancel: () => {
          if (current?.id === id) cancelCurrent();
        },
        get where() {
          return where;
        },
      };
    },
    busy: () => current !== null,
    cancel: cancelCurrent,
    reset() {
      cancelCurrent();
      drop();
      failed = false;
    },
  };
}

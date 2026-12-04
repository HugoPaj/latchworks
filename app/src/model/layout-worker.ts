// The main thread's side of the layout worker (drc.worker.ts): one worker for the live DRC, the
// extraction behind the canvas, the built-in LVS and the PEX extraction. Each layout object is
// sent once (structured clone is the cost that grows with the layout); later requests about it
// name it by its key. `runInWorker` rejects with `NoWorker` where there is no worker (Node, the
// unit tests) or it has failed, and the caller then does the work on the main thread.

import type { LayoutCell } from "../../../core/layout.ts";
import { HELD_LAYOUTS, type LayoutWorkerRequest, type LayoutWorkerResponse, type LayoutWorkerResult } from "./layout-worker-protocol.ts";

/** Thrown (as a rejection) when the work cannot go to a worker: do it on the main thread. */
export class NoWorker extends Error {
  constructor(why = "No layout worker.") {
    super(why);
  }
}

let worker: Worker | null = null;
let failed = false;
let seq = 0;
const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; retry: () => void }>();
const keys = new WeakMap<LayoutCell, number>();
let nextKey = 0;
/** The keys the worker holds, oldest first: the worker keeps the same last HELD_LAYOUTS. */
let held: number[] = [];

export const keyOf = (layout: LayoutCell): number => {
  let k = keys.get(layout);
  if (k === undefined) keys.set(layout, (k = ++nextKey));
  return k;
};

function touch(key: number) {
  held = [...held.filter((k) => k !== key), key].slice(-HELD_LAYOUTS);
}

function stop(why: string) {
  failed = true;
  worker?.terminate();
  worker = null;
  held = [];
  const all = [...waiting.values()];
  waiting.clear();
  for (const w of all) w.reject(new NoWorker(why));
}

function getWorker(): Worker | null {
  if (failed || typeof Worker === "undefined") return null;
  if (!worker) {
    try {
      worker = new Worker(new URL("./drc.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (e: MessageEvent<LayoutWorkerResponse | { id: number }>) => {
        const res = e.data as LayoutWorkerResponse;
        if (res?.kind !== "layout") return;
        const w = waiting.get(res.id);
        if (!w) return;
        waiting.delete(res.id);
        if (res.missing) w.retry();
        else if (res.unsent) w.reject(new NoWorker("The worker's result does not clone."));
        else if (res.error !== undefined) w.reject(new Error(res.error));
        else w.resolve(res.result);
      };
      worker.onerror = () => stop("The layout worker stopped.");
    } catch {
      failed = true;
      return null;
    }
  }
  return worker;
}

/** Whether layout work can go to a worker here. */
export const hasLayoutWorker = () => getWorker() !== null;

type Kind = LayoutWorkerRequest["kind"];
type Extra<K extends Kind> = Omit<Extract<LayoutWorkerRequest, { kind: K }>, "kind" | "id" | "key" | "layout">;

/**
 * Runs `kind` on `layout` in the worker. The layout itself is sent only when the worker does not
 * hold it already. Rejects with `NoWorker` when there is no worker, with the work's own error
 * otherwise.
 */
export function runInWorker<K extends Kind>(kind: K, layout: LayoutCell, extra: Extra<K>): Promise<LayoutWorkerResult[K]> {
  const w = getWorker();
  if (!w) return Promise.reject(new NoWorker());
  return new Promise((resolve, reject) => {
    const key = keyOf(layout);
    const send = (withLayout: boolean) => {
      const id = ++seq;
      waiting.set(id, { resolve: resolve as (v: unknown) => void, reject, retry: () => send(true) });
      const req = { kind, id, key, ...extra, ...(withLayout ? { layout } : {}) } as LayoutWorkerRequest;
      try {
        w.postMessage(req);
        touch(key);
      } catch (e) {
        // Something in the request does not clone: do this one on the main thread.
        waiting.delete(id);
        reject(new NoWorker((e as Error).message));
      }
    };
    send(!held.includes(key));
  });
}

/** For tests: forget the worker (the next request starts a new one). */
export function resetLayoutWorker() {
  if (worker) worker.terminate();
  worker = null;
  failed = false;
  held = [];
  waiting.clear();
}

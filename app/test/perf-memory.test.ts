// Performance and memory at full-chip scale: the layout undo history's step cap and shape budget
// (model/layout-history.ts), and the digital flow and Tcl console jobs (model/digital-worker.ts,
// model/tcl-worker.ts): the main-thread fallback without a Worker, results and folder files
// across a (stand-in) worker, and cancellation.
//   node --test test/perf-memory.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import type { LayoutCell } from "../../core/layout.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import { memoryFs } from "../../core/tcl-magic.ts";
import { SHUTTLE_TEMPLATES } from "../../core/digital-flow.ts";
import {
  historyShapes,
  layoutHistoryCost,
  pushLayoutHistory,
  redoLayoutHistory,
  trimLayoutHistory,
  undoLayoutHistory,
  type LayoutHistory,
} from "../src/model/layout-history.ts";
import { createJobRunner, isCancelled, serveJobs, type JobWorkerLike } from "../src/model/job-worker.ts";
import { resetDigitalWorker, runDigitalFlowJob } from "../src/model/digital-worker.ts";
import { folderSnapshot, mergeTclFolder, resetTclWorker, runTclJob } from "../src/model/tcl-worker.ts";
import { computeDigitalFlow } from "../src/model/digital-flow-job.ts";
import { computeTclRun } from "../src/model/tcl-run-job.ts";

// ---------- layout undo history ----------

let n = 0;
/** A layout with `shapes` shapes (the history only counts them). */
function cell(shapes: number, library?: Record<string, LayoutCell>): LayoutCell {
  return { name: `c${++n}`, shapes: Array.from({ length: shapes }, () => ({})), labels: [], pins: [], devices: [], ...(library ? { library } : {}) } as unknown as LayoutCell;
}
const empty = (): LayoutHistory => ({ past: {}, future: {} });
const limits = (maxShapes: number, maxSteps = 50) => ({ maxSteps, maxShapes });

test("history: every cell keeps at most maxSteps undo steps, newest kept", () => {
  let h = empty();
  const snaps = Array.from({ length: 60 }, () => cell(1));
  for (const s of snaps) h = pushLayoutHistory(h, "a", s);
  assert.equal(h.past.a.length, 50);
  assert.equal(h.past.a[0], snaps[10], "the oldest ten went");
  assert.equal(h.past.a[49], snaps[59]);
  // An edit clears the redo steps.
  const u = undoLayoutHistory(h, "a", cell(1))!;
  assert.equal(u.history.future.a.length, 1);
  assert.equal(pushLayoutHistory(u.history, "a", u.layout).future.a.length, 0);
});

test("history: undo and redo move snapshots between the stacks", () => {
  const [s1, s2, cur] = [cell(1), cell(1), cell(1)];
  const h = pushLayoutHistory(pushLayoutHistory(empty(), "a", s1), "a", s2);
  const u = undoLayoutHistory(h, "a", cur)!;
  assert.equal(u.layout, s2);
  assert.deepEqual(u.history.past.a, [s1]);
  assert.deepEqual(u.history.future.a, [cur]);
  const r = redoLayoutHistory(u.history, "a", s2)!;
  assert.equal(r.layout, cur);
  assert.deepEqual(r.history.past.a, [s1, s2]);
  assert.deepEqual(r.history.future.a, []);
  assert.equal(undoLayoutHistory(empty(), "a", cur), null);
  assert.equal(redoLayoutHistory(empty(), "a", cur), null);
});

test("history: the shape budget trims other cells' redo, then their oldest undo, then the open cell's", () => {
  const aPast = [cell(100), cell(100)];
  const aFuture = [cell(100), cell(100)];
  const bPast = [cell(100), cell(100), cell(100)];
  const bFuture = [cell(100), cell(100)];
  const h: LayoutHistory = { past: { a: aPast, b: bPast }, future: { a: aFuture, b: bFuture } };
  assert.equal(historyShapes(h), 900);
  assert.equal(trimLayoutHistory(h, "b", limits(900)).past.a, aPast, "within budget: untouched");

  // 200 over: cell a's two redo steps go first, furthest first.
  let t = trimLayoutHistory(h, "b", limits(700));
  assert.deepEqual(t.future.a, []);
  assert.deepEqual(t.past.a, aPast);
  assert.deepEqual(t.past.b, bPast);
  assert.deepEqual(t.future.b, bFuture);

  // 300 over: then cell a's oldest undo step.
  t = trimLayoutHistory(h, "b", limits(600));
  assert.deepEqual(t.past.a, [aPast[1]]);
  assert.deepEqual(t.future.b, bFuture);

  // 500 over: every step of cell a, then the open cell's furthest redo step.
  t = trimLayoutHistory(h, "b", limits(400));
  assert.deepEqual(t.past.a, []);
  assert.deepEqual(t.future.b, [bFuture[0]]);
  assert.deepEqual(t.past.b, bPast);

  // 700 over: the open cell keeps its newest undo step and nearest redo step.
  t = trimLayoutHistory(h, "b", limits(150));
  assert.deepEqual(t.past.b, [bPast[2]]);
  assert.deepEqual(t.future.b, [bFuture[0]]);
  assert.equal(historyShapes(t), 200, "over the budget, but Undo and Redo still work");
});

test("history: one snapshot larger than the whole budget still leaves one undo step", () => {
  const giant = cell(5_000);
  let h = pushLayoutHistory(empty(), "chip", giant, limits(1_000));
  assert.deepEqual(h.past.chip, [giant]);
  const next = cell(5_000);
  h = pushLayoutHistory(h, "chip", next, limits(1_000));
  assert.deepEqual(h.past.chip, [next], "only the newest step stays");
  const u = undoLayoutHistory(h, "chip", cell(5_000), limits(1_000))!;
  assert.equal(u.layout, next);
  assert.equal(u.history.future.chip.length, 1, "Redo works right after Undo");
});

test("history: a library cell shared by snapshots counts once", () => {
  const sub = cell(1_000);
  const a = cell(10, { sub }), b = cell(10, { sub });
  assert.equal(layoutHistoryCost(a), 1_010);
  assert.equal(historyShapes({ past: { x: [a, b] }, future: {} }), 1_020);
  // A cell with nothing in it still counts as one step's worth.
  assert.equal(layoutHistoryCost(cell(0)), 1);
});

test("history: trimming by the budget handles many cells and keeps the open one usable", () => {
  let h = empty();
  for (let c = 0; c < 20; c++) for (let i = 0; i < 10; i++) h = pushLayoutHistory(h, `c${c}`, cell(1_000), limits(Infinity));
  assert.equal(historyShapes(h), 200_000);
  const t = pushLayoutHistory(h, "c19", cell(1_000), limits(50_000));
  assert.ok(historyShapes(t) <= 50_000);
  assert.equal(t.past.c19.length, 11, "the open cell's steps are trimmed last");
});

// ---------- jobs in a worker ----------

/** A stand-in worker: the job runs in `serveJobs` as in the real worker, messages cloned both ways. */
function standIn<Q, R>(handler: (req: Q) => R, opts: { hang?: boolean; unsent?: boolean; crash?: boolean } = {}) {
  const stats = { spawned: 0, terminated: 0, sent: 0 };
  const spawn = (): JobWorkerLike => {
    stats.spawned++;
    let dead = false;
    const w: JobWorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage(m) {
        stats.sent++;
        const msg = structuredClone(m);
        setTimeout(() => {
          if (dead) return;
          if (opts.crash) return w.onerror?.({} as ErrorEvent);
          if (opts.hang) return;
          if (opts.unsent) return w.onmessage?.({ data: { id: (msg as { id: number }).id, unsent: true } } as MessageEvent);
          scope.onmessage && (scope.onmessage as (e: { data: unknown }) => void)({ data: msg });
        }, 0);
      },
      terminate() {
        dead = true;
        stats.terminated++;
      },
    };
    const scope = {
      onmessage: null as unknown,
      postMessage(r: unknown) {
        const back = structuredClone(r);
        setTimeout(() => !dead && w.onmessage?.({ data: back } as MessageEvent), 0);
      },
    };
    serveJobs(scope, handler);
    return w;
  };
  return { spawn, stats };
}

test("jobs: without a Worker the job runs on the main thread", async () => {
  const runner = createJobRunner({ spawn: () => null, local: (x: number) => x * 2 });
  const job = runner.run(21);
  assert.equal(job.where, "main");
  assert.equal(runner.busy(), true);
  assert.equal(await job.promise, 42);
  assert.equal(runner.busy(), false);
  const bad = createJobRunner({ spawn: () => null, local: (): number => { throw new Error("no module"); } });
  await assert.rejects(bad.run(0).promise, /no module/);
});

test("jobs: cancel terminates the worker; the next job starts a fresh one", async () => {
  const w = standIn((x: number) => x, { hang: true });
  const runner = createJobRunner({ spawn: w.spawn, local: (x: number) => x });
  const first = runner.run(1);
  await new Promise((r) => setTimeout(r, 5));
  first.cancel();
  await assert.rejects(first.promise, (e: unknown) => isCancelled(e));
  assert.equal(w.stats.terminated, 1);
  assert.equal(runner.busy(), false);
  // A new job cancels the one running.
  const second = runner.run(2);
  const third = runner.run(3);
  await assert.rejects(second.promise, (e: unknown) => isCancelled(e));
  assert.equal(w.stats.spawned, 3);
  third.cancel();
  await assert.rejects(third.promise, (e: unknown) => isCancelled(e));
  // Cancelling a settled job does nothing.
  const ok = createJobRunner({ spawn: standIn((x: number) => x + 1).spawn, local: (x: number) => x });
  const done = ok.run(1);
  assert.equal(await done.promise, 2);
  done.cancel();
});

test("jobs: an answer that does not clone, or a worker that dies, falls back to the main thread", async () => {
  const unsent = createJobRunner({ spawn: standIn((x: number) => x, { unsent: true }).spawn, local: (x: number) => x * 10 });
  const a = unsent.run(4);
  assert.equal(await a.promise, 40);
  assert.equal(a.where, "main");
  const crash = standIn((x: number) => x, { crash: true });
  const dies = createJobRunner({ spawn: crash.spawn, local: (x: number) => x * 3 });
  assert.equal(await dies.run(5).promise, 15);
  const after = dies.run(6);
  assert.equal(after.where, "main", "a worker that died is not started again");
  assert.equal(await after.promise, 18);
  assert.equal(crash.stats.spawned, 1);
});

const sky = loadPdk("sky130");

/** A GDSII stream with its BGNLIB and BGNSTR dates blanked: two runs a second apart differ only there. */
function withoutDates(gds: Uint8Array): Uint8Array {
  const out = gds.slice();
  for (let at = 0; at + 4 <= out.length; ) {
    const len = (out[at] << 8) | out[at + 1];
    if (len < 4) break;
    if (out[at + 2] === 0x01 || out[at + 2] === 0x05) out.fill(0, at + 4, at + len);
    at += len;
  }
  return out;
}
const tt = SHUTTLE_TEMPLATES.find((t) => t.id === "tinytapeout")!;

test("digital flow: runs without a Worker, and its result crosses a worker intact", async () => {
  resetDigitalWorker(() => null);
  const req = { source: tt.exampleVerilog, pdk: sky, templateId: tt.id, clockHz: 50e6 };
  const job = runDigitalFlowJob(req);
  assert.equal(job.where, "main");
  const local = await job.promise;
  assert.equal(local.result.module, "tt_um_accumulator");
  assert.equal(local.precheck.template.id, tt.id);
  assert.deepEqual(local.result.connectivity, { clean: true, opens: [], shorts: [] });

  const w = standIn(computeDigitalFlow);
  resetDigitalWorker(w.spawn);
  const remote = runDigitalFlowJob(req);
  assert.equal(remote.where, "worker");
  const out = await remote.promise;
  assert.ok(out.result.gds instanceof Uint8Array);
  assert.deepEqual(withoutDates(out.result.gds), withoutDates(local.result.gds), "the same GDSII either way");
  assert.equal(out.precheck.pass, local.precheck.pass);

  // A Verilog error comes back as the job's error.
  await assert.rejects(runDigitalFlowJob({ ...req, source: "module broken(" }).promise, (e: unknown) => e instanceof Error && !isCancelled(e) && e.message.length > 0);

  // Cancelling stops the worker and leaves the caller to keep its last result.
  const hang = standIn(computeDigitalFlow, { hang: true });
  resetDigitalWorker(hang.spawn);
  const stuck = runDigitalFlowJob(req);
  stuck.cancel();
  await assert.rejects(stuck.promise, (e: unknown) => isCancelled(e));
  assert.equal(hang.stats.terminated, 1);
  resetDigitalWorker();
});

test("tcl: a run reads the console's folder and its written files merge back, with or without a worker", async () => {
  for (const spawn of [() => null, standIn(computeTclRun).spawn]) {
    resetTclWorker(spawn);
    const fs = memoryFs({ "draw.tcl": "box 0 0 1um 1um\npaint met1\n", "keep.txt": "unchanged" });
    const req = { src: "source draw.tcl\nfile mkdir out\ngds write out/a.gds\nsave a.mag\nputs done", pdk: sky, cellName: "top", ...folderSnapshot(fs), maxSteps: 2_000_000 };
    const job = runTclJob(req);
    const answer = await job.promise;
    assert.equal(answer.run.ok, true, answer.run.error?.message);
    assert.equal(answer.run.cell.shapes.length, 1);
    assert.ok(answer.run.output.some((o) => o.text === "done"));
    assert.deepEqual(answer.changed.map(([p]) => p).sort(), ["a.mag", "out/a.gds"]);
    assert.deepEqual(answer.removed, []);
    assert.ok(answer.madeDirs.includes("out"));
    assert.equal(fs.files.has("a.mag"), false, "the run works on a copy");
    mergeTclFolder(fs, answer);
    assert.ok(fs.files.get("out/a.gds") instanceof Uint8Array);
    assert.match(fs.files.get("a.mag") as string, /^magic\ntech sky130/);
    assert.equal(fs.files.get("keep.txt"), "unchanged");
    assert.ok(fs.dirs.has("out"));
    // A later run reads what the last one wrote.
    const again = await runTclJob({ ...req, src: "puts [file exists out/a.gds]", ...folderSnapshot(fs) }).promise;
    assert.equal(again.run.output.at(-1)?.text, "1");
  }
  resetTclWorker();
});

test("tcl: the open cell's layout goes in and the edited layout comes out; errors keep their line", async () => {
  resetTclWorker(standIn(computeTclRun).spawn);
  const base = (await runTclJob({ src: "box 0 0 1um 1um\npaint met1", pdk: sky, cellName: "top", files: [], dirs: [""], maxSteps: 1_000 }).promise).run.cell;
  assert.equal(base.name, "top", "an empty cell named for the open one");
  const run = (await runTclJob({ src: "box 0 0 2um 2um\npaint met2\n\npaint met9", pdk: sky, cell: base, cellName: "top", files: [], dirs: [], maxSteps: 1_000 }).promise).run;
  assert.equal(run.changed, true);
  assert.equal(run.cell.shapes.length, 2, "the paint before the error stays");
  assert.equal(run.error?.line, 4);
  // A runaway loop stops at maxSteps instead of hanging.
  const loop = (await runTclJob({ src: "while 1 {}", pdk: sky, cellName: "top", files: [], dirs: [], maxSteps: 10_000 }).promise).run;
  assert.equal(loop.ok, false);
  resetTclWorker();
});

test("tcl: a cancelled run changes neither the folder nor anything else", async () => {
  const hang = standIn(computeTclRun, { hang: true });
  resetTclWorker(hang.spawn);
  const fs = memoryFs({ "in.def": "DESIGN x ;" });
  const job = runTclJob({ src: "file mkdir out\ngds write out/a.gds", pdk: sky, cellName: "top", ...folderSnapshot(fs), maxSteps: 1_000 });
  job.cancel();
  await assert.rejects(job.promise, (e: unknown) => isCancelled(e));
  assert.deepEqual([...fs.files.keys()], ["in.def"]);
  assert.equal(hang.stats.terminated, 1);
  // Merging removes files a run deleted.
  mergeTclFolder(fs, { changed: [["b.txt", "x"]], removed: ["in.def"], madeDirs: [] });
  assert.deepEqual([...fs.files.keys()], ["b.txt"]);
  resetTclWorker();
});

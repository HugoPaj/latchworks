// The job queue (app/src/model/jobs.ts): ordering, bounded history and logs, and states that
// do not go backwards.

import assert from "node:assert/strict";
import { test } from "node:test";
import { addJobs, clearFinished, clipLog, isActive, jobSeconds, MAX_FINISHED, MAX_LOG, ordered, queueSummary, updateJob, type Job } from "../app/src/model/jobs.ts";

const job = (id: string, status: Job["status"], over: Partial<Job> = {}): Job => ({ id, kind: "spec", label: id, status, queuedAt: 1000, log: "", ...over });

test("the summary counts what runs and what waits", () => {
  assert.equal(queueSummary([]), "Nothing running");
  assert.equal(queueSummary([job("a", "running"), job("b", "queued"), job("c", "queued"), job("d", "done")]), "1 running, 2 waiting");
  assert.equal(queueSummary([job("a", "queued")]), "1 waiting");
});

test("running first, then waiting in queue order, then finished newest first", () => {
  const list = [job("old", "done", { endedAt: 5 }), job("q2", "queued", { queuedAt: 3 }), job("r", "running"), job("q1", "queued", { queuedAt: 2 }), job("new", "failed", { endedAt: 9 })];
  assert.deepEqual(ordered(list).map((j) => j.id), ["r", "q1", "q2", "new", "old"]);
});

test("a finished job stays finished; starting and ending stamp the times", () => {
  let list = [job("a", "queued")];
  list = updateJob(list, "a", { status: "running" });
  assert.ok(list[0].startedAt);
  list = updateJob(list, "a", { status: "cancelled" });
  assert.ok(list[0].endedAt);
  list = updateJob(list, "a", { status: "running" });
  assert.equal(list[0].status, "cancelled", "a late message does not bring it back");
  assert.equal(updateJob(list, "nope", { status: "done" }), list);
  assert.equal(jobSeconds({ ...list[0], startedAt: 1000, endedAt: 3500 }), 2.5);
  assert.equal(jobSeconds(job("x", "queued")), null);
});

test("finished jobs and logs are bounded; active jobs are never dropped", () => {
  const many = Array.from({ length: MAX_FINISHED + 50 }, (_, i) => job(`d${i}`, "done"));
  const list = addJobs([job("run", "running"), ...many.slice(0, 10)], [...many.slice(10), job("wait", "queued")]);
  assert.equal(list.filter((j) => !isActive(j)).length, MAX_FINISHED);
  assert.ok(list.some((j) => j.id === "run") && list.some((j) => j.id === "wait"));
  assert.equal(list.find((j) => j.id === "d0"), undefined, "the oldest finished go first");
  const long = "x".repeat(MAX_LOG + 10) + "ERROR at the end";
  const clipped = clipLog(long);
  assert.ok(clipped.endsWith("ERROR at the end"), "the end of the log, where the errors are, is kept");
  assert.match(clipped, /^\[… \d+ earlier characters left out\]/);
  assert.deepEqual(clearFinished(list).map((j) => j.id), ["run", "wait"]);
});

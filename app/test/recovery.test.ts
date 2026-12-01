// Crash recovery decisions (src/model/recovery.ts): run with `node --test test/recovery.test.ts` in app/.
// The journal in a real window is proven by test/resilience.e2e.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { fromFiles, toFiles } from "../src/model/files.ts";
import { defaultSim, type Project } from "../../core/model/types.ts";
import {
  describeWhen,
  journalAction,
  makeSnapshot,
  parseSnapshot,
  recoveredFiles,
  recoveryKey,
  recoveryOffer,
  type JournalState,
  type ProjectFiles,
} from "../src/model/recovery.ts";

const saved: ProjectFiles = { "project.json": '{"name":"amp"}', "cells/a.cell.json": "A1" };
const edited: ProjectFiles = { ...saved, "cells/a.cell.json": "A2" };
const state = (over: Partial<JournalState>): JournalState => ({ dir: "/p/amp", saveState: "unsaved", files: edited, journaled: null, offerPending: false, ...over });

test("unsaved changes are written once, cleared once saved, and never for a session without a folder", () => {
  assert.equal(journalAction(state({})), "write");
  assert.equal(journalAction(state({ saveState: "error" })), "write", "a failing save is exactly when the copy matters");
  assert.equal(journalAction(state({ journaled: edited })), "none", "the same changes are not written twice");
  assert.equal(journalAction(state({ journaled: saved })), "write", "newer changes replace the copy");
  assert.equal(journalAction(state({ saveState: "saved", files: edited, journaled: edited })), "clear");
  assert.equal(journalAction(state({ saveState: "saved", journaled: null })), "none", "nothing written, nothing to clear");
  assert.equal(journalAction(state({ dir: null })), "none", "a live session joined without a folder lives in the session");
  assert.equal(journalAction(state({ files: null })), "none");
});

test("a copy from an earlier run is left alone until the user chooses", () => {
  assert.equal(journalAction(state({ offerPending: true })), "none");
  assert.equal(journalAction(state({ offerPending: true, saveState: "saved", journaled: edited })), "none");
});

test("snapshots round-trip and damaged ones are ignored", () => {
  const snap = makeSnapshot("/p/amp", { name: "amp", pdk: "sky130" }, edited, saved, 1000);
  assert.deepEqual(parseSnapshot(JSON.stringify(snap)), snap);
  assert.equal(parseSnapshot("{"), null);
  assert.equal(parseSnapshot(JSON.stringify({ ...snap, format: "other" })), null);
  assert.equal(parseSnapshot(JSON.stringify({ ...snap, files: {} })), null);
});

test("an offer is made only when the folder does not already hold the changes", () => {
  const snap = makeSnapshot("/p/amp", { name: "amp", pdk: "sky130" }, edited, saved, 1000);
  assert.deepEqual(recoveryOffer(snap, edited), { kind: "none", why: "saved" });
  const plain = recoveryOffer(snap, saved);
  assert.equal(plain.kind, "offer");
  assert.equal(plain.kind === "offer" && plain.folderChanged, false);
  const moved = recoveryOffer(snap, { ...saved, "cells/b.cell.json": "B" });
  assert.equal(moved.kind === "offer" && moved.folderChanged, true, "another program changed the folder since");
  const gone = recoveryOffer(snap, null);
  assert.equal(gone.kind === "offer" && gone.folderMissing, true);
  assert.deepEqual(recoveryOffer(null, saved), { kind: "none", why: "unreadable" });
});

test("recovering gives the snapshot, or merges it onto a folder that changed since", () => {
  const snap = makeSnapshot("/p/amp", { name: "amp", pdk: "sky130" }, edited, saved, 1000);
  const fail = () => {
    throw new Error("no merge expected");
  };
  const plain = recoveryOffer(snap, saved);
  assert.ok(plain.kind === "offer");
  assert.deepEqual(recoveredFiles(plain, saved, fail), edited);
  const disk = { ...saved, "cells/b.cell.json": "B" };
  const moved = recoveryOffer(snap, disk);
  assert.ok(moved.kind === "offer");
  const calls: unknown[] = [];
  const out = recoveredFiles(moved, disk, (b, o, t) => (calls.push([b, o, t]), { ...t, ...o }));
  assert.deepEqual(calls, [[saved, edited, disk]]);
  assert.equal(out["cells/b.cell.json"], "B");
  assert.equal(out["cells/a.cell.json"], "A2");
});

test("keys are stable per folder, file-name safe, and ignore a trailing slash", () => {
  assert.match(recoveryKey("/home/me/amp"), /^[0-9a-f]{16}$/);
  assert.equal(recoveryKey("/home/me/amp"), recoveryKey("/home/me/amp/"));
  assert.notEqual(recoveryKey("/home/me/amp"), recoveryKey("/home/me/amp2"));
  assert.equal(recoveryKey("C:\\Users\\Me\\Amp"), recoveryKey("c:/users/me/amp"));
});

test("the prompt says when the copy was written", () => {
  const t = (x: number) => `T${x}`;
  const d = (x: number) => `D${x}`;
  const now = Date.UTC(2026, 5, 10, 12, 0, 0);
  assert.equal(describeWhen(now - 20_000, now, t, d), "less than a minute ago");
  assert.equal(describeWhen(now - 5 * 60_000, now, t, d), "5 minutes ago");
  assert.equal(describeWhen(now - 60_000, now, t, d), "1 minute ago");
  assert.match(describeWhen(now - 3 * 86_400_000, now, t, d), /^D\d+ at T\d+$/);
});

test("cell layouts round-trip through project files and recovery snapshots without breaking layout-less cells", () => {
  const baseProject: Project = {
    format: "latchworks.project/0",
    name: "amp",
    pdk: { id: "sky130", version: "1" },
    corner: "tt",
    cells: [{ id: "c1", name: "main", parts: [], wires: [], sim: defaultSim() }],
  };
  const plainFiles = toFiles(baseProject);
  assert.equal(plainFiles["cells/main.cell.json"].includes('"layout"'), false);
  assert.deepEqual(fromFiles(plainFiles), baseProject);

  const layout = {
    name: "main",
    lambda: 50,
    bbox: { x1: 0, y1: 0, x2: 1000, y2: 1000 },
    shapes: [{ id: "s1", layer: "MET1" as const, x1: 0, y1: 0, x2: 500, y2: 200, net: "out", role: "user" as const }],
    devices: [],
    terminals: [],
    labels: [],
    pins: [],
    notes: [],
    rules: { source: "lambda" as const, grid: 5, minWidth: {}, minSpace: {}, minArea: {}, viaSize: {}, enclosure: {} },
  };
  const withLayout: Project = {
    ...baseProject,
    cells: [{ ...baseProject.cells[0], layout }],
  };
  const editedFiles = toFiles(withLayout);
  assert.equal(editedFiles["cells/main.cell.json"].includes('"layout"'), true);
  assert.deepEqual(fromFiles(editedFiles), withLayout);

  const snap = makeSnapshot("/p/amp", { name: "amp", pdk: "sky130" }, editedFiles, plainFiles, 2000);
  const offer = recoveryOffer(snap, plainFiles);
  assert.equal(offer.kind, "offer");
  if (offer.kind === "offer") {
    const recovered = fromFiles(recoveredFiles(offer, plainFiles, () => editedFiles));
    assert.deepEqual(recovered.cells[0].layout, layout);
  }
});

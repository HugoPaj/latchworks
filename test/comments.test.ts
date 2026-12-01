// Review comments (app/src/model/comments.ts): threads, saving in project.json, and merging
// when two people comment at once in a live session (app/test/comments-live.test.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import { addComment, anchorText, deleteComment, editComment, orphaned, readComments, replyTo, setResolved, threads } from "../app/src/model/comments.ts";
import { fromFiles, toFiles } from "../app/src/model/files.ts";
import type { Project } from "../core/model/types.ts";

function sample(): Project {
  return {
    format: "latchworks.project/0",
    name: "demo",
    pdk: { id: "sky130", version: "1.0.0" },
    corner: "tt",
    cells: [{ id: "c1", name: "amp", parts: [{ id: "m1", kind: "device", device: "nfet", x: 0, y: 0, rot: 0, flip: false, name: "M1" }], wires: [], sim: { tran: true, stop: 1e-9, step: 1e-12, op: false } }],
  } as Project;
}

test("threads, replies, resolve, edit and delete", () => {
  let p = sample();
  const a = addComment(p, { kind: "part", cell: "c1", part: "m1" }, "Ana", "  Too narrow?  ", "2026-01-01T00:00:00Z");
  p = a.project;
  assert.equal(a.comment.text, "Too narrow?");
  p = replyTo(p, a.comment.id, "Bo", "Widened.").project;
  p = addComment(p, { kind: "net", cell: "c1", net: "out" }, "Ana", "Load?").project;
  const th = threads(p.comments!);
  assert.equal(th.length, 2);
  assert.equal(th[0].replies[0].text, "Widened.");
  // A reply to a reply joins the same thread.
  p = replyTo(p, th[0].replies[0].id, "Ana", "Thanks").project;
  assert.equal(threads(p.comments!)[0].replies.length, 2);
  p = setResolved(p, a.comment.id, true);
  assert.equal(p.comments!.find((c) => c.id === a.comment.id)!.resolved, true);
  p = setResolved(p, a.comment.id, false);
  assert.equal("resolved" in p.comments!.find((c) => c.id === a.comment.id)!, false);
  p = editComment(p, a.comment.id, "Too narrow at ss?");
  assert.equal(p.comments![0].text, "Too narrow at ss?");
  assert.throws(() => addComment(p, { kind: "net", cell: "c1", net: "x" }, "A", "   "), /Write something/);
  p = deleteComment(p, a.comment.id);
  assert.equal(p.comments!.length, 1, "a thread goes with its replies");
  p = deleteComment(p, p.comments![0].id);
  assert.equal("comments" in p, false, "no empty list is left behind");
});

test("anchors read in plain words; comments on deleted parts are found", () => {
  let p = sample();
  assert.equal(anchorText(p, { kind: "part", cell: "c1", part: "m1" }), "M1 in amp");
  assert.equal(anchorText(p, { kind: "net", cell: "c1", net: "out" }), "net OUT in amp");
  assert.equal(anchorText(p, { kind: "layout", cell: "c1", x: 1200, y: 3400, layer: "MET1" }), "layout of amp at (1.20, 3.40) µm on MET1");
  p = addComment(p, { kind: "part", cell: "c1", part: "m1" }, "A", "x").project;
  assert.deepEqual(orphaned(p), []);
  p = { ...p, cells: [{ ...p.cells[0], parts: [] }] };
  assert.equal(orphaned(p).length, 1);
});

test("saved in project.json only when there are comments; old projects save unchanged", () => {
  const p = sample();
  const before = toFiles(p);
  assert.equal(before["project.json"].includes("comments"), false);
  const withC = addComment(p, { kind: "layout", cell: "c1", x: 10, y: 20 }, "A", "DRC here?", "2026-01-01T00:00:00Z").project;
  const files = toFiles(withC);
  assert.match(files["project.json"], /"comments"/);
  assert.equal(files["cells/amp.cell.json"], before["cells/amp.cell.json"], "cell files are untouched");
  assert.deepEqual(fromFiles(files).comments, withC.comments);
  // Hand-edited entries that cannot be read are dropped; the project still opens.
  const index = JSON.parse(files["project.json"]);
  index.comments.push({ id: "bad" }, "nonsense");
  const read = readComments(index.comments);
  assert.equal(read.comments.length, 1);
  assert.equal(read.dropped, 2);
  assert.equal(fromFiles({ ...files, "project.json": JSON.stringify(index) }).comments!.length, 1);
});

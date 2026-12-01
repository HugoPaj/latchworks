// Review comments in a live session (src/collab/shared.ts): two people commenting, replying and
// resolving at once all keep their changes. Run with `node --test test/comments-live.test.ts` in app/.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { SharedProject, writeProject } from "../src/collab/shared.ts";
import { addComment, replyTo, setResolved } from "../src/model/comments.ts";
import type { Project } from "../../core/model/types.ts";

function sample(): Project {
  return {
    format: "latchworks.project/0",
    name: "demo",
    pdk: { id: "sky130", version: "1.0.0" },
    corner: "tt",
    cells: [{ id: "c1", name: "amp", parts: [{ id: "m1", kind: "device", device: "nfet", x: 0, y: 0, rot: 0, flip: false, name: "M1" }], wires: [], sim: { tran: true, stop: 1e-9, step: 1e-12, op: false } }],
  } as Project;
}

test("two people commenting at once in a live session both keep theirs", () => {
  const base = sample();
  const a = new Y.Doc();
  a.transact(() => writeProject(a, null, base));
  const b = new Y.Doc();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  const sa = new SharedProject(a);
  const sb = new SharedProject(b);
  const pa = addComment(sa.read(), { kind: "part", cell: "c1", part: "m1" }, "Ana", "Mine").project;
  a.transact(() => writeProject(a, sa.read(), pa));
  const pb = addComment(sb.read(), { kind: "net", cell: "c1", net: "out" }, "Bo", "Mine too").project;
  b.transact(() => writeProject(b, sb.read(), pb));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  const ta = sa.read().comments!.map((c) => c.text).sort();
  assert.deepEqual(ta, ["Mine", "Mine too"]);
  assert.deepEqual(sb.read().comments!.map((c) => c.text).sort(), ta);
  // Replying and resolving the same thread at once: both survive.
  const id = sa.read().comments!.find((c) => c.text === "Mine")!.id;
  a.transact(() => writeProject(a, sa.read(), replyTo(sa.read(), id, "Ana", "reply").project));
  b.transact(() => writeProject(b, sb.read(), setResolved(sb.read(), id, true)));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  const merged = sa.read().comments!;
  assert.ok(merged.some((c) => c.replyTo === id && c.text === "reply"));
  assert.equal(merged.find((c) => c.id === id)!.resolved, true);
  assert.deepEqual(sb.read().comments, merged);
  sa.destroy();
  sb.destroy();
});

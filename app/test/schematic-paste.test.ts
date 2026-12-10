// Pasting at the pointer: the copy centred on the grid point under it, turned and mirrored whole.
//   node --test test/schematic-paste.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import { clipCenter, pasteOffset, transformClip } from "../src/canvas/schematic-paste.ts";
import type { Clip } from "../../core/model/edit.ts";
import type { Part } from "../../core/model/types.ts";

const clip: Clip = {
  parts: [{ id: "a", kind: "res", name: "R1", x: 0, y: 0, rot: 0, flip: false } as Part, { id: "b", kind: "cap", name: "C1", x: 100, y: 0, rot: 1, flip: false } as Part],
  wires: [{ id: "w", x1: 0, y1: 30, x2: 100, y2: 30 }],
};

test("the clip's middle lands on the grid point nearest the pointer", () => {
  assert.deepEqual(clipCenter(clip), { x: 50, y: 20 });
  assert.deepEqual(pasteOffset(clip, { x: 204, y: 96 }), { dx: 150, dy: 80 });
  assert.deepEqual(clipCenter({ parts: [], wires: [] }), { x: 0, y: 0 });
});

test("R turns the whole clip a quarter turn about its middle; M mirrors it", () => {
  const r = transformClip(clip, "rotate");
  assert.deepEqual(r.parts.map((p) => [p.x, p.y, p.rot]), [[70, -30, 1], [70, 70, 2]]);
  assert.deepEqual(r.wires.map((w) => [w.x1, w.y1, w.x2, w.y2]), [[40, -30, 40, 70]]);
  const m = transformClip(clip, "flip");
  assert.deepEqual(m.parts.map((p) => [p.x, p.y, p.rot, p.flip]), [[100, 0, 0, true], [0, 0, 3, true]]);
  assert.deepEqual(m.wires.map((w) => [w.x1, w.x2]), [[100, 0]]);
  // Four turns bring back the same shape, on the grid (it is pasted by its middle, so where it sits does not matter).
  let back = clip;
  for (let i = 0; i < 4; i++) back = transformClip(back, "rotate");
  const rel = (c: Clip) => [...c.parts.map((p) => [p.x - c.parts[0].x, p.y - c.parts[0].y, p.rot]), ...c.wires.map((w) => [w.x1 - c.parts[0].x, w.y1 - c.parts[0].y, w.x2 - c.parts[0].x, w.y2 - c.parts[0].y])];
  assert.deepEqual(rel(back), rel(clip));
  assert.ok(back.parts.every((p) => p.x % 10 === 0 && p.y % 10 === 0));
});

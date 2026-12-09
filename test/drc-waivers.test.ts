// DRC waivers (core/drc-waivers.ts): a finding is waived by its rule, layer and place, survives a
// rerun that reports it again, and lapses when the geometry under it moves.
//   node --test test/drc-waivers.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { drcWaiverKey, isWaived, readDrcWaivers, splitWaived, staleWaivers, unwaive, waiveFindings, type WaivableFinding } from "../core/drc-waivers.ts";

const spacing: WaivableFinding = { rule: "MET1.spacing", layer: "MET1", bbox: { x1: 0, y1: 0, x2: 140.4, y2: 300 }, message: "Metal 1 closer than 140 nm" };
const width: WaivableFinding = { rule: "MET2.width", layer: "MET2", bbox: { x1: 1000, y1: 0, x2: 1100, y2: 50 }, message: "Metal 2 narrower than 140 nm" };
const nowhere: WaivableFinding = { rule: "density", message: "Metal 1 density below 35 %" };

test("a finding's key is its rule, layer and rounded box; one without a place has none", () => {
  assert.equal(drcWaiverKey(spacing), "MET1.spacing|MET1|0,0,140,300");
  assert.equal(drcWaiverKey(nowhere), null);
});

test("waiving keeps each finding once, with its reason, and a rerun's copy of the finding stays waived", () => {
  const w = waiveFindings(undefined, [spacing, spacing, nowhere], "  matched pair, reviewed  ", "2026-01-01T00:00:00Z");
  assert.equal(w.length, 1, "the duplicate and the unplaced finding are skipped");
  assert.deepEqual(w[0], { key: "MET1.spacing|MET1|0,0,140,300", rule: "MET1.spacing", layer: "MET1", message: spacing.message, reason: "matched pair, reviewed", at: "2026-01-01T00:00:00Z" });
  const again = waiveFindings(w, [spacing]);
  assert.deepEqual(again, w, "nothing new to waive");
  const rerun = { ...spacing, bbox: { ...spacing.bbox! } };
  assert.equal(isWaived(rerun, w), true);
  assert.equal(isWaived(width, w), false);
  const { active, waived } = splitWaived([rerun, width, nowhere], w);
  assert.deepEqual(active, [width, nowhere]);
  assert.deepEqual(waived, [rerun]);
});

test("a waiver lapses when its finding moves, and can be listed and removed", () => {
  const w = waiveFindings([], [spacing, width]);
  const moved = { ...spacing, bbox: { x1: 50, y1: 0, x2: 190, y2: 300 } };
  assert.equal(isWaived(moved, w), false, "moved geometry is a new finding");
  assert.deepEqual(staleWaivers(w, [moved, width]).map((x) => x.rule), ["MET1.spacing"]);
  assert.deepEqual(unwaive(w, [w[0].key]).map((x) => x.rule), ["MET2.width"]);
});

test("waivers read back from a cell file drop anything malformed", () => {
  assert.equal(readDrcWaivers(undefined), undefined);
  assert.equal(readDrcWaivers([]), undefined);
  const raw = [{ key: "k", rule: "r", message: "m" }, { key: 3, rule: "r", message: "m" }, null, "x"];
  assert.deepEqual(readDrcWaivers(raw), [{ key: "k", rule: "r", message: "m" }]);
});

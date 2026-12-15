// tools/cf-precheck.ts without the precheck: reading its result file and its printed failures
// (including what a run cut short or a different version leaves), and refusing a package it has
// no target for before installing anything. The real runs are test/cf-precheck-engine.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cfPrecheckMissing, failMessages, parseCfResults, setupCfPrecheck } from "../tools/cf-precheck.ts";

test("the result file: each check's status, an unknown status a failure, a missing or empty one no result", () => {
  const r = parseCfResults(JSON.stringify({ precheck: { passed: false, checks: { xor: { status: "pass" }, lvs: { status: "fail" }, magic_drc: { status: "skip", reason: "optional" }, oeb: { status: "error" }, odd: {} } } }));
  assert.equal(r.passed, false);
  assert.deepEqual(r.items, [
    { id: "xor", status: "pass", message: "" },
    { id: "lvs", status: "fail", message: "" },
    { id: "magic_drc", status: "skip", message: "optional" },
    { id: "oeb", status: "fail", message: "" },
    { id: "odd", status: "fail", message: "" },
  ]);
  for (const text of ["{}", '{"precheck": {}}', '{"precheck": null}', "[]", "null"]) assert.deepEqual(parseCfResults(text), { passed: false, items: [] }, text);
  assert.equal(parseCfResults(JSON.stringify({ precheck: { passed: "yes", checks: {} } })).passed, false, "only true passes");
  assert.throws(() => parseCfResults('{"precheck": {"checks": {"xor"'), SyntaxError, "a file cut short throws; the runner reports the run as stopped");
});

test("the printed failures: the lines under each FAIL, colours and other checks' lines left out", () => {
  const log = [
    "  [ 9/15] Klayout ZeroArea .................................. PASS  (1.5s)",
    "  [10/15] Spike Check ....................................... \x1b[31mFAIL\x1b[0m  (1.4s)",
    "         Spike check failed (stat=1), see",
    "         /tmp/out/logs/spike_check.log",
    "  [11/15] Illegal Cellname .................................. PASS  (0.0s)",
    "  [14/15] OEB ............................................... FAIL  (0.0s)",
    "         OEB FAILED (stat=6), see /tmp/out/logs/OEB_check.log",
    "",
    "                Precheck Summary",
    "│ Spike Check           │   FAIL   │       1.4s │",
  ].join("\n");
  const m = failMessages(log);
  assert.deepEqual([...m.keys()], ["Spike Check", "OEB"]);
  assert.equal(m.get("Spike Check"), "Spike check failed (stat=1), see /tmp/out/logs/spike_check.log");
  assert.equal(m.get("OEB"), "OEB FAILED (stat=6), see /tmp/out/logs/OEB_check.log");
  assert.equal(failMessages("").size, 0);
  assert.equal(failMessages("[1/1] Odd ... FAIL").get("Odd"), "", "a failure with nothing under it");
});

test("a package with no ChipFoundry target is refused before anything is installed", () => {
  const home = join(mkdtempSync(join(tmpdir(), "lw-cfpre-unit-")), "home");
  try {
    assert.throws(() => setupCfPrecheck(home, ["gf180mcu"]), /no target for gf180mcu\. Use --pdk sky130/);
    assert.equal(existsSync(home), false, "nothing written");
    assert.match(cfPrecheckMissing("gf180mcu", home)[0], /no ChipFoundry precheck target for the gf180mcu package \(known: sky130\)/);
    assert.ok(cfPrecheckMissing("sky130", home).some((m) => m.startsWith("cf-precheck in ")), "not installed there");
  } finally {
    rmSync(join(home, ".."), { recursive: true, force: true });
  }
});

// openEMS on the XML Latchworks writes (core/em-openems.ts), run for real:
// the add-on's smoke deck, a 50 Ω microstrip thru between two lumped ports, one FDTD run per
// excited port, read back to S with the app's code (openEmsSParameters): matched (|S11| small),
// through (|S21| ≈ 1), passive and reciprocal. A layout's deck uses the same writer and reader
// (test/em-job.test.ts checks its XML and the read-back on synthetic probes).
// Skipped without openEMS (LATCHWORKS_OPENEMS, the openEMS add-on, PATH) unless
// LATCHWORKS_OPENEMS_REQUIRED=1 (.github/workflows/addons.yml runs it from the packed add-on).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { emToolLaunch } from "../core/physical-tools.ts";
import { launchCommand } from "../core/signoff-tools.ts";
import { checkSmoke, writeSmoke } from "../tools/addons/openems-smoke.ts";

const required = process.env.LATCHWORKS_OPENEMS_REQUIRED === "1";
const launch = emToolLaunch("openems");
if (!launch && required) throw new Error("LATCHWORKS_OPENEMS_REQUIRED=1 but no openEMS was found: install the openEMS add-on (node tools/cli.ts addons install openems), set LATCHWORKS_OPENEMS, or put openEMS on PATH.");
const skip = launch ? false : "openEMS is not installed (the openEMS add-on, LATCHWORKS_OPENEMS or PATH)";

test("openEMS runs the smoke deck Latchworks writes: a 50 Ω thru is matched, passes the signal, and is passive and reciprocal", { skip, timeout: 900_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-openems-smoke-"));
  try {
    for (const deck of writeSmoke(dir)) {
      const cmd = launchCommand(launch!, [deck, "--disable-dumps"]);
      const r = spawnSync(cmd.program, cmd.args, { cwd: dir, env: cmd.env, encoding: "utf8", timeout: 600_000 });
      assert.equal(r.status, 0, `${deck}: ${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /end-criteria of -\d+dB reached/, "the energy decayed before the run stopped");
    }
    const s = checkSmoke(dir);
    assert.deepEqual(s.problems, []);
    assert.ok(s.s11 < 0.1, `|S11| up to ${s.s11}`);
    assert.ok(s.s21 > 0.95, `|S21| down to ${s.s21}`);
    assert.ok(s.maxSigma < 1.01, `largest singular value ${s.maxSigma}`);
    assert.ok(s.s12 < 0.01, `|S21 − S12| up to ${s.s12}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

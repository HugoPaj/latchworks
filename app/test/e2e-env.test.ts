// The browser tests' setup: where Chromium keeps its shared memory, and temporary folders
// that do not outlive the test.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { chromiumShm, chromiumTemp, freeMb, pickShm } from "./e2e-env.ts";

test("Chromium gets a temporary folder short enough for its singleton socket", () => {
  const fallback = tmpdir();
  assert.equal(chromiumTemp("/tmp", fallback), "/tmp");
  // The folder an agent session was given when Chromium aborted with "Socket path too long".
  const deep = "/home/someone/.t3/userdata/antigravity-tmp/ac0a3dfd6ddd/run-xzB9P4";
  assert.equal(chromiumTemp(deep, fallback), fallback);
  assert.equal(chromiumTemp(deep, join(fallback, "no-such-folder-latchworks")), deep, "kept when there is nothing shorter");
});

test("Chromium's shared memory goes where there is room, or the test says what to do", () => {
  assert.equal(pickShm(400, 2000, 8000), "tmp", "the temporary folder when it has room");
  assert.equal(pickShm(400, null, null), "tmp", "the temporary folder when its space cannot be read");
  assert.equal(pickShm(400, 200, 8000), "dev-shm", "/dev/shm when the temporary folder is nearly full");
  assert.throws(() => pickShm(400, 200, 64, "/tmp"), /needs about 400 MB free .* \/tmp has 200 MB free and \/dev\/shm 64 MB\. Free some space in \/tmp .*set TMPDIR/);
  assert.throws(() => pickShm(400, 200, null), /run the test again/);
  assert.equal(chromiumShm(1), "tmp", "this computer's temporary folder has a megabyte");
  assert.ok((freeMb(tmpdir()) ?? 0) > 0);
});

test("a test's temporary folders are removed when it ends, even when it fails", () => {
  // A file URL: on Windows a bare absolute path ("D:\\...") is not a valid import.
  const script = `import { tempDir, shotsDir } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "e2e-env.ts")).href)};
    console.log(tempDir("latchworks-e2e-envtest-")); console.log(shotsDir(""));
    throw new Error("the test failed");`;
  for (const keep of ["0", "1"]) {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, LATCHWORKS_KEEP_E2E: keep } });
    assert.notEqual(r.status, 0);
    const dirs = r.stdout.trim().split(/\r?\n/);
    assert.equal(dirs.length, 2, r.stderr);
    for (const d of dirs) assert.equal(existsSync(d), keep === "1", `${d} ${keep === "1" ? "kept on request" : "removed"}`);
    if (keep === "1") for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }
});

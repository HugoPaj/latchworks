// Regression tests for dev-backend path/atomic-write hardening and external simulator cancellation.
//   node --test test/dev-backend-security.test.ts

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { runOnEngine } from "../core/simulators.ts";
import { assertSafeDir, assertSafeRelPath, handlers, isBlockedNormalizedPath } from "../tools/dev-backend.ts";

test("assertSafeDir and isBlockedNormalizedPath mirror versions.rs protected directory rules", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "lw-safe-dir-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  // Normal temp project dir is allowed.
  assert.equal(assertSafeDir(tmp), tmp);

  // OS system dirs and sensitive dotfiles are refused.
  // (On Windows "/etc" is a folder of the current drive, not a system one: its own are tried there.)
  const windows = process.platform === "win32";
  const system = windows ? ["C:\\Windows", "C:\\Windows\\System32", "C:\\Program Files\\App"] : ["/etc", "/etc/passwd", "/usr/local", "/root"];
  for (const bad of [...system, join(homedir(), ".ssh"), join(tmp, ".git"), `${tmp}/../escape`]) {
    assert.throws(() => assertSafeDir(bad), `expected assertSafeDir to reject ${bad}`);
  }
  assert.equal(isBlockedNormalizedPath("C:\\Windows\\System32"), true);
  assert.equal(isBlockedNormalizedPath("C:\\Program Files\\App"), true);
  assert.equal(isBlockedNormalizedPath("/etc/passwd"), true);

  // A symlink pointing into a protected directory must also be refused.
  const protectedDir = windows ? "C:\\Windows" : "/etc";
  const link = join(tmp, "etc-link");
  symlinkSync(protectedDir, link, "junction");
  assert.throws(() => assertSafeDir(link), "symlink to a system folder must be refused");
  assert.throws(() => assertSafeDir(join(link, "sub")), "descendant through the symlink must be refused");
});

test("assertSafeRelPath blocks .git segments, traversal, absolute paths, and leading dashes", () => {
  assert.equal(assertSafeRelPath("project.json"), "project.json");
  assert.equal(assertSafeRelPath("cells/inv.cell.json"), "cells/inv.cell.json");
  assert.equal(assertSafeRelPath("results/spec.json"), "results/spec.json");

  for (const bad of [".git/config", ".git/hooks/pre-commit", "sub/.GIT/HEAD", "../outside.json", "/etc/hosts", "-rf", ".ssh/authorized_keys", ".env"]) {
    assert.throws(() => assertSafeRelPath(bad), `expected assertSafeRelPath to reject ${bad}`);
  }
});

test("dev-backend writeProject writes atomically without stray temp files and refuses symlinks", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "lw-atomic-write-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  handlers.writeProject({
    dir: tmp,
    files: {
      "project.json": '{"name":"atomic"}\n',
      "cells/top.cell.json": '{"id":"c1"}\n',
    },
  });
  assert.equal(readFileSync(join(tmp, "project.json"), "utf8"), '{"name":"atomic"}\n');
  assert.equal(readFileSync(join(tmp, "cells/top.cell.json"), "utf8"), '{"id":"c1"}\n');
  assert.ok(!readdirSync(tmp).some((f) => f.includes(".tmp.")), "no temp files left behind");

  // Symlink target inside project directory must be refused.
  const outside = join(tmpdir(), `lw-symlink-target-${process.pid}.txt`);
  writeFileSync(outside, "untouched");
  t.after(() => rmSync(outside, { force: true }));
  symlinkSync(outside, join(tmp, "cells", "link.json"));
  assert.throws(
    () => handlers.writeProject({ dir: tmp, files: { "cells/link.json": "overwritten" } }),
    /symbolic link/i,
  );
  assert.equal(readFileSync(outside, "utf8"), "untouched");
});

test("external simulator adapter (runOnEngine) supports AbortSignal cancellation cleanly", async (t) => {
  if (process.platform === "win32") return;
  const tmp = mkdtempSync(join(tmpdir(), "lw-cancel-sim-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  // Create a mock VACASK script that responds to --version quickly, then sleeps when simulating.
  const mockBin = join(tmp, "mock-vacask");
  writeFileSync(
    mockBin,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "mock-vacask 0.1"
  exit 0
fi
sleep 10
`,
  );
  chmodSync(mockBin, 0o755);

  const prev = process.env.LATCHWORKS_VACASK;
  process.env.LATCHWORKS_VACASK = mockBin;
  t.after(() => {
    if (prev === undefined) delete process.env.LATCHWORKS_VACASK;
    else process.env.LATCHWORKS_VACASK = prev;
  });

  const pdk = loadPdk("sky130");
  const netlist = "* test\nV1 a 0 1\nR1 a 0 1k\n.op\n.end\n";

  // 1. Pre-aborted signal returns cancelled immediately without sleeping.
  const pre = new AbortController();
  pre.abort();
  const r1 = await runOnEngine("vacask", netlist, pdk, { signal: pre.signal });
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.equal(r1.cancelled, true);

  // 2. Mid-run abort kills the sleeping child well before 10s.
  const mid = new AbortController();
  const t0 = performance.now();
  setTimeout(() => mid.abort(), 120);
  const r2 = await runOnEngine("vacask", netlist, pdk, { signal: mid.signal });
  const elapsed = performance.now() - t0;
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.cancelled, true);
  assert.ok(elapsed < 3000, `expected quick cancellation, took ${elapsed.toFixed(0)} ms`);
});

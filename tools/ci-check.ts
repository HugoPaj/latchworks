// Proves a built (or installed) Latchworks works on this machine:
//   1. `--selftest`: the bundled ngspice simulates a NAND2 with every bundled PDK;
//   2. the real window starts, builds and simulates circuits through the UI code,
//      saves and re-opens a project.
//
//   node tools/ci-check.ts <path to the latchworks program> [output folder]

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const exe = resolve(process.argv[2] ?? "");
const out = resolve(process.argv[3] ?? "results");
if (!existsSync(exe)) {
  console.error(`No program at ${exe}`);
  process.exit(2);
}
mkdirSync(out, { recursive: true });
// The app must work from what it ships with: point the build cache somewhere empty.
const base = { ...process.env, LATCHWORKS_CACHE: join(out, "no-cache") };
let failed = false;

function check(name: string, args: string[], env: NodeJS.ProcessEnv, report: string) {
  const started = Date.now();
  const res = spawnSync(exe, args, { env, encoding: "utf8", timeout: 180_000 });
  const text = existsSync(report) ? readFileSync(report, "utf8") : "";
  let ok = false;
  try {
    ok = JSON.parse(text).ok === true;
  } catch {}
  console.log(`--- ${name}: ${ok ? "PASS" : "FAIL"} (exit ${res.status ?? res.signal}, ${((Date.now() - started) / 1000).toFixed(1)} s)`);
  console.log(text || "(no report written)");
  if (!ok) {
    if (res.error) console.log(String(res.error));
    console.log((res.stdout ?? "") + (res.stderr ?? ""));
    failed = true;
  }
}

const selftest = join(out, `selftest-${process.platform}.json`);
check("engine self-test", ["--selftest", selftest], base, selftest);
const smoke = join(out, `window-${process.platform}.json`);
check("window self-check", [], { ...base, LATCHWORKS_UI_SMOKE: smoke }, smoke);
process.exit(failed ? 1 : 0);

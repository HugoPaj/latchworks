// LibreLane's macro through the foundry decks: the run in test/fixtures/librelane/counter (LibreLane
// 3.1.0.dev8, SKY130 sky130_fd_sc_hd) imported with `import-macro --librelane --save` and signed off
// as a saved macro (`signoff --macro`): Magic DRC clean, and Magic + Netgen LVS of its GDS against the
// CDL written from its powered netlist and the package's standard-cell netlist clean; the same run
// with two flops' D inputs swapped in the netlist fails LVS. With LibreLane on this computer
// (LATCHWORKS_LIBRELANE, else `librelane` on PATH, with PDK_ROOT holding sky130A; IIC-OSIC-TOOLS has
// both) a project's RTL also goes the whole way: `export --format librelane`, LibreLane's flow on it,
// the run imported and signed off clean, its pins on Harden's sides. Skipped without the programs or
// SKY130's standard cells (`npm run setup`); LATCHWORKS_SIGNOFF_REQUIRED=1 and
// LATCHWORKS_LIBRELANE_REQUIRED=1 fail instead.

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { toolLaunch, which } from "../core/physical-tools.ts";
import { loadPdk, readTechFile } from "../core/pdk-node.ts";
import { parseLef } from "../core/macro-char.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";
import { newProject } from "../tools/mcp-core.ts";

const FIX = fileURLToPath(new URL("./fixtures/librelane/counter/", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "latchworks-librelane-engine-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const sky = loadPdk("sky130");
const cellsInstalled = !!readTechFile(sky, sky.layout!.stdCells!.cdl);
const tools = !!toolLaunch("magic") && !!toolLaunch("netgen");
const skipDecks = !process.env.LATCHWORKS_SIGNOFF_REQUIRED && (!tools ? "magic or netgen not installed" : !cellsInstalled ? "SKY130's standard cells are not installed (npm run setup)" : false);
const librelane = process.env.LATCHWORKS_LIBRELANE || which("librelane");
const skipRun = !process.env.LATCHWORKS_LIBRELANE_REQUIRED && (!librelane ? "librelane not installed" : skipDecks);

function project(name: string): string {
  const p = join(dir, name);
  writeProjectDir(p, newProject("sky130"));
  mkdirSync(join(p, "rtl"), { recursive: true });
  cpSync(join(FIX, "src/counter.v"), join(p, "rtl/counter.v"));
  return p;
}

async function importAndSignOff(proj: string, run: string) {
  const imp = await runCli(["import-macro", proj, "--librelane", run, "--save", "--json"]);
  assert.equal(imp.code, 0, imp.stderr || imp.stdout);
  const s = await runCli(["signoff", proj, "--macro", "counter", "--check", "drc-magic,lvs-netgen", "--timeout", "15", "--no-cache", "--json"]);
  return { code: s.code, out: s.stdout + s.stderr };
}

test("LibreLane's counter, imported from its run, is DRC- and LVS-clean under Magic and Netgen", { skip: skipDecks, timeout: 1_200_000 }, async () => {
  const r = await importAndSignOff(project("clean"), join(FIX, "runs/t1"));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /"clean": true/);
});

test("the same run with two flops' D inputs swapped in its netlist fails LVS", { skip: skipDecks, timeout: 1_200_000 }, async () => {
  const run = join(dir, "swapped/runs/t1");
  cpSync(join(FIX, "runs/t1"), run, { recursive: true });
  const pnlFile = join(run, "final/pnl/counter.pnl.v");
  const pnl = readFileSync(pnlFile, "utf8");
  const ds = [...pnl.matchAll(/sky130_fd_sc_hd__dfxtp_\d+ \S+ \(\.CLK\([^)]*\),\s*\.D\(([^)]*)\)/g)].map((m) => m[1]);
  assert.ok(ds.length >= 2 && ds[0] !== ds[1], "two flops with their own D nets");
  let n = 0;
  writeFileSync(pnlFile, pnl.replace(/(sky130_fd_sc_hd__dfxtp_\d+ \S+ \(\.CLK\([^)]*\),\s*\.D\()([^)]*)\)/g, (all, head: string) => (n++ < 2 ? `${head}${n === 1 ? ds[1] : ds[0]})` : all)));
  const r = await importAndSignOff(project("swapped"), run);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /lvs-netgen[\s\S]*"clean": false|LVS[^\n]*(mismatch|does not match)/i);
});

test("a project's RTL through LibreLane and back: export, LibreLane's flow, import, sign-off clean", { skip: skipRun, timeout: 3_600_000 }, async () => {
  assert.ok(librelane, "LATCHWORKS_LIBRELANE_REQUIRED=1 but no librelane (LATCHWORKS_LIBRELANE or PATH)");
  const proj = project("roundtrip");
  const design = join(dir, "roundtrip-design");
  const e = await runCli(["export", proj, "--format", "librelane", "--out", design, "--clock", "50", "--json"]);
  assert.equal(e.code, 0, e.stderr);
  const pdkRoot = process.env.PDK_ROOT;
  const args = ["--manual-pdk", ...(pdkRoot ? ["--pdk-root", pdkRoot] : []), "--pdk", "sky130A", "--scl", "sky130_fd_sc_hd", "--run-tag", "latchworks", "config.json"];
  const r = spawnSync(librelane!, args, { cwd: design, encoding: "utf8", timeout: 3_000_000, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, `${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000));
  const s = await importAndSignOff(proj, join(design, "runs/latchworks"));
  assert.equal(s.code, 0, s.out);
  // Harden's sides: inputs on the west edge, outputs on the east.
  const lef = parseLef(readFileSync(join(proj, "macros/counter/counter.lef"), "utf8"))[0];
  for (const p of lef.pins.filter((x) => x.use === "SIGNAL")) {
    const xs = p.ports.flatMap((q) => [q.x1, q.x2]);
    if (p.direction === "INPUT") assert.equal(Math.min(...xs), 0, `${p.name} on the west edge`);
    else assert.equal(Math.max(...xs), lef.size.width, `${p.name} on the east edge`);
  }
});

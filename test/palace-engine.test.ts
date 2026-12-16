// Palace on a real Palace: the deck Latchworks writes (core/em-extract.ts: geometry.json, Gmsh's
// mesh.py, config.json) meshed by Gmsh and solved by Palace, against the built-in Grover extraction.
// - SKY130's spiral inductor with no on-chip ground: one port across the coil (a port to a contact on
//   the silicon would see kilohms of spreading resistance and read open);
// - L within 8 % of Grover's (the unrefined mesh reads a few per cent low; refinement brings it up)
//   and R at 1 GHz within 5 % (the skin's thickness gives the metal's own DC conductance), |S11| ≤ 1.
// Palace is the program in LATCHWORKS_PALACE (run in the deck's folder as `<program> -np <n>
// config.json`, n from LATCHWORKS_PALACE_NP, 4 by default; a wrapper script works), else `palace` on
// PATH; Gmsh's Python is LATCHWORKS_GMSH_PYTHON, else python3 with the gmsh module. Skipped without
// them unless LATCHWORKS_PALACE_REQUIRED=1.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildEmJob } from "../core/em-extract.ts";
import { spiralInductorCell } from "../core/layout.ts";
import { extractRfParasitics } from "../core/pex-rf.ts";
import { loadPdk } from "../core/pdk-node.ts";

const required = process.env.LATCHWORKS_PALACE_REQUIRED === "1";
const palace = process.env.LATCHWORKS_PALACE || "palace";
const python = process.env.LATCHWORKS_GMSH_PYTHON || "python3";
const runs = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000 }).status === 0;
const hasPalace = process.env.LATCHWORKS_PALACE ? true : runs("sh", ["-c", "command -v palace"]);
const hasGmsh = runs(python, ["-I", "-c", "import gmsh"]);
const missing = [hasPalace ? "" : "Palace (set LATCHWORKS_PALACE or put palace on PATH)", hasGmsh ? "" : "Gmsh's Python module (pip install gmsh, or set LATCHWORKS_GMSH_PYTHON)"].filter(Boolean).join(" and ");
if (missing && required) throw new Error(`LATCHWORKS_PALACE_REQUIRED=1 but ${missing} is missing.`);
const skip = missing ? `${missing} is not installed` : false;
const dir = mkdtempSync(join(tmpdir(), "latchworks-palace-engine-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("sky130: Palace solves the spiral inductor's deck near the built-in extraction", { skip, timeout: 60 * 60_000 }, () => {
  const pdk = loadPdk("sky130");
  const cell = spiralInductorCell(pdk, {});
  const job = buildEmJob(cell.layout, pdk, { solver: "palace", fStartGhz: 1, fStopGhz: 2, points: 2 });
  assert.deepEqual(job.ports.map((p) => [p.plus, p.minus]), [["p", "n"]], "no on-chip ground: one port across the coil");
  for (const f of job.files) writeFileSync(join(dir, f.name), f.content);
  const mesh = spawnSync(python, ["-I", "mesh.py"], { cwd: dir, encoding: "utf8", timeout: 20 * 60_000 });
  assert.equal(mesh.status, 0, `${mesh.stdout}\n${mesh.stderr}`);
  const np = process.env.LATCHWORKS_PALACE_NP || "4";
  const run = spawnSync(palace, ["-np", np, "config.json"], { cwd: dir, encoding: "utf8", timeout: 50 * 60_000, maxBuffer: 256 * 1024 * 1024 });
  assert.equal(run.status, 0, `${run.stdout.slice(-4000)}\n${run.stderr.slice(-4000)}`);
  // f (GHz), |S11| (dB), arg(S11) (deg.)
  const rows = readFileSync(join(dir, "postpro", "port-S.csv"), "utf8").trim().split("\n").slice(1).map((l) => l.split(",").map(Number));
  assert.equal(rows.length, 2);
  const [f, db, deg] = rows[0];
  const mag = 10 ** (db / 20), ph = (deg * Math.PI) / 180;
  assert.ok(mag <= 1 + 1e-6, `|S11| ${mag} at ${f} GHz`);
  const s = { re: mag * Math.cos(ph), im: mag * Math.sin(ph) };
  // Z = 50 (1 + S) / (1 − S)
  const den = (1 - s.re) ** 2 + s.im ** 2;
  const z = { re: (50 * (1 - s.re ** 2 - s.im ** 2)) / den, im: (50 * 2 * s.im) / den };
  const lNh = (z.im / (2 * Math.PI * f * 1e9)) * 1e9;
  const grover = extractRfParasitics(cell.layout, pdk, { fGhz: f }).branches[0];
  const line = `Palace at ${f} GHz: L ${lNh.toFixed(3)} nH, R ${z.re.toFixed(3)} Ω; Grover L ${grover.lNh.toFixed(3)} nH, R ${grover.rOhm.toFixed(3)} Ω`;
  console.log(line);
  assert.ok(Math.abs(lNh / grover.lNh - 1) <= 0.08, line);
  assert.ok(Math.abs(z.re / grover.rOhm - 1) <= 0.05, line);
});

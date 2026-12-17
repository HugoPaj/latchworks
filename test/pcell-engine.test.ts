// Foundry PCells for real (in `npm run test:engine`): IHP SG13G2's resistors drawn by IHP's own
// sg13g2_pycell_lib through Python and KLayout's module, alone at m=2 and in series beside an
// inverter of ours, clean in the built-in DRC and LVS and in every DRC and LVS deck the package
// has (Magic DRC, KLayout DRC, Netgen LVS, KLayout LVS); a schematic of another length failing
// both LVS decks; and the cells kept in a project's pcells/ signing off again with no Python.
//
// Skipped without a Python that imports klayout (LATCHWORKS_PYTHON, the pcell-runtime add-on, or
// PATH) and IHP's library (`npm run setup ihp-sg13g2`), or without the sign-off programs, unless
// LATCHWORKS_PCELL_REQUIRED=1 (or LATCHWORKS_SIGNOFF_REQUIRED=1).

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generateLayoutFromCell, runDrc, runLvs } from "../core/layout.ts";
import { loadPdk, techDir } from "../core/pdk-node.ts";
import { runSignoffJob, toolPath } from "../core/physical-tools.ts";
import { buildSignoffJob, readSignoffRun, signoffChecks } from "../core/signoff.ts";
import { validateGds } from "../core/gds.ts";
import { foundryGdsBytes } from "../core/foundry-cells.ts";
import { clearPcells, pcellFilesOf, pcellRecordOf, registerPcellEngine } from "../core/pcell.ts";
import { enablePcells, findPcellRuntime, pcellCacheDir, readProjectPcells, writeProjectPcells } from "../core/pcell-node.ts";
import { toCircuit, type Circuit } from "../core/model/circuit.ts";
import type { LayoutCell } from "../core/layout-types.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { chain } from "./signoff-circuits.ts";

process.env.LATCHWORKS_SIGNOFF_CACHE = "0";

// The runtime and IHP's library are required with either variable; the decks only with the sign-off one.
const required = !!process.env.LATCHWORKS_PCELL_REQUIRED || !!process.env.LATCHWORKS_SIGNOFF_REQUIRED;
const signoffRequired = !!process.env.LATCHWORKS_SIGNOFF_REQUIRED;
const pdk = loadPdk("ihp-sg13g2");
const DEVICES = Object.entries(pdk.layout?.devices ?? {}).filter(([, d]) => d.pcell).map(([id]) => id);
const runtime = findPcellRuntime();
const lib = pdk.layout?.pcellLibraries?.SG13_dev;
const installed = !!lib && lib.paths.every((p) => existsSync(join(techDir(pdk), p)));
const missing = !runtime.ok ? `no PCell runtime (${runtime.reason})` : !installed ? "IHP's PCell library is not installed (npm run setup ihp-sg13g2)" : "";
const skip = missing && !required ? missing : false;
const decks = signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs");

/** The inverter with IHP's PCell resistors in series from its output to `tail`. */
function beside(params: Record<string, number> = {}): Circuit {
  const cell = inverterCell(pdk);
  const project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] } as any;
  const inv = toCircuit(cell, { pdk, project }).circuit;
  const out = inv.instances.find((x) => x.device === pdk.defaultDevices.nmos)!;
  return { ...inv, name: "pcell_beside", instances: [...inv.instances, ...chain(pdk, DEVICES.map((id) => pdk.devices.find((d) => d.id === id)!), out.conn.d, "tail", params)] };
}
const alone = (): Circuit => ({ format: "latchworks.circuit/0", name: "pcell_alone", ground: "0", instances: chain(pdk, DEVICES.map((id) => pdk.devices.find((d) => d.id === id)!), "a", "b", { m: 2 }), analyses: [] }) as Circuit;

const layouts: { name: string; circuit: Circuit; layout: LayoutCell }[] = [];

function generate(circuit: Circuit): LayoutCell {
  const layout = generateLayoutFromCell(circuit, { pdk }, { pcells: true });
  const files = pcellFilesOf(layout);
  assert.equal(files.length, DEVICES.length, `one cell per device; notes: ${layout.notes?.join(" / ")}`);
  assert.ok(!layout.notes?.some((n) => /drawn by Latchworks, not by/.test(n)), layout.notes?.join("\n"));
  return layout;
}

test(`IHP's PCell library draws ${DEVICES.join(", ")}, placed clean in the built-in DRC and LVS`, { skip, timeout: 300_000 }, () => {
  assert.ok(runtime.ok && runtime.python && runtime.klayout, "the runtime reports Python's and KLayout's versions");
  // Drawn by Python now, not read from an earlier run's cache.
  clearPcells();
  enablePcells(pdk);
  rmSync(pcellCacheDir(pdk.id), { recursive: true, force: true });
  for (const [name, circuit] of [["alone at m=2", alone()], ["beside an inverter", beside()]] as const) {
    const layout = generate(circuit);
    for (const file of pcellFilesOf(layout)) {
      const rec = pcellRecordOf(pdk.id, file)!;
      assert.equal(rec.library, "SG13_dev");
      assert.equal(rec.python, (runtime as { python: string }).python);
      assert.equal(rec.klayout, (runtime as { klayout: string }).klayout);
      const gds = validateGds(foundryGdsBytes(pdk.id, file)!);
      assert.ok(gds.ok && gds.shapes > 0, `${file}: ${gds.error ?? "empty"}`);
    }
    assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.message}`), [], name);
    const lvs = runLvs(circuit, layout, { pdk });
    assert.equal(lvs.clean, true, `${name}: ${JSON.stringify(lvs).slice(0, 600)}`);
    layouts.push({ name, circuit, layout });
  }
});

for (const c of decks) {
  const absent = c.tools.filter((t) => !toolPath(t));
  test(`${c.title}: ${DEVICES.join(", ")} drawn by IHP's PCell are clean alone and beside an inverter`, { skip: skip || (absent.length && !signoffRequired ? `${absent.join(", ")} not installed` : false), timeout: 1_800_000 }, () => {
    assert.ok(layouts.length, "the layouts were generated");
    for (const { name, circuit, layout } of layouts) {
      const job = buildSignoffJob(c.check, { pdk, layout, circuit });
      const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
      assert.equal(rep.status, "ran", `${name}: ${rep.summary}`);
      assert.equal(rep.clean, true, `${name}: ${rep.summary}\n${rep.findings.slice(0, 10).map((f) => `${f.rule}: ${f.message}`).join("\n")}`);
    }
  });
}

for (const c of decks.filter((d) => d.kind === "lvs")) {
  const absent = c.tools.filter((t) => !toolPath(t));
  test(`${c.title}: a schematic resistor of another length than IHP's PCell drew fails`, { skip: skip || (absent.length && !signoffRequired ? `${absent.join(", ")} not installed` : false), timeout: 900_000 }, () => {
    const drawn = layouts.find((l) => l.name === "beside an inverter");
    assert.ok(drawn, "the layouts were generated");
    const wrong = { ...drawn.circuit, instances: drawn.circuit.instances.map((i) => (i.device === "rsil" ? { ...i, params: { ...i.params, l: 7 } } : i)) };
    assert.equal(runLvs(wrong, drawn.layout, { pdk }).clean, false, "the built-in LVS");
    const job = buildSignoffJob(c.check, { pdk, layout: drawn.layout, circuit: wrong });
    const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
    assert.equal(rep.status, "ran", rep.summary);
    assert.equal(rep.clean, false, rep.summary);
  });
}

test("the cells kept in a project's pcells/ place and sign off again with no Python", { skip: skip || (decks.some((c) => c.tools.some((t) => !toolPath(t))) && !signoffRequired ? "a sign-off program is not installed" : false), timeout: 900_000 }, () => {
  const drawn = layouts.find((l) => l.name === "beside an inverter");
  assert.ok(drawn, "the layouts were generated");
  const dir = mkdtempSync(join(tmpdir(), "latchworks-pcell-engine-"));
  try {
    assert.equal(writeProjectPcells(dir, pdk.id, [drawn.layout]).length, DEVICES.length);
    clearPcells();
    registerPcellEngine(pdk.id, null);
    assert.deepEqual(readProjectPcells(dir, pdk), []);
    const again = generate(drawn.circuit);
    assert.deepEqual(pcellFilesOf(again).sort(), pcellFilesOf(drawn.layout).sort());
    for (const c of decks.filter((d) => d.check === "drc-klayout" || d.check === "lvs-klayout")) {
      const job = buildSignoffJob(c.check, { pdk, layout: again, circuit: drawn.circuit });
      const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
      assert.equal(rep.clean, true, `${c.check}: ${rep.summary}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    enablePcells(pdk);
  }
});

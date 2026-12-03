// The differentiator features against native ngspice on every PDK package: gm/ID
// characterisation and inverse sizing, the starter circuits doing what they promise
// (a stable op-amp, an oscillating ring, a regulating LDO, an LNA with gain), a migrated
// project that still simulates, and the headless CLI end to end.
//
// Select PDKs with LATCHWORKS_PDKS=sky130,gf180mcu (default: all packages).

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { characterizeGmidNgspice, sizeFromGmidNgspice, usableBranch } from "../core/gmid.ts";
import { buildNetlist, type Circuit, type Instance } from "../core/netlist.ts";
import { runNetlist } from "../core/ngspice.ts";
import { opPlan, readOp } from "../core/oppoint.ts";
import { listPdkIds, loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import type { PdkDevice } from "../core/pdk.ts";
import { createTemplateCell, templateProject } from "../core/model/templates.ts";
import type { Project } from "../core/model/types.ts";
import { readProjectDir, runCli, writeProjectDir } from "../tools/cli.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();
const root = mkdtempSync(join(tmpdir(), "latchworks-diff-"));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const freshDir = () => join(root, `p${dirs++}`);

/** Writes a project to a new folder and returns the folder. */
function saved(project: Project): string {
  const dir = freshDir();
  writeProjectDir(dir, project);
  return dir;
}

interface SimJson {
  ok: boolean;
  cells: { cell: string; ok: boolean; message?: string; measurements?: Record<string, { value: number | null; why?: string }> }[];
}

async function simJson(dir: string, ...extra: string[]): Promise<SimJson> {
  const r = await runCli(["sim", dir, "--json", ...extra]);
  assert.equal(r.code, 0, `sim exit code\n${r.stdout}\n${r.stderr}`);
  return JSON.parse(r.stdout) as SimJson;
}

/** The value of a template measurement, found by its name. */
function measured(project: Project, out: SimJson, name: string): number {
  const cell = project.cells[0];
  const m = cell.specs!.measurements.find((x) => x.name === name);
  assert.ok(m, `${cell.name} measures "${name}"`);
  const r = out.cells.find((c) => c.cell === cell.name)!;
  assert.ok(r.ok, `${cell.name} ran: ${r.message}`);
  const got = r.measurements?.[m!.id];
  assert.ok(got && got.value !== null, `${cell.name}: "${name}" was measured (${got?.why})`);
  return got!.value!;
}

/** A transistor with a source on every pin, biased in its own polarity; returns the operating point. */
function opAt(pdk: LoadedPdk, dev: PdkDevice, vgs: number, vds: number, params: Record<string, number>) {
  const vdd = pdk.supplies[dev.supply].nominal;
  const p = dev.kind === "pmos";
  const at: Record<string, number> = p ? { drain: vdd - vds, gate: vdd - vgs, source: vdd, bulk: vdd } : { drain: vds, gate: vgs, source: 0, bulk: 0 };
  const conn: Record<string, string> = {};
  const instances: Instance[] = [];
  for (const pin of dev.pins) {
    conn[pin.name] = `n${pin.role}`;
    instances.push({ id: `S${pin.role}`, source: "voltage", conn: { p: `n${pin.role}`, n: "0" }, dc: at[pin.role] });
  }
  instances.push({ id: "M1", device: dev.id, conn, params });
  const circuit: Circuit = { format: "latchworks.circuit/0", name: "t", ground: "0", instances, analyses: [{ type: "op" }] };
  const plot = runNetlist(buildNetlist(circuit, pdk), pdk).plots[0];
  const lookup = (n: string) => {
    const i = plot.variables.findIndex((v) => v.name === n);
    return i < 0 ? undefined : plot.data[i][0];
  };
  const op = readOp(opPlan(circuit, pdk).entries, lookup).find((o) => o.path === "M1")!;
  return { ...Object.fromEntries(op.values), drainCurrent: Math.abs(lookup("i(vsdrain)") ?? NaN) } as Record<string, number>;
}

const within = (a: number, b: number, rel: number, what: string) => assert.ok(Math.abs(a - b) <= rel * Math.abs(b), `${what}: ${a} against ${b} (${((a / b - 1) * 100).toFixed(2)} %)`);

for (const id of ids) {
  const pdk = loadPdk(id);

  test(`gm/ID characterisation and inverse sizing through ngspice on ${id}`, async () => {
    for (const kind of ["nmos", "pmos"] as const) {
      const dev = pdk.devices.find((d) => d.id === pdk.defaultDevices[kind])!;
      const t0 = performance.now();
      const table = await characterizeGmidNgspice(pdk, dev.id, { l: 0.5 });
      const ms = performance.now() - t0;
      assert.equal(table.source, "ngspice");
      assert.ok(ms < 20_000, `characterisation took ${ms.toFixed(0)} ms`);
      const vdd = pdk.supplies[dev.supply].nominal;
      assert.ok(table.vth > 0.1 && table.vth < 0.8 * vdd, `${dev.id} vth ${table.vth}`);
      const branch = usableBranch(table);
      assert.ok(branch.length > 20, `${dev.id}: a usable branch of ${branch.length} points`);
      for (let i = 1; i < branch.length; i++) {
        assert.ok(branch[i].gmId <= branch[i - 1].gmId + 1e-9, `${dev.id}: gm/ID falls monotonically at VGS ${branch[i].vgs}`);
        assert.ok(branch[i].idPerW > branch[i - 1].idPerW, `${dev.id}: ID/W rises at VGS ${branch[i].vgs}`);
      }
      const peak = branch[0].gmId;
      assert.ok(peak > 15 && peak < 40, `${dev.id}: weak-inversion gm/ID ${peak}`);
      assert.ok(branch.at(-1)!.gmId < 10, `${dev.id}: reaches strong inversion`);
      assert.ok(table.points.every((p) => Number.isFinite(p.gmRo) && p.ft > 0));
      assert.equal(table.ftEstimated, false, `${dev.id}: fT from the models' gate capacitance`);

      // Size for a target, then simulate the sized device at the predicted bias point.
      for (const gmId of [8, 12, 18]) {
        if (gmId > peak - 1) continue;
        // Narrow devices do not scale linearly with W (the reference-width table alone can be
        // 10–30 % off), so the sizer re-characterises at the width it found.
        const { sizing: s } = await sizeFromGmidNgspice(pdk, dev.id, { gmId, id: 20e-6 }, { l: 0.5 }, undefined, table);
        // W, L, the finger count and m by the package's own names.
        const op = opAt(pdk, dev, s.vgs, table.vds, s.params);
        within(op.drainCurrent, s.id, 0.02, `${dev.id} at gm/ID ${gmId}: simulated ID`);
        within(op.drainCurrent, 20e-6, 0.06, `${dev.id} at gm/ID ${gmId}: target ID`);
        within(op.gm / op.drainCurrent, gmId, 0.04, `${dev.id} at gm/ID ${gmId}: simulated gm/ID`);
      }
    }
  });

  test(`the two-stage Miller op-amp is stable on ${id}`, async () => {
    const project = templateProject("miller_opamp", pdk);
    const out = await simJson(saved(project));
    assert.ok(measured(project, out, "Phase margin") > 45, "phase margin");
    assert.ok(measured(project, out, "Loop gain") > 40, "loop gain in dB");
    assert.ok(measured(project, out, "Unity-gain frequency") > 1e6, "unity-gain frequency");
    assert.ok(measured(project, out, "Supply current") < 1e-3, "supply current");
  });

  test(`the ring oscillator oscillates on ${id}`, async () => {
    const project = templateProject("ring_vco", pdk);
    const out = await simJson(saved(project));
    const f = measured(project, out, "Oscillation frequency");
    assert.ok(f > 1e8 && f < 2e10, `frequency ${f}`);
    assert.ok(measured(project, out, "Swing") > 0.5 * pdk.supplies[pdk.defaultSupply].nominal, "rail-to-rail-ish swing");
  });

  test(`the LDO regulates and is stable on ${id}`, async () => {
    const project = templateProject("ldo", pdk);
    const out = await simJson(saved(project));
    const target = 0.75 * pdk.supplies[pdk.defaultSupply].nominal;
    within(measured(project, out, "Output voltage"), target, 0.05, "output voltage");
    assert.ok(measured(project, out, "Phase margin") > 45, "phase margin");
    assert.ok(measured(project, out, "Loop gain") > 40, "loop gain");
  });

  test(`the cascode LNA has gain, low noise and is stable on ${id}`, async () => {
    const project = templateProject("rf_lna", pdk);
    const out = await simJson(saved(project));
    assert.ok(measured(project, out, "S21 at 2.4 GHz") > 0, "S21 above 0 dB");
    const nf = measured(project, out, "NF at 2.4 GHz");
    assert.ok(nf > 0 && nf < 5, `noise figure ${nf}`);
    assert.ok(measured(project, out, "Min stability K") >= 1, "unconditionally stable");
  });
}

const sky = ids.includes("sky130") ? loadPdk("sky130") : null;
const ihpId = ids.includes("ihp-sg13g2") ? "ihp-sg13g2" : null;

test("a SKY130 project migrated to IHP SG13G2 through the CLI still simulates and meets its specs", { skip: !sky || !ihpId }, async () => {
  const src = saved(templateProject("miller_opamp", sky!));
  const out = freshDir();
  const r = await runCli(["migrate", src, "--to", ihpId!, "--out", out]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Migrated .* to IHP/);
  assert.match(r.stdout, /sg13_lv_nmos/);
  const report = JSON.parse(readFileSync(join(out, "migration-report.json"), "utf8"));
  assert.equal(report.from, "sky130");
  assert.equal(report.to, ihpId);
  const migrated = readProjectDir(out);
  assert.equal(migrated.pdk.id, ihpId);
  assert.ok(migrated.cells[0].parts.filter((p) => p.kind === "device").every((p) => p.device!.startsWith("sg13_")));
  const check = await runCli(["check", out]);
  assert.equal(check.code, 0, check.stdout);
  const sim = await simJson(out);
  assert.ok(measured(migrated, sim, "Phase margin") > 45);
  assert.ok(measured(migrated, sim, "Loop gain") > 40);
});

test("CLI: check, sim, verify and export on a project folder; useful exit codes", { skip: !sky }, async () => {
  const pdk = sky!;
  const corner = pdk.simulator.ngspice.defaultCorner;
  const project = templateProject("miller_opamp", pdk);
  project.cells[0].specs = { ...project.cells[0].specs!, matrix: { corners: [corner], temperatures: [27] } };
  // A second cell for --cell.
  project.cells.push(createTemplateCell("ring_vco", pdk));
  const dir = saved(project);

  const check = await runCli(["check", dir]);
  assert.equal(check.code, 0, check.stdout);
  // The only warning: the Miller op-amp's ideal CC and RZ will have no layout (a warning does not fail the check).
  assert.match(check.stdout, /0 errors, 1 warnings in 2 cells/);
  assert.match(check.stdout, /2 ideal parts inside the cell will have no layout: CC, RZ\n\s+Before layout, replace them with PDK devices/);
  const checkJson = JSON.parse((await runCli(["check", dir, "--json"])).stdout);
  assert.equal(checkJson.ok, true);
  assert.equal(checkJson.pdk, "sky130");

  const sim = await runCli(["sim", dir, "--cell", "ring_vco"]);
  assert.equal(sim.code, 0, sim.stderr);
  assert.match(sim.stdout, /ring_vco: 1 run on ngspice/);
  assert.match(sim.stdout, /Oscillation frequency\s+[\d.]+ ?[GM]Hz/);

  const verify = await runCli(["verify", dir, "--cell", project.cells[0].name]);
  assert.equal(verify.code, 0, `${verify.stdout}\n${verify.stderr}`);
  assert.match(verify.stdout, /Phase margin .* PASS/);
  assert.match(verify.stdout, /yield 100\.0 %/);
  const vj = JSON.parse((await runCli(["verify", dir, "--cell", project.cells[0].name, "--json"])).stdout);
  assert.equal(vj.ok, true);
  assert.equal(vj.cells[0].runs, 1);
  assert.ok(vj.cells[0].rows.every((r: { status: string }) => r.status === "pass"));

  // A spec no design meets fails verification with exit code 1.
  const strict = structuredClone(project);
  strict.cells[0].specs!.measurements = strict.cells[0].specs!.measurements.map((m) => (m.name === "Phase margin" ? { ...m, min: 179 } : m));
  const failing = await runCli(["verify", saved(strict), "--cell", project.cells[0].name]);
  assert.equal(failing.code, 1, failing.stdout);
  assert.match(failing.stdout, /Phase margin .* FAIL/);

  for (const format of ["spice", "xschem", "cace", "gds", "oasis"]) {
    const out = freshDir();
    const r = await runCli(["export", dir, "--format", format, "--out", out, "--cell", project.cells[0].name]);
    assert.equal(r.code, 0, r.stderr);
    const want = format === "spice" ? `${project.cells[0].name}.spice` : format === "cace" ? "cace.yaml" : format === "gds" ? `${project.cells[0].name}.gds` : format === "oasis" ? `${project.cells[0].name}.oas` : `${project.cells[0].name}.sch`;
    assert.ok(existsSync(join(out, want)), `${format}: ${r.stdout}`);
  }
  const spice = readFileSync(join(root, `p${dirs - 5}`, `${project.cells[0].name}.spice`), "utf8");
  assert.match(spice, /sky130_fd_pr__nfet_01v8/);

  // Usage errors and a missing engine give distinct exit codes.
  assert.equal((await runCli([])).code, 2);
  assert.equal((await runCli(["frobnicate", dir])).code, 2);
  assert.equal((await runCli(["check", dir, "--cell", "nope"])).code, 2);
  assert.equal((await runCli(["export", dir, "--format", "bogus", "--out", freshDir()])).code, 2);
  assert.equal((await runCli(["sim", dir, "--corner", "zz"])).code, 2);
  const saved_ = process.env.LATCHWORKS_XYCE;
  process.env.LATCHWORKS_XYCE = join(root, "no-xyce");
  try {
    const x = await runCli(["sim", dir, "--engine", "xyce"]);
    assert.equal(x.code, 2, x.stdout);
    assert.match(x.stdout, /Xyce/);
  } finally {
    if (saved_ === undefined) delete process.env.LATCHWORKS_XYCE;
    else process.env.LATCHWORKS_XYCE = saved_;
  }
});

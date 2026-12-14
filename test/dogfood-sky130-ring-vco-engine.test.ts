// The SKY130 ring VCO dogfood round on ngspice (test/dogfood-sky130-ring-vco.test.ts has the rest):
// after layout, phase noise runs with the wires' and the transistors' noise inside the extraction.
// Before, the wires' trnoise on current sources beside the transistors' on voltage sources stalled
// ngspice at the second noise step. Skipped without ngspice or the SKY130 models.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { templateProject } from "../core/model/templates.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { generateLayoutFromCell } from "../core/layout.ts";
import { backAnnotate, backAnnotatePorts, extractParasiticSubckt } from "../core/pex.ts";
import { findNgspice } from "../core/ngspice.ts";
import { listPdkIds, loadPdk, modelsDir } from "../core/pdk-node.ts";
import { runPlannedHeadless } from "../tools/cli.ts";
import { planRuns } from "../app/src/model/run.ts";

let ngspice = false;
try {
  findNgspice();
  ngspice = true;
} catch {
  ngspice = false;
}
const pdk = loadPdk("sky130");
const skip = !listPdkIds().includes("sky130") ? "SKY130 not selected" : !ngspice ? "ngspice is not installed" : !existsSync(modelsDir(pdk)) && !existsSync(join(pdk.dataDir, "models")) ? "sky130 models are not installed (npm run setup)" : false;

// The template's ring, its generated layout extracted with the distributed RC.
const ring = () => {
  const project = templateProject("ring_vco", pdk);
  const cell = project.cells[0];
  const env = { pdk, project };
  const circuit = toCircuit(cell, env).circuit;
  const layout = generateLayoutFromCell(circuit, { pdk });
  const pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports: backAnnotatePorts(circuit), mode: "distributed" });
  return { cell, env, pex };
};

test("sky130 ring after layout: phase noise runs with the wires' and the transistors' noise", { skip }, async () => {
  const { cell, env, pex } = ring();
  // 200 ns after settling: enough cycles for the extraction, which takes 64 at least.
  const stop = 220e-9;
  const sim = { ...cell.sim, stop, step: 2e-12, options: { maxStep: 2e-12 }, pnoise: { on: true, output: "r1", settle: 20e-9, scale: 1, offsets: [1e8, 1e9] } };
  const plan = planRuns({ ...cell, sim } as typeof cell, env, { corner: "tt", transform: (c) => backAnnotate(c, pex) });
  const out = await runPlannedHeadless(plan.runs[0], pdk);
  assert.ok(out.phaseNoise, out.warnings.join("; "));
  assert.equal(out.phaseNoise.injection?.mos, 10);
  assert.ok((out.phaseNoise.injection?.resistors ?? 0) > 0);
  assert.ok(out.phaseNoise.fOsc > 1e8, `f_osc ${out.phaseNoise.fOsc}`);
  assert.ok(out.phaseNoise.at.length > 0, "L is given");
});

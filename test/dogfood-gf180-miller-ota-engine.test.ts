// The Miller OTA of test/dogfood-gf180-miller-ota.test.ts on ngspice: drawn, its phase margin
// misses 55°; the optimizer, given the Miller capacitor by value ("CC.value", as it was added),
// tunes its length and meets every spec, and the sensitivity run ranks it the same way. Skipped
// without ngspice or GF180MCU's models.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { findNgspice } from "../core/ngspice.ts";
import { modelsDir, loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import { passiveValue } from "../core/passive-size.ts";
import type { Project } from "../core/model/types.ts";
import { call, millerOtaServer } from "./dogfood-gf180-miller-ota-fixture.ts";

const pdk = loadPdk("gf180mcu");
let skip: string | false = false;
try {
  findNgspice();
  if (!existsSync(modelsDir(pdk as LoadedPdk)) && !existsSync(join((pdk as LoadedPdk).dataDir, "models"))) skip = "GF180MCU models are not installed (npm run setup)";
} catch {
  skip = "ngspice is not installed";
}

test("the Miller capacitor by value: the optimizer tunes its length to meet the phase margin; sensitivity ranks it", { skip, timeout: 300_000 }, async () => {
  const server = await millerOtaServer(pdk);
  const drawn = await call(server, "run_sim", { cell: "ota" });
  const pm = (drawn.measurements as { name: string; value: number; pass: boolean }[]).find((m) => m.name === "Phase margin")!;
  assert.equal(pm.pass, false, `as drawn the phase margin misses 55° (${pm.value}°)`);

  const opt = await call(server, "optimize_circuit", { cell: "ota", params: [{ target: "M6.w", min: 20, max: 80 }, { target: "CC.value", min: 0.3e-12, max: 3e-12, scale: "log", initial: 1e-12 }], maxEvals: 20 });
  assert.match(opt.notes[0], /^CC\.value is tuned as CC\.l at w = [\d.]+ µm: 300 fF to 3 pF is l = [\d.]+ to [\d.]+ µm\.$/);
  assert.equal(opt.best.feasible, true, JSON.stringify(opt.best));
  assert.equal(opt.applied, true);
  // The capacitor kept its device and width; its new length gives the value the optimizer chose, within the bounds.
  const project = server.store.read() as Project;
  const cc = project.cells.find((c) => c.name === "ota")!.parts.find((p) => p.name === "CC") as { device: string; params: Record<string, number> };
  assert.equal(cc.params.l, opt.best.values["CC.l"]);
  const c = passiveValue(pdk, cc.device, cc.params)!;
  assert.ok(c >= 0.3e-12 * 0.999 && c <= 3e-12 * 1.001, `CC is ${c} F`);
  const after = await call(server, "run_sim", { cell: "ota" });
  for (const m of after.measurements as { name: string; pass: boolean }[]) assert.equal(m.pass, true, JSON.stringify(m));

  const sens = await call(server, "analyze_sensitivity_and_noise", { cell: "ota", params: ["CC.value", "M6.w"] });
  assert.match(sens.sensitivity.notes[0], /^CC\.value is tuned as CC\.l at w = [\d.]+ µm: its value follows the length\.$/);
  assert.ok((sens.sensitivity.tornado["Phase margin"] as { param: string }[]).some((r) => r.param === "CC.l"), JSON.stringify(sens.sensitivity.tornado));
});

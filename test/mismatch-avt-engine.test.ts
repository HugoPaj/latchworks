// The mismatch AVt stored in each PDK package matches a fresh Monte Carlo run of its models
// (tools/measure-avt.ts), and the method finds the number the models are built from where a
// package states it (IHP SG13G2: delvto_mm, the threshold σ per √µm²).
//
// Select PDKs with LATCHWORKS_PDKS=sky130,gf180mcu (default: the three bundled packages).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { measureAvt } from "../core/mismatch-avt.ts";
import { loadPdk, modelsDir } from "../core/pdk-node.ts";
import { AVT_MATCH, measurePdk } from "../tools/measure-avt.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : ["sky130", "gf180mcu", "ihp-sg13g2"];

for (const id of ids) {
  test(`${id}: every stored AVt matches a fresh run (other random draws) within ${AVT_MATCH * 100} %, and Pelgrom scaling holds for it`, async () => {
    const pdk = loadPdk(id);
    // Seeds other than the stored run's: the value is the models', not one draw's.
    const report = await measurePdk(pdk, { seed: 1001 });
    assert.deepEqual(report.errors, [], "every transistor could be measured");
    for (const r of report.results) {
      if (r.stored === null) {
        assert.equal(r.keep, false, `${r.device}: a fresh run gives ${r.avt} mV·µm but none is stored. Run node tools/measure-avt.ts ${id} --write.`);
        continue;
      }
      assert.ok(r.keep, `${r.device}: ${r.avt} is stored but ${r.why}`);
      assert.ok(Math.abs(r.stored - r.avt!) <= AVT_MATCH * r.avt!, `${r.device}: stored ${r.stored}, fresh run ${r.avt} mV·µm`);
      assert.ok(r.pelgrom, `${r.device}: ${r.why}`);
    }
  });
}

if (ids.includes("ihp-sg13g2")) {
  test("ihp-sg13g2: the measured AVt is the threshold mismatch its models are written with", async () => {
    const pdk = loadPdk("ihp-sg13g2");
    for (const [device, file, param] of [
      ["sg13_lv_nmos", "sg13g2_moslv_mismatch.lib", "sg13g2_lv_nmos_delvto_mm"],
      ["sg13_hv_pmos", "sg13g2_moshv_mismatch.lib", "sg13g2_hv_pmos_delvto_mm"],
    ]) {
      const text = readFileSync(join(modelsDir(pdk), file), "utf8");
      const m = new RegExp(`\\.param\\s+${param}\\s*=\\s*([\\d.eE+-]+)`).exec(text);
      assert.ok(m, `${file} states ${param}`);
      const fromModels = Number(m[1]) * 1e3; // V·µm -> mV·µm
      const r = await measureAvt(pdk, device);
      // σ(Vgs) also carries the current-factor mismatch (factuo_mm): a few per cent above the threshold term.
      assert.ok(Math.abs(r.avt! - fromModels) / fromModels < 0.08, `${device}: measured ${r.avt}, the models' ${fromModels} mV·µm`);
    }
  });
}

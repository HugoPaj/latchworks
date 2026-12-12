// Package resistors and capacitors sized to a value (core/passive-size.ts) against ngspice: each
// size's simulated R and C within 2 % of the target, one instance, a multiplier and segments in
// series; and the stored capacitance (tools/measure-capacitance.ts) still what the models give.
// Skipped without ngspice or a PDK's models.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildNetlist, type Circuit, type Instance } from "../core/netlist.ts";
import { findNgspice, runNetlist } from "../core/ngspice.ts";
import { defaultPassiveDevice, sizePassive, type PassiveSizing } from "../core/passive-size.ts";
import { listPdkIds, loadPdk, modelsDir, type LoadedPdk } from "../core/pdk-node.ts";
import { measurePdkCapacitance, storedCapacitanceMatches } from "../tools/measure-capacitance.ts";

let ngspice = false;
try {
  findNgspice();
  ngspice = true;
} catch {
  ngspice = false;
}
const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds().filter((id) => ["sky130", "gf180mcu", "ihp-sg13g2"].includes(id));
const installed = (pdk: LoadedPdk) => existsSync(modelsDir(pdk)) || existsSync(join(pdk.dataDir, "models"));
const skipFor = (pdk: LoadedPdk) => (!ngspice ? "ngspice is not installed" : !installed(pdk) ? `${pdk.id} models are not installed (npm run setup)` : false);

/** Each sizing as a chain from its own source (segments in series), 0.1 V DC and 1 V AC at 1 MHz. */
function circuitOf(pdk: LoadedPdk, sizings: PassiveSizing[]): Circuit {
  const instances: Instance[] = [];
  sizings.forEach((s, k) => {
    const dev = pdk.devices.find((d) => d.id === s.device)!;
    const plus = dev.pins.find((p) => p.role === "plus")!.name;
    const minus = dev.pins.find((p) => p.role === "minus")!.name;
    instances.push({ id: `V${k}`, source: "voltage", conn: { p: `a${k}_0`, n: "0" }, dc: 0.1, ac: { mag: 1 } });
    for (let j = 0; j < s.segments; j++) {
      const conn: Record<string, string> = {};
      for (const p of dev.pins) conn[p.name] = "0";
      conn[plus] = `a${k}_${j}`;
      conn[minus] = j === s.segments - 1 ? "0" : `a${k}_${j + 1}`;
      instances.push({ id: `X${k}_${j}`, device: dev.id, conn, params: s.params });
    }
  });
  return { format: "latchworks.circuit/0", name: "sized", ground: "0", instances, analyses: [{ type: "op" }, { type: "ac", scale: "lin", points: 2, start: 1e6, stop: 2e6 }] };
}

for (const id of ids) {
  const pdk = loadPdk(id);
  test(`${id}: sized resistors and capacitors simulate within 2 % of their targets (one instance, m, series)`, { skip: skipFor(pdk) }, () => {
    const cases: [string, number][] = [
      ["resistor", 2e3],
      ["resistor", 20],
      ["resistor", 20e6],
      ["capacitor", 1.5e-12],
      ["capacitor", 200e-12],
    ];
    const sizings = cases.map(([kind, v]) => sizePassive(pdk, defaultPassiveDevice(pdk, kind as "resistor" | "capacitor", v)!.id, v));
    // A resistor of four in parallel: the models multiply by m as the sizing does.
    sizings.push(sizePassive(pdk, defaultPassiveDevice(pdk, "resistor", 10e3)!.id, 10e3, { m: 4 }));
    const r = runNetlist(buildNetlist(circuitOf(pdk, sizings), pdk, { temperature: 27, save: "nets" }), pdk);
    const op = r.plots.find((p) => !p.imag && p.variables.some((v) => v.name === "i(vv0)"))!;
    const ac = r.plots.find((p) => p.imag)!;
    sizings.forEach((s, k) => {
      const col = (plot: typeof op) => plot.variables.findIndex((v) => v.name === `i(vv${k})`);
      const sim = s.kind === "resistor" ? 0.1 / Math.abs(op.data[col(op)][0]) : Math.abs(ac.imag![col(ac)][0]) / (2 * Math.PI * ac.data[0][0]);
      const err = Math.abs(sim / s.target - 1);
      assert.ok(err < 0.02, `${s.device} ${JSON.stringify(s.params)} ×${s.segments}: simulated ${sim} against ${s.target} (${(err * 100).toFixed(2)} %)`);
    });
    assert.ok(sizings.some((s) => s.segments > 1), "a 20 MΩ resistor takes segments in series");
    assert.ok(sizings.some((s) => s.kind === "capacitor" && (s.params.m ?? 1) > 1) || id === "ihp-sg13g2", "a 200 pF capacitor takes a multiplier");
  });

  test(`${id}: the stored capacitance is what the models give`, { skip: skipFor(pdk) }, async () => {
    const report = await measurePdkCapacitance(pdk);
    assert.deepEqual(report.errors, []);
    assert.ok(storedCapacitanceMatches(report), `run node tools/measure-capacitance.ts ${id} --write`);
  });
}

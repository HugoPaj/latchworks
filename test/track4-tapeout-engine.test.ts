// Track 4 through native ngspice on every installed PDK: NLDM Liberty characterization of a
// PDK inverter (slew x load sweep), a real .sp run written to Touchstone and read back, the
// synthesized S-parameter SPICE model re-simulated against the original network, and the
// whole schematic -> layout -> characterized .lib -> tapeout ZIP flow.
//
// Select PDKs with LATCHWORKS_PDKS=sky130,gf180mcu (default: all packages).

import assert from "node:assert/strict";
import { test } from "node:test";
import { readGds, validateGds } from "../core/gds.ts";
import { generateLayoutFromCell, runDrc, runLvs } from "../core/layout.ts";
import { characterizeLibertyNgspice, parseLef, parseLiberty } from "../core/macro-char.ts";
import { buildNetlist, type Analysis, type Circuit } from "../core/netlist.ts";
import { runNetlist } from "../core/ngspice.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { extractParasiticSubckt } from "../core/pex.ts";
import { buildTapeoutBundle, sha256Hex, unpackZip } from "../core/tapeout.ts";
import { parseTouchstone, rfResultFromPlot, rfResultToTouchstone, touchstoneToRfResult, touchstoneToSpiceSubckt } from "../core/touchstone.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { toCaceYaml } from "../app/src/model/specs.ts";
import type { Project } from "../core/model/types.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();
const SLEWS = [0.05e-9, 0.2e-9];
const LOADS = [5e-15, 25e-15, 100e-15];

for (const id of ids) {
  test(`[${id}] ngspice NLDM characterization of a PDK inverter: monotonic in load and slew, valid .lib`, async () => {
    const pdk = loadPdk(id);
    const res = await characterizeLibertyNgspice({ pdk, cellName: "inv", slews: SLEWS, loads: LOADS });
    const lib = parseLiberty(res.liberty);
    assert.equal(lib.nomVoltage, pdk.supplies[pdk.defaultSupply].nominal);
    const cell = lib.cells[0];
    assert.equal(cell.name, "inv");
    const out = cell.pins.find((p) => p.direction === "output")!;
    assert.equal(out.function, "!in");
    const t = out.timing[0];
    assert.equal(t.relatedPin, "in");
    assert.equal(t.timingSense, "negative_unate");
    assert.deepEqual(t.cellRise.index1, [0.05, 0.2]);
    assert.deepEqual(t.cellRise.index2, [0.005, 0.025, 0.1]);
    for (const k of ["cellRise", "cellFall", "riseTransition", "fallTransition"] as const) {
      const v = t[k].values;
      assert.equal(v.length, 2);
      for (const row of v) {
        assert.equal(row.length, 3);
        for (const x of row) assert.ok(x > 0 && x < 20, `${k} ${x} ns`);
        for (let j = 1; j < row.length; j++) assert.ok(row[j] > row[j - 1], `${k} increases with load: ${row.join(", ")}`);
      }
    }
    for (const k of ["cellRise", "cellFall"] as const) {
      const v = t[k].values;
      for (let j = 0; j < 3; j++) assert.ok(v[1][j] > v[0][j], `${k} increases with input slew at load ${LOADS[j]}: ${v[0][j]} -> ${v[1][j]}`);
    }
    // 100 fF is much slower than 5 fF.
    assert.ok(t.cellRise.values[0][2] > 2 * t.cellRise.values[0][0]);
    const cin = cell.pins.find((p) => p.name === "in")!.capacitance!;
    assert.ok(cin > 1e-4 && cin < 0.05, `input capacitance ${cin} pF`);
    assert.ok(cell.leakagePower > 0 && cell.leakagePower < 1e5, `leakage ${cell.leakagePower} nW`);
    const ip = out.internalPower[0];
    const total = ip.risePower.values.flat().reduce((a, b) => a + b, 0) + ip.fallPower.values.flat().reduce((a, b) => a + b, 0);
    assert.ok(total > 0, "internal energy measured");
    for (const x of [...ip.risePower.values.flat(), ...ip.fallPower.values.flat()]) assert.ok(x >= 0 && x < 10, `energy ${x} pJ`);
    assert.equal(res.arcs.length, SLEWS.length * LOADS.length);
  });
}

const pdk0 = loadPdk(ids[0]);
const sp: Analysis = { type: "sp", scale: "dec", points: 10, start: 1e7, stop: 1e10, doNoise: false };

/** A lossy reactive T-network between two 50-ohm ports. */
const tNetwork: Circuit = {
  format: "latchworks.circuit/0",
  name: "rf_t_net",
  ground: "0",
  instances: [
    { id: "P1", port: 1, z0: 50, conn: { p: "a", n: "0" }, dc: 0 },
    { id: "P2", port: 2, z0: 50, conn: { p: "b", n: "0" }, dc: 0 },
    { id: "R1", passive: "r", conn: { p: "a", n: "m" }, value: 20 },
    { id: "C1", passive: "c", conn: { p: "m", n: "0" }, value: 2e-12 },
    { id: "R2", passive: "r", conn: { p: "m", n: "b" }, value: 30 },
  ],
  analyses: [sp],
};

test(`[${pdk0.id}] live .sp run -> rfResultToTouchstone -> parseTouchstone -> touchstoneToRfResult matches exactly`, () => {
  const res = runNetlist(buildNetlist(tNetwork, pdk0), pdk0);
  const plot = res.plots.find((p) => /sp/i.test(p.name))!;
  assert.ok(plot, "S-parameter plot");
  const rf = rfResultFromPlot(plot);
  assert.equal(rf.ports, 2);
  for (const format of ["RI", "MA", "DB"] as const) {
    const back = touchstoneToRfResult(parseTouchstone(rfResultToTouchstone(rf, { format })));
    assert.equal(back.freq.length, rf.freq.length);
    for (let k = 0; k < rf.freq.length; k++) {
      assert.ok(Math.abs(back.freq[k] - rf.freq[k]) <= 1e-9 * rf.freq[k]);
      for (let i = 0; i < 2; i++)
        for (let j = 0; j < 2; j++) {
          assert.ok(Math.abs(back.s[i][j].re[k] - rf.s[i][j].re[k]) < 1e-10, `${format} S${i + 1}${j + 1} re`);
          assert.ok(Math.abs(back.s[i][j].im[k] - rf.s[i][j].im[k]) < 1e-10, `${format} S${i + 1}${j + 1} im`);
        }
      assert.ok(Math.abs(back.metrics!.twoPort!.k[k] - rf.metrics!.twoPort!.k[k]) < 1e-6 * Math.max(1, rf.metrics!.twoPort!.k[k]));
      assert.ok(Math.abs(back.metrics!.zIn[0].re[k] - rf.metrics!.zIn[0].re[k]) < 1e-6);
    }
  }
  // Passive reciprocal network: S12 = S21, K > 1.
  for (let k = 0; k < rf.freq.length; k++) assert.ok(Math.abs(rf.s[0][1].re[k] - rf.s[1][0].re[k]) < 1e-9);
  assert.ok(Math.min(...rf.metrics!.twoPort!.k) > 1);
});

test(`[${pdk0.id}] the synthesized Touchstone .subckt reproduces the S-matrix in ngspice`, () => {
  const ref = rfResultFromPlot(runNetlist(buildNetlist(tNetwork, pdk0), pdk0).plots.find((p) => /sp/i.test(p.name))!);
  const sub = touchstoneToSpiceSubckt(parseTouchstone(rfResultToTouchstone(ref)), "t_net_model");
  const model: Circuit = {
    format: "latchworks.circuit/0",
    name: "rf_model",
    ground: "0",
    rawSubckts: [sub],
    instances: [
      { id: "P1", port: 1, z0: 50, conn: { p: "a", n: "0" }, dc: 0 },
      { id: "P2", port: 2, z0: 50, conn: { p: "b", n: "0" }, dc: 0 },
      { id: "XM", block: "t_net_model", nets: ["a", "b"] },
    ],
    analyses: [sp],
  };
  const got = rfResultFromPlot(runNetlist(buildNetlist(model, pdk0), pdk0).plots.find((p) => /sp/i.test(p.name))!);
  let err = 0;
  for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) for (let k = 0; k < ref.freq.length; k++) err = Math.max(err, Math.hypot(got.s[i][j].re[k] - ref.s[i][j].re[k], got.s[i][j].im[k] - ref.s[i][j].im[k]));
  assert.ok(err < 5e-3, `max |dS| ${err}`);
});

for (const id of ids) {
  test(`[${id}] schematic -> layout -> characterized .lib -> buildTapeoutBundle -> valid ZIP`, async () => {
    const pdk = loadPdk(id);
    const project: Project = { format: "latchworks.project/0", name: "tapeout", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
    const cell = inverterCell(pdk);
    project.cells.push(cell);
    const circuit = toCircuit(cell, { pdk, project }).circuit;
    const ports = ["in", "out", "vdd", "0"];
    const layout = generateLayoutFromCell(circuit, { pdk }, { ports, name: "inverter" });
    assert.deepEqual(runDrc(layout).map((v) => v.message), []);
    const lvs = runLvs(circuit, layout, { pdk });
    assert.equal(lvs.clean, true, lvs.summary);
    const pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports: ["in", "out", "vdd"] });
    const char = await characterizeLibertyNgspice({ pdk, cell: circuit, cellName: "inverter", layout, slews: SLEWS, loads: LOADS });

    // Caravel's harness supplies the pad ring and seal ring, so the bare core can pass (IHP's MPW needs them drawn: test/pad-ring.test.ts).
    const res = buildTapeoutBundle({
      shuttle: "caravel",
      pdk,
      layout,
      circuit,
      lvs,
      powerNets: ["vdd", "0"],
      liberty: char.library,
      pexSpice: pex.spice,
      caceYaml: toCaceYaml(cell, pdk),
      project: project.name,
      timestamp: new Date("2026-11-29T00:00:00Z"),
    });
    assert.equal(res.precheck.pass, true, res.precheck.summary);
    const files = unpackZip(res.zipBytes);
    const d = new TextDecoder();
    const gds = files["gds/inverter.gds"];
    assert.ok(validateGds(gds).ok);
    assert.equal(readGds(gds).cells[0].name, "inverter");
    const [macro] = parseLef(d.decode(files["lef/inverter.lef"]));
    assert.deepEqual(macro.pins.map((p) => p.name).sort(), ["0", "in", "out", "vdd"]);
    const lib = parseLiberty(d.decode(files["lib/inverter.lib"]));
    assert.equal(lib.cells[0].name, "inverter");
    assert.ok(lib.cells[0].area > 0, "area from the layout");
    assert.deepEqual(lib.cells[0].pins.find((p) => p.name === "out")!.timing[0].cellRise, char.library.cells[0].pins.find((p) => p.name === "out")!.timing[0].cellRise);
    assert.match(d.decode(files["spice/inverter.spice"]), /^\.subckt inverter in out vdd 0$/m);
    assert.match(d.decode(files["spice/inverter_pex.spice"]), /\.subckt/);
    assert.match(d.decode(files["cace/cace.yaml"]), /cace_format: 5\.2/);
    const html = d.decode(files["docs/datasheet.html"]);
    assert.match(html, /<title>inverter datasheet<\/title>/);
    assert.ok(html.includes(pdk.manifest.name));
    const manifest = JSON.parse(d.decode(files["manifest.json"]));
    assert.equal(manifest.pdk.id, pdk.id);
    assert.equal(manifest.precheck.pass, true);
    for (const f of manifest.files) assert.equal(f.sha256, sha256Hex(files[f.path]), f.path);
  });
}

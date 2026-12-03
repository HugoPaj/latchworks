// Pelgrom AVt from the PDK's mismatch models (core/mismatch-avt.ts, tools/measure-avt.ts),
// without the simulator: the sizes, the measuring netlist, the statistics, and how the value is
// kept in pdk.json. test/mismatch-avt-engine.test.ts compares the stored values with a fresh run.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { avtCandidates, avtCircuit, avtFrom, avtNetlist, avtSizes, gateVoltages, stdDev } from "../core/mismatch-avt.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { findDevice, type PdkDevice } from "../core/pdk.ts";
import { storedMatches, writeAvt, type AvtReport } from "../tools/measure-avt.ts";

const sky = loadPdk("sky130");
const ihp = loadPdk("ihp-sg13g2");

test("sizes: about 1, 4 and 16 µm², within limits; listed sizes give the nearest allowed pairs", () => {
  assert.deepEqual(avtSizes(findDevice(sky, "nfet_01v8")), [{ w: 1, l: 1 }, { w: 2, l: 2 }, { w: 4, l: 4 }]);
  const nvt = findDevice(sky, "nfet_03v3_nvt");
  const options = avtCandidates(nvt);
  assert.equal(options.length, 3);
  for (const list of options) for (const s of list) assert.ok(nvt.params.w.choices!.includes(s.w) && nvt.params.l.choices!.includes(s.l), "only allowed sizes");
  assert.ok(options[0].length > 1, "alternatives when a size cannot be simulated");
});

test("the measuring circuit: diode-connected copies at a constant current per square, both polarities", () => {
  const n = avtCircuit(findDevice(sky, "nfet_01v8"), { w: 2, l: 1 }, 3);
  assert.equal(n.instances.length, 6);
  assert.deepEqual(n.instances[0], { id: "M0", device: "nfet_01v8", conn: { d: "g0", g: "g0", s: "0", b: "0" }, params: { w: 2, l: 1 } });
  assert.deepEqual(n.instances[1], { id: "I0", source: "current", conn: { p: "0", n: "g0" }, dc: 200e-9 }, "current into the n-channel drain");
  const p = avtCircuit(findDevice(sky, "pfet_01v8"), { w: 1, l: 1 }, 1);
  assert.deepEqual((p.instances[1] as { conn: unknown }).conn, { p: "g0", n: "0" }, "and out of the p-channel one");
});

test("the netlist uses the Monte Carlo models, plus the package's switches that turn device mismatch on", () => {
  const sk = avtNetlist(sky, findDevice(sky, "nfet_01v8"), { w: 1, l: 1 }, 7, 2);
  assert.match(sk, /mc_mm_switch=1/);
  assert.match(sk, /seed=7/);
  const ih = avtNetlist(ihp, findDevice(ihp, "sg13_hv_nmos"), { w: 1, l: 1 }, 1, 2);
  assert.match(ih, /cornerMOSlv\.lib" mos_tt_mismatch/);
  assert.match(ih, /cornerMOShv\.lib" mos_tt_mismatch/);
  assert.match(ih, /sg13_hv_nmos w=1u .*mm_ok=1$/m);
  assert.doesNotMatch(ih, /mos_tt_stat/);
});

test("statistics: σ·√(WL) per size, the Pelgrom check, and models without mismatch", () => {
  const plot = { variables: [{ name: "v(g0)" }, { name: "v(g1)" }, { name: "i(i0)" }], data: [[-0.5], [-0.52], [1e-7]] };
  assert.deepEqual(gateVoltages(plot, 2), [0.5, 0.52]);
  assert.ok(Math.abs(stdDev([1, 2, 3]) - 1) < 1e-12);
  const dev = findDevice(sky, "nfet_01v8");
  const spread = (sigma: number) => [0.5 - sigma, 0.5 + sigma];
  // σ of two samples ±s is s·√2.
  const good = avtFrom(dev, [{ size: { w: 1, l: 1 }, vgs: spread(5e-3 / Math.SQRT2) }, { size: { w: 4, l: 4 }, vgs: spread(1.25e-3 / Math.SQRT2) }], "how");
  assert.equal(good.avt, 5);
  assert.equal(good.pelgrom, true);
  assert.ok(good.spread < 1e-9);
  const bad = avtFrom(dev, [{ size: { w: 1, l: 1 }, vgs: spread(5e-3 / Math.SQRT2) }, { size: { w: 4, l: 4 }, vgs: spread(5e-3 / Math.SQRT2) }], "how");
  assert.equal(bad.pelgrom, false, "σ that does not fall with area is not Pelgrom");
  const none = avtFrom(dev, [{ size: { w: 1, l: 1 }, vgs: [0.5, 0.5] }, { size: { w: 2, l: 2 }, vgs: [0.5, 0.5] }], "how");
  assert.equal(none.avt, null, "no spread: the models carry no mismatch");
});

test("kept in pdk.json: written after the device's kind, replaced, and removed when it should not be there", () => {
  const text = '{\n  "devices": [\n    {\n      "id": "a",\n      "kind": "nmos",\n      "label": "A"\n    },\n    {\n      "id": "b",\n      "kind": "pmos",\n      "mismatch": {"avt":1},\n      "label": "B"\n    }\n  ]\n}\n';
  const dev = (id: string) => ({ id, kind: "nmos", params: {} }) as unknown as PdkDevice;
  const row = (id: string, avt: number | null, keep: boolean) => ({ ...avtFrom(dev(id), [], "m"), avt, keep, stored: null, why: "", pelgrom: keep, sizes: [{ w: 1, l: 1, sigma: 0, avt: avt ?? 0, vgs: 0 }] });
  const report: AvtReport = { pdk: "x", results: [row("a", 4.2, true), row("b", null, false)], errors: [] };
  const out = writeAvt(text, report);
  const parsed = JSON.parse(out);
  assert.deepEqual(parsed.devices[0].mismatch, { avt: 4.2, measured: "m; 4.20–4.20 mV·µm across the sizes" });
  assert.equal(parsed.devices[1].mismatch, undefined, "a value the models do not support is taken out");
  assert.equal(writeAvt(out, report), out, "writing again changes nothing");
  assert.equal(out.split("\n").length, text.split("\n").length, "one line per device, the rest of the file untouched");
  assert.equal(storedMatches({ ...report, results: [{ ...report.results[0], stored: 4.3 }, report.results[1]] }), true);
  assert.equal(storedMatches({ ...report, results: [{ ...report.results[0], stored: 5 }, report.results[1]] }), false);
});

test("every bundled package: each transistor with a stored AVt says how it was measured", () => {
  for (const id of ["sky130", "gf180mcu", "ihp-sg13g2"]) {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "pdks", id, "pdk.json"), "utf8"));
    const mos = pkg.devices.filter((d: { kind: string }) => d.kind === "nmos" || d.kind === "pmos");
    const stored = mos.filter((d: { mismatch?: unknown }) => d.mismatch);
    assert.ok(stored.length >= 4, `${id}: measured values stored`);
    for (const d of stored) {
      assert.ok(d.mismatch.avt > 1 && d.mismatch.avt < 20, `${id} ${d.id}: ${d.mismatch.avt} mV·µm`);
      assert.match(d.mismatch.measured, /Monte Carlo .* mismatch models.*across the sizes/);
    }
  }
});

// Fixes from taking a SKY130 beta-multiplier current reference through MCP, the PVT matrix, Monte
// Carlo, a matched layout, every sign-off deck and Magic's extraction: the supply ramp left a load
// source on the output up while the supply rose (a forward-biased drain the lint called an error),
// the start-up's sense switch was read as a mirror copy, a spec could not name a source's current
// as i(VL), a load's negative "Supply current" failed with no word why, a Monte Carlo matrix
// reported one random run as typical, and Magic's resistance pass crashed on NMOS dummy fingers.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject } from "../core/agent-ops.ts";
import { runAnalogLint } from "../core/analog-lint.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Measurement } from "../core/model/types.ts";
import { buildNetlist } from "../core/netlist.ts";
import { xschemAnalyses } from "../core/model/xschem.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { measureAll, sourceCurrentNames, sourceSignNote, summarise, type RunResult } from "../app/src/model/specs.ts";
import { betaMultiplierProject } from "./dogfood-beta-multiplier-fixture.ts";

const pdk = loadPdk("sky130");

const netlistOf = (extra: Parameters<typeof betaMultiplierProject>[0] = [], sim: Record<string, unknown> = { tran: true, stop: 2e-5, step: 1e-8, op: true, rampSupplies: 5e-6 }) => {
  const project = betaMultiplierProject(extra);
  const cell = { ...project.cells[0], sim: { ...project.cells[0].sim, ...sim } };
  return buildNetlist(toCircuit(cell, { pdk, project }).circuit, pdk);
};

test("a power-up ramps every DC source with the supply; waveforms, a 0 V source and other analyses keep theirs", () => {
  const extra = [
    { op: "add_part", kind: "vsource", name: "VCK", props: { pulse: { v1: 0, v2: 1.8, delay: 1e-6, rise: 1e-9, fall: 1e-9, width: 1e-6, period: 2e-6 } }, connections: { p: "ck", n: "0" } },
    { op: "add_part", kind: "vsource", name: "VM", props: { dc: 0 }, connections: { p: "a", n: "0" } },
    { op: "add_part", kind: "isource", name: "IB", props: { dc: "2u" }, connections: { p: "vdd", n: "b" } },
  ] as Parameters<typeof betaMultiplierProject>[0];
  const net = netlistOf(extra);
  assert.match(net, /^Vsupply_core vdd 0 dc 1\.8 pwl\(0 0 0\.000005 1\.8\)$/m);
  assert.match(net, /^VVL iout 0 dc 0\.9 pwl\(0 0 0\.000005 0\.9\)$/m, "the load source rises with the supply");
  assert.match(net, /^IIB vdd b dc 0\.000002 pwl\(0 0 0\.000005 0\.000002\)$/m);
  assert.match(net, /^VVCK ck 0 pulse\(/m);
  assert.match(net, /^VVM a 0 dc 0$/m);
  assert.match(netlistOf([], { tran: true, stop: 2e-5, step: 1e-8, op: true }), /^VVL iout 0 dc 0\.9$/m, "no ramp, no change");
  // A supply source of the cell's own ramps too (the automatic one is then left out).
  const own = netlistOf([{ op: "add_part", kind: "vsource", name: "VDD", props: { dc: 1.8 }, connections: { p: "vdd", n: "0" } }] as Parameters<typeof betaMultiplierProject>[0]);
  assert.match(own, /^VVDD vdd 0 dc 1\.8 pwl\(0 0 0\.000005 1\.8\)$/m);
  assert.doesNotMatch(own, /^Vsupply_core/m);
});

test("the start-up's sense switch is not a mirror copy; a real mirror with mixed lengths still is", () => {
  const project = betaMultiplierProject();
  const lint = runAnalogLint({ circuit: toCircuit(project.cells[0], { pdk, project }).circuit, pdk });
  assert.equal(lint.findings.find((f) => f.rule === "mirror-l"), undefined, JSON.stringify(lint.findings.map((f) => f.message)));
  const mixed = patchProject(project, "top", [{ op: "set_params", name: "MP3", params: { l: 2 } }], pdk);
  const lint2 = runAnalogLint({ circuit: toCircuit(mixed.cell, { pdk, project: mixed.project }).circuit, pdk });
  assert.deepEqual(lint2.findings.find((f) => f.rule === "mirror-l")?.devices, ["MP1", "MP2", "MP3"]);
});

test("a spec names a source's current as i(<source>); a load's negative supply current says why it fails", () => {
  const sources = { vl: { p: "iout", n: "0" }, supply_core: { p: "vdd", n: "0" } };
  assert.equal(sourceCurrentNames("i(VL)", sources), "i(vvl)");
  assert.equal(sourceCurrentNames("=vmax(i(VL))*2+i(core)", sources), "=vmax(i(vvl))*2+i(vsupply_core)");
  assert.equal(sourceCurrentNames("i(vdd)", sources), "i(vsupply_core)");
  assert.equal(sourceCurrentNames("i(vvl)", sources), "i(vvl)", "the result's own name is kept");
  assert.equal(sourceCurrentNames("i(nowhere)", sources), "i(nowhere)");
  const op = new Map([["i(vvl)", 8.2e-6], ["i(vsupply_core)", -2.9e-5], ["v(iout)", 0.9], ["v(vdd)", 1.8]]);
  const m = (x: Partial<Measurement>): Measurement => ({ id: x.name!, name: x.name!, analysis: "op", kind: "op", ...x });
  const specs = [m({ name: "Iout", signal: "i(VL)", min: 5e-6 }), m({ name: "Iload", kind: "current", signal: "VL", min: 5e-6, max: 15e-6 }), m({ name: "Idd", kind: "current", signal: "core", max: 5e-5 })];
  const got = measureAll(specs, { sets: [], op, sources });
  assert.equal(got.Iout.value, 8.2e-6);
  assert.equal(got.Iload.value, -8.2e-6);
  assert.match(sourceSignNote(specs[1], got.Iload.value) ?? "", /VL takes current in.*negative values.*i\(VL\)/);
  assert.equal(sourceSignNote(specs[2], got.Idd.value), null, "a supply that delivers needs no note");
  assert.equal(sourceSignNote({ ...specs[1], min: 10e-6 }, got.Iload.value), null, "no note when the magnitude fails too");
  // A load's power: negative limits, nothing about measuring a current.
  const power = sourceSignNote({ ...specs[1], kind: "power", min: 1e-6, max: 1e-4 }, -1e-5) ?? "";
  assert.match(power, /VL takes power in.*negative values\.$/);
  assert.doesNotMatch(power, /i\(VL\)/);
});

test("transient noise on a supply that ramps is refused, the cell's own supply source too; xschem export lists the ramp as left out", () => {
  const ownVdd = [{ op: "add_part", kind: "vsource", name: "VDD", props: { dc: 1.8 }, connections: { p: "vdd", n: "0" } }] as Parameters<typeof betaMultiplierProject>[0];
  const ramped = { tran: true, stop: 2e-5, step: 1e-8, op: true, rampSupplies: 5e-6 };
  const noise = (source: string) => ({ tranNoise: { on: true, source, density: 1e-8, fmax: 1e8 } });
  assert.throws(() => netlistOf(ownVdd, { ...ramped, ...noise("VDD") }), /VDD: transient noise cannot ride on a supply that ramps up/);
  assert.throws(() => netlistOf([], { ...ramped, ...noise("supply_core") }), /transient noise cannot ride on a supply that ramps up/);
  // On a bias source it keeps the source's level (no ramp), as before.
  assert.match(netlistOf([], { ...ramped, ...noise("VL") }), /^VVL iout 0 dc 0\.9 trnoise\(/m);
  const project = betaMultiplierProject();
  const cell = { ...project.cells[0], sim: { ...project.cells[0].sim, ...ramped, ...noise("VL") } };
  const { notExported } = xschemAnalyses(cell, { pdk, project });
  assert.ok(notExported.some((n) => /^the supply ramp .*start at their DC level$/.test(n)), notExported.join("; "));
  assert.ok(notExported.some((n) => /transient noise on VL/.test(n)), notExported.join("; "));
});

test("a Monte Carlo matrix's typical value is the median of its runs, not run 1", () => {
  const ms: Measurement[] = [{ id: "i", name: "I", analysis: "op", kind: "op", signal: "i(vl)", min: 0 }];
  const run = (i: number, v: number, extra: Partial<RunResult> = {}): RunResult => ({ key: `tt|27|nom|${i}`, label: `run ${i + 1}`, corner: "tt", temperature: 27, supply: "nom", supplyVolts: 1.8, sub: { kind: "mc", label: `run ${i + 1}`, value: i + 1 }, nominal: i === 0, status: "ok", values: { i: v }, ...extra });
  const runs = [run(0, 12), run(1, 9), run(2, 10), run(3, 8), run(4, 11), run(5, 30, { corner: "ss", nominal: false })];
  assert.equal(summarise(ms, runs).rows[0].typ, 10, "the median of the typical condition's five runs");
  // Without Monte Carlo the typical run's own value.
  const plain = [{ ...run(0, 12), sub: undefined }, { ...run(1, 9), sub: undefined, nominal: false, corner: "ss" }];
  assert.equal(summarise(ms, plain).rows[0].typ, 12);
});

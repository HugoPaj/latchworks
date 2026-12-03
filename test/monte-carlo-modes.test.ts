// Monte Carlo modes without the simulator: what each bundled package's netlist reads in each mode
// (process and mismatch, mismatch only, process only), for the base models and every model set;
// per-device switches (IHP's mm_ok); which corner a mode keeps; single-mode packages; the custom
// PDK check; and the settings check. test/monte-carlo-engine.test.ts runs the modes on ngspice.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildNetlist, monteCarloCorner, type Circuit } from "../core/netlist.ts";
import { loadPdk, modelsDir } from "../core/pdk-node.ts";
import { defaultMonteCarloMode, modelSetLines, monteCarloMode, monteCarloModes, type MonteCarloMode, type Pdk } from "../core/pdk.ts";
import { validateCustomPdk } from "../core/pdk-migrate.ts";
import { simProblems } from "../core/model/analyses.ts";
import type { Cell, SimSettings } from "../core/model/types.ts";
import { inverterCell } from "../app/src/model/examples.ts";

const sky = loadPdk("sky130");
const gf = loadPdk("gf180mcu");
const ihp = loadPdk("ihp-sg13g2");
const MODES: MonteCarloMode[] = ["both", "mismatch", "process"];

/** One instance of each listed device, each on its own nets. */
function circuitOf(pdk: Pdk, devices: string[]): Circuit {
  return {
    format: "latchworks.circuit/0",
    name: "mc",
    ground: "0",
    analyses: [{ type: "op" }],
    instances: devices.map((device, i) => {
      const dev = pdk.devices.find((d) => d.id === device)!;
      assert.ok(dev, `${pdk.id} has ${device}`);
      return { id: `X${i}`, device, conn: Object.fromEntries(dev.pins.map((p) => [p.name, `n${i}_${p.name}`])), params: {} };
    }),
  };
}

const netlist = (pdk: Pdk, devices: string[], mode?: MonteCarloMode, corner?: string) =>
  buildNetlist(circuitOf(pdk, devices), pdk, { ...(corner ? { corner } : {}), monteCarlo: { seed: 3, ...(mode ? { mode } : {}) } });

/** The model lines of a netlist (.lib, .include, .param), in order. */
const modelLinesOf = (nl: string) => nl.split("\n").filter((l) => /^\.(lib|include|param)\b/i.test(l));

/** No file or section is read twice: a second copy of a nominal library would redefine its models. */
function assertNoDuplicateModels(nl: string, what: string) {
  const reads = nl.split("\n").filter((l) => /^\.(lib|include)\b/i.test(l));
  assert.equal(new Set(reads).size, reads.length, `${what}: every library read once\n${reads.join("\n")}`);
}

test("every bundled package offers the three modes; SKY130 defaults to mismatch only, the others to both", () => {
  for (const pdk of [sky, gf, ihp]) assert.deepEqual(monteCarloModes(pdk), MODES, pdk.id);
  assert.equal(defaultMonteCarloMode(sky), "mismatch");
  assert.equal(defaultMonteCarloMode(gf), "both");
  assert.equal(defaultMonteCarloMode(ihp), "both");
  assert.match(monteCarloMode(sky, "process")!.note!, /characterized/);
  assert.match(monteCarloMode(sky, "both")!.note!, /Mismatch only/);
  assert.equal(monteCarloMode(sky, "mismatch")!.note, undefined);
});

test("a run without a mode uses the package's default, and the header names it", () => {
  const nl = netlist(ihp, ["sg13_lv_nmos"]);
  assert.match(nl.split("\n")[0], /monte carlo seed 3, both/);
  assert.equal(nl, netlist(ihp, ["sg13_lv_nmos"], "both"));
  assert.equal(netlist(sky, ["nfet_01v8"]), netlist(sky, ["nfet_01v8"], "mismatch"));
});

test("SKY130: process reads the foundry's mc library, mismatch switches the corner's mismatch on", () => {
  const devices = ["nfet_01v8", "nfet_g5v0d10v5", "res_high_po", "cap_mim_m3_1"];
  const both = modelLinesOf(netlist(sky, devices, "both"));
  assert.ok(both.some((l) => /mc_mm_switch=1 mc_pr_switch=1/.test(l)), "both: process and mismatch switches on");
  assert.ok(both.some((l) => /parameters\/critical\.spice/.test(l)) && both.some((l) => /parameters\/montecarlo\.spice/.test(l)));
  assert.ok(both.some((l) => /__mismatch\.corner\.spice/.test(l)), "the mismatch slopes come with the corner's mismatch files");
  assert.ok(!both.some((l) => /__tt\.corner\.spice|__tt\.pm3/.test(l)), "no corner model is read beside the mc ones");
  const process = modelLinesOf(netlist(sky, devices, "process"));
  assert.ok(process.some((l) => /mc_mm_switch=0 mc_pr_switch=1/.test(l)), "process: mismatch off");
  const mismatch = modelLinesOf(netlist(sky, devices, "mismatch", "ff"));
  assert.ok(!mismatch.some((l) => /montecarlo\.spice/.test(l)), "mismatch: the corner's models");
  assert.ok(mismatch.some((l) => /mc_mm_switch=1/.test(l)) && !mismatch.some((l) => /mc_mm_switch=0/.test(l)));
  assert.ok(mismatch.some((l) => /__ff\.corner\.spice|\bff\b/.test(l)), "at the selected corner");
  for (const m of MODES) assertNoDuplicateModels(netlist(sky, devices, m), `sky130 ${m}`);
});

test("GF180MCU: statistical sections for MOS, resistors, MIM and bipolars; mismatch keeps the corner", () => {
  const devices = ["nfet_03v3", "ppolyf_u", "cap_mim_2f0_m4m5_noshield", "pnp_10p00x10p00"];
  const both = modelLinesOf(netlist(gf, devices, "both"));
  assert.ok(both.some((l) => /sw_stat_global=1 sw_stat_mismatch=1/.test(l)));
  for (const section of ["statistical", "res_statistical", "mimcap_statistical", "bjt_statistical"]) assert.ok(both.some((l) => new RegExp(`sm141064\\.spice"? ${section}$`).test(l)), `both reads ${section}`);
  assert.ok(!both.some((l) => /sm141064\.spice"? (typical|res_typical|mimcap_typical|bjt_typical)$/.test(l)), "and no typical section beside it");
  const process = modelLinesOf(netlist(gf, devices, "process"));
  assert.ok(process.some((l) => /sw_stat_global=1 sw_stat_mismatch=0/.test(l)));
  const mismatch = modelLinesOf(netlist(gf, devices, "mismatch", "ss"));
  assert.ok(mismatch.some((l) => /sw_stat_global=0 sw_stat_mismatch=1/.test(l)));
  assert.ok(mismatch.some((l) => /sm141064\.spice"? ss$/.test(l)), "mismatch at the selected corner");
  assert.ok(!mismatch.some((l) => /statistical$/.test(l)));
  for (const m of MODES) assertNoDuplicateModels(netlist(gf, devices, m), `gf180mcu ${m}`);
});

test("IHP SG13G2: one statistical library per device family, mm_ok=1 on the devices that need it", () => {
  const devices = ["sg13_lv_nmos", "sg13_hv_pmos", "rppd", "cap_cmim", "npn13G2"];
  const both = netlist(ihp, devices, "both");
  const lines = modelLinesOf(both);
  for (const f of ["sg13g2_moslv_stat.lib", "sg13g2_moslv_mod_mismatch.lib", "sg13g2_moshv_stat.lib", "sg13g2_moshv_mod_mismatch.lib", "capacitors_stat.lib", "capacitors_mod_mismatch.lib", "sg13g2_hbt_stat.lib"]) {
    assert.ok(lines.some((l) => l.includes(f)), `both reads ${f}`);
  }
  assert.ok(lines.some((l) => /cornerRES\.lib"? res_stat_mismatch$/.test(l)));
  assert.ok(!lines.some((l) => /mos_tt\b(?!_)|mos_tt_stat|sg13g2_moslv_mod\.lib/.test(l)), "no nominal or process-only MOS library beside it");
  assert.match(both, /^XX0 .* sg13_lv_nmos .*mm_ok=1$/m);
  assert.match(both, /^XX1 .* sg13_hv_pmos .*mm_ok=1$/m);
  const process = netlist(ihp, devices, "process");
  assert.ok(modelLinesOf(process).some((l) => /cornerMOSlv\.lib"? mos_tt_stat$/.test(l)));
  assert.ok(modelLinesOf(process).some((l) => /cornerRES\.lib"? res_stat$/.test(l)));
  assert.doesNotMatch(process, /mm_ok=1/, "process: mismatch stays off");
  const mismatch = netlist(ihp, devices, "mismatch", "ff");
  assert.ok(modelLinesOf(mismatch).some((l) => /cornerMOSlv\.lib"? mos_ff_mismatch$/.test(l)));
  assert.ok(modelLinesOf(mismatch).some((l) => /cornerRES\.lib"? res_bcs_mismatch$/.test(l)), "fast corner: best-case resistors");
  assert.match(mismatch, /sg13_lv_nmos .*mm_ok=1/);
  for (const m of MODES) assertNoDuplicateModels(netlist(ihp, devices, m), `ihp ${m}`);
});

test("IHP SG13G2: the per-device switch reaches devices inside extracted (PEX) subcircuits, once", () => {
  const c = circuitOf(ihp, ["sg13_lv_nmos"]);
  c.rawSubckts = ["* latchworks-devices: sg13_lv_nmos\n.subckt amp_pex a b\nXM1 a b 0 0 sg13_lv_nmos w=1u l=1u\n.ends amp_pex"];
  const nl = buildNetlist(c, ihp, { monteCarlo: { seed: 1, mode: "mismatch" } });
  assert.match(nl, /^XM1 a b 0 0 sg13_lv_nmos w=1u l=1u mm_ok=1$/m);
  assert.equal(nl.match(/mm_ok=1/g)!.length, 2, "the extracted device and the top-level one");
  assert.doesNotMatch(buildNetlist(c, ihp, {}), /mm_ok/, "not outside Monte Carlo");
});

test("IHP SG13G2: the both mode's nominal parameters are the foundry's own _stat section", { skip: existsSync(modelsDir(ihp)) ? false : "models not installed" }, () => {
  const lib = readFileSync(join(modelsDir(ihp), "cornerMOSlv.lib"), "utf8");
  const section = lib.slice(lib.indexOf(".LIB mos_tt_stat"), lib.indexOf(".ENDL mos_tt_stat"));
  const params = [...section.matchAll(/^\s*\.param\s+(\S+?)\s*=\s*(\S+)/gim)].map((m) => `${m[1]}=${m[2]}`);
  assert.ok(params.length > 10, "the foundry section lists its parameters");
  const ours = monteCarloMode(ihp, "both")!.lines!.join("\n").replace(/\s+/g, "");
  for (const p of params) assert.ok(ours.includes(p.replace(/\s+/g, "")), `both sets ${p}`);
});

test("model sets: each mode reads the set's statistical lines; a set without them reads its corner", () => {
  const set = (pdk: Pdk, device: string, mode?: MonteCarloMode, corner = "tt") => modelSetLines(pdk, [device], corner, mode).join("\n");
  assert.match(set(ihp, "rppd", "process"), /res_stat$/m);
  assert.match(set(ihp, "rppd", "mismatch", "ss"), /res_wcs_mismatch$/m);
  assert.match(set(ihp, "rppd"), /res_typ$/m, "no Monte Carlo: the corner's section");
  assert.match(set(gf, "ppolyf_u", "both", "typical"), /res_statistical$/m);
  assert.match(set(gf, "ppolyf_u", "mismatch", "typical"), /res_typical$/m, "GF180MCU resistors have no mismatch: the corner's section");
});

test("which corner a mode uses: mismatch keeps it, process and both draw around typical", () => {
  assert.equal(monteCarloCorner(ihp, "ff", "mismatch"), "ff");
  assert.equal(monteCarloCorner(ihp, "ff", "process"), ihp.simulator.ngspice.defaultCorner);
  assert.equal(monteCarloCorner(ihp, "ff", "both"), ihp.simulator.ngspice.defaultCorner);
  assert.equal(monteCarloCorner(gf, "ss", "mismatch"), "ss");
  assert.equal(monteCarloCorner(sky, "ff", "process"), sky.simulator.ngspice.defaultCorner);
  assert.throws(() => monteCarloCorner(ihp, "nope", "both"), /no corner/);
});

/** A bundled package with its Monte Carlo setup replaced. */
function withMc(pdk: Pdk, monteCarlo: unknown): Pdk {
  return { ...pdk, simulator: { ...pdk.simulator, ngspice: { ...pdk.simulator.ngspice, monteCarlo: monteCarlo as Pdk["simulator"]["ngspice"]["monteCarlo"], modelSets: {} } } };
}

test("a single-mode package (no modes) answers every mode with its one setup", () => {
  const legacy = withMc(ihp, { varies: "process", lines: [".lib stat.lib mc"] });
  assert.deepEqual(monteCarloModes(legacy), ["both"]);
  for (const m of MODES) assert.deepEqual(monteCarloMode(legacy, m), { varies: "process", lines: [".lib stat.lib mc"] });
  const none = withMc(ihp, undefined);
  assert.deepEqual(monteCarloModes(none), []);
  assert.throws(() => buildNetlist(circuitOf(ihp, ["sg13_lv_nmos"]), none, { monteCarlo: { seed: 1 } }), /do not describe manufacturing variation/);
  const onlyMismatch = withMc(ihp, { varies: "x", modes: { mismatch: { varies: "mismatch", corners: { tt: [".lib m.lib tt"] } } } });
  assert.equal(defaultMonteCarloMode(onlyMismatch), "mismatch", "the only mode offered");
  assert.throws(() => monteCarloCorner(onlyMismatch, "tt", "process"), /Pick another Monte Carlo mode/);
});

test("the settings check: a mode the package does not offer is a problem that names the ones it does", () => {
  const sim: SimSettings = { tran: false, stop: 1e-9, step: 1e-12, op: true, mc: { on: true, runs: 10, seed: 1, mode: "process" } };
  const cell: Cell = { ...inverterCell(ihp), sim };
  const only = withMc(ihp, { varies: "x", modes: { mismatch: { varies: "mismatch" } } });
  const problems = simProblems(cell, only).filter((p) => p.tab === "mc");
  assert.equal(problems.length, 1);
  assert.match(problems[0].message, /cannot vary "process only"\. Pick one of: mismatch only\./);
  assert.deepEqual(simProblems(cell, ihp).filter((p) => p.tab === "mc"), []);
  const saved: Cell = { ...cell, sim: { ...sim, mc: { on: true, runs: 10, seed: 1 } } };
  assert.deepEqual(simProblems(saved, ihp).filter((p) => p.tab === "mc"), [], "a saved project without a mode is fine");
});

test("custom PDK check: modes, per-device text, notes, the default mode and model-set statistics", () => {
  const base = JSON.parse(readFileSync(new URL("../pdks/ihp-sg13g2/pdk.json", import.meta.url), "utf8"));
  const check = (edit: (d: any) => void) => {
    const d = structuredClone(base);
    edit(d);
    const r = validateCustomPdk(d);
    return r.ok ? [] : r.errors;
  };
  assert.deepEqual(check(() => {}), [], "the bundled package passes");
  assert.ok(check((d) => (d.simulator.ngspice.monteCarlo.modes.wild = { varies: "x" })).some((e) => /"wild" is not a Monte Carlo mode/.test(e)));
  assert.ok(check((d) => delete d.simulator.ngspice.monteCarlo.modes.both.varies).some((e) => /modes\.both: \{ varies/.test(e)));
  assert.ok(check((d) => (d.simulator.ngspice.monteCarlo.modes.both.deviceParams = { sg13_lv_nmos: 1 })).some((e) => /deviceParams/.test(e)));
  assert.ok(check((d) => (d.simulator.ngspice.monteCarlo.modes.both.note = 5)).some((e) => /note/.test(e)));
  assert.ok(check((d) => (d.simulator.ngspice.monteCarlo.defaultMode = "nope")).some((e) => /defaultMode/.test(e)));
  assert.ok(check((d) => (d.simulator.ngspice.modelSets.res.monteCarlo.both.lines = [".control"])).length > 0, "no control blocks in statistical lines");
  assert.ok(check((d) => (d.simulator.ngspice.modelSets.res.monteCarlo.other = {})).some((e) => /"other" is not a Monte Carlo mode/.test(e)));
});

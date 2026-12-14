// Step 9: a digital macro's ground isolated in deep N-well (the package's `layout.stdCells.isolation`)
// and the fast event-driven XSPICE model of a mapped netlist (`core/digital-cosim.ts`), run for real
// in ngspice when it is installed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adderJson, CFG, LIB_TT, randomDesign, setup, TIMING } from "./digital-fixture.ts";
import { hardenDigitalBlock, type HardenOptions } from "../core/digital-harden.ts";
import { emitXspiceDigitalSubckt, evalLibertyBool, libertyBoolVars, libertyTruthTable, parseLibertyBool } from "../core/digital-cosim.ts";
import { checkMacroBehavioralSim, checkMacroXspiceModel, importHardenedMacro, macroGroundDomainProblem } from "../core/digital-macro.ts";
import { parseYosysJsonNetlist, type PnrContext } from "../core/digital-pnr.ts";
import type { StaNetlist } from "../core/digital-sta.ts";
import { runDrc } from "../core/layout-drc.ts";
import { extractLayout } from "../core/layout-extract.ts";
import { flattenLayout } from "../core/layout-spatial.ts";
import { layoutToGds } from "../core/layout-gds.ts";
import { readGds } from "../core/gds.ts";
import { parseLef, parseLiberty } from "../core/macro-char.ts";
import type { PdkIsolationConfig, PdkStdCellConfig } from "../core/pdk.ts";
import type { LayoutCell } from "../core/layout-types.ts";
import { findNgspice } from "../core/ngspice.ts";
import { spicePorts } from "../core/model/cell-views.ts";

// ---------- deep-N-well isolation ----------

const ISO: PdkIsolationConfig = { dnwellGds: [64, 18], pwellGds: [122, 16], dnwellEnclosureNm: 3000, nwellRingWidthNm: 2000, nwellRingOverlapNm: 400, outerSubRingWidthNm: 600, dnwellSpacingNm: 6300 };

function isoContext(iso: PdkIsolationConfig | undefined): PnrContext {
  const { ctx, pdk } = setup();
  const config: PdkStdCellConfig = { ...CFG, ...(iso ? { isolation: iso } : {}) };
  return { ...ctx, pdk: { ...pdk, layout: { ...pdk.layout!, stdCells: config } }, lib: { ...ctx.lib, config } };
}

const hardenOpts = (context: PnrContext, extra: Partial<HardenOptions> = {}): HardenOptions => ({
  netlist: adderJson(),
  context,
  timing: TIMING,
  floorplan: { widthUm: 75, heightUm: 35, pins: [{ name: "clk", side: "S" as const, offsetUm: 30 }] },
  clock: { maxFanout: 4 },
  cellLef: setup().lef,
  liberty: LIB_TT,
  toolchain: { appVersion: "test" },
  ...extra,
});

let isolated: ReturnType<typeof hardenDigitalBlock> | null = null;
const hardenIsolated = () => (isolated ??= hardenDigitalBlock(hardenOpts(isoContext(ISO), { isolateGround: { parentGroundNet: "AGND" }, xspice: true })));

test("isolateGround: deep N-well and P-well in the GDS, a sealing N-well ring DRC-clean and joined to the supply, the manifest records it", () => {
  const r = hardenIsolated();
  assert.ok(r.ok, JSON.stringify(r.error));
  const m = r.macro!;
  assert.ok(r.steps.some((s) => s.step === "isolation"));
  // manifest
  assert.equal(m.manifest.groundNet, "VGND");
  assert.deepEqual(m.manifest.isolatedGround?.dnwellTieNet, "VPWR");
  assert.equal(m.manifest.isolatedGround?.parentGroundNet, "AGND");
  assert.ok(m.manifest.isolatedGround!.ringHaloUm > ISO.dnwellEnclosureNm / 1000, "the rings reach past the deep N-well's enclosure");
  // the outline grew by the rings on every side, and the halo keeps the deep N-well's spacing
  const die = r.design.floorplan.die;
  const [, , w, h] = m.manifest.bboxUm;
  assert.ok(Math.abs(w - ((die.x2 - die.x1) / 1000 + 2 * m.manifest.isolatedGround!.ringHaloUm)) < 0.01, `${w}`);
  assert.ok(h > (die.y2 - die.y1) / 1000);
  const dnwToEdge = m.manifest.isolatedGround!.ringHaloUm - ISO.dnwellEnclosureNm / 1000;
  assert.ok(m.manifest.nwellHaloUm + dnwToEdge >= ISO.dnwellSpacingNm! / 1000 - 1e-9);
  assert.ok(m.manifest.nwellHaloUm >= CFG.nwellHaloNm / 1000);
  // GDS: the deep N-well encloses the die by the declared enclosure, the P-well marker inside the ring
  const top = readGds(m.files.gds).cells.find((c) => c.name === m.manifest.cellName)!;
  const dnw = (top.boxes ?? []).filter((b) => b.layer === 64 && b.datatype === 18);
  assert.equal(dnw.length, 1);
  assert.deepEqual([dnw[0].x1, dnw[0].y1, dnw[0].x2, dnw[0].y2], [die.x1 - 3000, die.y1 - 3000, die.x2 + 3000, die.y2 + 3000]);
  const pw = (top.boxes ?? []).filter((b) => b.layer === 122 && b.datatype === 16);
  assert.deepEqual([pw[0].x1, pw[0].y1, pw[0].x2, pw[0].y2], [die.x1 - 2600, die.y1 - 2600, die.x2 + 2600, die.y2 + 2600]);
  // the ring: N-well straddling the deep N-well's edge, N+ tap diffusion, contacts and metal 1
  const nw = m.layout.shapes.filter((s) => s.layer === "NWELL" && s.role === "well");
  assert.equal(nw.length, 4);
  assert.ok(Math.min(...nw.map((s) => s.x1)) < dnw[0].x1 && Math.max(...nw.map((s) => s.x2)) > dnw[0].x2);
  assert.ok(m.layout.shapes.some((s) => s.layer === "DIFF" && s.role === "guard" && s.net === "VPWR"));
  assert.ok(m.layout.shapes.filter((s) => s.layer === "CONT" && s.net === "VPWR").length >= 8);
  assert.ok(m.layout.shapes.some((s) => s.layer === "DIFF" && s.role === "guard" && s.net === "AGND"), "the substrate ring on the parent's ground");
  // built-in DRC clean, no shorts, the ring on the supply's net (joined to its strap, no open)
  assert.deepEqual(runDrc(m.layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
  const ex = extractLayout(flattenLayout(m.layout), setup().pdk);
  assert.deepEqual(ex.shorts, []);
  assert.deepEqual(ex.opens.filter((o) => /VPWR|VGND|AGND/.test(o.label)), []);
  for (const s of m.layout.shapes.filter((s) => s.layer === "MET1" && s.role === "guard")) assert.equal(ex.netOfShape.get(s.id), s.net);
  // LEF and CDL carry the substrate ring's ground as a pin of its own
  const lef = parseLef(m.files.lef).find((x) => x.name === "adder")!;
  assert.equal(lef.size.width, w);
  assert.equal(lef.pins.find((p) => p.name === "AGND")?.use, "GROUND");
  assert.match(m.files.lef, /# Isolated ground: VGND in deep N-well, ring tied to VPWR, parent ground AGND/);
  assert.match(m.files.cdl, /^\.SUBCKT adder .* VPWR VGND AGND$/m);
  // a parent placing the macro: the deep N-well is carried up by flattening and written in the flat GDS
  const parent: LayoutCell = { ...m.layout, name: "top", shapes: [], pins: [], labels: [], ports: [], extraGds: undefined, refs: [{ id: "X1", cell: "adder", x: 100000, y: 0, rot: 0, nets: {} }], library: { adder: m.layout } };
  const flat = flattenLayout(parent);
  assert.equal(flat.extraGds?.filter((e) => e.name === "DNWELL").length, 1);
  assert.equal(flat.extraGds![0].x1, dnw[0].x1 + 100000);
  const flatGds = layoutToGds(parent, { pdk: setup().pdk, flatten: true });
  assert.ok((flatGds.cells.at(-1)!.boxes ?? []).some((b) => b.layer === 64 && b.datatype === 18 && b.x1 === dnw[0].x1 + 100000));
});

test("isolated ground: the import allows DGND ≠ AGND; without isolation it is refused (saying how to isolate); a package without isolation rules refuses isolateGround", () => {
  const m = hardenIsolated().macro!;
  const files = { cellName: "adder", pdkId: "sky130", gds: m.files.gds, lef: m.files.lef, cdl: m.files.cdl, lib: m.files.lib };
  const ok = importHardenedMacro({ ...files, parentGroundNet: "AGND", isolatedGround: m.manifest.isolatedGround, xspiceModel: m.files.xspice });
  assert.ok(ok.ok, ok.ok ? "" : `${ok.error} ${ok.fix}`);
  assert.equal(ok.manifest.groundNet, "VGND");
  assert.deepEqual(ok.manifest.isolatedGround, m.manifest.isolatedGround);
  assert.equal(ok.manifest.xspiceModelFile, "adder.xspice.cir");
  // the rule itself
  assert.equal(macroGroundDomainProblem("adder", "VGND", "AGND", { isolatedGround: m.manifest.isolatedGround }), null);
  assert.match(macroGroundDomainProblem("adder", "VGND", "AGND", { isolatedGround: { ...m.manifest.isolatedGround!, parentGroundNet: "GND2" } })!.error, /substrate ring is tied to GND2/);
  assert.match(macroGroundDomainProblem("adder", "VGND", "AGND", { isolatedGround: { ...m.manifest.isolatedGround!, ringHaloUm: 0 } })!.error, /cannot be kept apart/);
  // without isolation: refused, the fix offering isolateGround where the package has it
  const plain = hardenDigitalBlock(hardenOpts(isoContext(ISO)));
  assert.ok(plain.ok);
  assert.equal(plain.macro!.manifest.isolatedGround, undefined);
  const pf = { cellName: "adder", pdkId: "sky130", gds: plain.macro!.files.gds, lef: plain.macro!.files.lef, cdl: plain.macro!.files.cdl, lib: plain.macro!.files.lib, parentGroundNet: "AGND" };
  const refused = importHardenedMacro({ ...pf, isolationAvailable: true });
  assert.ok(!refused.ok);
  assert.match(refused.error, /grounded on VGND.*grounded on AGND.*deep-N-well/);
  assert.match(refused.fix, /isolateGround: true/);
  const noIso = importHardenedMacro(pf);
  assert.ok(!noIso.ok);
  assert.match(noIso.fix, /declares no deep-N-well isolation/);
  // a package without isolation rules refuses isolateGround, saying what to do
  const r = hardenDigitalBlock(hardenOpts(isoContext(undefined), { isolateGround: true }));
  assert.ok(!r.ok);
  assert.equal(r.error!.step, "isolation");
  assert.match(r.error!.reason, /declares no deep-N-well isolation rules/);
  assert.match(r.error!.fix, /layout\.stdCells\.isolation/);
  // a tie on the macro's own ground is refused
  const bad = hardenDigitalBlock(hardenOpts(isoContext(ISO), { isolateGround: { dnwellTieNet: "VGND" }, m1aMode: true }));
  assert.ok(!bad.ok);
  assert.match(bad.error!.reason, /forward biased/);
});

test("hardenDigitalBlock with xspice: the macro carries its XSPICE model, checked against its pins", () => {
  const m = hardenIsolated().macro!;
  assert.ok(m.files.xspice && m.xspice);
  assert.equal(m.manifest.xspiceModelFile, "adder.xspice.cir");
  assert.match(m.files.xspice!, /^\.subckt adder clk din a_0 a_1 a_2 a_3 b_0 b_1 b_2 b_3 q s_0 s_1 s_2 s_3 cout zero VPWR VGND AGND$/m);
  const signalPorts = m.manifest.ports.filter((p) => p.use !== "POWER" && p.use !== "GROUND").map((p) => p.name);
  assert.ok(checkMacroXspiceModel(m.files.xspice, { cellName: "adder", signalPorts }).ok);
  const wrong = checkMacroXspiceModel(m.files.xspice!.replace(/ din /, " dn "), { cellName: "adder", signalPorts });
  assert.ok(!wrong.ok && /no pin din/.test(wrong.reason));
  const b = checkMacroBehavioralSim(undefined, { cellName: "adder", signalPorts, xspiceModel: m.files.xspice });
  assert.ok(!b.ok && /XSPICE model/.test(b.reason));
  // the content hash does not cover the model: the same macro without it hashes alike
  assert.equal(hardenDigitalBlock(hardenOpts(isoContext(ISO), { isolateGround: { parentGroundNet: "AGND" } })).macro!.manifest.contentHash, m.manifest.contentHash);
});

// ---------- Liberty functions ----------

test("evalLibertyBool reads Liberty function syntax", () => {
  const v = (A: number, B: number, C = 0) => ({ A: A as 0 | 1, B: B as 0 | 1, C: C as 0 | 1 });
  assert.equal(evalLibertyBool("!A", v(0, 0)), true);
  assert.equal(evalLibertyBool("A'", v(1, 0)), false);
  assert.equal(evalLibertyBool("A & B", v(1, 1)), true);
  assert.equal(evalLibertyBool("A & B", v(1, 0)), false);
  assert.equal(evalLibertyBool("A B", v(1, 1)), true, "side by side is AND");
  assert.equal(evalLibertyBool("A B", v(0, 1)), false);
  assert.equal(evalLibertyBool("A ^ B", v(1, 0)), true);
  assert.equal(evalLibertyBool("A ^ B", v(1, 1)), false);
  assert.equal(evalLibertyBool("A+B", v(0, 1)), true);
  for (const [a, b, c] of [[0, 0, 0], [1, 1, 0], [0, 0, 1], [1, 0, 0], [1, 1, 1]]) assert.equal(evalLibertyBool("!(A * B + C)", v(a, b, c)), !((a && b) || c));
  assert.equal(evalLibertyBool("(A B)'", v(1, 1)), false);
  assert.equal(evalLibertyBool("A&!B|C", v(1, 1, 0)), false, "AND before OR");
  assert.equal(evalLibertyBool("A | B ^ C", v(0, 1, 1)), false, "XOR before OR");
  assert.equal(evalLibertyBool("1", {}), true);
  assert.equal(evalLibertyBool('"0"', {}), false);
  assert.deepEqual(libertyBoolVars("(A1&A2)|B1"), ["A1", "A2", "B1"]);
  assert.equal(libertyTruthTable("A & !B", ["A", "B"]), "0100", "first input least significant");
  assert.equal(libertyTruthTable("(A0&!S)|(A1&S)", ["A0", "A1", "S"]), "01010011");
  assert.throws(() => parseLibertyBool("A & (B"), /missing \)/);
  assert.throws(() => parseLibertyBool("A # B"), /unexpected "#"/);
  assert.throws(() => evalLibertyBool("A & Z", { A: 1 }), /reads Z/);
});

// ---------- the XSPICE model ----------

const T = (base: number) => {
  const tab = (b: number) => `values ( "${[b, b * 1.5, b * 3].join(", ")}", "${[b * 1.2, b * 1.7, b * 3.4].join(", ")}", "${[b * 2, b * 2.6, b * 4.5].join(", ")}" );`;
  return `cell_rise (d3) { ${tab(base)} } rise_transition (d3) { ${tab(base / 2)} } cell_fall (d3) { ${tab(base * 0.9)} } fall_transition (d3) { ${tab(base / 2.5)} }`;
};
const arc = (rel: string, base: number, type = "") => `timing () { related_pin : "${rel}"; timing_sense : non_unate; ${type ? `timing_type : ${type};` : ""} ${T(base)} }`;
const inp = (p: string, extra = "") => `pin (${p}) { direction : input; capacitance : 0.002; ${extra} }`;
const PG = `pg_pin (VPWR) { pg_type : primary_power; voltage_name : VPWR; } pg_pin (VGND) { pg_type : primary_ground; voltage_name : VGND; }`;
const ZOO = parseLiberty(`library (zoo) {
  delay_model : table_lookup; time_unit : "1ns"; voltage_unit : "1V"; current_unit : "1mA"; leakage_power_unit : "1nW";
  capacitive_load_unit (1, pf); pulling_resistance_unit : "1kohm"; nom_voltage : 1.8; nom_temperature : 25; nom_process : 1;
  lu_table_template (d3) { variable_1 : input_net_transition; variable_2 : total_output_net_capacitance; index_1 ("0.01, 0.1, 0.5"); index_2 ("0.001, 0.01, 0.05"); }
  cell (zoo_fa) { area : 10; ${PG} ${inp("A")} ${inp("B")} ${inp("CI")}
    pin (SUM) { direction : output; function : "(A^B)^CI"; ${arc("A", 0.2)} }
    pin (COUT) { direction : output; function : "(A B)+(CI (A^B))"; ${arc("A", 0.15)} } }
  cell (zoo_mux2) { area : 6; ${PG} ${inp("A0")} ${inp("A1")} ${inp("S")} pin (X) { direction : output; function : "(A0&!S)|(A1&S)"; ${arc("S", 0.1)} } }
  cell (zoo_aoi21) { area : 5; ${PG} ${inp("A1")} ${inp("A2")} ${inp("B1")} pin (Y) { direction : output; function : "!((A1&A2)|B1)"; ${arc("A1", 0.07)} } }
  cell (zoo_and3) { area : 5; ${PG} ${inp("A")} ${inp("B")} ${inp("C")} pin (X) { direction : output; function : "A&B&C"; ${arc("A", 0.06)} } }
  cell (zoo_dfrbn) { area : 20; ${PG}
    ff (IQ, IQN) { clocked_on : "!CLK_N"; next_state : "D"; clear : "!RESET_B"; }
    ${inp("CLK_N", "clock : true;")} ${inp("D")} ${inp("RESET_B")}
    pin (Q) { direction : output; function : "IQ"; ${arc("CLK_N", 0.3, "falling_edge")} ${arc("RESET_B", 0.25, "clear")} }
    pin (Q_N) { direction : output; function : "IQN"; ${arc("CLK_N", 0.32, "falling_edge")} } }
  cell (zoo_sdff) { area : 24; ${PG}
    ff (IQ, IQN) { clocked_on : "CLK"; next_state : "(D&!SE)|(SI&SE)"; preset : "SET"; }
    ${inp("CLK", "clock : true;")} ${inp("D")} ${inp("SI")} ${inp("SE")} ${inp("SET")}
    pin (Q) { direction : output; function : "IQ"; ${arc("CLK", 0.3, "rising_edge")} } }
  cell (zoo_dlat) { area : 12; ${PG} latch (IQ, IQN) { enable : "G"; data_in : "D"; } ${inp("G")} ${inp("D")}
    pin (Q) { direction : output; function : "IQ"; ${arc("G", 0.2)} } }
  cell (zoo_icg) { area : 14; clock_gating_integrated_cell : "latch_posedge"; ${PG}
    ${inp("CLK", "clock : true; clock_gate_clock_pin : true;")} ${inp("GATE", "clock_gate_enable_pin : true;")} ${inp("SCE", "clock_gate_test_pin : true;")}
    pin (GCLK) { direction : output; clock_gate_out_pin : true; state_function : "CLK & IQ"; ${arc("CLK", 0.12)} } }
  cell (zoo_tap) { area : 1; ${PG} }
  cell (zoo_conb) { area : 2; ${PG} pin (HI) { direction : output; function : "1"; } pin (LO) { direction : output; function : "0"; } }
  cell (zoo_tri) { area : 3; ${PG} ${inp("A")} pin (Z) { direction : output; } }
}`);
const LIBS = [LIB_TT, ZOO];

/** An 8-bit counter on an integrated clock gate: it counts the rising edges of clk while en is high. */
function counterNetlist(): StaNetlist {
  const ports: StaNetlist["ports"] = [{ name: "clk", direction: "input" }, { name: "en", direction: "input" }];
  const instances: StaNetlist["instances"] = [
    { name: "icg", cell: "zoo_icg", pins: { CLK: "clk", GATE: "en", SCE: "lo", GCLK: "gclk" } },
    { name: "tie", cell: "zoo_conb", pins: { LO: "lo", HI: "hi" } },
    { name: "tap0", cell: "zoo_tap", pins: {} },
    { name: "fill0", cell: "syn_fill_1", pins: {} },
    { name: "inv0", cell: "syn_inv_1", pins: { A: "q0", Y: "d0" } },
  ];
  let carry = "q0";
  for (let i = 0; i < 8; i++) {
    instances.push({ name: `ff${i}`, cell: "syn_dff_1", pins: { CLK: "gclk", D: `d${i}`, Q: `q${i}` } });
    ports.push({ name: `cnt[${i}]`, direction: "output", net: `q${i}` });
    if (i === 0) continue;
    instances.push({ name: `x${i}`, cell: "syn_xor2_1", pins: { A: `q${i}`, B: carry, X: `d${i}` } });
    instances.push({ name: `n${i}`, cell: "syn_nand2_1", pins: { A: `q${i}`, B: carry, Y: `cn${i}` } });
    instances.push({ name: `a${i}`, cell: "syn_inv_1", pins: { A: `cn${i}`, Y: `c${i}` } });
    carry = `c${i}`;
  }
  return { name: "counter8", ports, instances };
}

/** One of every kind of cell the model maps. */
function zooNetlist(): StaNetlist {
  const ins = ["a", "b", "ci", "s", "rn", "clk", "d", "si", "se", "set", "g"];
  return {
    name: "zoo",
    ports: [...ins.map((n) => ({ name: n, direction: "input" as const })), ...["sum", "co", "mx", "ao", "a3", "nq", "nqn", "sq", "lq", "one"].map((n) => ({ name: n, direction: "output" as const }))],
    instances: [
      { name: "fa", cell: "zoo_fa", pins: { A: "a", B: "b", CI: "ci", SUM: "sum", COUT: "co" } },
      { name: "mux", cell: "zoo_mux2", pins: { A0: "a", A1: "b", S: "s", X: "mx" } },
      { name: "aoi", cell: "zoo_aoi21", pins: { A1: "a", A2: "b", B1: "ci", Y: "ao" } },
      { name: "and3", cell: "zoo_and3", pins: { A: "a", B: "b", C: "ci", X: "a3" } },
      { name: "nff", cell: "zoo_dfrbn", pins: { CLK_N: "clk", D: "d", RESET_B: "rn", Q: "nq", Q_N: "nqn" } },
      { name: "sff", cell: "zoo_sdff", pins: { CLK: "clk", D: "d", SI: "si", SE: "se", SET: "set", Q: "sq" } },
      { name: "lat", cell: "zoo_dlat", pins: { G: "g", D: "d", Q: "lq" } },
      { name: "conb", cell: "zoo_conb", pins: { HI: "one" } },
      { name: "tap", cell: "zoo_tap", pins: {} },
      { name: "dio", cell: "syn_diode_1", pins: { DIODE: "a" } },
    ],
  };
}

test("emitXspiceDigitalSubckt maps gates, lookup tables, flops, latches, a clock gate and tie cells, leaves physical cells out", () => {
  const x = emitXspiceDigitalSubckt(zooNetlist(), LIBS, { physicalCells: ["syn_diode_1"] });
  const t = x.subckt;
  assert.match(t, /^\.subckt zoo a b ci s rn clk d si se set g sum co mx ao a3 nq nqn sq lq one$/m);
  assert.match(t, /^a_adc \[a b ci s rn clk d si se set g\] \[d_a d_b d_ci d_s d_rn d_clk d_d d_si d_se d_set d_g\] m_adc$/m);
  assert.match(t, /^\.model m_adc adc_bridge\(in_low=0\.54 in_high=1\.26 /m);
  assert.match(t, /^\.model m_dac(_\d+)? dac_bridge\(out_low=0 out_high=1\.8 out_undef=0\.9 input_load=1e-15 t_rise=\S+ t_fall=\S+\)$/m);
  assert.equal(x.outputs.length, 10);
  assert.equal((t.match(/^a_dac_\S+ \[\S+\] \[\S+\] m_dac/gm) ?? []).length, 10);
  // full adder: two lookup tables from its functions; the AND3 a native gate; AOI and MUX lookup tables
  assert.match(t, /d_lut\(rise_delay=\S+ fall_delay=\S+ input_load=2e-15 table_values="01101001"\)/, "SUM = A^B^CI");
  assert.match(t, /table_values="00010111"/, "COUT = majority");
  assert.match(t, /table_values="11100000"/, "AOI21 over A1 A2 B1");
  assert.match(t, /^a_mux_X \[d_a d_s d_b\] d_mx m_zoo_mux2_X$/m, "inputs in the order the function reads them");
  assert.match(t, /table_values="01000111"/, "MUX2 over A0 S A1");
  assert.match(t, /^a_and3_X \[d_a d_b d_ci\] d_a3 m_zoo_and3_X$/m);
  assert.match(t, /^\.model m_zoo_and3_X d_and\(/m);
  // negedge flop with an active-low clear: the clock and the clear inverted, both outputs straight from the flop
  assert.match(t, /^a_nff_clk d_clk d_nff_clk m_\S+$/m);
  assert.match(t, /^a_nff d_d d_nff_clk NULL d_nff_clear d_nq d_nqn m_zoo_dfrbn$/m);
  assert.match(t, /^\.model m_zoo_dfrbn d_dff\(clk_delay=1e-12 set_delay=\S+ reset_delay=\d\S*e-10 rise_delay=\d\S*e-10 /m);
  // scan flop: next state through a lookup table, an active-high preset
  assert.match(t, /^a_sff_d \[d_d d_se d_si\] d_sff_d m_\S+$/m);
  assert.match(t, /^a_sff d_sff_d d_clk d_set NULL d_sq NULL m_zoo_sdff$/m);
  assert.match(t, /^a_lat d_d d_g NULL NULL d_lq NULL m_zoo_dlat$/m);
  assert.match(t, /d_dlatch\(/);
  assert.match(t, /^a_tie_hi d_one m_pullup$/m);
  assert.deepEqual(x.skippedInstances, ["dio", "tap"]);
  assert.deepEqual({ ...x.counts, models: 0 }, { instances: 8, skipped: 2, gates: 3, luts: 5, flops: 2, latches: 1, clockGates: 0, ties: 1, models: 0 });
  // the clock gate: a latch on the enable (or the test pin) while the clock is low, an AND on the clock
  const c = emitXspiceDigitalSubckt(counterNetlist(), LIBS).subckt;
  assert.match(c, /^a_icg_en \[d_en d_lo\] d_icg_en m_zoo_icg_en$/m);
  assert.match(c, /^\.model m_zoo_icg_en d_or\(/m);
  assert.match(c, /^a_icg_latch d_icg_en d_icg_clkn NULL NULL d_icg_q NULL m_zoo_icg_latch$/m);
  assert.match(c, /^a_icg_gclk \[d_clk d_icg_q\] d_gclk m_zoo_icg_gclk$/m);
  assert.match(c, /^\.model m_zoo_icg_gclk d_and\(/m);
  assert.match(c, /^a_tie_lo d_lo m_pulldown$/m);
  // supply pins: ratiometric bridges
  const s = emitXspiceDigitalSubckt(counterNetlist(), LIBS, { supplyPorts: { power: "VPWR", ground: "VGND" }, extraPorts: ["AGND"] });
  assert.match(s.subckt, /^\.subckt counter8 clk en cnt_0 cnt_1 cnt_2 cnt_3 cnt_4 cnt_5 cnt_6 cnt_7 VPWR VGND AGND$/m);
  assert.match(s.subckt, /^b_clk_in clk_xin 0 V = v\(clk,VGND\)\/max\(v\(VPWR,VGND\),1e-3\)$/m);
  assert.match(s.subckt, /^b_cnt_7_out cnt_7 VGND V = v\(VPWR,VGND\)\*v\(cnt_7_xout\)$/m);
  assert.equal(s.portMap["cnt[7]"], "cnt_7");
  // Each port's direction as CDL writes it, so a cell made from the model gets input and output
  // pins (a PWM's clock and reset read as "in", its output as "out"), not ones guessed from names.
  assert.match(s.subckt, /^\.subckt counter8 [^\n]*\n\*\.PININFO clk:I en:I cnt_0:O cnt_1:O cnt_2:O cnt_3:O cnt_4:O cnt_5:O cnt_6:O cnt_7:O VPWR:P VGND:G AGND:B$/m);
  assert.deepEqual(spicePorts(s.subckt).map((p) => `${p.name}:${p.dir}`), ["clk:in", "en:in", ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => `cnt_${i}:out`), "VPWR:power", "VGND:ground", "AGND:inout"]);
  // Without the line the names are guessed, as before; a nested subcircuit's PININFO is not read.
  assert.deepEqual(spicePorts(".subckt b x y\n.subckt inner p\n*.PININFO x:O\n.ends inner\n.ends b\n").map((p) => p.dir), spicePorts(".subckt b x y\n.ends b\n").map((p) => p.dir));
  // per-instance delays override the Liberty's
  const o = emitXspiceDigitalSubckt(zooNetlist(), LIBS, { physicalCells: ["syn_diode_1"], instanceDelaysNs: { and3: { rise: 0.5, fall: 0.25 } } });
  assert.match(o.subckt, /d_and\(rise_delay=5e-10 fall_delay=2\.5e-10 /);
});

test("emitXspiceDigitalSubckt refuses what it cannot model, saying what to do", () => {
  const z = zooNetlist();
  const withInst = (inst: StaNetlist["instances"][number]) => ({ ...z, instances: [...z.instances, inst] });
  assert.throws(() => emitXspiceDigitalSubckt(z, LIBS), /dio is a syn_diode_1, which the Liberty does not have.*physicalCells/);
  const phys = { physicalCells: ["syn_diode_1"] };
  assert.throws(() => emitXspiceDigitalSubckt(withInst({ name: "t1", cell: "zoo_tri", pins: { A: "a", Z: "zz" } }), LIBS, phys), /zoo_tri has output Z with no function.*Give Z its Liberty function/);
  assert.throws(() => emitXspiceDigitalSubckt(withInst({ name: "u1", cell: "syn_inv_1", pins: { A: "floating", Y: "y1" } }), LIBS, phys), /Net floating \(u1\/A\) of zoo has no driver\. Tie it/);
  assert.throws(() => emitXspiceDigitalSubckt(withInst({ name: "u2", cell: "syn_inv_1", pins: { A: "a", Y: "sum" } }), LIBS, phys), /Net sum of zoo is driven by both fa\/SUM and u2\/Y/);
  assert.throws(() => emitXspiceDigitalSubckt(withInst({ name: "u3", cell: "syn_inv_1", pins: { Y: "y3" } }), LIBS, phys), /u3 \(syn_inv_1\) has input A unconnected/);
  assert.throws(() => emitXspiceDigitalSubckt({ ...z, ports: [...z.ports, { name: "dangling", direction: "output" }] }, LIBS, phys), /Net dangling \(output dangling\)/);
  const bad = parseLiberty(`library (bad) { time_unit : "1ns"; capacitive_load_unit (1, pf); nom_voltage : 1.8;
    cell (bad_st) { area : 1; pin (A) { direction : input; } pin (Y) { direction : output; function : "A & IQ"; } } }`);
  assert.throws(() => emitXspiceDigitalSubckt({ name: "b", ports: [{ name: "a", direction: "input" }, { name: "y", direction: "output" }], instances: [{ name: "i", cell: "bad_st", pins: { A: "a", Y: "y" } }] }, bad), /reads IQ, which is not an input of the cell/);
});

test("emitXspiceDigitalSubckt scales: 1 000 and 5 000 gates in well under a second, deterministic, pure", () => {
  const small = randomDesign(100, 1000, 3);
  emitXspiceDigitalSubckt(randomDesign(10, 50, 1), LIB_TT); // warm up
  // The best of three runs, so one stall on a busy CI runner does not read as slow code.
  const timed = <T>(f: () => T): { out: T; ms: number } => {
    let best = { out: undefined as T, ms: Infinity };
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const out = f();
      const ms = performance.now() - t0;
      if (ms < best.ms) best = { out, ms };
    }
    return best;
  };
  const { out: a, ms: ms1k } = timed(() => emitXspiceDigitalSubckt(small, LIB_TT));
  assert.ok(ms1k < 100, `${ms1k.toFixed(1)} ms for 1 000 gates`);
  assert.equal(a.counts.instances, 1100);
  assert.equal(a.counts.flops, 100);
  assert.equal(a.counts.gates + a.counts.luts, 1000);
  assert.match(a.subckt, /^\.subckt bench clk in0 in1 in2 in3 in4 in5 in6 in7 out0 out1 out2 out3 out4 out5$/m);
  assert.match(a.subckt, /^\.ends bench$/m);
  assert.equal(emitXspiceDigitalSubckt(small, LIB_TT).subckt, a.subckt, "the same text every time");
  const bigDesign = randomDesign(400, 5000, 9);
  const { out: big, ms: ms5k } = timed(() => emitXspiceDigitalSubckt(bigDesign, LIB_TT));
  assert.ok(ms5k < 500, `${ms5k.toFixed(1)} ms for 5 000 gates`);
  assert.equal(big.counts.instances, 5400);
  assert.ok(big.counts.models < 20, "models shared by their parameters");
  // pure: type-only imports (and the shared pure helpers), no Node, no package names
  const src = readFileSync(new URL("../core/digital-cosim.ts", import.meta.url), "utf8");
  const imports = src.split(/\r?\n/).filter((l) => /^import\b/.test(l));
  assert.ok(imports.length > 0 && imports.every((l) => (/^import type /.test(l) || /from "\.\/digital-util\.ts";$/.test(l)) && !/node:/.test(l)), imports.join("\n"));
  assert.doesNotMatch(src, /\b(process|require|Date|globalThis|window|document)\b|node:/);
  assert.doesNotMatch(src, /sky130|gf180|sg13|ihp/i);
});

// ---------- the model in ngspice ----------

const ngspice = (() => {
  try {
    return findNgspice();
  } catch {
    return null;
  }
})();

/** Runs a deck in ngspice and returns its measurements by name. */
function runDeck(deck: string): Record<string, number> {
  const dir = mkdtempSync(join(tmpdir(), "lw-xspice-"));
  try {
    writeFileSync(join(dir, "deck.cir"), deck);
    const r = spawnSync(ngspice!, ["-b", "deck.cir"], { cwd: dir, encoding: "utf8", timeout: 120_000 });
    const out = `${r.stdout}\n${r.stderr}`;
    assert.equal(r.status, 0, out.slice(-3000));
    assert.doesNotMatch(out, /Error|error:/, out.slice(-3000));
    const meas: Record<string, number> = {};
    for (const m of out.matchAll(/^(\w+)\s+=\s+([-0-9.eE+]+)/gm)) meas[m[1].toLowerCase()] = Number(m[2]);
    return meas;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const VDD = 1.8;
const word = (meas: Record<string, number>, prefix: string, bits: number) => {
  let v = 0;
  for (let i = 0; i < bits; i++) {
    const x = meas[`${prefix}${i}`];
    assert.ok(x !== undefined, `no measurement ${prefix}${i}`);
    assert.ok(Math.abs(x) < 0.02 || Math.abs(x - VDD) < 0.02, `${prefix}${i} = ${x} V is not a clean logic level`);
    if (x > VDD / 2) v |= 1 << i;
  }
  return v;
};

test("ngspice: the XSPICE model of the registered adder adds and shifts, driven by analog sources into RC loads", { skip: ngspice ? false : "ngspice is not installed (npm run setup)" }, () => {
  const { lib } = setup();
  const x = emitXspiceDigitalSubckt(parseYosysJsonNetlist(adderJson(), lib), LIB_TT, { supplyPorts: { power: "VPWR", ground: "VGND" } });
  // a = 9 until 50 ns, then 3; b = 12; din high; clock rising at 5, 15, 25 ... ns
  const aBits = (t: number) => (t < 50e-9 ? 9 : 3);
  const src: string[] = [];
  for (let i = 0; i < 4; i++) {
    const v0 = (aBits(0) >> i) & 1, v1 = (aBits(60e-9) >> i) & 1;
    src.push(`va${i} a${i} 0 PWL(0 ${v0 * VDD} 50n ${v0 * VDD} 50.2n ${v1 * VDD})`);
    src.push(`vb${i} b${i} 0 DC ${((12 >> i) & 1) * VDD}`);
  }
  const outs = ["q", "s0", "s1", "s2", "s3", "cout", "zero"];
  const at = (label: string, t: string) => outs.map((o) => `meas tran ${o}${label} find v(${o}) at=${t}`);
  const deck = [
    "* adder XSPICE co-simulation",
    x.subckt,
    `vdd vpwr 0 DC ${VDD}`,
    `vclk clk 0 PULSE(0 ${VDD} 5n 0.1n 0.1n 4.9n 10n)`,
    `vdin din 0 DC ${VDD}`,
    ...src,
    `x1 clk din a0 a1 a2 a3 b0 b1 b2 b3 q s0 s1 s2 s3 cout zero vpwr 0 ${x.name}`,
    ...outs.map((o) => `r_${o} ${o} 0 10k\nc_${o} ${o} 0 20f`),
    ".tran 0.1n 170n",
    ".control",
    "run",
    ...at("a", "45n"),
    ...at("b", "95n"),
    ...at("c", "145n"),
    ...at("d", "165n"),
    ".endc",
    ".end",
  ].join("\n");
  const m = runDeck(deck);
  const s = (k: string) => word(Object.fromEntries(["0", "1", "2", "3"].map((i) => [`s${i}`, m[`s${i}${k}`]])), "s", 4);
  const bit = (n: string) => word({ x0: m[n] }, "x", 1);
  // 9 + 12 = 21: s = 5, carry out
  assert.equal(s("a"), 5);
  assert.equal(bit("couta"), 1);
  // 3 + 12 = 15
  assert.equal(s("b"), 15);
  assert.equal(bit("coutb"), 0);
  // din reaches q through 16 flops: low after 15 rising edges, high after 16
  assert.equal(bit("qc"), 0);
  assert.equal(bit("qd"), 1);
  assert.equal(bit("zeroa"), 0);
});

test("ngspice: the XSPICE model of an 8-bit counter on a clock gate counts exactly the enabled edges", { skip: ngspice ? false : "ngspice is not installed (npm run setup)" }, () => {
  const x = emitXspiceDigitalSubckt(counterNetlist(), LIBS, { supplyPorts: { power: "VPWR", ground: "VGND" } });
  const cnt = Array.from({ length: 8 }, (_, i) => `c${i}`);
  const at = (label: string, t: string) => cnt.map((o) => `meas tran ${o}${label} find v(${o}) at=${t}`);
  const deck = [
    "* counter XSPICE co-simulation",
    x.subckt,
    `vdd vpwr 0 DC ${VDD}`,
    `vclk clk 0 PULSE(0 ${VDD} 5n 0.1n 0.1n 4.9n 10n)`,
    // enabled, then off from 102 ns to 202 ns (while the clock is low), then on again
    `ven en 0 PWL(0 ${VDD} 102n ${VDD} 102.2n 0 202n 0 202.2n ${VDD})`,
    `x1 clk en ${cnt.join(" ")} vpwr 0 ${x.name}`,
    ...cnt.map((o) => `r_${o} ${o} 0 10k\nc_${o} ${o} 0 20f`),
    ".tran 0.2n 1400n",
    ".control",
    "run",
    ...at("a", "98n"),
    ...at("b", "198n"),
    ...at("c", "248n"),
    ...at("d", "1398n"),
    ".endc",
    ".end",
  ].join("\n");
  const m = runDeck(deck);
  const count = (k: string) => word(Object.fromEntries(cnt.map((c, i) => [`c${i}`, m[`${c}${k}`]])), "c", 8);
  assert.equal(count("a"), 10, "10 rising edges up to 98 ns");
  assert.equal(count("b"), 10, "the gated clock holds the count");
  assert.equal(count("c"), 15, "five more edges from 205 ns");
  assert.equal(count("d"), 130, "the carry ripples through every bit: 10 + 120 edges");
});

test("ngspice: every mapped kind of cell switches as its Liberty function says", { skip: ngspice ? false : "ngspice is not installed (npm run setup)" }, () => {
  const x = emitXspiceDigitalSubckt(zooNetlist(), LIBS, { physicalCells: ["syn_diode_1"] });
  // 8 vectors of (a, b, ci, s), 20 ns each; the flops: d high, clk falls at 30 ns and 110 ns, rn low from 60 to 80 ns
  const slot = 20;
  const pwl = (bit: (k: number) => number) => {
    const pts: string[] = [`0 ${bit(0) * VDD}`];
    for (let k = 1; k < 8; k++) pts.push(`${k * slot}n ${bit(k - 1) * VDD}`, `${k * slot + 0.2}n ${bit(k) * VDD}`);
    return `PWL(${pts.join(" ")})`;
  };
  const ins = ["a", "b", "ci", "s"];
  const vec = (k: number) => [k & 1, (k >> 1) & 1, (k >> 2) & 1, (k ^ (k >> 2)) & 1];
  const deck = [
    "* every cell kind",
    x.subckt,
    ...ins.map((n, j) => `v_${n} ${n} 0 ${pwl((k) => vec(k)[j])}`),
    `v_rn rn 0 PWL(0 ${VDD} 60n ${VDD} 60.2n 0 80n 0 80.2n ${VDD})`,
    `v_clk clk 0 PWL(0 ${VDD} 30n ${VDD} 30.2n 0 50n 0 50.2n ${VDD} 110n ${VDD} 110.2n 0 130n 0 130.2n ${VDD})`,
    `v_d d 0 DC ${VDD}`,
    `v_si si 0 DC 0`,
    `v_se se 0 PWL(0 0 125n 0 125.2n ${VDD})`,
    `v_set set 0 DC 0`,
    `v_g g 0 PWL(0 ${VDD} 140n ${VDD} 140.2n 0)`,
    `x1 a b ci s rn clk d si se set g sum co mx ao a3 nq nqn sq lq one ${x.name}`,
    ...["sum", "co", "mx", "ao", "a3", "nq", "nqn", "sq", "lq", "one"].map((o) => `r_${o} ${o} 0 10k`),
    ".tran 0.2n 159n",
    ".control",
    "run",
    ...Array.from({ length: 8 }, (_, k) => ["sum", "co", "mx", "ao", "a3"].map((o) => `meas tran ${o}_${k} find v(${o}) at=${k * slot + 15}n`)).flat(),
    "meas tran nq_a find v(nq) at=25n",
    "meas tran nq_b find v(nq) at=55n",
    "meas tran nqn_b find v(nqn) at=55n",
    "meas tran nq_c find v(nq) at=75n",
    "meas tran nq_d find v(nq) at=125n",
    "meas tran sq_a find v(sq) at=55n",
    "meas tran lq_a find v(lq) at=150n",
    "meas tran one_a find v(one) at=150n",
    ".endc",
    ".end",
  ].join("\n");
  const m = runDeck(deck);
  const b = (n: string) => word({ x0: m[n] }, "x", 1);
  for (let k = 0; k < 8; k++) {
    const [a, bb, ci, s] = vec(k);
    assert.equal(b(`sum_${k}`), a ^ bb ^ ci, `sum, vector ${k}`);
    assert.equal(b(`co_${k}`), (a & bb) | (ci & (a ^ bb)), `carry, vector ${k}`);
    assert.equal(b(`mx_${k}`), s ? bb : a, `mux, vector ${k}`);
    assert.equal(b(`ao_${k}`), (a & bb) | ci ? 0 : 1, `aoi21, vector ${k}`);
    assert.equal(b(`a3_${k}`), a & bb & ci, `and3, vector ${k}`);
  }
  assert.equal(b("nq_a"), 0, "no falling clock edge yet");
  assert.equal(b("nq_b"), 1, "the falling edge at 30 ns took d");
  assert.equal(b("nqn_b"), 0);
  assert.equal(b("nq_c"), 0, "cleared while reset_b is low");
  assert.equal(b("nq_d"), 1, "taken again on the falling edge at 110 ns");
  assert.equal(b("sq_a"), 1, "the scan flop took d on the rising edge at 50 ns");
  assert.equal(b("lq_a"), 1, "the latch holds d after it closes");
  assert.equal(b("one_a"), 1);
});

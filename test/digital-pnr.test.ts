// Engine-agnostic place and route (core/digital-pnr.ts): the Yosys JSON reader, the floorplan and
// power grid, the fixed-outline placer with Abacus legalisation and row pin access, the balanced
// clock tree, slew/cap/fanout and margin-driven hold repair across SS/TT/FF, fillers and decaps,
// DEF out and routed DEF in, the powered CDL, and the structural equivalence proof. The library is
// synthetic (LEF and Liberty written here) on a real package's rules.

import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildStdCellLibrary, generatePinAccessTable, selectRowPinPatterns, type PinAccessTable, type StdCellLibrary } from "../core/digital-stdcell.ts";
import { parseLiberty } from "../core/macro-char.ts";
import type { StaCorner, StaNetlist } from "../core/digital-sta.ts";
import type { PdkStdCellConfig } from "../core/pdk.ts";
import {
  buildPowerGrid,
  powerStrapLayersUpTo,
  buildYosysEquivScript,
  checkPlacementLegal,
  checkStructuralEquivalence,
  emitDef,
  emitPoweredCdl,
  emitStructuralVerilog,
  estimateNetRcs,
  insertFillersAndDecaps,
  measureBinDensity,
  parseDefRoutes,
  parseYosysJsonNetlist,
  placeStandardCells,
  planFloorplan,
  removeFillersAndDecaps,
  repairPreRoute,
  synthesizeClockTree,
  clockBufferFanoutLimit,
  timePlacedDesign,
  type PnrContext,
  type PnrDesign,
  type PnrTiming,
  type YosysJson,
} from "../core/digital-pnr.ts";
import { deriveRules, METAL_STACK } from "../core/layout-types.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk, PdkStdCellConfig } from "../core/pdk.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------- a synthetic library on a real package's rules ----------

const CFG: PdkStdCellConfig = {
  libraryName: "syn",
  site: { name: "core", width: 460, height: 2720 },
  pinAccessLayer: "MET1",
  accessViaLayer: "VIA1",
  firstRouteLayer: "MET2",
  routeLayers: [
    { layer: "MET2", direction: "H", pitch: 340, width: 140, offset: 170 },
    { layer: "MET3", direction: "V", pitch: 460, width: 140, offset: 230 },
    { layer: "MET4", direction: "H", pitch: 680, width: 300, offset: 340 },
    { layer: "MET5", direction: "V", pitch: 920, width: 300, offset: 460 },
  ],
  defaultMaxRouteLayer: "MET5",
  powerGrid: { railLayer: "MET2", railWidth: 480, strapLayers: ["MET5"], strapWidth: 1600, strapPitch: 30000, vddName: "VPWR", vssName: "VGND", bulkVddName: "VPB", bulkVssName: "VNB" },
  tapPolicy: "periodic",
  tapCell: "syn_tap_1",
  tapPitchNm: 12000,
  fillCells: ["syn_fill_1", "syn_fill_2"],
  decapCells: ["syn_decap_4"],
  tieHiCell: "syn_tiehi",
  tieLoCell: "syn_tielo",
  delayCells: ["syn_dly_1"],
  clockBufferCells: ["syn_clkbuf_1"],
  bufferCells: ["syn_buf_1"],
  nwellHaloNm: 1000,
  corners: { ss: "lib/ss.lib", tt: "lib/tt.lib", ff: "lib/ff.lib" },
  lef: { tech: "lef/tech.lef", cells: "lef/cells.lef" },
  gds: "cells/syn.gds",
  cdl: "cells/syn.cdl",
  qualifiedCells: [],
};

const um = (nm: number) => (nm / 1000).toFixed(3);
const PIN_W = 170, PIN_Y: [number, number] = [400, 1300];

/** A cell of `sites` sites with signal pins at site columns, rails on the rail layer, bulk pins without geometry. */
function macro(pdk: Pdk, name: string, cls: string, sites: number, pins: [string, number, string][]): string {
  const W = sites * CFG.site.width, H = CFG.site.height;
  const L = (l: string) => pdk.layout!.layers[l].name;
  const rw = CFG.powerGrid.railWidth / 2;
  const rect = (x1: number, y1: number, x2: number, y2: number) => `        RECT ${um(x1)} ${um(y1)} ${um(x2)} ${um(y2)} ;`;
  const lines = [`MACRO ${name}`, `  CLASS ${cls} ;`, `  ORIGIN 0 0 ;`, `  SIZE ${um(W)} BY ${um(H)} ;`, `  SYMMETRY X Y ;`, `  SITE ${CFG.site.name} ;`];
  for (const [pin, col, dir] of pins) {
    const cx = (col + 0.5) * CFG.site.width;
    lines.push(`  PIN ${pin}`, `    DIRECTION ${dir} ;`, `    USE SIGNAL ;`, `    PORT`, `      LAYER ${L(CFG.pinAccessLayer)} ;`, rect(cx - PIN_W / 2, PIN_Y[0], cx + PIN_W / 2, PIN_Y[1]), `    END`, `  END ${pin}`);
  }
  const rail = L(CFG.powerGrid.railLayer);
  lines.push(`  PIN VPWR`, `    DIRECTION INOUT ;`, `    USE POWER ;`, `    SHAPE ABUTMENT ;`, `    PORT`, `      LAYER ${rail} ;`, rect(0, H - rw, W, H + rw), `    END`, `  END VPWR`);
  lines.push(`  PIN VGND`, `    DIRECTION INOUT ;`, `    USE GROUND ;`, `    PORT`, `      LAYER ${rail} ;`, rect(0, -rw, W, rw), `    END`, `  END VGND`);
  lines.push(`  PIN VPB`, `    DIRECTION INOUT ;`, `    USE POWER ;`, `  END VPB`, `  PIN VNB`, `    DIRECTION INOUT ;`, `    USE GROUND ;`, `  END VNB`, `END ${name}`);
  return lines.join("\n");
}

const CELLS: [string, string, number, [string, number, string][]][] = [
  ["syn_inv_1", "CORE", 3, [["A", 0, "INPUT"], ["Y", 2, "OUTPUT"]]],
  ["syn_buf_1", "CORE", 3, [["A", 0, "INPUT"], ["X", 2, "OUTPUT"]]],
  ["syn_clkbuf_1", "CORE", 4, [["A", 0, "INPUT"], ["X", 3, "OUTPUT"]]],
  ["syn_dly_1", "CORE", 4, [["A", 0, "INPUT"], ["X", 3, "OUTPUT"]]],
  ["syn_nand2_1", "CORE", 4, [["A", 0, "INPUT"], ["B", 1, "INPUT"], ["Y", 3, "OUTPUT"]]],
  ["syn_nor2_1", "CORE", 4, [["A", 0, "INPUT"], ["B", 1, "INPUT"], ["Y", 3, "OUTPUT"]]],
  ["syn_xor2_1", "CORE", 6, [["A", 0, "INPUT"], ["B", 2, "INPUT"], ["X", 5, "OUTPUT"]]],
  ["syn_dff_1", "CORE", 10, [["CLK", 0, "INPUT"], ["D", 2, "INPUT"], ["Q", 9, "OUTPUT"]]],
  ["syn_tiehi", "CORE TIEHIGH", 2, [["HI", 1, "OUTPUT"]]],
  ["syn_tielo", "CORE TIELOW", 2, [["LO", 1, "OUTPUT"]]],
  ["syn_tap_1", "CORE WELLTAP", 1, []],
  ["syn_fill_1", "CORE SPACER", 1, []],
  ["syn_fill_2", "CORE SPACER", 2, []],
  ["syn_decap_4", "CORE SPACER", 4, []],
];

/** Pins at both edges, each crossing one track only: two of them abutting clash on every pattern. */
function edgeMacro(pdk: Pdk): string {
  const text = macro(pdk, "syn_edge_4", "CORE", 4, [["A", 0, "INPUT"], ["Y", 3, "OUTPUT"]]);
  const W = 4 * CFG.site.width;
  const r = (x1: number, x2: number) => `RECT ${um(x1)} ${um(700)} ${um(x2)} ${um(1000)} ;`;
  return text
    .replace(/RECT 0\.145 0\.400 0\.315 1\.300 ;/, r(60, 230))
    .replace(/RECT 1\.525 0\.400 1\.695 1\.300 ;/, r(W - 230, W - 60));
}

function libraryLef(pdk: Pdk): string {
  return [
    "VERSION 5.8 ;",
    'BUSBITCHARS "[]" ;',
    "UNITS\n  DATABASE MICRONS 1000 ;\nEND UNITS",
    `SITE ${CFG.site.name}\n  CLASS CORE ;\n  SIZE ${um(CFG.site.width)} BY ${um(CFG.site.height)} ;\nEND ${CFG.site.name}`,
    ...CELLS.map(([n, c, s, p]) => macro(pdk, n, c, s, p)),
    edgeMacro(pdk),
    "END LIBRARY",
  ].join("\n");
}

/** Liberty at one corner: `k` scales every delay and constraint. */
function libText(name: string, k: number): string {
  const slews = [0.01, 0.1, 0.5], loads = [0.001, 0.01, 0.05];
  const table = (kind: string, base: number, sl: number, ss: number) => `${kind} (d3) { values ( ${slews.map((s) => `"${loads.map((c) => ((base + ss * s + sl * c) * k).toFixed(5)).join(", ")}"`).join(", ")} ); }`;
  const cons = (kind: string, v: number) => `${kind} (c3) { values ( ${slews.map((a) => `"${slews.map((b) => ((v + 0.1 * a - 0.05 * b) * k).toFixed(5)).join(", ")}"`).join(", ")} ); }`;
  const arc = (rel: string, sense: string, base: number) =>
    `timing () { related_pin : "${rel}"; timing_sense : ${sense}; ${table("cell_rise", base, 4, 0.3)} ${table("rise_transition", base * 0.5, 6, 0.2)} ${table("cell_fall", base * 0.9, 3.5, 0.3)} ${table("fall_transition", base * 0.4, 5, 0.2)} }`;
  const pg = `pg_pin (VPWR) { pg_type : primary_power; voltage_name : VPWR; } pg_pin (VGND) { pg_type : primary_ground; voltage_name : VGND; }`;
  const in1 = (p: string) => `pin (${p}) { direction : input; capacitance : 0.0015; }`;
  const one = (cell: string, out: string, fn: string, sense: string, base: number) =>
    `cell (${cell}) { area : 3; cell_leakage_power : 1; ${pg} ${in1("A")} pin (${out}) { direction : output; function : "${fn}"; max_capacitance : 0.06; ${arc("A", sense, base)} } }`;
  const two = (cell: string, out: string, fn: string, sense: string, base: number) =>
    `cell (${cell}) { area : 4; cell_leakage_power : 1; ${pg} ${in1("A")} ${in1("B")} pin (${out}) { direction : output; function : "${fn}"; max_capacitance : 0.06; ${arc("A", sense, base)} ${arc("B", sense, base * 1.1)} } }`;
  return `library (${name}) {
  delay_model : table_lookup; time_unit : "1ns"; voltage_unit : "1V"; current_unit : "1mA"; leakage_power_unit : "1nW";
  capacitive_load_unit (1, pf); pulling_resistance_unit : "1kohm"; nom_voltage : 1.8; nom_temperature : 25; nom_process : 1;
  lu_table_template (d3) { variable_1 : input_net_transition; variable_2 : total_output_net_capacitance; index_1 ("0.01, 0.1, 0.5"); index_2 ("0.001, 0.01, 0.05"); }
  lu_table_template (c3) { variable_1 : constrained_pin_transition; variable_2 : related_pin_transition; index_1 ("0.01, 0.1, 0.5"); index_2 ("0.01, 0.1, 0.5"); }
  ${one("syn_inv_1", "Y", "!A", "negative_unate", 0.03)}
  ${one("syn_buf_1", "X", "A", "positive_unate", 0.05)}
  ${one("syn_clkbuf_1", "X", "A", "positive_unate", 0.05)}
  ${one("syn_dly_1", "X", "A", "positive_unate", 0.4)}
  ${two("syn_nand2_1", "Y", "!(A&B)", "negative_unate", 0.04)}
  ${two("syn_nor2_1", "Y", "!(A|B)", "negative_unate", 0.05)}
  ${two("syn_xor2_1", "X", "(A^B)", "non_unate", 0.08)}
  cell (syn_dff_1) { area : 20; cell_leakage_power : 5; ${pg}
    ff (IQ, IQN) { clocked_on : "CLK"; next_state : "D"; }
    pin (CLK) { direction : input; clock : true; capacitance : 0.0018; }
    pin (D) { direction : input; capacitance : 0.0017;
      timing () { related_pin : "CLK"; timing_type : setup_rising; ${cons("rise_constraint", 0.12)} ${cons("fall_constraint", 0.15)} }
      timing () { related_pin : "CLK"; timing_type : hold_rising; ${cons("rise_constraint", -0.04)} ${cons("fall_constraint", -0.03)} } }
    pin (Q) { direction : output; function : "IQ"; max_capacitance : 0.06;
      timing () { related_pin : "CLK"; timing_sense : non_unate; timing_type : rising_edge;
        ${table("cell_rise", 0.3, 4, 0.2)} ${table("rise_transition", 0.05, 6, 0.1)} ${table("cell_fall", 0.28, 3.5, 0.2)} ${table("fall_transition", 0.04, 5, 0.1)} } } }
  cell (syn_tiehi) { area : 2; ${pg} pin (HI) { direction : output; function : "1"; } }
  cell (syn_tielo) { area : 2; ${pg} pin (LO) { direction : output; function : "0"; } }
}`;
}

const LIB_SS = parseLiberty(libText("syn_ss", 1.5));
const LIB_TT = parseLiberty(libText("syn_tt", 1.0));
const LIB_FF = parseLiberty(libText("syn_ff", 0.6));
const CORNERS: StaCorner[] = [
  { name: "ss", libraries: [LIB_SS], rcScale: { res: 1.2, cap: 1.1 } },
  { name: "tt", libraries: [LIB_TT] },
  { name: "ff", libraries: [LIB_FF], rcScale: { res: 0.8, cap: 0.9 } },
];
const SDC = `create_clock -name clk -period 10 [get_ports clk]
set_input_delay 0.5 -clock clk [all_inputs -no_clocks]
set_output_delay 0.5 -clock clk [all_outputs]
`;
const TIMING: PnrTiming = { corners: CORNERS, sdc: SDC };

let cached: { pdk: Pdk; lib: StdCellLibrary; table: PinAccessTable; ctx: PnrContext } | null = null;
function setup() {
  if (cached) return cached;
  const base = loadPdk("sky130");
  const pdk: Pdk = { ...base, layout: { ...base.layout!, stdCells: CFG } };
  const lib = buildStdCellLibrary(libraryLef(pdk), CFG, pdk);
  const table = generatePinAccessTable(lib, pdk);
  cached = { pdk, lib, table, ctx: { lib, pdk, pinAccess: table } };
  return cached;
}

// ---------- designs ----------

/** A 16-bit shift register and a registered 4-bit ripple adder (carry in tied low) as Yosys writes it. */
function adderJson(extraCell?: { name: string; type: string }): YosysJson {
  let bit = 2;
  const nb = () => bit++;
  const cells: YosysJson["modules"][string]["cells"] = {};
  const netnames: Record<string, { bits: (number | string)[]; hide_name?: number }> = {};
  const clk = nb(), din = nb();
  const a = [nb(), nb(), nb(), nb()], b = [nb(), nb(), nb(), nb()];
  const sr: number[] = [];
  for (let i = 0; i < 16; i++) {
    const q = nb();
    cells[`\\sr${i}`] = { type: "syn_dff_1", connections: { CLK: [clk], D: [i ? sr[i - 1] : din], Q: [q] } };
    netnames[`\\sr_q${i}`] = { bits: [q] };
    sr.push(q);
  }
  const i1 = nb(), i2 = nb();
  cells["$abc$1$inv_a"] = { type: "syn_inv_1", hide_name: 1, connections: { A: [sr[15]], Y: [i1] } };
  cells["$abc$1$inv_b"] = { type: "syn_inv_1", hide_name: 1, connections: { A: [i1], Y: [i2] } };
  netnames["$abc$1$n1"] = { bits: [i1], hide_name: 1 };
  let c: number | string = "0";
  const s: number[] = [];
  for (let i = 0; i < 4; i++) {
    const x = nb(), nd = nb(), sum = nb(), t = nb(), cn = nb(), sq = nb();
    cells[`\\x${i}`] = { type: "syn_xor2_1", connections: { A: [a[i]], B: [b[i]], X: [x] } };
    cells[`\\nd${i}`] = { type: "syn_nand2_1", connections: { A: [a[i]], B: [b[i]], Y: [nd] } };
    cells[`\\sum${i}`] = { type: "syn_xor2_1", connections: { A: [x], B: [c], X: [sum] } };
    cells[`\\t${i}`] = { type: "syn_nand2_1", connections: { A: [x], B: [c], Y: [t] } };
    cells[`\\c${i}`] = { type: "syn_nand2_1", connections: { A: [nd], B: [t], Y: [cn] } };
    cells[`\\sreg${i}`] = { type: "syn_dff_1", connections: { CLK: [clk], D: [sum], Q: [sq] } };
    netnames[`$abc$2$t${i}`] = { bits: [t], hide_name: 1 };
    netnames[`\\carry${i}`] = { bits: [cn] };
    s.push(sq);
    c = cn;
  }
  if (extraCell) cells[extraCell.name] = { type: extraCell.type, connections: { A: [a[0]], B: [b[0]], Y: [nb()] } };
  return {
    creator: "Yosys (test)",
    modules: {
      adder: {
        attributes: { top: "00000000000000000000000000000001" },
        ports: {
          clk: { direction: "input", bits: [clk] },
          din: { direction: "input", bits: [din] },
          a: { direction: "input", bits: a },
          b: { direction: "input", bits: b },
          q: { direction: "output", bits: [i2] },
          s: { direction: "output", bits: s },
          cout: { direction: "output", bits: [c as number] },
          zero: { direction: "output", bits: ["0"] },
        },
        cells,
        netnames: { ...netnames, "\\a": { bits: a }, "\\b": { bits: b } },
      },
    },
  };
}

function placedAdder(): { design: PnrDesign; pre: StaNetlist; placement: ReturnType<typeof placeStandardCells> } {
  const { lib, ctx } = setup();
  const pre = parseYosysJsonNetlist(adderJson(), lib);
  const fp = planFloorplan(pre, ctx, { widthUm: 75, heightUm: 35, pins: [{ name: "clk", side: "S", offsetUm: 30 }] });
  const pg = buildPowerGrid(fp, ctx);
  const placement = placeStandardCells(pg, ctx, { maxBinDensity: 0.75 });
  return { design: placement.design, pre, placement };
}

/** A seeded random design of `flops` flip-flops and `gates` gates (a DAG of nand / nor / xor / inv). */
function randomDesign(flops: number, gates: number, seed: number): StaNetlist {
  let s = seed >>> 0;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const ports: StaNetlist["ports"] = [{ name: "clk", direction: "input" }];
  const instances: StaNetlist["instances"] = [];
  const sources: string[] = [];
  for (let i = 0; i < 8; i++) {
    ports.push({ name: `in${i}`, direction: "input" });
    sources.push(`in${i}`);
  }
  for (let i = 0; i < flops; i++) sources.push(`ff${i}_q`);
  const kinds = [["syn_nand2_1", "Y", 2], ["syn_nor2_1", "Y", 2], ["syn_xor2_1", "X", 2], ["syn_inv_1", "Y", 1]] as const;
  for (let g = 0; g < gates; g++) {
    const [cell, out, nIn] = kinds[Math.floor(rnd() * kinds.length)];
    const pick = () => sources[Math.max(0, sources.length - 1 - Math.floor(rnd() * Math.min(sources.length, 60)))];
    const pins: Record<string, string> = { A: pick(), [out]: `g${g}` };
    if (nIn === 2) pins.B = pick();
    instances.push({ name: `g${g}`, cell, pins });
    sources.push(`g${g}`);
  }
  for (let i = 0; i < flops; i++) instances.push({ name: `ff${i}`, cell: "syn_dff_1", pins: { CLK: "clk", D: `g${gates - 1 - ((i * 7) % gates)}`, Q: `ff${i}_q` } });
  for (let i = 0; i < 6; i++) ports.push({ name: `out${i}`, direction: "output", net: `g${gates - 1 - i}` });
  return { name: "bench", ports, instances };
}

function assertRowsPinAccessible(design: PnrDesign) {
  const { table, pdk } = setup();
  const rules = deriveRules(pdk);
  for (const row of design.floorplan.rows) {
    const inRow = design.instances.filter((i) => i.placed && i.row === row.index).sort((a, b) => a.x - b.x);
    const sel = selectRowPinPatterns(inRow.map((i) => ({ instName: i.name, cell: i.cell, x: i.x, orientation: i.orientation })), table, rules);
    assert.ok(sel.ok, `row ${row.name}: ${sel.ok ? "" : sel.conflict.reason}`);
  }
}

// ---------- Yosys JSON ----------

test("a floorplan past any die (a tiny utilization, a huge outline) is refused before a row is laid", () => {
  const { lib, ctx } = setup();
  const pre = parseYosysJsonNetlist(adderJson(), lib);
  assert.throws(() => planFloorplan(pre, ctx, { utilization: 1e-16 }), /not one a chip can have: raise the utilization, or give a smaller outline/);
  assert.throws(() => planFloorplan(pre, ctx, { widthUm: 1e9, heightUm: 1e9 }), /not one a chip can have/);
  assert.doesNotThrow(() => planFloorplan(pre, ctx, { utilization: 0.5 }));
});

test("parseYosysJsonNetlist reads a mapped netlist: buses, best net names, a tie cell for each constant", () => {
  const { lib } = setup();
  const n = parseYosysJsonNetlist(JSON.stringify(adderJson()), lib);
  assert.equal(n.name, "adder");
  assert.deepEqual(n.ports.map((p) => p.name), ["clk", "din", "a[0]", "a[1]", "a[2]", "a[3]", "b[0]", "b[1]", "b[2]", "b[3]", "q", "s[0]", "s[1]", "s[2]", "s[3]", "cout", "zero"]);
  assert.equal(n.instances.length, 16 + 2 + 20 + 4 + 1);
  const sr1 = n.instances.find((i) => i.name === "sr1")!;
  assert.deepEqual(sr1.pins, { CLK: "clk", D: "sr_q0", Q: "sr_q1" }, "port and visible net names win over bit numbers");
  assert.equal(n.instances.find((i) => i.name === "$abc$1$inv_b")!.pins.Y, "q", "the output port names its net");
  assert.equal(n.instances.find((i) => i.name === "x2")!.pins.A, "a[2]");
  // carry-in 0 and the constant output share one tie-low cell
  const tie = n.instances.find((i) => i.cell === "syn_tielo")!;
  assert.equal(tie.name, "TIE_LO");
  assert.equal(n.instances.find((i) => i.name === "sum0")!.pins.B, tie.pins.LO);
  assert.equal(n.ports.find((p) => p.name === "zero")!.net, tie.pins.LO);
  assert.equal(n.instances.find((i) => i.name === "c3")!.pins.Y, "cout", "the port's name wins over the visible net name carry3");
  assert.ok(!n.instances.some((i) => i.cell === "syn_tiehi"), "no tie-high without a constant 1");
});

test("parseYosysJsonNetlist refuses unmapped cells, unknown pins and missing tie cells, with what to do", () => {
  const { lib } = setup();
  assert.throws(() => parseYosysJsonNetlist(adderJson({ name: "$and$7", type: "$_AND_" }), lib), /Cells not in the library syn: \$_AND_ \(\$and\$7\).*dfflibmap and abc -liberty/s);
  const bad = adderJson();
  bad.modules.adder.cells!["\\x0"].connections.Z = [99];
  assert.throws(() => parseYosysJsonNetlist(bad, lib), /x0 \(syn_xor2_1\) connects pin Z, which the library cell does not have/);
  const noTie = buildStdCellLibrary(libraryLef(setup().pdk), { ...CFG, tieLoCell: undefined }, setup().pdk);
  assert.throws(() => parseYosysJsonNetlist(adderJson(), noTie), /Constant 0 reaches .* no tieLoCell.*hilomap/s);
  assert.throws(() => parseYosysJsonNetlist("{not json", lib), /not JSON/);
});

test("parseYosysJsonNetlist gives every output port a driver of its own: a tie copy for a shared constant, a buffer for a shared net", () => {
  const { lib } = setup();
  const j = adderJson();
  const ports = j.modules.adder.ports;
  ports.zero2 = { direction: "output", bits: ["0"] };
  ports.q2 = { direction: "output", bits: ports.q.bits };
  ports.thru = { direction: "output", bits: ports.din.bits };
  const n = parseYosysJsonNetlist(j, lib);
  const nets = n.ports.filter((p) => p.direction === "output").map((p) => p.net ?? p.name);
  assert.equal(new Set(nets).size, nets.length, "no two output ports on one net");
  const inputs = new Set(n.ports.filter((p) => p.direction === "input").map((p) => p.net ?? p.name));
  assert.ok(nets.every((x) => !inputs.has(x)), "no output on an input's net");
  const ties = n.instances.filter((i) => i.cell === "syn_tielo");
  assert.equal(ties.length, 2, "the second constant port has its own tie cell");
  assert.ok(ties.some((t) => t.pins.LO === "zero2"));
  const q = n.ports.find((p) => p.name === "q")!.net ?? "q";
  assert.deepEqual(n.instances.find((i) => i.name === "PORTBUF_q2")!.pins, { A: q, X: "q2" });
  assert.deepEqual(n.instances.find((i) => i.name === "PORTBUF_thru")!.pins, { A: "din", X: "thru" });
  const noBuf = buildStdCellLibrary(libraryLef(setup().pdk), { ...CFG, bufferCells: [] }, setup().pdk);
  assert.throws(() => parseYosysJsonNetlist(j, noBuf), /Port q2 shares net .* Add a buffer cell/);
});

// ---------- floorplan and power grid ----------

test("planFloorplan: a fixed outline on whole sites and rows, pins on tracks clear of the straps, the strap layer held under maxRouteLayer", () => {
  const { lib, ctx } = setup();
  const pre = parseYosysJsonNetlist(adderJson(), lib);
  const d = planFloorplan(pre, ctx, { widthUm: 75, heightUm: 35, pins: [{ name: "clk", side: "S", offsetUm: 30 }] });
  const fp = d.floorplan;
  assert.equal((fp.core.x2 - fp.core.x1) % 460, 0);
  assert.equal(fp.rows.length, Math.floor((35000 - 2 * 2 * 2720) / 2720));
  assert.deepEqual(fp.rows.slice(0, 3).map((r) => r.orientation), ["N", "FS", "N"]);
  const clk = fp.pins.find((p) => p.name === "clk")!;
  assert.equal(clk.side, "S");
  assert.equal(clk.layer, "MET3");
  assert.equal((clk.x - 230) % 460, 0, "on a MET3 track");
  assert.ok(Math.abs(clk.x - 30000) <= 460);
  assert.ok(fp.pins.filter((p) => p.side === "W").every((p) => p.layer === "MET2" && (p.y - 170) % 340 === 0));
  assert.ok(fp.pins.filter((p) => p.side === "E").length === 7);
  const pg = buildPowerGrid(d, ctx).powerGrid!;
  for (const p of fp.pins.filter((q) => q.side === "S" || q.side === "N")) for (const s of pg.straps) assert.ok(p.box.x2 <= s.x1 || p.box.x1 >= s.x2, `${p.name} clear of the strap`);
  // auto-size from utilization
  const auto = planFloorplan(pre, ctx, { utilization: 0.4, aspectRatio: 0.5 });
  assert.equal((auto.floorplan.core.x2 - auto.floorplan.core.x1) % 460, 0);
  assert.ok(auto.floorplan.core.x2 - auto.floorplan.core.x1 > auto.floorplan.core.y2 - auto.floorplan.core.y1);
  // a strap above the highest routing layer is refused
  assert.throws(() => planFloorplan(pre, ctx, { maxRouteLayer: "MET4" }), /Power strap layer met4 \(MET5\) is above the highest routing layer met3 \(MET4\).*Pick powerStrapLayers/);
  // Straps that only run along the rows join no row's rails to the next (a macro hardened below the
  // package's strap layer once left VPWR in islands that only the foundry's LVS found): refused, and the
  // layers for a lower maxRouteLayer take the highest vertical layer instead.
  assert.throws(() => planFloorplan(pre, ctx, { maxRouteLayer: "MET4", powerStrapLayers: ["MET4"] }), /run along the rows, parallel to the rails, so nothing joins one row's supply rail to the next\. Give a strap layer that runs across the rows: powerStrapLayers \["MET4","MET3"\]/);
  assert.deepEqual(powerStrapLayersUpTo(CFG, "MET5"), ["MET5"]);
  assert.deepEqual(powerStrapLayersUpTo(CFG, "MET4"), ["MET3"]);
  assert.deepEqual(powerStrapLayersUpTo({ ...CFG, powerGrid: { ...CFG.powerGrid, strapLayers: ["MET4", "MET5"] } }, "MET4"), ["MET4", "MET3"]);
  assert.deepEqual(powerStrapLayersUpTo(CFG, "MET2"), []);
  assert.throws(() => planFloorplan(pre, ctx, { maxRouteLayer: "MET2", powerStrapLayers: [] }), /There are no power straps.*raise maxRouteLayer/);
  assert.throws(() => planFloorplan(pre, ctx, { widthUm: 20, heightUm: 15 }), /need .* of row length|leaves no core/);
});

test("buildPowerGrid: alternating rails, strap pairs, rail-to-strap via stacks and staggered taps", () => {
  const { lib, ctx } = setup();
  const d = buildPowerGrid(planFloorplan(parseYosysJsonNetlist(adderJson(), lib), ctx, { widthUm: 75, heightUm: 35 }), ctx);
  const pg = d.powerGrid!;
  assert.equal(pg.rails.length, d.floorplan.rows.length + 1);
  assert.deepEqual(pg.rails.slice(0, 3).map((r) => r.net), ["VGND", "VPWR", "VGND"]);
  assert.ok(pg.straps.length >= 2 && pg.straps.every((s) => s.layer === "MET5" && s.x2 - s.x1 === 1600));
  assert.deepEqual([...new Set(pg.straps.map((s) => s.net))].sort(), ["VGND", "VPWR"]);
  // each strap meets every rail of its net through VIA2..VIA4
  const perCross = pg.vias.length / (pg.straps.length * Math.ceil(pg.rails.length / 2));
  assert.ok(perCross >= 2.5 && perCross <= 3);
  assert.deepEqual([...new Set(pg.viaDefs.map((v) => v.cut))].sort(), ["VIA2", "VIA3", "VIA4"]);
  const taps = d.instances.filter((i) => i.source === "tap");
  assert.ok(taps.length >= d.floorplan.rows.length * 5);
  const r0 = taps.filter((t) => t.row === 0).map((t) => t.x), r1 = taps.filter((t) => t.row === 1).map((t) => t.x);
  assert.equal(r0[0], d.floorplan.core.x1);
  assert.notEqual(r1[0], r0[0], "odd rows staggered");
  assert.ok(taps.every((t) => t.fixed && t.placed));
});

test("buildPowerGrid, endcap_and_filltie: an end cap at both ends of every row and, with a tie filler, ties at most tapPitchNm apart between them", () => {
  const { lib, ctx } = setup();
  // the synthetic library's one-site fill stands in for the end caps, its tap cell for the tie filler
  const withCfg = (over: Partial<PdkStdCellConfig>) => ({ ...ctx, lib: { ...lib, config: { ...lib.config, tapPolicy: "endcap_and_filltie" as const, endcapLeft: "syn_fill_1", endcapRight: "syn_fill_1", ...over } } });
  const tied = withCfg({ tapCell: "syn_tap_1", tapPitchNm: 8000 });
  const d = buildPowerGrid(planFloorplan(parseYosysJsonNetlist(adderJson(), lib), tied, { widthUm: 75, heightUm: 35 }), tied);
  const { core, rows } = d.floorplan;
  const w = (n: string) => lib.cells.find((c) => c.name === n)!.width;
  const firstTie: number[] = [];
  for (const row of rows) {
    const caps = d.instances.filter((i) => i.name.startsWith("ENDCAP_") && i.row === row.index).map((i) => i.x).sort((a, b) => a - b);
    assert.deepEqual(caps, [core.x1, core.x2 - w("syn_fill_1")], `row ${row.index}: an end cap at each end`);
    const ties = d.instances.filter((i) => i.name.startsWith("TAP_") && i.row === row.index).map((i) => i.x).sort((a, b) => a - b);
    assert.ok(ties.length >= 2, `row ${row.index}: ties along it`);
    // from tie to tie (an end cap counting as one), never more than the pitch
    const ends = [core.x1 + w("syn_fill_1"), ...ties.map((x) => x + w("syn_tap_1"))];
    for (let k = 1; k < ends.length; k++) assert.ok(ends[k] - ends[k - 1] <= 8000, `row ${row.index}: ties within the pitch`);
    assert.ok(core.x2 - w("syn_fill_1") - ends[ends.length - 1] <= 8000, `row ${row.index}: the far end cap within the pitch of the last tie`);
    firstTie.push(ties[0]);
  }
  assert.notEqual(firstTie[1], firstTie[0], "odd rows staggered");
  assert.ok(d.instances.filter((i) => /^(TAP|ENDCAP)_/.test(i.name)).every((i) => i.fixed && i.placed));
  // end caps alone without a tie filler; a tie filler without its pitch is refused with what to do
  const bare = withCfg({ tapCell: undefined, tapPitchNm: undefined });
  const b = buildPowerGrid(planFloorplan(parseYosysJsonNetlist(adderJson(), lib), bare, { widthUm: 75, heightUm: 35 }), bare);
  assert.equal(b.instances.filter((i) => i.name.startsWith("TAP_")).length, 0);
  assert.equal(b.instances.filter((i) => i.name.startsWith("ENDCAP_")).length, 2 * b.floorplan.rows.length);
  const noPitch = withCfg({ tapCell: "syn_tap_1", tapPitchNm: undefined });
  assert.throws(() => buildPowerGrid(planFloorplan(parseYosysJsonNetlist(adderJson(), lib), noPitch, { widthUm: 75, heightUm: 35 }), noPitch), /tie filler \(tapCell\) but layout\.stdCells has no tapPitchNm/);
});

// ---------- placement ----------

test("placeStandardCells: a legal, density-capped, pin-accessible placement of a ~45-cell shift register and adder", () => {
  const { design, placement } = placedAdder();
  assert.deepEqual(checkPlacementLegal(design, setup().ctx), []);
  assert.ok(placement.pinAccessOk, placement.problems.join("\n"));
  assert.ok(placement.maxBinDensity <= 0.75 + 1e-9, `max bin density ${placement.maxBinDensity}`);
  assert.ok(measureBinDensity(design, setup().ctx).every((b) => b.density <= 0.75 + 1e-9));
  for (const i of design.instances) {
    const row = design.floorplan.rows[i.row];
    assert.ok(row && i.y === row.y && (i.x - row.x) % 460 === 0, `${i.name} on a site of its row`);
    assert.ok(row.orientation === "N" ? ["N", "FN"].includes(i.orientation) : ["FS", "S"].includes(i.orientation));
  }
  assertRowsPinAccessible(design);
  // pulled together: far shorter than a random spread of the same cells
  assert.ok(placement.hpwlUm > 0 && placement.hpwlUm < 3000, `HPWL ${placement.hpwlUm} µm`);
});

test("placeStandardCells: a 500-cell benchmark is legal, capped, pin-accessible and byte-identical across runs", () => {
  const { ctx } = setup();
  const run = () => {
    const n = randomDesign(100, 400, 7);
    const d = buildPowerGrid(planFloorplan(n, ctx, { utilization: 0.45 }), ctx);
    return placeStandardCells(d, ctx, { maxBinDensity: 0.75 });
  };
  const t0 = Date.now();
  const a = run();
  const elapsed = Date.now() - t0;
  assert.equal(a.design.instances.filter((i) => i.source === "logic").length, 500);
  assert.deepEqual(checkPlacementLegal(a.design, ctx), []);
  assert.ok(a.pinAccessOk, a.problems.join("\n"));
  assert.ok(a.maxBinDensity <= 0.75 + 1e-9, `max bin density ${a.maxBinDensity}`);
  assertRowsPinAccessible(a.design);
  const b = run();
  assert.equal(emitDef(b.design, ctx), emitDef(a.design, ctx), "byte-identical DEF");
  assert.ok(elapsed < 60000, `placement took ${elapsed} ms`);
});

test("placeStandardCells fits wide cells into short tap-cut segments: widest first when x order leaves no room", () => {
  const { ctx } = setup();
  // x order fills the segments between taps with small gates and leaves no 10-site gap for a flop
  const d = buildPowerGrid(planFloorplan(randomDesign(8, 8, 1), ctx, { utilization: 0.7 }), ctx);
  const p = placeStandardCells(d, ctx, { maxBinDensity: 0.75 });
  assert.equal(p.design.instances.filter((i) => i.source === "logic" && i.placed).length, 16);
  assert.deepEqual(checkPlacementLegal(p.design, ctx), []);
  assert.ok(p.pinAccessOk, p.problems.join("\n"));
});

test("placeStandardCells opens a one-site spacer where two abutting cells' pin access clashes", () => {
  const { ctx, table, lib } = setup();
  const edge = lib.cells.find((c) => c.name === "syn_edge_4")!;
  assert.deepEqual(edge.pins.find((p) => p.name === "A")!.shapes, [{ layer: "MET1", x1: 60, y1: 700, x2: 230, y2: 1000 }]);
  assert.ok(table.entries.some((e) => e.cell === "syn_edge_4"), "the edge cell is reachable alone");
  const n: StaNetlist = { name: "edges", ports: [{ name: "i", direction: "input" }, { name: "o", direction: "output", net: "e23" }], instances: [] };
  for (let k = 0; k < 24; k++) n.instances.push({ name: `e${k}`, cell: "syn_edge_4", pins: { A: k ? `e${k - 1}` : "i", Y: `e${k}` } });
  const p = placeStandardCells(buildPowerGrid(planFloorplan(n, ctx, { utilization: 0.6 }), ctx), ctx, { maxBinDensity: 1 });
  assert.ok(p.spacers.length > 0, "abutting edge cells were pulled apart");
  assert.ok(p.pinAccessOk, p.problems.join("\n"));
  assert.deepEqual(checkPlacementLegal(p.design, ctx), []);
  assertRowsPinAccessible(p.design);
  for (const s of p.spacers) assert.equal(p.design.instances.find((i) => i.name === s)!.cell, "syn_fill_1");
  // spacers stay through filler removal and come back with the same DEF
  const filled = insertFillersAndDecaps(p.design, ctx);
  assert.ok(p.spacers.every((s) => removeFillersAndDecaps(filled).instances.some((i) => i.name === s)));
});

// ---------- clock tree ----------

test("synthesizeClockTree: a balanced, fanout-capped tree with fixed trunks within maxRouteLayer", () => {
  const { ctx } = setup();
  const { design } = placedAdder();
  const cts = synthesizeClockTree(design, ctx, { maxFanout: 4, timing: TIMING });
  assert.equal(cts.depth, 3, "20 flops at fanout 4: three levels");
  assert.ok(cts.worstFanout <= 4);
  assert.equal(cts.sinks.length, 20);
  assert.ok(cts.sinks.every((s) => s.level === 3));
  // walk each flop's clock back to the port: three buffers on every path
  const n = cts.design.netlist;
  const driverOf = new Map<string, string>();
  for (const i of n.instances) if (i.cell === "syn_clkbuf_1") driverOf.set(i.pins.X, i.pins.A);
  for (const ff of n.instances.filter((i) => i.cell === "syn_dff_1")) {
    let net = ff.pins.CLK, hops = 0;
    while (driverOf.has(net)) {
      net = driverOf.get(net)!;
      hops++;
    }
    assert.equal(net, "clk");
    assert.equal(hops, 3, `${ff.name}`);
  }
  for (const b of n.instances.filter((i) => i.cell === "syn_clkbuf_1")) {
    const loads = n.instances.filter((i) => Object.entries(i.pins).some(([p, v]) => v === b.pins.X && p !== "X")).length;
    assert.ok(loads >= 1 && loads <= 4, `${b.name} drives ${loads}`);
  }
  assert.deepEqual(checkPlacementLegal(cts.design, ctx), []);
  // fixed trunks and branches on the upper non-strap layers
  assert.ok(cts.routes.length >= 3);
  const layers = new Set(cts.routes.flatMap((r) => r.segments.map((s) => s.layer)));
  assert.deepEqual([...layers].sort(), ["MET3", "MET4"]);
  for (const r of cts.routes) for (const s of r.segments) assert.ok(METAL_STACK.indexOf(s.layer) <= METAL_STACK.indexOf(cts.design.floorplan.maxRouteLayer));
  assert.equal(cts.latency.length, 3);
  assert.ok(cts.skewBoundNs >= 0 && cts.skewBoundNs < 0.5, `skew ${cts.skewBoundNs}`);
  // a clock layer above the highest routing layer is refused
  const low = placeStandardCells(buildPowerGrid(planFloorplan(parseYosysJsonNetlist(adderJson(), setup().lib), ctx, { widthUm: 75, heightUm: 35, maxRouteLayer: "MET4", powerStrapLayers: powerStrapLayersUpTo(CFG, "MET4") }), ctx), ctx).design;
  assert.throws(() => synthesizeClockTree(low, ctx, { clockPort: "clk", clockLayers: { v: "MET5" } }), /Clock layer met4 \(MET5\) is above the highest routing layer met3 \(MET4\)/);
  const ok = synthesizeClockTree(low, ctx, { clockPort: "clk" });
  assert.ok(ok.routes.every((r) => r.segments.every((s) => METAL_STACK.indexOf(s.layer) <= METAL_STACK.indexOf("MET4"))));
});

test("synthesizeClockTree: without maxFanout, no buffer drives more than its Liberty or the SDC allows", () => {
  const { ctx } = setup();
  const { design } = placedAdder();
  // The library's default_max_fanout (IHP's sg13g2_stdcell says 8): the sign-off STA flags a tree buffer above it.
  const capped = (lib: (typeof CORNERS)[number]["libraries"][number]) => ({ ...lib, defaultMaxFanout: 8 });
  const libLimited: PnrTiming = { corners: CORNERS.map((c) => ({ ...c, libraries: c.libraries.map(capped) })), sdc: SDC };
  assert.equal(clockBufferFanoutLimit("syn_clkbuf_1", "X", libLimited), 8);
  assert.equal(clockBufferFanoutLimit("syn_clkbuf_1", "X", TIMING), undefined);
  const tree = (timing: PnrTiming) => {
    const cts = synthesizeClockTree(design, ctx, { timing });
    const n = cts.design.netlist;
    const loads = n.instances.filter((i) => i.cell === "syn_clkbuf_1").map((b) => n.instances.filter((i) => Object.entries(i.pins).some(([p, v]) => v === b.pins.X && p !== "X")).length);
    return { cts, worst: Math.max(...loads) };
  };
  const free = tree(TIMING);
  assert.equal(free.cts.maxFanout, 16, "no limit given: 16");
  assert.ok(free.worst > 8, `20 flops behind one level of buffers (${free.worst})`);
  const lib = tree(libLimited);
  assert.equal(lib.cts.maxFanout, 8);
  assert.ok(lib.worst <= 8, `${lib.worst}`);
  assert.equal(timePlacedDesign(lib.cts.design, ctx, libLimited).fanoutViolations.filter((v) => v.pin.startsWith("cts_")).length, 0);
  // The SDC's set_max_fanout counts too, and an explicit maxFanout wins.
  const sdcLimited = tree({ corners: CORNERS, sdc: `${SDC}set_max_fanout 5 [current_design]\n` });
  assert.equal(sdcLimited.cts.maxFanout, 5);
  assert.ok(sdcLimited.worst <= 5);
  assert.equal(synthesizeClockTree(design, ctx, { timing: libLimited, maxFanout: 12 }).maxFanout, 12);
});

// ---------- repair ----------

test("repairPreRoute: fanout and capacitance repair by buffering near the sinks", () => {
  const { ctx } = setup();
  const n: StaNetlist = { name: "fan", ports: [{ name: "clk", direction: "input" }, { name: "din", direction: "input" }], instances: [{ name: "u0", cell: "syn_buf_1", pins: { A: "din", X: "big" } }] };
  for (let i = 0; i < 40; i++) {
    n.instances.push({ name: `inv${i}`, cell: "syn_inv_1", pins: { A: "big", Y: `n${i}` } });
    n.instances.push({ name: `ff${i}`, cell: "syn_dff_1", pins: { CLK: "clk", D: `n${i}`, Q: `q${i}` } });
  }
  const placed = placeStandardCells(buildPowerGrid(planFloorplan(n, ctx, { utilization: 0.4 }), ctx), ctx).design;
  const cts = synthesizeClockTree(placed, ctx, { clockPort: "clk" });
  const before = timePlacedDesign(cts.design, ctx, TIMING);
  assert.ok(before.capViolations.some((v) => v.pin === "u0/X"), "40 inverter inputs overload the buffer");
  const r = repairPreRoute(cts.design, ctx, { timing: TIMING, maxFanout: 16 });
  assert.ok(r.drvBuffers.length >= 3, `buffers: ${r.drvBuffers.join(", ")}`);
  assert.deepEqual(r.remaining.fanout, []);
  assert.equal(r.remaining.capacitance, 0);
  const sinks = new Map<string, number>();
  for (const i of r.design.netlist.instances) for (const [p, v] of Object.entries(i.pins)) if (!["Y", "X", "Q"].includes(p)) sinks.set(v, (sinks.get(v) ?? 0) + 1);
  for (const [net, k] of sinks) if (!r.design.clockTree!.nets.includes(net)) assert.ok(k <= 16, `${net} has ${k} sinks`);
  assert.deepEqual(checkPlacementLegal(r.design, ctx), []);
  assert.ok(checkStructuralEquivalence(n, r.design, setup().lib, { liberty: LIB_TT }).equivalent);
});

test("repairPreRoute: hold is padded only where the slack is under the margin, and ends hold-clean at SS, TT and FF", () => {
  const { ctx } = setup();
  const n: StaNetlist = {
    name: "hold",
    ports: [{ name: "clk", direction: "input" }, { name: "din", direction: "input" }, { name: "q2", direction: "output", net: "q2n" }, { name: "q4", direction: "output", net: "q4n" }],
    instances: [
      { name: "ff1", cell: "syn_dff_1", pins: { CLK: "clk", D: "din", Q: "a" } },
      { name: "ff2", cell: "syn_dff_1", pins: { CLK: "clk", D: "a", Q: "q2n" } },
      { name: "ff3", cell: "syn_dff_1", pins: { CLK: "clk", D: "din", Q: "b" } },
      { name: "ff4", cell: "syn_dff_1", pins: { CLK: "clk", D: "b", Q: "q4n" } },
    ],
  };
  const placed = placeStandardCells(buildPowerGrid(planFloorplan(n, ctx, { utilization: 0.3 }), ctx), ctx).design;
  // ff4's clock arrives 0.6 ns late (a skewed capture); ff2's does not
  const timing: PnrTiming = { ...TIMING, clockArrivals: { "ff4/CLK": 0.6 } };
  const sta0 = timePlacedDesign(placed, ctx, timing);
  const hold0 = (ep: string) => Math.min(...sta0.corners.map((c) => c.checks.hold.paths.find((p) => p.endpoint === ep)!.slack));
  assert.ok(hold0("ff2/D") >= 0.1, `ff2 starts with ${hold0("ff2/D")} ns of hold slack`);
  assert.ok(hold0("ff4/D") < 0, `ff4 starts with ${hold0("ff4/D")} ns`);
  const r = repairPreRoute(placed, ctx, { timing, holdMargin: 0.05, skewBound: 0.02 });
  assert.equal(r.holdMarginNs, 0.07);
  assert.deepEqual(r.holdEndpoints.map((e) => e.endpoint), ["ff4/D"], "only the endpoint under the margin is padded");
  assert.ok(r.holdEndpoints[0].cells.length >= 1);
  assert.ok(r.holdCells.every((c) => r.design.netlist.instances.find((i) => i.name === c)!.cell === "syn_dly_1"));
  assert.equal(r.design.netlist.instances.find((i) => i.name === "ff2")!.pins.D, "a", "ff2's data path is untouched");
  for (const c of r.sta.corners) {
    const p4 = c.checks.hold.paths.find((p) => p.endpoint === "ff4/D")!;
    assert.ok(p4.slack >= r.holdMarginNs, `${c.corner}: ff4 hold ${p4.slack}`);
  }
  assert.deepEqual(r.remaining.hold, []);
  assert.ok((r.sta.worst.setup?.slack ?? 0) >= 0, "setup stays clean");
  assert.deepEqual(checkPlacementLegal(r.design, ctx), []);
});

// ---------- the whole flow: fillers, DEF, CDL, equivalence ----------

function fullFlow() {
  const { ctx } = setup();
  const { design, pre } = placedAdder();
  const cts = synthesizeClockTree(design, ctx, { maxFanout: 4, timing: TIMING });
  const rep = repairPreRoute(cts.design, ctx, { timing: { ...TIMING, clockArrivals: { "sreg2/CLK": 0.7 } } });
  const filled = insertFillersAndDecaps(rep.design, ctx);
  return { pre, cts, rep, filled };
}

test("insertFillersAndDecaps closes every row exactly and is removable for an ECO", () => {
  const { ctx } = setup();
  const { filled, rep } = fullFlow();
  assert.deepEqual(checkPlacementLegal(filled, ctx), []);
  for (const row of filled.floorplan.rows) {
    const used = filled.instances.filter((i) => i.row === row.index).reduce((a, i) => a + ctx.lib.cells.find((c) => c.name === i.cell)!.width, 0);
    assert.equal(used, row.sites * 460, `${row.name} is full`);
  }
  assert.ok(filled.instances.some((i) => i.source === "decap"));
  assert.ok(filled.instances.some((i) => i.source === "fill"));
  const back = removeFillersAndDecaps(filled);
  assert.equal(back.instances.length, rep.design.instances.length);
  assert.equal(emitDef(insertFillersAndDecaps(back, ctx), ctx), emitDef(filled, ctx), "re-inserted identically");
});

test("emitDef writes DEF 5.8 and parseDefRoutes reads its fixed clock routes back", () => {
  const { ctx, pdk } = setup();
  const { filled } = fullFlow();
  const def = emitDef(filled, ctx);
  assert.match(def, /^VERSION 5\.8 ;/);
  for (const k of ["UNITS DISTANCE MICRONS 1000 ;", "DIEAREA ( 0 0 )", "ROW ROW_0 core", "TRACKS Y 170 DO", "TRACKS X 230 DO", "COMPONENTS ", "+ FIXED (", "+ PLACED (", "PINS ", "SPECIALNETS 2 ;", "+ SHAPE FOLLOWPIN", "+ SHAPE STRIPE", "NETS ", "+ USE CLOCK", "END DESIGN"]) assert.ok(def.includes(k), k);
  assert.match(def, /- TAP_0_0 syn_tap_1 \+ FIXED \( \d+ \d+ \) N ;/);
  assert.match(def, /- VPWR \( PIN VPWR \) \( \* VPWR \) \( \* VPB \) \+ USE POWER/);
  const nets = parseDefRoutes(def, { pdk });
  const byName = new Map(nets.map((n) => [n.name, n]));
  for (const r of filled.fixedRoutes) {
    const n = byName.get(r.net)!;
    assert.ok(n, r.net);
    assert.equal(n.use, "CLOCK");
    const segs = n.wires.flatMap((w) => w.segments.map((s) => ({ layer: w.layerName, ...s })));
    const want = r.segments.map((s) => ({ layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }));
    const key = (s: { layer?: string; x1: number; y1: number; x2: number; y2: number }) => `${s.layer} ${s.x1} ${s.y1} ${s.x2} ${s.y2}`;
    assert.deepEqual(segs.map(key).sort(), want.map(key).sort());
    assert.ok(n.wires.every((w) => w.status === "FIXED"));
    assert.equal(n.wires.flatMap((w) => w.vias).length, r.vias.length);
  }
  const sr1 = byName.get("sr_q1")!;
  assert.deepEqual(sr1.pins.map((p) => `${p.instance}/${p.pin}`).sort(), ["sr1/Q", "sr2/D"]);
  // a routed net in another router's style: ROUTED with * coordinates, NEW, a via, MASK and a different DBU
  const routed = `VERSION 5.8 ;\nUNITS DISTANCE MICRONS 2000 ;\nNETS 1 ;\n- n1 ( u1 Y ) ( u2 A ) + ROUTED met1 ( 2000 400 ) ( 6000 * ) MASK 1 ( * 2000 ) via\n  NEW met2 ( 6000 2000 ) ( * 8000 ) ;\nEND NETS\n`;
  const [n1] = parseDefRoutes(routed, { pdk });
  assert.equal(n1.wires.length, 2);
  assert.equal(n1.wires[0].layerName, "MET2");
  assert.deepEqual(n1.wires[0].segments, [{ x1: 1000, y1: 200, x2: 3000, y2: 200 }, { x1: 3000, y1: 200, x2: 3000, y2: 1000 }]);
  assert.deepEqual(n1.wires[0].vias, [{ name: "via", x: 3000, y: 1000 }]);
  assert.deepEqual(n1.wires[1].segments, [{ x1: 3000, y1: 1000, x2: 3000, y2: 4000 }]);
});

test("emitPoweredCdl writes every placed instance with its supply, ground and bulk pins", () => {
  const { ctx } = setup();
  const { filled, rep } = fullFlow();
  const cdl = emitPoweredCdl(filled, ctx, { cdl: ".SUBCKT syn_inv_1 A Y VGND VNB VPB VPWR\n.ENDS\n.subckt syn_dff_1 CLK D\n+ Q VGND VNB VPB VPWR\n.ends\n" });
  const xs = cdl.split("\n").filter((l) => l.startsWith("X"));
  assert.equal(xs.length, filled.instances.length);
  assert.match(cdl, /^\.SUBCKT adder clk din a\[0\] .* zero VPWR VGND$/m);
  assert.ok(xs.includes("XTAP_0_0 VGND VGND VPWR VPWR syn_tap_1"), "LEF pin order (VGND VNB VPB VPWR), bulk pins on the ground and supply");
  assert.ok(xs.some((l) => /^XFILLER_\S+ VGND VGND VPWR VPWR syn_fill_\d$/.test(l)));
  assert.ok(xs.some((l) => /^XDECAP_\S+ VGND VGND VPWR VPWR syn_decap_4$/.test(l)));
  assert.ok(xs.some((l) => /^Xcts_clk_\d+ clk VGND VGND VPWR VPWR clk_cts_\d+ syn_clkbuf_1$/.test(l)), "the root clock buffer");
  assert.ok(rep.holdCells.length >= 1 && rep.holdCells.every((h) => xs.some((l) => l.startsWith(`X${h} `) && l.endsWith(" syn_dly_1"))));
  // the CDL's own pin order: signals, ground, bulks, supply
  assert.ok(xs.some((l) => /^X\$abc\$1\$inv_b \S+ q VGND VGND VPWR VPWR syn_inv_1$/.test(l)), "output port net under the port's name");
  assert.ok(xs.some((l) => /^Xsr1 clk_cts_\d+ sr_q0 sr_q1 VGND VGND VPWR VPWR syn_dff_1$/.test(l)));
  assert.match(cdl, /^\.ENDS adder$/m);
});

test("checkStructuralEquivalence passes after CTS, hold and filler ECOs and catches a rewired pin or a swapped gate", () => {
  const { lib } = setup();
  const { pre, filled, cts, rep } = fullFlow();
  const ok = checkStructuralEquivalence(pre, filled, lib, { liberty: LIB_TT });
  assert.ok(ok.equivalent, ok.errors.join("\n"));
  for (const b of [...cts.buffers, ...rep.holdCells]) assert.ok(ok.collapsed.includes(b), `${b} folded`);
  assert.ok(ok.ignored.some((n) => n.startsWith("TAP_")) && ok.ignored.some((n) => n.startsWith("FILLER_")) && ok.ignored.some((n) => n.startsWith("DECAP_")));
  assert.equal(ok.matchedInstances, pre.instances.length);
  // a rewired pin
  const wired = structuredClone(filled);
  wired.netlist.instances.find((i) => i.name === "sum1")!.pins.A = "a[1]";
  const w = checkStructuralEquivalence(pre, wired, lib);
  assert.ok(!w.equivalent);
  assert.ok(w.errors.some((e) => /^sum1\/A: /.test(e) && /a\[1\]/.test(e)), w.errors.join("\n"));
  // a swapped gate
  const swapped = structuredClone(filled);
  swapped.netlist.instances.find((i) => i.name === "c2")!.cell = "syn_nor2_1";
  const s = checkStructuralEquivalence(pre, swapped, lib);
  assert.deepEqual(s.errors, ["c2 was syn_nand2_1 and is syn_nor2_1 after placement: the gate was swapped."]);
  // new logic, and a "buffer" that is not one
  const extra = structuredClone(filled);
  extra.netlist.instances.push({ name: "sneaky", cell: "syn_inv_1", pins: { A: "sr_q3", Y: "zz" } });
  assert.ok(checkStructuralEquivalence(pre, extra, lib).errors.some((e) => /sneaky \(syn_inv_1\) is new logic/.test(e)));
  const lying = structuredClone(LIB_TT);
  lying.cells.find((c) => c.name === "syn_dly_1")!.pins.find((p) => p.name === "X")!.function = "!A";
  assert.ok(checkStructuralEquivalence(pre, filled, lib, { liberty: lying }).errors.some((e) => /computes !A, not a copy of A/.test(e)));
});

test("buildYosysEquivScript reads the cells from Liberty, never from UDP Verilog, and asserts the proof", () => {
  const script = buildYosysEquivScript({ top: "adder", gold: { files: ["synth/adder_mapped.v"] }, gate: { files: ["pnr/adder placed.v"] }, liberty: ["lib/tt.lib"], seq: 4 });
  const lines = script.split("\n");
  assert.equal(lines.filter((l) => l === "read_liberty -ignore_miss_func lib/tt.lib").length, 2);
  for (const k of ["equiv_make gold gate equiv", "equiv_simple -seq 4", "equiv_induct -seq 4", "equiv_status -assert", 'read_verilog "pnr/adder placed.v"']) assert.ok(lines.includes(k), k);
  assert.ok(!/udp|primitive|-lib\b|_blackbox|\.v\s*$/m.test(lines.filter((l) => l.startsWith("read_liberty")).join("\n")));
  assert.ok(!/primitive|udp/i.test(script));
  assert.ok(lines.indexOf("equiv_make gold gate equiv") < lines.indexOf("equiv_status -assert"));
  // Induction first: pairs equiv_simple proves first leave equiv_induct's assumptions, so a
  // register that only holds by induction on them (a SAR's mask) would stay unproven.
  const proof = lines.filter((l) => /^(async2sync|equiv_simple|equiv_induct|equiv_status)/.test(l));
  assert.deepEqual(proof, ["async2sync", "equiv_induct -seq 4", "equiv_simple -seq 4", "equiv_induct -seq 4", "equiv_status -assert"]);
  // Both sides split into one-bit wires before equiv_make, which pairs wires by name and skips a pair of
  // other widths: synthesis names a register bit on an output port after the port (n[3] as q), leaving
  // n[2:0] against the RTL's n[3:0], whose other bits would then stay unpaired state.
  assert.deepEqual(lines.filter((l) => l === "splitnets").length, 2);
  assert.ok(lines.indexOf("splitnets") < lines.indexOf("rename adder gold") && lines.lastIndexOf("splitnets") < lines.indexOf("rename adder gate"));
  const rtl = buildYosysEquivScript({ top: "adder", gold: { files: ["rtl/adder.v"], kind: "rtl" }, gate: { files: ["out.v"] }, liberty: ["a.lib"] });
  assert.ok(rtl.includes("read_verilog -sv rtl/adder.v\nhierarchy -check -top adder\nproc"));
  assert.throws(() => buildYosysEquivScript({ top: "t", gold: { files: [] }, gate: { files: [] }, liberty: [] }), /read_liberty/);
  // the placed netlist as structural Verilog for the gate side
  const v = emitStructuralVerilog(fullFlow().filled.netlist);
  assert.match(v, /^module adder \(clk, din, a, b, /);
  assert.match(v, /^ {2}input \[3:0\] a;$/m);
  assert.match(v, /syn_dly_1 hold_\S+ \(\.A\(\S+\), \.X\(\S+\)\);/);
  assert.ok(!/syn_fill|syn_tap|syn_decap/.test(v), "physical cells stay out of the logic netlist");
});

test("estimateNetRcs gives every driven net an RC tree from its driver with the package's parasitics", () => {
  const { ctx } = setup();
  const { design } = placedAdder();
  const rcs = estimateNetRcs(design, ctx);
  const sr = rcs.find((r) => r.net === "sr_q4")!;
  assert.equal(sr.segments!.length, 1);
  assert.equal(sr.segments![0].from, "sr4/Q");
  assert.equal(sr.segments![0].to, "sr5/D");
  const clk = rcs.find((r) => r.net === "clk")!;
  assert.equal(clk.segments!.length, 20, "one edge per flop");
  assert.equal(clk.segments![0].from, "clk");
  assert.ok(rcs.every((r) => r.segments!.every((s) => s.res >= 0 && (s.cap ?? 0) >= 0)));
});

// ---------- purity ----------

test("digital-pnr.ts, its submodules and digital-util.ts are pure and deterministic: no Node, no PDK names, allowlisted Math only, no clocks or random numbers", () => {
  const files = ["digital-util.ts", ...readdirSync(join(root, "core")).filter((f) => /^digital-pnr(-[a-z]+)?\.ts$/.test(f)).sort()];
  for (const f of ["digital-pnr.ts", "digital-pnr-types.ts", "digital-pnr-floorplan.ts", "digital-pnr-place.ts", "digital-pnr-cts.ts", "digital-pnr-timing.ts", "digital-pnr-repair.ts", "digital-pnr-io.ts", "digital-pnr-equiv.ts"]) assert.ok(files.includes(f), f);
  const allowed = new Set(["sqrt", "abs", "floor", "ceil", "round", "trunc", "min", "max", "imul", "sign"]);
  for (const f of files) {
    const src = readFileSync(join(root, "core", f), "utf8");
    const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(imports.length > 0, f);
    for (const i of imports) assert.ok(/^\.\/[a-z-]+\.ts$/.test(i), `${f}: import ${i}`);
    assert.ok(!/from "node:|import\("|require\(|process\.|globalThis|window\.|document\./.test(src), f);
    assert.ok(!/sky130|gf180|sg13|\bihp\b/i.test(src), `${f}: no PDK names`);
    assert.ok(!/\bDate\b|performance\.|Math\.random|crypto\./.test(src), `${f}: no clocks or random numbers`);
    const used = new Set([...src.matchAll(/Math\.(\w+)/g)].map((m) => m[1]));
    for (const m of used) assert.ok(allowed.has(m), `${f}: Math.${m} is not allowlisted`);
    if (f !== "digital-pnr.ts") assert.ok(src.split("\n").length <= 720, `${f} is ${src.split("\n").length} lines`);
  }
  // the entry only re-exports
  const entry = readFileSync(join(root, "core/digital-pnr.ts"), "utf8");
  assert.ok(!/^(export )?(function|const|let|class) /m.test(entry), "digital-pnr.ts holds no code of its own");
});

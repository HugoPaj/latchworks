// The synthetic standard-cell library on a real package's rules that the digital flow's tests share
// (the same cells as test/digital-pnr.test.ts, with an antenna diode cell).

import { buildStdCellLibrary, generatePinAccessTable, type PinAccessTable, type StdCellLibrary } from "../core/digital-stdcell.ts";
import { parseLiberty } from "../core/macro-char.ts";
import type { StaCorner, StaNetlist } from "../core/digital-sta.ts";
import { buildPowerGrid, parseYosysJsonNetlist, placeStandardCells, planFloorplan, type PnrContext, type PnrDesign, type PnrTiming, type YosysJson } from "../core/digital-pnr.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { provideFoundryGds } from "../core/foundry-cells.ts";
import { writeGds } from "../core/gds.ts";
import type { Pdk, PdkIsolationConfig, PdkStdCellConfig } from "../core/pdk.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";


// ---------- a synthetic library on a real package's rules ----------

export const CFG: PdkStdCellConfig = {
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
  antennaDiodeCell: "syn_diode_1",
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

export const um = (nm: number) => (nm / 1000).toFixed(3);
export const PIN_W = 170, PIN_Y: [number, number] = [400, 1300];

/** A cell of `sites` sites with signal pins at site columns, rails on the rail layer, bulk pins without geometry. */
export function macro(pdk: Pdk, name: string, cls: string, sites: number, pins: [string, number, string][]): string {
  const W = sites * CFG.site.width, H = CFG.site.height;
  const L = (l: string) => pdk.layout!.layers[l].name;
  const rw = CFG.powerGrid.railWidth / 2;
  const rect = (x1: number, y1: number, x2: number, y2: number) => `        RECT ${um(x1)} ${um(y1)} ${um(x2)} ${um(y2)} ;`;
  const lines = [`MACRO ${name}`, `  CLASS ${cls} ;`, `  ORIGIN 0 0 ;`, `  SIZE ${um(W)} BY ${um(H)} ;`, `  SYMMETRY X Y ;`, `  SITE ${CFG.site.name} ;`];
  for (const [pin, col, dir] of pins) {
    const cx = (col + 0.5) * CFG.site.width;
    lines.push(`  PIN ${pin}`, `    DIRECTION ${dir} ;`, `    USE SIGNAL ;`, ...(cls === "CORE ANTENNACELL" ? [`    ANTENNADIFFAREA 0.4347 ;`] : dir === "INPUT" ? [`    ANTENNAGATEAREA 0.126 ;`] : []), `    PORT`, `      LAYER ${L(CFG.pinAccessLayer)} ;`, rect(cx - PIN_W / 2, PIN_Y[0], cx + PIN_W / 2, PIN_Y[1]), `    END`, `  END ${pin}`);
  }
  const rail = L(CFG.powerGrid.railLayer);
  lines.push(`  PIN VPWR`, `    DIRECTION INOUT ;`, `    USE POWER ;`, `    SHAPE ABUTMENT ;`, `    PORT`, `      LAYER ${rail} ;`, rect(0, H - rw, W, H + rw), `    END`, `  END VPWR`);
  lines.push(`  PIN VGND`, `    DIRECTION INOUT ;`, `    USE GROUND ;`, `    PORT`, `      LAYER ${rail} ;`, rect(0, -rw, W, rw), `    END`, `  END VGND`);
  lines.push(`  PIN VPB`, `    DIRECTION INOUT ;`, `    USE POWER ;`, `  END VPB`, `  PIN VNB`, `    DIRECTION INOUT ;`, `    USE GROUND ;`, `  END VNB`, `END ${name}`);
  return lines.join("\n");
}

export const CELLS: [string, string, number, [string, number, string][]][] = [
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
  ["syn_diode_1", "CORE ANTENNACELL", 2, [["DIODE", 0, "INPUT"]]],
  ["syn_tap_1", "CORE WELLTAP", 1, []],
  ["syn_fill_1", "CORE SPACER", 1, []],
  ["syn_fill_2", "CORE SPACER", 2, []],
  ["syn_decap_4", "CORE SPACER", 4, []],
];

/** Pins at both edges, each crossing one track only: two of them abutting clash on every pattern. */
export function edgeMacro(pdk: Pdk): string {
  const text = macro(pdk, "syn_edge_4", "CORE", 4, [["A", 0, "INPUT"], ["Y", 3, "OUTPUT"]]);
  const W = 4 * CFG.site.width;
  const r = (x1: number, x2: number) => `RECT ${um(x1)} ${um(700)} ${um(x2)} ${um(1000)} ;`;
  return text
    .replace(/RECT 0\.145 0\.400 0\.315 1\.300 ;/, r(60, 230))
    .replace(/RECT 1\.525 0\.400 1\.695 1\.300 ;/, r(W - 230, W - 60));
}

export function libraryLef(pdk: Pdk): string {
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
export function libText(name: string, k: number): string {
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

export const LIB_SS = parseLiberty(libText("syn_ss", 1.5));
export const LIB_TT = parseLiberty(libText("syn_tt", 1.0));
export const LIB_FF = parseLiberty(libText("syn_ff", 0.6));
export const CORNERS: StaCorner[] = [
  { name: "ss", libraries: [LIB_SS], rcScale: { res: 1.2, cap: 1.1 } },
  { name: "tt", libraries: [LIB_TT] },
  { name: "ff", libraries: [LIB_FF], rcScale: { res: 0.8, cap: 0.9 } },
];
export const SDC = `create_clock -name clk -period 10 [get_ports clk]
set_input_delay 0.5 -clock clk [all_inputs -no_clocks]
set_output_delay 0.5 -clock clk [all_outputs]
`;
export const TIMING: PnrTiming = { corners: CORNERS, sdc: SDC };

let cached: { pdk: Pdk; lib: StdCellLibrary; table: PinAccessTable; ctx: PnrContext; lef: string } | null = null;
export function setup() {
  if (cached) return cached;
  const base = loadPdk("sky130");
  const pdk: Pdk = { ...base, layout: { ...base.layout!, stdCells: CFG } };
  const lef = libraryLef(pdk);
  const lib = buildStdCellLibrary(lef, CFG, pdk);
  const table = generatePinAccessTable(lib, pdk);
  // the foundry GDS of the synthetic cells: one marker box each, enough for export and the decks' job files
  provideFoundryGds(pdk.id, CFG.gds, writeGds({ name: "syn", userUnit: 0.001, dbUnit: 1e-9, modified: new Date(0), cells: lib.cells.map((c) => ({ name: c.name, boxes: [{ layer: 68, datatype: 20, x1: 0, y1: 0, x2: c.width, y2: 200 }] })) }));
  cached = { pdk, lib, table, ctx: { lib, pdk, pinAccess: table }, lef };
  return cached;
}

// ---------- designs ----------

/** A 16-bit shift register and a registered 4-bit ripple adder (carry in tied low) as Yosys writes it. */
export function adderJson(extraCell?: { name: string; type: string }): YosysJson {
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

export function placedAdder(): { design: PnrDesign; pre: StaNetlist; placement: ReturnType<typeof placeStandardCells> } {
  const { lib, ctx } = setup();
  const pre = parseYosysJsonNetlist(adderJson(), lib);
  const fp = planFloorplan(pre, ctx, { widthUm: 75, heightUm: 35, pins: [{ name: "clk", side: "S", offsetUm: 30 }] });
  const pg = buildPowerGrid(fp, ctx);
  const placement = placeStandardCells(pg, ctx, { maxBinDensity: 0.75 });
  return { design: placement.design, pre, placement };
}


/** A seeded random sequential netlist: flops and two-input gates over the synthetic library. */
export function randomDesign(flops: number, gates: number, seed: number): StaNetlist {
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

// ---------- the synthetic library as an installed package (CLI and MCP tests) ----------

/** The deep-N-well isolation rules the isolated-ground tests use (SKY130's DNWELL and PWELL-in-DNW layers). */
export const ISOLATION: PdkIsolationConfig = { dnwellGds: [64, 18], pwellGds: [122, 16], dnwellEnclosureNm: 3000, nwellRingWidthNm: 2000, nwellRingOverlapNm: 400, outerSubRingWidthNm: 600, dnwellSpacingNm: 6300 };

/**
 * Installs the synthetic library as custom packages under `root` (SKY130's rules with
 * `layout.stdCells`: `synlib` with deep-N-well isolation, `synlib-noiso` without), its LEF, Liberty
 * per corner, CDL and GDS in each package's tech folder, and `synlib-nostd`, the same rules with no
 * `layout.stdCells` (every bundled package declares its standard cells), by pointing
 * LATCHWORKS_CUSTOM_PDKS_DIR and LATCHWORKS_CACHE into `root`. Returns a function that puts both
 * variables back.
 */
/** The id of the custom package `installSynthPdks` installs without `layout.stdCells`. */
export const NO_STDCELLS = "synlib-nostd";

export function installSynthPdks(root: string): () => void {
  const saved = { pdks: process.env.LATCHWORKS_CUSTOM_PDKS_DIR, cache: process.env.LATCHWORKS_CACHE };
  process.env.LATCHWORKS_CUSTOM_PDKS_DIR = join(root, "pdks");
  process.env.LATCHWORKS_CACHE = join(root, "cache");
  const { lib, lef } = setup();
  const raw = JSON.parse(readFileSync(new URL("../pdks/sky130/pdk.json", import.meta.url), "utf8"));
  const gds = writeGds({ name: "syn", userUnit: 0.001, dbUnit: 1e-9, modified: new Date(0), cells: lib.cells.map((c) => ({ name: c.name, boxes: [{ layer: 68, datatype: 20, x1: 0, y1: 0, x2: c.width, y2: 200 }] })) });
  const cdl = CELLS.map(([n, , , pins]) => `.SUBCKT ${n} ${[...pins.map((p) => p[0]), "VPWR", "VGND", "VPB", "VNB"].join(" ")}\n.ENDS ${n}`).join("\n") + "\n";
  for (const [id, stdCells] of [["synlib", { ...CFG, isolation: ISOLATION }], ["synlib-noiso", CFG]] as const) {
    const dir = join(root, "pdks", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "pdk.json"), JSON.stringify({ ...raw, id, name: `Synthetic ${id}`, layout: { ...raw.layout, stdCells } }));
    const tech = join(root, "cache", "pdks", id, raw.version, "tech");
    const put = (file: string, data: string | Uint8Array) => {
      mkdirSync(dirname(join(tech, file)), { recursive: true });
      writeFileSync(join(tech, file), data);
    };
    put(CFG.lef.cells, lef);
    put(CFG.corners.ss, libText("syn_ss", 1.5));
    put(CFG.corners.tt, libText("syn_tt", 1));
    put(CFG.corners.ff, libText("syn_ff", 0.6));
    put(CFG.cdl, cdl);
    put(CFG.gds, gds);
  }
  const { stdCells: _none, ...layout } = raw.layout;
  mkdirSync(join(root, "pdks", NO_STDCELLS), { recursive: true });
  writeFileSync(join(root, "pdks", NO_STDCELLS, "pdk.json"), JSON.stringify({ ...raw, id: NO_STDCELLS, name: "Synthetic package without standard cells", layout }));
  return () => {
    for (const [k, v] of [["LATCHWORKS_CUSTOM_PDKS_DIR", saved.pdks], ["LATCHWORKS_CACHE", saved.cache]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

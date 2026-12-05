// Builds the Tiny Tapeout analog test chip with Latchworks alone: the schematics through the MCP
// server's tools (in process), each block's layout from the generator, the blocks placed in rows
// and routed into one core by the same tool, the core placed in the analog tile, and the
// submission files. See README.md for what it is, the commands to reproduce
// every number in it, and what has and has not been verified.
//
//   node examples/tt-analog-testchip/build.ts <projectDir> [all|schematics|layout|compose|harness|export <outDir>]

import { rmSync } from "node:fs";
import { join } from "node:path";
import { createMcpServer, handleJsonRpc } from "../../tools/mcp-server.ts";
import { readProjectDir, runCli, writeProjectDir } from "../../tools/cli.ts";

const [dir, stage = "all"] = process.argv.slice(2);
if (!dir) {
  console.error("Usage: node examples/tt-analog-testchip/build.ts <projectDir> [all|schematics|layout|compose|harness|export <outDir>]");
  process.exit(2);
}

const server = await createMcpServer({ projectDir: dir, pdk: "sky130", log: () => {} });
let rpcId = 1;
export async function call(name: string, args: Record<string, unknown>): Promise<{ text: string; s: any }> {
  const r: any = await handleJsonRpc(server, { jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } });
  if (!r.result) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  const text = r.result.content.map((c: any) => c.text ?? "").join("\n");
  if (r.result.isError) throw new Error(`${name}: ${text}`);
  return { text, s: r.result.structuredContent };
}
async function patch(cell: string, ops: unknown[]) {
  const r = await call("patch_schematic", { cell, ops });
  const j = JSON.parse(r.text.slice(r.text.indexOf("{")));
  if (!j.ok) throw new Error(`patch ${cell}: ${JSON.stringify(j.errors)}`);
  return j;
}

type Nets = Record<string, string>;
const mos = (name: string, kind: "nmos" | "pmos", w: number, l: number, c: Nets, m = 1) => ({ op: "add_device", name, device: kind, params: { w, l, ...(m > 1 ? { m } : {}) }, connections: c });
const pin = (name: string, dir: "in" | "out" | "inout") => ({ op: "add_part", kind: "pin", name, props: { dir }, connections: { p: name } });
const block = (name: string, cell: string, c: Nets) => ({ op: "add_part", kind: "block", name, props: { cell }, connections: c });
/** An inverter: PMOS over NMOS, both bodies on their rails. */
const inv = (n: string, a: string, y: string, wn: number, wp: number, l: number, m = 1) => [
  mos(`MP${n}`, "pmos", wp, l, { d: y, g: a, s: "vdd", b: "vdd" }, m),
  mos(`MN${n}`, "nmos", wn, l, { d: y, g: a, s: "0", b: "0" }, m),
];

// ---------- the design ----------

/**
 * Ring stages, their sizes, the divider's depth, and Tiny Tapeout's path from each analog pin to
 * its pad (up to 500 Ω in series, 5 pF at the pad).
 */
export const DESIGN = { stages: 7, ringL: 1, ringWn: 0.42, ringWp: 0.84, dividers: 4, padR: 500, padC: 5e-12 };

/** The pad path off the chip: `net` through the series resistance to `pad`, loaded there. */
const padPath = (net: string, pad = "pad") => [
  { op: "add_part", kind: "res", name: "RPAD", props: { value: String(DESIGN.padR) }, connections: { p: net, n: pad } },
  { op: "set_params", name: "RPAD", params: { offChip: true } },
  { op: "add_part", kind: "cap", name: "CPAD", props: { value: String(DESIGN.padC) }, connections: { p: pad, n: "0" } },
  { op: "set_params", name: "CPAD", params: { offChip: true } },
];

async function schematics() {
  const { stages, ringL, ringWn, ringWp } = DESIGN;
  // Ring oscillator: odd ring of inverters, tapped by a minimum inverter.
  const nodes = Array.from({ length: stages }, (_, i) => `r${i + 1}`);
  await patch("ring", [
    pin("out", "out"),
    ...nodes.flatMap((a, i) => inv(String(i + 1), a, nodes[(i + 1) % stages], ringWn, ringWp, ringL)),
    ...inv("T", nodes[stages - 1], "out", 0.42, 0.84, 0.15),
  ]);
  // Long enough for the slow corners after layout (the wiring slows the ring about 2.5x).
  await call("set_analyses", { cell: "ring", tran: { stop: 100e-9, step: 5e-12, uic: true } });
  await call("set_specs", { cell: "ring", upsert: [{ name: "Ring frequency", analysis: "tran", kind: "freq", signal: "out", from: 20e-9 }, { name: "Swing", analysis: "tran", kind: "pkpk", signal: "out", from: 20e-9, min: 1.5 }] });
  // Divide by two: a true single-phase clock flip-flop whose inverted output is its own input,
  // then an inverter to drive the next stage.
  await patch("div2", [
    pin("clk", "in"), pin("out", "out"),
    mos("MP1", "pmos", 0.84, 0.15, { d: "n1", g: "q", s: "vdd", b: "vdd" }),
    mos("MP2", "pmos", 0.84, 0.15, { d: "x", g: "clk", s: "n1", b: "vdd" }),
    mos("MN1", "nmos", 0.42, 0.15, { d: "x", g: "q", s: "0", b: "0" }),
    mos("MP3", "pmos", 0.84, 0.15, { d: "y", g: "clk", s: "vdd", b: "vdd" }),
    mos("MN2", "nmos", 0.42, 0.15, { d: "y", g: "x", s: "n2", b: "0" }),
    mos("MN3", "nmos", 0.42, 0.15, { d: "n2", g: "clk", s: "0", b: "0" }),
    mos("MP4", "pmos", 0.84, 0.15, { d: "q", g: "y", s: "vdd", b: "vdd" }),
    mos("MN4", "nmos", 0.42, 0.15, { d: "q", g: "clk", s: "n3", b: "0" }),
    mos("MN5", "nmos", 0.42, 0.15, { d: "n3", g: "y", s: "0", b: "0" }),
    ...inv("O", "q", "out", 0.42, 0.84, 0.15),
    { op: "add_part", kind: "vsource", name: "VCLK", props: { pulse: { v1: 0, v2: 1.8, period: 2e-9, width: 1e-9, rise: 50e-12, fall: 50e-12 } }, connections: { p: "clk", n: "0" } },
  ]);
  await call("set_analyses", { cell: "div2", tran: { stop: 40e-9, step: 5e-12 } });
  await call("set_specs", { cell: "div2", upsert: [{ name: "Output frequency", analysis: "tran", kind: "freq", signal: "out", from: 10e-9, min: 249e6, max: 251e6 }] });

  // Pad driver: two inverters, the last sized for the pad's load without passing the pin's
  // current limit.
  await patch("drv", [
    pin("a", "in"), pin("y", "out"), ...inv("1", "a", "m", 0.84, 1.68, 0.15), ...inv("2", "m", "y", 2, 4, 0.15),
    { op: "add_part", kind: "vsource", name: "VA", props: { pulse: { v1: 0, v2: 1.8, period: 60e-9, width: 30e-9, rise: 1e-9, fall: 1e-9 } }, connections: { p: "a", n: "0" } },
    { op: "add_part", kind: "cap", name: "CPAD", props: { value: String(DESIGN.padC) }, connections: { p: "y", n: "0" } },
    { op: "set_params", name: "CPAD", params: { offChip: true } },
  ]);
  await call("set_analyses", { cell: "drv", tran: { stop: 120e-9, step: 50e-12 } });
  await call("set_specs", { cell: "drv", upsert: [
    { name: "Rise time into the pad", analysis: "tran", kind: "rise", signal: "y", max: 25e-9 },
    { name: "Peak supply current", analysis: "tran", kind: "min", signal: "i(vsupply_core)", min: -4e-3 },
  ] });

  // The oscillator: ring, divider chain and driver, loaded by the pad.
  const { dividers } = DESIGN;
  const clocks = ["fring", ...Array.from({ length: dividers }, (_, i) => `d${i + 1}`)];
  await patch("osc", [
    pin("fout", "out"),
    block("XRING", "ring", { out: "fring" }),
    ...Array.from({ length: dividers }, (_, i) => block(`XD${i + 1}`, "div2", { clk: clocks[i], out: clocks[i + 1] })),
    block("XDRV", "drv", { a: clocks[dividers], y: "fout" }),
    ...padPath("fout"),
  ]);
  // Long enough for the slowest corner after layout to show several output periods.
  await call("set_analyses", { cell: "osc", tran: { stop: 2.4e-6, step: 25e-12, uic: true } });
  await call("set_specs", { cell: "osc", upsert: [
    // Measured at the pad, past the 500 Ω, as a probe on the board sees it.
    { name: "Output frequency", analysis: "tran", kind: "freq", signal: "pad", from: 600e-9, min: 1e6, max: 30e6 },
    { name: "Output swing", analysis: "tran", kind: "pkpk", signal: "pad", from: 600e-9, min: 1.5 },
    { name: "Supply current", analysis: "tran", kind: "mean", signal: "i(vsupply_core)", from: 600e-9 },
    { name: "Peak supply current", analysis: "tran", kind: "min", signal: "i(vsupply_core)", from: 600e-9, min: -4e-3 },
  ] });

  // Two-stage Miller op-amp from the starter circuit, as a unity-gain buffer: the bias current
  // comes in on a pin, the compensation capacitor and nulling resistor are the package's MIM
  // capacitor and high-resistance poly, and the load is the pad.
  await patch("opamp", [{ op: "insert_template", templateId: "miller_opamp", cellName: "opamp", mode: "replace" }]);
  // The starter names its inner nets (ib, tail, x, o1, cz, fb), so the pins connect by name.
  await patch("opamp", [
    pin("ib", "in"), pin("inp", "in"), pin("out", "out"),
    { op: "remove_part", name: "CC" }, { op: "add_device", name: "CC", device: "cap_mim_m3_1", params: { w: 22, l: 22 }, connections: { p: "o1", n: "cz" } },
    { op: "remove_part", name: "RZ" }, { op: "add_device", name: "RZ", device: "res_high_po", params: { w: 1.41, l: 7.7 }, connections: { p: "cz", n: "out", b: "0" } },
    // The starter's load becomes the pad path: 500 Ω to the pad, 5 pF there.
    { op: "remove_part", name: "CL" },
    ...padPath("out"),
    // A 0.4 V step on the input for the slew rate; the operating point stays at mid-supply.
    { op: "remove_part", name: "V1" },
    { op: "add_part", kind: "vsource", name: "V1", props: { pulse: { v1: 0.9, v2: 1.3, delay: 100e-9, period: 2e-6, width: 1e-6, rise: 1e-9, fall: 1e-9 }, ac: 1 }, connections: { p: "inp", n: "0" } },
  ]);
  // The starter's loop-gain analysis (stb at the probe IP1) stays on; after layout the probe is
  // kept as the loop's break in the extraction.
  await call("set_analyses", { cell: "opamp", op: true, tran: { stop: 2e-6, step: 1e-9 }, dc: { source: "V1", start: 0, stop: 1.8, step: 0.01 }, ac: { input: "V1", start: 1e3, stop: 1e9, points: 20 } });
  await call("set_specs", { cell: "opamp", upsert: [
    // The input rests at 0.9 V, so the offset is this less 0.9 V.
    { name: "Output at rest", analysis: "op", kind: "op", signal: "out", min: 0.89, max: 0.91 },
    // Transient and AC at the pad, past the 500 Ω, as the board sees them.
    { name: "Slew rate (rising)", analysis: "tran", kind: "slew", signal: "pad", edge: "rise", from: 50e-9, to: 1e-6, min: 5e6 },
    { name: "Slew rate (falling)", analysis: "tran", kind: "slew", signal: "pad", edge: "fall", from: 1.05e-6, to: 2e-6, min: 5e6 },
    { name: "Step overshoot", analysis: "tran", kind: "overshoot", signal: "pad", from: 50e-9, to: 1e-6, max: 20 },
    { name: "Closed-loop bandwidth", analysis: "ac", kind: "bandwidth", signal: "pad", min: 10e6 },
    { name: "Closed-loop peaking", analysis: "ac", kind: "peaking", signal: "pad", max: 3 },
    ...[0.2, 0.4, 0.6, 1.2, 1.4, 1.6].map((v) => ({ name: `Output at ${v} V in`, analysis: "dc", kind: "value", signal: "out", at: v })),
  ] });

  // Bare transistors for I-V: each diode-connected on its own pin (one pin per device).
  await patch("dut", [
    pin("nd", "inout"), pin("pd", "inout"),
    mos("MN", "nmos", 2, 0.5, { d: "nd", g: "nd", s: "0", b: "0" }),
    mos("MP", "pmos", 2, 0.5, { d: "pd", g: "pd", s: "vdd", b: "vdd" }),
    { op: "add_part", kind: "vsource", name: "VN", props: { dc: 0.9 }, connections: { p: "nd", n: "0" } },
    { op: "add_part", kind: "vsource", name: "VP", props: { dc: 0.9 }, connections: { p: "pd", n: "0" } },
  ]);
  // A sweep of the PMOS pin for its curve; the specs read it at two points: near threshold
  // (|Vgs| = 0.9 V) and above it (|Vgs| = 1.2 V, the pin at 0.6 V).
  await call("set_analyses", { cell: "dut", op: true, tran: false, dc: { source: "VP", start: 0, stop: 1.8, step: 0.01 } });
  // The chip: the three blocks side by side, sharing only the supplies.
  await patch("chip", [
    ...["fout", "ib", "inp", "out", "nd", "pd"].map((n) => pin(n, n === "fout" || n === "out" ? "out" : n === "ib" || n === "inp" ? "in" : "inout")),
    block("XOSC", "osc", { fout: "fout" }),
    block("XOPA", "opamp", { ib: "ib", inp: "inp", out: "out" }),
    block("XDUT", "dut", { nd: "nd", pd: "pd" }),
    // The blocks reach the supplies by their global names; the sheet shows both rails.
    { op: "add_part", kind: "gnd" }, { op: "add_part", kind: "vdd" },
  ]);
  await call("set_specs", { cell: "dut", upsert: [
    { name: "NMOS current at 0.9 V", analysis: "op", kind: "current", signal: "VN" },
    { name: "PMOS current at 0.9 V", analysis: "op", kind: "current", signal: "VP" },
    ...[0.9, 0.6].map((v) => ({ name: `PMOS current, pin at ${v} V`, analysis: "dc", kind: "value", signal: "i(vvp)", at: v })),
  ] });
}

/** Generates each leaf block's layout with Latchworks' generator and saves it to the cell. */
async function leafLayouts() {
  for (const cell of ["ring", "div2", "drv", "opamp", "dut"]) {
    const r = await call("generate_and_verify_layout", { cell, save: true, pex: false });
    const j = JSON.parse(r.text.slice(r.text.indexOf("{")));
    console.log(`${cell}: ${j.layout.widthUm} x ${j.layout.heightUm} µm, ${j.layout.devices} devices, DRC ${j.drc.violations}, LVS ${j.lvs.verdict}`);
    if (!j.drc.clean || !j.lvs.clean) throw new Error(`${cell}: ${JSON.stringify({ drc: j.drc, lvs: j.lvs })}`);
  }
}

// ---------- composing blocks into one layout ----------

/**
 * The oscillator and the chip from their blocks' saved layouts, with the generator's block rows
 * (top row first): every connection between the blocks routed, supplies on the north edge and
 * signals on the south, each checked with the built-in DRC and LVS and saved.
 */
async function composeAll() {
  const rows: Record<string, string[][]> = {
    osc: [["XD3", "XD4"], ["XD1", "XD2"], ["XRING", "XDRV"]],
    // The tile's analog pins are on its south edge: the blocks with the most of them go at the bottom.
    chip: [["XOSC"], ["XOPA", "XDUT"]],
  };
  for (const [cell, blockRows] of Object.entries(rows)) {
    const r = await call("generate_and_verify_layout", { cell, save: true, pex: false, useSavedBlocks: true, blockRows });
    const j = JSON.parse(r.text.slice(r.text.indexOf("{")));
    console.log(`${cell}: ${j.layout.widthUm} x ${j.layout.heightUm} µm, DRC ${j.drc.violations}, LVS ${j.lvs.verdict}${j.layout.notes?.length ? `\n  ${j.layout.notes.join("\n  ")}` : ""}`);
    if (!j.drc.clean || !j.lvs.clean) throw new Error(`${cell}: ${JSON.stringify({ drc: j.drc, lvs: j.lvs })}`);
    // Every port must reach the edge (the harness wires the tile's pins to them).
    const stuck = (j.layout.notes ?? []).filter((n: string) => /^(Port|Routing) /.test(n));
    if (stuck.length) throw new Error(`${cell}: ${stuck.join(" ")}`);
  }
  // The MCP server starts a new project with an empty cell; the chip does not use it.
  const project = readProjectDir(dir);
  project.name = "tt-analog-testchip";
  const unused = project.cells.filter((c) => c.name === "top" && !c.parts.length);
  project.cells = project.cells.filter((c) => !unused.includes(c));
  for (const c of unused) rmSync(join(dir, "cells", `${c.name}.cell.json`), { force: true });
  writeProjectDir(dir, project);
}

/** Runs the command line as a user would, failing on a non-zero exit. */
async function cli(args: string[]) {
  const r = await runCli(args);
  console.log(`$ latchworks ${args.join(" ")}\n${(r.stdout + r.stderr).trim()}`);
  if (r.code !== 0) throw new Error(`exit ${r.code}: ${args.join(" ")}`);
}

/** The core in the analog tile: each signal on an analog pin, the supplies on the tile's stripes. */
const PINS = "ua[0]=fout,ua[1]=inp,ua[2]=out,ua[3]=ib,ua[4]=nd,ua[5]=pd";
const TOP = "tt_um_latchworks_testchip";

if (stage === "schematics" || stage === "all") await schematics();
if (stage === "layout" || stage === "all") await leafLayouts();
if (stage === "compose" || stage === "all") await composeAll();
if (stage === "harness" || stage === "all") await cli(["harness", dir, "--cell", "chip", "--pins", PINS, "--power", "VPWR=vdd,VGND=0", "--save"]);
if (stage === "export") {
  const out = process.argv[4];
  if (!out) throw new Error("Give the folder for the submission files: build.ts <projectDir> export <outDir>");
  await cli(["export", dir, "--cell", "chip", "--format", "tapeout", "--unpack", "--out", out, "--top", TOP, "--title", "Latchworks analog test chip",
    "--description", "Ring oscillator divided by 16, two-stage Miller op-amp as a unity-gain buffer, diode-connected NMOS and PMOS",
    "--uses", "ua[0]=oscillator output (ring / 16),ua[1]=op-amp input,ua[2]=op-amp output,ua[3]=op-amp bias (drive 20 uA into it),ua[4]=NMOS 2/0.5 diode,ua[5]=PMOS 2/0.5 diode"]);
}
process.exit(0);

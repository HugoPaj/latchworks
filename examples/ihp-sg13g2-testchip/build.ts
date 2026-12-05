// Builds the IHP SG13G2 BiCMOS test chip with Latchworks alone: the schematics through the MCP
// server's tools (in process), each block's layout from the generator, the blocks placed in rows
// and routed into one core by the same tool, the pad ring, bond pads and seal ring around it
// (`cli padring`), dummy fill (`cli density --fill --save`), and the tapeout files (`cli export`).
// See README.md for what it is, the commands to reproduce every number in it, and what has and
// has not been verified.
//
//   node examples/ihp-sg13g2-testchip/build.ts <projectDir> [all|schematics|layout|compose|padring|fill|export <outDir>]

import { rmSync } from "node:fs";
import { join } from "node:path";
import { createMcpServer, handleJsonRpc } from "../../tools/mcp-server.ts";
import { readProjectDir, runCli, writeProjectDir } from "../../tools/cli.ts";

const [dir, stage = "all"] = process.argv.slice(2);
if (!dir) {
  console.error("Usage: node examples/ihp-sg13g2-testchip/build.ts <projectDir> [all|schematics|layout|compose|padring|fill|export <outDir>]");
  process.exit(2);
}

const server = await createMcpServer({ projectDir: dir, pdk: "ihp-sg13g2", log: () => {} });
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
const NMOS = "sg13_lv_nmos", PMOS = "sg13_lv_pmos";
const mos = (name: string, kind: "nmos" | "pmos", w: number, l: number, c: Nets, m = 1) => ({ op: "add_device", name, device: kind === "nmos" ? NMOS : PMOS, params: { w, l, ...(m > 1 ? { m } : {}) }, connections: c });
const dev = (name: string, device: string, params: Record<string, number>, c: Nets) => ({ op: "add_device", name, device, params, connections: c });
const pin = (name: string, dir: "in" | "out" | "inout") => ({ op: "add_part", kind: "pin", name, props: { dir }, connections: { p: name } });
const block = (name: string, cell: string, c: Nets) => ({ op: "add_part", kind: "block", name, props: { cell }, connections: c });
/** An inverter: PMOS over NMOS, both bodies on their rails. */
const inv = (n: string, a: string, y: string, wn: number, wp: number, l: number, m = 1) => [
  mos(`MP${n}`, "pmos", wp, l, { d: y, g: a, s: "vdd", b: "vdd" }, m),
  mos(`MN${n}`, "nmos", wn, l, { d: y, g: a, s: "0", b: "0" }, m),
];

// ---------- the design ----------

/**
 * Ring stages and sizes, the divider's depth, the HBT stage's bias, and what each signal pad
 * carries off the chip: the bond pad with the I/O cell's ESD diodes, and an active probe.
 */
export const DESIGN = { stages: 7, ringL: 1, ringWn: 0.5, ringWp: 1, dividers: 4, padC: 2e-12, probeC: 1e-12, hbtIb: 100e-6 };

/** What loads a signal pad off the core: the bond pad and its ESD (CPAD), and the probe on it (CPRB). */
const padLoad = (net: string) => [
  { op: "add_part", kind: "cap", name: "CPAD", props: { value: String(DESIGN.padC) }, connections: { p: net, n: "0" } },
  { op: "set_params", name: "CPAD", params: { offChip: true } },
  { op: "add_part", kind: "cap", name: "CPRB", props: { value: String(DESIGN.probeC) }, connections: { p: net, n: "0" } },
  { op: "set_params", name: "CPRB", params: { offChip: true } },
];

async function schematics() {
  const { stages, ringL, ringWn, ringWp, dividers } = DESIGN;

  // ---- HBT common-emitter amplifier ----
  // QREF, diode-connected on the `ib` pin, mirrors the current driven into it to Q1 through the
  // base resistor RB (high-resistance poly, which also isolates the input from the bias). The
  // input comes in through the MIM capacitor CIN (two 28 µm plates in parallel: a plate wider than
  // 30 µm both ways needs slots, Slt.c); RC (P+ poly) is the collector load. The `ib`
  // pin is also the bare HBT: forcing a current into it and reading its voltage gives VBE(IC).
  await patch("hbt", [
    pin("ib", "in"), pin("in", "in"), pin("out", "out"),
    dev("QREF", "npn13G2", { nx: 1 }, { c: "ib", b: "ib", e: "0", s: "0" }),
    dev("Q1", "npn13G2", { nx: 1 }, { c: "out", b: "base", e: "0", s: "0" }),
    dev("RB", "rhigh", { w: 0.5, l: 80 }, { p: "ib", n: "base", b: "0" }),
    dev("CIN", "cap_cmim", { w: 28, l: 28, m: 2 }, { p: "in", n: "base" }),
    dev("RC", "rppd", { w: 1, l: 22 }, { p: "vdd", n: "out", b: "0" }),
    { op: "add_part", kind: "isource", name: "IB", props: { dc: DESIGN.hbtIb }, connections: { p: "vdd", n: "ib" } },
    { op: "set_params", name: "IB", params: { offChip: true } },
    { op: "add_part", kind: "vsource", name: "VIN", props: { dc: 0, ac: 1, sine: { offset: 0, amplitude: 5e-3, freq: 2e6 } }, connections: { p: "in", n: "0" } },
    ...padLoad("out"),
  ]);
  await call("set_analyses", { cell: "hbt", op: true, tran: { stop: 4e-6, step: 2e-9 }, ac: { input: "VIN", start: 1e3, stop: 10e9, points: 20 } });
  await call("set_specs", { cell: "hbt", upsert: [
    { name: "Collector at rest", analysis: "op", kind: "op", signal: "out", min: 0.5, max: 1.0 },
    { name: "Bias pin voltage (VBE)", analysis: "op", kind: "op", signal: "ib" },
    { name: "Supply current", analysis: "op", kind: "op", signal: "i(vsupply_core)" },
    { name: "Gain at 300 kHz", analysis: "ac", kind: "gain_at", signal: "out", at: 300e3 },
    { name: "Gain at 2 MHz", analysis: "ac", kind: "gain_at", signal: "out", at: 2e6, min: 18 },
    { name: "Gain at 20 MHz", analysis: "ac", kind: "gain_at", signal: "out", at: 20e6 },
    { name: "Output swing, 5 mV at 2 MHz in", analysis: "tran", kind: "pkpk", signal: "out", from: 2e-6 },
  ] });

  // ---- Ring oscillator divided by 16 ----
  const nodes = Array.from({ length: stages }, (_, i) => `r${i + 1}`);
  await patch("ring", [
    pin("out", "out"),
    ...nodes.flatMap((a, i) => inv(String(i + 1), a, nodes[(i + 1) % stages], ringWn, ringWp, ringL)),
    ...inv("T", nodes[stages - 1], "out", 0.5, 1, 0.13),
  ]);
  await call("set_analyses", { cell: "ring", tran: { stop: 100e-9, step: 5e-12, uic: true } });
  await call("set_specs", { cell: "ring", upsert: [{ name: "Ring frequency", analysis: "tran", kind: "freq", signal: "out", from: 20e-9 }, { name: "Swing", analysis: "tran", kind: "pkpk", signal: "out", from: 20e-9, min: 1 }] });
  // Divide by two: a true single-phase clock flip-flop whose inverted output is its own input,
  // then an inverter to drive the next stage.
  await patch("div2", [
    pin("clk", "in"), pin("out", "out"),
    mos("MP1", "pmos", 1, 0.13, { d: "n1", g: "q", s: "vdd", b: "vdd" }),
    mos("MP2", "pmos", 1, 0.13, { d: "x", g: "clk", s: "n1", b: "vdd" }),
    mos("MN1", "nmos", 0.5, 0.13, { d: "x", g: "q", s: "0", b: "0" }),
    mos("MP3", "pmos", 1, 0.13, { d: "y", g: "clk", s: "vdd", b: "vdd" }),
    mos("MN2", "nmos", 0.5, 0.13, { d: "y", g: "x", s: "n2", b: "0" }),
    mos("MN3", "nmos", 0.5, 0.13, { d: "n2", g: "clk", s: "0", b: "0" }),
    mos("MP4", "pmos", 1, 0.13, { d: "q", g: "y", s: "vdd", b: "vdd" }),
    mos("MN4", "nmos", 0.5, 0.13, { d: "q", g: "clk", s: "n3", b: "0" }),
    mos("MN5", "nmos", 0.5, 0.13, { d: "n3", g: "y", s: "0", b: "0" }),
    ...inv("O", "q", "out", 0.5, 1, 0.13),
    { op: "add_part", kind: "vsource", name: "VCLK", props: { pulse: { v1: 0, v2: 1.2, period: 2e-9, width: 1e-9, rise: 50e-12, fall: 50e-12 } }, connections: { p: "clk", n: "0" } },
  ]);
  await call("set_analyses", { cell: "div2", tran: { stop: 40e-9, step: 5e-12 } });
  await call("set_specs", { cell: "div2", upsert: [{ name: "Output frequency", analysis: "tran", kind: "freq", signal: "out", from: 10e-9, min: 249e6, max: 251e6 }] });
  // Pad driver: two inverters, the last sized for the pad and probe.
  await patch("drv", [
    pin("a", "in"), pin("y", "out"), ...inv("1", "a", "m", 1, 2, 0.13), ...inv("2", "m", "y", 3, 6, 0.13),
    { op: "add_part", kind: "vsource", name: "VA", props: { pulse: { v1: 0, v2: 1.2, period: 60e-9, width: 30e-9, rise: 1e-9, fall: 1e-9 } }, connections: { p: "a", n: "0" } },
    ...padLoad("y"),
  ]);
  await call("set_analyses", { cell: "drv", tran: { stop: 120e-9, step: 50e-12 } });
  await call("set_specs", { cell: "drv", upsert: [
    { name: "Rise time into the pad", analysis: "tran", kind: "rise", signal: "y", max: 10e-9 },
    { name: "Peak supply current", analysis: "tran", kind: "min", signal: "i(vsupply_core)" },
  ] });
  const clocks = ["fring", ...Array.from({ length: dividers }, (_, i) => `d${i + 1}`)];
  await patch("osc", [
    pin("fout", "out"),
    block("XRING", "ring", { out: "fring" }),
    ...Array.from({ length: dividers }, (_, i) => block(`XD${i + 1}`, "div2", { clk: clocks[i], out: clocks[i + 1] })),
    block("XDRV", "drv", { a: clocks[dividers], y: "fout" }),
    ...padLoad("fout"),
  ]);
  await call("set_analyses", { cell: "osc", tran: { stop: 2e-6, step: 20e-12, uic: true } });
  await call("set_specs", { cell: "osc", upsert: [
    { name: "Output frequency", analysis: "tran", kind: "freq", signal: "fout", from: 500e-9 },
    { name: "Output swing", analysis: "tran", kind: "pkpk", signal: "fout", from: 500e-9, min: 1 },
    { name: "Supply current", analysis: "tran", kind: "mean", signal: "i(vsupply_core)", from: 500e-9 },
    { name: "Peak supply current", analysis: "tran", kind: "min", signal: "i(vsupply_core)", from: 500e-9 },
  ] });

  // ---- Two-stage Miller op-amp as a unity-gain buffer ----
  // The starter circuit, with the package's MIM capacitor for the Miller capacitor and P+ poly
  // for the nulling resistor (the starter uses ideal parts), the pad and probe as the load.
  await patch("opamp", [{ op: "insert_template", templateId: "miller_opamp", cellName: "opamp", mode: "replace" }]);
  await patch("opamp", [
    pin("ib", "in"), pin("inp", "in"), pin("out", "out"),
    { op: "remove_part", name: "CC" }, { op: "add_device", name: "CC", device: "cap_cmim", params: { w: 26, l: 26 }, connections: { p: "o1", n: "cz" } },
    { op: "remove_part", name: "RZ" }, { op: "add_device", name: "RZ", device: "rppd", params: { w: 1, l: 7.4 }, connections: { p: "cz", n: "out", b: "0" } },
    { op: "remove_part", name: "CL" },
    ...padLoad("out"),
    { op: "remove_part", name: "V1" },
    { op: "add_part", kind: "vsource", name: "V1", props: { pulse: { v1: 0.6, v2: 0.8, delay: 100e-9, period: 2e-6, width: 1e-6, rise: 1e-9, fall: 1e-9 }, ac: 1 }, connections: { p: "inp", n: "0" } },
  ]);
  await call("set_analyses", { cell: "opamp", op: true, tran: { stop: 2e-6, step: 1e-9 }, dc: { source: "V1", start: 0, stop: 1.2, step: 0.01 }, ac: { input: "V1", start: 1e3, stop: 1e9, points: 20 } });
  await call("set_specs", { cell: "opamp", upsert: [
    { name: "Output at rest", analysis: "op", kind: "op", signal: "out", min: 0.59, max: 0.61 },
    { name: "Supply current", analysis: "op", kind: "op", signal: "i(vsupply_core)" },
    { name: "Slew rate (rising)", analysis: "tran", kind: "slew", signal: "out", edge: "rise", from: 50e-9, to: 1e-6 },
    { name: "Slew rate (falling)", analysis: "tran", kind: "slew", signal: "out", edge: "fall", from: 1.05e-6, to: 2e-6 },
    { name: "Step overshoot", analysis: "tran", kind: "overshoot", signal: "out", from: 50e-9, to: 1e-6, max: 20 },
    { name: "Closed-loop bandwidth", analysis: "ac", kind: "bandwidth", signal: "out" },
    { name: "Closed-loop peaking", analysis: "ac", kind: "peaking", signal: "out", max: 3 },
    ...[0.3, 0.45, 0.75, 0.9, 1.0].map((v) => ({ name: `Output at ${v} V in`, analysis: "dc", kind: "value", signal: "out", at: v })),
  ] });

  // ---- The chip: the three blocks side by side, sharing only the supplies ----
  await patch("chip", [
    pin("fout", "out"), pin("ainp", "in"), pin("aout", "out"), pin("aib", "in"), pin("hin", "in"), pin("hout", "out"), pin("hib", "in"),
    block("XOSC", "osc", { fout: "fout" }),
    block("XOPA", "opamp", { ib: "aib", inp: "ainp", out: "aout" }),
    block("XHBT", "hbt", { ib: "hib", in: "hin", out: "hout" }),
    { op: "add_part", kind: "gnd" }, { op: "add_part", kind: "vdd" },
  ]);
}

/** Generates each leaf block's layout with Latchworks' generator and saves it to the cell. */
async function leafLayouts() {
  for (const cell of ["hbt", "ring", "div2", "drv", "opamp"]) {
    const r = await call("generate_and_verify_layout", { cell, save: true, pex: false });
    const j = JSON.parse(r.text.slice(r.text.indexOf("{")));
    console.log(`${cell}: ${j.layout.widthUm} x ${j.layout.heightUm} µm, ${j.layout.devices} devices, DRC ${j.drc.violations}, LVS ${j.lvs.verdict}`);
    if (!j.drc.clean || !j.lvs.clean) throw new Error(`${cell}: ${JSON.stringify({ drc: j.drc, lvs: j.lvs })}`);
  }
}

/**
 * The oscillator and the chip's core from their blocks' saved layouts, in the generator's block
 * rows (top row first): every connection between the blocks routed, each port on a pin at the
 * north or south edge, each checked with the built-in DRC and LVS and saved.
 */
async function composeAll() {
  const rows: Record<string, string[][]> = {
    osc: [["XD3", "XD4"], ["XD1", "XD2"], ["XRING", "XDRV"]],
    chip: [["XHBT"], ["XOSC", "XOPA"]],
  };
  // Each of the chip's pins on the core edge that faces its pad (PADS), so no ring wire crosses the core.
  const pinEdges: Record<string, Record<string, "N" | "S">> = { osc: { fout: "N" }, chip: { hin: "N", hout: "N", hib: "N", fout: "N", ainp: "S", aout: "S", aib: "S" } };
  for (const [cell, blockRows] of Object.entries(rows)) {
    const r = await call("generate_and_verify_layout", { cell, save: true, pex: false, useSavedBlocks: true, blockRows, ...(pinEdges[cell] ? { pinEdges: pinEdges[cell] } : {}) });
    const j = JSON.parse(r.text.slice(r.text.indexOf("{")));
    console.log(`${cell}: ${j.layout.widthUm} x ${j.layout.heightUm} µm, DRC ${j.drc.violations}, LVS ${j.lvs.verdict}${j.layout.notes?.length ? `\n  ${j.layout.notes.join("\n  ")}` : ""}`);
    if (!j.drc.clean || !j.lvs.clean) throw new Error(`${cell}: ${JSON.stringify({ drc: j.drc, lvs: j.lvs })}`);
    const stuck = (j.layout.notes ?? []).filter((n: string) => /^(Port|Routing) /.test(n));
    if (stuck.length) throw new Error(`${cell}: ${stuck.join(" ")}`);
  }
  // The MCP server starts a new project with an empty cell; the chip does not use it.
  const project = readProjectDir(dir);
  project.name = "ihp-sg13g2-testchip";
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

/**
 * The pads: the HBT stage and the oscillator on the north side, the op-amp on the south (the HBT
 * stage is the core's top row, the oscillator and the op-amp its bottom row, and the oscillator's
 * output comes out on the core's north edge), the core supply and ground on the east, the I/O supply
 * and ground (which only the pads' ESD uses) on the west. Every signal pad is IHP's analog pad
 * (`io_analog`: the bond pad with its ESD diodes, wired straight to the core).
 */
export const PADS = "N:analog:hin,N:analog:hout,N:analog:hib,N:analog:fout,S:analog:ainp,S:analog:aout,S:analog:aib,E:vdd,E:vss,W:iovdd,W:iovss";
export const TOP = "lw_ihp_testchip";

if (stage === "schematics" || stage === "all") await schematics();
if (stage === "layout" || stage === "all") await leafLayouts();
if (stage === "compose" || stage === "all") await composeAll();
// The pad ring, bond pads and seal ring around the core, on the smallest die that holds them.
if (stage === "padring" || stage === "all") await cli(["padring", dir, "--cell", "chip", "--pads", PADS, "--supply", "vdd", "--ground", "0", "--save"]);
// Dummy fill over the whole die, kept with the chip's layout.
if (stage === "fill" || stage === "all") await cli(["density", dir, "--cell", "chip", "--fill", "--save"]);
if (stage === "export") {
  const out = process.argv[4];
  if (!out) throw new Error("Give the folder for the tapeout files: build.ts <projectDir> export <outDir>");
  await cli(["export", dir, "--cell", "chip", "--format", "tapeout", "--unpack", "--out", out, "--top", TOP, "--title", "Latchworks IHP SG13G2 BiCMOS test chip",
    "--description", "SiGe HBT common-emitter stage, two-stage Miller op-amp as a unity-gain buffer, ring oscillator divided by 16"]);
}
process.exit(0);

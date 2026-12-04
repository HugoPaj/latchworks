// Builds the Tiny Tapeout analog test chip with Latchworks alone: the schematics through the MCP
// server's tools (in process), each block's layout from the generator, the blocks placed and
// routed into one core with Latchworks' hierarchy and router functions, the core placed in the
// analog tile, and the submission files. See README.md for what it is, the commands to reproduce
// every number in it, and what has and has not been verified.
//
//   node examples/tt-analog-testchip/build.ts <projectDir> [all|schematics|layout|compose|harness|export <outDir>]

import { rmSync } from "node:fs";
import { join } from "node:path";
import { createMcpServer, handleJsonRpc } from "../../tools/mcp-server.ts";
import { readProjectDir, runCli, writeProjectDir } from "../../tools/cli.ts";
import { applyRouteSegments, assistRoute, computeRatsnest, runDrc, runLvs, type LayerName, type LayoutCell } from "../../core/layout.ts";
import { placeSubcell } from "../../core/layout-hierarchy.ts";
import { addPin } from "../../core/layout-edit.ts";
import { refBoxOf } from "../../core/layout-spatial.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import { toCircuit } from "../../core/model/circuit.ts";
import type { Project } from "../../core/model/types.ts";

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

/** Ring stages, their sizes, and the divider's depth. */
export const DESIGN = { stages: 7, ringL: 1, ringWn: 0.42, ringWp: 0.84, dividers: 3, padC: 5e-12 };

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
  const { dividers, padC } = DESIGN;
  const clocks = ["fring", ...Array.from({ length: dividers }, (_, i) => `d${i + 1}`)];
  await patch("osc", [
    pin("fout", "out"),
    block("XRING", "ring", { out: "fring" }),
    ...Array.from({ length: dividers }, (_, i) => block(`XD${i + 1}`, "div2", { clk: clocks[i], out: clocks[i + 1] })),
    block("XDRV", "drv", { a: clocks[dividers], y: "fout" }),
    { op: "add_part", kind: "cap", name: "CPAD", props: { value: String(padC) }, connections: { p: "fout", n: "0" } },
    { op: "set_params", name: "CPAD", params: { offChip: true } },
  ]);
  await call("set_analyses", { cell: "osc", tran: { stop: 1.2e-6, step: 20e-12, uic: true } });
  await call("set_specs", { cell: "osc", upsert: [
    { name: "Output frequency", analysis: "tran", kind: "freq", signal: "fout", from: 400e-9, min: 1e6, max: 60e6 },
    // Enough to count: the schematic runs 2.5x faster than the layout, and at sf its edges into the
    // pad do not settle to the rails (1.47 V); after layout every corner swings the full 1.8 V.
    { name: "Output swing", analysis: "tran", kind: "pkpk", signal: "fout", from: 400e-9, min: 1.4 },
    { name: "Supply current", analysis: "tran", kind: "mean", signal: "i(vsupply_core)", from: 400e-9 },
  ] });

  // Two-stage Miller op-amp from the starter circuit, as a unity-gain buffer: the bias current
  // comes in on a pin, the compensation capacitor and nulling resistor are the package's MIM
  // capacitor and high-resistance poly, and the load is the pad.
  await patch("opamp", [{ op: "insert_template", templateId: "miller_opamp", cellName: "opamp", mode: "replace" }]);
  await patch("opamp", [
    { op: "connect", net: "ib", pins: ["M5.d", "M5.g", "M6.g", "M8.g", "I1.n"] },
    { op: "connect", net: "o1", pins: ["M2.d", "M4.d", "M7.g", "CC.p"] },
    { op: "connect", net: "cz", pins: ["CC.n", "RZ.p"] },
    { op: "connect", net: "inp", pins: ["M2.g", "V1.p"] },
    { op: "connect", net: "fb", pins: ["M1.g", "IP1.n"] },
    pin("ib", "in"), pin("inp", "in"), pin("out", "out"),
    { op: "remove_part", name: "CC" }, { op: "add_device", name: "CC", device: "cap_mim_m3_1", params: { w: 22, l: 22 }, connections: { p: "o1", n: "cz" } },
    { op: "remove_part", name: "RZ" }, { op: "add_device", name: "RZ", device: "res_high_po", params: { w: 1.41, l: 7.7 }, connections: { p: "cz", n: "out", b: "0" } },
    { op: "set_params", name: "CL", params: { value: String(padC) } },
    // A 0.4 V step on the input for the slew rate; the operating point stays at mid-supply.
    { op: "remove_part", name: "V1" },
    { op: "add_part", kind: "vsource", name: "V1", props: { pulse: { v1: 0.9, v2: 1.3, delay: 100e-9, period: 2e-6, width: 1e-6, rise: 1e-9, fall: 1e-9 }, ac: 1 }, connections: { p: "inp", n: "0" } },
  ]);
  await call("set_analyses", { cell: "opamp", op: true, tran: { stop: 2e-6, step: 1e-9 }, dc: { source: "V1", start: 0, stop: 1.8, step: 0.01 }, ac: { input: "V1", start: 1e3, stop: 1e9, points: 20 } });
  await call("set_specs", { cell: "opamp", upsert: [
    // The input rests at 0.9 V, so the offset is this less 0.9 V.
    { name: "Output at rest", analysis: "op", kind: "op", signal: "out", min: 0.89, max: 0.91 },
    { name: "Slew rate (rising)", analysis: "tran", kind: "slew", signal: "out", edge: "rise", from: 50e-9, to: 1e-6, min: 5e6 },
    { name: "Slew rate (falling)", analysis: "tran", kind: "slew", signal: "out", edge: "fall", from: 1.05e-6, to: 2e-6, min: 5e6 },
    // The follower's closed-loop bandwidth: the gain-bandwidth seen from outside, after layout too
    // (the loop-gain analysis breaks the loop at a probe, which the layout draws as a wire).
    { name: "Closed-loop bandwidth", analysis: "ac", kind: "bandwidth", signal: "out", min: 10e6 },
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
  await call("set_analyses", { cell: "dut", op: true, tran: false });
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

interface Row { blocks: { id: string; cell: string; nets: Nets }[] }
interface Composition { cell: string; rows: Row[]; ports: { net: string; edge: "N" | "S" }[] }

const um = (v: number) => Math.round(v * 1000);
const GAP = um(6);

/**
 * One cell's layout from its blocks' saved layouts, placed in rows (top row first, left to right,
 * GAP apart), every net between them routed with the built-in router (ratsnest, shortest first,
 * on metal 1 to metal 3), and each port brought out to a pin on the north or south edge.
 */
function compose(project: Project, c: Composition): LayoutCell {
  const leaf = (name: string) => {
    const cell = project.cells.find((x) => x.name === name);
    if (!cell?.layout) throw new Error(`${name} has no saved layout; run the layout stage first.`);
    return cell.layout;
  };
  const first = leaf(c.rows[0].blocks[0].cell);
  let L: LayoutCell = { ...first, name: c.cell, shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], refs: [], library: {}, notes: [], markers: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 } };
  delete L.layoutConstraints;
  let y = 0;
  for (const row of c.rows) {
    const h = Math.max(...row.blocks.map((b) => leaf(b.cell).bbox.y2 - leaf(b.cell).bbox.y1));
    let x = 0;
    for (const b of row.blocks) {
      const child = leaf(b.cell);
      const source = project.cells.find((x) => x.name === b.cell)!.id;
      L = placeSubcell(L, child, { x, y: y - h }, { id: b.id, nets: b.nets, source }).layout;
      x += child.bbox.x2 - child.bbox.x1 + GAP;
    }
    y -= h + GAP;
  }
  const metals: LayerName[] = ["MET2", "MET3", "MET4"];
  // Every connection between blocks, shortest first.
  for (let k = 0; k < 200; k++) {
    const open = computeRatsnest(L).sort((a, b) => Math.abs(a.to.x - a.from.x) + Math.abs(a.to.y - a.from.y) - (Math.abs(b.to.x - b.from.x) + Math.abs(b.to.y - b.from.y)));
    if (!open.length) break;
    const r = assistRoute(L, { net: open[0].net, from: open[0].from, to: open[0].to, startLayer: "MET2", endLayer: "MET2", allowedLayers: metals });
    if (!r.ok) throw new Error(`${c.cell}: routing ${open[0].net}: ${r.message}`);
    L = applyRouteSegments(L, r.segments);
  }
  // Ports: from the block's pin straight out to the edge, a pin there.
  const box = L.bbox;
  for (const p of c.ports) {
    const ref = L.refs!.find((r) => Object.entries(r.nets ?? {}).some(([, n]) => n === p.net))!;
    const childNet = Object.entries(ref.nets!).find(([, n]) => n === p.net)![0];
    const cp = L.library![ref.cell].pins.find((q) => q.net === childNet)!;
    const b = refBoxOf(ref, cp);
    const x = Math.round((b.x1 + b.x2) / 2 / 10) * 10;
    const edgeY = p.edge === "N" ? box.y2 + um(2) : box.y1 - um(2);
    const r = assistRoute(L, { net: p.net, from: { x, y: (b.y1 + b.y2) / 2 }, to: { x, y: edgeY }, startLayer: cp.layer, endLayer: "MET2", allowedLayers: metals });
    if (!r.ok) throw new Error(`${c.cell}: port ${p.net}: ${r.message}`);
    L = applyRouteSegments(L, r.segments);
    const w = um(0.36);
    const pinBox = { x1: x - w / 2, x2: x + w / 2, y1: p.edge === "N" ? edgeY - w : edgeY, y2: p.edge === "N" ? edgeY : edgeY + w };
    // Ground's pin is called 0, as the generator calls it (addPin takes names that start with a letter).
    L = p.net === "0" ? { ...L, pins: [...L.pins, { name: "0", net: "0", layer: "MET2", ...pinBox }], ports: [...new Set([...L.ports, "0"])] } : addPin(L, { name: p.net, net: p.net, layer: "MET2", ...pinBox });
  }
  return L;
}

/** Composes the oscillator and the chip from their blocks and saves both layouts, checked. */
function composeAll() {
  const project = readProjectDir(dir);
  project.name = "tt-analog-testchip";
  // The MCP server starts a new project with an empty cell; the chip does not use it.
  const unused = project.cells.filter((c) => c.name === "top" && !c.parts.length);
  project.cells = project.cells.filter((c) => !unused.includes(c));
  for (const c of unused) rmSync(join(dir, "cells", `${c.name}.cell.json`), { force: true });
  const pdk = loadPdk("sky130");
  const save = (L: LayoutCell) => {
    const cell = project.cells.find((x) => x.name === L.name)!;
    const { circuit } = toCircuit(cell, { pdk, project });
    const drc = runDrc(L);
    const lvs = runLvs(circuit, L, { pdk });
    console.log(`${L.name}: ${((L.bbox.x2 - L.bbox.x1) / 1000).toFixed(2)} x ${((L.bbox.y2 - L.bbox.y1) / 1000).toFixed(2)} µm, DRC ${drc.length}, LVS ${lvs.clean ? "clean" : "FAILS"}`);
    if (drc.length || !lvs.clean) throw new Error(`${L.name}: ${JSON.stringify({ drc: drc.slice(0, 5), lvs: { opens: lvs.opens, shorts: lvs.shorts, summary: (lvs as any).summary } })}`);
    cell.layout = L;
  };
  const sup = { vdd: "vdd", "0": "0" };
  const osc = compose(project, {
    cell: "osc",
    rows: [
      { blocks: [{ id: "XD3", cell: "div2", nets: { ...sup, clk: "d2", out: "d3" } }] },
      { blocks: [{ id: "XD1", cell: "div2", nets: { ...sup, clk: "fring", out: "d1" } }, { id: "XD2", cell: "div2", nets: { ...sup, clk: "d1", out: "d2" } }] },
      { blocks: [{ id: "XRING", cell: "ring", nets: { ...sup, out: "fring" } }, { id: "XDRV", cell: "drv", nets: { ...sup, a: "d3", y: "fout" } }] },
    ],
    ports: [{ net: "vdd", edge: "N" }, { net: "0", edge: "N" }, { net: "fout", edge: "S" }],
  });
  save(osc);
  const chip = compose(project, {
    cell: "chip",
    // The tile's analog pins are on its south edge: the blocks with the most of them go at the bottom.
    rows: [
      { blocks: [{ id: "XOSC", cell: "osc", nets: { ...sup, fout: "fout" } }] },
      { blocks: [{ id: "XOPA", cell: "opamp", nets: { ...sup, ib: "ib", inp: "inp", out: "out" } }, { id: "XDUT", cell: "dut", nets: { ...sup, nd: "nd", pd: "pd" } }] },
    ],
    ports: [{ net: "vdd", edge: "N" }, { net: "0", edge: "N" }, ...["ib", "inp", "out", "nd", "pd", "fout"].map((net) => ({ net, edge: "S" as const }))],
  });
  save(chip);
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
if (stage === "compose" || stage === "all") composeAll();
if (stage === "harness" || stage === "all") await cli(["harness", dir, "--cell", "chip", "--pins", PINS, "--power", "VPWR=vdd,VGND=0", "--save"]);
if (stage === "export") {
  const out = process.argv[4];
  if (!out) throw new Error("Give the folder for the submission files: build.ts <projectDir> export <outDir>");
  await cli(["export", dir, "--cell", "chip", "--format", "tapeout", "--unpack", "--out", out, "--top", TOP, "--title", "Latchworks analog test chip",
    "--description", "Ring oscillator divided by 8, two-stage Miller op-amp as a unity-gain buffer, diode-connected NMOS and PMOS",
    "--uses", "ua[0]=oscillator output (ring / 8),ua[1]=op-amp input,ua[2]=op-amp output,ua[3]=op-amp bias (drive 20 uA into it),ua[4]=NMOS 2/0.5 diode,ua[5]=PMOS 2/0.5 diode"]);
}
process.exit(0);

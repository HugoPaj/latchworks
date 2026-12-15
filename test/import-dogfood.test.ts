// Fixes from a dogfood that imported a taped-out SKY130 design (an xschem schematic and its
// GDS) and took it through DRC, LVS, extraction and the run after layout: the importer's
// instance views and ground ports, GDS labels in their own case, resistors read from the
// GDS's markers, gates split into abutting rectangles, a standard cell compared device by
// device, automatic net names, the composer's pins, the run after layout of a bench with an
// author's extraction, and Magic's scripts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postLayout, runCli, writeProjectDir } from "../tools/cli.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage } from "../tools/mcp-server.ts";
import { readXschemFiles } from "../tools/xschem-import.ts";
import { importXschem } from "../core/model/xschem.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { runChecks } from "../core/model/checks.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";
import { buildNetlist, type Circuit } from "../core/netlist.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { readGds, writeGds } from "../core/gds.ts";
import { importGds } from "../core/gds-import.ts";
import { exportGds, extractLayout, generateLayoutFromCell, rawDeviceSubckts, runDrc, runLvs, schematicDevices, unplacedRawBlocks, type LayoutCell } from "../core/layout.ts";
import { caseBlindNets } from "../core/layout-generate.ts";
import { composeBlockRows } from "../core/layout-compose.ts";
import { backAnnotate } from "../core/pex.ts";
import { magicPexScript, readMagicPexNetlist } from "../core/signoff-pex.ts";
import { buildSignoffJob } from "../core/signoff.ts";
import { parseNetgenReport } from "../core/signoff-read.ts";

const sky = loadPdk("sky130");

const SCH = "v {xschem version=3.4.5 file_version=1.2}\nG {}\nK {}\nV {}\nS {}\nE {}\n";

test("xschem: an instance's spice_sym_def becomes a view of its cell that the instance runs; a file it cannot read is a warning", () => {
  const files: Record<string, string> = {
    "amp.sch": `${SCH}C {devices/ipin.sym} 0 0 0 0 {name=p1 lab=a}\nC {devices/opin.sym} 200 0 0 0 {name=p2 lab=y}\nC {devices/iopin.sym} 0 100 0 0 {name=p3 lab=VSS}\n`,
    "amp.sym": "v {xschem version=3.4.5 file_version=1.2}\nK {type=subcircuit}\nB 5 -2.5 -2.5 2.5 2.5 {name=a dir=in}\nB 5 97.5 -2.5 102.5 2.5 {name=y dir=out}\nB 5 -2.5 37.5 2.5 42.5 {name=VSS dir=inout}\n",
    "top.sch": `${SCH}C {amp.sym} 0 0 0 0 {name=x1}\nC {amp.sym} 0 300 0 0 {name=x2\nschematic=amp_parax.sim\nspice_sym_def="tcleval(.include [file normalize ../mag/amp.sim.spice])"}\nC {amp.sym} 0 600 0 0 {name=x3 spice_sym_def=".include gone.spice"}\n`,
    "../mag/amp.sim.spice": "* NGSPICE file created from amp_parax.ext - technology: sky130A\n\n.subckt amp_parax a y VSS\nR0 a y 100\nC0 y VSS 1f\n.ends\n",
  };
  const res = importXschem(files, sky);
  const amp = res.cells.find((c) => c.name === "amp")!;
  const top = res.cells.find((c) => c.name === "top")!;
  assert.equal(amp.views?.length, 1);
  const view = amp.views![0];
  assert.equal(view.kind, "extracted", "Magic's netlist is an extracted view");
  assert.equal(view.name, "amp_parax");
  assert.match(view.code, /^\.subckt amp_parax a y VSS$/m);
  const block = (n: string) => top.parts.find((p) => p.kind === "block" && p.name === n)!;
  assert.equal(block("x1").view, undefined, "a plain instance runs the schematic");
  assert.equal(block("x2").view, view.id);
  assert.equal(block("x3").view, undefined);
  assert.ok(res.warnings.some((w) => /x3 netlists amp from its own text \(spice_sym_def\) that the import cannot read/.test(w)), res.warnings.join("\n"));
  // The block's VSS is a port with no ground on its sheet: it stays a pin of its own, as ground.
  assert.equal(amp.parts.find((p) => p.kind === "pin" && p.name === "VSS")?.dir, "ground");
  // The run netlists x2 from the view.
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: sky.id, version: sky.version }, corner: "tt", cells: res.cells };
  const run = toCircuit(top, { pdk: sky, project }).circuit;
  assert.ok((run.rawSubckts ?? []).some((t) => /\.subckt amp_parax\b/.test(t)));
});

test("xschem: ground keeps its name on a net a label also names; an unnamed net never takes a label's name", () => {
  const files: Record<string, string> = {
    "amp.sch": `${SCH}C {devices/ipin.sym} 0 0 0 0 {name=p1 lab=a}\nC {devices/opin.sym} 200 0 0 0 {name=p2 lab=y}\nC {devices/iopin.sym} 0 100 0 0 {name=p3 lab=VSS}\n`,
    "amp.sym": "v {xschem version=3.4.5 file_version=1.2}\nK {type=subcircuit}\nB 5 -2.5 -2.5 2.5 2.5 {name=a dir=in}\nB 5 97.5 -2.5 102.5 2.5 {name=y dir=out}\nB 5 -2.5 37.5 2.5 42.5 {name=VSS dir=inout}\n",
    "top.sch": `${SCH}C {amp.sym} 0 0 0 0 {name=x1}\nC {devices/gnd.sym} 0 40 0 0 {name=l1 lab=GND}\nC {devices/lab_pin.sym} 0 40 0 0 {name=l2 lab=VSS}\nC {devices/lab_pin.sym} 0 0 0 0 {name=l3 lab=net1}\n`,
  };
  const res = importXschem(files, sky);
  assert.ok(!res.warnings.some((w) => /renamed VSS_net/.test(w)), res.warnings.join("\n"));
  const top = res.cells.find((c) => c.name === "top")!;
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: sky.id, version: sky.version }, corner: "tt", cells: res.cells };
  const x1 = toCircuit(top, { pdk: sky, project }).circuit.instances.find((i) => i.id.toLowerCase() === "x1")!;
  const nets = Object.values("nets" in x1 ? x1.nets : x1.conn);
  assert.ok(nets.includes("0"), `VSS is ground: ${nets}`);
  assert.equal(new Set(nets).size, 3, `three nets: ${nets}`);
});

test("xschem: a drawn sheet keeps xschem's nets with no wire ending in mid-air; a bench's .control analyses come in", () => {
  // A mirror load drawn with wires (one ending on another's middle) and lab_pins on pins, and a
  // bench whose code_shown block runs op, ac, dc and noise inside .control, as xschem benches do.
  const nf = (n: string, x: number, y: number, sym: string) => `C {sky130_fd_pr/${sym}.sym} ${x} ${y} 0 0 {name=${n} L=1 W=2 nf=1 mult=1 model=${sym} spiceprefix=X}\n`;
  const lab = (x: number, y: number, l: string, i: number) => `C {devices/lab_pin.sym} ${x} ${y} 0 0 {name=l${i} lab=${l}}\n`;
  // M1 nfet at (0,0): D(20,-30) G(-20,0) S(20,30) B(20,0). M3 pfet at (0,-150): D(20,-120) G(-20,-150) S(20,-180) B(20,-150).
  let sch = SCH + nf("M1", 0, 0, "nfet_01v8") + nf("M3", 0, -150, "pfet_01v8");
  sch += "N 20 -120 20 -30 {lab=x}\nN -20 -150 -60 -150 {lab=x}\nN -60 -150 -60 -90 {lab=x}\nN -60 -90 20 -90 {lab=x}\n";
  sch += lab(-60, -120, "x", 1) + lab(-20, 0, "in", 2) + lab(20, 30, "VSS", 3) + lab(20, 0, "VSS", 4) + lab(20, -180, "VDD", 5) + lab(20, -150, "VDD", 6);
  sch += "C {devices/vsource.sym} 300 0 0 0 {name=VDD value=1.8}\n" + lab(300, -30, "VDD", 7) + "C {devices/gnd.sym} 300 30 0 0 {name=l8 lab=GND}\n";
  sch += "C {devices/vsource.sym} 400 0 0 0 {name=Vin value=\"dc 0.9 ac 1\"}\n" + lab(400, -30, "in", 9) + "C {devices/gnd.sym} 400 30 0 0 {name=l10 lab=GND}\n";
  sch += "C {devices/gnd.sym} 20 60 0 0 {name=l11 lab=GND}\nN 20 30 20 60 {lab=GND}\n";
  sch += 'C {devices/code_shown.sym} 0 300 0 0 {name=s1 value=".control\nop\nac dec 20 1 1g\ndc vin 0 1.8 0.01\nnoise v(x) VIN dec 10 1 1meg\ntran 0.1u 30u\n.endc"}\n';
  const res = importXschem({ "mirror.sch": sch }, sky);
  const cell = res.cells[0];
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: sky.id, version: sky.version }, corner: "tt", cells: res.cells };
  const issues = runChecks(cell, { pdk: sky, project });
  assert.deepEqual(issues.filter((i) => /^dangle-/.test(i.id)).map((i) => i.id), [], "no stub left past a pin");
  assert.deepEqual(issues.filter((i) => i.severity === "error").map((i) => i.title), []);
  const run = toCircuit(cell, { pdk: sky, project }).circuit;
  const m3 = run.instances.find((i) => i.id.toLowerCase() === "m3")!;
  const conn = "conn" in m3 ? m3.conn : {};
  assert.equal(conn.g, conn.d, "M3 is the mirror's diode: its gate wire reaches its drain through the T junction");
  assert.equal(cell.sim.op, true);
  assert.deepEqual(cell.sim.ac, { on: true, input: "Vin", scale: "dec", points: 20, start: 1, stop: 1e9 });
  assert.deepEqual(cell.sim.dc, { on: true, source: "Vin", start: 0, stop: 1.8, step: 0.01 }, "the sweep's source as the sheet names it");
  assert.deepEqual(cell.sim.noise, { on: true, output: "x", input: "Vin", scale: "dec", points: 10, start: 1, stop: 1e6 });
  assert.equal(cell.sim.stop, 3e-5, "30u is 3e-5, not 2.9999999999999997e-05");
});

test("xschem: pins that abut in xschem stay joined, and a cut-back keeps what joins the wire past the pin; nested DC and a referenced noise output", () => {
  const nf = (n: string, x: number, y: number, rot = 0) => `C {sky130_fd_pr/nfet_01v8.sym} ${x} ${y} ${rot} 0 {name=${n} L=1 W=2 nf=1 mult=1 model=nfet_01v8 spiceprefix=X}\n`;
  const lab = (x: number, y: number, l: string, i: number) => `C {devices/lab_pin.sym} ${x} ${y} 0 0 {name=l${i} lab=${l}}\n`;
  const nets = (sch: string) => {
    const r = importXschem({ "t.sch": sch }, sky);
    const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: sky.id, version: sky.version }, corner: "tt", cells: r.cells };
    const conn = Object.fromEntries(toCircuit(r.cells[0], { pdk: sky, project }).circuit.instances.filter((i) => "conn" in i).map((i) => [i.id, (i as { conn: Record<string, string> }).conn]));
    return { conn, warnings: r.warnings, cell: r.cells[0] };
  };
  // M2 turned half round has its source on M1's drain at (20,-30); our symbols put the two
  // pins elsewhere and apart, with no wire or label between them.
  const abut = nets(SCH + nf("M1", 0, 0) + nf("M2", 40, 0, 2) + "N 20 30 20 80 {lab=a}\n" + lab(20, 80, "a", 1));
  assert.equal(abut.conn.M2.s, abut.conn.M1.d);
  assert.deepEqual(abut.warnings, [], "joined by the drawing, not by labels");
  // M1's drain wire runs from xschem's pin past ours, and another wire tees onto the part the
  // cut-back would take off: it stays joined.
  const tee = nets(SCH + nf("M1", 0, 0) + "N 20 -30 -40 -30 {lab=x}\nN 10 -30 10 -100 {lab=x}\n" + nf("M5", -10, -130) + lab(-40, -30, "x", 3));
  assert.equal(tee.conn.M5.s, tee.conn.M1.d);
  assert.deepEqual(tee.warnings, []);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: sky.id, version: sky.version }, corner: "tt", cells: [tee.cell] };
  assert.deepEqual(runChecks(tee.cell, { pdk: sky, project }).filter((i) => /^dangle-/.test(i.id)).map((i) => i.id), [], "cut back to the tee, no tip past it");
  const code = (v: string) => `C {devices/vsource.sym} 300 0 0 0 {name=Vin value=\"dc 0.9 ac 1\"}\nC {devices/vsource.sym} 400 0 0 0 {name=VDD value=1.8}\nC {devices/code_shown.sym} 0 300 0 0 {name=s1 value=".control\n${v}\n.endc"}\n`;
  const sim = nets(SCH + nf("M1", 0, 0) + code("op ; the bias\ndc vin 0 1.8 0.1 vdd 1.6 2 0.2\nnoise v(x, a) vin dec 10 1 1meg")).cell.sim;
  assert.equal(sim.op, true, "op with a comment after it");
  assert.deepEqual(sim.dc, { on: true, source: "Vin", start: 0, stop: 1.8, step: 0.1, second: { on: true, source: "VDD", start: 1.6, stop: 2, step: 0.2 } });
  assert.deepEqual(sim.noise, { on: true, output: "x", reference: "a", input: "Vin", scale: "dec", points: 10, start: 1, stop: 1e6 });
});

test("post-layout: a bench's block on an author's extraction is kept on it, and a bench of nothing else runs as it stands", () => {
  const sch = (blocks: string) => `${SCH}${blocks}`;
  const files: Record<string, string> = {
    "amp.sch": `${SCH}C {devices/ipin.sym} 0 0 0 0 {name=p1 lab=a}\nC {devices/opin.sym} 200 0 0 0 {name=p2 lab=y}\nC {devices/iopin.sym} 0 100 0 0 {name=p3 lab=VSS}\n`,
    "amp.sym": "v {xschem version=3.4.5 file_version=1.2}\nK {type=subcircuit}\nB 5 -2.5 -2.5 2.5 2.5 {name=a dir=in}\nB 5 97.5 -2.5 102.5 2.5 {name=y dir=out}\nB 5 -2.5 37.5 2.5 42.5 {name=VSS dir=inout}\n",
    "both.sch": sch(`C {amp.sym} 0 0 0 0 {name=x1}\nC {amp.sym} 0 300 0 0 {name=x2 schematic=amp_parax spice_sym_def="tcleval(.include amp.sim.spice)"}\n`),
    "only.sch": sch(`C {amp.sym} 0 300 0 0 {name=x2 schematic=amp_parax spice_sym_def="tcleval(.include amp.sim.spice)"}\n`),
    "amp.sim.spice": "* NGSPICE file created from amp_parax.ext - technology: sky130A\n\n.subckt amp_parax a y VSS\nR0 a y 100\n.ends\n",
  };
  const res = importXschem(files, sky);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: sky.id, version: sky.version }, corner: "tt", cells: res.cells };
  const env = { pdk: sky, project };
  const both = postLayout(res.cells.find((c) => c.name === "both")!, env);
  assert.match(both.summary.text, /x2 kept on its extracted view/);
  const only = postLayout(res.cells.find((c) => c.name === "only")!, env);
  assert.match(only.summary.text, /x2 on its extracted view, with nothing else to lay out/);
  const c = toCircuit(res.cells.find((c) => c.name === "only")!, env).circuit;
  assert.equal(only.transform(c), c);
});

test("CLI: import-xschem reads the netlist an instance includes from beside the schematics; import-gds --into saves a cell's layout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-import-"));
  try {
    mkdirSync(join(dir, "xschem"));
    mkdirSync(join(dir, "mag"));
    writeFileSync(join(dir, "xschem", "inv.sch"), `${SCH}C {devices/ipin.sym} 0 0 0 0 {name=p1 lab=in}\nC {devices/opin.sym} 200 0 0 0 {name=p2 lab=out}\n`);
    writeFileSync(join(dir, "xschem", "inv.sym"), "v {xschem version=3.4.5 file_version=1.2}\nK {type=subcircuit}\nB 5 -2.5 -2.5 2.5 2.5 {name=in dir=in}\nB 5 97.5 -2.5 102.5 2.5 {name=out dir=out}\n");
    writeFileSync(join(dir, "xschem", "bench.sch"), `${SCH}C {inv.sym} 0 0 0 0 {name=x1 schematic=inv_parax.sim spice_sym_def="tcleval(.include [file normalize ../mag/inv.sim.spice])"}\n`);
    writeFileSync(join(dir, "mag", "inv.sim.spice"), "* NGSPICE file created from inv_parax.ext - technology: sky130A\n.subckt inv_parax in out\nR0 in out 1k\n.ends\n");
    const proj = join(dir, "proj");
    const r = await runCli(["import-xschem", proj, join(dir, "xschem"), "--pdk", "sky130"]);
    assert.equal(r.code, 0, r.stderr);
    const inv = JSON.parse(readFileSync(join(proj, "cells", "inv.cell.json"), "utf8"));
    assert.deepEqual(inv.views.map((v: { name: string; kind: string }) => [v.name, v.kind]), [["inv_parax", "extracted"]]);
    // The inverter's own layout as a GDS, read in as the cell's layout.
    const gds = join(dir, "inv.gds");
    writeFileSync(gds, exportGds({ ...generateLayoutFromCell(inverterCircuit(), { pdk: sky }), name: "inv" }, { pdk: sky }));
    const lost = await runCli(["import-gds", gds, "--pdk", "sky130", "--into", "inv", "--save"]);
    assert.equal(lost.code, 2, "--into without --project is refused, not ignored");
    assert.match(lost.stderr, /give --project/);
    const g = await runCli(["import-gds", gds, "--project", proj, "--into", "inv", "--save"]);
    assert.match(g.stdout, /saved as the layout of inv/);
    assert.ok(JSON.parse(readFileSync(join(proj, "cells", "inv.cell.json"), "utf8")).layout.shapes.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP import_xschem: the same import from the project folder or from text; a path outside, a clash and nothing given are refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-import-"));
  try {
    const proj = join(dir, "proj");
    writeProjectDir(proj, { format: "latchworks.project/0", name: "p", pdk: { id: sky.id, version: sky.version }, corner: sky.simulator.ngspice.defaultCorner, cells: [] });
    mkdirSync(join(proj, "xschem"));
    mkdirSync(join(proj, "mag"));
    const inv = `${SCH}C {devices/ipin.sym} 0 0 0 0 {name=p1 lab=in}\nC {devices/opin.sym} 200 0 0 0 {name=p2 lab=out}\n`;
    const sym = "v {xschem version=3.4.5 file_version=1.2}\nK {type=subcircuit}\nB 5 -2.5 -2.5 2.5 2.5 {name=in dir=in}\nB 5 97.5 -2.5 102.5 2.5 {name=out dir=out}\n";
    writeFileSync(join(proj, "xschem", "inv.sch"), inv);
    writeFileSync(join(proj, "xschem", "inv.sym"), sym);
    writeFileSync(join(proj, "xschem", "bench.sch"), `${SCH}C {inv.sym} 0 0 0 0 {name=x1 schematic=inv_parax.sim spice_sym_def="tcleval(.include [file normalize ../mag/inv.sim.spice])"}\n`);
    writeFileSync(join(proj, "mag", "inv.sim.spice"), "* NGSPICE file created from inv_parax.ext - technology: sky130A\n.subckt inv_parax in out\nR0 in out 1k\n.ends\n");
    writeFileSync(join(dir, "outside.sch"), inv);
    const server = await createMcpServer({ projectDir: proj, appLink: false, log: () => {} });
    let id = 1;
    const call = async (args: Record<string, unknown>) => ((await handleJsonRpc(server, { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "import_xschem", arguments: args } } as JsonRpcMessage)) as { result: { isError?: boolean; content: { text: string }[]; structuredContent: any } }).result;
    const none = await call({});
    assert.ok(none.isError);
    assert.match(none.content[0].text, /Give the \.sch files to import/);
    const out = await call({ paths: [join(dir, "outside.sch")] });
    assert.ok(out.isError);
    assert.match(out.content[0].text, /outside the project folder.*sources/);
    const r = await call({ paths: ["xschem"] });
    assert.ok(!r.isError, r.content[0].text);
    assert.deepEqual(r.structuredContent.cells.map((c: { name: string }) => c.name).sort(), ["bench", "inv"]);
    // As the CLI: the netlist the bench's instance includes is the cell's extracted view, saved in the folder.
    const saved = JSON.parse(readFileSync(join(proj, "cells", "inv.cell.json"), "utf8"));
    assert.deepEqual(saved.views.map((v: { name: string; kind: string }) => [v.name, v.kind]), [["inv_parax", "extracted"]]);
    const again = await call({ paths: ["xschem/inv.sch"] });
    assert.ok(again.isError);
    assert.match(again.content[0].text, /already has "inv"/);
    // From text alone (an agent on another computer).
    const text = await call({ sources: { "inv2.sch": inv, "lib/x.sym": sym } });
    assert.ok(!text.isError, text.content[0].text);
    assert.deepEqual(text.structuredContent.cells.map((c: { name: string }) => c.name), ["inv2"]);
    const bad = await call({ sources: { "../evil.sch": inv } });
    assert.ok(bad.isError);
    assert.match(bad.content[0].text, /relative path ending in \.sch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: import-gds --into compares the layout with the cell's schematic; a layout of another circuit fails", async () => {
  // MCP import_gds ran LVS against the cell's schematic; the CLI only read the file, and its JSON did not say whether it saved.
  const dir = mkdtempSync(join(tmpdir(), "latchworks-import-lvs-"));
  try {
    const inv = inverterCell(sky);
    const lone = { ...inv, id: `${inv.id}b`, name: "lone", parts: inv.parts.filter((p) => !(p.kind === "device" && p.device === sky.defaultDevices.pmos)) };
    writeProjectDir(dir, { format: "latchworks.project/0", name: "t", pdk: { id: sky.id, version: sky.version }, corner: "tt", cells: [inv, lone] });
    const gds = join(dir, "inv.gds");
    writeFileSync(gds, exportGds({ ...generateLayoutFromCell(inverterCircuit(), { pdk: sky }), name: "inv" }, { pdk: sky }));
    const ok = await runCli(["import-gds", gds, "--project", dir, "--into", inv.name, "--json"]);
    assert.equal(ok.code, 0, ok.stdout);
    const j = JSON.parse(ok.stdout);
    assert.equal(j.lvs.clean, true, j.lvs.summary);
    assert.deepEqual([j.into, j.saved], [inv.name, false]);
    const other = await runCli(["import-gds", gds, "--project", dir, "--into", "lone"]);
    assert.equal(other.code, 1, "a layout that does not match the cell's schematic fails");
    assert.match(other.stdout, /LVS against lone's schematic: /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extraction: an automatic net name never takes a label's name", () => {
  const rules = generateLayoutFromCell(inverterCircuit(), { pdk: sky }).rules;
  const box = (id: string, x: number) => ({ id, layer: "MET1" as const, x1: x, y1: 0, x2: x + 1000, y2: 1000 });
  const layout: LayoutCell = { name: "t", pdk: sky.id, lambda: 5, notes: [], shapes: [box("a", 0), box("b", 5000)], labels: [{ text: "net1", layer: "MET1", x: 500, y: 500 }], pins: [], devices: [], terminals: [], ports: [], bbox: { x1: 0, y1: 0, x2: 6000, y2: 1000 }, rules };
  const names = extractLayout(layout, sky).nets.map((n) => n.name).filter((n) => n !== "SUBSTRATE");
  assert.deepEqual(names.sort(), ["net1", "net2"]);
});

function inverterCircuit(): Circuit {
  const cell = inverterCell(sky);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: sky.id, version: sky.version }, corner: "tt", cells: [cell] };
  return toCircuit(cell, { pdk: sky, project }).circuit;
}

/** A layout read back from its own GDS, as an imported design is: no device records, labels as written. */
function asImported(layout: LayoutCell, rename: (n: string) => string = (n) => n): LayoutCell {
  const imp = importGds(exportGds(layout, { pdk: sky }), sky).layout;
  return { ...imp, labels: imp.labels.map((l) => ({ ...l, text: rename(l.text) })), pins: imp.pins.map((p) => ({ ...p, name: rename(p.name), net: rename(p.net) })) };
}

test("LVS: a GDS's labels in their own case name the schematic's nets (VDD is vdd)", () => {
  const circuit = inverterCircuit();
  const layout = asImported(generateLayoutFromCell(circuit, { pdk: sky }), (n) => n.toUpperCase());
  assert.ok(layout.pins.some((p) => p.net === "OUT"));
  const lvs = runLvs(circuit, layout, { pdk: sky });
  assert.equal(lvs.clean, true, lvs.summary);
});

test("LVS: a schematic's nets in upper case name a GDS's labels in lower case", () => {
  const circuit = inverterCircuit();
  const up = (n: string) => (n === circuit.ground ? n : n.toUpperCase());
  const upper = {
    ...circuit,
    ports: circuit.ports?.map(up),
    instances: circuit.instances.map((i) => ("conn" in i ? { ...i, conn: Object.fromEntries(Object.entries(i.conn as Record<string, string>).map(([k, v]) => [k, up(v)])) } : i)),
  } as Circuit;
  const lvs = runLvs(upper, asImported(generateLayoutFromCell(circuit, { pdk: sky })), { pdk: sky });
  assert.equal(lvs.clean, true, lvs.summary);
});

test("extraction: a gate drawn as two abutting rectangles across the diffusion is one transistor", () => {
  const circuit = inverterCircuit();
  const layout = generateLayoutFromCell(circuit, { pdk: sky });
  const diffs = layout.shapes.filter((s) => s.layer === "DIFF");
  let split = 0;
  const shapes = layout.shapes.flatMap((s) => {
    if (s.layer !== "POLY" || !diffs.some((d) => s.x1 > d.x1 && s.x2 < d.x2 && s.y1 <= d.y1 && s.y2 >= d.y2)) return [s];
    split++;
    const mid = s.x1 + Math.round((s.x2 - s.x1) / 10) * 5;
    return [{ ...s, x2: mid }, { ...s, id: `${s.id}_b`, x1: mid }];
  });
  assert.ok(split >= 2, "both gates are split");
  const cut = { ...layout, shapes };
  const ex = extractLayout(cut, sky);
  assert.equal(ex.devices.filter((d) => d.kind === "nmos" || d.kind === "pmos").length, 2);
  assert.equal(runLvs(circuit, cut, { pdk: sky }).clean, true);
});

test("GDS import: a poly resistor read from its markers is the package's resistor, and LVS-clean", () => {
  for (const id of ["res_high_po", "res_xhigh_po"]) {
    for (const w of [0.35, 1.41]) {
      const d = sky.devices.find((x) => x.id === id)!;
      const conn: Record<string, string> = {};
      const ends = ["a", "b"];
      for (const p of d.pins) conn[p.name] = p.role === "substrate" ? "0" : ends.shift()!;
      const circuit = { format: "latchworks.circuit/0", name: "r", ground: "0", instances: [{ id: "R1", device: id, conn, params: { w, l: 10 } }], analyses: [], ports: ["a", "b"] } as unknown as Circuit;
      const layout = asImported(generateLayoutFromCell(circuit, { pdk: sky }));
      assert.deepEqual(layout.devices, [], "an imported layout has no device records");
      const res = extractLayout(layout, sky).devices.filter((x) => x.kind === "resistor");
      assert.equal(res.length, 1, `${id} w=${w}`);
      assert.equal(res[0].device, id, `${id} w=${w}: the device its markers name`);
      const lvs = runLvs(circuit, layout, { pdk: sky });
      assert.equal(lvs.clean, true, `${id} w=${w}: ${lvs.summary}`);
      assert.deepEqual(runDrc(layout), [], `${id} w=${w}: built-in DRC`);
    }
  }
});

test("GDS import: a resistor whose body carries several of the package's markers is one resistor, on every package", () => {
  for (const pdkId of ["gf180mcu", "ihp-sg13g2", "sky130"]) {
    const pdk = loadPdk(pdkId);
    for (const d of pdk.devices.filter((x) => x.kind === "resistor" && pdk.layout?.devices?.[x.id]?.layers?.some((l) => l.around === "body"))) {
      if (!d.params.w || !d.params.l || !pdk.layout?.devices?.[d.id]?.signoff) continue;
      const conn: Record<string, string> = {};
      const ends = ["a", "b"];
      for (const p of d.pins) conn[p.name] = p.role === "substrate" ? "0" : ends.shift() ?? "0";
      const circuit = { format: "latchworks.circuit/0", name: "r", ground: "0", instances: [{ id: "R1", device: d.id, conn, params: { w: d.params.w.default, l: Math.max(d.params.l.default, 5) } }], analyses: [], ports: ["a", "b"] } as unknown as Circuit;
      const drawn = generateLayoutFromCell(circuit, { pdk });
      const layout = importGds(exportGds(drawn, { pdk }), pdk).layout;
      const res = extractLayout(layout, pdk).devices.filter((x) => x.kind === "resistor");
      assert.equal(res.length, 1, `${pdkId} ${d.id}: ${res.map((r) => JSON.stringify(r.params)).join(", ")}`);
      const lvs = runLvs(circuit, layout, { pdk });
      assert.equal(lvs.clean, true, `${pdkId} ${d.id}: ${lvs.summary}`);
    }
  }
});

// A standard cell's SPICE, as a schematic imported with the package's standard-cell netlist holds it.
const STDCELL = `.subckt inv_x2 A VGND VNB VPB VPWR Y
X0 Y A VPWR VPB sky130_fd_pr__pfet_01v8_hvt w=1e+06u l=150000u
X1 Y A VGND VNB sky130_fd_pr__nfet_01v8 w=420000u l=150000u
X2 VPWR A Y VPB sky130_fd_pr__pfet_01v8_hvt w=1e+06u l=150000u
.ends`;

test("LVS: a standard cell's SPICE is compared device by device, so placing it in a layout is not required of the built-in LVS", () => {
  const circuit = { format: "latchworks.circuit/0", name: "c", ground: "0", instances: [{ id: "x1", block: "inv_x2", nets: ["a", "0", "0", "vdd", "vdd", "y"] }], analyses: [], ports: ["a", "y"], globals: ["vdd"], rawSubckts: [STDCELL] } as unknown as Circuit;
  const subs = rawDeviceSubckts(circuit, sky);
  const inv = subs.get("inv_x2")!;
  assert.deepEqual(inv.ports, ["A", "VGND", "VNB", "VPB", "VPWR", "Y"]);
  assert.deepEqual(inv.devices.map((d) => [d.id, d.device, d.params?.w, d.params?.l]), [["X0", "pfet_01v8_hvt", 1, 0.15], ["X1", "nfet_01v8", 0.42, 0.15], ["X2", "pfet_01v8_hvt", 1, 0.15]]);
  const devs = schematicDevices(circuit, sky);
  const p = devs.find((d) => d.kind === "pmos")!;
  assert.equal(p.device, "pfet_01v8_hvt");
  assert.deepEqual(p.terms, { drain: "y", gate: "a", source: "vdd", bulk: "vdd" }, "the ports' nets, parallel copies combined");
  // Not invisible to the built-in LVS when the package can read it; anything else still is.
  const empty = { name: "c", pdk: sky.id, lambda: 5, notes: [], shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 }, rules: generateLayoutFromCell(inverterCircuit(), { pdk: sky }).rules } as LayoutCell;
  assert.deepEqual(unplacedRawBlocks(circuit, empty, sky), []);
  assert.equal(unplacedRawBlocks(circuit, empty).length, 1);
  const opaque = { ...circuit, rawSubckts: [".subckt inv_x2 A VGND VNB VPB VPWR Y\nB1 Y 0 V=1\n.ends"] } as Circuit;
  assert.equal(unplacedRawBlocks(opaque, empty, sky).length, 1, "a behavioural subcircuit stays invisible");
});

test("netlist: a raw subcircuit's devices load their models, a model named from a parameter and an R line too", () => {
  const circuit = (line: string) =>
    ({ format: "latchworks.circuit/0", name: "t", ground: "0", instances: [{ id: "X1", block: "rr", nets: ["a", "0"] }], analyses: [], rawSubckts: [`.subckt rr a b\n${line}\n.ends`] }) as unknown as Circuit;
  const nonfet = (line: string) => /nonfet\.spice/.test(buildNetlist(circuit(line), sky));
  assert.ok(nonfet("XR0 a b b sky130_fd_pr__res_high_po_0p35 l=10"));
  assert.ok(nonfet("XR0 a b b sky130_fd_pr__res_xhigh_po_5p73 l=10"));
  assert.ok(nonfet("R1 a b sky130_fd_pr__res_generic_po w=1 l=2"));
  assert.ok(!nonfet("* sky130_fd_pr__res_high_po_0p35"), "a comment names no model");
  // Magic's extraction names the resistor as the decks do; its netlist's header lists the device.
  const pex = readMagicPexNetlist(".subckt r a b\nXR0 a b VSUBS sky130_fd_pr__res_xhigh_po_0p35 l=10\nC0 a VSUBS 1f\n.ends\n", "r", sky);
  assert.deepEqual(pex?.devices, ["res_xhigh_po"]);
});

test("back-annotation drops a standard cell whose transistors the extraction holds", () => {
  const circuit = { format: "latchworks.circuit/0", name: "c", ground: "0", instances: [{ id: "x1", block: "inv_x2", nets: ["a", "0", "0", "vdd", "vdd", "y"] }, { id: "R1", passive: "r", conn: { p: "y", n: "0" }, value: 1e3 }], analyses: [], ports: ["a", "y"], globals: ["vdd"], rawSubckts: [STDCELL] } as unknown as Circuit;
  const pex = { name: "c_pex", ports: ["a", "y", "vdd"], spice: ".subckt c_pex a y vdd\n.ends c_pex", cells: ["x1"] };
  const out = backAnnotate(circuit, pex);
  assert.deepEqual(out.instances.map((i) => i.id).sort(), ["PEX", "R1"]);
});

test("caseBlindNets: a child's port that differs from the map's net only in case is mapped too", () => {
  assert.deepEqual(caseBlindNets({ vdd: "n1", out: "y" }, ["VDD", "out", "IN"]), { vdd: "n1", out: "y", VDD: "n1" });
});

test("a cell of blocks: a port on a block pin named in another case gets its pin", () => {
  const child = generateLayoutFromCell(inverterCircuit(), { pdk: sky });
  const upper = { ...child, name: "inv", pins: child.pins.map((p) => (p.net === "out" ? { ...p, name: "OUT", net: "OUT" } : p)), labels: child.labels.map((l) => (l.text === "out" ? { ...l, text: "OUT" } : l)) };
  const template = { ...child, name: "top", shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], refs: [], library: {} } as LayoutCell;
  // The schematic's name first, as `caseBlindNets` leaves the map.
  const nets = { in: "a", out: "y", OUT: "y", vdd: "vdd", vss: "0" };
  const r = composeBlockRows(template, [{ id: "X1", child: upper, nets }], { ports: ["y"] });
  assert.ok(r.layout.pins.some((p) => p.net === "y"), r.notes.join("\n"));
});

test("GDS: texts come before the shapes of their structure (Magic reads a text after a pin boundary as that pin's port)", () => {
  const bytes = writeGds({ name: "lib", cells: [{ name: "top", boxes: [{ layer: 68, datatype: 20, x1: 0, y1: 0, x2: 100, y2: 100 }], texts: [{ layer: 68, texttype: 5, x: 50, y: 50, text: "a" }] }] } as unknown as Parameters<typeof writeGds>[0]);
  const order: number[] = [];
  for (let i = 0; i + 4 <= bytes.length; ) {
    const len = (bytes[i] << 8) | bytes[i + 1];
    if (len < 4) break;
    if (bytes[i + 2] === 0x0c || bytes[i + 2] === 0x08) order.push(bytes[i + 2]);
    i += len;
  }
  assert.deepEqual(order, [0x0c, 0x08], "TEXT, then BOUNDARY");
  assert.equal(readGds(bytes).cells[0].texts?.[0].text, "a");
});

test("Magic: DRC reads the masks it would rebuild as drawn; PEX builds the wire resistance network", () => {
  const layout = generateLayoutFromCell(inverterCircuit(), { pdk: sky });
  const drc = buildSignoffJob("drc-magic", { pdk: sky, layout });
  const script = drc.files.map((f) => f.text ?? "").join("\n");
  assert.match(script, /^gds drccheck no\ngds maskhints yes$/m);
  const withR = magicPexScript("top");
  for (const line of ["extract do resistance", "ext2spice extresist on"]) assert.ok(withR.split("\n").includes(line), line);
  // The network is built with the extraction, not by ext2sim and extresist after it, which crash
  // Magic 8.3.709 on an NMOS dummy finger (gate, source and drain on the substrate's net).
  assert.doesNotMatch(withR, /^(ext2sim|extresist)/m);
  assert.ok(withR.indexOf("extract do resistance") < withR.indexOf("extract all") && withR.indexOf("ext2spice extresist on") < withR.indexOf("ext2spice -o"));
  const cOnly = magicPexScript("top", [], { resistance: false, out: "c.spice" });
  assert.doesNotMatch(cOnly, /extresist|ext2sim|do resistance/);
});

test("Netgen: failed pin matching names the pins each side lacks", () => {
  const report = `Subcircuit pins:
Circuit 1: osc                             |Circuit 2: osc
-------------------------------------------|-------------------------------------------
osc_a                                      |osc_a
right_cap                                  |(no matching pin)
(no matching pin)                          |vss
---------------------------------------------------------------------------------------
Cell pin lists for osc and osc altered to match.
Device classes osc and osc are equivalent.
Top level cell failed pin matching.

Final result: Netlists do not match.
`;
  const r = parseNetgenReport(report);
  assert.equal(r.clean, false);
  const msgs = r.findings.map((f) => f.message);
  assert.ok(msgs.includes("The layout has pins the schematic does not: right_cap."), msgs.join("\n"));
  assert.ok(msgs.includes("The schematic has pins the layout does not: vss."), msgs.join("\n"));
  assert.match(r.findings.find((f) => /layout has pins/.test(f.message))!.fix, /a label alone names a net without making it a pin/);
});

test("xschem import: a broken link in the folder is passed over, not a failed import", () => {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-import-"));
  try {
    writeFileSync(join(dir, "inv.sch"), `${SCH}C {devices/ipin.sym} 0 0 0 0 {name=p1 lab=in}\n`);
    symlinkSync(join(dir, "nowhere.sym"), join(dir, "stale.sym"));
    assert.deepEqual(Object.keys(readXschemFiles([dir])), ["inv.sch"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

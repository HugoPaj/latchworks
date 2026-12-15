// A SKY130 five-transistor OTA drawn in xschem with a unity-gain bench whose code_shown block runs
// op, ac and tran inside .control, imported and taken through the MCP tools on ngspice: the bench's
// AC specs measure (the importer reads `ac` inside .control); the OTA, which has no specs of its own,
// is judged after layout by the bench that places it (generate_and_verify_layout simulate, and
// layout_experiment compare simulate on each variant); and the parasitic ranking measures each net
// against the laid-out devices with no wiring, so a supply's wire is not credited with what the
// devices' drawn values do. Skipped without ngspice or SKY130's models.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { findNgspice } from "../core/ngspice.ts";
import { modelsDir, loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import { importXschem } from "../core/model/xschem.ts";
import { createMcpServer } from "../tools/mcp-server.ts";
import { call } from "./dogfood-gf180-miller-ota-fixture.ts";

const pdk = loadPdk("sky130");
let skip: string | false = false;
try {
  findNgspice();
  if (!existsSync(modelsDir(pdk as LoadedPdk)) && !existsSync(join((pdk as LoadedPdk).dataDir, "models"))) skip = "SKY130 models are not installed (npm run setup)";
} catch {
  skip = "ngspice is not installed";
}

const H = "v {xschem version=3.4.5 file_version=1.2}\nG {}\nK {}\nV {}\nS {}\nE {}\n";
let k = 0;
const lab = (x: number, y: number, l: string) => `C {devices/lab_pin.sym} ${x} ${y} 0 0 {name=l${k++} lab=${l}}\n`;
const fet = (sym: string, n: string, x: number, y: number, flip: number, w: number, l: number) => `C {sky130_fd_pr/${sym}.sym} ${x} ${y} 0 ${flip} {name=${n}\nL=${l}\nW=${w}\nnf=2\nmult=1\nmodel=${sym}\nspiceprefix=X\n}\n`;

function files(): Record<string, string> {
  // M1/M2 the pair (M2 flipped), M3/M4 the mirror, M5 the tail; x and out named by labels on their wires.
  let ota = H + fet("nfet_01v8", "M1", 0, 0, 0, 4, 0.5) + fet("nfet_01v8", "M2", 200, 0, 1, 4, 0.5) + fet("pfet_01v8", "M3", 0, -150, 0, 2, 1) + fet("pfet_01v8", "M4", 200, -150, 1, 2, 1) + fet("nfet_01v8", "M5", 100, 150, 0, 2, 1);
  ota += "N 20 -120 20 -30 {lab=x}\nN 180 -120 180 -30 {lab=out}\nN 20 30 180 30 {lab=tail}\nN 120 30 120 120 {lab=tail}\n";
  ota += "N -20 -150 -60 -150 {lab=x}\nN -60 -150 -60 -90 {lab=x}\nN -60 -90 20 -90 {lab=x}\nN 220 -150 260 -150 {lab=x}\n";
  ota += lab(260, -150, "x") + lab(-60, -120, "x") + lab(180, -75, "out") + lab(-20, 0, "inp") + lab(220, 0, "inm") + lab(80, 150, "vbn");
  for (const [x, y] of [[20, -180], [180, -180], [20, -150], [180, -150]]) ota += lab(x, y, "VDD");
  for (const [x, y] of [[20, 0], [180, 0], [120, 150], [120, 180]]) ota += lab(x, y, "VSS");
  ota += "C {devices/ipin.sym} -200 0 0 0 {name=p1 lab=inp}\nC {devices/ipin.sym} -200 40 0 0 {name=p2 lab=inm}\nC {devices/ipin.sym} -200 80 0 0 {name=p3 lab=vbn}\nC {devices/opin.sym} 400 0 0 0 {name=p4 lab=out}\nC {devices/iopin.sym} -200 -200 0 0 {name=p5 lab=VDD}\nC {devices/iopin.sym} -200 200 0 0 {name=p6 lab=VSS}\n";
  const sym = "v {xschem version=3.4.5 file_version=1.2}\nK {type=subcircuit}\nB 5 -102.5 -22.5 -97.5 -17.5 {name=inp dir=in}\nB 5 -102.5 17.5 -97.5 22.5 {name=inm dir=in}\nB 5 -2.5 57.5 2.5 62.5 {name=vbn dir=in}\nB 5 97.5 -2.5 102.5 2.5 {name=out dir=out}\nB 5 -2.5 -62.5 2.5 -57.5 {name=VDD dir=inout}\nB 5 17.5 57.5 22.5 62.5 {name=VSS dir=inout}\n";
  // The bench: out back to inm (unity gain), a 1 pF load.
  let tb = H + "C {ota.sym} 0 0 0 0 {name=x1}\n" + lab(-100, -20, "inp") + lab(-100, 20, "out") + lab(0, 60, "vbn") + lab(100, 0, "out") + lab(0, -60, "vdd") + lab(20, 60, "GND");
  const vs = (n: string, x: number, val: string, p: string) => `C {devices/vsource.sym} ${x} 300 0 0 {name=${n} value="${val}"}\n` + lab(x, 270, p) + `C {devices/gnd.sym} ${x} 330 0 0 {name=l${k++} lab=GND}\n`;
  tb += vs("VDD", 400, "1.8", "vdd") + vs("VIN", 500, "dc 0.9 ac 1 sin(0.9 0.2 100k)", "inp") + vs("VB", 600, "0.75", "vbn");
  tb += "C {devices/capa.sym} 700 300 0 0 {name=CL value=1p}\n" + lab(700, 270, "out") + `C {devices/gnd.sym} 700 330 0 0 {name=l${k++} lab=GND}\n`;
  tb += 'C {devices/code_shown.sym} -300 400 0 0 {name=s1 value=".lib sky130.lib.spice tt\n.control\nop\nac dec 20 1 1e9\ntran 0.1u 30u\n.endc"}\n';
  return { "ota.sch": ota, "ota.sym": sym, "tb_ota.sch": tb };
}

test("an xschem OTA and its bench: AC specs from .control, the OTA judged after layout by its bench, nets ranked against the devices", { skip, timeout: 600_000 }, async () => {
  const res = importXschem(files(), pdk);
  const project = { format: "latchworks.project/0", name: "xs", pdk: { id: pdk.id, version: pdk.version }, corner: "tt", cells: res.cells };
  const server = await createMcpServer({ project: project as never, appLink: false, log: () => {} });
  await call(server, "set_specs", { cell: "tb_ota", upsert: [
    { name: "Gain", analysis: "ac", kind: "gain", signal: "out", min: -0.5, max: 0.5 },
    { name: "BW", analysis: "ac", kind: "bandwidth", signal: "out", min: 5e6 },
  ] });
  const sim = await call(server, "run_sim", { cell: "tb_ota" });
  assert.ok(sim.measurements.every((m: { pass: boolean }) => m.pass), JSON.stringify(sim.measurements));

  // The OTA has no specs: its bench judges the layout.
  const gen = await call(server, "generate_and_verify_layout", { cell: "ota", save: true, simulate: true });
  assert.equal(gen.prePost.bench, "tb_ota", JSON.stringify(gen.prePost));
  assert.deepEqual(gen.prePost.rows.map((r: { name: string }) => r.name).sort(), ["BW", "Gain"]);
  const bw = gen.prePost.rows.find((r: { name: string }) => r.name === "BW");
  assert.ok(bw.post < bw.pre && bw.post > 0.5 * bw.pre, `the wiring slows it a little: ${JSON.stringify(bw)}`);

  // The saved layout is one row (no symmetry constraint): the fork stacks PMOS over NMOS.
  await call(server, "layout_experiment", { action: "fork", name: "rows2", cell: "ota", floorplan: "2d-rows" });
  const cmp = await call(server, "layout_experiment", { action: "compare", cell: "ota", simulate: true });
  for (const v of cmp.ranked) {
    assert.equal(v.specsFrom, "tb_ota", JSON.stringify(v));
    assert.equal(v.specsPassing, 2, JSON.stringify(v));
  }
  assert.equal(cmp.simulateNote, undefined);
  // The variants' BW differ: each is the bench with that variant's layout in it.
  assert.notEqual(cmp.ranked[0].areaUm2, cmp.ranked[1].areaUm2, "two floorplans");
  assert.notEqual(cmp.ranked[0].specs.BW, cmp.ranked[1].specs.BW);

  // A cell no bench with specs places: simulate says why.
  await call(server, "patch_schematic", { cell: "lone", ops: [{ op: "add_device", name: "M1", device: "nmos", params: { w: 1, l: 0.5 }, connections: { d: "a", g: "a", s: "0", b: "0" } }, { op: "add_part", kind: "pin", name: "a", props: { dir: "inout" } }] });
  await call(server, "layout_experiment", { action: "fork", name: "lone1", cell: "lone", floorplan: "row" });
  const none = await call(server, "layout_experiment", { action: "compare", cell: "lone", names: ["lone1"], simulate: true });
  assert.match(none.simulateNote, /lone has no specs: give it specs \(set_specs\), or a test bench that places it some\./);
  const g2 = await call(server, "generate_and_verify_layout", { cell: "lone", simulate: true });
  assert.match(g2.prePost.note, /lone has no specs/);

  // The ranking: the devices' own drawn values apart, a supply's wire moves nothing much.
  const rank = await call(server, "rank_parasitic_nets", { cell: "tb_ota", limit: 8 });
  assert.ok(rank.devicesOnly && typeof rank.devicesOnly.values.BW === "number", JSON.stringify(rank.devicesOnly));
  const vdd = rank.nets.find((n: { net: string }) => n.net === "vdd");
  assert.ok(vdd && vdd.worstDeltaPct < 1, `vdd's wire alone: ${JSON.stringify(vdd)}`);
  assert.equal(rank.nets[0].net, "out", JSON.stringify(rank.nets.map((n: { net: string; worstDeltaPct: number }) => [n.net, n.worstDeltaPct])));
});

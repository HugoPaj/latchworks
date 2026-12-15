// The foundry digital flow on a real Yosys (found in Latchworks's order: LATCHWORKS_YOSYS, the `yosys`
// WebAssembly add-on, the bundled @yowasp/yosys that `npm run setup` caches in engines/yosys-wasm-<version>
// and tools/bundle.ts ships as resources/yosys, a native Yosys on PATH), on the synthetic three-corner library of
// test/digital-fixture.ts: `runYosysSynth` with and without `maxFanout` (ABC's `buffer -N`),
// `runYosysEquiv` proving the mapped netlist against the RTL (and refusing a mutant), `hardenRtl`
// (real synthesis, `hardenDigitalBlock` with isolation, XSPICE and SDF, the real equivalence proof),
// the CLI's `harden` through the same Yosys, and the hardened GDS read by the bundled KLayout and Magic.
//
// The bundled copy and an add-on copy of one release stamp the same toolchain and harden to the same bytes.
//
// Skipped when no Yosys is found, unless LATCHWORKS_YOSYS_REQUIRED=1. `npm run setup` caches the
// bundled one; or install the add-on with `node tools/cli.ts addons install yosys`.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeYosys, findYosys, runYosysEquiv, runYosysSynth } from "../core/yosys-wasm-node.ts";
import { hardenRtl, yosysToolchainStamp, type StdCellAssets } from "../core/digital-harden-node.ts";
import { emitStructuralVerilog, parseYosysJsonNetlist, type YosysJson } from "../core/digital-pnr.ts";
import { buildStdCellLibrary, generatePinAccessTable } from "../core/digital-stdcell.ts";
import { addonsDir, bundledYosysInfo, wasmAddonInfo, wasmContentSha256 } from "../core/addons-node.ts";
import { isPinnedYosys } from "../core/addons.ts";
import { toolLaunch } from "../core/physical-tools.ts";
import { launchCommand } from "../core/signoff-tools.ts";
import { loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";
import { newProject } from "../tools/mcp-core.ts";
import { CFG, CORNERS, installSynthPdks, ISOLATION, libText, setup } from "./digital-fixture.ts";

const engine = findYosys();
const required = process.env.LATCHWORKS_YOSYS_REQUIRED === "1";
const skip = engine ? false : required ? false : "no Yosys (run npm run setup, or install the add-on: node tools/cli.ts addons install yosys)";
if (!engine && required) test("Yosys is installed (LATCHWORKS_YOSYS_REQUIRED=1)", () => assert.fail("No Yosys found: run `npm run setup` (it caches the bundled WebAssembly Yosys), install the add-on with `node tools/cli.ts addons install yosys`, or set LATCHWORKS_YOSYS."));
if (engine) console.log(`# using ${describeYosys(engine)}`);

const root = mkdtempSync(join(tmpdir(), "latchworks-yosys-engine-"));
after(() => rmSync(root, { recursive: true, force: true }));

const TT = libText("syn_tt", 1);
const COUNTER = `module ctr (input clk, input rst, input en, input [3:0] d, output reg [3:0] q, output co, output one);
  always @(posedge clk) if (rst) q <= 4'd0; else if (en) q <= q + d;
  assign co = &q;
  assign one = 1'b1;
endmodule
`;
// one select line driving sixteen gates: ABC's `buffer -N` has something to split
const FANOUT = `module fan (input clk, input s, input [15:0] a, output reg [15:0] q);
  always @(posedge clk) q <= s ? a : ~a;
endmodule
`;
const ties = { tieHiCell: "syn_tiehi", tieHiPort: "HI", tieLoCell: "syn_tielo", tieLoPort: "LO" };

/** The largest number of cell inputs one net drives, clock pins left out (the clock tree buffers those). */
function maxDataFanout(json: string): number {
  type Cell = { connections: Record<string, (number | string)[]>; port_directions?: Record<string, string> };
  const mod = Object.values((JSON.parse(json) as YosysJson).modules)[0] as unknown as { cells: Record<string, Cell> };
  const fan = new Map<number, number>();
  for (const c of Object.values(mod.cells))
    for (const [pin, bits] of Object.entries(c.connections)) if (c.port_directions?.[pin] === "input" && pin !== "CLK") for (const b of bits) if (typeof b === "number") fan.set(b, (fan.get(b) ?? 0) + 1);
  return Math.max(...fan.values());
}

test("runYosysSynth maps onto the Liberty, and maxFanout's ABC script (buffer -N) buffers every data net to the limit", { skip }, async () => {
  const plain = await runYosysSynth({ verilog: { "fan.v": FANOUT }, top: "fan", liberty: TT, ...ties, engine });
  assert.ok(plain.ok, !plain.ok ? `${plain.error}\n${plain.log.slice(-2000)}` : "");
  if (!plain.ok) return;
  assert.equal(plain.stat?.module, "fan");
  assert.ok(plain.stat!.wires > 0 && plain.stat!.cells > 0 && plain.stat!.area! > 0, JSON.stringify(plain.stat));
  assert.equal(plain.stat!.cellTypes.syn_dff_1, 16);
  assert.ok(Object.keys(plain.stat!.cellTypes).every((c) => c.startsWith("syn_")), "every cell is the library's");
  assert.equal(maxDataFanout(plain.json), 16, "the select line drives all sixteen gates");
  assert.doesNotMatch(plain.log, /fetched \d+%/);
  for (const n of [3, 4]) {
    const buffered = await runYosysSynth({ verilog: { "fan.v": FANOUT }, top: "fan", liberty: TT, ...ties, maxFanout: n, engine });
    assert.ok(buffered.ok, !buffered.ok ? `${buffered.error}\n${buffered.log.slice(-2000)}` : "");
    if (!buffered.ok) return;
    assert.match(buffered.script, new RegExp(`buffer,-N,${n};`));
    assert.ok((buffered.stat!.cellTypes.syn_buf_1 ?? 0) > 0, `buffers inserted at N=${n}: ${JSON.stringify(buffered.stat!.cellTypes)}`);
    assert.ok(maxDataFanout(buffered.json) <= n, `fanout ${maxDataFanout(buffered.json)} > ${n}`);
  }
});

test("runYosysEquiv proves the mapped netlist equal to the RTL, and refuses a mutant", { skip }, async () => {
  const synth = await runYosysSynth({ verilog: { "ctr.v": COUNTER }, top: "ctr", liberty: TT, ...ties, engine });
  assert.ok(synth.ok, !synth.ok ? synth.error : "");
  if (!synth.ok) return;
  const net = parseYosysJsonNetlist(synth.json, setup().lib);
  const gate = emitStructuralVerilog(net);
  assert.match(gate, /^ {2}input \[3:0\] d;$/m);
  const eq = await runYosysEquiv({ top: "ctr", gold: { files: { "ctr.v": COUNTER }, kind: "rtl" }, gate: { files: { "ctr_gate.v": gate } }, liberty: [TT], engine });
  assert.ok(eq.ok, !eq.ok ? `${eq.error}\n${eq.log.slice(-2000)}` : "");
  assert.match(eq.log, /Of those cells \d+ are proven and 0 are unproven/);
  const i = net.instances.findIndex((x) => x.cell === "syn_nand2_1");
  net.instances[i] = { ...net.instances[i], cell: "syn_nor2_1" };
  const bad = await runYosysEquiv({ top: "ctr", gold: { files: { "ctr.v": COUNTER }, kind: "rtl" }, gate: { files: { "ctr_gate.v": emitStructuralVerilog(net) } }, liberty: [TT], engine });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.match(bad.error, /could not prove the placed netlist equal/);
    assert.match(bad.fix, /--no-eco/);
  }
});

// An output that is one bit of a register: synthesis names that bit after the port (n[3] as q), so the
// mapped netlist's n is three bits wide against the RTL's four, and equiv_make (pairing wires by name,
// skipping a pair of other widths) left n unpaired until both sides were split into single bits.
const DIVIDER = `module div (input clk, input rst, output q);
  reg [3:0] n;
  always @(posedge clk) if (rst) n <= 4'd0; else n <= n + 4'd1;
  assign q = n[3];
endmodule
`;

test("runYosysEquiv proves a counter whose output is one of its register's bits, and refuses the wrong bit", { skip }, async () => {
  const synth = await runYosysSynth({ verilog: { "div.v": DIVIDER }, top: "div", liberty: TT, ...ties, engine });
  assert.ok(synth.ok, !synth.ok ? synth.error : "");
  if (!synth.ok) return;
  const gate = emitStructuralVerilog(parseYosysJsonNetlist(synth.json, setup().lib));
  assert.match(gate, /^ {2}wire \[2:0\] n;$/m, "the register's top bit is named after the port");
  const eq = await runYosysEquiv({ top: "div", gold: { files: { "div.v": DIVIDER }, kind: "rtl" }, gate: { files: { "div_gate.v": gate } }, liberty: [TT], engine });
  assert.ok(eq.ok, !eq.ok ? `${eq.error}\n${eq.log.slice(-2000)}` : "");
  const wrong = DIVIDER.replace("assign q = n[3]", "assign q = n[2]");
  const bad = await runYosysEquiv({ top: "div", gold: { files: { "div.v": wrong }, kind: "rtl" }, gate: { files: { "div_gate.v": gate } }, liberty: [TT], engine });
  assert.equal(bad.ok, false);
});

let hardenedGds: Uint8Array | null = null;

const bundled = bundledYosysInfo();

test("with no add-on and no LATCHWORKS_YOSYS, the bundled WebAssembly Yosys is the one found, with its content hash", { skip: skip || (!bundled && "no bundled Yosys (run npm run setup)") || (process.env.LATCHWORKS_YOSYS && "LATCHWORKS_YOSYS is set") || (wasmAddonInfo("yosys") && "the yosys add-on is installed") || false }, () => {
  assert.equal(engine?.kind, "wasm");
  if (engine?.kind !== "wasm") return;
  assert.equal(engine.info.source, "bundled");
  assert.equal(engine.info.dir, bundled!.dir);
  assert.match(describeYosys(engine), /WebAssembly, bundled/);
  assert.ok(isPinnedYosys(engine.info.contentSha256), "setup writes the content hash into tool.json");
  assert.equal(wasmContentSha256(engine.info.dir), engine.info.contentSha256, "the files are the ones tool.json names");
  assert.equal(yosysToolchainStamp(engine), engine.info.contentSha256);
});

test("the bundled copy and an add-on copy of one release stamp the same toolchain and harden to the same bytes; a native Yosys never stamps a content hash", { skip: skip || (!bundled && "no bundled Yosys (run npm run setup)") }, async () => {
  const addons = join(root, "addon-copy");
  cpSync(bundled!.dir, join(addons, "yosys"), { recursive: true });
  // the add-on's own notes may differ (MANIFEST's date, how it was packed): the content hash leaves them out
  writeFileSync(join(addons, "yosys", "MANIFEST"), "packed elsewhere\n");
  const addon = wasmAddonInfo("yosys", addons)!;
  assert.equal(addon.source, "addon");
  const engines = [{ kind: "wasm" as const, info: bundled!, version: bundled!.version }, { kind: "wasm" as const, info: addon, version: addon.version }];
  assert.equal(yosysToolchainStamp(engines[0]), yosysToolchainStamp(engines[1]));
  const { pdk, lef } = setup();
  const lib = buildStdCellLibrary(lef, CFG, pdk);
  const assets: StdCellAssets = { cfg: CFG, lib, context: { lib, pdk, pinAccess: generatePinAccessTable(lib, pdk) }, cellLef: lef, cdl: "", liberty: { ss: libText("syn_ss", 1.5), tt: TT, ff: libText("syn_ff", 0.6) }, corners: CORNERS };
  const made = [];
  for (const e of engines) {
    const r = await hardenRtl({ pdk: pdk as LoadedPdk, verilog: { "ctr.v": COUNTER }, assets, utilization: 0.4, engine: e });
    assert.ok(r.ok, !r.ok ? `${r.step}: ${r.error}` : "");
    if (!r.ok) return;
    made.push(r.harden.macro.manifest);
  }
  assert.equal(made[0].toolchain.yosysAddonSha256, bundled!.contentSha256);
  assert.deepEqual(made[0].toolchain, made[1].toolchain);
  assert.equal(made[0].contentHash, made[1].contentHash, "the same inputs and toolchain give the same macro bytes");
  // a native Yosys is recorded as such, and no peer can claim to reproduce it
  const native = yosysToolchainStamp({ kind: "native", launch: { program: "/usr/bin/yosys", version: "0.40", source: "path", prefixArgs: [], env: {}, paths: "native" }, version: "0.40" });
  assert.equal(native, "native:0.40");
  assert.equal(isPinnedYosys(native), false);
});

test("hardenRtl on real Yosys: synthesis (maxFanout), hardenDigitalBlock with isolation, XSPICE and SDF, and the equivalence proof", { skip }, async () => {
  const { pdk: base, lef } = setup();
  const cfg = { ...CFG, isolation: ISOLATION };
  const pdk = { ...base, layout: { ...base.layout!, stdCells: cfg } };
  const lib = buildStdCellLibrary(lef, cfg, pdk);
  const assets: StdCellAssets = { cfg, lib, context: { lib, pdk, pinAccess: generatePinAccessTable(lib, pdk) }, cellLef: lef, cdl: "", liberty: { ss: libText("syn_ss", 1.5), tt: TT, ff: libText("syn_ff", 0.6) }, corners: CORNERS };
  const r = await hardenRtl({ pdk: pdk as LoadedPdk, verilog: { "ctr.v": COUNTER }, assets, utilization: 0.4, maxFanout: 6, xspice: true, isolateGround: { parentGroundNet: "AGND" }, engine });
  assert.ok(r.ok, !r.ok ? `${r.step}: ${r.error}\n${(r.log ?? "").slice(-2000)}` : "");
  if (!r.ok) return;
  assert.equal(r.top, "ctr");
  assert.equal(r.stat?.cellTypes.syn_tiehi, 1, "the constant output is tied with the package's cell");
  assert.deepEqual({ ran: r.equivalence.ran, equivalent: r.equivalence.equivalent }, { ran: true, equivalent: true });
  assert.match(r.equivalence.log ?? "", /0 are unproven/);
  const m = r.harden.macro.manifest;
  assert.equal(m.equivalence, "yosys");
  assert.equal(m.isolatedGround?.parentGroundNet, "AGND");
  assert.equal(m.xspiceModelFile, "ctr.xspice.cir");
  assert.match(r.harden.macro.files.xspice ?? "", /^\.subckt ctr /im);
  assert.match(r.harden.sdf ?? "", /\(CELLTYPE "syn_dff_1"\)/);
  assert.deepEqual(m.timing?.map((c) => c.corner), ["ss", "tt", "ff"]);
  hardenedGds = r.harden.macro.files.gds;
});

test("CLI harden on the installed synthetic package with real Yosys: --isolate-ground --xspice --sdf --out --save", { skip }, async (t) => {
  // the add-on stays where it is while the packages' cache moves into the temporary folder
  const keep = { addons: process.env.LATCHWORKS_ADDONS };
  process.env.LATCHWORKS_ADDONS = addonsDir();
  const restore = installSynthPdks(join(root, "cli"));
  // so does the bundled Yosys of the setup cache
  if (engine?.kind === "wasm" && engine.info.source === "bundled") {
    mkdirSync(join(process.env.LATCHWORKS_CACHE!, "engines"), { recursive: true });
    symlinkSync(engine.info.dir, join(process.env.LATCHWORKS_CACHE!, "engines", `yosys-wasm-${engine.info.version}`), "junction");
  }
  t.after(() => {
    restore();
    if (keep.addons === undefined) delete process.env.LATCHWORKS_ADDONS;
    else process.env.LATCHWORKS_ADDONS = keep.addons;
  });
  const proj = join(root, "cli", "proj");
  mkdirSync(proj, { recursive: true });
  writeProjectDir(proj, newProject("synlib"));
  const rtl = join(root, "cli", "ctr.v");
  writeFileSync(rtl, COUNTER);
  const out = join(root, "cli", "out");
  const r = await runCli(["harden", proj, "--verilog", rtl, "--util", "0.4", "--isolate-ground", "--ground", "AGND", "--xspice", "--sdf", "--out", out, "--save", "--json"]);
  assert.equal(r.code, 0, r.stderr + r.stdout.slice(-2000));
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.equivalence, { ran: true, equivalent: true });
  assert.equal(j.isolatedGround.parentGroundNet, "AGND");
  for (const f of ["ctr.gds", "ctr.lef", "ctr.lib", "ctr.cdl", "ctr.spef", "ctr.sdf", "ctr.xspice.cir", "ctr.synth.json", "macro.json", "report.json"]) assert.ok(existsSync(join(out, f)), f);
  assert.equal(JSON.parse(readFileSync(join(out, "macro.json"), "utf8")).equivalence, "yosys");
});

// ---------- the hardened GDS in the foundry tools ----------

const klayout = toolLaunch("klayout");
const magic = toolLaunch("magic");

test("the bundled KLayout reads the hardened, isolated GDS: one top, every standard cell, the deep N-well", { skip: skip || (!klayout && "KLayout not found") }, () => {
  assert.ok(hardenedGds, "hardenRtl ran");
  const dir = join(root, "klayout");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ctr.gds"), hardenedGds!);
  writeFileSync(
    join(dir, "read.rb"),
    `ly = RBA::Layout.new
opt = RBA::LoadLayoutOptions.new
opt.warn_level = 3
ly.read($gds, opt)
puts "TOP #{ly.top_cells.map(&:name).join(",")}"
puts "CELLS #{ly.cells}"
puts "LAYERS #{ly.layer_indexes.map { |li| ly.get_info(li).to_s }.sort.join(" ")}"
n = 0; ly.top_cells[0].each_inst { |i| n += 1 }
puts "REFS #{n}"
`,
  );
  const c = launchCommand(klayout!, ["-b", "-r", join(dir, "read.rb"), "-rd", `gds=${join(dir, "ctr.gds")}`]);
  const r = spawnSync(c.program, c.args, { env: c.env, encoding: "utf8", timeout: 120_000 });
  const log = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, log);
  assert.match(log, /^TOP ctr$/m);
  assert.ok(Number(/^CELLS (\d+)$/m.exec(log)?.[1]) >= 8, log);
  assert.match(log, /\b64\/18\b/, "the deep N-well layer");
  assert.ok(Number(/^REFS (\d+)$/m.exec(log)?.[1]) > 40, log);
  assert.doesNotMatch(log, /ERROR|error:/i);
});

test("Magic reads the hardened, isolated GDS with the package's tech: every cell, no read errors", { skip: skip || (!magic && "Magic not found") }, (t) => {
  assert.ok(hardenedGds, "hardenRtl ran");
  const sky = loadPdk("sky130");
  const tech = join(sky.dataDir, "tech");
  const rc = join(tech, sky.layout!.signoff!.magic!.file);
  if (!existsSync(rc)) {
    t.skip(`SKY130's Magic tech is not installed (${rc}); run npm run setup`);
    return;
  }
  const dir = join(root, "magic");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ctr.gds"), hardenedGds!);
  const c = launchCommand(magic!, ["-dnull", "-noconsole", "-rcfile", rc], { PDK_ROOT: tech });
  const script = `gds read ctr.gds\nputs "CELLS [lsort [cellname list allcells]]"\nload ctr\nputs "CHILDREN [llength [cellname list children ctr]]"\nquit -noprompt\n`;
  const r = spawnSync(c.program, c.args, { env: c.env, encoding: "utf8", input: script, cwd: dir, timeout: 120_000 });
  const log = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, log);
  assert.match(log, /^CELLS .*\bctr\b.*\bsyn_dff_1\b/m, log);
  assert.ok(Number(/^CHILDREN (\d+)$/m.exec(log)?.[1]) >= 8, log);
  assert.doesNotMatch(log, /^Error|Error while reading|Unknown record|bad record|truncated/im, log);
});

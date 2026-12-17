// LibreLane both ways (core/librelane.ts, `importLibrelaneRun` in core/digital-harden-node.ts):
// the Digital workspace's RTL as a LibreLane design folder (CLI `export --format librelane`, MCP
// `export_design`), and a LibreLane run's final views as a macro (CLI `import-macro --librelane`,
// MCP `import_hardened_macro` librelane). The run is a real one: LibreLane 3.1.0.dev8 in
// IIC-OSIC-TOOLS 2026.12 hardened test/fixtures/librelane/counter (config.json and src/ as written
// there) on SKY130's sky130_fd_sc_hd; the fixture keeps its final GDS, LEF, two Liberty corners,
// the nominal SPEF and the powered netlist. The package's standard-cell CDL is stood in for by the
// pin order of the cells the run places (sky130_fd_sc_hd-pins.cdl), installed as a custom package,
// so this runs without `npm run setup`. test/librelane-engine.test.ts runs the decks on it.

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { librelaneDesign, librelaneRunViews, poweredVerilogToCdl, rtlModulePorts, sdcClock } from "../core/librelane.ts";
import { parseCdlSubckts } from "../core/digital-macro.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { readMacroDir } from "../core/digital-macro-node.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";
import { createMcpServer, handleJsonRpc, type McpServer } from "../tools/mcp-server.ts";
import { newProject } from "../tools/mcp-core.ts";

const FIX = fileURLToPath(new URL("./fixtures/librelane/", import.meta.url));
const RUN = join(FIX, "counter/runs/t1");
const PNL = readFileSync(join(RUN, "final/pnl/counter.pnl.v"), "utf8");
const CELLS = parseCdlSubckts(readFileSync(join(FIX, "sky130_fd_sc_hd-pins.cdl"), "utf8"));
const RTL = readFileSync(join(FIX, "counter/src/counter.v"), "utf8");
const PKG = "llsky";

const root = mkdtempSync(join(tmpdir(), "latchworks-librelane-"));
const saved = { pdks: process.env.LATCHWORKS_CUSTOM_PDKS_DIR, cache: process.env.LATCHWORKS_CACHE };
before(() => {
  // SKY130's package as a custom one whose tech folder holds the cells' pin order as its CDL.
  process.env.LATCHWORKS_CUSTOM_PDKS_DIR = join(root, "pdks");
  process.env.LATCHWORKS_CACHE = join(root, "cache");
  const raw = JSON.parse(readFileSync(new URL("../pdks/sky130/pdk.json", import.meta.url), "utf8"));
  mkdirSync(join(root, "pdks", PKG), { recursive: true });
  writeFileSync(join(root, "pdks", PKG, "pdk.json"), JSON.stringify({ ...raw, id: PKG, name: "SKY130 for the LibreLane tests" }));
  const cdl = join(root, "cache", "pdks", PKG, raw.version, "tech", raw.layout.stdCells.cdl);
  mkdirSync(join(cdl, ".."), { recursive: true });
  cpSync(join(FIX, "sky130_fd_sc_hd-pins.cdl"), cdl);
});
after(() => {
  for (const [k, v] of [["LATCHWORKS_CUSTOM_PDKS_DIR", saved.pdks], ["LATCHWORKS_CACHE", saved.cache]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

function project(name: string, rtl: Record<string, string> = { "counter.v": RTL }) {
  const dir = join(root, name);
  writeProjectDir(dir, newProject(PKG));
  mkdirSync(join(dir, "rtl"), { recursive: true });
  for (const [f, text] of Object.entries(rtl)) writeFileSync(join(dir, "rtl", f), text);
  return dir;
}

let rpc = 1;
async function call(server: McpServer, name: string, args: Record<string, unknown>) {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: rpc++, method: "tools/call", params: { name, arguments: args } })) as { result: { structuredContent?: any; isError?: boolean; content: { text?: string }[] } };
  return { error: !!r.result.isError, text: r.result.content[0]?.text ?? "", json: r.result.structuredContent ?? (r.result.isError ? null : JSON.parse(r.result.content[0].text!)) };
}

test("the top module's ports: ANSI and non-ANSI headers, buses, parameters, comments", () => {
  assert.deepEqual(rtlModulePorts({ "c.v": RTL }, "counter"), [
    { name: "clk", direction: "input", bus: false },
    { name: "rst", direction: "input", bus: false },
    { name: "en", direction: "input", bus: false },
    { name: "q", direction: "output", bus: true },
  ]);
  const old = "module sub(a, y); input a; output y; endmodule\nmodule top #(parameter W = 4) (a, b, y);\n  // input fake;\n  input [W-1:0] a, b;\n  output reg [W:0] y;\nendmodule\n";
  assert.deepEqual(rtlModulePorts({ "t.v": old }, "top"), [
    { name: "a", direction: "input", bus: true },
    { name: "b", direction: "input", bus: true },
    { name: "y", direction: "output", bus: true },
  ]);
  assert.deepEqual(rtlModulePorts({ "t.v": old }, "missing"), []);
  assert.deepEqual(sdcClock("# c\ncreate_clock -name core -period 12.5 [get_ports {sys_clk}]\n"), { port: "sys_clk", periodNs: 12.5 });
  assert.equal(sdcClock("create_clock -name v -period 10\n"), null, "a virtual clock is on no port");
});

test("librelaneDesign: LibreLane 3's keys, Harden's constraints, pin sides and power grid", () => {
  const pdk = loadPdk("sky130");
  const d = librelaneDesign({ pdk, verilog: { "counter.v": RTL }, top: "counter", clockMHz: 50 });
  assert.deepEqual(Object.keys(d.files).sort(), ["config.json", "pin_order.cfg", "src/counter.sdc", "src/counter.v"]);
  const c = JSON.parse(d.files["config.json"]);
  assert.equal(c.DESIGN_NAME, "counter");
  assert.equal(c.PDK, "sky130A");
  assert.equal(c.STD_CELL_LIBRARY, "sky130_fd_sc_hd");
  assert.deepEqual(c.VERILOG_FILES, ["dir::src/counter.v"]);
  assert.equal(c.CLOCK_PORT, "clk");
  assert.equal(c.CLOCK_PERIOD, 20);
  assert.equal(c.PNR_SDC_FILE, "dir::src/counter.sdc");
  assert.equal(c.FP_CORE_UTIL, 50, "Harden's default utilization");
  assert.equal(c.RT_MAX_LAYER, "met4", "Harden's top routing layer under the package's name");
  assert.deepEqual([c.VDD_NETS, c.GND_NETS, c.PDN_MULTILAYER, c.PDN_VPITCH], [["VPWR"], ["VGND"], false, 30]);
  assert.deepEqual(c.meta, { version: 2 });
  assert.equal(d.files["pin_order.cfg"], "#W\nclk\nrst\nen\n\n#E\nq\\[\\d+\\]\n");
  assert.match(d.files["src/counter.sdc"], /create_clock -name clk -period 20 \[get_ports clk\]/);
  assert.deepEqual(d.notes, []);
  // A project SDC wins (its clock and period), a fixed outline replaces the utilization.
  const own = librelaneDesign({ pdk, verilog: { "counter.v": RTL }, top: "counter", sdc: "create_clock -name clk -period 8 [get_ports clk]\n", dieUm: [80, 60] });
  const oc = JSON.parse(own.files["config.json"]);
  assert.equal(oc.CLOCK_PERIOD, 8);
  assert.deepEqual([oc.FP_SIZING, oc.DIE_AREA, oc.FP_CORE_UTIL], ["absolute", [0, 0, 80, 60], undefined]);
  assert.equal(own.files["src/counter.sdc"], "create_clock -name clk -period 8 [get_ports clk]\n");
  // Asynchronous resets get Harden's false path.
  const asyncRtl = "module a(input clk, input rst_n, output reg q); always @(posedge clk or negedge rst_n) if (!rst_n) q <= 0; else q <= ~q; endmodule";
  assert.match(librelaneDesign({ pdk, verilog: { "a.v": asyncRtl }, top: "a" }).files["src/a.sdc"], /set_false_path -from \[get_ports rst_n\]/);
  // No clock: said, and no CLOCK_PORT.
  const comb = librelaneDesign({ pdk, verilog: { "x.v": "module x(input a, output y); assign y = ~a; endmodule" }, top: "x" });
  assert.equal(JSON.parse(comb.files["config.json"]).CLOCK_PORT, undefined);
  assert.match(comb.notes.join(" "), /no input named clk/);
  // Every package names its LibreLane PDK; one that does not is told what to pass.
  for (const [id, name] of [["gf180mcu", "gf180mcuD"], ["ihp-sg13g2", "ihp-sg13g2"]]) assert.equal(JSON.parse(librelaneDesign({ pdk: loadPdk(id), verilog: { "c.v": RTL }, top: "counter" }).files["config.json"]).PDK, name);
  const unnamed = { ...pdk, layout: { ...pdk.layout!, stdCells: { ...pdk.layout!.stdCells!, librelane: undefined } } };
  assert.match(librelaneDesign({ pdk: unnamed, verilog: { "c.v": RTL }, top: "counter" }).notes.join(" "), /--pdk <its name> --scl sky130_fd_sc_hd/);
  assert.throws(() => librelaneDesign({ pdk, verilog: { "c.v": RTL }, top: "nope" }), /No module nope/);
  assert.throws(() => librelaneDesign({ pdk: { ...pdk, layout: { ...pdk.layout!, stdCells: undefined } }, verilog: { "c.v": RTL }, top: "counter" }), /declares no standard-cell library/);
});

test("librelaneRunViews picks the design's views, the typical Liberty and the nominal SPEF; an unfinished run is refused", () => {
  const listing = ["gds/counter.gds", "lef/counter.lef", "pnl/counter.pnl.v", "lib/nom_ss_100C_1v60/counter__nom_ss_100C_1v60.lib", "lib/nom_tt_025C_1v80/counter__nom_tt_025C_1v80.lib", "spef/max/counter.max.spef", "spef/nom/counter.nom.spef"];
  assert.deepEqual(librelaneRunViews(listing), { design: "counter", gds: "gds/counter.gds", lef: "lef/counter.lef", pnl: "pnl/counter.pnl.v", lib: "lib/nom_tt_025C_1v80/counter__nom_tt_025C_1v80.lib", spef: "spef/nom/counter.nom.spef" });
  assert.throws(() => librelaneRunViews(listing.filter((p) => !p.startsWith("pnl/"))), /no final\/pnl\/counter.pnl.v \(the powered netlist\)/);
  assert.throws(() => librelaneRunViews([]), /did not finish/);
  assert.throws(() => librelaneRunViews([...listing, "gds/other.gds"]), /Name the one to import with --cell/);
  assert.equal(librelaneRunViews([...listing, "gds/other.gds"], "counter").design, "counter");
  assert.equal(librelaneRunViews(listing.filter((p) => !p.startsWith("spef"))).spef, null);
});

test("poweredVerilogToCdl: the run's netlist as CDL in the cells' pin order; hostile netlists refused with what to do", () => {
  const cdl = poweredVerilogToCdl(PNL, CELLS);
  const subs = parseCdlSubckts(cdl);
  assert.equal(subs.length, 1);
  assert.deepEqual(subs[0].pins, ["clk", "en", "rst", "VPWR", "VGND", "q[0]", "q[1]", "q[2]", "q[3]"]);
  assert.equal(subs[0].instances.length, (PNL.match(/^\s*sky130_fd_sc_hd__\w+\s/gm) ?? []).length);
  // A flop's pins in the CDL's order (CLK D VGND VNB VPB VPWR Q), not the netlist's.
  const flop = /^X\S+ (.*) sky130_fd_sc_hd__dfxtp_1$/m.exec(cdl)![1].split(" ");
  assert.equal(flop.length, CELLS.find((c) => c.name === "sky130_fd_sc_hd__dfxtp_1")!.pins.length);
  assert.deepEqual(flop.slice(2, 6), ["VGND", "VGND", "VPWR", "VPWR"]);
  const inv = [{ name: "inv", pins: ["A", "VGND", "VPWR", "Y"] }];
  const wrap = (body: string, head = "module t (a, y, VPWR, VGND);\n input a; output y; inout VPWR; inout VGND;\n") => `${head}${body}\nendmodule\n`;
  // An assign joins two nets (onto the port), positional connections, escaped names, an open pin.
  const ok = poweredVerilogToCdl(wrap(" wire n;\n assign y = n;\n inv \\u1[0] (.A(a), .VGND(VGND), .VPWR(VPWR), .Y(n));\n inv u2 (a, VGND, VPWR, );"), inv);
  assert.match(ok, /^Xu1\[0\] a VGND VPWR y inv$/m);
  assert.match(ok, /^Xu2 a VGND VPWR u2_Y_nc0 inv$/m);
  const refused: [string, RegExp][] = [
    [wrap(" nand2 u1 (.A(a), .Y(y));"), /places nand2, which neither the netlist nor the package's standard-cell CDL defines/],
    [wrap(" inv u1 (.A(1'b0), .VGND(VGND), .VPWR(VPWR), .Y(y));"), /wired to 1'b0: a cell pin takes one net/],
    [wrap(" inv u1 (.A({a,a}), .VGND(VGND), .VPWR(VPWR), .Y(y));"), /a cell pin takes one net/],
    [wrap(" inv u1 (.A(a), .B(a), .VGND(VGND), .VPWR(VPWR), .Y(y));"), /wires pin B that inv does not have/],
    [wrap(" assign y = 1'b1;"), /constant 1'b1 with an assign/],
    [wrap(" assign y = a & a;"), /assign LibreLane's netlist should not have/],
    [wrap(" always @(posedge a) y <= 1;"), /Cannot read this statement/],
    ["// nothing here\n", /has no module/],
  ];
  for (const [text, msg] of refused) assert.throws(() => poweredVerilogToCdl(text, inv), msg);
});

test("CLI: export --format librelane writes the design folder; --util and --die are checked; lyp writes the package's layers", async () => {
  const dir = project("cli-export");
  const out = join(root, "cli-export-out");
  const r = await runCli(["export", dir, "--format", "librelane", "--out", out, "--clock", "25", "--die", "90x70", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.run, "librelane --manual-pdk --pdk sky130A --scl sky130_fd_sc_hd config.json");
  const c = JSON.parse(readFileSync(join(out, "config.json"), "utf8"));
  assert.deepEqual([c.CLOCK_PERIOD, c.DIE_AREA], [40, [0, 0, 90, 70]]);
  assert.equal(readFileSync(join(out, "src/counter.v"), "utf8"), RTL);
  for (const [args, msg] of [
    [["--util", "1.5"], /--util is the cells' share/],
    [["--util", "0.4", "--die", "50"], /one way/],
    [["--die", "0x5"], /--die takes the outline/],
    [["--top", "nope"], /No module nope/],
  ] as [string[], RegExp][]) {
    const bad = await runCli(["export", dir, "--format", "librelane", "--out", join(root, "never"), ...args]);
    assert.equal(bad.code, 2, args.join(" "));
    assert.match(bad.stderr, msg);
    assert.ok(!existsSync(join(root, "never")), "a refused export writes nothing");
  }
  const util = await runCli(["export", dir, "--format", "gds", "--out", join(root, "never"), "--util", "0.4"]);
  assert.equal(util.code, 2);
  assert.match(util.stderr, /use them with --format librelane/);
  const empty = project("cli-empty", {});
  const none = await runCli(["export", empty, "--format", "librelane", "--out", join(root, "never")]);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /no RTL in its Digital workspace/);
  const lyp = await runCli(["export", dir, "--format", "lyp", "--out", join(root, "lyp")]);
  assert.equal(lyp.code, 0, lyp.stderr);
  assert.match(readFileSync(join(root, "lyp", `${PKG}.lyp`), "utf8"), /<source>68\/20@1<\/source>/);
});

test("CLI: import-macro --librelane reads the run, writes the CDL from its powered netlist, saves the SPEF", async () => {
  const dir = project("cli-import");
  const dry = await runCli(["import-macro", dir, "--librelane", RUN, "--json"]);
  assert.equal(dry.code, 0, dry.stderr);
  const j = JSON.parse(dry.stdout);
  assert.deepEqual([j.cell, j.sizeUm, j.power, j.ground, j.saved], ["counter", [60, 60], "VPWR", "VGND", null]);
  assert.match(j.notes[0], /nom_tt_025C_1v80.*pnl\/counter.pnl.v.*spef\/nom\/counter.nom.spef/);
  // The design folder, the run and its final/ folder are the same run.
  for (const where of [join(FIX, "counter"), join(RUN, "final")]) assert.equal(JSON.parse((await runCli(["import-macro", dir, "--librelane", where, "--json"])).stdout).contentHash, j.contentHash);
  const s = await runCli(["import-macro", dir, "--librelane", RUN, "--save"]);
  assert.equal(s.code, 0, s.stderr);
  const m = readMacroDir(dir, "counter")!;
  assert.ok(m.hashOk);
  assert.deepEqual(readdirSync(join(dir, "macros/counter")).sort(), ["counter.cdl", "counter.gds", "counter.lef", "counter.lib", "counter.spef", "macro.json"]);
  assert.match(readFileSync(join(dir, "macros/counter/counter.cdl"), "utf8"), /^\.SUBCKT counter clk en rst VPWR VGND q\[0\] q\[1\] q\[2\] q\[3\]$/m);
  const both = await runCli(["import-macro", dir, "--librelane", RUN, "--dir", RUN]);
  assert.equal(both.code, 2);
  assert.match(both.stderr, /one way/);
  const unfinished = join(root, "unfinished/runs/t1");
  mkdirSync(join(unfinished, "01-verilator-lint"), { recursive: true });
  const u = await runCli(["import-macro", dir, "--librelane", join(root, "unfinished")]);
  assert.equal(u.code, 2);
  assert.match(u.stderr, /no finished LibreLane run/);
  const grounded = await runCli(["import-macro", dir, "--librelane", RUN, "--ground", "AGND"]);
  assert.equal(grounded.code, 1);
  assert.match(grounded.stderr, /AGND/);
});

test("MCP: export_design lyp and librelane, import_hardened_macro librelane", async (t) => {
  const dir = project("mcp", { "counter.v": RTL, "counter.sdc": "create_clock -name clk -period 10 [get_ports clk]\n" });
  const server = await createMcpServer({ projectDir: dir, log: () => {} });
  t.after(() => server.close());
  const text = await call(server, "export_design", { format: "librelane", utilization: 0.4 });
  assert.ok(!text.error, text.text);
  assert.equal(JSON.parse(text.json.files["config.json"]).FP_CORE_UTIL, 40);
  assert.equal(JSON.parse(text.json.files["config.json"]).CLOCK_PERIOD, 10, "the project's SDC");
  const written = await call(server, "export_design", { format: "librelane", outDir: "ll", dieUm: [70, 70] });
  assert.ok(!written.error, written.text);
  assert.ok(existsSync(join(dir, "tapeout/ll/src/counter.sdc")));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "tapeout/ll/config.json"), "utf8")).DIE_AREA, [0, 0, 70, 70]);
  const lyp = await call(server, "export_design", { format: "lyp" });
  assert.match(lyp.json.files[`${PKG}.lyp`], /<layer-properties>/);
  for (const [args, msg] of [
    [{ format: "gds", utilization: 0.4 }, /use them with format librelane/],
    [{ format: "librelane", utilization: 0.4, dieUm: [50, 50] }, /one way/],
    [{ format: "librelane", top: "nope" }, /No module nope/],
  ] as [Record<string, unknown>, RegExp][]) {
    const r = await call(server, "export_design", args);
    assert.ok(r.error, JSON.stringify(args));
    assert.match(r.text, msg);
  }
  const imp = await call(server, "import_hardened_macro", { librelane: RUN, save: true });
  assert.ok(!imp.error, imp.text);
  assert.equal(imp.json.ok, true);
  assert.ok(existsSync(join(dir, "macros/counter/counter.spef")));
  const neither = await call(server, "import_hardened_macro", {});
  assert.ok(neither.error);
  assert.match(neither.text, /dir, the folder .* or librelane/);
});

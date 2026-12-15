// Unit tests for what a shuttle's repository takes for a core placed in its user area
// (core/harness-submission.ts): the problems its precheck would reject, found before anything is
// written; the Verilog black box, info.yaml, documentation and LEF; the tapeout bundle and the
// CLI's unpacked export; the precheck's harness item; the outline a harnessed layout keeps through
// edits; and the parts of tools/tt-precheck.ts that need no install. Tiny Tapeout's own precheck
// runs on the same files in test/tt-precheck-engine.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateLayoutFromCell, runDrc, runLvs, type LayerName, type LayoutCell } from "../core/layout.ts";
import { addRectangle } from "../core/layout-edit.ts";
import { LAYER } from "../core/layout-types.ts";
import { checkHarnessWiring } from "../core/chip-ring.ts";
import { harnessesOf, placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { clockFrequencyOf, harnessSubmission, harnessSubmissionProblems, harnessVerilogStub } from "../core/harness-submission.ts";
import { runTapeoutPrecheck } from "../core/digital-flow.ts";
import { buildTapeoutBundle, circuitToSpiceSubckt, globalsAsPorts, unpackZip } from "../core/tapeout.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk, PdkHarness } from "../core/pdk.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage } from "../tools/mcp-server.ts";
import { infoTopModule, parseResultsMd, runTtPrecheck } from "../tools/tt-precheck.ts";
import { benchSources, toCircuit } from "../core/model/circuit.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

const withHarness = ["sky130", "gf180mcu"].map((id) => loadPdk(id));

function project(pdk: Pdk): Project {
  return { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [inverterCell(pdk)] };
}
function placed(pdk: Pdk) {
  const p = project(pdk);
  const circuit = toCircuit(p.cells[0], { pdk, project: p }).circuit;
  const core = generateLayoutFromCell(circuit, { pdk });
  const [info] = harnessesOf(pdk);
  const s = suggestHarnessConnections(core, pdk, info.id);
  return { circuit, core, info, s, L: placeInHarness(core, pdk, { harness: info.id, ...s }).layout, h: Object.values(pdk.layout!.harnesses!)[0] };
}
function variant(pdk: Pdk, change: (h: PdkHarness) => void): Pdk {
  const copy = structuredClone(pdk);
  change(Object.values(copy.layout!.harnesses!)[0]);
  return copy;
}
const ids = (L: LayoutCell, pdk: Pdk, top?: string) => harnessSubmissionProblems(L, pdk, top).map((p) => p.id);

for (const pdk of withHarness) {
  test(`${pdk.id}: the stripes and tie-offs are real wiring, clean in the built-in DRC and LVS, and a cut stripe is an open`, () => {
    const { circuit, L, h } = placed(pdk);
    assert.deepEqual(runDrc(L).map((v) => `${v.rule}: ${v.message}`), []);
    assert.equal(runLvs(circuit, L, { pdk }).clean, true);
    assert.deepEqual(checkHarnessWiring(L), []);
    // Every output the shuttle wants tied off is, and none of them carries a label.
    const tied = h.pins.filter((p) => h.tie!.pins.some((pre) => p.name.startsWith(pre)) && !L.harness!.connections[p.name]).map((p) => p.name);
    assert.deepEqual([...(L.harness!.tied ?? [])].sort(), tied.sort());
    for (const t of tied) assert.equal(L.pins.find((p) => p.name === t)!.net, h.tie!.net, t);
    // The stripes stay clear of every other frame pin.
    for (const s of L.harness!.stripes!) for (const p of L.pins.filter((q) => q.name !== s.net && q.layer === s.layer)) assert.ok(p.x2 <= s.box.x1 || p.x1 >= s.box.x2 || p.y2 <= s.box.y1 || p.y1 >= s.box.y2, `${s.net} stripe overlaps ${p.name}`);
    // Take away the vias down from the stripe: it no longer reaches the core.
    const s = L.harness!.stripes![0];
    const cut: LayoutCell = { ...L, shapes: L.shapes.filter((x) => !(LAYER[x.layer].kind === "cut" && x.x1 >= s.box.x1 && x.x2 <= s.box.x2)) };
    assert.ok(checkHarnessWiring(cut).some((p) => p.kind === "open" && p.nets.includes(s.net)), JSON.stringify(checkHarnessWiring(cut)));
  });

  test(`${pdk.id}: what the shuttle's precheck would reject is found before anything is written`, () => {
    const { core, info, s, L, h } = placed(pdk);
    assert.deepEqual(harnessSubmissionProblems(L, pdk), []);
    assert.deepEqual(ids(L, pdk, "inverter"), ["name"]);
    assert.deepEqual(ids(L, pdk, "tt_um_bad-name"), ["name"]);
    // Without stripes the supplies come out on the core's rails, which the shuttle does not take.
    const bare = variant(pdk, (x) => { delete x.stripes; delete x.tie; });
    const noStripes = placeInHarness(core, bare, { harness: info.id, ...s }).layout;
    assert.ok(ids(noStripes, pdk).includes("stripes"));
    assert.ok(ids(noStripes, pdk).includes("tie"), "the outputs are left floating");
    // An analog pin past the ones the shuttle connects, or with a gap before it.
    const analog = h.pins.filter((p) => p.name.startsWith(h.analogPrefix!)).map((p) => p.name);
    const [first, net] = Object.entries(L.harness!.connections).find(([p]) => p.startsWith(h.analogPrefix!))!;
    const late: LayoutCell = { ...L, harness: { ...L.harness!, connections: { ...L.harness!.connections, [analog[h.analogUsable!]]: net } } };
    assert.ok(ids(late, pdk).includes("analog"));
    const gap: LayoutCell = { ...L, harness: { ...L.harness!, connections: { [first]: net, [analog[2]]: net } } };
    assert.ok(ids(gap, pdk).includes("analog"));
    // A shape outside the area, and a cell name the foundry does not take.
    const out: LayoutCell = { ...L, shapes: [...L.shapes, { id: "x", layer: "MET1" as LayerName, x1: h.die[2], y1: 1000, x2: h.die[2] + 1000, y2: 2000, role: "user" }] };
    assert.ok(ids(out, pdk).includes("outline"));
    const lib = Object.keys(L.library ?? {})[0];
    const renamed: LayoutCell = { ...L, library: { ...L.library, "bad name": L.library![lib] } };
    assert.ok(ids(renamed, pdk).includes("cells"));
    // A forbidden layer (where the package names one), drawn by hand inside the area.
    for (const l of h.forbiddenLayers ?? []) {
      const b = L.bbox;
      const drawn = addRectangle(L, l as LayerName, { x1: (b.x1 + b.x2) / 2, y1: (b.y1 + b.y2) / 2, x2: (b.x1 + b.x2) / 2 + 5000, y2: (b.y1 + b.y2) / 2 + 5000 }).layout;
      assert.deepEqual(ids(drawn, pdk), ["layers"]);
    }
    for (const p of harnessSubmissionProblems(noStripes, pdk)) assert.match(p.message, /then|again|Remove|Use|Wire|Route|Rename|Give/, p.message);
    assert.throws(() => harnessSubmission(noStripes, pdk), /would be rejected/);
    assert.throws(() => harnessSubmission(core, pdk), /not placed in a shuttle harness/);
  });

  test(`${pdk.id}: an edit keeps the area's outline`, () => {
    const { L } = placed(pdk);
    const b = L.bbox;
    const edited = addRectangle(L, "MET1" as LayerName, { x1: b.x1 + 20000, y1: b.y1 + 20000, x2: b.x1 + 21000, y2: b.y1 + 21000 }).layout;
    assert.deepEqual(edited.bbox, L.bbox);
    assert.deepEqual(edited.shapes.filter((s) => s.layer === "BOUNDARY"), L.shapes.filter((s) => s.layer === "BOUNDARY"));
    assert.deepEqual(harnessSubmissionProblems(edited, pdk), []);
  });

  test(`${pdk.id}: the submission's files: GDS, LEF, Verilog black box, info.yaml and docs at the package's paths`, () => {
    const { L, h } = placed(pdk);
    const sub = harnessSubmission(L, pdk, { top: "tt_um_lw_inv", title: 'An "inverter"', author: "A", description: "Inverts", pins: { [Object.keys(L.harness!.connections)[0]]: "Input" } });
    assert.equal(sub.top, "tt_um_lw_inv");
    assert.deepEqual(Object.keys(sub.files).sort(), Object.values(sub.paths).sort());
    assert.equal(sub.paths.gds, "gds/tt_um_lw_inv.gds");
    assert.ok(sub.files[sub.paths.gds] instanceof Uint8Array);
    assert.ok(Buffer.from(sub.files[sub.paths.gds] as Uint8Array).includes(Buffer.from("tt_um_lw_inv")), "the GDS's top cell is renamed");
    const lef = String(sub.files[sub.paths.lef]);
    assert.match(lef, /MACRO tt_um_lw_inv/);
    for (const p of h.power) assert.match(lef, new RegExp(`PIN ${p.net}[\\s\\S]*?USE ${p.use === "ground" ? "GROUND" : "POWER"}`));
    assert.match(lef, /PIN ua\[0\][\s\S]*?DIRECTION INOUT/);
    assert.match(lef, /PIN ui_in\[0\][\s\S]*?DIRECTION INPUT/);
    const v = String(sub.files[sub.paths.verilog]);
    assert.equal(v, harnessVerilogStub(h, "tt_um_lw_inv"));
    assert.match(v, /module tt_um_lw_inv \(/);
    for (const port of [/input\s+wire\s+VGND/, /input\s+wire\s+VPWR|input\s+wire\s+VDPWR/, /input\s+wire \[7:0\] ui_in/, /output wire \[7:0\] uo_out/, /inout\s+wire \[7:0\] ua/, /input\s+wire\s+clk/, /input\s+wire\s+rst_n/]) assert.match(v, port);
    const info = String(sub.files[sub.paths.info!]);
    assert.equal(infoTopModule(info), "tt_um_lw_inv");
    assert.match(info, /title:\s+"An \\"inverter\\""/);
    assert.match(info, /analog_pins:\s+2/);
    assert.match(info, /Input/);
    assert.match(String(sub.files[sub.paths.doc!]), /Inverts/);
    assert.throws(() => harnessSubmission(L, pdk, { top: "inverter" }), /starts with tt_um_/);
    // clock_hz: 0 while the frame's clock pin is free; with it wired, the frequency of the source
    // the cell's test bench drives that net with, or the one given.
    assert.match(info, /clock_hz:\s+0\n/);
    const net = Object.values(L.harness!.connections)[0];
    const clocked: LayoutCell = { ...L, harness: { ...L.harness!, connections: { ...L.harness!.connections, [h.submission!.clockPin!]: net } } };
    const tb = { instances: [{ id: "VCLK", source: "voltage" as const, conn: { p: net, n: "0" }, pulse: { v1: 0, v2: 1.8, delay: 0, rise: 1e-10, fall: 1e-10, width: 1e-8, period: 2e-8 } }] };
    const infoOf = (o: Parameters<typeof harnessSubmission>[2]) => String(harnessSubmission(clocked, pdk, { top: "tt_um_lw_inv", ...o }).files["info.yaml"]);
    assert.match(infoOf({ circuit: tb }), /clock_hz:\s+50000000\n/);
    assert.match(infoOf({ circuit: tb, clockHz: 12e6 }), /clock_hz:\s+12000000\n/);
    assert.match(infoOf({}), /clock_hz:\s+0\n/, "no source and none given");
  });

  test(`${pdk.id}: the tapeout bundle carries the shuttle's files, and the precheck's harness item fails with a fix`, () => {
    const { circuit, L } = placed(pdk);
    const lvs = runLvs(circuit, L, { pdk });
    const item = (r: ReturnType<typeof runTapeoutPrecheck>) => r.items.find((i) => i.id === "harness")!;
    assert.equal(item(runTapeoutPrecheck({ template: "tinytapeout", layout: L, pdk, lvs })).status, "pass");
    const misnamed = runTapeoutPrecheck({ template: "tinytapeout", layout: { ...L, name: "inv_top" }, pdk, lvs });
    assert.equal(item(misnamed).status, "fail");
    assert.match(item(misnamed).detail, /tt_um_/);
    const bundle = buildTapeoutBundle({ layout: L, pdk, shuttle: "tinytapeout", circuit, project: "t", top: "tt_um_lw_inv", lvs });
    const paths = Object.keys(bundle.files);
    for (const p of ["gds/tt_um_lw_inv.gds", "lef/tt_um_lw_inv.lef", "src/project.v", "info.yaml", "docs/info.md"]) assert.ok(paths.includes(p), `${p} in ${paths.join(", ")}`);
  });
}

test("cli export --format tapeout --unpack writes the shuttle's repository files for a saved harness", async () => {
  const pdk = withHarness[0];
  const dir = mkdtempSync(join(tmpdir(), "lw-sub-"));
  try {
    writeProjectDir(dir, project(pdk));
    const run = async (args: string[]) => { const r = await runCli(args); return { code: r.code, out: r.stdout + r.stderr }; };
    assert.equal((await run(["harness", dir, "--save"])).code, 0);
    const out = join(dir, "out");
    const r = await run(["export", dir, "--format", "tapeout", "--unpack", "--top", "tt_um_lw_cli", "--out", out]);
    assert.equal(r.code, 0, r.out);
    for (const p of ["gds/tt_um_lw_cli.gds", "lef/tt_um_lw_cli.lef", "src/project.v", "info.yaml", "docs/info.md", "manifest.json"]) assert.ok(existsSync(join(out, p)), p);
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    assert.equal(manifest.shuttle.id, "tinytapeout", "a harnessed layout goes to its harness's shuttle");
    assert.equal(manifest.precheck.items.filter((i: { status: string }) => i.status === "fail").length, 0, JSON.stringify(manifest.precheck.items));
    const lef = await run(["export", dir, "--format", "lef", "--out", join(dir, "lef")]);
    assert.equal(lef.code, 0, lef.out);
    const text = readFileSync(join(dir, "lef", readdirSync(join(dir, "lef")).find((f) => f.endsWith(".lef"))!), "utf8");
    assert.match(text, /PIN VGND[\s\S]*?LAYER met4/, "the LEF of the saved harness, with the stripes as the supply pins");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP build_tapeout_bundle takes the title, the pins' descriptions and the clock, as the CLI's export does; a description for an unwired pin is refused", async () => {
  // The CLI took --title, --uses and --clock; the MCP tool took none of them (info.yaml carried the
  // project's folder name), and both dropped a description for a pin the design does not wire.
  const pdk = withHarness[0];
  const dir = mkdtempSync(join(tmpdir(), "lw-sub-mcp-"));
  try {
    writeProjectDir(dir, project(pdk));
    const cli = async (args: string[]) => { const r = await runCli(args); return { code: r.code, out: r.stdout + r.stderr }; };
    assert.equal((await cli(["harness", dir, "--save"])).code, 0);
    const wired = Object.keys(placed(pdk).s.connections);
    const bad = await cli(["export", dir, "--format", "tapeout", "--out", join(dir, "x"), "--uses", "ua[7]=nothing"]);
    assert.equal(bad.code, 2, bad.out);
    assert.match(bad.out, new RegExp(`--uses: ua\\[7\\] is not wired in the harness.*Describe the wired pins: ${wired.map((w) => w.replace(/[[\]]/g, "\\$&")).join(", ")}`));
    assert.equal(existsSync(join(dir, "x")), false, "nothing written");
    const inf = await cli(["export", dir, "--format", "tapeout", "--out", join(dir, "x"), "--clock", "Infinity"]);
    assert.equal(inf.code, 2, inf.out);
    assert.match(inf.out, /--clock takes the clock's frequency in MHz, a number above 0/);
    assert.equal(existsSync(join(dir, "x")), false, "nothing written");
    // The frame's clock pin wired to the design's input, so the clock given reaches info.yaml.
    const cellFile = join(dir, "cells", "inverter.cell.json");
    const saved = JSON.parse(readFileSync(cellFile, "utf8"));
    saved.layout.harness.connections[pdk.layout!.harnesses![saved.layout.harness.id]!.submission!.clockPin!] = Object.values(saved.layout.harness.connections)[0];
    writeFileSync(cellFile, JSON.stringify(saved));
    const server = await createMcpServer({ projectDir: dir, appLink: false, log: () => {} } as never);
    const call = async (args: Record<string, unknown>) =>
      ((await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "build_tapeout_bundle", arguments: { cell: "inverter", ...args } } } as JsonRpcMessage)) as { result: { structuredContent?: { zip: string; files: string[] }; isError?: boolean; content: { text: string }[] } }).result;
    for (const [args, why] of [
      [{ uses: { "ua[7]": "nothing" } }, /ua\[7\] is not wired in the harness, so its description would go nowhere\..*Nothing was written\./],
      [{ clockMHz: 0 }, /clockMHz is the clock's frequency in MHz, a number above 0/],
      [{ clockMHz: -5 }, /clockMHz is the clock's frequency in MHz, a number above 0/],
      [{ clockMHz: "fast" }, /clockMHz/],
    ] as const) {
      const r = await call(args);
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.match(r.content[0].text, why);
    }
    assert.equal(existsSync(join(dir, "tapeout")), false, "a refused call writes nothing");
    const ok = await call({ title: "Photo receiver", author: "A. Designer", uses: { [wired[0]]: "photodiode current in" }, clockMHz: 25 });
    assert.ok(!ok.isError, ok.content[0].text);
    const files = unpackZip(readFileSync(ok.structuredContent!.zip));
    const info = new TextDecoder().decode(files["info.yaml"]);
    assert.match(info, /title: +"Photo receiver"/);
    assert.match(info, /author: +"A\. Designer"/);
    assert.match(info, /clock_hz: +25000000\n/, "the clock given");
    assert.match(new TextDecoder().decode(files["docs/info.md"]), new RegExp(`\\| ${wired[0].replace(/[[\]]/g, "\\$&")} \\| photodiode current in \\|`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tt-precheck: reads the report and info.yaml, and says what to install when the precheck is missing", () => {
  const md = ["| Check | Result |", "|---|---|", "| Magic DRC | ✅ |", "| Pin check | ❌ Fail: 8 LEF errors |"].join("\n");
  assert.deepEqual(parseResultsMd(md), [{ name: "Magic DRC", pass: true, message: "" }, { name: "Pin check", pass: false, message: "8 LEF errors" }]);
  assert.equal(infoTopModule('project:\n  top_module:  "tt_um_x"\n'), "tt_um_x");
  assert.equal(infoTopModule("project:\n  title: x\n"), undefined);
  const home = mkdtempSync(join(tmpdir(), "lw-ttpre-home-"));
  try {
    const r = runTtPrecheck(home, "sky130", { home });
    assert.equal(r.status, "missing");
    assert.match(r.note!, /tt-precheck\.ts setup/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

for (const pdk of withHarness) {
  test(`${pdk.id}: the bundle's netlist names the harnessed core's nets as its pins, so LVS can compare it with the GDS`, () => {
    const { circuit, L, s } = placed(pdk);
    const bundle = buildTapeoutBundle({ layout: L, pdk, shuttle: "tinytapeout", circuit, project: "t", top: "tt_um_lw_inv" });
    const key = Object.keys(bundle.files).find((k) => /^spice\/[^/]+\.spice$/.test(k) && !k.includes("_pex"))!;
    const text = new TextDecoder().decode(bundle.files[key] as Uint8Array);
    const body = text.split("\n").filter((l) => /^X/i.test(l)).join("\n");
    for (const pin of Object.keys(s.connections)) assert.ok(body.includes(` ${pin} `), `${pin} wired in the body:\n${text}`);
    for (const supply of Object.keys(s.power)) assert.ok(body.includes(` ${supply} `), `${supply} in the body:\n${text}`);
    assert.doesNotMatch(text, /^\.global/m);
  });
}

test("the netlist of a cell with blocks: the supplies are block ports, the blocks' testbench is left out, devices under their LVS names", () => {
  const pdk = withHarness[0];
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!;
  const res = pdk.devices.find((d) => d.lvs?.includes("{w|p2}"))!;
  const pins = (d: typeof nmos, nets: string[]) => Object.fromEntries(d.pins.map((p, k) => [p.name, nets[k] ?? nets[nets.length - 1]]));
  const circuit = {
    format: "latchworks.circuit/0", name: "top", ground: "0", globals: ["vdd"], ports: ["a", "vdd"], analyses: [],
    instances: [{ id: "X1", block: "outer", nets: ["a"] }],
    subcircuits: [
      { name: "inner", ports: ["x"], instances: [
        { id: "M1", device: nmos.id, conn: pins(nmos, ["x", "vdd", "0", "0"]), params: { w: 1, l: 0.5 } },
        { id: "R1", device: res.id, conn: pins(res, ["x", "y", "0"]), params: { w: 1.41, l: 5 } },
        { id: "CB", passive: "c", value: 1e-12, conn: { p: "y", n: "0" } },
        { id: "IP", probe: true, conn: { p: "y", n: "x" } },
      ], offChip: ["CB"] },
      { name: "outer", ports: ["p"], instances: [{ id: "X2", block: "inner", nets: ["p"] }] },
    ],
  } as unknown as Parameters<typeof globalsAsPorts>[0];
  const g = globalsAsPorts(circuit);
  assert.deepEqual(g.subcircuits!.map((x) => x.ports), [["x", "vdd"], ["p", "vdd"]], "vdd reaches inner through outer");
  assert.deepEqual((g.instances[0] as { nets: string[] }).nets, ["a", "vdd"]);
  assert.deepEqual(g.globals, []);
  const text = circuitToSpiceSubckt(circuit, pdk, ["a", "vdd"], "top");
  assert.doesNotMatch(text, /^\.global/m);
  assert.match(text, /^\.subckt inner x vdd 0$/m, "the ground too: Netgen reads a 0 inside a subcircuit as its own net");
  assert.match(text, /^\.subckt outer p vdd 0$/m);
  assert.match(text, /^XX1 a vdd 0 outer$/m);
  assert.doesNotMatch(text, /^CCB|^VIP/m, "the block's off-chip part and probe are its testbench");
  const r = text.split("\n").find((l) => /^XR1 /.test(l))!;
  assert.match(r, /^XR1 x x /, "the probe's two nets are one");
  assert.match(r, /_1p41 /, `the resistor as the PDK's extraction names it: ${r}`);
});

test("benchSources: a test bench's sources on the cell's pins, under the pins' names, give the clock", () => {
  const pdk = loadPdk("sky130");
  const nand = nand2Cell(pdk);
  // A bench of its own: no pins (the example's output pin dropped).
  const bench = nand2BenchCell(nand);
  bench.parts = bench.parts.filter((p) => p.kind !== "pin");
  const project = { name: "t", pdk: { id: pdk.id }, corner: "tt", cells: [nand, bench] } as unknown as Project;
  const src = benchSources(nand, { pdk, project });
  assert.deepEqual(src.map((s) => s.conn.p).sort(), ["a", "b"]);
  assert.ok(src.every((s) => s.conn.n === "0" && s.id.startsWith("bench/")));
  assert.equal(clockFrequencyOf({ instances: src }, "a"), 1e8);
  assert.equal(clockFrequencyOf({ instances: src }, "b"), 5e7);
  // A cell with pins that places it is not a bench.
  assert.deepEqual(benchSources(nand, { pdk, project: { ...project, cells: [nand, nand2BenchCell(nand)] } }), []);
});

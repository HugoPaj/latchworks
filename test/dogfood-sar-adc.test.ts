// Fixes from taking a 5-bit SAR ADC on SKY130 through MCP: a StrongARM comparator, a binary MIM
// capacitor DAC, the SAR logic hardened to a macro and simulated through its XSPICE view, and the
// top-level layout and sign-off. Stubs on a tall block that shorted its pins, a pin direction
// set_params dropped, at() with an engineering suffix, the XSPICE code models the runs never
// loaded, and an LVS that passed a layout without the macro.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { generateLayoutFromCell, runLvs, unplacedRawBlocks, type LayoutCell } from "../core/layout.ts";
import { buildInit, xspiceCodeModels, type Circuit } from "../core/netlist.ts";
import { codeModelPaths, findNgspice, runNetlist } from "../core/ngspice.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { buildSignoffJob, readSignoffRun, type SignoffJob, type SignoffRun } from "../core/signoff.ts";
import { connectivity } from "../core/model/connectivity.ts";
import { partPins } from "../core/model/symbols.ts";
import { STARTER_TEMPLATES } from "../core/model/templates.ts";
import { runChecks } from "../core/model/checks.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { uid, defaultSim, type Cell, type Project } from "../core/model/types.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { friendlyError } from "../app/src/model/errors.ts";

const pdk = loadPdk("sky130");
const env = (project: Project) => ({ pdk, project });
const empty = (): Project => ({ format: "latchworks.project/0", name: "adc", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });

// A hardened macro's XSPICE view: one inverter between bridges, 17 ports like the SAR's.
const PORTS = ["clk", "rst_n", "cmp", "sample", "dac_0", "dac_1", "dac_2", "dac_3", "dac_4", "dout_0", "dout_1", "dout_2", "dout_3", "dout_4", "done", "VPWR", "VGND"];
const XSPICE = [
  `.subckt sar5 ${PORTS.join(" ")}`,
  ".model m_in adc_bridge(in_low=0.54 in_high=1.26)",
  ".model m_inv d_inverter(rise_delay=1e-10 fall_delay=1e-10)",
  ".model m_out dac_bridge(out_low=0 out_high=1.8)",
  "a_in [clk] [clk_d] m_in",
  "a_inv clk_d done_d m_inv",
  "a_out [done_d] [done] m_out",
  ".ends sar5",
].join("\n");

function withMacroCell(): Project {
  const sar: Cell = { id: uid(), name: "sar5", parts: [], wires: [], sim: defaultSim(), views: [{ id: "xspice", name: "XSPICE", kind: "spice", code: XSPICE, subckt: "sar5" }] };
  return { ...empty(), cells: [sar] };
}

const SAR_BLOCK: PatchOp = { op: "add_part", kind: "block", name: "XSAR", props: { cell: "sar5" }, connections: Object.fromEntries(PORTS.map((p) => [p, p === "VPWR" ? "vdd" : p === "VGND" ? "0" : p])) };

test("a tall block of a SPICE view: every stub leaves sideways and every pin keeps its own net", () => {
  const r = patchProject(withMacroCell(), "top", [SAR_BLOCK], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const top = r.project.cells.find((c) => c.name === "top")!;
  const conn = connectivity(top, env(r.project));
  const x = top.parts.find((p) => p.name === "XSAR")!;
  for (const p of PORTS) assert.equal(conn.byPin.get(`${x.id}.${p}`)?.name, p === "VPWR" ? "vdd" : p === "VGND" ? "0" : p, `XSAR.${p}`);
  assert.ok(!runChecks(top, env(r.project)).some((i) => i.id.startsWith("clash-")), "no net with two names");
});

test("a pin asked onto a supply by another of its names (avdd, vcc, vdd_io) lands on that supply, not refused as a stray stub", () => {
  for (const net of ["vdd", "avdd", "vcc", "vdd_io", "gnd", "vss", "out"]) {
    const r = patchProject(empty(), "c", [{ op: "add_device", name: "M1", device: "nmos", params: { w: 1, l: 0.5 }, connections: { d: net, g: "in", s: "0", b: "0" } }], pdk, { allowErrors: true });
    assert.equal(r.ok, true, `${net}: ${r.errors.join("; ")}`);
  }
});

test("set_params changes a pin's direction, and refuses one that is not a direction", () => {
  const r = patchProject(empty(), "blk", [{ op: "add_part", kind: "pin", name: "vref", props: { dir: "in" } }], pdk);
  const p2 = patchProject(r.project, "blk", [{ op: "set_params", name: "vref", params: { dir: "power" } }], pdk);
  assert.equal(p2.ok, true, p2.errors.join("; "));
  assert.equal(p2.project.cells[0].parts.find((p) => p.name === "vref")!.dir, "power");
  const bad = patchProject(p2.project, "blk", [{ op: "set_params", name: "vref", params: { dir: "supply" } }], pdk);
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(" "), /"supply" is not a pin direction\. Use in, out, inout, power, ground/);
});

test("a PMOS whose bulk is on its own source rail: the fix says to make that rail a power pin, which the check then accepts", () => {
  const ops: PatchOp[] = [
    { op: "add_part", kind: "pin", name: "vref", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "b", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "y", props: { dir: "out" } },
    { op: "add_device", name: "MP", device: "pmos", params: { w: 2, l: 0.15 }, connections: { d: "y", g: "b", s: "vref", b: "vref" } },
    { op: "add_device", name: "MN", device: "nmos", params: { w: 1, l: 0.15 }, connections: { d: "y", g: "b", s: "0", b: "0" } },
  ];
  const r = patchProject(empty(), "drv", ops, pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const warn = runChecks(r.project.cells[0], env(r.project)).find((i) => i.id.startsWith("bulk-"));
  assert.match(warn?.fix ?? "", /If VREF is a supply rail of this block, make its pin a power pin/);
  const fixed = patchProject(r.project, "drv", [{ op: "set_params", name: "vref", params: { dir: "power" } }], pdk);
  assert.ok(!runChecks(fixed.project.cells[0], env(fixed.project)).some((i) => i.id.startsWith("bulk-")));
});

test("XSPICE digital models load ngspice's digital.cm; other netlists load no code model", () => {
  assert.deepEqual(xspiceCodeModels(XSPICE), ["digital.cm"]);
  assert.deepEqual(xspiceCodeModels(".model nch nmos (level=1)\n.model d_fast d (is=1e-14)\n* .model m d_and(\n"), []);
  assert.match(buildInit(pdk, [], ["C:\\ng\\lib\\ngspice\\digital.cm"]), /^codemodel 'C:\/ng\/lib\/ngspice\/digital\.cm'$/m);
  assert.doesNotMatch(buildInit(pdk, []), /codemodel/);
  // A log that shows the code models missing is named for what it is, not a transistor size.
  const f = friendlyError("ngspice failed", "Unknown model type d_inverter - ignored\nMIF-ERROR - unable to find definition of model xsar:m_adc");
  assert.match(f.title, /XSPICE's digital code models/);
});

const ngspice = (() => {
  try {
    return findNgspice();
  } catch {
    return null;
  }
})();

test("ngspice: a block simulated through its XSPICE view runs in the app's own runner", { skip: ngspice && existsSync(pdk.dataDir) ? false : "ngspice or the SKY130 models are not installed (npm run setup)" }, () => {
  assert.equal(codeModelPaths(XSPICE).length, 1);
  const deck = [
    "* xspice view",
    XSPICE,
    "VDD vdd 0 1.8",
    "VCLK clk 0 pulse(0 1.8 1n 0.1n 0.1n 4n 10n)",
    `X1 ${PORTS.map((p) => (p === "VPWR" ? "vdd" : p === "VGND" ? "0" : p)).join(" ")} sar5`,
    "Rl done 0 1meg",
    ".tran 0.05n 12n",
    ".end",
  ].join("\n");
  const r = runNetlist(deck, pdk);
  const plot = r.plots[0];
  const t = plot.variables.findIndex((v) => v.name === "time");
  const done = plot.variables.findIndex((v) => v.name.toLowerCase() === "v(done)");
  assert.ok(done >= 0, r.log.slice(-2000));
  const at = (time: number) => plot.data[done][plot.data[t].findIndex((x) => x >= time)];
  assert.ok(at(0.5e-9) > 1.7, "an inverter: high while clk is low");
  assert.ok(at(4.5e-9) < 0.1, "and low while clk is high");
});

function inverterWithMacro(): { circuit: Circuit; layout: LayoutCell } {
  const cell = inverterCell(pdk);
  const project: Project = { ...empty(), cells: [cell] };
  const { circuit } = toCircuit(cell, env(project));
  const layout = generateLayoutFromCell(circuit, { pdk });
  // The macro's model on the inverter's output: inside the cell, never laid out.
  const raw: Circuit = { ...circuit, rawSubckts: [...(circuit.rawSubckts ?? []), XSPICE], instances: [...circuit.instances, { id: "XSAR", block: "sar5", nets: PORTS.map((p) => (p === "clk" ? "out" : p === "VGND" ? "0" : p === "VPWR" ? "vdd" : `s_${p}`)) }] };
  return { circuit: raw, layout };
}

test("LVS of a layout that leaves out a block netlisted from a SPICE view is incomplete, built-in and foundry deck alike", () => {
  const { circuit, layout } = inverterWithMacro();
  const notes = generateLayoutFromCell(circuit, { pdk }).notes ?? [];
  assert.ok(notes.some((n) => /XSAR: sar5 is netlisted from a SPICE view/.test(n)), notes.join("\n"));
  const lvs = runLvs(circuit, layout, { pdk });
  assert.equal(lvs.verdict, "incomplete");
  assert.equal(lvs.clean, false);
  assert.match(lvs.summary, /XSAR\. Place sar5's layout/);
  // Placing a cell of that name places the block.
  const placed: LayoutCell = { ...layout, refs: [{ id: "XSAR", cell: "sar5", x: 90000, y: 0, rot: 0 }], library: { sar5: { name: "sar5", shapes: [], devices: [], pins: [], ports: [] } as unknown as LayoutCell } };
  assert.deepEqual(unplacedRawBlocks(circuit, placed), []);
  assert.deepEqual(unplacedRawBlocks({ ...circuit, offChip: ["XSAR"] }, layout), []);

  // Netgen drops a cell of behavioural lines as empty and reports a match: the run fails anyway.
  const job: SignoffJob = buildSignoffJob("lvs-netgen", { pdk, layout, circuit });
  assert.deepEqual(job.unplacedBlocks?.map((b) => b.id), ["XSAR"]);
  const fixture = (name: string) => readFileSync(new URL(`./fixtures/signoff/${name}`, import.meta.url), "utf8");
  const run: SignoffRun = { steps: job.steps.map((s) => ({ tool: s.tool, code: 0, stdout: "", stderr: "" })), outputs: Object.fromEntries(job.outputs.map((o) => [o, o.endsWith(".spice") ? fixture("layout.spice") : fixture("netgen-match.txt")])) };
  const rep = readSignoffRun(job, run);
  assert.deepEqual([rep.status, rep.clean], ["ran", false]);
  assert.match(rep.summary, /XSAR is missing from the layout \(the rest matches\)/);
  assert.match(rep.findings[0].fix, /Place sar5's layout/);
  // A DRC job does not care.
  assert.equal(buildSignoffJob("drc-magic", { pdk, layout, circuit }).unplacedBlocks, undefined);
});

test("remove_part takes the wiring it leaves hanging back to the first junction, on every template", () => {
  for (const t of STARTER_TEMPLATES) {
    const r = patchProject(empty(), t.id, [{ op: "insert_template", templateId: t.id }], pdk, { allowErrors: true });
    // The template is the cell asked for, not an empty one beside a copy under another name.
    assert.deepEqual(r.project.cells.map((c) => c.name), [t.id]);
    assert.match(r.applied[0], new RegExp(`created cell ${t.id} from template`));
    const cell = r.project.cells[0];
    const open = (c: Cell, p: Project) => connectivity(c, env(p)).dangling.length;
    const before = open(cell, r.project);
    for (const part of cell.parts.filter((p) => !["label", "gnd", "vdd", "pin"].includes(p.kind))) {
      const r2 = patchProject(r.project, t.id, [{ op: "remove_part", name: part.name }], pdk, { allowErrors: true });
      assert.equal(r2.applied[0], `removed ${part.name}`);
      assert.ok(open(r2.project.cells[0], r2.project) <= before, `${t.id}: removing ${part.name} left a wire in mid-air`);
      // Nothing else changed nets: pins that shared a net still do, and pins apart stay apart
      // (net names given by number may renumber).
      const conn0 = connectivity(cell, env(r.project));
      const conn1 = connectivity(r2.project.cells[0], env(r2.project));
      const map = new Map<unknown, unknown>();
      const back = new Map<unknown, unknown>();
      for (const p of r2.project.cells[0].parts) for (const q of partPins(p, env(r2.project))) {
        const a = conn0.byPin.get(`${p.id}.${q.name}`);
        const b = conn1.byPin.get(`${p.id}.${q.name}`);
        assert.equal(map.get(a) ?? b, b, `${t.id} -${part.name}: ${p.name}.${q.name} moved net`);
        assert.equal(back.get(b) ?? a, a, `${t.id} -${part.name}: ${p.name}.${q.name} joined another net`);
        map.set(a, b);
        back.set(b, a);
      }
    }
  }
});

test("remove_part leaves an end that was already open alone", () => {
  const r = patchProject(empty(), "c", [{ op: "add_part", kind: "res", name: "R1", props: { r: "1k" }, connections: { p: "a", n: "0" } }], pdk, { allowErrors: true });
  const stub = { id: "stub", x1: 1000, y1: 1000, x2: 1100, y2: 1000 };
  const p: Project = { ...r.project, cells: [{ ...r.project.cells[0], wires: [...r.project.cells[0].wires, stub] }] };
  const r2 = patchProject(p, "c", [{ op: "remove_part", name: "R1" }], pdk, { allowErrors: true });
  assert.ok(r2.project.cells[0].wires.some((w) => w.id === "stub"));
});

test("insert_template into a cell that exists keeps the new-cell behaviour and says the name it took", () => {
  const r = patchProject(empty(), "top", [{ op: "add_part", kind: "pin", name: "a", props: { dir: "in" } }], pdk);
  const r2 = patchProject(r.project, "top", [{ op: "insert_template", templateId: "strongarm", cellName: "top" }], pdk, { allowErrors: true });
  assert.deepEqual(r2.project.cells.map((c) => c.name), ["top", "top_2"]);
});

test("set_view gives a cell a SPICE view (a view-only cell when it did not exist), checked before it is kept; a block picks its view", () => {
  // A cell that does not exist yet becomes a view-only cell: a block of it netlists the view.
  const r = patchProject(empty(), "sar5", [{ op: "set_view", kind: "spice", code: XSPICE, name: "XSPICE", id: "xspice" }], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  assert.match(r.applied[0], /added view xspice \(spice, \.subckt sar5, 17 ports\) on sar5/);
  const sar = r.project.cells[0];
  assert.deepEqual([sar.parts.length, sar.views?.map((v) => [v.id, v.subckt])], [0, [["xspice", "sar5"]]]);
  const top = patchProject(r.project, "top", [SAR_BLOCK], pdk);
  assert.equal(top.ok, true, top.errors.join("; "));
  assert.match(toCircuit(top.project.cells.find((c) => c.name === "top")!, env(top.project)).circuit.rawSubckts?.join("\n") ?? "", /d_inverter/);

  // Replacing by id keeps one view; bad code is refused with what to give.
  const again = patchProject(r.project, "sar5", [{ op: "set_view", id: "xspice", kind: "spice", code: XSPICE.replace("rise_delay=1e-10", "rise_delay=2e-10") }], pdk);
  assert.equal(again.project.cells[0].views?.length, 1);
  assert.match(again.applied[0], /replaced view xspice/);
  for (const [op, why] of [
    [{ op: "set_view", kind: "spice", code: "R1 a b 1k" }, /no complete \.subckt/],
    [{ op: "set_view", kind: "spice", code: XSPICE, subckt: "nope" }, /no \.subckt nope in the code\. It defines sar5/],
    [{ op: "set_view", kind: "verilog", code: XSPICE }, /is not a view kind/],
    [{ op: "remove_view", id: "nope" }, /has no view "nope"\. Its views: xspice/],
  ] as [PatchOp, RegExp][]) {
    const bad = patchProject(r.project, "sar5", [op], pdk);
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join(" "), why);
  }

  // A cell with both: the block chooses with props.view or set_params {view}, and is told what there is.
  const both = patchProject(empty(), "amp", [
    { op: "add_part", kind: "pin", name: "inp", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
    { op: "add_part", kind: "pin", name: "vdd", props: { dir: "power" } },
    { op: "add_device", name: "M1", device: "nmos", params: { w: 1, l: 0.15 }, connections: { d: "out", g: "inp", s: "0", b: "0" } },
    { op: "add_device", name: "M2", device: "pmos", params: { w: 2, l: 0.15 }, connections: { d: "out", g: "inp", s: "vdd", b: "vdd" } },
    { op: "set_view", kind: "behavioral", code: "module amp(input inp, output out); endmodule", id: "rtl" },
  ], pdk, { allowErrors: true });
  // The module lacks the supply pin: said, since a block netlists the view's ports in the cell's pin order.
  assert.ok(both.warnings.some((w) => /amp: view rtl lacks the cell's pins vdd/.test(w)), both.warnings.join("\n"));
  const placed = patchProject(both.project, "tb", [{ op: "add_part", kind: "block", name: "X1", props: { cell: "amp", view: "rtl" } }], pdk, { allowErrors: true });
  assert.equal(placed.ok, true, placed.errors.join("; "));
  const x1 = () => placed.project.cells.find((c) => c.name === "tb")!.parts.find((p) => p.name === "X1")!;
  assert.equal(x1().view, "rtl");
  const back = patchProject(placed.project, "tb", [{ op: "set_params", name: "X1", params: { view: "schematic" } }], pdk, { allowErrors: true });
  assert.equal(back.project.cells.find((c) => c.name === "tb")!.parts.find((p) => p.name === "X1")!.view, undefined);
  const nope = patchProject(placed.project, "tb", [{ op: "set_params", name: "X1", params: { view: "pex" } }], pdk, { allowErrors: true });
  assert.match(nope.errors.join(" "), /amp has no view "pex"\. Its views: schematic, rtl/);
  // Removing the view a block names says which blocks fall back.
  const rm = patchProject(placed.project, "amp", [{ op: "remove_view", id: "rtl" }], pdk, { allowErrors: true });
  assert.ok(rm.warnings.some((w) => /tb\/X1 named view rtl/.test(w)), rm.warnings.join("\n"));
});

test("cli view lists, adds from a file and deletes a cell's views", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runCli, writeProjectDir } = await import("../tools/cli.ts");
  const dir = mkdtempSync(join(tmpdir(), "lw-view-"));
  try {
    writeProjectDir(dir, empty());
    writeFileSync(join(dir, "sar5.cir"), XSPICE);
    const add = await runCli(["view", dir, "--cell", "sar5", "--add", "spice", "--from", join(dir, "sar5.cir"), "--id", "xspice"]);
    assert.equal(add.code, 0, add.stderr);
    assert.match(add.stdout, /added view xspice/);
    assert.match(add.stdout, /xspice +SPICE \(\.subckt\) \.subckt sar5, 17 ports \(what a block of it netlists\)/);
    const bad = await runCli(["view", dir, "--cell", "sar5", "--add", "verilog", "--from", join(dir, "sar5.cir")]);
    assert.equal(bad.code, 2);
    const del = await runCli(["view", dir, "--cell", "sar5", "--delete", "xspice", "--json"]);
    assert.equal(del.code, 0, del.stderr);
    assert.deepEqual(JSON.parse(del.stdout).views, []);
    assert.equal((await runCli(["view", dir])).code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

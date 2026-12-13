// Cells and their views: ports of schematic-less cells (layout, Verilog, SPICE), blocks of such
// cells netlisting their default view, the view configuration over any view (SPICE, several of a
// kind, the named choices kept from before), saved per testbench (files, readTestbenches) and
// applied by runs, specs and `cli verify` alike, and the symbol's pin arrangements and stale pins.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { layoutCircuit, toCircuit } from "../core/model/circuit.ts";
import { runChecks } from "../core/model/checks.ts";
import { defaultCellView, dirFromName, layoutGeometryHash, fallbackPorts, freeViewId, layoutPorts, portSourceOf, resolveBlockView, rewriteSubcktPorts, spicePorts, starterSpice, starterVerilog, verilogPorts, viewPortSync } from "../core/model/cell-views.ts";
import { arrangeSymbol, arrangementSide, blockLayout, cellPorts, describePortSync, movePinToSide, pinSideOf, pruneStalePins, stalePinOverrides, symbolPortSync } from "../core/model/symbols.ts";
import { applyViewConfig, availableChoices, availableViewOptions, blockViewRows, choiceOfView, configuredForRun, describeViewConfig, effectiveBlockView, sanitizeViewConfig, SIGNOFF_PEX_VIEW_ID, viewFor } from "../core/model/view-config.ts";
import { defaultSim, type Cell, type CellView, type LayoutCell, type Project } from "../core/model/types.ts";
import { nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import { fromFiles, toFiles } from "../app/src/model/files.ts";
import { addTestbench, listTestbenches, readTestbenches, savedCell, switchTestbench, viewCell } from "../app/src/model/testbenches.ts";
import { planRuns } from "../app/src/model/run.ts";
import { planMatrix } from "../app/src/model/specs.ts";
import { runCli, viewConfigNotes, writeProjectDir } from "../tools/cli.ts";

const pdk = loadPdk("sky130");
const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

const project = (cells: Cell[]): Project => ({ format: "latchworks.project/0", name: "views", pdk: { id: pdk.id, version: pdk.manifest.version }, corner: pdk.simulator.ngspice.defaultCorner, cells });
const bare = (name: string, extra: Partial<Cell> = {}): Cell => ({ id: `c_${name}`, name, parts: [], wires: [], sim: defaultSim(), ...extra });
const pin = (name: string, x = 0, y = 0) => ({ name, net: name, layer: "MET1" as const, x1: x, y1: y, x2: x + 100, y2: y + 100 });
const layoutWith = (pins: ReturnType<typeof pin>[]): LayoutCell => ({ name: "l", pdk: pdk.id, lambda: 5, shapes: [], labels: [], pins, devices: [], terminals: [], ports: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 }, rules: {} as LayoutCell["rules"], notes: [] }) as LayoutCell;

const BUF_V = `module buf1(
  input a,
  output y,
  inout pad,
  input vdd
);
  assign y = a;
endmodule`;
const AMP_SPICE = `* a macromodel
.subckt amp inp inn out vdd vss gain=100 params: rin=1meg
E1 out 0 inp inn 100
.ends amp
`;

// ---------- ports of schematic-less cells ----------

test("cellPorts: schematic pins win; else layout pins, a Verilog module, then a .subckt", () => {
  const withPins = nand2Cell(pdk);
  assert.deepEqual(cellPorts(withPins).map((p) => p.name), ["a", "b", "y"]);
  assert.equal(portSourceOf(withPins), "schematic");

  const layoutOnly = bare("pads", { layout: layoutWith([pin("out"), pin("vdd"), pin("in"), pin("in"), pin("d10"), pin("d2"), pin("vss")]) });
  assert.equal(portSourceOf(layoutOnly), "layout");
  assert.deepEqual(layoutPorts(layoutOnly).map((p) => p.name), ["d2", "d10", "in", "out", "vdd", "vss"], "unique, sorted naturally");
  assert.deepEqual(cellPorts(layoutOnly).map((p) => `${p.name}:${p.dir}`), ["d2:inout", "d10:inout", "in:inout", "out:inout", "vdd:power", "vss:ground"]);

  const rtl = bare("buf1", { views: [{ id: "behavioral", name: "Behavioural", kind: "behavioral", code: BUF_V }] });
  assert.equal(portSourceOf(rtl), "verilog");
  assert.deepEqual(cellPorts(rtl).map((p) => `${p.name}:${p.dir}`), ["a:in", "y:out", "pad:inout", "vdd:power"]);

  const spice = bare("amp", { views: [{ id: "spice", name: "SPICE", kind: "spice", code: AMP_SPICE }] });
  assert.equal(portSourceOf(spice), "spice");
  assert.deepEqual(cellPorts(spice).map((p) => p.name), ["inp", "inn", "out", "vdd", "vss"], "parameters left out");
  assert.deepEqual(spicePorts(".subckt half a b c=2\n").map((p) => p.name), ["a", "b"], "a header without .ends yet");

  // The layout wins over the views; a schematic pin wins over everything.
  assert.equal(portSourceOf({ ...rtl, layout: layoutWith([pin("q")]) }), "layout");
  assert.equal(portSourceOf(bare("x")), "none");
  assert.deepEqual(fallbackPorts(bare("x")), []);
  assert.deepEqual(fallbackPorts(bare("bad", { views: [{ id: "v", name: "v", kind: "behavioral", code: "module (" }] })), [], "an unreadable module gives no ports");
  assert.equal(dirFromName("VGND"), "ground");
  assert.equal(dirFromName("avdd"), "power");
  assert.equal(dirFromName("clk"), "inout");
  assert.deepEqual(verilogPorts("module m(inout [3:0] bus, input a); endmodule").map((p) => p.dir), ["inout", "in"]);
});

test("a behavioural-only or SPICE-only cell placed as a block netlists its view, not an empty subcircuit", () => {
  const rtl = bare("buf1", { views: [{ id: "behavioral", name: "Behavioural", kind: "behavioral", code: BUF_V }] });
  const spice = bare("amp", { views: [{ id: "spice", name: "SPICE", kind: "spice", code: AMP_SPICE }] });
  assert.equal(defaultCellView(rtl)?.id, "behavioral");
  assert.equal(resolveBlockView(rtl, undefined)?.id, "behavioral");
  assert.equal(resolveBlockView(rtl, "schematic")?.id, "behavioral", "no schematic to fall back on");
  assert.equal(defaultCellView(nand2Cell(pdk)), undefined, "a schematic cell defaults to its schematic");
  const top = bare("top", {
    parts: [
      { id: "b1", kind: "block", cell: rtl.id, name: "X1", x: 0, y: 0, rot: 0, flip: false },
      { id: "b2", kind: "block", cell: spice.id, name: "X2", x: 300, y: 0, rot: 0, flip: false },
    ],
  });
  const { circuit } = toCircuit(top, { pdk, project: project([rtl, spice, top]) });
  const raw = (circuit.rawSubckts ?? []).join("\n");
  assert.match(raw, /\.subckt cell_buf1_behavioral a y pad vdd/, "the Verilog model is compiled");
  assert.match(raw, /\.subckt amp inp inn out vdd vss/, "the .subckt is carried as written");
  const blocks = circuit.instances.filter((i) => "block" in i) as { id: string; block: string }[];
  assert.deepEqual(blocks.map((b) => b.block).sort(), ["amp", "cell_buf1_behavioral"]);
  assert.ok(!(circuit.subcircuits ?? []).some((s) => s.name === "cell_buf1" || s.name === "cell_amp"), "no empty schematic subcircuit");
});

test("an extracted view's ports are matched by name: its supplies go to their rails (with a source), its own probed nets stay inside, a view of other ports is refused", () => {
  const nand = nand2Cell(pdk);
  const benchWith = (code: string) => {
    const cell = { ...nand, views: [{ id: "extracted", name: "Extracted (PEX)", kind: "extracted" as const, code }] };
    const bench = nand2BenchCell(cell);
    const block = bench.parts.find((p) => p.kind === "block")!;
    block.view = "extracted";
    return { bench, block, proj: project([cell, bench]) };
  };
  // Ports in another order than the cell's, plus its supply and a net its own test bench probed.
  const a = benchWith(".subckt nand2_pex y vdd a mid b\nR1 a mid 1k\nR2 mid y 1k\nR3 b y 1k\nC1 vdd 0 1f\n.ends nand2_pex\n");
  const ca = toCircuit(a.bench, { pdk, project: a.proj }).circuit;
  const inst = ca.instances.find((i) => "block" in i) as { id: string; nets: string[] };
  const id = a.block.name.toLowerCase();
  assert.deepEqual(inst.nets, ["y", "vdd", "a", `${id}_mid`, "b"], "each port on its own net, the probed net on a node of the instance alone");
  assert.ok(ca.globals?.includes("vdd") && ca.instances.some((i) => "source" in i && i.id.startsWith("supply_")), "the supply port gets its rail's source");

  // The supply as the global net inside, not a port (as an extraction of VDD symbols writes it).
  const b = benchWith(".subckt nand2_pex a b y\nM1 y a vdd vdd pmos\nR1 b y 1k\n.ends nand2_pex\n");
  const cb = toCircuit(b.bench, { pdk, project: b.proj }).circuit;
  assert.deepEqual((cb.instances.find((i) => "block" in i) as { nets: string[] }).nets, ["a", "b", "y"]);
  assert.ok(cb.globals?.includes("vdd") && cb.instances.some((i) => "source" in i && i.id.startsWith("supply_")), "a supply used inside gets its source too");

  // Ports that name none of the cell's pins, and not as many: refused, saying what to do.
  const c = benchWith(".subckt other p q\nR1 p q 1k\n.ends other\n");
  assert.throws(() => toCircuit(c.bench, { pdk, project: c.proj }), /has 2 ports \(p q\) and no port named a, b, y\. Name its ports after the cell's pins/);
  // As many ports, some named after pins and one not: refused, never wired by position.
  const d = benchWith(".subckt nand2_pex y a n1\nR1 a y 1k\n.ends nand2_pex\n");
  assert.throws(() => toCircuit(d.bench, { pdk, project: d.proj }), /no port named b\./);
  // As many ports, none named after a pin: wired in pin order.
  const e = benchWith(".subckt nand2_pex p q r\nR1 p r 1k\n.ends nand2_pex\n");
  assert.deepEqual((toCircuit(e.bench, { pdk, project: e.proj }).circuit.instances.find((i) => "block" in i) as { nets: string[] }).nets, ["a", "b", "y"]);
  // Magic's substrate port goes to ground, not to a floating node.
  const f = benchWith(".subckt nand2_pex A B Y VSUBS\nR1 a y 1k\n.ends nand2_pex\n");
  assert.deepEqual((toCircuit(f.bench, { pdk, project: f.proj }).circuit.instances.find((i) => "block" in i) as { nets: string[] }).nets, ["a", "b", "y", "0"]);
  // A standard cell's supply names go to the default supply's rail and to ground.
  const g = benchWith(".subckt nand2_pex a b y VPWR VGND\nR1 a y 1k\n.ends nand2_pex\n");
  const cg = toCircuit(g.bench, { pdk, project: g.proj }).circuit;
  const rail = pdk.supplies[pdk.defaultSupply] ? (cg.globals ?? [])[0] : undefined;
  assert.ok(rail, "the supply is a global with its source");
  assert.deepEqual((cg.instances.find((i) => "block" in i) as { nets: string[] }).nets, ["a", "b", "y", rail, "0"]);
  // Two ports that are one net name in the netlist are refused, not shorted.
  const h = benchWith(".subckt nand2_pex a b y y_\nR1 a y 1k\n.ends nand2_pex\n");
  assert.throws(() => toCircuit(h.bench, { pdk, project: h.proj }), /ports y and y_ are one net name.*Rename one/);
});

test("a block on an extracted view of an older layout is flagged; the same layout, or a view of unknown origin, is not", () => {
  const lay = (x: number): LayoutCell => ({ ...layoutWith([pin("a")]), shapes: [{ id: "s1", layer: "MET1", x1: x, y1: 0, x2: x + 100, y2: 100 }] }) as LayoutCell;
  const drawn = lay(0);
  const view: CellView = { id: "extracted", name: "Extracted (PEX)", kind: "extracted", code: ".subckt nand2_pex a b y\nR1 a y 1k\n.ends nand2_pex\n", layoutHash: layoutGeometryHash(drawn) };
  const stale = (layout: LayoutCell, v: CellView = view) => {
    const nand = { ...nand2Cell(pdk), layout, views: [v] };
    const bench = nand2BenchCell(nand);
    bench.parts.find((p) => p.kind === "block")!.view = "extracted";
    return runChecks(bench, { pdk, project: project([nand, bench]) }).filter((i) => i.id.startsWith("stale-view-"));
  };
  assert.equal(stale(lay(0)).length, 0, "an equal layout (another object) is the same layout");
  assert.equal(stale({ ...lay(0), pins: [pin("a"), pin("vdd")] }).length, 0, "pins added on load do not make it stale");
  const moved = stale(lay(500));
  assert.equal(moved.length, 1);
  assert.match(moved[0].title, /simulates an extraction of an older nand2 layout/);
  assert.match(moved[0].fix, /Extract nand2's layout again \(Extract PEX\), or set .* to its schematic view/);
  assert.equal(stale(lay(500), { ...view, layoutHash: undefined }).length, 0, "a view imported from elsewhere is not judged");
  // Chosen by the bench's view configuration rather than on the part: flagged the same way.
  {
    const nand = { ...nand2Cell(pdk), layout: lay(500), views: [view] };
    const bench = { ...nand2BenchCell(nand), viewConfig: { [`cell:${nand.id}`]: "extracted" } };
    const found = runChecks(bench, { pdk, project: project([nand, bench]) }).filter((i) => i.id.startsWith("stale-view-"));
    assert.equal(found.length, 1, "the view configuration's choice is checked");
  }
});

test("layoutCircuit: the layout's circuit has every block on its schematic, whatever view the run simulates", () => {
  const { nand, bench, proj } = viewsBench();
  const part = bench.parts.find((p) => p.kind === "block")!;
  const onView = { ...bench, parts: bench.parts.map((p) => (p === part ? { ...p, view: "extracted" } : p)) };
  const env = { pdk, project: { ...proj, cells: [nand, onView] } };
  const devices = (c: ReturnType<typeof toCircuit>["circuit"]) => (c.subcircuits ?? []).flatMap((s) => s.instances.filter((i) => "device" in i)).length;
  // The run netlists the extracted view (a raw subcircuit, no devices of its own) ...
  const run = toCircuit(onView, env).circuit;
  assert.equal(devices(run), 0);
  assert.ok((run.rawSubckts ?? []).some((t) => /nand2_pex/.test(t)));
  // ... the layout is drawn from, and compared with, the schematic's four transistors.
  assert.equal(devices(layoutCircuit(onView, env).circuit), 4);
  assert.deepEqual(layoutCircuit(bench, { pdk, project: proj }).circuit, toCircuit(bench, { pdk, project: proj }).circuit, "no view set: the same circuit");
});

// ---------- the view configuration ----------

function viewsBench() {
  const views: CellView[] = [
    { id: "extracted", name: "Extracted (PEX)", kind: "extracted", code: ".subckt nand2_pex a b y\nR1 a y 1k\n.ends nand2_pex\n", subckt: "nand2_pex" },
    { id: "rtl", name: "rtl", kind: "behavioral", code: "module nand2(input a, input b, output y); assign y = ~(a & b); endmodule" },
    { id: "rtl_slow", name: "rtl_slow", kind: "behavioral", code: "module nand2(input a, input b, output y); assign y = ~(a & b); endmodule" },
    { id: "macro", name: "macro", kind: "spice", code: ".subckt nand2_macro a b y\nR1 a y 2k\n.ends nand2_macro\n" },
  ];
  const nand = { ...nand2Cell(pdk), views };
  const bench = nand2BenchCell(nand);
  const inst = bench.parts.find((p) => p.kind === "block")!.name;
  return { nand, bench, inst, proj: project([nand, bench]) };
}

test("view configuration: every view selectable (SPICE, several behavioural), named choices kept", () => {
  const { nand, bench, inst, proj } = viewsBench();
  assert.deepEqual(availableChoices(nand), ["schematic", "extracted-builtin", "rtl", "rtl_slow", "macro"]);
  assert.deepEqual(availableViewOptions(nand).map((o) => o.label), ["Schematic", "Extracted (built-in PEX)", "rtl (RTL)", "rtl_slow (RTL)", "macro (SPICE)"]);
  // Named choices from before views had ids.
  assert.equal((viewFor(nand, "behavioral") as CellView).id, "rtl");
  assert.equal((viewFor(nand, "extracted-builtin") as CellView).id, "extracted");
  assert.equal(viewFor(nand, "extracted-signoff"), null);
  assert.equal(viewFor(nand, "schematic"), "schematic");
  assert.equal((viewFor(nand, "rtl_slow") as CellView).id, "rtl_slow");
  assert.equal(viewFor(nand, "nope"), null);
  assert.equal(choiceOfView(nand, "extracted"), "extracted-builtin");
  assert.equal(choiceOfView(nand, "macro"), "macro");

  // A SPICE view per instance, a second behavioural one per cell.
  const bySpice = applyViewConfig(bench, proj, { [`inst:${inst}`]: "macro" });
  const { circuit } = toCircuit(bySpice.cell, { pdk, project: bySpice.project });
  assert.ok((circuit.rawSubckts ?? []).some((s) => s.includes(".subckt nand2_macro")), "the SPICE view is netlisted");
  const byCell = applyViewConfig(bench, proj, { [`cell:${nand.id}`]: "rtl_slow" });
  assert.equal(byCell.cell.parts.find((p) => p.name === inst)!.view, "rtl_slow");
  const rows = blockViewRows(byCell.cell, byCell.project);
  assert.equal(rows[0].choice, "rtl_slow");
  assert.equal(rows[0].label, "rtl_slow (RTL)");
  assert.match(describeViewConfig(rows), /^1 rtl_slow \(rtl\)$/);
  assert.equal(blockViewRows(bench, proj, { [`inst:${inst}`]: "macro" })[0].from, "instance");
  // Legacy: "behavioral" still picks the first behavioural view.
  assert.equal(applyViewConfig(bench, proj, { [`inst:${inst}`]: "behavioral" }).cell.parts.find((p) => p.name === inst)!.view, "rtl");
  // The foundry extraction is still a named choice; missing when the cell lacks it.
  assert.deepEqual(applyViewConfig(bench, proj, { [`inst:${inst}`]: "extracted-signoff" }).missing.map((m) => m.choice), ["extracted-signoff"]);
  const withSignoff = { ...nand, views: [...nand.views!, { id: SIGNOFF_PEX_VIEW_ID, name: "Extracted (sign-off)", kind: "extracted" as const, code: ".subckt s a b y\n.ends\n" }] };
  assert.equal(availableViewOptions(withSignoff).find((o) => o.choice === "extracted-signoff")?.label, "Extracted (foundry PEX)");

  // The canvas badge: the configured view, else the part's own, else the schematic.
  const part = bench.parts.find((p) => p.name === inst)!;
  assert.equal(effectiveBlockView(part, nand, { [`inst:${inst}`]: "macro" })?.id, "macro");
  assert.equal(effectiveBlockView(part, nand, { [`cell:${nand.id}`]: "rtl" })?.id, "rtl");
  assert.equal(effectiveBlockView({ ...part, view: "rtl" }, nand, { [`inst:${inst}`]: "schematic" }), null, "the configuration wins over the part's own view");
  assert.equal(effectiveBlockView(part, nand), null);

  // A schematic-less cell offers no schematic, and its default view is the drawn choice.
  const rtlOnly = bare("rtlonly", { views: [nand.views![1], nand.views![3]] });
  assert.deepEqual(availableChoices(rtlOnly), ["rtl", "macro"]);
  assert.equal(choiceOfView(rtlOnly, undefined), "rtl");
  assert.equal(viewFor(rtlOnly, "schematic"), null);
});

test("sanitizeViewConfig keeps inst:/cell: string entries only", () => {
  assert.deepEqual(sanitizeViewConfig({ "inst:X1": "rtl", "cell:c1": " macro ", bad: "x", "inst:": "y", "inst:X2": 3, "cell:c2": "" }), { "inst:X1": "rtl", "cell:c1": "macro" });
  assert.equal(sanitizeViewConfig({}), undefined);
  assert.equal(sanitizeViewConfig([1]), undefined);
  assert.equal(sanitizeViewConfig("x"), undefined);
});

// ---------- saved per testbench ----------

test("Testbench.viewConfig: projected on the active cell, saved per testbench, left out when empty", () => {
  const { bench, inst } = viewsBench();
  // One default testbench: saved at the top level, as specs are.
  const one: Cell = { ...bench, viewConfig: { [`inst:${inst}`]: "rtl" } };
  assert.deepEqual(savedCell(one).viewConfig, { [`inst:${inst}`]: "rtl" });
  assert.equal(savedCell(one).testbenches, undefined);
  assert.deepEqual(listTestbenches(one)[0].viewConfig, { [`inst:${inst}`]: "rtl" });
  // An empty configuration is dropped.
  assert.equal("viewConfig" in savedCell({ ...bench, viewConfig: {} }), false);
  // A second testbench copies the configuration; each keeps its own.
  const two = addTestbench(one, "post");
  assert.deepEqual(two.viewConfig, { [`inst:${inst}`]: "rtl" });
  const changed = { ...two, viewConfig: { [`inst:${inst}`]: "macro" } };
  const saved = savedCell(changed);
  assert.equal(saved.viewConfig, undefined, "several testbenches: no top-level configuration");
  assert.deepEqual(saved.testbenches!.map((t) => t.viewConfig), [{ [`inst:${inst}`]: "rtl" }, { [`inst:${inst}`]: "macro" }]);
  const back = viewCell(saved, "post");
  assert.deepEqual(back.viewConfig, { [`inst:${inst}`]: "macro" });
  assert.deepEqual(switchTestbench(back, "default").viewConfig, { [`inst:${inst}`]: "rtl" });
  // A testbench without one: the projected cell has none.
  const none = switchTestbench(addTestbench({ ...bench }, "plain"), "plain");
  assert.equal(none.viewConfig, undefined);
  // Reading a file sanitises the entries.
  const read = readTestbenches({ sim: defaultSim(), viewConfig: { [`inst:${inst}`]: "rtl", junk: 1 } }, defaultSim);
  assert.deepEqual(read.viewConfig, { [`inst:${inst}`]: "rtl" });
  const readMany = readTestbenches({ testbenches: [{ name: "a", sim: {}, viewConfig: { "cell:c": "macro" } }, { name: "b", sim: {} }] }, defaultSim);
  assert.deepEqual(readMany.viewConfig, { "cell:c": "macro" });
  assert.equal(readMany.testbenches![1].viewConfig, undefined);
});

test("files: viewConfig round-trips, and a cell without one saves exactly as before", () => {
  const { nand, bench, inst } = viewsBench();
  const plain = project([nand, bench]);
  const plainFiles = toFiles(plain);
  for (const text of Object.values(plainFiles)) assert.doesNotMatch(text, /viewConfig/, "no key when nothing is configured");
  const configured = project([nand, { ...bench, viewConfig: { [`inst:${inst}`]: "macro" } }]);
  const files = toFiles(configured);
  const benchFile = Object.entries(files).find(([k]) => k.includes(bench.name))![1];
  assert.match(benchFile, /"viewConfig": \{"inst:[^"]+":"macro"\}/);
  // Only that line differs from the unconfigured file.
  const plainBench = Object.entries(plainFiles).find(([k]) => k.includes(bench.name))![1];
  assert.deepEqual(benchFile.split("\n").filter((l) => !plainBench.split("\n").includes(l)).length, 1);
  const loaded = fromFiles(files);
  assert.deepEqual(loaded.cells.find((c) => c.id === bench.id)!.viewConfig, { [`inst:${inst}`]: "macro" });
  // Several testbenches.
  const many = project([nand, { ...addTestbench({ ...bench, viewConfig: { [`inst:${inst}`]: "rtl" } }, "post"), viewConfig: { [`inst:${inst}`]: "macro" } }]);
  const reloaded = fromFiles(toFiles(many)).cells.find((c) => c.id === bench.id)!;
  assert.deepEqual(listTestbenches(reloaded).map((t) => t.viewConfig), [{ [`inst:${inst}`]: "rtl" }, { [`inst:${inst}`]: "macro" }]);
  assert.deepEqual(toFiles(fromFiles(toFiles(many))), toFiles(many), "load and save is diff-clean");
});

// ---------- runs, specs and the CLI apply it ----------

function configuredBench() {
  const { nand, bench, inst } = viewsBench();
  const tbCell: Cell = { ...bench, sim: { ...defaultSim(), op: false, tran: true, stop: 2e-9, step: 1e-11 }, specs: { matrix: { corners: [pdk.simulator.ngspice.defaultCorner] }, measurements: [{ id: "m1", name: "ymax", analysis: "tran", kind: "max", signal: "y" }] }, viewConfig: { [`inst:${inst}`]: "rtl" } };
  const proj = project([nand, tbCell]);
  return { inst, tbCell, proj, env: { pdk, project: proj } };
}

test("planRuns and planMatrix netlist the testbench's configured views", () => {
  const { inst, tbCell, proj, env } = configuredBench();
  const plan = planRuns(tbCell, env, { corner: proj.corner });
  assert.match(plan.runs[0].netlist, /\.subckt cell_nand2_rtl a b y/, "the app's run uses the behavioural view");
  const drawn = planRuns({ ...tbCell, viewConfig: undefined }, env, { corner: proj.corner });
  assert.doesNotMatch(drawn.runs[0].netlist, /cell_nand2_rtl/, "without a configuration the schematic as drawn");
  const matrix = planMatrix(tbCell, env);
  assert.ok(matrix.every((r) => r.netlist.includes(".subckt cell_nand2_rtl")), "the specs use it too");
  assert.equal(configuredForRun(tbCell, env).cell.parts.find((p) => p.name === inst)!.view, "rtl");
  assert.deepEqual(viewConfigNotes(tbCell, env), [`block views from the testbench's view configuration: ${inst} (nand2): rtl (RTL)`]);
  assert.match(viewConfigNotes({ ...tbCell, viewConfig: { [`inst:${inst}`]: "gone" } }, env)[1], /has no "gone" view in nand2/);
});

test("cli verify simulates the testbench's configured views, the same netlists as the app's spec run", { skip: process.platform === "win32" ? "the stand-in ngspice is a shell script" : false }, async () => {
  const { inst, tbCell, proj, env } = configuredBench();
  const matrix = planMatrix(tbCell, env);
  // cli verify: a stand-in ngspice keeps each netlist it is given (and fails the run).
  const dir = mkdtempSync(join(tmpdir(), "latchworks-views-"));
  temps.push(dir);
  writeProjectDir(join(dir, "p"), proj);
  const capture = join(dir, "netlists.txt");
  const fake = join(dir, "ngspice");
  writeFileSync(fake, `#!/bin/sh\ncat circuit.cir >> "${capture}"\nexit 1\n`);
  chmodSync(fake, 0o755);
  // The CLI checks the PDK's model folder before it runs ngspice; give it an empty one, so the
  // test needs no `npm run setup` (CI's unit job has none).
  const cache = join(dir, "cache");
  mkdirSync(join(cache, "pdks", pdk.id, pdk.version, "models"), { recursive: true });
  const was = process.env.LATCHWORKS_NGSPICE;
  const wasCache = process.env.LATCHWORKS_CACHE;
  process.env.LATCHWORKS_NGSPICE = fake;
  process.env.LATCHWORKS_CACHE = cache;
  try {
    const res = await runCli(["verify", join(dir, "p"), "--cell", tbCell.name, "--json"]);
    assert.ok(existsSync(capture), `ngspice was run: ${res.stdout}${res.stderr}`);
    const netlists = readFileSync(capture, "utf8");
    assert.match(netlists, /\.subckt cell_nand2_rtl a b y/, "cli verify simulates the configured view");
    // The same netlists as the app's spec run (the CLI writes the installed models' folder for "{models}").
    assert.equal(netlists.replace(/"[^"]*\/models\//g, '"{models}/'), matrix.map((r) => r.netlist).join(""), "the same netlists as the app's spec run");
    const json = JSON.parse(res.stdout);
    assert.deepEqual(json.cells[0].viewConfig, { [`inst:${inst}`]: "rtl" });
  } finally {
    if (was === undefined) delete process.env.LATCHWORKS_NGSPICE;
    else process.env.LATCHWORKS_NGSPICE = was;
    if (wasCache === undefined) delete process.env.LATCHWORKS_CACHE;
    else process.env.LATCHWORKS_CACHE = wasCache;
  }
});

// ---------- starters ----------

test("starter views carry the cell's ports; ports compare by name", () => {
  const ports = [{ name: "a", dir: "in" as const }, { name: "y", dir: "out" as const }, { name: "io", dir: "inout" as const }];
  const v = starterVerilog("my-cell", ports);
  assert.deepEqual(verilogPorts(v), [{ name: "a", dir: "in" }, { name: "y", dir: "out" }, { name: "io", dir: "inout" }]);
  assert.match(v, /^module my_cell\(/);
  const s = starterSpice("amp", [{ name: "d[0]", dir: "in" }, { name: "out", dir: "out" }]);
  assert.deepEqual(spicePorts(s).map((p) => p.name), ["d_0", "out"]);
  assert.deepEqual(viewPortSync({ id: "s", name: "s", kind: "spice", code: s }, ["d[0]", "out", "vdd"]), { ports: ["d_0", "out"], missing: ["vdd"], extra: [] });
  assert.equal(rewriteSubcktPorts(AMP_SPICE, "amp", ["a", "b"]).split("\n")[1], ".subckt amp a b gain=100 params: rin=1meg");
  assert.match(rewriteSubcktPorts("R1 a b 1k", "x", ["a", "b"]), /^\.subckt x a b\nR1 a b 1k\n\.ends x/);
  assert.equal(freeViewId({ views: [{ id: "spice", name: "", kind: "spice", code: "" }] }, "spice"), "spice2");
  assert.equal(freeViewId({}, "schematic"), "schematic2");
});

// ---------- symbols ----------

test("symbol pin arrangements, moving a pin to a side, and stale pin overrides", () => {
  const ports = [
    { name: "a", dir: "in" as const },
    { name: "b", dir: "in" as const },
    { name: "y", dir: "out" as const },
    { name: "vdd", dir: "power" as const },
    { name: "vss", dir: "ground" as const },
  ];
  const sides = (sym: ReturnType<typeof arrangeSymbol>) => Object.fromEntries(sym.pins.map((p) => [p.name, pinSideOf(p, sym.halfW, sym.halfH)]));
  assert.deepEqual(sides(arrangeSymbol(ports, "standard")), { a: "left", b: "left", y: "right", vdd: "top", vss: "bottom" });
  assert.deepEqual(sides(arrangeSymbol(ports, "left-right")), { a: "left", b: "left", vdd: "left", vss: "left", y: "right" });
  assert.deepEqual(sides(arrangeSymbol(ports, "top-bottom")), { a: "top", b: "top", vdd: "top", y: "bottom", vss: "bottom" });
  assert.equal(arrangementSide("standard", "inout"), "right");
  // Every pin on the 10 px grid, outside the body, none on top of another.
  for (const a of ["standard", "left-right", "top-bottom"] as const) {
    const sym = arrangeSymbol(ports, a);
    const at = new Set(sym.pins.map((p) => `${p.x},${p.y}`));
    assert.equal(at.size, ports.length, `${a}: distinct places`);
    for (const p of sym.pins) {
      assert.equal(Math.abs(p.x % 10), 0);
      assert.equal(Math.abs(p.y % 10), 0);
      assert.ok(Math.abs(p.x) > sym.halfW || Math.abs(p.y) > sym.halfH, `${a}: ${p.name} outside the body`);
    }
  }
  const moved = movePinToSide(arrangeSymbol(ports, "standard"), ports, "y", "bottom");
  assert.deepEqual(sides(moved), { a: "left", b: "left", vdd: "top", y: "bottom", vss: "bottom" });

  // Stale overrides: pins whose port is gone.
  const cell: Cell = { ...nand2Cell(pdk), symbol: { ...arrangeSymbol(cellPorts(nand2Cell(pdk)), "standard"), pins: [...arrangeSymbol(cellPorts(nand2Cell(pdk)), "standard").pins, { name: "old", x: 0, y: -60 }] } };
  const ps = cellPorts(cell);
  assert.deepEqual(stalePinOverrides(cell.symbol, ps), ["old"]);
  const pruned = pruneStalePins(cell.symbol!, ps);
  assert.deepEqual(pruned.pins.map((p) => p.name), ["a", "b", "y"]);
  assert.equal(pruneStalePins(pruned, ps), pruned, "nothing to prune: the same object");
  const sync = symbolPortSync(cell);
  assert.deepEqual({ ports: sync.ports, source: sync.source, placed: sync.placed, auto: sync.auto, stale: sync.stale }, { ports: 3, source: "schematic", placed: 3, auto: 0, stale: ["old"] });
  assert.equal(describePortSync(sync), "3 ports from the schematic pins; 1 pin no longer in the cell (old).");
  assert.match(describePortSync(symbolPortSync(bare("e"))), /^No ports yet/);
  // The block's pins follow the ports: a stale override draws nothing.
  assert.deepEqual(blockLayout(cell).pins.map((p) => p.name), ["a", "b", "y"]);
  // A Verilog-only cell's symbol shows its module's ports.
  const rtl = bare("buf1", { views: [{ id: "behavioral", name: "Behavioural", kind: "behavioral", code: BUF_V }] });
  assert.deepEqual(blockLayout(rtl).pins.map((p) => p.name), ["a", "y", "pad", "vdd"]);
  assert.equal(describePortSync(symbolPortSync(rtl)), "4 ports from the Verilog module, 4 placed automatically.");
});

// A hardened digital macro placed in an analog layout (core/layout-macro.ts), on every PDK package
// with a stand-in macro: its library cell (outline, keep-out opened at the edge pins, pins), the
// access stubs and straps out of its keep-out, the generator placing it for a block netlisted from
// its model and the composer routing to it (built-in DRC and LVS clean, nothing left open), a
// swapped connection caught, and the LVS decks' schematic taking the macro's CDL instead of its
// model. The real decks run on a hardened macro in test/digital-sky130-engine.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { layoutPorts } from "../tools/mcp-tools-layout.ts";
import type { Cell } from "../core/model/types.ts";
import { cellSpicePorts } from "../core/model/circuit.ts";
import { withoutEmptyCellInstances } from "../core/signoff-job.ts";
import { computeRatsnest, deriveRules, flattenLayout, generateLayoutFromCell, refBounds, runDrc, runLvs, type LayoutCell } from "../core/layout.ts";
import { backAnnotate, backAnnotatePorts, extractParasiticSubckt } from "../core/pex.ts";
import { composeBlockRows, faceMacros } from "../core/layout-compose.ts";
import { arrayRef, editRef, flipRef, moveRef, placeMacro, placeSubcell, removeRef, rotateRef } from "../core/layout-hierarchy.ts";
import { macroSignoffChecks, macroSignoffJobInput, macroSignoffRecordProblem } from "../core/macro-signoff.ts";
import { translateItems } from "../core/layout-edit.ts";
import { placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { harnessSubmissionProblems } from "../core/harness-submission.ts";
import { hookUpMacros, macroBlockNets, macroCdlFile, macroGdsFile, macroLayoutCell, macroPortName, placedMacroFileProblem, placedMacroPrechecks, placedMacros, rawSubcktPorts } from "../core/layout-macro.ts";
import { macroSignoffStatus, type MacroPlacementAbstract, type MacroSignoffRecord } from "../core/digital-macro.ts";
import { runTapeoutPrecheck } from "../core/digital-flow.ts";
import { provideFoundryGds } from "../core/foundry-cells.ts";
import { writeGds } from "../core/gds.ts";
import { buildMagicPexJob, buildSignoffJob, macroLvsSchematic, signoffChecks } from "../core/signoff.ts";
import type { Circuit } from "../core/netlist.ts";
import { listPdkIds, loadPdk, readTechFile } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { mos } from "./layout-fixtures.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));
const um = (v: number) => Math.round(v * 1000);

/** A 30 x 30 µm stand-in macro: inputs a, en on the west edge, outputs y[0], y[1] on the east, supply straps one metal below the obstructions' top. */
function abstractFor(pdk: Pdk): MacroPlacementAbstract {
  const name = (l: string) => pdk.layout?.layers?.[l as "MET2"]?.name ?? l;
  const pinL = name("MET2"), strap = name("MET4");
  const w = Math.ceil((deriveRules(pdk).minWidth.MET2 ?? 140) / 10) * 10;
  const pin = (n: string, x1: number, y: number) => ({ name: n, direction: "INPUT" as const, use: "SIGNAL" as const, layer: pinL, box: { x1, y1: um(y), x2: x1 + 600, y2: um(y) + w } });
  return {
    cellName: "mac",
    structure: "mac",
    contentHash: "ab".repeat(32),
    bbox: { x1: 0, y1: 0, x2: um(30), y2: um(30) },
    halo: { x1: -1300, y1: -1300, x2: um(30) + 1300, y2: um(30) + 1300 },
    powerNet: "VPWR",
    groundNet: "VGND",
    pins: [
      pin("a", 0, 8),
      pin("en", 0, 20),
      { ...pin("y[0]", um(30) - 600, 10), direction: "OUTPUT" },
      { ...pin("y[1]", um(30) - 600, 18), direction: "OUTPUT" },
      { name: "VPWR", direction: "INOUT", use: "POWER", layer: strap, box: { x1: um(8), y1: um(4), x2: um(9.6), y2: um(26) } },
      { name: "VGND", direction: "INOUT", use: "GROUND", layer: strap, box: { x1: um(20), y1: um(4), x2: um(21.6), y2: um(26) } },
    ],
    obs: ["MET1", "MET2", "MET3", "MET4"].map((l) => ({ layer: name(l), box: { x1: 0, y1: 0, x2: um(30), y2: um(30) } })),
    hierarchicalLvs: true,
  };
}

const MODEL = ".subckt mac a en y_0 y_1 VPWR VGND\n* stand-in model\n.ends mac\n";

/** An inverter block driving the macro's input a, the macro's y[0] on a port; the macro's supplies on vdd and ground. */
function parent(pdk: Pdk, swap = false): Circuit {
  const inv = {
    name: "inv",
    ports: ["in", "out"],
    instances: [mos(pdk, "MP", "pmos", { d: "out", g: "in", s: "vdd", b: "vdd" }, 1), mos(pdk, "MN", "nmos", { d: "out", g: "in", s: "0", b: "0" }, 0.5)],
  };
  const macNets = swap ? ["en", "a", "y0", "y1", "vdd", "0"] : ["a", "en", "y0", "y1", "vdd", "0"];
  return {
    format: "latchworks.circuit/0",
    name: "top",
    ground: "0",
    globals: ["vdd"],
    ports: ["in", "en", "y0", "y1"],
    instances: [
      { id: "XI", block: "inv", nets: ["in", "a"] },
      { id: "XM", block: "mac", nets: macNets },
    ],
    subcircuits: [inv],
    rawSubckts: [MODEL],
    analyses: [],
  } as unknown as Circuit;
}

/** The same parent with the inverter's transistors in the cell itself, beside the macro block. */
function flatParent(pdk: Pdk, swap = false): Circuit {
  const c = parent(pdk, swap);
  const inv = c.subcircuits![0];
  const devs = inv.instances.map((d) => {
    const conn = Object.fromEntries(Object.entries((d as { conn: Record<string, string> }).conn).map(([k, v]) => [k, v === "in" ? "in" : v === "out" ? "a" : v]));
    return { ...d, conn };
  });
  return { ...c, instances: [...devs, c.instances[1]], subcircuits: [] } as unknown as Circuit;
}

/** Two inverters of the cell's own in a chain beside the macro: their middle net (mid) is used by no other part. */
function chainParent(pdk: Pdk): Circuit {
  const c = flatParent(pdk);
  const devs = c.instances.filter((i) => "conn" in i) as unknown as { id: string; conn: Record<string, string> }[];
  const stage = (suffix: string, from: string, to: string) => devs.map((d) => ({ ...d, id: `${d.id}${suffix}`, conn: Object.fromEntries(Object.entries(d.conn).map(([k, v]) => [k, v === "in" ? from : v === "a" ? to : v])) }));
  return { ...c, instances: [...stage("1", "in", "mid"), ...stage("2", "mid", "a"), ...c.instances.filter((i) => !("conn" in i))] } as unknown as Circuit;
}

test("macro ports: SPICE names, a raw subcircuit's ports, the block's nets by name", () => {
  assert.equal(macroPortName("dac[3]"), "dac_3");
  assert.deepEqual(rawSubcktPorts([".subckt x a b\n+ c params: w=1\n.ends"], "X"), ["a", "b", "c"]);
  assert.equal(rawSubcktPorts([MODEL], "other"), null);
  const cell = macroLayoutCell(PDKS[0], abstractFor(PDKS[0]));
  const m = macroBlockNets(cell, ["a", "en", "y_0", "y_1", "VPWR", "VGND", "extra"], ["n1", "n2", "n3", "n4", "vdd", "0", "n5"]);
  assert.deepEqual(m.nets, { a: "n1", en: "n2", "y[0]": "n3", "y[1]": "n4", VPWR: "vdd", VGND: "0" });
  assert.deepEqual(m.missing, ["extra"]);
});

for (const pdk of PDKS) {
  test(`[${pdk.id}] a placed macro: keep-out opened at its edge pins, access outside it, DRC clean`, () => {
    const cell = macroLayoutCell(pdk, abstractFor(pdk));
    assert.equal(cell.foundry?.macro?.cdl, macroCdlFile("mac"));
    // The signal pins' directions, for the pad plan; the supplies are not signals.
    assert.deepEqual(cell.foundry?.macro?.pinDirections, { a: "input", en: "input", "y[0]": "output", "y[1]": "output" });
    assert.equal(cell.foundry?.file, macroGdsFile("mac"));
    assert.ok(cell.shapes.some((s) => s.role === "keepout" && s.layer === "NWELL" && s.x1 === -1300), "the N-well keeps the halo");
    const L0: LayoutCell = { name: "t", pdk: pdk.id, lambda: cell.lambda, shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], refs: [], library: {}, notes: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 }, rules: cell.rules };
    const placed = placeSubcell(L0, cell, { x: 5000, y: 5000 }, { id: "XM", nets: { a: "a", en: "en", "y[0]": "y0", "y[1]": "y1", VPWR: "vdd", VGND: "gnd" } }).layout;
    const h = hookUpMacros(placed);
    assert.deepEqual(h.notes, []);
    assert.deepEqual(h.access.map((x) => x.pin).sort(), ["VGND", "VPWR", "a", "en", "y[0]", "y[1]"]);
    const box = { x1: 5000, y1: 5000, x2: 5000 + um(30), y2: 5000 + um(30) };
    for (const x of h.access) assert.ok(x.x < box.x1 || x.x > box.x2 || x.y < box.y1 || x.y > box.y2, `${x.pin} is reached outside the macro`);
    assert.deepEqual(runDrc(h.layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
    assert.equal(hookUpMacros(h.layout).access.length, 0, "a pin already reached is left alone");
  });

  test(`[${pdk.id}] a hooked-up macro takes its access wiring along when it is moved, turned, mirrored, renamed, rewired, arrayed or removed`, () => {
    const cell = macroLayoutCell(pdk, abstractFor(pdk));
    const L0: LayoutCell = { name: "t", pdk: pdk.id, lambda: cell.lambda, shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], refs: [], library: {}, notes: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 }, rules: cell.rules };
    const placed = placeSubcell(L0, cell, { x: 5000, y: 5000 }, { id: "XM", nets: { a: "a", en: "en", "y[0]": "y0", "y[1]": "y1", VPWR: "vdd", VGND: "gnd" } }).layout;
    const L = hookUpMacros(placed).layout;
    const owned = (x: LayoutCell, id = "XM") => x.shapes.filter((s) => s.owner === id);
    const terms = (x: LayoutCell, id = "XM") => (x.terminals ?? []).filter((t) => t.device === id);
    const key = (s: { layer: string; x1: number; y1: number; x2: number; y2: number; net?: string }, dx = 0, dy = 0) => `${s.layer} ${s.x1 + dx} ${s.y1 + dy} ${s.x2 + dx} ${s.y2 + dy} ${s.net}`;
    const n = owned(L).length;
    assert.ok(n > 0 && terms(L).length === 6);
    const clean = (x: LayoutCell, what: string) => {
      assert.deepEqual(runDrc(x).map((v) => `${v.rule} ${v.layer}: ${v.message}`), [], what);
      const box = refBounds(x, x.refs!.find((r) => r.cell === "mac")!)!;
      for (const t of terms(x, x.refs!.find((r) => r.cell === "mac")!.id)) assert.ok(t.x < box.x1 || t.x > box.x2 || t.y < box.y1 || t.y > box.y2, `${what}: ${t.pin} is reached outside the macro`);
    };
    // Moved: the same wiring, shifted.
    const dx = 20_000, dy = -10_000;
    for (const [what, M] of [["moveRef", moveRef(L, "XM", dx, dy)], ["translateItems", translateItems(L, [{ kind: "ref", id: "XM" }], dx, dy)]] as const) {
      assert.deepEqual(owned(M).map((s) => key(s)).sort(), owned(L).map((s) => key(s, dx, dy)).sort(), what);
      assert.deepEqual(terms(M).map((t) => `${t.pin} ${t.x} ${t.y}`).sort(), terms(L).map((t) => `${t.pin} ${t.x + dx} ${t.y + dy}`).sort(), what);
      clean(M, what);
    }
    // Turned and mirrored: drawn again for the new orientation, nothing left behind.
    for (const [what, M] of [["rotateRef", rotateRef(L, "XM")], ["flipRef", flipRef(L, "XM", "y")], ["rotate twice", rotateRef(rotateRef(L, "XM"), "XM")]] as const) {
      assert.equal(terms(M).length, 6, what);
      assert.equal(M.shapes.filter((s) => s.owner).length, owned(M).length, what);
      clean(M, what);
    }
    // Renamed and rewired.
    const R = editRef(L, "XM", { id: "XMAC", nets: { a: "a2", en: "en", "y[0]": "y0", "y[1]": "y1", VPWR: "vdd", VGND: "gnd" } });
    assert.equal(owned(R, "XM").length + terms(R, "XM").length, 0);
    assert.equal(terms(R, "XMAC").length, 6);
    assert.equal(terms(R, "XMAC").find((t) => t.pin === "a")?.net, "a2");
    assert.ok(owned(R, "XMAC").some((s) => s.net === "a2") && !owned(R, "XMAC").some((s) => s.net === "a"));
    // Arrayed: each copy reached on its own.
    const A = arrayRef(L, "XM", 1, 2, um(60), 0).layout;
    assert.equal(terms(A, "XM_0_1").length, 6);
    assert.equal(owned(A, "XM_0_1").length, n);
    clean(A, "arrayRef");
    // Removed: its wiring goes with it.
    const D = removeRef(L, "XM");
    assert.equal(D.shapes.filter((s) => s.owner).length + (D.terminals ?? []).length, 0);
    // A placement without access wiring is left as it is.
    assert.equal(moveRef(placed, "XM", dx, dy).shapes.length, placed.shapes.length);
  });

  test(`[${pdk.id}] a macro beside the cell's own transistors: they become a block, placed and routed with it, LVS clean`, () => {
    const cell = macroLayoutCell(pdk, abstractFor(pdk));
    const layout = generateLayoutFromCell(flatParent(pdk), { pdk }, { blockLayouts: { mac: cell } });
    assert.deepEqual(layout.refs?.map((r) => r.cell).sort(), ["mac", "top_devices"], layout.notes.join("\n"));
    assert.ok(layout.notes.some((n) => /MP, MN: laid out as the block XDEV \(top_devices\) beside the hardened macro/.test(n)), layout.notes.join("\n"));
    assert.ok(!layout.notes.some((n) => /left out/.test(n)), layout.notes.join("\n"));
    assert.deepEqual(computeRatsnest(layout), [], layout.notes.join("\n"));
    assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
    const lvs = runLvs(flatParent(pdk), layout, { pdk });
    assert.equal(lvs.verdict, "clean", lvs.summary);
    const swapped = runLvs(flatParent(pdk, true), layout, { pdk });
    assert.equal(swapped.verdict, "mismatch");
    assert.deepEqual(swapped.netMismatches.filter((m) => m.device === "XM").map((m) => m.message).sort(), ["XM.a (the macro mac) is on en in the schematic but on a in the layout.", "XM.en (the macro mac) is on a in the schematic but on en in the layout."]);
  });

  test(`[${pdk.id}] a net only the cell's own transistors beside a macro use keeps its name in their block, so LVS matches it`, () => {
    // The devices' block XDEV holds mid wholly inside; as the cell's own net it is mid, not XDEV/mid.
    const layout = generateLayoutFromCell(chainParent(pdk), { pdk }, { blockLayouts: { mac: macroLayoutCell(pdk, abstractFor(pdk)) } });
    assert.equal(layout.refs?.find((r) => r.cell === "top_devices")?.nets?.mid, "mid");
    const lvs = runLvs(chainParent(pdk), layout, { pdk });
    assert.equal(lvs.verdict, "clean", `${lvs.summary} ${lvs.netMismatches.map((m) => m.message).join(" ")}`);
    assert.ok(flattenLayout(layout).shapes.some((sh) => sh.net === "mid") && !flattenLayout(layout).shapes.some((sh) => sh.net === "XDEV/mid"));
    // A cell that names no ports takes the nets its blocks share as its pins: mid is not one of them.
    const unnamed = generateLayoutFromCell({ ...chainParent(pdk), ports: [] } as Circuit, { pdk }, { blockLayouts: { mac: macroLayoutCell(pdk, abstractFor(pdk)) } });
    assert.ok(!unnamed.pins.some((p) => p.net === "mid") && !unnamed.notes.some((n) => /\bmid\b/.test(n)), unnamed.notes.join("\n"));
  });

  test(`[${pdk.id}] the generator places a macro block, routes to it, and LVS catches a swapped pin`, () => {
    const cell = macroLayoutCell(pdk, abstractFor(pdk));
    const layout = generateLayoutFromCell(parent(pdk), { pdk }, { blockLayouts: { mac: cell } });
    assert.deepEqual(layout.refs?.map((r) => r.cell).sort(), ["inv", "mac"]);
    assert.deepEqual(computeRatsnest(layout), [], layout.notes.join("\n"));
    assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
    const lvs = runLvs(parent(pdk), layout, { pdk });
    assert.equal(lvs.verdict, "clean", lvs.summary);
    assert.notEqual(runLvs(parent(pdk), { ...layout, refs: layout.refs!.map((r) => (r.cell === "mac" ? { ...r, nets: { ...r.nets, a: "en", en: "a" } } : r)) }, { pdk }).verdict, "clean");
    // The schematic wired the other way round at the macro: its pins are checked by name.
    const swapped = runLvs(parent(pdk, true), layout, { pdk });
    assert.equal(swapped.verdict, "mismatch");
    assert.ok(swapped.netMismatches.some((m) => m.device === "XM" && /XM\.a \(the macro mac\) is on en/.test(m.message)), swapped.summary);
    // A port only the macro uses (en, y0, y1) needs its pin too: without it nothing can reach it.
    const noPin = runLvs(parent(pdk), { ...layout, pins: layout.pins.filter((p) => p.net !== "en") }, { pdk });
    assert.equal(noPin.verdict, "mismatch");
    assert.deepEqual(noPin.netMismatches.map((m) => m.message), ["Port en has no pin in the layout, so a parent, the pad ring or a harness cannot connect to it. Generate the layout again, or add a pin for en on its metal."]);
    // Without the macro's layout the block is left out, and LVS says so.
    const bare = generateLayoutFromCell(parent(pdk), { pdk });
    assert.equal(runLvs(parent(pdk), bare, { pdk }).verdict, "incomplete");
  });

  test(`[${pdk.id}] the extraction keeps a placed macro: its model on the nets at its pins, and back-annotation runs it once`, () => {
    const layout = generateLayoutFromCell(parent(pdk), { pdk }, { blockLayouts: { mac: macroLayoutCell(pdk, abstractFor(pdk)) } });
    // Flattened (as the extraction reads it), the placement is still the block's layout.
    assert.equal(runLvs(parent(pdk), flattenLayout(layout), { pdk }).verdict, "clean");
    const pex = extractParasiticSubckt(parent(pdk), layout, { pdk }, { ports: backAnnotatePorts(parent(pdk)) });
    assert.match(pex.spice, /^\* LVS clean/m);
    assert.deepEqual(pex.macros, ["XM"]);
    assert.deepEqual(pex.spice.split("\n").filter((l) => /^XXM /.test(l)), ["XXM a en y0 y1 vdd 0 mac"]);
    const post = backAnnotate(parent(pdk), pex);
    assert.deepEqual(post.instances.filter((i) => "block" in i).map((i) => (i as { block: string }).block), [pex.name]);
  });
}

test("a bench source driving only a placed macro's input reaches it after layout: the extraction brings that net out", () => {
  // A PWM DAC's top: its clock, reset and load drove nothing but the macro, so the extraction kept
  // them inside, the macro in it saw floating inputs and its output never switched after layout.
  const pdk = PDKS.find((p) => p.id === "sky130")!;
  const base = parent(pdk);
  const bench = { ...base, ports: ["in", "y0", "y1"], instances: [...base.instances, { id: "VEN", source: "voltage", conn: { p: "en", n: "0" }, dc: 1.8 }] } as unknown as Circuit;
  const layout = generateLayoutFromCell(bench, { pdk }, { blockLayouts: { mac: macroLayoutCell(pdk, abstractFor(pdk)) } });
  // Ports counted from the schematic's laid-out devices alone (the inverter) leave en out ...
  assert.ok(!backAnnotatePorts(bench).includes("en"));
  assert.ok(backAnnotatePorts(bench, { held: ["XM"] }).includes("en"));
  // ... and the extraction, which holds the macro, brings it out all the same.
  const pex = extractParasiticSubckt(bench, layout, { pdk }, { ports: backAnnotatePorts(bench) });
  assert.deepEqual(pex.macros, ["XM"]);
  assert.ok(pex.ports.includes("en"), pex.ports.join(" "));
  const post = backAnnotate(bench, pex);
  const top = post.instances.find((i) => "block" in i && i.block === pex.name) as { nets: string[] };
  assert.ok(top.nets.includes("en"), top.nets.join(" "));
  // An extraction made without it (ports given by hand, no macro held) is refused, naming the net.
  assert.throws(() => backAnnotate(bench, { ...pex, ports: pex.ports.filter((p) => p !== "en") }), /does not bring out en/);
});

test("Magic's extraction refuses a layout that places a hardened macro, naming it and the built-in extraction", () => {
  const pdk = PDKS.find((p) => p.id === "sky130")!;
  const layout = generateLayoutFromCell(parent(pdk), { pdk }, { blockLayouts: { mac: macroLayoutCell(pdk, abstractFor(pdk)) } });
  assert.throws(() => buildMagicPexJob({ pdk, layout }), /XM is a hardened macro.*built-in extraction/);
});

test("MCP layout ports: a net only a macro block (a raw .subckt) uses is a port of the layout", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const pins = ["in", "en", "y0", "y1"].map((name, i) => ({ id: name, kind: "pin", name, dir: "in", x: 0, y: i * 10 }));
  const cell = { id: "c", name: "top", parts: pins, wires: [] } as unknown as Cell;
  // en, y0 and y1 reach the layout only through the macro.
  assert.deepEqual(layoutPorts(parent(pdk), cell).sort(), ["0", "en", "in", "vdd", "y0", "y1"]);
});

test("a bus pin and an upper-case pin get their layout pins under the netlist's names, and the layout passes LVS", () => {
  const pdk = PDKS.find((p) => p.id === "sky130") ?? PDKS[0];
  const pins = [["VIN", "in"], ["d[1:0]", "in"], ["out", "out"]].map(([name, dir], i) => ({ id: `p${i}`, kind: "pin", name, dir, x: 0, y: i * 10 }));
  const cell = { id: "c", name: "busy", parts: pins, wires: [] } as unknown as Cell;
  assert.deepEqual(cellSpicePorts(cell), ["vin", "d_1", "d_0", "out"]);
  const circuit = {
    format: "latchworks.circuit/0",
    name: "busy",
    ground: "0",
    globals: ["vdd"],
    ports: ["vin", "d_1", "d_0", "out"],
    instances: [mos(pdk, "M1", "nmos", { d: "out", g: "vin", s: "d_0", b: "0" }), mos(pdk, "M2", "nmos", { d: "d_0", g: "d_1", s: "0", b: "0" })],
    analyses: [],
  } as unknown as Circuit;
  const ports = layoutPorts(circuit, cell);
  assert.deepEqual(ports.filter((p) => p !== "0").sort(), ["d_0", "d_1", "out", "vin"]);
  const layout = generateLayoutFromCell(circuit, { pdk }, { ports });
  assert.deepEqual(["vin", "d_0", "d_1", "out"].filter((n) => !layout.pins.some((p) => p.net === n)), []);
  const lvs = runLvs(circuit, layout, { pdk });
  assert.equal(lvs.verdict, "clean", lvs.summary);
});

test("the tapeout precheck holds each placed macro to its files, its placement's hash and its own sign-off", () => {
  const pdk = sky;
  const cell = macroLayoutCell(pdk, abstractFor(pdk));
  const layout = generateLayoutFromCell(parent(pdk), { pdk }, { blockLayouts: { mac: cell } });
  const hash = cell.foundry!.macro!.contentHash;
  provideFoundryGds(pdk.id, macroGdsFile("mac"), writeGds({ name: "lib", userUnit: 0.001, dbUnit: 1e-9, cells: [{ name: "mac", boxes: [{ layer: 68, datatype: 20, x1: 0, y1: 0, x2: 1000, y2: 1000 } as never] }] }));
  const decks = ["drc-magic", "lvs-netgen"];
  const rec = (checks: [string, boolean][], contentHash = hash): MacroSignoffRecord => ({ contentHash, pdk: pdk.id, at: "2026-12-12T00:00:00Z", checks: checks.map(([check, clean]) => ({ check, title: check, status: "ran", clean, findings: clean ? 0 : 2, summary: clean ? "clean" : "2 findings" })) });
  // The record alone.
  assert.equal(macroSignoffStatus("mac", hash, null, decks).state, "missing");
  assert.equal(macroSignoffStatus("mac", hash, rec([["drc-magic", true], ["lvs-netgen", true]], "f".repeat(64)), decks).state, "stale");
  assert.equal(macroSignoffStatus("mac", hash, rec([["drc-magic", true]]), decks).state, "incomplete");
  assert.match(macroSignoffStatus("mac", hash, rec([["drc-magic", true]]), decks).fix, /--check lvs-netgen/);
  assert.equal(macroSignoffStatus("mac", hash, rec([["drc-magic", true], ["lvs-netgen", false]]), decks).state, "unclean");
  assert.equal(macroSignoffStatus("mac", hash, rec([["drc-magic", true], ["lvs-netgen", true]]), decks).state, "signed-off");
  // Each placed macro against the folder, and the precheck's item.
  const item = (local: Parameters<typeof placedMacroPrechecks>[1]) => {
    const macroChecks = placedMacroPrechecks(layout, local, { decks, parentGround: "0" });
    return runTapeoutPrecheck({ template: "tinytapeout", pdk, layout, macroChecks }).items.find((i) => i.id === "macros")!;
  };
  const good = { contentHash: hash, hashOk: true, signoff: rec([["drc-magic", true], ["lvs-netgen", true]]) };
  assert.equal(item({ mac: good }).status, "pass", item({ mac: good }).detail);
  assert.match(item({ mac: good }).detail, /signed off/);
  assert.match(item({}).detail, /macros\/mac\/ is missing/);
  assert.match(item({ mac: { ...good, hashOk: false } }).detail, /edited by hand/);
  assert.match(item({ mac: { ...good, contentHash: "e".repeat(64) } }).detail, /Place mac again/);
  assert.match(item({ mac: { ...good, signoff: null } }).detail, /not signed off.*signoff --macro mac/);
  assert.match(item({ mac: { ...good, signoff: rec([["drc-magic", true], ["lvs-netgen", false]]) } }).detail, /failed lvs-netgen/);
  for (const bad of [{}, { mac: { ...good, signoff: null } }]) assert.equal(item(bad).status, "fail");
  // The macro's ground on another net than the parent's.
  const moved = { ...layout, refs: layout.refs!.map((r) => (r.cell === "mac" ? { ...r, nets: { ...r.nets, VGND: "gnd2" } } : r)) };
  const g = runTapeoutPrecheck({ template: "tinytapeout", pdk, layout: moved, macroChecks: placedMacroPrechecks(moved, { mac: good }, { decks, parentGround: "0" }) }).items.find((i) => i.id === "macros")!;
  assert.match(g.detail, /grounded on gnd2.*grounded on 0/);
  // The macro one level down: its ground is the net the placements map it to, at every level.
  const childGround = layout.refs!.find((r) => r.cell === "mac")!.nets!.VGND;
  const nest = (...grounds: string[]): LayoutCell => ({
    ...layout, name: `${layout.name}_chip`, shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], notes: [], opaque: undefined,
    refs: grounds.map((gnd, i) => ({ id: `XC${i}`, cell: layout.name, x: i * um(200), y: 0, rot: 0 as const, nets: { [childGround]: gnd } })),
    library: { [layout.name]: layout },
  });
  const nestedItem = (top: LayoutCell) => runTapeoutPrecheck({ template: "tinytapeout", pdk, layout: top, macroChecks: placedMacroPrechecks(top, { mac: good }, { decks, parentGround: "0" }) }).items.find((i) => i.id === "macros")!;
  assert.equal(nestedItem(nest("0")).status, "pass", nestedItem(nest("0")).detail);
  // Every placement is checked, not only the first.
  assert.match(nestedItem(nest("0", "gnd2")).detail, /grounded on gnd2.*grounded on 0/);
  // In a harness (or pad ring) the core's ground goes out under the frame's name (0 as VGND): the
  // macro is checked on the core, where the parent's ground is the schematic's.
  const framed: LayoutCell = { ...nest("VGND"), harness: { id: "tt-analog-1x2", core: "XC0", connections: {} } as unknown as LayoutCell["harness"] };
  assert.deepEqual(placedMacroPrechecks(framed, { mac: good }, { decks, parentGround: "0" }).map((m) => m.groundNet), ["0"]);
  assert.deepEqual(placedMacroPrechecks({ ...framed, harness: undefined }, { mac: good }, { decks, parentGround: "0" }).map((m) => m.groundNet), ["VGND"], "the same placement unwrapped is on VGND");
  // Checked without the folder: it fails rather than passing silently.
  const blind = runTapeoutPrecheck({ template: "tinytapeout", pdk, layout }).items.find((i) => i.id === "macros")!;
  assert.equal(blind.status, "fail");
  assert.match(blind.detail, /mac: files not checked/);
});

for (const pdk of PDKS) {
  test(`[${pdk.id}] placeMacro (the app's Insert → Cell, the CLI and MCP): the block's nets, its name, its access, beside the drawing`, () => {
    const cell = macroLayoutCell(pdk, abstractFor(pdk));
    // The inverter alone, then the macro placed into it by hand from the schematic with two blocks of it.
    const c = parent(pdk);
    const two = { ...c, instances: [...c.instances, { id: "XM2", block: "mac", nets: ["y0", "in", "a2", "y3", "vdd", "0"] }] } as unknown as Circuit;
    const base = generateLayoutFromCell({ ...c, instances: [c.instances[0]] } as unknown as Circuit, { pdk }, {});
    const first = placeMacro(base, cell, null, two);
    assert.equal(first.id, "XM");
    assert.equal(first.block, "XM");
    const ref = first.layout.refs!.find((r) => r.id === "XM")!;
    assert.deepEqual(ref.nets, { a: "a", en: "en", "y[0]": "y0", "y[1]": "y1", VPWR: "vdd", VGND: "0" });
    const right = Math.max(base.bbox.x2, ...base.shapes.map((x) => x.x2));
    assert.ok(refBounds(first.layout, ref)!.x1 >= right + 5000, "beside the drawing, with room for its stubs");
    assert.equal(first.access.length, 6);
    assert.ok(first.layout.shapes.some((s) => s.owner === "XM"), "its access wiring belongs to it");
    assert.deepEqual(runDrc(first.layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
    // The next placement takes the next block of it not placed yet.
    const second = placeMacro(first.layout, cell, null, two);
    assert.equal(second.id, "XM2");
    assert.equal(second.layout.refs!.find((r) => r.id === "XM2")!.nets!.en, "in");
    // Given nets win over the schematic; with no block, the pins keep their own names.
    const given = placeMacro(base, cell, { x: base.bbox.x2 + 20000, y: 0 }, two, { id: "XQ", nets: { a: "q" } });
    assert.equal(given.layout.refs!.find((r) => r.id === "XQ")!.nets!.a, "q");
    assert.equal(given.block, undefined);
    const lone = placeMacro(base, cell, null, null);
    assert.equal(lone.block, undefined);
    assert.throws(() => placeMacro(base, base, null, two), /not a hardened macro/);
  });
}

test("[sky130] a macro whose supply straps are on the tile's highest allowed metal: its hookups rise onto met5, which Tiny Tapeout keeps, and the submission check names the macro and the fix", () => {
  const pdk = sky;
  const base = abstractFor(pdk);
  const met4 = pdk.layout!.layers!.MET5!.name;
  const abs = { ...base, pins: base.pins.map((p) => (p.use === "SIGNAL" ? p : { ...p, layer: met4 })), obs: [...base.obs, { layer: met4, box: base.bbox }] };
  const core = generateLayoutFromCell(parent(pdk), { pdk }, { blockLayouts: { mac: macroLayoutCell(pdk, abs) } });
  assert.ok(core.shapes.some((sh) => sh.owner === "XM" && sh.layer === "TOPMETAL1"), "the straps are brought out one metal up");
  const id = "tt-analog-1x2";
  const L = placeInHarness(core, pdk, { harness: id, ...suggestHarnessConnections(core, pdk, id, ["vdd", "0"]) }).layout;
  const layers = harnessSubmissionProblems(L, pdk).filter((p) => p.id === "layers");
  assert.deepEqual(layers.map((p) => p.message), ["The hookups of the hardened macro mac are drawn on Top Metal 1 (met5), which the shuttle keeps for its own power grid: a supply strap inside a macro is brought out one metal above it. Harden it with its wiring up to Metal 4 (met3) (cli harden --max-layer MET4, maxLayer for harden_digital_block), then generate the core and place it again."]);
  // The stand-in's own straps on met3 rise onto met4, which the tile allows.
  const low = generateLayoutFromCell(parent(pdk), { pdk }, { blockLayouts: { mac: macroLayoutCell(pdk, base) } });
  const lowL = placeInHarness(low, pdk, { harness: id, ...suggestHarnessConnections(low, pdk, id, ["vdd", "0"]) }).layout;
  assert.deepEqual(harnessSubmissionProblems(lowL, pdk).filter((p) => p.id === "layers"), []);
});

test("a placed macro's files are handed to export and the decks only when they are the placement's", () => {
  const f = { cell: "mac", macro: { contentHash: "a".repeat(64), cdl: macroCdlFile("mac"), powerNet: "VPWR", groundNet: "VGND" } };
  assert.equal(placedMacroFileProblem(f, { contentHash: "a".repeat(64), hashOk: true }), null);
  assert.match(placedMacroFileProblem(f, null)!, /macros\/mac\/ is missing/);
  assert.match(placedMacroFileProblem(f, { contentHash: "a".repeat(64), hashOk: false })!, /edited by hand/);
  assert.match(placedMacroFileProblem(f, { contentHash: "b".repeat(64), hashOk: true })!, /changed since it was placed/);
});

test("a macro's own sign-off input from its saved bytes: its GDS as saved, its cells kept whole, LVS against the cells' netlist and its CDL", () => {
  const pdk = sky;
  const gds = writeGds({ name: "lib", userUnit: 0.001, dbUnit: 1e-9, cells: [
    { name: "cellA", boxes: [{ layer: 68, datatype: 20, x1: 0, y1: 0, x2: 100, y2: 100 } as never] },
    { name: "mac", boxes: [], refs: [{ cell: "cellA", x: 0, y: 0 } as never] },
  ] });
  const { input, schematicNetlist } = macroSignoffJobInput(pdk, "mac", gds, ".subckt mac a\n.ends\n", ".subckt cellA a\n.ends\n");
  assert.deepEqual(input.gds?.kept, ["cellA"]);
  assert.equal(input.layout.name, "mac");
  assert.match(schematicNetlist, /subckt cellA[\s\S]*subckt mac/);
  assert.throws(() => macroSignoffJobInput(pdk, "other", gds, "", ""), /no structure other \(it has mac\)/);
  assert.throws(() => macroSignoffJobInput(pdk, "mac", gds, "", null), /standard-cell netlist is not installed/);
  assert.deepEqual(macroSignoffChecks(pdk), signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs").map((c) => c.check));
  assert.throws(() => macroSignoffChecks(pdk, ["drc-nothing"]), /has no "drc-nothing" check/);
  assert.equal(macroSignoffRecordProblem({ contentHash: "a", pdk: "p", at: "t", checks: [{ check: "drc-magic", status: "ran", clean: true }] }), null);
  assert.match(macroSignoffRecordProblem([])!, /Bad sign-off record/);
  assert.match(macroSignoffRecordProblem({ contentHash: "a", pdk: "p", at: "t", checks: [{}] })!, /no checks/);
});

test("a macro turns to face the blocks its edge pins connect to", () => {
  const pdk = PDKS[0];
  const cell = macroLayoutCell(pdk, abstractFor(pdk));
  const blk: LayoutCell = { ...cell, name: "b", foundry: undefined, shapes: [], pins: [{ name: "o", net: "o", layer: "MET2", x1: 0, y1: 0, x2: 200, y2: 200 }], ports: ["o"], bbox: { x1: 0, y1: 0, x2: 2000, y2: 2000 } };
  const L0: LayoutCell = { name: "t", pdk: pdk.id, lambda: cell.lambda, shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], refs: [], library: {}, notes: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 }, rules: cell.rules };
  // The block is to the macro's west, but the outputs it takes are on the macro's east edge.
  let L = placeSubcell(L0, blk, { x: 0, y: 0 }, { id: "B", nets: { o: "y0" } }).layout;
  L = placeSubcell(L, cell, { x: 10_000, y: 0 }, { id: "XM", nets: { "y[0]": "y0", "y[1]": "y0" } }).layout;
  const turned = faceMacros(L).refs!.find((r) => r.id === "XM")!;
  assert.deepEqual([turned.rot, turned.mirror, turned.x], [180, true, 10_000 + um(30)], "turned left for right in place");
});

test("a macro's port with no way out to its edge goes to the other edge, else gets its pin at the macro's access point (a macro's own pins are not the cell's)", () => {
  const pdk = PDKS.find((p) => p.id === "ihp-sg13g2")!;
  const mac = macroLayoutCell(pdk, abstractFor(pdk));
  // A wall: a block of metal on every routing layer, wider than the port search reaches.
  const wall = (id: string): LayoutCell => ({ ...mac, name: id, foundry: undefined, shapes: (["MET2", "MET3", "MET4"] as const).map((l, i) => ({ id: `${id}${i}`, layer: l, x1: 0, y1: 0, x2: um(400), y2: um(6), net: id })), pins: [], ports: [], terminals: [], devices: [], refs: [], library: {}, labels: [], bbox: { x1: 0, y1: 0, x2: um(400), y2: um(6) } });
  const top = { ...mac, name: "top", shapes: [], pins: [], foundry: undefined } as LayoutCell;
  const block = (id: string, child: LayoutCell) => ({ id, child, nets: id === "XM" ? { a: "a", en: "en", "y[0]": "y0", "y[1]": "y1", VPWR: "vdd", VGND: "0" } : { [child.name]: child.name } });
  // Walled in to the south: the pin goes north, and the note says so.
  const south = composeBlockRows(top, [block("XM", mac), block("W2", wall("w2"))], { rows: [["XM"], ["W2"]], ports: ["y0"], pinEdges: { y0: "S" } });
  const p1 = south.layout.pins.find((p) => p.net === "y0")!;
  assert.ok(p1 && p1.y2 >= south.layout.bbox.y2 - 1000, JSON.stringify({ p1, bbox: south.layout.bbox, notes: south.notes }));
  assert.ok(south.notes.some((n) => /^Port y0: no way out to the south edge, so its pin is on the north edge\.$/.test(n)), south.notes.join("\n"));
  // Walled in on both sides: the pin is on the hookup's metal at the macro's access point, said with where.
  const both = composeBlockRows(top, [block("W1", wall("w1")), block("XM", mac), block("W2", wall("w2"))], { rows: [["W1"], ["XM"], ["W2"]], ports: ["y0"], pinEdges: { y0: "S" } });
  const p2 = both.layout.pins.find((p) => p.net === "y0")!;
  const access = both.layout.terminals.find((t) => t.device === "XM" && t.pin === "y[0]")!;
  assert.ok(p2 && p2.x1 <= access.x && p2.x2 >= access.x && p2.y1 <= access.y && p2.y2 >= access.y, JSON.stringify({ p2, access, notes: both.notes }));
  assert.ok(both.layout.shapes.some((s) => s.layer === p2.layer && s.net === "y0" && s.x1 <= p2.x1 && s.x2 >= p2.x2 && s.y1 <= p2.y1 && s.y2 >= p2.y2), "on drawn metal of its layer");
  assert.ok(both.notes.some((n) => /^Port y0: .* Its pin is at the macro's access point inside the cell, at \(/.test(n)), both.notes.join("\n"));
  assert.deepEqual(runDrc(both.layout).filter((v) => v.rule === "pin"), []);
});

/** A 52 x 49 µm stand-in for a hardened SAR controller: inputs on the west edge, outputs on the east, its supply straps down the middle on the top metal it draws. */
function sarAbstract(pdk: Pdk): MacroPlacementAbstract {
  const name = (l: string) => pdk.layout?.layers?.[l as "MET2"]?.name ?? l;
  const W = 51.84, H = 49.14;
  const ins = ["clk", "cmp", "rst_n", "start"], outs = ["d[0]", "d[1]", "d[2]", "d[3]", "done"];
  // 0.2 µm tall, or the package's least metal-3 width when that is wider.
  const h = Math.max(200, Math.ceil((deriveRules(pdk).minWidth.MET3 ?? 200) / 10) * 10);
  const pin = (n: string, x1: number, y: number, direction: "INPUT" | "OUTPUT") => ({ name: n, direction, use: "SIGNAL" as const, layer: name("MET3"), box: { x1, y1: um(y), x2: x1 + 720, y2: um(y) + h } });
  return {
    cellName: "sar",
    structure: "sar",
    contentHash: "cd".repeat(32),
    bbox: { x1: 0, y1: 0, x2: um(W), y2: um(H) },
    halo: { x1: -1800, y1: -1800, x2: um(W) + 1800, y2: um(H) + 1800 },
    powerNet: "VDD",
    groundNet: "VSS",
    pins: [
      ...ins.map((n, i) => pin(n, 0, 12 + 8.4 * i, "INPUT")),
      ...outs.map((n, i) => pin(n, um(W) - 720, 11.2 + 6.72 * i, "OUTPUT")),
      // As far from the top as from the bottom of the outline.
      { name: "VDD", direction: "INOUT", use: "POWER", layer: name("MET4"), box: { x1: um(18.84), y1: um(7.34), x2: um(20.84), y2: um(41.8) } },
      { name: "VSS", direction: "INOUT", use: "GROUND", layer: name("MET4"), box: { x1: um(31), y1: um(7.34), x2: um(33), y2: um(41.8) } },
    ],
    obs: ["MET1", "MET2", "MET3", "MET4"].map((l) => ({ layer: name(l), box: { x1: 0, y1: 0, x2: um(W), y2: um(H) } })),
    hierarchicalLvs: true,
  };
}

/** The SAR controller beside an analog front end (a comparator's devices on vdd and ground, the DAC bits on its gates). */
function sarChip(pdk: Pdk): Circuit {
  const afe = {
    name: "afe",
    ports: ["vin", "d0", "d1", "d2", "d3", "cmp"],
    instances: [
      mos(pdk, "M1", "nmos", { d: "x", g: "vin", s: "0", b: "0" }, 2),
      mos(pdk, "M2", "nmos", { d: "cmp", g: "d0", s: "0", b: "0" }, 2),
      mos(pdk, "M3", "pmos", { d: "x", g: "x", s: "vdd", b: "vdd" }, 2),
      mos(pdk, "M4", "pmos", { d: "cmp", g: "x", s: "vdd", b: "vdd" }, 2),
      mos(pdk, "M5", "nmos", { d: "cmp", g: "d1", s: "0", b: "0" }, 1),
      mos(pdk, "M6", "nmos", { d: "cmp", g: "d2", s: "0", b: "0" }, 1),
      mos(pdk, "M7", "nmos", { d: "cmp", g: "d3", s: "0", b: "0" }, 1),
    ],
  };
  return {
    format: "latchworks.circuit/0",
    name: "chip",
    ground: "0",
    globals: ["vdd"],
    ports: ["clk", "rst_n", "start", "vin", "d0", "d1", "d2", "d3", "done"],
    instances: [
      { id: "XSAR", block: "sar", nets: ["clk", "cmp", "rst_n", "start", "d0", "d1", "d2", "d3", "done", "vdd", "0"] },
      { id: "XAFE", block: "afe", nets: ["vin", "d0", "d1", "d2", "d3", "cmp"] },
    ],
    subcircuits: [afe],
    rawSubckts: [".subckt sar clk cmp rst_n start d_0 d_1 d_2 d_3 done VDD VSS\n* stand-in model\n.ends sar\n"],
    analyses: [],
  } as unknown as Circuit;
}

test("[ihp-sg13g2] a large macro over an analog block: its supply straps leave toward the block, so vdd and ground route between the rows", () => {
  const pdk = PDKS.find((p) => p.id === "ihp-sg13g2")!;
  const mac = macroLayoutCell(pdk, sarAbstract(pdk));
  // Rows the composer makes (the macro first, too wide to share a row) and the same rows given.
  for (const opts of [{ maxWidth: um(80) }, { blockRows: [["XSAR"], ["XAFE"]] }]) {
    const what = JSON.stringify(opts);
    const layout = generateLayoutFromCell(sarChip(pdk), { pdk }, { blockLayouts: { sar: mac }, ...opts });
    const sar = layout.refs!.find((r) => r.id === "XSAR")!, afe = layout.refs!.find((r) => r.id === "XAFE")!;
    const sarBox = refBounds(layout, sar)!, afeBox = refBounds(layout, afe)!;
    assert.ok(sarBox.y1 > afeBox.y2, `${what}: the macro stays in the top row`);
    assert.ok(!layout.notes.some((n) => /^Rows: in the order/.test(n)), `${what}: ${layout.notes.join("\n")}`);
    // Both straps are reached under the macro, facing the block they feed.
    for (const pin of ["VDD", "VSS"]) {
      const t = layout.terminals.find((x) => x.device === "XSAR" && x.pin === pin)!;
      assert.ok(t && t.y < sarBox.y1 && t.y > afeBox.y2, `${what}: ${pin} is reached between the rows (${JSON.stringify(t)})`);
    }
    assert.deepEqual(computeRatsnest(layout).map((r) => r.net), [], `${what}: ${layout.notes.join("\n")}`);
    assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), [], what);
    const lvs = runLvs(sarChip(pdk), layout, { pdk });
    assert.equal(lvs.verdict, "clean", `${what}: ${lvs.summary}`);
  }
  // Alone in a layout a strap leaves by the nearer end of the outline, as before (north on a tie).
  const L0: LayoutCell = { name: "t", pdk: pdk.id, lambda: mac.lambda, shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], refs: [], library: {}, notes: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 }, rules: mac.rules };
  const alone = hookUpMacros(placeSubcell(L0, mac, { x: 0, y: 0 }, { id: "XSAR", nets: { VDD: "vdd", VSS: "0" } }).layout);
  assert.ok(alone.access.every((a) => a.y > um(49.14)), JSON.stringify(alone.access));
});

/** The SAR controller with its comparator input cmp (west face) and its output d[2] (east face) on one net, fb, which an inverter beside it also reads. */
function feedbackChip(pdk: Pdk): Circuit {
  const inv = { name: "inv", ports: ["in", "out"], instances: [mos(pdk, "MP", "pmos", { d: "out", g: "in", s: "vdd", b: "vdd" }, 1), mos(pdk, "MN", "nmos", { d: "out", g: "in", s: "0", b: "0" }, 0.5)] };
  return {
    format: "latchworks.circuit/0",
    name: "chip",
    ground: "0",
    globals: ["vdd"],
    ports: ["clk", "rst_n", "start", "y"],
    instances: [
      { id: "XSAR", block: "sar", nets: ["clk", "fb", "rst_n", "start", "d0", "d1", "fb", "d3", "done", "vdd", "0"] },
      { id: "XI", block: "inv", nets: ["fb", "y"] },
    ],
    subcircuits: [inv],
    rawSubckts: [".subckt sar clk cmp rst_n start d_0 d_1 d_2 d_3 done VDD VSS\n* stand-in model\n.ends sar\n"],
    analyses: [],
  } as unknown as Circuit;
}

for (const id of ["ihp-sg13g2", "gf180mcu", "sky130"]) {
  test(`[${id}] rows given: a net from a wide macro's west face to its east face goes round the macro, with a note`, () => {
    const pdk = PDKS.find((p) => p.id === id)!;
    const mac = macroLayoutCell(pdk, sarAbstract(pdk));
    // The inverter beside the macro in one row, as given: fb joins the macro's two faces, about 52 µm
    // apart at the same height, farther round the macro than the router's window around the ends.
    const layout = generateLayoutFromCell(feedbackChip(pdk), { pdk }, { blockLayouts: { sar: mac }, blockRows: [["XI", "XSAR"]] });
    const sar = refBounds(layout, layout.refs!.find((r) => r.id === "XSAR")!)!;
    const xi = refBounds(layout, layout.refs!.find((r) => r.id === "XI")!)!;
    assert.ok(xi.x2 < sar.x1 && xi.y1 === sar.y1, "the rows are kept: the inverter west of the macro");
    assert.deepEqual(computeRatsnest(layout).map((r) => r.net), [], layout.notes.join("\n"));
    assert.ok(layout.notes.some((n) => /^Routing fb: it goes round a block, [\d.]+ µm longer than the distance between its ends \([\d.]+ µm in all\)\. Place its ends so they face each other to shorten it\.$/.test(n)), layout.notes.join("\n"));
    assert.ok(!layout.notes.some((n) => /^Rows: in the order/.test(n)), layout.notes.join("\n"));
    // The wire runs past the macro's outline, above or below it.
    const fb = layout.shapes.filter((s) => s.net === "fb" && s.role === "route");
    assert.ok(fb.some((s) => s.x1 < sar.x2 && s.x2 > sar.x1 && (s.y1 >= sar.y2 || s.y2 <= sar.y1)), "fb passes the macro above or below it");
    assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
    const lvs = runLvs(feedbackChip(pdk), layout, { pdk });
    assert.equal(lvs.verdict, "clean", lvs.summary);
  });
}

test("rows the composer chooses that leave a net open are tried in another order, with a note; rows given are kept", () => {
  const pdk = PDKS.find((p) => p.id === "ihp-sg13g2")!;
  const rules = deriveRules(pdk);
  const cell = (name: string, shapes: LayoutCell["shapes"], pins: LayoutCell["pins"], h: number): LayoutCell => ({ name, pdk: pdk.id, lambda: rules.lambda, shapes, labels: [], pins, devices: [], terminals: [], ports: pins.map((p) => p.net), refs: [], library: {}, notes: [], bbox: { x1: 0, y1: 0, x2: um(400), y2: h }, rules });
  // Two blocks joined by n at the middle of their long edges, and a wall of metal on every routing layer as wide as they are.
  const pad = (id: string, y1: number) => ({ id, layer: "MET2" as const, x1: um(199.5), y1, x2: um(200.5), y2: y1 + 1000, net: "n" });
  const a = cell("a", [pad("a0", 0)], [{ name: "n", net: "n", layer: "MET2", x1: um(199.5), y1: 0, x2: um(200.5), y2: 1000 }], um(2));
  const b = cell("b", [pad("b0", 1000)], [{ name: "n", net: "n", layer: "MET2", x1: um(199.5), y1: 1000, x2: um(200.5), y2: 2000 }], um(2));
  const wall = cell("w", (["MET2", "MET3", "MET4"] as const).map((l) => ({ id: `w${l}`, layer: l, x1: 0, y1: 0, x2: um(400), y2: um(6), net: `w${l}` })), [], um(6));
  const top = { ...wall, name: "top", shapes: [], pins: [] } as LayoutCell;
  const blocks = [{ id: "A", child: a, nets: { n: "n" } }, { id: "W", child: wall, nets: {} }, { id: "B", child: b, nets: { n: "n" } }];
  const order = (L: LayoutCell) => [...L.refs!].sort((p, q) => q.y - p.y).map((r) => r.id);
  // One block a row, A / W / B: the wall stands between A and B, so the composer moves it.
  const auto = composeBlockRows(top, blocks, { maxWidth: um(100) });
  assert.deepEqual(computeRatsnest(auto.layout), [], auto.notes.join("\n"));
  assert.deepEqual(order(auto.layout), ["A", "B", "W"]);
  assert.ok(auto.notes.includes("Rows: in the order A / W / B the router left n open, so the rows are A / B / W (top first). Give blockRows to choose the order yourself."), auto.notes.join("\n"));
  // Given, the rows stay as they are, and n is left open with why.
  const given = composeBlockRows(top, blocks, { rows: [["A"], ["W"], ["B"]] });
  assert.deepEqual(order(given.layout), ["A", "W", "B"]);
  assert.deepEqual(computeRatsnest(given.layout).map((r) => r.net), ["n"]);
  assert.ok(given.notes.some((n) => /^Routing n: /.test(n)) && !given.notes.some((n) => /^Rows: in the order/.test(n)), given.notes.join("\n"));
});

test("Netgen's schematic leaves out a macro's instances of empty cells (fillers), which Magic's extraction has nothing of", () => {
  const cdl = [
    ".SUBCKT fill_1 VDD VSS",
    "*.PININFO VDD:B VSS:B",
    ".ENDS",
    ".SUBCKT inv A Y VDD VSS",
    "M0 Y A VSS VSS nmos W=1 L=0.13",
    ".ENDS",
    ".SUBCKT mac a y VDD VSS",
    "XI0 a y VDD VSS inv",
    "XFILLER_0_1 VDD VSS fill_1",
    "XFILLER_0_2 VDD",
    "+ VSS / fill_1",
    ".ENDS",
  ].join("\n");
  const out = withoutEmptyCellInstances(cdl);
  assert.doesNotMatch(out, /XFILLER|^\+ VSS/m);
  assert.match(out, /^XI0 a y VDD VSS inv$/m);
  assert.match(out, /^\.SUBCKT fill_1 VDD VSS$/m, "the empty subcircuit itself stays");
  assert.equal(withoutEmptyCellInstances(".SUBCKT inv A Y\nM0 Y A 0 0 n\n.ENDS\nX1 a b inv\n"), ".SUBCKT inv A Y\nM0 Y A 0 0 n\n.ENDS\nX1 a b inv\n");
});

const sky = PDKS.find((p) => p.id === "sky130")!;
const libCdl = sky.layout?.stdCells ? readTechFile(sky as never, sky.layout.stdCells.cdl) : null;
test("the LVS decks compare a placed macro against its powered CDL, not its model", { skip: libCdl ? false : "sky130_fd_sc_hd is not installed (npm run setup sky130)" }, () => {
  const cell = macroLayoutCell(sky, abstractFor(sky));
  const layout = generateLayoutFromCell(parent(sky), { pdk: sky }, { blockLayouts: { mac: cell } });
  assert.deepEqual(placedMacros(layout).map((f) => f.cell), ["mac"]);
  const cdl = ".SUBCKT mac a en y[0] y[1] VPWR VGND\nX0 a VGND VPWR VPWR VGND y[0] sky130_fd_sc_hd__buf_1\n.ENDS\n";
  // Without the CDL handed over the job says where to run it from.
  assert.throws(() => buildSignoffJob("lvs-netgen", { pdk: sky, layout, circuit: parent(sky) }), /run the check from the project|not read from the project|is not installed/i);
  provideFoundryGds(sky.id, macroCdlFile("mac"), new TextEncoder().encode(cdl));
  provideFoundryGds(sky.id, macroGdsFile("mac"), writeGds({ name: "lib", userUnit: 0.001, dbUnit: 1e-9, cells: [{ name: "mac", boxes: [{ layer: 68, datatype: 20, x1: 0, y1: 0, x2: 1000, y2: 1000 } as never] }] }));
  const m = macroLvsSchematic(sky, layout, parent(sky))!;
  assert.deepEqual(m.cells, ["mac"]);
  assert.equal(m.circuit.rawSubckts?.length, 0, "the model is left out");
  const job = buildSignoffJob("lvs-netgen", { pdk: sky, layout, circuit: parent(sky) });
  assert.deepEqual(job.macros, ["mac"]);
  assert.ok(job.hierarchical?.includes("mac"), "the macro's structure is kept whole");
  const sch = job.files.find((f) => f.name === "schematic.spice")!.text!;
  assert.match(sch, /^\.SUBCKT mac a en y\[0\] y\[1\] VPWR VGND/m);
  assert.match(sch, /^\.subckt sky130_fd_sc_hd__buf_1\b/im);
  assert.doesNotMatch(sch, /stand-in model/);
  assert.match(sch, /^XXM a en y0 y1 vdd 0 mac$/m);
  assert.ok(sch.indexOf(".SUBCKT mac") < sch.search(/^\.subckt top\b/m), "the macro's netlist comes before the cell's");
  // A model listing the ports in another order: the decks get the nets in the CDL's order.
  const turned = (model: string, nets: string[]): Circuit => {
    const c = parent(sky);
    return { ...c, rawSubckts: [model], instances: c.instances.map((x) => ((x as { id: string }).id === "XM" ? { ...x, nets } : x)) } as Circuit;
  };
  const other = turned(".subckt mac VPWR VGND y_1 y_0 en a\n* stand-in model\n.ends mac\n", ["vdd", "0", "y1", "y0", "en", "a"]);
  const sch2 = buildSignoffJob("lvs-netgen", { pdk: sky, layout, circuit: other }).files.find((f) => f.name === "schematic.spice")!.text!;
  assert.match(sch2, /^XXM a en y0 y1 vdd 0 mac$/m);
  assert.throws(() => macroLvsSchematic(sky, layout, turned(".subckt mac a en y_0 VPWR VGND\n.ends mac\n", ["a", "en", "y0", "vdd", "0"])), /y_1 missing from the block.*set_view/);
});

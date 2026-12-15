// Unit tests for chip finishing (core/pad-ring.ts, core/chip-ring.ts): the pad ring of the
// foundry's I/O cells around a core and the seal ring, on the IHP SG13G2 package. The foundry's
// GDS and netlist are replaced by stand-ins, so nothing here needs `npm run setup`; the real
// cells and decks run in test/signoff-engine.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { computeRatsnest, exportGds, generateLayoutFromCell, runDrc, runLvs, type Box, type LayoutCell } from "../core/layout.ts";
import { checkChipRing } from "../core/chip-ring.ts";
import { checkRouteWires, pinApproaches } from "../core/pad-ring-route.ts";
import { spacingBetween } from "../core/layout-types.ts";
import { provideFoundryGds } from "../core/foundry-cells.ts";
import { readGds, writeGds, type GdsCell } from "../core/gds.ts";
import { chipCore, chipFinishing, chipPadRequests, coreSupplies, domainPadKind, generatePadRing, padRingCircuit, padRingCoreBox, padRingDieProblem, padRingSizing, readSubckts, removePadRing, sealRingDepth, sealRingGds, suggestPads, type PadRequest } from "../core/pad-ring.ts";
import { addPin, addRectangle } from "../core/layout-edit.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { abstractLef, buildSignoffJob, cellTopBox, klayoutLvsSchematicNetlist, lvsBlackBoxes, lvsSchematicNetlist, readSignoffRun, signoffFoundryCells, type SignoffJob, type SignoffRun } from "../core/signoff.ts";
import { runTapeoutPrecheck, SHUTTLE_TEMPLATES } from "../core/digital-flow.ts";
import { emptyCell } from "../core/tcl-magic.ts";
import { addFill } from "../core/fill.ts";
import { densityReport } from "../core/density.ts";
import { buildTapeoutBundle, padRingChipSpice } from "../core/tapeout.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postLayout, readProjectDir, runCli, writeProjectDir } from "../tools/cli.ts";
import { patchProject, patchSchematic, type PatchOp } from "../core/agent-ops.ts";
import { layoutCircuit, toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";
import { circuitOf, mos } from "./layout-fixtures.ts";

const ihp = loadPdk("ihp-sg13g2");
const pr = ihp.layout!.padRing!;

// Stand-ins for the foundry's files: each declared cell a box of its outline, and a netlist
// with every pad subcircuit (one calling a helper over a continuation line, as the CDL does).
function standIns(pdk: Pdk): void {
  const cells: GdsCell[] = Object.values(pdk.layout!.cells!).map((c) => ({ name: c.structure, boxes: [{ layer: 189, datatype: 0, x1: c.bbox[0], y1: c.bbox[1], x2: c.bbox[2], y2: c.bbox[3] }] }));
  provideFoundryGds(pdk.id, "cells/sg13g2_io.gds", writeGds({ name: "standin", userUnit: 0.001, dbUnit: 1e-9, cells }));
  const subckts = Object.values(pdk.layout!.padRing!.kinds).map((k) => {
    const s = pdk.layout!.cells![k.cell].structure;
    const body = k.core?.length ? [`XI0 ${k.core[0]} ${k.bond}`, `+ iovdd iovss / helper_cell`] : [`R0 ${k.ports[0]} ${k.ports[1]} 1k`];
    return [`.SUBCKT ${s} ${k.ports.join(" ")}`, "*.PININFO x:B", ...body, ".ENDS"].join("\n");
  });
  const cdl = ["* stand-in", ...subckts, ".SUBCKT helper_cell a b c d", "R1 a b 1k", ".ENDS", ".SUBCKT unused_cell a", ".ENDS"].join("\n\n");
  provideFoundryGds(pdk.id, pdk.layout!.padRing!.netlist!, new TextEncoder().encode(cdl));
  // The LEF: each black-box cell's pins, and an obstruction over its top metals (as IHP's has).
  const lef = pdk.layout!.lvsBlackBox!.cells.map((id) => {
    const c = pdk.layout!.cells![id];
    const pins = (c.pins ?? []).map((p) => [`  PIN ${p.name}`, "    PORT", "      LAYER Metal3 ;", `        RECT ${p.box.map((v) => v / 1000).join(" ")} ;`, "    END", `  END ${p.name}`].join("\n"));
    return [`MACRO ${c.structure}`, "  CLASS PAD ;", ...pins, "  OBS", "    LAYER TopMetal1 ;", `      RECT ${c.bbox.map((v) => v / 1000).join(" ")} ;`, "  END", `END ${c.structure}`].join("\n");
  });
  provideFoundryGds(pdk.id, pdk.layout!.lvsBlackBox!.lef, new TextEncoder().encode(["VERSION 5.7 ;", ...lef, "END LIBRARY", ""].join("\n")));
}
standIns(ihp);

function inverter(pdk: Pdk) {
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  return { circuit, core: generateLayoutFromCell(circuit, { pdk }) };
}
const { circuit, core } = inverter(ihp);
/**
 * The inverter's pad plan the reports in test/fixtures/signoff were captured on (Magic, Netgen and
 * KLayout runs name its pads and corners): its pads on the north side, the I/O supplies south and east.
 */
const capturedPlan: PadRequest[] = [
  { kind: "analog", net: "out", side: "N" },
  { kind: "analog", net: "in", side: "N" },
  { kind: "vdd", side: "N" },
  { kind: "vss", side: "N" },
  { kind: "iovdd", side: "S" },
  { kind: "iovss", side: "E" },
];
/** The packages with no pad library: the refusal path. */
const withoutPads = listPdkIds().map((id) => loadPdk(id)).filter((p) => !p.layout?.padRing);
const cellWidthOf = (kind: string) => ihp.layout!.cells![pr.kinds[kind].cell].bbox[2] - ihp.layout!.cells![pr.kinds[kind].cell].bbox[0];
const area = (b: Box) => (b.x2 - b.x1) * (b.y2 - b.y1);
const strictly = (a: Box, b: Box) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;

test("each package says whether it can draw a pad ring and a seal ring, and what to do when not", () => {
  const info = chipFinishing(ihp);
  assert.equal(info.padRing, true);
  assert.equal(info.sealRing, true);
  assert.equal(info.library, "sg13g2_io");
  assert.deepEqual(info.required, ["vdd", "vss", "iovdd", "iovss"]);
  assert.ok(info.kinds.some((k) => k.role === "signal" && k.core.length));
  assert.deepEqual(withoutPads.map((p) => p.id), ["gf180mcu"]);
  for (const pdk of withoutPads) {
    const id = pdk.id;
    const f = chipFinishing(pdk);
    assert.equal(f.padRing, false, id);
    assert.ok(f.padRingNote && f.padRingNote.length > 60 && /shuttle|layout\.padRing/.test(f.padRingNote), `${id}: ${f.padRingNote}`);
    assert.ok(f.sealRingNote && /seal ring/.test(f.sealRingNote), id);
    const c = inverter(pdk).core;
    assert.throws(() => generatePadRing(c, pdk, { pads: [{ kind: "analog", side: "S", net: "in" }] }), (e: Error) => e.message === f.padRingNote);
  }
});

test("every ring cell of the IHP package is declared, with pins on the core side and its netlist named", () => {
  const cells = ihp.layout!.cells!;
  for (const id of [pr.corner, ...pr.fillers, ...Object.values(pr.kinds).map((k) => k.cell)]) assert.ok(cells[id], id);
  for (const [id, k] of Object.entries(pr.kinds)) {
    const decl = cells[k.cell];
    assert.equal(decl.bbox[3], pr.depth, `${id}: as deep as the ring`);
    for (const pin of [...(k.core ?? []), ...(k.tie ? [k.tie] : [])]) assert.ok(decl.pins.some((p) => p.name === pin && p.box[3] >= pr.depth - 5000), `${id}: pin ${pin} on the core side`);
    assert.ok(decl.pins.some((p) => p.name === k.bond && p.box[1] === 0), `${id}: bond pin ${k.bond} on the bond edge`);
  }
  assert.ok(pr.netlist?.endsWith(".cdl"));
  // Each file of foundry cells that setup writes keeps exactly the structures the package declares in it.
  const kept = ihp.sources.filter((s) => s.dest === "tech/cells").flatMap((s) => (s.subset ?? []).map((sub) => [`cells/${sub.to}`, [...sub.structures].sort()] as const));
  assert.ok(kept.length >= 1);
  for (const [file, structures] of kept)
    assert.deepEqual(structures, Object.values(cells).filter((c) => c.file === file).map((c) => c.structure).sort(), `setup keeps exactly the declared cells of ${file}`);
  assert.equal(kept.reduce((n, [, s]) => n + s.length, 0), Object.keys(cells).length, "every declared cell comes from a file setup writes");
});

test("a suggested pad plan gives every signal port a pad and the ring its supplies", () => {
  const pads = suggestPads(core, ihp);
  const signals = pads.filter((p) => pr.kinds[p.kind].role === "signal").map((p) => p.net).sort();
  assert.deepEqual(signals, core.ports.filter((p) => p !== "vdd" && p !== "0").sort());
  for (const req of pr.required!) assert.ok(pads.some((p) => p.kind === req), req);
});

test("a suggested pad plan puts a port on a macro's input on a digital input pad and one on its output on a digital output pad", () => {
  // The inverter's core with a stand-in macro placed on its nets: in drives the macro's a, out is the macro's y.
  const macro: LayoutCell = { ...core, name: "m", shapes: [], pins: [], refs: [], library: {}, devices: [], terminals: [], foundry: { cell: "m", file: "macros/m/m.gds", structure: "m", label: "m", macro: { contentHash: "0", cdl: "macros/m/m.cdl", powerNet: "VDD", groundNet: "VSS", pinDirections: { a: "input", y: "output" } } } } as LayoutCell;
  const withMacro = (nets: Record<string, string>): LayoutCell => ({ ...core, refs: [{ id: "XM", cell: "m", x: 0, y: 0, nets }], library: { m: macro } });
  const kinds = (c: LayoutCell) => Object.fromEntries(suggestPads(c, ihp).filter((p) => p.net).map((p) => [p.net, p.kind]));
  assert.deepEqual(kinds(core), { in: "analog", out: "analog" }, "no macro: analog pads");
  const k = kinds(withMacro({ a: "in", y: "out" }));
  assert.equal(pr.kinds[k.in].label, "Digital input");
  assert.equal(pr.kinds[k.out].label, "Digital output 4 mA");
  // A net the macro drives is an output, even where it also feeds another macro input.
  assert.deepEqual(kinds(withMacro({ a: "out", y: "out" })), { in: "analog", out: k.out });
  // A macro input that a transistor's drain is on (the inverter's out) keeps its analog pad: an input pad would drive it too.
  assert.deepEqual(kinds(withMacro({ a: "out" })), { in: "analog", out: "analog" });
});

test("a core pin between two wide risers gets out when they run beside its way out for less than the wide-metal rule's run length (IHP Mn.e)", () => {
  const rules = core.rules;
  const ws = rules.wideSpacing!.find((r) => r.layer === "MET2" && r.runLength)!;
  assert.ok(ws && ws.value > rules.minSpacing.MET2!, "IHP's Mn.e: wider spacing past 1 µm of parallel run");
  // A pin at the north edge, 395 nm wide (a wide wire as the ring draws it), with a riser of
  // another net (400 nm, wide) at the plain minimum spacing beside it, ending 195 nm below the edge.
  const top = 20000, space = rules.minSpacing.MET2!;
  const cell = (riserTop: number, pinBottom: number): LayoutCell => ({
    ...core,
    shapes: [
      { id: "a", layer: "MET2", net: "a", x1: 10000, y1: 0, x2: 10395, y2: top },
      { id: "b", layer: "MET2", net: "b", x1: 10395 + space, y1: 0, x2: 10395 + space + 400, y2: riserTop },
      { id: "B", layer: "BOUNDARY", x1: 0, y1: 0, x2: 30000, y2: top, role: "cell" },
    ],
    pins: [{ name: "a", net: "a", layer: "MET2", x1: 10000, y1: pinBottom, x2: 10395, y2: top }],
    refs: [],
    library: {},
    devices: [],
    terminals: [],
    bbox: { x1: 0, y1: 0, x2: 30000, y2: top },
  });
  const short = cell(top - 195, top - 395);
  assert.deepEqual(spacingBetween(rules, "MET2", short.shapes[0], short.shapes[1]), ws.value, "a halo keeps the wide spacing");
  assert.equal(spacingBetween(rules, "MET2", short.pins[0], short.shapes[1], { parallelRun: true }), space, "side by side for 0.2 µm: the plain minimum");
  assert.ok(pinApproaches(short, pr.route.width).get("a")!.includes("N"));
  // The ring's last piece, from the pin out past the edge.
  const stub = (c: LayoutCell) => [{ layer: "MET2" as const, net: "a", box: { x1: 10000, x2: 10395, y1: c.pins[0].y1, y2: top + 10000 } }];
  const at = { x: 0, y: 0 };
  assert.doesNotThrow(() => checkRouteWires(stub(short), short, at, short.bbox, rules, "the pad ring"));
  // Beside it for 2 µm: the wide spacing applies, and the way out is refused.
  const long = cell(top, top - 2000);
  assert.ok(!pinApproaches(long, pr.route.width).get("a")!.includes("N"));
  assert.throws(() => checkRouteWires(stub(long), long, at, long.bbox, rules, "the pad ring"), /would touch the core's Metal 2 of net b/);
});

test("a core with a second supply domain gets its own pad for it; one domain stays as it was", () => {
  // The inverter's core with an analog supply avdd beside vdd, brought out as a pin.
  const box = { x1: 7400, y1: -400, x2: 7800, y2: 0 };
  const two = addPin(addRectangle(core, "MET2", box, { net: "avdd" }).layout, { name: "avdd", layer: "MET2", ...box });
  assert.deepEqual(coreSupplies(core), { supply: "vdd", ground: "0", supplies: ["vdd"], grounds: ["0"] });
  assert.deepEqual(coreSupplies(two), { supply: "vdd", ground: "0", supplies: ["vdd", "avdd"], grounds: ["0"] });
  // Named domains win over the guess; the rail is the first named; a net the core lacks is dropped.
  assert.deepEqual(coreSupplies(two, { supplies: ["avdd", "vdd", "nowhere"] }), { supply: "avdd", ground: "0", supplies: ["avdd", "vdd"], grounds: ["0"] });
  assert.equal(domainPadKind(ihp), "analog");

  const pads = suggestPads(two, ihp);
  const avdd = pads.find((p) => p.net === "avdd")!;
  assert.equal(pr.kinds[avdd.kind].role, "core-supply");
  assert.equal(pads.filter((p) => pr.kinds[p.kind].role === "core-supply").length, 2);
  const { layout, notes } = generatePadRing(two, ihp, { pads });
  const chip = layout.chip!;
  assert.ok(notes.some((n) => /avdd is a supply domain of its own: the ring's core rail carries vdd/.test(n)), notes.join("\n"));
  // The avdd pad is the domain pad kind, wired to the avdd core pin; vdd stays on the ring's rail.
  assert.deepEqual(chip.domains!.map((d) => [d.net, d.role, d.rail, d.pads.length]), [["vdd", "supply", true, 1], ["avdd", "supply", false, 1], ["0", "ground", true, 1]]);
  const avddPad = chip.pads.find((p) => p.id === chip.domains![1].pads[0])!;
  assert.equal(avddPad.kind, "analog");
  assert.ok(Object.values(avddPad.nets).includes("avdd"));
  assert.equal(chip.supply, "vdd");
  assert.deepEqual(checkChipRing(layout), []);
  assert.deepEqual(runDrc(layout).map((v) => v.message), []);
  // A ring of one domain is unchanged: no domain list, and a supply pad naming the rail is a plain supply pad.
  const one = generatePadRing(core, ihp, { pads: suggestPads(core, ihp) });
  assert.equal(one.layout.chip!.domains, undefined);
  const named = generatePadRing(core, ihp, { pads: suggestPads(core, ihp).map((p) => (p.kind === "vdd" ? { ...p, net: "vdd" } : p)) });
  assert.deepEqual(named.layout.chip!.pads.map((p) => [p.kind, p.nets]), one.layout.chip!.pads.map((p) => [p.kind, p.nets]));
  // A domain with no pad is named in the notes; a pad on a net that is no domain, or a package with no pad for a second domain, is refused with what to do.
  const missing = generatePadRing(two, ihp, { pads: pads.filter((p) => p.net !== "avdd") });
  assert.ok(missing.notes.some((n) => /supply domain avdd has no pad: add a core supply pad serving avdd/.test(n)), missing.notes.join("\n"));
  assert.throws(() => generatePadRing(two, ihp, { pads: pads.map((p) => (p.net === "avdd" ? { ...p, net: "in" } : p)) }), /serves "in", which is not one of the core's supply domains \(vdd, avdd\)/);
  const noDomainPad: Pdk = structuredClone(ihp);
  for (const k of Object.values(noDomainPad.layout!.padRing!.kinds)) if (/analog/i.test(k.label)) k.label = "Pass-through";
  delete noDomainPad.layout!.padRing!.domainPad;
  assert.equal(domainPadKind(noDomainPad), undefined);
  assert.throws(() => generatePadRing(two, noDomainPad, { pads: pads.map((p) => (p.net && pr.kinds[p.kind].role === "signal" ? { ...p, kind: "input" } : p)) }), /declares no pad to bring a second domain in on its own.*domainPad/);
});

test("the ring closes around the core: corners, pads and fillers abut on every side, the core is wired to its pads, and the built-in checks pass", () => {
  const pads = suggestPads(core, ihp);
  const { layout, die, notes } = generatePadRing(core, ihp, { pads });
  assert.deepEqual(notes, []);
  assert.equal(layout.name, `${core.name}_chip`);
  assert.deepEqual(layout.bbox, die);
  assert.equal((die.x2 - die.x1 - 2 * (pr.edge + pr.depth)) % pr.site, 0);
  assert.equal((die.y2 - die.y1 - 2 * (pr.edge + pr.depth)) % pr.site, 0);
  assert.ok(layout.shapes.some((s) => s.layer === "BOUNDARY" && s.x1 === die.x1 && s.x2 === die.x2), "the die is the chip's boundary");
  // Ring cells fill the band between the edge and the core side of the ring exactly, without overlap.
  const ringRefs = (layout.refs ?? []).filter((r) => /^(CORNER|FILL|PAD)_/.test(r.id));
  const boxes = ringRefs.map((r) => {
    const def = layout.library![r.cell];
    const b = def.bbox;
    const pts = [[b.x1, b.y1], [b.x2, b.y2]].map(([x, y]) => {
      const rx = r.rot === 90 ? -y : r.rot === 180 ? -x : r.rot === 270 ? y : x;
      const ry = r.rot === 90 ? x : r.rot === 180 ? -y : r.rot === 270 ? -x : y;
      return [rx + r.x, ry + r.y];
    });
    return { x1: Math.min(pts[0][0], pts[1][0]), y1: Math.min(pts[0][1], pts[1][1]), x2: Math.max(pts[0][0], pts[1][0]), y2: Math.max(pts[0][1], pts[1][1]) };
  });
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) assert.ok(!strictly(boxes[i], boxes[j]), `${ringRefs[i].id} overlaps ${ringRefs[j].id}`);
  const e = pr.edge, d = pr.depth, W = die.x2 - die.x1, H = die.y2 - die.y1;
  const band = (W - 2 * e) * (H - 2 * e) - (W - 2 * e - 2 * d) * (H - 2 * e - 2 * d);
  assert.equal(boxes.reduce((a, b) => a + area(b), 0), band, "the ring is closed");
  assert.equal(ringRefs.filter((r) => r.id.startsWith("CORNER_")).length, 4);
  // Pads, bond pads, seal ring, core.
  assert.equal(layout.chip!.pads.length, pads.length);
  assert.equal((layout.refs ?? []).filter((r) => r.id.startsWith("BOND_")).length, pads.length);
  assert.ok(layout.refs!.some((r) => r.id === "SEALRING" && layout.library![r.cell].foundry?.drawn));
  assert.equal(chipCore(layout).name, core.name);
  assert.deepEqual([...layout.ports].sort(), ["0", "in", "iovdd", "iovss", "out", "vdd"]);
  // Nothing of the ring is drawn over the core but the last piece into each pin.
  const coreRef = layout.refs!.find((r) => r.id === "CORE")!;
  const cb = { x1: core.bbox.x1 + coreRef.x, y1: core.bbox.y1 + coreRef.y, x2: core.bbox.x2 + coreRef.x, y2: core.bbox.y2 + coreRef.y };
  for (const s of layout.shapes.filter((s) => s.role === "route" && strictly(s, cb))) assert.ok(core.pins.some((p) => p.layer === s.layer && p.net === s.net), `${s.layer} ${s.net} over the core`);
  assert.deepEqual(runDrc(layout).map((v) => v.message), [], "built-in DRC");
  const lvs = runLvs(circuit, layout, { pdk: ihp });
  assert.equal(lvs.clean, true, lvs.summary);
  assert.deepEqual(checkChipRing(layout), []);
  // The pad cells join their bond pad to their core-side pin: nothing is left unrouted.
  assert.deepEqual(computeRatsnest(layout).map((r) => r.net), [], "ratsnest");
  assert.equal(removePadRing(layout).name, core.name);
});

test("a long, thin core gets a die no wider than its routing needs: each side's channel holds that side's tracks, and the chip routes and checks clean", () => {
  // Five transistors in a row, eight signal ports on the north edge, in a block 400 × 60 µm with room around them.
  const row = circuitOf(ihp, "longrow", [0, 1, 2, 3, 4].map((i) => mos(ihp, `M${i}`, "nmos", { d: `d${i}`, g: i % 2 ? `d${i - 1}` : `g${i}`, s: "0", b: "0" }, 2)).concat([mos(ihp, "MP", "pmos", { d: "d0", g: "g0", s: "vdd", b: "vdd" }, 2)]), ["g0", "d0", "d1", "g2", "d2", "d3", "g4", "d4", "vdd", "0"]);
  const drawn = generateLayoutFromCell(row, { pdk: ihp });
  const b = drawn.bbox, cx = (b.x1 + b.x2) / 2;
  const outline = { x1: cx - 200_000, y1: b.y2 - 60_000, x2: cx + 200_000, y2: b.y2 };
  const long: LayoutCell = { ...drawn, bbox: outline, shapes: drawn.shapes.map((s) => (s.layer === "BOUNDARY" ? { ...s, ...outline } : s)) };
  // The signal pads spread over the sides their pins can be reached from (no pin faces south); the supplies on the south side.
  const approaches = pinApproaches(long, pr.route.width);
  const order: PadRequest["side"][] = ["N", "E", "W"];
  let n = 0;
  const pads = suggestPads(long, ihp).map((p): PadRequest => (pr.kinds[p.kind].role === "signal" ? { ...p, side: order[n++ % 3] } : { ...p, side: "S" }));
  for (const p of pads.filter((x) => x.net)) assert.ok(approaches.get(p.net!)!.includes("N"), `${p.net} leaves the core northward`);
  const sizing = padRingSizing(long, ihp, pads);
  // Tracks: one beside its pads' side for every connection, and one beside the north edge for each that turns the corner to
  // it; the supply pads' ties reach their rails from the south.
  const signals = pads.filter((p) => pr.kinds[p.kind].role === "signal");
  const ties = pads.filter((p) => pr.kinds[p.kind].tie).length;
  assert.deepEqual(sizing.tracks, { S: ties, E: signals.filter((p) => p.side === "E").length, N: signals.length, W: signals.filter((p) => p.side === "W").length });
  for (const s of ["S", "E", "N", "W"] as const) assert.ok(sizing.channel[s] >= pr.route.margin + sizing.tracks[s] * sizing.pitch, `${s}: room for its tracks`);
  assert.ok(sizing.channel.N > sizing.channel.E && sizing.channel.E > sizing.channel.S, "a side's channel follows what it carries");
  // The die: the core and its own channels decide the width (the pads would fit a narrower one), and the blanket channel
  // the ring used to keep on every side (every connection's track, twice the margin) would make it wider.
  const coreW = outline.x2 - outline.x1, inside = 2 * pr.depth - sizing.lo.S - sizing.lo.N;
  const roundUp = (v: number) => Math.ceil(v / pr.site) * pr.site;
  assert.equal(sizing.minDie.width, roundUp(coreW + sizing.channel.W + sizing.channel.E + inside) + sizing.frame);
  assert.ok(sizing.minDie.width - sizing.frame > Math.max(sizing.need.S, sizing.need.N), "the width is the core's, not the pads'");
  const hooks = pads.reduce((a, p) => a + (pr.kinds[p.kind].core?.length ?? 0) + (pr.kinds[p.kind].tie ? 1 : 0), 0);
  const blanket = 2 * pr.route.margin + (hooks + 1) * sizing.pitch;
  assert.ok(sizing.minDie.width + 40_000 <= roundUp(coreW + 2 * blanket + inside) + sizing.frame, `${sizing.minDie.width} against ${roundUp(coreW + 2 * blanket + inside) + sizing.frame}`);
  assert.match(padRingDieProblem(ihp, sizing, { width: sizing.minDie.width - pr.site, height: sizing.minDie.height })!, /too small.*at least/);

  const { layout, die } = generatePadRing(long, ihp, { pads });
  assert.deepEqual({ width: die.x2, height: die.y2 }, sizing.minDie);
  // Each side of the core keeps its channel to the ring.
  const coreRef = layout.refs!.find((r) => r.id === "CORE")!;
  const at = { x1: outline.x1 + coreRef.x, y1: outline.y1 + coreRef.y, x2: outline.x2 + coreRef.x, y2: outline.y2 + coreRef.y };
  assert.deepEqual(at, padRingCoreBox(sizing, sizing.minDie, outline));
  const ring = pr.edge + pr.depth;
  assert.ok(at.x1 - ring >= sizing.channel.W && die.x2 - ring - at.x2 >= sizing.channel.E && at.y1 - ring >= sizing.channel.S && die.y2 - ring - at.y2 >= sizing.channel.N);
  assert.deepEqual(runDrc(layout).map((v) => v.message), [], "built-in DRC");
  const lvs = runLvs(row, layout, { pdk: ihp });
  assert.equal(lvs.clean, true, lvs.summary);
  assert.deepEqual(checkChipRing(layout), []);
  assert.deepEqual(computeRatsnest(layout).map((r) => r.net), [], "ratsnest");
});

test("a many-port core's suggested pads spread round the die for the smallest die that routes, each side in its pins' order, and the chip checks clean", () => {
  // Eight transistors, sixteen signal ports, every pin brought out on the generated block's north edge.
  const ports = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((i) => [`g${i}`, `d${i}`]);
  const many = circuitOf(ihp, "many", [...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => mos(ihp, `M${i}`, "nmos", { d: `d${i}`, g: `g${i}`, s: "0", b: "0" }, 2)), mos(ihp, "MP", "pmos", { d: "d0", g: "g0", s: "vdd", b: "vdd" }, 2)], [...ports, "vdd", "0"]);
  const block = generateLayoutFromCell(many, { pdk: ihp });
  const approaches = pinApproaches(block, pr.route.width);
  for (const p of ports) assert.equal(approaches.get(p)![0], "N", `${p}'s pin faces north`);
  const pinX = (net: string) => { const q = block.pins.find((x) => x.net === net)!; return (q.x1 + q.x2) / 2; };
  // A tall outline over the same block: its pins sit far from the south edge.
  const outline = { ...block.bbox, y1: block.bbox.y2 - 400_000 };
  const tall: LayoutCell = { ...block, bbox: outline, shapes: block.shapes.map((s) => (s.layer === "BOUNDARY" ? { ...s, ...outline } : s)) };
  for (const [what, core, circuit] of [["the block", block, many], ["the tall block", tall, many]] as const) {
    const pads = suggestPads(core, ihp);
    assert.deepEqual(suggestPads(core, ihp), pads, `${what}: the same plan every time`);
    assert.deepEqual(pads.filter((p) => pr.kinds[p.kind].role === "signal").map((p) => p.net).sort(), [...ports].sort(), `${what}: a pad per port`);
    for (const req of pr.required!) assert.ok(pads.some((p) => p.kind === req), `${what}: ${req}`);
    // Against every pad on the side its pin faces (the plan before): the longer side not much more than
    // half as long, and a smaller die.
    const home = (net: string) => pinApproaches(core, pr.route.width).get(net)![0];
    const oneSided = pads.map((p): PadRequest => (pr.kinds[p.kind].role === "signal" ? { ...p, side: home(p.net!) } : p.kind === "vdd" ? { ...p, side: home("vdd") } : p.kind === "vss" ? { ...p, side: home("0") } : p));
    const before = padRingSizing(core, ihp, oneSided).minDie, after = padRingSizing(core, ihp, pads).minDie;
    const sizes = `${what}: ${after.width} × ${after.height} against ${before.width} × ${before.height}`;
    assert.ok(Math.max(after.width, after.height) <= 0.6 * Math.max(before.width, before.height), sizes);
    assert.ok(after.width * after.height < 0.8 * before.width * before.height, sizes);
    for (const side of ["S", "E", "N", "W"] as const) assert.ok(pads.filter((p) => p.side === side).length >= 4, `${what}: pads on every side`);
    // Round the die clockwise, the pads keep their pins' order round the core, so no two connections
    // cross: left to right on the north and south sides; on the west side, bottom to top, the pins from
    // the north edge's left end in; on the east side, top to bottom, on toward its right end.
    for (const side of ["S", "N"] as const) {
      const xs = pads.filter((p) => p.side === side && p.net).map((p) => pinX(p.net!));
      assert.deepEqual(xs, [...xs].sort((a, b) => a - b), `${what}: the ${side} side in its pins' order`);
    }
    const east = pads.filter((p) => p.side === "E" && p.net).map((p) => pinX(p.net!)), west = pads.filter((p) => p.side === "W" && p.net).map((p) => pinX(p.net!));
    assert.deepEqual(east, [...east].sort((a, b) => b - a), `${what}: the east side, bottom to top, the pins right to left`);
    assert.deepEqual(west, [...west].sort((a, b) => a - b), `${what}: the west side, bottom to top, the pins left to right`);
    const { layout, die } = generatePadRing(core, ihp, { pads });
    assert.deepEqual({ width: die.x2, height: die.y2 }, after);
    // Nothing of the ring runs across the sides' tracks on their own layer: a north or south pad's
    // drop to its track (on IHP's pad pin metal, Metal4, the tracks' own) goes a metal below.
    const H = pr.route.horizontal;
    const cref = layout.refs!.find((r) => r.id === "CORE")!;
    const coreS = core.bbox.y1 + cref.y, coreN = core.bbox.y2 + cref.y, innerS = die.y1 + pr.edge + pr.depth, innerN = die.y2 - pr.edge - pr.depth;
    const inChannel = (s: Box) => (s.y1 >= coreN && s.y2 <= innerN) || (s.y1 >= innerS && s.y2 <= coreS);
    const across = layout.shapes.filter((s) => s.layer === H && s.y2 - s.y1 > Math.max(s.x2 - s.x1, 4 * pr.route.width) && inChannel(s));
    assert.deepEqual(across.map((s) => `${s.net} ${s.x1},${s.y1} ${s.x2},${s.y2}`), [], `${what}: no drop on ${H}`);
    assert.deepEqual(runDrc(layout).map((v) => v.message), [], `${what}: built-in DRC`);
    const lvs = runLvs(circuit, layout, { pdk: ihp });
    assert.equal(lvs.clean, true, `${what}: ${lvs.summary}`);
    assert.deepEqual(checkChipRing(layout), [], what);
    assert.deepEqual(computeRatsnest(layout).map((r) => r.net), [], `${what}: ratsnest`);
  }
  // Signal pads on the tall block's east and west sides, turning the corner to its north edge.
  const turning = suggestPads(tall, ihp).filter((p) => p.net && (p.side === "E" || p.side === "W"));
  assert.ok(turning.length >= 4 && turning.every((p) => pinApproaches(tall, pr.route.width).get(p.net!)![0] === "N"), JSON.stringify(turning));
  // A pad the user places stays where it is put.
  const mine: PadRequest[] = suggestPads(block, ihp).map((p) => (p.net === "g0" ? { ...p, side: "N" } : p));
  assert.equal(chipPadRequests(generatePadRing(block, ihp, { pads: mine }).layout, ihp).find((p) => p.net === "g0")!.side, "N");
});

test("a south pad whose run crosses the pins of connections turning in from the east still routes: the one left without a track goes first", () => {
  // A 5T OTA in two rows with its inner nets brought out too: six pins along the south edge of a
  // 16 µm core, three on south pads and two turning in from the east. Taking the nearest track in
  // the planner's order walled in the east pad's run to x; routed first, it finds one.
  const ops: PatchOp[] = [
    ...["inp", "inn", "vb"].map((n): PatchOp => ({ op: "add_part", kind: "pin", name: n, props: { dir: "in" }, connections: { p: n } })),
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" }, connections: { p: "out" } },
    { op: "add_device", name: "M1", device: "sg13_lv_nmos", params: { w: 2, l: 0.5 }, connections: { d: "x", g: "inp", s: "tail", b: "0" } },
    { op: "add_device", name: "M2", device: "sg13_lv_nmos", params: { w: 2, l: 0.5 }, connections: { d: "out", g: "inn", s: "tail", b: "0" } },
    { op: "add_device", name: "M3", device: "sg13_lv_pmos", params: { w: 4, l: 0.5 }, connections: { d: "x", g: "x", s: "vdd", b: "vdd" } },
    { op: "add_device", name: "M4", device: "sg13_lv_pmos", params: { w: 4, l: 0.5 }, connections: { d: "out", g: "x", s: "vdd", b: "vdd" } },
    { op: "add_device", name: "M5", device: "sg13_lv_nmos", params: { w: 4, l: 0.5 }, connections: { d: "tail", g: "vb", s: "0", b: "0" } },
  ];
  const made = patchProject({ format: "latchworks.project/0", name: "ota", pdk: { id: ihp.id, version: ihp.version }, corner: ihp.simulator.ngspice.defaultCorner, cells: [] }, "ota", ops, ihp);
  assert.equal(made.ok, true, made.errors.join("; "));
  const ota = layoutCircuit(made.project.cells[0], { pdk: ihp, project: made.project }).circuit;
  const rows = generateLayoutFromCell(ota, { pdk: ihp }, { floorplan: "2d-rows" });
  const pads = suggestPads(rows, ihp);
  assert.ok(pads.some((p) => p.side === "E" && p.net === "x") && pads.some((p) => p.side === "S" && p.net === "tail"), `the plan this is about: ${pads.map((p) => `${p.side}:${p.net ?? p.kind}`).join(" ")}`);
  const { layout } = generatePadRing(rows, ihp, { pads });
  assert.deepEqual(runDrc(layout).map((v) => v.message), [], "built-in DRC");
  const lvs = runLvs(ota, layout, { pdk: ihp });
  assert.equal(lvs.clean, true, lvs.summary);
  assert.deepEqual(checkChipRing(layout), []);
});

test("past forty pads the suggestion still spreads them evenly round the die, and the ring routes", () => {
  const n = 22, ports = [...Array(n).keys()].flatMap((i) => [`g${i}`, `d${i}`]);
  const wide = circuitOf(ihp, "wide", [...[...Array(n).keys()].map((i) => mos(ihp, `M${i}`, "nmos", { d: `d${i}`, g: `g${i}`, s: "0", b: "0" }, 2)), mos(ihp, "MP", "pmos", { d: "d0", g: "g0", s: "vdd", b: "vdd" }, 2)], [...ports, "vdd", "0"]);
  const block = generateLayoutFromCell(wide, { pdk: ihp });
  const pads = suggestPads(block, ihp);
  assert.deepEqual(suggestPads(block, ihp), pads, "the same plan every time");
  const counts = (["S", "E", "N", "W"] as const).map((side) => pads.filter((p) => p.side === side).length);
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 2, counts.join(" "));
  const { layout, die } = generatePadRing(block, ihp, { pads });
  assert.ok(Math.abs(die.x2 - die.y2) <= 2 * cellWidthOf("analog"), `${die.x2} × ${die.y2}`);
  // As small a die as trying every cut gives.
  const every = padRingSizing(block, ihp, suggestPads(block, ihp, { exhaustive: true })).minDie;
  const ours = padRingSizing(block, ihp, pads).minDie;
  assert.deepEqual([Math.max(ours.width, ours.height), ours.width * ours.height], [Math.max(every.width, every.height), every.width * every.height]);
  assert.deepEqual(checkChipRing(layout), []);
});

test("the ring check finds a pad left unwired and two nets joined", () => {
  const { layout } = generatePadRing(core, ihp, { pads: suggestPads(core, ihp) });
  // The last piece into the core's `in` pin, gone.
  const coreRef = layout.refs!.find((r) => r.id === "CORE")!;
  const pin = core.pins.find((p) => p.net === "in")!;
  const at = { x1: pin.x1 + coreRef.x, y1: pin.y1 + coreRef.y, x2: pin.x2 + coreRef.x, y2: pin.y2 + coreRef.y };
  const open: LayoutCell = { ...layout, shapes: layout.shapes.filter((s) => !(s.net === "in" && s.layer === pin.layer && strictly(s, at))) };
  const problems = checkChipRing(open);
  assert.ok(problems.some((p) => p.kind === "open" && p.nets[0] === "in" && /Generate the pad ring again/.test(p.message)), JSON.stringify(problems));
  const lvs = runLvs(circuit, open, { pdk: ihp });
  assert.equal(lvs.clean, false);
  assert.match(lvs.summary, /Pad ring: 1 problem/);
  // A wire across the `in` and `out` tracks.
  const a = layout.shapes.find((s) => s.net === "in" && s.layer === pr.route.horizontal)!;
  const b = layout.shapes.find((s) => s.net === "out" && s.layer === pr.route.horizontal)!;
  const short: LayoutCell = { ...layout, shapes: [...layout.shapes, { id: "x", layer: a.layer, x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1), x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2) }] };
  assert.ok(checkChipRing(short).some((p) => p.kind === "short" && p.nets.includes("in") && p.nets.includes("out")));
});

test("pad plans that cannot be built are refused with what to do", () => {
  const ok: PadRequest[] = suggestPads(core, ihp);
  const fails: [PadRequest[], object, RegExp][] = [
    [[...ok, { kind: "bogus", side: "S" }], {}, /no pad kind "bogus".*Pick one of/],
    [ok.filter((p) => p.kind !== "iovss"), {}, /needs at least one I\/O ground.*Add one/],
    [[...ok, { kind: "input", side: "S" }], {}, /needs a core net on its pin "p2c"/],
    [[...ok, { kind: "input", side: "S", net: "nope" }], {}, /no port "nope".*Pick one of its ports/],
    [ok, { die: { width: 500_000, height: 500_000 } }, /too small.*at least/],
    [ok, { die: { width: 1_100_500, height: 1_100_000 } }, /multiple of 1 µm/],
  ];
  for (const [pads, opts, re] of fails) assert.throws(() => generatePadRing(core, ihp, { pads, ...opts }), re);
  // A core whose `in` pin can only be left downward: its pad cannot sit on the top side.
  const pin = core.pins.find((p) => p.net === "in")!;
  const blocked: LayoutCell = { ...core, shapes: [...core.shapes, { id: "blk", layer: pin.layer, x1: pin.x1, x2: pin.x2, y1: core.bbox.y2 - 600, y2: core.bbox.y2 - 300, net: "blk" }] };
  assert.throws(() => generatePadRing(blocked, ihp, { pads: ok.map((p) => (p.net === "in" ? { ...p, side: "N" as const } : p)) }), /can only be reached from the south.*Put that pad on the south/);
  assert.ok(suggestPads(blocked, ihp).some((p) => p.net === "in" && p.side === "S"), "the suggestion puts it below");
  assert.throws(() => generatePadRing(generatePadRing(core, ihp, { pads: ok }).layout, ihp, { pads: ok }), /already a chip.*Remove its pad ring first/);
  // A larger die is accepted as given, and more pads per side are spread along it.
  const big = generatePadRing(core, ihp, { pads: [...ok, { kind: "analog", side: "N", net: "in" }, { kind: "vdd", side: "W" }], die: { width: 1_100_000, height: 1_100_000 } });
  assert.deepEqual(big.die, { x1: 0, y1: 0, x2: 1_100_000, y2: 1_100_000 });
  assert.deepEqual(runDrc(big.layout).map((v) => v.message), []);
  assert.deepEqual(checkChipRing(big.layout), []);
});

test("the seal ring is drawn as the foundry's generator draws it: inside the die, the same at every corner, the die marked sealed", () => {
  const sr = ihp.layout!.sealRing!;
  const W = 1_000_000, H = 800_000;
  const cell = sealRingGds(sr, W, H, "seal");
  const boundary = cell.boxes!.filter((b) => b.layer === sr.boundary[0] && b.datatype === sr.boundary[1]);
  assert.deepEqual(boundary.map((b) => [b.x1, b.y1, b.x2, b.y2]), [[0, 0, W, H]]);
  for (const b of cell.boxes!) {
    assert.ok(b.x1 >= 0 && b.y1 >= 0 && b.x2 <= W && b.y2 <= H && b.x1 < b.x2 && b.y1 < b.y2, JSON.stringify(b));
    assert.ok([b.x1, b.y1, b.x2, b.y2].every((v) => v % 5 === 0), `on the 5 nm grid: ${JSON.stringify(b)}`);
  }
  // Turned half way, every layer lands on itself.
  const key = (l: number, d: number, x1: number, y1: number, x2: number, y2: number) => `${l}/${d}:${x1},${y1},${x2},${y2}`;
  const set = new Set(cell.boxes!.map((b) => key(b.layer, b.datatype, b.x1, b.y1, b.x2, b.y2)));
  for (const b of cell.boxes!) assert.ok(set.has(key(b.layer, b.datatype, W - b.x2, H - b.y2, W - b.x1, H - b.y1)), `symmetric: ${JSON.stringify(b)}`);
  // The metal band of every layer runs along each edge, 4.2 µm wide at 32.2 µm from it (the PCell's numbers).
  for (const m of sr.metals) {
    const bottom = cell.boxes!.find((b) => b.layer === m[0] && b.datatype === m[1] && b.y1 === 32_200 && b.y2 === 36_400 && b.x2 - b.x1 > W / 2);
    assert.ok(bottom, `${m.join("/")} along the bottom`);
  }
  for (const c of sr.cuts) assert.ok(cell.boxes!.some((b) => b.layer === c.gds[0] && b.x2 - b.x1 === c.width), `${c.gds.join("/")} cut line ${c.width} nm wide`);
  // Room for the bond pads between the seal ring and the pad cells.
  assert.ok(sealRingDepth(sr).side + 10_000 < pr.edge + pr.bondpad!.y, "the bond pads clear the seal ring");
});

test("the chip's GDS holds the foundry's cells, the bond pads and the seal ring; LVS gets the pads as the foundry's subcircuits", () => {
  const { layout } = generatePadRing(core, ihp, { pads: suggestPads(core, ihp) });
  for (const flatten of [false, true]) {
    const lib = readGds(exportGds(layout, { pdk: ihp, flatten }));
    const names = lib.cells.map((c) => c.name);
    for (const s of ["sg13g2_Corner", "sg13g2_IOPadAnalog", "sg13g2_IOPadVdd", "sg13g2_IOPadIOVss"]) assert.ok(names.includes(s), `${s} (flatten ${flatten})`);
    assert.ok(names.some((n) => /^sg13g2_io_bondpad_70x77$/.test(n)));
    assert.ok(names.some((n) => /^sealring_\d+x\d+$/.test(n)));
    const top = lib.cells.find((c) => c.name === layout.name)!;
    assert.ok(top.refs!.some((r) => r.cell === "sg13g2_Corner" && r.angle === 90), "the lower-right corner is the corner cell turned");
    assert.ok(top.texts!.some((t) => t.text === "in" && t.layer === 134), "the bond pads carry the chip's terminals on TopMetal2");
  }
  // The netlist: one call per pad on the ring's nets, and the foundry's subcircuits it uses (and only those).
  const chipCircuit = padRingCircuit(circuit, layout, ihp);
  assert.equal(chipCircuit.instances.length, circuit.instances.length + layout.chip!.pads.length);
  const spice = klayoutLvsSchematicNetlist(chipCircuit, ihp, layout.name, layout.ports);
  assert.match(spice, /^\.subckt sg13g2_IOPadVss vdd vss iovdd iovss$/m);
  assert.match(spice, /^XI0 pad pad iovdd iovss helper_cell$/m, "continuation lines joined, the CDL's `/` dropped");
  assert.match(spice, /^\.subckt helper_cell a b c d$/m);
  assert.doesNotMatch(spice, /unused_cell/);
  assert.match(spice, /^XPAD_\w+ vdd 0 iovdd iovss sg13g2_IOPadVss$/m, "the core ground pad ties the ring's vss to the core's ground");
  assert.match(spice, new RegExp(`^\\.subckt ${layout.name} `, "m"));
  assert.equal(lvsSchematicNetlist(chipCircuit, ihp, layout.name, layout.ports).split("\n").filter((l) => /^\.ends sg13g2_IOPad/.test(l)).length, new Set(layout.chip!.pads.map((p) => p.kind)).size);
  assert.equal(readSubckts(".SUBCKT a x y\n+ z\nR1 x y 1\n.ENDS\n").get("a")!.ports.join(" "), "x y z");
  // Without the netlist installed the chip cannot be compared: the message says how to install it.
  const bare = { ...ihp, id: "ihp-sg13g2-bare" } as Pdk;
  const { layout: l2 } = generatePadRing(core, bare, { pads: suggestPads(core, bare) });
  assert.throws(() => padRingCircuit(circuit, l2, bare), /not installed.*npm run setup/);
});


test("a chip's tapeout netlist holds its pad ring: the core as its own subcircuit, every ring cell the foundry's, and a CDL the KLayout deck reads", () => {
  const { layout } = generatePadRing(core, ihp, { pads: suggestPads(core, ihp) });
  const ports = layout.ports;
  const spice = padRingChipSpice(circuit, layout, ihp, ports, "chip_top");
  const coreName = chipCore(layout).name;
  assert.match(spice, new RegExp(`^\\.subckt ${coreName} `, "m"), "the core under its GDS structure's name");
  assert.match(spice, /^\.subckt sg13g2_IOPadVss vdd vss iovdd iovss$/m, "the foundry's subcircuits copied in");
  assert.match(spice, new RegExp(`^\\.subckt chip_top ${ports.map((p) => (p === circuit.ground ? "0" : p)).join(" ")}$`, "m"), "the ground a port, as node 0");
  assert.match(spice, new RegExp(`^X${layout.chip!.core} .* ${coreName}$`, "m"), "the top places the core");
  for (const p of layout.chip!.pads) assert.match(spice, new RegExp(`^X${p.id} .*${ihp.layout!.cells![pr.kinds[p.kind].cell].structure}$`, "m"), `pad ${p.id}`);
  assert.equal(spice.match(/^\.ends chip_top$/gm)?.length, 1);
  // The bundle writes it, and beside it the CDL the KLayout deck compares the GDS with: the
  // sign-off job's own schematic (blocks opened up, devices as elements, the pads the foundry's).
  const bundle = buildTapeoutBundle({ shuttle: "ihp-mpw", pdk: ihp, layout, circuit, top: "chip_top" });
  const text = (p: string) => new TextDecoder().decode(bundle.files[p]);
  assert.equal(text("spice/chip_top.spice"), spice);
  const cdl = text("spice/chip_top.cdl");
  assert.equal(cdl, klayoutLvsSchematicNetlist(padRingCircuit(circuit, layout, ihp), ihp, "chip_top", ports));
  assert.match(cdl, /^M\S+ \S+ \S+ \S+ \S+ sg13_lv_[np]mos /m, "transistors as M elements");
  assert.doesNotMatch(cdl, /^X\S+ .* sg13_lv_[np]mos/m);
  assert.match(cdl, /^XPAD_\w+ .* sg13g2_IOPadVss$/m, "the ring cells stay subcircuit calls");
  assert.match(spice, new RegExp(`^\\.subckt ${coreName} (\\S+ )*0( |$)`, "m"), "the SPICE gives Netgen the ground as a port");
});

test("the tapeout precheck reads the shuttle's pad and seal ring rules and the die's density: a chip without fill fails on IHP's MPW, fill clears what it can, a core alone fails, a ring on a shuttle that provides one fails", () => {
  const chip = generatePadRing(core, ihp, { pads: suggestPads(core, ihp) }).layout;
  const lvs = runLvs(circuit, chip, { pdk: ihp });
  const item = (r: ReturnType<typeof runTapeoutPrecheck>, id: string) => r.items.find((i) => i.id === id)!;
  const onMpw = runTapeoutPrecheck({ template: "ihp-mpw", layout: chip, pdk: ihp, lvs, gds: new Uint8Array(exportGds(chip, { pdk: ihp })) });
  assert.equal(item(onMpw, "padring").status, "pass", item(onMpw, "padring").detail);
  assert.equal(item(onMpw, "sealring").status, "pass");
  assert.equal(item(onMpw, "power").status, "pass", item(onMpw, "power").detail);
  assert.match(item(onMpw, "power").detail, /vdd and 0 come in through their pads/);
  // The die is the submission, so its density is the foundry's to check: without fill every metal is short of it.
  assert.equal(item(onMpw, "density").status, "fail");
  assert.match(item(onMpw, "density").detail, /Metal 2 \(Metal2\) [\d.]+ % \(at least 35\.0 %\)/);
  assert.match(item(onMpw, "density").detail, /add dummy fill \(Verify → Chip finishing → Density, Fill; "density <project> --fill --save"/);
  assert.equal(onMpw.pass, false);
  // Fill brings every metal in; the stand-in pad cells hold no Activ, so Diffusion stays short of 35 % here
  // (the real pads have it: the round-4 chip filled clean on KLayout's deck) and is the one layer named.
  const filled = addFill(chip, ihp).layout;
  const onMpwFilled = runTapeoutPrecheck({ template: "ihp-mpw", layout: filled, pdk: ihp, lvs, gds: new Uint8Array(exportGds(filled, { pdk: ihp })) });
  assert.match(item(onMpwFilled, "density").detail, /^Diffusion \(Activ\) [\d.]+ % \(at least 35\.0 %\): add dummy fill/);
  assert.doesNotMatch(item(onMpwFilled, "density").detail, /Metal/);
  const noActiv = { ...ihp, layout: { ...ihp.layout!, density: Object.fromEntries(Object.entries(ihp.layout!.density!).filter(([k]) => k !== "DIFF")) } } as Pdk;
  const passing = runTapeoutPrecheck({ template: "ihp-mpw", layout: filled, pdk: noActiv, lvs, gds: new Uint8Array(exportGds(filled, { pdk: ihp })) });
  assert.equal(item(passing, "density").status, "pass", item(passing, "density").detail);
  assert.equal(passing.pass, true, passing.summary);
  // A foundry density deck given to the precheck decides over the estimate, clean or not.
  const deck = (clean: boolean) => runTapeoutPrecheck({ template: "ihp-mpw", layout: chip, pdk: ihp, lvs, signoff: [{ check: "density-klayout", status: "ran", clean, summary: clean ? "Density with KLayout: clean." : "Density with KLayout: 7 violations." }] });
  assert.equal(item(deck(true), "density").status, "pass");
  assert.match(item(deck(true), "density").detail, /The foundry's density deck passed \(density-klayout\)/);
  assert.equal(item(deck(false), "density").status, "fail");
  assert.match(item(deck(false), "density").detail, /^Density with KLayout: 7 violations\. Add dummy fill/);
  // Without the pad cells' GDS their keep-outs stand in for them: a warning that says so, not a verdict
  // (the precheck's own GDS export refuses such a die first; a caller that hands its GDS in reaches this).
  const unloaded = runTapeoutPrecheck({ template: "ihp-mpw", layout: chip, pdk: { ...ihp, id: "ihp-unloaded" } as Pdk, lvs, gds: new Uint8Array(exportGds(chip, { pdk: ihp })) });
  assert.equal(item(unloaded, "density").status, "warn", item(unloaded, "density").detail);
  assert.match(densityReport(chip, { ...ihp, id: "ihp-unloaded" } as Pdk).summary, / Estimated without the foundry GDS of sg13g2_\w+.* \(their keep-outs stood in\): install the package's data \(npm run setup\)/);
  assert.match(item(unloaded, "density").detail, /by the estimate, but the foundry GDS of sg13g2_\w+.* is not loaded, so their keep-outs stood in for them: install the package's data \(npm run setup\)/);
  // A sparse layer the package describes no fill for: draw more of it, not "add dummy fill".
  const noPolyFill = { ...ihp, layout: { ...ihp.layout!, density: { ...ihp.layout!.density!, POLY: { ...ihp.layout!.density!.POLY!, fill: undefined } } } } as Pdk;
  const polyOnly = runTapeoutPrecheck({ template: "ihp-mpw", layout: chip, pdk: noPolyFill, lvs, gds: new Uint8Array(exportGds(chip, { pdk: ihp })) });
  assert.match(item(polyOnly, "density").detail, /: add dummy fill .*, and draw more Poly/, "the other layers still take fill");
  assert.match(item(polyOnly, "density").detail, /draw more Poly \(GatPoly\) \(the package describes no fill for it\)/);
  // The core alone on the same shuttle: IHP's MPW does not supply the rings, so both fail and say what to do.
  const bare = runTapeoutPrecheck({ template: "ihp-mpw", layout: core, pdk: ihp, lvs: runLvs(circuit, core, { pdk: ihp }) });
  assert.equal(item(bare, "padring").status, "fail");
  assert.match(item(bare, "padring").detail, /add the foundry's I\/O pads around the core \(Layout, Pad Ring; or "padring <project> --save"/);
  assert.match(item(bare, "padring").detail, /pad_ring tool/);
  assert.equal(item(bare, "sealring").status, "fail");
  assert.match(item(bare, "sealring").detail, /seal ring on \(Layout, Pad Ring/);
  assert.equal(bare.pass, false);
  assert.equal(item(bare, "density"), undefined, "a core alone is no die: its density is the chip's to meet");
  assert.match(bare.summary, /Pad ring, Seal ring around the die/);
  // Where it depends on the run (wafer.space's seal ring is "ask") the missing ring stays a warning.
  const onWs = runTapeoutPrecheck({ template: "waferspace", layout: core, pdk: ihp, lvs: runLvs(circuit, core, { pdk: ihp }) });
  assert.equal(item(onWs, "padring").status, "fail");
  assert.equal(item(onWs, "sealring").status, "warn");
  // A shuttle whose harness has the pads and the seal ring: a chip with its own fails both.
  const onCaravel = runTapeoutPrecheck({ template: "caravel", layout: chip, pdk: ihp, lvs, gds: new Uint8Array(exportGds(chip, { pdk: ihp })) });
  assert.equal(item(onCaravel, "padring").status, "fail");
  assert.match(item(onCaravel, "padring").detail, /remove the pad ring/);
  assert.equal(item(onCaravel, "sealring").status, "fail");
  // A ring with a pad left unwired fails its item with the ring check's message.
  const open = { ...chip, shapes: chip.shapes.filter((s) => !(s.role === "route" && s.net === "out")) };
  const broken = runTapeoutPrecheck({ template: "ihp-mpw", layout: open, pdk: ihp, lvs, gds: new Uint8Array(exportGds(open, { pdk: ihp })) });
  assert.equal(item(broken, "padring").status, "fail");
  assert.match(item(broken, "padring").detail, /does not reach the core's out pin/);
});

test("cli padring: plans, checks and saves the chip, export uses it, --remove puts the core back; a PDK without pads exits 2 with what to do", async () => {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-padring-cli-"));
  try {
    const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: ihp.id, version: ihp.version }, corner: ihp.simulator.ngspice.defaultCorner, cells: [inverterCell(ihp)] };
    writeProjectDir(dir, project);
    const plan = await runCli(["padring", dir, "--json"]);
    assert.equal(plan.code, 0, plan.stderr + plan.stdout);
    const j = JSON.parse(plan.stdout);
    assert.equal(j.ok, true);
    assert.equal(j.builtin.drc, 0);
    assert.equal(j.builtin.lvs, true, j.builtin.lvsSummary);
    assert.equal(j.saved, false);
    assert.equal(readProjectDir(dir).cells[0].layout, undefined, "not saved without --save");
    const bad = await runCli(["padring", dir, "--pads", "S:analog:in"]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /needs at least one Core supply/);
    const parse = await runCli(["padring", dir, "--pads", "Q:analog:in"]);
    assert.equal(parse.code, 2);
    assert.match(parse.stderr, /--pads takes side:kind\[:net\]/);
    const saved = await runCli(["padring", dir, "--save", "--die", "1000x900", "--out", join(dir, "out")]);
    assert.equal(saved.code, 0, saved.stderr + saved.stdout);
    assert.match(saved.stdout, /1000 × 900 µm die/);
    const chip = readProjectDir(dir).cells[0].layout;
    assert.ok(chip?.chip, "saved as the cell's layout");
    const names = readGds(new Uint8Array(readFileSync(join(dir, "out", `${chip!.name}.gds`)))).cells.map((c) => c.name);
    assert.ok(names.includes(chip!.name) && names.some((n) => /sealring/.test(n)), names.join(", "));
    const exp = await runCli(["export", dir, "--format", "gds", "--out", join(dir, "exp")]);
    assert.equal(exp.code, 0, exp.stderr);
    assert.ok(readGds(new Uint8Array(readFileSync(join(dir, "exp", "inverter.gds")))).cells.some((c) => c.name === chip!.name), "export writes the saved chip");
    // The tapeout bundle is written either way; its JSON carries the precheck, here the die's density without fill.
    const tape = await runCli(["export", dir, "--format", "tapeout", "--out", join(dir, "tape"), "--json"]);
    assert.equal(tape.code, 0, tape.stderr);
    const pre = JSON.parse(tape.stdout).precheck;
    assert.equal(pre.length, 1);
    assert.equal(pre[0].pass, false);
    assert.deepEqual(pre[0].failed.map((f: { id: string }) => f.id), ["density"], JSON.stringify(pre[0].failed));
    // No specs: CACE has nothing to write and says how to add them; verify says the same.
    const cace = await runCli(["export", dir, "--format", "cace", "--out", join(dir, "cace")]);
    assert.equal(cace.code, 2);
    assert.match(cace.stderr, /No cell has specs to write as CACE parameters\. Add specs to a cell first \(the Specs panel in the app, set_specs for an agent\)/);
    const caceCell = await runCli(["export", dir, "--format", "cace", "--cell", "inverter", "--out", join(dir, "cace-cell")]);
    assert.equal(caceCell.code, 2);
    assert.match(caceCell.stderr, /^inverter has no specs to write as CACE parameters\. Add specs to it first/);
    assert.equal(existsSync(join(dir, "cace-cell")), false, "refused before the folder is made");
    const verify = await runCli(["verify", dir]);
    assert.equal(verify.code, 2);
    assert.match(verify.stderr, /set_specs for an agent/);
    const removed = await runCli(["padring", dir, "--remove"]);
    assert.equal(removed.code, 0, removed.stderr);
    assert.equal(readProjectDir(dir).cells[0].layout?.chip, undefined);
    const sky = withoutPads[0];
    writeProjectDir(dir, { ...project, pdk: { id: sky.id, version: sky.version }, corner: sky.simulator.ngspice.defaultCorner, cells: [inverterCell(sky)] });
    const none = await runCli(["padring", dir]);
    assert.equal(none.code, 2);
    assert.match(none.stderr, /declares no pad library.*shuttle that supplies the pad ring/s);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


// ---------- sign-off LVS with the ring cells as closed boxes ----------

test("a chip's core is what the extracted view and the run after layout take: the pads and the seal ring are not the cell's circuit", () => {
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: ihp.id, version: ihp.version }, corner: ihp.simulator.ngspice.defaultCorner, cells: [] };
  const chip = generatePadRing(core, ihp, { pads: capturedPlan }).layout;
  const cell = { ...inverterCell(ihp), layout: chip };
  project.cells.push(cell);
  const env = { pdk: ihp, project };
  const post = postLayout(cell, env);
  assert.equal(post.summary.layout, "pad ring core");
  assert.match(post.summary.text, /the core of the saved layout \(inside its pad ring\)/);
  assert.deepEqual(post.layout, removePadRing(chip));
  const r = patchSchematic(cell, [{ op: "set_view", kind: "extracted" }], env);
  assert.ok(r.ok, r.errors.join("\n"));
  assert.deepEqual(r.warnings.filter((w) => /LVS/.test(w)), []);
  assert.match(r.cell.views!.find((v) => v.id === "extracted")!.code, /^\* LVS clean/m);
});

const signoffFixture = (name: string) => readFileSync(new URL(`./fixtures/signoff/${name}`, import.meta.url), "utf8");
const ranWith = (job: SignoffJob, outputs: Record<string, string>): SignoffRun => ({ steps: job.steps.map((s) => ({ tool: s.tool, code: 0, stdout: "", stderr: "" })), outputs });

test("Netgen LVS of a chip compares the pad, corner and filler cells as closed boxes; a cell without a ring is unchanged", () => {
  const chip = generatePadRing(core, ihp, { pads: capturedPlan }).layout;
  const boxed = lvsBlackBoxes(ihp, chip);
  for (const s of ["sg13g2_Corner", "sg13g2_Filler4000", "sg13g2_IOPadAnalog", "sg13g2_IOPadVdd", "sg13g2_IOPadVss", "sg13g2_IOPadIOVdd", "sg13g2_IOPadIOVss"]) assert.ok(boxed.includes(s), s);
  assert.deepEqual(lvsBlackBoxes(ihp, core), [], "a core alone has no box");
  for (const p of withoutPads) assert.equal(p.layout?.lvsBlackBox, undefined, `${p.id} declares no black boxes`);
  // A pad the plan asks for but the layout lacks is still a box: the comparison counts it missing.
  const lacking = { ...chip, refs: chip.refs!.filter((r) => r.id !== chip.chip!.pads.find((p) => p.kind === "iovss")!.id) };
  assert.ok(lvsBlackBoxes(ihp, lacking).includes("sg13g2_IOPadIOVss"));

  const job = buildSignoffJob("lvs-netgen", { pdk: ihp, layout: chip, circuit });
  assert.deepEqual(job.blackBoxes, boxed);
  const file = (n: string) => job.files.find((f) => f.name === n)?.text ?? "";
  // The abstracts: pins kept, obstructions dropped (they would cut the pins off the wires on them).
  assert.match(file("abstracts.lef"), /PIN vdd/);
  assert.doesNotMatch(file("abstracts.lef"), /\bOBS\b|TopMetal1/);
  assert.equal(abstractLef("MACRO a\n  PIN x\n  END x\n  OBS\n    LAYER M1 ;\n      RECT 0 0 1 1 ;\n  END\nEND a\n"), "MACRO a\n  PIN x\n  END x\nEND a\n");
  const tcl = file("extract.tcl").split("\n");
  assert.ok(tcl.indexOf("lef read abstracts.lef") < tcl.indexOf("gds noduplicates true") && tcl.indexOf("gds noduplicates true") < tcl.indexOf(`gds read ${chip.name}.gds`), tcl.join("; "));
  assert.ok(tcl.includes("ext2spice blackbox on"));
  assert.equal(job.steps[1].args[job.steps[1].args.length - 1], "-blackbox");
  // The GDS: each boxed cell's structure is there by name only (Magic keeps the LEF's view), placed as before;
  // the full-chip decks (KLayout DRC) still get the foundry's geometry.
  const gdsOf = (j: SignoffJob) => readGds(Uint8Array.from(atob(j.files.find((f) => f.name.endsWith(".gds"))!.base64!), (ch) => ch.charCodeAt(0)));
  const slim = gdsOf(job), full = gdsOf(buildSignoffJob("drc-klayout", { pdk: ihp, layout: chip }));
  for (const name of boxed) {
    const st = slim.cells.find((x) => x.name === name)!;
    assert.ok(st && !st.boxes?.length && !st.polygons?.length && !st.paths?.length && !st.refs?.length, `${name} written empty`);
    assert.ok(full.cells.find((x) => x.name === name)!.boxes?.length, `${name} in full for DRC`);
  }
  const topRefs = (lib: typeof slim) => lib.cells.find((x) => x.name === chip.name)!.refs!.map((r) => `${r.cell}@${r.x},${r.y},${r.angle ?? 0},${!!r.reflect}`).sort();
  assert.deepEqual(topRefs(slim), topRefs(full), "the same placements");
  const gdsSize = (j: SignoffJob) => j.files.find((f) => f.name.endsWith(".gds"))!.base64!.length;
  assert.ok(gdsSize(job) < gdsSize(buildSignoffJob("drc-klayout", { pdk: ihp, layout: chip })), "a smaller GDS");
  // The schematic side: each ring cell its pins only, nothing of the foundry's inside (no helper cell, no substrate threaded).
  const sch = file("schematic.spice");
  assert.match(sch, /^\.subckt sg13g2_IOPadVss vdd vss iovdd iovss\n\.ends sg13g2_IOPadVss$/m);
  assert.doesNotMatch(sch, /helper_cell/);
  assert.match(sch, /^XPAD_\w+ vdd 0 iovdd iovss sg13g2_IOPadVss$/m);
  // The core alone: the ordinary comparison.
  const plain = buildSignoffJob("lvs-netgen", { pdk: ihp, layout: core, circuit });
  assert.equal(plain.blackBoxes, undefined);
  assert.ok(!plain.steps[1].args.includes("-blackbox"));
  assert.ok(!plain.files.some((f) => f.name === "abstracts.lef"));
  // Without the LEF installed: the message says how to install it.
  const noLef = { ...ihp, layout: { ...ihp.layout!, lvsBlackBox: { ...ihp.layout!.lvsBlackBox!, lef: "cells/lef/not-installed.lef" } } } as Pdk;
  assert.throws(() => buildSignoffJob("lvs-netgen", { pdk: noLef, layout: chip, circuit }), /LEF \(cells\/lef\/not-installed\.lef\).*not installed.*npm run setup ihp-sg13g2/);
});

test("black-box LVS reports, captured from Magic and Netgen on IHP's pad ring: a match says what was compared, each broken ring fails for its reason", () => {
  const chip = generatePadRing(core, ihp, { pads: capturedPlan }).layout;
  const job = buildSignoffJob("lvs-netgen", { pdk: ihp, layout: chip, circuit });
  const read = (name: string) => readSignoffRun(job, ranWith(job, { "layout.spice": "* extracted", "lvs.txt": signoffFixture(name) }));
  const good = read("netgen-blackbox-match.txt");
  assert.equal(good.clean, true);
  assert.match(good.summary, /the core and the ring's wiring match the schematic \(pad cells compared as closed boxes\)/);
  assert.match(good.note!, /compared as closed boxes: each must be present, of the right kind and wired to the right nets; what is inside them is the foundry's own/);
  assert.match(good.note!, /does not see a wire of yours drawn through a pad, corner or filler\. The built-in DRC flags such a wire/);
  const net = read("netgen-blackbox-wrong-net.txt");
  assert.equal(net.clean, false);
  assert.deepEqual(net.findings.map((f) => f.message), ["These nets connect differently in the layout and the schematic: in, out."]);
  assert.match(net.summary, /\(pad cells compared as closed boxes\)/);
  const missing = read("netgen-blackbox-missing-pad.txt");
  assert.equal(missing.clean, false);
  assert.equal(missing.findings[0].message, "sg13g2_IOPadIOVss: none in the layout, 1 in the schematic.");
  const kind = read("netgen-blackbox-wrong-kind.txt");
  assert.equal(kind.clean, false);
  const kinds = kind.findings.map((f) => f.message);
  assert.ok(kinds.includes("sg13g2_IOPadVdd: 2 in the layout, 1 in the schematic."), JSON.stringify(kinds));
  assert.ok(kinds.includes("sg13g2_IOPadVss: none in the layout, 1 in the schematic."), JSON.stringify(kinds));
  assert.ok([net, missing, kind].every((r) => r.findings.every((f) => f.fix.length > 40)));
});

test("KLayout LVS of a chip compares the core alone first; the captured full-chip result is labelled with the core's result and where its differences lie", () => {
  const chip = generatePadRing(core, ihp, { pads: capturedPlan }).layout;
  const job = buildSignoffJob("lvs-klayout", { pdk: ihp, layout: chip, circuit });
  assert.equal(job.steps.length, 2);
  assert.ok(job.steps[0].args.includes(`input=core_${core.name}.gds`) && job.steps[0].args.includes(`topcell=${core.name}`), job.steps[0].args.join(" "));
  assert.ok(job.steps[1].args.includes(`topcell=${chip.name}`));
  assert.equal(job.coreReport, "core_lvs.lvsdb");
  assert.equal(buildSignoffJob("lvs-klayout", { pdk: ihp, layout: core, circuit }).steps.length, 1, "a core alone: one run");
  // Standard cells or a macro kept whole: the core runs hierarchically, the full chip in the deck's
  // own (flat) mode, since the foundry's pad cells do not compare cell by cell.
  const kept = buildSignoffJob("lvs-klayout", { pdk: ihp, layout: chip, circuit, hierarchicalStdCells: ["sg13g2_inv_1"] });
  assert.match(kept.steps[0].args.join(" "), /run_mode=deep/);
  assert.match(kept.steps[1].args.join(" "), /run_mode=flat/);
  assert.doesNotMatch(kept.steps[1].args.join(" "), /run_mode=deep/);
  const rep = readSignoffRun(job, ranWith(job, { "lvs.lvsdb": signoffFixture("klayout-lvs-chip.lvsdb"), "core_lvs.lvsdb": signoffFixture("klayout-lvs-chip-core.lvsdb") }));
  assert.equal(rep.clean, false, "never a pass");
  assert.equal(rep.findings.length, 8);
  assert.equal(rep.summary, "LVS with KLayout: the core matches; the full chip has 8 differences, its 3 device differences inside the foundry's pad cells.");
  assert.match(rep.note!, /^The core alone matches its schematic\. The full chip, with the foundry's pad cells extracted from their layout, has 8 differences; its 3 device differences all lie inside the foundry's cells \(sg13g2_IOPad/);
  assert.match(rep.note!, /compared by LVS with Magic and Netgen, which checks those cells as closed boxes/);
  // A core that does not match is said so, and the chip's differences are not put on the foundry.
  const badCore = readSignoffRun(job, ranWith(job, { "lvs.lvsdb": signoffFixture("klayout-lvs-chip.lvsdb"), "core_lvs.lvsdb": signoffFixture("klayout-lvs-width.lvsdb") }));
  assert.doesNotMatch(badCore.summary, /core matches|inside the foundry/);
  assert.match(badCore.note!, /^The core alone does not match its schematic/);
});

// The record mechanics, on the package as it would be with Magic findings recorded inside its
// supply pads (read flat, Magic finds none in the real ones: test/signoff-engine.test.ts).
const sliver = { "drc-magic": { findings: [{ rule: "Can't overlap those layers", box: [0, 65000, 340, 87330] as [number, number, number, number] }, { rule: "Can't overlap those layers", box: [79660, 65000, 80000, 87330] as [number, number, number, number] }], note: "Recorded for the test." } };
const ihpRecorded: Pdk = { ...ihp, layout: { ...ihp.layout!, cells: { ...ihp.layout!.cells!, io_vdd: { ...ihp.layout!.cells!.io_vdd, foundryFindings: sliver }, io_iovdd: { ...ihp.layout!.cells!.io_iovdd, foundryFindings: sliver } } } };

test("Magic DRC reads IHP's I/O cells flattened into the top cell (Magic misreads their hierarchy), holding what it finds inside them to the record", () => {
  // Read flat, nothing is recorded inside the real ring cells.
  const real = buildSignoffJob("drc-magic", { pdk: ihp, layout: generatePadRing(core, ihp, { pads: suggestPads(core, ihp) }).layout });
  assert.ok(real.foundryCells!.length && real.foundryCells!.every((c) => !c.expected), "no Magic findings recorded in the ring cells");
  const clean = readSignoffRun(real, ranWith(real, { "drc.txt": ["style\tdrc(full)", "done", ""].join("\n") }));
  assert.equal(clean.clean, true, clean.summary);
  assert.equal(clean.summary, "DRC with Magic: clean (foundry ring cells read flat).");
  const pdk = ihpRecorded;
  const chip = generatePadRing(core, pdk, { pads: suggestPads(core, pdk) }).layout;
  const job = buildSignoffJob("drc-magic", { pdk, layout: chip });
  assert.match(ihp.layout!.lvsBlackBox!.magicFlatten!, /can't abut or partially overlap between subcells/);
  assert.equal(ihp.layout!.lvsBlackBox!.magicOpaque, undefined);
  assert.equal(job.abstractCells, undefined);
  const placed = [...new Set(job.foundryCells!.map((c) => c.structure))].sort();
  assert.deepEqual([...job.flattenedCells!.structures].sort(), placed, "every ring cell the chip places");
  // The script flattens each of them (and every structure under it: none in the stand-ins) as Magic reads the GDS, before it reads it.
  const tcl = job.files.find((f) => f.name === "drc.tcl")!.text!;
  assert.deepEqual(tcl.split("\n").filter((l) => l.startsWith("gds flatglob")).map((l) => l.slice(14, -1)).sort(), placed);
  assert.ok(tcl.indexOf("gds flatglob") < tcl.indexOf("gds read"));
  assert.doesNotMatch(tcl, /lef read|noduplicates/);
  // The GDS holds the cells' real geometry, as KLayout DRC gets it.
  const gdsOf = (j: SignoffJob) => j.files.find((f) => f.name.endsWith(".gds"))!.base64;
  assert.equal(gdsOf(job), gdsOf(buildSignoffJob("drc-klayout", { pdk, layout: chip })));
  // What the package records inside the supply pads is expected, and a run that matches it passes.
  const recorded = job.foundryCells!.filter((c) => c.expected?.findings?.length);
  assert.ok(recorded.length, "the supply pads record theirs");
  const um = (v: number) => (v / 1000).toString();
  const line = (rule: string, b: Box) => ["rule", rule, um(b.x1), um(b.y1), um(b.x2), um(b.y2)].join("\t");
  const atTop = (c: (typeof recorded)[number], b: Box) => cellTopBox(c.place!, b);
  const expected = recorded.flatMap((c) => c.expected!.findings!.map((w) => line(w.rule, atTop(c, w.box))));
  const read = (lines: string[]) => readSignoffRun(job, ranWith(job, { "drc.txt": ["style\tdrc(full)", ...lines, "done", ""].join("\n") }));
  const ok = read(expected);
  assert.equal(ok.clean, true, `${ok.summary}\n${ok.note}`);
  assert.match(ok.summary, /, as the package records \(foundry ring cells read flat\)\.$/);
  assert.match(ok.note!, /flattened into the top cell as Magic read them, so this run checked their real geometry together with yours\./);
  assert.ok(ok.findings.every((f) => f.foundryRecorded));
  // Missing one, or one more inside a pad: the run fails, the finding the foundry's.
  assert.equal(read(expected.slice(1)).clean, false);
  const pad = job.foundryCells!.find((c) => /IOPad/.test(c.structure) && !c.expected)!;
  const more = read([...expected, line("Can't overlap those layers", cellTopBox(pad.place!, { x1: 1000, y1: 65000, x2: 1340, y2: 87330 }))]);
  assert.equal(more.clean, false);
  assert.match(more.summary, /nothing in your own layout; \d+ inside the foundry's cells, not what the package records/);
  // Inside a pad on a wire of the user's landing on its pin: the user's, and the run fails.
  const boxes = job.foundryCells!.filter((c) => /IOPad/.test(c.structure)).map((c) => c.box);
  const landing = job.flattenedCells!.ours!.map((o) => ({ o, b: boxes.find((b) => o.x1 < b.x2 && b.x1 < o.x2 && o.y1 < b.y2 && b.y1 < o.y2) })).find((x) => x.b)!;
  const ix1 = Math.max(landing.o.x1, landing.b!.x1), iy1 = Math.max(landing.o.y1, landing.b!.y1);
  const wire = read([...expected, line("Metal3 spacing < 0.21um (M3.b)", { x1: ix1, y1: iy1, x2: ix1 + 10, y2: iy1 + 10 })]);
  assert.equal(wire.clean, false, wire.summary);
  assert.deepEqual(wire.findings.filter((f) => !f.foundryCell).map((f) => f.rule), ["M3.b"]);
  assert.match(wire.summary, /1 violation in your own layout/);
});

// The abstract-view reading (`magicOpaque`, as SKY130 declares), on the package as it would be with it.
const ihpOpaque: Pdk = { ...ihp, layout: { ...ihp.layout!, lvsBlackBox: { ...ihp.layout!.lvsBlackBox!, magicFlatten: undefined, magicOpaque: "Magic's rules do not describe these cells from the inside." } } };

test("Magic DRC of ring cells read as abstract views (magicOpaque), with nothing recorded inside them expected", () => {
  const ihp = ihpOpaque;
  const chip = generatePadRing(core, ihp, { pads: suggestPads(core, ihp) }).layout;
  const job = buildSignoffJob("drc-magic", { pdk: ihp, layout: chip });
  assert.equal(job.flattenedCells, undefined);
  assert.doesNotMatch(job.files.find((f) => f.name === "drc.tcl")!.text!, /flatglob/);
  assert.ok(job.abstractCells!.structures.includes("sg13g2_IOPadIOVdd"), JSON.stringify(job.abstractCells));
  assert.ok(job.foundryCells!.length && job.foundryCells!.every((c) => !c.expected), "the supply pads' full-geometry records are not expected of an abstract view");
  const rep = readSignoffRun(job, ranWith(job, { "drc.txt": ["style\tdrc(full)", "done", ""].join("\n") }));
  assert.equal(rep.clean, true, rep.summary);
  assert.match(rep.note!, /read as abstract views, their pins only/);
  // Wholly inside a ring cell: the abstract view's own pins (the corner's rails meet only at a point
  // there), left out and said. Across a cell's edge: a shape of the user's, kept.
  const um = (v: number) => (v / 1000).toString();
  const corner = job.foundryCells!.find((c) => c.structure === "sg13g2_Corner")!.box;
  const pad = job.foundryCells!.find((c) => /IOPad/.test(c.structure))!.box;
  const inCorner = ["rule", "TopMetal1 spacing < 1.64um (TM1.b)", um(corner.x1 + 176950), um(corner.y1 + 177000), um(corner.x1 + 178000), um(corner.y1 + 178050)].join("\t");
  const across = ["rule", "TopMetal1 spacing < 1.64um (TM1.b)", um(pad.x1 - 500), um(pad.y1 + 1000), um(pad.x1 + 500), um(pad.y1 + 2000)].join("\t");
  const read = (lines: string[]) => readSignoffRun(job, ranWith(job, { "drc.txt": ["style\tdrc(full)", ...lines, "done", ""].join("\n") }));
  const inside = read([inCorner, inCorner]);
  assert.equal(inside.clean, true, inside.summary);
  assert.deepEqual(inside.findings, []);
  assert.match(inside.summary, /\(foundry ring cells as abstract views; 2 inside them left out\)\.$/);
  assert.match(inside.note!, /2 findings wholly inside them \(sg13g2_Corner\) are of the abstract views' own pins, which leave out the metal joining them, and were left out\./);
  const ours = read([inCorner, across]);
  assert.equal(ours.clean, false);
  assert.equal(ours.findings.length, 1);
  assert.equal(ours.findings[0].foundryCell, undefined);
  // Wholly inside a pad but on a wire of the user's landing on its pin: kept, and the user's.
  const boxes = job.foundryCells!.filter((c) => job.abstractCells!.structures.includes(c.structure)).map((c) => c.box);
  const landing = job.abstractCells!.ours!.map((o) => ({ o, b: boxes.find((b) => o.x1 >= b.x1 && o.x2 <= b.x2 && o.y1 >= b.y1 && o.y2 <= b.y2) ?? boxes.find((b) => o.x1 < b.x2 && b.x1 < o.x2 && o.y1 < b.y2 && b.y1 < o.y2)! })).find((x) => x.b)!;
  const ix1 = Math.max(landing.o.x1, landing.b.x1), iy1 = Math.max(landing.o.y1, landing.b.y1);
  const onWire = ["rule", "Metal2 width < 0.2um (M2.a)", um(ix1), um(iy1), um(ix1 + 10), um(iy1 + 10)].join("\t");
  const wire = read([inCorner, onWire]);
  assert.equal(wire.clean, false, wire.summary);
  assert.equal(wire.findings.length, 1);
  assert.equal(wire.findings[0].foundryCell, undefined);
  assert.match(wire.summary, /1 violation/);
});

test("DRC findings inside the foundry's cells are labelled as the foundry's, apart from the user's own; inside pad cells the package records none for, the check fails", () => {
  const ihp = ihpRecorded;
  const chip = generatePadRing(core, ihp, { pads: capturedPlan }).layout;
  const cells = signoffFoundryCells(chip, { pdk: ihp, check: "drc-magic" });
  assert.equal(cells.length, chip.refs!.filter((r) => chip.library![r.cell].foundry && !chip.library![r.cell].foundry!.drawn).length);
  // A pad the package records no Magic findings for (the supply pads record theirs here, by box).
  const pad = cells.find((c) => /IOPad/.test(c.structure) && !c.expected && c.box.y2 - c.box.y1 > 100000)!;
  assert.ok(cells.some((c) => c.expected?.findings?.length), "the supply pads record theirs");
  const job = buildSignoffJob("drc-magic", { pdk: ihp, layout: chip });
  assert.deepEqual(job.foundryCells, cells);
  const um = (v: number) => (v / 1000).toString();
  const inPad = ["rule", "Can't overlap those layers", um(pad.box.x1 + 1000), um(pad.box.y1 + 65000), um(pad.box.x1 + 1340), um(pad.box.y1 + 87330)].join("\t");
  const coreBox = chipCore(chip).bbox, at = chip.refs!.find((r) => r.id === chip.chip!.core)!;
  const inCore = ["rule", "Metal1 spacing < 0.18um (M1.b)", um(at.x + coreBox.x1 + 100), um(at.y + coreBox.y1 + 100), um(at.x + coreBox.x1 + 200), um(at.y + coreBox.y1 + 200)].join("\t");
  const read = (lines: string[]) => readSignoffRun(job, ranWith(job, { "drc.txt": ["style\tdrc(full)", ...lines, "done", ""].join("\n") }));
  const theirs = read([inPad]);
  assert.equal(theirs.clean, false);
  assert.equal(theirs.findings[0].foundryCell, pad.structure);
  assert.match(theirs.findings[0].message, new RegExp(`^Inside the foundry's cell ${pad.structure} \\(${pad.id}\\): Can't overlap`));
  assert.equal(theirs.summary, "DRC with Magic: nothing in your own layout; 1 inside the foundry's cells, not what the package records (foundry ring cells read flat).");
  // The package records none inside this pad, so any is a difference; the supply pads, which record theirs, now miss them.
  assert.match(theirs.note!, new RegExp(`^Nothing in your own layout was flagged, but the findings inside the foundry's own cells are not what the package records \\(.*${pad.id} \\(${pad.structure}\\): the package records none, the run found 1 finding \\("Can't overlap those layers"\\).*\\)\\. .*npm run setup ihp-sg13g2.* Until then the check does not pass\\. The foundry.s ring cells \\(.*\\) were flattened into the top cell as Magic read them.*$`));
  const both = read([inPad, inCore]);
  assert.equal(both.findings.filter((f) => f.foundryCell).length, 1);
  assert.equal(both.summary, "DRC with Magic: 1 violation in your own layout; 1 inside the foundry's cells (foundry ring cells read flat).");
  const ours = read([inCore]);
  // The supply pads' recorded findings are missing from this run: said after the user's own.
  assert.match(ours.note!, /^1 violation is in your own layout: fix it first\. Also, the findings inside the foundry's own cells are not what the package records \(PAD_S1 \(sg13g2_IOPadIOVdd\): the package records "Can't overlap those layers" at \(0, 65, 0\.34, 87\.33\) µm, .* which the run did not find/);
  assert.equal(ours.summary, "DRC with Magic: 1 violation (foundry ring cells read flat).");
});

// ---------- what black-box LVS does not see: a wire through a ring cell ----------

// Black-box LVS compares each ring cell by its pins only, so a wire of ours drawn through a
// pad's inside would not show there. The built-in DRC must flag it, on every metal and in
// every kind of ring cell (a pad, a corner, a filler), and say what to do.
for (const id of listPdkIds()) {
  const pdk = loadPdk(id);
  if (!pdk.layout?.padRing) continue;
  test(`[${id}] a wire of ours through the inside of a pad, a corner or a filler is flagged by the built-in DRC`, () => {
    if (pdk.id === ihp.id) standIns(pdk);
    const { core: c } = inverter(pdk);
    // A die a little larger than the smallest, so each side has filler cells too.
    const pads = suggestPads(c, pdk), { minDie } = padRingSizing(c, pdk, pads), site = pdk.layout!.padRing!.site;
    const chip = generatePadRing(c, pdk, { pads, die: { width: minDie.width + 10 * site, height: minDie.height + 10 * site } }).layout;
    assert.deepEqual(runDrc(chip).map((v) => v.message), [], "the chip alone is clean");
    const cells = signoffFoundryCells(chip);
    const pick = [cells.find((x) => /^PAD_/.test(x.id))!, cells.find((x) => /^CORNER_/.test(x.id))!, cells.find((x) => /^FILL_/.test(x.id))!];
    const metals = (["MET1", "MET2", "MET3", "MET4", "MET5", "TOPMETAL1", "TOPMETAL2"] as const).filter((l) => pdk.layout!.layers[l]);
    assert.ok(metals.length >= 5, metals.join(", "));
    for (const cell of pick) {
      const b = cell.box, w = 2000;
      const mx = Math.round((b.x1 + b.x2) / 2), my = Math.round((b.y1 + b.y2) / 2);
      for (const layer of metals) {
        // A wire across the cell's middle, from outside it on one side to outside on the other.
        const wide = b.x2 - b.x1 >= b.y2 - b.y1;
        const wire = wide ? { x1: b.x1 - 5000, y1: my - w / 2, x2: b.x2 + 5000, y2: my + w / 2 } : { x1: mx - w / 2, y1: b.y1 - 5000, x2: mx + w / 2, y2: b.y2 + 5000 };
        const bad = { ...chip, shapes: [...chip.shapes, { id: "through", layer, ...wire, net: "stray" }] };
        const hits = runDrc(bad).filter((v) => v.rule === "keepout" && (v.shapes ?? []).includes("through"));
        assert.ok(hits.length, `${layer} through ${cell.id} (${cell.structure}) is flagged: ${JSON.stringify(runDrc(bad).map((v) => v.message).slice(0, 3))}`);
        assert.match(hits[0].message, new RegExp(`keep-out of foundry cell`));
        assert.match(hits[0].fix, /^Move this .* out of the cell's keep-out, cross it on a higher metal, or land it only on one of the cell's pins\.$/);
      }
    }
  });
}

test("CLI tapeout export of a GF180MCU core: the design's own supply names count as its rails, and the pad ring item says the package has no pads", async () => {
  // The CLI handed the bundle no supply names, so a core with vdd and 0 pins failed "No VDD / VSS rail
  // or pin" on wafer.space (MCP and the app pass them); and the pad ring item said to draw a ring
  // GF180MCU's package cannot draw.
  const pdk = loadPdk("gf180mcu");
  const made = patchProject({ format: "latchworks.project/0", name: "inv", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] }, "top", [
    { op: "add_part", kind: "pin", name: "in", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
    { op: "add_device", name: "MN", device: "nmos", params: { w: 1 }, connections: { d: "out", g: "in", s: "0", b: "0" } },
    { op: "add_device", name: "MP", device: "pmos", params: { w: 2 }, connections: { d: "out", g: "in", s: "vdd", b: "vdd" } },
  ] as PatchOp[], pdk);
  assert.equal(made.ok, true, made.errors.join("; "));
  const dir = mkdtempSync(join(tmpdir(), "lw-gf-tapeout-"));
  try {
    writeProjectDir(dir, made.project);
    const r = await runCli(["export", dir, "--format", "tapeout", "--shuttle", "waferspace", "--out", join(dir, "out"), "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const pre = JSON.parse(r.stdout).precheck[0];
    const failed = Object.fromEntries(pre.failed.map((f: { id: string; detail: string }) => [f.id, f.detail]));
    assert.equal(failed.power, undefined, failed.power);
    assert.match(failed.padring, /^wafer\.space takes the whole die and does not supply pads\. The GF180MCU package declares no pad library, so Latchworks cannot draw a pad ring for it\./);
    assert.doesNotMatch(failed.padring, /padring <project> --save/);
    // wafer.space leaves the seal ring to ask, and a run that asks about the pads: the warnings say
    // the package cannot draw either, not to draw them.
    const layout = { ...emptyCell("top", pdk), bbox: { x1: 0, y1: 0, x2: 10000, y2: 10000 } };
    const ws = SHUTTLE_TEMPLATES.find((t) => t.id === "waferspace")!;
    const items = runTapeoutPrecheck({ template: { ...ws, finishing: { padRing: "ask", sealRing: "ask" } }, layout, pdk, drc: [], gds: new Uint8Array(0) }).items;
    const seal = items.find((i) => i.id === "sealring")!;
    assert.equal(seal.status, "warn");
    assert.match(seal.detail, /^Ask the wafer\.space run whether it adds the seal ring\. The GF180MCU package describes no seal ring/);
    const pads = items.find((i) => i.id === "padring")!;
    assert.equal(pads.status, "warn");
    assert.match(pads.detail, /^Check whether this wafer\.space run provides the pads\. The GF180MCU package declares no pad library/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

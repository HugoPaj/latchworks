// Fixed ("opaque") foundry cells: the bipolars of SKY130 and GF180MCU are placed as the
// foundry drew them. The package declares outline, pins and keep-out; the generator routes to
// the pins; extraction and LVS see a black-box device; the built-in DRC checks only the keep-out;
// GDS export writes the foundry's structure byte for byte. Also: the built-in LVS compares a
// drawn MIM capacitor (IHP) and junction diode (GF180) with the schematic's size.
// No simulator or installed foundry data needed: the foundry GDS is a stand-in made here.

import assert from "node:assert/strict";
import { test } from "node:test";
import { gdsStructureTree, gdsSubset, readGds, writeGds, type GdsCell } from "../core/gds.ts";
import { foundryCellView } from "../core/gds-import.ts";
import {
  derivedMaskShapes,
  exportGds,
  extractLayout,
  flattenLayout,
  flipLayoutInstance,
  foundryCellLayout,
  foundryCellMismatch,
  foundryStructures,
  generateLayoutFromCell,
  layoutToGds,
  missingFoundryFiles,
  moveLayoutInstance,
  provideFoundryGds,
  rotateLayoutInstance,
  runDrc,
  runLvs,
  type LayoutCell,
} from "../core/layout.ts";
import type { Circuit } from "../core/netlist.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { klayoutLvsSchematicNetlist } from "../core/signoff.ts";

const sky = loadPdk("sky130");
const gf = loadPdk("gf180mcu");
const ihp = loadPdk("ihp-sg13g2");

/**
 * A stand-in for each foundry GDS file a package declares: every declared structure, with a
 * child. Dated, so two calls give the same bytes (each structure's record carries the date).
 */
function standIn(pdk: Pdk): Map<string, Uint8Array> {
  const byFile = new Map<string, GdsCell[]>();
  for (const c of Object.values(pdk.layout!.cells!)) {
    const cells = byFile.get(c.file) ?? [];
    const [x1, y1, x2, y2] = c.bbox;
    cells.push(
      { name: `${c.structure}_core`, boxes: [{ layer: 64, datatype: 20, x1: x1 + 10, y1: y1 + 10, x2: x2 - 10, y2: y2 - 10 }] },
      { name: c.structure, refs: [{ cell: `${c.structure}_core`, x: 0, y: 0 }], texts: [{ layer: 68, texttype: 5, x: x1, y: y1, text: "E" }] },
    );
    byFile.set(c.file, cells);
  }
  return new Map([...byFile].map(([f, cells]) => [f, writeGds({ name: "standin", userUnit: 0.001, dbUnit: 1e-9, modified: new Date(2020, 0, 1), cells })]));
}
for (const pdk of [sky, gf, ihp]) for (const [f, b] of standIn(pdk)) provideFoundryGds(pdk.id, f, b);

const cellOf = (pdk: Pdk, device: string) => pdk.layout!.devices![device].cell!;

/** One instance of each device; substrate pins (and a vertical PNP's collector) go to ground. */
function circuitOf(pdk: Pdk, devices: string[], params: Record<string, number> = {}, override: Record<string, string> = {}): Circuit {
  return {
    format: "latchworks.circuit/0",
    name: "bjt",
    ground: "0",
    instances: devices.map((id, i) => {
      const d = pdk.devices.find((x) => x.id === id)!;
      const cell = pdk.layout?.devices?.[id]?.cell;
      const sub = new Set((cell ? pdk.layout!.cells![cell].pins : []).filter((p) => p.substrate).map((p) => p.name));
      const conn: Record<string, string> = {};
      for (const p of d.pins) conn[p.name] = override[p.name] ?? (p.role === "substrate" || p.role === "bulk" || sub.has(p.name) ? "0" : `${p.name}${i}`);
      return { id: `Q${i + 1}`, device: id, conn, params };
    }),
    analyses: [],
  } as Circuit;
}

test("every declared foundry bipolar has a library cell: outline, pins as conductors, keep-out per layer", () => {
  for (const pdk of [sky, gf]) {
    const bjts = pdk.devices.filter((d) => d.kind === "npn" || d.kind === "pnp");
    for (const d of bjts) {
      const id = pdk.layout?.devices?.[d.id]?.cell;
      assert.ok(id, `${pdk.id} ${d.id} links a foundry cell`);
      assert.equal(pdk.layout?.devices?.[d.id]?.signoff, true, `${pdk.id} ${d.id} is signed off`);
      const cell = foundryCellLayout(pdk, id!);
      const decl = pdk.layout!.cells![id!];
      assert.equal(cell.name, decl.structure);
      assert.equal(cell.foundry?.device, d.id);
      assert.deepEqual(new Set(cell.ports), new Set(d.pins.map((p) => p.name).filter((n) => decl.pins.some((p) => p.name === n))));
      const keep = cell.shapes.filter((s) => s.role === "keepout");
      assert.deepEqual(new Set(keep.map((s) => s.layer)), new Set(Object.keys(decl.keepout)));
      for (const p of cell.shapes.filter((s) => s.role === "pin")) assert.ok(keep.some((k) => k.layer === p.layer && k.x1 <= p.x1 && k.x2 >= p.x2 && k.y1 <= p.y1 && k.y2 >= p.y2), `${d.id}: pin ${p.net} lies in its keep-out`);
      assert.ok(cell.shapes.some((s) => s.layer === "BOUNDARY"));
    }
  }
  assert.throws(() => foundryCellLayout(sky, "nope"), /declares no foundry cell "nope".*layout\.cells/);
});

for (const [pdk, devs] of [
  [sky, ["npn_05v5_W1p00L1p00", "pnp_05v5_W3p40L3p40"]],
  [gf, ["npn_05p00x05p00", "pnp_10p00x00p42"]],
  [ihp, ["npn13G2", "pnpMPA"]],
] as [Pdk, string[]][]) {
  test(`[${pdk.id}] a generated bipolar is a placement of the foundry cell, routed to its pins, DRC and LVS clean`, () => {
    const circuit = circuitOf(pdk, [...devs, pdk.defaultDevices.nmos], { m: 2 });
    const layout = generateLayoutFromCell(circuit, { pdk });
    const refs = layout.refs ?? [];
    assert.deepEqual(refs.map((r) => r.device).filter(Boolean).sort(), ["Q1", "Q1", "Q2", "Q2"], "two placements per bipolar for m=2");
    for (const r of refs) assert.ok(layout.library?.[r.cell]?.foundry, `${r.id} places a foundry cell`);
    assert.deepEqual(runDrc(layout), []);
    const lvs = runLvs(circuit, layout, { pdk });
    assert.equal(lvs.clean, true, lvs.summary);
    // Flattening keeps each placement as an opaque instance with the parent's nets on its pins.
    const flat = flattenLayout(layout);
    assert.equal(flat.opaque?.length, 4);
    const q1 = flat.opaque!.find((o) => o.tag === "Q1")!;
    assert.ok(q1.pins.every((p) => p.net === circuit.instances[0].conn[p.name]), JSON.stringify(q1.pins.map((p) => [p.name, p.net])));
    // Extraction sees black-box devices named after the schematic instances.
    const ex = extractLayout(layout);
    assert.deepEqual(new Set(ex.devices.filter((d) => d.device === devs[0] || d.device === devs[1]).map((d) => d.tag)), new Set(["Q1", "Q2"]));
  });

  test(`[${pdk.id}] the built-in LVS tells the foundry bipolars apart and catches a wrong connection`, () => {
    const circuit = circuitOf(pdk, [devs[0]]);
    const layout = generateLayoutFromCell(circuit, { pdk });
    const other = pdk.devices.find((d) => d.kind === pdk.devices.find((x) => x.id === devs[0])!.kind && d.id !== devs[0])!;
    const swapped = { ...circuit, instances: [{ ...circuit.instances[0], device: other.id }] } as Circuit;
    assert.equal(runLvs(swapped, layout, { pdk }).clean, false, `${devs[0]} laid out, ${other.id} in the schematic`);
    const pins = pdk.devices.find((d) => d.id === devs[0])!.pins;
    const [a, b] = pins.filter((p) => p.role !== "substrate").map((p) => p.name);
    const crossed = { ...circuit, instances: [{ ...circuit.instances[0], conn: { ...circuit.instances[0].conn, [a]: circuit.instances[0].conn[b], [b]: circuit.instances[0].conn[a] } }] } as Circuit;
    assert.equal(runLvs(crossed, layout, { pdk }).clean, false, "two pins swapped");
  });

  test(`[${pdk.id}] moving, turning and mirroring a bipolar carries its foundry placement along and stays clean`, () => {
    const circuit = circuitOf(pdk, [devs[1]]);
    const layout = generateLayoutFromCell(circuit, { pdk });
    const before = layout.refs!.find((r) => r.device === "Q1")!;
    const moved = moveLayoutInstance(layout, "Q1", 1000, 500);
    const m = moved.refs!.find((r) => r.device === "Q1")!;
    assert.deepEqual([m.x - before.x, m.y - before.y], [1000, 500]);
    const variants: [string, LayoutCell][] = [
      ["moved", moved],
      ["turned once", rotateLayoutInstance(layout, "Q1", { turns: 1 })],
      ["turned twice", rotateLayoutInstance(layout, "Q1", { turns: 2 })],
      ["mirrored left-right", flipLayoutInstance(layout, "Q1", "x")],
      ["mirrored top-bottom", flipLayoutInstance(layout, "Q1", "y")],
    ];
    for (const [what, l] of variants) {
      assert.deepEqual(runDrc(l), [], `${what}: DRC`);
      assert.equal(runLvs(circuit, l, { pdk }).clean, true, `${what}: LVS`);
    }
    assert.equal(variants[1][1].refs!.find((r) => r.device === "Q1")!.rot, 270);
    assert.equal(variants[3][1].refs!.find((r) => r.device === "Q1")!.mirror, true);
  });

  test(`[${pdk.id}] the built-in DRC checks a foundry cell by its keep-out only`, () => {
    const circuit = circuitOf(pdk, [devs[0]]);
    const layout = generateLayoutFromCell(circuit, { pdk });
    const ref = layout.refs!.find((r) => r.device === "Q1")!;
    const def = layout.library![ref.cell];
    const keep = flattenLayout(layout).shapes.find((s) => s.role === "keepout" && s.layer === "MET1")!;
    assert.ok(keep, "a metal 1 keep-out");
    const cx = Math.round((keep.x1 + 100) / 10) * 10;
    const cy = Math.round((keep.y1 + 100) / 10) * 10;
    // Our own metal 1 too close to the cell (in its keep-out, away from its pins).
    const intruder = { ...layout, shapes: [...layout.shapes, { id: "intruder", layer: "MET1" as const, x1: cx, y1: cy, x2: cx + 300, y2: cy + 300, role: "user" as const }] };
    const v = runDrc(intruder).filter((x) => x.rule === "keepout");
    assert.ok(v.length >= 1, "metal in the keep-out is flagged");
    assert.match(v[0].message, /keep-out of foundry cell/);
    assert.match(v[0].fix, /Move this/);
    // Nothing inside the cell itself is checked: its pins are narrower than our rules allow at times.
    assert.ok(def.shapes.some((s) => s.role === "pin"));
    assert.deepEqual(runDrc(layout), []);
  });
}

test("a vertical PNP's collector is the substrate: tying it to any other net is an LVS error", () => {
  for (const [pdk, dev] of [[sky, "pnp_05v5_W0p68L0p68"], [gf, "pnp_05p00x05p00"]] as [Pdk, string][]) {
    // With a transistor on ground beside it, the substrate is ground.
    const withNmos = (c: Circuit): Circuit => ({ ...c, instances: [...c.instances, ...circuitOf(pdk, [pdk.defaultDevices.nmos]).instances.map((i) => ({ ...i, id: "M1" }))] }) as Circuit;
    const good = withNmos(circuitOf(pdk, [dev]));
    const collector = pdk.devices.find((d) => d.id === dev)!.pins.find((p) => p.role === "collector")!.name;
    assert.equal(good.instances[0].conn[collector], "0");
    const bad = withNmos(circuitOf(pdk, [dev], {}, { [collector]: "out" }));
    const layout = generateLayoutFromCell(bad, { pdk });
    assert.deepEqual(runDrc(layout), []);
    assert.equal(runLvs(bad, layout, { pdk }).clean, false, `${pdk.id} ${dev}: collector on "out" shorts to the substrate`);
    assert.equal(runLvs(good, generateLayoutFromCell(good, { pdk }), { pdk }).clean, true);
  }
});

test("GDS export writes the foundry's structures byte for byte, once, and places them", () => {
  const circuit = circuitOf(sky, ["npn_05v5_W1p00L1p00", "npn_05v5_W1p00L1p00"]);
  const layout = generateLayoutFromCell(circuit, { pdk: sky });
  const decl = sky.layout!.cells![cellOf(sky, "npn_05v5_W1p00L1p00")];
  const original = gdsStructureTree(standIn(sky).get(decl.file)!, decl.structure).cells;
  for (const flatten of [false, true]) {
    const bytes = exportGds(layout, { pdk: sky, flatten });
    const out = gdsStructureTree(bytes, decl.structure).cells;
    assert.deepEqual(out.map((c) => c.name), original.map((c) => c.name));
    for (let i = 0; i < out.length; i++) assert.deepEqual(out[i].raw, original[i].raw, `${out[i].name} unchanged (flatten ${flatten})`);
    const lib = readGds(bytes);
    assert.equal(lib.cells.filter((c) => c.name === decl.structure).length, 1, "written once");
    const top = lib.cells[lib.cells.length - 1];
    if (flatten) assert.equal(top.refs?.filter((r) => r.cell === decl.structure).length, 2, "the flat top still places the foundry cell twice");
    // The stand-in's keep-out and pins are not mask shapes.
    const keepArea = lib.cells.filter((c) => c.name !== decl.structure && !c.name.endsWith("_core")).flatMap((c) => c.boxes ?? []).filter((b) => b.x2 - b.x1 > 8000 && b.layer === 64);
    assert.deepEqual(keepArea, []);
  }
  // A layer derived from our shapes (SKY130's npc over poly contacts) is not derived from a keep-out.
  const flat = flattenLayout(layout);
  assert.ok(flat.shapes.some((s) => s.role === "keepout" && s.layer === "POLY") && flat.shapes.some((s) => s.role === "keepout" && s.layer === "CONT"));
  assert.deepEqual(derivedMaskShapes(flat, sky.layout!).filter((d) => d.name === "npc"), []);
});

test("without its GDS a foundry cell says how to install it; a subset keeps only the named structures", () => {
  const pdk = { ...sky, id: "sky130-not-installed" } as Pdk;
  assert.throws(() => foundryStructures(pdk.id, { file: "cells/x.gds", structure: "q" }), /npm run setup sky130-not-installed/);
  const layout = generateLayoutFromCell(circuitOf(sky, ["npn_05v5_W1p00L1p00"]), { pdk: sky });
  assert.deepEqual(missingFoundryFiles(sky.id, layout), []);
  assert.deepEqual(missingFoundryFiles("sky130-not-installed", layout), ["cells/sky130_fd_pr_bjt.gds"]);
  const file = standIn(sky).get("cells/sky130_fd_pr_bjt.gds")!;
  const sub = readGds(gdsSubset(file, ["sky130_fd_pr__rf_npn_05v5_W1p00L1p00"]));
  assert.deepEqual(sub.cells.map((c) => c.name), ["sky130_fd_pr__rf_npn_05v5_W1p00L1p00_core", "sky130_fd_pr__rf_npn_05v5_W1p00L1p00"]);
  // Descending into a placement shows the foundry's geometry, read from the same bytes.
  const view = foundryCellView(sky, sky.layout!.cells!.npn_05v5_W1p00L1p00);
  assert.equal(view.name, "sky130_fd_pr__rf_npn_05v5_W1p00L1p00");
});

test("the KLayout LVS schematic writes a bipolar with a multiplier as parallel copies", () => {
  const circuit = circuitOf(gf, ["npn_05p00x05p00"], { m: 3 });
  const net = klayoutLvsSchematicNetlist(circuit, gf, "bjt", []);
  const q = net.split("\n").filter((l) => /^Q/i.test(l));
  assert.equal(q.length, 3, net);
  assert.ok(q.every((l) => /npn_05p00x05p00/.test(l) && !/m=/i.test(l)), net);
});

test("the built-in LVS compares the drawn size of an IHP MIM capacitor and a GF180 junction diode with the schematic", () => {
  const ihp = loadPdk("ihp-sg13g2");
  for (const [pdk, dev, layer] of [[ihp, "cap_cmim", "MIM"], [gf, "diode_nd2ps_03v3", "DIFF"], [gf, "diode_pd2nw_03v3", "DIFF"]] as [Pdk, string, string][]) {
    const d = pdk.devices.find((x) => x.id === dev)!;
    const conn: Record<string, string> = {};
    d.pins.forEach((p, i) => (conn[p.name] = p.role === "substrate" || p.role === "bulk" ? "0" : `n${i}`));
    const circuit = (w: number, l: number) => ({ format: "latchworks.circuit/0", name: "t", ground: "0", instances: [{ id: "X1", device: dev, conn, params: { w, l } }], analyses: [] }) as unknown as Circuit;
    const drawn = generateLayoutFromCell(circuit(7, 7), { pdk });
    assert.equal(runLvs(circuit(7, 7), drawn, { pdk }).clean, true, `${dev}: as drawn`);
    // The schematic asks for another size than the one drawn.
    for (const [w, l] of [[8, 7], [7, 6]]) {
      const r = runLvs(circuit(w, l), drawn, { pdk });
      assert.equal(r.clean, false, `${dev}: schematic ${w}x${l}, drawn 7x7`);
      assert.ok(r.paramMismatches.some((p) => p.layout === "X1"), r.summary);
    }
    // The drawing is changed and the schematic is not: the extracted size follows the drawing.
    const body = drawn.shapes.find((s) => s.layer === layer && s.device === "X1" && s.x2 - s.x1 === 7000)!;
    const shrunk = { ...drawn, shapes: drawn.shapes.map((s) => (s === body ? { ...s, x2: s.x2 - 1000 } : s)) };
    const r = runLvs(circuit(7, 7), shrunk, { pdk });
    assert.equal(r.clean, false, `${dev}: drawn 6 µm wide, schematic 7`);
    assert.ok(r.paramMismatches.some((p) => p.layoutValue === 6 && p.schematicValue === 7), r.summary);
  }
});

test("the stand-in foundry GDS round-trips through the layout writer", () => {
  const layout = generateLayoutFromCell(circuitOf(gf, ["pnp_10p00x10p00"]), { pdk: gf });
  const lib = layoutToGds(layout, { pdk: gf });
  assert.ok(lib.cells.some((c) => c.name === "pnp_10p00x10p00" && c.raw));
});

test("[ihp-sg13g2] a foundry cell set to other parameters than it was drawn with is a placeholder, and says so", () => {
  assert.deepEqual(foundryCellMismatch(ihp, "npn13G2L", { nx: 1, le: 1 }), []);
  assert.deepEqual(foundryCellMismatch(ihp, "npn13G2L", { nx: 1, le: 2.5 }), ["le=2.5 (the cell has le=1)"]);
  const fits = generateLayoutFromCell(circuitOf(ihp, ["npn13G2l"], { nx: 1, le: 1 }), { pdk: ihp });
  assert.ok(fits.refs?.some((r) => fits.library?.[r.cell]?.foundry), "the cell is placed");
  assert.ok(!fits.devices.some((d) => d.placeholder));
  const off = generateLayoutFromCell(circuitOf(ihp, ["npn13G2l"], { nx: 1, le: 2.5 }), { pdk: ihp });
  assert.ok(!off.refs?.some((r) => off.library?.[r.cell]?.foundry), "no foundry cell of the wrong size");
  assert.ok(off.devices.some((d) => d.device === "npn13G2l" && d.placeholder), "the device is marked a placeholder");
  assert.match(off.notes.join("\n"), /le=2\.5 \(the cell has le=1\).*Set that parameter to the cell's value/);
});

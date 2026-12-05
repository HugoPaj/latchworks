// Every generated layout carries the supply and ground nets its devices use as pins, also when
// the caller names only the schematic's own pins (as the app does): the example inverter has
// vdd and 0 pins. A layout saved before that gets them on its rails without being redrawn
// (addSupplyPins). Checked on every PDK: DRC and built-in LVS stay clean, LEF writes them as
// POWER and GROUND, a placed sub-cell's supply pins join the parent's nets, and GDS import
// reads them back. The foundry decks run on these layouts in test/signoff-engine.test.ts and
// app/test/signoff.e2e.ts. No simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { addSupplyPins, exportGds, flattenLayout, generateLayoutFromCell, runDrc, runLvs, supplyNets, type LayoutCell } from "../core/layout.ts";
import { newShapeId } from "../core/layout-types.ts";
import { placeSubcell } from "../core/layout-hierarchy.ts";
import { blockNets } from "../core/layout-generate.ts";
import { importGds } from "../core/gds-import.ts";
import { readGds } from "../core/gds.ts";
import { generateLef, parseLef } from "../core/macro-char.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { cellPorts } from "../core/model/symbols.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));

function inverter(pdk: Pdk) {
  const cell = inverterCell(pdk);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  // What the app's Generate does: the schematic's pins only (the inverter's is "out").
  const layout = generateLayoutFromCell(circuit, { pdk }, { ports: cellPorts(cell).map((p) => p.name), name: "inverter" });
  return { cell, circuit, layout };
}

/** A layout as saved before supply pins: the same drawing without pins on vdd and 0. */
const withoutSupplyPins = (l: LayoutCell, nets: string[]): LayoutCell => ({ ...l, pins: l.pins.filter((p) => !nets.includes(p.net)), ports: l.ports.filter((p) => !nets.includes(p)) });

for (const pdk of PDKS) {
  test(`[${pdk.id}] a generated layout brings its supply and ground out as pins; DRC, LVS and LEF agree`, () => {
    const { circuit, layout } = inverter(pdk);
    assert.deepEqual(supplyNets(circuit).sort(), ["0", "vdd"]);
    for (const net of ["out", "vdd", "0"]) {
      assert.ok(layout.ports.includes(net), `${net} is a port (${layout.ports.join(", ")})`);
      assert.ok(layout.pins.some((p) => p.net === net), `${net} has a pin`);
    }
    assert.deepEqual(runDrc(layout).map((v) => v.message), []);
    const lvs = runLvs(circuit, layout, { pdk });
    assert.equal(lvs.clean, true, lvs.summary);
    const [macro] = parseLef(generateLef(layout));
    const use = Object.fromEntries(macro.pins.map((p) => [p.name, p.use]));
    assert.equal(use.vdd, "POWER");
    assert.equal(use["0"], "GROUND");
    assert.equal(use.out, "SIGNAL");
  });

  test(`[${pdk.id}] a saved layout without supply pins gets them on its own metal, hand edits untouched`, () => {
    const { circuit, layout } = inverter(pdk);
    const nets = supplyNets(circuit);
    // An old save, hand-edited: an extra wire drawn on vdd and a device moved by hand.
    const old = withoutSupplyPins(layout, nets);
    const rail = old.shapes.find((s) => s.net === "vdd" && /^MET/.test(s.layer))!;
    const edited: LayoutCell = { ...old, shapes: [...old.shapes, { id: newShapeId("u"), layer: rail.layer, x1: rail.x1, y1: rail.y1, x2: rail.x2, y2: rail.y2, net: "vdd", role: "user" }] };
    assert.ok(!edited.pins.some((p) => nets.includes(p.net)));
    const r = addSupplyPins(edited, nets);
    assert.deepEqual(r.added.sort(), ["0", "vdd"]);
    assert.deepEqual(r.missing, []);
    assert.deepEqual(r.layout.shapes, edited.shapes, "no shape moved, added or removed");
    assert.deepEqual(r.layout.devices, edited.devices);
    for (const net of nets) {
      const pin = r.layout.pins.find((p) => p.net === net)!;
      assert.ok(pin, `${net} pin`);
      assert.ok(edited.shapes.some((s) => s.net === net && s.layer === pin.layer && s.x1 === pin.x1 && s.y1 === pin.y1 && s.x2 === pin.x2 && s.y2 === pin.y2), `${net}'s pin is a shape already drawn on ${net}`);
      assert.ok(r.layout.ports.includes(net));
    }
    assert.deepEqual(runDrc(r.layout).map((v) => v.message), []);
    assert.equal(runLvs(circuit, r.layout, { pdk }).clean, true);
    // Again: nothing to do, the same object back; a net with no metal here is reported, not drawn.
    assert.equal(addSupplyPins(r.layout, nets).layout, r.layout);
    const none = addSupplyPins(r.layout, ["vbias"]);
    assert.deepEqual(none.missing, ["vbias"]);
    assert.equal(none.layout, r.layout);
  });

  test(`[${pdk.id}] a placed sub-cell's supply pins join the parent's supply nets; GDS import reads the pins back`, () => {
    const { layout: inv } = inverter(pdk);
    // Placed by hand next to nothing: each port maps to the parent's net of the same name.
    const empty: LayoutCell = { ...inv, name: "top", shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], refs: undefined, library: undefined, bbox: { x1: 0, y1: 0, x2: 0, y2: 0 } };
    const { layout: top, id } = placeSubcell(empty, inv, { x: 0, y: 0 });
    const ref = top.refs!.find((r) => r.id === id)!;
    assert.equal(ref.nets?.vdd, "vdd");
    assert.equal(ref.nets?.["0"], "0");
    const flat = flattenLayout(top);
    assert.ok(flat.shapes.some((s) => s.net === "vdd"), "the child's vdd is the parent's vdd, not X1/vdd");
    assert.ok(!flat.shapes.some((s) => s.net === `${id}/vdd`));
    // Generated hierarchy: the NAND2 block of the starter bench brings its supplies out too.
    const nand = nand2Cell(pdk);
    const bench = nand2BenchCell(nand);
    const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [nand, bench] };
    const circuit = toCircuit(bench, { pdk, project }).circuit;
    const parent = generateLayoutFromCell(circuit, { pdk }, { ports: cellPorts(bench).map((p) => p.name), name: "bench" });
    const child = Object.values(parent.library ?? {})[0];
    assert.ok(child, "the block is a placed sub-cell");
    for (const net of supplyNets(circuit)) assert.ok(parent.pins.some((p) => p.net === net), `parent pin ${net}`);
    const supplies = new Set(supplyNets(circuit));
    for (const r of parent.refs ?? []) for (const [k, v] of Object.entries(r.nets ?? {})) if (supplies.has(v)) assert.ok(child.pins.some((p) => p.net === k), `child pin ${k} for the parent's ${v}`);
    assert.equal(runLvs(circuit, parent, { pdk }).clean, true);
    // GDS out and back in: the supply pins come back as pins.
    const imported = importGds(new Uint8Array(exportGds(inv, { pdk })), pdk).layout;
    for (const net of ["out", "vdd", "0"]) assert.ok(imported.pins.some((p) => p.net === net) && imported.ports.includes(net), `${net} read back (${imported.ports.join(", ")})`);
  });
}

test("a supply used only inside blocks of blocks is a supply of every level above", () => {
  // The devices sit two levels down; neither level above names vdd as a port.
  const dev = (id: string, d: string, g: string, s: string) => ({ id, device: "nmos", model: "n", params: {}, conn: { d, g, s, b: "0" } });
  const circuit = {
    name: "top",
    ground: "0",
    globals: ["vdd"],
    ports: ["out"],
    instances: [{ id: "XMID", block: "mid", nets: ["out"] }],
    subcircuits: [
      { name: "leaf", ports: ["y"], instances: [dev("M1", "y", "vdd", "vdd")] },
      { name: "mid", ports: ["y"], instances: [{ id: "XL", block: "leaf", nets: ["y"] }] },
    ],
    analyses: [],
  } as never;
  assert.deepEqual(supplyNets(circuit).sort(), ["0", "vdd"]);
  const mid = { name: "mid", ports: ["y"], instances: [{ id: "XL", block: "leaf", nets: ["y"] }] };
  assert.deepEqual(supplyNets({ ...(circuit as object), instances: mid.instances } as never).sort(), ["0", "vdd"]);
  // Placing mid in top maps its supplies too, so its layout's vdd pin joins top's vdd.
  assert.deepEqual(blockNets(circuit, mid as never, { nets: ["out"] }), { y: "out", vdd: "vdd", "0": "0" });
});

for (const pdk of PDKS)
  test(`[${pdk.id}] a pin without a label of its own is named in the GDS`, () => {
    // As a pin added by hand or by the block composer: the box, no label.
    const { layout } = inverter(pdk);
    const bare: LayoutCell = { ...layout, labels: [] };
    const texts = readGds(exportGds(bare, { pdk })).cells.at(-1)!.texts.map((t) => t.text);
    for (const p of bare.pins) assert.ok(texts.includes(p.net), `${p.net} has a text in the GDS`);
    // A pin that has its label is not named twice.
    const once = readGds(exportGds(layout, { pdk })).cells.at(-1)!.texts.filter((t) => t.text === layout.pins[0].net).length;
    assert.equal(once, layout.labels.filter((t) => t.text === layout.pins[0].net).length || 1);
  });

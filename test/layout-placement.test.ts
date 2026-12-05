// Generate's placement (core/layout-place.ts): ordered and mirrored for a lower routing channel
// and shorter wires than the schematic's order, deterministic, and DRC/LVS-clean on every PDK.

import assert from "node:assert/strict";
import { test } from "node:test";
import { generateLayoutFromCell, runDrc, runLvs, type LayoutCell } from "../core/layout.ts";
import type { Floorplan } from "../core/layout-generate.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { templateProject } from "../core/model/templates.ts";

const tracks = (l: LayoutCell) => new Set(l.shapes.filter((s) => s.layer === "MET3" && s.role === "route").map((s) => s.y1)).size;
const wire = (l: LayoutCell) => l.shapes.filter((s) => s.role === "route" && /^MET[234]$/.test(s.layer)).reduce((a, s) => a + Math.max(s.x2 - s.x1, s.y2 - s.y1), 0);
const area = (l: LayoutCell) => (l.bbox.x2 - l.bbox.x1) * (l.bbox.y2 - l.bbox.y1);

for (const id of listPdkIds()) {
  const pdk = loadPdk(id);
  for (const template of ["miller_opamp", "folded_cascode", "strongarm"]) {
    test(`${id}: ${template} placed for a shorter channel than the schematic's order, and clean`, () => {
      const project = templateProject(template, pdk);
      const cell = project.cells[0];
      const { circuit } = toCircuit(cell, { pdk, project });
      for (const floorplan of ["row", "2d-rows"] as Floorplan[]) {
        const given = generateLayoutFromCell(circuit, { pdk }, { name: cell.name, floorplan, placement: "schematic" });
        const placed = generateLayoutFromCell(circuit, { pdk }, { name: cell.name, floorplan });
        const where = `${template}, ${floorplan}`;
        assert.ok(tracks(placed) <= tracks(given), `${where}: ${tracks(placed)} tracks against ${tracks(given)}`);
        assert.ok(wire(placed) < wire(given), `${where}: ${wire(placed)} nm of wire against ${wire(given)}`);
        assert.ok(area(placed) <= area(given) * 1.02, `${where}: area ${area(placed)} against ${area(given)}`);
        assert.deepEqual(runDrc(placed).map((v) => `${v.rule}: ${v.message}`), [], where);
        const a = runLvs(circuit, given, { pdk }), b = runLvs(circuit, placed, { pdk });
        assert.equal(b.clean, a.clean, `${where}: ${b.summary}`);
        assert.equal(b.matchedDevices.length, a.matchedDevices.length, `${where}: ${b.summary}`);
        // The same schematic gives the same layout.
        const again = generateLayoutFromCell(circuit, { pdk }, { name: cell.name, floorplan });
        assert.deepEqual(again.devices.map((d) => [d.id, d.bbox, d.orientation]), placed.devices.map((d) => [d.id, d.bbox, d.orientation]), `${where}: deterministic`);
      }
    });
  }

  test(`${id}: placement keeps a device's set orientation`, () => {
    const project = templateProject("miller_opamp", pdk);
    const cell = project.cells[0];
    const { circuit } = toCircuit(cell, { pdk, project });
    const free = generateLayoutFromCell(circuit, { pdk }, { name: cell.name });
    assert.ok(free.devices.some((d) => d.orientation === "MY"), "the placer mirrors a device here");
    // Pin every transistor to R0: none may come out mirrored.
    const fixed = free.devices.filter((d) => d.kind === "nmos" || d.kind === "pmos").map((d) => ({ kind: "device" as const, id: `o_${d.id}`, device: d.id, orientation: "R0" as const }));
    const l = generateLayoutFromCell(circuit, { pdk }, { name: cell.name, layoutConstraints: fixed });
    for (const d of l.devices.filter((d) => d.kind === "nmos" || d.kind === "pmos")) assert.notEqual(d.orientation, "MY", `${d.id} was mirrored`);
    assert.deepEqual(runDrc(l), []);
  });
}

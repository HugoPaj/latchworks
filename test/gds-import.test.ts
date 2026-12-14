// GDS / OASIS into the layout editor (core/gds-import.ts): mapped layers become editable
// rectangles (polygons and paths split as the editor draws them), placements stay placements,
// unmapped layers are reported with what to do, a user map reads them as a layout layer, and
// the built-in DRC runs at once. Our own export reads back DRC-clean on every PDK.

import assert from "node:assert/strict";
import { test } from "node:test";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";
import { writeGds, type GdsLibrary } from "../core/gds.ts";
import { gdsCells, gdsLayerTable, importGds } from "../core/gds-import.ts";
import { exportGds, generateLayoutFromCell, runDrc, runLvs } from "../core/layout.ts";
import { writeOasis } from "../core/oasis.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { runCli } from "../tools/cli.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sky = loadPdk("sky130");

/** sky130: 68/20 is met1 (MET2), 69/20 met2 (MET3), 67/20 li1 (MET1); 81/4 is not a layout layer. */
function sample(): GdsLibrary {
  return {
    name: "lib",
    userUnit: 1e-3,
    dbUnit: 1e-9,
    cells: [
      { name: "sub", boxes: [{ layer: 67, datatype: 20, x1: 0, y1: 0, x2: 400, y2: 400 }, { layer: 81, datatype: 4, x1: 0, y1: 0, x2: 100, y2: 100 }] },
      {
        name: "top",
        boxes: [
          { layer: 68, datatype: 20, x1: 0, y1: 0, x2: 2000, y2: 500 },
          { layer: 68, datatype: 16, x1: 0, y1: 0, x2: 500, y2: 500 },
          { layer: 81, datatype: 4, x1: 5000, y1: 5000, x2: 6000, y2: 6000 },
          { layer: 68, datatype: 20, x1: 20000, y1: 0, x2: 20050, y2: 2000 },
          { layer: 95, datatype: 20, x1: 9000, y1: 0, x2: 9500, y2: 500 },
          { layer: 125, datatype: 44, x1: 9000, y1: 2000, x2: 9500, y2: 2500 },
        ],
        // An L of met1, and a slanted quadrilateral.
        polygons: [
          { layer: 68, datatype: 20, points: [[0, 2000], [3000, 2000], [3000, 2500], [500, 2500], [500, 4000], [0, 4000]] },
          { layer: 68, datatype: 20, points: [[6000, 0], [7000, 0], [7500, 1000], [6000, 1000]] },
        ],
        // A met2 wire with a bend, extended ends.
        paths: [{ layer: 69, datatype: 20, width: 300, pathtype: 2, points: [[0, 6000], [4000, 6000], [4000, 9000]] }],
        texts: [{ layer: 68, texttype: 5, x: 250, y: 250, text: "OUT" }],
        refs: [{ cell: "sub", x: 12000, y: 0 }],
      },
    ],
  };
}

test("mapped layers become editable rectangles; the top cell and its placements are read", () => {
  const r = importGds(writeGds(sample()), sky);
  assert.deepEqual(r.cells, ["top", "sub"], "the top cell first");
  assert.equal(r.top, "top");
  const met2 = r.layout.shapes.filter((s) => s.layer === "MET2");
  // The box, the L (two strips each way, one inside another dropped) and the staircase of the slanted one.
  assert.ok(met2.some((s) => s.x1 === 0 && s.y1 === 0 && s.x2 === 2000 && s.y2 === 500), "the box");
  assert.ok(met2.some((s) => s.x1 === 0 && s.y1 === 2000 && s.x2 === 3000 && s.y2 === 2500), "the L's foot");
  assert.ok(met2.some((s) => s.x1 === 0 && s.y1 === 2000 && s.x2 === 500 && s.y2 === 4000), "the L's leg");
  assert.equal(r.slanted, 1);
  const met3 = r.layout.shapes.filter((s) => s.layer === "MET3");
  assert.deepEqual(met3.map((s) => [s.x1, s.y1, s.x2, s.y2]), [[-150, 5850, 4150, 6150], [3850, 5850, 4150, 9150]], "the path: one rectangle per segment, ends extended");
  assert.deepEqual(r.layout.pins.map((p) => [p.name, p.layer]), [["OUT", "MET2"]], "a pin named by its label");
  assert.equal(r.layout.refs?.length, 1, "the placement stays a placement");
  assert.equal(r.layout.library?.sub.shapes.length, 1);
});

test("unmapped layers are reported with what to do; derived ones are made again on export", () => {
  const r = importGds(writeGds(sample()), sky);
  const u = Object.fromEntries(r.unmapped.map((x) => [`${x.layer}/${x.datatype}`, x]));
  assert.deepEqual(Object.keys(u), ["81/4", "125/44"]);
  assert.equal(u["81/4"].shapes, 2, "counted over the cell and the cell it places");
  assert.deepEqual(u["81/4"].cells.sort(), ["sub", "top"]);
  assert.match(u["81/4"].fix, /81\/4 is not one of the SKY130 layout layers .*its 2 shapes are kept as drawn and exported unchanged, but cannot be edited\. Map it to a layout layer here \(CLI: --map 81\/4=MET2\) to edit it\./);
  // Kept as drawn: on the cell (and the cell it places) as GDS boxes, written back unchanged.
  assert.deepEqual(r.layout.extraGds?.map((x) => x.gds), [[81, 4]]);
  assert.deepEqual(r.layout.library?.sub.extraGds?.map((x) => x.gds), [[81, 4]]);
  const again = importGds(exportGds(r.layout, { pdk: sky }), sky);
  assert.equal(again.unmapped.find((x) => x.layer === 81 && x.datatype === 4)?.shapes, 2, "exported and read back");
  assert.equal(u["125/44"].name, "lvtn");
  assert.match(u["125/44"].fix, /only around the devices it generates/);
  assert.deepEqual(r.regenerated.map((x) => x.name), ["npc"]);
  assert.match(r.regenerated[0].fix, /^Nothing to do/);
  assert.match(r.summary, /^Imported top: \d+ shapes, 1 placed cell; 3 shapes on unmapped layers kept as drawn \(not editable\)/);
});

test("a map reads an unmapped layer as a layout layer; bad maps and cells say what to do", () => {
  const r = importGds(writeGds(sample()), sky, { map: { "81/4": "MET3" } });
  assert.ok(!r.unmapped.some((x) => x.layer === 81));
  assert.ok(r.layout.shapes.some((s) => s.layer === "MET3" && s.x1 === 5000 && s.y2 === 6000));
  assert.throws(() => importGds(writeGds(sample()), sky, { map: { "81": "MET3" } }), /write layer\/datatype, like 81\/4/);
  assert.throws(() => importGds(writeGds(sample()), sky, { map: { "81/4": "TOPVIA2" as never } }), /not a SKY130 layout layer\. Use one of: /);
  assert.throws(() => importGds(writeGds(sample()), sky, { cell: "nope" }), /no cell called nope\. Its cells: top, sub/);
  assert.equal(importGds(writeGds(sample()), sky, { cell: "sub" }).layout.shapes.length, 1, "any cell can be imported");
});

test("the built-in DRC runs on the import; OASIS reads the same", () => {
  const r = importGds(writeGds(sample()), sky);
  assert.deepEqual(r.drc, runDrc(r.layout));
  assert.ok(r.drc.some((v) => v.rule === "width" && v.layer === "MET2" && v.bbox.x1 === 20000), "the 50 nm wide strip is too narrow");
  const o = importGds(writeOasis(sample()), sky);
  assert.equal(o.layout.shapes.length, r.layout.shapes.length);
  assert.deepEqual(o.unmapped.map((x) => x.shapes), r.unmapped.map((x) => x.shapes));
  assert.deepEqual(gdsCells(sample()), ["top", "sub"]);
  assert.equal(gdsLayerTable(sky).shapes.get("65/44"), "DIFF", "the tap layer reads as diffusion");
});

for (const id of ["sky130", "gf180mcu", "ihp-sg13g2"]) {
  test(`[${id}] our own GDS reads back DRC- and LVS-clean, every drawn shape kept`, () => {
    const pdk = loadPdk(id);
    const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
    const cell = inverterCell(pdk);
    project.cells.push(cell);
    const circuit = toCircuit(cell, { pdk, project }).circuit;
    const lay = generateLayoutFromCell(circuit, { pdk });
    assert.deepEqual(runDrc(lay), []);
    const r = importGds(exportGds(lay, { pdk }), pdk);
    assert.deepEqual(r.drc, [], r.drc.map((v) => v.message).join("\n"));
    assert.deepEqual(r.unmapped.filter((u) => !u.name), [], "no layer the package does not know");
    const area = (shapes: typeof lay.shapes, layer: string) => shapes.filter((s) => s.layer === layer).reduce((a, s) => a + (s.x2 - s.x1) * (s.y2 - s.y1), 0);
    for (const layer of ["DIFF", "POLY", "MET1", "MET2", "CONT", "VIA1"]) assert.equal(area(r.layout.shapes, layer), area(lay.shapes, layer), `${layer} kept`);
    assert.deepEqual(r.layout.pins.map((p) => p.name).sort(), lay.pins.map((p) => p.name).sort(), "pins and their names kept");
    const lvs = runLvs(circuit, r.layout, { pdk });
    assert.equal(lvs.clean, true, `LVS of the imported shapes against the schematic: ${lvs.summary}`);
  });
}

test("the CLI reads a GDS as the editor would: unmapped layers with what to do, DRC, exit codes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-gds-cli-"));
  try {
    const file = join(dir, "t.gds");
    writeFileSync(file, writeGds(sample()));
    const r = await runCli(["import-gds", file, "--pdk", "sky130"]);
    assert.equal(r.code, 1, "DRC violations fail");
    assert.match(r.stdout, /^Imported top: /);
    assert.match(r.stdout, /unmapped {2}81\/4: 81\/4 is not one of the SKY130 layout layers/);
    assert.match(r.stdout, /derived {3}95\/20 \(npc\): Nothing to do/);
    assert.match(r.stdout, /DRC {7}Metal 2 is 0\.05 µm wide/);
    const j = JSON.parse((await runCli(["import-gds", file, "--pdk", "sky130", "--map", "81/4=met3,125/44=MET1", "--json"])).stdout);
    assert.deepEqual(j.unmapped, []);
    assert.equal(j.cell, "top");
    assert.equal((await runCli(["import-gds", file])).code, 2, "the PDK must be named");
    assert.match((await runCli(["import-gds", file, "--pdk", "sky130", "--map", "81/4"])).stderr, /layer\/datatype=LAYER pairs/);
    assert.match((await runCli(["import-gds", join(dir, "none.gds"), "--pdk", "sky130"])).stderr, /There is no file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

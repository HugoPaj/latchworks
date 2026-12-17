// Ways out (docs/leaving-latchworks.md): the KLayout layer properties a GDS export opens with
// (core/klayout-lyp.ts). Every GDS layer/datatype the export writes for the starter templates'
// layouts on every package has a named entry, so nothing opens in KLayout as an unnamed layer;
// test/ways-out-engine.test.ts has real KLayout and Magic open the files.

import assert from "node:assert/strict";
import { test } from "node:test";
import { foundryGdsBytes, provideFoundryGds } from "../core/foundry-cells.ts";
import { readGds, writeGds } from "../core/gds.ts";
import { klayoutLayerProperties, lypEntries } from "../core/klayout-lyp.ts";
import { exportGds, generateLayoutFromCell } from "../core/layout.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { templateProject } from "../core/model/templates.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";

const TEMPLATES = ["miller_opamp", "bandgap", "rf_lc_vco"];

for (const id of listPdkIds().filter((p) => ["sky130", "gf180mcu", "ihp-sg13g2"].includes(p))) {
  test(`[${id}] the .lyp names every layer the GDS export writes, once, with its package name`, () => {
    const pdk = loadPdk(id);
    // Without the package's data installed (CI), each foundry cell stands in as an empty structure
    // of its name: the test reads only what the export draws itself.
    const absent = new Map<string, Set<string>>();
    for (const c of Object.values(pdk.layout!.cells ?? {}))
      if (c.file && c.structure && !c.drawn && !foundryGdsBytes(id, c.file)) absent.set(c.file, (absent.get(c.file) ?? new Set()).add(c.structure));
    for (const [file, names] of absent) provideFoundryGds(id, file, writeGds({ name: "stand_in", userUnit: 0.001, dbUnit: 1e-9, cells: [...names].map((name) => ({ name })) }));
    const entries = lypEntries(pdk);
    const pairs = new Set(entries.map((e) => `${e.layer}/${e.datatype}`));
    assert.equal(pairs.size, entries.length, "one entry per GDS pair");
    for (const [key, m] of Object.entries(pdk.layout!.layers)) {
      assert.ok(entries.some((e) => e.name === `${m.name}.drawing ${m.gds[0]}/${m.gds[1]}`), `${key} drawn`);
      if (m.pin) assert.ok(pairs.has(`${m.pin[0]}/${m.pin[1]}`), `${key} pin`);
    }
    for (const e of entries) assert.match(e.color, /^#[0-9a-f]{6}$/i);
    const missing = new Map<string, string>();
    for (const t of TEMPLATES) {
      const p = templateProject(t, pdk);
      const layout = generateLayoutFromCell(toCircuit(p.cells[0], { pdk, project: p }).circuit, { pdk }, { name: t, route: true });
      // The foundry's own structures (a bipolar's GDS) and what they place carry its layers as drawn.
      const lib = readGds(exportGds(layout, { pdk }));
      const foundry = new Set(Object.values(pdk.layout!.cells ?? {}).map((c) => c.structure));
      for (let grew = true; grew; ) {
        grew = false;
        for (const c of lib.cells) if (foundry.has(c.name)) for (const r of c.refs ?? []) if (!foundry.has(r.cell)) grew = !!foundry.add(r.cell);
      }
      for (const c of lib.cells.filter((c) => !foundry.has(c.name))) {
        for (const s of [...(c.boxes ?? []), ...(c.polygons ?? []), ...(c.paths ?? [])]) if (!pairs.has(`${s.layer}/${s.datatype}`)) missing.set(`${s.layer}/${s.datatype}`, `${t}:${c.name}`);
        for (const s of c.texts ?? []) if (!pairs.has(`${s.layer}/${s.texttype}`)) missing.set(`${s.layer}/${s.texttype}`, `${t}:${c.name} text ${s.text}`);
      }
    }
    assert.deepEqual([...missing], [], "GDS pairs the export writes that the .lyp does not name");
    const xml = klayoutLayerProperties(pdk);
    assert.equal((xml.match(/<properties>/g) ?? []).length, entries.length);
    assert.ok(!/[<>&](?![a-z/!?#]|amp;|lt;|gt;)/.test(xml.replace(/<\/?[a-z-]+\/?>|<\?xml[^>]*\?>/g, "")), "names are escaped");
  });
}

test("a package without a layout section gives an empty layer list", () => {
  assert.deepEqual(lypEntries({ layout: undefined }), []);
  assert.match(klayoutLayerProperties({ layout: undefined }), /<layer-properties>\n <name\/>\n<\/layer-properties>/);
});

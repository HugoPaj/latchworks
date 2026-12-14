// MCP import_gds (tools/mcp-tools-layout.ts): a GDS or OASIS file read as the layout editor
// reads it, from a path in the project folder or as base64; a report alone, or the cell's
// session layout (into), stored in the project with save. GDS made by the code itself.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { inverterCell } from "../app/src/model/examples.ts";
import { writeGds, type GdsLibrary } from "../core/gds.ts";
import { exportGds, generateLayoutFromCell } from "../core/layout.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Project } from "../core/model/types.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { readProjectDir, writeProjectDir } from "../tools/cli.ts";
import { createMcpServer, handleJsonRpc, type McpServer } from "../tools/mcp-server.ts";

const sky = loadPdk("sky130");
let nextId = 1;

async function call(server: McpServer, args: Record<string, unknown>) {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: "import_gds", arguments: args } })) as { result?: { content: { text?: string }[]; structuredContent?: any; isError?: boolean }; error?: unknown };
  assert.ok(r.result, JSON.stringify(r.error));
  return r.result;
}

/** A met1 strip (68/20 on SKY130), and a box and a label on 81/4, which is no layout layer. */
function oddLayers(): GdsLibrary {
  return {
    name: "lib",
    userUnit: 1e-3,
    dbUnit: 1e-9,
    cells: [{ name: "odd", boxes: [{ layer: 68, datatype: 20, x1: 0, y1: 0, x2: 2000, y2: 500 }, { layer: 81, datatype: 4, x1: 0, y1: 1000, x2: 500, y2: 1500 }], texts: [{ layer: 81, texttype: 4, x: 100, y: 1100, text: "LOST" }] }],
  };
}

function inverterFolder() {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-gds-mcp-"));
  const cell = { ...inverterCell(sky), name: "inv" };
  const project: Project = { format: "latchworks.project/0", name: "gds", pdk: { id: sky.id, version: sky.version }, corner: sky.simulator.ngspice.defaultCorner, cells: [cell] };
  writeProjectDir(dir, project);
  const layout = generateLayoutFromCell(toCircuit(cell, { pdk: sky, project }).circuit, { pdk: sky });
  writeFileSync(join(dir, "inv.gds"), exportGds(layout, { pdk: sky }));
  return { dir, layout };
}

test("import_gds reports a file in the project folder without touching the project", async () => {
  const { dir, layout } = inverterFolder();
  try {
    const server = await createMcpServer({ projectDir: dir, log: () => {} });
    const r = (await call(server, { file: "inv.gds" })).structuredContent;
    assert.equal(r.ok, true, JSON.stringify(r.drc));
    assert.equal(r.pdk, "sky130");
    assert.equal(r.drc.violations, 0);
    assert.deepEqual(r.pins.sort(), layout.pins.map((p) => p.name).sort(), "pins from the labels");
    assert.ok(r.shapes > 0);
    assert.equal(r.lostTexts, 0);
    assert.match(r.summary, /^Imported /);
    assert.equal(r.into, undefined);
    assert.equal(server.runtime.get("live:inv")?.layout, undefined, "a report leaves the session layout alone");
    assert.equal(readProjectDir(dir).cells[0].layout, undefined, "and the project");
    await server.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("import_gds into a cell: the session layout, LVS against its schematic, then saved", async () => {
  const { dir } = inverterFolder();
  try {
    const server = await createMcpServer({ projectDir: dir, log: () => {} });
    const session = (await call(server, { file: join(dir, "inv.gds"), into: "inv" })).structuredContent;
    assert.equal(session.into, "inv");
    assert.equal(session.saved, false);
    assert.equal(session.lvs.clean, true, session.lvs.summary);
    assert.ok(server.runtime.get("live:inv")?.layout, "the session layout");
    assert.equal(readProjectDir(dir).cells[0].layout, undefined, "not saved without save");
    // The session layout is what the other layout tools work on.
    const svg = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: "render_view_svg", arguments: { view: "layout", cell: "inv" } } })) as { result: { isError?: boolean } };
    assert.notEqual(svg.result.isError, true);

    const saved = (await call(server, { file: "inv.gds", into: "inv", save: true })).structuredContent;
    assert.equal(saved.saved, true);
    const stored = readProjectDir(dir).cells[0].layout;
    assert.ok(stored && stored.shapes.length === saved.shapes, "stored as the cell's layout");
    await server.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("import_gds as base64: unmapped layers kept, their labels lost, a map reads them", async () => {
  const server = await createMcpServer({ project: { format: "latchworks.project/0", name: "m", pdk: { id: sky.id, version: sky.version }, corner: sky.simulator.ngspice.defaultCorner, cells: [] }, log: () => {} });
  const gdsBase64 = Buffer.from(writeGds(oddLayers())).toString("base64");
  const r = (await call(server, { gdsBase64 })).structuredContent;
  assert.equal(r.ok, false, "a lost label is not ok");
  assert.equal(r.gdsCell, "odd");
  assert.deepEqual(r.unmapped.map((u: { layer: string }) => u.layer), ["81/4"]);
  assert.equal(r.unmapped[0].shapesKept, 1);
  assert.equal(r.unmapped[0].textsLost, 1);
  assert.equal(r.keptAsDrawn, 1);
  assert.equal(r.lostTexts, 1);
  assert.match(r.unmapped[0].fix, /Map it to a layout layer/);
  const mapped = (await call(server, { gdsBase64, map: { "81/4": "met3" } })).structuredContent;
  assert.deepEqual(mapped.unmapped, []);
  assert.equal(mapped.lostTexts, 0);
  // Another package's reading of the same file, without a project of that package.
  const gf = (await call(server, { gdsBase64, pdk: "gf180mcu" })).structuredContent;
  assert.equal(gf.pdk, "gf180mcu");
  await server.close();
});

test("import_gds says what to do on bad arguments", async () => {
  const { dir } = inverterFolder();
  try {
    const server = await createMcpServer({ projectDir: dir, log: () => {} });
    const refused = async (args: Record<string, unknown>, re: RegExp) => {
      const r = await call(server, args);
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.match(r.content.map((c) => c.text ?? "").join("\n"), re);
    };
    await refused({}, /file \(a path\) or gdsBase64/);
    await refused({ file: "inv.gds", gdsBase64: "AAAA" }, /not both/);
    await refused({ file: "none.gds" }, /There is no file/);
    await refused({ file: "project.json" }, /not a \.gds or \.oas file/);
    await refused({ file: "inv.gds", save: true }, /give into too/);
    await refused({ file: "inv.gds", into: "nope" }, /No cell called "nope"/);
    await refused({ file: "inv.gds", into: "inv", pdk: "gf180mcu" }, /leave pdk out/);
    await refused({ file: "inv.gds", cell: "nope" }, /no cell called nope/);
    await refused({ file: "inv.gds", map: { "81": "MET2" } }, /like 81\/4/);
    await refused({ file: "inv.gds", pdk: "nope" }, /not installed/);
    // Reads stay inside the project folder, through symbolic links too.
    const outside = mkdtempSync(join(tmpdir(), "latchworks-gds-out-"));
    try {
      writeFileSync(join(outside, "ip.gds"), readFileSync(join(dir, "inv.gds")));
      symlinkSync(join(outside, "ip.gds"), join(dir, "leak.gds"));
      await refused({ file: join(outside, "ip.gds") }, /outside the project folder/);
      await refused({ file: "../" + basename(outside) + "/ip.gds" }, /outside the project folder/);
      await refused({ file: "leak.gds" }, /outside the project folder/);
      await refused({ file: "inv\0.gds" }, /valid path/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    await server.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

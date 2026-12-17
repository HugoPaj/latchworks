// Foundry PCells in the window (app/src/model/pcells.ts): the cells a schematic needs are asked of
// the backend before generating and handed to the generator; a cell the backend cannot draw, an
// answer that does not check out, and a backend that cannot run PCells (the desktop app) each leave
// the device to our generator with the reason; export fetches a layout's cells or says what to do.
// The backend here is a stand-in over the captured IHP rsil (test/fixtures/pcell).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { generateLayoutFromCell } from "../../core/layout.ts";
import { readGds, writeGds } from "../../core/gds.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import { foundryGdsBytes } from "../../core/foundry-cells.ts";
import { clearPcells, forgetPcellFailures, pcellFilesOf, registerPcellEngine, type PcellRecord } from "../../core/pcell.ts";
import type { Circuit } from "../../core/netlist.ts";
import { loadLayoutPcells, pcellsToFetch, preparePcells, type PcellsAnswer, type PcellsFetch } from "../src/model/pcells.ts";
import { PCELLS_NOT_IN_DESKTOP } from "../src/bridge.ts";

const pdk = loadPdk("ihp-sg13g2");
const fixtures = join(import.meta.dirname, "..", "..", "test", "fixtures", "pcell");
const captured = JSON.parse(readFileSync(join(fixtures, "rsil.json"), "utf8")) as PcellRecord;
const capturedGds = new Uint8Array(readFileSync(join(fixtures, "rsil.gds")));
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

afterEach(() => {
  clearPcells();
  registerPcellEngine(pdk.id, null);
});

const rsil = pdk.devices.find((d) => d.id === "rsil")!;
const circuit = (l = 5): Circuit => ({ format: "latchworks.circuit/0", name: "r", ground: "0", analyses: [], instances: [{ kind: "device", id: "R1", device: "rsil", conn: { p: "a", n: "b", b: "0" }, params: { w: 0.5, l } } as Circuit["instances"][number]] }) as Circuit;

/** A backend that draws rsil at 0.5 µm × 5 µm only, as the dev backend's `pcells` answers. */
function standIn(seen: unknown[] = []): PcellsFetch {
  return async (o) => {
    seen.push(o);
    const out: PcellsAnswer = { cells: [], failed: [], notes: [] };
    for (const r of o.requests ?? []) {
      const { pcellRequest } = await import("../../core/pcell.ts");
      const req = pcellRequest(pdk, r.device, r.params)!;
      if (r.params.l !== 5) {
        out.failed.push({ file: req.file, error: "the PCell rsil drew nothing at these parameters" });
        continue;
      }
      const lib = readGds(capturedGds);
      lib.cells[0].name = req.structure;
      const bytes = writeGds(lib);
      out.cells.push({ record: { ...captured, pdk: { id: pdk.id, version: pdk.version }, key: req.key, file: req.file, structure: req.structure, libraryVersion: req.libraryVersion, sha256: sha256(bytes) }, gdsBase64: Buffer.from(bytes).toString("base64") });
    }
    return out;
  };
}

test("a cell the backend draws is placed; asked once", async () => {
  const seen: unknown[] = [];
  assert.equal(pcellsToFetch(pdk, circuit()), true);
  assert.deepEqual(await preparePcells(pdk, circuit(), standIn(seen), "/p"), []);
  assert.deepEqual((seen[0] as { dir: string; requests: { device: string; params: Record<string, number> }[] }).requests.map((r) => [r.device, r.params.w, r.params.l]), [["rsil", 0.5, 5]]);
  assert.equal((seen[0] as { dir: string }).dir, "/p");
  assert.equal(pcellsToFetch(pdk, circuit()), false, "held now");
  const layout = generateLayoutFromCell(circuit(), { pdk }, { pcells: true });
  assert.equal(pcellFilesOf(layout).length, 1, layout.notes?.join("\n"));
  await preparePcells(pdk, circuit(), standIn(seen));
  assert.equal(seen.length, 1, "not asked again");
  assert.equal(pcellsToFetch(pdk, { instances: [], subcircuits: [] }), false);
  assert.equal(rsil.id, "rsil");
});

test("a cell the backend cannot draw: ours, with the reason; asked again after forgetting", async () => {
  await preparePcells(pdk, circuit(7), standIn());
  assert.equal(pcellsToFetch(pdk, circuit(7)), false, "the failure is remembered, so Generate does not loop");
  const layout = generateLayoutFromCell(circuit(7), { pdk }, { pcells: true });
  assert.deepEqual(pcellFilesOf(layout), []);
  assert.ok(layout.notes?.some((n) => /R1: drawn by Latchworks, not by IHP sg13g2_pycell_lib: the PCell rsil drew nothing/.test(n)), layout.notes?.join("\n"));
  forgetPcellFailures(pdk.id);
  assert.equal(pcellsToFetch(pdk, circuit(7)), true);
});

test("an answer that does not check out is not placed", async () => {
  const bad: PcellsFetch = async (o) => {
    const good = await standIn()(o);
    return { ...good, cells: good.cells.map((c) => ({ ...c, record: { ...c.record, sha256: "0".repeat(64) } })) };
  };
  await preparePcells(pdk, circuit(), bad);
  const layout = generateLayoutFromCell(circuit(), { pdk }, { pcells: true });
  assert.deepEqual(pcellFilesOf(layout), []);
  assert.ok(layout.notes?.some((n) => /the backend sent no cell for it/.test(n)), layout.notes?.join("\n"));
  for (const junk of [null, {}, { cells: "x", failed: 3 }, { cells: [{ record: null, gdsBase64: 5 }] }]) {
    clearPcells();
    await preparePcells(pdk, circuit(), async () => junk as unknown as PcellsAnswer);
    assert.deepEqual(pcellFilesOf(generateLayoutFromCell(circuit(), { pdk }, { pcells: true })), []);
  }
});

test("a backend that cannot run PCells (the desktop app): ours, saying to use the CLI or MCP", async () => {
  await preparePcells(pdk, circuit(), async () => {
    throw new Error(PCELLS_NOT_IN_DESKTOP);
  });
  const layout = generateLayoutFromCell(circuit(), { pdk }, { pcells: true });
  assert.ok(layout.notes?.some((n) => n.includes(PCELLS_NOT_IN_DESKTOP) && /CLI or the MCP server/.test(n)), layout.notes?.join("\n"));
});

test("export fetches the cells a layout places, or says what to do", async () => {
  await preparePcells(pdk, circuit(), standIn());
  const layout = generateLayoutFromCell(circuit(), { pdk }, { pcells: true });
  const [file] = pcellFilesOf(layout);
  const bytes = foundryGdsBytes(pdk.id, file)!;
  const answer: PcellsAnswer = { cells: [], failed: [], notes: [] };
  // Another window: nothing in memory.
  clearPcells();
  await assert.rejects(loadLayoutPcells(pdk, layout, async () => answer), /missing from the project's pcells\/ folder\. Generate the layout again/);
  await assert.rejects(loadLayoutPcells(pdk, layout, async () => {
    throw new Error(PCELLS_NOT_IN_DESKTOP);
  }), /CLI or the MCP server/);
  const { pcellRecordOf } = await import("../../core/pcell.ts");
  assert.equal(pcellRecordOf(pdk.id, file), null);
  const rec = { ...captured, pdk: { id: pdk.id, version: pdk.version }, file, key: file.slice(-16, -4), structure: `rsil_${file.slice(-16, -4)}`, sha256: sha256(bytes) };
  await loadLayoutPcells(pdk, layout, async (o) => {
    assert.deepEqual(o.files, [file]);
    return { cells: [{ record: rec, gdsBase64: Buffer.from(bytes).toString("base64") }], failed: [], notes: [] };
  });
  assert.ok(foundryGdsBytes(pdk.id, file));
});

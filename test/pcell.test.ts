// Foundry PCells without Python (core/pcell.ts, core/pcell-node.ts): the parameter templates and
// the cache key, the record's validation against hostile input, the generator placing a cell an
// engine drew (a captured IHP rsil, test/fixtures/pcell) beside an inverter clean in the built-in
// DRC and LVS, the fallback to our own generator with its note, and a project's pcells/ folder
// written and read back with no engine at all. test/pcell-engine.test.ts runs IHP's library itself
// and the foundry decks.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { generateLayoutFromCell, runDrc, runLvs, extractLayout, flattenLayout } from "../core/layout.ts";
import { diffLayoutAgainstSource, updateLayoutFromSource } from "../core/layout-eco.ts";
import { readGds, writeGds } from "../core/gds.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { clearPcells, PCELL_RECORD_FORMAT, pcellFilesOf, pcellRecordNote, pcellRecordProblems, pcellRequest, registerPcellEngine, renderPcellParams, type PcellEngine, type PcellRecord } from "../core/pcell.ts";
import { pcellCacheDir, pcellRuntimeCacheDir, pcellsForApp, pcellsReport, readProjectPcells, resetPcellRuntime, writeProjectPcells } from "../core/pcell-node.ts";
import { toCircuit, type Circuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { chain } from "./signoff-circuits.ts";

const pdk = loadPdk("ihp-sg13g2");
const fixture = (n: string) => readFileSync(join(import.meta.dirname, "fixtures", "pcell", n));
const capturedRecord = JSON.parse(fixture("rsil.json").toString("utf8")) as PcellRecord;
const capturedGds = new Uint8Array(fixture("rsil.gds"));
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
/** Draw the devices the package names a foundry PCell for with it (off by default). */
const ON = { pcells: true };

/** An engine that hands back the captured rsil (0.5 µm × 5 µm) under the request's key and name. */
let calls = 0;
const standIn: PcellEngine = (_pdk, req) => {
  calls++;
  if (req.device !== "rsil" || req.params.w !== "0.5u" || req.params.l !== "5u") return { error: "the stand-in has only rsil at 0.5 µm × 5 µm" };
  const lib = readGds(capturedGds);
  lib.cells[0].name = req.structure;
  const bytes = writeGds(lib);
  return { record: { ...capturedRecord, pdk: { id: pdk.id, version: pdk.version }, key: req.key, file: req.file, structure: req.structure, libraryVersion: req.libraryVersion, sha256: sha256(bytes) }, bytes };
};

afterEach(() => {
  clearPcells();
  registerPcellEngine(pdk.id, null);
  calls = 0;
});

/** The inverter with an rsil from its output to `tail`, as the engine test draws it. */
function besideInverter(params: Record<string, number> = {}): Circuit {
  const cell = inverterCell(pdk);
  const project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] } as any;
  const inv = toCircuit(cell, { pdk, project }).circuit;
  const out = inv.instances.find((x) => x.device === pdk.defaultDevices.nmos)!;
  return { ...inv, name: "beside", instances: [...inv.instances, ...chain(pdk, [pdk.devices.find((d) => d.id === "rsil")!], out.conn.d, "tail", params)] };
}

test("parameter templates: a value in text, a whole template as the number, a missing one refused", () => {
  const pcell = { engine: "klayout-python" as const, library: "L", cell: "c", params: { w: "{w}u", l: "{l}", n: 3, flag: true, both: "{w}x{l}" }, pins: {} };
  assert.deepEqual(renderPcellParams(pcell, { w: 0.1 + 0.2, l: 5 }), { w: "0.3u", l: 5, n: 3, flag: true, both: "0.3x5" });
  assert.throws(() => renderPcellParams(pcell, { w: 1 }), /reads \{l\}.*Fix layout\.devices/);
  assert.throws(() => renderPcellParams(pcell, { w: Number.NaN, l: 1 }), /reads \{w\}/);
});

test("the cache key follows the package, the library, the cell and the parameters", () => {
  const a = pcellRequest(pdk, "rsil", { w: 0.5, l: 5, m: 1 })!;
  assert.match(a.file, /^pcells\/rsil-[0-9a-f]{12}\.gds$/);
  assert.equal(a.structure, `rsil_${a.key}`);
  assert.deepEqual(a.params, { w: "0.5u", l: "5u", Calculate: "R" });
  // m is ours (copies), not the PCell's: it does not change the cell.
  assert.equal(pcellRequest(pdk, "rsil", { w: 0.5, l: 5, m: 4 })!.key, a.key);
  assert.notEqual(pcellRequest(pdk, "rsil", { w: 0.5, l: 6, m: 1 })!.key, a.key);
  assert.notEqual(pcellRequest({ ...pdk, version: "9.9" }, "rsil", { w: 0.5, l: 5, m: 1 })!.key, a.key);
  const lib = pdk.layout!.pcellLibraries!.SG13_dev;
  const other = { ...pdk, layout: { ...pdk.layout!, pcellLibraries: { SG13_dev: { ...lib, version: "another" } } } };
  assert.notEqual(pcellRequest(other, "rsil", { w: 0.5, l: 5, m: 1 })!.key, a.key);
  assert.equal(pcellRequest(pdk, pdk.defaultDevices.nmos, { w: 1, l: 1 }), null, "a device without a PCell");
});

test("a record read from a project is checked: hostile input is refused with why", () => {
  const good = { ...capturedRecord };
  assert.deepEqual(pcellRecordProblems(good, sha256(capturedGds)), []);
  const cases: [unknown, RegExp][] = [
    [null, /not a JSON object/],
    [[good], /not a JSON object/],
    ["text", /not a JSON object/],
    [{ ...good, format: "latchworks.pcell/9" }, /format/],
    [{ ...good, file: "pcells/../../etc/passwd-1f987045543f.gds" }, /not a pcells\/<device>-<key>\.gds name/],
    [{ ...good, file: "/abs/rsil-1f987045543f.gds" }, /not a pcells/],
    [{ ...good, file: "pcells/rsil-1F987045543F.gds" }, /not a pcells/],
    [{ ...good, device: "" }, /no device/],
    [{ ...good, device: 7 }, /no device/],
    [{ ...good, pdk: "ihp-sg13g2" }, /names no PDK/],
    [{ ...good, bbox: [0, 0, 1] }, /bbox/],
    [{ ...good, bbox: [0, 0, 1, Number.NaN] }, /bbox/],
    [{ ...good, layers: [{ gds: [70000, 0], bbox: [0, 0, 1, 1] }] }, /layers/],
    [{ ...good, layers: [{ gds: [1.5, 0], bbox: [0, 0, 1, 1] }] }, /layers/],
    [{ ...good, layers: "all" }, /layers/],
    [{ ...good, pins: [{ name: "p", term: 3, gds: [8, 2], box: [0, 0, 1, 1] }] }, /pins/],
    [{ ...good, pins: [null] }, /pins/],
    [{ ...good, params: [] }, /no parameters/],
  ];
  for (const [rec, re] of cases) {
    const p = pcellRecordProblems(rec);
    assert.ok(p.some((x) => re.test(x)), `${JSON.stringify(rec)?.slice(0, 80)}: ${p.join("; ")}`);
  }
  assert.ok(pcellRecordProblems(good, "0".repeat(64)).some((x) => /SHA-256/.test(x)), "bytes that are not the recorded ones");
});

test("no engine: the device is drawn by our generator, with a note offering the add-on", () => {
  registerPcellEngine(pdk.id, null);
  const circuit = besideInverter();
  const layout = generateLayoutFromCell(circuit, { pdk }, ON);
  assert.deepEqual(pcellFilesOf(layout), []);
  assert.ok(layout.notes?.some((n) => /drawn by Latchworks, not by IHP sg13g2_pycell_lib/.test(n) && /PCell runtime add-on/.test(n)), layout.notes?.join("\n"));
  assert.deepEqual(runDrc(layout), []);
  assert.equal(runLvs(circuit, layout, { pdk }).clean, true);
  // By default every device is ours, with no note: a layout does not depend on what is installed.
  assert.ok(!generateLayoutFromCell(circuit, { pdk }).notes?.some((n) => /pycell_lib/.test(n)));
});

test("the engine's cell placed beside an inverter: built-in DRC and LVS clean, w and l read from the cell", () => {
  registerPcellEngine(pdk.id, standIn);
  const circuit = besideInverter();
  const layout = generateLayoutFromCell(circuit, { pdk }, ON);
  const files = pcellFilesOf(layout);
  assert.equal(files.length, 1, layout.notes?.join("\n"));
  const ref = layout.refs!.find((r) => layout.library?.[r.cell]?.foundry?.pcell)!;
  assert.equal(ref.rot, 90, "a resistor drawn along y is turned so its pins' risers stand apart");
  assert.deepEqual(runDrc(layout), []);
  const lvs = runLvs(circuit, layout, { pdk });
  assert.equal(lvs.clean, true, JSON.stringify(lvs).slice(0, 800));
  const ex = extractLayout(flattenLayout(layout), { pdk });
  const r = ex.devices.find((d) => d.device === "rsil")!;
  assert.equal(r.w, 0.5);
  assert.equal(r.l, 5);
  // A schematic of another length fails LVS against the drawn cell.
  const longer = { ...circuit, instances: circuit.instances.map((i) => (i.device === "rsil" ? { ...i, params: { ...i.params, l: 6 } } : i)) };
  assert.equal(runLvs(longer, layout, { pdk }).clean, false);
  // In sync with its schematic, and an update keeps the PCell's cell.
  assert.equal(diffLayoutAgainstSource(circuit, layout, { pdk }).inSync, true);
  const wider = { ...circuit, instances: circuit.instances.map((i) => (i.device === pdk.defaultDevices.nmos ? { ...i, params: { ...i.params, w: (i.params?.w ?? 1) * 2 } } : i)) };
  const eco = updateLayoutFromSource(wider, layout, { pdk });
  assert.deepEqual(pcellFilesOf(eco.layout), files);
  // By default the device is ours, whatever this computer has.
  assert.deepEqual(pcellFilesOf(generateLayoutFromCell(circuit, { pdk })), []);
  // Drawn once: the next generation takes the cell already handed over.
  generateLayoutFromCell(circuit, { pdk }, ON);
  assert.equal(calls, 1);
});

test("an engine that fails: our generator draws it, with the reason, and the failure is not retried", () => {
  registerPcellEngine(pdk.id, standIn);
  const circuit = besideInverter({ l: 7 });
  const layout = generateLayoutFromCell(circuit, { pdk }, ON);
  assert.deepEqual(pcellFilesOf(layout), []);
  assert.ok(layout.notes?.some((n) => /the stand-in has only rsil/.test(n) && /Check the parameters/.test(n)), layout.notes?.join("\n"));
  generateLayoutFromCell(circuit, { pdk }, ON);
  assert.equal(calls, 1);
});

test("a project keeps its cells in pcells/ and reads them back with no engine", () => {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-pcell-"));
  try {
    registerPcellEngine(pdk.id, standIn);
    const circuit = besideInverter();
    const layout = generateLayoutFromCell(circuit, { pdk }, ON);
    const [file] = pcellFilesOf(layout);
    assert.deepEqual(writeProjectPcells(dir, pdk.id, [layout]), [file]);
    assert.deepEqual(writeProjectPcells(dir, pdk.id, [layout]), [], "unchanged files are left alone");
    // A fresh process: no engine, nothing in memory.
    clearPcells();
    registerPcellEngine(pdk.id, null);
    assert.deepEqual(readProjectPcells(dir, pdk), []);
    const again = generateLayoutFromCell(circuit, { pdk }, ON);
    assert.deepEqual(pcellFilesOf(again), [file]);
    assert.equal(runLvs(circuit, again, { pdk }).clean, true);

    // Another library version: kept as drawn, with a note.
    const json = join(dir, file.replace(/\.gds$/, ".json"));
    const rec = JSON.parse(readFileSync(json, "utf8"));
    writeFileSync(json, JSON.stringify({ ...rec, libraryVersion: "IHP-Open-PDK 0000000" }));
    clearPcells();
    const notes = readProjectPcells(dir, pdk);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /kept as drawn/);
    assert.equal(pcellRecordNote(pdk, { ...rec, libraryVersion: "IHP-Open-PDK 0000000" }), notes[0]);

    // Damaged: left out, with what to do.
    for (const [text, re] of [["{", /not JSON/], [JSON.stringify({ ...rec, sha256: "0".repeat(64) }), /SHA-256/], [JSON.stringify({ ...rec, pdk: { id: "sky130", version: "1" } }), /sky130 cell/], [JSON.stringify({ ...rec, file: "pcells/rsil-000000000000.gds" }), /names the file/]] as const) {
      writeFileSync(json, text);
      clearPcells();
      const n = readProjectPcells(dir, pdk);
      assert.ok(n.some((x) => re.test(x) && /Regenerate/.test(x)), n.join("\n"));
      assert.deepEqual(pcellFilesOf(generateLayoutFromCell(circuit, { pdk }, ON)), [], "not placed");
    }
    rmSync(join(dir, file));
    writeFileSync(json, JSON.stringify(rec));
    assert.ok(readProjectPcells(dir, pdk).some((x) => /no GDS beside it/.test(x)));
    assert.equal(rec.format, PCELL_RECORD_FORMAT);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a project's pcells/ is never read or written through a link, and only pcells/<device>-<key>.gds names are served", { skip: process.platform === "win32" ? "symbolic links need privileges on Windows" : false }, () => {
  const root = mkdtempSync(join(tmpdir(), "latchworks-pcell-links-"));
  try {
    registerPcellEngine(pdk.id, standIn);
    const layout = generateLayoutFromCell(besideInverter(), { pdk }, ON);
    const [file] = pcellFilesOf(layout);
    const outside = join(root, "outside");
    mkdirSync(outside);

    // pcells/ a link to a folder outside the project: refused both ways, nothing written there.
    const a = join(root, "a");
    mkdirSync(a);
    symlinkSync(outside, join(a, "pcells"));
    assert.throws(() => writeProjectPcells(a, pdk.id, [layout]), /not a folder.*Make it a folder/);
    assert.deepEqual(readdirSync(outside), []);
    assert.match(readProjectPcells(a, pdk).join("\n"), /not a folder/);
    // Also when the folder it leads to already holds the very cells: refused, not taken as saved.
    const real = join(root, "real");
    assert.deepEqual(writeProjectPcells(real, pdk.id, [layout]), [file]);
    rmSync(join(a, "pcells"));
    symlinkSync(join(real, "pcells"), join(a, "pcells"));
    assert.throws(() => writeProjectPcells(a, pdk.id, [layout]), /not a folder/);
    assert.deepEqual(pcellsReport(pdk, a).cells, [], "the report lists nothing through the link");
    // A dangling link and a file: the same refusal and note, never a crash.
    for (const make of [() => symlinkSync(join(root, "nowhere"), join(a, "pcells")), () => writeFileSync(join(a, "pcells"), "x")]) {
      rmSync(join(a, "pcells"), { force: true });
      make();
      assert.throws(() => writeProjectPcells(a, pdk.id, [layout]), /not a folder/);
      assert.match(readProjectPcells(a, pdk).join("\n"), /not a folder/);
      assert.deepEqual(pcellsReport(pdk, a).cells, []);
    }

    // A cell's GDS a link to a file outside: replaced by the cell, the outside file untouched.
    const b = join(root, "b");
    mkdirSync(join(b, "pcells"), { recursive: true });
    const target = join(outside, "keep.gds");
    writeFileSync(target, "keep");
    symlinkSync(target, join(b, file));
    assert.deepEqual(writeProjectPcells(b, pdk.id, [layout]), [file]);
    assert.equal(readFileSync(target, "utf8"), "keep");
    assert.ok(lstatSync(join(b, file)).isFile() && !lstatSync(join(b, file)).isSymbolicLink());
    assert.deepEqual(readdirSync(join(b, "pcells")).filter((n) => n.endsWith(".tmp")), [], "no temporary file left");

    // A record that is a link: not read.
    const json = join(b, file.replace(/\.gds$/, ".json"));
    const text = readFileSync(json, "utf8");
    rmSync(json);
    writeFileSync(join(outside, "rec.json"), text);
    symlinkSync(join(outside, "rec.json"), json);
    clearPcells();
    assert.match(readProjectPcells(b, pdk).join("\n"), /not a plain file/);

    // The app's backend serves only cell names, never a path out of the cache.
    for (const bad of ["pcells/../../../etc/passwd.gds", "../rsil-0123456789ab.gds", "pcells/sub/rsil-0123456789ab.gds", "pcells/rsil-0123456789ab.json"]) {
      const ans = pcellsForApp(pdk, { files: [bad] });
      assert.deepEqual(ans.cells, []);
      assert.match(ans.failed[0]?.error ?? "", /is not a pcells\/<device>-<key>\.gds name/, bad);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the cache is the runtime's own: a cell another runtime drew, or one with no runtime, is not served", { skip: process.platform === "win32" ? "the stand-in runtime is a shell script" : false }, () => {
  const root = mkdtempSync(join(tmpdir(), "latchworks-pcell-cache-"));
  const saved = { cache: process.env.LATCHWORKS_CACHE, python: process.env.LATCHWORKS_PYTHON };
  const plant = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    const base = join(dir, capturedRecord.file.slice("pcells/".length).replace(/\.gds$/, ""));
    writeFileSync(`${base}.gds`, capturedGds);
    writeFileSync(`${base}.json`, JSON.stringify(capturedRecord));
  };
  const served = () => {
    clearPcells();
    return pcellsForApp(pdk, { files: [capturedRecord.file] }).cells.length === 1;
  };
  try {
    process.env.LATCHWORKS_CACHE = root;
    registerPcellEngine(pdk.id, standIn);
    const layout = generateLayoutFromCell(besideInverter(), { pdk }, ON);
    assert.deepEqual(pcellFilesOf(layout), [capturedRecord.file]);
    // Where the cache kept cells before it was kept per runtime, and in another runtime's folder.
    plant(pcellCacheDir(pdk.id));
    plant(join(pcellCacheDir(pdk.id), "0123456789ab"));

    // No runtime: nothing is served from the cache, and nothing from it is saved into a project.
    process.env.LATCHWORKS_PYTHON = join(root, "no-python");
    resetPcellRuntime();
    assert.equal(pcellRuntimeCacheDir(pdk.id), null);
    assert.equal(served(), false);
    assert.deepEqual(writeProjectPcells(join(root, "project"), pdk.id, [layout]), []);

    // A runtime (a stand-in that answers the probe): the other folders are still not its own.
    const py = join(root, "python");
    writeFileSync(py, `#!/bin/sh\ncat >/dev/null\necho '{"ok":true,"python":"3.12.0","klayout":"0.30.14"}'\n`);
    chmodSync(py, 0o755);
    process.env.LATCHWORKS_PYTHON = py;
    resetPcellRuntime();
    const own = pcellRuntimeCacheDir(pdk.id);
    assert.ok(own && !["", "0123456789ab"].includes(own.slice(pcellCacheDir(pdk.id).length + 1)), own ?? "no runtime");
    assert.equal(served(), false);
    // Its own folder is.
    plant(own);
    assert.equal(served(), true);
    assert.deepEqual(writeProjectPcells(join(root, "project"), pdk.id, [layout]), [capturedRecord.file]);
  } finally {
    for (const [k, v] of [["LATCHWORKS_CACHE", saved.cache], ["LATCHWORKS_PYTHON", saved.python]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetPcellRuntime();
    rmSync(root, { recursive: true, force: true });
  }
});

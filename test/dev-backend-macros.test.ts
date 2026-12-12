// The dev backend's macro handlers (tools/dev-backend.ts `macroHandlers`, over
// core/digital-macro-node.ts and core/digital-harden-node.ts): listing, reading and writing
// macros/<cell>/ with the content hash checked, importing a macro hardened elsewhere, hardening's
// honest refusal on a package without standard cells, and path containment throughout.
//   node --test test/dev-backend-macros.test.ts

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { importHardenedMacro, macroSignoffStatus, type LocalMacroInfo } from "../core/digital-macro.ts";
import { macroSignoffRecordOf, mergeMacroSignoff } from "../core/macro-signoff.ts";
import type { SignoffReport } from "../core/signoff.ts";
import { handlers } from "../tools/dev-backend.ts";
import { CELL, CDL, LEF, LIB, VERILOG, base } from "./macro-fixture.ts";
import { installSynthPdks, NO_STDCELLS } from "./digital-fixture.ts";

const call = async (method: string, args: Record<string, unknown>) => handlers[method](args);

function project(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "lw-macros-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "project.json"), "{}\n");
  return dir;
}

/**
 * The synthetic custom packages, among them one without `layout.stdCells` (NO_STDCELLS): a bundled
 * package checks a macro's cells against its library's CDL, which the fixture's stand-in cells are not in.
 */
function noStdCellsPackage(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "lw-nostd-"));
  const restore = installSynthPdks(root);
  t.after(() => {
    restore();
    rmSync(root, { recursive: true, force: true });
  });
  return NO_STDCELLS;
}

function sourceFolder(t: { after: (fn: () => void) => void }) {
  const src = mkdtempSync(join(tmpdir(), "lw-macro-src-"));
  t.after(() => rmSync(src, { recursive: true, force: true }));
  writeFileSync(join(src, `${CELL}.gds`), base.gds);
  writeFileSync(join(src, `${CELL}.lef`), LEF);
  writeFileSync(join(src, `${CELL}.cdl`), CDL);
  writeFileSync(join(src, `${CELL}.lib`), LIB);
  writeFileSync(join(src, `${CELL}.v`), VERILOG);
  return src;
}

function writeFiles(over: Record<string, unknown> = {}) {
  const r = importHardenedMacro({ ...base, behavioralVerilog: VERILOG });
  assert.ok(r.ok);
  return {
    manifest: r.manifest,
    files: {
      "macro.json": { text: JSON.stringify(r.manifest) },
      [`${CELL}.gds`]: { base64: Buffer.from(r.files.gds).toString("base64") },
      [`${CELL}.lef`]: { text: LEF },
      [`${CELL}.cdl`]: { text: CDL },
      [`${CELL}.lib`]: { text: LIB },
      [`${CELL}.v`]: { text: VERILOG },
      [`${CELL}.spef`]: { text: "*SPEF \"IEEE 1481-1998\"\n" },
      ...over,
    },
  };
}

test("writeMacro, listMacros and readMacro round-trip with the content hash checked", async (t) => {
  const dir = project(t);
  assert.deepEqual(await call("listMacros", { dir }), []);
  const { manifest, files } = writeFiles();
  const out = (await call("writeMacro", { dir, cellName: CELL, files })) as { dir: string };
  assert.equal(out.dir, join(dir, "macros", CELL));
  assert.deepEqual(readdirSync(join(dir, "macros")), [CELL], "no staging folder is left behind");
  const list = (await call("listMacros", { dir })) as LocalMacroInfo[];
  assert.equal(list.length, 1);
  assert.equal(list[0].cellName, CELL);
  assert.equal(list[0].hashOk, true);
  assert.equal(list[0].filesPresent, true);
  assert.equal(list[0].localContentHash, manifest.contentHash);
  const read = (await call("readMacro", { dir, cellName: CELL })) as { manifest: { contentHash: string }; views: Record<string, string> };
  assert.equal(read.manifest.contentHash, manifest.contentHash);
  assert.equal(read.views.lef, LEF);
  assert.equal(read.views.verilog, VERILOG);
  assert.match(read.views.spef, /SPEF/);
  assert.ok(!("gdsBase64" in read), "a metadata read leaves the GDS out");
  const withGds = (await call("readMacro", { dir, cellName: CELL, includeGds: true })) as { gdsBase64?: string };
  assert.deepEqual(new Uint8Array(Buffer.from(withGds.gdsBase64 ?? "", "base64")), new Uint8Array(readFileSync(join(dir, "macros", CELL, `${CELL}.gds`))));
  assert.equal(withGds.gdsBase64, files[`${CELL}.gds`].base64, "the GDS comes back byte for byte");
  assert.equal(await call("readMacro", { dir, cellName: "nothere" }), null);

  // Files that are not the manifest's are refused and the old copy stays.
  await assert.rejects(call("writeMacro", { dir, cellName: CELL, files: writeFiles({ [`${CELL}.lib`]: { text: LIB.replace("200", "300") } }).files }), /hash to/);
  assert.equal(((await call("listMacros", { dir })) as LocalMacroInfo[])[0].hashOk, true);

  // A file changed on disk after the manifest: listed, with the hash of the files as they are.
  writeFileSync(join(dir, "macros", CELL, `${CELL}.lib`), LIB.replace("200", "300"));
  const stale = ((await call("listMacros", { dir })) as LocalMacroInfo[])[0];
  assert.equal(stale.hashOk, false);
  assert.notEqual(stale.localContentHash, manifest.contentHash);
});

test("writeMacroSignoff keeps a sign-off record of the macro's own files beside it, and listMacros gives it back", async (t) => {
  const dir = project(t);
  const { manifest, files } = writeFiles();
  await call("writeMacro", { dir, cellName: CELL, files });
  assert.equal(((await call("listMacros", { dir })) as LocalMacroInfo[])[0].signoff, null, "no record yet");
  const report = (check: string, clean: boolean) => ({ check, title: check, status: "ran", clean, findings: clean ? [] : [{}], summary: clean ? "clean" : "1 finding" }) as unknown as SignoffReport;
  const drc = macroSignoffRecordOf(manifest.contentHash, "p", [report("drc-magic", true)], "2026-01-01T00:00:00Z")!;
  await call("writeMacroSignoff", { dir, cellName: CELL, record: drc });
  const lvs = macroSignoffRecordOf(manifest.contentHash, "p", [report("lvs-netgen", true), { ...report("drc-klayout", true), status: "missing" } as SignoffReport], "2026-01-02T00:00:00Z")!;
  assert.deepEqual(lvs.checks.map((c) => c.check), ["lvs-netgen"], "a deck that did not run is not recorded");
  // The window merges the new run over the old record before writing; the handler keeps a merged record as it is.
  await call("writeMacroSignoff", { dir, cellName: CELL, record: mergeMacroSignoff(drc, lvs) });
  const listed = ((await call("listMacros", { dir })) as LocalMacroInfo[])[0].signoff!;
  assert.deepEqual(listed.checks.map((c) => c.check), ["drc-magic", "lvs-netgen"]);
  assert.equal(macroSignoffStatus(CELL, manifest.contentHash, listed, ["drc-magic", "lvs-netgen"]).state, "signed-off");
  assert.equal(macroSignoffStatus(CELL, manifest.contentHash, listed, ["drc-magic", "drc-klayout", "lvs-netgen"]).state, "incomplete");
  // A record of other files, a malformed one, or one for a macro the project lacks is refused.
  await assert.rejects(call("writeMacroSignoff", { dir, cellName: CELL, record: { ...drc, contentHash: "f".repeat(64) } }), /changed during sign-off/);
  await assert.rejects(call("writeMacroSignoff", { dir, cellName: CELL, record: { contentHash: manifest.contentHash } }), /no pdk or date/);
  await assert.rejects(call("writeMacroSignoff", { dir, cellName: "other", record: drc }), /macros\/other\/ is missing/);
  await assert.rejects(async () => call("writeMacroSignoff", { dir, cellName: "../x", record: drc }));
  // A record of other files than the folder's now (hardened again) reads as stale.
  assert.equal(macroSignoffStatus(CELL, "0".repeat(64), listed, ["drc-magic"]).state, "stale");
  // Writing the macro again replaces its folder, and with it the record.
  await call("writeMacro", { dir, cellName: CELL, files });
  assert.equal(((await call("listMacros", { dir })) as LocalMacroInfo[])[0].signoff, null);
});

test("importMacro checks a folder against the package and writes macros/<cell>/", async (t) => {
  const dir = project(t);
  const source = sourceFolder(t);
  const pdkId = noStdCellsPackage(t);
  const r = (await call("importMacro", { dir, source, pdkId })) as { ok: boolean; manifest: { cellName: string; contentHash: string }; entry: { abstract?: { pins: unknown[] } }; notes: string[]; saved: string };
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.manifest.cellName, CELL);
  assert.equal(r.saved, join(dir, "macros", CELL));
  assert.ok(r.entry.abstract && r.entry.abstract.pins.length > 0, "the project's record carries the LEF abstract");
  assert.ok(!("gds" in (r.entry as object)), "the project's record carries no GDS");
  const list = (await call("listMacros", { dir })) as LocalMacroInfo[];
  assert.equal(list[0].hashOk, true);
  assert.equal(list[0].localContentHash, r.manifest.contentHash);

  // A broken macro is refused with what to do, and nothing is written.
  const empty = mkdtempSync(join(tmpdir(), "lw-macro-empty-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const none = (await call("importMacro", { dir, source: empty, pdkId })) as { ok: boolean; error: string; fix: string };
  assert.equal(none.ok, false);
  assert.match(none.error, /GDS/);
  assert.ok(none.fix);
});

test("hardenDigital refuses honestly where it cannot run", async (t) => {
  const dir = project(t);
  // Every bundled package declares its standard cells: the refusal is shown on a custom package without.
  noStdCellsPackage(t);
  const empty = (await call("hardenDigital", { dir, pdkId: NO_STDCELLS, verilog: "  " })) as { ok: boolean; step: string; fix: string };
  assert.equal(empty.ok, false);
  assert.equal(empty.step, "input");
  const r = (await call("hardenDigital", { dir, pdkId: NO_STDCELLS, verilog: "module t(input a, output y); assign y = a; endmodule" })) as { ok: boolean; step: string; error: string; fix: string };
  assert.equal(r.ok, false);
  assert.equal(r.step, "library");
  assert.match(r.error, /standard-cell library/);
  assert.match(r.fix, /Import a macro/);
  assert.equal(existsSync(join(dir, "macros")), false);
});

test("hardenDigital takes the project's RTL files, constraints and top", async (t) => {
  const dir = project(t);
  noStdCellsPackage(t);
  const files = {
    "top.v": '`include "defs.vh"\nmodule chip (input a, output y);\n  buf_cell u (.a(a), .y(y));\nendmodule\n',
    "buf_cell.v": "module buf_cell (input a, output y); assign y = a; endmodule\n",
    "defs.vh": "`define W 1\n",
  };
  const sdc = "create_clock -name clk -period 10 [get_ports a]\n";
  // Past the input checks with several files, the SDC and the top, to the package's missing library.
  const r = (await call("hardenDigital", { dir, pdkId: NO_STDCELLS, verilogFiles: files, sdc, top: "chip" })) as { ok: boolean; step: string; error: string };
  assert.deepEqual([r.ok, r.step], [false, "library"]);
  // An unsafe file name, or files with no module, stop at the input.
  const unsafe = (await call("hardenDigital", { dir, pdkId: NO_STDCELLS, verilogFiles: { "../x.v": files["top.v"] } })) as { ok: boolean; step: string; fix: string };
  assert.deepEqual([unsafe.ok, unsafe.step], [false, "input"]);
  assert.match(unsafe.fix, /\.v, \.sv/);
  const headers = (await call("hardenDigital", { dir, pdkId: NO_STDCELLS, verilogFiles: { "defs.vh": files["defs.vh"] } })) as { ok: boolean; step: string };
  assert.deepEqual([headers.ok, headers.step], [false, "input"]);
  // A bad top name is refused before anything runs.
  const top = (await call("hardenDigital", { dir, pdkId: NO_STDCELLS, verilogFiles: files, top: "../chip" })) as { ok: boolean; step: string };
  assert.deepEqual([top.ok, top.step], [false, "input"]);
  assert.equal(existsSync(join(dir, "macros")), false);
});

test("hardenDigital runs as a child process that cancel stops, and says it was cancelled", async (t) => {
  const dir = project(t);
  const verilog = "module t(input a, output y); assign y = a; endmodule";
  // Stopped while it runs: the child is killed and nothing is written.
  const running = call("hardenDigital", { dir, pdkId: "sky130", verilog, job: "harden-cancel-1" }) as Promise<{ ok: boolean; cancelled?: boolean; step: string; fix: string }>;
  await new Promise((r) => setTimeout(r, 150));
  await call("cancel", { jobs: ["harden-cancel-1"] });
  const r = await running;
  assert.deepEqual([r.ok, r.cancelled, r.step], [false, true, "cancelled"]);
  assert.ok(r.fix);
  // Stopped before it started.
  await call("cancel", { jobs: ["harden-cancel-2"] });
  const early = (await call("hardenDigital", { dir, pdkId: "sky130", verilog, job: "harden-cancel-2" })) as { ok: boolean; cancelled?: boolean };
  assert.deepEqual([early.ok, early.cancelled], [false, true]);
  assert.equal(existsSync(join(dir, "macros")), false);
});

test("the macro handlers keep to the project's macros folder", async (t) => {
  const dir = project(t);
  const source = sourceFolder(t);
  const protectedDir = process.platform === "win32" ? "C:\\Windows" : "/etc";
  // Project folders with traversal, protected folders.
  for (const bad of [`${dir}/../x`, join(homedir(), ".ssh"), protectedDir, ""]) {
    await assert.rejects(async () => call("listMacros", { dir: bad }), `listMacros should refuse ${bad}`);
    await assert.rejects(async () => call("readMacro", { dir: bad, cellName: CELL }), `readMacro should refuse ${bad}`);
    await assert.rejects(async () => call("importMacro", { dir: bad, source, pdkId: "gf180mcu" }), `importMacro should refuse ${bad}`);
  }
  // Cell names that would leave macros/.
  for (const name of ["..", "../evil", "a/b", "a\\b", ".hidden", "1x", ""]) {
    await assert.rejects(async () => call("readMacro", { dir, cellName: name }), `readMacro should refuse ${name}`);
    await assert.rejects(async () => call("writeMacro", { dir, cellName: name, files: writeFiles().files }), `writeMacro should refuse ${name}`);
    if (name) await assert.rejects(async () => call("importMacro", { dir, source, pdkId: "gf180mcu", cell: name }), `importMacro should refuse cell ${name}`);
  }
  // Source folders with traversal or protected.
  for (const bad of [`${source}/../x`, join(homedir(), ".ssh"), protectedDir]) await assert.rejects(async () => call("importMacro", { dir, source: bad, pdkId: "gf180mcu" }), `importMacro should refuse source ${bad}`);
  // File names inside the folder.
  await assert.rejects(async () => call("writeMacro", { dir, cellName: CELL, files: writeFiles({ "../evil.v": { text: "x" } }).files }), /Refusing macro file name/);
  assert.equal(existsSync(join(dir, "evil.v")), false);
  // A macro folder that is a link out of the project is neither listed nor read.
  if (process.platform !== "win32") {
    const outside = mkdtempSync(join(tmpdir(), "lw-macro-outside-"));
    t.after(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, "macro.json"), JSON.stringify(writeFiles().manifest));
    mkdirSync(join(dir, "macros"), { recursive: true });
    symlinkSync(outside, join(dir, "macros", "LINKED"));
    assert.deepEqual(await call("listMacros", { dir }), []);
    assert.equal(await call("readMacro", { dir, cellName: "LINKED" }), null);
  }
  assert.equal(existsSync(join(dir, "macros", CELL)), false);
});

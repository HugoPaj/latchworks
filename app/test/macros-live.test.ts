// The project's hardened macros in the app: `Project.macros` saved in project.json, carried by a
// live session's shared document (manifest and abstract only, never the GDS), and the Foundry
// tab's live sync state (`macroSyncRows` over `evaluateMacroSyncState`) as the local folder changes.
//   node --test test/macros-live.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { SharedProject, writeProject } from "../src/collab/shared.ts";
import { fromFiles, toFiles } from "../src/model/files.ts";
import { base64Bytes, importMacroFromSource, localMacroSignoff, macroLayoutFromGds, macroPlaceTargets, macroWriteFiles, MACRO_SIGNOFF_BADGE, MACRO_SYNC_BADGE, projectMacroLayouts, withProjectMacro, yosysStatusView, hardenJobName, type MacroFileData } from "../src/model/macros.ts";
import { useDigitalRun, resetDigitalState } from "../src/ui/digital-bridge.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import { inferLocalToolchain, macroSyncRows, type LocalMacroInfo, type MacroManifest, type MacroToolchain } from "../../core/digital-macro.ts";
import type { Project } from "../../core/model/types.ts";
import type { AddonStatus } from "../../core/addons.ts";
import { CELL, CDL, LEF, LIB, VERILOG, base } from "../../test/macro-fixture.ts";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** The fixture macro imported as the desktop app does it: the folder's files, checked in the window. */
function imported(cellName = CELL) {
  const source: Record<string, MacroFileData> = {
    [`${CELL}.gds`]: { base64: b64(base.gds) },
    [`${CELL}.lef`]: { text: LEF },
    [`${CELL}.cdl`]: { text: CDL },
    [`${CELL}.lib`]: { text: LIB },
    [`${CELL}.v`]: { text: VERILOG },
    "README.txt": { text: "not part of the macro" },
  };
  const { reply, write } = importMacroFromSource(source, null, { pdkId: "sky130", cell: cellName });
  assert.ok(reply.ok, JSON.stringify(reply));
  assert.ok(write);
  return { reply, write };
}

const project = (): Project => ({
  format: "latchworks.project/0",
  name: "chip",
  pdk: { id: "sky130", version: "1" },
  corner: "tt",
  cells: [{ id: "c1", name: "top", parts: [], wires: [] }],
});

test("the desktop import checks a folder's files and gives the files to write and a light project record", () => {
  const { reply, write } = imported();
  assert.ok(reply.ok);
  assert.equal(reply.manifest.cellName, CELL);
  assert.equal(reply.manifest.origin, "imported");
  assert.ok(reply.entry.abstract, "the LEF gives the placement abstract");
  assert.equal(reply.entry.abstract!.contentHash, reply.manifest.contentHash);
  assert.deepEqual(Object.keys(write!).sort(), ["ctr4.cdl", "ctr4.gds", "ctr4.lef", "ctr4.lib", "ctr4.v", "macro.json"]);
  assert.deepEqual(write![`${CELL}.gds`], { base64: b64(base.gds) });
  assert.match(reply.notes[0], /declares no standard-cell library/);
  // A folder without a GDS is refused with what to do.
  const none = importMacroFromSource({ [`${CELL}.lef`]: { text: LEF } }, null, { pdkId: "sky130" });
  assert.equal(none.reply.ok, false);
  assert.ok(!none.reply.ok && /GDS/.test(none.reply.error) && none.reply.fix);
  // The files the bridge writes for a manifest.
  const again = macroWriteFiles(reply.manifest, { gds: base.gds, lef: LEF, cdl: CDL, lib: LIB }, { spef: "*SPEF\n" });
  assert.deepEqual(Object.keys(again).sort(), ["ctr4.cdl", "ctr4.gds", "ctr4.lef", "ctr4.lib", "ctr4.spef", "macro.json"]);
});

test("the Foundry tab names the Yosys a harden would run, and says what to do when there is none", () => {
  const row = (over: Partial<AddonStatus>): AddonStatus => ({ id: "yosys", name: "Yosys", description: "", version: "0.58.0", license: "ISC", homepage: "", capabilities: [], kind: "wasm", platform: null, available: true, size: null, installed: false, installedVersion: null, path: "/addons/yosys", program: null, source: null, ...over });
  assert.deepEqual(yosysStatusView(undefined), { label: "Checking…", tone: null });
  const bundled = yosysStatusView(row({ program: "/app/resources/yosys/yosys.wasm", source: "bundled" }));
  assert.deepEqual([bundled.label, bundled.tone, bundled.title, bundled.missing], ["Bundled 0.58.0", "good", "/app/resources/yosys/yosys.wasm", undefined]);
  assert.equal(yosysStatusView(row({ program: "/a/yosys.wasm", source: "addon", installed: true, installedVersion: "0.59.0" })).label, "Add-on 0.59.0");
  assert.equal(yosysStatusView(row({ program: "/opt/yosys", source: "env" })).label, "Custom (LATCHWORKS_YOSYS)");
  assert.equal(yosysStatusView(row({ program: "/usr/bin/yosys", source: "path" })).label, "PATH");
  // A broken install (resources/yosys gone, nothing else): missing, with the remedy.
  for (const status of [null, row({})]) {
    const v = yosysStatusView(status);
    assert.deepEqual([v.label, v.tone], ["Missing", "bad"]);
    assert.match(v.missing!.error, /resources\/yosys/);
    assert.match(v.missing!.fix, /Reinstall Latchworks.*Add-ons.*LATCHWORKS_YOSYS/);
  }
  // The add-on's own problem, when it has one, is what the note says.
  assert.deepEqual(yosysStatusView(row({ problem: "No archive for this computer.", fix: "Set LATCHWORKS_YOSYS." })).missing, { error: "No archive for this computer.", fix: "Set LATCHWORKS_YOSYS." });
});

test("each harden run gets its own job name, which Cancel stops it by", () => {
  const a = hardenJobName(), b = hardenJobName();
  assert.match(a, /^harden-[a-z0-9]+-[a-z0-9]+$/);
  assert.notEqual(a, b);
});

test("Project.macros is saved in project.json and read back; entries this version cannot read are dropped", () => {
  const { reply } = imported();
  assert.ok(reply.ok);
  const p = withProjectMacro(project(), CELL, reply.entry);
  const files = toFiles(p);
  const index = JSON.parse(files["project.json"]);
  assert.equal(index.macros[CELL].manifest.contentHash, reply.manifest.contentHash);
  assert.ok(!files["project.json"].includes(b64(base.gds).slice(0, 40)), "project.json holds no GDS");
  const back = fromFiles(files);
  assert.deepEqual(back.macros, p.macros);
  // Removing the last macro leaves no `macros` at all, so older projects save unchanged.
  const gone = withProjectMacro(back, CELL, null);
  assert.equal(gone.macros, undefined);
  assert.ok(!toFiles(gone)["project.json"].includes("macros"));
  // A newer manifest format, a key that is not its cell, or a non-manifest are left out.
  index.macros.other = { manifest: { ...reply.manifest, cellName: "nope" } };
  index.macros.future = { manifest: { ...reply.manifest, cellName: "future", schemaVersion: 99 } };
  index.macros.junk = { manifest: 3 };
  const read = fromFiles({ ...files, "project.json": JSON.stringify(index) });
  assert.deepEqual(Object.keys(read.macros ?? {}), [CELL]);
});

/** A peer: its document, the project it shows, and a way to edit like the app does. */
function peer(initial?: Project) {
  const doc = new Y.Doc();
  const shared = new SharedProject(doc);
  if (initial) doc.transact(() => writeProject(doc, null, initial));
  return {
    doc,
    get project() {
      return shared.read();
    },
    edit(fn: (p: Project) => Project) {
      const prev = shared.read();
      doc.transact(() => writeProject(doc, prev, fn(prev)), "local");
    },
  };
}

const sync = (a: Y.Doc, b: Y.Doc) => {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
};

test("a live session carries each macro's manifest and abstract, never its GDS, and merges two people's macros", () => {
  const { reply } = imported();
  assert.ok(reply.ok);
  const host = peer(project());
  const guest = peer();
  sync(host.doc, guest.doc);
  host.edit((p) => withProjectMacro(p, CELL, reply.entry));
  sync(host.doc, guest.doc);
  assert.deepEqual(guest.project.macros, { [CELL]: reply.entry });
  assert.equal(guest.project.macros![CELL].manifest.toolchain.appVersion, reply.manifest.toolchain.appVersion);

  // The document's bytes hold neither the GDS nor its base64.
  const state = Buffer.from(Y.encodeStateAsUpdate(host.doc));
  assert.equal(state.indexOf(Buffer.from(base.gds.subarray(0, 64))), -1, "no GDS bytes in the shared document");
  assert.equal(state.indexOf(Buffer.from(b64(base.gds).slice(0, 64))), -1, "no base64 GDS in the shared document");
  assert.ok(state.indexOf(Buffer.from(reply.manifest.contentHash)) >= 0, "the content hash is shared");

  // Two people recording different macros at once both keep theirs.
  const other: MacroManifest = { ...reply.manifest, cellName: "alu8", contentHash: "a".repeat(64) };
  host.edit((p) => withProjectMacro(p, "alu8", { manifest: other }));
  const third: MacroManifest = { ...reply.manifest, cellName: "uart", contentHash: "b".repeat(64) };
  guest.edit((p) => withProjectMacro(p, "uart", { manifest: third }));
  sync(host.doc, guest.doc);
  assert.deepEqual(Object.keys(host.project.macros!).sort(), ["alu8", CELL, "uart"]);
  assert.deepEqual(host.project.macros, guest.project.macros);

  // A re-hardened macro replaces its record on every peer; removing it removes it everywhere.
  host.edit((p) => withProjectMacro(p, "alu8", { manifest: { ...other, contentHash: "c".repeat(64) } }));
  sync(host.doc, guest.doc);
  assert.equal(guest.project.macros!.alu8.manifest.contentHash, "c".repeat(64));
  guest.edit((p) => withProjectMacro(p, "alu8", null));
  sync(host.doc, guest.doc);
  assert.deepEqual(Object.keys(host.project.macros!).sort(), [CELL, "uart"]);
});

// A WebAssembly Yosys's content hash (the add-on and the bundled copy of one release share it).
const YOSYS_WASM = "d0e5a48a0a33d6891a06c1dafdd9fe4a31235eb647e8093afd43c896974005ee";
const tools: MacroToolchain = { appVersion: "0.3.2", yosysAddonSha256: YOSYS_WASM, cellLibraryHash: "bb", pinAccessTableHash: "cc" };
const baseManifest = (imported().reply as { manifest: MacroManifest }).manifest;
const hardened = (cellName: string, contentHash: string, toolchain = tools): MacroManifest => ({ ...baseManifest, cellName, contentHash, origin: "hardened", pdkId: "sky130", toolchain });
const local = (m: MacroManifest, hash: string | null, over: Partial<LocalMacroInfo> = {}): LocalMacroInfo => ({ cellName: m.cellName, dir: `/p/macros/${m.cellName}`, manifest: m, filesPresent: hash !== null, hashOk: hash === m.contentHash, localContentHash: hash, ...over });

test("the Foundry tab's sync state follows the local folder: missing, ready, stale, other toolchain, regenerable", () => {
  const h1 = "1".repeat(64), h2 = "2".repeat(64);
  const shared = { blk: { manifest: hardened("blk", h1) } };
  const state = (list: LocalMacroInfo[], toolchain: MacroToolchain | null = null) => macroSyncRows(shared, list, { localToolchain: toolchain })[0].status;

  // Not on this computer, toolchain unknown: fetch it; sign-off waits.
  let s = state([]);
  assert.equal(s.state, "missing_local");
  assert.equal(s.blocksSignoff, true);
  assert.equal(MACRO_SYNC_BADGE[s.state].label, "Missing locally");
  // The same toolchain on this computer: it can be hardened again to the same bytes.
  s = state([], tools);
  assert.equal(s.state, "can_regenerate");
  assert.equal(MACRO_SYNC_BADGE[s.state].label, "Can regenerate");
  // The folder arrives with the shared hash: ready.
  s = state([local(shared.blk.manifest, h1)]);
  assert.equal(s.state, "ready");
  assert.equal(s.blocksSignoff, false);
  assert.equal(MACRO_SYNC_BADGE[s.state].tone, "good");
  // Its files change on disk (or another copy with the same toolchain): hash mismatch.
  s = state([local(shared.blk.manifest, h2)]);
  assert.equal(s.state, "hash_mismatch");
  assert.equal(MACRO_SYNC_BADGE[s.state].tone, "bad");
  // A copy made with another toolchain.
  s = state([local(hardened("blk", h2, { ...tools, appVersion: "0.4.0" }), h2)]);
  assert.equal(s.state, "toolchain_mismatch");
  assert.match(s.message, /appVersion/);
  // A folder whose files are incomplete counts as missing.
  s = state([local(shared.blk.manifest, null)]);
  assert.equal(s.state, "missing_local");

  // A folder the project does not list yet: shown against its own manifest, not in the project.
  const rows = macroSyncRows(shared, [local(hardened("extra", h2), h2)]);
  assert.deepEqual(rows.map((r) => [r.cellName, r.inProject, r.status.state]), [["blk", true, "missing_local"], ["extra", false, "ready"]]);
  const broken = macroSyncRows(undefined, [{ cellName: "bad", dir: "/p/macros/bad", manifest: null, filesPresent: false, hashOk: false, localContentHash: null, problem: "macro.json is not valid JSON. Import or harden the macro again." }]);
  assert.equal(broken[0].status.state, "missing_local");
  assert.match(broken[0].status.message, /not valid JSON/);
});

test("this computer's toolchain is inferred only from an intact macro it hardened with this app and add-on", () => {
  const h = "3".repeat(64);
  const mine = local(hardened("blk", h), h);
  assert.deepEqual(inferLocalToolchain([mine], { pdkId: "sky130", appVersion: "0.3.2", yosysAddonSha256: YOSYS_WASM }), tools);
  assert.equal(inferLocalToolchain([mine], { pdkId: "sky130", appVersion: "0.3.3", yosysAddonSha256: YOSYS_WASM }), null);
  assert.equal(inferLocalToolchain([mine], { pdkId: "gf180mcu", appVersion: "0.3.2", yosysAddonSha256: YOSYS_WASM }), null);
  assert.equal(inferLocalToolchain([local(hardened("blk", h), "9".repeat(64))], { pdkId: "sky130", appVersion: "0.3.2", yosysAddonSha256: YOSYS_WASM }), null);
  const importedOne = local({ ...hardened("blk", h), origin: "imported" }, h);
  assert.equal(inferLocalToolchain([importedOne], { pdkId: "sky130", appVersion: "0.3.2", yosysAddonSha256: YOSYS_WASM }), null);
  // A native or unknown Yosys here never claims a toolchain, even against a macro stamped the same way.
  for (const yosys of [null, "native:0.40"]) {
    const nativeOne = local(hardened("blk", h, { ...tools, yosysAddonSha256: yosys }), h);
    assert.equal(inferLocalToolchain([nativeOne], { pdkId: "sky130", appVersion: "0.3.2", yosysAddonSha256: yosys }), null, String(yosys));
  }
  // So the Foundry tab offers "Missing locally", never "Can regenerate", for a macro hardened with a native Yosys.
  const nativeTools = { ...tools, yosysAddonSha256: "native:0.40" };
  assert.equal(macroSyncRows({ blk: { manifest: hardened("blk", "4".repeat(64), nativeTools) } }, [], { localToolchain: nativeTools })[0].status.state, "missing_local");
});

test("a hardened macro's GDS reads onto the canvas's layout layers, and a broken one says what to do", () => {
  const sky = loadPdk("sky130");
  assert.deepEqual(base64Bytes(b64(base.gds)), new Uint8Array(base.gds), "base64 round-trips without Buffer");
  const read = macroLayoutFromGds(CELL, b64(base.gds), sky);
  assert.ok(read.ok, read.ok ? "" : read.error);
  assert.equal(read.layout.name, CELL);
  assert.deepEqual(read.gds, new Uint8Array(base.gds), "the bytes kept for download are the file's");
  const missing = macroLayoutFromGds(CELL, undefined, sky);
  assert.ok(!missing.ok && /has no ctr4\.gds/.test(missing.error) && /harden the macro again/.test(missing.error));
  const broken = macroLayoutFromGds(CELL, b64(new Uint8Array([0, 6, 0, 2, 1, 2])), sky);
  assert.ok(!broken.ok && /Could not show the layout/.test(broken.error), "a GDS that does not parse is a note, never a throw");
});

test("the canvas starts on the preview and the foundry state is forgotten with the project", () => {
  resetDigitalState();
  const s = useDigitalRun.getState();
  assert.equal(s.canvasView, "preview");
  assert.equal(s.macroLayout, null);
  useDigitalRun.setState({ macroLayout: { name: CELL } as never, macroGds: new Uint8Array([1]), macroLayoutCell: CELL, canvasView: "foundry", macroAutoLoaded: true });
  resetDigitalState();
  const after = useDigitalRun.getState();
  assert.equal(after.macroLayout, null);
  assert.equal(after.macroGds, null);
  assert.equal(after.macroAutoLoaded, false);
  assert.equal(after.canvasView, "preview");
});

test("a macro's sign-off badge reads its record against the files' hash and the package's DRC and LVS decks", () => {
  const pdk = loadPdk("sky130");
  const h = "3".repeat(64);
  const m = hardened("blk", h);
  const decks = ["drc-magic", "drc-klayout", "lvs-netgen"];
  const rec = (checks: string[], contentHash = h, clean = true) => ({ contentHash, pdk: "sky130", at: "2026-12-12T00:00:00Z", checks: checks.map((check) => ({ check, title: check, status: "ran", clean, findings: 0, summary: clean ? "clean" : "1 finding" })) });
  const state = (over: Partial<LocalMacroInfo>) => localMacroSignoff(local(m, h, over), pdk)?.state ?? null;
  assert.equal(state({}), "missing");
  assert.equal(state({ signoff: rec(decks) }), "signed-off");
  assert.equal(state({ signoff: rec(["drc-magic"]) }), "incomplete");
  assert.equal(state({ signoff: rec(decks, "4".repeat(64)) }), "stale");
  assert.equal(state({ signoff: rec(decks, h, false) }), "unclean");
  assert.equal(localMacroSignoff(local(m, null), pdk), null, "no badge for a copy whose files are missing");
  assert.equal(localMacroSignoff(null, pdk), null);
  assert.deepEqual(Object.values(MACRO_SIGNOFF_BADGE).map((b) => b.label), ["Signed off", "Not signed off", "Stale", "Incomplete", "Not clean"]);
  assert.match(localMacroSignoff(local(m, h), pdk)!.fix, /Foundry tab/);
});

test("the project's macros become layout cells for Insert → Cell and the generator, those of another package skipped", () => {
  const pdk = loadPdk("sky130");
  const { reply } = imported();
  assert.ok(reply.ok);
  const p = withProjectMacro(withProjectMacro(project(), CELL, reply.entry), "other", { manifest: { ...reply.manifest, cellName: "other", pdkId: "gf180mcu" } });
  const out = projectMacroLayouts(p, pdk);
  assert.deepEqual(Object.keys(out.cells), [CELL]);
  assert.equal(out.cells[CELL].foundry?.macro?.contentHash, reply.manifest.contentHash);
  assert.match(out.skipped.join("\n"), /other was hardened for gf180mcu/);
  assert.equal(projectMacroLayouts(p, pdk), out, "kept while the project's macros are the same");
  assert.deepEqual(projectMacroLayouts(project(), pdk).cells, {});
  const noAbstract = withProjectMacro(project(), CELL, { manifest: reply.manifest });
  assert.match(projectMacroLayouts(noAbstract, pdk).skipped[0], /without its outline and pins/);
});

test("Place in layout goes to the cells whose schematic uses the macro: place, generate, or show what is placed", () => {
  const { reply } = imported();
  assert.ok(reply.ok);
  const block = (id: string, cell: string) => ({ id, name: id, kind: "block" as const, x: 0, y: 0, rot: 0 as const, cell });
  const p: Project = withProjectMacro(
    {
      ...project(),
      cells: [
        { id: "m", name: CELL, parts: [], wires: [] },
        { id: "a", name: "adc", parts: [block("X1", "m"), block("X2", "m")], wires: [] },
        { id: "b", name: "bias", parts: [block("X1", "m")], wires: [] },
        { id: "c", name: "top", parts: [], wires: [] },
      ],
    },
    CELL,
    reply.entry,
  );
  const empty = { name: "x", devices: [], shapes: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 } } as never;
  const withRefs = (n: number) => ({ ...(empty as object), refs: Array.from({ length: n }, (_, k) => ({ id: `I${k}`, cell: CELL })) }) as never;
  const layouts: Record<string, never> = { a: withRefs(1), b: withRefs(1), c: empty };
  const r = macroPlaceTargets(p, CELL, "c", (id) => layouts[id]);
  assert.equal(r.problem, null);
  assert.deepEqual(r.targets, [
    { cellId: "a", cellName: "adc", action: "place" },
    { cellId: "b", cellName: "bias", action: "show" },
  ]);
  // No layout yet: generating it places the macro's blocks.
  assert.deepEqual(macroPlaceTargets(p, CELL, null, (id) => (id === "a" ? undefined : layouts[id])).targets[0], { cellId: "a", cellName: "adc", action: "generate" });
  // No schematic uses it: the open cell's layout, if it has one, never the macro's own cell.
  const lone: Project = { ...p, cells: p.cells.filter((c) => c.id === "m" || c.id === "c") };
  assert.deepEqual(macroPlaceTargets(lone, CELL, "c", (id) => layouts[id]).targets, [{ cellId: "c", cellName: "top", action: "place" }]);
  assert.match(macroPlaceTargets(lone, CELL, "m", (id) => layouts[id]).problem!, /No schematic uses ctr4/);
  assert.match(macroPlaceTargets(project(), CELL, "c1", () => empty).problem!, /Add ctr4 to the project first/);
});

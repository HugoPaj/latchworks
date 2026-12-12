// Hardened digital macros (core/digital-macro.ts, core/digital-macro-node.ts) and hierarchical
// transistor-level LVS GDS (GdsExportOptions.preserveStructures, buildSignoffJob): the canonical
// hash, the M0.5 import, behavioural eligibility, the live-session rule, the tapeout precheck item,
// and standard cells / macros kept whole in the decks' GDS while pad-style black boxes stay empty.

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGds } from "../core/gds.ts";
import {
  canonicalizeGdsForHash,
  checkMacroBehavioralSim,
  computeMacroContentHash,
  evaluateMacroSyncState,
  sameToolchain,
  importHardenedMacro,
  macroAbstractToFoundry,
  parseCdlSubckts,
  sha256HexText,
  type MacroManifest,
  type MacroToolchain,
} from "../core/digital-macro.ts";
import { macroDir, readMacroDir, writeMacroDir } from "../core/digital-macro-node.ts";
import { SHUTTLE_TEMPLATES, runTapeoutPrecheck } from "../core/digital-flow.ts";
import { deriveRules, exportGds, generateLayoutFromCell, type LayoutCell } from "../core/layout.ts";
import { buildSignoffJob, hierarchicalLvsStructures } from "../core/signoff.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import type { Circuit } from "../core/netlist.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

import { CELL, CDL, LEF, LIB, VERILOG, base, macroGds } from "./macro-fixture.ts";

// ---------- canonical hash ----------

test("GDS dates do not change the canonical hash; a moved coordinate does", () => {
  const a = macroGds(new Date(2020, 5, 6, 7, 8, 9)), b = macroGds(new Date(2025, 11, 30, 23, 59, 58));
  assert.notDeepEqual(a, b, "the raw files differ in their dates");
  assert.deepEqual(canonicalizeGdsForHash(a), canonicalizeGdsForHash(b));
  // the canonical stream still reads as the same layout
  assert.deepEqual(readGds(canonicalizeGdsForHash(a)).cells.map((c) => c.name), ["std_inv", CELL]);
  // trailing padding after ENDLIB is ignored
  const padded = new Uint8Array(a.length + 512);
  padded.set(a);
  assert.deepEqual(canonicalizeGdsForHash(padded), canonicalizeGdsForHash(a));
  const files = { lef: LEF, cdl: CDL, lib: LIB };
  const h = computeMacroContentHash({ gds: a, ...files });
  assert.equal(h, computeMacroContentHash({ gds: b, ...files }));
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.notEqual(h, computeMacroContentHash({ gds: macroGds(new Date(2020, 5, 6, 7, 8, 9), 5), ...files }));
  assert.notEqual(h, computeMacroContentHash({ gds: a, ...files, lib: LIB + "\n" }));
  assert.equal(h, computeMacroContentHash({ gds: a, ...files, lef: LEF.replace(/\n/g, "\r\n") }), "line endings do not matter");
  assert.throws(() => canonicalizeGdsForHash(a.slice(0, a.length - 10)), /cut short|broken/);
  // the pure SHA-256 matches the known digest
  assert.equal(sha256HexText("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

// ---------- import ----------

test("a clean qualified macro imports with its ports, supplies, cells and behavioural Verilog", () => {
  const r = importHardenedMacro({ ...base, behavioralVerilog: VERILOG, qualifiedCells: ["std_inv", "std_buf"], availableCdlSubckts: ["std_inv", "std_buf", "std_nand2"], parentGroundNet: "VGND", nwellHaloUm: 1.5 });
  assert.ok(r.ok, !r.ok ? r.error : "");
  const m = r.manifest;
  assert.equal(m.origin, "imported");
  assert.equal(m.powerNet, "VPWR");
  assert.equal(m.groundNet, "VGND");
  assert.deepEqual(m.bboxUm, [0, 0, 20, 10]);
  assert.deepEqual(m.cellCounts, { std_buf: 1, std_inv: 2 }, "the sub-block's cells are counted through it");
  assert.deepEqual(m.unqualifiedCells, []);
  assert.equal(r.usePerCellSignoffRecords, true);
  assert.equal(m.signoff.usePerCellSignoffRecords, true);
  assert.equal(m.behavioralVerilogFile, `${CELL}.v`);
  assert.ok(r.behavioral.ok);
  assert.equal(m.contentHash, computeMacroContentHash(base));
  assert.deepEqual(m.ports.find((p) => p.name === "clk"), { name: "clk", direction: "INPUT", use: "SIGNAL", antennaGateArea: 0.126 });
  assert.deepEqual(m.ports.find((p) => p.name === "q[0]"), { name: "q[0]", direction: "OUTPUT", use: "SIGNAL", antennaDiffArea: 0.4 });
  assert.deepEqual(m.warnings, []);
  // the placement record: outline, pins and obstructions in nm, the halo around it, no routing
  const a = macroAbstractToFoundry(m, r.lef);
  assert.deepEqual(a.bbox, { x1: 0, y1: 0, x2: 20000, y2: 10000 });
  assert.deepEqual(a.halo, { x1: -1500, y1: -1500, x2: 21500, y2: 11500 });
  assert.equal(a.pins.length, 4);
  assert.deepEqual(a.obs, [{ layer: "met1", box: { x1: 1000, y1: 1000, x2: 19000, y2: 9000 } }]);
  assert.equal(a.hierarchicalLvs, true);
  assert.ok(JSON.stringify(a).length < 2000, "a light record, not the macro's geometry");
});

test("unqualified cells warn and turn off per-cell sign-off records; a master missing from the CDL library refuses", () => {
  const r = importHardenedMacro({ ...base, qualifiedCells: ["std_inv"] });
  assert.ok(r.ok);
  assert.deepEqual(r.manifest.unqualifiedCells, ["std_buf"]);
  assert.equal(r.usePerCellSignoffRecords, false);
  assert.equal(r.manifest.signoff.usePerCellSignoffRecords, false);
  assert.match(r.warnings.join(" "), /not qualified \(std_buf\).*without per-cell foundry-finding records/);
  const missing = importHardenedMacro({ ...base, availableCdlSubckts: ["std_inv"] });
  assert.ok(!missing.ok);
  assert.match(missing.error, /places std_buf, which the package's standard-cell CDL does not define/);
  assert.match(missing.fix, /Harden the macro with the package's own standard-cell library/);
});

test("Phase 1 is one ground domain: a macro on another ground than its parent is refused", () => {
  const r = importHardenedMacro({ ...base, parentGroundNet: "AGND" });
  assert.ok(!r.ok);
  assert.match(r.error, /grounded on VGND.*grounded on AGND.*substrate.*deep-N-well/);
  assert.match(r.fix, /Use one ground/);
  // two ground pins on the macro itself are refused too
  const two = importHardenedMacro({ ...base, lef: LEF.replace("  PIN clk\n", "  PIN DGND\n    DIRECTION INOUT ;\n    USE GROUND ;\n  END DGND\n  PIN clk\n") });
  assert.ok(!two.ok);
  assert.match(two.error, /2 ground pins \(DGND, VGND\)/);
  // an unpowered CDL is refused
  const unpowered = importHardenedMacro({ ...base, cdl: CDL.replace(`.SUBCKT ${CELL} clk q[0] VPWR VGND`, `.SUBCKT ${CELL} clk q[0]`) });
  assert.ok(!unpowered.ok);
  assert.match(unpowered.error, /not a powered netlist/);
  // files that disagree on the cell
  assert.match((importHardenedMacro({ ...base, cellName: "other" }) as { error: string }).error, /no structure named other/);
});

test("behavioural simulation only with Verilog core/verilog.ts accepts", () => {
  const none = importHardenedMacro(base);
  assert.ok(none.ok);
  assert.equal(none.manifest.behavioralVerilogFile, undefined);
  assert.ok(!none.behavioral.ok);
  assert.match(none.behavioral.reason, /no behavioural Verilog/);
  assert.match(none.behavioral.fix, /Add ctr4\.v/);
  const bad = importHardenedMacro({ ...base, behavioralVerilog: "this is not verilog" });
  assert.ok(bad.ok);
  assert.ok(!bad.behavioral.ok);
  assert.equal(bad.manifest.behavioralVerilogFile, undefined);
  assert.match(bad.warnings.join(" "), /not one the simulator reads/);
  const wrong = checkMacroBehavioralSim(VERILOG.replace(`module ${CELL}`, "module other"), { cellName: CELL });
  assert.ok(!wrong.ok && /defines module other/.test(wrong.reason));
  const lacking = checkMacroBehavioralSim(`module ${CELL} (input clk); endmodule`, { cellName: CELL, signalPorts: ["clk", "q[0]"] });
  assert.ok(!lacking.ok && /has no port q/.test(lacking.reason));
  assert.ok(checkMacroBehavioralSim(VERILOG, { cellName: CELL, signalPorts: ["clk", "q[0]"] }).ok);
});

test("CDL subcircuits: continuation lines, the / separator and parameters", () => {
  const s = parseCdlSubckts(CDL + ".subckt p a b\nXP a b std_inv W=1 L=2 $ comment\n.ends\n");
  assert.deepEqual(s.map((x) => x.name), [CELL, "sub_buf", "p"]);
  assert.deepEqual(s[0].instances.map((i) => i.master), ["std_inv", "std_inv", "sub_buf"]);
  assert.deepEqual(s[2].instances, [{ name: "XP", master: "std_inv" }]);
});

// ---------- live sessions ----------

// A WebAssembly Yosys's content hash (wasmContentSha256): the only Yosys another computer can reproduce.
const YOSYS_WASM = "d0e5a48a0a33d6891a06c1dafdd9fe4a31235eb647e8093afd43c896974005ee";
const tools: MacroToolchain = { appVersion: "1.4.0", yosysAddonSha256: YOSYS_WASM, cellLibraryHash: "bb", pinAccessTableHash: "cc" };
const shared = { cellName: CELL, contentHash: "f".repeat(64), toolchain: tools, origin: "hardened" as const };

test("live sessions: a peer regenerates only with the same toolchain, and anything but the shared hash blocks sign-off", () => {
  const ready = evaluateMacroSyncState(shared, { localContentHash: "f".repeat(64), localToolchain: { ...tools, appVersion: "9" } });
  assert.equal(ready.state, "ready");
  assert.equal(ready.blocksSignoff, false);
  const regen = evaluateMacroSyncState(shared, { localContentHash: null, localToolchain: tools });
  assert.equal(regen.state, "can_regenerate");
  assert.equal(regen.blocksSignoff, true);
  assert.match(regen.fix, /Regenerate ctr4/);
  const missing = evaluateMacroSyncState(shared, { localToolchain: { ...tools, cellLibraryHash: "zz" } });
  assert.equal(missing.state, "missing_local");
  assert.match(missing.message, /cellLibraryHash/);
  assert.match(missing.fix, /Fetch macros\/ctr4\//);
  assert.equal(evaluateMacroSyncState({ ...shared, origin: "imported" }, { localToolchain: tools }).state, "missing_local", "an imported macro is never regenerated");
  const stale = evaluateMacroSyncState(shared, { localContentHash: "e".repeat(64), localToolchain: tools });
  assert.equal(stale.state, "hash_mismatch");
  assert.equal(stale.blocksSignoff, true);
  const other = evaluateMacroSyncState(shared, { localContentHash: "e".repeat(64), localToolchain: { ...tools, yosysAddonSha256: "d".repeat(64) } });
  assert.equal(other.state, "toolchain_mismatch");
  assert.match(other.message, /yosysAddonSha256/);
  for (const s of [regen, missing, stale, other]) assert.ok(s.blocksSignoff && s.fix.length > 0, s.state);
});

test("live sessions: a native or unknown Yosys is never the same toolchain, so a peer fetches instead of regenerating", () => {
  for (const yosys of [null, "native:0.40", "native:unknown", "aa"]) {
    const t = { ...tools, yosysAddonSha256: yosys };
    assert.equal(sameToolchain(t, t), false, String(yosys));
    const s = evaluateMacroSyncState({ ...shared, toolchain: t }, { localContentHash: null, localToolchain: t });
    assert.equal(s.state, "missing_local", String(yosys));
    assert.equal(s.blocksSignoff, true);
    assert.match(s.message, /yosysAddonSha256 \(.*not a pinned WebAssembly Yosys\)/);
    assert.match(s.fix, /Fetch macros\/ctr4\//);
    // a stale local copy made the same way cannot be regenerated either
    assert.equal(evaluateMacroSyncState({ ...shared, toolchain: t }, { localContentHash: "e".repeat(64), localToolchain: t }).state, "toolchain_mismatch");
  }
  assert.equal(sameToolchain(tools, { ...tools }), true, "a pinned WebAssembly Yosys with everything else equal");
});

test("the tapeout precheck fails on a blocked macro or a second ground, and passes a current one", () => {
  const pdk = loadPdk("sky130");
  const { layout } = inverter(pdk);
  const run = (macroChecks: Parameters<typeof runTapeoutPrecheck>[0]["macroChecks"]) => runTapeoutPrecheck({ template: SHUTTLE_TEMPLATES[0], layout, pdk, macroChecks }).items.find((i) => i.id === "macros");
  assert.equal(run(undefined), undefined, "no macros, no item");
  const ok = run([{ ...evaluateMacroSyncState(shared, { localContentHash: shared.contentHash }), groundNet: "VGND", parentGroundNet: "VGND" }])!;
  assert.equal(ok.status, "pass");
  const stale = runTapeoutPrecheck({ template: SHUTTLE_TEMPLATES[0], layout, pdk, macroChecks: [evaluateMacroSyncState(shared, { localContentHash: "e".repeat(64), localToolchain: tools })] });
  assert.equal(stale.pass, false);
  assert.equal(stale.items.find((i) => i.id === "macros")!.status, "fail");
  assert.match(stale.summary, /Hardened macros present and current/);
  const ground = run([{ ...evaluateMacroSyncState(shared, { localContentHash: shared.contentHash }), groundNet: "DGND", parentGroundNet: "AGND" }])!;
  assert.equal(ground.status, "fail");
  assert.match(ground.detail, /grounded on DGND.*Use one ground/);
});

// ---------- the folder ----------

test("macros/<cell>/ round trip, with path safety and stale-file detection", () => {
  const dir = mkdtempSync(join(tmpdir(), "lw-macro-"));
  try {
    const r = importHardenedMacro({ ...base, behavioralVerilog: VERILOG });
    assert.ok(r.ok);
    const at = writeMacroDir(dir, r.manifest, r.files);
    assert.equal(at, join(dir, "macros", CELL));
    const back = readMacroDir(dir, CELL)!;
    assert.deepEqual(back.manifest, r.manifest);
    assert.deepEqual(back.files.gds, r.files.gds);
    assert.equal(back.files.verilog, VERILOG);
    assert.equal(back.hashOk, true);
    // writing again replaces the folder in place
    writeMacroDir(dir, r.manifest, r.files);
    assert.equal(readMacroDir(dir, CELL)!.hashOk, true);
    // a file changed behind the manifest's back is caught
    writeFileSync(join(at, `${CELL}.lib`), LIB + "/* edited */\n");
    assert.equal(readMacroDir(dir, CELL)!.hashOk, false);
    assert.equal(readMacroDir(dir, "absent"), null);
    assert.throws(() => macroDir(dir, "../escape"), /not a macro cell name/);
    assert.throws(() => writeMacroDir(dir, { ...r.manifest, contentHash: "0".repeat(64) } as MacroManifest, r.files), /hash to/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- hierarchical transistor-level LVS GDS ----------

function inverter(pdk: Pdk): { circuit: Circuit; layout: LayoutCell } {
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  return { circuit, layout: generateLayoutFromCell(circuit, { pdk }) };
}

/** A stand-in standard cell: two metal-1 shapes (one its own internal wire) and a pin. */
function stdCell(pdk: Pdk, name: string, mark = true): LayoutCell {
  const rules = deriveRules(pdk);
  return {
    name,
    pdk: pdk.id,
    lambda: rules.lambda,
    shapes: [
      { id: "s1", layer: "MET1", x1: 0, y1: 0, x2: 460, y2: 170, net: "A" },
      { id: "s2", layer: "MET1", x1: 0, y1: 600, x2: 460, y2: 770, net: "internal" },
    ],
    labels: [],
    pins: [{ name: "A", net: "A", layer: "MET1", x1: 0, y1: 0, x2: 460, y2: 170 }],
    devices: [],
    terminals: [],
    ports: ["A"],
    bbox: { x1: 0, y1: 0, x2: 460, y2: 2720 },
    rules,
    notes: [],
    ...(mark ? { hierarchicalLvs: true } : {}),
  };
}

const b64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

test("preserveStructures keeps a cell whole under a flattened top, by SREF, at any depth", () => {
  const pdk = loadPdk("sky130");
  const { layout } = inverter(pdk);
  const std = stdCell(pdk, "std_inv");
  // a macro block placing the cell twice, placed in the top beside the inverter
  const block: LayoutCell = { ...stdCell(pdk, "blk", false), shapes: [{ id: "b1", layer: "MET2", x1: 0, y1: 0, x2: 2000, y2: 200 }], pins: [], ports: [], refs: [{ id: "U1", cell: "std_inv", x: 0, y: 0, rot: 0, nets: { A: "in" } }, { id: "U2", cell: "std_inv", x: 1000, y: 0, rot: 180, mirror: true, nets: { A: "in" } }], library: { std_inv: std } };
  const top: LayoutCell = { ...layout, refs: [{ id: "X9", cell: "blk", x: 50000, y: 0, rot: 0 }], library: { blk: block } };
  const flat = readGds(exportGds(top, { pdk, flatten: true }));
  assert.deepEqual(flat.cells.map((c) => c.name), [top.name], "flat: one structure");
  const lib = readGds(exportGds(top, { pdk, flatten: true, preserveStructures: ["std_inv"] }));
  assert.deepEqual(lib.cells.map((c) => c.name), ["std_inv", top.name]);
  const cell = lib.cells.find((c) => c.name === "std_inv")!;
  assert.ok((cell.boxes?.length ?? 0) >= 2, "its internal metal is kept");
  const topCell = lib.cells.find((c) => c.name === top.name)!;
  const refs = (topCell.refs ?? []).filter((r) => r.cell === "std_inv");
  assert.equal(refs.length, 2);
  assert.deepEqual(refs.map((r) => [r.x, r.y]), [[50000, 0], [51000, 0]], "placements composed through the block");
  assert.equal(refs[1].reflect, true);
  // the block's own shape is flattened into the top, the cell's is not
  const metal2 = topCell.boxes?.filter((b) => b.x1 === 50000 && b.x2 === 52000) ?? [];
  assert.equal(metal2.length, 1);
  // the parent's net is labelled on the kept cell's pin
  assert.ok(topCell.texts?.some((t) => t.text === "in"));
  // without flatten nothing changes
  assert.deepEqual(readGds(exportGds(top, { pdk, preserveStructures: ["std_inv"] })).cells.map((c) => c.name), readGds(exportGds(top, { pdk })).cells.map((c) => c.name));
});

test("a kept cell's pin on a synthesis net Magic would misread is labelled with a plain name, distinct from every other", () => {
  const pdk = loadPdk("sky130");
  const { layout } = inverter(pdk);
  const std = stdCell(pdk, "std_inv");
  // Yosys names: a bit of a vector (kept as written) and a register's next state ($0\mask[4:0][3]:
  // a subscript range, then a second subscript, which made Magic's extraction fail).
  const refs = [
    { id: "U1", cell: "std_inv", x: 0, y: 0, rot: 0 as const, nets: { A: "$0\\mask[4:0][3]" } },
    { id: "U2", cell: "std_inv", x: 1000, y: 0, rot: 0 as const, nets: { A: "$0\\mask[4:0][4]" } },
    { id: "U3", cell: "std_inv", x: 2000, y: 0, rot: 0 as const, nets: { A: "q[2]" } },
  ];
  const top: LayoutCell = { ...layout, refs, library: { std_inv: std } };
  const lib = readGds(exportGds(top, { pdk, flatten: true, preserveStructures: ["std_inv"] }));
  const texts = lib.cells.find((c) => c.name === top.name)!.texts!.map((t) => t.text);
  assert.ok(texts.includes("q[2]"), "a plain bit name stays as it is");
  const odd = texts.filter((t) => t.startsWith("n_"));
  assert.equal(new Set(odd).size, 2, `two distinct labels for two nets: ${odd.join(", ")}`);
  for (const t of odd) assert.match(t, /^[A-Za-z_][A-Za-z0-9_]*$/);
  assert.ok(!texts.some((t) => t.includes("$") || t.includes("\\")));
});

test("LVS jobs keep marked standard cells whole; other checks and unmarked layouts stay flat", () => {
  for (const [id, check] of [["sky130", "lvs-netgen"], ["gf180mcu", "lvs-klayout"]] as const) {
  const pdk = loadPdk(id);
  const { circuit, layout } = inverter(pdk);
  const top: LayoutCell = { ...layout, refs: [{ id: "S1", cell: "std_inv", x: 40000, y: 0, rot: 0 }], library: { std_inv: stdCell(pdk, "std_inv") } };
  assert.deepEqual(hierarchicalLvsStructures(pdk, top), ["std_inv"]);
  assert.deepEqual(hierarchicalLvsStructures(pdk, top, false), []);
    const job = buildSignoffJob(check, { pdk, layout: top, circuit });
    assert.deepEqual(job.hierarchical, ["std_inv"], check);
    const gds = readGds(b64(job.files.find((f) => f.name.endsWith(".gds"))!.base64!));
    const std = gds.cells.find((c) => c.name === "std_inv");
    assert.ok(std && (std.boxes?.length ?? 0) >= 2, `${check}: the cell's internal metal is in the file`);
    assert.ok(gds.cells.find((c) => c.name !== "std_inv")!.refs?.some((r) => r.cell === "std_inv"), `${check}: the top places it`);
    // switched off: the flat file of before
    const off = buildSignoffJob(check, { pdk, layout: top, circuit, hierarchicalStdCells: false });
    assert.equal(off.hierarchical, undefined);
    assert.equal(readGds(b64(off.files.find((f) => f.name.endsWith(".gds"))!.base64!)).cells.length, 1);
    const drc = buildSignoffJob(id === "sky130" ? "drc-magic" : "drc-klayout", { pdk, layout: top });
    assert.equal(drc.hierarchical, undefined);
    assert.equal(readGds(b64(drc.files.find((f) => f.name.endsWith(".gds"))!.base64!)).cells.length, 1, "DRC stays flat");
    // a layout without marked cells: the job is exactly the one of before
    const plain = buildSignoffJob(check, { pdk, layout, circuit });
    assert.equal(plain.hierarchical, undefined);
    assert.deepEqual(plain, buildSignoffJob(check, { pdk, layout, circuit, hierarchicalStdCells: false }));
  }
});

test("black-box LVS still empties the package's declared boxes while a standard cell stays whole", () => {
  const ihp = loadPdk("ihp-sg13g2");
  const circuit = { format: "latchworks.circuit/0", name: "one", ground: "0", instances: [{ id: "X1", device: "npn13G2", conn: { c: "a", b: "b", e: "0", s: "0" }, params: {} }], analyses: [] } as unknown as Circuit;
  const hbt = generateLayoutFromCell(circuit, { pdk: ihp });
  const layout: LayoutCell = { ...hbt, refs: [...(hbt.refs ?? []), { id: "S1", cell: "std_inv", x: 60000, y: 0, rot: 0 }], library: { ...(hbt.library ?? {}), std_inv: stdCell(ihp, "std_inv") } };
  const job = buildSignoffJob("lvs-netgen", { pdk: ihp, layout, circuit });
  assert.deepEqual(job.blackBoxes, ["npn13G2"]);
  assert.deepEqual(job.hierarchical, ["std_inv"]);
  const gds = readGds(b64(job.files.find((f) => f.name.endsWith(".gds"))!.base64!));
  const box = gds.cells.find((c) => c.name === "npn13G2")!;
  assert.equal((box.boxes?.length ?? 0) + (box.polygons?.length ?? 0) + (box.refs?.length ?? 0), 0, "the declared box is written empty");
  assert.ok((gds.cells.find((c) => c.name === "std_inv")!.boxes?.length ?? 0) >= 2, "the standard cell keeps its geometry");
  // `true` also keeps every foundry cell that is neither a device nor a declared box: here none
  assert.deepEqual(hierarchicalLvsStructures(ihp, layout, true), ["std_inv"]);
});

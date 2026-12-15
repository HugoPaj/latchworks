// Round trips: what goes out of Latchworks and comes back is what went out. A project through every
// store (project files, the folder the CLI writes, the shared document, a peer's copy of it); a layout
// through GDSII and OASIS (the same file again, the same LVS and DRC, no text lost), with the package's
// own cells (pad ring, seal ring, foundry devices) placed as its cells again; an edit and its inverse;
// a wrapper taken off and put back; a project migrated to another PDK and back; a schematic through
// xschem and back; a Tcl script that edits nothing.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "../app/node_modules/yjs/dist/yjs.mjs";
import { SharedProject, writeProject } from "../app/src/collab/shared.ts";
import { fromFiles, toFiles } from "../app/src/model/files.ts";
import { importMacroFromSource } from "../app/src/model/macros.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import { STARTER_TEMPLATES, templateProject } from "../core/model/templates.ts";
import { layoutCircuit, toCircuit } from "../core/model/circuit.ts";
import { exportGds, exportOasis, generateLayoutFromCell, layoutXor, runDrc, runLvs, type LayoutCell } from "../core/layout.ts";
import { importGds, readLayoutStream } from "../core/gds-import.ts";
import { generatePadRing, generateRfProbeFrame, removePadRing, suggestPads } from "../core/pad-ring.ts";
import { removeRfProbeFrame } from "../core/pad-ring-rf.ts";
import { harnessCore, harnessesOf, placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { rewrapCore } from "../core/chip-rewrap.ts";
import { layoutCore } from "../core/layout-core.ts";
import { flipLayoutInstance, moveLayoutInstance, rotateLayoutInstance } from "../core/layout-instance.ts";
import { cellSupply, migrateProjectPdk } from "../core/pdk-migrate.ts";
import { exportXschem, importXschem, xschemLeftOut, xschemSkipped } from "../core/model/xschem.ts";
import { patchProject } from "../core/agent-ops.ts";
import { memoryFs, runMagicScript } from "../core/tcl-magic.ts";
import type { GdsLibrary } from "../core/gds.ts";
import type { Circuit } from "../core/netlist.ts";
import type { Cell, Part, Project } from "../core/model/types.ts";
import { readProjectDir, writeProjectDir } from "../tools/cli.ts";
import { CDL, CELL, LEF, LIB, VERILOG, base } from "./macro-fixture.ts";
import { fixture } from "./project-fixture.ts";

const PDKS = ["sky130", "gf180mcu", "ihp-sg13g2"].map((id) => loadPdk(id));

/** The first few differences between two values, by path (undefined and a missing key are the same). */
function diff(a: unknown, b: unknown, path = "", out: string[] = []): string[] {
  if (out.length > 8 || a === b) return out;
  if (typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b)) return out;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    out.push(`${path}: ${JSON.stringify(a)?.slice(0, 100)} -> ${JSON.stringify(b)?.slice(0, 100)}`);
    return out;
  }
  const keys = (o: object) => Object.keys(o).filter((k) => (o as Record<string, unknown>)[k] !== undefined);
  for (const k of new Set([...keys(a as object), ...keys(b as object)])) diff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`, out);
  return out;
}

/** A project's template with its layout generated, on a package. */
function templateWithLayout(id: string, pdk: LoadedPdk): Project {
  const p = templateProject(id, pdk);
  p.cells[0].layout = generateLayoutFromCell(toCircuit(p.cells[0], { pdk, project: p }).circuit, { pdk }, { name: p.cells[0].name, route: true });
  return p;
}

// ---------- project stores ----------

const STORES: Record<string, (p: Project) => Project> = {
  "project files": (p) => fromFiles(toFiles(p)),
  "project folder": (p) => {
    const dir = mkdtempSync(join(tmpdir(), "lw-roundtrip-"));
    try {
      writeProjectDir(dir, p);
      return readProjectDir(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  "shared document": (p) => {
    const doc = new Y.Doc();
    const shared = new SharedProject(doc);
    shared.remember(p);
    doc.transact(() => writeProject(doc, null, p));
    return structuredClone(shared.read());
  },
  "a peer's copy": (p) => {
    const doc = new Y.Doc();
    doc.transact(() => writeProject(doc, null, p));
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    const shared = new SharedProject(peer);
    shared.remember(p);
    return structuredClone(shared.read());
  },
};

/** Every field filled: the migration fixture with comments on a part and on the layout, RTL files and a real hardened macro. */
function fullProject(): Project {
  const p = fixture();
  const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
  const { reply } = importMacroFromSource({ [`${CELL}.gds`]: { base64: b64(base.gds) }, [`${CELL}.lef`]: { text: LEF }, [`${CELL}.cdl`]: { text: CDL }, [`${CELL}.lib`]: { text: LIB }, [`${CELL}.v`]: { text: VERILOG } }, null, { pdkId: "sky130", cell: CELL });
  p.comments = [
    { id: "cm1", anchor: { kind: "part", cell: "amp-id", part: "M1" }, author: "a", text: "check the bias", at: "2026-01-01" },
    { id: "cm2", anchor: { kind: "layout", cell: "amp-id", x: 1, y: 2, layer: "MET1" }, author: "b", text: "x", at: "t", resolved: true, replyTo: "cm1" },
  ] as never;
  p.digital = { templateId: "counter", clockMHz: 50, files: { "ctr.v": "module ctr(); endmodule\n", "c.sdc": "create_clock -period 20 clk\n" }, activeFile: "ctr.v", top: "ctr" } as never;
  p.macros = { [CELL]: (reply as { entry: never }).entry };
  return p;
}

test("a project reads back as it was written, from every store, with every field filled", () => {
  const p = fullProject();
  // Saving puts the active testbench's settings into its entry of the list (savedCell): the one
  // difference from the project as built, and the same in every store.
  const canon = STORES["project files"](p);
  for (const d of diff(p, canon)) assert.match(d, /^\.cells\.\d+\.(testbenches\.\d+\.viewConfig|testbench):/, d);
  for (const [name, store] of Object.entries(STORES)) assert.deepEqual(diff(canon, store(canon)), [], name);
  const once = toFiles(canon);
  assert.deepEqual(toFiles(fromFiles(once)), once, "saving again writes the same files");
});

test("cells whose names make the same file, or one too long for a file system, each read back as themselves", () => {
  const pdk = PDKS[0];
  const base = templateProject("miller_opamp", pdk);
  const names = ["a b", "a_b", "Amp", "amp", "x".repeat(300), `${"x".repeat(300)}!`];
  const p: Project = { ...base, cells: names.map((name, i) => ({ ...structuredClone(base.cells[0]), id: `c${i}`, name })) };
  const files = toFiles(p);
  const cellFiles = Object.keys(files).filter((f) => f.startsWith("cells/"));
  assert.equal(new Set(cellFiles.map((f) => f.toLowerCase())).size, names.length, cellFiles.join(", "));
  assert.ok(cellFiles.every((f) => f.length < 120), "every file name fits a file system");
  for (const [store, through] of Object.entries(STORES)) assert.deepEqual(through(p).cells.map((c) => [c.id, c.name]), p.cells.map((c) => [c.id, c.name]), store);
});

test("every starter template, with its layout, reads back from every store on every PDK", () => {
  for (const pdk of PDKS) {
    for (const t of STARTER_TEMPLATES) {
      const canon = STORES["project files"](templateWithLayout(t.id, pdk));
      for (const [name, store] of Object.entries(STORES)) assert.deepEqual(diff(canon, store(canon)), [], `${pdk.id} ${t.id}: ${name}`);
    }
  }
});

// ---------- GDSII and OASIS ----------

/** Each structure's records, sorted: boxes, polygons, paths, texts and placements. */
function fileRecords(lib: GdsLibrary): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const c of lib.cells) {
    const items: string[] = [];
    for (const b of c.boxes ?? []) items.push(`B${b.layer}/${b.datatype}:${b.x1},${b.y1},${b.x2},${b.y2}`);
    for (const q of c.polygons ?? []) items.push(`P${q.layer}/${q.datatype}:${q.points.join(";")}`);
    for (const q of c.paths ?? []) items.push(`W${q.layer}/${q.datatype}:${q.width}:${q.points.join(";")}`);
    for (const t of c.texts ?? []) items.push(`T${t.layer}/${t.texttype}:${t.x},${t.y}:${t.text}`);
    for (const r of c.refs ?? []) items.push(`R${r.cell}@${r.x},${r.y},${r.angle ?? 0},${!!r.reflect}`);
    out[c.name] = items.sort();
  }
  return out;
}

const rules = (v: { rule: string }[]) => v.map((x) => x.rule).sort();

/** Out to GDSII and OASIS and back: the same file again, nothing lost, LVS and DRC as before. */
function streamRoundTrip(what: string, layout: LayoutCell, pdk: LoadedPdk, circuit?: Circuit): void {
  const drc0 = rules(runDrc(layout));
  const lvs0 = circuit && runLvs(circuit, layout, { pdk } as never);
  for (const [format, write] of [["GDSII", exportGds], ["OASIS", exportOasis]] as const) {
    const at = `${pdk.id} ${what} ${format}`;
    const first = write(layout, { pdk } as never);
    const imp = importGds(first, pdk);
    assert.deepEqual(fileRecords(readLayoutStream(write(imp.layout, { pdk } as never))), fileRecords(readLayoutStream(first)), `${at}: written again, the same file`);
    assert.equal(imp.unmapped.reduce((n, u) => n + u.texts, 0), 0, `${at}: no text lost`);
    assert.deepEqual(rules(imp.drc), drc0, `${at}: the same DRC findings`);
    if (circuit) {
      const lvs1 = runLvs(circuit, imp.layout, { pdk } as never);
      assert.equal(lvs1.clean, lvs0!.clean, `${at}: LVS ${lvs1.summary}`);
    }
  }
}

test("every starter template's layout goes out as GDSII and OASIS and comes back the same, on every PDK", () => {
  for (const pdk of PDKS) {
    for (const t of STARTER_TEMPLATES) {
      const p = templateWithLayout(t.id, pdk);
      streamRoundTrip(t.id, p.cells[0].layout!, pdk, layoutCircuit(p.cells[0], { pdk, project: p }).circuit);
    }
  }
});

function inverterCore(pdk: LoadedPdk): { core: LayoutCell; circuit: Circuit } {
  const p: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [inverterCell(pdk)] };
  const circuit = toCircuit(p.cells[0], { pdk, project: p }).circuit;
  return { core: generateLayoutFromCell(circuit, { pdk }, { name: "inv", route: true, portsOnTop: true }), circuit };
}

test("a chip in its pad ring, a core in a shuttle's harness and an RF probe frame come back from GDSII and OASIS, the package's cells placed as its own", () => {
  for (const pdk of PDKS) {
    const { core, circuit } = inverterCore(pdk);
    streamRoundTrip("inverter", core, pdk, circuit);
    if (pdk.layout?.padRing) {
      const ring = generatePadRing(core, pdk, { pads: suggestPads(core, pdk) }).layout;
      streamRoundTrip("pad ring", ring, pdk);
      // The pads, corners, fillers (and IHP's bond pads and seal ring) are read as the package's cells, not as shapes.
      const imp = importGds(exportGds(ring, { pdk }), pdk);
      assert.ok(imp.packageCells.length > 0, `${pdk.id}: package cells recognised`);
      assert.match(imp.summary, /placed as the package's own/);
    }
    for (const h of harnessesOf(pdk)) streamRoundTrip(`harness ${h.id}`, placeInHarness(core, pdk, { harness: h.id, connections: suggestHarnessConnections(core, pdk, h.id).connections }).layout, pdk);
    streamRoundTrip("RF probe frame", generateRfProbeFrame(core, pdk).layout, pdk);
  }
});

test("IHP's spiral inductors, with and without a centre tap, come back from GDSII and OASIS as the same devices", () => {
  const ihp = PDKS[2];
  for (const device of ["inductor2", "inductor3"]) {
    const tapped = device === "inductor3";
    const empty: Project = { format: "latchworks.project/0", name: "ind", pdk: { id: ihp.id, version: ihp.version }, corner: ihp.simulator.ngspice.defaultCorner, cells: [] };
    const pins = ["a", "b", ...(tapped ? ["c"] : [])].map((name) => ({ op: "add_part", kind: "pin", name, props: { dir: "inout" } }));
    const r = patchProject(empty, "ind", [{ op: "add_device", name: "L1", device, params: { w: 4, s: 2.1, d: 80, nr: 2 }, connections: tapped ? { la: "a", lb: "b", lc: "c", sub: "0" } : { la: "a", lb: "b", sub: "0" } }, ...pins] as never, ihp, { createIfMissing: true });
    const circuit = toCircuit(r.project.cells[0], { pdk: ihp, project: r.project }).circuit;
    streamRoundTrip(device, generateLayoutFromCell(circuit, { pdk: ihp }, { name: "ind" }), ihp, circuit);
  }
});

// ---------- edits and their inverses ----------

const xor = (a: LayoutCell, b: LayoutCell) => layoutXor(a, b).filter((x) => x.addedAreaUm2 || x.removedAreaUm2).map((x) => `${x.layer} +${x.addedAreaUm2} -${x.removedAreaUm2}`);
const pinBoxes = (l: LayoutCell) => l.pins.map((p) => `${p.name} ${p.layer} ${p.x1},${p.y1},${p.x2},${p.y2}`).sort();

test("moving a device and back, four quarter turns, a turn and three, two mirrors: each gives the layout back", () => {
  for (const pdk of PDKS) {
    for (const id of ["miller_opamp", "bandgap", "rf_lc_vco"]) {
      const p = templateProject(id, pdk);
      // Unrouted: a turned device in a routed layout lands on its neighbours' shared risers, which are
      // then its own wiring; the edits are inverses of each other on what each device owns.
      const L = generateLayoutFromCell(toCircuit(p.cells[0], { pdk, project: p }).circuit, { pdk }, { name: "c", route: false });
      for (const d of L.devices) {
        const edits: [string, () => LayoutCell][] = [
          ["moved and back", () => moveLayoutInstance(moveLayoutInstance(L, d.id, 1.23, -0.77), d.id, -1.23, 0.77)],
          ["four quarter turns", () => [0, 1, 2, 3].reduce((l) => rotateLayoutInstance(l, d.id), L)],
          ["a turn and three", () => rotateLayoutInstance(rotateLayoutInstance(L, d.id, { turns: 1 }), d.id, { turns: 3 })],
          ["mirrored twice in x", () => flipLayoutInstance(flipLayoutInstance(L, d.id, "x"), d.id, "x")],
          ["mirrored twice in y", () => flipLayoutInstance(flipLayoutInstance(L, d.id, "y"), d.id, "y")],
        ];
        for (const [what, edit] of edits) {
          let out: LayoutCell;
          try {
            out = edit();
          } catch {
            continue; // a device that refuses the edit (an upright foundry cell's quarter turn)
          }
          assert.deepEqual(xor(L, out), [], `${pdk.id} ${id} ${d.id} ${what}`);
          assert.deepEqual(pinBoxes(out), pinBoxes(L), `${pdk.id} ${id} ${d.id} ${what}: pins`);
        }
      }
    }
  }
});

// ---------- wrappers ----------

/** A frame on none of the defaults, from the core's own ports. */
function rfFrameOptions(core: LayoutCell): Parameters<typeof generateRfProbeFrame>[2] {
  const supplies = core.ports.filter((n) => /^[ad]?v(dd|cc)/i.test(n));
  const signals = core.ports.filter((n) => !supplies.includes(n) && !/^([ad]?vss|gnd|0)$/i.test(n));
  return { pattern: "GSGSG", pitchUm: 150, padSizeUm: 70, signals: { W: signals.slice(0, 2), E: signals.slice(2, 4) }, dc: { N: supplies }, traceUm: 8, ringUm: 14, gapUm: 40 };
}

test("a pad ring, a harness or an RF probe frame taken off gives the core back, and put back on gives the same wrapper", () => {
  for (const pdk of PDKS) {
    for (const id of ["miller_opamp", "bandgap"]) {
      const p = templateProject(id, pdk);
      const circuit = toCircuit(p.cells[0], { pdk, project: p }).circuit;
      const core = generateLayoutFromCell(circuit, { pdk }, { name: p.cells[0].name, route: true, portsOnTop: true });
      const lvs = runLvs(circuit, core, { pdk } as never);
      const wrappers: [string, () => LayoutCell, (l: LayoutCell) => LayoutCell][] = [
        ...(pdk.layout?.padRing ? [["pad ring", () => generatePadRing(core, pdk, { pads: suggestPads(core, pdk) }).layout, removePadRing] as [string, () => LayoutCell, (l: LayoutCell) => LayoutCell]] : []),
        ["RF probe frame", () => generateRfProbeFrame(core, pdk).layout, removeRfProbeFrame],
        // Not the defaults: two signals a side, DC pads, its own trace, ring and gap, all put back as they were.
        ["RF probe frame (GSGSG, DC pads, own sizes)", () => generateRfProbeFrame(core, pdk, rfFrameOptions(core)).layout, removeRfProbeFrame],
        ...harnessesOf(pdk).map((h) => [`harness ${h.id}`, () => placeInHarness(core, pdk, { harness: h.id, connections: suggestHarnessConnections(core, pdk, h.id).connections }).layout, harnessCore] as [string, () => LayoutCell, (l: LayoutCell) => LayoutCell]),
      ];
      for (const [what, wrap, unwrap] of wrappers) {
        const at = `${pdk.id} ${id} ${what}`;
        const w = wrap();
        if (what.includes("GSGSG")) assert.deepEqual([w.rfProbe?.pattern, w.rfProbe?.trace, w.rfProbe?.ring, w.rfProbe?.pads.some((q) => q.kind === "DC")], ["GSGSG", 8000, 14000, true], at);
        assert.deepEqual(diff(core, unwrap(w)), [], `${at}: taken off`);
        assert.deepEqual(diff(core, layoutCore(w)), [], `${at}: its core`);
        const again = rewrapCore(w, core, pdk);
        assert.ok(again, `${at}: put back`);
        assert.deepEqual(xor(w, again.layout), [], `${at}: the same wrapper drawn`);
        assert.deepEqual(diff(w.chip ?? w.harness ?? w.rfProbe, again.layout.chip ?? again.layout.harness ?? again.layout.rfProbe), [], `${at}: the same record`);
        const lvsAgain = runLvs(circuit, again.layout, { pdk } as never);
        assert.equal(lvsAgain.clean, lvs.clean, `${at}: LVS ${lvsAgain.summary}`);
      }
    }
  }
});

// ---------- schematics: migration and xschem ----------

/** A circuit's parts and nets, independent of net names: each part with its kind (and values), then each net as the set of pins on it. */
function topology(c: Circuit, opts: { params?: boolean; kinds?: boolean; netsOnly?: boolean } = {}): string[] {
  const nets = new Map<string, string[]>();
  const parts: string[] = [];
  for (const inst of c.instances as unknown as Record<string, unknown>[]) {
    const id = inst.id as string;
    const kind = String(inst.device ?? inst.source ?? inst.passive ?? inst.block ?? inst.controlled ?? inst.behavioral ?? (inst.probe ? "probe" : inst.switch ? "switch" : "?"));
    const value = typeof inst.value === "number" ? `=${+inst.value.toPrecision(4)}` : "";
    const params = opts.params && inst.params ? JSON.stringify(Object.fromEntries(Object.entries(inst.params as Record<string, unknown>).sort().map(([k, v]) => [k, typeof v === "number" ? +v.toPrecision(4) : v]))) : "";
    parts.push(`${id}:${opts.kinds === false ? "" : kind}${value}${params}`);
    const conn = (inst.conn as Record<string, string> | undefined) ?? Object.fromEntries(((inst.nets as string[] | undefined) ?? []).map((n, k) => [k, n]));
    for (const [pin, net] of Object.entries(conn)) {
      const n = net === c.ground || net === "0" ? "0" : net;
      nets.set(n, [...(nets.get(n) ?? []), `${id}.${pin}`]);
    }
  }
  const wired = [...nets].map(([n, pins]) => (n === "0" ? "GND:" : "") + pins.sort().join(",")).sort();
  return opts.netsOnly ? wired : [...parts.sort(), ...wired];
}

/** Numbers within a part in a million of each other (a voltage scaled there and back is rounded to six digits). */
function near(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 1e-5 * Math.max(Math.abs(a), Math.abs(b), 1e-12);
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return a === b;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)].filter((k) => (a as Record<string, unknown>)[k] !== undefined || (b as Record<string, unknown>)[k] !== undefined));
  return [...keys].every((k) => near((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

test("a template migrated to another PDK and back has its parts on the same nets, its analyses and its specs", () => {
  for (const a of PDKS) {
    for (const t of STARTER_TEMPLATES) {
      const p0 = templateProject(t.id, a);
      const c0raw = toCircuit(p0.cells[0], { pdk: a, project: p0 }).circuit;
      for (const b of PDKS) {
        if (b === a) continue;
        const there = migrateProjectPdk(structuredClone(p0), a, b);
        const back = migrateProjectPdk(structuredClone(there.project), b, a);
        const at = `${a.id} ${t.id} via ${b.id}`;
        // A supply may come back as another of the package's supplies (IHP's 3.3 V I/O supply is GF180MCU's core one, which is IHP's core one).
        const supplies = (c: Circuit): Circuit => ({ ...c, instances: c.instances.map((i) => (i.id.startsWith("supply_") ? { ...i, id: "supply" } : i)) }) as Circuit;
        const c0 = supplies(c0raw);
        const c1 = supplies(toCircuit(back.project.cells[0], { pdk: a, project: back.project }).circuit);
        // The device may come back as another of its kind (the middle PDK has one 3.3 V PMOS where the
        // first has two); what it is wired to does not change, unless a step said it could not keep it
        // (GF180MCU has no varactor: IHP's comes back a MIM capacitor, its tuning well left open).
        // Each net as its pins, with the parts a step warned about left out of both sides; everything else as it was.
        const said = new Set([...there.report, ...back.report].filter((e) => e.severity !== "info").map((e) => e.part));
        const nets = (c: Circuit) => topology({ ...c, instances: c.instances.filter((i) => !said.has(i.id)) } as Circuit, { netsOnly: true });
        assert.deepEqual(nets(c1), nets(c0), `${at}: nets changed with no warning`);
        // Levels follow the supply: back on the supply it left on, they are as they were. (IHP's bandgap
        // comes back on the 1.2 V core supply, GF180MCU's 3.3 V core being IHP's core: scaled, and said.)
        if (cellSupply(back.project.cells[0], back.project.cells, a) !== cellSupply(p0.cells[0], p0.cells, a)) {
          assert.ok(back.warnings.some((w) => /Fixed voltages were scaled/.test(w)), `${at}: ${back.warnings.join(" ")}`);
          continue;
        }
        assert.ok(near(p0.cells[0].sim, back.project.cells[0].sim), `${at}: analyses ${diff(p0.cells[0].sim, back.project.cells[0].sim).join("; ")}`);
        assert.ok(near(p0.cells[0].specs, back.project.cells[0].specs), `${at}: specs ${diff(p0.cells[0].specs, back.project.cells[0].specs).join("; ")}`);
      }
    }
  }
});

test("a cell's fixed voltages follow the supply it runs on, and a varactor stays a varactor", () => {
  const [sky, gf, ihp] = PDKS;
  // IHP's bandgap runs on its 3.3 V I/O supply; on GF180MCU that is the 3.3 V core supply: nothing to scale.
  const bg = migrateProjectPdk(templateProject("bandgap", ihp), ihp, gf);
  const vref = bg.project.cells[0].specs!.measurements.find((m) => m.name === "Reference voltage")!;
  assert.deepEqual([vref.min, vref.max], [0.9, 1.5]);
  assert.ok(!bg.warnings.some((w) => /scaled by/.test(w)), bg.warnings.join("\n"));
  // SKY130's core varactor goes to IHP's 3.3 V varactor, not to its core MIM capacitor.
  const vco = migrateProjectPdk(migrateProjectPdk(templateProject("rf_lc_vco", ihp), ihp, sky).project, sky, ihp);
  assert.equal(vco.project.cells[0].parts.find((q) => q.name === "CV1")?.device, "sg13_hv_svaricap");
});

/** Each op-amp of a circuit as the macro xschem gets for it (G, R, C, then E or B), named as the export names them. */
function withOpampMacros(c: Circuit): Circuit {
  const instances = c.instances.flatMap((inst) => {
    if (!("opamp" in inst)) return [inst];
    const mid = `oa_${inst.id.toLowerCase()}_mid`;
    const out = inst.vhigh !== undefined && inst.vlow !== undefined ? { id: `B${inst.id}_out`, behavioral: "voltage", conn: { p: inst.conn.out, n: "0" } } : { id: `E${inst.id}_out`, controlled: "vcvs", conn: { p: inst.conn.out, n: "0", cp: mid, cn: "0" } };
    return [
      { id: `G${inst.id}_in`, controlled: "vccs", conn: { p: "0", n: mid, cp: inst.conn.inp, cn: inst.conn.inn } },
      { id: `R${inst.id}_p`, passive: "r", value: inst.gain, conn: { p: mid, n: "0" } },
      { id: `C${inst.id}_p`, passive: "c", value: 1 / (2 * Math.PI * inst.gbw), conn: { p: mid, n: "0" } },
      out,
    ];
  });
  return { ...c, instances } as Circuit;
}

/** Out to xschem and back: the imported top cell and its project. */
function throughXschem(cell: Cell, project: Project, pdk: LoadedPdk): { top: Cell; project: Project; warnings: string[] } {
  const r = importXschem(exportXschem(cell, { pdk, project }), pdk);
  const top = r.cells.find((c) => c.name === cell.name)!;
  return { top, project: { ...project, cells: r.cells, libraries: r.libraries }, warnings: r.warnings };
}

test("every template goes to xschem and back with its parts on the same nets, on every PDK", () => {
  for (const pdk of PDKS) {
    for (const t of STARTER_TEMPLATES) {
      const p0 = templateProject(t.id, pdk);
      const cell = p0.cells[0];
      const at = `${pdk.id} ${t.id}`;
      // What xschem has no symbol for is said, and left out of both sides (an RF port).
      const skipped = new Set(xschemSkipped(cell, { pdk, project: p0 }).map((s) => s.split(" ")[0]));
      if (skipped.size) assert.match(xschemLeftOut(cell, { pdk, project: p0 }), /which xschem has no symbol for/);
      const keep = (c: Circuit): Circuit => ({ ...c, instances: c.instances.filter((i) => !skipped.has(i.id)) }) as Circuit;
      // An automatic supply is an explicit source in xschem (Vsupply_core), and an op-amp its macro.
      const rename = (c: Circuit): Circuit => ({ ...c, instances: c.instances.map((i) => (i.id.startsWith("supply_") ? { ...i, id: `V${i.id}` } : i)) }) as Circuit;
      const c0 = rename(keep(withOpampMacros(toCircuit(cell, { pdk, project: p0 }).circuit)));
      const back = throughXschem(cell, p0, pdk);
      const c1 = keep(toCircuit(back.top, { pdk, project: back.project }).circuit);
      assert.deepEqual(topology(c1, { params: true }), topology(c0, { params: true }), at);
      assert.deepEqual(back.warnings, [], at);
    }
  }
});

test("xschem's probes, controlled sources, behavioural source, switch and coupling go out and come back as the same parts", () => {
  const pdk = PDKS[0];
  const empty: Project = { format: "latchworks.project/0", name: "x", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const ops = [
    { op: "add_part", kind: "vsource", name: "V1", props: { wave: { type: "dc", v: 1 } }, connections: { p: "a", n: "0" } },
    { op: "add_part", kind: "iprobe", name: "vin", connections: { p: "a", n: "b" } },
    { op: "add_part", kind: "res", name: "R1", props: { value: 1000 }, connections: { p: "b", n: "0" } },
    { op: "add_part", kind: "vcvs", name: "E1", props: { gain: 2 }, connections: { p: "c", n: "0", cp: "b", cn: "0" } },
    { op: "add_part", kind: "vccs", name: "G1", props: { gain: 1e-3 }, connections: { p: "d", n: "0", cp: "c", cn: "0" } },
    { op: "add_part", kind: "ccvs", name: "H1", props: { gain: 50 }, connections: { p: "e", n: "0", cp: "d", cn: "0" } },
    { op: "add_part", kind: "cccs", name: "F1", props: { gain: 3 }, connections: { p: "f", n: "0", cp: "e", cn: "g" } },
    { op: "add_part", kind: "res", name: "R2", props: { value: 100 }, connections: { p: "g", n: "0" } },
    { op: "add_part", kind: "bsource", name: "B1", props: { behavKind: "current", expr: "v(c)*1e-3" }, connections: { p: "h", n: "0" } },
    { op: "add_part", kind: "vswitch", name: "S1", props: { vt: 0.6, vh: 0.1, ron: 5, roff: 1e8 }, connections: { p: "h", n: "0", cp: "c", cn: "0" } },
    { op: "add_part", kind: "ind", name: "L1", props: { value: 1e-9 }, connections: { p: "f", n: "0" } },
    { op: "add_part", kind: "ind", name: "L2", props: { value: 2e-9 }, connections: { p: "g", n: "0" } },
    { op: "add_part", kind: "mutual", name: "K1", props: { l1: "L1", l2: "L2", k: 0.5 } },
  ];
  const r = patchProject(empty, "x", ops as never, pdk, { createIfMissing: true });
  const cell = r.project.cells[0];
  const back = throughXschem(cell, r.project, pdk);
  assert.deepEqual(back.warnings, []);
  assert.equal(xschemLeftOut(cell, { pdk, project: r.project }), "");
  const pick = (c: Cell) => c.parts.filter((q) => !["label", "gnd", "vdd", "pin", "noconn"].includes(q.kind)).map((q: Part) => ({ kind: q.kind, name: q.name, gain: q.gain, expr: q.expr, behavKind: q.behavKind, vt: q.vt, vh: q.vh, ron: q.ron, roff: q.roff, l1: q.l1, l2: q.l2, k: q.k, value: q.value })).sort((x, y) => x.name.localeCompare(y.name));
  assert.deepEqual(diff(pick(cell), pick(back.top)), []);
  const c0 = toCircuit(cell, { pdk, project: r.project }).circuit;
  const c1 = toCircuit(back.top, { pdk, project: back.project }).circuit;
  assert.deepEqual(topology(c1, { params: true }), topology(c0, { params: true }));
  assert.deepEqual(c1.couplings, c0.couplings);
});

test("a sheet written by hand: an ammeter called V, two sources sensing it, a coupling in lower case", () => {
  const pdk = PDKS[0];
  const pin = (x: number, y: number, lab: string) => `C {devices/lab_pin.sym} ${x} ${y} 0 0 {name=l${x}_${y} lab=${lab}}`;
  const sheet = [
    "v {xschem version=3.4.5 file_version=1.2}",
    "C {devices/ammeter.sym} 0 0 0 0 {name=V savecurrent=true}", pin(0, -30, "a"), pin(0, 30, "b"),
    "C {devices/cccs.sym} 300 0 0 0 {name=F1 vnam=V value=2}", pin(300, -30, "c"), pin(300, 30, "GND"),
    "C {devices/cccs.sym} 600 0 0 0 {name=F2 vnam=v value=3}", pin(600, -30, "d"), pin(600, 30, "GND"),
    "C {devices/ind.sym} 900 0 0 0 {name=L1 value=1n m=1}", pin(900, -30, "c"), pin(900, 30, "GND"),
    "C {devices/ind.sym} 1200 0 0 0 {name=L2 value=2n m=1}", pin(1200, -30, "d"), pin(1200, 30, "GND"),
    "C {devices/k.sym} 1500 0 0 0 {name=K1 k=0.4 l1=L1 l2=L2}",
  ].join("\n");
  const r = importXschem({ "hand.sch": sheet }, pdk);
  const top = r.cells.find((c) => c.name === "hand")!;
  const circuit = toCircuit(top, { pdk, project: { format: "latchworks.project/0", name: "x", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: r.cells } }).circuit;
  const conn = (id: string) => (circuit.instances.find((i) => i.id === id) as unknown as { conn: Record<string, string> }).conn;
  // The one-letter ammeter is sensed by the first source, which carries it between its cp and cn.
  assert.deepEqual([conn("F1").cp, conn("F1").cn], ["a", "b"]);
  assert.ok(!top.parts.some((q) => q.kind === "iprobe"), "the ammeter is the source's own");
  // The second cannot share it, and says what to do.
  assert.equal(r.warnings.length, 1, r.warnings.join("\n"));
  assert.match(r.warnings[0], /F2 senses v, which F1 already senses.*Put a 0 V source of its own in series/);
  const k = top.parts.find((q) => q.kind === "mutual")!;
  assert.deepEqual([k.l1, k.l2, k.k], ["L1", "L2", 0.4]);
});

test("a controlled source with no vnam takes no unnamed ammeter: it says what it senses is missing", () => {
  const sheet = ["v {xschem version=3.4.5 file_version=1.2}", "C {devices/ammeter.sym} 0 0 0 0 {savecurrent=true}", "C {devices/cccs.sym} 300 0 0 0 {name=F1 value=2}"].join("\n");
  const r = importXschem({ "bare.sch": sheet }, PDKS[0]);
  const top = r.cells.find((c) => c.name === "bare")!;
  assert.ok(top.parts.some((q) => q.kind === "iprobe"), "the ammeter stays a probe");
  assert.ok(r.warnings.some((w) => /F1 senses the current of \(none\)/.test(w)), r.warnings.join("\n"));
});

test("a coupling with no inductors named goes out with empty names, not a lone L", () => {
  const pdk = PDKS[0];
  const cell: Cell = { id: "c", name: "k", parts: [{ id: "p", kind: "mutual", name: "K1", x: 0, y: 0, rot: 0, flip: false, l1: "", l2: "", k: 0.5 } as Part], wires: [], sim: structuredClone(templateProject("miller_opamp", pdk).cells[0].sim) };
  const sch = exportXschem(cell, { pdk, project: { format: "latchworks.project/0", name: "x", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] } })["k.sch"];
  assert.match(sch, /\{name=K1 K=0\.5 L1= L2=\}/);
});

test("two devices drawn with one xschem symbol come back as themselves (SKY130's PNPs by their model)", () => {
  const sky = PDKS[0];
  const p0 = templateProject("bandgap", sky);
  const devices = (c: Cell) => c.parts.filter((q) => q.kind === "device").map((q) => `${q.name}:${q.device}`).sort();
  for (const device of ["pnp_05v5_W0p68L0p68", "pnp_05v5_W3p40L3p40"]) {
    const cell = { ...p0.cells[0], parts: p0.cells[0].parts.map((q) => (q.kind === "device" && /pnp/.test(q.device ?? "") ? { ...q, device } : q)) };
    const back = throughXschem(cell, { ...p0, cells: [cell] }, sky);
    assert.deepEqual(devices(back.top), devices(cell), device);
    // A sheet that leaves out an attribute the template writes (spiceprefix) is still read by the one it has (model).
    const files = Object.fromEntries(Object.entries(exportXschem(cell, { pdk: sky, project: { ...p0, cells: [cell] } })).map(([k, v]) => [k, v.replace(/ spiceprefix=X/g, "")]));
    const bare = importXschem(files, sky).cells.find((c) => c.name === cell.name)!;
    assert.deepEqual(devices(bare), devices(cell), `${device} without spiceprefix`);
  }
});

// ---------- Tcl ----------

test("a Tcl script that edits nothing leaves the layout as it was, and a save refused keeps the cell's name", () => {
  for (const pdk of PDKS) {
    const p = templateWithLayout("miller_opamp", pdk);
    const layout = p.cells[0].layout!;
    for (const src of ["puts hello", "box 0 0 10 10\nselect area\nputs [box values]", "drc check\nputs [drc count]", "gds write out.gds", "lef write out.lef", "set x 1\nproc f {} { return 2 }\nputs [f]", "save other"]) {
      const before = structuredClone(layout);
      const run = runMagicScript(src, { pdk, cell: layout, fs: memoryFs() });
      assert.equal(run.changed, false, `${pdk.id} ${JSON.stringify(src)}`);
      assert.ok(isDeepStrictEqual(run.cell, before), `${pdk.id} ${JSON.stringify(src)}: the cell`);
      assert.ok(isDeepStrictEqual(layout, before), `${pdk.id} ${JSON.stringify(src)}: the input`);
      // A device layout has diffusion and contacts, which a .mag file here does not hold: the save is refused, saying so.
      if (src.startsWith("save")) assert.match(run.error?.message ?? "", /Write it as GDS instead/);
    }
  }
});

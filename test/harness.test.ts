// Unit tests for the shuttle harness (core/harness.ts): the pin frame each package declares
// against a copy of the shuttle's own template (test/fixtures/harness, the files setup downloads
// with their hashes pinned), placing and wiring a core in the area on every package that declares
// one, the wiring check, the precheck items, and the CLI. The foundry decks on a harnessed layout
// are run by hand (see the report in AGENTS.md); nothing here needs `npm run setup`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateLayoutFromCell, runDrc, runLvs, type LayoutCell } from "../core/layout.ts";
import { addRectangle } from "../core/layout-edit.ts";
import { checkHarnessWiring } from "../core/chip-ring.ts";
import { harnessCircuit, harnessCore, harnessesOf, harnessFrameProblems, harnessNote, parseDefPins, placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { chipFinishing } from "../core/pad-ring.ts";
import { runTapeoutPrecheck } from "../core/digital-flow.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { buildSignoffJob } from "../core/signoff.ts";
import { postLayout, readProjectDir, runCli, writeProjectDir } from "../tools/cli.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const withHarness = ["sky130", "gf180mcu"].map((id) => loadPdk(id));
const fixture = (pdk: Pdk) => readFileSync(join(ROOT, "test/fixtures/harness", `${pdk.id}-tt_analog_1x2.def`), "utf8");

function project(pdk: Pdk): Project {
  const p: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  p.cells.push(inverterCell(pdk));
  return p;
}
function inverter(pdk: Pdk) {
  const p = project(pdk);
  const circuit = toCircuit(p.cells[0], { pdk, project: p }).circuit;
  return { circuit, core: generateLayoutFromCell(circuit, { pdk }) };
}

test("the fixtures are the files the packages pin, and each declared frame matches its template exactly", () => {
  for (const pdk of withHarness) {
    const text = fixture(pdk);
    const lock = JSON.parse(readFileSync(join(ROOT, "pdks", pdk.id, "sources.lock.json"), "utf8")) as unknown;
    const h = Object.values(pdk.layout!.harnesses!)[0];
    assert.ok(JSON.stringify(lock).includes(createHash("sha256").update(text).digest("hex")), `${pdk.id}: the fixture's hash is pinned in sources.lock.json`);
    assert.ok(JSON.stringify(lock).includes(h.source.file.split("/").pop()!) || JSON.stringify(pdk).includes(h.source.url), pdk.id);
    for (const [id] of Object.entries(pdk.layout!.harnesses!)) assert.deepEqual(harnessFrameProblems(pdk, id, text), [], pdk.id);
    // A pin moved by one database unit, a pin renamed, and the outline changed are all reported.
    const def = parseDefPins(text, pdk);
    const pin = def.pins[0];
    assert.ok(pin.layer, `${pdk.id}: ${pin.name} maps to a layout layer`);
    const id = Object.keys(pdk.layout!.harnesses!)[0];
    const renamed = text.replace(`- ${pin.name} `, `- ${pin.name}_x `);
    const problems = harnessFrameProblems(pdk, id, renamed);
    assert.ok(problems.some((p) => p.startsWith(`${pin.name}: in the package, not in the template`)), problems.join("\n"));
    assert.ok(problems.some((p) => p.startsWith(`${pin.name}_x: in the template, not in the package`)), problems.join("\n"));
    const die = /DIEAREA \( (\d+) (\d+) \) \( (\d+) (\d+) \)/.exec(text)!;
    const moved = text.replace(die[0], `DIEAREA ( ${die[1]} ${die[2]} ) ( ${Number(die[3]) + 1} ${die[4]} )`);
    assert.ok(harnessFrameProblems(pdk, id, moved).some((p) => p.startsWith("outline:")));
  }
});

test("DEF pins are placed with their orientation and mapped to the package's layers", () => {
  const sky = withHarness[0];
  const def = [
    "VERSION 5.8 ;", "UNITS DISTANCE MICRONS 1000 ;", "DIEAREA ( 0 0 ) ( 100000 100000 ) ;", "PINS 4 ;",
    "    - a + NET a + DIRECTION INPUT + USE SIGNAL", "        + PORT", "            + LAYER met4 ( -150 -500 ) ( 150 500 )", "            + PLACED ( 1000 2000 ) N ;",
    "    - b + NET b + DIRECTION OUTPUT + USE SIGNAL", "        + PORT", "            + LAYER met4 ( -150 0 ) ( 150 500 )", "            + PLACED ( 1000 2000 ) S ;",
    "    - c + NET c + DIRECTION INOUT + USE SIGNAL", "        + PORT", "            + LAYER met4 ( 0 -150 ) ( 500 150 )", "            + FIXED ( 1000 2000 ) E ;",
    "    - d + NET d + DIRECTION INOUT + USE SIGNAL", "        + PORT", "            + LAYER met4 ( 100 0 ) ( 300 500 )", "            + FIXED ( 1000 2000 ) FN ;",
    "END PINS", "SPECIALNETS 1 ;", "    - VGND + USE GROUND ;", "END SPECIALNETS", "END DESIGN",
  ].join("\n");
  const r = parseDefPins(def, sky);
  assert.deepEqual(r.die, { x1: 0, y1: 0, x2: 100000, y2: 100000 });
  const by = Object.fromEntries(r.pins.map((p) => [p.name, p]));
  assert.deepEqual(by.a.box, { x1: 850, y1: 1500, x2: 1150, y2: 2500 });
  assert.deepEqual(by.b.box, { x1: 850, y1: 1500, x2: 1150, y2: 2000 });
  assert.deepEqual(by.c.box, { x1: 850, y1: 1500, x2: 1150, y2: 2000 });
  assert.deepEqual(by.d.box, { x1: 700, y1: 2000, x2: 900, y2: 2500 });
  assert.equal(by.a.direction, "input");
  assert.equal(by.a.defLayer, "met4");
  assert.equal(by.a.layer, "MET5", "sky130's met4 is the fifth layout metal (li1 is MET1)");
  assert.deepEqual(r.specialNets, [{ name: "VGND", use: "ground" }]);
  assert.throws(() => parseDefPins("VERSION 5.8 ;"), /no DIEAREA.*run setup again/);
});

for (const pdk of withHarness) {
  test(`${pdk.id}: a core placed in the harness is DRC- and LVS-clean, wired as asked, and comes back out`, () => {
    const { circuit, core } = inverter(pdk);
    const [info] = harnessesOf(pdk);
    assert.ok(info.analogPins.length > 0 && info.shuttles.includes("tinytapeout"));
    const s = suggestHarnessConnections(core, pdk, info.id);
    assert.deepEqual(Object.values(s.connections).sort(), ["in", "out"]);
    assert.deepEqual(Object.keys(s.connections), info.analogPins.slice(0, 2));
    assert.deepEqual(Object.keys(s.power).sort(), ["VGND", "VPWR"]);
    const placed = placeInHarness(core, pdk, { harness: info.id, ...s });
    const L = placed.layout;
    assert.deepEqual(L.bbox, info.die, "the top cell is the area's own outline");
    assert.equal(L.pins.filter((p) => p.name !== "VPWR" && p.name !== "VGND").length, info.analogPins.length + info.otherPins.length, "every pin of the frame is drawn");
    const tie = pdk.layout!.harnesses![info.id].tie!;
    const tied = L.pins.filter((p) => tie.pins.some((pre) => p.name.startsWith(pre)));
    assert.equal(tied.length, 24);
    assert.ok(tied.every((p) => p.net === tie.net), "unused outputs are tied to ground");
    assert.deepEqual(L.harness!.tied!.length, 24);
    const declared = pdk.layout!.harnesses![info.id].pins;
    for (const d of declared) {
      const p = L.pins.find((q) => q.name === d.name)!;
      assert.deepEqual([p.x1, p.y1, p.x2, p.y2], d.box, `${d.name} where the template puts it`);
      assert.equal(p.layer, d.layer);
    }
    assert.deepEqual(runDrc(L).map((v) => `${v.rule}: ${v.message}`), []);
    const lvs = runLvs(circuit, L, { pdk });
    assert.ok(lvs.clean, lvs.summary);
    assert.deepEqual(checkHarnessWiring(L), []);
    assert.ok(placed.notes.some((n) => n.includes(info.source.url)), "the notes name the template the frame came from");
    const st = pdk.layout!.harnesses![info.id].stripes!;
    assert.ok(placed.notes.some((n) => n.includes("stripe") && n.includes(st.source)), "the notes say which stripes were drawn, and from what rule");
    assert.deepEqual(L.harness!.stripes!.map((x) => x.net).sort(), ["VGND", "VPWR"]);
    for (const r of L.harness!.stripes!) {
      const pin = L.pins.find((p) => p.name === r.net)!;
      assert.deepEqual([pin.layer, pin.x1, pin.y1, pin.x2, pin.y2], [st.layer, r.box.x1, r.box.y1, r.box.x2, r.box.y2], `${r.net}: the stripe is the supply's pin`);
      assert.ok(r.box.y1 - info.die.y1 <= st.reach && info.die.y2 - r.box.y2 <= st.reach && r.box.x2 - r.box.x1 >= st.minWidth, `${r.net}: reaches both edges, wide enough`);
    }
    assert.equal(L.pins.filter((p) => p.name === "VPWR" || p.name === "VGND").length, 2, "the stripes are the only supply pins");
    assert.ok(L.name.startsWith("tt_um_"), "the top cell takes the shuttle's form of name");
    assert.equal(harnessCore(L), core);
    // The decks compare the top cell under the harness's names.
    const named = harnessCircuit(circuit, L);
    const nets = new Set(named.instances.flatMap((i) => Object.values(i.conn)));
    for (const pin of Object.keys(s.connections)) assert.ok(nets.has(pin), pin);
    assert.equal(named.ground, circuit.ground);
    const check = pdk.layout!.signoff!.klayoutLvs ? "lvs-klayout" : "lvs-netgen";
    const job = buildSignoffJob(check, { pdk, layout: L, circuit });
    const text = job.files.map((f) => (typeof f.text === "string" ? f.text : "")).join("\n");
    for (const pin of Object.keys(s.connections)) assert.ok(text.includes(pin), `the schematic ${check} compares names ${pin}`);
  });

  test(`${pdk.id}: wiring that is not what the layout says, and requests that cannot be met, are refused with what to do`, () => {
    const { circuit, core } = inverter(pdk);
    const [info] = harnessesOf(pdk);
    const s = suggestHarnessConnections(core, pdk, info.id);
    const L = placeInHarness(core, pdk, { harness: info.id, ...s }).layout;
    const [p0, p1] = Object.keys(s.connections);
    assert.ok(checkHarnessWiring({ ...L, shapes: L.shapes.filter((x) => !(x.net === p0 && x.role === "route" && x.layer !== L.pins.find((p) => p.name === p0)!.layer)) }).length > 0, "a pin whose wires are gone is an open");
    // The record says in goes to the second pin and out to the first, the wires the other way.
    const ref = L.refs![0];
    const swapped: LayoutCell = { ...L, refs: [{ ...ref, nets: { ...ref.nets, [s.connections[p0]]: p1, [s.connections[p1]]: p0 } }], harness: { ...L.harness!, connections: { [p0]: s.connections[p1], [p1]: s.connections[p0] } } };
    const sw = checkHarnessWiring(swapped);
    assert.ok(sw.some((p) => p.kind === "short" && p.nets.includes(p0) && p.nets.includes(p1)), JSON.stringify(sw));
    assert.equal(runLvs(circuit, swapped, { pdk }).clean, false, "the built-in LVS fails a harness wired other than recorded");
    const lost: LayoutCell = { ...L, refs: [] };
    assert.equal(checkHarnessWiring(lost)[0].kind, "missing");
    assert.throws(() => harnessCore(lost), /lost its core/);
    assert.throws(() => placeInHarness(core, pdk, { harness: info.id, connections: { nope: "in" } }), /has no pin "nope".*place the core again/);
    assert.throws(() => placeInHarness(core, pdk, { harness: info.id, connections: { [p0]: "nonet" } }), /no port "nonet"/);
    assert.throws(() => placeInHarness(core, pdk, { harness: info.id, connections: { [p0]: "in", [p1]: "in" } }), /wired to both/);
    assert.throws(() => placeInHarness(core, pdk, { harness: info.id, connections: {}, power: { VDDX: "vdd" } }), /names no supply "VDDX"/);
    assert.throws(() => placeInHarness(core, pdk, { harness: "none", connections: {} }), /none/);
    assert.throws(() => placeInHarness(L, pdk, { harness: info.id, connections: {} }), /already placed in a harness/);
    const die = info.die;
    assert.throws(() => placeInHarness(core, pdk, { harness: info.id, connections: s.connections, at: { x: die.x1, y: die.y1 } }), /too little room.*then place it again/);
  });

  test(`${pdk.id}: the precheck checks the harness, and asks for it on the shuttle when it is missing`, () => {
    const { circuit, core } = inverter(pdk);
    const [info] = harnessesOf(pdk);
    const L = placeInHarness(core, pdk, { harness: info.id, ...suggestHarnessConnections(core, pdk, info.id) }).layout;
    const item = (r: ReturnType<typeof runTapeoutPrecheck>, id: string) => r.items.find((i) => i.id === id);
    const lvs = runLvs(circuit, L, { pdk });
    const placed = runTapeoutPrecheck({ template: "tinytapeout", layout: L, pdk, lvs });
    assert.equal(item(placed, "harness")?.status, "pass");
    assert.equal(item(placed, "area")?.status, "pass", item(placed, "area")?.detail);
    const bare = runTapeoutPrecheck({ template: "tinytapeout", layout: core, pdk, lvs: runLvs(circuit, core, { pdk }) });
    assert.equal(item(bare, "harness")?.status, "warn");
    assert.match(item(bare, "harness")!.detail, /place it there/);
    const cut: LayoutCell = { ...L, shapes: L.shapes.filter((x) => !(x.role === "route" && x.net === Object.keys(L.harness!.connections)[0] && !L.pins.some((p) => p.name === x.net && p.x1 === x.x1 && p.y1 === x.y1 && p.x2 === x.x2 && p.y2 === x.y2))) };
    assert.equal(item(runTapeoutPrecheck({ template: "tinytapeout", layout: cut, pdk, lvs }), "harness")?.status, "fail");
  });
}

test("a package without a harness says what to do, and the pad ring's refusal points at the harness", () => {
  const ihp = loadPdk("ihp-sg13g2");
  assert.deepEqual(harnessesOf(ihp), []);
  assert.match(harnessNote(ihp)!, /declares no shuttle harness.*layout\.harnesses/);
  for (const pdk of withHarness) {
    assert.equal(harnessNote(pdk), null);
    const f = chipFinishing(pdk);
    assert.equal(f.padRing, false);
    assert.match(f.padRingNote!, /harness/i);
  }
});

test("cli harness: places, checks, saves and removes; bad pins exit 2 with what to do", async () => {
  const pdk = withHarness[0];
  const dir = mkdtempSync(join(tmpdir(), "lw-harness-"));
  try {
    writeProjectDir(dir, project(pdk));
    const run = async (args: string[]) => { const r = await runCli(args); return { code: r.code, out: r.stdout, err: r.stderr }; };
    const placed = await run(["harness", dir, "--json"]);
    assert.equal(placed.code, 0, placed.out);
    const j = JSON.parse(placed.out);
    assert.equal(j.ok, true);
    assert.deepEqual(Object.values(j.connections).sort(), ["in", "out"]);
    assert.equal(j.builtin.drc, 0);
    assert.equal(j.builtin.lvs, true);
    const [p0] = Object.keys(j.connections);
    const chosen = await run(["harness", dir, "--pins", `${p0}=out`, "--power", "VPWR=vdd,VGND=0", "--save"]);
    assert.equal(chosen.code, 0, chosen.out);
    assert.match(chosen.out, new RegExp(`${p0.replace(/[[\]]/g, "\\$&")}\\s+out`));
    assert.ok(readProjectDir(dir).cells[0].layout?.harness, "saved with the harness");
    const pre = await run(["harness", dir, "--json"]);
    assert.equal(pre.code, 0, "a saved harness is placed again around its core");
    const bad = await run(["harness", dir, "--pins", "nope=in"]);
    assert.equal(bad.code, 2);
    assert.match(bad.out + bad.err, /has no pin "nope"/);
    const removed = await run(["harness", dir, "--remove"]);
    assert.equal(removed.code, 0, removed.out);
    assert.equal(readProjectDir(dir).cells[0].layout?.harness, undefined);
    const ihpDir = join(dir, "ihp");
    writeProjectDir(ihpDir, project(loadPdk("ihp-sg13g2")));
    const none = await run(["harness", ihpDir]);
    assert.equal(none.code, 2);
    assert.match(none.out + none.err, /declares no shuttle harness/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the decks see the harness's supply names inside blocks too, and a block's own nets keep theirs", () => {
  const m = (id: string, conn: Record<string, string>) => ({ id, device: "nmos", conn, params: {} });
  const circuit = {
    format: "latchworks.circuit/0", name: "core", ground: "0", globals: ["vdd"], ports: ["y"], analyses: [],
    instances: [{ id: "X1", block: "buf", nets: ["y"] }, m("M1", { d: "y", g: "vdd", s: "0", b: "0" })],
    subcircuits: [{ name: "buf", ports: ["out"], instances: [m("M2", { d: "out", g: "y", s: "0", b: "0" }), m("M3", { d: "vdd", g: "vdd", s: "out", b: "0" })] }],
  } as unknown as Parameters<typeof harnessCircuit>[0];
  const layout = { harness: { connections: { "ua[0]": "y" }, power: { VPWR: "vdd", VGND: "0" } } } as unknown as LayoutCell;
  const named = harnessCircuit(circuit, layout);
  const conn = (list: readonly unknown[], id: string) => (list as { id: string; conn: Record<string, string> }[]).find((i) => i.id === id)!.conn;
  assert.deepEqual(conn(named.instances, "M1"), { d: "ua[0]", g: "VPWR", s: "VGND", b: "VGND" });
  assert.deepEqual(conn(named.subcircuits![0].instances, "M2"), { d: "out", g: "y", s: "VGND", b: "VGND" }, "the block's own net y is not the cell's y");
  assert.deepEqual(conn(named.subcircuits![0].instances, "M3"), { d: "VPWR", g: "VPWR", s: "out", b: "VGND" });
  assert.ok(named.globals!.includes("VPWR"), "the supply stays global under its new name");
  assert.equal(named.ground, "0");
});

test("cli sim --post-layout extracts the cell's saved layout (the core of one placed in a harness), not a fresh one from the generator", () => {
  const pdk = withHarness[0];
  const p = project(pdk);
  const env = { pdk, project: p };
  const cell = p.cells[0];
  const circuit = toCircuit(cell, env).circuit;
  // A saved layout that differs from what the generator draws: a long metal 2 wire on the output.
  const fresh = generateLayoutFromCell(circuit, { pdk });
  const out = fresh.pins.find((q) => q.net === "out")!;
  const w = Math.max(out.x2 - out.x1, out.y2 - out.y1);
  const saved: LayoutCell = addRectangle(fresh, out.layer, { x1: out.x1, y1: out.y1, x2: out.x1 + w, y2: out.y1 - 200_000 }).layout;
  const capOn = (spice: string) => [...spice.matchAll(/^Cpex[gj]\S* out\S* 0 (\S+)/gim)].reduce((a, m) => a + Number(m[1]), 0);

  const generated = postLayout(cell, env);
  assert.equal(generated.summary.layout, "generated");
  assert.match(generated.summary.text, /generated layout \(the cell has none saved\)/);

  const fromSaved = postLayout({ ...cell, layout: saved }, env);
  assert.equal(fromSaved.summary.layout, "saved");
  assert.deepEqual(fromSaved.layout, saved);
  const spiceOf = (post: ReturnType<typeof postLayout>) => (post.transform(circuit).rawSubckts ?? []).join("\n");
  assert.ok(capOn(spiceOf(fromSaved)) > capOn(spiceOf(generated)) + 10e-15, "the saved layout's extra wire is in the extraction");

  // In a harness: the core inside it, with its own wiring.
  const [info] = harnessesOf(pdk);
  const inTile = placeInHarness(fresh, pdk, { harness: info.id, ...suggestHarnessConnections(fresh, pdk, info.id) }).layout;
  const coreCell = inTile.refs!.find((r) => r.id === inTile.harness!.core)!.cell;
  // The core as saved in the harness (edited there after placing), not the generator's.
  const placed: LayoutCell = { ...inTile, library: { ...inTile.library, [coreCell]: { ...saved, name: inTile.library![coreCell].name } } };
  const inHarness = postLayout({ ...cell, layout: placed }, env);
  assert.equal(inHarness.summary.layout, "harness core");
  assert.deepEqual(inHarness.layout, harnessCore(placed));
  assert.notDeepEqual(inHarness.layout, placed, "the core, not the tile");
  assert.ok(capOn(spiceOf(inHarness)) > capOn(spiceOf(generated)) + 10e-15, "the core's extra wire is in the extraction");
});

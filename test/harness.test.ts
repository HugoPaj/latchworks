// Unit tests for the shuttle harness (core/harness.ts): the pin frame each package declares
// against a copy of the shuttle's own template (test/fixtures/harness, the files setup downloads
// with their hashes pinned), placing and wiring a core in the area on every package that declares
// one, the wiring check, the precheck items, and the CLI. The foundry decks on a harnessed layout
// are run by hand (see the report in AGENTS.md); nothing here needs `npm run setup`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateLayoutFromCell, runDrc, runLvs, type LayoutCell } from "../core/layout.ts";
import { addRectangle } from "../core/layout-edit.ts";
import { checkHarnessWiring } from "../core/chip-ring.ts";
import { emptyLayoutProblems, framePins, harnessCircuit, harnessCore, harnessesOf, harnessFrameProblems, harnessNote, parseDefPins, placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { harnessPortBits, harnessSubmission, harnessSubmissionProblems, harnessVerilogStub } from "../core/harness-submission.ts";
import { chipFinishing } from "../core/pad-ring.ts";
import { defaultShuttle, runTapeoutPrecheck, SHUTTLE_TEMPLATES } from "../core/digital-flow.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { buildSignoffJob } from "../core/signoff.ts";
import { readGds, writeGds } from "../core/gds.ts";
import { buildTapeoutBundle, harnessNetlist } from "../core/tapeout.ts";
import { layoutDummyDevices } from "../core/signoff-job.ts";
import { postLayout, readProjectDir, runCli, writeProjectDir } from "../tools/cli.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { buildNetlist } from "../core/netlist.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const withHarness = ["sky130", "gf180mcu"].map((id) => loadPdk(id));
/** The copy of a harness's template: `<pdk>-<the template's file name>` (the first harness's when none is named). */
const fixture = (pdk: Pdk, id = Object.keys(pdk.layout!.harnesses!)[0]) => readFileSync(join(ROOT, "test/fixtures/harness", `${pdk.id}-${pdk.layout!.harnesses![id].source.file.split("/").pop()}`), "utf8");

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
    for (const [id, each] of Object.entries(pdk.layout!.harnesses!)) {
      const own = fixture(pdk, id);
      assert.ok(JSON.stringify(lock).includes(createHash("sha256").update(own).digest("hex")), `${pdk.id} ${id}: the fixture's hash is pinned in sources.lock.json`);
      assert.ok(Object.keys(lock as object).includes(each.source.url), `${pdk.id} ${id}: the template's URL is the pinned one`);
      assert.ok(pdk.sources.some((src) => src.type === "files" && (src.files ?? []).some((f) => src.baseUrl + f === each.source.url && `${src.dest}/${f}` === `tech/${each.source.file}`)), `${pdk.id} ${id}: a "files" source installs the template where the harness names it`);
      assert.deepEqual(harnessFrameProblems(pdk, id, own), [], `${pdk.id} ${id}`);
    }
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
    // A port named as a frame pin goes to that pin; the others still fill the analog pins in turn.
    const clocked = suggestHarnessConnections({ ...core, ports: ["clk", ...core.ports] }, pdk, info.id);
    assert.equal(clocked.connections.clk, "clk");
    assert.deepEqual(Object.keys(clocked.connections).filter((p) => p !== "clk"), info.analogPins.slice(0, 2));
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
    assert.equal(item(placed, "power")?.status, "pass", item(placed, "power")?.detail);
    // The bundle passes the core's own supply names (vdd, 0): the harness's rails still count.
    const tt = SHUTTLE_TEMPLATES.find((t) => t.id === "tinytapeout")!;
    const coreNamed = runTapeoutPrecheck({ template: { ...tt, powerNets: ["vdd", "0"] }, layout: L, pdk, lvs });
    assert.equal(item(coreNamed, "power")?.status, "pass", item(coreNamed, "power")?.detail);
    assert.match(item(coreNamed, "power")!.detail, /VGND|VPWR/);
    const bare = runTapeoutPrecheck({ template: "tinytapeout", layout: core, pdk, lvs: runLvs(circuit, core, { pdk }) });
    assert.equal(item(bare, "harness")?.status, "warn");
    assert.match(item(bare, "harness")!.detail, /place it there/);
    const cut: LayoutCell = { ...L, shapes: L.shapes.filter((x) => !(x.role === "route" && x.net === Object.keys(L.harness!.connections)[0] && !L.pins.some((p) => p.name === x.net && p.x1 === x.x1 && p.y1 === x.y1 && p.x2 === x.x2 && p.y2 === x.y2))) };
    assert.equal(item(runTapeoutPrecheck({ template: "tinytapeout", layout: cut, pdk, lvs }), "harness")?.status, "fail");
  });
}

test("sky130: NMOS dummies in a harnessed layout sit on the harness's ground in the schematic the decks compare", () => {
  const pdk = withHarness[0];
  const p = project(pdk);
  const circuit = toCircuit(p.cells[0], { pdk, project: p }).circuit;
  const core = generateLayoutFromCell(circuit, { pdk }, { addDummies: true });
  const [info] = harnessesOf(pdk);
  const L = placeInHarness(core, pdk, { harness: info.id, ...suggestHarnessConnections(core, pdk, info.id) }).layout;
  const ground = Object.entries(L.harness!.power).find(([, n]) => n === circuit.ground)![0];
  const dummies = layoutDummyDevices(harnessCircuit(circuit, L), L, pdk);
  const nmos = dummies.filter((d) => pdk.devices.find((x) => x.id === d.device)?.kind === "nmos");
  assert.ok(nmos.length > 0, "the layout has NMOS dummies");
  for (const d of nmos) for (const net of Object.values(d.conn)) assert.equal(net, ground, `${d.id} on ${ground}, not node ${circuit.ground}`);
  const job = buildSignoffJob("lvs-netgen", { pdk, layout: L, circuit });
  const text = job.files.map((f) => f.text ?? "").join("\n");
  assert.match(text, new RegExp(`XLWDUMMY\\d+ ${ground} ${ground}`));
  assert.doesNotMatch(text, /XLWDUMMY\d+ 0 0/);
});

test("a package without a harness says what to do, and the pad ring's refusal points at the harness", () => {
  const ihp = loadPdk("ihp-sg13g2");
  assert.deepEqual(harnessesOf(ihp), []);
  assert.match(harnessNote(ihp)!, /declares no shuttle harness.*layout\.harnesses/);
  for (const pdk of withHarness) {
    assert.equal(harnessNote(pdk), null);
    const f = chipFinishing(pdk);
    // A package with a pad library of its own offers both; one without points at its harness.
    assert.equal(f.padRing, !!pdk.layout?.padRing, pdk.id);
    if (f.padRing) assert.equal(f.padRingNote, undefined);
    else assert.match(f.padRingNote!, /harness/i);
  }
  assert.ok(withHarness.some((p) => !p.layout?.padRing), "a package with a harness and no pad library");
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
  const spiceOf = (post: ReturnType<typeof postLayout>) => buildNetlist(post.transform(circuit), pdk);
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

// ---------- Caravel's analog user project area (SKY130) ----------
// Its template differs from Tiny Tapeout's in four ways the frame handles: pins drawn at several
// places under one name, supplies handed over on pins of the frame (no special nets, no stripes),
// pins that reach 4 µm past the outline, and coordinates up to 1 nm off the 10 nm grid.

const CARAVEL = "caravel-analog";

test("sky130: the Caravel analog area is listed with its supplies, and its frame is the template's, place for place", () => {
  const pdk = withHarness[0];
  const info = harnessesOf(pdk).find((h) => h.id === CARAVEL)!;
  assert.deepEqual(harnessesOf(pdk).map((h) => h.id), ["tt-analog-1x2", CARAVEL], "Tiny Tapeout's tile stays the first");
  assert.deepEqual(info.shuttles, ["caravel"]);
  assert.deepEqual(info.die, { x1: 0, y1: 0, x2: 2_920_000, y2: 3_520_000 });
  assert.deepEqual(info.analogPins, Array.from({ length: 18 }, (_, i) => `gpio_analog[${i}]`), "in the bus's order, each once");
  assert.deepEqual(info.power.map((p) => `${p.net}:${p.use}`), ["vccd1:power", "vssd1:ground", "vdda1:power", "vssa1:ground", "vccd2:power", "vssd2:ground", "vdda2:power", "vssa2:ground"]);
  assert.equal(new Set(info.otherPins).size, info.otherPins.length, "a pin drawn at several places is listed once");
  assert.ok(info.otherPins.includes("io_analog[4]") && info.otherPins.includes("la_data_in[127]") && !info.otherPins.includes("vccd1"), "the supplies are listed as supplies, not as pins");
  const h = pdk.layout!.harnesses![CARAVEL];
  assert.equal(h.pins.length, 678);
  assert.equal(h.pins.filter((p) => p.name === "vdda1").length, 4);
  assert.equal(h.pins.filter((p) => p.name === "io_analog[4]").length, 2);
  for (const p of h.pins) for (const v of p.box) assert.ok(Number.isInteger(v / pdk.layout!.grid!), `${p.name} is on the grid`);
  assert.ok(h.pins.some((p) => p.box[0] < h.die[0]) && h.pins.some((p) => p.box[2] > h.die[2]), "the template's thin pins reach past the outline");

  const text = fixture(pdk, CARAVEL);
  assert.deepEqual(harnessFrameProblems(pdk, CARAVEL, text), []);
  assert.deepEqual(parseDefPins(text, pdk).specialNets, [], "the template names no special nets: its supplies are pins");
  // The template's own numbers are off the grid by a rounding step: without the declared snap they differ.
  const raw: Pdk = { ...pdk, layout: { ...pdk.layout!, harnesses: { [CARAVEL]: { ...h, source: { file: h.source.file, url: h.source.url } } } } };
  const off = harnessFrameProblems(raw, CARAVEL, text);
  assert.ok(off.length > 100 && off.every((p) => / at \(.*in the template$/.test(p)), off.slice(0, 2).join("\n"));
  // One place of a pin drawn at several moved by 10 nm is reported as that place, and only it.
  const moved = text.replace("+ FIXED ( 2915850 2764810 ) N ;", "+ FIXED ( 2915850 2764820 ) N ;");
  assert.notEqual(moved, text);
  const mp = harnessFrameProblems(pdk, CARAVEL, moved);
  assert.equal(mp.length, 1, mp.join("\n"));
  assert.match(mp[0], /^vdda1: at \(2911\.7 µm, 2752\.81 µm\).*2752\.82 µm.*in the template$/);
  // A place dropped from the template, and a supply that is neither a special net nor a pin.
  const first = text.indexOf("    - vdda1 + NET vdda1"), next = text.indexOf("    - vdda1 + NET vdda1", first + 1);
  assert.deepEqual(harnessFrameProblems(pdk, CARAVEL, text.slice(0, first) + text.slice(next)), ["vdda1: in the package, not in the template"]);
  const extra: Pdk = { ...pdk, layout: { ...pdk.layout!, harnesses: { [CARAVEL]: { ...h, power: [...h.power, { net: "vddx", use: "power" }] } } } };
  assert.deepEqual(harnessFrameProblems(extra, CARAVEL, text), ["supply vddx (power): in the package, not among the template's special nets or the frame's pins"]);
});

test("sky130: a core placed in the Caravel analog area is wired to the frame's signal and supply pins, clean, and comes back out", () => {
  const pdk = withHarness[0];
  const { circuit, core } = inverter(pdk);
  const h = pdk.layout!.harnesses![CARAVEL];
  const s = suggestHarnessConnections(core, pdk, CARAVEL);
  assert.deepEqual(s, { connections: { "gpio_analog[0]": "in", "gpio_analog[1]": "out" }, power: { vccd1: "vdd", vssd1: "0" } }, "the 1.8 V supply and its ground first");
  // Beside the input's pin: the wire to the bare gate stays short.
  const pin = h.pins.find((p) => p.name === "gpio_analog[0]")!;
  const at = { x: h.die[2] - 30_000 - (core.bbox.x2 - core.bbox.x1), y: Math.round((pin.box[1] + pin.box[3]) / 2 - (core.bbox.y2 - core.bbox.y1) / 2) };
  const placed = placeInHarness(core, pdk, { harness: CARAVEL, ...s, at });
  const L = placed.layout;
  assert.equal(L.name, "user_analog_project_wrapper", "the name the shuttle places the area by");
  assert.deepEqual(L.bbox, { x1: h.die[0], y1: h.die[1], x2: h.die[2], y2: h.die[3] });
  assert.equal(L.pins.length, h.pins.length + h.emptyLayout!.pins.length, "every place of every pin is drawn (the empty layout's own too), and nothing else is a pin");
  for (const d of h.pins) assert.ok(L.pins.some((p) => p.name === d.name && p.layer === d.layer && p.x1 === d.box[0] && p.y1 === d.box[1] && p.x2 === d.box[2] && p.y2 === d.box[3]), `${d.name} where the template puts it`);
  // The pin metal is the shuttle's empty layout's: 4 µm past the outline where a pin ends on it.
  for (const f of framePins(h)) assert.ok(L.shapes.some((x) => x.layer === f.layer && x.x1 === f.metal.x1 && x.y1 === f.metal.y1 && x.x2 === f.metal.x2 && x.y2 === f.metal.y2), `${f.name}'s metal as the empty layout draws it`);
  assert.deepEqual(L.harness!.connections, s.connections);
  assert.deepEqual(L.harness!.power, s.power);
  assert.equal(L.harness!.stripes, undefined);
  assert.equal(L.harness!.tied, undefined);
  assert.deepEqual(runDrc(L).map((v) => `${v.rule}: ${v.message}`), []);
  const lvs = runLvs(circuit, L, { pdk });
  assert.ok(lvs.clean, lvs.summary);
  assert.deepEqual(checkHarnessWiring(L), []);
  assert.deepEqual(harnessSubmissionProblems(L, pdk), [], "the frame's own pins past the outline are not shapes outside the area");
  assert.ok(placed.notes.some((n) => n.includes(h.source.url)));
  assert.ok(placed.notes.some((n) => /vdd is wired to the frame's vccd1 pin.*0 is wired to the frame's vssd1 pin.*Widen or strap those wires/.test(n)), placed.notes.join("\n"));
  assert.ok(placed.notes.some((n) => n.includes("io_analog goes straight to a bare pad with no ESD protection")), "the shuttle's own rules are in the notes");
  assert.equal(harnessCore(L), core);
  // The decks compare the top cell under the frame's names, supplies included.
  const named = harnessCircuit(circuit, L);
  const nets = new Set(named.instances.flatMap((i) => Object.values(i.conn)));
  for (const n of ["gpio_analog[0]", "gpio_analog[1]", "vccd1", "vssd1"]) assert.ok(nets.has(n), n);
  const job = buildSignoffJob("lvs-netgen", { pdk, layout: L, circuit });
  const text = job.files.map((f) => (typeof f.text === "string" ? f.text : "")).join("\n");
  for (const n of ["gpio_analog[0]", "vccd1", "vssd1"]) assert.ok(text.includes(n), `the schematic Netgen compares names ${n}`);

  // A supply wire cut is an open; the other place of the same pin, never wired, is not one.
  const cut: LayoutCell = { ...L, shapes: L.shapes.filter((x) => !(x.net === "vssd1" && x.layer === "MET5")) };
  const opens = checkHarnessWiring(cut);
  assert.deepEqual(opens.map((o) => `${o.kind} ${o.nets.join()}`), ["open vssd1"]);
  assert.equal(runLvs(circuit, cut, { pdk }).clean, false);

  // Of a supply drawn at several places, the one nearest the wired signal pins is used; any analog pins may be wired.
  const other = placeInHarness(core, pdk, { harness: CARAVEL, connections: { "gpio_analog[5]": "in", "io_analog[4]": "out" }, power: { vdda1: "vdd", vssa1: "0" } });
  assert.match(other.notes.join("\n"), /vdd is wired to the frame's vdda1 pin near \(2911\.7 µm, 27\d\d\.81 µm\)/);
  assert.deepEqual(checkHarnessWiring(other.layout), []);
  assert.ok(runLvs(circuit, other.layout, { pdk }).clean);
  assert.deepEqual(harnessSubmissionProblems(other.layout, pdk), [], "no order is asked of the analog pins here");
  // With the core where the pins' middle puts it, the only built-in findings are the antenna's on a long wire to a bare gate.
  const far = placeInHarness(core, pdk, { harness: CARAVEL, ...s }).layout;
  assert.ok(runDrc(far).every((v) => v.rule === "antenna"), runDrc(far).map((v) => v.message).join("\n"));
  assert.ok(runLvs(circuit, far, { pdk }).clean);
  // No supply wired: the notes say which pins to wire them to.
  const bare = placeInHarness(core, pdk, { harness: CARAVEL, connections: s.connections, at });
  assert.ok(bare.notes.some((n) => /No supply is wired\. The frame hands the supplies over on its own pins \(vccd1, vssd1,.*the power option/.test(n)), bare.notes.join("\n"));

  assert.throws(() => placeInHarness(core, pdk, { harness: CARAVEL, connections: { "ua[0]": "in" } }), /Caravel analog user project area has no pin "ua\[0\]".*place the core again/);
  assert.throws(() => placeInHarness(core, pdk, { harness: CARAVEL, connections: {}, power: { VPWR: "vdd" } }), /names no supply "VPWR"\. Use one of: vccd1, vssd1/);
  assert.throws(() => placeInHarness(core, pdk, { harness: CARAVEL, connections: { "gpio_analog[0]": "in" }, power: { vccd1: "in" } }), /wired to the pin gpio_analog\[0\] and brought out as vccd1/);
  assert.throws(() => placeInHarness(core, pdk, { harness: CARAVEL, ...s, at: { x: 0, y: 0 } }), /too little room.*then place it again/);
});

test("sky130: the precheck holds a core in the Caravel area to Caravel, to its outline and to its top cell's name", () => {
  const pdk = withHarness[0];
  const { circuit, core } = inverter(pdk);
  const h = pdk.layout!.harnesses![CARAVEL];
  const pin = h.pins.find((p) => p.name === "gpio_analog[0]")!;
  const at = { x: h.die[2] - 30_000 - (core.bbox.x2 - core.bbox.x1), y: Math.round((pin.box[1] + pin.box[3]) / 2 - (core.bbox.y2 - core.bbox.y1) / 2) };
  const L = placeInHarness(core, pdk, { harness: CARAVEL, ...suggestHarnessConnections(core, pdk, CARAVEL), at }).layout;
  const lvs = runLvs(circuit, L, { pdk });
  const item = (r: ReturnType<typeof runTapeoutPrecheck>, id: string) => r.items.find((i) => i.id === id);
  const ok = runTapeoutPrecheck({ template: "caravel", layout: L, pdk, lvs });
  for (const id of ["harness", "area", "drc", "lvs", "power", "padring", "sealring"]) assert.equal(item(ok, id)?.status, "pass", `${id}: ${item(ok, id)?.detail}`);
  assert.match(item(ok, "area")!.detail, /2920\.00 × 3520\.00 µm, the area's own outline/);
  // The other shuttle's area is not this one's, either way round.
  const wrong = item(runTapeoutPrecheck({ template: "tinytapeout", layout: L, pdk, lvs }), "harness")!;
  assert.equal(wrong.status, "fail");
  assert.match(wrong.detail, /^The core is in the Caravel analog user project area, which is Caravel User Project's: choose the Caravel User Project shuttle, or to export for Tiny Tapeout, take the core out and place it in the Tiny Tapeout analog tile/);
  // With no shuttle chosen, a harnessed core exports for its harness's shuttle; a bare one for the package's first.
  assert.equal(defaultShuttle(pdk, L), "caravel");
  assert.equal(defaultShuttle(pdk, core), "tinytapeout");
  assert.equal(defaultShuttle(pdk), "tinytapeout");
  const bare = item(runTapeoutPrecheck({ template: "caravel", layout: core, pdk, lvs: runLvs(circuit, core, { pdk }) }), "harness")!;
  assert.equal(bare.status, "warn");
  assert.match(bare.label, /Caravel analog user project area/);
  // A top cell under another name is what the shuttle would not place.
  const renamed: LayoutCell = { ...L, name: "my_chip" };
  const problems = harnessSubmissionProblems(renamed, pdk);
  assert.deepEqual(problems.map((p) => p.id), ["name"]);
  assert.match(problems[0].message, /"my_chip"; the shuttle places the area by the name user_analog_project_wrapper\. Place the core in the harness again/);
  assert.equal(item(runTapeoutPrecheck({ template: "caravel", layout: renamed, pdk, lvs }), "harness")?.status, "fail");
  // A shape past the frame's own pins is outside the area.
  const out = addRectangle(L, "MET4", { x1: h.die[2] + 4000, y1: 100_000, x2: h.die[2] + 6000, y2: 101_000 }).layout;
  assert.deepEqual(harnessSubmissionProblems({ ...out, bbox: L.bbox }, pdk).map((p) => p.id), ["outline"]);
});

test("sky130: the Caravel frame is the shuttle's empty layout, shape for shape, and a frame that is not fails", () => {
  const pdk = withHarness[0];
  const h = pdk.layout!.harnesses![CARAVEL];
  const gz = readFileSync(join(ROOT, "test/fixtures/harness/sky130-user_analog_project_wrapper_empty.gds.gz"));
  const lock = JSON.parse(readFileSync(join(ROOT, "pdks/sky130/sources.lock.json"), "utf8")) as Record<string, string>;
  assert.equal(lock[h.emptyLayout!.url], createHash("sha256").update(gz).digest("hex"), "the fixture is the file the package pins");
  const gds = new Uint8Array(gunzipSync(gz));
  assert.deepEqual(emptyLayoutProblems(pdk, CARAVEL, gds), []);
  assert.match(emptyLayoutProblems(pdk, CARAVEL, new Uint8Array(gz))[0], /gzipped/);
  // Without the reach, every pin on the outline differs; without the extra pins, those are missing.
  const short = structuredClone(pdk);
  short.layout!.harnesses![CARAVEL].emptyLayout!.reach = 0;
  const sp = emptyLayoutProblems(short, CARAVEL, gds);
  assert.ok(sp.length === 80 && sp.some((p) => /drawn by the package, not in the empty layout/.test(p)) && sp.some((p) => /in the empty layout, not drawn by the package/.test(p)), sp.slice(0, 3).join("\n"));
  const fewer = structuredClone(pdk);
  fewer.layout!.harnesses![CARAVEL].emptyLayout!.pins.pop();
  const fp = emptyLayoutProblems(fewer, CARAVEL, gds);
  assert.equal(fp.length, 1, fp.join("\n"));
  assert.match(fp[0], /^TOPMETAL1 .*in the empty layout, not drawn by the package$/);
  // A triangle on a frame layer is no rectangle; a path on another layer counts only when it leaves the outline.
  const withShapes = (extra: (top: ReturnType<typeof readGds>["cells"][number]) => void) => {
    const lib = readGds(gds);
    extra(lib.cells[0]);
    return emptyLayoutProblems(pdk, CARAVEL, writeGds(lib));
  };
  const tri = withShapes((top) => (top.polygons ??= []).push({ layer: 70, datatype: 20, points: [[100_000, 100_000], [110_000, 100_000], [110_000, 110_000], [100_000, 100_000]] }));
  assert.deepEqual(tri, ["a shape on MET4 that is not a rectangle: the frame draws rectangles only"]);
  assert.deepEqual(withShapes((top) => (top.paths ??= []).push({ layer: 66, datatype: 20, width: 200, points: [[100_000, 100_000], [120_000, 100_000]] })), [], "a path inside the area on a layer the frame does not use");
  assert.deepEqual(withShapes((top) => (top.paths ??= []).push({ layer: 66, datatype: 20, width: 200, points: [[100_000, -5_000], [120_000, -5_000]] })), ["a shape on POLY that is not a rectangle: the frame draws rectangles only"]);
});

test("sky130: a core in the Caravel area writes the analog project's files: wrapper, pad modes, LVS netlist and its config", () => {
  const pdk = withHarness[0];
  const { circuit, core } = inverter(pdk);
  const h = pdk.layout!.harnesses![CARAVEL];
  const L = placeInHarness(core, pdk, { harness: CARAVEL, ...suggestHarnessConnections(core, pdk, CARAVEL) }).layout;
  // The black box: Caravel's own port order, the supplies under USE_POWER_PINS, each port once.
  const v = harnessVerilogStub(h, L.name);
  const ports = [...v.matchAll(/^\s+(input|output|inout)\s+wire\s+(?:\[(\d+):0\]\s+)?(\w+),?$/gm)].map((m) => `${m[1]} ${m[2] ?? ""} ${m[3]}`.replace(/\s+/g, " "));
  assert.deepEqual(ports.slice(0, 9), ["inout vdda1", "inout vdda2", "inout vssa1", "inout vssa2", "inout vccd1", "inout vccd2", "inout vssd1", "inout vssd2", "input wb_clk_i"]);
  assert.ok(ports.includes("input 127 la_oenb") && ports.includes("inout 17 gpio_analog") && ports.includes("inout 10 io_analog"), ports.join("\n"));
  assert.deepEqual(ports.slice(-2), ["input user_clock2", "output 2 user_irq"]);
  assert.equal(new Set(ports.map((p) => p.split(" ").pop())).size, ports.length, "a pin drawn at several places is one port");
  assert.match(v, /module user_analog_project_wrapper \(\n`ifdef USE_POWER_PINS\n(.*,\n){8}`endif\n/);
  assert.match(v, /output wire \[2:0\] user_irq\n\);/, "no comma after the last port");
  // Every bit of every port, bus bits from the highest, in the netlist's header; the core's nets under the pins' names.
  const bits = harnessPortBits(h);
  assert.equal(bits.length, new Set(h.pins.map((p) => p.name)).size);
  assert.deepEqual(bits.slice(bits.indexOf("gpio_analog[17]"), bits.indexOf("gpio_analog[17]") + 18), Array.from({ length: 18 }, (_, i) => `gpio_analog[${17 - i}]`));
  const netlist = harnessNetlist(circuit, L, pdk);
  assert.equal(/^\.subckt (\S+) (.*)$/m.exec(netlist)![1], "user_analog_project_wrapper");
  assert.deepEqual(/^\.subckt \S+ (.*)$/m.exec(netlist)![1].split(" "), bits);
  assert.match(netlist, /^XM1 gpio_analog\[1\] gpio_analog\[0\] vccd1 vccd1 sky130_fd_pr__pfet_01v8 /m);
  // The bundle: the files caravel_user_project_analog lays out, at its paths.
  const bundle = buildTapeoutBundle({ layout: L, pdk, shuttle: "caravel", circuit, project: "Inverter" });
  const text = (p: string) => new TextDecoder().decode(bundle.files[p]);
  for (const p of ["gds/user_analog_project_wrapper.gds", "lef/user_analog_project_wrapper.lef", "verilog/rtl/user_analog_project_wrapper.v", "verilog/rtl/user_defines.v", "xschem/user_analog_project_wrapper.spice", "lvs/user_analog_project_wrapper/lvs_config.json", "README.md"]) assert.ok(bundle.files[p], `${p} in ${Object.keys(bundle.files).join(", ")}`);
  assert.equal(text("xschem/user_analog_project_wrapper.spice"), netlist);
  // The pads the design wires (gpio_analog[0] and [1]: GPIO 7 and 8) are analog, every other one an input; io_analog's pads are not configured.
  const modes = Object.fromEntries([...text("verilog/rtl/user_defines.v").matchAll(/^`define USER_CONFIG_GPIO_(\d+)_INIT\s+`(\w+)/gm)].map((m) => [Number(m[1]), m[2]]));
  assert.deepEqual(Object.keys(modes).map(Number), [...Array.from({ length: 9 }, (_, i) => i + 5), ...Array.from({ length: 13 }, (_, i) => i + 25)]);
  assert.equal(modes[7], "GPIO_MODE_MGMT_STD_ANALOG");
  assert.equal(modes[8], "GPIO_MODE_MGMT_STD_ANALOG");
  for (const n of [5, 9, 13, 25, 35, 37]) assert.match(modes[n], /^GPIO_MODE_MGMT_STD_(INPUT_NOPULL|OUTPUT)$/, `GPIO ${n}`);
  assert.doesNotMatch(text("verilog/rtl/user_defines.v"), /\{gpio:/);
  const cfg = JSON.parse(text("lvs/user_analog_project_wrapper/lvs_config.json")) as Record<string, unknown>;
  assert.deepEqual(cfg.LVS_SPICE_FILES, ["$UPRJ_ROOT/xschem/user_analog_project_wrapper.spice"]);
  assert.equal(cfg.LAYOUT_FILE, "$UPRJ_ROOT/gds/user_analog_project_wrapper.gds");
  for (const val of Object.values(cfg).flat()) assert.ok(typeof val !== "string" || val.startsWith("$") || !val.includes("/"), `${val}: the precheck refuses an absolute path`);
  // Without the schematic, the netlist is not written and a note says what to do.
  const bare = harnessSubmission(L, pdk);
  assert.equal(bare.files["xschem/user_analog_project_wrapper.spice"], undefined);
  assert.match(bare.notes.join("\n"), /xschem\/user_analog_project_wrapper\.spice was not written.*export --format tapeout/);

  // A digital pin the bundle cannot configure, and two pins of one pad on different nets, are found before anything is written.
  const digital = placeInHarness(core, pdk, { harness: CARAVEL, connections: { "io_in[3]": "in", "gpio_analog[1]": "out" }, power: { vccd1: "vdd", vssd1: "0" } }).layout;
  const dp = harnessSubmissionProblems(digital, pdk);
  assert.deepEqual(dp.map((p) => p.id), ["pins"]);
  assert.match(dp[0].message, /^io_in\[3\] is wired, but the submission sets up only gpio_analog, gpio_noesd, io_analog, io_clamp_high, io_clamp_low.*Wire the core to those pins instead/);
  const shorted = placeInHarness(core, pdk, { harness: CARAVEL, connections: { "gpio_analog[0]": "in", "gpio_noesd[0]": "out" }, power: { vccd1: "vdd", vssd1: "0" } }).layout;
  const sp = harnessSubmissionProblems(shorted, pdk);
  assert.deepEqual(sp.map((p) => p.id), ["pins"]);
  assert.match(sp[0].message, /gpio_analog\[0\] and gpio_noesd\[0\] reach the same pad \(7\) but are wired to different nets \(in, out\)/);
  assert.throws(() => harnessSubmission(shorted, pdk), /would be rejected/);

  // The layout's dummy transistors are in the netlist the shuttle's LVS compares, on the frame's ground.
  const dummied = generateLayoutFromCell(circuit, { pdk }, { addDummies: true });
  const DL = placeInHarness(dummied, pdk, { harness: CARAVEL, ...suggestHarnessConnections(dummied, pdk, CARAVEL) }).layout;
  const dn = harnessNetlist(circuit, DL, pdk);
  const nmosDummies = [...dn.matchAll(/^XLWDUMMY\d+ (\S+) (\S+) (\S+) (\S+) sky130_fd_pr__nfet_01v8 /gm)];
  assert.ok(nmosDummies.length > 0, dn);
  for (const m of nmosDummies) assert.deepEqual(m.slice(1), ["vssd1", "vssd1", "vssd1", "vssd1"], m[0]);
  assert.equal(new TextDecoder().decode(buildTapeoutBundle({ layout: DL, pdk, shuttle: "caravel", circuit, project: "Inverter" }).files["xschem/user_analog_project_wrapper.spice"]), dn);
});

test("cli harness --harness caravel-analog: places with the frame's supplies, saves and removes", async () => {
  const pdk = withHarness[0];
  const dir = mkdtempSync(join(tmpdir(), "lw-harness-caravel-"));
  try {
    writeProjectDir(dir, project(pdk));
    const run = async (args: string[]) => { const r = await runCli(args); return { code: r.code, out: r.stdout, err: r.stderr }; };
    const placed = await run(["harness", dir, "--harness", CARAVEL, "--pins", "gpio_analog[1]=out", "--power", "vccd1=vdd,vssd1=0", "--save", "--json"]);
    assert.equal(placed.code, 0, placed.out + placed.err);
    const j = JSON.parse(placed.out);
    assert.equal(j.ok, true);
    assert.deepEqual(j.connections, { "gpio_analog[1]": "out" });
    assert.equal(j.builtin.drc, 0);
    assert.equal(j.builtin.lvs, true);
    const saved = readProjectDir(dir).cells[0].layout!;
    assert.equal(saved.harness?.id, CARAVEL);
    assert.deepEqual(saved.harness?.power, { vccd1: "vdd", vssd1: "0" });
    assert.equal(saved.name, "user_analog_project_wrapper");
    const bad = await run(["harness", dir, "--harness", "caravel"]);
    assert.equal(bad.code, 2);
    assert.match(bad.out + bad.err, /caravel-analog/, "an unknown harness lists the package's");
    const removed = await run(["harness", dir, "--remove"]);
    assert.equal(removed.code, 0, removed.out);
    assert.equal(readProjectDir(dir).cells[0].layout?.harness, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gf180mcu declares no Caravel area: only Tiny Tapeout's tile", () => {
  // Upstream has only the digital user_project_wrapper for GF180MCU (no analog wrapper), with power
  // rings as multi-layer pins, and the package lists no Caravel shuttle.
  assert.deepEqual(harnessesOf(withHarness[1]).map((h) => h.id), ["tt-analog-1x2"]);
});

// Unit tests for Magic's layout commands in Tcl (core/tcl-magic.ts) and `cli script`: Tiny
// Tapeout's analog template (examples/scripts/tt_analog_init.tcl, unchanged) run on the SKY130
// tile's DEF gives the GDS, LEF and .mag that Magic 8.3.709 itself wrote from the same script
// (test/fixtures/tcl), and its frame is the package's harness frame; layer names, units, the
// box, paint and erase, labels and ports, errors with their lines, and the CLI.

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readGds } from "../core/gds.ts";
import { parseLef } from "../core/macro-char.ts";
import { harnessFrameProblems, parseDefPins } from "../core/harness.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import type { LayoutCell } from "../core/layout-types.ts";
import { magicLayerNames, memoryFs, runMagicScript } from "../core/tcl-magic.ts";
import { readProjectDir, runCli, writeProjectDir } from "../tools/cli.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { generateLayoutFromCell } from "../core/layout-generate.ts";
import { withUpdatedBounds } from "../core/layout-instance.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(ROOT, "examples/scripts/tt_analog_init.tcl");
const sky = loadPdk("sky130");
const gf = loadPdk("gf180mcu");
const ihp = loadPdk("ihp-sg13g2");
const def = (pdk: Pdk) => readFileSync(join(ROOT, "test/fixtures/harness", `${pdk.id}-tt_analog_1x2.def`), "utf8");
const fixture = (name: string) => join(ROOT, "test/fixtures/tcl", name);

function ttRun() {
  const fs = memoryFs({ "tt_analog_1x2.def": def(sky) });
  const run = runMagicScript(readFileSync(SCRIPT, "utf8"), { pdk: sky, fs, file: "tt_analog_init.tcl" });
  return { run, fs };
}

/** A GDS as sets of "cell kind layer/datatype geometry" lines. */
function gdsLines(bytes: Uint8Array): string[] {
  const lib = readGds(bytes);
  const out: string[] = [];
  for (const c of lib.cells) {
    for (const b of c.boxes ?? []) out.push(`${c.name} box ${b.layer}/${b.datatype} ${b.x1} ${b.y1} ${b.x2} ${b.y2}`);
    for (const p of c.polygons ?? []) out.push(`${c.name} poly ${p.layer}/${p.datatype} ${JSON.stringify(p.points)}`);
    for (const t of c.texts ?? []) out.push(`${c.name} text ${t.layer}/${t.texttype} ${t.text} ${t.x} ${t.y}`);
    for (const r of c.refs ?? []) out.push(`${c.name} ref ${r.cell}`);
  }
  return out.sort();
}

test("Tiny Tapeout's analog template runs unchanged and writes what Magic writes", () => {
  const { run, fs } = ttRun();
  assert.equal(run.ok, true, run.error?.errorInfo);
  assert.deepEqual(run.output.map((o) => o.text).slice(0, 2), ["Drawing power stripe VDPWR at 1um", "Drawing power stripe VGND at 4um"]);
  assert.deepEqual(run.written.map((w) => w.path), ["tt_um_analog_example.mag", "gds/tt_um_analog_example.gds", "lef/tt_um_analog_example.lef"]);
  assert.equal(run.cell.name, "tt_um_analog_example");
  assert.deepEqual(run.cell.bbox, { x1: 0, y1: 0, x2: 161000, y2: 225760 });
  // GDS: the same boxes (drawing, pin and the boundary) and texts as Magic's own file.
  const ours = fs.files.get("gds/tt_um_analog_example.gds") as Uint8Array;
  const magic = new Uint8Array(readFileSync(fixture("magic-tt_um_analog_example.gds")));
  assert.deepEqual(gdsLines(ours), gdsLines(magic));
  // LEF: the same macro (size, class, every pin's direction, use and rectangles, no obstruction).
  const [m] = parseLef(fs.files.get("lef/tt_um_analog_example.lef") as string);
  const [g] = parseLef(readFileSync(fixture("magic-tt_um_analog_example.lef"), "utf8"));
  assert.equal(m.name, g.name);
  assert.equal(m.cellClass, g.cellClass);
  assert.deepEqual(m.size, g.size);
  assert.deepEqual(m.obs, g.obs);
  assert.deepEqual(m.pins.map((p) => [p.name, p.direction, p.use, p.ports]), g.pins.map((p) => [p.name, p.direction, p.use, p.ports]));
  // .mag: the same paint, port labels, port numbers, uses and classes, and fixed box.
  const mag = (text: string) => text.split("\n").filter((l) => /^(rect|flabel|port|string FIXED_BBOX|tech|<< (metal4|labels|properties) >>)/.test(l)).map((l) => l.replace(/^(flabel \S+ (?:s )?\S+ \S+ \S+ \S+) \d+ FreeSans \d+ \d+/, "$1 FreeSans"));
  const theirs = readFileSync(fixture("magic-tt_um_analog_example.mag"), "utf8").replace(/<< checkpaint >>\n(rect .*\n)+/, "");
  assert.deepEqual(mag(fs.files.get("tt_um_analog_example.mag") as string).sort(), mag(theirs).sort());
});

test("the template's frame is the package's harness frame, and its stripes are what the shuttle takes", () => {
  const { run } = ttRun();
  const h = sky.layout!.harnesses!["tt-analog-1x2"];
  assert.deepEqual(harnessFrameProblems(sky, "tt-analog-1x2", def(sky)), []);
  const frame = run.cell.pins.filter((p) => p.name !== "VDPWR" && p.name !== "VGND");
  assert.equal(frame.length, h.pins.length);
  for (const p of h.pins) {
    const q = frame.find((x) => x.name === p.name);
    assert.ok(q, p.name);
    assert.deepEqual([q.layer, q.x1, q.y1, q.x2, q.y2], [p.layer, ...p.box], p.name);
    assert.ok(run.cell.labels.some((l) => l.text === p.name && l.layer === p.layer), `${p.name} is labelled`);
  }
  const st = h.stripes!;
  for (const net of ["VDPWR", "VGND"]) {
    const s = run.cell.pins.find((p) => p.name === net)!;
    assert.equal(s.layer, st.layer);
    assert.ok(s.x2 - s.x1 >= st.minWidth && s.y1 <= st.reach && run.cell.bbox.y2 - s.y2 <= st.reach, `${net} is a stripe the shuttle takes`);
    assert.ok(run.cell.shapes.some((x) => x.layer === st.layer && x.x1 === s.x1 && x.y1 === s.y1 && x.x2 === s.x2 && x.y2 === s.y2), `${net} is painted`);
  }
  assert.deepEqual(run.ports.tt_um_analog_example.VGND, { index: 52, use: "ground", class: "bidirectional", connections: "nsew" });
  assert.equal(run.ports.tt_um_analog_example.clk.class, "input");
  assert.equal(run.ports.tt_um_analog_example["uo_out[0]"].class, "output");
});

test("def read on GF180MCU puts the frame on its Metal4", () => {
  const fs = memoryFs({ "t.def": def(gf) });
  const run = runMagicScript("def read t.def\nreturn [cellname self]", { pdk: gf, fs });
  assert.equal(run.ok, true, run.error?.message);
  assert.equal(run.result, "tt_um_template");
  assert.ok(run.cell.pins.length > 40);
  assert.ok(run.cell.pins.every((p) => p.layer === "MET4"));
  assert.deepEqual(run.cell.bbox, parseDefPins(def(gf), gf).die);
});

test("Magic's layer names go through each package's own mask names", () => {
  const s = magicLayerNames(sky), g = magicLayerNames(gf), i = magicLayerNames(ihp);
  assert.deepEqual(s.get("met4"), ["MET5"]);
  assert.deepEqual(s.get("metal4"), ["MET5"]);
  assert.deepEqual(s.get("m1"), ["MET2"]);
  assert.deepEqual(s.get("li"), ["MET1"]);
  assert.deepEqual(s.get("locali"), ["MET1"]);
  assert.deepEqual(s.get("mcon"), ["VIA1", "MET1", "MET2"]);
  assert.deepEqual(s.get("via1"), ["VIA2", "MET2", "MET3"]);
  assert.deepEqual(s.get("via3"), ["VIA4", "MET4", "MET5"]);
  assert.deepEqual(g.get("met4"), ["MET4"]);
  assert.deepEqual(g.get("metal4"), ["MET4"]);
  assert.deepEqual(g.get("via1"), ["VIA1", "MET1", "MET2"]);
  assert.deepEqual(i.get("met5"), ["MET5"]);
  assert.deepEqual(i.get("topmetal1"), ["TOPMETAL1"]);
  assert.deepEqual(i.get("poly"), ["POLY"]);
  // A Latchworks layer name in capitals is the layout layer itself.
  const run = runMagicScript("box 0 0 1um 1um\npaint MET4\npaint met4", { pdk: sky });
  assert.deepEqual(run.cell.shapes.map((x) => x.layer), ["MET4", "MET5"]);
  const bad = runMagicScript("box 0 0 1um 1um\npaint met9", { pdk: sky });
  assert.equal(bad.ok, false);
  assert.match(bad.error!.message, /"met9" is not a layer of SKY130\. Use one of: .*met4/);
  // A contact puts down its cuts and both layers it joins.
  const via = runMagicScript("box 0 0 2um 2um\npaint via1", { pdk: sky });
  assert.ok(via.cell.shapes.filter((x) => x.layer === "VIA2").length > 1);
  assert.ok(via.cell.shapes.some((x) => x.layer === "MET2") && via.cell.shapes.some((x) => x.layer === "MET3"));
});

test("units and the box: suffixes, lambda by default, snap, values, width, move, grow", () => {
  const ev = (src: string, pdk = sky) => {
    const run = runMagicScript(src, { pdk });
    assert.equal(run.ok, true, run.error?.message);
    return run.result!;
  };
  assert.equal(ev("box 0 0 2um 0.5u; box"), "0 0 2 0.5");
  assert.equal(ev("box 0 0 100 50; box"), "0 0 1 0.5", "a bare number is a lambda, 10 nm");
  assert.equal(ev("snap internal; box 0 0 200 100; box"), "0 0 1 0.5", "internal units are 5 nm");
  assert.equal(ev("snap internal; box 0 0 1um 1um; box values"), "0 0 200 200");
  assert.equal(ev("units microns; box 0 0 1.5 2; box values"), "0 0 1.5 2");
  assert.equal(ev("box 1um 5um 1um 220.76um; box width 2um; box"), "1 5 3 220.76");
  assert.equal(ev("box 3um 3um 1um 1um; box"), "1 1 3 3", "corners in any order");
  assert.equal(ev("box 0 0 1um 1um; box move e 2um; box move n 500nm; box"), "2 0.5 3 1.5");
  assert.equal(ev("box 0 0 1um 1um; box grow c 1um; box"), "-1 -1 2 2");
  assert.equal(ev("box 0 0 1um 1um; box size 3um 4um; units microns; box size"), "3 4");
  assert.equal(ev("box 0 0 1um 1um; box position 5um 6um; box"), "5 6 6 7");
  assert.equal(ev("tech"), "sky130A");
  assert.equal(ev("tech", ihp), "ihp-sg13g2");
  const bad = runMagicScript("box 0 0 2xm 1um", { pdk: sky });
  assert.match(bad.error!.message, /"2xm" is not a length/);
  const none = runMagicScript("paint met1", { pdk: sky });
  assert.match(none.error!.message, /There is no box yet/);
});

test("paint, erase, select and delete, labels, ports and the built-in DRC", () => {
  const fs = memoryFs();
  const run = runMagicScript(
    [
      "load demo",
      "box 0 0 10um 2um",
      "paint met1",
      "box 4um 0 6um 2um",
      "erase met1",
      "box 0 0 2um 2um",
      "label A FreeSans 0.2u met1",
      "port make",
      "port class input",
      "port use signal",
      "set c [port class]",
      "box 8um 0 10um 2um",
      "label B",
      "port make",
      "port B use power",
      "box 20um 0 21um 1um",
      "paint met2",
      "select area met2",
      "delete",
      "box 30um 0 30.1um 5um",
      "paint met3",
      "set n [drc count]",
      "box 30um 0 30.1um 5um",
      "erase",
      "list $c [port A index] [port B index] [port B use] $n [drc count]",
    ].join("\n"),
    { pdk: sky, fs },
  );
  assert.equal(run.ok, true, run.error?.errorInfo);
  const [cls, ia, ib, use, before, after] = run.result!.split(" ");
  assert.deepEqual([cls, ia, ib, use], ["input", "0", "1", "power"]);
  assert.ok(Number(before) > 0, "a 0.1 µm met2 wire is too narrow");
  assert.equal(after, "0");
  assert.equal(run.cell.name, "demo");
  const met1 = run.cell.shapes.filter((s) => s.layer === "MET2").map((s) => [s.x1, s.x2]).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(met1, [[0, 4000], [6000, 10000]], "erase cut the wire in two");
  assert.ok(!run.cell.shapes.some((s) => s.layer === "MET3"), "select and delete took the met2 shape away");
  assert.deepEqual(run.cell.pins.map((p) => [p.name, p.layer, p.x1, p.x2]), [["A", "MET2", 0, 2000], ["B", "MET2", 8000, 10000]]);
  assert.deepEqual(run.cell.ports, ["A", "B"]);
  // Without a layer, the label goes on the topmost layer drawn under the box.
  assert.equal(run.cell.labels.find((l) => l.text === "B")?.layer, "MET2");
  // lef write: classes and uses; with -hide, an obstruction over the rest of each layer that draws more than pins.
  const lef = runMagicScript("load x\nbox 0 0 10um 2um\npaint met1\nbox 0 0 2um 2um\nlabel P met1\nport make\nport class output\nport use clock\nlef write x -hide", { pdk: sky, fs });
  assert.equal(lef.ok, true, lef.error?.message);
  const [m] = parseLef(fs.files.get("x.lef") as string);
  assert.deepEqual([m.pins[0].name, m.pins[0].direction, m.pins[0].use], ["P", "OUTPUT", "CLOCK"]);
  assert.ok(m.obs.length && m.obs.every((r) => r.layer === "met1" && r.x1 >= 2), "met1 obstructed beside the pin, not over it");
});

test("errors stop the script at their line and keep what was done; save refuses what a .mag cannot hold", () => {
  const fs = memoryFs();
  const run = runMagicScript("box 0 0 1um 1um\npaint met1\nproc p {} {\n  port make\n}\np\npaint met2", { pdk: sky, fs, file: "x.tcl" });
  assert.equal(run.ok, false);
  assert.equal(run.error!.line, 4);
  assert.match(run.error!.message, /no label under the box/);
  assert.match(run.error!.errorInfo, /\(procedure "p" line 2\)/);
  assert.equal(run.cell.shapes.length, 1, "the paint before the error stays; nothing after it ran");
  const noDir = runMagicScript("box 0 0 1um 1um\npaint met1\ngds write out/a.gds", { pdk: sky, fs });
  assert.match(noDir.error!.message, /file mkdir out/);
  const diff = runMagicScript("box 0 0 1um 1um\npaint ndiff\nsave a", { pdk: sky, fs });
  assert.match(diff.error!.message, /holds metal, local interconnect, poly and well paint only.*gds write/);
  const ok = runMagicScript("box 0 0 1um 1um\npaint met1\nsave a.mag", { pdk: gf, fs });
  assert.equal(ok.ok, true);
  assert.match(ok.output.map((o) => o.text).join("\n"), /names no Magic tech.*Change that line/);
  assert.match(fs.files.get("a.mag") as string, /^magic\ntech gf180mcu\ntimestamp 0\n<< metal1 >>\nrect 0 0 100 100\n/);
});

test("self-rename keeps ports and properties; memoryFs registers parent dirs; stderr -nonewline flushes to stderr", () => {
  const fs = memoryFs({ "sub/in.def": "" });
  assert.equal(fs.isDirectory("sub"), true);
  assert.equal(fs.exists("sub"), true);
  const run = runMagicScript(`
    load top
    box 0 0 2um 2um
    paint met1
    label IN met1
    port make
    port use analog
    property FIXED_BBOX {0 0 400 400}
    cellname rename top top
    puts -nonewline stderr "warn-tail"
  `, { pdk: sky, fs });
  assert.equal(run.ok, true, run.error?.message);
  assert.equal(run.ports.top?.IN?.use, "analog");
  assert.deepEqual(run.output.at(-1), { text: "warn-tail", stream: "stderr" });
});

test("cli script: the template in a folder with the DEF, --json, a failing script, and --project --save", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lw-tcl-"));
  const cwd = process.cwd();
  try {
    copyFileSync(join(ROOT, "test/fixtures/harness/sky130-tt_analog_1x2.def"), join(dir, "tt_analog_1x2.def"));
    process.chdir(dir);
    const r = await runCli(["script", SCRIPT, "--pdk", "sky130"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Drawing power stripe VGND at 4um/);
    assert.match(r.stdout, /tt_um_analog_example: 54 shapes, 53 pins, 161 × 225.76 µm/);
    for (const f of ["tt_um_analog_example.mag", "gds/tt_um_analog_example.gds", "lef/tt_um_analog_example.lef"]) assert.ok(existsSync(join(dir, f)), f);
    assert.deepEqual(gdsLines(new Uint8Array(readFileSync(join(dir, "gds/tt_um_analog_example.gds")))), gdsLines(new Uint8Array(readFileSync(fixture("magic-tt_um_analog_example.gds")))));
    writeFileSync(join(dir, "bad.tcl"), "box 0 0 1um 1um\n\nfrobnicate\n");
    const bad = await runCli(["script", "bad.tcl", "--pdk", "sky130"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /bad\.tcl:3: invalid command name "frobnicate"/);
    assert.match(bad.stderr, /Fix line 3 of bad\.tcl, then run it again/);
    const j = JSON.parse((await runCli(["script", "bad.tcl", "--pdk", "sky130", "--json"])).stdout);
    assert.equal(j.ok, false);
    assert.equal(j.error.line, 3);
    const usage = await runCli(["script", "bad.tcl"]);
    assert.equal(usage.code, 2);
    assert.match(usage.stderr, /--pdk/);
    // On a project cell: the script edits its layout and --save keeps it.
    const pdir = join(dir, "proj");
    const p: Project = { format: "latchworks.project/0", name: "t", pdk: { id: sky.id, version: sky.version }, corner: sky.simulator.ngspice.defaultCorner, cells: [inverterCell(sky)] };
    writeProjectDir(pdir, p);
    writeFileSync(join(dir, "pin.tcl"), "box 0 0 4um 1um\npaint met2\nlabel OUT met2\nport make\n");
    const saved = await runCli(["script", "pin.tcl", "--project", pdir, "--save"]);
    assert.equal(saved.code, 0, saved.stderr);
    assert.match(saved.stdout, /saved as the layout of/);
    const layout = readProjectDir(pdir).cells[0].layout!;
    assert.deepEqual(layout.pins.map((x) => [x.name, x.layer]), [["OUT", "MET3"]]);
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a script on a generated layout keeps the editor's outline: two lambda round the drawing, the BOUNDARY on it", () => {
  const cell = inverterCell(gf);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: gf.id, version: gf.version }, corner: gf.simulator.ngspice.defaultCorner, cells: [cell] };
  const layout = generateLayoutFromCell(toCircuit(cell, { pdk: gf, project }).circuit, { pdk: gf }, { name: "inv" });
  const boundary = (l: typeof layout) => l.shapes.find((s) => s.layer === "BOUNDARY")!;
  assert.deepEqual({ ...layout.bbox }, (({ x1, y1, x2, y2 }) => ({ x1, y1, x2, y2 }))(boundary(layout)));
  // A shape inside the drawing leaves the outline as it was; one past its edge moves it out by as much.
  const inside = runMagicScript("box 0 0 4 4\npaint metal1", { pdk: gf, cell: layout });
  assert.equal(inside.ok, true, inside.error?.message);
  assert.deepEqual(inside.cell.bbox, withUpdatedBounds(inside.cell, inside.cell.shapes).bbox);
  const out = runMagicScript(`box ${layout.bbox.x2 / 10} 0 ${layout.bbox.x2 / 10 + 100} 40\npaint metal1`, { pdk: gf, cell: layout });
  assert.equal(out.ok, true, out.error?.message);
  assert.equal(out.cell.bbox.x2, layout.bbox.x2 + 1000 + 2 * layout.lambda);
  assert.deepEqual((({ x1, y1, x2, y2 }) => ({ x1, y1, x2, y2 }))(boundary(out.cell)), out.cell.bbox, "the BOUNDARY follows the outline");
  // The same layout read back from its GDS is the file's: its BOUNDARY stands as written.
  const fs = memoryFs();
  const die = { x1: layout.bbox.x1 - 5000, y1: layout.bbox.y1 - 5000, x2: layout.bbox.x2 + 5000, y2: layout.bbox.y2 + 5000 };
  const framed = { ...layout, bbox: die, shapes: layout.shapes.map((x) => (x.layer === "BOUNDARY" ? { ...x, ...die } : x)) };
  const wrote = runMagicScript("gds write inv.gds", { pdk: gf, cell: framed, fs });
  assert.equal(wrote.ok, true, wrote.error?.message);
  const read = runMagicScript("gds read inv.gds\nbox 0 0 4 4\npaint metal1", { pdk: gf, fs });
  assert.equal(read.ok, true, read.error?.message);
  const kept = boundary(read.cell);
  assert.deepEqual([kept.x1, kept.y1, kept.x2, kept.y2], [die.x1, die.y1, die.x2, die.y2]);
  // Also over a session that started on the cell in a shuttle area: the area's fixed box does not
  // replace the file's BOUNDARY either.
  const area = { x1: layout.bbox.x1, y1: layout.bbox.y1, x2: layout.bbox.x2, y2: layout.bbox.y2 };
  const harnessed = { ...layout, harness: { die: area } } as unknown as LayoutCell;
  const over = runMagicScript("gds read inv.gds\nbox 0 0 4 4\npaint metal1", { pdk: gf, cell: harnessed, fs });
  assert.equal(over.ok, true, over.error?.message);
  const stood = boundary(over.cell);
  assert.deepEqual([stood.x1, stood.y1, stood.x2, stood.y2], [die.x1, die.y1, die.x2, die.y2]);
});

// Named testbenches per cell: editing them, saving and loading (older cells become one
// "default" testbench), and the CACE datasheet that maps each to its template.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { fromFiles, toFiles } from "../app/src/model/files.ts";
import { caceTemplateName, fromCaceYaml, toCaceYaml } from "../app/src/model/specs.ts";
import { activeTestbench, addTestbench, cellPerTestbench, freeTestbenchName, keepActiveTestbenches, listTestbenches, placeMeasurements, readTestbenches, removeTestbench, renameTestbench, savedCell, switchTestbench, viewCell } from "../app/src/model/testbenches.ts";
import { defaultSim, type Cell, type Measurement, type Project } from "../core/model/types.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";

const pdk = loadPdk("sky130");
const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

const meas = (id: string, name: string, extra: Partial<Measurement> = {}): Measurement => ({ id, name, analysis: "tran", kind: "max", signal: "out", ...extra });

function twoBenches(): Cell {
  const base = inverterCell(pdk);
  const cell: Cell = { ...base, sim: { ...defaultSim(), tran: true, stop: 20e-9 }, specs: { matrix: { corners: ["tt"] }, measurements: [meas("m1", "Vmax", { max: 2 })] } };
  const ac = addTestbench(cell, "ac_gain");
  return { ...ac, sim: { ...ac.sim, tran: false, ac: { on: true, input: "V1", scale: "dec", points: 10, start: 1, stop: 1e9 } }, specs: { matrix: { corners: ["tt", "ss", "ff"] }, measurements: [meas("m2", "Gain", { analysis: "ac", kind: "gain", min: 3 })] } };
}

test("a cell from before testbenches has one called default; add, switch, rename and remove keep every setting", () => {
  const old = inverterCell(pdk);
  assert.equal(activeTestbench(old), "default");
  assert.deepEqual(listTestbenches(old).map((t) => t.name), ["default"]);

  const cell = twoBenches();
  assert.equal(activeTestbench(cell), "ac_gain");
  assert.deepEqual(listTestbenches(cell).map((t) => t.name), ["default", "ac_gain"], "a fixed order: a new testbench goes at the end");
  assert.equal(cell.sim.ac?.on, true);
  const back = switchTestbench(cell, "default");
  assert.equal(back.sim.tran, true);
  assert.equal(back.sim.ac, undefined, "each testbench keeps its own analyses");
  assert.deepEqual(back.specs?.measurements.map((m) => m.name), ["Vmax"]);
  assert.deepEqual(switchTestbench(back, "ac_gain").specs?.measurements.map((m) => m.name), ["Gain"], "and its own specs");
  assert.deepEqual(listTestbenches(back).map((t) => t.name), ["default", "ac_gain"], "switching does not change the order");
  assert.equal(addTestbench(back, "copy", { copySpecs: true }).specs?.measurements[0].name, "Vmax");
  assert.deepEqual(addTestbench(back, "fresh").specs?.measurements, [], "a new testbench starts without measurements");
  assert.deepEqual(addTestbench(back, "fresh").specs?.matrix, back.specs?.matrix, "but with the same conditions");

  assert.throws(() => addTestbench(cell, "Default"), /already has a testbench called Default/);
  assert.throws(() => addTestbench(cell, "1bad name"), /start with a letter/);
  assert.throws(() => switchTestbench(cell, "nope"), /no testbench called nope.*default, ac_gain/);
  assert.equal(freeTestbenchName(cell), "tb");
  assert.equal(freeTestbenchName(addTestbench(cell, "tb")), "tb2");

  const renamed = renameTestbench(renameTestbench(cell, "ac_gain", "ac"), "default", "tran");
  assert.deepEqual(listTestbenches(renamed).map((t) => t.name), ["tran", "ac"]);
  const one = removeTestbench(renamed, "ac");
  assert.equal(activeTestbench(one), "tran", "removing the active one makes a neighbour active");
  assert.equal(one.sim.tran, true);
  assert.deepEqual(savedCell(one).testbenches?.map((t) => t.name), ["tran"], "one renamed testbench keeps its name");
  assert.throws(() => removeTestbench(one, "tran"), /at least one testbench/);
  const plainAgain = removeTestbench(cell, "ac_gain");
  assert.equal(plainAgain.testbench, undefined, "back to one called default: a plain cell again");
  assert.equal(plainAgain.testbenches, undefined);
  assert.equal(plainAgain.sim.tran, true);
  assert.deepEqual(cellPerTestbench(cell).map((t) => [t.name, activeTestbench(t.cell)]), [["default", "default"], ["ac_gain", "ac_gain"]]);
});

const cellText = (files: Record<string, string>) => Object.entries(files).find(([k]) => k.startsWith("cells/"))!;

test("saving and loading: one testbench saves as before; several are all listed in a fixed order; the active one is not saved", () => {
  const cell = twoBenches();
  const project: Project = { format: "latchworks.project/0", name: "p", pdk: { id: pdk.id, version: pdk.version }, corner: "tt", cells: [cell] };
  const files = toFiles(project);
  const [file, text] = cellText(files);
  const saved = JSON.parse(text);
  assert.equal(saved.testbench, undefined, "which testbench is shown is the user's own, not the file's");
  assert.equal(saved.sim, undefined, "no top-level sim beside the list");
  assert.equal(saved.specs, undefined);
  assert.deepEqual(saved.testbenches.map((t: { name: string }) => t.name), ["default", "ac_gain"]);
  assert.equal(saved.testbenches[1].sim.ac.on, true, "the active one's current settings are saved in its place");
  assert.deepEqual(toFiles({ ...project, cells: [switchTestbench(cell, "default")] }), files, "switching testbench changes nothing in the files");
  const loaded = fromFiles(files).cells[0];
  assert.equal(activeTestbench(loaded), "default", "a loaded cell shows its first testbench");
  assert.deepEqual(listTestbenches(loaded), listTestbenches(cell));
  assert.deepEqual(toFiles({ ...project, cells: [loaded] }), files, "and saves back unchanged");

  // A file written before testbenches: one testbench, nothing else changes, and it saves as it was, byte for byte.
  const { testbench: _a, testbenches: _b, ...plain } = inverterCell(pdk);
  const oldFiles = toFiles({ ...project, cells: [plain] });
  const [oldFile, oldText] = cellText(oldFiles);
  assert.ok(!oldText.includes("testbench"));
  const migrated = fromFiles(oldFiles).cells[0];
  assert.deepEqual(listTestbenches(migrated).map((t) => t.name), ["default"]);
  assert.equal(toFiles({ ...project, cells: [migrated] })[oldFile], oldText);
  // Adding a testbench and removing it again: the file is as it was.
  assert.equal(toFiles({ ...project, cells: [removeTestbench(addTestbench(migrated, "tmp"), "tmp")] })[oldFile], oldText);

  // The interim format (active one in sim/specs named by "testbench", the others in "testbenches") still opens, that one first.
  const interim = { ...saved, testbench: "ac_gain", sim: saved.testbenches[1].sim, specs: saved.testbenches[1].specs, testbenches: [saved.testbenches[0]] };
  const fromInterim = fromFiles({ ...files, [file]: JSON.stringify(interim) }).cells[0];
  assert.deepEqual(listTestbenches(fromInterim).map((t) => t.name), ["ac_gain", "default"]);
  assert.equal(fromInterim.sim.ac?.on, true);
  assert.deepEqual(switchTestbench(fromInterim, "default").specs?.measurements.map((m) => m.name), ["Vmax"]);
  assert.equal(JSON.parse(cellText(toFiles({ ...project, cells: [fromInterim] }))[1]).testbench, undefined, "and saves in the current format");
  // Interim with one renamed testbench.
  const renamedOne = fromFiles({ ...oldFiles, [oldFile]: JSON.stringify({ ...JSON.parse(oldText), testbench: "dc" }) }).cells[0];
  assert.deepEqual(listTestbenches(renamedOne).map((t) => t.name), ["dc"]);

  // A hand-edited list with a repeated name stops the load with what to do.
  assert.throws(() => fromFiles({ ...files, [file]: JSON.stringify({ ...saved, testbenches: [...saved.testbenches, { name: "Default", sim: {} }] }) }), /without a name of its own.*unique name/);
  assert.deepEqual(readTestbenches({}, defaultSim), { sim: defaultSim(), warnings: [] });
});

test("the saved form and the view: each side chooses its testbench; a reload keeps the one shown", () => {
  const cell = twoBenches();
  const saved = savedCell(cell);
  assert.equal(savedCell(cell), saved, "the same object for the same cell");
  assert.equal(viewCell(saved).testbench, "default");
  assert.equal(viewCell(saved, "ac_gain").sim.ac?.on, true);
  assert.equal(viewCell(saved, "gone").testbench, "default", "a testbench someone removed: the first one");
  const plain = inverterCell(pdk);
  assert.equal(savedCell(plain), plain);
  assert.equal(viewCell(plain), plain);
  const project: Project = { format: "latchworks.project/0", name: "p", pdk: { id: pdk.id, version: pdk.version }, corner: "tt", cells: [viewCell(saved)] };
  const kept = keepActiveTestbenches(project, { ...project, cells: [cell] });
  assert.equal(activeTestbench(kept.cells[0]), "ac_gain");
  assert.equal(keepActiveTestbenches(project, project), project);
});

test("CACE: every testbench's parameters, each naming its template and its own conditions, and back", () => {
  const cell = twoBenches();
  const yaml = toCaceYaml(cell, pdk);
  assert.match(yaml, /^  ac_gain_gain:\n    display: Gain/m);
  assert.match(yaml, /^  default_vmax:\n/m);
  assert.equal(caceTemplateName(cell, "ac_gain"), "inverter_ac_gain.sch");
  assert.match(yaml, /template: inverter_ac_gain\.sch/);
  assert.match(yaml, /template: inverter_default\.sch/);
  // The default conditions are the active testbench's (three corners); the other one says its own.
  assert.match(yaml, /^  corner:\n    display: Process corner\n    typical: tt\n    enumerate: \[tt, ss, ff\]/m);
  const vmax = yaml.slice(yaml.indexOf("  default_vmax:"));
  assert.match(vmax, /conditions:[\s\S]*corner:\n        enumerate: \[tt\]/);
  assert.equal(caceTemplateName(inverterCell(pdk), "default"), "inverter.sch", "one testbench: the cell's own schematic");

  const back = fromCaceYaml(yaml);
  assert.deepEqual(back.measurements.map((m) => m.name), ["Vmax", "Gain"]);
  assert.deepEqual(Object.values(back.testbenches!), ["default", "ac_gain"]);
  // Imported into a cell that has only "default": ac_gain is made, the active one stays.
  const { cell: placed, created } = placeMeasurements(inverterCell(pdk), back.measurements, back.testbenches);
  assert.deepEqual(created, ["ac_gain"]);
  assert.equal(activeTestbench(placed), "default");
  assert.deepEqual(placed.specs?.measurements.map((m) => m.name), ["Vmax"]);
  assert.deepEqual(switchTestbench(placed, "ac_gain").specs?.measurements.map((m) => m.name), ["Gain"]);
  // A plain CACE file names its testbench by template file only.
  const plain = fromCaceYaml("name: x\nparameters:\n  gain:\n    display: Gain\n    tool:\n      ngspice:\n        template: ac_tb.sch\n    spec:\n      minimum: { value: 10 }\n");
  assert.deepEqual(Object.values(plain.testbenches!), ["ac_tb"]);
});

test("the CLI exports one CACE template per testbench and verifies only the one asked for", async () => {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-tb-"));
  temps.push(dir);
  const project: Project = { format: "latchworks.project/0", name: "p", pdk: { id: pdk.id, version: pdk.version }, corner: "tt", cells: [twoBenches()] };
  writeProjectDir(dir, project);
  const out = join(dir, "cace");
  const r = await runCli(["export", dir, "--format", "cace", "--out", out]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(existsSync(join(out, "cace.yaml")));
  for (const tb of ["ac_gain", "default"]) assert.ok(existsSync(join(out, `inverter_${tb}.sch`)), `template for ${tb}`);
  assert.match(readFileSync(join(out, "inverter_ac_gain.sch"), "utf8"), /\.ac dec 10 1 1000000000/, "the template carries that testbench's analyses");
  assert.doesNotMatch(readFileSync(join(out, "inverter_default.sch"), "utf8"), /\.ac dec/i);
  const bad = await runCli(["verify", dir, "--testbench", "nope"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /No testbench called "nope"\. Testbenches: default, ac_gain/);
});

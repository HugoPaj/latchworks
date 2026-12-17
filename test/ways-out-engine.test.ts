// Ways out, proven by the tools people leave for (docs/leaving-latchworks.md):
//   - KLayout opens a GDS export with the package's layer properties (`export --format lyp`):
//     every layer the layout uses is named by the .lyp, and the view renders. This needs a KLayout
//     with its layout view (`klayout -b`, LATCHWORKS_KLAYOUT or PATH); the bundled strmrun is
//     batch-only without one.
//   - Magic opens the .mag the Tcl `save` writes (core/tcl-magic.ts), with the package's own Magic
//     tech, clean under Magic's DRC: Tiny Tapeout's analog template on SKY130, which Magic writes
//     out as LEF with the same outline and pins (names, directions, uses, rectangles) as our own
//     `lef write`, and a metal-only cell on IHP SG13G2, which Magic saves back line for line (every
//     rectangle, label, port index, class and use, and FIXED_BBOX read).
// The xschem round trip (test/round-trip-matrix.test.ts, test/dogfood-sky130-xschem-ota-engine.test.ts)
// and Tiny Tapeout's own precheck (test/tt-precheck-engine.test.ts) are the other ways out.
// Skipped without the programs or the installed decks; LATCHWORKS_SIGNOFF_REQUIRED=1 fails instead.

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { klayoutLayerProperties, lypEntries } from "../core/klayout-lyp.ts";
import { exportGds, generateLayoutFromCell } from "../core/layout.ts";
import { parseLef } from "../core/macro-char.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { templateProject } from "../core/model/templates.ts";
import { toolLaunch, which } from "../core/physical-tools.ts";
import { launchCommand } from "../core/signoff-tools.ts";
import { loadPdk, techDir, type LoadedPdk } from "../core/pdk-node.ts";
import { memoryFs, runMagicScript } from "../core/tcl-magic.ts";

const required = !!process.env.LATCHWORKS_SIGNOFF_REQUIRED;
const dir = mkdtempSync(join(tmpdir(), "latchworks-ways-out-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const ROOT = fileURLToPath(new URL("..", import.meta.url));

// A KLayout with its layout view: LATCHWORKS_KLAYOUT, else `klayout` on PATH (not the bundled strmrun).
const klayoutProgram = (() => {
  const env = process.env.LATCHWORKS_KLAYOUT;
  if (env && existsSync(env) && !/strmrun/.test(env)) return env;
  return which("klayout");
})();
const magic = toolLaunch("magic");

const VIEW = `
v = RBA::LayoutView.new
v.load_layout($gds, true)
raise "the layer properties did not load" unless v.load_layer_props($lyp)
ly = v.cellview(0).layout
named = {}
it = v.begin_layers
while !it.at_end?
  n = it.current
  named["#{n.source_layer}/#{n.source_datatype}"] = n.name if n.valid? && n.name && !n.name.empty?
  it.next
end
ly.layer_indexes.each { |li| i = ly.get_info(li); puts "LAYER #{i.layer}/#{i.datatype} #{named["#{i.layer}/#{i.datatype}"] || '-'}" unless ly.top_cell.bbox_per_layer(li).empty? }
v.max_hier
v.zoom_fit
v.save_image($png, 640, 400)
puts "IMAGE #{File.size($png)}"
`;

for (const id of ["sky130", "gf180mcu", "ihp-sg13g2"]) {
  test(`[${id}] KLayout opens the GDS export with the package's layer properties: every layer named, the view drawn`, { skip: !klayoutProgram && !required ? "klayout -b not installed" : false, timeout: 600_000 }, () => {
    assert.ok(klayoutProgram, "LATCHWORKS_SIGNOFF_REQUIRED=1 but no klayout with its layout view (LATCHWORKS_KLAYOUT or PATH)");
    const pdk = loadPdk(id);
    const p = templateProject("miller_opamp", pdk);
    const layout = generateLayoutFromCell(toCircuit(p.cells[0], { pdk, project: p }).circuit, { pdk }, { name: "miller", route: true });
    const gds = join(dir, `${id}.gds`), lyp = join(dir, `${id}.lyp`), png = join(dir, `${id}.png`), rb = join(dir, "view.rb");
    writeFileSync(gds, exportGds(layout, { pdk }));
    writeFileSync(lyp, klayoutLayerProperties(pdk));
    writeFileSync(rb, VIEW);
    const r = spawnSync(klayoutProgram!, ["-b", "-rd", `gds=${gds}`, "-rd", `lyp=${lyp}`, "-rd", `png=${png}`, "-r", rb], { encoding: "utf8", cwd: dir, timeout: 300_000 });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    assert.equal(r.status, 0, out);
    const layers = [...out.matchAll(/^LAYER (\S+) (.*)$/gm)].map((m) => [m[1], m[2]]);
    assert.ok(layers.length >= 8, out);
    const byPair = new Map(lypEntries(pdk).map((e) => [`${e.layer}/${e.datatype}`, e.name]));
    for (const [pair, name] of layers) assert.equal(name, byPair.get(pair), `${pair} is named as the .lyp names it`);
    assert.ok(Number(/^IMAGE (\d+)/m.exec(out)?.[1]) > 2000, "KLayout drew the view");
  });
}

/** Magic with the package's tech in batch, on a script in `cwd`; its output. */
function runMagic(pdk: LoadedPdk, cwd: string, script: string): string {
  const m = (pdk.layout?.signoff as { magic?: { file: string; env?: Record<string, string> } } | undefined)?.magic;
  assert.ok(m, `${pdk.id} has no Magic tech`);
  const tech = techDir(pdk);
  writeFileSync(join(cwd, "run.tcl"), script);
  const env = Object.fromEntries(Object.entries(m.env ?? {}).map(([k, v]) => [k, v.replace("{tech}", tech)]));
  const cmd = launchCommand(magic!, ["-dnull", "-noconsole", "-rcfile", join(tech, m.file), "run.tcl"], env);
  const r = spawnSync(cmd.program, cmd.args, { env: cmd.env, cwd, encoding: "utf8", timeout: 120_000, input: "" });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  assert.equal(r.error, undefined, `Magic did not finish in 2 minutes:\n${out}`);
  return out;
}

const LOAD = (cell: string) => `load ${cell}
select top cell
puts "CELL [cellname list self]"
set n 0
set p [port first]
while {$p >= 0} { incr n; set p [port $p next] }
puts "PORTS $n"
drc check
drc catchup
puts "DRC [drc list count total]"
lef write magic_${cell} -hide
quit -noprompt
`;

/** Pins of a LEF macro as comparable rows (name, direction, use, rectangles in µm). */
const pinRows = (lef: string, cell: string) => {
  const m = parseLef(lef).find((x) => x.name === cell)!;
  return { size: m.size, pins: m.pins.map((p) => ({ name: p.name, direction: p.direction, use: p.use, rects: p.ports.map((r) => [r.layer, r.x1, r.y1, r.x2, r.y2].join(" ")).sort() })).sort((a, b) => (a.name < b.name ? -1 : 1)) };
};

const magicSkip = (pdk: string) => {
  if (!magic) return required ? false : "magic not installed";
  const p = loadPdk(pdk);
  const m = (p.layout?.signoff as { magic?: { file: string } } | undefined)?.magic;
  if (!m || !existsSync(join(techDir(p), m.file))) return required ? false : `${pdk}'s Magic tech is not installed (npm run setup)`;
  return false;
};

test("[sky130] Magic opens the .mag Tiny Tapeout's analog template writes here: its ports, clean DRC, the same LEF", { skip: magicSkip("sky130"), timeout: 300_000 }, () => {
  const sky = loadPdk("sky130");
  const fs = memoryFs({ "tt_analog_1x2.def": readFileSync(join(ROOT, "test/fixtures/harness/sky130-tt_analog_1x2.def"), "utf8") });
  const run = runMagicScript(readFileSync(join(ROOT, "examples/scripts/tt_analog_init.tcl"), "utf8"), { pdk: sky, fs, file: "tt_analog_init.tcl" });
  assert.ok(run.ok, run.error?.message);
  const cell = "tt_um_analog_example";
  const work = mkdtempSync(join(dir, "mag-"));
  writeFileSync(join(work, `${cell}.mag`), fs.files.get(`${cell}.mag`) as string);
  const out = runMagic(sky, work, LOAD(cell));
  assert.match(out, new RegExp(`^CELL ${cell}$`, "m"), out);
  const ours = pinRows(fs.files.get(`lef/${cell}.lef`) as string, cell);
  assert.match(out, new RegExp(`^PORTS ${ours.pins.length}$`, "m"), out);
  assert.match(out, /^DRC 0$/m, out);
  assert.deepEqual(pinRows(readFileSync(join(work, `magic_${cell}.lef`), "utf8"), cell), ours);
});

test("[ihp-sg13g2] Magic opens a metal-only cell saved by the Tcl console with IHP's tech and saves it back as written", { skip: magicSkip("ihp-sg13g2"), timeout: 300_000 }, () => {
  const ihp = loadPdk("ihp-sg13g2");
  const cell = "bus_strap";
  const script = `load ${cell}
snap internal
units microns
box 0 0 20 1
paint metal2
box 0 0 1 1
label a c metal2
port make
port class input
box 0 4 20 5
paint metal3
box 19 4 20 5
label y c metal3
port make
port class output
box 0 8 20 10
paint metal1
box 0 8 2 10
label vss c metal1
port make
port use ground
property FIXED_BBOX "0 0 4000 2000"
save ${cell}
`;
  const fs = memoryFs();
  const run = runMagicScript(script, { pdk: ihp, fs, file: "strap.tcl" });
  assert.ok(run.ok, run.error?.message);
  const work = mkdtempSync(join(dir, "mag-ihp-"));
  const mag = fs.files.get(`${cell}.mag`) as string;
  assert.match(mag, /^tech ihp-sg13g2$/m);
  writeFileSync(join(work, `${cell}.mag`), mag);
  // Magic reads every rectangle, label, port (index, use, class) and property, and writes them back the same.
  const out = runMagic(ihp, work, `load ${cell}\nselect top cell\nputs "CELL [cellname list self]"\ndrc check\ndrc catchup\nputs "DRC [drc list count total]"\nsave magic_${cell}\nquit -noprompt\n`);
  assert.match(out, new RegExp(`^CELL ${cell}$`, "m"), out);
  assert.match(out, /^DRC 0$/m, out);
  assert.doesNotMatch(out, /Skipping bad/, "every line of the file is read");
  const norm = (s: string) => s.split("\n").filter((l) => !/^timestamp /.test(l)).map((l) => l.replace(/^flabel (\S+) (?:s )?(-?\d+ -?\d+ -?\d+ -?\d+) 0 FreeSans \d+ 0 0 0 /, "rlabel $1 $2 0 ")).join("\n");
  assert.equal(norm(readFileSync(join(work, `magic_${cell}.mag`), "utf8")), norm(mag));
});

// OASIS export read by KLayout: each file is loaded next to the GDSII export of the same layout
// and compared with KLayout's LayoutDiff (cells, shapes per layer, texts and placements), so the
// files are proven against an independent reader, not only against core/oasis.ts. Covers a
// generated layout with a turned and mirrored sub-cell on every PDK and a library with every
// element kind (polygons, paths, texts, rotated, mirrored and scaled placements).
// Skipped when `klayout` is not installed; LATCHWORKS_SIGNOFF_REQUIRED=1 fails instead.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { writeGds } from "../core/gds.ts";
import { exportGds, exportOasis, generateLayoutFromCell } from "../core/layout.ts";
import { flipRef, rotateRef } from "../core/layout-hierarchy.ts";
import { writeOasis } from "../core/oasis.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { toolLaunch } from "../core/physical-tools.ts";
import { launchCommand } from "../core/signoff-tools.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";
import { sampleLibrary } from "./fixtures/oasis-sample.ts";

// The bundled batch KLayout (strmrun) or the user's own; launchCommand translates the arguments.
const klayout = toolLaunch("klayout");
const skip = !klayout && !process.env.LATCHWORKS_SIGNOFF_REQUIRED ? "klayout not installed" : false;
const dir = mkdtempSync(join(tmpdir(), "latchworks-oasis-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const SCRIPT = `
a = RBA::Layout.new; a.read($gds)
b = RBA::Layout.new; b.read($oas)
same = RBA::LayoutDiff.new.compare(a, b, RBA::LayoutDiff::Verbose)
b.each_cell { |c| n = 0; b.layer_indexes.each { |li| n += c.shapes(li).size }; puts "CELL #{c.name} #{n} #{c.child_instances}" }
puts "DBU #{b.dbu}"
puts(same ? "RESULT SAME" : "RESULT DIFFERENT")
`;

/** KLayout's verdict on an OASIS file against the GDSII of the same library. */
function compare(name: string, gds: Uint8Array, oas: Uint8Array) {
  const g = join(dir, `${name}.gds`), o = join(dir, `${name}.oas`), rb = join(dir, "compare.rb");
  writeFileSync(g, gds);
  writeFileSync(o, oas);
  writeFileSync(rb, SCRIPT);
  const cmd = launchCommand(klayout!, ["-b", "-rd", `gds=${g}`, "-rd", `oas=${o}`, "-r", rb]);
  const r = spawnSync(cmd.program, cmd.args, { env: cmd.env, encoding: "utf8", cwd: dir, timeout: 300_000 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  assert.equal(r.status, 0, `klayout failed:\n${out}`);
  const cells = Object.fromEntries([...out.matchAll(/^CELL (\S+) (\d+) (\d+)$/gm)].map((m) => [m[1], { shapes: +m[2], insts: +m[3] }]));
  return { same: /RESULT SAME/.test(out), out, cells, dbu: Number(/^DBU (\S+)/m.exec(out)?.[1]) };
}

for (const id of listPdkIds()) {
  test(`[${id}] KLayout reads the OASIS export of a layout with a turned, mirrored sub-cell as the same layout as the GDSII`, { skip, timeout: 600_000 }, () => {
    const pdk = loadPdk(id);
    const nand = nand2Cell(pdk);
    const bench = nand2BenchCell(nand);
    const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [nand, bench] };
    const circuit = toCircuit(bench, { pdk, project }).circuit;
    const layout = flipRef(rotateRef(generateLayoutFromCell(circuit, { pdk }, { ports: ["y"], name: "bench" }), "X1"), "X1", "y");
    const r = compare(id, exportGds(layout, { pdk }), exportOasis(layout, { pdk }));
    assert.ok(r.same, `LayoutDiff found differences:\n${r.out}`);
    assert.equal(r.dbu, 0.001);
    assert.equal(r.cells.bench.insts, 1, "the placement is kept");
    assert.ok(r.cells.cell_nand2.shapes > 50, "the sub-cell's shapes are in their own cell");
  });
}

test("KLayout reads polygons, paths, texts and rotated, mirrored and scaled placements as written", { skip, timeout: 600_000 }, () => {
  const lib = sampleLibrary();
  const r = compare("sample", writeGds(lib), writeOasis(lib));
  assert.ok(r.same, `LayoutDiff found differences:\n${r.out}`);
  assert.deepEqual(r.cells, { leaf: { shapes: 8, insts: 0 }, top: { shapes: 1, insts: 5 } });
});

test("the comparison catches a moved shape, a changed label and a turned placement", { skip, timeout: 600_000 }, () => {
  const lib = sampleLibrary();
  const gds = writeGds(lib);
  const [leaf, top] = lib.cells;
  const variants = {
    moved: { ...lib, cells: [{ ...leaf, boxes: [{ ...leaf.boxes![0], x1: leaf.boxes![0].x1 + 5 }, leaf.boxes![1]] }, top] },
    label: { ...lib, cells: [{ ...leaf, texts: [{ ...leaf.texts![0], text: "vss!" }, leaf.texts![1]] }, top] },
    turned: { ...lib, cells: [leaf, { ...top, refs: [{ ...top.refs![0], angle: 180 }, ...top.refs!.slice(1)] }] },
  };
  for (const [name, v] of Object.entries(variants)) assert.equal(compare(`bad-${name}`, gds, writeOasis(v)).same, false, `${name} is reported as different`);
});

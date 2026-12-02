// Unit tests for visual layout diffs (core/layout-diff.ts) on every PDK package: identical
// layouts, the semantic diff (devices moved, turned, mirrored, resized, added, removed, their
// overrides and wiring; placed sub-cells; pins, labels, constraints; rerouted nets), the exact
// per-layer XOR with and without dummy fill, hunk clustering, the scorecard (DRC fixed and
// introduced, LVS regression, parasitic ΔC/ΔR, area), the diff SVG and the `diff-layout` CLI.
// No simulator needed.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  clusterDiffHunks,
  diffLayouts,
  flipLayoutInstance,
  generateLayoutFromCell,
  layoutXor,
  moveLayoutInstance,
  renderLayoutDiffSvg,
  rotateLayoutInstance,
  withUpdatedBounds,
  type HunkItem,
  type LayerName,
  type LayoutCell,
  type LayoutConstraint,
  type LayoutRect,
} from "../core/layout.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { ota } from "./layout-fixtures.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));

function base(pdk: Pdk) {
  const circuit = ota(pdk);
  return { circuit, layout: generateLayoutFromCell(circuit, { pdk }) };
}

/** An empty cell with the rules of `like`: for exact geometric tests. */
function blank(like: LayoutCell, shapes: LayoutRect[] = []): LayoutCell {
  return { ...like, name: "t", shapes, labels: [], pins: [], devices: [], terminals: [], ports: [], refs: undefined, library: undefined, layoutConstraints: undefined, bbox: { x1: 0, y1: 0, x2: 10000, y2: 10000 } };
}
const rect = (id: string, layer: LayerName, x1: number, y1: number, x2: number, y2: number, extra: Partial<LayoutRect> = {}): LayoutRect => ({ id, layer, x1, y1, x2, y2, ...extra });

test("no new layout-diff module names a PDK", () => {
  for (const f of ["core/layout-diff.ts", "app/src/ui/LayoutCompare.tsx"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /sky130|gf180|ihp|sg13|skywater|globalfoundries/i, `${f} names a PDK`);
  }
});

for (const pdk of PDKS) {
  test(`${pdk.id}: identical layouts diff to nothing`, () => {
    const { circuit, layout } = base(pdk);
    const d = diffLayouts(layout, structuredClone(layout), { circuit, env: { pdk } });
    assert.equal(d.identical, true);
    assert.equal(d.hunks.length, 0);
    assert.equal(d.xorAreaUm2, 0);
    assert.equal(d.devices.length + d.refs.length + d.pins.length + d.labels.length + d.nets.length, 0);
    assert.equal(d.scorecard.drc!.introduced.length, 0);
    assert.equal(d.scorecard.lvs!.regression, false);
    assert.equal(d.scorecard.pex!.totalCapDelta_F, 0);
    assert.equal(d.summary, "Layouts identical");
  });

  test(`${pdk.id}: devices moved, turned, mirrored, resized, added, removed, overridden and rewired`, () => {
    const { layout } = base(pdk);
    const moved = diffLayouts(layout, moveLayoutInstance(layout, "M5", 3000, 0), { drc: false });
    const m5 = moved.devices.find((x) => x.id === "M5")!;
    assert.equal(m5.status, "changed");
    assert.ok(m5.tags.includes("moved"));
    assert.equal(m5.dxNm, 3000);
    assert.equal(m5.dyNm, 0);
    assert.ok(moved.devices.every((x) => x.id === "M5"), "only M5 changed");

    for (const after of [rotateLayoutInstance(layout, "M5"), flipLayoutInstance(layout, "M5", "x")]) {
      const d = diffLayouts(layout, after, { drc: false }).devices.find((x) => x.id === "M5")!;
      assert.ok(d.tags.includes("transformed"), `M5 turned or mirrored: ${d.tags}`);
      assert.ok(!d.tags.includes("resized"));
    }

    const edited: LayoutCell = {
      ...layout,
      devices: layout.devices
        .filter((x) => x.id !== "M4")
        .map((x) => (x.id === "M3" ? { ...x, w: x.w * 2, fingers: x.fingers + 1 } : x.id === "M1" ? { ...x, dummies: !x.dummies } : x.id === "M2" ? { ...x, nets: { ...x.nets, [Object.keys(x.nets)[0]]: "nx" } } : x))
        .concat([{ ...layout.devices.find((x) => x.id === "M5")!, id: "M9" }]),
      shapes: layout.shapes.filter((s) => s.device !== "M4"),
    };
    const d = diffLayouts(layout, edited, { drc: false });
    const by = new Map(d.devices.map((x) => [x.id, x]));
    assert.equal(by.get("M4")?.status, "removed");
    assert.equal(by.get("M9")?.status, "added");
    assert.ok(by.get("M3")!.tags.includes("resized"));
    assert.deepEqual(by.get("M3")!.fields.map((f) => f.field).sort(), ["fingers", "w"]);
    assert.ok(by.get("M1")!.tags.includes("override-changed"));
    assert.ok(by.get("M2")!.tags.includes("rewired"));
    assert.equal(by.get("M2")!.nets[0].to, "nx");
    assert.ok(d.layers.some((l) => l.removed.length), "the removed device's geometry is in the XOR");
  });

  test(`${pdk.id}: placed sub-cells, pins, labels, constraints and rerouted nets`, () => {
    const { layout } = base(pdk);
    const child = { ...layout, name: "ota_core" };
    const parent = (refs: LayoutCell["refs"], lib = child): LayoutCell => ({ ...blank(layout), name: "top", refs, library: { ota_core: lib } });
    const before = parent([{ id: "X1", cell: "ota_core", x: 0, y: 0, rot: 0 }, { id: "X2", cell: "ota_core", x: 200000, y: 0, rot: 0 }, { id: "X3", cell: "ota_core", x: 400000, y: 0, rot: 0 }]);
    const after = parent([{ id: "X1", cell: "ota_core", x: 5000, y: 0, rot: 0 }, { id: "X2", cell: "ota_core", x: 200000, y: 0, rot: 180, mirror: true }, { id: "X4", cell: "ota_core", x: 600000, y: 0, rot: 0, nets: { out: "o2" } }]);
    const r = diffLayouts(before, after, { drc: false });
    const refs = new Map(r.refs.map((x) => [x.id, x]));
    assert.deepEqual(refs.get("X1")!.tags, ["moved"]);
    assert.equal(refs.get("X1")!.dxNm, 5000);
    assert.deepEqual(refs.get("X2")!.tags, ["transformed"]);
    assert.equal(refs.get("X3")!.status, "removed");
    assert.equal(refs.get("X4")!.status, "added");
    assert.ok(r.devices.some((x) => x.id === "X1/M1" && x.tags.includes("moved")), "the flattened devices moved with their placement");
    const nets = parent([{ id: "X1", cell: "ota_core", x: 0, y: 0, rot: 0, nets: { out: "o2" } }]);
    assert.ok(diffLayouts(parent([{ id: "X1", cell: "ota_core", x: 0, y: 0, rot: 0 }]), nets, { drc: false }).refs[0].tags.includes("nets-changed"));
    const changedChild = parent([{ id: "X1", cell: "ota_core", x: 0, y: 0, rot: 0 }], { ...child, shapes: [...child.shapes, rect("extra", "MET3", 0, 0, 2000, 2000, { net: "out", role: "user" })] });
    assert.ok(diffLayouts(parent([{ id: "X1", cell: "ota_core", x: 0, y: 0, rot: 0 }]), changedChild, { drc: false }).refs[0].tags.includes("child-changed"));

    // Pins: one moved, one renamed in place, one added; labels: one moved, one renamed.
    const p0 = layout.pins[0], p1 = layout.pins[1];
    const pinsAfter: LayoutCell = {
      ...layout,
      pins: [{ ...p0, x1: p0.x1 + 1000, x2: p0.x2 + 1000 }, { ...p1, name: `${p1.name}_r` }, ...layout.pins.slice(2), { ...p0, name: "newpin", net: "newpin", y1: p0.y1 - 9000, y2: p0.y2 - 9000 }],
      labels: [{ ...layout.labels[0], x: layout.labels[0].x + 500 }, { ...layout.labels[1], text: "renamed" }, ...layout.labels.slice(2)],
    };
    const p = diffLayouts(layout, pinsAfter, { drc: false });
    const pins = new Map(p.pins.map((x) => [x.name, x]));
    assert.equal(pins.get(p0.name)!.status, "moved");
    assert.equal(pins.get(`${p1.name}_r`)!.status, "renamed");
    assert.equal(pins.get(`${p1.name}_r`)!.from, p1.name);
    assert.equal(pins.get("newpin")!.status, "added");
    assert.ok(p.labels.some((l) => l.status === "moved" && l.text === layout.labels[0].text));
    assert.ok(p.labels.some((l) => l.status === "renamed" && l.text === "renamed" && l.from === layout.labels[1].text));
    assert.ok(p.hunks.some((h) => h.changedCount > 0), "pin and label edits make hunks");
    assert.equal(p.identical, false);

    // Constraints, given apart or read from the layouts.
    const c1: LayoutConstraint[] = [{ id: "mg1", kind: "matched-group", devices: ["M1", "M2"], pattern: "interdigitated" }, { id: "sym1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"]] }];
    const c2: LayoutConstraint[] = [{ id: "mg1", kind: "matched-group", devices: ["M1", "M2"], pattern: "common-centroid-1d" }, { id: "n1", kind: "net", net: "out", minWidthNm: 500 }];
    const c = diffLayouts(layout, layout, { beforeConstraints: c1, afterConstraints: c2, drc: false });
    const cs = new Map(c.constraints.map((x) => [x.id, x]));
    assert.equal(cs.get("mg1")!.status, "changed");
    assert.deepEqual(cs.get("mg1")!.fields.map((f) => f.field), ["pattern"]);
    assert.equal(cs.get("sym1")!.status, "removed");
    assert.equal(cs.get("n1")!.status, "added");
    assert.ok(c.scorecard.constraints);
    assert.equal(c.scorecard.constraints!.totalAfter, 2);

    // Routing: a wire added on "tail", the channel routes of "out" removed.
    const isRoute = (s: LayoutRect) => s.net === "out" && !s.device;
    assert.ok(layout.shapes.some(isRoute));
    const routed = withUpdatedBounds(layout, [...layout.shapes.filter((s) => !isRoute(s)), rect("w1", "MET3", layout.bbox.x1, layout.bbox.y2 + 2000, layout.bbox.x1 + 8000, layout.bbox.y2 + 2600, { net: "tail", role: "route" })]);
    const n = diffLayouts(layout, routed, { drc: false });
    assert.ok(n.netLayers.some((x) => x.net === "tail" && x.layer === "MET3" && x.addedShapes === 1));
    assert.ok(n.netLayers.some((x) => x.net === "out" && x.removedShapes > 0));
    assert.ok(["removed", "rerouted"].includes(n.nets.find((x) => x.net === "out")!.status));
    assert.ok(!n.nets.some((x) => x.net === "bias"), "untouched nets are not listed");
  });

  test(`${pdk.id}: scorecard: DRC fixed and introduced, LVS regression, parasitics, area`, () => {
    const { circuit, layout } = base(pdk);
    const R = layout.rules, g = R.grid ?? 5;
    const w2 = R.minWidth.MET2!;
    const x0 = Math.round((layout.bbox.x2 + 30000) / g) * g, y0 = Math.round(layout.bbox.y1 / g) * g;
    // A wire a grid step too narrow, isolated on its own net.
    const narrow = (id: string, y: number) => rect(id, "MET2", x0, y, x0 + 20 * w2, y + w2 - g, { net: `iso_${id}`, role: "user" });
    const before = withUpdatedBounds(layout, [...layout.shapes, narrow("a", y0)]);
    const after = withUpdatedBounds(layout, [...layout.shapes, narrow("b", y0 + 40 * w2)]);
    const d = diffLayouts(before, after, { circuit, env: { pdk }, pex: false });
    const drc = d.scorecard.drc!;
    assert.ok(drc.fixed.some((v) => v.rule === "width" && v.shapes.includes("a")), "the narrow wire that was removed is fixed");
    assert.ok(drc.introduced.some((v) => v.rule === "width" && v.shapes.includes("b")), "the new narrow wire is introduced");
    assert.equal(drc.beforeCount - drc.fixed.length, drc.afterCount - drc.introduced.length);

    // Removing a device's geometry makes LVS worse.
    const gutted: LayoutCell = { ...layout, devices: layout.devices.filter((x) => x.id !== "M5"), shapes: layout.shapes.filter((s) => s.device !== "M5") };
    const lv = diffLayouts(layout, gutted, { circuit, env: { pdk }, pex: false }).scorecard.lvs!;
    assert.equal(lv.beforeClean, true);
    assert.equal(lv.afterClean, false);
    assert.equal(lv.regression, true);

    // A large plate on "out" adds capacitance on that net; the cell grows.
    const plate = rect("plate", "MET2", layout.bbox.x1, layout.bbox.y2 + 3000, layout.bbox.x1 + 30000, layout.bbox.y2 + 13000, { net: "out", role: "user" });
    const tie = layout.shapes.find((s) => s.net === "out" && s.layer === "MET2" && !s.device) ?? layout.shapes.find((s) => s.net === "out" && s.layer === "MET2")!;
    const riser = rect("riser", "MET2", tie.x1, tie.y1, tie.x1 + Math.max(w2, tie.x2 - tie.x1), layout.bbox.y2 + 3000 + w2, { net: "out", role: "user" });
    const bigger = withUpdatedBounds(layout, [...layout.shapes, riser, plate]);
    const pc = diffLayouts(layout, bigger, { circuit, env: { pdk } });
    assert.ok(pc.scorecard.pex, `PEX ran: ${pc.scorecard.notes.join(" ")}`);
    assert.ok(pc.scorecard.pex!.totalCapDelta_F > 1e-16, `ΔC ${pc.scorecard.pex!.totalCapDelta_F}`);
    assert.equal(pc.scorecard.pex!.nets[0].net, "out");
    assert.ok(pc.scorecard.pex!.nets[0].cDelta > 0);
    assert.ok(Number.isFinite(pc.scorecard.pex!.totalResDelta_ohm));
    assert.ok(pc.scorecard.geometry.areaUm2 > 0 && pc.scorecard.geometry.areaPct > 0);
    assert.equal(pc.scorecard.geometry.shapeDelta, 2);
    assert.match(pc.summary, /ΔC \+/);
  });
}

test("exact per-layer XOR: added and removed boxes and areas, overlaps counted once", () => {
  const { layout } = base(PDKS[0]);
  const before = blank(layout, [rect("a", "MET1", 0, 0, 1000, 1000), rect("p", "POLY", 0, 5000, 500, 6000)]);
  // MET1 grows to the right (two overlapping shapes); POLY is gone; MET2 is new.
  const after = blank(layout, [rect("a", "MET1", 0, 0, 1500, 1000), rect("b", "MET1", 1200, 0, 1500, 1000), rect("m", "MET2", 0, 0, 1000, 2000)]);
  const xor = new Map(layoutXor(before, after).map((l) => [l.layer, l]));
  assert.deepEqual(xor.get("MET1")!.added.map(({ x1, y1, x2, y2 }) => ({ x1, y1, x2, y2 })), [{ x1: 1000, y1: 0, x2: 1500, y2: 1000 }]);
  assert.equal(xor.get("MET1")!.addedAreaUm2, 0.5);
  assert.equal(xor.get("MET1")!.removedAreaUm2, 0);
  assert.equal(xor.get("POLY")!.removedAreaUm2, 0.5);
  assert.equal(xor.get("MET2")!.addedAreaUm2, 2);
  const d = diffLayouts(before, after, { drc: false });
  assert.equal(d.addedAreaUm2, 2.5);
  assert.equal(d.removedAreaUm2, 0.5);
  assert.equal(d.xorAreaUm2, 3);
  // Only some layers.
  const only = diffLayouts(before, after, { drc: false, layers: ["POLY"] });
  assert.equal(only.addedAreaUm2, 0);
  assert.equal(only.removedAreaUm2, 0.5);
});

test("dummy fill is left out unless asked for", () => {
  const { layout } = base(PDKS[1]);
  const fill = [rect("f1", "MET3", 50000, 50000, 52000, 52000, { role: "fill" }), rect("f2", "MET3", 60000, 50000, 62000, 52000, { role: "fill" })];
  const after = { ...layout, shapes: [...layout.shapes, ...fill] };
  const quiet = diffLayouts(layout, after, { drc: false });
  assert.equal(quiet.identical, true);
  assert.equal(quiet.xorAreaUm2, 0);
  const loud = diffLayouts(layout, after, { drc: false, ignoreFill: false });
  assert.equal(loud.identical, false);
  assert.equal(loud.addedAreaUm2, 8);
  assert.equal(loud.options.ignoreFill, false);
});

test("hunks group nearby edits and keep distant ones apart, biggest first", () => {
  const item = (x: number, y: number, s: number, kind: HunkItem["kind"] = "added", net = "a"): HunkItem => ({ x1: x, y1: y, x2: x + s, y2: y + s, layer: "MET1", kind, net });
  const hunks = clusterDiffHunks([item(0, 0, 500), item(1500, 0, 500, "removed", "b"), item(100000, 0, 2000)], 2000);
  assert.equal(hunks.length, 2);
  assert.equal(hunks[0].id, "H1");
  assert.equal(hunks[0].addedAreaUm2, 4, "the larger edit comes first");
  assert.equal(hunks[1].addedCount, 1);
  assert.equal(hunks[1].removedCount, 1);
  assert.deepEqual(hunks[1].nets, ["a", "b"]);
  assert.deepEqual(hunks[1].bbox, { x1: 0, y1: 0, x2: 2000, y2: 500 });
  assert.equal(clusterDiffHunks([item(0, 0, 500), item(1500, 0, 500)], 500).length, 2, "a smaller gap splits them");

  // In a real diff: two edits side by side are one hunk, one far away another.
  const { layout } = base(PDKS[2]);
  const y = layout.bbox.y2 + 20000;
  const after = withUpdatedBounds(layout, [...layout.shapes, rect("e1", "MET3", 0, y, 1000, y + 1000), rect("e2", "MET3", 1500, y, 2500, y + 1000), rect("e3", "MET3", 0, y + 200000, 1000, y + 201000)]);
  const d = diffLayouts(layout, after, { drc: false });
  assert.equal(d.hunks.length, 2);
  assert.equal(d.hunks[0].addedCount, 2);
});

test("the diff SVG shows unchanged, added and removed geometry, moves, hunks and the scorecard", () => {
  const pdk = PDKS[0];
  const { circuit, layout } = base(pdk);
  const after = moveLayoutInstance(layout, "M5", 3000, 0);
  const d = diffLayouts(layout, after, { circuit, env: { pdk }, pex: false });
  const svg = renderLayoutDiffSvg(layout, after, d, { theme: "light" });
  assert.match(svg, /^<svg [^>]*xmlns="http:\/\/www.w3.org\/2000\/svg"/);
  assert.match(svg, /<\/svg>$/);
  for (const m of ['data-diff="unchanged"', 'data-diff="added"', 'data-diff="removed"', 'data-move="M5"', 'data-hunk="H1"', 'data-diff="scorecard"', "marker-end"]) assert.ok(svg.includes(m), m);
  assert.ok(svg.includes("#059669") && svg.includes("#dc2626"), "emerald and crimson");
  const focus = renderLayoutDiffSvg(layout, after, d, { focusHunk: "H1", scorecard: false });
  assert.ok(!focus.includes('data-diff="scorecard"'));
  assert.equal((svg.match(/<svg/g) ?? []).length, 1);
});

test("cli diff-layout: scorecard JSON, SVG, exit codes", async () => {
  const pdk = PDKS[0];
  const dir = mkdtempSync(join(tmpdir(), "lw-diff-"));
  try {
    const project = (layout?: LayoutCell): Project => {
      const cell = inverterCell(pdk);
      return { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [{ ...cell, ...(layout ? { layout } : {}) }] };
    };
    // Before: no stored layout (generated from the schematic). After: the generated layout with a device moved.
    const a = join(dir, "a"), b = join(dir, "b"), svg = join(dir, "d.svg");
    writeProjectDir(a, project());
    const gen = JSON.parse((await runCli(["diff-layout", a, a, "--json"])).stdout);
    assert.equal(gen.cells[0].identical, true);
    const { toCircuit } = await import("../core/model/circuit.ts");
    const p = project();
    const circuit = toCircuit(p.cells[0], { pdk, project: p }).circuit;
    const layout = generateLayoutFromCell(circuit, { pdk });
    const dev = layout.devices[0].id;
    writeProjectDir(b, project(moveLayoutInstance(layout, dev, 0, 4000)));
    const r = await runCli(["diff-layout", a, b, "--json", "--svg", svg]);
    const j = JSON.parse(r.stdout);
    assert.equal(r.code, j.ok ? 0 : 1, r.stderr);
    assert.equal(j.cells[0].identical, false);
    assert.ok(j.cells[0].devices.some((x: { id: string; tags: string[] }) => x.id === dev && x.tags.includes("moved")));
    assert.ok(j.cells[0].hunks.length >= 1);
    assert.ok(j.cells[0].scorecard.drc);
    assert.match(readFileSync(svg, "utf8"), /data-layout-diff="1"/);
    const text = await runCli(["diff-layout", a, b]);
    assert.match(text.stdout, /hunk/);
    assert.equal((await runCli(["diff-layout", a])).code, 2, "needs two folders");
    assert.equal((await runCli(["diff-layout", a, b, "--cell", "nope"])).code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

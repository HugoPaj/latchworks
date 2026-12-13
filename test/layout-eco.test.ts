// Layout ECO: updating a layout from its schematic in place (devices and blocks added, removed,
// resized, rewired), per-instance overrides redrawn where the device stands, and abutting two
// transistors. Every result must keep hand-drawn wiring and be clean in the built-in DRC and in
// LVS against the new circuit, on every PDK package. No simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  abutInstances,
  addRouteSegment,
  diffLayoutAgainstSource,
  generateLayoutFromCell,
  regenerateDevice,
  runDrc,
  runLvs,
  setDeviceOverride,
  updateLayoutFromSource,
  type GenerateOptions,
  type LayoutCell,
} from "../core/layout.ts";
import type { Circuit, DeviceInstance } from "../core/netlist.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { templateProject } from "../core/model/templates.ts";
import type { Project } from "../core/model/types.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import { circuitOf, mos, ota } from "./layout-fixtures.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));

function assertClean(pdk: Pdk, circuit: Circuit, layout: LayoutCell, what: string) {
  assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), [], `${what}: DRC clean`);
  const lvs = runLvs(circuit, layout, { pdk });
  assert.equal(lvs.verdict, "clean", `${what}: ${lvs.summary} ${JSON.stringify(lvs.netMismatches).slice(0, 400)}`);
}

const withInstances = (c: Circuit, f: (i: DeviceInstance[]) => DeviceInstance[]): Circuit => ({ ...c, instances: f(c.instances as DeviceInstance[]) });

function eco(pdk: Pdk, before: Circuit, after: Circuit, opts: GenerateOptions, what: string) {
  const L0 = generateLayoutFromCell(before, { pdk }, opts);
  assertClean(pdk, before, L0, `${what}: before`);
  const diff = diffLayoutAgainstSource(after, L0, { pdk });
  assert.equal(diff.inSync, false, `${what}: out of sync`);
  const r = updateLayoutFromSource(after, L0, { pdk }, opts);
  assertClean(pdk, after, r.layout, what);
  assert.deepEqual(r.summary.unrouted, [], `${what}: everything routed`);
  assert.equal(diffLayoutAgainstSource(after, r.layout, { pdk }).inSync, true, `${what}: in sync after`);
  return { L0, diff, ...r };
}

/** Where a device stands (its box), to see that untouched ones stay put. */
const at = (l: LayoutCell, id: string) => JSON.stringify(l.devices.find((d) => d.id === id)?.bbox);

for (const pdk of PDKS) {
  for (const floorplan of ["row", "2d-rows"] as const) {
    const opts: GenerateOptions = { matchPairs: false, floorplan };

    test(`[${pdk.id}] ECO (${floorplan}): resize, add, delete and rewire in place`, () => {
      const c0 = ota(pdk);
      const L0 = generateLayoutFromCell(c0, { pdk }, opts);
      assert.equal(diffLayoutAgainstSource(c0, L0, { pdk }).inSync, true, "a fresh layout is in sync");
      assert.match(diffLayoutAgainstSource(c0, L0, { pdk }).summary, /In sync/);

      // Resize: M5 wider; the others stay where they were.
      const big = withInstances(c0, (is) => is.map((i) => (i.id === "M5" ? { ...i, params: { ...i.params, w: 4 } } : i)));
      const r1 = eco(pdk, c0, big, opts, "resize M5");
      assert.deepEqual(r1.diff.changed.map((c) => c.id), ["M5"]);
      assert.ok(r1.diff.changed[0].params.some((p) => p.param === "w"));
      assert.deepEqual([...r1.summary.regenerated, ...r1.summary.relocated], ["M5"]);
      for (const id of ["M1", "M2", "M3", "M4"]) assert.equal(at(r1.layout, id), at(r1.L0, id), `${id} untouched`);

      // Add: a PMOS output stage on existing nets and a new one.
      const added = withInstances(c0, (is) => [...is, mos(pdk, "M6", "pmos", { d: "o2", g: "out", s: "vdd", b: "vdd" }, 2, undefined, 2), mos(pdk, "M7", "nmos", { d: "o2", g: "bias", s: "0", b: "0" }, 2, undefined, 2)]);
      const r2 = eco(pdk, c0, { ...added, ports: [...c0.ports!, "o2"] }, opts, "add M6 M7");
      assert.deepEqual(r2.diff.added.map((a) => a.id).sort(), ["M6", "M7"]);
      assert.deepEqual(r2.summary.added.sort(), ["M6", "M7"]);
      for (const id of ["M1", "M2", "M3", "M4", "M5"]) assert.equal(at(r2.layout, id), at(r2.L0, id), `${id} untouched`);

      // Delete: M7 goes again; and keeping orphans lists them instead.
      const r3 = eco(pdk, { ...added, ports: [...c0.ports!, "o2"] }, withInstances({ ...added, ports: [...c0.ports!, "o2"] }, (is) => is.filter((i) => i.id !== "M7")), opts, "delete M7");
      assert.deepEqual(r3.diff.removed.map((x) => x.id), ["M7"]);
      assert.ok(!r3.layout.devices.some((d) => d.id === "M7") && !r3.layout.shapes.some((s) => s.device === "M7"));
      const kept = updateLayoutFromSource(withInstances(c0, (is) => is.filter((i) => i.id !== "M5")), r1.L0, { pdk }, { ...opts, removeOrphans: false });
      assert.deepEqual(kept.summary.kept, ["M5"]);
      assert.ok(kept.layout.devices.some((d) => d.id === "M5"));

      // Rewire: M2's gate moves to a new net.
      const rew = withInstances(c0, (is) => is.map((i) => (i.id === "M2" ? { ...i, conn: Object.fromEntries(Object.entries(i.conn).map(([k, v]) => [k, v === "inn" ? "inn2" : v])) } : i)));
      const r4 = eco(pdk, c0, { ...rew, ports: c0.ports!.map((p) => (p === "inn" ? "inn2" : p)) }, opts, "rewire M2");
      assert.deepEqual(r4.diff.rewired.map((x) => [x.id, x.pins[0].layout, x.pins[0].schematic]), [["M2", "inn", "inn2"]]);
    });
  }

  test(`[${pdk.id}] ECO keeps hand-drawn wiring of untouched nets`, () => {
    const c0 = ota(pdk);
    let L0 = generateLayoutFromCell(c0, { pdk }, { matchPairs: false });
    // A hand-drawn strap on metal 4 over the out track: same net, so LVS and DRC stay clean.
    const track = L0.shapes.find((s) => s.layer === "MET3" && s.net === "out" && s.role === "route")!;
    L0 = addRouteSegment(L0, { layer: "MET4", net: "out", points: [{ x: track.x1, y: (track.y1 + track.y2) / 2 }, { x: track.x2, y: (track.y1 + track.y2) / 2 }] });
    const strap = JSON.stringify(L0.shapes.filter((s) => s.net === "out" && s.layer === "MET4"));
    const big = withInstances(c0, (is) => is.map((i) => (i.id === "M5" ? { ...i, params: { ...i.params, w: 4 } } : i)));
    const r = updateLayoutFromSource(big, L0, { pdk }, { matchPairs: false });
    assertClean(pdk, big, r.layout, "ECO over a hand-drawn strap");
    assert.equal(JSON.stringify(r.layout.shapes.filter((s) => s.net === "out" && s.layer === "MET4")), strap, "the strap is untouched");
  });

  test(`[${pdk.id}] per-instance overrides redraw the device where it stands`, () => {
    const c0 = ota(pdk);
    const L0 = generateLayoutFromCell(c0, { pdk }, { matchPairs: false });
    for (const [what, patch] of [["guard ring", { guardRing: true }], ["dummies", { dummies: true }], ["two rows", { folds: 2 }], ["mirrored", { orientation: "MY" as const }]] as const) {
      const constraints = setDeviceOverride([], "M5", patch);
      const L = { ...L0, layoutConstraints: constraints };
      const r = regenerateDevice(c0, L, { pdk }, "M5", { matchPairs: false, layoutConstraints: constraints });
      assertClean(pdk, c0, r.layout, `M5 ${what}`);
      assert.deepEqual([...r.summary.regenerated, ...r.summary.relocated], ["M5"], `M5 ${what} redrawn`);
      const m5 = r.layout.devices.find((d) => d.id === "M5")!;
      if ("guardRing" in patch) assert.ok(m5.guardRing);
      if ("dummies" in patch) assert.ok(m5.dummies);
      if ("folds" in patch) assert.equal(m5.folds, 2);
      if ("orientation" in patch) assert.equal(m5.orientation, "MY");
      for (const id of ["M1", "M2", "M3", "M4"]) assert.equal(at(r.layout, id), at(L0, id), `${id} untouched by M5 ${what}`);
    }
  });

  test(`[${pdk.id}] abutting two transistors closes the gap and stays clean`, () => {
    for (const kind of ["nmos", "pmos"] as const) {
      const rail = kind === "nmos" ? "0" : "vdd";
      const c = circuitOf(pdk, "abut", [mos(pdk, "MA", kind, { d: "a", g: "g", s: rail, b: rail }, 2, undefined, 2), mos(pdk, "MB", kind, { d: "b", g: "g", s: rail, b: rail }, 2, undefined, 2)], ["a", "b", "g", "vdd", "0"]);
      const L0 = generateLayoutFromCell(c, { pdk }, { matchPairs: false });
      const gap0 = L0.devices[1].bbox.x1 - L0.devices[0].bbox.x2;
      const { layout, gap } = abutInstances(L0, "MA", "MB");
      assertClean(pdk, c, layout, `${kind} abutted`);
      assert.ok(gap < gap0, `${kind}: the gap shrinks (${gap0} → ${gap})`);
      assert.equal(layout.devices.find((d) => d.id === "MB")!.bbox.x1 - layout.devices.find((d) => d.id === "MA")!.bbox.x2, gap);
    }
    const L = generateLayoutFromCell(ota(pdk), { pdk }, { matchPairs: false });
    assert.throws(() => abutInstances(L, "M1", "M3"), /only transistors of one kind/);
    assert.throws(() => abutInstances(L, "M1", "M9"), /Pick two devices/);
  });

  test(`[${pdk.id}] ECO of placed sub-cells: rewire, add and drop a block`, () => {
    const project = (cells: Project["cells"]): Project => ({ format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells });
    const nand = nand2Cell(pdk);
    const benchCell = nand2BenchCell(nand);
    const bench = toCircuit(benchCell, { pdk, project: project([nand, benchCell]) }).circuit;
    const inv = toCircuit(inverterCell(pdk), { pdk, project: project([]) }).circuit;
    const sub = bench.subcircuits![0];
    const chain = (nets2 = ["y1", "c", "y2"], extra = false, drop = false): Circuit => {
      const own = inv.instances.filter((i) => "device" in i).map((i) => ({ ...i, conn: Object.fromEntries(Object.entries((i as DeviceInstance).conn).map(([k, v]) => [k, v === "in" ? "y2" : v === "out" ? "z" : v])) }));
      return { ...bench, name: "chain", ports: ["a", "b", "c", "z"], instances: [...(drop ? [] : [{ id: "X1", block: sub.name, nets: ["a", "b", "y1"] }]), { id: "X2", block: sub.name, nets: nets2 }, ...(extra ? [{ id: "X3", block: sub.name, nets: ["z", "a", "w"] }] : []), ...own] as Circuit["instances"] };
    };
    const opts = { ports: ["a", "b", "c", "z"], name: "chain" };
    const r1 = eco(pdk, chain(), chain(["y1", "b", "y2"]), opts, "rewire X2");
    assert.deepEqual(r1.summary.rewired, ["X2"]);
    // The pins standing on X1's metal (a, b) stay; c, which no block uses now, goes.
    assert.deepEqual(r1.layout.pins.map((p) => p.net).filter((n) => /^[abcz]$/.test(n)).sort(), ["a", "b", "z"]);
    const r2 = eco(pdk, chain(), chain(undefined, true), opts, "add X3");
    assert.deepEqual(r2.summary.added, ["X3"]);
    const r3 = eco(pdk, chain(), chain(undefined, false, true), opts, "drop X1");
    assert.deepEqual(r3.summary.removed, ["X1"]);
    assert.ok(!(r3.layout.refs ?? []).some((r) => r.id === "X1"));
  });
}

test("a loop probe is a wire: a fresh layout of a cell with one is in sync", () => {
  const pdk = loadPdk("sky130");
  const project = templateProject("miller_opamp", pdk);
  const { circuit } = toCircuit(project.cells[0], { pdk, project });
  assert.ok(circuit.instances.some((i) => "probe" in i), "the template has a loop probe");
  const layout = generateLayoutFromCell(circuit, { pdk }, { route: true, name: project.cells[0].name });
  const diff = diffLayoutAgainstSource(circuit, layout, { pdk });
  assert.ok(diff.inSync, diff.summary);
  assert.equal(updateLayoutFromSource(circuit, layout, { pdk }).layout, layout, "nothing to update");
});

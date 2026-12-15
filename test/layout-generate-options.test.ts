// Generator options for hand layout on every PDK package: devices-only wiring (the devices
// placed, nothing wired between them, every connection left on the ratsnest) and diffusion not
// shared between transistors or fingers (each on its own island at the diffusion spacing).
// No simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { computeRatsnest, deriveRules, extractLayout, generateLayoutFromCell, runDrc, runLvs, updateLayoutFromSource, type LayoutCell, type LayoutConstraint } from "../core/layout.ts";
import type { GenerateOptions } from "../core/layout-generate.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { circuitOf, mos, ota, passives, twoTerminal } from "./layout-fixtures.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));
const drcOf = (l: LayoutCell) => runDrc(l).map((v) => `${v.rule} ${v.layer}: ${v.message}`);
const contains = (b: { x1: number; y1: number; x2: number; y2: number }, x: number, y: number) => x >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2;
const group = (devices: string[], pattern: "common-centroid-1d" | "interdigitated"): LayoutConstraint => ({ id: `g-${devices.join("")}`, kind: "matched-group", devices, pattern }) as LayoutConstraint;

/** The schematic devices on the conductor under each terminal pad: one set per extracted net piece. */
function devicesPerPiece(l: LayoutCell): Map<string, Set<string>> {
  const ex = extractLayout(l);
  const out = new Map<string, Set<string>>();
  for (const t of l.terminals) {
    const p = ex.pieces.find((q) => q.layer === t.layer && contains(q.box, t.x, t.y));
    assert.ok(p, `${t.device}.${t.pin} sits on drawn ${t.layer}`);
    if (p.net === ex.substrate) continue; // the substrate joins NMOS body ties, not metal
    const set = out.get(p.net) ?? new Set<string>();
    set.add(t.device);
    out.set(p.net, set);
  }
  return out;
}

for (const pdk of PDKS) {
  const circuit = ota(pdk);

  test(`${pdk.id}: devices-only wiring places the devices with nothing between them`, () => {
    for (const extra of [{}, { addDummies: true, guardRings: true }, { matchPairs: true, diffusion: "per-finger" }] as GenerateOptions[]) {
      const l = generateLayoutFromCell(circuit, { pdk }, { name: "ota", wiring: "devices-only", ...extra });
      const what = JSON.stringify(extra);
      assert.equal(l.shapes.filter((s) => s.role === "route" || s.role === "riser").length, 0, `${what}: no channel, no risers`);
      assert.ok(!l.shapes.some((s) => s.layer === "MET3" || s.layer === "VIA2"), `${what}: nothing above metal 2`);
      assert.deepEqual(drcOf(l), [], what);
      // Extraction finds every device whole, at its size.
      const ex = extractLayout(l, { pdk });
      for (const d of l.devices) {
        const e = ex.devices.filter((x) => x.tag === d.id && !x.dummy);
        assert.equal(e.length, 1, `${what}: ${d.id} is one extracted device`);
        assert.ok(Math.abs(e[0].w - d.w) < 1e-6 && Math.abs(e[0].l - d.l) < 1e-6 && e[0].fingers === d.fingers, `${what}: ${d.id} ${e[0].w}/${e[0].l} nf ${e[0].fingers} vs ${d.w}/${d.l} nf ${d.fingers}`);
      }
      // Every net with terminals on two devices is left to route: on the ratsnest, open in LVS.
      const rats = new Set(computeRatsnest(l, ex).map((r) => r.net));
      const byNet = new Map<string, Set<string>>();
      for (const t of l.terminals) byNet.set(t.net, (byNet.get(t.net) ?? new Set()).add(t.device));
      for (const [net, devs] of byNet) if (devs.size > 1) assert.ok(rats.has(net), `${what}: ${net} is on the ratsnest`);
      // (LVS matches devices by their nets, so with every net open it may pair some of them up wrongly.)
      assert.ok(!runLvs(circuit, l, { pdk }).clean, `${what}: the open nets fail LVS`);
    }
    // Without matched pairs no metal joins two devices.
    const lone = generateLayoutFromCell(circuit, { pdk }, { name: "ota", wiring: "devices-only" });
    for (const [net, devs] of devicesPerPiece(lone)) assert.equal(devs.size, 1, `${net} joins ${[...devs].join(", ")}`);
  });

  test(`${pdk.id}: devices-only and per-finger with resistors and capacitors`, () => {
    const { res, cap } = passives(pdk);
    const c = circuitOf(pdk, "p", [mos(pdk, "M1", "nmos", { d: "a", g: "b", s: "0", b: "0" }, 4, undefined, 4), twoTerminal(res, "R1", "a", "vdd", "0", 1, 10, 2), ...(cap ? [twoTerminal(cap, "C1", "b", "0", "0", 10, 10)] : [])]);
    const bare = generateLayoutFromCell(c, { pdk }, { name: "p", wiring: "devices-only" });
    assert.equal(bare.shapes.filter((s) => s.role === "riser").length, 0);
    assert.deepEqual(drcOf(bare), []);
    const routed = generateLayoutFromCell(c, { pdk }, { name: "p", diffusion: "per-finger" });
    assert.deepEqual(drcOf(routed), []);
    assert.ok(runLvs(c, routed, { pdk }).clean);
  });

  test(`${pdk.id}: route false still means channel off, risers kept`, () => {
    const off = generateLayoutFromCell(circuit, { pdk }, { name: "ota", route: false });
    assert.ok(off.shapes.some((s) => s.role === "riser"));
    assert.ok(!off.shapes.some((s) => s.layer === "MET3"));
    assert.deepEqual(drcOf(off), []);
  });

  test(`${pdk.id}: diffusion per device and per finger: one island each, DRC- and LVS-clean routed`, () => {
    const islands = (l: LayoutCell) => l.shapes.filter((s) => s.layer === "DIFF" && s.role === "channel");
    const gatesOn = (l: LayoutCell, d: { x1: number; y1: number; x2: number; y2: number }) => l.shapes.filter((s) => s.layer === "POLY" && s.role === "gate" && s.x1 >= d.x1 && s.x2 <= d.x2 && s.y1 < d.y2 && s.y2 > d.y1);
    const shared = generateLayoutFromCell(circuit, { pdk }, { name: "ota", matchPairs: true });
    const perDev = generateLayoutFromCell(circuit, { pdk }, { name: "ota", matchPairs: true, diffusion: "per-device" });
    const perFin = generateLayoutFromCell(circuit, { pdk }, { name: "ota", matchPairs: true, diffusion: "per-finger" });
    // Two common-centroid pairs (A BB A) and the tail.
    assert.equal(islands(shared).length, 3);
    assert.equal(islands(perDev).length, 7);
    assert.equal(islands(perFin).length, 10);
    for (const d of islands(perDev)) assert.equal(new Set(gatesOn(perDev, d).map((g) => g.device)).size, 1, "one device per island");
    for (const d of islands(perFin)) assert.equal(gatesOn(perFin, d).length, 1, "one finger per island");
    const cases: [string, GenerateOptions][] = [
      ["per-device pairs", { matchPairs: true, diffusion: "per-device" }],
      ["per-finger pairs, dummies", { matchPairs: true, diffusion: "per-finger", addDummies: true }],
      ["per-finger, guard rings", { diffusion: "per-finger", guardRings: true }],
      ["per-finger modgen", { diffusion: "per-finger", layoutConstraints: [group(["M1", "M2"], "common-centroid-1d"), group(["M3", "M4"], "interdigitated")] }],
      ["per-finger, two rows", { diffusion: "per-finger", floorplan: "2d-rows" }],
    ];
    for (const [what, o] of cases) {
      const l = generateLayoutFromCell(circuit, { pdk }, { name: "ota", ...o });
      assert.deepEqual(drcOf(l), [], what);
      const lvs = runLvs(circuit, l, { pdk });
      assert.ok(lvs.clean, `${what}: ${lvs.summary}`);
    }
    // Devices only with every finger apart: still clean but for the opens.
    const bare = generateLayoutFromCell(circuit, { pdk }, { name: "ota", wiring: "devices-only", diffusion: "per-finger", addDummies: true, layoutConstraints: [group(["M1", "M2"], "common-centroid-1d")] });
    assert.deepEqual(drcOf(bare), []);
  });
}

for (const pdk of PDKS) {
  test(`${pdk.id}: Update from schematic keeps a devices-only layout unwired`, () => {
    const before = ota(pdk);
    const l = generateLayoutFromCell(before, { pdk }, { name: "ota", wiring: "devices-only" });
    // M5 resized and a new transistor added.
    const after = { ...before, instances: [...before.instances.map((i) => (i.id === "M5" ? { ...i, params: { ...i.params, w: 4 } } : i)), mos(pdk, "M6", "nmos", { d: "out", g: "bias", s: "0", b: "0" }, 2)] };
    const r = updateLayoutFromSource(after, l, { pdk }, { wiring: "devices-only" });
    assert.ok(r.summary.regenerated.includes("M5") && r.summary.added.includes("M6"), JSON.stringify(r.summary));
    assert.equal(r.layout.shapes.filter((s) => s.role === "riser" || s.role === "route").length, 0);
    assert.deepEqual(drcOf(r.layout), []);
    const ex = extractLayout(r.layout, { pdk });
    assert.ok(["M5", "M6"].every((id) => ex.devices.some((d) => d.tag === id)));
  });
}

for (const pdk of PDKS) {
  test(`[${pdk.id}] 2d-rows: PMOS whose wells the row joins stand 10 lambda apart, not a well spacing`, () => {
    // The row-gap check for metal at the units' facing edges must leave the wells to the well gap.
    const insts = [mos(pdk, "MP1", "pmos", { d: "a", g: "x", s: "vdd", b: "vdd" }), mos(pdk, "MP2", "pmos", { d: "b", g: "y", s: "vdd", b: "vdd" }), mos(pdk, "MN1", "nmos", { d: "a", g: "x", s: "0", b: "0" })];
    const circuit = circuitOf(pdk, "wells", insts);
    const l = generateLayoutFromCell(circuit, { pdk }, { floorplan: "2d-rows" });
    assert.deepEqual(drcOf(l), []);
    const [p1, p2] = l.devices.filter((d) => d.id.startsWith("MP")).sort((a, b) => a.bbox.x1 - b.bbox.x1);
    assert.equal(p2.bbox.x1 - p1.bbox.x2, 10 * deriveRules(pdk).lambda);
  });
}

// Every qualified standard cell of each package's real library, placed and routed by the digital flow:
// eight copies of each logic, buffer, delay and tie cell in one chain (every input of a cell on the
// output of the one before, its clock pins on the clock port, its other outputs on output ports), at
// a sparse and a dense utilization, so each cell stands in both row orientations beside many
// neighbours and under the power straps. The router must reach every pin through the pin-access
// table (each pin of each placed cell a routed terminal) and the hardened layout must be clean under
// the built-in DRC. It caught a landing chosen under a strap's via stack (IHP, GF180MCU) and two
// pins of one cell on one net landing a notch apart (SKY130).
//
// Pure (no simulator or deck); skipped when a package's standard cells are not installed
// (`npm run setup <pdk>`), unless LATCHWORKS_SIGNOFF_REQUIRED=1.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk, readTechFile } from "../core/pdk-node.ts";
import { loadStdCellAssets } from "../core/digital-harden-node.ts";
import { buildPowerGrid, insertFillersAndDecaps, parseYosysJsonNetlist, placeStandardCells, planFloorplan, synthesizeClockTree, type YosysJson } from "../core/digital-pnr.ts";
import { routeDesign } from "../core/digital-router.ts";
import { buildHardenedLayout } from "../core/digital-harden.ts";
import { runDrc } from "../core/layout.ts";
import type { StdCellAssets } from "../core/digital-harden-node.ts";

const required = !!process.env.LATCHWORKS_SIGNOFF_REQUIRED;
const COPIES = 8;
const ROLES = new Set(["logic", "delay", "clock_buffer", "buffer", "tie_hi", "tie_lo"]);

/** The chain netlist: COPIES of every cell with these roles, as Yosys would write it. */
function everyCellJson(a: StdCellAssets): { json: YosysJson; cells: string[] } {
  const tt = a.corners.find((c) => c.name === "tt")!.libraries[0];
  const clockPins = new Map(tt.cells.map((c) => [c.name, new Set(c.pins.filter((p) => p.clock).map((p) => p.name))]));
  const used = a.lib.cells.filter((c) => ROLES.has(c.role));
  let bit = 2;
  const clk = bit++, din = bit++;
  const outs: number[] = [];
  const cells: Record<string, unknown> = {};
  let chain = din;
  for (let copy = 0; copy < COPIES; copy++)
    for (const m of used) {
      const sig = m.pins.filter((p) => p.signal);
      const ins = sig.filter((p) => p.direction === "INPUT");
      const os = sig.filter((p) => p.direction !== "INPUT");
      const connections: Record<string, number[]> = {};
      for (const p of ins) connections[p.name] = [clockPins.get(m.name)?.has(p.name) ? clk : chain];
      const nets = os.map(() => bit++);
      os.forEach((p, i) => (connections[p.name] = [nets[i]]));
      if (ins.length && nets.length) {
        chain = nets[0];
        outs.push(...nets.slice(1));
      } else outs.push(...nets);
      cells[`u_${m.name}_${copy}`] = { type: m.name, connections };
    }
  const ports = { clk: { direction: "input", bits: [clk] }, din: { direction: "input", bits: [din] }, dout: { direction: "output", bits: [chain] }, o: { direction: "output", bits: outs } };
  return { json: { creator: "every cell", modules: { every: { attributes: { top: "1" }, ports, cells, netnames: {} } } } as unknown as YosysJson, cells: used.map((c) => c.name) };
}

for (const id of ["sky130", "ihp-sg13g2", "gf180mcu"]) {
  const pdk = loadPdk(id);
  const cfg = pdk.layout?.stdCells;
  const installed = !!cfg && !!readTechFile(pdk, cfg.lef.cells) && !!readTechFile(pdk, cfg.gds);
  const skip = installed || required ? false : `${id}'s standard cells are not installed (npm run setup ${id})`;
  test(`${id}: every qualified cell, in both row orientations among many neighbours, has every pin reached by the router and a DRC-clean layout`, { skip, timeout: 600_000 }, () => {
    const a = loadStdCellAssets(pdk);
    const { json, cells } = everyCellJson(a);
    const orientations = new Map(cells.map((c) => [c, new Set<string>()]));
    for (const utilization of [0.4, 0.7]) {
      const pre = parseYosysJsonNetlist(json, a.lib);
      const placed = placeStandardCells(buildPowerGrid(planFloorplan(pre, a.context, { utilization }), a.context), a.context, { maxBinDensity: 0.75 });
      assert.ok(placed.pinAccessOk, placed.problems.join("\n"));
      const design = insertFillersAndDecaps(synthesizeClockTree(placed.design, a.context, { clockPort: "clk" }).design, a.context);
      const route = routeDesign(design, a.context);
      assert.ok(route.complete, `${id} at ${utilization}: ${route.unrouted.map((u) => `${u.net}: ${u.reason}`).join("\n")}`);
      // Every signal pin of every cell is a routed terminal at its chosen access point.
      const reached = new Set(route.nets.flatMap((n) => n.pins.map((p) => `${n.net}\u0000${p.node}`)));
      const terminals = new Map<string, number>();
      for (const i of design.netlist.instances) for (const net of Object.values(i.pins)) terminals.set(net, (terminals.get(net) ?? 0) + 1);
      const missed: string[] = [];
      for (const i of design.netlist.instances) {
        const m = a.lib.cells.find((c) => c.name === i.cell)!;
        for (const [pin, net] of Object.entries(i.pins)) {
          if (!m.pins.find((p) => p.name === pin)?.signal) continue;
          const others = (terminals.get(net) ?? 0) - 1 + design.netlist.ports.filter((p) => (p.net ?? p.name) === net).length;
          if (others > 0 && !reached.has(`${net}\u0000${i.name}/${pin}`)) missed.push(`${i.name}/${pin}`);
        }
      }
      assert.deepEqual(missed, [], `${id} at ${utilization}: pins the router did not reach`);
      const layout = buildHardenedLayout(design, a.context, route, { name: "every" });
      assert.deepEqual(runDrc(layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), [], `${id} at ${utilization}`);
      for (const i of design.instances) if (i.placed && orientations.has(i.cell)) orientations.get(i.cell)!.add(i.orientation === "N" || i.orientation === "FN" ? "upright" : "flipped");
      console.log(`# ${id} at ${utilization}: ${pre.instances.length} cells, ${route.routedNets.length} nets, ${placed.flips.length} flips, ${placed.spacers.length} spacers`);
    }
    const oneWay = [...orientations].filter(([, s]) => s.size < 2).map(([c, s]) => `${c} (${[...s].join(", ") || "not placed"})`);
    assert.deepEqual(oneWay, [], `${id}: cells placed in one row orientation only`);
  });
}

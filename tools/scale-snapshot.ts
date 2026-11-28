// Prints a fingerprint of everything the editor derives from a drawing (nets, names,
// dangling ends, junction dots, issues, netlist) for a fixed set of drawings, including
// random ones full of crossings and T junctions. Run before and after a speed change:
// the output must not differ.
//
//   node tools/scale-snapshot.ts > before.txt

import { createHash } from "node:crypto";
import { buildNetlist } from "../core/netlist.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { runChecks } from "../app/src/model/checks.ts";
import { toCircuit } from "../app/src/model/circuit.ts";
import { connectivity, junctions } from "../app/src/model/connectivity.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import type { Env } from "../app/src/model/symbols.ts";
import { defaultSim, type Cell, type Part, type Project, type Wire } from "../app/src/model/types.ts";
import { inverterSheet } from "./scale-cells.ts";

/** Small deterministic generator, so the random drawings are the same on every run. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function randomCell(seed: number, pdk: Env["pdk"], size: number): Cell {
  const r = rng(seed);
  const at = () => Math.floor(r() * 40) * 10;
  const parts: Part[] = [];
  const wires: Wire[] = [];
  const kinds: Part["kind"][] = ["device", "device", "vsource", "gnd", "vdd", "pin", "label"];
  for (let i = 0; i < size; i++) {
    const kind = kinds[Math.floor(r() * kinds.length)];
    parts.push({
      id: `p${i}`,
      kind,
      x: at(),
      y: at(),
      rot: Math.floor(r() * 4) as Part["rot"],
      flip: r() < 0.3,
      name: kind === "pin" || kind === "label" ? `n${Math.floor(r() * 8)}` : kind === "device" ? `M${i}` : kind === "vsource" ? `V${i}` : "",
      device: kind === "device" ? (r() < 0.5 ? pdk.defaultDevices.nmos : pdk.defaultDevices.pmos) : undefined,
      dir: kind === "pin" ? (r() < 0.5 ? "in" : "out") : undefined,
      supply: kind === "vdd" ? pdk.defaultSupply : undefined,
      wave: kind === "vsource" ? { type: "dc", v: 1 } : undefined,
    });
  }
  for (let i = 0; i < size * 3; i++) {
    const x = at();
    const y = at();
    const len = (Math.floor(r() * 12) - 2) * 10;
    const kind = r();
    if (kind < 0.48) wires.push({ id: `w${i}`, x1: x, y1: y, x2: x + len, y2: y });
    else if (kind < 0.96) wires.push({ id: `w${i}`, x1: x, y1: y, x2: x, y2: y + len });
    else wires.push({ id: `w${i}`, x1: x, y1: y, x2: x + len, y2: y + 10 });
  }
  return { id: `r${seed}`, name: `random${seed}`, parts, wires, sim: defaultSim() };
}

export function fingerprint(cell: Cell, env: Env): string {
  const conn = connectivity(cell, env);
  const out: unknown[] = [
    conn.nets.map((n) => [n.name, n.named, n.isGround, n.supply, n.pins.map((p) => `${p.part.id}.${p.pin}@${p.x},${p.y}`), n.wires, n.clashes]),
    [...conn.byPin].map(([k, n]) => [k, n.name]),
    [...conn.byWire].map(([k, n]) => [k, n.name]),
    [...conn.byName.keys()],
    conn.dangling,
    junctions(cell),
    runChecks(cell, env, conn),
  ];
  try {
    out.push(buildNetlist(toCircuit(cell, env).circuit, env.pdk, { save: "all" }));
  } catch (e) {
    out.push(`netlist error: ${(e as Error).message}`);
  }
  return createHash("sha256").update(JSON.stringify(out)).digest("hex").slice(0, 16);
}

if (import.meta.main) {
  for (const id of listPdkIds()) {
    const pdk = loadPdk(id);
    const nand = nand2Cell(pdk);
    const cells: Cell[] = [inverterCell(pdk), nand, nand2BenchCell(nand), inverterSheet(pdk, 400), inverterSheet(pdk, 37, 3)];
    for (let seed = 1; seed <= 12; seed++) cells.push(randomCell(seed, pdk, 20 + seed * 15));
    // Ids from the example builders are random; give every cell stable ones.
    const stable = cells.map((c, ci) => {
      const ids = new Map(cells.map((x, i) => [x.id, `c${i}`]));
      return {
        ...c,
        id: `c${ci}`,
        parts: c.parts.map((p, i) => ({ ...p, id: `p${i}`, cell: p.cell ? ids.get(p.cell) : undefined })),
        wires: c.wires.map((w, i) => ({ ...w, id: `w${i}` })),
      };
    });
    const project: Project = { format: "latchworks.project/0", name: "snap", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: stable };
    for (const c of stable) console.log(`${id} ${c.name.padEnd(10)} ${String(c.parts.length).padStart(4)} parts ${String(c.wires.length).padStart(5)} wires  ${fingerprint(c, { pdk, project })}`);
  }
}

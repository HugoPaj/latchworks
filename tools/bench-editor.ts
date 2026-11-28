// Speed of the editor's own work on large schematics (no simulator involved).
//
//   node tools/bench-editor.ts [parts ...]      default: 1000 10000
//
// Times what happens after every edit (connectivity, checks, junction dots), netlisting,
// saving and loading, and the editing operations themselves.

import { buildNetlist } from "../core/netlist.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { runChecks } from "../app/src/model/checks.ts";
import { toCircuit } from "../app/src/model/circuit.ts";
import { connectivity, junctions } from "../app/src/model/connectivity.ts";
import { addPart, addWires, moveSelection, removeSelection } from "../app/src/model/edit.ts";
import { fromFiles, toFiles } from "../app/src/model/files.ts";
import type { Env } from "../app/src/model/symbols.ts";
import { inverterSheet, projectOf } from "./scale-cells.ts";

export interface EditorTimes {
  parts: number;
  wires: number;
  /** Milliseconds, best of three. */
  ms: Record<string, number>;
}

function time(fn: () => unknown, runs = 3): number {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    fn();
    best = Math.min(best, performance.now() - t);
  }
  return best;
}

export function editorTimes(parts: number, pdkId = "sky130"): EditorTimes {
  const pdk = loadPdk(pdkId);
  const cell = inverterSheet(pdk, parts);
  const project = projectOf(pdk, cell);
  const env: Env = { pdk, project };
  const conn = connectivity(cell, env);
  const files = toFiles(project);
  const some = cell.parts.slice(0, 40).map((p) => p.id);
  const ms: Record<string, number> = {
    connectivity: time(() => connectivity(cell, env)),
    checks: time(() => runChecks(cell, env, conn)),
    junctions: time(() => junctions(cell)),
    "netlist (cell to SPICE text)": time(() => buildNetlist(toCircuit(cell, env).circuit, pdk)),
    "save (to files)": time(() => toFiles(project)),
    "load (from files)": time(() => fromFiles(files)),
    "add a part": time(() => addPart(cell, { kind: "device", device: pdk.defaultDevices.nmos, x: -200, y: -200, rot: 0, flip: false })),
    "add a wire": time(() => addWires(cell, [{ x1: -200, y1: -200, x2: -100, y2: -200 }])),
    "move 40 parts": time(() => moveSelection(cell, env, some, [], 10, 0)),
    "delete 40 parts": time(() => removeSelection(cell, some, [])),
  };
  return { parts: cell.parts.length, wires: cell.wires.length, ms };
}

if (import.meta.main) {
  const sizes = process.argv.slice(2).map(Number).filter(Boolean);
  for (const n of sizes.length ? sizes : [1000, 10000]) {
    const r = editorTimes(n);
    console.log(`== ${r.parts} parts, ${r.wires} wires`);
    for (const [k, v] of Object.entries(r.ms)) console.log(`${k.padEnd(32)} ${v.toFixed(v < 10 ? 2 : 0).padStart(9)} ms`);
    console.log("");
  }
}

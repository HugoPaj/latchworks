// Ready-made circuits, built with the same editing operations the editor uses.
// Used by the self-check of the desktop app and by the tests.

import type { Pdk } from "../../../core/pdk.ts";
import { addPart, addWires } from "../../../core/model/edit.ts";
import { defaultSim, uid, type Cell, type Part, type Wave } from "../../../core/model/types.ts";

type Proto = Omit<Part, "id" | "name" | "rot" | "flip"> & { name?: string };

function build(cell: Cell, parts: Proto[], wires: number[][]): Cell {
  let c = cell;
  for (const p of parts) c = addPart(c, { rot: 0, flip: false, ...p }).cell;
  // Each entry is a path x0,y0,x1,y1,...; every leg becomes one wire.
  const segs = wires.flatMap((path) => {
    const out = [];
    for (let i = 0; i + 3 < path.length; i += 2) out.push({ x1: path[i], y1: path[i + 1], x2: path[i + 2], y2: path[i + 3] });
    return out;
  });
  return addWires(c, segs);
}

const pulse = (period: number): Wave => ({ type: "pulse", v1: 0, v2: { supply: "default" }, delay: 0, rise: 100e-12, fall: 100e-12, width: period / 2, period });

export const emptyCell = (name: string): Cell => ({ id: uid("c"), name, parts: [], wires: [], sim: defaultSim() });

/** The tutorial circuit: an inverter driven by a pulse source. Nets: in, out. */
export function inverterCell(pdk: Pdk, cell: Cell = emptyCell("inverter")): Cell {
  const nmos = pdk.defaultDevices.nmos;
  const pmos = pdk.defaultDevices.pmos;
  return build(
    cell,
    [
      { kind: "device", device: pmos, x: 200, y: 100 },
      { kind: "device", device: nmos, x: 200, y: 200 },
      { kind: "vdd", supply: pdk.defaultSupply, x: 200, y: 40 },
      { kind: "gnd", x: 200, y: 260 },
      { kind: "vsource", wave: pulse(10e-9), x: 60, y: 180 },
      { kind: "gnd", x: 60, y: 210 },
      { kind: "label", name: "in", x: 110, y: 150 },
      { kind: "pin", dir: "out", name: "out", x: 300, y: 150 },
    ],
    [
      [200, 40, 200, 60, 200, 70],
      [220, 100, 240, 100, 240, 60, 200, 60],
      [200, 130, 200, 150, 200, 170],
      [200, 150, 300, 150],
      [200, 230, 200, 250, 200, 260],
      [220, 200, 240, 200, 240, 250, 200, 250],
      [170, 100, 150, 100, 150, 150, 150, 200, 170, 200],
      [60, 150, 110, 150, 150, 150],
    ],
  );
}

/** A two-input NAND gate with pins a, b (inputs) and y (output): usable as a block. */
export function nand2Cell(pdk: Pdk, cell: Cell = emptyCell("nand2")): Cell {
  const nmos = pdk.defaultDevices.nmos;
  const pmos = pdk.defaultDevices.pmos;
  return build(
    cell,
    [
      { kind: "device", device: pmos, x: 200, y: 100 },
      { kind: "device", device: pmos, x: 320, y: 100 },
      { kind: "device", device: nmos, x: 200, y: 200 },
      { kind: "device", device: nmos, x: 200, y: 280 },
      { kind: "vdd", supply: pdk.defaultSupply, x: 200, y: 40 },
      { kind: "vdd", supply: pdk.defaultSupply, x: 320, y: 40 },
      { kind: "gnd", x: 200, y: 330 },
      { kind: "pin", dir: "in", name: "a", x: 100, y: 200 },
      { kind: "pin", dir: "in", name: "b", x: 100, y: 280 },
      { kind: "label", name: "b", x: 270, y: 100 },
      { kind: "pin", dir: "out", name: "y", x: 400, y: 150 },
    ],
    [
      [200, 40, 200, 60, 200, 70],
      [220, 100, 240, 100, 240, 60, 200, 60],
      [320, 40, 320, 60, 320, 70],
      [340, 100, 360, 100, 360, 60, 320, 60],
      [200, 130, 200, 150, 200, 170],
      [200, 150, 320, 150, 400, 150],
      [320, 130, 320, 150],
      [200, 230, 200, 250],
      [200, 310, 200, 320, 200, 330],
      [220, 280, 240, 280, 240, 320, 200, 320],
      [220, 200, 240, 200, 240, 280],
      [170, 100, 150, 100, 150, 200, 170, 200],
      [100, 200, 150, 200],
      [290, 100, 270, 100],
      [100, 280, 170, 280],
    ],
  );
}

/** A test bench that uses `nand2` as a block. Nets: a, b, y. */
export function nand2BenchCell(nand2: Cell, cell: Cell = emptyCell("bench")): Cell {
  return build(
    cell,
    [
      { kind: "block", cell: nand2.id, x: 300, y: 150 },
      { kind: "vsource", wave: pulse(10e-9), x: 120, y: 200 },
      { kind: "vsource", wave: pulse(20e-9), x: 180, y: 220 },
      { kind: "gnd", x: 120, y: 230 },
      { kind: "gnd", x: 180, y: 250 },
      { kind: "label", name: "a", x: 120, y: 140 },
      { kind: "label", name: "b", x: 180, y: 160 },
      { kind: "pin", dir: "out", name: "y", x: 400, y: 150 },
    ],
    [
      [120, 170, 120, 140, 240, 140],
      [180, 190, 180, 160, 240, 160],
      [360, 150, 400, 150],
    ],
  );
}

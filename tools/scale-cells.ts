// Generated schematics of any size, used by the editor benchmark and the speed regression test.

import type { Pdk } from "../core/pdk.ts";
import { defaultSim, type Cell, type Part, type Project, type Wire } from "../app/src/model/types.ts";

/**
 * A sheet of wired inverters, `perRow` to a row, chained left to right; rows are joined
 * by net labels. About four parts and fourteen wires per inverter, so `parts` is
 * roughly the number of symbols on the sheet.
 */
export function inverterSheet(pdk: Pdk, parts: number, perRow = 50): Cell {
  const stages = Math.max(1, Math.round(parts / 4));
  const ps: Part[] = [];
  const ws: Wire[] = [];
  let n = 0;
  const id = (p: string) => `${p}${(n++).toString(36)}`;
  const part = (p: Omit<Part, "id" | "rot" | "flip" | "name"> & { name?: string }) => ps.push({ rot: 0, flip: false, name: "", ...p, id: id("p") });
  const path = (...pts: number[]) => {
    for (let i = 0; i + 3 < pts.length; i += 2) ws.push({ id: id("w"), x1: pts[i], y1: pts[i + 1], x2: pts[i + 2], y2: pts[i + 3] });
  };
  let m = 1;
  for (let s = 0; s < stages; s++) {
    const col = s % perRow;
    const row = Math.floor(s / perRow);
    const ox = col * 220;
    const oy = row * 300;
    part({ kind: "device", device: pdk.defaultDevices.pmos, x: ox + 200, y: oy + 100, name: `M${m++}` });
    part({ kind: "device", device: pdk.defaultDevices.nmos, x: ox + 200, y: oy + 200, name: `M${m++}` });
    part({ kind: "vdd", supply: pdk.defaultSupply, x: ox + 200, y: oy + 40 });
    part({ kind: "gnd", x: ox + 200, y: oy + 260 });
    path(ox + 200, oy + 40, ox + 200, oy + 60, ox + 200, oy + 70);
    path(ox + 220, oy + 100, ox + 240, oy + 100, ox + 240, oy + 60, ox + 200, oy + 60);
    path(ox + 200, oy + 130, ox + 200, oy + 150, ox + 200, oy + 170);
    path(ox + 200, oy + 230, ox + 200, oy + 250, ox + 200, oy + 260);
    path(ox + 220, oy + 200, ox + 240, oy + 200, ox + 240, oy + 250, ox + 200, oy + 250);
    path(ox + 170, oy + 100, ox + 150, oy + 100, ox + 150, oy + 150, ox + 150, oy + 200, ox + 170, oy + 200);
    const last = s === stages - 1;
    if (col < perRow - 1 && !last) path(ox + 200, oy + 150, ox + 370, oy + 150);
    else {
      // End of a row: carry the signal to the next row by name.
      path(ox + 200, oy + 150, ox + 300, oy + 150);
      if (last) part({ kind: "pin", dir: "out", name: "y", x: ox + 300, y: oy + 150 });
      else part({ kind: "label", name: `r${row + 1}`, x: ox + 300, y: oy + 150 });
    }
    if (col === 0) {
      path(ox + 60, oy + 150, ox + 150, oy + 150);
      if (row === 0) {
        part({ kind: "vsource", name: "V1", x: 60, y: 180, wave: { type: "pulse", v1: 0, v2: { supply: "default" }, delay: 0, rise: 100e-12, fall: 100e-12, width: 2e-9, period: 4e-9 } });
        part({ kind: "gnd", x: 60, y: 210 });
      } else part({ kind: "label", name: `r${row}`, x: ox + 60, y: oy + 150 });
    }
  }
  return { id: "cbig", name: "big", parts: ps, wires: ws, sim: { ...defaultSim(), stop: 4e-9 } };
}

export function projectOf(pdk: Pdk, cell: Cell): Project {
  return { format: "latchworks.project/0", name: "scale", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
}

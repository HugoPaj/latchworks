// Export to xschem (.sch / .sym) so work can continue in the standard open-source flow.
//
// Connections are exported by name: every pin gets a net label instead of drawn wires.
// xschem's symbols have different pin positions from ours, so this is the form that is
// guaranteed to netlist identically; it is not meant to look like the original drawing.

import { evalExpr, fmt } from "../../../core/expr.ts";
import { resolveValue } from "../../../core/netlist.ts";
import { connectivity } from "./connectivity.ts";
import { usedCells } from "./circuit.ts";
import { cellPorts, deviceKind, localPins, supplyNetName, type Env } from "./symbols.ts";
import type { Cell, Part } from "./types.ts";

const HEADER = "v {xschem version=3.4.5 file_version=1.2}\nG {}\nK {}\nV {}\nS {}\nE {}\n";
const SCALE = 3;

/** Pin positions of the standard xschem symbols, unrotated. */
const XS_PINS: Record<string, Record<string, [number, number]>> = {
  nmos: { d: [20, -30], g: [-20, 0], s: [20, 30], b: [20, 0] },
  pmos: { d: [20, 30], g: [-20, 0], s: [20, -30], b: [20, 0] },
  vsource: { p: [0, -30], n: [0, 30] },
};

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

function cellSch(cell: Cell, env: Env, top: boolean): string {
  const { pdk, project } = env;
  const conn = connectivity(cell, env);
  const netOf = (part: Part, pin: string) => conn.byPin.get(`${part.id}.${pin}`)?.name ?? `nc_${part.name}_${pin}`;
  const out: string[] = [HEADER.trimEnd()];
  let n = 0;
  const label = (x: number, y: number, net: string) => out.push(`C {devices/lab_pin.sym} ${x} ${y} 0 0 {name=l${++n} lab=${net === "0" ? "GND" : net}}`);

  for (const part of cell.parts) {
    const x = part.x * SCALE;
    const y = part.y * SCALE;
    if (part.kind === "device") {
      const dev = pdk.devices.find((d) => d.id === part.device);
      const map = dev && pdk.xschem?.devices[dev.id];
      if (!dev || !map) continue;
      const params: Record<string, number> = {};
      for (const [k, def] of Object.entries(dev.params)) params[k] = part.params?.[k] ?? def.default;
      const attrs = map.attrs.replace(/\{([^}]+)\}/g, (_, body: string) => fmt(evalExpr(body, params)));
      out.push(`C {${map.symbol}} ${x} ${y} 0 0 {name=${part.name}\n${attrs}}`);
      for (const [pin, [px, py]] of Object.entries(XS_PINS[deviceKind(part, pdk)])) label(x + px, y + py, netOf(part, pin));
    } else if (part.kind === "vsource" && top) {
      const w = part.wave ?? { type: "dc" as const, v: 0 };
      const value =
        w.type === "dc"
          ? fmt(resolveValue(w.v, pdk))
          : `"pulse(${[resolveValue(w.v1, pdk), resolveValue(w.v2, pdk), w.delay, w.rise, w.fall, w.width, w.period].map(fmt).join(" ")})"`;
      out.push(`C {devices/vsource.sym} ${x} ${y} 0 0 {name=${part.name} value=${value} savecurrent=false}`);
      for (const [pin, [px, py]] of Object.entries(XS_PINS.vsource)) label(x + px, y + py, netOf(part, pin));
    } else if (part.kind === "pin" && part.name) {
      out.push(`C {devices/${part.dir === "out" ? "opin" : "ipin"}.sym} ${x} ${y} 0 0 {name=p${++n} lab=${part.name}}`);
    } else if (part.kind === "block") {
      const child = project.cells.find((c) => c.id === part.cell);
      if (!child) continue;
      out.push(`C {${child.name}.sym} ${x} ${y} 0 0 {name=${part.name.toLowerCase()}}`);
      for (const p of localPins({ ...part, rot: 0, flip: false }, env)) label(x + p.x, y + p.y, netOf(part, p.name));
    }
  }

  if (top) {
    // Supplies that Latchworks provides automatically become explicit sources.
    const supplies = new Set<string>();
    for (const c of [cell, ...usedCells(cell, env)]) for (const p of c.parts) if (p.kind === "vdd") supplies.add(!p.supply || p.supply === "default" ? pdk.defaultSupply : p.supply);
    const maxY = Math.max(0, ...cell.parts.map((p) => p.y)) * SCALE + 200;
    let i = 0;
    for (const key of supplies) {
      const x = i++ * 160;
      out.push(`C {devices/vsource.sym} ${x} ${maxY} 0 0 {name=Vsupply_${key} value=${pdk.supplies[key].nominal} savecurrent=false}`);
      label(x, maxY - 30, supplyNetName(key, pdk));
      label(x, maxY + 30, "0");
    }
    const corner = (pdk.xschem?.cornerCode ?? "").replaceAll("{corner}", project.corner);
    const analyses = [cell.sim.op ? ".op" : "", cell.sim.tran ? `.tran ${fmt(cell.sim.step)} ${fmt(cell.sim.stop)}` : ""].filter(Boolean).join("\n");
    out.push(`C {devices/code_shown.sym} ${i * 160 + 200} ${maxY - 60} 0 0 {name=SIMULATION only_toplevel=true value="${esc(`${corner}\n${analyses}\n.save all`)}"}`);
  }
  return out.join("\n") + "\n";
}

function cellSym(cell: Cell, env: Env): string {
  const pins = localPins({ id: "", kind: "block", cell: cell.id, x: 0, y: 0, rot: 0, flip: false, name: "" }, env);
  const ports = cellPorts(cell);
  const h = Math.max(...pins.map((p) => Math.abs(p.y)), 0) * 2 + 40;
  const out = [
    "v {xschem version=3.4.5 file_version=1.2}",
    'K {type=subcircuit\nformat="@name @pinlist @symname"\ntemplate="name=x1"}',
    "G {}\nV {}\nS {}\nE {}",
    `L 4 -40 ${-h / 2} 40 ${-h / 2} {}`,
    `L 4 -40 ${h / 2} 40 ${h / 2} {}`,
    `L 4 -40 ${-h / 2} -40 ${h / 2} {}`,
    `L 4 40 ${-h / 2} 40 ${h / 2} {}`,
    `T {@symname} -36 ${-h / 2 - 22} 0 0 0.3 0.3 {}`,
    `T {@name} -36 ${h / 2 + 4} 0 0 0.2 0.2 {}`,
  ];
  // Pins in port order, which is the order of the subcircuit's nodes.
  for (const port of ports) {
    const p = pins.find((x) => x.name === port.name)!;
    const left = p.x < 0;
    out.push(`L 4 ${p.x} ${p.y} ${left ? -40 : 40} ${p.y} {}`);
    out.push(`B 5 ${p.x - 2.5} ${p.y - 2.5} ${p.x + 2.5} ${p.y + 2.5} {name=${port.name} dir=${port.dir}}`);
    out.push(`T {${port.name}} ${left ? -35 : 35} ${p.y - 5} 0 ${left ? 0 : 1} 0.2 0.2 {}`);
  }
  return out.join("\n") + "\n";
}

/** File name -> contents for the given top cell and every block below it. */
export function exportXschem(top: Cell, env: Env): Record<string, string> {
  const files: Record<string, string> = {};
  for (const child of usedCells(top, env)) {
    files[`${child.name}.sch`] = cellSch(child, env, false);
    files[`${child.name}.sym`] = cellSym(child, env);
  }
  files[`${top.name}.sch`] = cellSch(top, env, true);
  if (cellPorts(top).length) files[`${top.name}.sym`] = cellSym(top, env);
  return files;
}

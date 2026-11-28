// Schematic cell -> PDK-agnostic circuit for the netlister, including blocks as subcircuits.

import type { BlockInstance, Circuit, DeviceInstance, Instance, PassiveInstance, SourceInstance, Subcircuit, Value } from "../../../core/netlist.ts";
import { toAnalyses } from "./analyses.ts";
import { connectivity, type Connectivity } from "./connectivity.ts";
import { cellPorts, PASSIVE_DEFAULT, supplyNetName, type Env } from "./symbols.ts";
import { isSource, type Cell, type Volt } from "./types.ts";

const value = (v: Volt): Value => v;

/** Cells used (directly or indirectly) by `cell`, deepest first. Throws on a loop. */
export function usedCells(cell: Cell, env: Env, trail: string[] = []): Cell[] {
  if (trail.includes(cell.id)) throw new Error(`Block "${cell.name}" contains itself.`);
  const out: Cell[] = [];
  for (const part of cell.parts) {
    if (part.kind !== "block") continue;
    const child = env.project.cells.find((c) => c.id === part.cell);
    if (!child) throw new Error(`${part.name} refers to a block that no longer exists.`);
    for (const c of [...usedCells(child, env, [...trail, cell.id]), child]) if (!out.includes(c)) out.push(c);
  }
  return out;
}

function instances(cell: Cell, env: Env, conn: Connectivity, withSources: boolean): Instance[] {
  const netOf = (partId: string, pin: string) => conn.byPin.get(`${partId}.${pin}`)?.name ?? `nc_${partId}_${pin}`;
  const out: Instance[] = [];
  for (const part of cell.parts) {
    if (part.kind === "device") {
      const dev = env.pdk.devices.find((d) => d.id === part.device);
      if (!dev) throw new Error(`${part.name} uses a device that ${env.pdk.manifest.name} does not have.`);
      const inst: DeviceInstance = { id: part.name, device: dev.id, conn: {}, params: part.params };
      for (const pin of dev.pins) inst.conn[pin.name] = netOf(part.id, pin.name);
      out.push(inst);
    } else if (isSource(part.kind) && withSources) {
      const w = part.wave ?? { type: "dc", v: 0 };
      const inst: SourceInstance = { id: part.name, source: part.kind === "isource" ? "current" : "voltage", conn: { p: netOf(part.id, "p"), n: netOf(part.id, "n") } };
      if (w.type === "dc") inst.dc = value(w.v);
      else if (w.type === "pulse") inst.pulse = { v1: value(w.v1), v2: value(w.v2), delay: w.delay, rise: w.rise, fall: w.fall, width: w.width, period: w.period };
      else if (w.type === "sine") inst.sine = { offset: value(w.offset), amplitude: w.amplitude, freq: w.freq, delay: w.delay, damping: w.damping, phase: w.phase };
      else inst.pwl = w.points;
      if (part.ac && part.ac.mag !== 0) inst.ac = { mag: part.ac.mag, phase: part.ac.phase };
      out.push(inst);
    } else if (part.kind === "res" || part.kind === "cap" || part.kind === "ind") {
      const inst: PassiveInstance = {
        id: part.name,
        passive: part.kind === "res" ? "r" : part.kind === "cap" ? "c" : "l",
        conn: { p: netOf(part.id, "p"), n: netOf(part.id, "n") },
        value: part.value ?? PASSIVE_DEFAULT[part.kind],
      };
      out.push(inst);
    } else if (part.kind === "block") {
      const child = env.project.cells.find((c) => c.id === part.cell)!;
      const inst: BlockInstance = { id: part.name, block: subcktName(child), nets: cellPorts(child).map((p) => netOf(part.id, p.name)) };
      out.push(inst);
    }
  }
  return out;
}

const subcktName = (cell: Cell) => `cell_${cell.name.toLowerCase().replace(/[^a-z0-9_]+/g, "_")}`;

export function toCircuit(cell: Cell, env: Env): { circuit: Circuit; conn: Connectivity } {
  const conn = connectivity(cell, env);
  const children = usedCells(cell, env);
  const subcircuits: Subcircuit[] = children.map((child) => ({
    name: subcktName(child),
    ports: cellPorts(child).map((p) => p.name),
    // Test sources drawn inside a block are left out when it is used elsewhere.
    instances: instances(child, env, connectivity(child, env), false) as Subcircuit["instances"],
  }));

  // Every VDD symbol, at any depth, gets its supply from one automatic source.
  const supplies = new Set<string>();
  for (const c of [cell, ...children]) {
    for (const p of c.parts) if (p.kind === "vdd") supplies.add(!p.supply || p.supply === "default" ? env.pdk.defaultSupply : p.supply);
  }
  const top = instances(cell, env, conn, true);
  for (const key of supplies) {
    top.push({ id: `supply_${key}`, source: "voltage", conn: { p: supplyNetName(key, env.pdk), n: "0" }, dc: { supply: key } });
  }

  const { analyses, options, acInput } = toAnalyses(cell.sim);
  // The AC analysis puts a 1 V small-signal stimulus on its input source, unless the
  // source already carries one of its own.
  const stimulated = acInput ? top.map((i) => ("source" in i && i.id === acInput && !i.ac ? { ...i, ac: { mag: 1, phase: 0 } } : i)) : top;

  return {
    conn,
    circuit: {
      format: "latchworks.circuit/0",
      name: cell.name,
      ground: "0",
      globals: [...supplies].map((k) => supplyNetName(k, env.pdk)),
      subcircuits,
      instances: stimulated,
      analyses,
      ...(options ? { options } : {}),
    },
  };
}

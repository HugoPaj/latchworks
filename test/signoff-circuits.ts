// Circuits of a package's signed-off devices, shared by the sign-off engine tests and the fill test.

import { inverterCell } from "../app/src/model/examples.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Project } from "../core/model/types.ts";
import type { Circuit, DeviceInstance } from "../core/netlist.ts";
import type { Pdk } from "../core/pdk.ts";

/** The non-transistor devices a package marks sign-off clean. */
export function signoffPassives(pdk: Pdk) {
  return pdk.devices.filter((d) => d.kind !== "nmos" && d.kind !== "pmos" && pdk.layout?.devices?.[d.id]?.signoff);
}

/**
 * A circuit of the given devices in a chain from `from` to `to`; a substrate pin (and a foundry
 * cell's pin that is the substrate, like a vertical PNP's collector) goes to ground.
 */
export function chain(pdk: Pdk, devices: Pdk["devices"], from: string, to: string, params: Record<string, number> = {}): Circuit["instances"] {
  return devices.map((d, i) => {
    const junction = pdk.layout?.devices?.[d.id]?.junction;
    const cellId = pdk.layout?.devices?.[d.id]?.cell;
    const substrate = new Set((cellId ? pdk.layout?.cells?.[cellId]?.pins ?? [] : []).filter((p) => p.substrate).map((p) => p.name));
    const ends = [i === 0 ? from : `n${i}`, i === devices.length - 1 ? to : `n${i + 1}`];
    const conn: Record<string, string> = {};
    for (const p of d.pins) {
      if (p.role === "substrate" || p.role === "bulk" || substrate.has(p.name)) conn[p.name] = "0";
      else if (junction?.other === "substrate" && p.role !== junction.terminal) conn[p.name] = "0";
      else if (junction?.other === "wellBeside" && p.role === "anode") conn[p.name] = "0"; // the anode is the substrate
      else conn[p.name] = ends.shift() ?? "0";
    }
    return { id: `X${i + 1}`, device: d.id, conn, params: { ...provenParams(pdk, d), ...params } };
  });
}

/** For a device signed off except at some values (`signoffExcept`), the first offered value of each such parameter that is proven. */
export function provenParams(pdk: Pdk, d: Pdk["devices"][number]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, e] of Object.entries(pdk.layout?.devices?.[d.id]?.signoffExcept ?? {})) {
    const v = (d.params[k]?.choices ?? []).find((c) => !e.values.includes(c));
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** The transistors a package marks sign-off clean other than its default pair. */
export function signoffTransistors(pdk: Pdk) {
  return pdk.devices.filter((d) => (d.kind === "nmos" || d.kind === "pmos") && d.id !== pdk.defaultDevices.nmos && d.id !== pdk.defaultDevices.pmos && pdk.layout?.devices?.[d.id]?.signoff);
}

/**
 * The package's inverter with every signed-off device beside it: the passives in a chain from its
 * output, each other transistor driven by its output with source and body on its rail. For a check
 * of the whole set at once (fill beside every device); LVS of passives whose options differ
 * (`lvsVariables`) needs them in groups instead.
 */
export function everySignedOffBeside(pdk: Pdk): { circuit: Circuit; devices: string[] } {
  const cell = inverterCell(pdk);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  const inv = toCircuit(cell, { pdk, project }).circuit;
  const pin = (devId: string, role: string) => pdk.devices.find((d) => d.id === devId)!.pins.find((p) => p.role === role)!.name;
  const of = (id: string) => inv.instances.find((x): x is DeviceInstance => "device" in x && x.device === id)!;
  const n = of(pdk.defaultDevices.nmos), p = of(pdk.defaultDevices.pmos);
  const out = n.conn[pin(n.device, "drain")], vdd = p.conn[pin(p.device, "source")];
  const passives = signoffPassives(pdk), mos = signoffTransistors(pdk);
  const fets = mos.map((d, i): Circuit["instances"][number] => {
    const conn: Record<string, string> = {};
    for (const q of d.pins) conn[q.name] = q.role === "drain" ? `t${i + 1}` : q.role === "gate" ? out : d.kind === "nmos" ? "0" : vdd;
    return { id: `XM${i + 1}`, device: d.id, conn, params: { m: 1 } };
  });
  const instances = [...inv.instances, ...(passives.length ? chain(pdk, passives, out, "tail") : []), ...fets];
  return { circuit: { ...inv, name: "beside", instances }, devices: [...passives, ...mos].map((d) => d.id) };
}

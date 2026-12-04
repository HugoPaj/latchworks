// Circuits the layout modgen, constraint and ECO tests share: transistors, resistors and MIM
// capacitors of each PDK package's own devices, wired by hand. No simulator needed.

import type { Circuit, DeviceInstance } from "../core/netlist.ts";
import type { Pdk, PdkDevice } from "../core/pdk.ts";
import { fingerKey, pinOfRole } from "../core/layout.ts";

export const dev = (pdk: Pdk, kind: "nmos" | "pmos") => pdk.devices.find((d) => d.id === pdk.defaultDevices[kind])!;

/** A drawable resistor and MIM capacitor the package signs off (drawn from rules, not a fixed cell). */
export function passives(pdk: Pdk): { res: PdkDevice; cap: PdkDevice | undefined } {
  // A plain poly resistor (the generator folds, matches and draws dummies of those): not a fixed
  // cell, and neither slot contacts nor a diffusion or well body.
  const ok = (d: PdkDevice) => { const l = pdk.layout?.devices?.[d.id]; return !!l?.signoff && !l.cell && !l.contactSlot && !l.diffusionBody; };
  const res = pdk.devices.find((d) => d.kind === "resistor" && ok(d) && d.pins.length === 3) ?? pdk.devices.find((d) => d.kind === "resistor" && ok(d))!;
  const cap = pdk.devices.find((d) => d.kind === "capacitor" && ok(d) && !!pdk.layout?.devices?.[d.id]?.mim);
  return { res, cap };
}

/** A MOS instance: nets by role, size in µm, `nf` fingers. */
export function mos(pdk: Pdk, id: string, kind: "nmos" | "pmos", nets: { d: string; g: string; s: string; b: string }, w = 2, l?: number, nf = 1): DeviceInstance {
  const d = dev(pdk, kind);
  const conn: Record<string, string> = {};
  conn[pinOfRole(d, "drain")!] = nets.d;
  conn[pinOfRole(d, "gate")!] = nets.g;
  conn[pinOfRole(d, "source")!] = nets.s;
  conn[pinOfRole(d, "bulk")!] = nets.b;
  const fk = fingerKey(d);
  const params: Record<string, number> = { w, l: l ?? d.params.l.default };
  if (fk) params[fk] = nf;
  return { id, device: d.id, conn, params };
}

export function twoTerminal(d: PdkDevice, id: string, plus: string, minus: string, sub: string, w: number, l: number, m = 1): DeviceInstance {
  const conn: Record<string, string> = { [pinOfRole(d, "plus")!]: plus, [pinOfRole(d, "minus")!]: minus };
  const s = pinOfRole(d, "substrate");
  if (s) conn[s] = sub;
  return { id, device: d.id, conn, params: { w, l, ...(m > 1 ? { m } : {}) } };
}

export function circuitOf(_pdk: Pdk, name: string, instances: DeviceInstance[], ports?: string[]): Circuit {
  return { format: "latchworks.circuit/0", name, ground: "0", globals: ["vdd"], instances, analyses: [], ...(ports ? { ports } : {}) };
}

/** A five-transistor OTA: NMOS diff pair M1/M2 on a tail M5, PMOS mirror load M3/M4. */
export function ota(pdk: Pdk): Circuit {
  const vdd = "vdd";
  return circuitOf(pdk, "ota", [
    mos(pdk, "M1", "nmos", { d: "x", g: "inp", s: "tail", b: "0" }, 2, undefined, 2),
    mos(pdk, "M2", "nmos", { d: "out", g: "inn", s: "tail", b: "0" }, 2, undefined, 2),
    mos(pdk, "M3", "pmos", { d: "x", g: "x", s: vdd, b: vdd }, 2, undefined, 2),
    mos(pdk, "M4", "pmos", { d: "out", g: "x", s: vdd, b: vdd }, 2, undefined, 2),
    mos(pdk, "M5", "nmos", { d: "tail", g: "bias", s: "0", b: "0" }, 2, undefined, 2),
  ], ["inp", "inn", "out", "bias", vdd, "0"]);
}

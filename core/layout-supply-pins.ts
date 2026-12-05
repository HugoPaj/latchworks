// Supply and ground pins: the supply nets a circuit's devices use, and pinning each of them
// on metal already drawn on that net (how generated and older saved layouts get them).
// Pure; nothing here names a specific PDK.

import type { Circuit } from "./netlist.ts";
import type { Box, LayerName, LayoutCell, LayoutRect } from "./layout-types.ts";

/**
 * The supply and ground nets of a circuit that its devices use: its global nets (the supply
 * symbols) and its ground. A generated layout always brings these out as pins.
 */
export function supplyNets(circuit: Pick<Circuit, "instances" | "globals" | "ground" | "subcircuits">): string[] {
  const used = devicesNets(circuit, circuit.instances);
  return [...new Set([...(circuit.globals ?? []), circuit.ground ?? "0"])].filter((n) => n && used.has(n));
}

/**
 * The nets the devices of `instances` use, and those of every block below them (a global such as
 * the supply reaches a block's devices without being one of its ports).
 */
export function devicesNets(circuit: Pick<Circuit, "subcircuits">, instances: Circuit["instances"], trail: string[] = []): Set<string> {
  const used = new Set<string>();
  const subs = new Map((circuit.subcircuits ?? []).map((sc) => [sc.name, sc]));
  for (const i of instances) {
    if ("device" in i) for (const n of Object.values(i.conn)) used.add(n);
    else if ("block" in i) {
      const sub = subs.get(i.block);
      if (!sub || trail.includes(sub.name) || trail.length > 16) continue;
      for (const n of devicesNets(circuit, sub.instances, [...trail, sub.name])) used.add(n);
    }
  }
  return used;
}

const PIN_ROLES: (LayoutRect["role"] | undefined)[] = ["rail", "route", "strap", "bus", "riser", "user", undefined];

/**
 * Makes each of `nets` a pin of the layout where it is not one yet, on metal already drawn on
 * that net (a rail first, else the widest wire), and adds it to the ports. Nothing is moved,
 * redrawn or removed, so hand edits survive: this is how a saved layout from before supply pins
 * gets them. `missing` lists the nets with no metal of their own in this cell to pin.
 */
export function addSupplyPins(layout: LayoutCell, nets: string[]): { layout: LayoutCell; added: string[]; missing: string[] } {
  const added: string[] = [];
  const missing: string[] = [];
  const pins = [...layout.pins];
  const ports = [...layout.ports];
  const metal = (l: LayerName) => /^(MET\d|TOPMETAL\d)$/.test(l);
  const area = (b: Box) => (b.x2 - b.x1) * (b.y2 - b.y1);
  for (const net of nets) {
    if (pins.some((p) => p.net === net)) {
      if (!ports.includes(net)) ports.push(net);
      continue;
    }
    const on = layout.shapes.filter((s) => s.net === net && metal(s.layer) && PIN_ROLES.includes(s.role));
    if (!on.length) {
      missing.push(net);
      continue;
    }
    const best = on.reduce((a, b) => (PIN_ROLES.indexOf(b.role) < PIN_ROLES.indexOf(a.role) || (b.role === a.role && area(b) > area(a)) ? b : a));
    pins.push({ name: net, net, layer: best.layer, x1: best.x1, y1: best.y1, x2: best.x2, y2: best.y2 });
    if (!ports.includes(net)) ports.push(net);
    added.push(net);
  }
  return { layout: added.length || ports.length !== layout.ports.length ? { ...layout, pins, ports } : layout, added, missing };
}

// Works out the nets of a cell from its geometry: which pins and wires touch.

import { partPins, supplyNetName, type Env } from "./symbols.ts";
import { cleanName, type Cell, type Part } from "./types.ts";

export interface NetPin {
  part: Part;
  pin: string;
  x: number;
  y: number;
}

export interface Net {
  name: string;
  /** True when the name comes from ground, a supply, a pin or a label. */
  named: boolean;
  isGround: boolean;
  /** Key of the PDK supply, if a VDD symbol sits on this net. */
  supply: string | null;
  pins: NetPin[];
  wires: string[];
  /** Different names that ended up on the same net (a short or a naming clash). */
  clashes: string[];
}

export interface Connectivity {
  nets: Net[];
  /** `${partId}.${pin}` -> net */
  byPin: Map<string, Net>;
  byWire: Map<string, Net>;
  byName: Map<string, Net>;
  /** Wire ends that touch nothing. */
  dangling: { wire: string; x: number; y: number }[];
}

const key = (x: number, y: number) => `${x},${y}`;

function onSegment(px: number, py: number, w: { x1: number; y1: number; x2: number; y2: number }): boolean {
  if (w.x1 === w.x2) return px === w.x1 && py >= Math.min(w.y1, w.y2) && py <= Math.max(w.y1, w.y2);
  if (w.y1 === w.y2) return py === w.y1 && px >= Math.min(w.x1, w.x2) && px <= Math.max(w.x1, w.x2);
  return false;
}

export function connectivity(cell: Cell, env: Env): Connectivity {
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let c = k;
    while (parent.get(c) !== r) {
      const next = parent.get(c)!;
      parent.set(c, r);
      c = next;
    }
    return r;
  };
  const add = (k: string) => {
    if (!parent.has(k)) parent.set(k, k);
  };
  const union = (a: string, b: string) => {
    add(a);
    add(b);
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  const pins: NetPin[] = [];
  for (const part of cell.parts) {
    for (const p of partPins(part, env)) {
      pins.push({ part, pin: p.name, x: p.x, y: p.y });
      add(key(p.x, p.y));
    }
  }
  for (const w of cell.wires) union(key(w.x1, w.y1), key(w.x2, w.y2));
  // A pin or a wire end lying on another wire joins it (T junction).
  const points = [...pins.map((p) => [p.x, p.y]), ...cell.wires.flatMap((w) => [[w.x1, w.y1], [w.x2, w.y2]])];
  for (const [px, py] of points) {
    for (const w of cell.wires) if (onSegment(px, py, w)) union(key(px, py), key(w.x1, w.y1));
  }

  // Names: same name means same net, even when not drawn connected.
  const nameOf = (p: NetPin): { name: string; ground?: boolean; supply?: string } | null => {
    if (p.part.kind === "gnd") return { name: "0", ground: true };
    if (p.part.kind === "vdd") return { name: supplyNetName(p.part.supply, env.pdk), supply: p.part.supply ?? env.pdk.defaultSupply };
    if (p.part.kind === "pin" || p.part.kind === "label") {
      const n = cleanName(p.part.name);
      if (!n) return null;
      if (n === "gnd" || n === "0" || n === "vss") return { name: "0", ground: true };
      return { name: n };
    }
    return null;
  };
  const firstByName = new Map<string, string>();
  for (const p of pins) {
    const n = nameOf(p);
    if (!n) continue;
    const k = key(p.x, p.y);
    const first = firstByName.get(n.name);
    if (first) union(first, k);
    else firstByName.set(n.name, k);
  }

  const groups = new Map<string, Net>();
  const netAt = (k: string): Net => {
    const r = find(k);
    let net = groups.get(r);
    if (!net) {
      net = { name: "", named: false, isGround: false, supply: null, pins: [], wires: [], clashes: [] };
      groups.set(r, net);
    }
    return net;
  };
  const byPin = new Map<string, Net>();
  const byWire = new Map<string, Net>();
  for (const p of pins) {
    const net = netAt(key(p.x, p.y));
    net.pins.push(p);
    byPin.set(`${p.part.id}.${p.pin}`, net);
  }
  for (const w of cell.wires) {
    const net = netAt(key(w.x1, w.y1));
    net.wires.push(w.id);
    byWire.set(w.id, net);
  }

  // Ground wins, then supplies, then pins, then labels.
  const rank = (p: NetPin) => (p.part.kind === "gnd" ? 0 : p.part.kind === "vdd" ? 1 : p.part.kind === "pin" ? 2 : 3);
  const nets = [...groups.values()];
  for (const net of nets) {
    const names = net.pins
      .map((p) => ({ p, n: nameOf(p) }))
      .filter((x) => x.n)
      .sort((a, b) => rank(a.p) - rank(b.p));
    if (names.length) {
      net.name = names[0].n!.name;
      net.named = true;
      net.isGround = names.some((x) => x.n!.ground);
      net.supply = names.find((x) => x.n!.supply)?.n!.supply ?? null;
      net.clashes = [...new Set(names.map((x) => x.n!.name))].filter((n) => n !== net.name);
    }
  }
  // Automatic names, stable for a given drawing: ordered by top-left-most point.
  const used = new Set(nets.filter((n) => n.named).map((n) => n.name));
  const anchor = (net: Net) => {
    const pts = net.pins.map((p) => [p.y, p.x]);
    for (const id of net.wires) {
      const w = cell.wires.find((x) => x.id === id)!;
      pts.push([w.y1, w.x1], [w.y2, w.x2]);
    }
    pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return pts[0] ?? [0, 0];
  };
  const unnamed = nets.filter((n) => !n.named).sort((a, b) => anchor(a)[0] - anchor(b)[0] || anchor(a)[1] - anchor(b)[1]);
  let i = 1;
  for (const net of unnamed) {
    while (used.has(`n${i}`)) i++;
    net.name = `n${i}`;
    used.add(net.name);
  }

  const dangling: Connectivity["dangling"] = [];
  for (const w of cell.wires) {
    for (const [x, y] of [[w.x1, w.y1], [w.x2, w.y2]]) {
      const touchesPin = pins.some((p) => p.x === x && p.y === y);
      const touchesWire = cell.wires.some((o) => o.id !== w.id && onSegment(x, y, o));
      if (!touchesPin && !touchesWire) dangling.push({ wire: w.id, x, y });
    }
  }

  return { nets, byPin, byWire, byName: new Map(nets.map((n) => [n.name, n])), dangling };
}

/** Points where three or more wire ends / pins meet, drawn as junction dots. */
export function junctions(cell: Cell): { x: number; y: number }[] {
  const count = new Map<string, number>();
  for (const w of cell.wires) {
    for (const k of [key(w.x1, w.y1), key(w.x2, w.y2)]) count.set(k, (count.get(k) ?? 0) + 1);
  }
  const out: { x: number; y: number }[] = [];
  for (const [k, n] of count) {
    const [x, y] = k.split(",").map(Number);
    const through = cell.wires.filter((w) => onSegment(x, y, w) && !(w.x1 === x && w.y1 === y) && !(w.x2 === x && w.y2 === y)).length;
    if (n + through * 2 >= 3) out.push({ x, y });
  }
  return out;
}

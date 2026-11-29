// Works out the nets of a cell from its geometry: which pins and wires touch.

import { expandBusExpr } from "../../../core/bus.ts";
import { partPins, supplyNetName, type Env } from "./symbols.ts";
import { cleanNetName, type Cell, type Part } from "./types.ts";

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
  /** Bus width (1 for scalar nets, >1 for buses like data[7:0]). */
  width: number;
  /** Expanded scalar bit names (e.g. ["data[1]", "data[0]"]). */
  bits: string[];
  /** True when a no-connect (×) marker is placed on this net. */
  noConnect: boolean;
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

type Seg = { id: string; x1: number; y1: number; x2: number; y2: number };

/**
 * Wires bucketed by the row or column they run along, so "which wires pass through this
 * point" looks at a handful of wires instead of all of them. A wire passes through a point
 * when it is horizontal or vertical and the point lies on it, ends included.
 */
function wireIndex(wires: Seg[]): (px: number, py: number, each: (w: Seg) => void) => void {
  // A bucket is one row (or column) cut into stretches of SPAN, so a long row shared by
  // many wires is not scanned end to end. A wire is listed in every stretch it crosses.
  const SPAN = 256;
  const vertical = new Map<number, Map<number, Seg[]>>();
  const horizontal = new Map<number, Map<number, Seg[]>>();
  const put = (map: Map<number, Map<number, Seg[]>>, line: number, a: number, b: number, w: Seg) => {
    let row = map.get(line);
    if (!row) map.set(line, (row = new Map()));
    for (let c = Math.floor(Math.min(a, b) / SPAN); c <= Math.floor(Math.max(a, b) / SPAN); c++) {
      const list = row.get(c);
      if (list) list.push(w);
      else row.set(c, [w]);
    }
  };
  for (const w of wires) {
    if (w.x1 === w.x2) put(vertical, w.x1, w.y1, w.y2, w);
    else if (w.y1 === w.y2) put(horizontal, w.y1, w.x1, w.x2, w);
  }
  return (px, py, each) => {
    const v = vertical.get(px)?.get(Math.floor(py / SPAN));
    if (v) for (const w of v) if (py >= Math.min(w.y1, w.y2) && py <= Math.max(w.y1, w.y2)) each(w);
    const h = horizontal.get(py)?.get(Math.floor(px / SPAN));
    if (h) for (const w of h) if (px >= Math.min(w.x1, w.x2) && px <= Math.max(w.x1, w.x2)) each(w);
  };
}

export function connectivity(cell: Cell, env: Env): Connectivity {
  // Union-find over the points of the drawing. Points get small integer ids, so the
  // bookkeeping below is array reads instead of string lookups.
  const columns = new Map<number, Map<number, number>>();
  const parent: number[] = [];
  const node = (x: number, y: number): number => {
    let column = columns.get(x);
    if (!column) columns.set(x, (column = new Map()));
    let id = column.get(y);
    if (id === undefined) {
      id = parent.length;
      parent.push(id);
      column.set(y, id);
    }
    return id;
  };
  const find = (k: number): number => {
    let r = k;
    while (parent[r] !== r) r = parent[r];
    let c = k;
    while (parent[c] !== r) {
      const next = parent[c];
      parent[c] = r;
      c = next;
    }
    return r;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  const pins: NetPin[] = [];
  for (const part of cell.parts) {
    for (const p of partPins(part, env)) {
      pins.push({ part, pin: p.name, x: p.x, y: p.y });
      node(p.x, p.y);
    }
  }
  for (const w of cell.wires) union(node(w.x1, w.y1), node(w.x2, w.y2));
  // A pin or a wire end lying on another wire joins it (T junction).
  const wiresAt = wireIndex(cell.wires);
  const points = [...pins.map((p) => [p.x, p.y]), ...cell.wires.flatMap((w) => [[w.x1, w.y1], [w.x2, w.y2]])];
  for (const [px, py] of points) {
    wiresAt(px, py, (w) => union(node(px, py), node(w.x1, w.y1)));
  }

  // Explicit ground pins (e.g. a block pin named "vss" with dir="ground") stay as local port
  // nets instead of forcing the net to global node 0.
  const explicitGroundPins = new Set(
    cell.parts
      .filter((p) => p.kind === "pin" && p.dir === "ground" && p.name)
      .map((p) => cleanNetName(p.name)),
  );

  // Names: same name means same net, even when not drawn connected.
  const nameOf = (p: NetPin): { name: string; ground?: boolean; supply?: string } | null => {
    if (p.part.kind === "gnd") return { name: "0", ground: true };
    if (p.part.kind === "vdd") return { name: supplyNetName(p.part.supply, env.pdk), supply: p.part.supply ?? env.pdk.defaultSupply };
    if (p.part.kind === "pin" || p.part.kind === "label") {
      const n = cleanNetName(p.part.name);
      if (!n) return null;
      if (p.part.kind === "pin" && (p.part.dir === "power" || p.part.dir === "ground")) {
        return { name: n };
      }
      if ((n === "gnd" || n === "0" || n === "vss") && !explicitGroundPins.has(n)) return { name: "0", ground: true };
      return { name: n };
    }
    return null;
  };
  const firstByName = new Map<string, number>();
  for (const p of pins) {
    const n = nameOf(p);
    if (!n) continue;
    const k = node(p.x, p.y);
    const first = firstByName.get(n.name);
    if (first !== undefined) union(first, k);
    else firstByName.set(n.name, k);
  }

  const groups = new Map<number, Net>();
  const netAt = (k: number): Net => {
    const r = find(k);
    let net = groups.get(r);
    if (!net) {
      net = { name: "", named: false, isGround: false, supply: null, width: 1, bits: [], noConnect: false, pins: [], wires: [], clashes: [] };
      groups.set(r, net);
    }
    return net;
  };
  const byPin = new Map<string, Net>();
  const byWire = new Map<string, Net>();
  for (const p of pins) {
    const net = netAt(node(p.x, p.y));
    net.pins.push(p);
    if (p.part.kind === "noconn") net.noConnect = true;
    byPin.set(`${p.part.id}.${p.pin}`, net);
  }
  for (const w of cell.wires) {
    const net = netAt(node(w.x1, w.y1));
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
  const wireById = new Map(cell.wires.map((w) => [w.id, w]));
  const anchor = (net: Net) => {
    const pts = net.pins.map((p) => [p.y, p.x]);
    for (const id of net.wires) {
      const w = wireById.get(id)!;
      pts.push([w.y1, w.x1], [w.y2, w.x2]);
    }
    pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return pts[0] ?? [0, 0];
  };
  const anchors = new Map(nets.filter((n) => !n.named).map((n) => [n, anchor(n)]));
  const unnamed = [...anchors.keys()].sort((a, b) => anchors.get(a)![0] - anchors.get(b)![0] || anchors.get(a)![1] - anchors.get(b)![1]);
  let i = 1;
  for (const net of unnamed) {
    while (used.has(`n${i}`)) i++;
    net.name = `n${i}`;
    used.add(net.name);
  }
  for (const net of nets) {
    try {
      const bits = net.isGround ? ["0"] : expandBusExpr(net.name);
      net.bits = bits.length ? bits : [net.name];
      net.width = net.bits.length;
    } catch {
      net.bits = [net.name];
      net.width = 1;
    }
  }

  const pinAt = new Set(pins.map((p) => node(p.x, p.y)));
  const dangling: Connectivity["dangling"] = [];
  for (const w of cell.wires) {
    for (const [x, y] of [[w.x1, w.y1], [w.x2, w.y2]]) {
      const touchesPin = pinAt.has(node(x, y));
      let touchesWire = false;
      wiresAt(x, y, (o) => {
        if (o.id !== w.id) touchesWire = true;
      });
      if (!touchesPin && !touchesWire) dangling.push({ wire: w.id, x, y });
    }
  }

  return { nets, byPin, byWire, byName: new Map(nets.map((n) => [n.name, n])), dangling };
}

/** Points where three or more wire ends / pins meet, drawn as junction dots. */
export function junctions(cell: Cell): { x: number; y: number }[] {
  // Wire ends per point, in the order the points first appear.
  const count = new Map<string, { x: number; y: number; n: number }>();
  const end = (x: number, y: number) => {
    const k = key(x, y);
    const c = count.get(k);
    if (c) c.n++;
    else count.set(k, { x, y, n: 1 });
  };
  for (const w of cell.wires) {
    end(w.x1, w.y1);
    end(w.x2, w.y2);
  }
  const out: { x: number; y: number }[] = [];
  const wiresAt = wireIndex(cell.wires);
  for (const { x, y, n } of count.values()) {
    let through = 0;
    wiresAt(x, y, (w) => {
      if (!(w.x1 === x && w.y1 === y) && !(w.x2 === x && w.y2 === y)) through++;
    });
    if (n + through * 2 >= 3) out.push({ x, y });
  }
  return out;
}

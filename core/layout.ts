// Physical layout: a PDK-agnostic data model, a generic open-PDK layer stack with scalable
// (lambda-based) design rules, a generate-from-source PCell engine with an auto channel
// router, live DRC, geometric extraction and LVS, and GDSII export.
// Pure: runs in the UI, in Node and in Tauri. Nothing here names a specific PDK; sizes come
// from the PDK package (device parameters, smallest gate length) and the circuit.

import type { Circuit, DeviceInstance } from "./netlist.ts";
import { findDevice, type DeviceKind, type Pdk, type PdkDevice, type PinRole } from "./pdk.ts";
import { boxPoints, readGds, writeGds, type GdsCell, type GdsLibrary } from "./gds.ts";

// ---------- layers ----------

export type LayerName =
  | "NWELL" | "DIFF" | "POLY" | "NIMP" | "PIMP" | "CONT" | "MET1" | "VIA1" | "MET2" | "VIA2" | "MET3"
  | "MIM" | "RES" | "GUARD" | "DIODE" | "BJT" | "BOUNDARY";

export type LayerKind = "well" | "diff" | "poly" | "implant" | "cut" | "metal" | "marker";

export interface LayerDef {
  name: LayerName;
  label: string;
  kind: LayerKind;
  /** GDS layer / datatype of drawn shapes. */
  gds: { layer: number; datatype: number };
  /** Datatype of pin shapes and texttype of labels on this layer. */
  pinDatatype: number;
  textType: number;
  /** Display colour (CSS). */
  color: string;
  /** Typical parasitics: sheet resistance (ohm/sq), area cap (aF/um^2), fringe cap (aF/um), coupling cap (aF/um at min spacing). */
  sheetRes?: number;
  areaCap?: number;
  fringeCap?: number;
  couplingCap?: number;
  /** Cut layers: resistance per cut (ohm). */
  cutRes?: number;
}

/** A generic open-PDK layer stack. A PDK package can override the GDS numbers at export. */
export const LAYERS: LayerDef[] = [
  { name: "NWELL", label: "N-well", kind: "well", gds: { layer: 1, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#8fb3d9" },
  { name: "DIFF", label: "Diffusion", kind: "diff", gds: { layer: 2, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#3fae5a", sheetRes: 8, areaCap: 1000 },
  { name: "POLY", label: "Poly", kind: "poly", gds: { layer: 3, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#d6453d", sheetRes: 8, areaCap: 100, fringeCap: 40, couplingCap: 60 },
  { name: "NIMP", label: "N+ implant", kind: "implant", gds: { layer: 4, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#b9d47a" },
  { name: "PIMP", label: "P+ implant", kind: "implant", gds: { layer: 5, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#e2b26b" },
  { name: "CONT", label: "Contact", kind: "cut", gds: { layer: 6, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#1c1c1c", cutRes: 15 },
  { name: "MET1", label: "Metal 1", kind: "metal", gds: { layer: 7, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#4f7bd5", sheetRes: 0.125, areaCap: 30, fringeCap: 40, couplingCap: 80 },
  { name: "VIA1", label: "Via 1", kind: "cut", gds: { layer: 8, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#6b2fa0", cutRes: 5 },
  { name: "MET2", label: "Metal 2", kind: "metal", gds: { layer: 9, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#c34fd5", sheetRes: 0.125, areaCap: 17, fringeCap: 35, couplingCap: 80 },
  { name: "VIA2", label: "Via 2", kind: "cut", gds: { layer: 10, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#2f6ba0", cutRes: 4 },
  { name: "MET3", label: "Metal 3", kind: "metal", gds: { layer: 11, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#25a5a8", sheetRes: 0.05, areaCap: 12, fringeCap: 30, couplingCap: 80 },
  { name: "MIM", label: "MIM cap", kind: "marker", gds: { layer: 12, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#e07fb0" },
  { name: "RES", label: "Resistor marker", kind: "marker", gds: { layer: 13, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#f0d24a" },
  { name: "GUARD", label: "Guard ring marker", kind: "marker", gds: { layer: 14, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#9aa0a6" },
  { name: "DIODE", label: "Diode marker", kind: "marker", gds: { layer: 15, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#ff8f40" },
  { name: "BJT", label: "Bipolar marker", kind: "marker", gds: { layer: 16, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#a07850" },
  { name: "BOUNDARY", label: "Cell boundary", kind: "marker", gds: { layer: 235, datatype: 0 }, pinDatatype: 2, textType: 5, color: "#777777" },
];

export const LAYER: Record<LayerName, LayerDef> = Object.fromEntries(LAYERS.map((l) => [l.name, l])) as Record<LayerName, LayerDef>;

const CONDUCTORS: LayerName[] = ["NWELL", "DIFF", "POLY", "MET1", "MET2", "MET3"];
const ROUTING: LayerName[] = ["POLY", "MET1", "MET2", "MET3"];

// ---------- data model ----------

/** Coordinates are integer nanometres (1 database unit = 1 nm). */
export interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface LayoutRect extends Box {
  id: string;
  layer: LayerName;
  /** The net the generator meant this shape to carry (used for display, DRC and flightlines). */
  net?: string;
  /** The schematic device this shape belongs to. */
  device?: string;
  role?: "channel" | "sd" | "gate" | "bar" | "contact" | "strap" | "rail" | "bus" | "riser" | "tap" | "implant" | "well" | "guard" | "dummy" | "body" | "head" | "plate" | "route" | "via" | "marker" | "user" | "cell";
}

export interface LayoutLabel {
  text: string;
  layer: LayerName;
  x: number;
  y: number;
}

export interface LayoutPin extends Box {
  name: string;
  net: string;
  layer: LayerName;
}

/** Where a device terminal can be reached (the top of its riser). */
export interface LayoutTerminal {
  device: string;
  pin: string;
  net: string;
  x: number;
  y: number;
  layer: LayerName;
}

export interface LayoutDevice {
  id: string;
  kind: DeviceKind;
  /** PDK device id. */
  device: string;
  /** Total width and length in micrometres (resistor/cap/diode: body size). */
  w: number;
  l: number;
  fingers: number;
  m: number;
  /** Device pin name -> net. */
  nets: Record<string, string>;
  bbox: Box;
  /** Common-centroid / interdigitated partner. */
  matchedWith?: string;
  dummies?: boolean;
  guardRing?: boolean;
}

export interface LayoutCell {
  name: string;
  pdk: string;
  /** Scalable rule unit in nm. */
  lambda: number;
  shapes: LayoutRect[];
  labels: LayoutLabel[];
  pins: LayoutPin[];
  devices: LayoutDevice[];
  terminals: LayoutTerminal[];
  ports: string[];
  bbox: Box;
  rules: DrcRules;
  /** Things the generator could not lay out (ideal sources, behavioural models). */
  notes: string[];
}

// ---------- design rules ----------

export interface EnclosureRule {
  inner: LayerName;
  /** The inner shape must be enclosed by the union of these layers by `value`. */
  outer: LayerName[];
  value: number;
  /** Only check inner shapes of this kind ("pmos": diffusion of a PMOS gate). */
  only?: "pmos";
  note: string;
}

export interface DrcRules {
  lambda: number;
  minWidth: Partial<Record<LayerName, number>>;
  minSpacing: Partial<Record<LayerName, number>>;
  minEnclosure: EnclosureRule[];
  /** nm^2 */
  minArea: Partial<Record<LayerName, number>>;
}

/** Smallest drawn gate length of the PDK's MOS devices, in nm. */
function minGateLength(pdk: Pdk): number {
  let best = Infinity;
  for (const d of pdk.devices) {
    if (d.kind !== "nmos" && d.kind !== "pmos") continue;
    const p = d.params.l;
    if (!p) continue;
    best = Math.min(best, (p.min ?? p.default) * 1000);
  }
  return Number.isFinite(best) ? best : 180;
}

/** Scalable design rules from the PDK's smallest gate length (lambda = Lmin / 2). */
export function deriveRules(pdk: Pdk): DrcRules {
  const lam = Math.max(5, Math.floor(minGateLength(pdk) / 2 / 5) * 5);
  const L = (n: number) => n * lam;
  return {
    lambda: lam,
    minWidth: { NWELL: L(10), DIFF: L(3), POLY: L(2), NIMP: L(2), PIMP: L(2), CONT: L(2), MET1: L(3), VIA1: L(2), MET2: L(3), VIA2: L(2), MET3: L(3), MIM: L(4), RES: L(2) },
    minSpacing: { NWELL: L(9), DIFF: L(3), POLY: L(3), CONT: L(2), MET1: L(3), VIA1: L(3), MET2: L(4), VIA2: L(3), MET3: L(3), MIM: L(4) },
    minEnclosure: [
      { inner: "CONT", outer: ["MET1"], value: L(1), note: "Metal 1 must cover every contact" },
      { inner: "CONT", outer: ["DIFF", "POLY"], value: L(1), note: "A contact must land on diffusion or poly" },
      { inner: "VIA1", outer: ["MET1"], value: L(1), note: "Metal 1 must cover every via 1" },
      { inner: "VIA1", outer: ["MET2"], value: L(1), note: "Metal 2 must cover every via 1" },
      { inner: "VIA2", outer: ["MET2"], value: L(1), note: "Metal 2 must cover every via 2" },
      { inner: "VIA2", outer: ["MET3"], value: L(1), note: "Metal 3 must cover every via 2" },
      { inner: "DIFF", outer: ["NIMP", "PIMP"], value: L(2), note: "Diffusion needs an implant around it" },
      { inner: "DIFF", outer: ["NWELL"], value: L(5), only: "pmos", note: "PMOS diffusion must sit inside an N-well" },
      { inner: "MIM", outer: ["MET2"], value: L(2), note: "The bottom plate must extend past the MIM cap" },
    ],
    minArea: { MET1: L(1) * L(12), MET2: L(1) * L(12), MET3: L(1) * L(12) },
  };
}

// ---------- geometry helpers ----------

const snap = (v: number) => Math.round(v / 5) * 5;
const ceil5 = (v: number) => Math.ceil(v / 5) * 5;
const overlaps = (a: Box, b: Box) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
/** Touch or overlap along a positive length (corner-only contact does not count). */
const touches = (a: Box, b: Box) => {
  if (a.x1 > b.x2 || b.x1 > a.x2 || a.y1 > b.y2 || b.y1 > a.y2) return false;
  const ox = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
  const oy = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
  return ox > 0 || oy > 0;
};
const contains = (outer: Box, x: number, y: number) => x >= outer.x1 && x <= outer.x2 && y >= outer.y1 && y <= outer.y2;
const inside = (inner: Box, outer: Box) => inner.x1 >= outer.x1 && inner.x2 <= outer.x2 && inner.y1 >= outer.y1 && inner.y2 <= outer.y2;
const area = (b: Box) => (b.x2 - b.x1) * (b.y2 - b.y1);
const cx = (b: Box) => (b.x1 + b.x2) / 2;
const cy = (b: Box) => (b.y1 + b.y2) / 2;
const grow = (b: Box, d: number): Box => ({ x1: b.x1 - d, y1: b.y1 - d, x2: b.x2 + d, y2: b.y2 + d });

export function bboxOf(boxes: Box[]): Box {
  if (!boxes.length) return { x1: 0, y1: 0, x2: 0, y2: 0 };
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const b of boxes) {
    x1 = Math.min(x1, b.x1);
    y1 = Math.min(y1, b.y1);
    x2 = Math.max(x2, b.x2);
    y2 = Math.max(y2, b.y2);
  }
  return { x1, y1, x2, y2 };
}

/** Rectangle minus rectangle: up to four pieces. */
function subtract(a: Box, b: Box): Box[] {
  if (!overlaps(a, b)) return [a];
  const out: Box[] = [];
  if (b.y1 > a.y1) out.push({ x1: a.x1, y1: a.y1, x2: a.x2, y2: b.y1 });
  if (b.y2 < a.y2) out.push({ x1: a.x1, y1: b.y2, x2: a.x2, y2: a.y2 });
  const y1 = Math.max(a.y1, b.y1), y2 = Math.min(a.y2, b.y2);
  if (b.x1 > a.x1) out.push({ x1: a.x1, y1, x2: b.x1, y2 });
  if (b.x2 < a.x2) out.push({ x1: b.x2, y1, x2: a.x2, y2 });
  return out;
}

/** Is `b` fully covered by the union of `cover`? */
function covered(b: Box, cover: Box[]): boolean {
  let rest: Box[] = [b];
  for (const c of cover) {
    const next: Box[] = [];
    for (const r of rest) next.push(...subtract(r, c));
    rest = next;
    if (!rest.length) return true;
  }
  return rest.every((r) => r.x2 <= r.x1 || r.y2 <= r.y1);
}

/** Area of a union of rectangles (coordinate compression). */
function unionArea(rects: Box[]): number {
  const xs = [...new Set(rects.flatMap((r) => [r.x1, r.x2]))].sort((a, b) => a - b);
  let total = 0;
  for (let i = 0; i + 1 < xs.length; i++) {
    const xa = xs[i], xb = xs[i + 1];
    const spans = rects.filter((r) => r.x1 <= xa && r.x2 >= xb).map((r) => [r.y1, r.y2] as [number, number]).sort((a, b) => a[0] - b[0]);
    let len = 0, cur: [number, number] | null = null;
    for (const s of spans) {
      if (!cur || s[0] > cur[1]) {
        if (cur) len += cur[1] - cur[0];
        cur = [s[0], s[1]];
      } else cur[1] = Math.max(cur[1], s[1]);
    }
    if (cur) len += cur[1] - cur[0];
    total += len * (xb - xa);
  }
  return total;
}

/** Bucket grid for "which shapes are near this box" queries. */
class SpatialIndex<T extends Box> {
  bins = new Map<string, T[]>();
  items: T[];
  bin: number;
  constructor(items: T[], bin = 2000) {
    this.items = items;
    this.bin = bin;
    for (const it of items) this.insert(it);
  }
  insert(it: T) {
    for (let i = Math.floor(it.x1 / this.bin); i <= Math.floor(it.x2 / this.bin); i++)
      for (let j = Math.floor(it.y1 / this.bin); j <= Math.floor(it.y2 / this.bin); j++) {
        const k = `${i},${j}`;
        const list = this.bins.get(k);
        if (list) list.push(it);
        else this.bins.set(k, [it]);
      }
  }
  query(b: Box): T[] {
    const seen = new Set<T>();
    for (let i = Math.floor(b.x1 / this.bin); i <= Math.floor(b.x2 / this.bin); i++)
      for (let j = Math.floor(b.y1 / this.bin); j <= Math.floor(b.y2 / this.bin); j++)
        for (const it of this.bins.get(`${i},${j}`) ?? []) seen.add(it);
    return [...seen];
  }
}

class UnionFind {
  parent: number[] = [];
  make(): number {
    this.parent.push(this.parent.length);
    return this.parent.length - 1;
  }
  find(a: number): number {
    while (this.parent[a] !== a) {
      this.parent[a] = this.parent[this.parent[a]];
      a = this.parent[a];
    }
    return a;
  }
  union(a: number, b: number) {
    const ra = this.find(a), rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

// ---------- PCell builder ----------

let shapeCounter = 0;
export const newShapeId = (prefix = "s") => `${prefix}${(++shapeCounter).toString(36)}`;

interface Column {
  net: string;
  pins: { device: string; pin: string }[];
  x1: number;
  x2: number;
  /** Bottom of the riser; it is extended up to the unit's access edge. */
  y1: number;
}

interface Unit {
  shapes: LayoutRect[];
  columns: Column[];
  devices: LayoutDevice[];
  /** The access edge: every riser ends here. */
  yMax: number;
}

class Builder {
  shapes: LayoutRect[] = [];
  columns: Column[] = [];
  lam: number;
  device?: string;
  constructor(lam: number, device?: string) {
    this.lam = lam;
    this.device = device;
  }
  r(layer: LayerName, x1: number, y1: number, x2: number, y2: number, net?: string, role?: LayoutRect["role"], device = this.device): LayoutRect {
    const s: LayoutRect = { id: newShapeId(), layer, x1: Math.min(x1, x2), y1: Math.min(y1, y2), x2: Math.max(x1, x2), y2: Math.max(y1, y2), ...(net !== undefined ? { net } : {}), ...(device ? { device } : {}), ...(role ? { role } : {}) };
    this.shapes.push(s);
    return s;
  }
  /** A column of contacts (or vias) inside a box, keeping the enclosure. */
  cuts(layer: LayerName, b: Box, net?: string) {
    const c = 2 * this.lam, e = this.lam, s = layer === "CONT" ? 2 * this.lam : 3 * this.lam;
    const fit = (lo: number, hi: number) => {
      const span = hi - lo - 2 * e;
      const n = Math.max(1, Math.floor((span + s) / (c + s)));
      const used = n * c + (n - 1) * s;
      const start = snap(lo + (hi - lo - used) / 2);
      return Array.from({ length: n }, (_, i) => start + i * (c + s));
    };
    for (const x of fit(b.x1, b.x2)) for (const y of fit(b.y1, b.y2)) this.r(layer, x, y, x + c, y + c, net, "contact");
  }
  /** Contact + metal-1 pad centred on (x, y). Returns the pad. */
  contactPad(x: number, y: number, net?: string) {
    const lam = this.lam;
    this.r("CONT", x - lam, y - lam, x + lam, y + lam, net, "contact");
    return this.r("MET1", x - 2 * lam, y - 2 * lam, x + 2 * lam, y + 2 * lam, net, "strap");
  }
  /** Via 1 with metal 1 and metal 2 landing pads centred on (x, y). */
  via1(x: number, y: number, net?: string) {
    const lam = this.lam;
    this.r("VIA1", x - lam, y - lam, x + lam, y + lam, net, "via");
    this.r("MET1", x - 2 * lam, y - 2 * lam, x + 2 * lam, y + 2 * lam, net, "strap");
    this.r("MET2", x - 2 * lam, y - 2 * lam, x + 2 * lam, y + 2 * lam, net, "via");
  }
  column(net: string, x1: number, y1: number, pins: { device: string; pin: string }[]) {
    this.columns.push({ net, pins, x1, x2: x1 + 4 * this.lam, y1 });
  }
  /** Close the unit: extend every riser to the access edge. */
  finish(devices: LayoutDevice[], extra = 4 * this.lam): Unit {
    const solid = this.shapes.filter((s) => LAYER[s.layer].kind !== "implant" && s.layer !== "NWELL");
    const yMax = bboxOf(solid).y2 + extra;
    for (const c of this.columns) this.r("MET2", c.x1, c.y1, c.x2, yMax, c.net, "riser");
    return { shapes: this.shapes, columns: this.columns, devices, yMax };
  }
}

function paramsOf(dev: PdkDevice, inst: DeviceInstance): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, p] of Object.entries(dev.params)) out[k] = p.default;
  return { ...out, ...(inst.params ?? {}) };
}
const fingerKey = (dev: PdkDevice) => ["nf", "ng", "fingers", "nfing"].find((k) => k in dev.params);
const pinOfRole = (dev: PdkDevice, role: PinRole) => dev.pins.find((p) => p.role === role)?.name;

interface MosSpec {
  id: string;
  device: string;
  kind: "nmos" | "pmos";
  s: string;
  d: string;
  g: string;
  b: string;
  pins: { d?: string; g?: string; s?: string; b?: string };
  /** Fingers and per-finger width (nm). */
  nf: number;
  wf: number;
  /** Gate length (nm). */
  L: number;
  wUm: number;
  lUm: number;
  m: number;
}

/** Guard ring around everything built so far; returns the bulk access column x. */
function guardRing(g: Builder, kind: "nmos" | "pmos", net: string, devices: string[]) {
  const lam = g.lam;
  const inner = grow(bboxOf(g.shapes.filter((s) => s.layer !== "NWELL")), 4 * lam);
  const w = 4 * lam;
  const sides: Box[] = [
    { x1: inner.x1 - w, y1: inner.y1 - w, x2: inner.x2 + w, y2: inner.y1 },
    { x1: inner.x1 - w, y1: inner.y2, x2: inner.x2 + w, y2: inner.y2 + w },
    { x1: inner.x1 - w, y1: inner.y1, x2: inner.x1, y2: inner.y2 },
    { x1: inner.x2, y1: inner.y1, x2: inner.x2 + w, y2: inner.y2 },
  ];
  const imp: LayerName = kind === "nmos" ? "PIMP" : "NIMP";
  for (const s of sides) {
    g.r("DIFF", s.x1, s.y1, s.x2, s.y2, net, "guard");
    g.r("MET1", s.x1, s.y1, s.x2, s.y2, net, "guard");
    g.r(imp, s.x1 - 2 * lam, s.y1 - 2 * lam, s.x2 + 2 * lam, s.y2 + 2 * lam, undefined, "implant");
    // contacts every 6 lambda along the side
    const horizontal = s.x2 - s.x1 > s.y2 - s.y1;
    const len = horizontal ? s.x2 - s.x1 : s.y2 - s.y1;
    const n = Math.max(1, Math.floor((len - 2 * lam) / (6 * lam)));
    for (let i = 0; i < n; i++) {
      const t = (horizontal ? s.x1 : s.y1) + 2 * lam + i * 6 * lam + lam;
      const x = horizontal ? t : s.x1 + lam;
      const y = horizontal ? s.y1 + lam : t;
      g.r("CONT", x, y, x + 2 * lam, y + 2 * lam, net, "contact");
    }
  }
  const outer = grow(inner, w);
  g.r("GUARD", outer.x1, outer.y1, outer.x2, outer.y2, net, "marker");
  // bulk access from the top-right corner
  const x = inner.x2 + 2 * lam, y = inner.y2 + 2 * lam;
  g.r("VIA1", x - lam, y - lam, x + lam, y + lam, net, "via");
  g.r("MET2", inner.x2, inner.y2, inner.x2 + w, inner.y2 + w, net, "via");
  g.column(net, inner.x2, inner.y2, devices.map((d) => ({ device: d, pin: "b" })));
}

/**
 * A strip of MOS fingers for one device or a matched pair sharing a source. Fingers are
 * vertical poly over a horizontal diffusion; S/D regions get contacts and metal-1 straps;
 * gates are tied by poly bars (above for the first gate net, below for the second); drains
 * run on metal-2 buses; every net leaves on its own metal-2 riser at the top edge.
 */
function mosStrip(lam: number, specs: MosSpec[], order: number[], opts: { dummies: boolean; guard: boolean }): Unit {
  const first = specs[0];
  const g = new Builder(lam, specs.length === 1 ? first.id : undefined);
  const kind = first.kind;
  const L = first.L, h = first.wf;
  const sdW = 6 * lam;
  const gates: string[] = [];
  for (const i of order) if (!gates.includes(specs[i].g)) gates.push(specs[i].g);
  const source = first.s;
  const drains: string[] = [];
  for (const sp of specs) if (sp.d !== sp.s && !drains.includes(sp.d)) drains.push(sp.d);
  if (gates.length > 2 || drains.length > 2) throw new Error("A MOS strip holds at most two gate nets and two drain nets");

  // Walk the fingers: each finger sits between a source and a drain of its own device.
  type Island = { regions: string[]; fingers: number[] };
  const islands: Island[] = [];
  let cur: Island | null = null;
  for (const i of order) {
    const sp = specs[i];
    const last = cur?.regions[cur.regions.length - 1];
    if (!cur || (last !== sp.s && last !== sp.d)) {
      cur = { regions: [sp.s], fingers: [] };
      islands.push(cur);
    }
    const left = cur.regions[cur.regions.length - 1];
    cur.fingers.push(i);
    cur.regions.push(left === sp.s ? sp.d : sp.s);
  }

  // Diffusion height: fit the contacts and the drain buses (dogbone pads when narrow).
  const need = drains.length > 1 ? 14 * lam : 6 * lam;
  const ov = h >= need ? 0 : ceil5((need - h) / 2);
  const yBot = -ov, yTop = h + ov;

  // x positions
  type Region = { net: string; x1: number; x2: number; island: number };
  const regions: Region[] = [];
  const fingers: { spec: number; x1: number; x2: number }[] = [];
  let x = 0;
  islands.forEach((isl, k) => {
    const x0 = x;
    isl.regions.forEach((net, j) => {
      regions.push({ net, x1: x, x2: x + sdW, island: k });
      x += sdW;
      if (j < isl.fingers.length) {
        fingers.push({ spec: isl.fingers[j], x1: x, x2: x + L });
        x += L;
      }
    });
    g.r("DIFF", x0, 0, x, h, undefined, "channel");
    x += 3 * lam;
  });
  const Xl = 0, Xr = x - 3 * lam;

  const gap = gates.length > 1 ? 5 * lam : 3 * lam;
  const bar0 = { y1: yTop + gap, y2: yTop + gap + 4 * lam };
  const bar1 = { y1: yBot - gap - 4 * lam, y2: yBot - gap };
  const railY2 = (gates.length > 1 ? bar1.y1 : yBot) - 3 * lam;
  const railY1 = railY2 - 4 * lam;
  const busY = drains.length > 1 ? [yBot + 3 * lam, yTop - 3 * lam] : [snap((yBot + yTop) / 2)];

  // S/D regions: pads, contacts, straps, bus vias
  const pinsFor = (net: string, role: "s" | "d" | "g" | "b") => specs.filter((sp) => sp[role] === net).map((sp) => ({ device: sp.id, pin: sp.pins[role] ?? role }));
  const regionDevice = (r: Region) => {
    const owners = new Set(fingers.filter((f) => f.x2 === r.x1 || f.x1 === r.x2).map((f) => specs[f.spec].id));
    return owners.size === 1 ? [...owners][0] : undefined;
  };
  for (const r of regions) {
    const dev = regionDevice(r);
    if (ov > 0) g.r("DIFF", r.x1, yBot, r.x2, yTop, r.net, "sd", dev);
    const mid = (r.x1 + r.x2) / 2;
    g.cuts("CONT", { x1: mid - 2 * lam, y1: yBot, x2: mid + 2 * lam, y2: yTop }, r.net);
    const isSource = r.net === source;
    g.r("MET1", mid - 2 * lam, isSource ? railY1 : yBot, mid + 2 * lam, yTop, r.net, "strap", dev);
    const k = drains.indexOf(r.net);
    if (!isSource && k >= 0) {
      g.r("VIA1", mid - lam, busY[k] - lam, mid + lam, busY[k] + lam, r.net, "via", dev);
    }
  }

  // Gate fingers and bars
  for (const f of fingers) {
    const sp = specs[f.spec];
    const top = sp.g === gates[0];
    g.r("POLY", f.x1, top ? yBot - 2 * lam : bar1.y1, f.x2, top ? bar0.y2 : yTop + 2 * lam, sp.g, "gate", sp.id);
  }
  const g0Fingers = fingers.filter((f) => specs[f.spec].g === gates[0]);
  const leftCols: { x1: number }[] = [];
  // gate 0: pad column at the far left of the diffusion
  const g0x = -4 * lam;
  g.r("POLY", g0x, bar0.y1, Math.max(...g0Fingers.map((f) => f.x2)), bar0.y2, gates[0], "bar");
  g.contactPad(g0x + 2 * lam, (bar0.y1 + bar0.y2) / 2, gates[0]);
  g.via1(g0x + 2 * lam, (bar0.y1 + bar0.y2) / 2, gates[0]);
  g.column(gates[0], g0x, bar0.y1, pinsFor(gates[0], "g"));
  leftCols.push({ x1: g0x });
  let lx = g0x;
  // drain 1 (second drain net) leaves on the left
  if (drains.length > 1) {
    lx -= 8 * lam;
    const straps = regions.filter((r) => r.net === drains[1]);
    g.r("MET2", lx, busY[1] - 2 * lam, Math.max(...straps.map((r) => (r.x1 + r.x2) / 2 + 2 * lam)), busY[1] + 2 * lam, drains[1], "bus");
    g.column(drains[1], lx, busY[1] - 2 * lam, pinsFor(drains[1], "d"));
  }
  // source: metal-1 rail below, riser on the far left
  lx -= 8 * lam;
  const srcStraps = regions.filter((r) => r.net === source);
  g.r("MET1", lx, railY1, Math.max(...srcStraps.map((r) => (r.x1 + r.x2) / 2 + 2 * lam)), railY2, source, "rail");
  g.via1(lx + 2 * lam, (railY1 + railY2) / 2, source);
  g.column(source, lx, railY1, pinsFor(source, "s"));

  // right side
  let rx = Xr + (opts.dummies ? 4 * lam + L : 3 * lam);
  if (drains.length > 0) {
    const straps = regions.filter((r) => r.net === drains[0]);
    g.r("MET2", Math.min(...straps.map((r) => (r.x1 + r.x2) / 2 - 2 * lam)), busY[0] - 2 * lam, rx + 4 * lam, busY[0] + 2 * lam, drains[0], "bus");
    g.column(drains[0], rx, busY[0] - 2 * lam, pinsFor(drains[0], "d"));
    rx += 8 * lam;
  }
  if (gates.length > 1) {
    const g1Fingers = fingers.filter((f) => specs[f.spec].g === gates[1]);
    g.r("POLY", Math.min(...g1Fingers.map((f) => f.x1)), bar1.y1, rx + 4 * lam, bar1.y2, gates[1], "bar");
    g.contactPad(rx + 2 * lam, (bar1.y1 + bar1.y2) / 2, gates[1]);
    g.via1(rx + 2 * lam, (bar1.y1 + bar1.y2) / 2, gates[1]);
    g.column(gates[1], rx, bar1.y1, pinsFor(gates[1], "g"));
    rx += 8 * lam;
  }

  if (opts.dummies) {
    g.r("POLY", -2 * lam - L, yBot, -2 * lam, yTop, undefined, "dummy");
    g.r("POLY", Xr + 2 * lam, yBot, Xr + 2 * lam + L, yTop, undefined, "dummy");
  }

  const imp: LayerName = kind === "nmos" ? "NIMP" : "PIMP";
  g.r(imp, Xl - 2 * lam, yBot - 2 * lam, Xr + 2 * lam, yTop + 2 * lam, undefined, "implant");

  const bulk = first.b;
  if (opts.guard) guardRing(g, kind, bulk, specs.map((s) => s.id));
  else {
    const ty = snap(h / 2 - 2 * lam);
    g.r("DIFF", rx, ty, rx + 4 * lam, ty + 4 * lam, bulk, "tap");
    g.r(kind === "nmos" ? "PIMP" : "NIMP", rx - 2 * lam, ty - 2 * lam, rx + 6 * lam, ty + 6 * lam, undefined, "implant");
    g.contactPad(rx + 2 * lam, ty + 2 * lam, bulk);
    g.via1(rx + 2 * lam, ty + 2 * lam, bulk);
    g.column(bulk, rx, ty, specs.map((s) => ({ device: s.id, pin: s.pins.b ?? "b" })));
  }
  if (kind === "pmos") {
    const diff = bboxOf(g.shapes.filter((s) => s.layer === "DIFF"));
    const wb = grow(diff, 5 * lam);
    g.r("NWELL", wb.x1, wb.y1, wb.x2, wb.y2, bulk, "well");
  }

  const unit = g.finish([]);
  const bb = bboxOf(unit.shapes);
  unit.devices = specs.map((sp) => ({
    id: sp.id,
    kind: sp.kind,
    device: sp.device,
    w: sp.wUm * sp.m,
    l: sp.lUm,
    fingers: sp.nf,
    m: sp.m,
    nets: Object.fromEntries(Object.entries({ d: sp.d, g: sp.g, s: sp.s, b: sp.b }).map(([role, net]) => [sp.pins[role as "d"] ?? role, net])),
    bbox: bb,
    ...(specs.length > 1 ? { matchedWith: specs.find((o) => o !== sp)!.id } : {}),
    ...(opts.dummies ? { dummies: true } : {}),
    ...(opts.guard ? { guardRing: true } : {}),
  }));
  return unit;
}

/** A tap to the substrate (for three- and four-terminal passives and bipolars). */
function substrateTap(g: Builder, x: number, y: number, net: string, device: string, pin: string) {
  const lam = g.lam;
  g.r("DIFF", x, y, x + 4 * lam, y + 4 * lam, net, "tap");
  g.r("PIMP", x - 2 * lam, y - 2 * lam, x + 6 * lam, y + 6 * lam, undefined, "implant");
  g.contactPad(x + 2 * lam, y + 2 * lam, net);
  g.via1(x + 2 * lam, y + 2 * lam, net);
  g.column(net, x, y, [{ device, pin }]);
}

function resistorUnit(lam: number, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>): Unit {
  const g = new Builder(lam, id);
  const plus = pinOfRole(dev, "plus")!, minus = pinOfRole(dev, "minus")!, sub = pinOfRole(dev, "substrate");
  const hh = Math.max(wNm, 4 * lam), hw = 4 * lam;
  const by1 = snap((hh - wNm) / 2), by2 = by1 + wNm;
  g.r("POLY", 0, 0, hw, hh, nets[plus], "head");
  g.r("POLY", hw, by1, hw + lNm, by2, undefined, "body");
  g.r("POLY", hw + lNm, 0, 2 * hw + lNm, hh, nets[minus], "head");
  g.r("RES", hw, by1, hw + lNm, by2, undefined, "marker");
  for (const [x0, net, pin] of [[0, nets[plus], plus], [hw + lNm, nets[minus], minus]] as const) {
    g.contactPad(x0 + 2 * lam, snap(hh / 2), net);
    g.via1(x0 + 2 * lam, snap(hh / 2), net);
    g.column(net, x0, snap(hh / 2) - 2 * lam, [{ device: id, pin }]);
  }
  if (sub) substrateTap(g, 2 * hw + lNm + 6 * lam, snap(hh / 2) - 2 * lam, nets[sub], id, sub);
  const u = g.finish([]);
  u.devices = [{ id, kind: "resistor", device: dev.id, w: wNm / 1000, l: lNm / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

function capacitorUnit(lam: number, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>): Unit {
  const g = new Builder(lam, id);
  const plus = pinOfRole(dev, "plus")!, minus = pinOfRole(dev, "minus")!, sub = pinOfRole(dev, "substrate");
  const W = Math.max(wNm, 4 * lam), H = Math.max(lNm, 4 * lam);
  // bottom plate (minus) on metal 2, MIM, top plate (plus) on metal 3
  g.r("MET2", 0, 0, W + 4 * lam, H + 4 * lam, nets[minus], "plate");
  g.r("MIM", 2 * lam, 2 * lam, 2 * lam + W, 2 * lam + H, undefined, "marker");
  g.r("MET3", 2 * lam, 2 * lam, 2 * lam + W, 2 * lam + H, nets[plus], "plate");
  const ty = snap(2 * lam + H / 2);
  const px = W + 12 * lam;
  g.r("MET3", 2 * lam + W - 4 * lam, ty - 2 * lam, px + 4 * lam, ty + 2 * lam, nets[plus], "route");
  g.r("VIA2", px + lam, ty - lam, px + 3 * lam, ty + lam, nets[plus], "via");
  g.r("MET2", px, ty - 2 * lam, px + 4 * lam, ty + 2 * lam, nets[plus], "via");
  g.column(nets[minus], 0, H, [{ device: id, pin: minus }]);
  g.column(nets[plus], px, ty - 2 * lam, [{ device: id, pin: plus }]);
  if (sub) substrateTap(g, px + 10 * lam, 0, nets[sub], id, sub);
  const u = g.finish([]);
  u.devices = [{ id, kind: "capacitor", device: dev.id, w: W / 1000, l: H / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

function diodeUnit(lam: number, id: string, dev: PdkDevice, nets: Record<string, string>, wNm: number, lNm: number, p: Record<string, number>): Unit {
  const g = new Builder(lam, id);
  const an = pinOfRole(dev, "anode")!, ca = pinOfRole(dev, "cathode")!;
  const W = Math.max(wNm, 4 * lam), H = Math.max(lNm, 4 * lam);
  g.r("DIFF", 0, 0, W, H, nets[an], "sd");
  g.r("PIMP", -2 * lam, -2 * lam, W + 2 * lam, H + 2 * lam, undefined, "implant");
  g.cuts("CONT", { x1: 0, y1: 0, x2: W, y2: H }, nets[an]);
  g.r("MET1", 0, 0, W, H, nets[an], "strap");
  const kx = W + 4 * lam;
  g.r("DIFF", kx, 0, kx + 4 * lam, H, nets[ca], "sd");
  g.r("NIMP", kx - 2 * lam, -2 * lam, kx + 6 * lam, H + 2 * lam, undefined, "implant");
  g.cuts("CONT", { x1: kx, y1: 0, x2: kx + 4 * lam, y2: H }, nets[ca]);
  g.r("MET1", kx, 0, kx + 4 * lam, H, nets[ca], "strap");
  g.r("DIODE", -lam, -lam, kx + 5 * lam, H + lam, undefined, "marker");
  const vy = snap(H / 2);
  g.via1(snap(W / 2), vy, nets[an]);
  g.via1(kx + 2 * lam, vy, nets[ca]);
  g.column(nets[an], snap(W / 2) - 2 * lam, vy - 2 * lam, [{ device: id, pin: an }]);
  g.column(nets[ca], kx, vy - 2 * lam, [{ device: id, pin: ca }]);
  const u = g.finish([]);
  u.devices = [{ id, kind: "diode", device: dev.id, w: W / 1000, l: H / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

function bipolarUnit(lam: number, id: string, dev: PdkDevice, nets: Record<string, string>, p: Record<string, number>): Unit {
  const g = new Builder(lam, id);
  const npn = dev.kind === "npn";
  const roles: PinRole[] = ["emitter", "base", "collector"];
  const S = 8 * lam;
  roles.forEach((role, i) => {
    const pin = pinOfRole(dev, role)!;
    const x0 = i * (S + 6 * lam);
    const imp: LayerName = (role === "base") === npn ? "PIMP" : "NIMP";
    g.r("DIFF", x0, 0, x0 + S, S, nets[pin], "sd");
    g.r(imp, x0 - 2 * lam, -2 * lam, x0 + S + 2 * lam, S + 2 * lam, undefined, "implant");
    g.cuts("CONT", { x1: x0, y1: 0, x2: x0 + S, y2: S }, nets[pin]);
    g.r("MET1", x0, 0, x0 + S, S, nets[pin], "strap");
    g.via1(x0 + 2 * lam, S - 2 * lam, nets[pin]);
    g.column(nets[pin], x0, S - 4 * lam, [{ device: id, pin }]);
  });
  const xEnd = 3 * S + 12 * lam;
  g.r("BJT", -lam, -lam, xEnd + lam, S + lam, undefined, "marker");
  const sub = pinOfRole(dev, "substrate");
  if (sub) substrateTap(g, xEnd + 6 * lam, 2 * lam, nets[sub], id, sub);
  const u = g.finish([]);
  u.devices = [{ id, kind: dev.kind, device: dev.id, w: S / 1000, l: S / 1000, fingers: 1, m: p.m ?? 1, nets, bbox: bboxOf(u.shapes) }];
  return u;
}

// ---------- generate from source ----------

export interface GenerateOptions {
  /** Dummy poly fingers at both ends of every MOS strip. */
  addDummies?: boolean;
  /** Lay matched pairs (shared source, same size) out together: true = common-centroid. */
  matchPairs?: boolean | "common-centroid" | "interdigitated";
  /** A guard ring (substrate / well tie) around every MOS device or pair. */
  guardRings?: boolean;
  /** Route every net in a metal-3 channel above the devices (default true). */
  route?: boolean;
  /** Nets that become pins; every device net when left out. */
  ports?: string[];
  name?: string;
}

/** What the generator needs from the environment: just the PDK. */
export interface LayoutEnv {
  pdk: Pdk;
}

function mosSpec(pdk: Pdk, inst: DeviceInstance, dev: PdkDevice, lam: number): MosSpec {
  const p = paramsOf(dev, inst);
  const fk = fingerKey(dev);
  const m = Math.max(1, Math.round(p.m ?? 1));
  const nf = Math.max(1, Math.round(fk ? p[fk] : 1)) * m;
  const wUm = p.w ?? 1, lUm = p.l ?? (2 * lam) / 1000;
  const pins = { d: pinOfRole(dev, "drain"), g: pinOfRole(dev, "gate"), s: pinOfRole(dev, "source"), b: pinOfRole(dev, "bulk") };
  const net = (pin?: string) => (pin ? inst.conn[pin] ?? "" : "");
  return {
    id: inst.id,
    device: dev.id,
    kind: dev.kind as "nmos" | "pmos",
    s: net(pins.s),
    d: net(pins.d),
    g: net(pins.g),
    b: net(pins.b) || (dev.kind === "nmos" ? "0" : ""),
    pins,
    nf,
    wf: Math.max(snap((wUm * 1000) / (nf / m)), 3 * lam),
    L: Math.max(snap(lUm * 1000), 2 * lam),
    wUm,
    lUm,
    m,
  };
}

/** Matched pairs: same device and size, sharing source and bulk. */
function findPairs(specs: MosSpec[]): [MosSpec, MosSpec][] {
  const used = new Set<string>();
  const pairs: [MosSpec, MosSpec][] = [];
  for (const a of specs) {
    if (used.has(a.id) || a.s === a.d) continue;
    for (const b of specs) {
      if (b === a || used.has(b.id) || b.s === b.d) continue;
      if (a.device !== b.device || a.nf !== b.nf || a.wf !== b.wf || a.L !== b.L || a.s !== b.s || a.b !== b.b) continue;
      if (a.d === b.d) continue;
      if (a.d === b.s || b.d === a.s) continue;
      pairs.push([a, b]);
      used.add(a.id);
      used.add(b.id);
      break;
    }
  }
  return pairs;
}

function pairOrder(n: number, style: "common-centroid" | "interdigitated"): number[] {
  if (style === "interdigitated") {
    const chunk = n % 2 === 0 ? 2 : 1;
    const out: number[] = [];
    let ia = 0, ib = 0, turn = 0;
    while (ia < n || ib < n) {
      for (let k = 0; k < chunk; k++) {
        if (turn === 0 && ia < n) { out.push(0); ia++; }
        else if (turn === 1 && ib < n) { out.push(1); ib++; }
      }
      turn = 1 - turn;
    }
    return out;
  }
  const a1 = Math.ceil(n / 2), a2 = n - a1;
  return [...Array(a1).fill(0), ...Array(n).fill(1), ...Array(a2).fill(0)];
}

/**
 * Lays out every PDK device of a circuit (core `Circuit`, as produced from a schematic)
 * as parameterised cells in one row, ties them together in a metal-3 routing channel and
 * labels every net. Ideal sources and behavioural parts have no layout and are listed in
 * `notes`.
 */
export function generateLayoutFromCell(circuit: Circuit, env: LayoutEnv, opts: GenerateOptions = {}): LayoutCell {
  const pdk = env.pdk;
  const rules = deriveRules(pdk);
  const lam = rules.lambda;
  const notes: string[] = [];
  const mos: MosSpec[] = [];
  const others: { inst: DeviceInstance; dev: PdkDevice }[] = [];
  for (const inst of circuit.instances) {
    if (!("device" in inst)) {
      if ("source" in inst || "passive" in inst || "block" in inst) notes.push(`${inst.id}: no physical layout (ideal or hierarchical part)`);
      continue;
    }
    const dev = findDevice(pdk, inst.device);
    if (dev.kind === "nmos" || dev.kind === "pmos") mos.push(mosSpec(pdk, inst, dev, lam));
    else others.push({ inst, dev });
  }

  const units: Unit[] = [];
  const style = opts.matchPairs === "interdigitated" ? "interdigitated" : "common-centroid";
  const paired = new Set<string>();
  if (opts.matchPairs) {
    for (const [a, b] of findPairs(mos)) {
      units.push(mosStrip(lam, [a, b], pairOrder(a.nf, style), { dummies: !!opts.addDummies, guard: !!opts.guardRings }));
      paired.add(a.id);
      paired.add(b.id);
    }
  }
  const rest = mos.filter((s) => !paired.has(s.id)).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "pmos" ? -1 : 1));
  for (const sp of rest) units.push(mosStrip(lam, [sp], Array(sp.nf).fill(0), { dummies: !!opts.addDummies, guard: !!opts.guardRings }));
  for (const { inst, dev } of others) {
    const p = paramsOf(dev, inst);
    const nets = Object.fromEntries(dev.pins.map((pin) => [pin.name, inst.conn[pin.name] ?? (pin.role === "substrate" ? circuit.ground : "")]));
    const m = Math.max(1, Math.round(p.m ?? 1));
    const wNm = Math.max(snap((p.w ?? 1) * 1000), 2 * lam), lNm = Math.max(snap((p.l ?? 1) * 1000), 2 * lam);
    for (let k = 0; k < m; k++) {
      const unitId = inst.id;
      if (dev.kind === "resistor") units.push(resistorUnit(lam, unitId, dev, nets, wNm, lNm, p));
      else if (dev.kind === "capacitor") units.push(capacitorUnit(lam, unitId, dev, nets, wNm, lNm, p));
      else if (dev.kind === "diode") units.push(diodeUnit(lam, unitId, dev, nets, wNm, lNm, p));
      else units.push(bipolarUnit(lam, unitId, dev, nets, p));
    }
  }

  // Place in one row: every unit's access edge on y = 0, spaced by 10 lambda.
  const shapes: LayoutRect[] = [];
  const columns: Column[] = [];
  const devices: LayoutDevice[] = [];
  let cursor = 0;
  for (const u of units) {
    const bb = bboxOf(u.shapes);
    const dx = cursor - bb.x1, dy = -u.yMax;
    const mv = (b: Box): Box => ({ x1: b.x1 + dx, y1: b.y1 + dy, x2: b.x2 + dx, y2: b.y2 + dy });
    for (const s of u.shapes) shapes.push({ ...s, ...mv(s) });
    for (const c of u.columns) columns.push({ ...c, x1: c.x1 + dx, x2: c.x2 + dx, y1: c.y1 + dy });
    for (const d of u.devices) {
      const existing = devices.find((e) => e.id === d.id);
      if (existing) {
        existing.bbox = bboxOf([existing.bbox, mv(d.bbox)]);
        continue;
      }
      devices.push({ ...d, bbox: mv(d.bbox) });
    }
    cursor = bb.x2 + dx + 10 * lam;
  }

  const terminals: LayoutTerminal[] = [];
  for (const c of columns) for (const p of c.pins) terminals.push({ device: p.device, pin: p.pin, net: c.net, x: (c.x1 + c.x2) / 2, y: 0, layer: "MET2" });

  // Channel router: one metal-3 track per multi-pin net, left-edge packed.
  const route = opts.route ?? true;
  const byNet = new Map<string, Column[]>();
  for (const c of columns) byNet.set(c.net, [...(byNet.get(c.net) ?? []), c]);
  if (route) {
    const base = Math.max(0, bboxOf(shapes).y2) + 4 * lam;
    const spans = [...byNet.entries()].filter(([, cs]) => cs.length > 1).map(([net, cs]) => ({ net, cs, x1: Math.min(...cs.map((c) => c.x1)), x2: Math.max(...cs.map((c) => c.x2)) })).sort((a, b) => a.x1 - b.x1);
    const trackEnd: number[] = [];
    for (const sp of spans) {
      let t = trackEnd.findIndex((end) => end + 3 * lam <= sp.x1);
      if (t < 0) {
        t = trackEnd.length;
        trackEnd.push(0);
      }
      trackEnd[t] = sp.x2;
      const ty = base + t * 7 * lam;
      shapes.push({ id: newShapeId(), layer: "MET3", x1: sp.x1, y1: ty, x2: sp.x2, y2: ty + 4 * lam, net: sp.net, role: "route" });
      for (const c of sp.cs) {
        const mid = (c.x1 + c.x2) / 2;
        shapes.push({ id: newShapeId(), layer: "MET2", x1: c.x1, y1: 0, x2: c.x2, y2: ty + 4 * lam, net: sp.net, role: "route" });
        shapes.push({ id: newShapeId(), layer: "VIA2", x1: mid - lam, y1: ty + lam, x2: mid + lam, y2: ty + 3 * lam, net: sp.net, role: "via" });
      }
    }
  }

  const labels: LayoutLabel[] = columns.map((c) => ({ text: c.net, layer: "MET2" as LayerName, x: (c.x1 + c.x2) / 2, y: -2 * lam }));
  const allNets = [...byNet.keys()];
  const ports = (opts.ports ?? allNets).filter((p) => byNet.has(p));
  const pins: LayoutPin[] = ports.map((net) => {
    const c = byNet.get(net)![0];
    return { name: net, net, layer: "MET2" as LayerName, x1: c.x1, y1: -4 * lam, x2: c.x2, y2: 0 };
  });
  const bb = grow(bboxOf(shapes), 2 * lam);
  const bbox = { x1: snap(bb.x1), y1: snap(bb.y1), x2: snap(bb.x2), y2: snap(bb.y2) };
  shapes.push({ id: newShapeId(), layer: "BOUNDARY", ...bbox, role: "cell" });
  return { name: opts.name ?? circuit.name, pdk: pdk.id, lambda: lam, shapes, labels, pins, devices, terminals, ports, bbox, rules, notes };
}

// ---------- extraction ----------

export interface ExtractedNet {
  name: string;
  labels: string[];
  shapes: string[];
}

export type TermRole = PinRole;

export interface ExtractedDevice {
  id: string;
  kind: DeviceKind;
  /** Micrometres. For MOS: total width; resistor/cap/diode: body size. */
  w: number;
  l: number;
  fingers: number;
  m: number;
  terms: Partial<Record<TermRole, string>>;
  bbox: Box;
  /** Schematic device id(s) the shapes were generated for, when known. */
  tag?: string;
}

export interface Extraction {
  nets: ExtractedNet[];
  /** Shape id -> net name (conductors only; a split diffusion maps to its first piece). */
  netOfShape: Map<string, string>;
  devices: ExtractedDevice[];
  shorts: { labels: string[]; net: string }[];
  opens: { label: string; parts: string[] }[];
  /** Conductor pieces with their nets, for parasitic extraction. */
  pieces: { id: string; shape: string; layer: LayerName; box: Box; net: string; channel?: boolean }[];
  cuts: { shape: string; layer: LayerName; box: Box; net: string }[];
  substrate: string;
}

interface Piece extends Box {
  idx: number;
  shape: LayoutRect;
  layer: LayerName;
  channel?: boolean;
}

/** Extracts nets (by geometric connectivity through contacts and vias) and devices. */
export function extractLayout(layout: LayoutCell): Extraction {
  const shapes = layout.shapes;
  const of = (layer: LayerName) => shapes.filter((s) => s.layer === layer);
  const polys = of("POLY");
  const resMarks = of("RES");
  const pimp = new SpatialIndex(of("PIMP"));
  const nwells = of("NWELL");
  const devMarks = [...of("DIODE"), ...of("BJT")];
  const uf = new UnionFind();
  const pieces: Piece[] = [];
  const add = (shape: LayoutRect, b: Box, channel = false) => {
    const p: Piece = { ...b, idx: uf.make(), shape, layer: shape.layer, ...(channel ? { channel } : {}) };
    pieces.push(p);
    return p;
  };

  // Poly: resistor bodies (inside a RES marker) do not conduct.
  const bodies: LayoutRect[] = [];
  for (const p of polys) {
    if (resMarks.some((r) => inside(p, r))) bodies.push(p);
    else add(p, p);
  }
  const polyIndex = new SpatialIndex(polys.filter((p) => !bodies.includes(p)));

  // Diffusion: split under gates (poly crossing the whole diffusion).
  type Gate = Box & { poly: LayoutRect; left?: Piece; right?: Piece; p: boolean; vertical: boolean };
  const gates: Gate[] = [];
  for (const d of of("DIFF")) {
    const vcuts: { a: number; b: number; poly: LayoutRect }[] = [];
    const hcuts: { a: number; b: number; poly: LayoutRect }[] = [];
    for (const p of polyIndex.query(d)) {
      if (!overlaps(p, d)) continue;
      if (p.y1 <= d.y1 && p.y2 >= d.y2) vcuts.push({ a: Math.max(p.x1, d.x1), b: Math.min(p.x2, d.x2), poly: p });
      else if (p.x1 <= d.x1 && p.x2 >= d.x2) hcuts.push({ a: Math.max(p.y1, d.y1), b: Math.min(p.y2, d.y2), poly: p });
    }
    const vertical = vcuts.length >= hcuts.length;
    const use = (vertical ? vcuts : hcuts).sort((a, b) => a.a - b.a);
    if (!use.length) {
      add(d, d);
      continue;
    }
    const lo = vertical ? d.x1 : d.y1, hi = vertical ? d.x2 : d.y2;
    const span = (a: number, b: number): Box => (vertical ? { x1: a, y1: d.y1, x2: b, y2: d.y2 } : { x1: d.x1, y1: a, x2: d.x2, y2: b });
    const between: (Piece | undefined)[] = [];
    let at = lo;
    for (const c of use) {
      between.push(c.a > at ? add(d, span(at, c.a), true) : undefined);
      at = Math.max(at, c.b);
    }
    between.push(hi > at ? add(d, span(at, hi), true) : undefined);
    use.forEach((c, k) => {
      const gb = span(c.a, c.b);
      gates.push({ ...gb, poly: c.poly, left: between[k], right: between[k + 1], p: pimp.query(gb).some((r) => contains(r, cx(gb), cy(gb))), vertical });
    });
  }
  for (const layer of ["MET1", "MET2", "MET3", "NWELL"] as LayerName[]) for (const s of of(layer)) add(s, s);

  // Same-layer connectivity.
  const byLayer = new Map<LayerName, SpatialIndex<Piece>>();
  for (const layer of CONDUCTORS) byLayer.set(layer, new SpatialIndex(pieces.filter((p) => p.layer === layer)));
  for (const p of pieces) {
    if (p.layer === "DIFF") {
      for (const q of byLayer.get("DIFF")!.query(p)) if (q !== p && touches(p, q) && !(q.shape === p.shape && q.channel && p.channel)) uf.union(p.idx, q.idx);
    } else for (const q of byLayer.get(p.layer)!.query(p)) if (q !== p && touches(p, q)) uf.union(p.idx, q.idx);
  }
  // Cuts.
  const cutLinks: [LayerName, LayerName[]][] = [["CONT", ["MET1", "DIFF", "POLY"]], ["VIA1", ["MET1", "MET2"]], ["VIA2", ["MET2", "MET3"]]];
  const cutList: { shape: LayoutRect; layer: LayerName; piece?: Piece }[] = [];
  for (const [cut, layers] of cutLinks) {
    for (const c of of(cut)) {
      const hit: Piece[] = [];
      for (const l of layers) for (const q of byLayer.get(l)!.query(c)) if (overlaps(q, c)) hit.push(q);
      for (let i = 1; i < hit.length; i++) uf.union(hit[0].idx, hit[i].idx);
      cutList.push({ shape: c, layer: cut, piece: hit[0] });
    }
  }
  const isP = (b: Box) => pimp.query(b).some((r) => contains(r, cx(b), cy(b)));
  const wellOf = (b: Box) => pieces.find((p) => p.layer === "NWELL" && contains(p, cx(b), cy(b)));
  const inDevMark = (b: Box) => devMarks.some((m) => contains(m, cx(b), cy(b)));
  // Well taps and the substrate.
  const substrate = uf.make();
  let hasSubTap = false;
  for (const p of pieces) {
    if (p.layer !== "DIFF" || inDevMark(p)) continue;
    const w = wellOf(p);
    const pType = isP(p);
    if (w && !pType && !p.channel) uf.union(w.idx, p.idx);
    if (!w && pType && !p.channel) {
      uf.union(substrate, p.idx);
      hasSubTap = true;
    }
  }
  // Labels.
  const labelsAt = new Map<number, Set<string>>();
  for (const lab of layout.labels) {
    const hit = byLayer.get(lab.layer)?.query({ x1: lab.x, y1: lab.y, x2: lab.x, y2: lab.y }).find((p) => contains(p, lab.x, lab.y));
    if (!hit) continue;
    const r = uf.find(hit.idx);
    if (!labelsAt.has(r)) labelsAt.set(r, new Set());
    labelsAt.get(r)!.add(lab.text);
  }
  for (const pin of layout.pins) {
    const hit = byLayer.get(pin.layer)?.query(pin).find((p) => contains(p, cx(pin), cy(pin)));
    if (!hit) continue;
    const r = uf.find(hit.idx);
    if (!labelsAt.has(r)) labelsAt.set(r, new Set());
    labelsAt.get(r)!.add(pin.net);
  }

  // Name nets.
  const members = new Map<number, Piece[]>();
  for (const p of pieces) {
    const r = uf.find(p.idx);
    members.set(r, [...(members.get(r) ?? []), p]);
  }
  const subRoot = uf.find(substrate);
  if (!members.has(subRoot)) members.set(subRoot, []);
  const nameOf = new Map<number, string>();
  const shorts: Extraction["shorts"] = [];
  const labelRoots = new Map<string, number[]>();
  for (const [r, set] of labelsAt) for (const l of set) labelRoots.set(l, [...(labelRoots.get(l) ?? []), r]);
  const opens: Extraction["opens"] = [];
  for (const [label, roots] of labelRoots) {
    if (roots.length < 2) continue;
    roots.sort((a, b) => (members.get(b)?.length ?? 0) - (members.get(a)?.length ?? 0));
    const parts = roots.map((_, i) => (i === 0 ? label : `${label}#${i + 1}`));
    opens.push({ label, parts });
  }
  let auto = 0;
  for (const r of members.keys()) {
    const set = [...(labelsAt.get(r) ?? [])].sort();
    if (set.length) {
      const primary = set[0];
      const roots = labelRoots.get(primary)!;
      const k = roots.indexOf(r);
      const name = k <= 0 ? primary : `${primary}#${k + 1}`;
      nameOf.set(r, name);
      if (set.length > 1) shorts.push({ labels: set, net: name });
    } else if (r === subRoot) nameOf.set(r, hasSubTap ? `net${++auto}` : "SUBSTRATE");
    else nameOf.set(r, `net${++auto}`);
  }
  const netOf = (p?: Piece) => (p ? nameOf.get(uf.find(p.idx))! : "?");
  const subName = nameOf.get(subRoot)!;

  // Devices.
  const devices: ExtractedDevice[] = [];
  type Fing = { kind: "nmos" | "pmos"; g: string; s: string; d: string; b: string; W: number; L: number; box: Box; tag?: string };
  const fings: Fing[] = [];
  for (const gt of gates) {
    const vertical = gt.vertical;
    const W = vertical ? gt.y2 - gt.y1 : gt.x2 - gt.x1;
    const L = vertical ? gt.x2 - gt.x1 : gt.y2 - gt.y1;
    const polyPiece = pieces.find((p) => p.shape === gt.poly);
    const well = wellOf(gt);
    const [s, d] = [netOf(gt.left), netOf(gt.right)];
    fings.push({ kind: gt.p ? "pmos" : "nmos", g: netOf(polyPiece), s, d, b: gt.p ? (well ? netOf(well) : "?") : subName, W, L, box: gt, ...(gt.poly.device ? { tag: gt.poly.device } : {}) });
  }
  const groups = new Map<string, Fing[]>();
  for (const f of fings) {
    const sd = [f.s, f.d].sort();
    const key = `${f.kind}|${f.g}|${sd.join(",")}|${f.b}|${f.L}|${f.tag ?? ""}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  let mi = 0;
  for (const fs of groups.values()) {
    const f = fs[0];
    devices.push({
      id: f.tag ?? `M${++mi}`,
      kind: f.kind,
      w: fs.reduce((a, x) => a + x.W, 0) / 1000,
      l: f.L / 1000,
      fingers: fs.length,
      m: 1,
      terms: { gate: f.g, source: f.s, drain: f.d, bulk: f.b },
      bbox: bboxOf(fs.map((x) => x.box)),
      ...(f.tag ? { tag: f.tag } : {}),
    });
  }
  // Resistors
  let ri = 0;
  for (const b of bodies) {
    const horiz = b.x2 - b.x1 >= b.y2 - b.y1;
    const ends: Box[] = horiz ? [{ x1: b.x1 - 1, y1: b.y1, x2: b.x1, y2: b.y2 }, { x1: b.x2, y1: b.y1, x2: b.x2 + 1, y2: b.y2 }] : [{ x1: b.x1, y1: b.y1 - 1, x2: b.x2, y2: b.y1 }, { x1: b.x1, y1: b.y2, x2: b.x2, y2: b.y2 + 1 }];
    const [pa, pb] = ends.map((e) => pieces.find((p) => p.layer === "POLY" && touches(p, e) && overlaps(p, e)));
    devices.push({ id: b.device ?? `R${++ri}`, kind: "resistor", w: (horiz ? b.y2 - b.y1 : b.x2 - b.x1) / 1000, l: (horiz ? b.x2 - b.x1 : b.y2 - b.y1) / 1000, fingers: 1, m: 1, terms: { plus: netOf(pa), minus: netOf(pb), substrate: subName }, bbox: b, ...(b.device ? { tag: b.device } : {}) });
  }
  // MIM capacitors
  let ci = 0;
  for (const m of of("MIM")) {
    const top = pieces.find((p) => p.layer === "MET3" && overlaps(p, m));
    const bot = pieces.find((p) => p.layer === "MET2" && overlaps(p, m));
    devices.push({ id: m.device ?? `C${++ci}`, kind: "capacitor", w: (m.x2 - m.x1) / 1000, l: (m.y2 - m.y1) / 1000, fingers: 1, m: 1, terms: { plus: netOf(top), minus: netOf(bot), substrate: subName }, bbox: m, ...(m.device ? { tag: m.device } : {}) });
  }
  // Diodes and bipolars
  let di = 0, qi = 0;
  for (const mk of of("DIODE")) {
    const ds = pieces.filter((p) => p.layer === "DIFF" && inside(p, mk));
    const an = ds.find((p) => isP(p)), ca = ds.find((p) => !isP(p));
    devices.push({ id: mk.device ?? `D${++di}`, kind: "diode", w: an ? (an.x2 - an.x1) / 1000 : 0, l: an ? (an.y2 - an.y1) / 1000 : 0, fingers: 1, m: 1, terms: { anode: netOf(an), cathode: netOf(ca) }, bbox: mk, ...(mk.device ? { tag: mk.device } : {}) });
  }
  for (const mk of of("BJT")) {
    const ds = pieces.filter((p) => p.layer === "DIFF" && inside(p, mk)).sort((a, b) => a.x1 - b.x1);
    const [e, b, c] = ds;
    const kind: DeviceKind = e && !isP(e) ? "npn" : "pnp";
    devices.push({ id: mk.device ?? `Q${++qi}`, kind, w: e ? (e.x2 - e.x1) / 1000 : 0, l: e ? (e.y2 - e.y1) / 1000 : 0, fingers: 1, m: 1, terms: { emitter: netOf(e), base: netOf(b), collector: netOf(c), substrate: subName }, bbox: mk, ...(mk.device ? { tag: mk.device } : {}) });
  }
  // Parallel passives / diodes / bipolars of one instance become a multiplier.
  const merged: ExtractedDevice[] = [];
  for (const d of devices) {
    if (d.kind === "nmos" || d.kind === "pmos") {
      merged.push(d);
      continue;
    }
    const twin = merged.find((o) => o.kind === d.kind && o.tag === d.tag && Math.abs(o.w - d.w) < 1e-6 && Math.abs(o.l - d.l) < 1e-6 && sameTerms(o, d));
    if (twin) {
      twin.m += 1;
      twin.bbox = bboxOf([twin.bbox, d.bbox]);
    } else merged.push(d);
  }

  const netOfShape = new Map<string, string>();
  for (const p of pieces) if (!netOfShape.has(p.shape.id)) netOfShape.set(p.shape.id, netOf(p));
  const nets: ExtractedNet[] = [...members.entries()].map(([r, ps]) => ({ name: nameOf.get(r)!, labels: [...(labelsAt.get(r) ?? [])], shapes: [...new Set(ps.map((p) => p.shape.id))] }));
  return {
    nets,
    netOfShape,
    devices: merged,
    shorts,
    opens,
    pieces: pieces.map((p) => ({ id: `p${p.idx}`, shape: p.shape.id, layer: p.layer, box: { x1: p.x1, y1: p.y1, x2: p.x2, y2: p.y2 }, net: netOf(p), ...(p.channel ? { channel: true } : {}) })),
    cuts: cutList.map((c) => ({ shape: c.shape.id, layer: c.layer, box: c.shape, net: netOf(c.piece) })),
    substrate: subName,
  };
}

function sameTerms(a: ExtractedDevice, b: ExtractedDevice): boolean {
  const unordered = (x: ExtractedDevice) => (x.kind === "resistor" ? [[x.terms.plus, x.terms.minus].sort().join(","), x.terms.substrate] : Object.entries(x.terms).sort().map(([k, v]) => `${k}=${v}`));
  return JSON.stringify(unordered(a)) === JSON.stringify(unordered(b));
}

// ---------- flightlines ----------

export interface Flightline {
  net: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** Ratsnest: for every net, a minimum spanning tree between its physically separate parts. */
export function computeFlightlines(layout: LayoutCell, extraction: Extraction = extractLayout(layout)): Flightline[] {
  const out: Flightline[] = [];
  const pieceAt = (t: LayoutTerminal) =>
    extraction.pieces.find((p) => p.layer === t.layer && contains(p.box, t.x, t.y)) ??
    extraction.pieces.find((p) => p.layer === t.layer && contains(p.box, t.x, t.y - 1));
  const byNet = new Map<string, { x: number; y: number; part: string }[]>();
  for (const t of layout.terminals) {
    const part = pieceAt(t)?.net ?? `${t.device}.${t.pin}`;
    byNet.set(t.net, [...(byNet.get(t.net) ?? []), { x: t.x, y: t.y, part }]);
  }
  for (const [net, pts] of byNet) {
    // one representative per physical part
    const parts = new Map<string, { x: number; y: number }[]>();
    for (const p of pts) parts.set(p.part, [...(parts.get(p.part) ?? []), p]);
    if (parts.size < 2) continue;
    const groups = [...parts.values()];
    const inTree = new Set([0]);
    while (inTree.size < groups.length) {
      let best: { d: number; a: { x: number; y: number }; b: { x: number; y: number }; k: number } | null = null;
      for (const i of inTree)
        for (let k = 0; k < groups.length; k++) {
          if (inTree.has(k)) continue;
          for (const a of groups[i])
            for (const b of groups[k]) {
              const d = Math.hypot(a.x - b.x, a.y - b.y);
              if (!best || d < best.d) best = { d, a, b, k };
            }
        }
      if (!best) break;
      inTree.add(best.k);
      out.push({ net, x1: best.a.x, y1: best.a.y, x2: best.b.x, y2: best.b.y });
    }
  }
  return out;
}

export interface RatsnestLine {
  net: string;
  from: { x: number; y: number };
  to: { x: number; y: number };
}

/**
 * Unrouted ratsnest flylines across terminals, pins and metal shapes.
 * Uses extracted geometric connected components and a minimum spanning tree per net.
 */
export function computeRatsnest(layout: LayoutCell, extraction: Extraction = extractLayout(layout)): RatsnestLine[] {
  const out: RatsnestLine[] = [];
  const pieceAt = (layer: LayerName, x: number, y: number) =>
    extraction.pieces.find((p) => p.layer === layer && contains(p.box, x, y)) ??
    extraction.pieces.find((p) => p.layer === layer && contains(p.box, x, y - 1));

  const byNet = new Map<string, { x: number; y: number; part: string }[]>();
  const addAnchor = (net: string, x: number, y: number, part: string) => {
    if (!net) return;
    const list = byNet.get(net);
    if (list) list.push({ x, y, part });
    else byNet.set(net, [{ x, y, part }]);
  };

  for (const t of layout.terminals) {
    const part = pieceAt(t.layer, t.x, t.y)?.net ?? `term:${t.device}.${t.pin}`;
    addAnchor(t.net, t.x, t.y, part);
  }
  for (const pin of layout.pins) {
    const px = cx(pin), py = cy(pin);
    const part = pieceAt(pin.layer, px, py)?.net ?? `pin:${pin.name}:${px},${py}`;
    addAnchor(pin.net, px, py, part);
  }
  // Include explicitly-netted routing shapes for nets that have no terminals (e.g. hand-drawn layouts).
  for (const s of layout.shapes) {
    if (!s.net || !ROUTING.includes(s.layer)) continue;
    if (layout.terminals.some((t) => t.net === s.net)) continue;
    const part = extraction.netOfShape.get(s.id) ?? `shape:${s.id}`;
    addAnchor(s.net, cx(s), cy(s), part);
  }

  for (const [net, pts] of byNet) {
    const parts = new Map<string, { x: number; y: number }[]>();
    for (const p of pts) {
      const list = parts.get(p.part);
      if (list) list.push({ x: p.x, y: p.y });
      else parts.set(p.part, [{ x: p.x, y: p.y }]);
    }
    if (parts.size < 2) continue;
    const groups = [...parts.values()];
    const inTree = new Set([0]);
    while (inTree.size < groups.length) {
      let best: { d: number; a: { x: number; y: number }; b: { x: number; y: number }; k: number } | null = null;
      for (const i of inTree) {
        for (let k = 0; k < groups.length; k++) {
          if (inTree.has(k)) continue;
          for (const a of groups[i]) {
            for (const b of groups[k]) {
              const d = Math.hypot(a.x - b.x, a.y - b.y);
              if (!best || d < best.d) best = { d, a, b, k };
            }
          }
        }
      }
      if (!best) break;
      inTree.add(best.k);
      out.push({ net, from: { x: best.a.x, y: best.a.y }, to: { x: best.b.x, y: best.b.y } });
    }
  }
  return out;
}

// ---------- DRC ----------

export interface DrcViolation {
  id: string;
  rule: "width" | "spacing" | "enclosure" | "area";
  layer: LayerName;
  bbox: Box;
  /** Measured and required values (nm, or nm^2 for area). */
  value: number;
  required: number;
  shapes: string[];
  message: string;
  fix: string;
}

const um = (nm: number) => `${(nm / 1000).toFixed(3).replace(/\.?0+$/, "")} µm`;

function isPmosDiff(d: LayoutRect, polys: SpatialIndex<LayoutRect>, pimps: SpatialIndex<LayoutRect>): boolean {
  if (!pimps.query(d).some((p) => contains(p, cx(d), cy(d)))) return false;
  return polys.query(d).some((p) => overlaps(p, d));
}

/**
 * Checks minimum width, spacing (between shapes of different nets, and between any two
 * cuts), enclosure and area. With `region`, only shapes touching it are checked, for fast
 * incremental checks while editing.
 */
export function runDrc(layout: LayoutCell, rules: DrcRules = layout.rules, opts: { region?: Box; limit?: number } = {}): DrcViolation[] {
  const out: DrcViolation[] = [];
  const limit = opts.limit ?? 5000;
  const region = opts.region;
  const inRegion = (s: Box) => !region || overlaps(grow(region, rules.lambda * 10), s) || touches(region, s);
  const all = layout.shapes.filter((s) => s.layer !== "BOUNDARY");
  const byLayer = new Map<LayerName, LayoutRect[]>();
  for (const s of all) byLayer.set(s.layer, [...(byLayer.get(s.layer) ?? []), s]);
  const index = new Map<LayerName, SpatialIndex<LayoutRect>>();
  const idx = (l: LayerName) => {
    if (!index.has(l)) index.set(l, new SpatialIndex(byLayer.get(l) ?? []));
    return index.get(l)!;
  };
  let n = 0;
  const push = (v: Omit<DrcViolation, "id">) => {
    if (out.length < limit) out.push({ id: `drc${++n}`, ...v });
  };

  // width
  for (const [layer, min] of Object.entries(rules.minWidth) as [LayerName, number][]) {
    for (const s of byLayer.get(layer) ?? []) {
      if (!inRegion(s)) continue;
      const w = Math.min(s.x2 - s.x1, s.y2 - s.y1);
      if (w >= min) continue;
      // a narrow sliver fully inside wider same-layer shapes is not a violation
      const others = idx(layer).query(s).filter((o) => o !== s && Math.min(o.x2 - o.x1, o.y2 - o.y1) >= min);
      if (covered(s, others)) continue;
      push({ rule: "width", layer, bbox: { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }, value: w, required: min, shapes: [s.id], message: `${LAYER[layer].label} is ${um(w)} wide; the minimum is ${um(min)}.`, fix: `Widen this ${LAYER[layer].label.toLowerCase()} shape to at least ${um(min)}.` });
    }
  }
  // spacing
  const cutLayers = new Set(LAYERS.filter((l) => l.kind === "cut").map((l) => l.name));
  for (const [layer, min] of Object.entries(rules.minSpacing) as [LayerName, number][]) {
    const list = byLayer.get(layer) ?? [];
    const ix = idx(layer);
    const seen = new Set<string>();
    // shapes of one connected island (e.g. a dogbone diffusion) are not spaced against each other
    const island = new UnionFind();
    const isl = new Map<LayoutRect, number>();
    if (!cutLayers.has(layer)) {
      for (const s of list) isl.set(s, island.make());
      for (const a of list) for (const b of ix.query(a)) if (a !== b && touches(a, b)) island.union(isl.get(a)!, isl.get(b)!);
    }
    for (const a of list) {
      if (!inRegion(a)) continue;
      for (const b of ix.query(grow(a, min))) {
        if (a === b) continue;
        const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (touches(a, b) || overlaps(a, b)) continue;
        if (!cutLayers.has(layer) && a.net !== undefined && a.net === b.net) continue;
        if (!cutLayers.has(layer) && island.find(isl.get(a)!) === island.find(isl.get(b)!)) continue;
        const dx = Math.max(0, Math.max(a.x1, b.x1) - Math.min(a.x2, b.x2));
        const dy = Math.max(0, Math.max(a.y1, b.y1) - Math.min(a.y2, b.y2));
        const d = Math.hypot(dx, dy);
        if (d >= min) continue;
        const gapBox: Box = { x1: Math.min(a.x2, b.x2, Math.max(a.x1, b.x1)), y1: Math.min(a.y2, b.y2, Math.max(a.y1, b.y1)), x2: Math.max(a.x1, b.x1, Math.min(a.x2, b.x2)), y2: Math.max(a.y1, b.y1, Math.min(a.y2, b.y2)) };
        const nets = a.net !== undefined && b.net !== undefined && a.net !== b.net ? ` (nets ${a.net} and ${b.net})` : "";
        push({ rule: "spacing", layer, bbox: gapBox, value: Math.round(d), required: min, shapes: [a.id, b.id], message: `${LAYER[layer].label} shapes are ${um(Math.round(d))} apart${nets}; the minimum is ${um(min)}.`, fix: `Move them apart by ${um(Math.ceil(min - d))} more, or merge them if they are the same net.` });
      }
    }
  }
  // enclosure
  const polys = idx("POLY"), pimps = idx("PIMP");
  for (const rule of rules.minEnclosure) {
    for (const s of byLayer.get(rule.inner) ?? []) {
      if (!inRegion(s)) continue;
      if (rule.only === "pmos" && !isPmosDiff(s, polys, pimps)) continue;
      const need = grow(s, rule.value);
      const cover = rule.outer.flatMap((l) => idx(l).query(need));
      if (covered(need, cover)) continue;
      // how much enclosure there actually is (0 when not covered at all)
      let got = 0;
      for (let e = rule.value - 5; e >= 0; e -= 5) if (covered(grow(s, e), cover)) { got = e; break; }
      const outerNames = rule.outer.map((l) => LAYER[l].label.toLowerCase()).join(" or ");
      push({ rule: "enclosure", layer: rule.inner, bbox: { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }, value: got, required: rule.value, shapes: [s.id], message: `${rule.note}: ${LAYER[rule.inner].label} needs ${um(rule.value)} of ${outerNames} around it${covered(s, cover) ? ` (has ${um(got)})` : " (it is not covered)"}.`, fix: `Extend the ${outerNames} so it reaches ${um(rule.value)} beyond every edge of this ${LAYER[rule.inner].label.toLowerCase()}.` });
    }
  }
  // area of connected same-layer groups
  for (const [layer, min] of Object.entries(rules.minArea) as [LayerName, number][]) {
    const list = byLayer.get(layer) ?? [];
    const ix = idx(layer);
    const uf = new UnionFind();
    const id = new Map<LayoutRect, number>();
    for (const s of list) id.set(s, uf.make());
    for (const a of list) for (const b of ix.query(a)) if (a !== b && touches(a, b)) uf.union(id.get(a)!, id.get(b)!);
    const groups = new Map<number, LayoutRect[]>();
    for (const s of list) {
      const r = uf.find(id.get(s)!);
      groups.set(r, [...(groups.get(r) ?? []), s]);
    }
    for (const g of groups.values()) {
      if (!g.some(inRegion)) continue;
      const a = unionArea(g);
      if (a >= min) continue;
      push({ rule: "area", layer, bbox: bboxOf(g), value: a, required: min, shapes: g.map((s) => s.id), message: `${LAYER[layer].label} island has ${(a / 1e6).toFixed(4)} µm² of area; the minimum is ${(min / 1e6).toFixed(4)} µm².`, fix: `Enlarge this ${LAYER[layer].label.toLowerCase()} island (or join it to a larger one).` });
    }
  }
  return out;
}

// ---------- LVS ----------

export interface LvsDevice {
  id: string;
  kind: DeviceKind;
  w: number;
  l: number;
  fingers: number;
  m: number;
  terms: Partial<Record<TermRole, string>>;
  /** PDK device id (schematic side). */
  device?: string;
}

export interface LvsReport {
  clean: boolean;
  matchedDevices: { schematic: string; layout: string; kind: DeviceKind }[];
  missingInLayout: LvsDevice[];
  extraInLayout: LvsDevice[];
  paramMismatches: { schematic: string; layout: string; param: string; schematicValue: number; layoutValue: number }[];
  netMismatches: { kind: "short" | "open" | "terminal" | "missing"; nets: string[]; device?: string; message: string }[];
  summary: string;
  counts: { schematicDevices: number; layoutDevices: number; schematicNets: number; layoutNets: number };
  extraction: Extraction;
}

/** The PDK devices of a circuit as LVS sees them (parallel devices combined). */
export function schematicDevices(circuit: Circuit, pdk: Pdk): LvsDevice[] {
  const out: LvsDevice[] = [];
  for (const inst of circuit.instances) {
    if (!("device" in inst)) continue;
    const dev = findDevice(pdk, inst.device);
    const p = paramsOf(dev, inst);
    const m = Math.max(1, Math.round(p.m ?? 1));
    const terms: Partial<Record<TermRole, string>> = {};
    for (const pin of dev.pins) terms[pin.role] = inst.conn[pin.name] ?? (pin.role === "bulk" || pin.role === "substrate" ? circuit.ground : "");
    if (dev.kind === "nmos" || dev.kind === "pmos") {
      const fk = fingerKey(dev);
      out.push({ id: inst.id, kind: dev.kind, device: dev.id, w: (p.w ?? 1) * m, l: p.l ?? 0, fingers: Math.max(1, Math.round(fk ? p[fk] : 1)) * m, m: 1, terms });
    } else out.push({ id: inst.id, kind: dev.kind, device: dev.id, w: p.w ?? 0, l: p.l ?? 0, fingers: 1, m, terms });
  }
  return out;
}

const SD_KINDS = new Set<DeviceKind>(["nmos", "pmos"]);
function termsMatch(s: LvsDevice, l: LvsDevice | ExtractedDevice): { equal: number; total: number } {
  let equal = 0, total = 0;
  const roles = Object.keys(s.terms) as TermRole[];
  const pairUnordered = (a: TermRole, b: TermRole) => {
    total += 2;
    const sa = [s.terms[a], s.terms[b]].sort().join(","), la = [l.terms[a], l.terms[b]].sort().join(",");
    if (sa === la) equal += 2;
    else if (s.terms[a] === l.terms[a] || s.terms[a] === l.terms[b] || s.terms[b] === l.terms[a] || s.terms[b] === l.terms[b]) equal += 1;
  };
  const done = new Set<TermRole>();
  if (SD_KINDS.has(s.kind)) {
    pairUnordered("source", "drain");
    done.add("source");
    done.add("drain");
  } else if (s.kind === "resistor") {
    pairUnordered("plus", "minus");
    done.add("plus");
    done.add("minus");
  }
  for (const r of roles) {
    if (done.has(r)) continue;
    total++;
    if (s.terms[r] === l.terms[r]) equal++;
  }
  return { equal, total };
}

function closeEnough(a: number, b: number) {
  return Math.abs(a - b) <= Math.max(0.006, 0.02 * Math.max(Math.abs(a), Math.abs(b)));
}

/**
 * Layout versus schematic: extracts devices and nets from the layout geometry and compares
 * them with the circuit's PDK devices (device type, W, L, fingers, multiplier, and the net
 * on every terminal).
 */
export function runLvs(circuit: Circuit, layout: LayoutCell, env: LayoutEnv): LvsReport {
  const ex = extractLayout(layout);
  const sch = schematicDevices(circuit, env.pdk);
  const lay: LvsDevice[] = ex.devices.map((d) => ({ id: d.id, kind: d.kind, w: d.w, l: d.l, fingers: d.fingers, m: d.m, terms: d.terms }));

  // Name unlabeled layout nets from devices that otherwise match (simple propagation).
  const rename = (from: string, to: string) => {
    for (const d of lay) for (const k of Object.keys(d.terms) as TermRole[]) if (d.terms[k] === from) d.terms[k] = to;
  };
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const s of sch) {
      for (const l of lay) {
        if (l.kind !== s.kind) continue;
        const unknown = (Object.keys(s.terms) as TermRole[]).filter((k) => /^net\d+$/.test(l.terms[k] ?? "") && l.terms[k] !== s.terms[k]);
        if (!unknown.length) continue;
        const { equal, total } = termsMatch(s, l);
        if (equal + unknown.length === total && !SD_KINDS.has(s.kind)) {
          for (const k of unknown) rename(l.terms[k]!, s.terms[k]!);
          changed = true;
        } else if (equal + unknown.length === total && unknown.every((k) => k !== "source" && k !== "drain")) {
          for (const k of unknown) rename(l.terms[k]!, s.terms[k]!);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  const matched: LvsReport["matchedDevices"] = [];
  const params: LvsReport["paramMismatches"] = [];
  const netMis: LvsReport["netMismatches"] = [];
  const freeL = new Set(lay);
  const freeS = new Set(sch);
  const paramDiff = (s: LvsDevice, l: LvsDevice) => {
    const diffs: { param: string; a: number; b: number }[] = [];
    if (s.kind === "npn" || s.kind === "pnp") {
      if (s.m !== l.m) diffs.push({ param: "m", a: s.m, b: l.m });
      return diffs;
    }
    if (!closeEnough(s.w, l.w)) diffs.push({ param: "w", a: s.w, b: l.w });
    if (!closeEnough(s.l, l.l)) diffs.push({ param: "l", a: s.l, b: l.l });
    if (SD_KINDS.has(s.kind) ? s.fingers !== l.fingers : s.m !== l.m) diffs.push(SD_KINDS.has(s.kind) ? { param: "fingers", a: s.fingers, b: l.fingers } : { param: "m", a: s.m, b: l.m });
    return diffs;
  };
  // pass 1: same terminals and parameters; pass 2: same terminals
  for (const strict of [true, false]) {
    for (const s of [...freeS]) {
      const cands = [...freeL].filter((l) => l.kind === s.kind && (() => { const t = termsMatch(s, l); return t.equal === t.total; })());
      const pick = cands.find((l) => !strict || paramDiff(s, l).length === 0) ?? (strict ? undefined : cands[0]);
      if (!pick) continue;
      freeS.delete(s);
      freeL.delete(pick);
      matched.push({ schematic: s.id, layout: pick.id, kind: s.kind });
      for (const d of paramDiff(s, pick)) params.push({ schematic: s.id, layout: pick.id, param: d.param, schematicValue: d.a, layoutValue: d.b });
    }
  }
  // pass 3: same kind, most terminals in common -> wiring difference
  for (const s of [...freeS]) {
    let best: { l: LvsDevice; score: number } | null = null;
    for (const l of freeL) {
      if (l.kind !== s.kind) continue;
      const t = termsMatch(s, l);
      if (t.equal * 2 >= t.total && (!best || t.equal > best.score)) best = { l, score: t.equal };
    }
    if (!best) continue;
    freeS.delete(s);
    freeL.delete(best.l);
    matched.push({ schematic: s.id, layout: best.l.id, kind: s.kind });
    for (const role of Object.keys(s.terms) as TermRole[]) {
      const want = s.terms[role], got = best.l.terms[role];
      if (want === got) continue;
      if ((role === "source" || role === "drain") && (want === best.l.terms.source || want === best.l.terms.drain)) continue;
      if ((role === "plus" || role === "minus") && (want === best.l.terms.plus || want === best.l.terms.minus)) continue;
      netMis.push({ kind: "terminal", nets: [want ?? "", got ?? ""], device: s.id, message: `${s.id}.${role} is on ${want} in the schematic but on ${got} in the layout.` });
    }
    for (const d of paramDiff(s, best.l)) params.push({ schematic: s.id, layout: best.l.id, param: d.param, schematicValue: d.a, layoutValue: d.b });
  }
  for (const sh of ex.shorts) netMis.push({ kind: "short", nets: sh.labels, message: `Nets ${sh.labels.join(" and ")} are shorted together in the layout.` });
  for (const op of ex.opens) netMis.push({ kind: "open", nets: op.parts, message: `Net ${op.label} is split into ${op.parts.length} unconnected pieces in the layout.` });
  const schNets = new Set(sch.flatMap((d) => Object.values(d.terms).filter((x): x is string => !!x)));
  const layNets = new Set(lay.flatMap((d) => Object.values(d.terms).filter((x): x is string => !!x)));
  for (const n of schNets) if (!layNets.has(n) && !ex.nets.some((x) => x.labels.includes(n))) netMis.push({ kind: "missing", nets: [n], message: `Net ${n} does not appear in the layout.` });

  const missing = [...freeS];
  const extra = [...freeL];
  const clean = !missing.length && !extra.length && !params.length && !netMis.length;
  const parts: string[] = [];
  parts.push(`${matched.length} of ${sch.length} schematic devices matched`);
  if (missing.length) parts.push(`${missing.length} missing in layout (${missing.map((d) => d.id).join(", ")})`);
  if (extra.length) parts.push(`${extra.length} extra in layout`);
  if (params.length) parts.push(`${params.length} parameter mismatch${params.length > 1 ? "es" : ""}`);
  if (netMis.length) parts.push(`${netMis.length} net problem${netMis.length > 1 ? "s" : ""}`);
  return {
    clean,
    matchedDevices: matched,
    missingInLayout: missing,
    extraInLayout: extra,
    paramMismatches: params,
    netMismatches: netMis,
    summary: clean ? `LVS clean: ${sch.length} devices and ${schNets.size} nets match.` : parts.join("; ") + ".",
    counts: { schematicDevices: sch.length, layoutDevices: lay.length, schematicNets: schNets.size, layoutNets: ex.nets.length },
    extraction: ex,
  };
}

// ---------- GDSII ----------

export interface GdsExportOptions {
  /** Per-layer GDS numbers, e.g. from a PDK package's layer map. */
  layerMap?: Partial<Record<LayerName, { layer: number; datatype: number; pinDatatype?: number; textType?: number }>>;
  libName?: string;
  /** Leave out marker layers (RES/MIM/... are kept; only BOUNDARY is dropped). */
  dropBoundary?: boolean;
}

/** A layout cell as a GDS library (1 nm database unit, 1 µm user unit). */
export function layoutToGds(layout: LayoutCell, opts: GdsExportOptions = {}): GdsLibrary {
  const map = (l: LayerName) => {
    const o = opts.layerMap?.[l];
    const d = LAYER[l];
    return { layer: o?.layer ?? d.gds.layer, datatype: o?.datatype ?? d.gds.datatype, pinDatatype: o?.pinDatatype ?? d.pinDatatype, textType: o?.textType ?? d.textType };
  };
  const cell: GdsCell = {
    name: layout.name.replace(/[^A-Za-z0-9_$]/g, "_") || "top",
    boxes: [
      ...layout.shapes.filter((s) => !(opts.dropBoundary && s.layer === "BOUNDARY")).map((s) => ({ layer: map(s.layer).layer, datatype: map(s.layer).datatype, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 })),
      ...layout.pins.map((p) => ({ layer: map(p.layer).layer, datatype: map(p.layer).pinDatatype, x1: p.x1, y1: p.y1, x2: p.x2, y2: p.y2 })),
    ],
    texts: layout.labels.map((t) => ({ layer: map(t.layer).layer, texttype: map(t.layer).textType, x: Math.round(t.x), y: Math.round(t.y), text: t.text })),
  };
  return { name: opts.libName ?? `${cell.name}_lib`, userUnit: 0.001, dbUnit: 1e-9, cells: [cell] };
}

/** One-click `.gds` bytes for a layout. */
export function exportGds(layout: LayoutCell, opts: GdsExportOptions = {}): Uint8Array {
  return writeGds(layoutToGds(layout, opts));
}

/** Reads a GDS stream back into a layout cell (shapes and labels on known layers). */
export function gdsToLayout(bytes: Uint8Array, pdk: Pdk, opts: GdsExportOptions & { cell?: string } = {}): LayoutCell {
  const lib = readGds(bytes);
  const cell = lib.cells.find((c) => c.name === opts.cell) ?? lib.cells[lib.cells.length - 1];
  if (!cell) throw new Error("The GDS file has no cells");
  const scale = lib.dbUnit / 1e-9;
  const lookup = (layer: number, datatype: number, kind: "shape" | "pin" | "text"): LayerName | undefined => {
    for (const l of LAYERS) {
      const o = opts.layerMap?.[l.name];
      const g = o?.layer ?? l.gds.layer;
      const dt = kind === "shape" ? o?.datatype ?? l.gds.datatype : kind === "pin" ? o?.pinDatatype ?? l.pinDatatype : o?.textType ?? l.textType;
      if (g === layer && dt === datatype) return l.name;
    }
    return undefined;
  };
  const shapes: LayoutRect[] = [];
  const pins: LayoutPin[] = [];
  const s = (v: number) => Math.round(v * scale);
  for (const b of cell.boxes ?? []) {
    const l = lookup(b.layer, b.datatype, "shape");
    if (l) shapes.push({ id: newShapeId("g"), layer: l, x1: s(b.x1), y1: s(b.y1), x2: s(b.x2), y2: s(b.y2) });
    else {
      const pl = lookup(b.layer, b.datatype, "pin");
      if (pl) pins.push({ name: "", net: "", layer: pl, x1: s(b.x1), y1: s(b.y1), x2: s(b.x2), y2: s(b.y2) });
    }
  }
  for (const p of cell.polygons ?? []) {
    const l = lookup(p.layer, p.datatype, "shape");
    if (!l) continue;
    const xs = p.points.map((q) => q[0]), ys = p.points.map((q) => q[1]);
    shapes.push({ id: newShapeId("g"), layer: l, x1: s(Math.min(...xs)), y1: s(Math.min(...ys)), x2: s(Math.max(...xs)), y2: s(Math.max(...ys)) });
  }
  const labels: LayoutLabel[] = [];
  for (const t of cell.texts ?? []) {
    const l = lookup(t.layer, t.texttype, "text");
    if (l) labels.push({ text: t.text, layer: l, x: s(t.x), y: s(t.y) });
  }
  for (const p of pins) {
    const lab = labels.find((t) => t.layer === p.layer && contains(p, t.x, t.y));
    if (lab) {
      p.name = lab.text;
      p.net = lab.text;
    }
  }
  const rules = deriveRules(pdk);
  return { name: cell.name, pdk: pdk.id, lambda: rules.lambda, shapes, labels, pins: pins.filter((p) => p.net), devices: [], terminals: [], ports: pins.filter((p) => p.net).map((p) => p.net), bbox: bboxOf(shapes), rules, notes: [] };
}

export { boxPoints };

/** Total drawn area of the cell boundary in µm². */
export function layoutArea(layout: LayoutCell): number {
  return ((layout.bbox.x2 - layout.bbox.x1) / 1000) * ((layout.bbox.y2 - layout.bbox.y1) / 1000);
}

export const ROUTING_LAYERS = ROUTING;

// ---------- interactive layout editing ----------

const snapToGrid = (v: number, gridNm: number) => Math.round(v / gridNm) * gridNm || 0;
const resolveGridNm = (gridUm?: number) => (gridUm && gridUm > 0 ? Math.max(1, Math.round(gridUm * 1000)) : 5);

/** Recomputes cell bbox and updates any BOUNDARY marker shape after geometry edits. */
function withUpdatedBounds(layout: LayoutCell, shapes: LayoutRect[], extras: Partial<LayoutCell> = {}): LayoutCell {
  const nonBoundary = shapes.filter((s) => s.layer !== "BOUNDARY");
  const raw = nonBoundary.length ? grow(bboxOf(nonBoundary), 2 * layout.lambda) : { x1: 0, y1: 0, x2: 0, y2: 0 };
  const bbox: Box = { x1: snap(raw.x1), y1: snap(raw.y1), x2: snap(raw.x2), y2: snap(raw.y2) };
  const hasBoundary = shapes.some((s) => s.layer === "BOUNDARY");
  const nextShapes = hasBoundary
    ? shapes.map((s) => (s.layer === "BOUNDARY" ? { ...s, ...bbox } : s))
    : shapes;
  return { ...layout, ...extras, shapes: nextShapes, bbox };
}

/** Collects device ids and owned shapes for an instance (including its matched pair partner). */
function instanceGroup(layout: LayoutCell, instId: string): { dev: LayoutDevice; ids: Set<string>; owned: Set<string> } | null {
  const dev = layout.devices.find((d) => d.id === instId);
  if (!dev) return null;
  const ids = new Set<string>([dev.id]);
  if (dev.matchedWith) ids.add(dev.matchedWith);
  const owned = new Set<string>();
  for (const s of layout.shapes) {
    if (s.layer === "BOUNDARY") continue;
    if (s.device && ids.has(s.device)) {
      owned.add(s.id);
    } else if (!s.device && s.role !== "route" && s.role !== "user" && s.role !== "cell" && inside(s, dev.bbox)) {
      owned.add(s.id);
    }
  }
  return { dev, ids, owned };
}

function normBox(x1: number, y1: number, x2: number, y2: number): Box {
  return { x1: Math.min(x1, x2), y1: Math.min(y1, y2), x2: Math.max(x1, x2), y2: Math.max(y1, y2) };
}

/**
 * Translates a layout instance (its shapes, pins, labels, terminals and bbox) by `(dx, dy)` nm,
 * snapped to the PDK grid (`gridUm`, default 0.005 µm = 5 nm). Pure: returns a new `LayoutCell`.
 */
export function moveLayoutInstance(
  layout: LayoutCell,
  instId: string,
  dx: number,
  dy: number,
  opts: { gridUm?: number } = {},
): LayoutCell {
  const grp = instanceGroup(layout, instId);
  if (!grp) return layout;
  const gridNm = resolveGridNm(opts.gridUm);
  const sdx = snapToGrid(dx, gridNm);
  const sdy = snapToGrid(dy, gridNm);
  if (sdx === 0 && sdy === 0) return layout;
  const { dev, ids, owned } = grp;
  const mvBox = (b: Box): Box => ({ x1: b.x1 + sdx, y1: b.y1 + sdy, x2: b.x2 + sdx, y2: b.y2 + sdy });

  const shapes = layout.shapes.map((s) => (owned.has(s.id) ? { ...s, ...mvBox(s) } : s));
  const labels = layout.labels.map((l) => (contains(dev.bbox, l.x, l.y) ? { ...l, x: l.x + sdx, y: l.y + sdy } : l));
  const pins = layout.pins.map((p) => (inside(p, dev.bbox) ? { ...p, ...mvBox(p) } : p));
  const terminals = layout.terminals.map((t) => (ids.has(t.device) ? { ...t, x: t.x + sdx, y: t.y + sdy } : t));
  const devices = layout.devices.map((d) => (ids.has(d.id) ? { ...d, bbox: mvBox(d.bbox) } : d));
  return withUpdatedBounds(layout, shapes, { labels, pins, terminals, devices });
}

/**
 * Rotates a layout instance by `90° × turns` clockwise around its grid-snapped center.
 * Preserves all widths, spacings and enclosures exactly on grid.
 */
export function rotateLayoutInstance(
  layout: LayoutCell,
  instId: string,
  opts: { turns?: 1 | 2 | 3; gridUm?: number } = {},
): LayoutCell {
  const grp = instanceGroup(layout, instId);
  if (!grp) return layout;
  const turns = opts.turns ?? 1;
  const gridNm = resolveGridNm(opts.gridUm);
  const { dev, ids, owned } = grp;
  const px = snapToGrid((dev.bbox.x1 + dev.bbox.x2) / 2, gridNm);
  const py = snapToGrid((dev.bbox.y1 + dev.bbox.y2) / 2, gridNm);
  const rotPt = (x: number, y: number): { x: number; y: number } => {
    let rx = x - px, ry = y - py;
    for (let k = 0; k < turns; k++) {
      const nx = ry;
      const ny = -rx;
      rx = nx;
      ry = ny;
    }
    return { x: snapToGrid(px + rx, gridNm), y: snapToGrid(py + ry, gridNm) };
  };
  const rotBox = (b: Box): Box => {
    const a = rotPt(b.x1, b.y1);
    const c = rotPt(b.x2, b.y2);
    return normBox(a.x, a.y, c.x, c.y);
  };

  const shapes = layout.shapes.map((s) => (owned.has(s.id) ? { ...s, ...rotBox(s) } : s));
  const labels = layout.labels.map((l) => {
    if (!contains(dev.bbox, l.x, l.y)) return l;
    const p = rotPt(l.x, l.y);
    return { ...l, x: p.x, y: p.y };
  });
  const pins = layout.pins.map((p) => (inside(p, dev.bbox) ? { ...p, ...rotBox(p) } : p));
  const terminals = layout.terminals.map((t) => {
    if (!ids.has(t.device)) return t;
    const p = rotPt(t.x, t.y);
    return { ...t, x: p.x, y: p.y };
  });
  const devices = layout.devices.map((d) => (ids.has(d.id) ? { ...d, bbox: rotBox(d.bbox) } : d));
  return withUpdatedBounds(layout, shapes, { labels, pins, terminals, devices });
}

/**
 * Mirrors a layout instance across its grid-snapped center axis (`"x"` mirrors left↔right, `"y"` mirrors top↔bottom).
 */
export function flipLayoutInstance(
  layout: LayoutCell,
  instId: string,
  axis: "x" | "y",
  opts: { gridUm?: number } = {},
): LayoutCell {
  const grp = instanceGroup(layout, instId);
  if (!grp) return layout;
  const gridNm = resolveGridNm(opts.gridUm);
  const { dev, ids, owned } = grp;
  const sumX = snapToGrid(dev.bbox.x1 + dev.bbox.x2, gridNm);
  const sumY = snapToGrid(dev.bbox.y1 + dev.bbox.y2, gridNm);
  const flipPt = (x: number, y: number) =>
    axis === "x"
      ? { x: snapToGrid(sumX - x, gridNm), y }
      : { x, y: snapToGrid(sumY - y, gridNm) };
  const flipBox = (b: Box): Box => {
    const a = flipPt(b.x1, b.y1);
    const c = flipPt(b.x2, b.y2);
    return normBox(a.x, a.y, c.x, c.y);
  };

  const shapes = layout.shapes.map((s) => (owned.has(s.id) ? { ...s, ...flipBox(s) } : s));
  const labels = layout.labels.map((l) => {
    if (!contains(dev.bbox, l.x, l.y)) return l;
    const p = flipPt(l.x, l.y);
    return { ...l, x: p.x, y: p.y };
  });
  const pins = layout.pins.map((p) => (inside(p, dev.bbox) ? { ...p, ...flipBox(p) } : p));
  const terminals = layout.terminals.map((t) => {
    if (!ids.has(t.device)) return t;
    const p = flipPt(t.x, t.y);
    return { ...t, x: p.x, y: p.y };
  });
  const devices = layout.devices.map((d) => (ids.has(d.id) ? { ...d, bbox: flipBox(d.bbox) } : d));
  return withUpdatedBounds(layout, shapes, { labels, pins, terminals, devices });
}

export interface RouteSegmentOptions {
  net: string;
  layer: LayerName;
  points: { x: number; y: number }[];
  /** Wire width in nm (defaults to a DRC-clean routing width on `layer`). */
  width?: number;
  /** If set and different from `layer`, automatically inserts a valid via stack at `points[0]`. */
  startLayer?: LayerName;
  /** If set and different from `layer`, automatically inserts a valid via stack at `points[last]`. */
  endLayer?: LayerName;
  gridUm?: number;
}

const VIA_STACK_ORDER: LayerName[] = ["POLY", "MET1", "MET2", "MET3"];
const CUT_BETWEEN: Record<string, LayerName> = {
  "DIFF|MET1": "CONT",
  "MET1|DIFF": "CONT",
  "POLY|MET1": "CONT",
  "MET1|POLY": "CONT",
  "MET1|MET2": "VIA1",
  "MET2|MET1": "VIA1",
  "MET2|MET3": "VIA2",
  "MET3|MET2": "VIA2",
};

function layerIndexInStack(layer: LayerName): number {
  if (layer === "DIFF") return 0;
  return VIA_STACK_ORDER.indexOf(layer);
}

/** Appends a DRC-clean via stack connecting `fromLayer` to `toLayer` centered at `(x, y)`. */
function pushViaStack(
  added: LayoutRect[],
  x: number,
  y: number,
  fromLayer: LayerName,
  toLayer: LayerName,
  net: string,
  rules: DrcRules,
  gridNm: number,
) {
  if (fromLayer === toLayer) return;
  const a = layerIndexInStack(fromLayer);
  const b = layerIndexInStack(toLayer);
  if (a < 0 || b < 0 || a === b) return;
  const dir = a < b ? 1 : -1;
  const lam = rules.lambda;

  const padHalfFor = (layer: LayerName, cutLayer: LayerName, cutHalf: number): number => {
    const enc = rules.minEnclosure.find((r) => r.inner === cutLayer && r.outer.includes(layer))?.value ?? lam;
    const minW = rules.minWidth[layer] ?? 3 * lam;
    const minA = rules.minArea[layer] ?? 0;
    const need = Math.max(cutHalf + enc, minW / 2, Math.sqrt(minA) / 2);
    return Math.ceil(need / gridNm) * gridNm;
  };

  for (let i = a; i !== b; i += dir) {
    const l1 = i === 0 && fromLayer === "DIFF" ? "DIFF" : VIA_STACK_ORDER[i];
    const nextIdx = i + dir;
    const l2 = nextIdx === 0 && toLayer === "DIFF" ? "DIFF" : VIA_STACK_ORDER[nextIdx];
    const cut = CUT_BETWEEN[`${l1}|${l2}`];
    if (!cut) continue;
    const cutW = rules.minWidth[cut] ?? 2 * lam;
    const cutLo = Math.floor(cutW / 2 / gridNm) * gridNm;
    const cutHi = cutW - cutLo;
    const cutHalf = Math.max(cutLo, cutHi);
    const p1 = padHalfFor(l1, cut, cutHalf);
    const p2 = padHalfFor(l2, cut, cutHalf);
    added.push({ id: newShapeId("r"), layer: l1, x1: x - p1, y1: y - p1, x2: x + p1, y2: y + p1, net, role: "via" });
    added.push({ id: newShapeId("v"), layer: cut, x1: x - cutLo, y1: y - cutLo, x2: x + cutHi, y2: y + cutHi, net, role: cut === "CONT" ? "contact" : "via" });
    added.push({ id: newShapeId("r"), layer: l2, x1: x - p2, y1: y - p2, x2: x + p2, y2: y + p2, net, role: "via" });
  }
}

/**
 * Adds Manhattan routed metal rectangles along `points` on `layer`, and automatically inserts
 * DRC-clean PDK via stacks (`CONT` / `VIA1` / `VIA2`) whenever `startLayer` or `endLayer` differs from `layer`.
 */
export function addRouteSegment(layout: LayoutCell, opts: RouteSegmentOptions): LayoutCell {
  if (!opts.points.length) return layout;
  const gridNm = resolveGridNm(opts.gridUm);
  const pts = opts.points.map((p) => ({ x: snapToGrid(p.x, gridNm), y: snapToGrid(p.y, gridNm) }));
  const lam = layout.lambda;
  const defaultW = opts.layer === "POLY"
    ? Math.max(2 * lam, layout.rules.minWidth.POLY ?? 2 * lam)
    : Math.max(4 * lam, layout.rules.minWidth[opts.layer] ?? 3 * lam);
  const w = Math.max(gridNm, snapToGrid(opts.width ?? defaultW, gridNm));
  const lo = Math.floor(w / 2 / gridNm) * gridNm;
  const hi = w - lo;

  const added: LayoutRect[] = [];
  const addOrtho = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    if (a.x === b.x && a.y === b.y) return;
    if (a.y === b.y) {
      added.push({
        id: newShapeId("r"),
        layer: opts.layer,
        x1: Math.min(a.x, b.x) - lo,
        y1: a.y - lo,
        x2: Math.max(a.x, b.x) + hi,
        y2: a.y + hi,
        net: opts.net,
        role: "route",
      });
    } else if (a.x === b.x) {
      added.push({
        id: newShapeId("r"),
        layer: opts.layer,
        x1: a.x - lo,
        y1: Math.min(a.y, b.y) - lo,
        x2: a.x + hi,
        y2: Math.max(a.y, b.y) + hi,
        net: opts.net,
        role: "route",
      });
    } else {
      // Diagonal input: decompose into an orthogonal L-bend.
      const elbow = { x: b.x, y: a.y };
      addOrtho(a, elbow);
      addOrtho(elbow, b);
    }
  };

  for (let i = 0; i + 1 < pts.length; i++) addOrtho(pts[i], pts[i + 1]);
  if (opts.startLayer && opts.startLayer !== opts.layer) {
    pushViaStack(added, pts[0].x, pts[0].y, opts.startLayer, opts.layer, opts.net, layout.rules, gridNm);
  }
  if (opts.endLayer && opts.endLayer !== opts.layer) {
    const last = pts[pts.length - 1];
    pushViaStack(added, last.x, last.y, opts.layer, opts.endLayer, opts.net, layout.rules, gridNm);
  }
  if (!added.length) return layout;
  return withUpdatedBounds(layout, [...layout.shapes, ...added]);
}

/** Removes a single shape by index or id (preserves the cell BOUNDARY). */
export function deleteLayoutShape(layout: LayoutCell, shapeIndexOrId: number | string): LayoutCell {
  let idx = -1;
  if (typeof shapeIndexOrId === "number") {
    if (shapeIndexOrId >= 0 && shapeIndexOrId < layout.shapes.length) idx = shapeIndexOrId;
  } else {
    idx = layout.shapes.findIndex((s) => s.id === shapeIndexOrId);
  }
  if (idx < 0 || layout.shapes[idx].layer === "BOUNDARY") return layout;
  const shapes = layout.shapes.filter((_, i) => i !== idx);
  return withUpdatedBounds(layout, shapes);
}

/** Removes all routing and user-drawn wire/via shapes belonging to `net` without disturbing device PCells. */
export function deleteNetRoutes(layout: LayoutCell, net: string): LayoutCell {
  const isRouteShape = (s: LayoutRect) => {
    if (s.net !== net || s.device || s.layer === "BOUNDARY") return false;
    if (s.role === "route" || s.role === "user") return true;
    if (s.role === "via" || s.role === "contact") {
      return !layout.devices.some((d) => inside(s, d.bbox));
    }
    return false;
  };
  const shapes = layout.shapes.filter((s) => !isRouteShape(s));
  if (shapes.length === layout.shapes.length) return layout;
  return withUpdatedBounds(layout, shapes);
}

/** Measures the horizontal, vertical and Euclidean distance between two layout points (in µm). */
export function measureRuler(a: { x: number; y: number }, b: { x: number; y: number }): { dx: number; dy: number; dist: number } {
  const dx = Math.abs(b.x - a.x) / 1000;
  const dy = Math.abs(b.y - a.y) / 1000;
  return { dx, dy, dist: Math.hypot(dx, dy) };
}

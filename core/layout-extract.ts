// Layout geometric extraction (nets, devices, cuts, flavor markers) and ratsnest/flightline computation.
// Pure: PDK-agnostic.

import type { DeviceKind, Pdk, PinRole } from "./pdk.ts";
import {
  CONDUCTORS,
  LAYERS,
  CUT_LINKS,
  METAL_STACK,
  ROUTING,
  type Box,
  type LayerName,
  type LayoutCell,
  type LayoutDevice,
  type LayoutEnv,
  type LayoutMarker,
  type LayoutRect,
} from "./layout-types.ts";
import {
  SpatialIndex,
  UnionFind,
  bboxOf,
  contains,
  cx,
  cy,
  flattenLayout,
  grow,
  rectilinearView,
  inside,
  overlaps,
  subtract,
  touches,
  unionArea,
} from "./layout-spatial.ts";
import { drawnInductorFor, findInductors, inductorPortRoles, withoutCoilMetal } from "./layout-inductor.ts";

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
  /**
   * The outlines of the parallel copies merged into this device (`m` > 1), when they were drawn
   * apart: each copy's terminals are reached at its own place, not at the middle of `bbox`.
   */
  parts?: Box[];
  /** A transistor's own gate fingers (channel boxes): in a modgen its outline holds other devices' too. */
  gates?: Box[];
  /**
   * Where a terminal meets its net across the device, by role: a MOS varactor's plate on the poly of
   * each of its fingers (its capacitance lies under all of them, not at one end of the comb).
   */
  plates?: Partial<Record<TermRole, Box[]>>;
  /** Schematic device id(s) the shapes were generated for, when known. */
  tag?: string;
  /** PDK device id recorded on the layout instance (when present). */
  device?: string;
  /** Sorted device-flavor marker layer names (e.g. lvtn, hvtp, hvi, Dualgate, ThickGateOx) enclosing this device. */
  flavors?: string[];
  /** Measured sizes a kind has beyond w and l (an inductor's w, s, d in µm and nr turns). */
  params?: Record<string, number>;
  /**
   * A dummy transistor: gate, source, drain and bulk all on one net, so it carries no current and
   * has no electrical effect. LVS leaves such devices out of the comparison on both sides.
   */
  dummy?: boolean;
}

export interface Extraction {
  nets: ExtractedNet[];
  /** Shape id -> net name (conductors only; a split diffusion maps to its first piece). */
  netOfShape: Map<string, string>;
  devices: ExtractedDevice[];
  shorts: { labels: string[]; net: string }[];
  opens: { label: string; parts: string[] }[];
  /**
   * Nets whose metal comes in several pieces joined only through an N-well or the substrate (a
   * soft connection: Magic and Netgen take it as one net, but it carries no current, tens of kΩ).
   * `parts` names each metal piece (the largest keeps the net's name, then `<net>~2`, …), and
   * `pieces[].part` says which one a piece belongs to, so the ratsnest and the router wire them.
   */
  softJoins?: { net: string; parts: string[]; via: "well" | "substrate" }[];
  /** Conductor pieces with their nets, for parasitic extraction. */
  pieces: { id: string; shape: string; layer: LayerName; box: Box; net: string; channel?: boolean; part?: string }[];
  cuts: { shape: string; layer: LayerName; box: Box; net: string }[];
  substrate: string;
  /**
   * Each MIM capacitor's body over its bottom plate's layer (`below`): the top plate lies just
   * above that layer there, so nothing higher sees the bottom plate through it, and the plates'
   * own capacitance is the device's, not the wiring's.
   */
  dielectrics?: { box: Box; below: LayerName }[];
}

interface Piece extends Box {
  idx: number;
  shape: LayoutRect;
  layer: LayerName;
  channel?: boolean;
}

function pushMap<K, V>(map: Map<K, V[]>, key: K, val: V) {
  const list = map.get(key);
  if (list) list.push(val);
  else map.set(key, [val]);
}

function sameTerms(a: ExtractedDevice, b: ExtractedDevice): boolean {
  const unordered = (x: ExtractedDevice) => (x.kind === "resistor" || x.kind === "inductor" ? [[x.terms.plus, x.terms.minus].sort().join(","), x.terms.substrate, x.terms.centretap ?? ""] : Object.entries(x.terms).sort().map(([k, v]) => `${k}=${v}`));
  return JSON.stringify(unordered(a)) === JSON.stringify(unordered(b));
}

/** Extracts nets (by geometric connectivity through contacts and vias), devices, and flavor markers. */
export function extractLayout(layout: LayoutCell, envOrPdk?: LayoutEnv | Pdk): Extraction {
  const pdk = envOrPdk ? ("pdk" in envOrPdk ? envOrPdk.pdk : envOrPdk) : undefined;
  // Inductors are found on the true polygons of their coils (core/layout-inductor.ts); inside a
  // marker the coil is the device, not a wire, so its metal is cut away.
  const flat = flattenLayout(layout);
  const inductors = findInductors(flat, pdk);
  // 45° polygons are seen as the rectangles inscribed in them.
  layout = rectilinearView(flat);
  if (inductors.length) layout = { ...layout, shapes: withoutCoilMetal(layout.shapes, inductors.map((f) => f.marker), pdk) };
  // Dummy fill is floating metal with no net: it takes no part in connectivity.
  if (layout.shapes.some((s) => s.role === "fill")) layout = { ...layout, shapes: layout.shapes.filter((s) => s.role !== "fill") };
  // A foundry cell's keep-out is not geometry: the cell is a black box reached through its pins.
  if (layout.shapes.some((s) => s.role === "keepout")) layout = { ...layout, shapes: layout.shapes.filter((s) => s.role !== "keepout") };
  const shapes = layout.shapes;
  const shapesByLayer = new Map<LayerName, LayoutRect[]>();
  for (const s of shapes) pushMap(shapesByLayer, s.layer, s);
  const of = (layer: LayerName) => shapesByLayer.get(layer) ?? [];

  const polys = of("POLY");
  const resIdx = new SpatialIndex(of("RES"));
  const pimp = new SpatialIndex(of("PIMP"));
  const devMarksIdx = new SpatialIndex([...of("DIODE"), ...of("BJT")]);
  const uf = new UnionFind();
  const pieces: Piece[] = [];
  const pieceByShape = new Map<LayoutRect, Piece>();
  const add = (shape: LayoutRect, b: Box, channel = false) => {
    const p: Piece = { ...b, idx: uf.make(), shape, layer: shape.layer, ...(channel ? { channel } : {}) };
    pieces.push(p);
    if (!pieceByShape.has(shape)) pieceByShape.set(shape, p);
    return p;
  };

  // Poly: resistor bodies (inside a RES marker) do not conduct.
  const bodies: LayoutRect[] = [];
  const conductPolys: Piece[] = [];
  for (const p of polys) {
    if (resIdx.query(p).some((r) => inside(p, r))) bodies.push(p);
    else conductPolys.push(add(p, p));
  }
  const polyIndex = new SpatialIndex(conductPolys);
  const nwells = of("NWELL");

  // Diffusion: split under gates (poly crossing the whole diffusion).
  // `w`/`l` (nm) when the gate is not one straight crossing (a bent gate).
  type Gate = Box & { polyPiece: Piece; poly: LayoutRect; left?: Piece; right?: Piece; p: boolean; vertical: boolean; w?: number; l?: number };
  const gates: Gate[] = [];
  const bentGates = (d: LayoutRect) => {
    const clips: (Box & { polyPiece: Piece })[] = polyIndex
      .query(d)
      .filter((p) => overlaps(p, d))
      .map((p) => ({ x1: Math.max(p.x1, d.x1), y1: Math.max(p.y1, d.y1), x2: Math.min(p.x2, d.x2), y2: Math.min(p.y2, d.y2), polyPiece: p }));
    // Source/drain: the diffusion outside the poly, in connected regions.
    let rest: Box[] = [d];
    for (const c of clips) rest = rest.flatMap((r) => subtract(r, c));
    rest = rest.filter((r) => r.x2 > r.x1 && r.y2 > r.y1);
    const restPieces = rest.map((r) => add(d, r, true));
    for (const a of restPieces) for (const b of restPieces) if (a !== b && touches(a, b)) uf.union(a.idx, b.idx);
    // Gates: touching clips of one poly island are one gate.
    const cu = new UnionFind();
    const cid = clips.map(() => cu.make());
    clips.forEach((a, i) => clips.forEach((b, j) => { if (i < j && (touches(a, b) || overlaps(a, b))) cu.union(cid[i], cid[j]); }));
    const groups = new Map<number, typeof clips>();
    clips.forEach((c, i) => pushMap(groups, cu.find(cid[i]), c));
    for (const g of groups.values()) {
      const side = new Map<number, Piece>();
      for (const r of restPieces) if (g.some((c) => touches(c, r))) side.set(uf.find(r.idx), side.get(uf.find(r.idx)) ?? r);
      // Poly over the diffusion's edge that splits nothing is not a transistor; poly lying on
      // n-type diffusion in an N-well (a MOS varactor's finger) is a gate with the well on both sides.
      const lone = side.size === 1 && !pimp.query(d).some((r) => contains(r, cx(d), cy(d))) && nwells.some((w) => contains(w, cx(d), cy(d)));
      if (side.size !== 2 && !lone) continue;
      const [left, right] = lone ? [[...side.values()][0], [...side.values()][0]] : [...side.values()];
      // L: across each straight crossing, else the poly's drawn width; W: the gate area over L.
      const full = g.filter((c) => (c.y1 === d.y1 && c.y2 === d.y2) || (c.x1 === d.x1 && c.x2 === d.x2));
      const across = (c: Box & { polyPiece: Piece }) => (c.y1 === d.y1 && c.y2 === d.y2 ? c.x2 - c.x1 : c.x1 === d.x1 && c.x2 === d.x2 ? c.y2 - c.y1 : Math.min(c.polyPiece.x2 - c.polyPiece.x1, c.polyPiece.y2 - c.polyPiece.y1));
      const l = Math.min(...(full.length ? full : g).map(across));
      const area = unionArea(g);
      const box = bboxOf(g);
      gates.push({ ...box, polyPiece: g[0].polyPiece, poly: g[0].polyPiece.shape, left, right, p: pimp.query(box).some((r) => contains(r, cx(box), cy(box))), vertical: box.y2 - box.y1 >= box.x2 - box.x1, w: Math.round(area / l), l });
    }
  };
  for (const d of of("DIFF")) {
    // A diffusion resistor's body (inside a RES marker) does not conduct either.
    if (resIdx.query(d).some((r) => inside(d, r))) {
      bodies.push(d);
      continue;
    }
    const vcuts: { a: number; b: number; polyPiece: Piece }[] = [];
    const hcuts: { a: number; b: number; polyPiece: Piece }[] = [];
    let partial = false;
    for (const p of polyIndex.query(d)) {
      if (!overlaps(p, d)) continue;
      if (p.y1 <= d.y1 && p.y2 >= d.y2) vcuts.push({ a: Math.max(p.x1, d.x1), b: Math.min(p.x2, d.x2), polyPiece: p });
      else if (p.x1 <= d.x1 && p.x2 >= d.x2) hcuts.push({ a: Math.max(p.y1, d.y1), b: Math.min(p.y2, d.y2), polyPiece: p });
      else partial = true;
    }
    // Poly that crosses this diffusion both ways, or only part of the way (a bent or L-shaped
    // gate): split the diffusion by all of it.
    if (partial || (vcuts.length && hcuts.length)) {
      bentGates(d);
      continue;
    }
    const vertical = vcuts.length >= hcuts.length;
    // Poly pieces that overlap or abut across the diffusion (a GDS polygon cut into rectangles)
    // are one gate.
    const use: typeof vcuts = [];
    for (const c of (vertical ? vcuts : hcuts).sort((a, b) => a.a - b.a)) {
      const last = use[use.length - 1];
      if (last && c.a <= last.b) last.b = Math.max(last.b, c.b);
      else use.push({ ...c });
    }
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
      gates.push({ ...gb, polyPiece: c.polyPiece, poly: c.polyPiece.shape, left: between[k], right: between[k + 1], p: pimp.query(gb).some((r) => contains(r, cx(gb), cy(gb))), vertical });
    });
  }
  for (const layer of [...METAL_STACK, "NWELL"] as LayerName[])
    for (const s of of(layer)) {
      // A well resistor's body (N-well inside a RES marker) does not conduct.
      if (layer === "NWELL" && resIdx.query(s).some((r) => inside(s, r))) bodies.push(s);
      else add(s, s);
    }

  // Same-layer connectivity (indexed per layer).
  const piecesByLayer = new Map<LayerName, Piece[]>();
  for (const p of pieces) pushMap(piecesByLayer, p.layer, p);
  const byLayer = new Map<LayerName, SpatialIndex<Piece>>();
  for (const layer of CONDUCTORS) byLayer.set(layer, new SpatialIndex(piecesByLayer.get(layer) ?? []));
  for (const p of pieces) {
    const ix = byLayer.get(p.layer)!;
    if (p.layer === "DIFF") {
      for (const q of ix.query(p)) if (q !== p && touches(p, q) && !(q.shape === p.shape && q.channel && p.channel)) uf.union(p.idx, q.idx);
    } else for (const q of ix.query(p)) if (q !== p && touches(p, q)) uf.union(p.idx, q.idx);
  }

  // Cuts across the entire metal stack + contacts.
  const cutList: { shape: LayoutRect; layer: LayerName; piece?: Piece }[] = [];
  // A cut of the MIM's own via layer inside its top plate lands on the plate, not on the bottom
  // plate below it: it joins only the metal above (the top plate's net), never the two plates.
  // Cuts of every other layer under or over the capacitor connect as usual.
  const mimIdx = new SpatialIndex(of("MIM"));
  const mimVias = mimViaLayers(pdk, of("MIM"), of, (l) => byLayer.get(l));
  for (const [cut, layers] of CUT_LINKS) {
    for (const c of of(cut)) {
      const hit: Piece[] = [];
      const onPlate = mimVias.has(cut) && mimIdx.query(c).some((m) => inside(c, m));
      for (const l of onPlate ? layers.slice(1) : layers) for (const q of byLayer.get(l)!.query(c)) if (overlaps(q, c)) hit.push(q);
      for (let i = 1; i < hit.length; i++) uf.union(hit[0].idx, hit[i].idx);
      cutList.push({ shape: c, layer: cut, piece: hit[0] });
    }
  }

  const isP = (b: Box) => pimp.query(b).some((r) => contains(r, cx(b), cy(b)));
  const nimp = new SpatialIndex(of("NIMP"));
  const isN = (b: Box) => nimp.query(b).some((r) => contains(r, cx(b), cy(b)));
  const nwellIdx = byLayer.get("NWELL")!;
  const wellOf = (b: Box) => nwellIdx.query(b).find((p) => contains(p, cx(b), cy(b)));
  const inDevMark = (b: Box) => devMarksIdx.query(b).some((m) => contains(m, cx(b), cy(b)));

  // Well taps and the substrate: soft joins, made after the metal's own connectivity is noted.
  const substrate = uf.make();
  let hasSubTap = false;
  const soft: [number, number][] = [];
  // Taps carry no current of their own; nor (below) a dummy transistor's source and drain.
  const quiet = new Set<number>();
  const sourceDrain = new Set<number>();
  const activeSourceDrain = new Set<number>();
  const gateShapes = new Set<LayoutRect>();
  // Pieces that are a device's terminal on metal alone (a MIM plate, an inductor's lead, a foundry
  // cell's pin): they carry current whatever else their group holds.
  const carrier = new Set<number>();
  for (const p of pieces) {
    if (p.layer !== "DIFF" || inDevMark(p)) continue;
    const w = wellOf(p);
    const pType = isP(p);
    // N-type diffusion in an N-well is a tie of the well, under a gate too (a MOS varactor's).
    if (w && !pType) (soft.push([w.idx, p.idx]), quiet.add(p.idx));
    if (!w && pType && !p.channel) {
      soft.push([substrate, p.idx]);
      quiet.add(p.idx);
      hasSubTap = true;
    }
  }

  // A foundry cell's terminal that is the substrate itself (a vertical PNP's collector).
  for (const op of layout.opaque ?? [])
    for (const name of op.foundry.substratePins ?? []) {
      const p = op.pins.find((q) => q.name === name);
      const hit = p && byLayer.get(p.layer)?.query(p.box).find((q) => contains(q, cx(p.box), cy(p.box)));
      if (hit) {
        soft.push([substrate, hit.idx]);
        hasSubTap = true;
      }
    }

  // A foundry cell's pins of one name are one terminal, joined inside the cell (an I/O pad's
  // bond pad and its core-side pin, a supply rail brought out on both sides).
  for (const op of layout.opaque ?? []) {
    const first = new Map<string, number>();
    for (const p of op.pins) {
      const hit = byLayer.get(p.layer)?.query(p.box).find((q) => contains(q, cx(p.box), cy(p.box)));
      if (!hit) continue;
      carrier.add(hit.idx);
      const k = first.get(p.name);
      if (k === undefined) first.set(p.name, hit.idx);
      else uf.union(k, hit.idx);
    }
  }
  // Each piece's connectivity through drawn conductors alone (an N-well is a piece of its own).
  const hardOf = pieces.map((p) => uf.find(p.idx));
  for (const [a, b] of soft) uf.union(a, b);

  // Labels & pins.
  const labelsAt = new Map<number, Set<string>>();
  const addLabelAt = (root: number, text: string) => {
    let set = labelsAt.get(root);
    if (!set) {
      set = new Set();
      labelsAt.set(root, set);
    }
    set.add(text);
  };
  for (const lab of layout.labels) {
    const hit = byLayer.get(lab.layer)?.query({ x1: lab.x, y1: lab.y, x2: lab.x, y2: lab.y }).find((p) => contains(p, lab.x, lab.y));
    if (!hit) continue;
    addLabelAt(uf.find(hit.idx), lab.text);
  }
  for (const pin of layout.pins) {
    const hit = byLayer.get(pin.layer)?.query(pin).find((p) => contains(p, cx(pin), cy(pin)));
    if (!hit) continue;
    addLabelAt(uf.find(hit.idx), pin.net);
  }

  // Name nets.
  const members = new Map<number, Piece[]>();
  for (const p of pieces) pushMap(members, uf.find(p.idx), p);
  const subRoot = uf.find(substrate);
  if (!members.has(subRoot)) members.set(subRoot, []);
  const nameOf = new Map<number, string>();
  const shorts: Extraction["shorts"] = [];
  const labelRoots = new Map<string, number[]>();
  for (const [r, set] of labelsAt) for (const l of set) pushMap(labelRoots, l, r);
  const opens: Extraction["opens"] = [];
  for (const [label, roots] of labelRoots) {
    if (roots.length < 2) continue;
    roots.sort((a, b) => (members.get(b)?.length ?? 0) - (members.get(a)?.length ?? 0));
    const parts = roots.map((_, i) => (i === 0 ? label : `${label}#${i + 1}`));
    opens.push({ label, parts });
  }
  // Automatic names never take a label's name (a schematic's own nets are often net1, net2…).
  let auto = 0;
  const autoName = () => {
    let n = `net${++auto}`;
    while (labelRoots.has(n)) n = `net${++auto}`;
    return n;
  };
  for (const r of members.keys()) {
    const set = [...(labelsAt.get(r) ?? [])].sort();
    if (set.length) {
      const primary = set[0];
      const roots = labelRoots.get(primary)!;
      const k = roots.indexOf(r);
      const name = k <= 0 ? primary : `${primary}#${k + 1}`;
      nameOf.set(r, name);
      if (set.length > 1) shorts.push({ labels: set, net: name });
    } else if (r === subRoot) nameOf.set(r, hasSubTap ? autoName() : "SUBSTRATE");
    else nameOf.set(r, autoName());
  }
  const netOf = (p?: Piece) => (p ? nameOf.get(uf.find(p.idx))! : "?");
  const subName = nameOf.get(subRoot)!;
  // The body under a passive or a bipolar: the N-well it sits in, else the substrate.
  const bodyOf = (b: Box) => {
    const w = wellOf(b);
    return w ? netOf(w) : subName;
  };

  // Device flavor markers (from layout.markers + pdk.layout.devices annotations on layout.devices).
  const markerIdx = layout.markers?.length ? new SpatialIndex<LayoutMarker>(layout.markers) : null;
  const devById = new Map<string, LayoutDevice>(layout.devices.map((d) => [d.id, d]));
  const flavorsOfGate = (gb: Box, devId?: string): { device?: string; flavors: string[] } => {
    const ld = devId ? devById.get(devId) : undefined;
    const set = new Set<string>();
    if (markerIdx) {
      for (const m of markerIdx.query(gb)) if (contains(m, cx(gb), cy(gb))) set.add(m.name);
    }
    if (!set.size && ld && pdk?.layout?.devices?.[ld.device]?.layers) {
      for (const dl of pdk.layout.devices[ld.device].layers!) set.add(dl.name);
    }
    return { ...(ld ? { device: ld.device } : {}), flavors: [...set].sort() };
  };

  // A device read from a GDS has no device behind it: the package device of `kind` whose own marker
  // layers (those the export writes and no mask or derived layer stands for: a poly resistor's body
  // and implant markers, a varactor's buried layer and thick oxide) all lie over the box's middle,
  // the one with the most of them.
  const markedDevice = (b: Box, kind: "resistor" | "capacitor"): string | undefined => {
    if (!markerIdx || !pdk?.layout) return undefined;
    const here = new Set(markerIdx.query(b).filter((m) => contains(m, cx(b), cy(b))).map((m) => m.name));
    if (!here.size) return undefined;
    const drawn = new Set<string>();
    for (const m of Object.values(pdk.layout.layers ?? {})) if (m) drawn.add(`${m.gds[0]}/${m.gds[1]}`);
    for (const d of pdk.layout.derived ?? []) drawn.add(`${d.gds[0]}/${d.gds[1]}`);
    let best: { id: string; n: number } | undefined;
    for (const d of pdk.devices) {
      if (d.kind !== kind) continue;
      const own = (pdk.layout.devices?.[d.id]?.layers ?? []).filter((l) => !drawn.has(`${l.gds[0]}/${l.gds[1]}`)).map((l) => l.name);
      if (!own.length || !own.every((n) => here.has(n))) continue;
      if (!best || own.length > best.n) best = { id: d.id, n: own.length };
    }
    return best?.id;
  };

  // Devices.
  const devices: ExtractedDevice[] = [];
  type Fing = { kind: "nmos" | "pmos"; g: string; s: string; d: string; b: string; W: number; L: number; box: Box; tag?: string; device?: string; flavors: string[] };
  const fings: Fing[] = [];
  // A gate over an N-well's own n-type tie is a MOS varactor (a capacitor between the gate and
  // the well), not a transistor: one per gate, its parallel copies joined into a multiplier below.
  const varactors: ExtractedDevice[] = [];
  const varactorWell = new Map<ExtractedDevice, number>();
  for (const gt of gates) {
    const vertical = gt.vertical;
    const W = gt.w ?? (vertical ? gt.y2 - gt.y1 : gt.x2 - gt.x1);
    const L = gt.l ?? (vertical ? gt.x2 - gt.x1 : gt.y2 - gt.y1);
    const well = wellOf(gt);
    if (!gt.p && well) {
      const ld = gt.poly.device ? devById.get(gt.poly.device) : undefined;
      // A gate that names no device (read from a GDS) is the package varactor its markers name.
      const marked = !ld && !gt.poly.device ? markedDevice(gt, "capacitor") : undefined;
      const vd: ExtractedDevice = {
        id: gt.poly.device ?? `CV${varactors.length + 1}`,
        kind: "capacitor",
        w: W / 1000,
        l: L / 1000,
        fingers: 1,
        m: 1,
        terms: { plus: netOf(gt.polyPiece), minus: netOf(well), substrate: subName },
        bbox: { x1: gt.x1, y1: gt.y1, x2: gt.x2, y2: gt.y2 },
        plates: { plus: [{ x1: gt.x1, y1: gt.y1, x2: gt.x2, y2: gt.y2 }] },
        ...(gt.poly.device ? { tag: gt.poly.device } : {}),
        ...(ld ? { device: ld.device } : marked ? { device: marked } : {}),
      };
      varactors.push(vd);
      varactorWell.set(vd, well.idx);
      continue;
    }
    const [s, d] = [netOf(gt.left), netOf(gt.right)];
    const g = netOf(gt.polyPiece), b = gt.p ? (well ? netOf(well) : "?") : subName;
    gateShapes.add(gt.poly);
    for (const q of [gt.left, gt.right]) if (q) (sourceDrain.add(q.idx), !(g === s && s === d && d === b) && activeSourceDrain.add(q.idx));
    const { device, flavors } = flavorsOfGate(gt, gt.poly.device);
    fings.push({
      kind: gt.p ? "pmos" : "nmos",
      g: netOf(gt.polyPiece),
      s,
      d,
      b: gt.p ? (well ? netOf(well) : "?") : subName,
      W,
      L,
      box: gt,
      // A dummy finger belongs to no schematic device (its shape names the strip's for the model only).
      ...(gt.poly.device && gt.poly.role !== "dummy" ? { tag: gt.poly.device } : {}),
      ...(device ? { device } : {}),
      flavors,
    });
  }
  const groups = new Map<string, Fing[]>();
  for (const f of fings) {
    const sd = [f.s, f.d].sort();
    const key = `${f.kind}|${f.g}|${sd.join(",")}|${f.b}|${f.L}|${f.tag ?? ""}|${f.device ?? ""}|${f.flavors.join(",")}`;
    pushMap(groups, key, f);
  }
  // Fingers no schematic device names (dummies, hand-drawn transistors) are numbered M1, M2, ...
  // past the names the tagged ones carry, so no two devices share an id.
  const tagged = new Set(fings.flatMap((f) => (f.tag ? [f.tag] : [])));
  let mi = 0;
  const freshId = () => {
    do mi++;
    while (tagged.has(`M${mi}`));
    return `M${mi}`;
  };
  for (const fs of groups.values()) {
    const f = fs[0];
    const dummy = f.g === f.s && f.s === f.d && f.d === f.b && f.g !== "?";
    devices.push({
      id: f.tag ?? freshId(),
      ...(dummy ? { dummy: true } : {}),
      kind: f.kind,
      w: fs.reduce((a, x) => a + x.W, 0) / 1000,
      l: f.L / 1000,
      fingers: fs.length,
      m: 1,
      terms: { gate: f.g, source: f.s, drain: f.d, bulk: f.b },
      bbox: bboxOf(fs.map((x) => x.box)),
      gates: fs.map((x) => x.box),
      ...(f.tag ? { tag: f.tag } : {}),
      ...(f.device ? { device: f.device } : {}),
      ...(f.flavors.length ? { flavors: f.flavors } : {}),
    });
  }

  // A differential varactor (a package device with a bulk pin besides its two plates): its gates
  // of one instance are one device, the leftmost gate's net the plus plate, the other the minus
  // plate, the well the bulk; `fingers` counts the pairs.
  const twoGate = (dev?: string) => {
    const pd = dev ? pdk?.devices.find((x) => x.id === dev) : undefined;
    return !!pd && pd.kind === "capacitor" && pd.pins.some((p) => p.role === "bulk");
  };
  const byTag = new Map<string, ExtractedDevice[]>();
  // One device per instance and well (each multiplier copy has its own well); gates that name no
  // instance (read from a GDS), one per package device and well.
  for (const v of varactors) if (twoGate(v.device)) pushMap(byTag, `${v.tag ?? ""}\u0000${varactorWell.get(v)}\u0000${v.device}`, v);
  let cvi = 0;
  const cvTaken = new Set(varactors.flatMap((v) => (v.tag ? [v.tag] : [])));
  for (const [key, vs] of byTag) {
    let tag = key.split("\u0000")[0];
    if (!tag) {
      do tag = `CV${++cvi}`;
      while (cvTaken.has(tag));
    }
    vs.sort((a, b) => a.bbox.x1 - b.bbox.x1 || a.bbox.y1 - b.bbox.y1);
    const plus = vs[0].terms.plus!, minusGate = vs.find((v) => v.terms.plus !== plus);
    // A varactor pair's fingers run past its core (`varactorPair.coreInset`): w is what lies inside it.
    const vp = vs[0].device ? pdk?.layout?.devices?.[vs[0].device]?.varactorPair : undefined;
    const wellBox = nwells.find((w) => contains(w, cx(vs[0].bbox), cy(vs[0].bbox)));
    let w = vs[0].w;
    if (vp && wellBox) {
      const core = grow(wellBox, -(vp.wellEnclosure + vp.coreInset));
      const b = vs[0].bbox;
      w = (b.y2 - b.y1 >= b.x2 - b.x1 ? Math.min(b.y2, core.y2) - Math.max(b.y1, core.y1) : Math.min(b.x2, core.x2) - Math.max(b.x1, core.x1)) / 1000;
    }
    const one: ExtractedDevice = {
      ...vs[0],
      w,
      id: tag,
      fingers: Math.max(1, Math.floor(vs.length / 2)),
      terms: { plus, minus: minusGate?.terms.plus ?? "?", bulk: vs[0].terms.minus!, substrate: subName },
      bbox: bboxOf(vs.map((v) => v.bbox)),
      plates: { plus: vs.filter((v) => v.terms.plus === plus).map((v) => v.bbox), minus: vs.filter((v) => v.terms.plus !== plus).map((v) => v.bbox) },
    };
    varactors.splice(0, varactors.length, ...varactors.filter((v) => !vs.includes(v)), one);
  }
  devices.push(...varactors);

  // A resistor read from a GDS has no device behind it: the package device whose own marker
  // layers (those the export writes and no mask or derived layer stands for: a poly resistor's
  // body and implant markers) all lie over the body's middle, the one with the most of them.
  const markedResistor = (b: Box): string | undefined => markedDevice(b, "resistor");

  // Resistors
  let ri = 0;
  for (const b of bodies) {
    const polyPieceIdx = byLayer.get(b.layer)!;
    // The current runs between the two ends that poly heads touch: along the longer side unless
    // only the shorter sides have heads (a body wider than it is long).
    const endsOf = (h: boolean): Box[] => (h
      ? [{ x1: b.x1 - 1, y1: b.y1, x2: b.x1, y2: b.y2 }, { x1: b.x2, y1: b.y1, x2: b.x2 + 1, y2: b.y2 }]
      : [{ x1: b.x1, y1: b.y1 - 1, x2: b.x2, y2: b.y1 }, { x1: b.x1, y1: b.y2, x2: b.x2, y2: b.y2 + 1 }]);
    const headsAt = (h: boolean) => endsOf(h).map((e) => polyPieceIdx.query(e).find((p) => touches(p, e) && overlaps(p, e)));
    let horiz = b.x2 - b.x1 >= b.y2 - b.y1;
    if (headsAt(horiz).some((p) => !p) && headsAt(!horiz).every(Boolean)) horiz = !horiz;
    const [pa, pb] = headsAt(horiz);
    const ld = b.device ? devById.get(b.device) : undefined;
    devices.push({
      id: b.device ?? `R${++ri}`,
      kind: "resistor",
      w: (horiz ? b.y2 - b.y1 : b.x2 - b.x1) / 1000,
      l: (horiz ? b.x2 - b.x1 : b.y2 - b.y1) / 1000,
      fingers: 1,
      m: 1,
      terms: { plus: netOf(pa), minus: netOf(pb), substrate: b.layer === "NWELL" ? subName : bodyOf(b) },
      bbox: b,
      ...(b.device ? { tag: b.device } : {}),
      ...(ld ? { device: ld.device } : (() => {
        const marked = markedResistor(b);
        return marked ? { device: marked } : {};
      })()),
    });
  }

  // A folded (serpentine) resistor: legs of one device joined end to end by an unlabelled bend
  // that nothing else touches are one resistor of their total length.
  const autoNet = (n?: string) => !!n && /^net\d+$/.test(n);
  for (let merged = true; merged; ) {
    merged = false;
    const legs = devices.filter((d) => d.kind === "resistor" && d.tag);
    outer: for (const a of legs)
      for (const b of legs) {
        if (a === b || a.tag !== b.tag || Math.abs(a.w - b.w) > 1e-9) continue;
        for (const ka of ["plus", "minus"] as const)
          for (const kb of ["plus", "minus"] as const) {
            const n = a.terms[ka];
            if (!autoNet(n) || b.terms[kb] !== n) continue;
            const uses = devices.reduce((k, d) => k + Object.values(d.terms).filter((t) => t === n).length, 0);
            if (uses !== 2) continue;
            const other = (k: "plus" | "minus") => (k === "plus" ? "minus" : "plus");
            const joined: ExtractedDevice = { ...a, l: a.l + b.l, terms: { plus: a.terms[other(ka)], minus: b.terms[other(kb)], ...(a.terms.substrate ? { substrate: a.terms.substrate } : {}) }, bbox: bboxOf([a.bbox, b.bbox]) };
            devices.splice(devices.indexOf(a), 1, joined);
            devices.splice(devices.indexOf(b), 1);
            merged = true;
            break outer;
          }
      }
  }

  // MIM capacitors
  let ci = 0;
  const dielectrics: { box: Box; below: LayerName }[] = [];
  for (const m of of("MIM")) {
    // The plates are the two highest metals over the MIM layer: the upper one reaches the top
    // plate through its cuts, the lower one is the bottom plate.
    const stack = (["TOPMETAL2", "TOPMETAL1", "MET5", "MET4", "MET3", "MET2"] as LayerName[]).map((l) => byLayer.get(l)!.query(m).find((p) => overlaps(p, m))).filter((p): p is Piece => !!p);
    const [top, bot] = stack;
    for (const p of [top, bot]) if (p) carrier.add(p.idx);
    if (bot) dielectrics.push({ box: { x1: m.x1, y1: m.y1, x2: m.x2, y2: m.y2 }, below: bot.layer });
    const ld = m.device ? devById.get(m.device) : undefined;
    devices.push({
      id: m.device ?? `C${++ci}`,
      kind: "capacitor",
      w: (m.x2 - m.x1) / 1000,
      l: (m.y2 - m.y1) / 1000,
      fingers: 1,
      m: 1,
      terms: { plus: netOf(top), minus: netOf(bot), substrate: bodyOf(m) },
      bbox: m,
      ...(m.device ? { tag: m.device } : {}),
      ...(ld ? { device: ld.device } : {}),
    });
  }

  // Diodes and bipolars
  const diffIdx = byLayer.get("DIFF")!;
  let di = 0, qi = 0;
  for (const mk of of("DIODE")) {
    const ds = diffIdx.query(mk).filter((p) => inside(p, mk));
    const tie = ds.find((p) => p.shape.role === "tap");
    // A Schottky diode: an unimplanted diffusion (the metal-to-semiconductor anode) beside an n+ one (the cathode).
    const nPlus = ds.filter((p) => !isP(p) && p !== tie && isN(p));
    const bare = nPlus.length ? ds.find((p) => !isP(p) && !isN(p) && p !== tie) : undefined;
    if (bare) {
      const k = nPlus[0];
      const ld = mk.device ? devById.get(mk.device) : undefined;
      devices.push({
        id: mk.device ?? `D${++di}`,
        kind: "diode",
        w: (k.x2 - k.x1) / 1000,
        l: (k.y2 - k.y1) / 1000,
        fingers: 1,
        m: 1,
        terms: { anode: netOf(bare), cathode: netOf(k) },
        bbox: mk,
        ...(mk.device ? { tag: mk.device } : {}),
        ...(ld ? { device: ld.device } : {}),
      });
      continue;
    }
    const an = ds.find((p) => isP(p) && p !== tie), ca = ds.find((p) => !isP(p) && p !== tie);
    const junction = an ?? ca;
    // An N-well diode drawn beside its p+ (the well's n+ tie inside the marker is the cathode).
    const wellTie = !ca && an && !wellOf(an) && tie && !isP(tie) && wellOf(tie) ? tie : undefined;
    const anode = an ? netOf(an) : ca && !wellOf(ca) ? subName : "?";
    const cathode = ca ? netOf(ca) : an && wellOf(an) ? netOf(wellOf(an)) : wellTie ? netOf(wellTie) : "?";
    const ld = mk.device ? devById.get(mk.device) : undefined;
    devices.push({
      id: mk.device ?? `D${++di}`,
      kind: "diode",
      w: junction ? (junction.x2 - junction.x1) / 1000 : 0,
      l: junction ? (junction.y2 - junction.y1) / 1000 : 0,
      fingers: 1,
      m: 1,
      terms: { anode, cathode, ...(tie && !wellTie ? { substrate: netOf(tie) } : {}) },
      bbox: mk,
      ...(mk.device ? { tag: mk.device } : {}),
      ...(ld ? { device: ld.device } : {}),
    });
  }
  for (const mk of of("BJT")) {
    const ds = diffIdx.query(mk).filter((p) => inside(p, mk)).sort((a, b) => a.x1 - b.x1);
    const [e, b, c] = ds;
    const kind: DeviceKind = e && !isP(e) ? "npn" : "pnp";
    const ld = mk.device ? devById.get(mk.device) : undefined;
    devices.push({
      id: mk.device ?? `Q${++qi}`,
      kind,
      w: e ? (e.x2 - e.x1) / 1000 : 0,
      l: e ? (e.y2 - e.y1) / 1000 : 0,
      fingers: 1,
      m: 1,
      terms: { emitter: netOf(e), base: netOf(b), collector: netOf(c), substrate: bodyOf(mk) },
      bbox: mk,
      ...(mk.device ? { tag: mk.device } : {}),
      ...(ld ? { device: ld.device } : {}),
    });
  }

  // Inductors: the nets on the leads where they leave the marker (a centre-tapped one's tap too),
  // the substrate under it, and the coil's size as measured (one per marker; untagged, the
  // package's drawn inductor with as many ports).
  let li = 0;
  for (const f of inductors) {
    const ld = f.marker.device ? devById.get(f.marker.device) : undefined;
    const at = (p?: (typeof f.ports)[number]) => {
      if (!p) return "?";
      const hit = byLayer.get(p.layer)?.query(p.probe).find((q) => overlaps(q, p.probe));
      if (hit) carrier.add(hit.idx);
      return hit ? netOf(hit) : "?";
    };
    const size = f.size ?? { w: 0, s: 0, d: 0, nr: 0 };
    const device = ld?.device ?? drawnInductorFor(pdk, f.ports.length);
    const roles = inductorPortRoles(f, ld, pdk?.devices.find((d) => d.id === device));
    const portOf = (r: string) => f.ports[roles.indexOf(r as (typeof roles)[number])];
    devices.push({
      id: f.marker.device ?? `L${++li}`,
      kind: "inductor",
      w: size.w,
      l: size.d,
      fingers: 1,
      m: 1,
      params: { w: size.w, s: size.s, d: size.d, nr: size.nr },
      terms: { plus: at(portOf("plus")), minus: at(portOf("minus")), ...(roles.includes("centretap") ? { centretap: at(portOf("centretap")) } : {}), substrate: bodyOf(f.marker) },
      bbox: { x1: f.marker.x1, y1: f.marker.y1, x2: f.marker.x2, y2: f.marker.y2 },
      ...(f.marker.device ? { tag: f.marker.device } : {}),
      ...(device ? { device } : {}),
    });
  }

  // Fixed foundry cells: one device of the declared model each, its terminals on the nets that
  // reach its pins (a terminal without a pin, such as the substrate, is the substrate).
  for (const op of layout.opaque ?? []) {
    const f = op.foundry;
    if (!f.device || !f.kind) continue;
    const terms: Partial<Record<TermRole, string>> = {};
    for (const [pin, role] of Object.entries(f.roles ?? {})) {
      const p = op.pins.find((q) => q.name === pin);
      if (!p) {
        terms[role] = role === "substrate" || role === "bulk" ? subName : "?";
        continue;
      }
      const hit = byLayer.get(p.layer)?.query(p.box).find((q) => contains(q, cx(p.box), cy(p.box)));
      terms[role] = hit ? netOf(hit) : "?";
    }
    // A placement that names no schematic device (read from a GDS) is joined with its parallel copies below, as the decks do.
    // A cell a foundry PCell drew carries the size it was drawn at (core/pcell.ts).
    const w = f.pcell ? (f.params?.w ?? 0) : 0, l = f.pcell ? (f.params?.l ?? 0) : 0;
    devices.push({ id: op.tag, kind: f.kind, w, l, fingers: 1, m: 1, terms, bbox: op.bbox, ...(op.untagged ? {} : { tag: op.tag }), device: f.device });
  }

  // Parallel passives / diodes / bipolars of one instance (or of none: untagged copies of one
  // package device on the same nets) become a multiplier.
  const merged: ExtractedDevice[] = [];
  for (const d of devices) {
    if (d.kind === "nmos" || d.kind === "pmos") {
      merged.push(d);
      continue;
    }
    const twin = merged.find((o) => o.kind === d.kind && o.tag === d.tag && o.device === d.device && Math.abs(o.w - d.w) < 1e-6 && Math.abs(o.l - d.l) < 1e-6 && sameTerms(o, d));
    if (twin) {
      twin.m += 1;
      twin.parts = [...(twin.parts ?? [twin.bbox]), d.bbox];
      twin.bbox = bboxOf([twin.bbox, d.bbox]);
      if (twin.plates || d.plates) {
        const roles = new Set([...Object.keys(twin.plates ?? {}), ...Object.keys(d.plates ?? {})] as TermRole[]);
        twin.plates = Object.fromEntries([...roles].map((r) => [r, [...(twin.plates?.[r] ?? []), ...(d.plates?.[r] ?? [])]]));
      }
    } else merged.push(d);
  }

  // Soft joins: a net whose current-carrying metal is in several pieces joined only through a
  // well or the substrate. A piece holding only taps, a guard ring or dummy transistors carries
  // no current, so its join through the substrate is how it is meant to work.
  const softJoins: NonNullable<Extraction["softJoins"]> = [];
  const partOf = new Map<number, string>();
  const pinned = new Set<number>();
  for (const pin of layout.pins) {
    const hit = byLayer.get(pin.layer)?.query(pin).find((q) => contains(q, cx(pin), cy(pin)));
    if (hit) pinned.add(hardOf[hit.idx]);
  }
  for (const [r, ps] of members) {
    const groups = new Map<number, Piece[]>();
    for (const p of ps) if (p.layer !== "NWELL") pushMap(groups, hardOf[p.idx], p);
    if (groups.size < 2) continue;
    // A piece carries current when it holds a pin, a working transistor's source or drain, or
    // another device's terminal (diffusion other than a tap, poly other than a gate's, or metal
    // alone: a capacitor's plate, a foundry cell's pin).
    const carries = (h: number, g: Piece[]) => {
      if (!g.some((p) => p.layer !== "DIFF" && p.layer !== "POLY")) return false;
      if (pinned.has(h) || g.some((p) => activeSourceDrain.has(p.idx) || carrier.has(p.idx))) return true;
      const gate = g.some((p) => gateShapes.has(p.shape));
      const silicon = g.filter((p) => p.layer === "DIFF" || p.layer === "POLY");
      if (!silicon.length) return true;
      return silicon.some((p) => (p.layer === "DIFF" ? !quiet.has(p.idx) && !sourceDrain.has(p.idx) : !gate));
    };
    const carrying = [...groups.entries()].filter(([h, g]) => carries(h, g));
    if (carrying.length < 2) continue;
    // Pieces are pushed in index order, so a group's first piece is its lowest.
    const metal = carrying.map(([, g]) => g).sort((a, b) => b.length - a.length || a[0].idx - b[0].idx);
    const name = nameOf.get(r)!;
    const parts = metal.map((_, i) => (i === 0 ? name : `${name}~${i + 1}`));
    metal.forEach((g, i) => g.forEach((p) => partOf.set(p.idx, parts[i])));
    softJoins.push({ net: name, parts, via: r === subRoot ? "substrate" : "well" });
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
    ...(softJoins.length ? { softJoins } : {}),
    pieces: pieces.map((p) => ({ id: `p${p.idx}`, shape: p.shape.id, layer: p.layer, box: { x1: p.x1, y1: p.y1, x2: p.x2, y2: p.y2 }, net: netOf(p), ...(p.channel ? { channel: true } : {}), ...(partOf.has(p.idx) ? { part: partOf.get(p.idx) } : {}) })),
    cuts: cutList.map((c) => ({ shape: c.shape.id, layer: c.layer, box: c.shape, net: netOf(c.piece) })),
    substrate: subName,
    ...(dielectrics.length ? { dielectrics } : {}),
  };
}

// ---------- flightlines & ratsnest ----------

export interface Flightline {
  net: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface RatsnestLine {
  net: string;
  from: { x: number; y: number };
  to: { x: number; y: number };
  /** The layer of the terminal, pin or shape each end stands on, when it is a conductor. */
  fromLayer?: LayerName;
  toLayer?: LayerName;
}

type PieceEntry = Extraction["pieces"][number] & Box;

function buildNetMst(
  layout: LayoutCell,
  extraction: Extraction,
  includePinsAndShapes: boolean,
): { net: string; ax: number; ay: number; bx: number; by: number; al?: LayerName; bl?: LayerName }[] {
  layout = flattenLayout(layout);
  const routingSet = new Set<LayerName>(ROUTING);
  const idxByLayer = new Map<LayerName, SpatialIndex<PieceEntry>>();
  const piecesByLayer = new Map<LayerName, PieceEntry[]>();
  for (const p of extraction.pieces) pushMap(piecesByLayer, p.layer, { ...p, ...p.box });
  for (const [l, list] of piecesByLayer) idxByLayer.set(l, new SpatialIndex(list));

  const pieceAt = (layer: LayerName, x: number, y: number) => {
    const ix = idxByLayer.get(layer);
    if (!ix) return undefined;
    return (
      ix.query({ x1: x, y1: y, x2: x, y2: y }).find((p) => contains(p.box, x, y)) ??
      ix.query({ x1: x, y1: y - 1, x2: x, y2: y - 1 }).find((p) => contains(p.box, x, y - 1))
    );
  };

  const byNet = new Map<string, { x: number; y: number; part: string; layer?: LayerName }[]>();
  const addAnchor = (net: string, x: number, y: number, part: string, layer?: LayerName) => {
    if (!net) return;
    pushMap(byNet, net, { x, y, part, ...(layer && routingSet.has(layer) ? { layer } : {}) });
  };

  // On a net joined only through a well or the substrate, a piece in no part (a tap, a dummy's
  // terminal: it meets the rest there by design) is no anchor, rather than one of the first part's.
  const softNets = new Set((extraction.softJoins ?? []).map((j) => j.net));
  const quietOnSoft = (p?: { net: string; part?: string }) => !!p && !p.part && softNets.has(p.net);
  for (const t of layout.terminals) {
    const at = pieceAt(t.layer, t.x, t.y);
    if (quietOnSoft(at)) continue;
    const part = (at && (at.part ?? at.net)) ?? (includePinsAndShapes ? `term:${t.device}.${t.pin}` : `${t.device}.${t.pin}`);
    addAnchor(t.net, t.x, t.y, part, t.layer);
  }
  if (includePinsAndShapes) {
    for (const pin of layout.pins) {
      const px = cx(pin), py = cy(pin);
      const at = pieceAt(pin.layer, px, py);
      if (quietOnSoft(at)) continue;
      const part = (at && (at.part ?? at.net)) ?? `pin:${pin.name}:${px},${py}`;
      addAnchor(pin.net, px, py, part, pin.layer);
    }
    const terminalNets = new Set(layout.terminals.map((t) => t.net));
    const partOfShape = new Map(extraction.pieces.filter((p) => p.part).map((p) => [p.shape, p.part!]));
    for (const s of layout.shapes) {
      // A hand-placed tap (no device of its own) is an anchor of its net even on a net devices
      // reach: it has to be wired to the rest, which the ratsnest and `routeOpenNets` then do.
      if (s.net && s.layer === "DIFF" && s.role === "tap" && !s.device) {
        // A route reaches it on the metal-1 pad over its contact.
        const pad = pieceAt("MET1", cx(s), cy(s));
        if (quietOnSoft(pad)) continue;
        addAnchor(s.net, cx(s), cy(s), pad?.part ?? extraction.netOfShape.get(s.id) ?? `shape:${s.id}`, pad ? "MET1" : undefined);
        continue;
      }
      if (!s.net || !routingSet.has(s.layer) || terminalNets.has(s.net)) continue;
      const shapeNet = extraction.netOfShape.get(s.id);
      if (!partOfShape.has(s.id) && shapeNet && softNets.has(shapeNet)) continue;
      const part = partOfShape.get(s.id) ?? shapeNet ?? `shape:${s.id}`;
      addAnchor(s.net, cx(s), cy(s), part, s.layer);
    }
  }

  const out: { net: string; ax: number; ay: number; bx: number; by: number; al?: LayerName; bl?: LayerName }[] = [];
  for (const [net, pts] of byNet) {
    const parts = new Map<string, { x: number; y: number; layer?: LayerName }[]>();
    for (const p of pts) pushMap(parts, p.part, { x: p.x, y: p.y, ...(p.layer ? { layer: p.layer } : {}) });
    if (parts.size < 2) continue;
    const groups = [...parts.values()];
    const inTree = new Set([0]);
    while (inTree.size < groups.length) {
      let best: { d: number; a: { x: number; y: number; layer?: LayerName }; b: { x: number; y: number; layer?: LayerName }; k: number } | null = null;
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
      out.push({ net, ax: best.a.x, ay: best.a.y, bx: best.b.x, by: best.b.y, ...(best.a.layer ? { al: best.a.layer } : {}), ...(best.b.layer ? { bl: best.b.layer } : {}) });
    }
  }
  return out;
}

/** Ratsnest: for every net, a minimum spanning tree between its physically separate parts. */
export function computeFlightlines(layout: LayoutCell, extraction: Extraction = extractLayout(layout)): Flightline[] {
  return buildNetMst(layout, extraction, false).map(({ net, ax, ay, bx, by }) => ({ net, x1: ax, y1: ay, x2: bx, y2: by }));
}

/**
 * Unrouted ratsnest flylines across terminals, pins and metal shapes.
 * Uses extracted geometric connected components and a minimum spanning tree per net.
 */
export function computeRatsnest(layout: LayoutCell, extraction: Extraction = extractLayout(layout)): RatsnestLine[] {
  return buildNetMst(layout, extraction, true).map(({ net, ax, ay, bx, by, al, bl }) => ({ net, from: { x: ax, y: ay }, to: { x: bx, y: by }, ...(al ? { fromLayer: al } : {}), ...(bl ? { toLayer: bl } : {}) }));
}

// ---------- mark net ----------

/** A net traced through the geometry (Mark Net): every piece of it, its islands, and what it is shorted to. */
export interface MarkedNet {
  /** The net's name (its label, or the extractor's `netN` when it has none). */
  net: string;
  /** The separate conductors carrying the label: one when connected, more when the net is open. */
  islands: { name: string; shapes: string[]; bbox: Box }[];
  /** Every conductor piece and cut of the net (flattened ids: `X1/...` inside placed cells). */
  pieces: { shape: string; layer: LayerName; box: Box; island: number }[];
  /** The label's parts are not connected: the drawn geometry leaves the net open. */
  open: boolean;
  /** Other labels on the same conductor: the geometry shorts this net to them. */
  shortedWith: string[];
  /** Layers the net runs on, bottom to top. */
  layers: LayerName[];
}

const baseNetName = (n: string) => n.replace(/#\d+$/, "");

/**
 * Traces a net through contacts, vias and placed sub-cells (Mark Net): by name, or the net of
 * the topmost conductor under a point (on `layer` when given). Null when nothing conducts there.
 */
export function markNet(layout: LayoutCell, target: string | { x: number; y: number; layer?: LayerName }, extraction: Extraction = extractLayout(layout)): MarkedNet | null {
  const ex = extraction;
  let name: string;
  if (typeof target === "string") name = target;
  else {
    const order = (l: LayerName) => CONDUCTORS.indexOf(l);
    const hit = ex.pieces
      .filter((p) => (!target.layer || p.layer === target.layer) && !p.channel && target.x >= p.box.x1 && target.x <= p.box.x2 && target.y >= p.box.y1 && target.y <= p.box.y2)
      .sort((a, b) => order(b.layer) - order(a.layer))[0];
    if (!hit) return null;
    name = hit.net;
  }
  const base = baseNetName(name);
  const nets = ex.nets.filter((n) => n.name === base || baseNetName(n.name) === base || n.labels.includes(base));
  if (!nets.length) return null;
  // The main island first (the one that keeps the bare name), then the open parts.
  nets.sort((a, b) => (a.name === base ? -1 : b.name === base ? 1 : a.name.localeCompare(b.name, undefined, { numeric: true })));
  const islandOf = new Map(nets.map((n, i) => [n.name, i]));
  const pieces: MarkedNet["pieces"] = [];
  for (const p of ex.pieces) {
    const i = islandOf.get(p.net);
    if (i !== undefined && !p.channel) pieces.push({ shape: p.shape, layer: p.layer, box: p.box, island: i });
  }
  for (const c of ex.cuts) {
    const i = islandOf.get(c.net);
    if (i !== undefined) pieces.push({ shape: c.shape, layer: c.layer, box: { x1: c.box.x1, y1: c.box.y1, x2: c.box.x2, y2: c.box.y2 }, island: i });
  }
  const islands = nets.map((n, i) => {
    const boxes = pieces.filter((p) => p.island === i).map((p) => p.box);
    return { name: n.name, shapes: n.shapes, bbox: boxes.length ? bboxOf(boxes) : { x1: 0, y1: 0, x2: 0, y2: 0 } };
  });
  const labelled = nets.flatMap((n) => n.labels);
  const shortedWith = [...new Set(labelled.filter((l) => l !== base && baseNetName(l) !== base))].sort();
  const layerSet = new Set(pieces.map((p) => p.layer));
  const display = nets[0].labels.length ? base : nets[0].name;
  return {
    net: display,
    islands,
    pieces,
    open: islands.length > 1,
    shortedWith,
    layers: LAYERS.map((l) => l.name).filter((l) => layerSet.has(l)),
  };
}

/**
 * The cut layers that land on a MIM capacitor's top plate: the package's `mim.via` of each device,
 * else, per drawn MIM, the cut up from the highest metal under it that encloses the whole plate
 * (its bottom plate) when such cuts sit inside the plate.
 */
function mimViaLayers(pdk: Pdk | undefined, mims: LayoutRect[], of: (l: LayerName) => LayoutRect[], index: (l: LayerName) => SpatialIndex<{ x1: number; y1: number; x2: number; y2: number }> | undefined): Set<LayerName> {
  const out = new Set<LayerName>();
  for (const d of Object.values(pdk?.layout?.devices ?? {})) if (d.mim?.via && (CUT_LINKS as [string, LayerName[]][]).some(([c]) => c === d.mim!.via)) out.add(d.mim.via as LayerName);
  if (out.size || !mims.length) return out;
  for (const m of mims) {
    let best: LayerName | undefined;
    for (const [cut, [lower]] of CUT_LINKS) {
      if (!METAL_STACK.includes(lower)) continue;
      const encloses = (index(lower)?.query(m) ?? []).some((q) => q.x1 <= m.x1 && q.y1 <= m.y1 && q.x2 >= m.x2 && q.y2 >= m.y2);
      if (encloses && of(cut).some((c) => inside(c, m))) best = cut;
    }
    if (best) out.add(best);
  }
  return out;
}

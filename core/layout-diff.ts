// Visual layout diffs: what changed between two versions of a cell's layout, on three levels.
//
//   A. Semantic: devices (moved, turned, resized, overrides, rewired), placed sub-cells, pins,
//      labels, layout constraints, and the nets whose routing changed.
//   B. Geometric: the exact per-layer XOR of the flattened mask geometry (what was added, what
//      was removed), clustered into review hunks a reviewer can step through.
//   C. Verification: a scorecard of what the edit did to the built-in DRC, LVS, the layout
//      constraints, the parasitics, the IR drop and electromigration, and the cell's size.
//
// `renderLayoutDiffSvg` draws the result as a standalone SVG for the CLI, agents and PR comments.
// Pure: no DOM, no Node. Nothing here names a specific PDK; the rules come from the layouts.
// Only functions use the imported engines, so the re-export from layout.ts is cycle-safe.

import type { Circuit } from "./netlist.ts";
import { LAYERS, type Box, type LayerName, type LayoutCell, type LayoutConstraint, type LayoutDevice, type LayoutEnv, type LayoutLabel, type LayoutPin, type LayoutRect, type LayoutRef } from "./layout-types.ts";
import { SpatialIndex, UnionFind, area, bboxOf, flattenLayout, grow, overlaps, subtract, unionArea } from "./layout-spatial.ts";
import { runDrc, type DrcViolation } from "./layout-drc.ts";
import { runLvs, type LvsReport } from "./layout-lvs.ts";
import { checkLayoutConstraints } from "./layout-constraints.ts";
import { layoutCoreOrSelf } from "./layout-core.ts";
import { extractParasiticSubckt, type PexResult } from "./pex.ts";
import { irDrop } from "./ir-drop.ts";
import { emFromIrDrop } from "./em-check.ts";

// ---------- result shapes ----------

export type DeviceChangeTag = "moved" | "transformed" | "resized" | "override-changed" | "rewired";
export type RefChangeTag = "moved" | "transformed" | "nets-changed" | "child-changed";

export interface FieldChange {
  field: string;
  from: string | number | boolean | null;
  to: string | number | boolean | null;
}

export interface DeviceDiff {
  id: string;
  status: "added" | "removed" | "changed";
  tags: DeviceChangeTag[];
  /** Move of the device's centre (nm), when moved. */
  dxNm?: number;
  dyNm?: number;
  /** Size, device type, orientation and override fields that differ. */
  fields: FieldChange[];
  /** Terminals now on another net. */
  nets: { pin: string; from: string | null; to: string | null }[];
  before?: LayoutDevice;
  after?: LayoutDevice;
}

export interface RefDiff {
  id: string;
  status: "added" | "removed" | "changed";
  tags: RefChangeTag[];
  dxNm?: number;
  dyNm?: number;
  fields: FieldChange[];
  before?: LayoutRef;
  after?: LayoutRef;
}

export interface PinDiff {
  name: string;
  status: "added" | "removed" | "moved" | "renamed" | "changed";
  /** The old name, when renamed. */
  from?: string;
  fields: FieldChange[];
  before?: LayoutPin;
  after?: LayoutPin;
}

export interface LabelDiff {
  text: string;
  layer: LayerName;
  status: "added" | "removed" | "moved" | "renamed";
  from?: string;
  before?: LayoutLabel;
  after?: LayoutLabel;
}

export interface ConstraintDiff {
  id: string;
  kind: LayoutConstraint["kind"];
  status: "added" | "removed" | "changed";
  fields: FieldChange[];
  before?: LayoutConstraint;
  after?: LayoutConstraint;
}

export interface NetLayerDiff {
  net: string;
  layer: LayerName;
  status: "added" | "removed" | "rerouted";
  addedShapes: number;
  removedShapes: number;
}

export interface NetDiff {
  net: string;
  status: "added" | "removed" | "rerouted";
  layers: LayerName[];
}

/** One rectangle of the XOR: geometry only in `after` (added) or only in `before` (removed). */
export interface DiffBox extends Box {
  layer: LayerName;
  kind: "added" | "removed";
  net?: string;
  device?: string;
}

export interface LayerXor {
  layer: LayerName;
  added: DiffBox[];
  removed: DiffBox[];
  addedAreaUm2: number;
  removedAreaUm2: number;
  /** Shapes drawn identically in both. */
  unchangedShapes: number;
  unchangedAreaUm2: number;
}

export interface DiffHunk {
  id: string;
  bbox: Box;
  layers: LayerName[];
  nets: string[];
  devices: string[];
  addedCount: number;
  removedCount: number;
  /** Pin and label edits inside the hunk (no mask geometry of their own). */
  changedCount: number;
  addedAreaUm2: number;
  removedAreaUm2: number;
  summary: string;
}

export interface DrcDelta {
  beforeCount: number;
  afterCount: number;
  fixed: DrcViolation[];
  introduced: DrcViolation[];
  unchanged: number;
}

export interface LvsDelta {
  beforeClean: boolean;
  afterClean: boolean;
  verdictBefore: LvsReport["verdict"];
  verdictAfter: LvsReport["verdict"];
  summaryBefore: string;
  summaryAfter: string;
  /** The verdict got worse (clean → incomplete → mismatch). */
  regression: boolean;
}

export interface ConstraintDelta {
  totalBefore: number;
  totalAfter: number;
  passingBefore: number;
  passingAfter: number;
  failingBefore: number;
  failingAfter: number;
  regression: boolean;
}

export interface PexNetDelta {
  net: string;
  cBefore: number;
  cAfter: number;
  cDelta: number;
  rBefore: number;
  rAfter: number;
  rDelta: number;
}

export interface PexDelta {
  totalCapBefore_F: number;
  totalCapAfter_F: number;
  totalCapDelta_F: number;
  totalResBefore_ohm: number;
  totalResAfter_ohm: number;
  totalResDelta_ohm: number;
  couplingCapBefore_F: number;
  couplingCapAfter_F: number;
  couplingCapDelta_F: number;
  /** Largest |ΔC| first. */
  nets: PexNetDelta[];
}

export interface IrEmDelta {
  worstDropBefore_mV: number;
  worstDropAfter_mV: number;
  worstDropDelta_mV: number;
  /** Worst electromigration utilization, in percent of the limit. */
  worstEmBeforePct: number;
  worstEmAfterPct: number;
  worstEmDeltaPct: number;
}

export interface GeometryDelta {
  widthBeforeUm: number;
  widthAfterUm: number;
  widthUm: number;
  heightBeforeUm: number;
  heightAfterUm: number;
  heightUm: number;
  areaBeforeUm2: number;
  areaAfterUm2: number;
  areaUm2: number;
  /** Area change in percent of the old area. */
  areaPct: number;
  shapesBefore: number;
  shapesAfter: number;
  shapeDelta: number;
}

export interface LayoutDiffScorecard {
  geometry: GeometryDelta;
  drc: DrcDelta | null;
  lvs: LvsDelta | null;
  constraints: ConstraintDelta | null;
  pex: PexDelta | null;
  irEm: IrEmDelta | null;
  /** Checks that could not run, and why. */
  notes: string[];
}

export interface LayoutDiff {
  identical: boolean;
  devices: DeviceDiff[];
  refs: RefDiff[];
  pins: PinDiff[];
  labels: LabelDiff[];
  constraints: ConstraintDiff[];
  netLayers: NetLayerDiff[];
  nets: NetDiff[];
  /** Per changed layer (only layers with an XOR or both present). */
  layers: LayerXor[];
  addedAreaUm2: number;
  removedAreaUm2: number;
  xorAreaUm2: number;
  hunks: DiffHunk[];
  scorecard: LayoutDiffScorecard;
  /** One line: "3 hunks · DRC 2→0 · LVS clean · ΔC −4.2 fF". */
  summary: string;
  options: { ignoreFill: boolean; layers?: LayerName[]; hunkGapNm: number };
}

export interface LayoutDiffOptions {
  /** Leave dummy fill (role "fill") out of the geometric diff (default true). */
  ignoreFill?: boolean;
  /** Only these layers in the geometric diff. */
  layers?: LayerName[];
  beforeConstraints?: LayoutConstraint[];
  afterConstraints?: LayoutConstraint[];
  /** The schematic both layouts realise (LVS, PEX, IR drop). */
  circuit?: Circuit;
  /** The schematic of `before`, when it differs from `circuit`. */
  beforeCircuit?: Circuit;
  env?: LayoutEnv;
  /** Device currents (A) for the IR-drop and electromigration delta. */
  deviceCurrents?: Record<string, number>;
  /** XOR boxes closer than this (nm) form one hunk; default max(2 µm, 20 λ). */
  hunkGapNm?: number;
  /** Run the built-in DRC (default true). */
  drc?: boolean;
  /** Run the parasitic extraction when `circuit` and `env` are given (default true). */
  pex?: boolean;
  /** Nets listed in the PEX delta (default 12). */
  topNets?: number;
}

// ---------- helpers ----------

const um2 = (nm2: number) => nm2 / 1e6;
const umOf = (nm: number) => nm / 1000;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const boxKey = (b: Box) => `${b.x1},${b.y1},${b.x2},${b.y2}`;
const center = (b: Box) => ({ x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2 });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Device geometry relative to its own box: equal for a pure move, different after a turn or mirror. */
function deviceSignature(layout: LayoutCell, d: LayoutDevice): string {
  return layout.shapes
    .filter((s) => s.device === d.id)
    .map((s) => `${s.layer}:${s.x1 - d.bbox.x1},${s.y1 - d.bbox.y1},${s.x2 - d.bbox.x1},${s.y2 - d.bbox.y1}`)
    .sort()
    .join(";");
}

function fieldChanges<T extends object>(a: T, b: T, keys: (keyof T)[]): FieldChange[] {
  const out: FieldChange[] = [];
  for (const k of keys) {
    const x = a[k] as unknown, y = b[k] as unknown;
    if (!same(x ?? null, y ?? null)) out.push({ field: String(k), from: (x ?? null) as FieldChange["from"], to: (y ?? null) as FieldChange["to"] });
  }
  return out;
}

// ---------- level A: semantic ----------

const SIZE_KEYS: (keyof LayoutDevice)[] = ["device", "w", "l", "fingers", "m", "folds"];
const OVERRIDE_KEYS: (keyof LayoutDevice)[] = ["dummies", "guardRing", "matchedWith", "modgen"];

export function diffDevices(before: LayoutCell, after: LayoutCell): DeviceDiff[] {
  const a = new Map(before.devices.map((d) => [d.id, d]));
  const b = new Map(after.devices.map((d) => [d.id, d]));
  const out: DeviceDiff[] = [];
  for (const [id, d] of a) if (!b.has(id)) out.push({ id, status: "removed", tags: [], fields: [], nets: [], before: d });
  for (const [id, d] of b) {
    const old = a.get(id);
    if (!old) {
      out.push({ id, status: "added", tags: [], fields: [], nets: [], after: d });
      continue;
    }
    const tags: DeviceChangeTag[] = [];
    const size = fieldChanges(old, d, SIZE_KEYS);
    const over = fieldChanges(old, d, OVERRIDE_KEYS);
    const orient = fieldChanges(old, d, ["orientation"]);
    const c0 = center(old.bbox), c1 = center(d.bbox);
    const dx = Math.round(c1.x - c0.x), dy = Math.round(c1.y - c0.y);
    if (dx || dy) tags.push("moved");
    const sig = deviceSignature(before, old) !== deviceSignature(after, d);
    if (orient.length || (!size.length && sig)) tags.push("transformed");
    if (size.length) tags.push("resized");
    if (over.length) tags.push("override-changed");
    const pins = [...new Set([...Object.keys(old.nets), ...Object.keys(d.nets)])].sort();
    const nets = pins.filter((p) => (old.nets[p] ?? null) !== (d.nets[p] ?? null)).map((p) => ({ pin: p, from: old.nets[p] ?? null, to: d.nets[p] ?? null }));
    if (nets.length) tags.push("rewired");
    if (!tags.length) continue;
    out.push({ id, status: "changed", tags, ...(dx || dy ? { dxNm: dx, dyNm: dy } : {}), fields: [...size, ...orient, ...over], nets, before: old, after: d });
  }
  return out.sort((x, y) => x.id.localeCompare(y.id, undefined, { numeric: true }));
}

export function diffRefs(before: LayoutCell, after: LayoutCell): RefDiff[] {
  const a = new Map((before.refs ?? []).map((r) => [r.id, r]));
  const b = new Map((after.refs ?? []).map((r) => [r.id, r]));
  const out: RefDiff[] = [];
  for (const [id, r] of a) if (!b.has(id)) out.push({ id, status: "removed", tags: [], fields: [], before: r });
  for (const [id, r] of b) {
    const old = a.get(id);
    if (!old) {
      out.push({ id, status: "added", tags: [], fields: [], after: r });
      continue;
    }
    const tags: RefChangeTag[] = [];
    const fields: FieldChange[] = [];
    const dx = r.x - old.x, dy = r.y - old.y;
    if (dx || dy) tags.push("moved");
    const tf = fieldChanges(old, r, ["rot", "mirror"]);
    if (tf.length) tags.push("transformed");
    if (!same(old.nets ?? {}, r.nets ?? {})) tags.push("nets-changed");
    const child = fieldChanges(old, r, ["cell"]);
    const defA = before.library?.[old.cell], defB = after.library?.[r.cell];
    if (child.length || !same(defA ?? null, defB ?? null)) tags.push("child-changed");
    fields.push(...tf, ...child);
    if (!tags.length) continue;
    out.push({ id, status: "changed", tags, ...(dx || dy ? { dxNm: dx, dyNm: dy } : {}), fields, before: old, after: r });
  }
  return out.sort((x, y) => x.id.localeCompare(y.id, undefined, { numeric: true }));
}

export function diffPins(before: LayoutCell, after: LayoutCell): PinDiff[] {
  const a = new Map(before.pins.map((p) => [p.name, p]));
  const b = new Map(after.pins.map((p) => [p.name, p]));
  const out: PinDiff[] = [];
  const gone = [...a.values()].filter((p) => !b.has(p.name));
  const fresh = [...b.values()].filter((p) => !a.has(p.name));
  // A pin that kept its place and layer but changed its name was renamed.
  for (const p of fresh) {
    const i = gone.findIndex((q) => q.layer === p.layer && boxKey(q) === boxKey(p));
    if (i >= 0) {
      const q = gone.splice(i, 1)[0];
      out.push({ name: p.name, status: "renamed", from: q.name, fields: fieldChanges(q, p, ["name", "net"]), before: q, after: p });
    } else out.push({ name: p.name, status: "added", fields: [], after: p });
  }
  for (const q of gone) out.push({ name: q.name, status: "removed", fields: [], before: q });
  for (const [name, p] of b) {
    const q = a.get(name);
    if (!q) continue;
    const moved = boxKey(q) !== boxKey(p);
    const fields = fieldChanges(q, p, ["net", "layer"]);
    if (moved) fields.unshift({ field: "position", from: `${umOf(q.x1)},${umOf(q.y1)}`, to: `${umOf(p.x1)},${umOf(p.y1)}` });
    if (!fields.length) continue;
    out.push({ name, status: moved && fields.length === 1 ? "moved" : "changed", fields, before: q, after: p });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

export function diffLabels(before: LayoutCell, after: LayoutCell): LabelDiff[] {
  const key = (l: LayoutLabel) => `${l.layer}|${l.text}`;
  const group = (list: LayoutLabel[]) => {
    const m = new Map<string, LayoutLabel[]>();
    for (const l of list) m.set(key(l), [...(m.get(key(l)) ?? []), l]);
    return m;
  };
  const a = group(before.labels), b = group(after.labels);
  const out: LabelDiff[] = [];
  const gone: LayoutLabel[] = [], fresh: LayoutLabel[] = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const xs = [...(a.get(k) ?? [])], ys = [...(b.get(k) ?? [])];
    // Pair identical positions first, then pair the rest as moves.
    for (let i = xs.length - 1; i >= 0; i--) {
      const j = ys.findIndex((y) => y.x === xs[i].x && y.y === xs[i].y);
      if (j >= 0) (ys.splice(j, 1), xs.splice(i, 1));
    }
    while (xs.length && ys.length) {
      const x = xs.shift()!, y = ys.shift()!;
      out.push({ text: y.text, layer: y.layer, status: "moved", before: x, after: y });
    }
    gone.push(...xs);
    fresh.push(...ys);
  }
  for (const y of fresh) {
    const i = gone.findIndex((x) => x.layer === y.layer && x.x === y.x && x.y === y.y);
    if (i >= 0) {
      const x = gone.splice(i, 1)[0];
      out.push({ text: y.text, layer: y.layer, status: "renamed", from: x.text, before: x, after: y });
    } else out.push({ text: y.text, layer: y.layer, status: "added", after: y });
  }
  for (const x of gone) out.push({ text: x.text, layer: x.layer, status: "removed", before: x });
  return out.sort((x, y) => x.text.localeCompare(y.text));
}

export function diffConstraints(before: LayoutConstraint[] | undefined, after: LayoutConstraint[] | undefined): ConstraintDiff[] {
  const a = new Map((before ?? []).map((c) => [c.id, c]));
  const b = new Map((after ?? []).map((c) => [c.id, c]));
  const out: ConstraintDiff[] = [];
  for (const [id, c] of a) if (!b.has(id)) out.push({ id, kind: c.kind, status: "removed", fields: [], before: c });
  for (const [id, c] of b) {
    const old = a.get(id);
    if (!old) {
      out.push({ id, kind: c.kind, status: "added", fields: [], after: c });
      continue;
    }
    if (same(old, c)) continue;
    const keys = [...new Set([...Object.keys(old), ...Object.keys(c)])] as (keyof LayoutConstraint)[];
    const fields = fieldChanges(old, c, keys).map((f) => ({ ...f, from: typeof f.from === "object" && f.from !== null ? JSON.stringify(f.from) : f.from, to: typeof f.to === "object" && f.to !== null ? JSON.stringify(f.to) : f.to }));
    out.push({ id, kind: c.kind, status: "changed", fields, before: old, after: c });
  }
  return out.sort((x, y) => x.id.localeCompare(y.id));
}

/** Shape roles that are wiring (a device's own straps and risers too, not its gates or diffusion). */
const WIRING_ROLES = new Set<LayoutRect["role"]>(["route", "via", "strap", "rail", "bus", "riser", "user"]);

/** Wiring shapes carrying a net, per (net, layer). */
function routing(layout: LayoutCell, keep: (s: LayoutRect) => boolean) {
  const m = new Map<string, Map<string, number>>();
  for (const s of layout.shapes) {
    if (!s.net || !keep(s) || (s.device && !WIRING_ROLES.has(s.role))) continue;
    const k = `${s.net}\u0000${s.layer}`;
    const bag = m.get(k) ?? new Map<string, number>();
    bag.set(boxKey(s), (bag.get(boxKey(s)) ?? 0) + 1);
    m.set(k, bag);
  }
  return m;
}

export function diffNetRouting(before: LayoutCell, after: LayoutCell, keep: (s: LayoutRect) => boolean = () => true): { netLayers: NetLayerDiff[]; nets: NetDiff[] } {
  const a = routing(before, keep), b = routing(after, keep);
  const netLayers: NetLayerDiff[] = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const [net, layer] = k.split("\u0000") as [string, LayerName];
    const x = a.get(k) ?? new Map<string, number>(), y = b.get(k) ?? new Map<string, number>();
    let added = 0, removed = 0;
    for (const [bk, n] of y) added += Math.max(0, n - (x.get(bk) ?? 0));
    for (const [bk, n] of x) removed += Math.max(0, n - (y.get(bk) ?? 0));
    if (!added && !removed) continue;
    netLayers.push({ net, layer, status: !x.size ? "added" : !y.size ? "removed" : "rerouted", addedShapes: added, removedShapes: removed });
  }
  netLayers.sort((p, q) => p.net.localeCompare(q.net) || p.layer.localeCompare(q.layer));
  const byNet = new Map<string, NetLayerDiff[]>();
  for (const d of netLayers) byNet.set(d.net, [...(byNet.get(d.net) ?? []), d]);
  const nets: NetDiff[] = [...byNet].map(([net, list]) => ({
    net,
    status: list.every((d) => d.status === "added") ? "added" : list.every((d) => d.status === "removed") ? "removed" : "rerouted",
    layers: list.map((d) => d.layer),
  }));
  return { netLayers, nets };
}

// ---------- level B: geometric XOR and hunks ----------

/** `piece` minus the union of `cut`, as rectangles. */
function minus(piece: Box, cut: { query(b: Box): Box[] }): Box[] {
  let rest: Box[] = [piece];
  for (const c of cut.query(piece)) {
    if (!overlaps(piece, c)) continue;
    const next: Box[] = [];
    for (const r of rest) next.push(...subtract(r, c));
    rest = next;
    if (!rest.length) break;
  }
  return rest.filter((r) => r.x2 > r.x1 && r.y2 > r.y1);
}

/** Disjoint pieces of a list of rectangles that may overlap (so areas add up). */
function disjoint(boxes: DiffBox[]): DiffBox[] {
  const out: DiffBox[] = [];
  const idx = new SpatialIndex<DiffBox>([]);
  for (const b of boxes) {
    for (const p of minus(b, idx)) {
      const piece: DiffBox = { ...b, ...p };
      out.push(piece);
      idx.insert(piece);
    }
  }
  return out;
}

/** Exact per-layer XOR of two (flattened) layouts. */
export function layoutXor(before: LayoutCell, after: LayoutCell, opts: { ignoreFill?: boolean; layers?: LayerName[] } = {}): LayerXor[] {
  const ignoreFill = opts.ignoreFill !== false;
  const only = opts.layers ? new Set(opts.layers) : null;
  const keep = (s: LayoutRect) => s.layer !== "BOUNDARY" && !(ignoreFill && s.role === "fill") && (!only || only.has(s.layer)) && s.x2 > s.x1 && s.y2 > s.y1;
  const byLayer = (l: LayoutCell) => {
    const m = new Map<LayerName, LayoutRect[]>();
    for (const s of l.shapes) if (keep(s)) m.set(s.layer, [...(m.get(s.layer) ?? []), s]);
    return m;
  };
  const A = byLayer(flattenLayout(before)), B = byLayer(flattenLayout(after));
  const order = new Map(LAYERS.map((l, i) => [l.name, i]));
  const layers = [...new Set([...A.keys(), ...B.keys()])].sort((x, y) => (order.get(x) ?? 99) - (order.get(y) ?? 99));
  const out: LayerXor[] = [];
  for (const layer of layers) {
    const xs = A.get(layer) ?? [], ys = B.get(layer) ?? [];
    // Shapes drawn identically on both sides contribute nothing; only the rest is cut.
    const count = new Map<string, number>();
    for (const s of xs) count.set(boxKey(s), (count.get(boxKey(s)) ?? 0) + 1);
    const restB: LayoutRect[] = [];
    let unchanged = 0;
    const common: Box[] = [];
    for (const s of ys) {
      const n = count.get(boxKey(s)) ?? 0;
      if (n > 0) (count.set(boxKey(s), n - 1), unchanged++, common.push(s));
      else restB.push(s);
    }
    const restA: LayoutRect[] = [];
    const left = new Map(count);
    for (const s of xs) {
      const n = left.get(boxKey(s)) ?? 0;
      if (n > 0) (restA.push(s), left.set(boxKey(s), n - 1));
    }
    const idxA = new SpatialIndex<Box>(xs), idxB = new SpatialIndex<Box>(ys);
    const tag = (s: LayoutRect, kind: DiffBox["kind"]) => ({ layer, kind, ...(s.net ? { net: s.net } : {}), ...(s.device ? { device: s.device } : {}) });
    const added = disjoint(restB.flatMap((s) => minus(s, idxA).map((p) => ({ ...p, ...tag(s, "added") }))));
    const removed = disjoint(restA.flatMap((s) => minus(s, idxB).map((p) => ({ ...p, ...tag(s, "removed") }))));
    const addedArea = added.reduce((t, b) => t + area(b), 0);
    const removedArea = removed.reduce((t, b) => t + area(b), 0);
    const unchangedArea = common.length < 3000 ? unionArea(common) : common.reduce((t, b) => t + area(b), 0);
    out.push({ layer, added, removed, addedAreaUm2: r3(um2(addedArea)), removedAreaUm2: r3(um2(removedArea)), unchangedShapes: unchanged, unchangedAreaUm2: r3(um2(unchangedArea)) });
  }
  return out;
}

/** Something a hunk is made of: an XOR box, or a pin/label edit with no mask geometry. */
export interface HunkItem extends Box {
  layer: LayerName;
  kind: "added" | "removed" | "changed";
  net?: string;
  device?: string;
}

/** Clusters nearby changes into review hunks, biggest change first. */
export function clusterDiffHunks(items: HunkItem[], gapNm: number): DiffHunk[] {
  if (!items.length) return [];
  const half = Math.max(0, gapNm / 2);
  const grown = items.map((b, i) => ({ ...grow(b, half), i }));
  const idx = new SpatialIndex(grown, Math.max(2000, gapNm * 2));
  const uf = new UnionFind();
  for (let i = 0; i < items.length; i++) uf.make();
  for (const g of grown) for (const h of idx.query(g)) if (h.i > g.i && overlaps(g, h)) uf.union(g.i, h.i);
  const groups = new Map<number, HunkItem[]>();
  items.forEach((b, i) => groups.set(uf.find(i), [...(groups.get(uf.find(i)) ?? []), b]));
  const hunks = [...groups.values()].map((list) => {
    const added = list.filter((b) => b.kind === "added"), removed = list.filter((b) => b.kind === "removed");
    const changed = list.length - added.length - removed.length;
    const order = new Map(LAYERS.map((l, i) => [l.name, i]));
    const layers = [...new Set(list.map((b) => b.layer))].sort((x, y) => (order.get(x) ?? 99) - (order.get(y) ?? 99));
    const nets = [...new Set(list.flatMap((b) => (b.net ? [b.net] : [])))].sort();
    const devices = [...new Set(list.flatMap((b) => (b.device ? [b.device] : [])))].sort();
    const addedAreaUm2 = r3(um2(added.reduce((t, b) => t + area(b), 0)));
    const removedAreaUm2 = r3(um2(removed.reduce((t, b) => t + area(b), 0)));
    const what = [added.length ? `+${addedAreaUm2} µm²` : "", removed.length ? `−${removedAreaUm2} µm²` : "", changed ? `${changed} pin/label edit${changed > 1 ? "s" : ""}` : ""].filter(Boolean).join(", ");
    const where = devices.length ? ` at ${devices.slice(0, 3).join(", ")}${devices.length > 3 ? "…" : ""}` : nets.length ? ` on ${nets.slice(0, 3).join(", ")}${nets.length > 3 ? "…" : ""}` : "";
    return { id: "", bbox: bboxOf(list), layers, nets, devices, addedCount: added.length, removedCount: removed.length, changedCount: changed, addedAreaUm2, removedAreaUm2, summary: `${layers.join("/")}: ${what}${where}` } satisfies DiffHunk;
  });
  hunks.sort((x, y) => y.addedAreaUm2 + y.removedAreaUm2 - (x.addedAreaUm2 + x.removedAreaUm2) || y.changedCount - x.changedCount || x.bbox.x1 - y.bbox.x1 || x.bbox.y1 - y.bbox.y1);
  hunks.forEach((h, i) => (h.id = `H${i + 1}`));
  return hunks;
}

// ---------- level C: scorecard ----------

const drcKey = (v: DrcViolation) => `${v.rule}|${v.layer}|${boxKey(v.bbox)}`;

export function drcDelta(before: DrcViolation[], after: DrcViolation[]): DrcDelta {
  const a = new Map<string, number>();
  for (const v of before) a.set(drcKey(v), (a.get(drcKey(v)) ?? 0) + 1);
  const introduced: DrcViolation[] = [];
  let unchanged = 0;
  for (const v of after) {
    const n = a.get(drcKey(v)) ?? 0;
    if (n > 0) (a.set(drcKey(v), n - 1), unchanged++);
    else introduced.push(v);
  }
  const fixed: DrcViolation[] = [];
  for (const v of before) {
    const n = a.get(drcKey(v)) ?? 0;
    if (n > 0) (a.set(drcKey(v), n - 1), fixed.push(v));
  }
  return { beforeCount: before.length, afterCount: after.length, fixed, introduced, unchanged };
}

const VERDICT_RANK: Record<LvsReport["verdict"], number> = { clean: 0, incomplete: 1, mismatch: 2 };

function constraintCounts(layout: LayoutCell, list: LayoutConstraint[] | undefined) {
  const total = list?.length ?? 0;
  const failing = new Set(checkLayoutConstraints(layoutCoreOrSelf(layout), list ?? []).filter((f) => f.severity === "error").map((f) => f.constraint)).size;
  return { total, failing, passing: total - failing };
}

function pexTotals(p: PexResult) {
  return { c: p.nets.reduce((t, n) => t + n.c, 0), r: p.nets.reduce((t, n) => t + n.r, 0), cc: p.coupling.reduce((t, c) => t + c.c, 0) };
}

export function pexDelta(before: PexResult, after: PexResult, top = 12): PexDelta {
  const a = pexTotals(before), b = pexTotals(after);
  const na = new Map(before.nets.map((n) => [n.net, n])), nb = new Map(after.nets.map((n) => [n.net, n]));
  const nets: PexNetDelta[] = [...new Set([...na.keys(), ...nb.keys()])]
    .map((net) => {
      const x = na.get(net), y = nb.get(net);
      const cBefore = x?.c ?? 0, cAfter = y?.c ?? 0, rBefore = x?.r ?? 0, rAfter = y?.r ?? 0;
      return { net, cBefore, cAfter, cDelta: cAfter - cBefore, rBefore, rAfter, rDelta: rAfter - rBefore };
    })
    .filter((n) => Math.abs(n.cDelta) > 1e-21 || Math.abs(n.rDelta) > 1e-6)
    .sort((x, y) => Math.abs(y.cDelta) - Math.abs(x.cDelta) || Math.abs(y.rDelta) - Math.abs(x.rDelta))
    .slice(0, top);
  return {
    totalCapBefore_F: a.c,
    totalCapAfter_F: b.c,
    totalCapDelta_F: b.c - a.c,
    totalResBefore_ohm: a.r,
    totalResAfter_ohm: b.r,
    totalResDelta_ohm: b.r - a.r,
    couplingCapBefore_F: a.cc,
    couplingCapAfter_F: b.cc,
    couplingCapDelta_F: b.cc - a.cc,
    nets,
  };
}

export function geometryDelta(before: LayoutCell, after: LayoutCell): GeometryDelta {
  const fa = flattenLayout(before), fb = flattenLayout(after);
  const w0 = umOf(fa.bbox.x2 - fa.bbox.x1), h0 = umOf(fa.bbox.y2 - fa.bbox.y1);
  const w1 = umOf(fb.bbox.x2 - fb.bbox.x1), h1 = umOf(fb.bbox.y2 - fb.bbox.y1);
  const a0 = w0 * h0, a1 = w1 * h1;
  return {
    widthBeforeUm: r3(w0),
    widthAfterUm: r3(w1),
    widthUm: r3(w1 - w0),
    heightBeforeUm: r3(h0),
    heightAfterUm: r3(h1),
    heightUm: r3(h1 - h0),
    areaBeforeUm2: r3(a0),
    areaAfterUm2: r3(a1),
    areaUm2: r3(a1 - a0),
    areaPct: a0 > 0 ? Math.round(((a1 - a0) / a0) * 1000) / 10 : 0,
    shapesBefore: fa.shapes.length,
    shapesAfter: fb.shapes.length,
    shapeDelta: fb.shapes.length - fa.shapes.length,
  };
}

function scorecard(before: LayoutCell, after: LayoutCell, opts: LayoutDiffOptions): LayoutDiffScorecard {
  const notes: string[] = [];
  const attempt = <T>(what: string, fn: () => T): T | null => {
    try {
      return fn();
    } catch (e) {
      notes.push(`${what} could not run: ${(e as Error).message}`);
      return null;
    }
  };
  const drc = opts.drc === false ? null : attempt("The built-in DRC", () => drcDelta(runDrc(before), runDrc(after)));
  const env = opts.env, circuit = opts.circuit, circuit0 = opts.beforeCircuit ?? opts.circuit;
  let lvs: LvsDelta | null = null;
  if (circuit && circuit0 && env) {
    lvs = attempt("The built-in LVS", () => {
      const a = runLvs(circuit0, before, env), b = runLvs(circuit, after, env);
      return { beforeClean: a.clean, afterClean: b.clean, verdictBefore: a.verdict, verdictAfter: b.verdict, summaryBefore: a.summary, summaryAfter: b.summary, regression: VERDICT_RANK[b.verdict] > VERDICT_RANK[a.verdict] };
    });
  } else notes.push("LVS, parasitics and IR drop need the schematic and the PDK.");
  const cBefore = opts.beforeConstraints ?? before.layoutConstraints;
  const cAfter = opts.afterConstraints ?? after.layoutConstraints;
  let constraints: ConstraintDelta | null = null;
  if (cBefore?.length || cAfter?.length) {
    constraints = attempt("The constraint check", () => {
      const a = constraintCounts(before, cBefore), b = constraintCounts(after, cAfter);
      return { totalBefore: a.total, totalAfter: b.total, passingBefore: a.passing, passingAfter: b.passing, failingBefore: a.failing, failingAfter: b.failing, regression: b.failing > a.failing };
    });
  }
  let pex: PexDelta | null = null;
  if (circuit && circuit0 && env && opts.pex !== false) pex = attempt("The parasitic extraction", () => pexDelta(extractParasiticSubckt(circuit0, before, env), extractParasiticSubckt(circuit, after, env), opts.topNets ?? 12));
  let irEm: IrEmDelta | null = null;
  if (circuit && circuit0 && env && opts.deviceCurrents) {
    irEm = attempt("The IR-drop check", () => {
      const side = (c: Circuit, l: LayoutCell) => {
        const ir = irDrop(c, l, env, { deviceCurrents: opts.deviceCurrents!, branches: true });
        const em = emFromIrDrop(ir, env.pdk);
        return { drop: Math.max(0, ...ir.nets.map((n) => n.worstDrop)) * 1e3, em: (em.worst?.utilization ?? 0) * 100 };
      };
      const a = side(circuit0, before), b = side(circuit, after);
      return { worstDropBefore_mV: r3(a.drop), worstDropAfter_mV: r3(b.drop), worstDropDelta_mV: r3(b.drop - a.drop), worstEmBeforePct: r3(a.em), worstEmAfterPct: r3(b.em), worstEmDeltaPct: r3(b.em - a.em) };
    });
  }
  return { geometry: geometryDelta(before, after), drc, lvs, constraints, pex, irEm, notes };
}

// ---------- the diff ----------

/** Formats farads for a delta ("−4.2 fF"), with the sign. */
export function formatCapDelta(f: number): string {
  const a = Math.abs(f);
  const [k, u] = a >= 1e-12 ? [1e12, "pF"] : a >= 1e-15 ? [1e15, "fF"] : [1e18, "aF"];
  const v = Number((a * k).toPrecision(2));
  return `${f < 0 ? "−" : f > 0 ? "+" : "±"}${v} ${u}`;
}

export function formatResDelta(ohm: number): string {
  const a = Math.abs(ohm);
  const v = a >= 1e3 ? `${Number((a / 1e3).toPrecision(2))} kΩ` : `${Number(a.toPrecision(2))} Ω`;
  return `${ohm < 0 ? "−" : ohm > 0 ? "+" : "±"}${v}`;
}

/** One line for a badge: "3 hunks · DRC 2→0 · LVS clean · ΔC −4.2 fF". */
export function layoutDiffSummary(d: Pick<LayoutDiff, "identical" | "hunks" | "scorecard" | "devices">): string {
  if (d.identical) return "Layouts identical";
  const s = d.scorecard;
  const parts = [`${d.hunks.length} hunk${d.hunks.length === 1 ? "" : "s"}`];
  if (d.devices.length) parts.push(`${d.devices.length} device${d.devices.length === 1 ? "" : "s"} changed`);
  if (s.drc) parts.push(`DRC ${s.drc.beforeCount}→${s.drc.afterCount}`);
  if (s.lvs) parts.push(s.lvs.verdictBefore === s.lvs.verdictAfter ? `LVS ${s.lvs.verdictAfter}` : `LVS ${s.lvs.verdictBefore}→${s.lvs.verdictAfter}`);
  if (s.constraints) parts.push(`constraints ${s.constraints.passingAfter}/${s.constraints.totalAfter}`);
  if (s.pex && Math.abs(s.pex.totalCapDelta_F) > 1e-19) parts.push(`ΔC ${formatCapDelta(s.pex.totalCapDelta_F)}`);
  if (s.geometry.areaUm2) parts.push(`area ${s.geometry.areaPct > 0 ? "+" : ""}${s.geometry.areaPct}%`);
  return parts.join(" · ");
}

/**
 * Compares two layouts of a cell: the semantic changes, the exact per-layer XOR clustered into
 * hunks, and the scorecard of what the change did to DRC, LVS, constraints, parasitics and size.
 */
export function diffLayouts(before: LayoutCell, after: LayoutCell, opts: LayoutDiffOptions = {}): LayoutDiff {
  const ignoreFill = opts.ignoreFill !== false;
  const hunkGapNm = opts.hunkGapNm ?? Math.max(2000, 20 * (after.lambda || before.lambda || 50));
  const fa = flattenLayout(before), fb = flattenLayout(after);
  const devices = diffDevices(fa, fb);
  const refs = diffRefs(before, after);
  const pins = diffPins(before, after);
  const labels = diffLabels(before, after);
  const constraints = diffConstraints(opts.beforeConstraints ?? before.layoutConstraints, opts.afterConstraints ?? after.layoutConstraints);
  const only = opts.layers ? new Set(opts.layers) : null;
  const { netLayers, nets } = diffNetRouting(fa, fb, (s) => !(ignoreFill && s.role === "fill") && (!only || only.has(s.layer)));
  const layers = layoutXor(before, after, { ignoreFill, ...(opts.layers ? { layers: opts.layers } : {}) });
  const xorBoxes: HunkItem[] = layers.flatMap((l) => [...l.added, ...l.removed]);
  const pinItems: HunkItem[] = [
    ...pins.flatMap((p) => [p.after, p.before].filter((x): x is LayoutPin => !!x).map((x) => ({ x1: x.x1, y1: x.y1, x2: x.x2, y2: x.y2, layer: x.layer, kind: "changed" as const, net: x.net }))),
    ...labels.flatMap((l) => [l.after, l.before].filter((x): x is LayoutLabel => !!x).map((x) => ({ x1: x.x, y1: x.y, x2: x.x, y2: x.y, layer: x.layer, kind: "changed" as const, net: x.text }))),
  ];
  const hunks = clusterDiffHunks([...xorBoxes, ...pinItems], hunkGapNm);
  const addedAreaUm2 = r3(layers.reduce((t, l) => t + l.addedAreaUm2, 0));
  const removedAreaUm2 = r3(layers.reduce((t, l) => t + l.removedAreaUm2, 0));
  const identical = !devices.length && !refs.length && !pins.length && !labels.length && !constraints.length && !netLayers.length && !xorBoxes.length;
  const card = scorecard(before, after, opts);
  const diff: LayoutDiff = {
    identical,
    devices,
    refs,
    pins,
    labels,
    constraints,
    netLayers,
    nets,
    layers: layers.filter((l) => l.added.length || l.removed.length || l.unchangedShapes),
    addedAreaUm2,
    removedAreaUm2,
    xorAreaUm2: r3(addedAreaUm2 + removedAreaUm2),
    hunks,
    scorecard: card,
    summary: "",
    options: { ignoreFill, ...(opts.layers ? { layers: opts.layers } : {}), hunkGapNm },
  };
  diff.summary = layoutDiffSummary(diff);
  return diff;
}

/** A diff without the heavy objects (devices' before/after copies, the DRC lists): for JSON output. */
export function layoutDiffJson(d: LayoutDiff, opts: { maxBoxes?: number } = {}) {
  const max = opts.maxBoxes ?? 200;
  const strip = <T extends { before?: unknown; after?: unknown }>(x: T) => {
    const { before: _b, after: _a, ...rest } = x;
    return rest;
  };
  const s = d.scorecard;
  return {
    identical: d.identical,
    summary: d.summary,
    options: d.options,
    devices: d.devices.map(strip),
    refs: d.refs.map(strip),
    pins: d.pins.map(strip),
    labels: d.labels.map(strip),
    constraints: d.constraints.map(strip),
    nets: d.nets,
    netLayers: d.netLayers,
    addedAreaUm2: d.addedAreaUm2,
    removedAreaUm2: d.removedAreaUm2,
    xorAreaUm2: d.xorAreaUm2,
    layers: d.layers.map((l) => ({ layer: l.layer, addedAreaUm2: l.addedAreaUm2, removedAreaUm2: l.removedAreaUm2, unchangedShapes: l.unchangedShapes, added: l.added.slice(0, max), removed: l.removed.slice(0, max) })),
    hunks: d.hunks,
    scorecard: {
      ...s,
      drc: s.drc ? { beforeCount: s.drc.beforeCount, afterCount: s.drc.afterCount, unchanged: s.drc.unchanged, fixed: s.drc.fixed.map((v) => ({ rule: v.rule, layer: v.layer, bbox: v.bbox, message: v.message })), introduced: s.drc.introduced.map((v) => ({ rule: v.rule, layer: v.layer, bbox: v.bbox, message: v.message, fix: v.fix })) } : null,
    },
  };
}

// ---------- SVG ----------

export interface LayoutDiffSvgOptions {
  width?: number;
  height?: number;
  theme?: "dark" | "light";
  /** Draw hunk boxes with their ids (default true). */
  hunks?: boolean;
  /** Write the scorecard line at the top (default true). */
  scorecard?: boolean;
  /** Crop to one hunk ("H2"), grown by 2 µm. */
  focusHunk?: string;
  title?: string;
}

const SVG_THEME = {
  dark: { bg: "#14161a", ink: "#d6dae1", dim: "#8b93a1", added: "#10b981", removed: "#dc2626", moved: "#f59e0b", hunk: "#60a5fa" },
  light: { bg: "#ffffff", ink: "#1f2328", dim: "#6b7280", added: "#059669", removed: "#dc2626", moved: "#d97706", hunk: "#2563eb" },
};

const esc = (s: string) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const r1 = (n: number) => Math.round(n * 10) / 10;

/**
 * A standalone SVG of a layout diff: the unchanged geometry dimmed, added geometry in emerald,
 * removed geometry in crimson, dashed arrows for moved devices, hunk boxes and a scorecard line.
 */
export function renderLayoutDiffSvg(before: LayoutCell, after: LayoutCell, diff: LayoutDiff, opts: LayoutDiffSvgOptions = {}): string {
  const T = SVG_THEME[opts.theme ?? "dark"];
  const fa = flattenLayout(before), fb = flattenLayout(after);
  const focus = opts.focusHunk ? diff.hunks.find((h) => h.id === opts.focusHunk) : undefined;
  const whole = bboxOf([fa.bbox, fb.bbox].filter((b) => b.x2 > b.x1 || b.y2 > b.y1));
  const bb = focus ? grow(focus.bbox, 2000) : whole.x2 > whole.x1 ? whole : { x1: 0, y1: 0, x2: 1000, y2: 1000 };
  const spanX = Math.max(1, bb.x2 - bb.x1), spanY = Math.max(1, bb.y2 - bb.y1);
  const pad = Math.max(spanX, spanY) * 0.05;
  const width = opts.width ?? 900;
  const headPx = opts.scorecard === false ? 0 : 34;
  const vx = bb.x1 - pad, vw = spanX + 2 * pad;
  const u = vw / width;
  const head = headPx * u;
  const vy = bb.y1 - pad, vh = spanY + 2 * pad + head;
  const height = opts.height ?? Math.max(200, Math.min(1600, Math.round((width * vh) / vw)));
  // Layout y grows upwards: the top of the window sits just under the header band.
  const Y = (y: number) => vy + head + (bb.y2 + pad - y);
  const seen = (b: Box) => b.x1 < bb.x2 + pad && bb.x1 - pad < b.x2 && b.y1 < bb.y2 + pad && bb.y1 - pad < b.y2;
  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${r1(vx)} ${r1(vy)} ${r1(vw)} ${r1(vh)}" width="${width}" height="${height}" font-family="Inter, ui-sans-serif, system-ui, sans-serif" data-layout-diff="1">`);
  out.push(`<title>${esc(opts.title ?? `${after.name} layout diff`)}</title>`);
  out.push(`<defs><marker id="lwd-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${T.moved}"/></marker></defs>`);
  out.push(`<rect x="${r1(vx)}" y="${r1(vy)}" width="${r1(vw)}" height="${r1(vh)}" fill="${T.bg}"/>`);
  const order = new Map(LAYERS.map((l, i) => [l.name, i]));
  const shown = fb.shapes.filter((s) => s.layer !== "BOUNDARY" && s.x2 > s.x1 && s.y2 > s.y1 && seen(s)).sort((a, b) => (order.get(a.layer) ?? 99) - (order.get(b.layer) ?? 99));
  const color = new Map(LAYERS.map((l) => [l.name, l.color]));
  out.push(`<g data-diff="unchanged" fill-opacity="0.18" stroke-opacity="0.25" stroke-width="${r1(u * 0.6)}">`);
  for (const s of shown) out.push(`<rect x="${s.x1}" y="${r1(Y(s.y2))}" width="${s.x2 - s.x1}" height="${s.y2 - s.y1}" fill="${color.get(s.layer) ?? "#888"}" stroke="${color.get(s.layer) ?? "#888"}"/>`);
  out.push(`</g>`);
  const boxes = (kind: "added" | "removed", fill: string) => {
    out.push(`<g data-diff="${kind}" fill="${fill}" fill-opacity="0.6" stroke="${fill}" stroke-width="${r1(u * 1.2)}">`);
    for (const l of diff.layers) for (const b of l[kind]) if (seen(b)) out.push(`<rect x="${b.x1}" y="${r1(Y(b.y2))}" width="${b.x2 - b.x1}" height="${b.y2 - b.y1}" data-layer="${b.layer}"${b.net ? ` data-net="${esc(b.net)}"` : ""}/>`);
    out.push(`</g>`);
  };
  boxes("removed", T.removed);
  boxes("added", T.added);
  out.push(`<g data-diff="moves" stroke="${T.moved}" stroke-width="${r1(u * 1.6)}" stroke-dasharray="${r1(u * 6)} ${r1(u * 4)}" fill="none">`);
  for (const d of diff.devices) {
    if (!d.tags.includes("moved") || !d.before || !d.after) continue;
    const a = center(d.before.bbox), b = center(d.after.bbox);
    out.push(`<line x1="${r1(a.x)}" y1="${r1(Y(a.y))}" x2="${r1(b.x)}" y2="${r1(Y(b.y))}" marker-end="url(#lwd-arrow)" data-move="${esc(d.id)}"/>`);
  }
  out.push(`</g>`);
  const fs = r1(u * 11);
  if (opts.hunks !== false && diff.hunks.length) {
    out.push(`<g data-diff="hunks" fill="none" stroke="${T.hunk}" stroke-width="${r1(u * 1.4)}" stroke-dasharray="${r1(u * 3)} ${r1(u * 3)}">`);
    for (const h of diff.hunks) {
      if (!seen(h.bbox)) continue;
      const m = u * 6, b = h.bbox;
      out.push(`<rect x="${r1(b.x1 - m)}" y="${r1(Y(b.y2) - m)}" width="${r1(b.x2 - b.x1 + 2 * m)}" height="${r1(b.y2 - b.y1 + 2 * m)}" rx="${r1(u * 3)}" data-hunk="${h.id}"/>`);
      out.push(`<text x="${r1(b.x1 - m)}" y="${r1(Y(b.y2) - m - u * 3)}" font-size="${fs}" fill="${T.hunk}" stroke="none" font-weight="700">${h.id}</text>`);
    }
    out.push(`</g>`);
  }
  if (opts.scorecard !== false) {
    const g = diff.scorecard.geometry;
    const line = `${esc(after.name)} · ${esc(diff.summary)} · +${diff.addedAreaUm2} / −${diff.removedAreaUm2} µm² · ${g.widthAfterUm} × ${g.heightAfterUm} µm`;
    out.push(`<g data-diff="scorecard"><rect x="${r1(vx)}" y="${r1(vy)}" width="${r1(vw)}" height="${r1(head)}" fill="${T.bg}" fill-opacity="0.92"/>`);
    out.push(`<text x="${r1(vx + u * 10)}" y="${r1(vy + u * 21)}" font-size="${r1(u * 13)}" fill="${T.ink}" font-weight="600">${line}</text>`);
    out.push(`<g transform="translate(${r1(vx + vw - u * 210)},${r1(vy + u * 11)})" font-size="${fs}"><rect width="${r1(u * 10)}" height="${r1(u * 10)}" fill="${T.added}"/><text x="${r1(u * 14)}" y="${r1(u * 9)}" fill="${T.dim}">added</text><rect x="${r1(u * 64)}" width="${r1(u * 10)}" height="${r1(u * 10)}" fill="${T.removed}"/><text x="${r1(u * 78)}" y="${r1(u * 9)}" fill="${T.dim}">removed</text><rect x="${r1(u * 138)}" width="${r1(u * 10)}" height="${r1(u * 10)}" fill="${T.moved}"/><text x="${r1(u * 152)}" y="${r1(u * 9)}" fill="${T.dim}">moved</text></g></g>`);
  }
  out.push(`</svg>`);
  return out.join("\n");
}

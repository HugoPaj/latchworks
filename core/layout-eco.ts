// Incremental schematic-to-layout sync (ECO, "Update components and nets"): what differs
// between a schematic and its layout, and the layout updated in place. Devices and blocks the
// schematic no longer has go (or stay, when asked); devices whose size or nets changed are
// redrawn where they were; new ones are placed beside the layout; their risers are joined to
// their nets' routing channel tracks. Everything else (placement, turned and mirrored devices,
// hand-drawn shapes, routing, pins) stays as it is. Also abutment of two transistors.
// Pure; nothing here names a specific PDK.

import { joinProbeNets } from "./chip-parts.ts";
import type { Circuit } from "./netlist.ts";
import {
  CUT_LINKS,
  LAYER,
  cutBox,
  newShapeId,
  type Box,
  type LayoutCell,
  type LayoutConstraint,
  type LayoutDevice,
  type LayoutLabel,
  type LayoutPin,
  type LayoutRect,
  type LayoutRef,
  type LayoutTerminal,
  type MatchedGroupConstraint,
} from "./layout-types.ts";
import { bboxOf, ceil5, contains, flattenLayout, grow, overlaps, refBounds, SpatialIndex, touches } from "./layout-spatial.ts";
import {
  blockNets,
  blockUnit,
  buildUnits,
  wiringOf,
  downColumnShapes,
  landingHeight,
  putUnit,
  trackOverhang,
  type GenerateOptions,
  type Placement,
  type PlacedColumn,
} from "./layout-generate.ts";
import type { Unit } from "./layout-pcell.ts";
import { instanceGroup, moveLayoutInstance, withUpdatedBounds } from "./layout-instance.ts";
import { runDrc } from "./layout-drc.ts";
import type { LayoutEnv } from "./layout-types.ts";

// ---------- diff ----------

export interface EcoParamChange {
  param: "device" | "w" | "l" | "fingers" | "m";
  layout: string | number;
  schematic: string | number;
}

export interface EcoNetChange {
  pin: string;
  layout: string;
  schematic: string;
}

export interface EcoDiff {
  /** In the schematic, not in the layout. */
  added: { id: string; kind: "device" | "block"; device?: string }[];
  /** In the layout, not in the schematic. */
  removed: { id: string; kind: "device" | "block" }[];
  /** Same instance, other size or device type. */
  changed: { id: string; params: EcoParamChange[] }[];
  /** Same instance, a terminal on another net. */
  rewired: { id: string; kind: "device" | "block"; pins: EcoNetChange[] }[];
  inSync: boolean;
  /** One line for the status bar ("2 added, 1 changed"), or "In sync with the schematic". */
  summary: string;
}

const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
/** Sizes as LVS compares them: a folded body's length rounds to the grid. */
const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.006, 0.02 * Math.max(Math.abs(a), Math.abs(b)));

/** What each schematic device would be drawn as (its record from its own PCell). */
function expectedDevices(circuit: Circuit, env: LayoutEnv, ids: Set<string>): Map<string, LayoutDevice> {
  const out = new Map<string, LayoutDevice>();
  if (!ids.size) return out;
  const built = buildUnits({ ...circuit, subcircuits: [] }, env, {}, [], ids);
  for (const u of built.units) for (const d of u.devices) if (!out.has(d.id)) out.set(d.id, d);
  return out;
}

/** Device and block instances at the top of a circuit (ideal sources and the like have no layout). */
function sourceInstances(circuit: Circuit, env: LayoutEnv) {
  const devices = new Set<string>();
  const blocks = new Map<string, Record<string, string>>();
  const subs = new Map((circuit.subcircuits ?? []).map((s) => [s.name, s]));
  for (const i of circuit.instances) {
    if ("device" in i) {
      if (env.pdk.devices.some((d) => d.id === i.device) || i.device === "nmos" || i.device === "pmos") devices.add(i.id);
    } else if ("block" in i) {
      const sub = subs.get(i.block);
      if (sub) blocks.set(i.id, blockNets(circuit, sub, i));
    }
  }
  return { devices, blocks };
}

/** Placed blocks of a layout (foundry-cell placements of devices are not blocks). */
const blockRefs = (layout: LayoutCell) => (layout.refs ?? []).filter((r) => !r.device);

/**
 * What differs between a schematic (its circuit) and a layout: devices and blocks added and
 * removed, devices resized or of another type, and terminals on other nets. Hand-made changes
 * to the layout's geometry are not differences.
 */
export function diffLayoutAgainstSource(circuit: Circuit, layout: LayoutCell, env: LayoutEnv): EcoDiff {
  // A loop probe is a wire on the chip: the generator and LVS draw its two nets as one, and so does this.
  circuit = joinProbeNets(circuit);
  const src = sourceInstances(circuit, env);
  const expected = expectedDevices(circuit, env, src.devices);
  const laid = new Map(layout.devices.map((d) => [d.id, d]));
  const refs = new Map(blockRefs(layout).map((r) => [r.id, r]));
  const foundryOwners = new Set((layout.refs ?? []).filter((r) => r.device).map((r) => r.device!));
  const diff: EcoDiff = { added: [], removed: [], changed: [], rewired: [], inSync: true, summary: "" };
  for (const id of src.devices) {
    const want = expected.get(id);
    const have = laid.get(id);
    if (!want) continue;
    if (!have) {
      if (!foundryOwners.has(id)) diff.added.push({ id, kind: "device", device: want.device });
      continue;
    }
    const params: EcoParamChange[] = [];
    if (have.device !== want.device) params.push({ param: "device", layout: have.device, schematic: want.device });
    // A modgen draws a device as more fingers of a narrower width (halved, or a whole ratio to its
    // group's narrowest), as the built-in LVS accepts: the same total W is not a change.
    const splitModgen = !!have.modgen && near(have.w, want.w) && have.fingers > want.fingers && have.fingers % want.fingers === 0;
    for (const k of ["w", "l", "fingers", "m"] as const) if (k === "fingers" && splitModgen) continue;
    else if (k === "w" || k === "l" ? !near(have[k], want[k]) : !close(have[k], want[k])) params.push({ param: k, layout: have[k], schematic: want[k] });
    if (params.length) diff.changed.push({ id, params });
    const pins: EcoNetChange[] = [];
    for (const [pin, net] of Object.entries(want.nets)) if ((have.nets[pin] ?? "") !== net) pins.push({ pin, layout: have.nets[pin] ?? "", schematic: net });
    if (pins.length) diff.rewired.push({ id, kind: "device", pins });
  }
  for (const [id, nets] of src.blocks) {
    const r = refs.get(id);
    if (!r) {
      diff.added.push({ id, kind: "block" });
      continue;
    }
    const pins: EcoNetChange[] = [];
    for (const [pin, net] of Object.entries(nets)) if ((r.nets?.[pin] ?? pin) !== net) pins.push({ pin, layout: r.nets?.[pin] ?? pin, schematic: net });
    if (pins.length) diff.rewired.push({ id, kind: "block", pins });
  }
  const copyOf = (id: string) => (layout.refs ?? []).some((r) => r.device && id.startsWith(`${r.device}_`) && src.devices.has(r.device));
  for (const d of layout.devices) if (!src.devices.has(d.id) && !copyOf(d.id)) diff.removed.push({ id: d.id, kind: "device" });
  for (const id of refs.keys()) if (!src.blocks.has(id)) diff.removed.push({ id, kind: "block" });
  const parts: string[] = [];
  if (diff.added.length) parts.push(`${diff.added.length} added`);
  if (diff.removed.length) parts.push(`${diff.removed.length} removed`);
  if (diff.changed.length) parts.push(`${diff.changed.length} resized`);
  if (diff.rewired.length) parts.push(`${diff.rewired.length} rewired`);
  diff.inSync = !parts.length;
  diff.summary = diff.inSync ? "In sync with the schematic" : `Schematic changed: ${parts.join(", ")}`;
  return diff;
}

// ---------- columns: where a device's riser meets the channel ----------

/** A device terminal's riser top, where the channel's drop starts. */
export interface Access {
  net: string;
  x1: number;
  x2: number;
  /** The access edge (top of an upward riser, bottom of one hanging from the row above). */
  ay: number;
  down?: boolean;
  pins: { device: string; pin: string }[];
}

const isWire = (s: LayoutRect) => !s.device && (s.role === "route" || s.role === "via");

/** The columns of a device (its terminals, grouped by riser), with the riser's own width. */
export function deviceAccesses(layout: LayoutCell, ids: Set<string>): Access[] {
  const lam = layout.lambda;
  const out: Access[] = [];
  for (const t of layout.terminals) {
    if (!ids.has(t.device)) continue;
    const same = out.find((a) => a.ay === t.y && t.x >= a.x1 && t.x <= a.x2 && a.net === t.net);
    if (same) {
      same.pins.push({ device: t.device, pin: t.pin });
      continue;
    }
    const riser = layout.shapes.find((s) => s.layer === "MET2" && s.role === "riser" && t.x > s.x1 && t.x < s.x2 && (s.y2 === t.y || s.y1 === t.y));
    out.push({ net: t.net, x1: riser?.x1 ?? t.x - 2 * lam, x2: riser?.x2 ?? t.x + 2 * lam, ay: t.y, ...(riser && riser.y1 === t.y && riser.y2 > t.y ? { down: true } : {}), pins: [{ device: t.device, pin: t.pin }] });
  }
  return out;
}

/** The pins of a placed block as accesses (its pins stand in for risers). */
function refAccesses(layout: LayoutCell, r: LayoutRef): Access[] {
  const child = layout.library?.[r.cell];
  if (!child) return [];
  return child.pins.map((p) => {
    const b = placeBox(r, p);
    return { net: r.nets?.[p.net] ?? p.net, x1: b.x1, x2: b.x2, ay: b.y2, pins: [] };
  });
}

function placeBox(r: Pick<LayoutRef, "x" | "y" | "rot" | "mirror">, b: Box): Box {
  const pts = [[b.x1, b.y1], [b.x2, b.y2]].map(([x, y]) => {
    let px = x, py = r.mirror ? -y : y;
    for (let k = 0; k < r.rot / 90; k++) [px, py] = [-py, px];
    return { x: px + r.x, y: py + r.y };
  });
  return { x1: Math.min(pts[0].x, pts[1].x), y1: Math.min(pts[0].y, pts[1].y), x2: Math.max(pts[0].x, pts[1].x), y2: Math.max(pts[0].y, pts[1].y) };
}

/**
 * The channel wiring that drops onto one access: the drop and its vias (and, for a column hanging
 * from the row above, its landing and metal-4 drop) within the column's footprint, never the
 * tracks they land on.
 */
function dropAt(layout: LayoutCell, a: Access): Set<string> {
  const lam = layout.lambda;
  const foot = { x1: a.x1 - 3 * lam, x2: a.x2 + 3 * lam };
  const within = (s: LayoutRect) => s.x1 >= foot.x1 && s.x2 <= foot.x2;
  const cand = layout.shapes.filter((s) => isWire(s) && within(s) && (s.x2 - s.x1) <= (a.x2 - a.x1) + 6 * lam);
  const seed = { x1: a.x1, y1: a.ay - 1, x2: a.x2, y2: a.ay + 1 };
  const out = new Set<string>();
  const frontier = cand.filter((s) => s.layer === "MET2" && overlaps(s, seed) && (a.down ? s.y1 < a.ay : s.y1 >= a.ay - 1));
  for (const s of frontier) out.add(s.id);
  while (frontier.length) {
    const s = frontier.pop()!;
    for (const q of cand) {
      if (out.has(q.id)) continue;
      const links = (c: LayoutRect, m: LayoutRect) => LAYER[c.layer].kind === "cut" && !!CUT_LINKS.find(([k]) => k === c.layer)?.[1].includes(m.layer);
      const joined = links(q, s) || links(s, q) ? overlaps(q, s) : q.layer === s.layer && touches(q, s);
      if (!joined) continue;
      // Stop at the drop's own track (metal 3 running sideways); keep the cuts on it. Only a
      // column hanging from the row above has metal 3 of its own: its landing, standing upright.
      if (q.layer === "MET3" && (!a.down || q.y2 - q.y1 <= q.x2 - q.x1)) continue;
      out.add(q.id);
      frontier.push(q);
    }
  }
  return out;
}

/** Removes the channel drops onto these accesses. */
function detach(layout: LayoutCell, accesses: Access[]): LayoutCell {
  const gone = new Set<string>();
  for (const a of accesses) for (const id of dropAt(layout, a)) gone.add(id);
  return gone.size ? { ...layout, shapes: layout.shapes.filter((s) => !gone.has(s.id)) } : layout;
}

/** Whether a new wire would come too close to another net's shape on its layer. */
function blocked(layout: LayoutCell, w: Box & { layer: LayoutRect["layer"]; net: string }, idx?: SpatialIndex<LayoutRect>): boolean {
  const sp = Math.max(layout.rules.minSpacing[w.layer] ?? 0, 3 * layout.lambda);
  const area = grow(w, sp - 1);
  const list = idx ? idx.query(area) : layout.shapes;
  return list.some((s) => s.layer === w.layer && s.role !== "cell" && s.net !== w.net && overlaps(s, area));
}

/**
 * Joins an access to its net's routing: to the nearest metal-3 track of the net (lengthened when
 * the way is clear), else to a new track above everything that also picks up the net's other
 * risers that have no drop yet. Returns false when there was nothing to join or no clear way.
 */
function attach(layout: LayoutCell, a: Access): { layout: LayoutCell; ok: boolean; alone: boolean } {
  const lam = layout.lambda;
  const rules = layout.rules;
  const mid = (a.x1 + a.x2) / 2;
  const add: LayoutRect[] = [];
  const tracks = layout.shapes.filter((s) => s.layer === "MET3" && isWire(s) && s.net === a.net && s.x2 - s.x1 > s.y2 - s.y1 && (a.down ? s.y2 < a.ay : s.y1 > a.ay));
  const tryTrack = (t: LayoutRect): LayoutRect[] | null => {
    const out: LayoutRect[] = [];
    const over = a.down ? trackOverhang(rules) : 0;
    if (t.x1 > a.x1 - over || t.x2 < a.x2 + over) {
      const ext = { layer: "MET3" as const, net: a.net, x1: Math.min(t.x1, a.x1 - over), x2: Math.max(t.x2, a.x2 + over), y1: t.y1, y2: t.y2 };
      const part = t.x1 > a.x1 - over ? { ...ext, x2: t.x1 } : { ...ext, x1: t.x2 };
      if (blocked(layout, part)) return null;
      out.push({ id: newShapeId("e"), ...part, role: "route" });
    }
    const tc = (t.y1 + t.y2) / 2;
    if (!a.down) {
      const drop = { layer: "MET2" as const, net: a.net, x1: a.x1, x2: a.x2, y1: a.ay, y2: t.y2 };
      if (blocked(layout, drop)) return null;
      out.push({ id: newShapeId("e"), ...drop, role: "route" });
      out.push({ id: newShapeId("e"), layer: "VIA2", ...cutBox(rules, "VIA2", { x1: mid - lam, y1: tc - lam, x2: mid + lam, y2: tc + lam }), net: a.net, role: "via" });
      return out;
    }
    // Hanging from the row above: metal 2 to a via 2, a metal-3 landing, a via 3, metal 4 down to the track.
    const y3lo = a.ay - landingHeight(rules);
    if (y3lo - ceil5(Math.max(3 * lam, rules.minSpacing.MET3 ?? 0)) < t.y2) return null;
    const pieces = downColumnShapes(rules, a, a.ay, t.y1, t.y2 - t.y1);
    if (pieces.some((p) => LAYER[p.layer].kind === "metal" && p.layer !== "MET3" && blocked(layout, { ...p, net: a.net })) || blocked(layout, { ...pieces.find((p) => p.layer === "MET3")!, net: a.net })) return null;
    out.push(...pieces);
    return out;
  };
  const byDistance = [...tracks].sort((p, q) => Math.max(0, p.x1 - a.x2, a.x1 - p.x2) - Math.max(0, q.x1 - a.x2, a.x1 - q.x2) || p.y1 - q.y1);
  for (const t of byDistance) {
    const got = tryTrack(t);
    if (got) return { layout: { ...layout, shapes: [...layout.shapes, ...got] }, ok: true, alone: false };
  }
  const company = layout.terminals.some((t) => t.net === a.net && !(t.x >= a.x1 && t.x <= a.x2 && t.y === a.ay)) || blockRefs(layout).some((r) => refAccesses(layout, r).some((x) => x.net === a.net));
  if (a.down) return { layout, ok: false, alone: !company };
  // A new track above everything: this access, the net's risers without a drop, and one drop already on the net.
  const others: Access[] = [];
  const free = (x: Access) => !layout.shapes.some((s) => s.layer === "MET2" && isWire(s) && overlaps(s, { x1: x.x1, y1: x.ay - 1, x2: x.x2, y2: x.ay + 1 }) && s.y1 >= x.ay - 1);
  const seen = new Set<string>();
  for (const t of layout.terminals) {
    if (t.net !== a.net || (t.x >= a.x1 && t.x <= a.x2 && t.y === a.ay)) continue;
    const key = `${t.x},${t.y}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const acc = deviceAccesses(layout, new Set([t.device])).find((x) => x.net === a.net && t.x >= x.x1 && t.x <= x.x2 && x.ay === t.y);
    if (acc && !acc.down && free(acc)) others.push(acc);
  }
  for (const r of blockRefs(layout)) for (const acc of refAccesses(layout, r)) if (acc.net === a.net && free(acc)) others.push(acc);
  const netDrops = layout.shapes.filter((s) => s.layer === "MET2" && isWire(s) && s.net === a.net && s.y2 - s.y1 > s.x2 - s.x1);
  if (!others.length && !netDrops.length && !tracks.length) return { layout, ok: false, alone: true };
  const content = layout.shapes.filter((s) => s.layer !== "BOUNDARY");
  const top = Math.max(bboxOf(content).y2, ...blockRefs(layout).map((r) => refBounds(layout, r)?.y2 ?? -Infinity));
  const ty = ceil5(top + Math.max(3 * lam, rules.minSpacing.MET3 ?? 0, rules.minSpacing.MET2 ?? 0));
  const joins: { x1: number; x2: number; y1: number }[] = [a, ...others].map((x) => ({ x1: x.x1, x2: x.x2, y1: x.ay }));
  // An existing drop of the net goes on up to the new track (the tallest, so it reaches the net's channel).
  const up = [...netDrops].sort((p, q) => q.y2 - p.y2)[0];
  if (up) joins.push({ x1: up.x1, x2: up.x2, y1: up.y2 });
  const x1 = Math.min(...joins.map((j) => j.x1)), x2 = Math.max(...joins.map((j) => j.x2));
  add.push({ id: newShapeId("e"), layer: "MET3", x1, y1: ty, x2, y2: ty + 4 * lam, net: a.net, role: "route" });
  for (const j of joins) {
    const m = (j.x1 + j.x2) / 2;
    const drop = { layer: "MET2" as const, net: a.net, x1: j.x1, x2: j.x2, y1: j.y1, y2: ty + 4 * lam };
    if (j !== joins[0] && blocked(layout, drop)) continue;
    add.push({ id: newShapeId("e"), ...drop, role: "route" });
    add.push({ id: newShapeId("e"), layer: "VIA2", ...cutBox(rules, "VIA2", { x1: m - lam, y1: ty + lam, x2: m + lam, y2: ty + 3 * lam }), net: a.net, role: "via" });
  }
  if (add.length <= 3) return { layout, ok: false, alone: false };
  return { layout: { ...layout, shapes: [...layout.shapes, ...add] }, ok: true, alone: false };
}

// ---------- removing and placing devices ----------

/** Removes devices (and their drops, terminals, foundry placements and the labels on their risers). */
function removeDevices(layout: LayoutCell, ids: Set<string>): LayoutCell {
  if (!ids.size) return layout;
  const lam = layout.lambda;
  const accesses = deviceAccesses(layout, ids);
  let L = detach(layout, accesses);
  // The labels on their risers go with them (a new riser in the same place gets its own).
  L = { ...L, labels: L.labels.filter((l) => !accesses.some((a) => l.x >= a.x1 && l.x <= a.x2 && l.y >= a.ay - 4 * lam && l.y <= a.ay + 4 * lam)) };
  const owned = new Set<string>();
  const boxes: Box[] = [];
  for (const id of ids) {
    const grp = instanceGroup(L, id);
    if (!grp) continue;
    boxes.push(grp.dev.bbox);
    for (const s of grp.owned) owned.add(s);
  }
  // Their wells' bridges to the neighbours' wells go too.
  const bridge = (s: LayoutRect) => s.layer === "NWELL" && !s.device && boxes.some((b) => s.y1 >= b.y1 - 1 && s.y2 <= b.y2 + 1 && (s.x2 === b.x1 || s.x1 === b.x2 || (s.x1 < b.x1 && s.x2 > b.x1) || (s.x1 < b.x2 && s.x2 > b.x2)) && !(s.x1 >= b.x1 && s.x2 <= b.x2));
  const shapes = L.shapes.filter((s) => !owned.has(s.id) && !bridge(s));
  L = {
    ...L,
    shapes,
    devices: L.devices.filter((d) => !ids.has(d.id)),
    terminals: L.terminals.filter((t) => !ids.has(t.device)),
    refs: L.refs?.filter((r) => !(r.device && ids.has(r.device))),
  };
  return L;
}

function removeBlock(layout: LayoutCell, id: string): LayoutCell {
  const r = layout.refs?.find((x) => x.id === id);
  if (!r) return layout;
  const L = detach(layout, refAccesses(layout, r));
  const refs = (L.refs ?? []).filter((x) => x.id !== id);
  const used = new Set(refs.map((x) => x.cell));
  const library = Object.fromEntries(Object.entries(L.library ?? {}).filter(([k]) => used.has(k)));
  return { ...L, refs, library };
}

/**
 * The well bridges a unit placed by (dx, dy) needs to the wells beside it, or null when a well
 * nearby is on another net, cannot be bridged (too little overlap) or must stay apart.
 */
function wellBridges(layout: LayoutCell, u: Unit, dx: number, dy: number, flipY: boolean, apart: boolean): LayoutRect[] | null {
  const fy = (y: number) => (flipY ? -y : y);
  const own = u.shapes.filter((s) => s.layer === "NWELL");
  if (!own.length) return [];
  const raw = bboxOf(own);
  const w = { x1: raw.x1 + dx, x2: raw.x2 + dx, y1: Math.min(fy(raw.y1), fy(raw.y2)) + dy, y2: Math.max(fy(raw.y1), fy(raw.y2)) + dy };
  const net = own[0].net;
  const sp = Math.max(ceil5(layout.rules.minSpacing.NWELL ?? 0), ...u.devices.map((d) => layout.rules.deviceWellSpacing?.[d.device] ?? 0));
  const out: LayoutRect[] = [];
  for (const s of layout.shapes) {
    if (s.layer !== "NWELL" || !overlaps(grow(w, sp - 1), s)) continue;
    if (overlaps(s, w)) return null;
    const y1 = Math.max(s.y1, w.y1), y2 = Math.min(s.y2, w.y2);
    const side = s.x2 <= w.x1 || s.x1 >= w.x2;
    if (apart || s.net !== net || !side || y2 - y1 < (layout.rules.minWidth.NWELL ?? 0) || layout.devices.some((d) => overlaps(d.bbox, s) && layout.rules.deviceWellSpacing?.[d.device])) return null;
    out.push({ id: newShapeId("w"), layer: "NWELL", x1: s.x2 <= w.x1 ? s.x2 : w.x2, x2: s.x2 <= w.x1 ? w.x1 : s.x1, y1, y2, net, role: "well" });
  }
  return out;
}

/** Whether a unit placed by (dx, dy) clears everything else by the generator's spacing (wells: see `wellBridges`). */
function fitsAt(layout: LayoutCell, u: Unit, dx: number, dy: number, flipY: boolean, apart = false): boolean {
  const lam = layout.lambda;
  const fy = (y: number) => (flipY ? -y : y);
  const at = (b: Box): Box => ({ x1: b.x1 + dx, x2: b.x2 + dx, y1: Math.min(fy(b.y1), fy(b.y2)) + dy, y2: Math.max(fy(b.y1), fy(b.y2)) + dy });
  const box = at(bboxOf(u.shapes));
  const solidShapes = u.shapes.filter((s) => LAYER[s.layer].kind !== "implant" && s.layer !== "NWELL");
  const solid = at(bboxOf(solidShapes));
  for (const d of layout.devices) if (overlaps(grow(box, 10 * lam - 1), d.bbox)) return false;
  for (const r of layout.refs ?? []) {
    const b = refBounds(layout, r);
    if (b && overlaps(grow(box, 10 * lam - 1), b)) return false;
  }
  if (!wellBridges(layout, u, dx, dy, flipY, apart)) return false;
  // Anything else drawn there (a hand-drawn shape, another net's drop) on a layer the unit uses.
  const layers = new Set(solidShapes.map((s) => s.layer));
  return !layout.shapes.some((s) => layers.has(s.layer) && s.layer !== "BOUNDARY" && overlaps(grow(solid, Math.max(layout.rules.minSpacing[s.layer] ?? 0, 3 * lam) - 1), s));
}

/** Puts a unit into the layout at (dx, dy): its shapes, devices, terminals, labels and placements. */
function putInto(layout: LayoutCell, u: Unit, dx: number, dy: number, flipY: boolean): { layout: LayoutCell; columns: PlacedColumn[] } {
  const lam = layout.lambda;
  const out: Placement = { shapes: [], columns: [], devices: [], refs: [], library: {} };
  putUnit(out, u, dx, dy, flipY);
  out.shapes.push(...(wellBridges(layout, u, dx, dy, flipY, false) ?? []));
  const terminals: LayoutTerminal[] = [];
  for (const c of out.columns) for (const p of c.pins) terminals.push({ device: p.device, pin: p.pin, net: c.net, x: (c.x1 + c.x2) / 2, y: c.at ?? c.ay, layer: "MET2" });
  const labels: LayoutLabel[] = out.columns.map((c) => ({ text: c.net, layer: "MET2", x: (c.x1 + c.x2) / 2, y: c.at ?? (c.down ? c.ay + 2 * lam : c.ay - 2 * lam) }));
  const devices = [...layout.devices];
  for (const d of out.devices) {
    const i = devices.findIndex((e) => e.id === d.id);
    if (i >= 0) devices[i] = { ...d, bbox: bboxOf([devices[i].bbox, d.bbox]) };
    else devices.push(d);
  }
  const library = { ...(layout.library ?? {}), ...out.library };
  const refs = [...(layout.refs ?? []), ...out.refs];
  return {
    layout: {
      ...layout,
      shapes: [...layout.shapes, ...out.shapes],
      devices,
      terminals: [...layout.terminals, ...terminals],
      labels: [...layout.labels, ...labels],
      ...(refs.length ? { refs, library } : {}),
    },
    columns: out.columns,
  };
}

/** The x where something new goes: right of everything drawn, clear by the spacing it needs. */
function freeX(layout: LayoutCell, u: Unit): number {
  const content: Box[] = layout.shapes.filter((s) => s.layer !== "BOUNDARY");
  for (const r of layout.refs ?? []) {
    const b = refBounds(layout, r);
    if (b) content.push(b);
  }
  const right = content.length ? bboxOf(content).x2 : 0;
  const wells = u.shapes.some((s) => s.layer === "NWELL") && layout.shapes.some((s) => s.layer === "NWELL");
  return right + Math.max(10 * layout.lambda, wells ? ceil5(layout.rules.minSpacing.NWELL ?? 0) : 0);
}

/** The access edge most devices use (0 for a generated layout). */
function mainAccessY(layout: LayoutCell): number {
  const count = new Map<number, number>();
  for (const t of layout.terminals) count.set(t.y, (count.get(t.y) ?? 0) + 1);
  let best = 0, n = -1;
  for (const [y, k] of count) if (k > n || (k === n && y < best)) [best, n] = [y, k];
  return best;
}

/** Pins that no longer sit on their net's metal go to a riser of the net; labels that sit on nothing go. */
function repairPinsAndLabels(layout: LayoutCell, ports: string[]): LayoutCell {
  const lam = layout.lambda;
  // A pin may stand on a placed block's metal (the generator pins a port a block brings out there).
  const idx = new SpatialIndex(flattenLayout(layout).shapes.filter((s) => s.layer !== "BOUNDARY" && s.role !== "keepout"));
  const onMetal = (b: Box, layer: LayoutRect["layer"], net?: string) => idx.query(b).some((s) => s.layer === layer && overlaps(s, b) && (!net || !s.net || s.net === net));
  const atRiser = (net: string): LayoutPin | null => {
    const t = layout.terminals.find((x) => x.net === net);
    if (!t) return null;
    const a = deviceAccesses(layout, new Set([t.device])).find((x) => x.net === net && t.x >= x.x1 && t.x <= x.x2);
    if (!a) return null;
    // A devices-only terminal sits in the middle of its metal-2 pad, no riser under it.
    if (!layout.shapes.some((s) => s.layer === "MET2" && s.role === "riser" && t.x > s.x1 && t.x < s.x2 && (s.y1 === t.y || s.y2 === t.y))) return { name: net, net, layer: "MET2", x1: a.x1, y1: t.y - 2 * lam, x2: a.x2, y2: t.y + 2 * lam };
    return a.down ? { name: net, net, layer: "MET2", x1: a.x1, y1: a.ay, x2: a.x2, y2: a.ay + 4 * lam } : { name: net, net, layer: "MET2", x1: a.x1, y1: a.ay - 4 * lam, x2: a.x2, y2: a.ay };
  };
  const pins: LayoutPin[] = [];
  for (const p of layout.pins) {
    if (onMetal(p, p.layer, p.net)) pins.push(p);
    else {
      const q = atRiser(p.net);
      if (q) pins.push({ ...q, name: p.name });
    }
  }
  for (const net of ports) {
    if (pins.some((p) => p.net === net)) continue;
    const q = atRiser(net);
    if (q) pins.push(q);
  }
  // A label stays when it sits on metal of its layer, and not on a shape drawn for another net.
  const labels = layout.labels.filter((l) => {
    const under = idx.query({ x1: l.x, y1: l.y, x2: l.x, y2: l.y }).filter((s) => s.layer === l.layer && contains(s, l.x, l.y));
    return under.length > 0 && !under.some((s) => s.net && s.net !== l.text);
  });
  return { ...layout, pins, labels };
}

// ---------- update ----------

export interface EcoOptions extends GenerateOptions {
  /** Remove devices and blocks the schematic no longer has (default true); false keeps them and lists them. */
  removeOrphans?: boolean;
  /** Redraw these devices too, though unchanged (a per-instance override was set). */
  regenerate?: string[];
}

export interface EcoSummary {
  added: string[];
  removed: string[];
  /** Redrawn where they were. */
  regenerated: string[];
  /** Redrawn, but beside the layout: there was no room where they were. */
  relocated: string[];
  /** Blocks whose pins moved to other nets. */
  rewired: string[];
  /** Removed from the schematic, kept in the layout (removeOrphans: false). */
  kept: string[];
  /** Nets of new or redrawn devices left for the ratsnest (no clear way to their track). */
  unrouted: string[];
  notes: string[];
}

/** The ids of the devices that are laid out together with `id` (pair partner, modgen, matched group). */
function unitMates(layout: LayoutCell, constraints: LayoutConstraint[], id: string): string[] {
  const out = new Set<string>([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const d of layout.devices) {
      if (out.has(d.id) || !(out.has(d.matchedWith ?? "") || [...out].some((o) => layout.devices.find((e) => e.id === o)?.matchedWith === d.id) || (d.modgen && [...out].some((o) => layout.devices.find((e) => e.id === o)?.modgen === d.modgen)))) continue;
      out.add(d.id);
      grew = true;
    }
    for (const g of constraints.filter((c): c is MatchedGroupConstraint => c.kind === "matched-group"))
      if (g.devices.some((x) => out.has(x)) && g.devices.some((x) => !out.has(x))) {
        for (const x of g.devices) out.add(x);
        grew = true;
      }
  }
  return [...out];
}

/**
 * The layout brought up to date with the schematic, in place: see `diffLayoutAgainstSource`.
 * Placement, orientation, sub-cells, hand-drawn shapes, pins and routing of everything that did
 * not change are kept; the summary says what was done.
 */
export function updateLayoutFromSource(circuit: Circuit, layout: LayoutCell, env: LayoutEnv, opts: EcoOptions = {}): { layout: LayoutCell; summary: EcoSummary; diff: EcoDiff } {
  circuit = joinProbeNets(circuit);
  const diff = diffLayoutAgainstSource(circuit, layout, env);
  const summary: EcoSummary = { added: [], removed: [], regenerated: [], relocated: [], rewired: [], kept: [], unrouted: [], notes: [] };
  const force = (opts.regenerate ?? []).filter((id) => layout.devices.some((d) => d.id === id));
  if (diff.inSync && !force.length) return { layout, summary, diff };
  const constraints = opts.layoutConstraints ?? layout.layoutConstraints ?? [];
  // A layout that places foundry PCells keeps drawing its devices with them (core/pcell.ts).
  const pcells = opts.pcells ?? (layout.refs ?? []).some((r) => layout.library?.[r.cell]?.foundry?.pcell);
  const genOpts: GenerateOptions = { ...opts, layoutConstraints: constraints, ...(pcells ? { pcells: true } : {}) };
  const wiring = wiringOf(opts);
  const route = wiring === "full";
  // Devices only: redrawn devices keep their own box's place, new ones go on the generator's access edge (y = 0), nothing joined.
  const bare = wiring === "devices-only";
  let L = layout;
  const unrouted = new Set<string>();
  const join = (cols: Access[]) => {
    if (!route) return;
    for (const c of cols) {
      const r = attach(L, c);
      L = r.layout;
      if (!r.ok && !r.alone) unrouted.add(c.net);
    }
  };

  // Devices and blocks the schematic no longer has.
  const removeOrphans = opts.removeOrphans ?? true;
  const gone = new Set(diff.removed.filter((r) => r.kind === "device").map((r) => r.id));
  const redo = new Set<string>([...diff.changed.map((c) => c.id), ...diff.rewired.filter((r) => r.kind === "device").map((r) => r.id), ...force]);
  if (removeOrphans) {
    // A removed device's partner in one unit is redrawn on its own.
    for (const id of gone) for (const m of unitMates(L, constraints, id)) if (!gone.has(m)) redo.add(m);
    L = removeDevices(L, gone);
    summary.removed.push(...gone);
    for (const r of diff.removed.filter((x) => x.kind === "block")) {
      L = removeBlock(L, r.id);
      summary.removed.push(r.id);
    }
  } else summary.kept.push(...diff.removed.map((r) => r.id));

  // Devices redrawn where they were: their whole unit (pair, modgen) together.
  const groups: string[][] = [];
  const done = new Set<string>();
  for (const id of redo) {
    if (done.has(id) || !L.devices.some((d) => d.id === id)) continue;
    const mates = unitMates(L, constraints, id).filter((m) => !gone.has(m) && L.devices.some((d) => d.id === m));
    for (const m of mates) done.add(m);
    groups.push(mates);
  }
  for (const ids of groups) {
    const idSet = new Set(ids);
    const old = L.devices.filter((d) => idSet.has(d.id));
    // Halves either side of the symmetry's axis, with other devices between them: no place to
    // redraw them in, so they stay as drawn until the cell is regenerated.
    if (old.some((d) => d.split)) {
      summary.notes.push(`${ids.join(" and ")}: drawn as halves either side of the symmetry's axis, so an update in place cannot redraw them. Regenerate the layout to redraw them.`);
      continue;
    }
    const anchor = bboxOf(old.map((d) => d.bbox));
    const acc = deviceAccesses(L, idSet);
    const flipY = acc.length > 0 && acc.every((a) => a.down);
    const ay = acc[0]?.ay ?? mainAccessY(L);
    const built = buildUnits(circuit, env, genOpts, [], idSet);
    summary.notes.push(...built.notes);
    L = removeDevices(L, idSet);
    for (const u of built.units) {
      const bb = bboxOf(u.shapes);
      const dy = bare ? anchor.y1 - bb.y1 : flipY ? ay + u.yMax : ay - u.yMax;
      let dx = anchor.x1 - bb.x1;
      const ids2 = [...new Set(u.devices.map((d) => d.id))];
      const apart = ids2.some((d) => constraints.some((c) => c.kind === "device" && c.device === d && c.isolatedWell));
      if (!fitsAt(L, u, dx, dy, flipY, apart)) {
        dx = freeX(L, u) - bb.x1;
        summary.relocated.push(...ids2);
        const placedFlip = false;
        const dyFree = (bare ? 0 : mainAccessY(L)) - u.yMax;
        const put = putInto(L, u, dx, dyFree, placedFlip);
        L = put.layout;
        join(put.columns);
      } else {
        const put = putInto(L, u, dx, dy, flipY);
        L = put.layout;
        join(put.columns);
      }
      summary.regenerated.push(...ids2);
    }
  }

  // Blocks whose pins are on other nets: their placement stays, their drops move to the new nets.
  for (const rw of diff.rewired.filter((r) => r.kind === "block")) {
    const r = L.refs?.find((x) => x.id === rw.id);
    if (!r) continue;
    const before = refAccesses(L, r).filter((a) => rw.pins.some((p) => p.layout === a.net));
    L = detach(L, before);
    const nets = { ...(r.nets ?? {}) };
    for (const p of rw.pins) nets[p.pin] = p.schematic;
    L = { ...L, refs: L.refs!.map((x) => (x.id === rw.id ? { ...x, nets } : x)) };
    const nr = L.refs!.find((x) => x.id === rw.id)!;
    join(refAccesses(L, nr).filter((a) => rw.pins.some((p) => p.schematic === a.net)));
    summary.rewired.push(rw.id);
  }

  // New devices and blocks, beside the layout on its access edge.
  const newDevices = new Set(diff.added.filter((a) => a.kind === "device").map((a) => a.id));
  const newBlocks = new Set(diff.added.filter((a) => a.kind === "block").map((a) => a.id));
  if (newDevices.size || newBlocks.size) {
    const built = buildUnits(circuit, env, genOpts, [], new Set([...newDevices, ...newBlocks]));
    summary.notes.push(...built.notes);
    for (let u of built.units) {
      if (u.ref) {
        // A block whose cell is already placed here uses the layout's own copy of that cell.
        const have = L.library?.[u.ref.cell];
        if (have) u = blockUnit(have, u.ref.id, u.ref.nets ?? {});
        else L = { ...L, library: { ...(L.library ?? {}), [u.ref.cell]: built.library[u.ref.cell] } };
      }
      const bb = bboxOf(u.shapes);
      const put = putInto(L, u, freeX(L, u) - bb.x1, (bare ? 0 : mainAccessY(L)) - u.yMax, false);
      L = put.layout;
      join(put.columns);
      summary.added.push(u.ref?.id ?? u.devices[0]?.id ?? "?");
    }
  }

  const ports = [...new Set([...L.ports, ...(circuit.ports ?? []).filter((p) => L.terminals.some((t) => t.net === p))])];
  L = repairPinsAndLabels({ ...L, ports }, ports);
  summary.unrouted = [...unrouted];
  L = withUpdatedBounds(L, L.shapes, { ...(constraints.length ? { layoutConstraints: constraints } : {}) });
  return { layout: L, summary, diff };
}

/** Redraws one device (and its unit mates) in place with the cell's current constraints: a per-instance PCell override applied. */
export function regenerateDevice(circuit: Circuit, layout: LayoutCell, env: LayoutEnv, id: string, opts: EcoOptions = {}): { layout: LayoutCell; summary: EcoSummary } {
  const r = updateLayoutFromSource(circuit, layout, env, { ...opts, regenerate: [id] });
  return { layout: r.layout, summary: r.summary };
}

// ---------- abutment ----------

/**
 * Moves transistor `b` beside transistor `a` as close as the rules allow: access edges level,
 * `b` on the side it is on now, the gap between them stepped down from the generator's spacing
 * while the two stay DRC-clean together (wells and implants of the same kind merged across the
 * gap). Its drops come off and are joined again where it lands, so LVS stays as it was.
 */
export function abutInstances(layout: LayoutCell, a: string, b: string): { layout: LayoutCell; gap: number } {
  const A = layout.devices.find((d) => d.id === a), B = layout.devices.find((d) => d.id === b);
  if (!A || !B) throw new Error(`Pick two devices of this layout to abut (${!A ? a : b} is not one).`);
  const mos = (d: LayoutDevice) => d.kind === "nmos" || d.kind === "pmos";
  if (!mos(A) || !mos(B)) throw new Error("Abutment is for transistors; place other devices with Move.");
  if (A.kind !== B.kind) throw new Error(`${a} is ${A.kind.toUpperCase()} and ${b} is ${B.kind.toUpperCase()}: only transistors of one kind share a well and implant. Pick two of the same kind.`);
  const grpA = instanceGroup(layout, a), grpB = instanceGroup(layout, b);
  if (!grpA || !grpB || grpA.ids.has(b)) throw new Error(`${a} and ${b} are already laid out together.`);
  const lam = layout.lambda;
  const accA = deviceAccesses(layout, grpA.ids), accB = deviceAccesses(layout, grpB.ids);
  const ayA = accA[0]?.ay ?? 0, ayB = accB[0]?.ay ?? 0;
  if (accA.some((x) => x.down) !== accB.some((x) => x.down)) throw new Error(`${a} and ${b} face different ways (one hangs from the row above). Abut transistors of one row.`);
  const right = (B.bbox.x1 + B.bbox.x2) / 2 >= (A.bbox.x1 + A.bbox.x2) / 2;
  const shapesOf = (L: LayoutCell, ids: Set<string>) => {
    const g = instanceGroup(L, [...ids][0])!;
    return L.shapes.filter((s) => g.owned.has(s.id));
  };
  // Try gaps from the generator's (10 lambda or the well spacing) down, in lambda steps.
  const sA = shapesOf(layout, grpA.ids), sB = shapesOf(layout, grpB.ids);
  const wellA = sA.find((s) => s.layer === "NWELL"), wellB = sB.find((s) => s.layer === "NWELL");
  const sameWell = !!wellA && !!wellB && wellA.net === wellB.net;
  const start = Math.max(10 * lam, wellA && wellB && !sameWell ? ceil5(layout.rules.minSpacing.NWELL ?? 0) : 0);
  const dy = ayA - ayB;
  const place = (gap: number) => (right ? A.bbox.x2 + gap - B.bbox.x1 : A.bbox.x1 - gap - B.bbox.x2);
  // Wells and implants of one kind that reach the facing edges of both are joined across the gap.
  const bridges = (gap: number): LayoutRect[] => {
    const out: LayoutRect[] = [];
    const dx = place(gap);
    const Bb = { x1: B.bbox.x1 + dx, x2: B.bbox.x2 + dx };
    const x1 = right ? A.bbox.x2 : Bb.x2, x2 = right ? Bb.x1 : A.bbox.x1;
    if (x2 <= x1) return out;
    const faceA = (s: LayoutRect) => (right ? s.x2 >= A.bbox.x2 - 1 : s.x1 <= A.bbox.x1 + 1);
    const faceB = (s: LayoutRect) => (right ? s.x1 + dx <= Bb.x1 + 1 : s.x2 + dx >= Bb.x2 - 1);
    // One well: the gap between the two wells filled where they overlap in height.
    if (sameWell) {
      const wa = bboxOf(sA.filter((s) => s.layer === "NWELL")), wbRaw = bboxOf(sB.filter((s) => s.layer === "NWELL"));
      const wb = { x1: wbRaw.x1 + dx, x2: wbRaw.x2 + dx, y1: wbRaw.y1 + dy, y2: wbRaw.y2 + dy };
      const y1 = Math.max(wa.y1, wb.y1), y2 = Math.min(wa.y2, wb.y2);
      const bx1 = right ? wa.x2 : wb.x2, bx2 = right ? wb.x1 : wa.x1;
      if (bx2 > bx1 && y2 - y1 >= (layout.rules.minWidth.NWELL ?? 0)) out.push({ id: newShapeId("a"), layer: "NWELL", x1: bx1, y1, x2: bx2, y2, net: wellA!.net, role: "well" });
    }
    for (const layer of ["NIMP", "PIMP"] as const) {
      for (const pa of sA.filter((s) => s.layer === layer && faceA(s)))
        for (const pb of sB.filter((s) => s.layer === layer && faceB(s))) {
          const y1 = Math.max(pa.y1, pb.y1 + dy), y2 = Math.min(pa.y2, pb.y2 + dy);
          if (y2 - y1 >= (layout.rules.minWidth[layer] ?? 0) && y2 > y1) out.push({ id: newShapeId("a"), layer, x1, y1, x2, y2, role: "implant" });
        }
    }
    return out;
  };
  const cleanAt = (gap: number) => {
    const dx = place(gap);
    const shapes = [...sA, ...sB.map((s) => ({ ...s, x1: s.x1 + dx, x2: s.x2 + dx, y1: s.y1 + dy, y2: s.y2 + dy })), ...bridges(gap)];
    const mini: LayoutCell = { ...layout, shapes, refs: undefined, library: undefined, pins: [], labels: [], devices: layout.devices.filter((d) => grpA.ids.has(d.id) || grpB.ids.has(d.id)) };
    return runDrc(mini).length === 0;
  };
  // The closest gap, in lambda steps, at which the two are clean together, and the whole cell,
  // rewired to its channel, has no more findings than before (a moved riser can land a notch away
  // from a neighbour's on the same net).
  const limit = Math.max(start, ceil5(layout.rules.minSpacing.NWELL ?? 0)) + 10 * lam;
  const baseline = runDrc(layout).length;
  let inWayAt: LayoutDevice[] = [];
  const build = (gap: number): LayoutCell | null => {
    const dx = place(gap);
    const target = { x1: B.bbox.x1 + dx, y1: B.bbox.y1 + dy, x2: B.bbox.x2 + dx, y2: B.bbox.y2 + dy };
    const inWay = layout.devices.filter((d) => !grpA.ids.has(d.id) && !grpB.ids.has(d.id) && overlaps(grow(target, 10 * lam - 1), d.bbox));
    if (inWay.length) {
      inWayAt = inWay;
      return null;
    }
    let L = detach(layout, accB);
    L = moveLayoutInstance(L, b, dx, dy, { gridUm: (layout.rules.grid ?? 5) / 1000 });
    L = { ...L, shapes: [...L.shapes, ...bridges(gap)] };
    for (const c of deviceAccesses(L, grpB.ids)) L = attach(L, c).layout;
    return L;
  };
  let gap = -1, L: LayoutCell | null = null, firstClean = -1;
  for (let g = 0; g <= limit && !L; g += lam) {
    if (!cleanAt(g)) continue;
    if (firstClean < 0) firstClean = g;
    const built = build(g);
    if (built && runDrc(built).length <= baseline) [gap, L] = [g, built];
  }
  if (!L) {
    if (inWayAt.length) throw new Error(`${inWayAt.map((d) => d.id).join(", ")} ${inWayAt.length > 1 ? "are" : "is"} in the way beside ${a}. Move ${inWayAt.length > 1 ? "them" : "it"} first, then abut.`);
    if (firstClean < 0) throw new Error(`${b} cannot sit beside ${a} cleanly. Move it by hand and check DRC.`);
    throw new Error(`${b} sits beside ${a} cleanly, but its wiring to the channel would then break a rule at every gap tried. Move it by hand and check DRC.`);
  }
  L = repairPinsAndLabels(L, L.ports);
  return { layout: withUpdatedBounds(L, L.shapes), gap };
}

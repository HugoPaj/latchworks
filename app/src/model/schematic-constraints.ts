// Layout intent set from the schematic: the selection turned into matched groups, symmetric pairs
// and net rules (Cell.layoutConstraints, the same list the Layout Inspector edits), and the badges
// the schematic canvas draws beside each constrained device and net. Pure: the store actions are
// in schematic-constraints-actions.ts, the drawing in canvas/constraint-badges.ts.

import { parseIteratedName, spiceNetName } from "../../../core/bus.ts";
import {
  freeConstraintId,
  PATTERN_LABEL,
  removeConstraint,
  upsertConstraint,
  validateConstraints,
  type LayoutConstraint,
  type MatchedGroupConstraint,
  type ModgenPattern,
  type NetConstraint,
  type SymmetryConstraint,
} from "../../../core/layout-constraints.ts";
import type { Connectivity, Net } from "../../../core/model/connectivity.ts";
import { partBox, type Env } from "../../../core/model/symbols.ts";
import { GRID, type Cell, type Part } from "../../../core/model/types.ts";
import type { Circuit } from "../../../core/netlist.ts";
import type { DeviceKind } from "../../../core/pdk.ts";

export { PATTERN_LABEL };

/** A layout device or block a selected part stands for (an iterated part stands for several). */
export interface ConstraintTarget {
  /** The id the layout and its constraints use (the part's name, `M1_0` for `M1<1:0>`). */
  id: string;
  partId: string;
  kind: DeviceKind | "block";
  /** What must be alike for a match or a mirror: the PDK device, or the block's cell. */
  type: string;
}

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

export type EditResult = { list: LayoutConstraint[]; id: string; message: string } | { error: string };

/** The layout ids of a part: its name, or one per copy of an iterated name. Parts the layout does not draw have none. */
export function layoutIdsOf(part: Part): string[] {
  if (part.kind !== "device" && part.kind !== "block") return [];
  const it = parseIteratedName(part.name);
  return it.count === 1 ? [part.name] : it.indices.map((k) => `${it.base}_${k}`);
}

/** The selected parts' layout devices and blocks, and the names of the selected parts the layout does not draw. */
export function selectionTargets(cell: Cell, env: Env, partIds: string[]): { targets: ConstraintTarget[]; skipped: string[] } {
  const targets: ConstraintTarget[] = [];
  const skipped: string[] = [];
  for (const id of partIds) {
    const part = cell.parts.find((p) => p.id === id);
    if (!part) continue;
    const ids = layoutIdsOf(part);
    if (!ids.length) {
      if (part.kind !== "pin" && part.kind !== "label" && part.kind !== "gnd" && part.kind !== "vdd" && part.kind !== "noconn") skipped.push(part.name);
      continue;
    }
    if (part.kind === "block") {
      for (const lid of ids) targets.push({ id: lid, partId: part.id, kind: "block", type: `block:${part.cell ?? part.name}` });
      continue;
    }
    const dev = env.pdk.devices.find((d) => d.id === part.device);
    if (!dev) {
      skipped.push(part.name);
      continue;
    }
    for (const lid of ids) targets.push({ id: lid, partId: part.id, kind: dev.kind, type: dev.id });
  }
  return { targets, skipped };
}

/** The part a layout id belongs to. */
export function partOfLayoutId(cell: Cell, id: string): Part | undefined {
  return cell.parts.find((p) => layoutIdsOf(p).includes(id));
}

const MATCHABLE = new Set<DeviceKind | "block">(["nmos", "pmos", "resistor", "capacitor", "npn", "pnp", "diode"]);
const KIND_WORD: Record<DeviceKind | "block", string> = { nmos: "an NMOS", pmos: "a PMOS", resistor: "a resistor", capacitor: "a capacitor", inductor: "an inductor", diode: "a diode", npn: "an NPN", pnp: "a PNP", block: "a block" };

/** The patterns the generator draws for devices of `kind`: a 2D array for transistors and MIM capacitors only. */
export function patternsFor(kind: DeviceKind | "block" | undefined): ModgenPattern[] {
  return kind === "nmos" || kind === "pmos" || kind === "capacitor" ? ["common-centroid-1d", "common-centroid-2d", "interdigitated"] : ["common-centroid-1d", "interdigitated"];
}

/** Why these devices cannot be one matched group, or null. */
export function matchProblem(targets: ConstraintTarget[], skipped: string[] = []): string | null {
  if (skipped.length) return `${skipped.join(", ")} ${skipped.length > 1 ? "have" : "has"} no layout. Select PDK devices only.`;
  if (targets.length < 2) return "Select two or more devices to match.";
  const odd = targets.find((t) => !MATCHABLE.has(t.kind));
  if (odd) return `${odd.id} is ${odd.kind === "inductor" ? "an inductor" : "a block"}, which a matched group cannot hold. Select transistors, resistors or capacitors.`;
  const a = targets[0];
  const other = targets.find((t) => t.kind !== a.kind);
  if (other) return `${a.id} is ${KIND_WORD[a.kind]} and ${other.id} ${KIND_WORD[other.kind]}. Match devices of one kind.`;
  if (a.kind === "nmos" || a.kind === "pmos") {
    const diff = targets.find((t) => t.type !== a.type);
    if (diff) return `${a.id} is ${a.type} and ${diff.id} is ${diff.type}. Use the same device for both.`;
  }
  return null;
}

/** New errors the edit brings into the constraints (`validateConstraints`), as one message. */
function newProblem(before: LayoutConstraint[] | undefined, after: LayoutConstraint[], circuit: Circuit | undefined): string | null {
  if (!circuit) return null;
  const was = new Set(validateConstraints(before, circuit).filter((f) => f.severity === "error").map((f) => f.message));
  const now = validateConstraints(after, circuit).find((f) => f.severity === "error" && !was.has(f.message));
  return now ? `${now.message} ${now.fix}` : null;
}

/**
 * The selection matched as one group with `pattern` (default: the group's own pattern when the
 * selection is exactly an existing group, else 1D common centroid). A device leaves any other
 * group it was in.
 */
export function matchSelection(list: LayoutConstraint[] | undefined, cell: Cell, env: Env, partIds: string[], pattern?: ModgenPattern, circuit?: Circuit): EditResult {
  const { targets, skipped } = selectionTargets(cell, env, partIds);
  const problem = matchProblem(targets, skipped);
  if (problem) return { error: problem };
  const ids = targets.map((t) => t.id);
  const same = (list ?? []).find((c): c is MatchedGroupConstraint => c.kind === "matched-group" && c.devices.length === ids.length && ids.every((d) => c.devices.includes(d)));
  const p = pattern ?? same?.pattern ?? "common-centroid-1d";
  if (!patternsFor(targets[0].kind).includes(p)) return { error: `A ${lower(PATTERN_LABEL[p])} is drawn for transistors and MIM capacitors only. Pick a 1D pattern.` };
  const group: MatchedGroupConstraint = same ? { ...same, pattern: p } : { id: freeConstraintId(list, "matched-group"), kind: "matched-group", devices: ids, pattern: p };
  const next = upsertConstraint(list, group);
  const bad = newProblem(list, next, circuit);
  if (bad) return { error: bad };
  return { list: next, id: group.id, message: `${ids.join(", ")} matched as ${group.id}, ${lower(PATTERN_LABEL[p])}.` };
}

/** Sets a matched group's pattern, dummies or guard ring. */
export function editGroup(list: LayoutConstraint[] | undefined, cell: Cell, env: Env, id: string, patch: Partial<Pick<MatchedGroupConstraint, "pattern" | "dummies" | "guardRing">>): EditResult {
  const g = (list ?? []).find((c): c is MatchedGroupConstraint => c.id === id && c.kind === "matched-group");
  if (!g) return { error: `${id} is no longer in this cell. Select the devices and match them again.` };
  const kind = targetKind(cell, env, g.devices[0]);
  if (patch.pattern && !patternsFor(kind).includes(patch.pattern)) return { error: `A ${lower(PATTERN_LABEL[patch.pattern])} is drawn for transistors and MIM capacitors only. Pick a 1D pattern.` };
  const next: MatchedGroupConstraint = { ...g, ...patch };
  if (!next.dummies) delete next.dummies;
  if (!next.guardRing) delete next.guardRing;
  return { list: (list ?? []).map((c) => (c.id === id ? next : c)), id, message: "" };
}

/** The kind of the device a layout id stands for. */
export function targetKind(cell: Cell, env: Env, id: string): DeviceKind | "block" | undefined {
  const part = partOfLayoutId(cell, id);
  if (!part) return undefined;
  if (part.kind === "block") return "block";
  return env.pdk.devices.find((d) => d.id === part.device)?.kind;
}

interface Placed {
  part: Part;
  ids: string[];
  type: string;
  x: number;
  y: number;
}

/**
 * The selection as symmetric pairs about one vertical axis, read from the drawing: each part is
 * paired with the part of the same type at its mirror position about the selection's middle,
 * and a part on the middle sits on the axis. Two parts are a pair wherever they are drawn.
 * Added to the cell's vertical symmetry (the generator mirrors the first one), or a new one.
 */
export function symmetrizeSelection(list: LayoutConstraint[] | undefined, cell: Cell, env: Env, partIds: string[], circuit?: Circuit): EditResult {
  const { targets, skipped } = selectionTargets(cell, env, partIds);
  if (skipped.length) return { error: `${skipped.join(", ")} ${skipped.length > 1 ? "have" : "has"} no layout. Select devices and blocks only.` };
  const placed: Placed[] = [];
  for (const t of targets) {
    const had = placed.find((p) => p.part.id === t.partId);
    if (had) {
      had.ids.push(t.id);
      continue;
    }
    const part = cell.parts.find((p) => p.id === t.partId)!;
    let b = { x1: part.x, y1: part.y, x2: part.x, y2: part.y };
    try {
      b = partBox(part, env);
    } catch {
      // A symbol that cannot be drawn: its origin stands in.
    }
    placed.push({ part, ids: [t.id], type: t.type, x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2 });
  }
  if (placed.length < 2 && !(placed.length === 1 && placed[0].ids.length === 2)) return { error: "Select two or more devices to make them symmetric." };
  const pairs: [string, string][] = [];
  const self: string[] = [];
  const pairParts = (a: Placed, b: Placed): string | null => {
    if (a.type !== b.type) return `${a.part.name} and ${b.part.name} are not the same device. Pair devices of one type.`;
    if (a.ids.length !== b.ids.length) return `${a.part.name} and ${b.part.name} have different copy counts. Pair parts of the same size.`;
    const [l, r] = a.x <= b.x ? [a, b] : [b, a];
    l.ids.forEach((id, k) => pairs.push([id, r.ids[k]]));
    return null;
  };
  if (placed.length === 1) {
    pairs.push([placed[0].ids[0], placed[0].ids[1]]);
  } else if (placed.length === 2) {
    const err = pairParts(placed[0], placed[1]);
    if (err) return { error: err };
  } else {
    const xs = placed.map((p) => p.x);
    const axis = (Math.min(...xs) + Math.max(...xs)) / 2;
    const tol = 3 * GRID;
    const left = [...placed].sort((a, b) => a.x - b.x);
    const done = new Set<Placed>();
    for (const p of left) {
      if (done.has(p)) continue;
      done.add(p);
      if (Math.abs(p.x - axis) <= tol) {
        self.push(...p.ids);
        continue;
      }
      const want = 2 * axis - p.x;
      const mate = left
        .filter((q) => !done.has(q) && q.type === p.type && q.ids.length === p.ids.length && Math.abs(q.x - want) <= tol && Math.abs(q.y - p.y) <= tol)
        .sort((a, b) => Math.abs(a.x - want) + Math.abs(a.y - p.y) - (Math.abs(b.x - want) + Math.abs(b.y - p.y)))[0];
      if (!mate) return { error: `${p.part.name} has no mirror image in the selection. Draw its partner mirrored about the middle, or select the two alone.` };
      done.add(mate);
      pairParts(p, mate);
    }
  }
  const ids = new Set([...pairs.flat(), ...self]);
  const sym = (list ?? []).find((c): c is SymmetryConstraint => c.kind === "symmetry" && c.axis === "vertical");
  const kept: SymmetryConstraint = sym
    ? { ...sym, pairs: sym.pairs.filter(([a, b]) => !ids.has(a) && !ids.has(b)), selfSymmetric: (sym.selfSymmetric ?? []).filter((d) => !ids.has(d)) }
    : { id: freeConstraintId(list, "symmetry"), kind: "symmetry", axis: "vertical", pairs: [] };
  const next: SymmetryConstraint = { ...kept, pairs: [...kept.pairs, ...pairs], selfSymmetric: [...(kept.selfSymmetric ?? []), ...self] };
  if (!next.selfSymmetric?.length) delete next.selfSymmetric;
  const out = sym ? (list ?? []).map((c) => (c === sym ? next : c)) : [...(list ?? []), next];
  const bad = newProblem(list, out, circuit);
  if (bad) return { error: bad };
  const said = `Mirrored ${pairs.map(([a, b]) => `${a} and ${b}`).join(", ")}${self.length ? `; ${self.join(", ")} on the axis` : ""}`;
  return { list: out, id: next.id, message: `${said} (${next.id}).` };
}

/** Takes layout ids out of their matched groups and symmetric pairs (a group left with one device goes). */
export function dropDevices(list: LayoutConstraint[] | undefined, ids: string[]): LayoutConstraint[] {
  const gone = new Set(ids);
  const out: LayoutConstraint[] = [];
  for (const c of list ?? []) {
    if (c.kind === "matched-group") {
      const devices = c.devices.filter((d) => !gone.has(d));
      if (devices.length >= 2) out.push(devices.length === c.devices.length ? c : { ...c, devices });
    } else if (c.kind === "symmetry") {
      const pairs = c.pairs.filter(([a, b]) => !gone.has(a) && !gone.has(b));
      const self = (c.selfSymmetric ?? []).filter((d) => !gone.has(d));
      if (pairs.length === c.pairs.length && self.length === (c.selfSymmetric ?? []).length) out.push(c);
      else if (pairs.length || self.length) {
        const { selfSymmetric: _s, ...rest } = c;
        out.push({ ...rest, pairs, ...(self.length ? { selfSymmetric: self } : {}) });
      }
    } else out.push(c);
  }
  return out;
}

/** The matched groups and symmetry a part's devices are in. */
export function constraintsOfPart(list: LayoutConstraint[] | undefined, part: Part): { groups: MatchedGroupConstraint[]; pairs: { constraint: SymmetryConstraint; id: string; partner: string | null }[] } {
  const ids = layoutIdsOf(part);
  const groups: MatchedGroupConstraint[] = [];
  const pairs: { constraint: SymmetryConstraint; id: string; partner: string | null }[] = [];
  for (const c of list ?? []) {
    if (c.kind === "matched-group" && c.devices.some((d) => ids.includes(d))) groups.push(c);
    if (c.kind === "symmetry") {
      for (const id of ids) {
        const pair = c.pairs.find(([a, b]) => a === id || b === id);
        if (pair) pairs.push({ constraint: c, id, partner: pair[0] === id ? pair[1] : pair[0] });
        else if (c.selfSymmetric?.includes(id)) pairs.push({ constraint: c, id, partner: null });
      }
    }
  }
  return { groups, pairs };
}

/** A matched group whose devices are exactly the selection's, if any. */
export function groupOfSelection(list: LayoutConstraint[] | undefined, cell: Cell, env: Env, partIds: string[]): MatchedGroupConstraint | undefined {
  const ids = selectionTargets(cell, env, partIds).targets.map((t) => t.id);
  return (list ?? []).find((c): c is MatchedGroupConstraint => c.kind === "matched-group" && c.devices.length === ids.length && ids.every((d) => c.devices.includes(d)));
}

// ---------- nets ----------

/** The constraint name of a schematic net (as the netlist and the layout write it), or why it takes no rule. */
export function constraintNet(net: Net | null | undefined): { net: string } | { error: string } {
  if (!net) return { error: "Select a wire first." };
  if (net.width > 1) return { error: `${net.name} is a bus. Select one of its bits' wires.` };
  return { net: net.isGround ? "0" : spiceNetName(net.name) };
}

/** The schematic net a constraint's net name stands for. */
export function schematicNet(conn: Connectivity, name: string): Net | undefined {
  const key = name.toLowerCase();
  return conn.nets.find((n) => n.width === 1 && (n.isGround ? key === "0" : spiceNetName(n.name) === key));
}

/** The net names a rule can name (shield, partner): every single-bit net of the cell with a wire, ground first. */
export function ruleNets(conn: Connectivity): { net: string; label: string }[] {
  const out = new Map<string, string>();
  for (const n of conn.nets) {
    if (n.width !== 1 || (!n.wires.length && !n.named)) continue;
    const net = n.isGround ? "0" : spiceNetName(n.name);
    if (!out.has(net)) out.set(net, n.isGround ? "ground" : n.name);
  }
  return [...out].map(([net, label]) => ({ net, label })).sort((a, b) => (a.net === "0" ? -1 : b.net === "0" ? 1 : a.label.localeCompare(b.label)));
}

export function netConstraintOf(list: LayoutConstraint[] | undefined, net: string): NetConstraint | undefined {
  return (list ?? []).find((c): c is NetConstraint => c.kind === "net" && c.net === net);
}

/** The diff-pair constraint either net of the pair holds (the router reads it from either side). */
export function pairOf(list: LayoutConstraint[] | undefined, net: string): { constraint: NetConstraint; partner: string } | undefined {
  for (const c of list ?? []) {
    if (c.kind !== "net" || c.role !== "diff-pair" || !c.partnerNet) continue;
    if (c.net === net) return { constraint: c, partner: c.partnerNet };
    if (c.partnerNet === net) return { constraint: c, partner: c.net };
  }
  return undefined;
}

/** `null` clears the field; undefined leaves it. */
export interface NetRulePatch {
  /** Every routed wire at least this wide (nm). */
  minWidthNm?: number | null;
  /** Shielded by wires of this net (usually ground "0"). */
  shieldNet?: string | null;
  /** Half of a differential pair with this net. */
  partnerNet?: string | null;
}

const isEmptyNet = (c: NetConstraint) => !c.role && !c.minWidthNm && !c.partnerNet && !c.shieldNet;

/**
 * A net's rule changed: its width, its shield or its differential partner. The kinds the
 * generator and router draw (`minWidthNm`), and those the checks and the Shield and Symmetric
 * routing modes read (`shielded` with `shieldNet`, `diff-pair` with `partnerNet`). A net takes
 * one role. A rule left empty goes.
 */
export function setNetRule(list: LayoutConstraint[] | undefined, net: string, patch: NetRulePatch, circuit?: Circuit): EditResult {
  let out = [...(list ?? [])];
  const curPair = pairOf(out, net);
  // A pair held on the partner's side moves to this net when it is edited here.
  if (patch.partnerNet !== undefined && curPair && curPair.constraint.net !== net) {
    const c = curPair.constraint;
    const rest: NetConstraint = { ...c };
    delete rest.role;
    delete rest.partnerNet;
    out = isEmptyNet(rest) ? out.filter((x) => x !== c) : out.map((x) => (x === c ? rest : x));
  }
  const cur = netConstraintOf(out, net);
  const next: NetConstraint = cur ? { ...cur } : { id: freeConstraintId(out, "net"), kind: "net", net };
  if (patch.minWidthNm !== undefined) {
    if (patch.minWidthNm && patch.minWidthNm > 0) next.minWidthNm = Math.round(patch.minWidthNm);
    else delete next.minWidthNm;
  }
  if (patch.shieldNet !== undefined) {
    if (patch.shieldNet) {
      if (patch.shieldNet === net) return { error: "A net cannot shield itself. Pick another shield net (usually ground)." };
      if (next.role && next.role !== "shielded") return { error: `${net} is ${roleWord(next.role)}; a net takes one role. Remove that first.` };
      if (pairOf(out, net)) return { error: `${net} is half of a differential pair; a net takes one role. Remove the pair first.` };
      next.role = "shielded";
      next.shieldNet = patch.shieldNet;
    } else if (next.role === "shielded" || next.shieldNet) {
      if (next.role === "shielded") delete next.role;
      delete next.shieldNet;
    }
  }
  if (patch.partnerNet !== undefined) {
    if (patch.partnerNet) {
      if (patch.partnerNet === net) return { error: "A net cannot pair with itself. Pick its other half." };
      if (next.role && next.role !== "diff-pair") return { error: `${net} is ${roleWord(next.role)}; a net takes one role. Remove that first.` };
      const other = netConstraintOf(out, patch.partnerNet);
      if (other?.role && other.role !== "diff-pair") return { error: `${patch.partnerNet} is ${roleWord(other.role)}; a net takes one role. Remove that first.` };
      // The partner's own pairing goes: it is this net's half now.
      const theirs = pairOf(out, patch.partnerNet);
      if (theirs && theirs.constraint !== cur) {
        const c = theirs.constraint;
        const rest: NetConstraint = { ...c };
        delete rest.role;
        delete rest.partnerNet;
        out = isEmptyNet(rest) ? out.filter((x) => x !== c) : out.map((x) => (x === c ? rest : x));
      }
      next.role = "diff-pair";
      next.partnerNet = patch.partnerNet;
    } else if (next.role === "diff-pair" || next.partnerNet) {
      if (next.role === "diff-pair") delete next.role;
      delete next.partnerNet;
    }
  }
  const result = isEmptyNet(next) ? (cur ? removeConstraint(out, cur.id) : out) : upsertConstraint(out, next);
  const bad = newProblem(list, result, circuit);
  if (bad) return { error: bad };
  return { list: result, id: next.id, message: "" };
}

const roleWord = (r: NonNullable<NetConstraint["role"]>) => ({ "diff-pair": "half of a differential pair", shielded: "shielded", supply: "a supply", clock: "a clock" })[r];

/** The cell with `list` as its constraints (the field left out when empty). */
export function withConstraints(cell: Cell, list: LayoutConstraint[]): Cell {
  if (JSON.stringify(cell.layoutConstraints ?? []) === JSON.stringify(list)) return cell;
  if (list.length) return { ...cell, layoutConstraints: list };
  const { layoutConstraints: _drop, ...rest } = cell;
  return rest;
}

// ---------- badges ----------

export interface ConstraintBadge {
  /** One per constraint per part (or per net). */
  key: string;
  constraint: string;
  label: string;
  /** A matched group's first device is side A, the others B (the Inspector's chip colours); a symmetric pair carries the mirror glyph. */
  tone: "a" | "b" | "mirror" | "plain";
  /** Sheet coordinates: a part's badges sit above its top-left corner; a net's below its longest wire's middle. */
  at: { x: number; y: number };
  anchor: "part" | "net";
  /** The anchor's key, so a part's badges line up side by side. */
  owner: string;
  /** What a click selects: the whole group, the pair, or the net's wires. */
  parts: string[];
  wires: string[];
}

const fmtUm = (nm: number) => `${Number((nm / 1000).toPrecision(4))} µm`;

/** The short text of a net rule: "2 µm · shield gnd", "pair outn". */
export function netRuleLabel(c: NetConstraint): string {
  return [c.minWidthNm && fmtUm(c.minWidthNm), c.role === "shielded" && (c.shieldNet ? `shield ${c.shieldNet === "0" ? "gnd" : c.shieldNet}` : "shield"), c.role === "diff-pair" && c.partnerNet && `pair ${c.partnerNet}`, c.role === "supply" && "supply", c.role === "clock" && "clock"].filter(Boolean).join(" · ");
}

/** The badges of a cell's constraints, for every constrained device and net drawn on its sheet. */
export function constraintBadges(cell: Cell, env: Env, conn: Connectivity): ConstraintBadge[] {
  const list = cell.layoutConstraints ?? [];
  if (!list.length) return [];
  const byId = new Map<string, Part>();
  for (const p of cell.parts) for (const id of layoutIdsOf(p)) byId.set(id, p);
  const boxes = new Map<Part, { x: number; y: number }>();
  const corner = (p: Part) => {
    let at = boxes.get(p);
    if (!at) {
      let b = { x1: p.x - 20, y1: p.y - 20 };
      try {
        b = partBox(p, env);
      } catch {
        // Drawn without its symbol: the origin stands in.
      }
      boxes.set(p, (at = { x: b.x1, y: b.y1 }));
    }
    return at;
  };
  const partsOf = (ids: string[]) => [...new Set(ids.map((id) => byId.get(id)?.id).filter((x): x is string => !!x))];
  const out: ConstraintBadge[] = [];
  const seen = new Set<string>();
  const push = (b: Omit<ConstraintBadge, "key" | "anchor" | "owner">, part: Part) => {
    const key = `${part.id}:${b.constraint}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...b, key, anchor: "part", owner: part.id });
  };
  for (const c of list) {
    if (c.kind === "matched-group") {
      const parts = partsOf(c.devices);
      c.devices.forEach((id, i) => {
        const p = byId.get(id);
        if (p) push({ constraint: c.id, label: c.id, tone: i === 0 ? "a" : "b", at: corner(p), parts, wires: [] }, p);
      });
    } else if (c.kind === "symmetry") {
      for (const [a, b] of c.pairs) {
        const parts = partsOf([a, b]);
        for (const [me, other] of [[a, b], [b, a]]) {
          const p = byId.get(me);
          if (!p) continue;
          const label = other;
          const key = `${p.id}:${c.id}:${me}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ key, constraint: c.id, label, tone: "mirror", at: corner(p), anchor: "part", owner: p.id, parts, wires: [] });
        }
      }
      for (const id of c.selfSymmetric ?? []) {
        const p = byId.get(id);
        if (!p) continue;
        const key = `${p.id}:${c.id}:${id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ key, constraint: c.id, label: "axis", tone: "mirror", at: corner(p), anchor: "part", owner: p.id, parts: partsOf([...c.pairs.flat(), ...(c.selfSymmetric ?? [])]), wires: [] });
      }
    } else if (c.kind === "net") {
      const net = schematicNet(conn, c.net);
      const label = netRuleLabel(c);
      if (!net || !net.wires.length || !label) continue;
      const wires = cell.wires.filter((w) => net.wires.includes(w.id));
      const longest = wires.sort((a, b) => Math.hypot(b.x2 - b.x1, b.y2 - b.y1) - Math.hypot(a.x2 - a.x1, a.y2 - a.y1))[0];
      if (!longest) continue;
      out.push({ key: `net:${c.id}`, constraint: c.id, label, tone: "plain", at: { x: (longest.x1 + longest.x2) / 2, y: (longest.y1 + longest.y2) / 2 }, anchor: "net", owner: `net:${c.net}`, parts: [], wires: [...net.wires] });
    }
  }
  return out;
}

export interface BadgeRect {
  badge: ConstraintBadge;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Zoomed out: a dot without text. */
  dot: boolean;
}

/** Below this zoom (screen px per sheet unit) the badges are dots; below `BADGE_HIDE` they are not drawn. */
export const BADGE_DOTS = 0.8;
export const BADGE_HIDE = 0.45;
/** Badge text size and box, in screen pixels (DESIGN.md: badges are 10.5 px). */
export const BADGE_FONT_PX = 10.5;
const BADGE_H = 15;
const BADGE_PAD = 4;
const BADGE_GAP = 3;
const BADGE_SWATCH = 6;

/**
 * Where each badge is drawn at `zoom`, in sheet coordinates, with text widths from `measure`
 * (screen pixels at BADGE_FONT_PX). A part's badges run left to right from its corner, just
 * above it; a net's badge is centred under its wire. Zoomed out they shrink to one dot per part
 * or net, and far out they are not drawn.
 */
export function layoutBadges(badges: ConstraintBadge[], zoom: number, measure: (text: string) => number): BadgeRect[] {
  if (zoom < BADGE_HIDE || !badges.length) return [];
  const px = 1 / zoom;
  const out: BadgeRect[] = [];
  if (zoom < BADGE_DOTS) {
    const r = 3.5 * px;
    const owners = new Set<string>();
    for (const b of badges) {
      if (owners.has(b.owner)) continue;
      owners.add(b.owner);
      const x = b.anchor === "part" ? b.at.x + r : b.at.x;
      const y = b.anchor === "part" ? b.at.y - r - 2 * px : b.at.y + r + 3 * px;
      out.push({ badge: b, x1: x - r, y1: y - r, x2: x + r, y2: y + r, dot: true });
    }
    return out;
  }
  const h = BADGE_H * px;
  const next = new Map<string, number>();
  for (const b of badges) {
    const w = (measure(b.label) + 2 * BADGE_PAD + (b.tone === "plain" ? 0 : BADGE_SWATCH + 3)) * px;
    if (b.anchor === "part") {
      const x1 = next.get(b.owner) ?? b.at.x;
      const y2 = b.at.y - 2 * px;
      out.push({ badge: b, x1, y1: y2 - h, x2: x1 + w, y2, dot: false });
      next.set(b.owner, x1 + w + BADGE_GAP * px);
    } else {
      const y1 = b.at.y + 4 * px;
      out.push({ badge: b, x1: b.at.x - w / 2, y1, x2: b.at.x + w / 2, y2: y1 + h, dot: false });
    }
  }
  return out;
}

/** The badge under a point (sheet coordinates), the one drawn last first; dots take a few pixels more. */
export function badgeAt(rects: BadgeRect[], p: { x: number; y: number }, zoom: number): BadgeRect | null {
  const slack = 3 / zoom;
  for (let i = rects.length - 1; i >= 0; i--) {
    const r = rects[i];
    const s = r.dot ? slack : 0;
    if (p.x >= r.x1 - s && p.x <= r.x2 + s && p.y >= r.y1 - s && p.y <= r.y2 + s) return r;
  }
  return null;
}

/** Text layout for the swatch and label inside a pill (offsets from x1, in screen px). */
export const BADGE_METRICS = { h: BADGE_H, pad: BADGE_PAD, swatch: BADGE_SWATCH };

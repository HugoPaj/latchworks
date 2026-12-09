// Pure schematic editing operations behind the canvas's context menu: align and distribute parts,
// replace a part with another that has the same connection points, and turn a selection into a
// block (a new cell with ports for the nets that leave it). Each returns a new cell or project;
// the store wraps them in one undo step.

import type { DeviceKind, PdkDevice } from "../pdk.ts";
import { connectivity, type Net } from "./connectivity.ts";
import { addPart, moveSelection, nextName } from "./edit.ts";
import { DEVICE_LETTER, localPins, partBox, partPins, type Env } from "./symbols.ts";
import { cleanNetName, defaultSim, snap, uid, type Cell, type Part, type PinDir, type Project, type Wire } from "./types.ts";

// ---------- align and distribute ----------

export type AlignEdge = "left" | "hcenter" | "right" | "top" | "vcenter" | "bottom";

/** Moves part by part with `moveSelection`, so the wires on each part's pins follow it. */
function moveEach(cell: Cell, env: Env, moves: Map<string, { dx: number; dy: number }>): Cell {
  let next = cell;
  for (const [id, { dx, dy }] of moves) if (dx || dy) next = moveSelection(next, env, [id], [], dx, dy);
  return next;
}

/** Lines the selected parts up on one edge or centre line of their boxes, on the grid. */
export function alignParts(cell: Cell, env: Env, partIds: string[], edge: AlignEdge): Cell {
  const ids = new Set(partIds);
  const sel = cell.parts.filter((p) => ids.has(p.id));
  if (sel.length < 2) return cell;
  const boxes = sel.map((p) => ({ p, b: partBox(p, env) }));
  const key = (b: { x1: number; y1: number; x2: number; y2: number }) =>
    edge === "left" ? b.x1 : edge === "right" ? b.x2 : edge === "hcenter" ? (b.x1 + b.x2) / 2 : edge === "top" ? b.y1 : edge === "bottom" ? b.y2 : (b.y1 + b.y2) / 2;
  const values = boxes.map((x) => key(x.b));
  const target = edge === "left" || edge === "top" ? Math.min(...values) : edge === "right" || edge === "bottom" ? Math.max(...values) : values.reduce((s, v) => s + v, 0) / values.length;
  const horizontal = edge === "left" || edge === "hcenter" || edge === "right";
  const moves = new Map<string, { dx: number; dy: number }>();
  for (const { p, b } of boxes) {
    const d = snap(target - key(b));
    moves.set(p.id, horizontal ? { dx: d, dy: 0 } : { dx: 0, dy: d });
  }
  return moveEach(cell, env, moves);
}

/** Spaces the selected parts' centres evenly between the outermost two, on the grid. */
export function distributeParts(cell: Cell, env: Env, partIds: string[], axis: "x" | "y"): Cell {
  const ids = new Set(partIds);
  const sel = cell.parts.filter((p) => ids.has(p.id));
  if (sel.length < 3) return cell;
  const centre = (p: Part) => {
    const b = partBox(p, env);
    return axis === "x" ? (b.x1 + b.x2) / 2 : (b.y1 + b.y2) / 2;
  };
  const sorted = sel.map((p) => ({ p, c: centre(p) })).sort((a, b) => a.c - b.c || a.p.id.localeCompare(b.p.id));
  const first = sorted[0].c;
  const step = (sorted[sorted.length - 1].c - first) / (sorted.length - 1);
  const moves = new Map<string, { dx: number; dy: number }>();
  sorted.forEach(({ p, c }, i) => {
    if (i === 0 || i === sorted.length - 1) return;
    const d = snap(first + step * i - c);
    moves.set(p.id, axis === "x" ? { dx: d, dy: 0 } : { dx: 0, dy: d });
  });
  return moveEach(cell, env, moves);
}

// ---------- replace ----------

export interface ReplaceTarget {
  kind: "device" | "res" | "cap" | "ind";
  /** PDK device id when `kind` is "device". */
  device?: string;
  label: string;
}

const IDEAL: { kind: "res" | "cap" | "ind"; label: string; value: number; letter: string }[] = [
  { kind: "res", label: "Resistor (ideal)", value: 1e3, letter: "R" },
  { kind: "cap", label: "Capacitor (ideal)", value: 1e-12, letter: "C" },
  { kind: "ind", label: "Inductor (ideal)", value: 1e-9, letter: "L" },
];

/** The connection points of a part, as a sorted list of local coordinates. */
function pinShape(part: Part, env: Env): string {
  return localPins(part, env)
    .map((p) => `${p.x},${p.y}`)
    .sort()
    .join(" ");
}

const replaceable = (p: Part) => p.kind === "device" || p.kind === "res" || p.kind === "cap" || p.kind === "ind";

/**
 * What a part can be swapped for without moving a wire: PDK devices and ideal passives whose
 * connection points sit exactly where its own do. Same-kind devices come first.
 */
export function replaceCandidates(part: Part, env: Env): ReplaceTarget[] {
  if (!replaceable(part)) return [];
  const shape = pinShape(part, env);
  const probe = (kind: ReplaceTarget["kind"], device?: string): Part => ({ ...part, kind, device });
  const own = part.kind === "device" ? env.pdk.devices.find((d) => d.id === part.device)?.kind : undefined;
  const devices = env.pdk.devices
    .filter((d) => !(part.kind === "device" && d.id === part.device) && pinShape(probe("device", d.id), env) === shape)
    .sort((a, b) => Number(b.kind === own) - Number(a.kind === own));
  const ideal = IDEAL.filter((i) => i.kind !== part.kind && pinShape(probe(i.kind), env) === shape);
  return [...devices.map((d) => ({ kind: "device" as const, device: d.id, label: d.label })), ...ideal.map((i) => ({ kind: i.kind, label: i.label }))];
}

const letterOf = (kind: ReplaceTarget["kind"], dev: PdkDevice | undefined) =>
  kind === "device" ? (dev ? DEVICE_LETTER[dev.kind as DeviceKind] : "M") : IDEAL.find((i) => i.kind === kind)!.letter;

/**
 * Swaps one part for `target`, keeping its place, turn, mirror and wires (the connection points
 * are the same, see `replaceCandidates`). A device keeps the parameters the new device also has;
 * the name keeps its number when the letter stays, else it takes the next free one.
 */
export function replacePart(cell: Cell, env: Env, partId: string, target: ReplaceTarget): Cell {
  const old = cell.parts.find((p) => p.id === partId);
  if (!old || !replaceable(old)) return cell;
  if (!replaceCandidates(old, env).some((c) => c.kind === target.kind && c.device === target.device)) {
    throw new Error(`${target.label} does not connect where ${old.name} does, so it cannot replace it without moving wires.`);
  }
  const oldDev = old.kind === "device" ? env.pdk.devices.find((d) => d.id === old.device) : undefined;
  const newDev = target.kind === "device" ? env.pdk.devices.find((d) => d.id === target.device) : undefined;
  const oldLetter = letterOf(old.kind as ReplaceTarget["kind"], oldDev);
  const newLetter = letterOf(target.kind, newDev);
  const others = { ...cell, parts: cell.parts.filter((p) => p.id !== partId) };
  const name = oldLetter === newLetter && old.name.toUpperCase().startsWith(newLetter) ? old.name : nextName(others, target.kind === "device" ? "device" : target.kind, undefined, newLetter);
  const next: Part = { id: old.id, kind: target.kind, x: old.x, y: old.y, rot: old.rot, flip: old.flip, name };
  if (old.offChip) next.offChip = true;
  if (target.kind === "device" && newDev) {
    next.device = newDev.id;
    const keep = <T>(rec: Record<string, T> | undefined) => {
      if (!rec || !oldDev) return undefined;
      const kept = Object.fromEntries(Object.entries(rec).filter(([k]) => k in newDev.params));
      return Object.keys(kept).length ? kept : undefined;
    };
    const params = keep(old.params);
    const exprs = keep(old.paramExprs);
    if (params) next.params = params;
    if (exprs) next.paramExprs = exprs;
  } else {
    next.value = old.kind === target.kind && old.value !== undefined ? old.value : IDEAL.find((i) => i.kind === target.kind)!.value;
  }
  return { ...cell, parts: cell.parts.map((p) => (p.id === partId ? next : p)) };
}

// ---------- create block from selection ----------

export interface BlockFromSelection {
  project: Project;
  /** The new cell. */
  cellId: string;
  /** The block instance that took the selection's place in the parent. */
  instanceId: string;
  /** Port names of the new cell, one per net that leaves the selection. */
  ports: string[];
}

const NAMING = new Set<Part["kind"]>(["pin", "label", "gnd", "vdd"]);

/**
 * Moves the selected parts, the selected wires and every wire of a net that only they use into a
 * new cell, and puts a block instance of it in their place. Each net that also reaches something
 * outside the selection becomes a port: a pin inside the new cell where the selection touched it,
 * and net labels in the parent on the block's pin and on the outside wiring, so the parent's
 * connections stay as they were. Ground and global supplies stay global (a ground or supply
 * symbol inside). One call, so one undo step.
 */
export function createBlockFromSelection(project: Project, env: Env, cellId: string, partIds: string[], wireIds: string[], name: string): BlockFromSelection {
  const cell = project.cells.find((c) => c.id === cellId);
  if (!cell) throw new Error("The schematic is not open.");
  const clean = name.trim().replace(/[^A-Za-z0-9_-]+/g, "_");
  if (!clean) throw new Error("Give the new block a name.");
  if (project.cells.some((c) => c.name.toLowerCase() === clean.toLowerCase())) throw new Error(`There is already a schematic called "${clean}". Choose another name.`);
  const selParts = new Set(partIds.filter((id) => cell.parts.some((p) => p.id === id)));
  if (!cell.parts.some((p) => selParts.has(p.id) && !NAMING.has(p.kind))) throw new Error("Select at least one component to make a block of.");
  const selWires = new Set(wireIds);

  const conn = connectivity(cell, env);
  const inside = (p: Part) => selParts.has(p.id);
  // Nets the selection's parts reach.
  const touched = new Set<Net>();
  for (const p of cell.parts) if (inside(p)) for (const pin of partPins(p, env)) {
    const net = conn.byPin.get(`${p.id}.${pin.name}`);
    if (net) touched.add(net);
  }
  const outsidePins = (net: Net) => net.pins.filter((np) => !inside(np.part));
  const isBoundary = (net: Net) => outsidePins(net).length > 0;
  // A wire belongs inside when it is selected, or its net touches only selected parts.
  const internalNets = new Set<Net>([...touched].filter((n) => !isBoundary(n)));
  const internalWire = (id: string) => {
    const net = conn.byWire.get(id);
    return !!net && internalNets.has(net);
  };
  const movedWires = new Set(cell.wires.filter((w) => selWires.has(w.id) || internalWire(w.id)).map((w) => w.id));

  const sel = cell.parts.filter(inside);
  const xs = sel.flatMap((p) => {
    const b = partBox(p, env);
    return [b.x1, b.x2];
  });
  const ys = sel.flatMap((p) => {
    const b = partBox(p, env);
    return [b.y1, b.y2];
  });
  const cx = snap((Math.min(...xs) + Math.max(...xs)) / 2);
  const cy = snap((Math.min(...ys) + Math.max(...ys)) / 2);

  // The new cell, centred on its origin.
  const shift = <T extends { x: number; y: number }>(o: T): T => ({ ...o, x: o.x - cx, y: o.y - cy });
  let child: Cell = {
    id: uid("c"),
    name: clean,
    parts: sel.map((p) => shift(p)),
    wires: cell.wires.filter((w) => movedWires.has(w.id)).map((w): Wire => ({ ...w, x1: w.x1 - cx, y1: w.y1 - cy, x2: w.x2 - cx, y2: w.y2 - cy })),
    sim: defaultSim(),
  };

  // One port per boundary net; ground and global supplies are drawn as their symbols inside.
  const usedPortNames = new Set<string>();
  const ports: { port: string; net: Net; parentName: string; needsOutsideLabel: boolean; outside: { x: number; y: number } | null }[] = [];
  let auto = 0;
  const ordered = [...touched].filter(isBoundary).sort((a, b) => a.name.localeCompare(b.name));
  for (const net of ordered) {
    const at = net.pins.find((np) => inside(np.part) && !NAMING.has(np.part.kind)) ?? net.pins.find((np) => inside(np.part))!;
    const local = { x: at.x - cx, y: at.y - cy };
    const hasInside = (kind: Part["kind"]) => net.pins.some((np) => inside(np.part) && np.part.kind === kind);
    if (net.isGround) {
      if (!hasInside("gnd")) child = addPart(child, { kind: "gnd", x: local.x, y: local.y, rot: 0, flip: false }).cell;
      continue;
    }
    const supplyPart = net.pins.find((np) => np.part.kind === "vdd")?.part;
    if (net.supply && supplyPart && !supplyPart.localSupply) {
      if (!hasInside("vdd")) child = addPart(child, { kind: "vdd", supply: supplyPart.supply, x: local.x, y: local.y, rot: 0, flip: false }).cell;
      continue;
    }
    let port = net.named ? cleanNetName(net.name) : "";
    if (!port || usedPortNames.has(port)) {
      do port = `io${++auto}`;
      while (usedPortNames.has(port) || touchedNames(touched).has(port));
    }
    usedPortNames.add(port);
    const dir: PinDir = at.x <= cx ? "in" : "out";
    const pinPart = net.pins.find((np) => inside(np.part) && np.part.kind === "pin" && cleanNetName(np.part.name) === port);
    if (!pinPart) child = addPart(child, { kind: "pin", dir, name: port, x: local.x, y: local.y, rot: 0, flip: false }).cell;
    // A name the outside still carries (its own label or pin) joins the block's label by itself.
    const outsideNamed = outsidePins(net).some((np) => NAMING.has(np.part.kind));
    const outside = outsidePoint(net, cell, selParts, movedWires, at);
    ports.push({ port, net, parentName: net.named ? net.name : "", needsOutsideLabel: !outsideNamed, outside });
  }

  // The parent: the selection out, the block in, labels joining its pins to the nets.
  const nextProject: Project = { ...project, cells: [...project.cells, child] };
  const env2: Env = { pdk: env.pdk, project: nextProject };
  let parent: Cell = { ...cell, parts: cell.parts.filter((p) => !inside(p)), wires: cell.wires.filter((w) => !movedWires.has(w.id)) };
  const placed = addPart(parent, { kind: "block", cell: child.id, x: cx, y: cy, rot: 0, flip: false });
  parent = placed.cell;
  const blockPins = partPins(placed.part, env2);
  for (const p of ports) {
    const label = p.parentName && !/^net\d+$/.test(p.parentName) ? p.parentName : `${placed.part.name.toLowerCase()}_${p.port}`;
    const bp = blockPins.find((x) => x.name === p.port);
    if (bp) parent = addPart(parent, { kind: "label", name: label, x: bp.x, y: bp.y, rot: 0, flip: false }).cell;
    if (p.needsOutsideLabel && p.outside) parent = addPart(parent, { kind: "label", name: label, x: p.outside.x, y: p.outside.y, rot: 0, flip: false }).cell;
  }
  return {
    project: { ...nextProject, cells: nextProject.cells.map((c) => (c.id === cell.id ? parent : c)) },
    cellId: child.id,
    instanceId: placed.part.id,
    ports: ports.map((p) => p.port),
  };
}

function touchedNames(nets: Set<Net>): Set<string> {
  return new Set([...nets].map((n) => cleanNetName(n.name)));
}

/** A point of the net that stays in the parent: where an outside wire ends at the selection, else any outside pin or wire end. */
function outsidePoint(net: Net, cell: Cell, selParts: Set<string>, movedWires: Set<string>, at: { x: number; y: number }): { x: number; y: number } | null {
  const wires = cell.wires.filter((w) => net.wires.includes(w.id) && !movedWires.has(w.id));
  const ends = wires.flatMap((w) => [{ x: w.x1, y: w.y1 }, { x: w.x2, y: w.y2 }]);
  const selectedPinAt = new Set(net.pins.filter((np) => selParts.has(np.part.id)).map((np) => `${np.x},${np.y}`));
  const boundary = ends.find((e) => selectedPinAt.has(`${e.x},${e.y}`));
  if (boundary) return boundary;
  const pin = net.pins.find((np) => !selParts.has(np.part.id));
  if (pin) return { x: pin.x, y: pin.y };
  if (ends.length) return ends.sort((a, b) => Math.hypot(a.x - at.x, a.y - at.y) - Math.hypot(b.x - at.x, b.y - at.y))[0];
  return null;
}

/** The first free block name of the form `block`, `block_2`, ... */
export function freeBlockName(project: Project, base = "block"): string {
  const taken = new Set(project.cells.map((c) => c.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let k = 2; ; k++) if (!taken.has(`${base}_${k}`.toLowerCase())) return `${base}_${k}`;
}

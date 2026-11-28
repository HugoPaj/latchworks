// Compares two versions of a cell. Parts and wires are matched by id, fields are compared
// generically (so part kinds and fields this file has never heard of still show up), and
// the nets of both versions are compared so a move that changes nothing electrically is
// told apart from one that rewires the circuit.

import { connectivity, type Connectivity, type Net } from "./connectivity.ts";
import type { Env } from "./symbols.ts";
import type { Cell, Part, Wire } from "./types.ts";

export interface FieldChange {
  /** Dotted path, e.g. "params.w" or "wave.period". */
  field: string;
  from: string;
  to: string;
}

export type PartTag = "moved" | "rotated" | "mirrored" | "renamed" | "values" | "rewired";

export interface PartChange {
  id: string;
  status: "added" | "removed" | "changed";
  before?: Part;
  after?: Part;
  /** What happened to a part that exists in both versions. */
  tags: PartTag[];
  fields: FieldChange[];
}

export interface WireChange {
  id: string;
  status: "added" | "removed" | "moved";
  before?: Wire;
  after?: Wire;
}

export interface PinChange {
  /** Part id. */
  part: string;
  /** "M1.g" */
  label: string;
  /** What the pin was connected to; null when the part did not exist. */
  from: string | null;
  to: string | null;
}

export interface CellDiff {
  parts: PartChange[];
  wires: WireChange[];
  /** Pins whose connection differs between the two versions. */
  pins: PinChange[];
  /** Simulation settings and the cell name. */
  settings: FieldChange[];
  connectivityChanged: boolean;
  identical: boolean;
  summary: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function show(v: unknown): string {
  if (v === undefined || v === null) return "(not set)";
  if (typeof v === "number") return String(Number(v.toPrecision(9)));
  if (typeof v === "string") return v === "" ? "(empty)" : v;
  if (typeof v === "boolean") return v ? "yes" : "no";
  return JSON.stringify(v);
}

/** Leaf-level differences between two values, objects walked key by key. */
export function fieldChanges(before: unknown, after: unknown, path = ""): FieldChange[] {
  if (isObject(before) || isObject(after)) {
    // A value that changed between an object and a plain value (5 -> {supply}) is one change.
    if ((before !== undefined && !isObject(before)) || (after !== undefined && !isObject(after))) {
      return [{ field: path, from: show(before), to: show(after) }];
    }
    const a = (before ?? {}) as Record<string, unknown>;
    const b = (after ?? {}) as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    return keys.flatMap((k) => fieldChanges(a[k], b[k], path ? `${path}.${k}` : k));
  }
  if (before === after || JSON.stringify(before) === JSON.stringify(after)) return [];
  return [{ field: path, from: show(before), to: show(after) }];
}

const GEOMETRY = new Set(["x", "y", "rot", "flip"]);

function comparePart(before: Part, after: Part): { tags: PartTag[]; fields: FieldChange[] } {
  const tags: PartTag[] = [];
  const fields: FieldChange[] = [];
  if (before.x !== after.x || before.y !== after.y) {
    tags.push("moved");
    fields.push({ field: "position", from: `${before.x}, ${before.y}`, to: `${after.x}, ${after.y}` });
  }
  if (before.rot !== after.rot) {
    tags.push("rotated");
    fields.push({ field: "rotation", from: `${before.rot * 90}°`, to: `${after.rot * 90}°` });
  }
  if (!!before.flip !== !!after.flip) {
    tags.push("mirrored");
    fields.push({ field: "mirrored", from: show(!!before.flip), to: show(!!after.flip) });
  }
  const rest = (p: Part) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== "id" && !GEOMETRY.has(k)));
  for (const f of fieldChanges(rest(before), rest(after))) {
    fields.push(f);
    const tag: PartTag = f.field === "name" ? "renamed" : "values";
    if (!tags.includes(tag)) tags.push(tag);
  }
  return { tags, fields };
}

const sameGeometry = (a: Wire, b: Wire) =>
  (a.x1 === b.x1 && a.y1 === b.y1 && a.x2 === b.x2 && a.y2 === b.y2) || (a.x1 === b.x2 && a.y1 === b.y2 && a.x2 === b.x1 && a.y2 === b.y1);

function compareWires(before: Wire[], after: Wire[]): WireChange[] {
  const old = new Map(before.map((w) => [w.id, w]));
  const out: WireChange[] = [];
  const added: Wire[] = [];
  for (const w of after) {
    const o = old.get(w.id);
    if (!o) added.push(w);
    else if (!sameGeometry(o, w)) out.push({ id: w.id, status: "moved", before: o, after: w });
    old.delete(w.id);
  }
  // A wire that was deleted and drawn again in the same place is not a change.
  const removed = [...old.values()];
  for (const w of added) {
    const twin = removed.findIndex((o) => sameGeometry(o, w));
    if (twin >= 0) removed.splice(twin, 1);
    else out.push({ id: w.id, status: "added", after: w });
  }
  for (const w of removed) out.push({ id: w.id, status: "removed", before: w });
  return out;
}

const netName = (net: Net) => (net.isGround ? "ground" : net.name);
const pinLabel = (p: { part: Part; pin: string }) => `${p.part.name || p.part.kind}.${p.pin}`;

/** What a pin is connected to, in words: the net's name, or the other pins on it. */
function describe(net: Net | undefined, self: string): string {
  if (!net) return "nothing";
  if (net.named) return netName(net);
  const mates = net.pins.filter((p) => `${p.part.id}.${p.pin}` !== self).map(pinLabel).sort();
  return mates.length ? mates.join(", ") : "nothing";
}

function comparePins(a: Connectivity, b: Connectivity): PinChange[] {
  const out: PinChange[] = [];
  const labelOf = (conn: Connectivity, key: string) => {
    const p = conn.byPin.get(key)!.pins.find((x) => `${x.part.id}.${x.pin}` === key)!;
    return { part: p.part.id, label: pinLabel(p) };
  };
  const common = new Set([...a.byPin.keys()].filter((k) => b.byPin.has(k)));
  const mates = (net: Net, self: string) =>
    net.pins.map((p) => `${p.part.id}.${p.pin}`).filter((k) => k !== self && common.has(k)).sort().join("|");
  for (const key of a.byPin.keys()) {
    const na = a.byPin.get(key)!;
    const nb = b.byPin.get(key);
    if (!nb) {
      out.push({ ...labelOf(a, key), from: describe(na, key), to: null });
      continue;
    }
    // Two named nets are the same net when the names agree. Otherwise compare which of the
    // pins present in both versions share the net, so a part added to a net does not make
    // every other pin on that net look rewired.
    const changed = na.named && nb.named ? netName(na) !== netName(nb) : mates(na, key) !== mates(nb, key);
    if (changed) out.push({ ...labelOf(b, key), from: describe(na, key), to: describe(nb, key) });
  }
  for (const key of b.byPin.keys()) {
    if (!a.byPin.has(key)) out.push({ ...labelOf(b, key), from: null, to: describe(b.byPin.get(key), key) });
  }
  return out;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Differences going from `before` to `after`. Each version gets its own environment because
 * the blocks a cell refers to may differ between the two projects.
 */
export function diffCells(before: Cell, after: Cell, envBefore: Env, envAfter: Env = envBefore): CellDiff {
  const old = new Map(before.parts.map((p) => [p.id, p]));
  const parts: PartChange[] = [];
  for (const p of after.parts) {
    const o = old.get(p.id);
    old.delete(p.id);
    if (!o) {
      parts.push({ id: p.id, status: "added", after: p, tags: [], fields: [] });
      continue;
    }
    const c = comparePart(o, p);
    if (c.tags.length) parts.push({ id: p.id, status: "changed", before: o, after: p, ...c });
  }
  for (const o of old.values()) parts.push({ id: o.id, status: "removed", before: o, tags: [], fields: [] });

  const wires = compareWires(before.wires, after.wires);
  const pins = comparePins(connectivity(before, envBefore), connectivity(after, envAfter));
  for (const part of parts) {
    if (part.status === "changed" && pins.some((p) => p.part === part.id)) part.tags.push("rewired");
  }
  // A part that did not move or change can still end up on another net when a wire moved.
  for (const p of after.parts) {
    if (parts.some((x) => x.id === p.id) || !pins.some((x) => x.part === p.id)) continue;
    parts.push({ id: p.id, status: "changed", before: before.parts.find((x) => x.id === p.id), after: p, tags: ["rewired"], fields: [] });
  }

  const settings = [...fieldChanges({ name: before.name }, { name: after.name }), ...fieldChanges(before.sim, after.sim, "sim")];
  const connectivityChanged = pins.length > 0;
  const identical = parts.length === 0 && wires.length === 0 && settings.length === 0 && !connectivityChanged;

  const count = (list: { status: string }[], status: string) => list.filter((x) => x.status === status).length;
  const bits = [
    [count(parts, "changed"), "part", "changed"],
    [count(parts, "added"), "part", "added"],
    [count(parts, "removed"), "part", "removed"],
    [count(wires, "moved"), "wire", "moved"],
    [count(wires, "added"), "wire", "added"],
    [count(wires, "removed"), "wire", "removed"],
    [settings.length, "setting", "changed"],
  ] as const;
  const text = bits.filter(([n]) => n > 0).map(([n, word, verb]) => `${plural(n, word)} ${verb}`);
  const summary = identical ? "No differences" : [...text, connectivityChanged ? "connectivity changed" : "connectivity unchanged"].join(", ");

  return { parts, wires, pins, settings, connectivityChanged, identical, summary };
}

/** Reads a saved cell file; throws a plain-language error when it is not one. */
export function parseCellFile(text: string, fallbackSim: Cell["sim"]): Cell {
  let c: Partial<Cell> & { format?: string };
  try {
    c = JSON.parse(text);
  } catch {
    throw new Error("That file is not a Latchworks schematic (it is not valid JSON).");
  }
  if (typeof c.format !== "string" || !c.format.startsWith("latchworks.cell/") || !Array.isArray(c.parts)) {
    throw new Error("That file is not a Latchworks schematic.");
  }
  return { id: c.id ?? "", name: c.name ?? "", parts: c.parts, wires: c.wires ?? [], sim: { ...fallbackSim, ...c.sim } };
}

// Pure editing operations on a cell. Each returns a new cell; the store wraps them in undo history.

import { cellPorts, partPins, type Env } from "./symbols.ts";
import { cleanName, uid, type Cell, type Part, type Wire } from "./types.ts";
import { insideWire, isHorizontal, isVertical, normalizeWires, onWire, orthoLink, pointKey, stretchWire, type Pt } from "./wire-edit.ts";

const PREFIX: Partial<Record<Part["kind"], string>> = {
  device: "M",
  vsource: "V",
  isource: "I",
  res: "R",
  cap: "C",
  ind: "L",
  vcvs: "E",
  vccs: "G",
  ccvs: "H",
  cccs: "F",
  bsource: "B",
  vswitch: "S",
  iprobe: "IP",
  port: "P",
  opamp: "U",
  tline: "T",
  balun: "K",
  sparam: "SP",
  mutual: "K",
  verilog: "VL",
  extsubckt: "X",
  block: "X",
};

/** `letters` overrides the usual first letter(s), e.g. "Q" for a bipolar transistor. */
export function nextName(cell: Cell, kind: Part["kind"], dir?: Part["dir"], letters?: string): string {
  const taken = new Set(cell.parts.map((p) => p.name.toLowerCase()));
  if (kind === "pin") {
    const pool =
      dir === "out"
        ? ["y", "z", "q"]
        : dir === "inout"
          ? ["io", "io1", "io2"]
          : dir === "power"
            ? ["vdd", "avdd", "dvdd"]
            : dir === "ground"
              ? ["vss", "avss", "dvss"]
              : ["a", "b", "c", "d", "e"];
    const free = pool.find((n) => !taken.has(n));
    if (free) return free;
    const base = dir ?? "in";
    for (let i = 1; ; i++) if (!taken.has(`${base}${i}`)) return `${base}${i}`;
  }
  if (kind === "label") {
    for (let i = 1; ; i++) if (!taken.has(`net${i}`)) return `net${i}`;
  }
  const prefix = letters || (PREFIX[kind] ?? "");
  if (!prefix) return "";
  for (let i = 1; ; i++) if (!taken.has(`${prefix}${i}`.toLowerCase())) return `${prefix}${i}`;
}

/** A name such as "R?" asks for the next free name that starts with those letters (R1, R2, ...). */
export function addPart(cell: Cell, proto: Omit<Part, "id" | "name"> & { name?: string }): { cell: Cell; part: Part } {
  const letters = proto.name && /^[A-Za-z]+\?$/.test(proto.name) ? proto.name.slice(0, -1) : undefined;
  const part: Part = { ...proto, id: uid("p"), name: letters ? nextName(cell, proto.kind, proto.dir, letters) : proto.name || nextName(cell, proto.kind, proto.dir) };
  return { cell: { ...cell, parts: [...cell.parts, part] }, part };
}

const zero = (w: Pick<Wire, "x1" | "y1" | "x2" | "y2">) => w.x1 === w.x2 && w.y1 === w.y2;

export { normalizeWires, splitWireUnderPart, type NormalizeOptions } from "./wire-edit.ts";

/** "Is a pin here?", working the pins out only when first asked. */
function pinTest(parts: readonly Part[], env: Env): (x: number, y: number) => boolean {
  let set: Set<string> | null = null;
  return (x, y) => {
    if (!set) {
      set = new Set();
      for (const p of parts) for (const q of partPins(p, env)) set.add(pointKey(q.x, q.y));
    }
    return set.has(pointKey(x, y));
  };
}

/**
 * Adds wire segments, dropping empty ones and exact duplicates. A segment that overlaps a wire
 * already drawn is trimmed to the part that is new; with `env`, a new segment that continues a
 * wire in a straight line through a free point becomes part of it.
 */
export function addWires(cell: Cell, segs: Omit<Wire, "id">[], env?: Env): Cell {
  const same = (a: Omit<Wire, "id">, b: Omit<Wire, "id">) =>
    (a.x1 === b.x1 && a.y1 === b.y1 && a.x2 === b.x2 && a.y2 === b.y2) || (a.x1 === b.x2 && a.y1 === b.y2 && a.x2 === b.x1 && a.y2 === b.y1);
  const wires = [...cell.wires];
  const added: string[] = [];
  for (const s of segs) {
    if (zero(s) || wires.some((w) => same(w, s))) continue;
    const w = { ...s, id: uid("w") };
    wires.push(w);
    added.push(w.id);
  }
  if (added.length === 0) return wires.length === cell.wires.length ? cell : { ...cell, wires };
  // Without the symbols the pins are unknown, so nothing is joined, only trimmed.
  return { ...cell, wires: normalizeWires(wires, { dirty: added, keep: env ? pinTest(cell.parts, env) : undefined, join: !!env }) };
}

/** Rebuilds the wires after some of their ends moved: `to(x, y)` is where a point went, or null. */
function stretchEnds(wires: readonly Wire[], to: (x: number, y: number) => Pt | null, dirty: Set<string>): Wire[] {
  const out: Wire[] = [];
  for (const w of wires) {
    const a = to(w.x1, w.y1);
    const b = to(w.x2, w.y2);
    if (!a && !b) {
      out.push(w);
      continue;
    }
    dirty.add(w.id);
    if (a && b && a.x - w.x1 === b.x - w.x2 && a.y - w.y1 === b.y - w.y2) {
      out.push({ ...w, x1: a.x, y1: a.y, x2: b.x, y2: b.y });
      continue;
    }
    // The end that stays put (or the first end, when both moved) keeps the wire's direction.
    const fixed = a && !b ? { x: w.x2, y: w.y2 } : a ?? { x: w.x1, y: w.y1 };
    const moved = a && !b ? a : b ?? { x: w.x2, y: w.y2 };
    for (const piece of stretchWire(w, fixed, moved)) {
      dirty.add(piece.id);
      out.push(piece);
    }
  }
  return out;
}

export interface MoveOptions {
  /** Move only what is selected: no wire follows it and nothing is kept attached (Alt+drag). */
  detach?: boolean;
}

/**
 * Moves parts and wires. Wires attached to a moved pin or wire stretch and stay orthogonal; a
 * wire tapping into a moved wire follows it; a net label on a moved wire rides along; a moved
 * wire that tapped into a wire left in place stays joined to it (sliding along it, or with a stub);
 * a pin left in place on a moved wire gets a stub. `detach` moves the selection alone.
 */
export function moveSelection(cell: Cell, env: Env, partIds: string[], wireIds: string[], dx: number, dy: number, opts: MoveOptions = {}): Cell {
  if (dx === 0 && dy === 0) return cell;
  const moving = new Set(partIds);
  const movingWires = new Set(wireIds);
  const shift = (p: Pt): Pt => ({ x: p.x + dx, y: p.y + dy });
  const movedWires = cell.wires.filter((w) => movingWires.has(w.id));

  if (opts.detach) {
    const parts = cell.parts.map((p) => (moving.has(p.id) ? { ...p, x: p.x + dx, y: p.y + dy } : p));
    const wires = cell.wires.map((w) => (movingWires.has(w.id) ? { ...w, x1: w.x1 + dx, y1: w.y1 + dy, x2: w.x2 + dx, y2: w.y2 + dy } : w));
    return { ...cell, parts, wires: normalizeWires(wires, { keep: pinTest(parts, env), dirty: wireIds, prefer: wireIds }) };
  }

  const stationaryWires = movedWires.length ? cell.wires.filter((w) => !movingWires.has(w.id)) : [];
  const onMoved = (x: number, y: number) => movedWires.some((w) => onWire(w, x, y));
  const pinCache = new Map<string, Pt[]>();
  const pinsOf = (p: Part): Pt[] => {
    let pins = pinCache.get(p.id);
    if (!pins) pinCache.set(p.id, (pins = partPins(p, env)));
    return pins;
  };

  // Net labels sitting on a moved wire ride along, unless they also sit on a wire or pin left in place.
  if (movedWires.length) {
    for (const part of cell.parts) {
      if (part.kind !== "label" || moving.has(part.id)) continue;
      const at = pinsOf(part)[0] ?? { x: part.x, y: part.y };
      if (!onMoved(at.x, at.y)) continue;
      if (stationaryWires.some((w) => insideWire(w, at.x, at.y))) continue;
      const pinned = cell.parts.some((o) => o.id !== part.id && !moving.has(o.id) && o.kind !== "label" && pinsOf(o).some((q) => q.x === at.x && q.y === at.y));
      if (!pinned) moving.add(part.id);
    }
  }

  // Points that move with the selection: moved pins, moved wires' ends, and the ends of wires
  // tapping into a moved wire.
  const anchors = new Set<string>();
  for (const part of cell.parts) if (moving.has(part.id)) for (const p of pinsOf(part)) anchors.add(pointKey(p.x, p.y));
  for (const w of movedWires) {
    anchors.add(pointKey(w.x1, w.y1));
    anchors.add(pointKey(w.x2, w.y2));
  }
  for (const w of stationaryWires) {
    for (const [x, y] of [[w.x1, w.y1], [w.x2, w.y2]]) if (movedWires.some((m) => insideWire(m, x, y))) anchors.add(pointKey(x, y));
  }

  const dirty = new Set<string>(wireIds);
  const parts = cell.parts.map((p) => (moving.has(p.id) ? { ...p, x: p.x + dx, y: p.y + dy } : p));
  const to = (x: number, y: number) => (anchors.has(pointKey(x, y)) ? shift({ x, y }) : null);
  let wires: Wire[] = [];
  const stretched: Wire[] = [];
  for (const w of cell.wires) {
    if (movingWires.has(w.id)) wires.push({ ...w, x1: w.x1 + dx, y1: w.y1 + dy, x2: w.x2 + dx, y2: w.y2 + dy });
    else if (anchors.has(pointKey(w.x1, w.y1)) || anchors.has(pointKey(w.x2, w.y2))) {
      stretched.push(w);
      wires.push(...stretchEnds([w], to, dirty));
    } else wires.push(w);
  }
  const extra: Omit<Wire, "id">[] = [];

  // A moved wire's end that tapped into a wire left in place (a T junction) stays on it: it
  // slides along it, the wire grows when the tap passes its end, and a stub bridges any gap.
  const bent = new Set(stretched.map((w) => w.id));
  const untouched = movedWires.length ? stationaryWires.filter((w) => !bent.has(w.id)) : [];
  for (const m of movedWires) {
    for (const [x, y] of [[m.x1, m.y1], [m.x2, m.y2]]) {
      const trunk = untouched.find((s) => insideWire(s, x, y) && ((isHorizontal(s) && !isHorizontal(m)) || (isVertical(s) && !isVertical(m))));
      if (!trunk) continue;
      const e = shift({ x, y });
      const t = isHorizontal(trunk) ? { x: e.x, y: trunk.y1 } : { x: trunk.x1, y: e.y };
      extra.push(...orthoLink(e, t, true));
      const lo = isHorizontal(trunk) ? Math.min(trunk.x1, trunk.x2) : Math.min(trunk.y1, trunk.y2);
      const hi = isHorizontal(trunk) ? Math.max(trunk.x1, trunk.x2) : Math.max(trunk.y1, trunk.y2);
      const along = isHorizontal(trunk) ? t.x : t.y;
      const end = along < lo ? lo : along > hi ? hi : null;
      if (end !== null) extra.push(isHorizontal(trunk) ? { x1: end, y1: t.y, x2: t.x, y2: t.y } : { x1: t.x, y1: end, x2: t.x, y2: t.y });
    }
  }

  // A pin left in place on a moved wire keeps a stub to it, unless a wire still reaches it.
  const held: { p: Pt; m: Wire }[] = [];
  for (const part of movedWires.length ? cell.parts : []) {
    if (moving.has(part.id)) continue;
    for (const p of pinsOf(part)) {
      const m = movedWires.find((w) => onWire(w, p.x, p.y));
      if (m) held.push({ p, m });
    }
  }
  for (const { p, m } of held) {
    if (wires.some((w) => onWire(w, p.x, p.y)) || extra.some((w) => onWire(w, p.x, p.y))) continue;
    extra.push(...orthoLink(p, shift(p), !isVertical(m)));
  }

  for (const s of extra) {
    if (zero(s)) continue;
    const w = { ...s, id: uid("w") };
    dirty.add(w.id);
    wires.push(w);
  }
  const pinAt = pinTest(parts, env);
  wires = normalizeWires(wires, { keep: pinAt, dirty, prefer: wireIds });
  return { ...cell, parts, wires };
}

/**
 * Drags one end of a wire to (nx, ny), keeping it orthogonal: it grows or shrinks along its own
 * line, or turns an L corner. Where the end is a corner or junction of wires (and no pin), every
 * wire meeting there follows it, so nothing comes apart; on a pin the wire alone leaves it.
 */
export function moveWireEndpoint(cell: Cell, env: Env, wireId: string, end: "start" | "end", nx: number, ny: number): Cell {
  const wire = cell.wires.find((w) => w.id === wireId);
  if (!wire) return cell;
  const e = end === "start" ? { x: wire.x1, y: wire.y1 } : { x: wire.x2, y: wire.y2 };
  if (e.x === nx && e.y === ny) return cell;
  const pins = pinTest(cell.parts, env);
  const onPin = pins(e.x, e.y);
  const dirty = new Set<string>([wireId]);
  const target = { x: nx, y: ny };
  const at = cell.wires.filter((w) => (w.x1 === e.x && w.y1 === e.y) || (w.x2 === e.x && w.y2 === e.y));
  const through = cell.wires.some((w) => insideWire(w, e.x, e.y));
  if (!onPin && !through && at.length === 2) {
    const h = at.find(isHorizontal);
    const v = at.find(isVertical);
    if (h && v) return moveCorner(cell, pins, h, v, e, target);
  }
  const out: Wire[] = [];
  for (const w of cell.wires) {
    if (w.id !== wireId && onPin) {
      out.push(w);
      continue;
    }
    if (w.id === wireId) {
      const atStart = end === "start";
      out.push(...stretchEnds([w], (x, y) => ((atStart ? x === w.x1 && y === w.y1 : x === w.x2 && y === w.y2) ? target : null), dirty));
    } else out.push(...stretchEnds([w], (x, y) => (x === e.x && y === e.y ? target : null), dirty));
  }
  return { ...cell, wires: normalizeWires(out, { keep: pins, dirty, prefer: [wireId] }) };
}

/**
 * Moves the corner `e` where horizontal `h` and vertical `v` meet to `c`: `h` slides to `c`'s row
 * and `v` to its column. A far end attached to something (a pin, another wire) stays where it is
 * and gets a stub to its slid wire; a free far end simply goes along.
 */
function moveCorner(cell: Cell, pins: (x: number, y: number) => boolean, h: Wire, v: Wire, e: Pt, c: Pt): Cell {
  const far = (w: Wire) => (w.x1 === e.x && w.y1 === e.y ? { x: w.x2, y: w.y2 } : { x: w.x1, y: w.y1 });
  const attached = (f: Pt) => pins(f.x, f.y) || cell.wires.some((w) => w.id !== h.id && w.id !== v.id && onWire(w, f.x, f.y));
  const fh = far(h);
  const fv = far(v);
  const h2 = { ...h, x1: fh.x, y1: c.y, x2: c.x, y2: c.y };
  const v2 = { ...v, x1: c.x, y1: fv.y, x2: c.x, y2: c.y };
  const extra: Wire[] = [];
  if (attached(fh) && fh.y !== c.y) extra.push({ id: uid("w"), x1: fh.x, y1: fh.y, x2: fh.x, y2: c.y });
  if (attached(fv) && fv.x !== c.x) extra.push({ id: uid("w"), x1: fv.x, y1: fv.y, x2: c.x, y2: fv.y });
  const wires = [...cell.wires.map((w) => (w.id === h.id ? h2 : w.id === v.id ? v2 : w)), ...extra];
  return { ...cell, wires: normalizeWires(wires, { keep: pins, dirty: [h.id, v.id, ...extra.map((w) => w.id)], prefer: [h.id, v.id] }) };
}

export function removeSelection(cell: Cell, partIds: string[], wireIds: string[]): Cell {
  const p = new Set(partIds);
  const w = new Set(wireIds);
  return { ...cell, parts: cell.parts.filter((x) => !p.has(x.id)), wires: cell.wires.filter((x) => !w.has(x.id)) };
}

/**
 * Rotates the selected parts a quarter turn about their common centre (or mirrors them). With
 * `env`, a wire ending on a turned pin follows it, stretched orthogonally to the pin's new place
 * (not where another pin left in place holds it).
 */
export function transformSelection(cell: Cell, partIds: string[], op: "rotate" | "flip", env?: Env): Cell {
  const ids = new Set(partIds);
  const sel = cell.parts.filter((p) => ids.has(p.id));
  if (sel.length === 0) return cell;
  const cx = Math.round(sel.reduce((s, p) => s + p.x, 0) / sel.length / 10) * 10;
  const cy = Math.round(sel.reduce((s, p) => s + p.y, 0) / sel.length / 10) * 10;
  const parts = cell.parts.map((p) => {
    if (!ids.has(p.id)) return p;
    if (op === "rotate") {
      return { ...p, x: cx - (p.y - cy), y: cy + (p.x - cx), rot: ((p.rot + 1) % 4) as Part["rot"] };
    }
    // Mirror left/right on the sheet: for a part turned sideways that is a flip plus a half turn.
    const odd = p.rot % 2 === 1;
    return { ...p, x: cx - (p.x - cx), flip: !p.flip, rot: (odd ? (p.rot + 2) % 4 : p.rot) as Part["rot"] };
  });
  if (!env) return { ...cell, parts };
  const held = new Set<string>();
  for (const p of cell.parts) if (!ids.has(p.id)) for (const q of partPins(p, env)) held.add(pointKey(q.x, q.y));
  const moves = new Map<string, Pt>();
  cell.parts.forEach((p, i) => {
    if (!ids.has(p.id)) return;
    const after = new Map(partPins(parts[i], env).map((q) => [q.name, q]));
    for (const q of partPins(p, env)) {
      const k = pointKey(q.x, q.y);
      const n = after.get(q.name);
      if (n && !held.has(k) && !moves.has(k) && (n.x !== q.x || n.y !== q.y)) moves.set(k, { x: n.x, y: n.y });
    }
  });
  if (moves.size === 0) return { ...cell, parts };
  const dirty = new Set<string>();
  const wires = stretchEnds(cell.wires, (x, y) => moves.get(pointKey(x, y)) ?? null, dirty);
  return { ...cell, parts, wires: normalizeWires(wires, { keep: pinTest(parts, env), dirty }) };
}

export function updatePart(cell: Cell, id: string, patch: Partial<Part>): Cell {
  return { ...cell, parts: cell.parts.map((p) => (p.id === id ? { ...p, ...patch, name: patch.name !== undefined && (p.kind === "pin" || p.kind === "label") ? cleanName(patch.name) : patch.name ?? p.name } : p)) };
}

export interface Clip {
  parts: Part[];
  wires: Wire[];
}

export function copySelection(cell: Cell, partIds: string[], wireIds: string[]): Clip {
  const p = new Set(partIds);
  const w = new Set(wireIds);
  return { parts: cell.parts.filter((x) => p.has(x.id)), wires: cell.wires.filter((x) => w.has(x.id)) };
}

export function paste(cell: Cell, clip: Clip, dx: number, dy: number): { cell: Cell; parts: string[]; wires: string[] } {
  let next = cell;
  const parts: string[] = [];
  for (const src of clip.parts) {
    const keepName = src.kind === "label" || src.kind === "gnd" || src.kind === "vdd";
    // A copy keeps the letters of the original's name (Q1 -> Q2) and takes the next free number.
    const numbered = /^[A-Za-z]+\d+$/.test(src.name) && src.kind !== "pin";
    const r = addPart(next, { ...src, x: src.x + dx, y: src.y + dy, name: keepName ? src.name : numbered ? src.name.replace(/\d+$/, "?") : undefined });
    next = r.cell;
    parts.push(r.part.id);
  }
  const wires = clip.wires.map((w) => ({ ...w, id: uid("w"), x1: w.x1 + dx, y1: w.y1 + dy, x2: w.x2 + dx, y2: w.y2 + dy }));
  next = { ...next, wires: [...next.wires, ...wires] };
  return { cell: next, parts, wires: wires.map((w) => w.id) };
}

/** True when `candidate` could be placed inside `host` without the host containing itself. */
export function canUseAsBlock(host: Cell, candidate: Cell, env: Env): boolean {
  if (candidate.id === host.id || cellPorts(candidate).length === 0) return false;
  const seen = new Set<string>();
  const walk = (c: Cell): boolean => {
    if (c.id === host.id) return false;
    if (seen.has(c.id)) return true;
    seen.add(c.id);
    return c.parts.every((p) => {
      if (p.kind !== "block") return true;
      const child = env.project.cells.find((x) => x.id === p.cell);
      return child ? walk(child) : true;
    });
  };
  return walk(candidate);
}

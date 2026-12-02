// Pure editing operations on a cell. Each returns a new cell; the store wraps them in undo history.

import { cellPorts, partPins, type Env } from "./symbols.ts";
import { cleanName, uid, type Cell, type Part, type Wire } from "./types.ts";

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

const zero = (w: Wire) => w.x1 === w.x2 && w.y1 === w.y2;

/** Adds wire segments, dropping empty ones and exact duplicates. */
export function addWires(cell: Cell, segs: Omit<Wire, "id">[]): Cell {
  const same = (a: Omit<Wire, "id">, b: Omit<Wire, "id">) =>
    (a.x1 === b.x1 && a.y1 === b.y1 && a.x2 === b.x2 && a.y2 === b.y2) || (a.x1 === b.x2 && a.y1 === b.y2 && a.x2 === b.x1 && a.y2 === b.y1);
  const wires = [...cell.wires];
  for (const s of segs) {
    if (zero(s as Wire) || wires.some((w) => same(w, s))) continue;
    wires.push({ ...s, id: uid("w") });
  }
  return { ...cell, wires };
}

/** Moves parts and wires; wires attached to a moved pin stretch and stay orthogonal. */
export function moveSelection(cell: Cell, env: Env, partIds: string[], wireIds: string[], dx: number, dy: number): Cell {
  if (dx === 0 && dy === 0) return cell;
  const moving = new Set(partIds);
  const movingWires = new Set(wireIds);
  const anchors = new Set<string>();
  for (const part of cell.parts) {
    if (moving.has(part.id)) for (const p of partPins(part, env)) anchors.add(`${p.x},${p.y}`);
  }
  for (const w of cell.wires) {
    if (movingWires.has(w.id)) {
      anchors.add(`${w.x1},${w.y1}`);
      anchors.add(`${w.x2},${w.y2}`);
    }
  }
  const parts = cell.parts.map((p) => (moving.has(p.id) ? { ...p, x: p.x + dx, y: p.y + dy } : p));
  const wires: Wire[] = [];
  for (const w of cell.wires) {
    const a = movingWires.has(w.id) || anchors.has(`${w.x1},${w.y1}`);
    const b = movingWires.has(w.id) || anchors.has(`${w.x2},${w.y2}`);
    if (a && b) wires.push({ ...w, x1: w.x1 + dx, y1: w.y1 + dy, x2: w.x2 + dx, y2: w.y2 + dy });
    else if (!a && !b) wires.push(w);
    else {
      // One end follows the part; keep the fixed end where it is and add a corner if needed.
      const fixed = a ? { x: w.x2, y: w.y2 } : { x: w.x1, y: w.y1 };
      const moved = a ? { x: w.x1 + dx, y: w.y1 + dy } : { x: w.x2 + dx, y: w.y2 + dy };
      if (fixed.x === moved.x || fixed.y === moved.y) {
        wires.push({ ...w, x1: fixed.x, y1: fixed.y, x2: moved.x, y2: moved.y });
      } else {
        const horizontal = w.y1 === w.y2;
        const corner = horizontal ? { x: moved.x, y: fixed.y } : { x: fixed.x, y: moved.y };
        wires.push({ ...w, x1: fixed.x, y1: fixed.y, x2: corner.x, y2: corner.y });
        wires.push({ id: uid("w"), x1: corner.x, y1: corner.y, x2: moved.x, y2: moved.y });
      }
    }
  }
  return { ...cell, parts, wires: wires.filter((w) => !zero(w)) };
}

export function removeSelection(cell: Cell, partIds: string[], wireIds: string[]): Cell {
  const p = new Set(partIds);
  const w = new Set(wireIds);
  return { ...cell, parts: cell.parts.filter((x) => !p.has(x.id)), wires: cell.wires.filter((x) => !w.has(x.id)) };
}

/** Rotates the selected parts a quarter turn about their common centre (or mirrors them). */
export function transformSelection(cell: Cell, partIds: string[], op: "rotate" | "flip"): Cell {
  const ids = new Set(partIds);
  const sel = cell.parts.filter((p) => ids.has(p.id));
  if (sel.length === 0) return cell;
  const cx = Math.round(sel.reduce((s, p) => s + p.x, 0) / sel.length / 10) * 10;
  const cy = Math.round(sel.reduce((s, p) => s + p.y, 0) / sel.length / 10) * 10;
  return {
    ...cell,
    parts: cell.parts.map((p) => {
      if (!ids.has(p.id)) return p;
      if (op === "rotate") {
        return { ...p, x: cx - (p.y - cy), y: cy + (p.x - cx), rot: ((p.rot + 1) % 4) as Part["rot"] };
      }
      // Mirror left/right on the sheet: for a part turned sideways that is a flip plus a half turn.
      const odd = p.rot % 2 === 1;
      return { ...p, x: cx - (p.x - cx), flip: !p.flip, rot: (odd ? (p.rot + 2) % 4 : p.rot) as Part["rot"] };
    }),
  };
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

// Wire geometry for editing: the cleanup pass every wire edit ends with (`normalizeWires`) and the
// orthogonal stretch that keeps a wire attached when one of its ends moves. Pure; `edit.ts` builds
// moving, endpoint dragging and rotating on it.

import { partPins, type Env } from "./symbols.ts";
import { isElectrical, uid, type Cell, type Part, type Wire } from "./types.ts";

export interface Pt {
  x: number;
  y: number;
}

type Seg = Pick<Wire, "x1" | "y1" | "x2" | "y2">;

export const pointKey = (x: number, y: number) => `${x},${y}`;
export const isZeroWire = (w: Seg) => w.x1 === w.x2 && w.y1 === w.y2;
export const isHorizontal = (w: Seg) => w.y1 === w.y2 && w.x1 !== w.x2;
export const isVertical = (w: Seg) => w.x1 === w.x2 && w.y1 !== w.y2;

/** True when (x, y) lies on the segment, ends included (exact, for any direction). */
export function onWire(w: Seg, x: number, y: number): boolean {
  if (x < Math.min(w.x1, w.x2) || x > Math.max(w.x1, w.x2) || y < Math.min(w.y1, w.y2) || y > Math.max(w.y1, w.y2)) return false;
  return (w.x2 - w.x1) * (y - w.y1) === (w.y2 - w.y1) * (x - w.x1);
}

/** True when (x, y) lies on the segment but is neither of its ends. */
export function insideWire(w: Seg, x: number, y: number): boolean {
  return onWire(w, x, y) && !(x === w.x1 && y === w.y1) && !(x === w.x2 && y === w.y2);
}

/**
 * The wire `w` with its ends at `a` and `b`, kept orthogonal: one segment when they line up, else
 * an L whose first leg leaves `a` (the end that stays put, or the first end when both move) in the
 * wire's own direction. The first segment keeps `w`'s id.
 */
export function stretchWire(w: Wire, a: Pt, b: Pt): Wire[] {
  if (a.x === b.x || a.y === b.y) return [{ ...w, x1: a.x, y1: a.y, x2: b.x, y2: b.y }];
  const corner = isVertical(w) ? { x: a.x, y: b.y } : { x: b.x, y: a.y };
  return [
    { ...w, x1: a.x, y1: a.y, x2: corner.x, y2: corner.y },
    { id: uid("w"), x1: corner.x, y1: corner.y, x2: b.x, y2: b.y },
  ];
}

/** Orthogonal segments from `a` to `b`: one when they line up, else an L turning at `corner`'s choice. */
export function orthoLink(a: Pt, b: Pt, horizontalFirst: boolean): Omit<Wire, "id">[] {
  if (a.x === b.x && a.y === b.y) return [];
  if (a.x === b.x || a.y === b.y) return [{ x1: a.x, y1: a.y, x2: b.x, y2: b.y }];
  const c = horizontalFirst ? { x: b.x, y: a.y } : { x: a.x, y: b.y };
  return [
    { x1: a.x, y1: a.y, x2: c.x, y2: c.y },
    { x1: c.x, y1: c.y, x2: b.x, y2: b.y },
  ];
}

export interface NormalizeOptions {
  /** Points a wire must not be merged across: pins (a label's, a device's), or a test for one. */
  keep?: Iterable<Pt> | ((x: number, y: number) => boolean);
  /** The wires the edit changed or added; only they are trimmed or merged. Default: every wire. */
  dirty?: Iterable<string>;
  /** Ids to keep when two wires become one (the selection), before unchanged and longer ones. */
  prefer?: Iterable<string>;
  /** Join colinear wires that meet end to end (default true). Off when the pins are not known. */
  join?: boolean;
}

const len = (w: Seg) => Math.abs(w.x2 - w.x1) + Math.abs(w.y2 - w.y1);

/** The line an orthogonal wire runs along, and its span on it (lo < hi). */
function lineOf(w: Seg): { key: string; lo: number; hi: number } | null {
  if (isHorizontal(w)) return { key: `h${w.y1}`, lo: Math.min(w.x1, w.x2), hi: Math.max(w.x1, w.x2) };
  if (isVertical(w)) return { key: `v${w.x1}`, lo: Math.min(w.y1, w.y2), hi: Math.max(w.y1, w.y2) };
  return null;
}

/** [lo, hi] less the union of `cover`, as sorted pieces. */
function subtract(lo: number, hi: number, cover: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  let at = lo;
  for (const [a, b] of [...cover].sort((p, q) => p[0] - q[0])) {
    if (b <= at || a >= hi) continue;
    if (a > at) out.push([at, a]);
    at = Math.max(at, b);
    if (at >= hi) break;
  }
  if (at < hi) out.push([at, hi]);
  return out;
}

/** A piece [a, b] of wire `w`'s line, running the same way as `w`. */
function piece(w: Wire, a: number, b: number, id: string): Wire {
  const forward = isHorizontal(w) ? w.x2 > w.x1 : w.y2 > w.y1;
  const [s, e] = forward ? [a, b] : [b, a];
  return isHorizontal(w) ? { ...w, id, x1: s, x2: e } : { ...w, id, y1: s, y2: e };
}

/**
 * Cleans wires up after an edit, without changing what connects to what:
 * - drops zero-length wires;
 * - trims each changed wire to the part of it no other wire on its line already covers, so
 *   duplicates, overlaps and backtracks disappear (the covered stretch stays covered);
 * - joins two colinear wires that meet end to end when nothing else is at that point: no pin
 *   (`keep`), no third wire end and no wire passing through (that would be a junction).
 * Unchanged wires keep their ids and objects; a trimmed or joined wire keeps one of its ids.
 */
export function normalizeWires(wires: readonly Wire[], opts: NormalizeOptions = {}): Wire[] {
  let keep: (x: number, y: number) => boolean;
  if (typeof opts.keep === "function") keep = opts.keep;
  else {
    const set = new Set<string>();
    for (const p of opts.keep ?? []) set.add(pointKey(p.x, p.y));
    keep = (x, y) => set.has(pointKey(x, y));
  }
  const prefer = new Set(opts.prefer ?? []);
  const join = opts.join !== false;
  if (!opts.dirty) return normalizeList(wires.filter((w) => !isZeroWire(w)), null, keep, prefer, join);
  // Only the rows and columns the changed wires touch can change: work on the wires there, and
  // widen that when a trimmed or joined wire reaches a new row or column.
  const dirty = new Set(opts.dirty);
  const rows = new Set<number>();
  const cols = new Set<number>();
  const reach = (ws: readonly Wire[]) => {
    let grew = false;
    for (const w of ws) {
      if (!dirty.has(w.id)) continue;
      for (const y of [w.y1, w.y2]) if (!rows.has(y)) rows.add(y), (grew = true);
      for (const x of [w.x1, w.x2]) if (!cols.has(x)) cols.add(x), (grew = true);
    }
    return grew;
  };
  let current: readonly Wire[] = wires;
  let zeros = false;
  let grew = reach(wires);
  for (let round = 0; grew && round < 16; round++) {
    const scoped: Wire[] = [];
    const picked = new Set<number>();
    current.forEach((w, i) => {
      if (isZeroWire(w)) return void (zeros = true);
      if (isHorizontal(w) ? rows.has(w.y1) : isVertical(w) ? cols.has(w.x1) : true) {
        scoped.push(w);
        picked.add(i);
      }
    });
    const done = normalizeList(scoped, dirty, keep, prefer, join, current);
    if (done.length === scoped.length && done.every((w, i) => w === scoped[i])) break;
    // The cleaned wires go where the first of them was; everything else keeps its place.
    const next: Wire[] = [];
    let placed = false;
    current.forEach((w, i) => {
      if (!picked.has(i)) return void next.push(w);
      if (!placed) next.push(...done), (placed = true);
    });
    current = next;
    grew = reach(done);
  }
  return zeros || current === wires ? current.filter((w) => !isZeroWire(w)) : (current as Wire[]);
}

/** `normalizeWires` on a list that holds every wire that matters to it; `dirty` (null: all) grows with joined and cut wires. `all` (when scoped) is the full cell's wire list so multi-hop joins never cross a perpendicular wire or T-junction outside the initial scope. */
function normalizeList(list: Wire[], dirtySet: Set<string> | null, keep: (x: number, y: number) => boolean, prefer: Set<string>, join: boolean, all?: readonly Wire[]): Wire[] {
  const isDirty = (id: string) => !dirtySet || dirtySet.has(id);

  // Lazy index of wires outside `list`, built only when a colinear join is considered.
  let outsideIdx: { horizByY: Map<number, Wire[]>; vertByX: Map<number, Wire[]>; diag: Wire[] } | null = null;
  const blockedOutside = (x: number, y: number): boolean => {
    if (!all) return false;
    if (!outsideIdx) {
      const inList = new Set(list);
      const horizByY = new Map<number, Wire[]>();
      const vertByX = new Map<number, Wire[]>();
      const diag: Wire[] = [];
      for (const w of all) {
        if (inList.has(w) || isZeroWire(w)) continue;
        if (isHorizontal(w)) {
          let r = horizByY.get(w.y1);
          if (!r) horizByY.set(w.y1, (r = []));
          r.push(w);
        } else if (isVertical(w)) {
          let r = vertByX.get(w.x1);
          if (!r) vertByX.set(w.x1, (r = []));
          r.push(w);
        } else {
          diag.push(w);
        }
      }
      outsideIdx = { horizByY, vertByX, diag };
    }
    const hs = outsideIdx.horizByY.get(y);
    if (hs && hs.some((w) => onWire(w, x, y))) return true;
    const vs = outsideIdx.vertByX.get(x);
    if (vs && vs.some((w) => onWire(w, x, y))) return true;
    return outsideIdx.diag.some((w) => onWire(w, x, y));
  };

  // 2. Overlaps: unchanged wires stand; each changed wire is cut to what is not covered yet,
  //    preferred and longer wires first so they keep their whole length.
  const cover = new Map<string, [number, number][]>();
  const cov = (key: string) => {
    let c = cover.get(key);
    if (!c) cover.set(key, (c = []));
    return c;
  };
  for (const w of list) {
    const l = lineOf(w);
    if (l && !isDirty(w.id)) cov(l.key).push([l.lo, l.hi]);
  }
  const order = list
    .map((w, i) => ({ w, i }))
    .filter(({ w }) => isDirty(w.id) && lineOf(w))
    .sort((a, b) => Number(prefer.has(b.w.id)) - Number(prefer.has(a.w.id)) || len(b.w) - len(a.w) || a.i - b.i);
  const replaced = new Map<number, Wire[]>();
  for (const { w, i } of order) {
    const l = lineOf(w)!;
    const c = cov(l.key);
    const pieces = subtract(l.lo, l.hi, c);
    c.push([l.lo, l.hi]);
    if (pieces.length === 1 && pieces[0][0] === l.lo && pieces[0][1] === l.hi) continue;
    replaced.set(
      i,
      pieces.map(([a, b], k) => {
        const id = k === 0 ? w.id : uid("w");
        dirtySet?.add(id);
        return piece(w, a, b, id);
      }),
    );
  }
  let out: Wire[] = [];
  list.forEach((w, i) => {
    const r = replaced.get(i);
    if (r) out.push(...r);
    else out.push(w);
  });

  // 3. Join colinear wires end to end at free points, one join at a time.
  const rank = (w: Wire) => (prefer.has(w.id) ? 2 : 0) + (isDirty(w.id) ? 0 : 1);
  for (let guard = join ? out.length : 0; guard > 0; guard--) {
    const ends = new Map<string, { i: number; end: 1 | 2 }[]>();
    for (let i = 0; i < out.length; i++) {
      const w = out[i];
      for (const end of [1, 2] as const) {
        const k = end === 1 ? pointKey(w.x1, w.y1) : pointKey(w.x2, w.y2);
        const at = ends.get(k);
        if (at) at.push({ i, end });
        else ends.set(k, [{ i, end }]);
      }
    }
    const rows = new Map<string, Wire[]>();
    for (const w of out) {
      const l = lineOf(w);
      if (!l) continue;
      const r = rows.get(l.key);
      if (r) r.push(w);
      else rows.set(l.key, [w]);
    }
    let merged = false;
    for (const [k, at] of ends) {
      if (at.length !== 2) continue;
      const [p, q] = at;
      if (p.i === q.i) continue;
      const a = out[p.i];
      const b = out[q.i];
      const la = lineOf(a);
      const lb = lineOf(b);
      if (!la || !lb || la.key !== lb.key) continue;
      if (!isDirty(a.id) && !isDirty(b.id)) continue;
      const [x, y] = k.split(",").map(Number);
      if (keep(x, y)) continue;
      // They must lie on either side of the point, and nothing may pass through it.
      if (!(la.hi === lb.lo || lb.hi === la.lo)) continue;
      const crossKeys = isHorizontal(a) ? [`v${x}`] : [`h${y}`];
      if (crossKeys.some((ck) => (rows.get(ck) ?? []).some((w) => onWire(w, x, y)))) continue;
      if (out.some((w) => w !== a && w !== b && !lineOf(w) && onWire(w, x, y))) continue;
      if (blockedOutside(x, y)) continue;
      const [stay, gone] = rank(b) > rank(a) || (rank(b) === rank(a) && len(b) > len(a)) ? [b, a] : [a, b];
      const lo = Math.min(la.lo, lb.lo);
      const hi = Math.max(la.hi, lb.hi);
      const joined = piece(stay, lo, hi, stay.id);
      out = out.filter((w) => w !== gone).map((w) => (w === stay ? joined : w));
      if (dirtySet) dirtySet.add(stay.id);
      merged = true;
      break;
    }
    if (!merged) break;
  }
  return out;
}

// ---------- a two-pin part dropped onto a wire ----------

/** The two pins of a part that can sit in series in a straight wire: an electrical, non-block part with exactly two distinct pins on one horizontal or vertical line. */
function inlinePins(part: Part, env: Env): [Pt, Pt] | null {
  if (!isElectrical(part.kind) || part.kind === "block") return null;
  const pins = partPins(part, env);
  if (pins.length !== 2) return null;
  const [a, b] = pins;
  if (a.x === b.x && a.y === b.y) return null;
  if (a.x !== b.x && a.y !== b.y) return null;
  return [
    { x: a.x, y: a.y },
    { x: b.x, y: b.y },
  ];
}

/**
 * Puts a two-pin part (a resistor, capacitor, source, loop probe...) in series with the straight wire
 * it was placed or dropped on. When one wire, or a run of wires end to end on the same line, covers
 * the whole stretch between the part's two pins, that wire would short the part out: the stretch
 * strictly between the pins is cut away, so each side of the wire ends on a pin. Nothing is cut when
 * anything else joins the wire strictly between the pins (a wire's end, another part's pin, a net
 * label), since cutting would cut that branch off. `part` may or may not be in `cell` yet.
 * `split` gives the two pins when a wire was cut, else null (and the cell comes back unchanged).
 */
export function splitWireUnderPart(cell: Cell, env: Env, part: Part, eligible?: ReadonlySet<string>): { cell: Cell; split: { p1: Pt; p2: Pt } | null } {
  const none = { cell, split: null };
  const pins = inlinePins(part, env);
  if (!pins) return none;
  const [p1, p2] = pins;
  const horiz = p1.y === p2.y;
  const along = (p: Pt) => (horiz ? p.x : p.y);
  const lo = Math.min(along(p1), along(p2));
  const hi = Math.max(along(p1), along(p2));
  const fixed = horiz ? p1.y : p1.x;
  const onLine = (w: Wire) => (horiz ? isHorizontal(w) && w.y1 === fixed : isVertical(w) && w.x1 === fixed);
  /** Strictly between the pins, on their line. */
  const between = (x: number, y: number) => (horiz ? y === fixed && x > lo && x < hi : x === fixed && y > lo && y < hi);

  const line: Wire[] = [];
  for (const w of cell.wires) {
    if (onLine(w)) {
      if (!eligible || eligible.has(w.id)) line.push(w);
      else {
        // An ineligible wire (e.g. stretched by the drag itself) covering this line blocks splitting.
        const wl = horiz ? Math.min(w.x1, w.x2) : Math.min(w.y1, w.y2);
        const wh = horiz ? Math.max(w.x1, w.x2) : Math.max(w.y1, w.y2);
        if (wh > lo && wl < hi) return none;
      }
      continue;
    }
    // Another wire ending on the stretch taps it; one merely crossing it is not joined to it.
    if (between(w.x1, w.y1) || between(w.x2, w.y2)) return none;
  }
  if (!line.length) return none;
  // The wires on the line must cover [lo, hi] without a gap.
  const spans = line.map((w) => (horiz ? [Math.min(w.x1, w.x2), Math.max(w.x1, w.x2)] : [Math.min(w.y1, w.y2), Math.max(w.y1, w.y2)]) as [number, number]).sort((a, b) => a[0] - b[0]);
  let reach = -Infinity;
  for (const [a, b] of spans) {
    if (b <= lo) continue;
    if (a >= hi) break;
    if (reach === -Infinity) {
      if (a > lo) return none;
      reach = b;
    } else if (a > reach) return none;
    else reach = Math.max(reach, b);
    if (reach >= hi) break;
  }
  if (reach < hi) return none;
  // Anything else on the stretch (another part's pin, a label) is a branch the cut would orphan.
  for (const other of cell.parts) {
    if (other.id === part.id) continue;
    for (const q of partPins(other, env)) if (between(q.x, q.y)) return none;
  }

  const dirty: string[] = [];
  const wires: Wire[] = [];
  for (const w of cell.wires) {
    if (!onLine(w)) {
      wires.push(w);
      continue;
    }
    const l = horiz ? Math.min(w.x1, w.x2) : Math.min(w.y1, w.y2);
    const h = horiz ? Math.max(w.x1, w.x2) : Math.max(w.y1, w.y2);
    if (h <= lo || l >= hi) {
      wires.push(w);
      continue;
    }
    const keep = subtract(l, h, [[lo, hi]]);
    keep.forEach(([a, b], k) => {
      const id = k === 0 ? w.id : uid("w");
      dirty.push(id);
      wires.push(piece(w, a, b, id));
    });
  }
  const parts = cell.parts.some((p) => p.id === part.id) ? cell.parts : [...cell.parts, part];
  const held = new Set<string>();
  for (const p of parts) for (const q of partPins(p, env)) held.add(pointKey(q.x, q.y));
  return { cell: { ...cell, wires: normalizeWires(wires, { dirty, keep: (x, y) => held.has(pointKey(x, y)) }) }, split: { p1, p2 } };
}

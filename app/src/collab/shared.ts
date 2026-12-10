// The shared document: a project held in a Yjs document so that edits made by several
// people at once merge instead of overwriting each other.
//
//   project   Y.Map   every field of the project except its cells and comments
//                     macros: cell name -> { manifest, abstract } (never a macro's files)
//                     digital: Y.Map { settings, files: Y.Map file name -> text }
//   comments  Y.Map   comment id -> Y.Map { one entry per field }, like parts
//   cells     Y.Map   cell id -> Y.Map { the cell's own fields, parts: Y.Map, wires: Y.Map }
//                     parts and wires: id -> Y.Map { one entry per field }
//                     viewConfig (one testbench): Y.Map instance or cell key -> view
//                     testbenches (several): name -> Y.Map { name, sim, specs, viewConfig }
//
// Cells are held as saved (model/testbenches.ts savedCell): which testbench each person works
// on is their own, so `SharedProject.remember` keeps this side's choice and `read` shows it.
//
// Fields are stored as plain JSON values and none of them is known by name here, so part
// kinds, settings and fields added later are carried without changes to this file.
// Two people changing different parts both keep their change; different fields of the same
// part also merge; the same field resolves to the last writer.

import * as Y from "yjs";
import { savedCell, viewCell, type SavedCell } from "../model/testbenches.ts";
import type { Cell, Project, Testbench } from "../../../core/model/types.ts";

type Json = unknown;
type Rec = Record<string, Json>;

/** Position among siblings: items are listed by this number, then by id. */
const ORDER = "~o";
/** The field names in the order they were written, so saved files keep their key order. */
const KEYS = "~k";

const PROJECT_CHILDREN = new Set(["cells", "params", "libraries", "comments", "macros", "digital"]);
const DIGITAL_CHILDREN = new Set(["files"]);
const CELL_CHILDREN = new Set(["parts", "wires", "sim", "params", "symbol", "views", "viewConfig", "specs", "testbenches", "layout"]);
const LAYOUT_CHILDREN = new Set(["shapes", "devices", "refs"]);
const SPECS_CHILDREN = new Set(["measurements", "matrix"]);
const NONE = new Set<string>();

const isPlainObject = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isItemArray = (v: unknown): v is Item[] => Array.isArray(v) && v.every((x) => isPlainObject(x) && typeof x.id === "string");

function same(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!same(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const recA = a as Rec;
  const recB = b as Rec;
  const keysA = Object.keys(recA);
  let countA = 0;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    const va = recA[k];
    if (va === undefined) continue;
    countA++;
    if (!Object.prototype.hasOwnProperty.call(recB, k) || !same(va, recB[k])) return false;
  }
  const keysB = Object.keys(recB);
  let countB = 0;
  for (let i = 0; i < keysB.length; i++) {
    if (recB[keysB[i]] !== undefined) countB++;
  }
  return countA === countB;
}

function clone<T>(v: T): T {
  if (typeof v !== "object" || v === null) return v;
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : clone(x))) as unknown as T;
  const out: Rec = {};
  for (const [k, val] of Object.entries(v as Rec)) {
    if (val !== undefined) out[k] = clone(val);
  }
  return out as T;
}

/** Writes the fields of `next` that differ from what the map holds. `children` are stored elsewhere. */
function writeRecord(map: Y.Map<Json>, prev: Rec | null, next: Rec, children: Set<string>) {
  const keys = Object.keys(next).filter((k) => next[k] !== undefined);
  for (const k of keys) {
    if (children.has(k)) continue;
    if (prev ? !same(prev[k], next[k]) : !map.has(k) || !same(map.get(k), next[k])) map.set(k, clone(next[k]));
  }
  for (const k of [...map.keys()]) {
    if (k.startsWith("~") || children.has(k)) continue;
    if (next[k] === undefined) map.delete(k);
  }
  if (!same(map.get(KEYS), keys)) map.set(KEYS, keys);
}

function readRecord(map: Y.Map<Json>, child: (key: string) => Json): Rec {
  const out: Rec = {};
  const listed = (map.get(KEYS) as string[] | undefined) ?? [];
  const put = (k: string) => {
    if (k in out) return;
    const sub = child(k);
    if (sub !== undefined) out[k] = sub;
    else if (map.has(k) && !(map.get(k) instanceof Y.AbstractType)) out[k] = map.get(k);
  };
  for (const k of listed) put(k);
  // Fields another person added at the same time as a change to the key list.
  for (const k of [...map.keys()].sort()) if (!k.startsWith("~")) put(k);
  return out;
}

interface Item {
  id: string;
}

function order(map: Y.Map<Json> | undefined): number | undefined {
  const o = map?.get(ORDER);
  return typeof o === "number" ? o : undefined;
}

function rebalanceOrders<T extends Item>(maps: Y.Map<Y.Map<Json>>, next: readonly T[], following: (number | undefined)[]) {
  for (let k = 0; k < next.length; k++) {
    const m = maps.get(next[k].id);
    if (m && order(m) !== k) m.set(ORDER, k);
  }
  let ahead: number | undefined;
  for (let k = next.length - 1; k >= 0; k--) {
    following[k] = ahead;
    const o = order(maps.get(next[k].id));
    if (o !== undefined) ahead = o;
  }
}

/**
 * Brings a keyed collection (cells, parts or wires) in line with `next`. New items get an
 * order number between their neighbours, so everyone lists them in the same sequence.
 */
function writeItems<T extends Item>(
  maps: Y.Map<Y.Map<Json>>,
  prev: readonly T[] | undefined,
  next: readonly T[],
  write: (map: Y.Map<Json>, prev: T | null, item: T, fresh: boolean) => void,
) {
  const before = new Map<string, T>();
  if (prev) for (const p of prev) before.set(p.id, p);
  const keep = new Set<string>();
  for (const n of next) keep.add(n.id);
  for (const id of [...maps.keys()]) if (!keep.has(id)) maps.delete(id);

  // Order of the nearest following item that already exists, for each position.
  const following: (number | undefined)[] = new Array(next.length);
  let ahead: number | undefined;
  for (let i = next.length - 1; i >= 0; i--) {
    following[i] = ahead;
    const o = order(maps.get(next[i].id));
    if (o !== undefined) ahead = o;
  }
  let last: number | undefined;
  for (let i = 0; i < next.length; i++) {
    const item = next[i];
    let map = maps.get(item.id);
    if (map) {
      last = order(map) ?? last;
      const was = before.get(item.id) ?? null;
      if (was !== item) write(map, was, item, false);
      continue;
    }
    const after = following[i];
    let at: number;
    if (after === undefined) {
      at = (last ?? -1) + 1;
    } else if (last === undefined) {
      at = after - 1;
    } else {
      const mid = (last + after) / 2;
      if (mid === last || mid === after || !(last < after)) {
        rebalanceOrders(maps, next, following);
        last = i > 0 ? order(maps.get(next[i - 1].id)) : undefined;
        const reAfter = following[i];
        at = reAfter === undefined ? (last ?? -1) + 1 : last === undefined ? reAfter - 1 : (last + reAfter) / 2;
      } else {
        at = mid;
      }
    }
    map = new Y.Map<Json>();
    map.set(ORDER, at);
    maps.set(item.id, map);
    write(map, null, item, true);
    last = at;
  }
}

function sorted(maps: Y.Map<Y.Map<Json>>): [string, Y.Map<Json>][] {
  return [...maps.entries()].sort((a, b) => (order(a[1]) ?? 0) - (order(b[1]) ?? 0) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

const writeLeaf = (map: Y.Map<Json>, prev: Item | null, item: Item) => writeRecord(map, prev as Rec | null, item as unknown as Rec, NONE);

function writeNestedRecord(parent: Y.Map<Json>, key: string, prev: unknown, next: unknown, children: Set<string> = NONE): Y.Map<Json> | null {
  if (next === undefined) {
    if (parent.has(key)) parent.delete(key);
    return null;
  }
  if (!isPlainObject(next)) {
    if (!same(prev, next) || parent.get(key) instanceof Y.AbstractType) parent.set(key, clone(next));
    return null;
  }
  let sub = parent.get(key);
  if (!(sub instanceof Y.Map)) {
    sub = new Y.Map<Json>();
    parent.set(key, sub);
    writeRecord(sub as Y.Map<Json>, null, next, children);
    return sub as Y.Map<Json>;
  }
  if (prev !== next) writeRecord(sub as Y.Map<Json>, isPlainObject(prev) ? prev : null, next, children);
  return sub as Y.Map<Json>;
}

function writeNestedItems(parent: Y.Map<Json>, key: string, prev: unknown, next: unknown) {
  if (next === undefined) {
    if (parent.has(key)) parent.delete(key);
    return;
  }
  if (!isItemArray(next)) {
    if (!same(prev, next) || parent.get(key) instanceof Y.AbstractType) parent.set(key, clone(next));
    return;
  }
  let sub = parent.get(key);
  if (!(sub instanceof Y.Map)) {
    sub = new Y.Map<Y.Map<Json>>();
    parent.set(key, sub);
    writeItems(sub as Y.Map<Y.Map<Json>>, undefined, next, writeLeaf);
    return;
  }
  if (prev !== next) writeItems(sub as Y.Map<Y.Map<Json>>, isItemArray(prev) ? prev : undefined, next, writeLeaf);
}

function writeSpecs(parent: Y.Map<Json>, prev: unknown, next: unknown) {
  const prevRec = isPlainObject(prev) ? prev : null;
  const nextRec = isPlainObject(next) ? next : null;
  const sub = writeNestedRecord(parent, "specs", prev, next, SPECS_CHILDREN);
  if (sub && nextRec) {
    writeNestedItems(sub, "measurements", prevRec?.measurements, nextRec.measurements);
    writeNestedRecord(sub, "matrix", prevRec?.matrix, nextRec.matrix);
  }
}

function writeLayout(parent: Y.Map<Json>, prev: unknown, next: unknown) {
  const prevRec = isPlainObject(prev) ? prev : null;
  const nextRec = isPlainObject(next) ? next : null;
  const sub = writeNestedRecord(parent, "layout", prev, next, LAYOUT_CHILDREN);
  if (sub && nextRec) {
    writeNestedItems(sub, "shapes", prevRec?.shapes, nextRec.shapes);
    writeNestedItems(sub, "devices", prevRec?.devices, nextRec.devices);
    writeNestedItems(sub, "refs", prevRec?.refs, nextRec.refs);
  }
}

/** The digital settings with each RTL file its own entry, so two people editing different files both keep theirs. */
function writeDigital(parent: Y.Map<Json>, prev: unknown, next: unknown) {
  const prevRec = isPlainObject(prev) ? prev : null;
  const nextRec = isPlainObject(next) ? next : null;
  const sub = writeNestedRecord(parent, "digital", prev, next, DIGITAL_CHILDREN);
  if (sub && nextRec) writeNestedRecord(sub, "files", prevRec?.files, nextRec.files);
}

const benchCache = new WeakMap<Testbench[], Item[]>();
/** Testbenches as items keyed by name, so two people changing different testbenches both keep their change. */
function benchItems(cell: SavedCell | null | undefined): Item[] | undefined {
  const list = cell?.testbenches;
  if (!list) return undefined;
  let items = benchCache.get(list);
  if (!items) benchCache.set(list, (items = list.map((t) => ({ id: t.name, ...t }))));
  return items;
}

/** Applies the difference between `prev` and `next` to the document. Call inside a transaction. */
export function writeProject(doc: Y.Doc, prev: Project | null, next: Project) {
  const projMap = doc.getMap<Json>("project");
  writeRecord(projMap, prev as unknown as Rec | null, next as unknown as Rec, PROJECT_CHILDREN);
  writeNestedRecord(projMap, "params", prev?.params, next.params);
  writeNestedItems(projMap, "libraries", prev?.libraries, next.libraries);
  // Macros by cell name, so two people hardening or importing different macros both keep theirs.
  // Only the manifest and placement abstract travel: a peer fetches the files by contentHash.
  writeNestedRecord(projMap, "macros", prev?.macros, next.macros);
  writeDigital(projMap, prev?.digital, next.digital);
  // Comments by id in a top-level map (never replaced, unlike a nested one created by two
  // people at once), so two people adding or answering comments at once both keep theirs.
  writeItems(doc.getMap<Y.Map<Json>>("comments"), prev?.comments, next.comments ?? [], writeLeaf);
  writeItems<SavedCell>(doc.getMap<Y.Map<Json>>("cells"), prev?.cells.map(savedCell), next.cells.map(savedCell), (map, was, cell, fresh) => {
    if (fresh) {
      map.set("parts", new Y.Map<Json>());
      map.set("wires", new Y.Map<Json>());
    }
    writeRecord(map, was as unknown as Rec | null, cell as unknown as Rec, CELL_CHILDREN);
    writeNestedRecord(map, "sim", was?.sim, cell.sim);
    writeNestedRecord(map, "params", was?.params, cell.params);
    writeNestedRecord(map, "symbol", was?.symbol, cell.symbol);
    writeNestedItems(map, "views", was?.views, cell.views);
    // One entry per instance or cell, so two people choosing views for different blocks both keep theirs.
    writeNestedRecord(map, "viewConfig", was?.viewConfig, cell.viewConfig);
    writeSpecs(map, was?.specs, cell.specs);
    writeNestedItems(map, "testbenches", benchItems(was), benchItems(cell));
    writeLayout(map, was?.layout, cell.layout);
    writeItems(map.get("parts") as Y.Map<Y.Map<Json>>, was?.parts, cell.parts ?? [], writeLeaf);
    writeItems(map.get("wires") as Y.Map<Y.Map<Json>>, was?.wires, cell.wires ?? [], writeLeaf);
  });
}

/**
 * Reads the document back as a plain project. Objects of cells, parts and wires that did
 * not change since the last read are the same objects as before, so everything that
 * caches on object identity (connectivity, checks, drawing) keeps working.
 */
export class SharedProject {
  readonly doc: Y.Doc;
  private cache = new WeakMap<object, unknown>();
  private whole: Project | null = null;
  /** The testbench this side works on, per cell id (its own view, not in the document). */
  private active = new Map<string, string>();
  private views = new WeakMap<object, { active: string | undefined; cell: Cell }>();
  private observer: (events: Y.YEvent<Y.AbstractType<unknown>>[]) => void;

  constructor(doc: Y.Doc) {
    this.doc = doc;
    this.observer = (events) => {
      this.whole = null;
      for (const e of events) {
        let t: Y.AbstractType<unknown> | null = e.target;
        while (t) {
          this.cache.delete(t);
          t = t.parent as Y.AbstractType<unknown> | null;
        }
      }
    };
    doc.getMap("project").observeDeep(this.observer);
    doc.getMap("cells").observeDeep(this.observer);
    doc.getMap("comments").observeDeep(this.observer);
  }

  destroy() {
    this.doc.getMap("project").unobserveDeep(this.observer);
    this.doc.getMap("cells").unobserveDeep(this.observer);
    this.doc.getMap("comments").unobserveDeep(this.observer);
  }

  /** Keeps the testbench each cell of `project` shows, for the next reads. */
  remember(project: Project) {
    for (const c of project.cells) {
      if (c.testbench === this.active.get(c.id)) continue;
      if (c.testbench === undefined) this.active.delete(c.id);
      else this.active.set(c.id, c.testbench);
      this.whole = null;
    }
  }

  private view(saved: Cell): Cell {
    const active = this.active.get(saved.id);
    const v = this.views.get(saved);
    if (v && v.active === active) return v.cell;
    const cell = viewCell(saved, active);
    this.views.set(saved, { active, cell });
    return cell;
  }

  /** False until a project has been written or received. */
  ready(): boolean {
    return this.doc.getMap("project").has("format") && this.doc.getMap("cells").size > 0;
  }

  private memo<T>(map: object, build: () => T): T {
    let v = this.cache.get(map) as T | undefined;
    if (v === undefined) {
      v = build();
      this.cache.set(map, v);
    }
    return v;
  }

  private items(maps: Y.Map<Y.Map<Json>> | undefined): Rec[] {
    if (!(maps instanceof Y.Map)) return [];
    return sorted(maps).map(([id, map]) => this.memo(map, () => ({ ...readRecord(map, () => undefined), id })));
  }

  private nestedRecord(val: unknown): Rec | undefined {
    if (!(val instanceof Y.Map)) return undefined;
    return this.memo(val, () => readRecord(val as Y.Map<Json>, () => undefined));
  }

  private nestedItems(val: unknown): Rec[] | undefined {
    if (!(val instanceof Y.Map)) return undefined;
    return this.memo(val, () => this.items(val as Y.Map<Y.Map<Json>>));
  }

  private nestedSpecs(val: unknown): Rec | undefined {
    if (!(val instanceof Y.Map)) return undefined;
    return this.memo(val, () => {
      const m = val as Y.Map<Json>;
      return readRecord(m, (k) => {
        if (k === "measurements") return this.nestedItems(m.get("measurements"));
        if (k === "matrix") return this.nestedRecord(m.get("matrix"));
        return undefined;
      });
    });
  }

  private nestedDigital(val: unknown): Rec | undefined {
    if (!(val instanceof Y.Map)) return undefined;
    return this.memo(val, () => {
      const m = val as Y.Map<Json>;
      return readRecord(m, (k) => (k === "files" ? this.nestedRecord(m.get("files")) : undefined));
    });
  }

  private nestedLayout(val: unknown): Rec | undefined {
    if (!(val instanceof Y.Map)) return undefined;
    return this.memo(val, () => {
      const m = val as Y.Map<Json>;
      return readRecord(m, (k) => {
        if (k === "shapes") return this.nestedItems(m.get("shapes"));
        if (k === "devices") return this.nestedItems(m.get("devices"));
        if (k === "refs") return this.nestedItems(m.get("refs"));
        return undefined;
      });
    });
  }

  read(): Project {
    if (this.whole) return this.whole;
    const cells = sorted(this.doc.getMap<Y.Map<Json>>("cells")).map(([id, map]) =>
      this.memo(map, () => {
        const parts = this.items(map.get("parts") as Y.Map<Y.Map<Json>>);
        const wires = this.items(map.get("wires") as Y.Map<Y.Map<Json>>);
        const rec = readRecord(map, (k) => {
          if (k === "parts") return parts;
          if (k === "wires") return wires;
          if (k === "sim") return this.nestedRecord(map.get("sim"));
          if (k === "params") return this.nestedRecord(map.get("params"));
          if (k === "symbol") return this.nestedRecord(map.get("symbol"));
          if (k === "views") return this.nestedItems(map.get("views"));
          if (k === "viewConfig") return this.nestedRecord(map.get("viewConfig"));
          if (k === "specs") return this.nestedSpecs(map.get("specs"));
          if (k === "testbenches") return this.nestedItems(map.get("testbenches"))?.map(({ id: _id, ...t }) => t);
          if (k === "layout") return this.nestedLayout(map.get("layout"));
          return undefined;
        });
        rec.parts ??= parts;
        rec.wires ??= wires;
        rec.id = id;
        return rec as unknown as Cell;
      }),
    ).map((c) => this.view(c));
    const projMap = this.doc.getMap<Json>("project");
    const comments = this.items(this.doc.getMap<Y.Map<Json>>("comments"));
    const rec = readRecord(projMap, (k) => {
      if (k === "cells") return cells;
      if (k === "params") return this.nestedRecord(projMap.get("params"));
      if (k === "libraries") return this.nestedItems(projMap.get("libraries"));
      if (k === "macros") return this.nestedRecord(projMap.get("macros"));
      if (k === "digital") return this.nestedDigital(projMap.get("digital"));
      if (k === "comments") return comments.length ? comments : undefined;
      return undefined;
    });
    rec.cells ??= cells;
    // Comments another person added while this side had none listed among its fields.
    if (comments.length) rec.comments = comments;
    else delete rec.comments;
    this.whole = rec as unknown as Project;
    return this.whole;
  }
}

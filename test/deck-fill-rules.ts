// The fill rules a foundry's KLayout DRC deck checks, read from the deck itself, and a check of a
// filled layout against them on the GDS the decks are given. Shared by test/fill-rules-engine.test.ts.
//
// The decks are Ruby. This reads the forms both installed decks use, not Ruby in general:
// - layers: `name = get_polygons(L, D)` / `polygons(L, D)` (IHP), `call(:name, L, D)` (GF180);
// - regions: `a.join(b)` (either), `a.and(b)` (both), `a.not(b)` (inside a), `a = b` (the same);
// - values: a literal `1.3.um`, or `x_value.um` with `x_value = drc_rules['K']` from the deck's JSON;
// - loops: `list.zip(other, …).each … |(a, b, …)|` over `[…]` lists in the same file, and
//   `v = ctx[MAP[idx][:key]]` over a constant map of hashes (GF180's METAL_MAP_DUMMY);
// - rules: `x.separation(y, v)`, `x.sep(y, v)`, `x.enclosing(y, v)`, `x.space(v)`.
// A rule that names a fill layer and does not read is returned in `unresolved`, so a deck written
// another way fails the test instead of passing unread.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { densityRules } from "../core/density.ts";
import type { GdsCell } from "../core/gds.ts";
import type { Pdk } from "../core/pdk.ts";

/** A region as layers ("L/D"): any of the terms, each the overlap of every layer in it. */
export type Terms = string[][];

export interface DeckFillRule {
  op: "separation" | "sep" | "enclosing" | "space";
  /** The fill layer the rule holds ("L/D"). */
  fill: string;
  /** What it is held apart from; for a fill layer's own spacing, `[[fill]]`. */
  other: Terms;
  um: number;
  /** The deck's code, for the message. */
  code: string;
}

const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
const EXPR = String.raw`\w+(?:\.(?:join|and|not)\(\w+\))*`;

/** The rules of the deck in `dir` (every .drc and .rb under it) that hold one of `fillGds`. */
export function deckFillRules(dir: string, fillGds: Set<string>): { rules: DeckFillRule[]; unresolved: string[] } {
  const files = walk(dir);
  // Comments go, whole lines and trailing ones (not a `#{…}` interpolation).
  const texts = files.filter((f) => /\.(drc|rb|lydrc)$/.test(f)).map((f) => readFileSync(f, "utf8").replace(/^\s*#.*$/gm, "").replace(/\s#(?!\{).*$/gm, ""));
  const json: Record<string, number> = {};
  for (const f of files.filter((f) => f.endsWith(".json"))) for (const m of readFileSync(f, "utf8").matchAll(/"(\w+)"\s*:\s*(-?[\d.]+)/g)) json[m[1]] = Number(m[2]);
  // Layers and constant maps are the deck's; regions, values, lists and loops are read per file, a
  // file's own before the others' (IHP names its metal lists alike in two files).
  const code = texts.join("\n");
  const gds = new Map<string, string>();
  for (const m of code.matchAll(/(\w+)\s*=\s*(?:get_)?polygons\((\d+),\s*(\d+)\)/g)) gds.set(m[1], `${m[2]}/${m[3]}`);
  for (const m of code.matchAll(/call\(:(\w+),\s*(\d+),\s*(\d+)\)/g)) gds.set(m[1], `${m[2]}/${m[3]}`);
  const defsIn = (text: string) => new Map([...text.matchAll(new RegExp(String.raw`(\w+)\s*=\s*(${EXPR})\s*$`, "gm"))].map((m) => [m[1], m[2]] as [string, string]));
  // A key the JSON lacks reads as no value (and hides another file's of the same name).
  const valuesIn = (text: string) => new Map([...text.matchAll(/(\w+)\s*=\s*drc_rules\[['"](\w+)['"]\]/g)].map((m) => [m[1], json[m[2]]] as [string, number | undefined]));
  const assignedIn = (text: string) => [...text.matchAll(/^\s*(\w+)\s*=(?![=~>])\s*(.+)$/gm)].map((m) => [m[1], m[2]] as [string, string]);
  const allDefs = defsIn(code);
  const allValues = valuesIn(code);
  const consts = new Map<string, Map<string, string>[]>();
  for (const m of code.matchAll(/([A-Z_][A-Z0-9_]*)\s*=\s*\{((?:\s*\d+\s*=>\s*\{[^}]*\}\s*,?)+)\s*\}/g))
    consts.set(m[1], [...m[2].matchAll(/\d+\s*=>\s*\{([^}]*)\}/g)].map((e) => new Map([...e[1].matchAll(/(\w+):\s*['":]+(\w+)'?/g)].map((x) => [x[1], x[2]] as [string, string]))));
  // The names a loop in one file stands for, one binding per pass.
  const loopsIn = (text: string) => {
    const loops: Map<string, string>[] = [];
    const lists = new Map<string, string[]>();
    for (const m of text.matchAll(/(\w+)\s*=\s*\[([\w\s,]+)\]/g)) lists.set(m[1], m[2].split(",").map((x) => x.trim()).filter(Boolean));
    // `|a, b|`, or `|(a, b), i|` with an index.
    for (const m of text.matchAll(/(\w+)\.zip\(([\w\s,]+)\)\.each(?:_with_index)?\s+do\s+\|\s*(?:\(([\w\s,]+)\)\s*(?:,\s*\w+\s*)?|([\w\s,]+))\|/g)) {
      const cols = [m[1], ...m[2].split(",")].map((x) => lists.get(x.trim()));
      const names = (m[3] ?? m[4]).split(",").map((x) => x.trim());
      if (cols.every(Boolean) && cols.length <= names.length) cols[0]!.forEach((_, i) => loops.push(new Map(cols.map((c, k) => [names[k], c![i]]))));
    }
    const reads = new Map<string, [string, string][]>();
    for (const m of text.matchAll(/(\w+)\s*=\s*ctx\[(\w+)\[\w+\]\[:(\w+)\]\]/g)) if (consts.has(m[2])) reads.set(m[2], [...(reads.get(m[2]) ?? []), [m[1], m[3]]]);
    for (const [c, vars] of reads) for (const entry of consts.get(c)!) loops.push(new Map(vars.filter(([, k]) => entry.has(k)).map(([v, k]) => [v, entry.get(k)!])));
    return loops;
  };
  const rules: DeckFillRule[] = [];
  const unresolved = new Set<string>();
  // From the start of a name (not mid-chain: `fill.edges.sep(` is not `edges.sep(`) to a distance
  // that stands alone (`1.um + 0.5.um` does not read).
  const re = new RegExp(String.raw`(?<![.\w])(${EXPR})\.(separation|sep|enclosing|space)\(\s*(?:(${EXPR})\s*,\s*)?([\w.]+?)\.um(?=\s*[,)])`, "g");
  const touchesFill = (t: string[]) => t.some((g) => fillGds.has(g));
  for (const text of texts) {
    // A name this file assigns in a form not read hides another file's region or value of that name.
    const own = { defs: defsIn(text), values: valuesIn(text) };
    const defs = new Map([...allDefs, ...own.defs]);
    const values = new Map([...allValues, ...own.values]);
    const assigned = assignedIn(text);
    for (const [n] of assigned) {
      if (!own.defs.has(n)) defs.delete(n);
      if (!own.values.has(n)) values.delete(n);
    }
    const loops = loopsIn(text);
    const resolve = (expr: string, bind: Map<string, string> | undefined, depth = 0): Terms | null => {
      if (depth > 20) return null;
      const [head, ...ops] = expr.split(".");
      const name = bind?.get(head) ?? head;
      let terms: Terms | null = gds.has(name) ? [[gds.get(name)!]] : defs.has(name) ? resolve(defs.get(name)!, bind, depth + 1) : null;
      for (const op of ops) {
        const m = /^(join|and|not)\((\w+)\)$/.exec(op);
        if (!terms || !m) return null;
        if (m[1] === "not") continue;
        const r = resolve(m[2], bind, depth + 1);
        if (!r) return null;
        terms = m[1] === "join" ? [...terms, ...r] : terms.flatMap((t) => r.map((u) => [...t, ...u]));
      }
      return terms;
    };
    // The names that stand for a fill layer in this file: the layer, a region made with it (under
    // any pass of a loop), a loop variable bound to either, and anything this file assigns from one
    // of those in any form. A rule call that names one and does not read is unresolved, not dropped.
    const fillNames = new Set([...gds].filter(([, g]) => fillGds.has(g)).map(([n]) => n));
    for (const n of defs.keys()) if ([undefined, ...loops].some((b) => resolve(n, b)?.some(touchesFill))) fillNames.add(n);
    for (let size = -1; size !== fillNames.size; ) {
      size = fillNames.size;
      for (const l of loops) for (const [n, v] of l) if (fillNames.has(v)) fillNames.add(n);
      for (const [n, rhs] of assigned) if ((rhs.match(/\w+/g) ?? []).some((w) => fillNames.has(w))) fillNames.add(n);
    }
    // A block's variable that no loop read binds (a loop in a form not followed) may stand for fill.
    const bound = new Set(loops.flatMap((l) => [...l.keys()]));
    const unbound = new Set([...text.matchAll(/\bdo\s*\|([^|]*)\|/g)].flatMap((m) => m[1].match(/\w+/g) ?? []).filter((n) => !bound.has(n)));
    const namesFill = (s: string) => /fil|dumm/i.test(s) || (s.match(/\w+/g) ?? []).some((w) => fillNames.has(w) || unbound.has(w));
    const read = [...text.matchAll(re)].map((m) => [m.index!, m.index! + m[0].length]);
    for (const m of text.matchAll(/\.(?:separation|sep|enclosing|space)\(/g)) {
      if (read.some(([a, b]) => a <= m.index! && m.index! < b)) continue;
      // The whole call, from the start of its line to the bracket that closes it.
      let end = m.index! + m[0].length;
      for (let depth = 1; end < text.length && depth > 0; end++) depth += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0;
      // A chain continued on the next line (`.sep(` leading it) starts on the line before.
      let start = text.lastIndexOf("\n", m.index!) + 1;
      while (start > 0 && /^\s*\./.test(text.slice(start, m.index! + 1))) start = text.lastIndexOf("\n", start - 2) + 1;
      const call = text.slice(start, end).replace(/\s+/g, " ").trim();
      if (namesFill(call)) unresolved.add(call);
    }
    for (const m of text.matchAll(re)) {
      const [whole, a, op, b, v] = m;
      const um = /^[\d.]+$/.test(v) ? Number(v) : values.get(v);
      const operands = [a, b].filter((x): x is string => !!x);
      const needs = [...new Set(operands.flatMap((x) => x.match(/\w+/g)!))].filter((x) => loops.some((l) => l.has(x)));
      const binds = needs.length ? loops.filter((l) => needs.every((n) => l.has(n))) : [undefined];
      // Loop variables no one pass binds together (nested loops) are not followed.
      if (!binds.length && namesFill(whole)) unresolved.add(whole);
      for (const bind of binds) {
        const sides = operands.map((x) => resolve(x, bind));
        if (!sides.some((s) => s?.some(touchesFill))) {
          if (sides.some((s) => !s) && namesFill(whole)) unresolved.add(whole);
          continue;
        }
        // A fill's overlap with another layer is a region this check does not draw.
        if (um === undefined || sides.some((s) => !s || s.some((t) => t.length > 1 && touchesFill(t)))) {
          unresolved.add(whole);
          continue;
        }
        for (const s of sides)
          for (const t of s!)
            if (fillGds.has(t[0])) rules.push({ op: op as DeckFillRule["op"], fill: t[0], other: op === "space" ? s! : sides.find((x) => x !== s)!, um, code: whole });
      }
    }
  }
  return { rules, unresolved: [...unresolved] };
}

export type Fill = NonNullable<ReturnType<typeof densityRules>[number][1]["fill"]>;

/** What the package writes on each GDS layer ("L/D"): layers of its own, masks it derives, a fill layer. */
export function writtenLayers(pdk: Pdk) {
  const pl = pdk.layout!;
  const add = (m: Map<string, Set<string>>, g: string, n: string) => m.set(g, (m.get(g) ?? new Set()).add(n));
  const layer = new Map<string, Set<string>>();
  for (const [l, m] of Object.entries(pl.layers ?? {})) if (m?.gds) add(layer, m.gds.join("/"), l);
  const mask = new Map<string, Set<string>>();
  for (const d of pl.derived ?? []) add(mask, d.gds.join("/"), d.name);
  for (const dev of Object.values(pl.devices ?? {})) for (const l of dev?.layers ?? []) add(mask, l.gds.join("/"), l.name);
  const fill = new Map<string, { layer: string; f: Fill }>();
  for (const [l, r] of densityRules(pdk)) if (r.fill?.gds) fill.set(r.fill.gds.join("/"), { layer: l, f: r.fill });
  return { layer, mask, fill };
}

/**
 * The package's keep-out (nm) of a fill layer from a GDS layer: the least over everything it writes
 * there (a drawn layer and a mask on one GDS layer each need theirs), -1 when one has none, and
 * undefined when it writes nothing there.
 */
export function keepout(w: ReturnType<typeof writtenLayers>, fillGds: string, g: string): number | undefined {
  const { layer, f } = w.fill.get(fillGds)!;
  const each = [
    ...(g === fillGds ? [f.spacing] : []),
    ...[...(w.layer.get(g) ?? [])].map((l) => (l === layer ? f.keepout : f.keepoutLayers?.[l as keyof typeof f.keepoutLayers])),
    ...[...(w.mask.get(g) ?? [])].map((m) => f.keepoutMasks?.[m]),
  ];
  return each.length ? Math.min(...each.map((k) => k ?? -1)) : undefined;
}

type Pt = [number, number];
interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** Every box, polygon and path the decks read, by "L/D", with the placed structures (foundry cells) flattened in. */
export function flatGdsShapes(cells: GdsCell[], top: string): Map<string, Pt[][]> {
  const by = new Map(cells.map((c) => [c.name, c]));
  const out = new Map<string, Pt[][]>();
  const add = (k: string, pts: Pt[]) => (out.get(k) ?? out.set(k, []).get(k)!).push(pts);
  const place = (name: string, tf: (p: Pt) => Pt, depth = 0) => {
    const c = by.get(name);
    if (!c || depth > 32) return;
    for (const b of c.boxes ?? []) add(`${b.layer}/${b.datatype}`, [tf([b.x1, b.y1]), tf([b.x2, b.y1]), tf([b.x2, b.y2]), tf([b.x1, b.y2])]);
    for (const p of c.polygons ?? []) add(`${p.layer}/${p.datatype}`, p.points.map(tf));
    for (const p of c.paths ?? [])
      for (let i = 1; i < p.points.length; i++) {
        // A path's segment as its outline: a manhattan segment exactly, a slanted one by its box.
        const [a, b] = [p.points[i - 1], p.points[i]], h = p.width / 2, e = p.pathtype === 2 ? h : 0;
        const vert = a[0] === b[0], horiz = a[1] === b[1];
        const x1 = Math.min(a[0], b[0]) - (vert ? h : horiz ? e : h), x2 = Math.max(a[0], b[0]) + (vert ? h : horiz ? e : h);
        const y1 = Math.min(a[1], b[1]) - (horiz ? h : vert ? e : h), y2 = Math.max(a[1], b[1]) + (horiz ? h : vert ? e : h);
        add(`${p.layer}/${p.datatype}`, [tf([x1, y1]), tf([x2, y1]), tf([x2, y2]), tf([x1, y2])]);
      }
    for (const r of c.refs ?? []) {
      const ang = (((r.angle ?? 0) % 360) + 360) % 360;
      place(
        r.cell,
        (p) => {
          const [x, y] = [p[0], r.reflect ? -p[1] : p[1]];
          const q: Pt = ang === 90 ? [-y, x] : ang === 180 ? [-x, -y] : ang === 270 ? [y, -x] : [x, y];
          return tf([q[0] + r.x, q[1] + r.y]);
        },
        depth + 1,
      );
    }
  };
  place(top, (p) => p);
  return out;
}

const boxOf = (pts: Pt[]): Box => ({ x1: Math.min(...pts.map((p) => p[0])), y1: Math.min(...pts.map((p) => p[1])), x2: Math.max(...pts.map((p) => p[0])), y2: Math.max(...pts.map((p) => p[1])) });
const boxGap = (a: Box, b: Box) => Math.hypot(Math.max(0, a.x1 - b.x2, b.x1 - a.x2), Math.max(0, a.y1 - b.y2, b.y1 - a.y2));
/** The distance from a segment to a box (0 when they meet). */
function segmentGap(p: Pt, q: Pt, b: Box): number {
  if (p[0] === q[0] || p[1] === q[1]) return boxGap(boxOf([p, q]), b);
  // A slanted edge: the distance is convex along it, so a ternary search finds the least.
  const at = (t: number) => boxGap({ x1: p[0] + (q[0] - p[0]) * t, y1: p[1] + (q[1] - p[1]) * t, x2: p[0] + (q[0] - p[0]) * t, y2: p[1] + (q[1] - p[1]) * t }, b);
  let lo = 0, hi = 1;
  for (let k = 0; k < 60; k++) {
    const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3;
    if (at(m1) <= at(m2)) hi = m2;
    else lo = m1;
  }
  return Math.min(at(lo), at(0), at(1));
}
const inside = (pt: Pt, poly: Pt[]) => {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
};
/** The distance from a polygon to a box: 0 when they overlap. */
function polygonGap(poly: Pt[], b: Box): number {
  if (inside([(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2], poly) || poly.some((p) => p[0] > b.x1 && p[0] < b.x2 && p[1] > b.y1 && p[1] < b.y2)) return 0;
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) best = Math.min(best, segmentGap(poly[i], poly[(i + 1) % poly.length], b));
  return best;
}

export interface FillViolation {
  code: string;
  fill: string;
  other: string;
  um: number;
  /** The gap found, nm. */
  gapNm: number;
  at: Box;
}

/**
 * Each fill shape nearer a layer than a rule allows (an overlap counts as 0): the separation and
 * enclosure rules, and a space rule of the fill joined with a drawn layer. A fill layer's spacing
 * to itself is its grid's, checked against the package apart. A region that is the overlap of
 * several layers is checked on the overlap of their shapes' boxes.
 */
export function fillViolations(shapes: Map<string, Pt[][]>, rules: DeckFillRule[]): FillViolation[] {
  const out: FillViolation[] = [];
  for (const r of rules) {
    const fill = (shapes.get(r.fill) ?? []).map(boxOf);
    if (!fill.length) continue;
    for (const term of r.other) {
      if (term.length === 1 && term[0] === r.fill) continue;
      // The region: one layer's shapes, or the overlaps of several layers' boxes.
      let region: Pt[][] = shapes.get(term[0]) ?? [];
      for (const g of term.slice(1)) {
        const next = (shapes.get(g) ?? []).map(boxOf);
        region = region.flatMap((p) => {
          const a = boxOf(p);
          return next.flatMap((b) => {
            const o = { x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1), x2: Math.min(a.x2, b.x2), y2: Math.min(a.y2, b.y2) };
            return o.x1 < o.x2 && o.y1 < o.y2 ? [[[o.x1, o.y1], [o.x2, o.y1], [o.x2, o.y2], [o.x1, o.y2]] as Pt[]] : [];
          });
        });
      }
      const limit = r.um * 1000 - 0.5;
      // The region's shapes in 20 µm bins, so each fill shape meets only those near it.
      const BIN = 20_000, bins = new Map<string, number[]>(), boxes = region.map(boxOf);
      boxes.forEach((pb, k) => {
        for (let i = Math.floor(pb.x1 / BIN); i <= Math.floor(pb.x2 / BIN); i++) for (let j = Math.floor(pb.y1 / BIN); j <= Math.floor(pb.y2 / BIN); j++) (bins.get(`${i},${j}`) ?? bins.set(`${i},${j}`, []).get(`${i},${j}`)!).push(k);
      });
      for (const f of fill) {
        const near = new Set<number>();
        for (let i = Math.floor((f.x1 - limit) / BIN); i <= Math.floor((f.x2 + limit) / BIN); i++) for (let j = Math.floor((f.y1 - limit) / BIN); j <= Math.floor((f.y2 + limit) / BIN); j++) for (const k of bins.get(`${i},${j}`) ?? []) near.add(k);
        for (const k of near) {
          if (boxGap(boxes[k], f) >= limit) continue;
          const gap = polygonGap(region[k], f);
          if (gap < limit) out.push({ code: r.code, fill: r.fill, other: term.join("&"), um: r.um, gapNm: Math.round(gap), at: f });
        }
      }
    }
  }
  return out;
}
